# Vendored scrcpy-server

The server half of scrcpy (Genymobile), pushed to the Android device over adb and run through
app_process when the Device panel streams the screen (see scripts/web-device.js). Vendored as a
binary so the box works offline, like the fonts in html/.

- Upstream: https://github.com/Genymobile/scrcpy (Apache-2.0, see LICENSE-apache-2.0.txt)
- Version: scrcpy 5.1 (server file `scrcpy-server-v5.1`, a jar by content; kept without the .jar
  extension exactly as upstream attaches it)
- Upgrade: download `scrcpy-server-vX` from the release page and bump the version note here. The
  wire protocol (socket layout and control messages) is versioned: scrcpy/protocol.md and
  developer.md in upstream describe what this module implements.
