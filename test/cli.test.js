'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const p = require('../lib/paths');
const cli = require('../lib/cli');

function tmpdir(label) { return fs.mkdtempSync(path.join(os.tmpdir(), label)); }
function sink() {
  const logs = [];
  const errors = [];
  return {
    logs: logs,
    errors: errors,
    log: function (s) { logs.push(String(s)); },
    error: function (s) { errors.push(String(s)); },
  };
}
function baseEnv(extra) {
  const home = tmpdir('dsh-lite-home-');
  const state = tmpdir('dsh-lite-state-');
  const env = Object.assign({
    DSH_HOME: home,
    HOME: home,
    PATH: '',
    SHELL: '/bin/sh',
    DSH_DAEMON_LITE_STATE_DIR: state,
    DSH_DAEMON_LITE_DSH_BIN: process.execPath,
  }, extra || {});
  return { env: env, home: home, state: state };
}
function fakeBin(dir, name, body) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, body);
  fs.chmodSync(file, 0o755);
  return file;
}
function withPlatform(value, fn) {
  const desc = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: value, configurable: true });
  try { return fn(); } finally { Object.defineProperty(process, 'platform', desc); }
}

test('install --dry-run never deletes the parent of the state dir', function () {
  const parent = tmpdir('dsh-lite-canary-');
  const canary = path.join(parent, 'canary.txt');
  fs.writeFileSync(canary, 'keep me');
  const out = sink();
  const env = {
    DSH_HOME: path.join(parent, 'dsh-home'),
    HOME: path.join(parent, 'user-home'),
    PATH: '',
    SHELL: '/bin/sh',
    DSH_DAEMON_LITE_STATE_DIR: path.join(parent, 'state'),
    DSH_DAEMON_LITE_DSH_BIN: process.execPath,
  };
  assert.equal(cli.install(env, ['--dry-run', '--yes'], out), 0);
  assert.equal(fs.readFileSync(canary, 'utf8'), 'keep me');
  assert.ok(fs.existsSync(parent), 'parent temp dir must survive');
  assert.match(out.logs.join('\n'), /\[dry-run\] state dir: /);
  fs.rmSync(parent, { recursive: true, force: true });
});

test('install --dry-run defaults DSH_HOME to a unique temp dir, not the real home', function () {
  const parent = tmpdir('dsh-lite-canary2-');
  const canary = path.join(parent, 'canary.txt');
  fs.writeFileSync(canary, 'keep me');
  const out = sink();
  const env = {
    DSH_HOME: path.join(parent, 'real-home'),
    HOME: path.join(parent, 'real-home'),
    PATH: '',
    SHELL: '/bin/sh',
    DSH_DAEMON_LITE_DSH_BIN: process.execPath,
  };
  assert.equal(cli.install(env, ['--dry-run', '--yes'], out), 0);
  assert.equal(fs.readFileSync(canary, 'utf8'), 'keep me');
  assert.equal(fs.existsSync(path.join(parent, 'real-home', 'daemon-lite')), false);
  const stateLine = out.logs.find(function (l) { return l.indexOf('[dry-run] state dir: ') === 0; });
  assert.ok(stateLine, 'dry-run must report its state dir');
  const stateDir = stateLine.slice('[dry-run] state dir: '.length);
  assert.equal(stateDir.indexOf(os.tmpdir()), 0);
  assert.equal(stateDir.indexOf(parent), -1);
  const cfg = JSON.parse(fs.readFileSync(path.join(stateDir, 'config.json'), 'utf8'));
  assert.equal(cfg.dshHome, path.dirname(stateDir));
  fs.rmSync(stateDir, { recursive: true, force: true });
  fs.rmSync(path.dirname(stateDir), { recursive: true, force: true });
  fs.rmSync(parent, { recursive: true, force: true });
});

test('install reports the real dsh bin variable when resolution fails', function () {
  const empty = tmpdir('dsh-lite-empty-path-');
  const b = baseEnv({ DSH_DAEMON_LITE_DSH_BIN: undefined, PATH: empty });
  const out = sink();
  assert.equal(cli.install(b.env, ['--dry-run', '--yes'], out), 1);
  assert.match(out.errors.join('\n'), /DSH_DAEMON_LITE_DSH_BIN/);
  assert.equal(fs.existsSync(b.state), true);
  assert.equal(fs.readdirSync(b.state).length, 0);
  fs.rmSync(empty, { recursive: true, force: true });
  fs.rmSync(b.home, { recursive: true, force: true });
  fs.rmSync(b.state, { recursive: true, force: true });
});

test('install checks platform before writing anything', function () {
  const b = baseEnv({ DSH_DAEMON_LITE_PLIST: path.join(tmpdir('dsh-lite-plist-'), 'x.plist') });
  const plistDir = path.dirname(b.env.DSH_DAEMON_LITE_PLIST);
  const out = sink();
  const code = withPlatform('linux', function () { return cli.install(b.env, [], out); });
  assert.equal(code, 1);
  assert.match(out.errors.join('\n'), /only macOS is supported/);
  assert.deepEqual(fs.readdirSync(b.state), []);
  assert.equal(fs.existsSync(b.env.DSH_DAEMON_LITE_PLIST), false);
  fs.rmSync(plistDir, { recursive: true, force: true });
  fs.rmSync(b.home, { recursive: true, force: true });
  fs.rmSync(b.state, { recursive: true, force: true });
});

test('install rolls back state and plist when launchctl load fails', function (t) {
  if (process.platform !== 'darwin') { t.skip('launchctl path is macOS-only'); return; }
  const bin = tmpdir('dsh-lite-bin-');
  const launchctl = fakeBin(bin, 'launchctl', '#!/bin/sh\ncase "$1" in\n  unload) exit 0 ;;\n  load) echo "boom: cannot load" >&2; exit 5 ;;\nesac\nexit 0\n');
  const plistDir = tmpdir('dsh-lite-plist-');
  const plistFile = path.join(plistDir, 'nested', 'deep', p.LABEL + '.plist');
  const b = baseEnv({
    DSH_DAEMON_LITE_LAUNCHCTL: launchctl,
    DSH_DAEMON_LITE_PLIST: plistFile,
  });
  const out = sink();
  assert.equal(cli.install(b.env, ['--yes'], out), 1);
  assert.match(out.errors.join('\n'), /launchctl load failed: boom: cannot load/);
  assert.equal(fs.existsSync(path.join(b.state, 'config.json')), false);
  assert.equal(fs.existsSync(path.join(b.state, 'watchdog.js')), false);
  assert.equal(fs.existsSync(plistFile), false);
  fs.rmSync(bin, { recursive: true, force: true });
  fs.rmSync(plistDir, { recursive: true, force: true });
  fs.rmSync(b.home, { recursive: true, force: true });
  fs.rmSync(b.state, { recursive: true, force: true });
});

test('install restores a pre-existing plist when launchctl load fails', function (t) {
  if (process.platform !== 'darwin') { t.skip('launchctl path is macOS-only'); return; }
  const bin = tmpdir('dsh-lite-bin2-');
  const launchctl = fakeBin(bin, 'launchctl', '#!/bin/sh\ncase "$1" in\n  unload) exit 0 ;;\n  load) echo "nope" >&2; exit 1 ;;\nesac\nexit 0\n');
  const plistDir = tmpdir('dsh-lite-plist2-');
  const plistFile = path.join(plistDir, p.LABEL + '.plist');
  fs.writeFileSync(plistFile, 'OLD PLIST');
  const b = baseEnv({ DSH_DAEMON_LITE_LAUNCHCTL: launchctl, DSH_DAEMON_LITE_PLIST: plistFile });
  const out = sink();
  assert.equal(cli.install(b.env, ['--yes'], out), 1);
  assert.equal(fs.readFileSync(plistFile, 'utf8'), 'OLD PLIST');
  fs.rmSync(bin, { recursive: true, force: true });
  fs.rmSync(plistDir, { recursive: true, force: true });
  fs.rmSync(b.home, { recursive: true, force: true });
  fs.rmSync(b.state, { recursive: true, force: true });
});

test('install restores pre-existing state files when launchctl load fails', function (t) {
  if (process.platform !== 'darwin') { t.skip('launchctl path is macOS-only'); return; }
  const bin = tmpdir('dsh-lite-bin6-');
  const launchctl = fakeBin(bin, 'launchctl', '#!/bin/sh\ncase "$1" in\n  unload) exit 0 ;;\n  load) echo "boom" >&2; exit 4 ;;\nesac\nexit 0\n');
  const plistDir = tmpdir('dsh-lite-plist6-');
  const b = baseEnv({ DSH_DAEMON_LITE_LAUNCHCTL: launchctl, DSH_DAEMON_LITE_PLIST: path.join(plistDir, 'x.plist') });
  const priorConfig = '{"version":1,"port":3999,"note":"user config"}\n';
  const priorInstalled = '2020-01-01T00:00:00.000Z\n';
  const priorWatchdog = 'console.log("old watchdog");\n';
  fs.writeFileSync(path.join(b.state, 'config.json'), priorConfig);
  fs.writeFileSync(path.join(b.state, 'installed'), priorInstalled);
  fs.writeFileSync(path.join(b.state, 'watchdog.js'), priorWatchdog);
  const out = sink();
  assert.equal(cli.install(b.env, ['--yes'], out), 1);
  assert.match(out.errors.join('\n'), /launchctl load failed: boom/);
  assert.equal(fs.readFileSync(path.join(b.state, 'config.json'), 'utf8'), priorConfig);
  assert.equal(fs.readFileSync(path.join(b.state, 'installed'), 'utf8'), priorInstalled);
  assert.equal(fs.readFileSync(path.join(b.state, 'watchdog.js'), 'utf8'), priorWatchdog);
  assert.equal(fs.existsSync(path.join(b.env.DSH_DAEMON_LITE_PLIST)), false);
  fs.rmSync(bin, { recursive: true, force: true });
  fs.rmSync(plistDir, { recursive: true, force: true });
  fs.rmSync(b.home, { recursive: true, force: true });
  fs.rmSync(b.state, { recursive: true, force: true });
});

test('launchctl timeouts are bounded and reported, not ignored', function (t) {
  if (process.platform !== 'darwin') { t.skip('launchctl path is macOS-only'); return; }
  const bin = tmpdir('dsh-lite-bin3-');
  const launchctl = fakeBin(bin, 'launchctl', '#!/bin/sh\nexec sleep 30\n');
  const plistDir = tmpdir('dsh-lite-plist3-');
  const b = baseEnv({
    DSH_DAEMON_LITE_LAUNCHCTL: launchctl,
    DSH_DAEMON_LITE_PLIST: path.join(plistDir, p.LABEL + '.plist'),
    DSH_DAEMON_LITE_CMD_TIMEOUT: '200',
  });
  const out = sink();
  const started = Date.now();
  const code = cli.install(b.env, ['--yes'], out);
  const elapsed = Date.now() - started;
  assert.equal(code, 1);
  assert.match(out.errors.join('\n'), /launchctl unload failed: timed out/);
  assert.ok(elapsed < 5000, 'timed out install must return promptly, took ' + elapsed + 'ms');
  assert.equal(fs.existsSync(path.join(b.state, 'config.json')), false);
  fs.rmSync(bin, { recursive: true, force: true });
  fs.rmSync(plistDir, { recursive: true, force: true });
  fs.rmSync(b.home, { recursive: true, force: true });
  fs.rmSync(b.state, { recursive: true, force: true });
});

test('uninstall reports a failed watchdog --stop and still cleans state', function () {
  const bin = tmpdir('dsh-lite-bin4-');
  const launchctl = fakeBin(bin, 'launchctl', '#!/bin/sh\nexit 0\n');
  const plistDir = tmpdir('dsh-lite-plist4-');
  const b = baseEnv({ DSH_DAEMON_LITE_LAUNCHCTL: launchctl, DSH_DAEMON_LITE_PLIST: path.join(plistDir, 'x.plist') });
  fs.writeFileSync(path.join(b.state, 'watchdog.js'), 'process.exit(3);\n');
  const out = sink();
  const code = process.platform === 'darwin' ? cli.uninstall(b.env, out) : 0;
  if (process.platform === 'darwin') {
    assert.equal(code, 1);
    assert.match(out.errors.join('\n'), /watchdog --stop failed/);
  }
  assert.equal(fs.existsSync(b.state), false);
  fs.rmSync(bin, { recursive: true, force: true });
  fs.rmSync(plistDir, { recursive: true, force: true });
  fs.rmSync(b.home, { recursive: true, force: true });
});

test('uninstall ignores a missing launchd service', function () {
  const bin = tmpdir('dsh-lite-bin5-');
  const launchctl = fakeBin(bin, 'launchctl', '#!/bin/sh\necho "Could not find service" >&2\nexit 1\n');
  const plistDir = tmpdir('dsh-lite-plist5-');
  const b = baseEnv({ DSH_DAEMON_LITE_LAUNCHCTL: launchctl, DSH_DAEMON_LITE_PLIST: path.join(plistDir, 'x.plist') });
  const out = sink();
  assert.equal(cli.uninstall(b.env, out), 0);
  assert.equal(fs.existsSync(b.state), false);
  assert.deepEqual(out.errors, []);
  fs.rmSync(bin, { recursive: true, force: true });
  fs.rmSync(plistDir, { recursive: true, force: true });
  fs.rmSync(b.home, { recursive: true, force: true });
});

test('generatePlist strips XML-illegal control characters and lone surrogates', function () {
  const b = baseEnv();
  const paths = p.statePaths(b.env);
  const dirty = 'a\u0000b\u0007c\u001Fd\uD800e\uDFFFf\tg\nh\ri&j<k';
  const xml = cli.generatePlist(b.env, paths, { dshHome: dirty });
  assert.equal(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(xml), false, 'no C0 controls except tab/LF/CR');
  const points = [];
  for (const ch of xml) points.push(ch.codePointAt(0));
  assert.equal(points.some(function (c) { return c >= 0xD800 && c <= 0xDFFF; }), false, 'no lone surrogates');
  assert.match(xml, /abcdef/);
  assert.match(xml, /abcdef\tg\nh\ri/);
  assert.match(xml, /&amp;j&lt;k/);
  fs.rmSync(b.home, { recursive: true, force: true });
  fs.rmSync(b.state, { recursive: true, force: true });
});

test('install leaves noOpen off when the dsh version is unknown', function () {
  const bin = tmpdir('dsh-lite-unknown-bin-');
  const dsh = fakeBin(bin, 'dsh', 'process.exit(1);\n');
  const b = baseEnv({ DSH_DAEMON_LITE_DSH_BIN: dsh });
  const out = sink();
  assert.equal(cli.install(b.env, ['--dry-run', '--yes'], out), 0);
  const cfg = JSON.parse(fs.readFileSync(path.join(b.state, 'config.json'), 'utf8'));
  assert.equal(cfg.noOpen, false);
  assert.doesNotMatch(out.logs.join('\n'), /no-open/);
  assert.deepEqual(out.errors, []);
  fs.rmSync(bin, { recursive: true, force: true });
  fs.rmSync(b.home, { recursive: true, force: true });
  fs.rmSync(b.state, { recursive: true, force: true });
});

test('install warns but keeps noOpen off for a dsh version without --no-open', function () {
  const bin = tmpdir('dsh-lite-old-bin-');
  const dsh = fakeBin(bin, 'dsh', "console.log('0.0.9');\n");
  const b = baseEnv({ DSH_DAEMON_LITE_DSH_BIN: dsh });
  const out = sink();
  assert.equal(cli.install(b.env, ['--dry-run'], out), 0);
  assert.match(out.logs.join('\n'), /warning: dsh 0\.0\.9 does not support --no-open/);
  const cfg = JSON.parse(fs.readFileSync(path.join(b.state, 'config.json'), 'utf8'));
  assert.equal(cfg.noOpen, false);
  fs.rmSync(bin, { recursive: true, force: true });
  fs.rmSync(b.home, { recursive: true, force: true });
  fs.rmSync(b.state, { recursive: true, force: true });
});
