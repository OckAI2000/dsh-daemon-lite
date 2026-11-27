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
  const pathValue = env && Object.prototype.hasOwnProperty.call(env, 'PATH')
    ? env.PATH
    : process.env.PATH;
  const parts = String(pathValue || '').split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? ['.cmd', '.exe', ''] : [''];
  for (const dir of parts) {
    for (const ext of exts) {
      const p = path.join(dir, name + ext);
      try {
        if (!fs.statSync(p).isFile()) continue;
        fs.accessSync(p, fs.constants.X_OK);
        return p;
      } catch (e) { /* not found */ }
    }
  }
  return null;
}

function validPort(v) {
  const s = String(v == null ? '' : v).trim();
  if (!/^\d+$/.test(s)) return 0;
  const n = Number(s);
  return n > 0 && n < 65536 ? n : 0;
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
    const m = line.match(/^[ \t]*/);
    return m ? m[0].length : 0;
  }
  function stripComment(line) {
    return line.replace(/(?:\s+#.*)?$/, '');
  }
  function unquote(value) {
    const v = value.trim().replace(/(?:\s+#.*)?$/, '').trim();
    if (v.length >= 2 && ((v[0] === '\'' && v[v.length - 1] === '\'') || (v[0] === '"' && v[v.length - 1] === '"'))) {
      return v.slice(1, -1);
    }
    return v;
  }
  function portFromValue(value) {
    const v = value.trim();
    if (!v.startsWith('{') || !v.endsWith('}')) return 0;
    for (const entry of v.slice(1, -1).split(',')) {
      const m = entry.match(/^[ \t]*(?:'port'|"port"|port):[ \t]*([^,}]+)/i);
      if (!m) continue;
      const n = validPort(unquote(m[1]));
      if (n) return n;
    }
    return 0;
  }
  for (let i = 0; i < lines.length; i++) {
    const id = stripComment(lines[i]).match(/^[ \t]*(?:-[ \t]+)?id:[ \t]*(?:'webserver'|"webserver"|webserver)[ \t]*$/);
    if (!id) continue;
    const rowIndent = indent(lines[i]);
    let childIndent = -1;
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j];
      if (!line.trim() || /^[ \t]*#/.test(line)) continue;
      const ind = indent(line);
      if (ind <= rowIndent) break;
      if (childIndent < 0) childIndent = ind;
      if (ind !== childIndent) continue;
      const cfg = stripComment(line).match(/^[ \t]*config:[ \t]*(.*)$/);
      if (!cfg) continue;
      const inline = portFromValue(cfg[1]);
      if (inline) return inline;
      if (cfg[1].trim()) continue;
      let blockScalarIndent = -1;
      let nestedIndent = -1;
      for (let k = j + 1; k < lines.length; k++) {
        const child = lines[k];
        if (!child.trim() || /^[ \t]*#/.test(child)) continue;
        const childInd = indent(child);
        if (childInd <= ind) break;
        if (nestedIndent < 0) nestedIndent = childInd;
        if (childInd !== nestedIndent) continue;
        if (/^[ \t]*[\w.-]+:[ \t]*[|>][-+]?[ \t]*$/.test(child)) {
          blockScalarIndent = childInd;
          continue;
        }
        if (blockScalarIndent >= 0 && childInd > blockScalarIndent) continue;
        const pm = stripComment(child).match(/^[ \t]*port:[ \t]*([^\s#]+)/i);
        if (!pm) continue;
        const n = validPort(unquote(pm[1]));
        if (n) return n;
      }
      break;
    }
  }
  return 0;
}

function resolvePort(env, dshHome) {
  env = env || process.env;
  const envPort = validPort(env.DSH_WEB_PORT);
  if (envPort) return envPort;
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
  const ms = n * (mult[String(m[2] || 'ms').toLowerCase()] || 1);
  if (!ms) return def;
  return Math.min(2147483647, Math.max(1000, ms));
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
  LABEL, shellHome, resolveDshHome, resolveUserHome, which, validPort, resolveDshBin,
  resolvePort, stateDir, plistPath, statePaths, parseDuration, supportsNoOpen, dshVersion,
};
