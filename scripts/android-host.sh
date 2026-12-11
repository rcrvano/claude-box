#!/usr/bin/env bash
# android-host.sh — the Android side of `./claude-box --android`, run on the HOST (macOS or Linux).
# The emulator needs the host's hypervisor (Apple's on a Mac, KVM on Linux), so it runs here, next to
# the box, and the box reaches this host's adb server (127.0.0.1:5037) for the Android panel and for
# the sessions' `adb`. Nothing here listens on the network: adb and the emulator stay on loopback.
#
#   android-host.sh setup    — install the SDK pieces (command-line tools, platform-tools, emulator, a
#                              system image) into the SDK folder and create the "claude-box" AVD
#   android-host.sh start    — adb server up; start the emulator unless a device is already connected
#   android-host.sh stop     — stop the emulator this script started
#   android-host.sh status   — the SDK folder, the AVD, the connected devices
#
# The SDK folder: $ANDROID_HOME, else $ANDROID_SDK_ROOT, else ~/Library/Android/sdk (macOS, where
# Android Studio keeps it) or ~/Android/Sdk (Linux): an existing Android Studio install is reused.
# Env: ANDROID_AVD (default claude-box), ANDROID_API (35), ANDROID_HEADLESS=1 (no emulator window;
# the default on Linux), ANDROID_ACCEPT_LICENSES=1 (setup without the licence question).
# Portable to macOS's bash 3.2 and BSD tools.
set -euo pipefail

OS="$(uname -s)"
case "$OS" in Darwin) PLAT=mac ;; Linux) PLAT=linux ;; *) echo "android-host: $OS is not supported (macOS or Linux)" >&2; exit 2 ;; esac
case "$(uname -m)" in arm64|aarch64) ABI=arm64-v8a ;; *) ABI=x86_64 ;; esac
if [ -n "${ANDROID_HOME:-}" ]; then SDK="$ANDROID_HOME"
elif [ -n "${ANDROID_SDK_ROOT:-}" ]; then SDK="$ANDROID_SDK_ROOT"
elif [ "$PLAT" = mac ]; then SDK="$HOME/Library/Android/sdk"
else SDK="$HOME/Android/Sdk"; fi
AVD="${ANDROID_AVD:-claude-box}"
API="${ANDROID_API:-35}"
IMAGE="system-images;android-$API;google_apis;$ABI"
STATE="${XDG_CACHE_HOME:-$HOME/.cache}/claude-box"
LOG="$STATE/emulator.log"; PIDF="$STATE/emulator.pid"
HEADLESS="${ANDROID_HEADLESS:-$([ "$PLAT" = linux ] && echo 1 || echo 0)}"

ADB="$SDK/platform-tools/adb"; [ -x "$ADB" ] || ADB="$(command -v adb || true)"
EMU="$SDK/emulator/emulator"
SDKM="$SDK/cmdline-tools/latest/bin/sdkmanager"
AVDM="$SDK/cmdline-tools/latest/bin/avdmanager"
export ANDROID_HOME="$SDK" ANDROID_SDK_ROOT="$SDK"

say() { printf '%s\n' "android: $*"; }
die() { printf '%s\n' "android: $*" >&2; exit 1; }

# a Java for sdkmanager / avdmanager (17+): the one on PATH, else Homebrew's openjdk on a Mac
find_java() {
  if [ -n "${JAVA_HOME:-}" ] && [ -x "$JAVA_HOME/bin/java" ]; then return 0; fi
  if java -version >/dev/null 2>&1; then return 0; fi
  if [ "$PLAT" = mac ] && command -v brew >/dev/null 2>&1; then
    local p; p="$(brew --prefix openjdk 2>/dev/null || true)"
    if [ -n "$p" ] && [ -x "$p/libexec/openjdk.jdk/Contents/Home/bin/java" ]; then
      export JAVA_HOME="$p/libexec/openjdk.jdk/Contents/Home"; return 0
    fi
  fi
  return 1
}

avd_exists() { [ -f "$HOME/.android/avd/$AVD.ini" ]; }
ready() { [ -x "$EMU" ] && [ -n "$ADB" ] && [ -x "$ADB" ] && avd_exists; }

setup() {
  if ! find_java; then
    if [ "$PLAT" = mac ] && command -v brew >/dev/null 2>&1; then
      say "installing a Java for the SDK tools (brew install openjdk)"
      brew install openjdk >/dev/null && find_java || die "no Java after brew install openjdk"
    else
      die "the SDK tools need Java 17+: sudo apt install openjdk-17-jre-headless (or your distro's), then run this again"
    fi
  fi
  if [ ! -x "$SDKM" ]; then
    say "downloading the Android command-line tools into $SDK"
    local xml url sum tmp
    xml="$(curl -fsSL https://dl.google.com/android/repository/repository2-3.xml)" || die "cannot reach dl.google.com"
    url="$(printf '%s\n' "$xml" | grep -o "commandlinetools-$PLAT-[0-9]*_latest.zip" | sort -t- -k3 -n | tail -1)"
    [ -n "$url" ] || die "no command-line tools for $PLAT in Google's repository list"
    # the sha1 listed right before that file name
    sum="$(printf '%s\n' "$xml" | grep -B2 "<url>$url</url>" | grep -o '[0-9a-f]\{40\}' | head -1)"
    tmp="$(mktemp -d)"
    curl -fsSL -o "$tmp/t.zip" "https://dl.google.com/android/repository/$url" || die "download failed: $url"
    if [ -n "$sum" ]; then
      got="$( (shasum -a 1 "$tmp/t.zip" 2>/dev/null || sha1sum "$tmp/t.zip") | cut -d' ' -f1)"
      [ "$got" = "$sum" ] || { rm -rf "$tmp"; die "checksum mismatch for $url"; }
    fi
    mkdir -p "$SDK/cmdline-tools"
    (cd "$tmp" && unzip -q t.zip)
    rm -rf "$SDK/cmdline-tools/latest"
    mv "$tmp/cmdline-tools" "$SDK/cmdline-tools/latest"
    rm -rf "$tmp"
  fi
  if [ "${ANDROID_ACCEPT_LICENSES:-}" != 1 ]; then
    if [ -t 0 ]; then
      printf '%s' "android: the SDK needs Google's Android SDK licences accepted (sdkmanager --licenses). Accept them? [y/N] "
      read -r a; case "$a" in y|Y|yes) ;; *) die "not accepted: nothing installed" ;; esac
    else
      die "run it in a terminal to accept the Android SDK licences, or set ANDROID_ACCEPT_LICENSES=1"
    fi
  fi
  yes 2>/dev/null | "$SDKM" --sdk_root="$SDK" --licenses >/dev/null || true
  say "installing platform-tools, the emulator and $IMAGE (a few GB the first time)"
  "$SDKM" --sdk_root="$SDK" --install "platform-tools" "emulator" "$IMAGE" | grep -v '^\[' || true
  ADB="$SDK/platform-tools/adb"
  if ! avd_exists; then
    say "creating the AVD \"$AVD\" (Pixel 7, Android $API)"
    echo no | "$AVDM" create avd -n "$AVD" -k "$IMAGE" -d pixel_7 >/dev/null
    # a hardware keyboard (typing from the panel) and a bit more RAM than the default
    cfg="$HOME/.android/avd/$AVD.avd/config.ini"
    if [ -f "$cfg" ]; then
      grep -v '^hw.keyboard=\|^hw.ramSize=' "$cfg" > "$cfg.tmp" || true
      printf 'hw.keyboard=yes\nhw.ramSize=4096\n' >> "$cfg.tmp"
      mv "$cfg.tmp" "$cfg"
    fi
  fi
  say "set up: $SDK"
}

# devices adb sees in the "device" state (booted, authorised)
online() { "$ADB" devices 2>/dev/null | awk 'NR>1 && $2=="device"{print $1}'; }

start() {
  [ -n "$ADB" ] && [ -x "$ADB" ] || die "no adb: run setup first"
  # adb's server listens on 127.0.0.1:5037 by default; the box reaches it from there
  "$ADB" start-server >/dev/null 2>&1 || die "adb server did not start"
  if [ -n "$(online)" ]; then say "device connected: $(online | tr '\n' ' ')"; return 0; fi
  if [ -f "$PIDF" ] && kill -0 "$(cat "$PIDF")" 2>/dev/null; then say "the emulator is booting (log: $LOG)"; return 0; fi
  avd_exists || die "no AVD \"$AVD\": run setup first"
  [ -x "$EMU" ] || die "no emulator in $SDK: run setup first"
  if [ "$PLAT" = linux ] && [ ! -w /dev/kvm ]; then
    say "warning: /dev/kvm is not writable for $(id -un): the emulator will crawl or refuse (sudo usermod -aG kvm $(id -un), then log in again)"
  fi
  mkdir -p "$STATE"
  args=(-avd "$AVD" -no-boot-anim -no-audio -gpu auto)
  [ "$HEADLESS" = 1 ] && args+=(-no-window)
  say "starting the emulator \"$AVD\"$([ "$HEADLESS" = 1 ] && echo ' (no window)') — the Android panel shows it once booted"
  nohup "$EMU" "${args[@]}" >"$LOG" 2>&1 &
  echo $! > "$PIDF"
}

stop() {
  if [ -f "$PIDF" ] && kill -0 "$(cat "$PIDF")" 2>/dev/null; then
    "$ADB" -s emulator-5554 emu kill >/dev/null 2>&1 || kill "$(cat "$PIDF")" 2>/dev/null || true
    say "emulator stopped"
  else say "no emulator started by claude-box"; fi
  rm -f "$PIDF"
}

status() {
  echo "SDK:      $SDK $([ -x "$SDKM" ] && echo '(command-line tools ok)' || echo '(no command-line tools)')"
  echo "emulator: $([ -x "$EMU" ] && echo ok || echo missing)   AVD \"$AVD\": $(avd_exists && echo ok || echo missing)"
  echo "adb:      ${ADB:-missing}"
  if [ -n "$ADB" ] && [ -x "$ADB" ]; then "$ADB" devices -l 2>/dev/null | sed 1d | sed '/^$/d;s/^/  /'; fi
}

case "${1:-}" in
  setup)  setup ;;
  start)  start ;;
  ensure) ready || setup; start ;;        # what ./claude-box --android runs
  stop)   stop ;;
  status) status ;;
  *) sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
