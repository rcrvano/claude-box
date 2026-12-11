---
name: ios
description: Run, test and look at an iOS app (Expo / React Native, or a simulator build) on the iOS Simulator of the Mac this claude-box runs on, with the `ios` command. Use when the user asks to run the app on iOS / iPhone, test a screen or a flow on the simulator, take an iOS screenshot, check a bug on iPhone, or invokes /ios. Needs a box started with ./claude-box --ios (macOS only).
argument-hint: "[what to run or check]"
---

# iOS in claude-box

The box was started with `./claude-box --ios`: the iOS Simulator runs on the Mac, and the `ios`
command here drives it through a helper on the Mac. The user watches the same screen in the
session's 📱 panel, so say what you are about to do on the simulator. `ios --help` lists everything.

## Check first
- `ios devices` — simulators, booted first, plus what the Mac lacks (Xcode, an iOS runtime, AXe).
  None booted: `ios boot` (the "claude-box" iPhone; a minute the first time).
- Missing pieces are installed on the Mac by the user, not from here: an iOS runtime
  (`xcodebuild -downloadPlatform iOS`), AXe for taps and typing (`brew install cameroncooke/axe/axe`).
- Several booted: `-u <UDID>` before the command.

## Expo / React Native
- Metro runs here in the box on port 8081, published on the Mac's 127.0.0.1:8081, and the simulator
  shares the Mac's network: `npx expo start` (in the background, log to a file), then
  `ios openurl exp://127.0.0.1:8081` opens the project in Expo Go.
- Expo Go missing on a fresh simulator: download the Expo Go simulator build (`.app` in a tar.gz, from
  Expo's releases), unpack it under /workspace (the session folder), then `ios install <path>.app`.
- `npx expo run:ios` / `xcodebuild` need macOS and cannot run in the box: build the `.app` for the
  simulator elsewhere (EAS `--profile preview` with simulator: true, CI), put it under /workspace, and
  `ios install` it. Only paths under /workspace can be installed.

## Look and act
- Screenshot: `ios screenshot .artifacts/ios/<step>.png` (pixels), read it to see it, and show it to
  the user with `show_artifact` when it matters.
- The screen as data: `ios ui` (JSON accessibility tree; frames are in points, multiply by the scale:
  screenshot width / root frame width, usually 3) — find the element by label / identifier and tap
  its centre.
- Input (pixels of the screenshot): `ios tap X Y`, `ios swipe X1 Y1 X2 Y2 300`, `ios text "hello"`,
  `ios key HOME` (BACK is an edge swipe, ENTER, DEL, TAB, LOCK).
- Apps: `ios apps`, `ios launch <bundle>`, `ios terminate <bundle>`, `ios uninstall <bundle>` (ask
  first). Logs: `ios logs 120` (errors and ReactNativeJS of the last 120 s).

## A test pass
For a flow the user names: for each step act, wait for the screen to settle (`sleep 1`, or poll
`ios ui` for the expected label), screenshot, and check it shows what you expected. Report each
step as passed / failed with its screenshot, plus the logs from a failure. Do not erase the
simulator or change its settings beyond what the test needs.
