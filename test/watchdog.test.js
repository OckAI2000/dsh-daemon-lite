'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const net = require('node:net');

const ROOT = path.join(__dirname, '..');
const WATCHDOG = path.join(ROOT, 'lib', 'watchdog.js');
const PROBE = path.join(ROOT, 'lib', 'watchdog-probe.js');

function tmpdir(label) { return fs.mkdtempSync(path.join(os.tmpdir(), label)); }
function writeConfig(state, config) {
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify(config));
}
function runWatchdog(state, script, extraEnv) {
  const env = Object.assign({}, process.env, { DSH_DAEMON_LITE_STATE_DIR: state }, extraEnv || {});
  return cp.spawnSync(process.execPath, ['-e', script], { env, encoding: 'utf8', timeout: 10000 });
}
function requireWatchdog(state, config) {
  if (config) writeConfig(state, config);
  const cacheKey = require.resolve(WATCHDOG);
  delete require.cache[cacheKey];
  return require(WATCHDOG);
}
async function listen(server) {
  await new Promise(function (resolve) { server.listen(0, '127.0.0.1', resolve); });
  return server.address().port;
}
async function closeServer(server) {
  if (server.closeAllConnections) server.closeAllConnections();
  await new Promise(function (resolve) { server.close(resolve); });
}
function exitCode(r, tag) {
  assert.equal(r.status, 0, tag + ': ' + r.stderr + r.stdout);
}

test('invalid configured port probes the clamped default port', function () {
  const state = tmpdir('wd-invalid-port-');
  writeConfig(state, { port: 65536 });
  const script = [
    "const net=require('node:net');",
    "net.connect=function(opts){console.log('CONNECT='+opts.port);",
    " return {setTimeout:function(){},once:function(ev,fn){if(ev==='connect') setTimeout(fn,0);return this;},destroy:function(){}};",
    "};",
    "const wd=require(", JSON.stringify(WATCHDOG), ");",
    "wd.portListening().then(v=>{console.log('RESULT='+v);process.exit(0)}).catch(e=>{console.error('THREW '+e.stack);process.exit(9)})"
  ].join('');
  const r = runWatchdog(state, script, { DSH_DAEMON_LITE_CONFIG: path.join(state, 'config.json') });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /CONNECT=3080/);
  assert.match(r.stdout, /RESULT=true/);
  fs.rmSync(state, { recursive: true, force: true });
});

test('invalid configuration values fall back to bounded defaults', function () {
  const state = tmpdir('wd-config-');
  writeConfig(state, {
    port: 99999, intervalMs: -5000, startupGraceMs: '99999999999',
    stopTimeoutMs: 0, failThreshold: 5000,
  });
  const script = "const wd=require(" + JSON.stringify(WATCHDOG) + ");console.log('CFG='+JSON.stringify({port:wd.PORT,interval:wd.INTERVAL_MS,grace:wd.STARTUP_GRACE_MS,stop:wd.STOP_TIMEOUT_MS,fail:wd.FAIL_THRESHOLD,probe:wd.PROBE_TIMEOUT_MS}));";
  const r = runWatchdog(state, script); exitCode(r, 'config clamping');
  assert.deepEqual(JSON.parse(/CFG=(\{.*\})/.exec(r.stdout)[1]), {
    port: 3080, interval: 1000, grace: 2147483647, stop: 1000, fail: 1000, probe: 1000,
  });
  fs.rmSync(state, { recursive: true, force: true });
});

test('coreProbe treats 401 on both endpoints as unhealthy', async function () {
  const state = tmpdir('wd-probe-401-');
  const server = http.createServer(function (req, res) { res.writeHead(401); res.end('no'); });
  const port = await listen(server);
  writeConfig(state, { port: port });
  const child = cp.spawn(process.execPath, [PROBE], {
    cwd: state, env: Object.assign({}, process.env, { DSH_DAEMON_LITE_STATE_DIR: state }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = ''; let err = '';
  child.stdout.on('data', function (d) { out += d; });
  child.stderr.on('data', function (d) { err += d; });
  const code = await new Promise(function (resolve) { child.on('exit', resolve); });
  await closeServer(server);
  assert.equal(code, 0, err);
  assert.match(out, /unhealthy/);
  fs.rmSync(state, { recursive: true, force: true });
});

test('launch skips while another process owns the launch lock', function () {
  const a = tmpdir('wd-lock-live-'); const b = tmpdir('wd-lock-live-b-');
  writeConfig(a, { dshBin: '/no/such/dsh/bin.js', webLog: 'a.log' });
  writeConfig(b, { dshBin: path.join(ROOT, 'lib', 'dummy-web.js'), webLog: 'b.log' });
  const lock = path.join(a, 'web.launch.lock');
  fs.writeFileSync(lock, String(process.pid) + String.fromCharCode(10) + Date.now() + String.fromCharCode(10));
  const script = "const wd=require(" + JSON.stringify(WATCHDOG) + "); wd.launch().then(v=>{console.log('RESULT='+v);process.exit(0)}).catch(e=>{console.error(e.stack);process.exit(9)})";
  const r1 = runWatchdog(a, script); exitCode(r1, 'live owner');
  assert.match(r1.stdout, /RESULT=false/);
  assert.ok(fs.existsSync(lock), 'live owner lock must be preserved');
  assert.equal(fs.existsSync(path.join(a, 'web.pid')), false, 'skip must not spawn');
  fs.rmSync(a, { recursive: true, force: true }); fs.rmSync(b, { recursive: true, force: true });
});

test('launch reclaims a stale lock and spawns web', async function () {
  const a = tmpdir('wd-lock-stale-'); const b = tmpdir('wd-lock-stale-b-');
  const dshBin = path.join(ROOT, 'lib', 'dummy-web.js');
  writeConfig(a, { dshBin: dshBin, webLog: 'a.log' });
  writeConfig(b, { dshBin: dshBin, webLog: 'b.log' });
  const stale = path.join(a, 'web.launch.lock');
  fs.writeFileSync(stale, '999999' + String.fromCharCode(10) + (Date.now() - 300000) + String.fromCharCode(10));
  const script = "const cp=require('node:child_process');cp.spawn=function(){return {pid:424242,on:function(){},unref:function(){}}};const wd=require(" + JSON.stringify(WATCHDOG) + ");wd.launch().then(v=>{console.log('RESULT='+v);process.exit(0)}).catch(e=>{console.error(e.stack);process.exit(9)})";
  const r1 = runWatchdog(a, script); exitCode(r1, 'stale owner');
  assert.match(r1.stdout, /RESULT=true/);
  assert.equal(fs.readFileSync(path.join(a, 'web.pid'), 'utf8').trim(), '424242');
  assert.equal(fs.existsSync(stale), false, 'released lock must be gone');
  assert.ok(fs.readFileSync(path.join(a, 'web.started'), 'utf8').trim().length > 0);
  const r2 = runWatchdog(b, script); exitCode(r2, 'second launch');
  assert.match(r2.stdout, /RESULT=true/);
  fs.rmSync(a, { recursive: true, force: true }); fs.rmSync(b, { recursive: true, force: true });
});

test('launch retries a stale launch lock after one EEXIST race', function () {
  const state = tmpdir('wd-lock-race-');
  writeConfig(state, { dshBin: path.join(ROOT, 'lib', 'dummy-web.js'), webLog: 'race.log' });
  const lock = path.join(state, 'web.launch.lock');
  const nl = String.fromCharCode(10);
  fs.writeFileSync(lock, '999999' + nl + (Date.now() - 300000) + nl);
  const script = [
    "const fs=require('node:fs');const realOpen=fs.openSync;let first=true;",
    "fs.openSync=function(p,f){if(p===", JSON.stringify(lock), "&&f==='wx'&&first){first=false;const e=new Error('exists');e.code='EEXIST';throw e;}return realOpen.apply(fs,arguments);};",
    "const cp=require('node:child_process');cp.spawn=function(){return {pid:424242,on:function(){},unref:function(){}}};",
    "const wd=require(", JSON.stringify(WATCHDOG), ");",
    "wd.launch().then(v=>{console.log('RESULT='+v);process.exit(0)}).catch(e=>{console.error(e.stack);process.exit(9)})"
  ].join('');
  const r = runWatchdog(state, script); exitCode(r, 'EEXIST race');
  assert.match(r.stdout, /RESULT=true/);
  assert.equal(fs.readFileSync(path.join(state, 'web.pid'), 'utf8').trim(), '424242');
  assert.equal(fs.existsSync(lock), false, 'released lock must be gone');
  fs.rmSync(state, { recursive: true, force: true });
});

test('shutdown does not unlink a PID file owned by another process', function () {
  const state = tmpdir('wd-owner-');
  writeConfig(state, {});
  const pidFile = path.join(state, 'watchdog.pid');
  fs.writeFileSync(pidFile, '999999' + String.fromCharCode(10));
  const script = "const wd=require(" + JSON.stringify(WATCHDOG) + ");wd.shutdown(777);";
  const r = runWatchdog(state, script);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(fs.readFileSync(pidFile, 'utf8').trim(), '999999');
  const own = tmpdir('wd-owner-own-');
  writeConfig(own, {});
  fs.writeFileSync(path.join(own, 'watchdog.pid'), String(process.pid) + String.fromCharCode(10));
  const r2 = runWatchdog(own, "const wd=require(" + JSON.stringify(WATCHDOG) + ");wd.shutdown(" + process.pid + ");");
  assert.equal(fs.existsSync(path.join(own, 'watchdog.pid')), false);
  fs.rmSync(state, { recursive: true, force: true }); fs.rmSync(own, { recursive: true, force: true });
});

test('readLogTail reads only the tail of a large log', function () {
  const state = tmpdir('wd-tail-');
  writeConfig(state, {});
  const file = path.join(state, 'big.log');
  const fd = fs.openSync(file, 'w');
  fs.writeSync(fd, 'old-line\n'.repeat(130000));
  fs.writeSync(fd, 'tail-one\ntail-two\ntail-three\n');
  fs.closeSync(fd);
  const script = "const fs=require('node:fs');const wd=require(" + JSON.stringify(WATCHDOG) + ");console.log('LINES='+JSON.stringify(wd.readLogTail(" + JSON.stringify(file) + ",3)));";
  const r = runWatchdog(state, script); exitCode(r, 'tail');
  assert.match(r.stdout, /"tail-one","tail-two","tail-three"/);
  assert.doesNotMatch(r.stdout, /old-line/);
  fs.rmSync(state, { recursive: true, force: true });
});

test('sleep/wake threshold follows a configured interval over 90 seconds', function () {
  const state = tmpdir('wd-sleep-');
  writeConfig(state, { intervalMs: 120000 });
  const script = "const wd=require(" + JSON.stringify(WATCHDOG) + ");console.log('THRESHOLD='+wd.sleepWakeThresholdMs());";
  const r = runWatchdog(state, script); exitCode(r, 'sleep threshold');
  assert.match(r.stdout, /THRESHOLD=360000/);
  fs.rmSync(state, { recursive: true, force: true });
});