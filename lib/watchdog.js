'use strict';
// Standalone supervisor for dsh web. Copied verbatim into $DSH_HOME/daemon-lite
// by `dsh-daemon-lite install`; it imports nothing from this package at runtime.
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const net = require('node:net');

const STATE_DIR = process.env.DSH_DAEMON_LITE_STATE_DIR
  ? path.resolve(process.env.DSH_DAEMON_LITE_STATE_DIR)
  : __dirname;
const CONFIG_PATH = process.env.DSH_DAEMON_LITE_CONFIG || path.join(STATE_DIR, 'config.json');
let config = {};
try { config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch (e) { /* defaults */ }

const PORT = Number(config.port) || 3080;
const DSH_BIN = String(config.dshBin || '');
const DSH_HOME = String(config.dshHome || '');
const NO_OPEN = !!config.noOpen;
const INTERVAL_MS = Number(config.intervalMs) || 10000;
const STARTUP_GRACE_MS = Number(config.startupGraceMs) || 300000;
const FAIL_THRESHOLD = Number(config.failThreshold) || 5;
const STOP_TIMEOUT_MS = Number(config.stopTimeoutMs) || 10000;
const PROBE_TIMEOUT_MS = Math.min(5000, INTERVAL_MS);
const SLEEP_GAP_MS = 90000;
const MIN_RESTART_GAP_MS = 3000;

const WATCHDOG_PID = path.join(STATE_DIR, 'watchdog.pid');
const WEB_PID = path.join(STATE_DIR, 'web.pid');
const WEB_STARTED = path.join(STATE_DIR, 'web.started');
const INSTALLED = path.join(STATE_DIR, 'installed');
const STOPPED = path.join(STATE_DIR, 'stopped');
const LOG_DIR = path.join(STATE_DIR, 'logs');
const WATCHDOG_LOG = path.join(LOG_DIR, 'watchdog.log');
const WEB_LOG = path.join(LOG_DIR, 'dsh-web.log');

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
function log(msg) {
  const line = '[' + new Date().toISOString() + '] [watchdog] ' + msg + '\n';
  try { fs.mkdirSync(LOG_DIR, { recursive: true }); fs.appendFileSync(WATCHDOG_LOG, line); } catch (e) {}
  console.log(line.trimEnd());
}
function readPid(file) {
  try { const n = parseInt(fs.readFileSync(file, 'utf8').trim(), 10); return n > 0 ? n : 0; }
  catch (e) { return 0; }
}
function alive(pid) {
  if (!(pid > 0)) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e && e.code === 'EPERM'; }
}
function commandOf(pid) {
  try {
    if (process.platform === 'linux') {
      return fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split(String.fromCharCode(0)).join(' ');
    }
    if (process.platform === 'win32') {
      return cp.execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        'Get-CimInstance Win32_Process -Filter "ProcessId=' + pid + '" | Select-Object -ExpandProperty CommandLine'],
        { encoding: 'utf8', windowsHide: true, timeout: 8000 });
    }
    return cp.execFileSync('ps', ['-p', String(pid), '-o', 'command='],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
  } catch (e) { return ''; }
}
// Identity check before any kill: a recycled PID must never be killed.
function isDshWebProcess(pid) {
  if (!(pid && alive(pid))) return false;
  const cmd = commandOf(pid);
  if (!cmd) return null;
  if (DSH_BIN && cmd.indexOf(DSH_BIN) !== -1) return true;
  return cmd.indexOf('bin.js') !== -1 && cmd.indexOf(' web') !== -1 && cmd.indexOf('--port') !== -1;
}
function isWatchdogProcess(pid) {
  if (!(pid && alive(pid))) return false;
  const cmd = commandOf(pid);
  return !!cmd && cmd.indexOf('watchdog.js') !== -1;
}
function portListening() {
  return new Promise(function (resolve) {
    const sock = net.connect({ host: '127.0.0.1', port: PORT });
    let settled = false;
    function done(v) {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch (e) {}
      resolve(v);
    }
    sock.setTimeout(1000);
    sock.once('connect', function () { done(true); });
    sock.once('timeout', function () { done(false); });
    sock.once('error', function () { done(false); });
  });
}
async function waitPortFree(ms) {
  const deadline = Date.now() + ms;
  while (await portListening()) {
    if (Date.now() >= deadline) return false;
    await sleep(250);
  }
  return true;
}
function listenerPid() {
  try {
    if (process.platform === 'win32') {
      const out = cp.execFileSync('netstat', ['-ano'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
      let hit = null;
      out.split(String.fromCharCode(10)).forEach(function (line) {
        if (line.indexOf(':' + PORT) === -1 || line.indexOf('LISTENING') === -1) return;
        const cols = line.trim().split(/\s+/);
        const n = parseInt(cols[cols.length - 1], 10);
        if (n > 0) hit = n;
      });
      return hit;
    }
    const out = cp.execFileSync('lsof', ['-nP', '-ti', 'tcp:' + PORT, '-sTCP:LISTEN'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
    const pids = String(out).split(String.fromCharCode(10)).map(function (v) { return parseInt(v.trim(), 10); })
      .filter(function (n) { return n > 0; });
    return pids.length ? pids[0] : null;
  } catch (e) { return null; }
}
async function httpStatus(p) {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(function () { ctrl.abort(); }, PROBE_TIMEOUT_MS);
    let res;
    try { res = await fetch('http://127.0.0.1:' + PORT + p, { signal: ctrl.signal }); }
    finally { clearTimeout(t); }
    return res.status;
  } catch (e) { return 0; }
}
// Positive evidence from CORE endpoints only: no plugin route is involved.
async function coreProbe() {
  const m = await httpStatus('/manifest.webmanifest');
  if (m === 200) return { ok: true, code: 200 };
  const r = await httpStatus('/');
  if (r === 200 || r === 301 || r === 302 || r === 401 || r === 403) return { ok: true, code: r };
  return { ok: false, code: m || r };
}
function webUptimeMs() {
  const t = readPid(WEB_STARTED);
  return t ? Math.max(0, Date.now() - t) : 0;
}
function starting() {
  const pid = readPid(WEB_PID);
  if (!(pid && alive(pid))) return false;
  const up = webUptimeMs();
  return up > 0 && up < STARTUP_GRACE_MS;
}
async function stopWebServer(pid, quiet) {
  pid = pid || readPid(WEB_PID);
  if (!(pid && alive(pid))) return false;
  const identity = isDshWebProcess(pid);
  if (identity !== true) {
    if (!quiet) log('refusing to kill PID ' + pid + ': not verified as the tracked dsh web process');
    return false;
  }
  try { process.kill(pid, 'SIGTERM'); } catch (e) {}
  const free = await waitPortFree(STOP_TIMEOUT_MS);
  if (free) {
    if (!quiet) log('stopped web server PID ' + pid + ' (SIGTERM)');
    return true;
  }
  if (alive(pid) && isDshWebProcess(pid) === true) {
    try { process.kill(pid, 'SIGKILL'); } catch (e) {}
    await waitPortFree(2000);
    if (!quiet) log('stopped web server PID ' + pid + ' (SIGKILL after graceful timeout)');
  } else if (!quiet) {
    log('port still held after SIGTERM; PID ' + pid + ' is gone or not dsh web — not killing it');
  }
  return true;
}
async function killByPort(quiet) {
  const pid = listenerPid();
  if (pid && isDshWebProcess(pid)) {
    await stopWebServer(pid, quiet);
    return true;
  }
  if (pid && !quiet) log('port ' + PORT + ' is held by PID ' + pid + ' (not dsh web) — leaving it alone');
  return false;
}
let launchInFlight = null;
async function launch() {
  if (launchInFlight) return launchInFlight;
  launchInFlight = doLaunch();
  try { return await launchInFlight; } finally { launchInFlight = null; }
}
async function doLaunch() {
  const last = readPid(WEB_STARTED);
  if (last && Date.now() - last < MIN_RESTART_GAP_MS) {
    log('launch skipped: web was launched ' + Math.round((Date.now() - last) / 1000) + 's ago');
    return false;
  }
  await stopWebServer(readPid(WEB_PID), true);
  try { fs.unlinkSync(WEB_PID); } catch (e) {}
  try { fs.mkdirSync(LOG_DIR, { recursive: true }); } catch (e) {}
  try { fs.writeFileSync(WEB_STARTED, String(Date.now())); } catch (e) {}
  if (!DSH_BIN || !/\.js$|\.cjs$|\.mjs$/.test(DSH_BIN)) {
    log('dsh entry is not JavaScript (' + DSH_BIN + ') — refusing to spawn; reinstall dsh-daemon-lite');
    return false;
  }
  let fd = -1;
  try { fd = fs.openSync(WEB_LOG, 'a'); } catch (e) { log('cannot open web log: ' + e.message); }
  const args = [DSH_BIN, 'web', '--port', String(PORT)];
  if (NO_OPEN) args.push('--no-open');
  const env = Object.assign({}, process.env);
  if (DSH_HOME) env.DSH_HOME = DSH_HOME;
  env.PATH = path.dirname(process.execPath) + path.delimiter + (env.PATH || '');
  let child;
  try {
    child = cp.spawn(process.execPath, args, {
      cwd: DSH_HOME || STATE_DIR,
      env: env,
      stdio: ['ignore', fd, fd],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
  } catch (e) { log('spawn failed: ' + e.message); return false; }
  child.on('error', function (e) { log('dsh web error: ' + e.message); });
  if (fd >= 0) { try { fs.closeSync(fd); } catch (e) {} }
  if (child.pid) {
    try { fs.writeFileSync(WEB_PID, String(child.pid)); } catch (e) {}
  }
  if (child.unref) child.unref();
  log('launched dsh web (PID ' + (child.pid || '?') + ', port ' + PORT + ')');
  return true;
}
async function waitForHealthy(deadlineMs, onTick) {
  const t0 = Date.now();
  let lastReport = 0;
  for (;;) {
    if ((await coreProbe()).ok) return { ok: true, died: false, ms: Date.now() - t0 };
    const pid = readPid(WEB_PID);
    if (!(pid && alive(pid))) return { ok: false, died: true, ms: Date.now() - t0 };
    const elapsed = Date.now() - t0;
    if (elapsed >= deadlineMs) return { ok: false, died: false, ms: elapsed };
    if (onTick && elapsed - lastReport >= 10000) { lastReport = elapsed; onTick(elapsed, pid); }
    await sleep(1000);
  }
}
function adoptListener() {
  const tracked = readPid(WEB_PID);
  if (tracked && alive(tracked)) return;
  const lp = listenerPid();
  if (lp && isDshWebProcess(lp)) {
    try { fs.writeFileSync(WEB_PID, String(lp)); } catch (e) {}
    try { fs.writeFileSync(WEB_STARTED, String(Date.now())); } catch (e) {}
    log('adopted dsh web on port ' + PORT + ' (PID ' + lp + ')');
  }
}
async function statusText() {
  const out = [];
  out.push('dsh-daemon-lite status');
  out.push('  state dir: ' + STATE_DIR);
  out.push('  port:      ' + PORT + '  (probe: /manifest.webmanifest, /)');
  out.push('  installed: ' + (fs.existsSync(INSTALLED) ? 'yes' : 'no'));
  const wp = readPid(WATCHDOG_PID);
  out.push('  watchdog:  ' + (wp ? (alive(wp) ? 'running (PID ' + wp + ')' : 'stale PID ' + wp) : 'not running'));
  const wpid = readPid(WEB_PID);
  const up = webUptimeMs();
  const ok = (await coreProbe()).ok;
  out.push('  web:       ' + (ok ? 'healthy' : 'unhealthy') +
    (wpid ? ' (PID ' + wpid + ', ' + (alive(wpid) ? 'alive' : 'dead') + ', up ' + Math.round(up / 1000) + 's)' : ''));
  if (fs.existsSync(STOPPED)) out.push('  paused:    yes (run start to resume)');
  out.push('  logs:      ' + WEB_LOG + ', ' + WATCHDOG_LOG);
  return out.join('\n');
}
async function startWeb() {
  try { fs.unlinkSync(STOPPED); } catch (e) {}
  const wp = readPid(WATCHDOG_PID);
  if (!(wp && alive(wp) && isWatchdogProcess(wp))) {
    try {
      const fd = fs.openSync(WATCHDOG_LOG, 'a');
      const child = cp.spawn(process.execPath, [__filename], {
        cwd: STATE_DIR, stdio: ['ignore', fd, fd],
        detached: process.platform !== 'win32', windowsHide: true,
      });
      if (child.unref) child.unref();
      if (fd >= 0) fs.closeSync(fd);
      console.log('watchdog started (PID ' + child.pid + ')');
    } catch (e) { console.log('failed to start watchdog: ' + e.message); }
  }
  if ((await coreProbe()).ok) { console.log('web server already healthy'); return 0; }
  const launched = await launch();
  if (!launched) console.log('recent launch in progress; waiting for it');
  const res = await waitForHealthy(STARTUP_GRACE_MS, function (elapsed, pid) {
    console.log('  ... starting (' + Math.round(elapsed / 1000) + 's/' + Math.round(STARTUP_GRACE_MS / 1000) + 's, PID ' + pid + ')');
  });
  console.log(res.ok ? 'dsh web healthy on port ' + PORT + ' after ' + Math.round(res.ms / 1000) + 's'
    : (res.died ? 'dsh web exited during startup' : 'dsh web still starting after ' + Math.round(res.ms / 1000) + 's'));
  return res.ok ? 0 : 1;
}
async function stopWeb() {
  try { fs.mkdirSync(STATE_DIR, { recursive: true }); } catch (e) {}
  try { fs.writeFileSync(STOPPED, new Date().toISOString()); } catch (e) {}
  let stopped = false;
  const pid = readPid(WEB_PID);
  if (pid && alive(pid)) stopped = await stopWebServer(pid);
  if (await portListening()) stopped = (await killByPort()) || stopped;
  try { fs.unlinkSync(WEB_PID); } catch (e) {}
  try { fs.unlinkSync(WEB_STARTED); } catch (e) {}
  console.log(stopped ? 'web server stopped; watchdog paused' : 'no web server running; watchdog paused');
  return 0;
}
async function restartWeb() {
  try { fs.unlinkSync(STOPPED); } catch (e) {}
  await stopWebServer(readPid(WEB_PID));
  if (await portListening()) await killByPort();
  const launched = await launch();
  if (!launched) return 1;
  const res = await waitForHealthy(STARTUP_GRACE_MS);
  console.log(res.ok ? 'dsh web healthy after restart' : 'dsh web did not become healthy after restart');
  return res.ok ? 0 : 1;
}
function readLogTail(file, n) {
  try {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    return lines.slice(-n);
  } catch (e) { return []; }
}
function printLogs(args) {
  const a = args || [];
  let n = 50;
  const only = [];
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '-n' || a[i] === '--lines') { const v = parseInt(a[++i], 10); if (v > 0) n = Math.min(v, 10000); }
    else if (/^-[0-9]+$/.test(a[i])) n = Math.min(parseInt(a[i].slice(1), 10), 10000);
    else if (a[i] === '--web') only.push('web');
    else if (a[i] === '--watchdog') only.push('watchdog');
    else { console.log('unknown logs option: ' + a[i]); return 2; }
  }
  const want = only.length ? only : ['web', 'watchdog'];
  if (want.indexOf('web') !== -1) {
    console.log('--- dsh-web.log (last ' + n + ') ---');
    readLogTail(WEB_LOG, n).forEach(function (l) { console.log('  | ' + l); });
  }
  if (want.indexOf('watchdog') !== -1) {
    console.log('--- watchdog.log (last ' + n + ') ---');
    readLogTail(WATCHDOG_LOG, n).forEach(function (l) { console.log('  | ' + l); });
  }
  return 0;
}
function shutdown() {
  try { fs.unlinkSync(WATCHDOG_PID); } catch (e) {}
  process.exit(0);
}
async function mainLoop() {
  const existing = readPid(WATCHDOG_PID);
  if (existing && existing !== process.pid && alive(existing) && isWatchdogProcess(existing)) {
    log('another watchdog is already running (PID ' + existing + ')');
    process.exit(0);
  }
  if (existing && alive(existing)) log('stale watchdog PID ' + existing + ' — taking over');
  try { fs.writeFileSync(WATCHDOG_PID, String(process.pid)); } catch (e) {}
  if (readPid(WATCHDOG_PID) !== process.pid) process.exit(0);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  if (process.platform !== 'win32') process.on('SIGHUP', shutdown);
  log('watchdog started (PID ' + process.pid + ', port ' + PORT + ')');
  if (fs.existsSync(STOPPED)) log('web server manually stopped; monitoring paused');
  else if ((await coreProbe()).ok) log('web server already healthy');
  else { log('web server not healthy; launching'); await launch(); }
  let failures = 0;
  let last = Date.now();
  let tickBusy = false;
  setInterval(async function () {
    if (tickBusy) return;
    tickBusy = true;
    try {
      if (!fs.existsSync(INSTALLED)) { log('install marker removed; exiting'); shutdown(); return; }
      if (fs.existsSync(STOPPED)) { failures = 0; return; }
      const now = Date.now();
      const gap = now - last;
      last = now;
      if (gap > SLEEP_GAP_MS) { log('sleep/wake detected (gap ' + Math.round(gap / 1000) + 's); restarting web'); await launch(); failures = 0; return; }
      if ((await coreProbe()).ok) { failures = 0; adoptListener(); return; }
      if (starting()) { failures = 0; return; }
      const pid = readPid(WEB_PID);
      if (!(pid && alive(pid))) { log('tracked web process is gone; restarting'); await launch(); failures = 0; return; }
      failures++;
      if (failures >= FAIL_THRESHOLD) {
        log('web failed ' + failures + ' consecutive probes; restarting');
        await launch();
        failures = 0;
      }
    } catch (e) { log('tick failed: ' + (e && e.message)); }
    finally { tickBusy = false; }
  }, INTERVAL_MS);
}

const argv = process.argv.slice(2);
if (require.main === module) {
  (async function () {
    try {
      if (argv.indexOf('--status') !== -1) { console.log(await statusText()); process.exit(0); }
      else if (argv.indexOf('--start') !== -1) process.exit(await startWeb());
      else if (argv.indexOf('--stop') !== -1) process.exit(await stopWeb());
      else if (argv.indexOf('--restart') !== -1) process.exit(await restartWeb());
      else if (argv.indexOf('--logs') !== -1) process.exit(printLogs(argv.slice(argv.indexOf('--logs') + 1)));
      else { await mainLoop(); }
      // Daemon mode: mainLoop installed a setInterval; leave the event loop alive.
    } catch (e) { console.error(e && e.stack || e); process.exit(1); }
  })();
}
module.exports = {
  PORT, STATE_DIR, DSH_BIN, INSTALLED, STOPPED, WEB_PID, WATCHDOG_PID, WEB_LOG, WATCHDOG_LOG,
  readPid, alive, commandOf, isDshWebProcess, isWatchdogProcess, portListening, waitPortFree,
  listenerPid, httpStatus, coreProbe, webUptimeMs, starting, stopWebServer, killByPort,
  launch, waitForHealthy, adoptListener, statusText, startWeb, stopWeb, restartWeb, printLogs,
  shutdown, mainLoop, log, sleep,
};
