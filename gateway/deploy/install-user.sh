#!/bin/sh
# Non-root user-space installer (no systemd required; uses nohup + pidfile + reversible current symlink).
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P)
BASE_RAW="${INSTALL_BASE:-$HOME/elastalert-gateway-v2}"
mkdir -p "$BASE_RAW"
BASE=$(CDPATH= cd -- "$BASE_RAW" && pwd -P)
if [ "$ROOT" = "$BASE" ]; then
    echo ">> ERROR: Do not unpack the bundle directly inside INSTALL_BASE ($BASE); unpack to a separate directory first." >&2
    exit 1
fi
REL="$BASE/releases/$(basename "$ROOT")"
mkdir -p "$BASE/releases" "$BASE/logs" "$BASE/backups"
if [ "$ROOT" != "$REL" ]; then
    rm -rf "$REL" && cp -R "$ROOT" "$REL"
fi
ln -sfn "$REL" "$BASE/current"
[ -f "$BASE/gateway.env" ] || { cp "$ROOT/deploy/gateway.env.example" "$BASE/gateway.env" && chmod 600 "$BASE/gateway.env"; }
if [ -f "$BASE/gateway.pid" ]; then kill "$(cat "$BASE/gateway.pid")" 2>/dev/null || true; sleep 1; fi
set -a && . "$BASE/gateway.env" && set +a
nohup "$BASE/current/bin/elastalert-gateway-v2" >> "$BASE/logs/gateway.log" 2>&1 &
PID=$!
echo "$PID" > "$BASE/gateway.pid"
sleep 1
if ! kill -0 "$PID" 2>/dev/null; then
    echo ">> ERROR: elastalert-gateway-v2 exited immediately; recent log:" >&2
    tail -n 20 "$BASE/logs/gateway.log" >&2 || true
    exit 1
fi
echo ">> Started user-space elastalert-gateway-v2 (pid=$PID)"
