#!/bin/sh
# Systemd installer for single-process elastalert-gateway-v2 (supports reversible symlink rollback).
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P)
INSTALL_BASE_RAW="${INSTALL_BASE:-/opt/elastalert-gateway-v2}"
mkdir -p "$INSTALL_BASE_RAW"
INSTALL_BASE=$(CDPATH= cd -- "$INSTALL_BASE_RAW" && pwd -P)
if [ "$ROOT" = "$INSTALL_BASE" ]; then
    echo ">> ERROR: Do not unpack the bundle directly inside INSTALL_BASE ($INSTALL_BASE); unpack to a separate directory first." >&2
    exit 1
fi
RELEASE_DIR="$INSTALL_BASE/releases/$(basename "$ROOT")"
mkdir -p "$INSTALL_BASE/releases" /etc/elastalert-gateway-v2
if [ "$ROOT" != "$RELEASE_DIR" ]; then
    rm -rf "$RELEASE_DIR" && cp -R "$ROOT" "$RELEASE_DIR"
fi
ln -sfn "$RELEASE_DIR" "$INSTALL_BASE/current"
[ -f /etc/elastalert-gateway-v2/gateway.env ] || { cp "$ROOT/deploy/gateway.env.example" /etc/elastalert-gateway-v2/gateway.env && chmod 600 /etc/elastalert-gateway-v2/gateway.env; }
cat <<UNIT > /etc/systemd/system/elastalert-gateway-v2.service
[Unit]
Description=ElastAlert Gateway V2 (Single-Process)
After=network-online.target
[Service]
Type=simple
EnvironmentFile=/etc/elastalert-gateway-v2/gateway.env
ExecStart=$INSTALL_BASE/current/bin/elastalert-gateway-v2
Restart=on-failure
RestartSec=3
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload && systemctl enable elastalert-gateway-v2 && systemctl restart elastalert-gateway-v2
echo ">> Installed and restarted elastalert-gateway-v2 via systemd ($RELEASE_DIR)"
