#!/bin/sh
# Run end-to-end Linux Electron test on Synology brain container (Xvfb + loopback + CDP).
# All artifacts stay in build-cache/linux-e2e (never touches official DSH or C data).
set -e
ROOT="/harness/workspaces/同步相关/DS-Harness-Cloud"
LIBS="$ROOT/build-cache/linux-libs"
TEST_DIR="$ROOT/build-cache/linux-e2e"
rm -rf "$TEST_DIR"
mkdir -p "$TEST_DIR/userdata"
echo '{"enablePcControl": true}' > "$TEST_DIR/userdata/brain-config.json"

# Ensure xkbcomp symlink in container for Xvfb
if [ -f "$LIBS/usr/bin/xkbcomp" ] && [ ! -e /usr/bin/xkbcomp ]; then
  ln -sf "$LIBS/usr/bin/xkbcomp" /usr/bin/xkbcomp || true
fi
glib-compile-schemas "$LIBS/usr/share/glib-2.0/schemas" 2>/dev/null || true

export LD_LIBRARY_PATH="$LIBS/usr/lib/x86_64-linux-gnu:$LIBS/lib/x86_64-linux-gnu"
export XDG_DATA_DIRS="$LIBS/usr/share:/usr/share"

pkill -9 -x electron 2>/dev/null || true
[ -f "$TEST_DIR/xvfb.pid" ] && kill -9 "$(cat $TEST_DIR/xvfb.pid)" 2>/dev/null || true

"$LIBS/usr/bin/Xvfb" :98 -ac -screen 0 1360x880x24 -nolisten tcp -xkbdir "$LIBS/usr/share/X11/xkb" > "$TEST_DIR/xvfb.log" 2>&1 &
echo $! > "$TEST_DIR/xvfb.pid"
sleep 2
kill -0 "$(cat $TEST_DIR/xvfb.pid)" 2>/dev/null || { echo "Xvfb failed"; cat "$TEST_DIR/xvfb.log"; exit 1; }

export DSH_BRAIN_USER_DATA="$TEST_DIR/userdata"
export DSH_NATIVE_NO_SANDBOX=1
export DSH_NATIVE_SOFTWARE_GL=1
export DSH_BRAIN_ALLOW_MULTI_INSTANCE=1
export DISPLAY=:98

cd "$TEST_DIR"
setsid "$ROOT/build-cache/linux-electron/electron" \
  --no-sandbox --disable-gpu --disable-dev-shm-usage \
  --remote-debugging-port=19250 \
  "$ROOT" > "$TEST_DIR/stdout.log" 2>&1 &
echo $! > "$TEST_DIR/electron.pid"

for i in $(seq 1 30); do
  sleep 1
  curl -s http://127.0.0.1:19250/json/list > "$TEST_DIR/cdp.json" 2>/dev/null || true
  if grep -q '"dsh-app://app/"' "$TEST_DIR/cdp.json" 2>/dev/null; then break; fi
done
sleep 12
node "$ROOT/scripts/e2e-cdp.mjs" "$TEST_DIR/cdp.json" "$TEST_DIR"
