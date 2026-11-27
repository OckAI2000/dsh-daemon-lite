'use strict';
// Test helper: evaluate coreProbe in a standalone process so config is fresh.
const wd = require('./watchdog');
wd.coreProbe().then(function (r) {
  console.log(r.ok ? 'healthy' : 'unhealthy');
  process.exit(0);
}).catch(function (e) {
  console.error(e && e.stack || e);
  process.exit(1);
});
