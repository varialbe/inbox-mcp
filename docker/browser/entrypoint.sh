#!/bin/sh
set -eu

export DISPLAY="${DISPLAY:-:99}"
rm -f /tmp/.X99-lock /tmp/.X11-unix/X99

Xvfb "$DISPLAY" -screen 0 1280x900x24 -ac -nolisten tcp &
XVFB_PID=$!

# Wait until X11 socket is ready
i=0
while [ "$i" -lt 50 ]; do
  if [ -S /tmp/.X11-unix/X99 ]; then
    break
  fi
  i=$((i + 1))
  sleep 0.1
done

openbox &
OPENBOX_PID=$!

x11vnc -display "$DISPLAY" -localhost -nopw -forever -shared -rfbport 5900 -noxdamage &
VNC_PID=$!

websockify --web /usr/share/novnc 0.0.0.0:6080 127.0.0.1:5900 &
WS_PID=$!

cleanup() {
  kill "$WS_PID" "$VNC_PID" "$OPENBOX_PID" "$XVFB_PID" 2>/dev/null || true
}
trap cleanup TERM INT EXIT

exec python3 /usr/local/bin/control.py
