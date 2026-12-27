#!/usr/bin/env bash
# CI only: starts the packaged app on a virtual display and closes it, to prove what is left of its daemon.
# Usage: smoke-appimage.sh <AppImage> no-keyring | keyring (the latter inside dbus-run-session)
set -euo pipefail
# A packaged app looks for updates by itself: here it must not reach the real releases.
export ACP_UPDATE_FEED_URL=http://127.0.0.1:9
image=$1
log="$RUNNER_TEMP/app.log"
user_data="$XDG_CONFIG_HOME/gnsh-orchestrator"
runtime="$user_data/data/runtime.json"
# To a file: the app's processes must not hold the step's output open.
trap 'cat "$log"' EXIT

field() { node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))[process.argv[2]]' "$runtime" "$1"; }

start() {
  # --no-sandbox: the runner's AppArmor policy forbids the user namespaces Chromium's sandbox needs.
  "$image" "$@" --no-sandbox >>"$log" 2>&1 &
  app=$!
  for _ in $(seq 60); do [ -s "$runtime" ] && break; sleep 1; done
  daemon=$(field pid)
  port=$(field port)
  node_bin=$(readlink "/proc/$daemon/exe")
  echo "daemon $daemon runs $node_bin"
  # Let the app finish starting before closing it.
  sleep 10
}

# Signals Electron itself: an extracted AppImage runs it as a child of $app and cleans up after it.
close_app() {
  kill "$(ps -o ppid= -p "$daemon" | tr -d ' ')"
  wait "$app" || true
  sleep 5
}

expect_daemon_works() {
  kill -0 "$daemon"
  test -f "$(dirname "$node_bin")/daemon/dist/index.js"
  "$node_bin" --version
  # 401: it still serves requests, and only the app has its token.
  test "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/health")" = 401
}

stop_daemon() {
  kill "$daemon"
  for _ in $(seq 20); do kill -0 "$daemon" 2>/dev/null || return 0; sleep 1; done
  echo "The daemon did not stop" >&2
  return 1
}

if [ "$2" = no-keyring ]; then
  # Its token cannot be saved, so a daemon left behind would lock out the next start.
  start
  # start passes --no-sandbox, which the app must not hide from the user.
  xwininfo -root -tree | grep -F '"Sandbox is off"'
  close_app
  if kill -0 "$daemon" 2>/dev/null; then echo "An unreachable daemon was left behind" >&2; exit 1; fi
else
  printf '\n' | gnome-keyring-daemon --unlock --components=secrets >/dev/null
  start --password-store=gnome-libsecret
  [[ $node_bin == */.mount_*/resources/sidecar/node ]]
  close_app
  # Its files are in the AppImage's mount, which must therefore outlive the app too.
  expect_daemon_works
  stop_daemon

  start --appimage-extract-and-run --password-store=gnome-libsecret
  [[ $node_bin == "$user_data"/sidecar-*/node ]]
  close_app
  expect_daemon_works
  stop_daemon
fi
