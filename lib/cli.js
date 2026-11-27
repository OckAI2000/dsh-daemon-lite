#!/usr/bin/env node
'use strict';
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const cp = require('node:child_process');
const p = require('./paths');

function usage() {
  return [
    'dsh-daemon-lite - keep dsh web alive on macOS (no agent tools, no web routes)',
    '',
    'Usage: dsh-daemon-lite <command> [options]',
    '',
    'Commands:',
    '  install           install LaunchAgent + standalone watchdog (macOS)',
    '  uninstall         stop and remove LaunchAgent and state files',
    '  status            show install/watchdog/web status',
    '  start             start watchdog and wait for web to become healthy',
    '  stop              stop web server and pause the watchdog',
    '  restart           force restart the web server',
    '  logs [-n N]       tail watchdog and web logs (--web / --watchdog)',
    '  help              show this help',
    '',
    'Options:',
    '  --dry-run         install: write files to a temp DSH_HOME and print them',
    '  --yes             install: skip version compatibility check',
  ].join('\n');
}

function cmdTimeout(env, def) { return p.parseDuration(env.DSH_DAEMON_LITE_CMD_TIMEOUT, def); }
function launchctl(env, args) {
  const bin = env.DSH_DAEMON_LITE_LAUNCHCTL || '/bin/launchctl';
  return cp.spawnSync(bin, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: cmdTimeout(env, 15000) });
}
function procFailed(r) { return !r || !!r.error || r.status !== 0; }
function procDetail(r) {
  if (!r) return 'no result';
  if (r.error) return r.error.code === 'ETIMEDOUT' ? 'timed out' : (r.error.message || String(r.error));
  return String(r.stderr || r.stdout || '').trim();
}
function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}
function copyWatchdog(env, paths) {
  const src = path.join(__dirname, 'watchdog.js');
  const dst = path.join(paths.dir, 'watchdog.js');
  fs.copyFileSync(src, dst);
  fs.chmodSync(dst, 0o755);
  return dst;
}
function generatePlist(env, paths, cfg) {
  const home = p.resolveUserHome(env);
  const logDir = paths.logDir;
  const program = [process.execPath, paths.watchdog];
  const esc = function (s) {
    const text = String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    let clean = '';
    for (const ch of text) {
      const c = ch.codePointAt(0);
      if (c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) continue;
      if (c >= 0xd800 && c <= 0xdfff) continue;
      clean += ch;
    }
    return clean;
  };
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    '  <string>' + esc(p.LABEL) + '</string>',
    '  <key>ProgramArguments</key>',
    '  <array>',
  ];
  program.forEach(function (v) { lines.push('    <string>' + esc(v) + '</string>'); });
  lines.push('  </array>');
  if (cfg.dshHome) {
    lines.push('  <key>EnvironmentVariables</key>', '  <dict>', '    <key>DSH_HOME</key>', '    <string>' + esc(cfg.dshHome) + '</string>', '  </dict>');
  }
  lines.push('  <key>RunAtLoad</key>', '  <true/>', '  <key>KeepAlive</key>', '  <true/>', '  <key>StandardOutPath</key>', '  <string>' + esc(path.join(logDir, 'launchd.out.log')) + '</string>', '  <key>StandardErrorPath</key>', '  <string>' + esc(path.join(logDir, 'launchd.err.log')) + '</string>', '</dict>', '</plist>', '');
  return lines.join('\n');
}
function parseDuration(v, def) { return p.parseDuration(v, def); }
function install(env, argv, out) {
  const dry = argv.indexOf('--dry-run') !== -1;
  const yes = argv.indexOf('--yes') !== -1;
  if (!dry && process.platform !== 'darwin') { out.error('only macOS is supported'); return 1; }
  // Dry-run never touches the real home: it writes into a fresh unique temp dir.
  const dshHome = dry ? fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-daemon-lite-dryrun-')) : p.resolveDshHome(env);
  const e = Object.assign({}, env, { DSH_HOME: dshHome });
  const paths = p.statePaths(e);
  const targetPlist = p.plistPath(e);
  let dshBin;
  try { dshBin = p.resolveDshBin(e); }
  catch (err) {
    out.error('cannot resolve dsh executable; set DSH_DAEMON_LITE_DSH_BIN (' + err.message + ')');
    return 1;
  }
  const version = p.dshVersion(dshBin);
  if (!yes && version && /^0\./.test(version) && p.supportsNoOpen(version) === false) {
    out.log('warning: dsh ' + version + ' does not support --no-open; omitting it');
  }
  const port = p.resolvePort(e, dshHome);
  const cfg = {
    version: 1,
    port: port,
    dshBin: dshBin,
    dshHome: dshHome,
    noOpen: version ? p.supportsNoOpen(version) : false,
    intervalMs: parseDuration(env.DSH_DAEMON_CHECK_INTERVAL, 10000),
    startupGraceMs: parseDuration(env.DSH_DAEMON_STARTUP_GRACE, 300000),
    failThreshold: parseInt(env.DSH_DAEMON_FAIL_THRESHOLD, 10) || 5,
    stopTimeoutMs: parseDuration(env.DSH_DAEMON_STOP_TIMEOUT, 10000),
    installedAt: new Date().toISOString(),
  };
  const plist = generatePlist(e, paths, cfg);
  const dst = path.join(paths.dir, 'watchdog.js');
  const hadStateDir = fs.existsSync(paths.dir);
  const snapshot = function (file) {
    return fs.existsSync(file) ? { exists: true, data: fs.readFileSync(file) } : { exists: false };
  };
  const restore = function (file, snap) {
    try {
      if (snap.exists) fs.writeFileSync(file, snap.data);
      else fs.rmSync(file, { force: true });
    } catch (err) { /* best effort */ }
  };
  const hadLogDir = fs.existsSync(paths.logDir);
  const prior = [paths.config, paths.installed, paths.watchdog, targetPlist].map(snapshot);
  function rollback() {
    [paths.config, paths.installed, paths.watchdog, targetPlist].forEach(function (file, i) { restore(file, prior[i]); });
    if (!hadStateDir) { try { fs.rmSync(paths.dir, { recursive: true, force: true }); } catch (err) { /* best effort */ } }
    else if (!hadLogDir) { try { fs.rmSync(paths.logDir, { recursive: true, force: true }); } catch (err) { /* best effort */ } }
  }
  try {
    ensureDir(paths.dir);
    ensureDir(paths.logDir);
    copyWatchdog(e, paths);
    fs.writeFileSync(paths.config, JSON.stringify(cfg, null, 2) + '\n');
    fs.writeFileSync(paths.installed, new Date().toISOString());
    if (dry) {
      out.log('[dry-run] state dir: ' + paths.dir);
      out.log('[dry-run] config:    ' + paths.config);
      out.log('[dry-run] watchdog:  ' + dst);
      out.log('[dry-run] plist:     ' + targetPlist);
      out.log('[dry-run] --- plist ---');
      out.log(plist.trimEnd());
      out.log('[dry-run] --- config ---');
      out.log(JSON.stringify(cfg, null, 2));
      return 0;
    }
    ensureDir(path.dirname(targetPlist));
    fs.writeFileSync(targetPlist, plist);
    const unload = launchctl(e, ['unload', targetPlist]);
    if (procFailed(unload) && !/Service cannot be found|No such process|Could not find service/i.test(procDetail(unload))) {
      throw new Error('launchctl unload failed: ' + procDetail(unload));
    }
    const load = launchctl(e, ['load', targetPlist]);
    if (procFailed(load)) throw new Error('launchctl load failed: ' + procDetail(load));
  } catch (err) {
    rollback();
    out.error(err.message);
    return 1;
  }
  out.log('installed dsh-daemon-lite');
  out.log('  state:    ' + paths.dir);
  out.log('  plist:    ' + targetPlist);
  out.log('  port:     ' + port);
  out.log('  dsh:      ' + dshBin + (version ? ' (' + version + ')' : ''));
  out.log('  watchdog: ' + dst);
  return 0;
}
function uninstall(env, out) {
  const paths = p.statePaths(env);
  const targetPlist = p.plistPath(env);
  let partial = false;
  if (process.platform === 'darwin') {
    const r = launchctl(env, ['unload', targetPlist]);
    if (procFailed(r) && !/Service cannot be found|No such process|Could not find service/i.test(procDetail(r))) {
      out.error('launchctl unload failed: ' + procDetail(r));
      return 1;
    }
  }
  try { fs.unlinkSync(targetPlist); } catch (e) {}
  // Ask the already-running watchdog to stop web, then remove state anyway.
  const wdPath = path.join(paths.dir, 'watchdog.js');
  if (fs.existsSync(wdPath)) {
    const r = cp.spawnSync(process.execPath, [wdPath, '--stop'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: cmdTimeout(env, 10000),
    });
    if (r.stdout) out.log(r.stdout.trimEnd());
    if (procFailed(r)) {
      out.error('watchdog --stop failed: ' + procDetail(r));
      partial = true;
    }
  }
  try { fs.rmSync(paths.dir, { recursive: true, force: true }); } catch (e) { out.error('cannot remove ' + paths.dir + ': ' + e.message); return 1; }
  out.log(partial ? 'uninstalled dsh-daemon-lite (partial: web server may still be running)' : 'uninstalled dsh-daemon-lite');
  return partial ? 1 : 0;
}
function runWatchdogCli(env, args, out) {
  const paths = p.statePaths(env);
  const wdPath = path.join(paths.dir, 'watchdog.js');
  if (!fs.existsSync(wdPath)) { out.error('not installed; run install first'); return 1; }
  const r = cp.spawnSync(process.execPath, [wdPath].concat(args), {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: cmdTimeout(env, 15000),
  });
  if (r.stdout) out.log(r.stdout.trimEnd());
  if (r.error) { out.error('watchdog command failed: ' + procDetail(r)); return 1; }
  if (r.stderr) out.error(r.stderr.trimEnd());
  return r.status == null ? 1 : r.status;
}
function main(argv, env, out) {
  const args = (argv || process.argv.slice(2)).slice();
  const cmd = args.shift() || 'help';
  if (cmd === 'help' || cmd === '-h' || cmd === '--help') { out.log(usage()); return 0; }
  if (cmd === 'install') return install(env, args, out);
  if (cmd === 'uninstall') return uninstall(env, out);
  if (cmd === 'status' || cmd === 'start' || cmd === 'stop' || cmd === 'restart' || cmd === 'logs') {
    const flag = cmd === 'logs' ? '--logs' : '--' + cmd;
    return runWatchdogCli(env, [flag].concat(args), out);
  }
  out.error('unknown command: ' + cmd + '\n\n' + usage());
  return 2;
}
if (require.main === module) {
  const out = { log: function (s) { console.log(s); }, error: function (s) { console.error(s); } };
  process.exitCode = main(process.argv.slice(2), process.env, out);
}
module.exports = { main, install, uninstall, generatePlist, usage, launchctl, runWatchdogCli };
