#!/bin/sh
# Idempotent Bastion Installer for DevOps Agent V2 HostOps (Unified Single-Track Command Policy Engine)
# Runs as root on the bastion host (Python 3.9+ stdlib only, zero pip install, zero .sh/.yml scripts).
# Does NOT modify /root/.ssh/authorized_keys by default.
#
# Optional future hardening (if security audit requires locking local root SSH):
#   1. Generate a dedicated keypair for opsadmin:
#        su - opsadmin -c 'ssh-keygen -t ed25519 -N "" -f ~/.ssh/id_ed25519_hostops'
#   2. Append one forced-command line to /root/.ssh/authorized_keys:
#        from="127.0.0.1,::1",command="/usr/local/sbin/devops-host-ops",no-port-forwarding,no-X11-forwarding,no-agent-forwarding,no-pty <pub-key>
#   3. Set options.local_root_key_path=/home/opsadmin/.ssh/id_ed25519_hostops in V2 Settings.
set -eu

if [ "$(id -u)" -ne 0 ]; then
  echo "ERROR: please run install-bastion.sh as root" >&2
  exit 1
fi

SRC_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ETC_DIR="/etc/devops-host-ops"
WRAPPER_DST="/usr/local/sbin/devops-host-ops"

install -d -o root -g root -m 0755 "$ETC_DIR"
install -o root -g root -m 0755 "$SRC_DIR/devops-host-ops" "$WRAPPER_DST"
install -o root -g root -m 0644 "$SRC_DIR/catalog.yaml" "$ETC_DIR/catalog.yaml"
if [ -f "$SRC_DIR/render_catalog.py" ]; then
  # Source checkout. Offline archives already include the generated JSON file.
  tmp_catalog=$(mktemp)
  trap 'rm -f "$tmp_catalog"' EXIT HUP INT TERM
  python3 -S "$SRC_DIR/render_catalog.py" > "$tmp_catalog"
  install -o root -g root -m 0644 "$tmp_catalog" "$ETC_DIR/catalog.json"
else
  install -o root -g root -m 0644 "$SRC_DIR/catalog.json" "$ETC_DIR/catalog.json"
fi
if [ -f "$SRC_DIR/VERSION" ]; then
  install -o root -g root -m 0644 "$SRC_DIR/VERSION" "$ETC_DIR/VERSION"
fi

cat > "$ETC_DIR/runner.env.example" <<'EOF'
# Permissions MUST be root:root 0600 (chmod 600 /etc/devops-host-ops/runner.env)
# Generate compliant SHA-512 hash:
#   python3 -c 'import crypt; print(crypt.crypt("YourInitPass!", crypt.mksalt(crypt.METHOD_SHA512)))'
HOST_OPS_USER_PASSWORD_HASH=$6$REPLACE_WITH_REAL_SHA512_HASH
HOST_OPS_NTP_SERVER=ntp.internal.example
EOF
chown root:root "$ETC_DIR/runner.env.example"
chmod 0600 "$ETC_DIR/runner.env.example"

if [ ! -f "$ETC_DIR/runner.env" ]; then
  cp "$ETC_DIR/runner.env.example" "$ETC_DIR/runner.env"
  chown root:root "$ETC_DIR/runner.env"
  chmod 0600 "$ETC_DIR/runner.env"
  echo ">> Created $ETC_DIR/runner.env (0600). Edit it with real SHA-512 hash and NTP server!"
else
  chmod 0600 "$ETC_DIR/runner.env"
  chown root:root "$ETC_DIR/runner.env"
  echo ">> Preserved existing $ETC_DIR/runner.env (enforced root:root 0600)."
fi

echo ">> Verifying wrapper health:"
printf '{"action":"health"}\n' | "$WRAPPER_DST"
