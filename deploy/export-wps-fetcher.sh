#!/bin/sh
# Build, verify linux/amd64, and export offline .tar + .sha256 for wps-fetcher.
#
# Usage:
#   sh deploy/export-wps-fetcher.sh
#   RELEASE_TAG=1.0.0-amd64 sh deploy/export-wps-fetcher.sh
#   BUILD_PROXY=http://127.0.0.1:10808 sh deploy/export-wps-fetcher.sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
exec sh "$ROOT/deploy/export-image.sh" wps-fetcher
