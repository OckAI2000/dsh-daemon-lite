'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const cp = require('node:child_process');
const net = require('node:net');
const p = require('../lib/paths');

function tmpdir(label) { return fs.mkdtempSync(path.join(os.tmpdir(), label)); }

test('resolveDshHome prefers process DSH_HOME over shell HOME', function () {
  const home = tmpdir('dsh-home-');
  const env = { DSH_HOME: home, HOME: '/example/not-real', SHELL: '/bin/false' };
  assert.equal(p.resolveDshHome(env), home);
  assert.equal(p.stateDir(env), path.join(home, 'daemon-lite'));
  fs.rmSync(home, { recursive: true, force: true });
});

test('resolvePort: env override, webserver patch, fallback, default', function () {
  const home = tmpdir('dsh-port-');
  assert.equal(p.resolvePort({ DSH_WEB_PORT: '9999' }, home), 9999);

  // Unrelated plugin config must not influence the web port.
  fs.writeFileSync(path.join(home, 'dsh-proxy.json'), JSON.stringify({ listenPort: 3081 }));
  assert.equal(p.resolvePort({}, home), 3080);

  // Home-level patch layer.
  fs.writeFileSync(path.join(home, 'cordis.patch.yml'), [
    '- insert:',
    '    - id: webserver',
    '      config:',
    '        port: 3082',
  ].join('\n'));
  assert.equal(p.resolvePort({}, home), 3082);

  // Profile-level patch layer wins over home-level.
  const profileDir = path.join(home, 'profiles', 'web');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), [
    '- id: webserver',
    '  config:',
    '    port: 3083',
    '- id: other',
    '  config:',
    '    port: 9999',
  ].join('\n'));
  assert.equal(p.resolvePort({}, home), 3083);

  // !!js expressions are startup-flag fallbacks, not static config.
  fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), [
    '- id: webserver',
    '  config:',
    '    port: !!js ctx.webStartup.port ?? 3080',
  ].join('\n'));
  assert.equal(p.resolvePort({}, home), 3082);

  fs.rmSync(home, { recursive: true, force: true });
  assert.equal(p.resolvePort({}, tmpdir('dsh-port2-')), 3080);
});

test('supportsNoOpen respects rc threshold', function () {
  assert.equal(p.supportsNoOpen('0.1.0-rc.7'), false);
  assert.equal(p.supportsNoOpen('0.1.0-rc.8'), true);
  assert.equal(p.supportsNoOpen('0.2.2-rc.5'), true);
  assert.equal(p.supportsNoOpen('nonsense'), false);
});

test('install --dry-run writes config/plist/watchdog to temp state', function () {
  const cli = require('../lib/cli');
  const state = tmpdir('dsh-lite-install-');
  const home = tmpdir('dsh-lite-home-');
  const logs = [];
  const out = { log: function (s) { logs.push(String(s)); }, error: function (s) { throw new Error(s); } };
  const env = {
    DSH_DAEMON_LITE_STATE_DIR: state,
    DSH_HOME: home,
    HOME: tmpdir('dsh-user-'),
    PATH: process.env.PATH,
    SHELL: '/bin/sh',
    DSH_DAEMON_LITE_DSH_BIN: process.execPath,
  };
  const code = cli.install(env, ['--dry-run', '--yes'], out);
  assert.equal(code, 0);
  assert.ok(fs.existsSync(path.join(state, 'watchdog.js')));
  assert.ok(fs.existsSync(path.join(state, 'config.json')));
  assert.ok(fs.existsSync(path.join(state, 'installed')));
  const cfg = JSON.parse(fs.readFileSync(path.join(state, 'config.json'), 'utf8'));
  assert.equal(cfg.dshBin, env.DSH_DAEMON_LITE_DSH_BIN);
  const text = logs.join('\n');
  assert.match(text, /Label/);
  assert.match(text, /KeepAlive/);
  assert.match(text, /RunAtLoad/);
  fs.rmSync(state, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

test('watchdog coreProbe uses core endpoints only', async function () {
  const state = tmpdir('dsh-lite-probe-');
  const server = require('node:http').createServer(function (req, res) { res.writeHead(200); res.end('ok'); });
  await new Promise(function (r) { server.listen(0, '127.0.0.1', r); });
  const port = server.address().port;
  fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify({ port: port }));
  const probePath = path.join(__dirname, '..', 'lib', 'watchdog-probe.js');
  const child = cp.spawn(process.execPath, [probePath], {
    cwd: state, env: Object.assign({}, process.env, { DSH_DAEMON_LITE_STATE_DIR: state }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout.on('data', function (d) { out += d; });
  child.stderr.on('data', function (d) { err += d; });
  const exited = new Promise(function (resolve) { child.on('exit', function (code) { resolve(code); }); });
  let timer;
  const timeout = new Promise(function (resolve) { timer = setTimeout(function () { resolve('timeout'); }, 10000); });
  const result = await Promise.race([exited, timeout]);
  clearTimeout(timer);
  if (result === 'timeout') child.kill('SIGKILL');
  assert.equal(result, 0, err);
  assert.match(out, /healthy/);
  server.closeAllConnections && server.closeAllConnections();
  await new Promise(function (r) { server.close(r); });
  fs.rmSync(state, { recursive: true, force: true });
});
test('watchdog refuses to kill a recycled PID', async function () {
  const state = tmpdir('dsh-lite-pid-');
  fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify({ dshBin: '/no/such/dsh/bin.js' }));
  const wd = require('../lib/watchdog');
  assert.notEqual(wd.isDshWebProcess(process.pid), true);
  assert.equal(wd.isWatchdogProcess(process.pid), false);
  assert.equal(await wd.stopWebServer(process.pid, true), false);
  fs.rmSync(state, { recursive: true, force: true });
});

test('watchdog daemon stays alive without a command flag', async function () {
  const state = tmpdir('dsh-lite-alive-');
  const server = require('node:http').createServer(function (req, res) { res.writeHead(200); res.end('ok'); });
  await new Promise(function (r) { server.listen(0, '127.0.0.1', r); });
  const port = server.address().port;
  fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify({ port: port, intervalMs: 1000 }));
  fs.writeFileSync(path.join(state, 'installed'), 'test');
  const wdPath = path.join(__dirname, '..', 'lib', 'watchdog.js');
  const child = cp.spawn(process.execPath, [wdPath], {
    cwd: state, env: Object.assign({}, process.env, { DSH_DAEMON_LITE_STATE_DIR: state }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let err = '';
  child.stderr.on('data', function (d) { err += d; });
  await new Promise(function (r) { setTimeout(r, 2500); });
  const stillAlive = child.exitCode === null && child.signalCode === null;
  child.kill('SIGTERM');
  await new Promise(function (r) { child.on('exit', r); });
  if (server.closeAllConnections) server.closeAllConnections();
  await new Promise(function (r) { server.close(r); });
  fs.rmSync(state, { recursive: true, force: true });
  assert.equal(stillAlive, true, 'watchdog exited prematurely: ' + err);
});
