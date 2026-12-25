#!/bin/sh
# Package, verify, and export versioned offline .tar + .sha256 for deploy/host-ops.
#
# Usage:
#   sh deploy/export-host-ops.sh
#   RELEASE_TAG=2.1.0 sh deploy/export-host-ops.sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
HOST_OPS_DIR="$ROOT/deploy/host-ops"
VERSION_FILE=${VERSION_FILE:-$HOST_OPS_DIR/VERSION}
WRAPPER_FILE="$HOST_OPS_DIR/devops-host-ops"
ARTIFACT_DIR=${ARTIFACT_DIR:-$ROOT/.artifacts}
PACKAGE_NAME=host-ops

current_version="2.0.0"
if [ -f "$VERSION_FILE" ]; then
    current_version=$(tr -d '[:space:]' < "$VERSION_FILE")
fi
if ! printf '%s\n' "$current_version" | awk '/^[0-9]+\.[0-9]+\.[0-9]+$/ { valid = 1 } END { exit !valid }'; then
    echo ">> deploy/host-ops/VERSION must use x.y.z format (got: ${current_version})" >&2
    exit 1
fi

major=${current_version%%.*}
rest=${current_version#*.}
minor=${rest%%.*}
patch=${rest##*.}
next_tag=${RELEASE_TAG:-"$major.$minor.$((patch + 1))"}
if ! printf '%s\n' "$next_tag" | awk '/^[0-9]+\.[0-9]+\.[0-9]+$/ { valid = 1 } END { exit !valid }'; then
    echo ">> RELEASE_TAG must use the x.y.z format (got: ${next_tag})" >&2
    exit 1
fi

echo ">> Updating ${PACKAGE_NAME} version: ${current_version} -> ${next_tag}"
tmp_wrapper=$(mktemp "$WRAPPER_FILE.tmp.XXXXXX")
trap 'rm -f "$tmp_wrapper"' EXIT HUP INT TERM
awk -v ver="$next_tag" '
  BEGIN { changed = 0 }
  /^WRAPPER_VERSION = "/ { print "WRAPPER_VERSION = \"" ver "\""; changed++; next }
  { print }
  END { if (changed != 1) exit 1 }
' "$WRAPPER_FILE" > "$tmp_wrapper"
chmod 755 "$tmp_wrapper"
mv "$tmp_wrapper" "$WRAPPER_FILE"
trap - EXIT HUP INT TERM

printf '%s\n' "$next_tag" > "$VERSION_FILE"

echo ">> Verifying wrapper and installer syntax"
python3 -c 'import pathlib, sys; compile(pathlib.Path(sys.argv[1]).read_text(encoding="utf-8"), sys.argv[1], "exec")' "$WRAPPER_FILE"
sh -n "$HOST_OPS_DIR/install-bastion.sh"

tar_path="$ARTIFACT_DIR/${PACKAGE_NAME}_${next_tag}.tar"
sha_path="$tar_path.sha256"

mkdir -p "$ARTIFACT_DIR"
rm -f "$tar_path" "$sha_path"
echo ">> Exporting ${tar_path}"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT HUP INT TERM
mkdir "$stage/$PACKAGE_NAME"
cp "$VERSION_FILE" "$stage/$PACKAGE_NAME/VERSION"
cp "$WRAPPER_FILE" "$HOST_OPS_DIR/catalog.yaml" "$HOST_OPS_DIR/install-bastion.sh" "$stage/$PACKAGE_NAME/"
python3 -S "$HOST_OPS_DIR/render_catalog.py" > "$stage/$PACKAGE_NAME/catalog.json"
COPYFILE_DISABLE=1 tar -C "$stage" -cf "$tar_path" "$PACKAGE_NAME"
test -s "$tar_path"
(cd "$ARTIFACT_DIR" && shasum -a 256 "$(basename "$tar_path")") > "$sha_path"
test -s "$sha_path"

# Keep only the latest exported host-ops tarball + sha256 in .artifacts/
for old in "$ARTIFACT_DIR/${PACKAGE_NAME}_"*.tar "$ARTIFACT_DIR/${PACKAGE_NAME}_"*.tar.sha256 \
           "$ARTIFACT_DIR/${PACKAGE_NAME}.tar" "$ARTIFACT_DIR/${PACKAGE_NAME}.tar.sha256"; do
    [ -e "$old" ] || continue
    if [ "$old" != "$tar_path" ] && [ "$old" != "$sha_path" ]; then
        rm -f "$old"
    fi
done

SIZE=$(du -h "$tar_path" | cut -f1)
printf 'tag:    %s\n' "$next_tag"
printf 'tar:    %s\n' "$tar_path"
printf 'size:   %s\n' "$SIZE"
printf 'sha256: %s\n' "$(awk '{print $1}' "$sha_path")"
