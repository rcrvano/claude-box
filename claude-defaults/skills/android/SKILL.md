---
name: android
description: Run, test and look at an Android app (Expo / React Native or native) on the device connected to this claude-box — the emulator on the host or a USB phone, reached with adb. Use when the user asks to run the app on Android, test a screen or a flow on the emulator, take a screenshot of the app, check a bug on the device, or invokes /android. Needs a box started with ./claude-box --android.
argument-hint: "[what to run or check]"
---

# Android in claude-box

The box was started with `./claude-box --android`: the emulator (or a USB phone) runs on the HOST, and
`adb` here talks to the host's adb server (ADB_SERVER_SOCKET is set; nothing to configure). The user
watches the same screen in the session's 📱 panel, so say what you are about to do on the device.

## Check first
- `adb devices -l` — a device in the `device` state. None or `offline`: the emulator is booting
  (wait with `adb wait-for-device`, then poll `adb shell getprop sys.boot_completed` until `1`), or
  the box was started without `--android` / the host has no emulator: tell the user to run
  `./claude-box --android` on the host.
- Several devices: pass `-s <serial>` to every adb call.

## Expo / React Native
- Metro runs here in the box on port 8081; the device reaches it through the host:
  `adb reverse tcp:8081 tcp:8081` once per device boot (then the app's `localhost:8081` is Metro).
- `npx expo start --android` (or `--dev-client` for a development build) installs Expo Go if
  needed and opens the app on the device. Run it in the background and keep its log
  (`npx expo start --android > /tmp/expo.log 2>&1 &`); press keys through its stdin only if you
  started it interactively. A plain open: `adb shell am start -a android.intent.action.VIEW -d exp://127.0.0.1:8081`.
- A native build: `npx expo run:android` / `./gradlew installDebug` need the Android SDK in the box,
  which it does not have: build an APK elsewhere (EAS, CI) and `adb install -r app.apk`.

## Look and act
- Screenshot: `adb exec-out screencap -p > /tmp/shot.png`, then read the file to see it, and show it
  to the user with the claude-box `show_artifact` tool when it matters (put it under the session
  folder, e.g. `.artifacts/android/<step>.png`).
- The screen as text, with bounds for taps: `adb exec-out uiautomator dump /dev/tty` (XML; find
  the node by `text` / `resource-id` / `content-desc`, tap the centre of its `bounds`).
- Input: `adb shell input tap X Y`, `adb shell input swipe X1 Y1 X2 Y2 300`,
  `adb shell input text 'hello%sworld'` (%s is a space), `adb shell input keyevent KEYCODE_BACK`
  (HOME, ENTER, DEL, APP_SWITCH).
- Logs: `adb logcat -d -t 300 '*:E' ReactNativeJS:V` for errors and the JS console; `adb logcat -c`
  first to start clean.
- Apps: `adb shell pm list packages | grep <name>`, `adb shell am force-stop <pkg>`,
  `adb shell pm clear <pkg>` (wipes its data: ask first), `adb uninstall <pkg>` (ask first).

## A test pass
For a flow the user names: reset the app state only if they agree, then for each step act, wait for
the screen to settle (`sleep 1`, or poll the UI dump for the expected text), take a screenshot, and
check what you expected is on it. Report each step as passed / failed with its screenshot; on a
failure add the logcat errors from that moment. Do not change device settings, accounts or other
apps beyond what the test needs.
