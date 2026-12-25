#!/bin/sh
# Build, verify linux/amd64, and export offline .tar + .sha256 for devops-agent-v2.
#
# Usage:
#   sh deploy/export-image.sh
#   RELEASE_TAG=2.0.0-amd64 sh deploy/export-image.sh
#   BUILD_PROXY=http://127.0.0.1:10808 sh deploy/export-image.sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
COMPOSE_FILE=${COMPOSE_FILE:-$ROOT/docker-compose.yml}
ARTIFACT_DIR=${ARTIFACT_DIR:-$ROOT/.artifacts}
IMAGE_NAME=${1:-devops-agent-v2}
case "$IMAGE_NAME" in
    devops-agent-v2)
        TAG_KEY=IMAGE_TAG
        CONTEXT=$ROOT
        DOCKERFILE=$ROOT/deploy/Dockerfile
        VERSION_FILE=${VERSION_FILE:-$ROOT/deploy/VERSION}
        ;;
    wps-fetcher)
        TAG_KEY=WPS_FETCHER_IMAGE_TAG
        CONTEXT=$ROOT/wps-fetcher
        DOCKERFILE=$CONTEXT/Dockerfile
        VERSION_FILE=${VERSION_FILE:-$CONTEXT/VERSION}
        ;;
    *) echo "Unknown image: $IMAGE_NAME" >&2; exit 1 ;;
esac

current_tag=$(awk -v name="$IMAGE_NAME" -v key="$TAG_KEY" '
  BEGIN { prefix = name ":${" key ":-" }
  $1 == "image:" && index($2, prefix) == 1 {
    tag = substr($2, length(prefix) + 1)
    if (tag ~ /^[0-9]+[.][0-9]+[.][0-9]+-amd64[}]$/) {
      print substr(tag, 1, length(tag) - 1); matches++
    }
  }
  END { if (matches != 1) exit 1 }
' "$COMPOSE_FILE")

current_version=${current_tag%-amd64}
major=${current_version%%.*}
rest=${current_version#*.}
minor=${rest%%.*}
patch=${rest##*.}
next_tag=${RELEASE_TAG:-"$major.$minor.$((patch + 1))-amd64"}
if ! printf '%s\n' "$next_tag" | awk '/^[0-9]+\.[0-9]+\.[0-9]+-amd64$/ { valid = 1 } END { exit !valid }'; then
    echo ">> RELEASE_TAG must use the x.y.z-amd64 format" >&2
    exit 1
fi

image="$IMAGE_NAME:$next_tag"
tar_path="$ARTIFACT_DIR/${IMAGE_NAME}_${next_tag}.tar"
sha_path="$tar_path.sha256"

set -- --platform linux/amd64 --pull=false --load -f "$DOCKERFILE"
if [ -n "${BUILD_PROXY:-}" ]; then
    case "$(uname -s)" in
        Darwin|MINGW*|MSYS*|CYGWIN*)
            CONTAINER_PROXY=$(printf '%s' "$BUILD_PROXY" | sed 's#127\.0\.0\.1#host.docker.internal#; s#//localhost#//host.docker.internal#')
            set -- "$@" --build-arg "HTTP_PROXY=$CONTAINER_PROXY" --build-arg "HTTPS_PROXY=$CONTAINER_PROXY" --build-arg NO_PROXY=localhost,127.0.0.1,host.docker.internal
            ;;
        *)
            set -- "$@" --network=host --build-arg "HTTP_PROXY=$BUILD_PROXY" --build-arg "HTTPS_PROXY=$BUILD_PROXY" --build-arg NO_PROXY=localhost,127.0.0.1
            ;;
    esac
fi

echo ">> Building ${image} (platform=linux/amd64)"
docker buildx build "$@" -t "$image" -t "${IMAGE_NAME}:latest" "$CONTEXT"

actual_platform=$(docker image inspect "$image" --format '{{.Os}}/{{.Architecture}}')
if [ "$actual_platform" != "linux/amd64" ]; then
    echo ">> Refusing to export ${image}: expected linux/amd64, got ${actual_platform}" >&2
    exit 1
fi

mkdir -p "$ARTIFACT_DIR"
rm -f "$tar_path" "$sha_path"
echo ">> Exporting ${tar_path}"
docker save -o "$tar_path" "$image"
test -s "$tar_path"
(cd "$ARTIFACT_DIR" && shasum -a 256 "$(basename "$tar_path")") > "$sha_path"
test -s "$sha_path"

# Keep only the latest exported platform image tarball + sha256
for old in "$ARTIFACT_DIR/${IMAGE_NAME}_"*.tar "$ARTIFACT_DIR/${IMAGE_NAME}_"*.tar.sha256; do
    [ -e "$old" ] || continue
    if [ "$old" != "$tar_path" ] && [ "$old" != "$sha_path" ]; then
        rm -f "$old"
    fi
done

tmp_compose=$(mktemp "$COMPOSE_FILE.tmp.XXXXXX")
trap 'rm -f "$tmp_compose"' EXIT HUP INT TERM
awk -v old="$current_tag" -v new="$next_tag" -v key="$TAG_KEY" '
  BEGIN { needle = "${" key ":-" old "}"; replacement = "${" key ":-" new "}"; changed = 0 }
  {
    pos = index($0, needle)
    if (pos) { $0 = substr($0, 1, pos - 1) replacement substr($0, pos + length(needle)); changed++ }
    print
  }
  END { if (changed != 1) exit 1 }
' "$COMPOSE_FILE" > "$tmp_compose"
mv "$tmp_compose" "$COMPOSE_FILE"
trap - EXIT HUP INT TERM

printf '%s\n' "$next_tag" > "$VERSION_FILE"
SIZE=$(du -h "$tar_path" | cut -f1)
printf 'tag:    %s\n' "$next_tag"
printf 'tar:    %s\n' "$tar_path"
printf 'size:   %s\n' "$SIZE"
printf 'sha256: %s\n' "$(awk '{print $1}' "$sha_path")"
