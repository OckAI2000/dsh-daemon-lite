# dsh-daemon-lite

Minimal, self-healing daemon for the **dsh web** server on macOS. It keeps
\`dsh web\` running after login, crashes and sleep/wake — without installing a
host plugin, registering agent tools, adding HTTP routes, or consuming any
agent context.

## Why "lite"

The full [dsh-daemon](https://github.com/chenkai2/dsh-daemon) registers eight
agent tools (~2–4K tokens on every request) and three anonymous web routes.
This project deliberately drops all of that: management happens in the
terminal, and liveness is probed using endpoints the dsh core already serves.

## What it does

- Registers one macOS LaunchAgent (\`com.deepseek-ai.dsh-daemon-lite\`).
- Copies a standalone, zero-dependency \`watchdog.js\` into
  \`$DSH_HOME/daemon-lite/\` (it does not import this package at runtime).
- Probes \`http://127.0.0.1:<port>/manifest.webmanifest\` and \`/\` instead of a
  plugin-owned \`/health\` route, so an inactive plugin cannot cause a restart
  loop.
- Enforces one watchdog instance with a PID file plus a process identity check
  (PID reuse cannot kill an unrelated process).
- Stops the web server gracefully: SIGTERM → wait for the port → SIGKILL only
  after re-checking that the PID is still \`dsh web\`.
- Startup grace (default 5m), dead-process fast restart, sleep/wake detection.
- CLI: \`install\`, \`uninstall\`, \`start\`, \`stop\`, \`restart\`, \`status\`, \`logs\`.

## Install

\`\`\`sh
npm link                       # or: npm install -g dsh-daemon-lite
DSH_WEB_PORT=3081 dsh-daemon-lite install   # optional: override the web port
dsh-daemon-lite status
\`\`\`

Only macOS LaunchAgent is supported. Linux systemd and Windows are not in
scope for this lite version.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| \`DSH_HOME\` | process env → shell → \`$HOME\` | dsh state home (process env wins) |
| \`DSH_WEB_PORT\` | \`profiles/web/cordis.patch.yml\` → \`cordis.patch.yml\` → 3080 | web port (reads \`webserver.config.port\`) |
| \`DSH_DAEMON_STARTUP_GRACE\` | \`5m\` | no failure counting during startup |
| \`DSH_DAEMON_CHECK_INTERVAL\` | \`10s\` | watchdog tick |
| \`DSH_DAEMON_FAIL_THRESHOLD\` | \`5\` | consecutive failed probes before restart |
| \`DSH_DAEMON_STOP_TIMEOUT\` | \`10s\` | SIGTERM → SIGKILL window |
| \`DSH_DAEMON_LITE_STATE_DIR\` | \`$DSH_HOME/daemon-lite\` | override state dir (tests) |
| \`DSH_DAEMON_LITE_PLIST\` | \`~/Library/LaunchAgents/...\` | override plist (tests) |
| \`DSH_DAEMON_LITE_LAUNCHCTL\` | \`launchctl\` | override launchctl binary (tests) |

## Files

\`\`\`
$DSH_HOME/daemon-lite/
  config.json       install-time snapshot (port, dsh entry, paths, timings)
  watchdog.js       standalone supervisor, copied from this package
  watchdog.pid      live watchdog PID (identity-checked)
  web.pid / web.started
  installed / stopped
  logs/watchdog.log logs/dsh-web.log
\`\`\`

## Tests

\`\`\`sh
npm test
\`\`\`

## License

MIT
