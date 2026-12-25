#!/bin/sh
# Build standalone zero-Python linux/amd64 elastalert-gateway-v2 service tarball + SHA256.
# Run on Linux x86_64 or via Docker --platform linux/amd64.
set -eu

VERSION="${1:-2.0.2}"
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
OUT_DIR="${OUT_DIR:-$ROOT/../.artifacts}"
BUNDLE_NAME="elastalert-gateway-v2-${VERSION}-linux-amd64"

if [ "$(uname -s)" != "Linux" ] || [ "$(uname -m)" != "x86_64" ]; then
    echo ">> Non-Linux x86_64 host detected; building inside python:3.12-slim linux/amd64 container..."
    mkdir -p "$OUT_DIR"
    exec docker run --rm --platform linux/amd64 \
        -v "$ROOT:/src/gateway:ro" \
        -v "$OUT_DIR:/out" \
        -e OUT_DIR=/out \
        python:3.12-slim \
        sh -c "apt-get update && apt-get install -y --no-install-recommends binutils && pip install --no-cache-dir uv && cp -R /src/gateway /tmp/gw-src && sh /tmp/gw-src/deploy/build-service-bundle.sh $VERSION"
fi

BUILD_DIR=$(mktemp -d)
STAGE=$(mktemp -d)
trap 'rm -rf "$BUILD_DIR" "$STAGE"' EXIT HUP INT TERM

cp -R "$ROOT/." "$BUILD_DIR/"
rm -rf "$BUILD_DIR/.venv" "$BUILD_DIR/dist" "$BUILD_DIR/build" "$BUILD_DIR/.pytest_cache"
cd "$BUILD_DIR"

cat <<'PY' > _pyinstaller_entry.py
import sys

if len(sys.argv) >= 2 and sys.argv[1] == "--validate-stdin":
    from elastalert_gateway_v2.validator import run_stdin_validator

    raise SystemExit(run_stdin_validator())

from elastalert_gateway_v2.app import main

if __name__ == "__main__":
    main()
PY

uv sync --group bundle --python 3.12
.venv/bin/pyinstaller --noconfirm --clean --onedir --name elastalert-gateway-v2 \
    --collect-data tzdata \
    --hidden-import uvicorn.logging \
    --hidden-import uvicorn.loops.auto \
    --hidden-import uvicorn.protocols.http.auto \
    --hidden-import uvicorn.protocols.websockets.auto \
    --hidden-import uvicorn.lifespan.on \
    _pyinstaller_entry.py

SMOKE_OUT=$(printf 'name: smoke\ntype: any\nindex: test-*\ndescription: smoke\n' | env -i PYTHONIOENCODING=utf-8 PYTHONUTF8=1 dist/elastalert-gateway-v2/elastalert-gateway-v2 --validate-stdin)
echo "$SMOKE_OUT" | grep -q '"ok": true' || {
    echo ">> ERROR: frozen --validate-stdin smoke test failed: $SMOKE_OUT" >&2
    exit 1
}

mkdir -p "$STAGE/$BUNDLE_NAME/bin" "$STAGE/$BUNDLE_NAME/deploy"
cp -R dist/elastalert-gateway-v2/* "$STAGE/$BUNDLE_NAME/bin/"
cp deploy/gateway.env.example deploy/install-service.sh deploy/install-user.sh "$STAGE/$BUNDLE_NAME/deploy/"
chmod +x "$STAGE/$BUNDLE_NAME/deploy/"*.sh

mkdir -p "$OUT_DIR"
TAR_PATH="$OUT_DIR/${BUNDLE_NAME}.tar.gz"
tar -C "$STAGE" -czf "$TAR_PATH" "$BUNDLE_NAME"
(cd "$OUT_DIR" && sha256sum "${BUNDLE_NAME}.tar.gz" > "${BUNDLE_NAME}.tar.gz.sha256")
for old in "$OUT_DIR/elastalert-gateway-v2-"*.tar.gz "$OUT_DIR/elastalert-gateway-v2-"*.tar.gz.sha256; do
    [ -e "$old" ] || continue
    if [ "$old" != "$TAR_PATH" ] && [ "$old" != "${TAR_PATH}.sha256" ]; then
        rm -f "$old"
    fi
done
echo ">> Built: $TAR_PATH"
cat "${TAR_PATH}.sha256"
