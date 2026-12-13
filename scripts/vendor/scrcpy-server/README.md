# Vendored scrcpy-server

The server half of scrcpy (Genymobile), pushed to the Android device over adb and run through
app_process when the Device panel streams the screen (see scripts/web-device.js). Vendored as a
binary so the box works offline, like the fonts in html/.

- Upstream: https://github.com/Genymobile/scrcpy (Apache-2.0, see LICENSE-apache-2.0.txt)
- Version: **scrcpy 2.4** (`scrcpy-server-v2.4`, a jar by content) — the newest server that still
  runs on Android 5+; scrcpy 5.x needs a newer API than the Android 11 emulator and crashed there.
- Upgrade: download `scrcpy-server-vX` from the release page, bump the version note here AND in
  scripts/web-device.js (SCRCPY.version must match the server's own version string — the server
  refuses to start otherwise). The wire protocol is versioned: scrcpy/protocol.md and developer.md
  in upstream describe what this module implements.
