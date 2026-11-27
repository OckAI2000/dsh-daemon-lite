'use strict';
// Path/config discovery for dsh-daemon-lite. No dependencies outside node core.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const cp = require('node:child_process');

const LABEL = 'com.deepseek-ai.dsh-daemon-lite';

function shellHome(env) {
  try {
    const shell = (env && env.SHELL) || process.env.SHELL || '/bin/sh';
    const out = cp.execFileSync(shell, ['-c', 'printf %s "$HOME"'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000,
    });
    return String(out || '').trim();
  } catch (e) { return ''; }
}

function resolveDshHome(env) {
  env = env || process.env;
  // Process env wins: a shell may have a different HOME (sudo, cron, launchd).
  if (env.DSH_HOME) return path.resolve(env.DSH_HOME);
  if (env.HOME) return path.resolve(env.HOME);
  const sh = shellHome(env);
  if (sh) return path.resolve(sh);
  return os.homedir();
}

function resolveUserHome(env) {
  env = env || process.env;
  if (env.HOME) return path.resolve(env.HOME);
  const sh = shellHome(env);
  if (sh) return path.resolve(sh);
  return os.homedir();
}

function which(name, env) {
  const parts = String(((env && env.PATH) || process.env.PATH || '')).split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? ['.cmd', '.exe', ''] : [''];
  for (const dir of parts) {
    for (const ext of exts) {
      const p = path.join(dir, name + ext);
      try { if (fs.statSync(p).isFile()) return p; } catch (e) { /* not found */ }
    }
  }
  return null;
}

function resolveDshBin(env) {
  env = env || process.env;
  const found = env.DSH_DAEMON_LITE_DSH_BIN || which('dsh', env) || which('dsh.cmd', env);
  if (!found) throw new Error('cannot find dsh executable on PATH (set DSH_DAEMON_LITE_DSH_BIN)');
  try { return fs.realpathSync(found); } catch (e) { return path.resolve(found); }
}

// Read the port from dsh web's own Cordis patch layer, not from unrelated
// plugin config. The row is `- id: webserver` with `config: { port: <n> }`.
// `!!js` expressions are deliberately ignored: they are startup flag fallbacks
// and cannot be evaluated here, so the caller falls back to 3080.
function readWebserverPort(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return 0; }
  const lines = text.split(/\r?\n/);
  function indent(line) {
    const m = line.match(/^ */);
    return m ? m[0].length : 0;
  }
  for (let i = 0; i < lines.length; i++) {
    const id = lines[i].match(/^\s*(?:-\s*)?id:\s*['"]?webserver['"]?\s*(?:#.*)?$/);
    if (!id) continue;
    const rowIndent = indent(lines[i]);
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j];
      const ind = indent(line);
      if (ind <= rowIndent && /^\s*-\s+\S/.test(line)) break;
      if (!/^\s*config:\s*(?:#.*)?$/.test(line) || ind <= rowIndent) continue;
      for (let k = j + 1; k < lines.length; k++) {
        const cfg = lines[k];
        if (!cfg.trim() || /^\s*#/.test(cfg)) continue;
        if (indent(cfg) <= ind) break;
        const pm = cfg.match(/^\s*port:\s*(\d{1,5})\s*(?:#.*)?$/);
        if (pm) {
          const n = Number(pm[1]);
          if (n > 0 && n < 65536) return n;
        }
      }
      break;
    }
  }
  return 0;
}

function resolvePort(env, dshHome) {
  env = env || process.env;
  if (env.DSH_WEB_PORT && /^\d+$/.test(String(env.DSH_WEB_PORT))) return Number(env.DSH_WEB_PORT);
  const candidates = [
    path.join(dshHome, 'profiles', 'web', 'cordis.patch.yml'),
    path.join(dshHome, 'cordis.patch.yml'),
  ];
  for (const file of candidates) {
    const port = readWebserverPort(file);
    if (port) return port;
  }
  return 3080;
}

function stateDir(env) {
  env = env || process.env;
  return env.DSH_DAEMON_LITE_STATE_DIR
    ? path.resolve(env.DSH_DAEMON_LITE_STATE_DIR)
    : path.join(resolveDshHome(env), 'daemon-lite');
}

function plistPath(env) {
  env = env || process.env;
  return env.DSH_DAEMON_LITE_PLIST
    ? path.resolve(env.DSH_DAEMON_LITE_PLIST)
    : path.join(resolveUserHome(env), 'Library', 'LaunchAgents', LABEL + '.plist');
}

function statePaths(env) {
  const dir = stateDir(env);
  return {
    dir,
    config: path.join(dir, 'config.json'),
    watchdog: path.join(dir, 'watchdog.js'),
    watchdogPid: path.join(dir, 'watchdog.pid'),
    webPid: path.join(dir, 'web.pid'),
    webStarted: path.join(dir, 'web.started'),
    installed: path.join(dir, 'installed'),
    stopped: path.join(dir, 'stopped'),
    logDir: path.join(dir, 'logs'),
    watchdogLog: path.join(dir, 'logs', 'watchdog.log'),
    webLog: path.join(dir, 'logs', 'dsh-web.log'),
  };
}

function parseDuration(v, def) {
  if (!v) return def;
  const m = String(v).trim().match(/^(\d+)\s*(ms|s|m|h|d)?$/i);
  if (!m) return def;
  const n = parseInt(m[1], 10);
  const mult = { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 };
  return n * (mult[String(m[2] || 'ms').toLowerCase()] || 1);
}

function supportsNoOpen(version) {
  const m = String(version || '').trim().match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
  if (!m) return false;
  const nums = [Number(m[1]), Number(m[2]), Number(m[3])];
  const base = [0, 1, 0];
  for (let i = 0; i < 3; i++) {
    if (nums[i] !== base[i]) return nums[i] > base[i];
  }
  // 0.1.0-rc.8 is the first version with --no-open; plain 0.1.0 is later.
  if (!m[4]) return true;
  const pre = m[4].split('.');
  if (pre[0] !== 'rc') return false;
  return Number(pre[1] || 0) >= 8;
}

function dshVersion(dshBin) {
  try {
    const out = cp.execFileSync(process.execPath, [dshBin, '--version'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 8000,
    });
    return String(out || '').trim().split(/\s+/)[0] || '';
  } catch (e) { return ''; }
}

module.exports = {
  LABEL, shellHome, resolveDshHome, resolveUserHome, which, resolveDshBin,
  resolvePort, stateDir, plistPath, statePaths, parseDuration, supportsNoOpen, dshVersion,
};
