#!/usr/bin/env bash
# Type-checks the packages exactly as scripts/deploy-onyx.sh stages them (test files removed, import paths rewritten
# to <namespace>/<name>/<version>) with the gno version gno.land mainnet runs, before anything is sent.
#
# Why: gnoland-1 moved to gno v1.9.0 on 2026-12-15. Its type checker reserves `cur` for the first parameter of a
# crossing function, and p/assurance/v2, tested on v1.8.0, was refused at enable (2026-12-17, fixed in #38). The chain
# checks the staged files, not the repository's, so this check does too.
#
# Usage:
#   GNO_SRC=<gno checkout at the mainnet tag, built> bash scripts/check-mainnet-gno.sh [namespace] [version]
#   (or GNO_BIN=<gno binary> with GNOROOT set). Defaults: namespace g1example..., version v2.
#   Build: git clone --depth 1 --branch v1.9.0 https://github.com/gnolang/gno && (cd gno && go build -o build/gno ./gnovm/cmd/gno)
set -euo pipefail
export GOWORK=off
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NAMESPACE="${1:-g1example0000000000000000000000000000000}"
PKG_VERSION="${2:-v2}"
GNO_SRC="${GNO_SRC:-/tmp/gno-v1.9.0}"
if [ -z "${GNO_BIN:-}" ]; then
  if [ -x "$GNO_SRC/build/gno" ]; then GNO_BIN="$GNO_SRC/build/gno"
  elif [ -x "$GNO_SRC/build/gno.exe" ]; then GNO_BIN="$GNO_SRC/build/gno.exe"
  else echo "ERROR: no gno build at $GNO_SRC; set GNO_SRC to a built checkout of the mainnet tag, or GNO_BIN." >&2; exit 2
  fi
fi
if [ -z "${GNOROOT:-}" ] && [ -d "$GNO_SRC" ]; then
  if command -v cygpath >/dev/null 2>&1; then export GNOROOT="$(cygpath -m "$GNO_SRC")"; else export GNOROOT="$GNO_SRC"; fi
fi
STAGE="$(mktemp -d)"
trap 'case "$STAGE" in "${TMPDIR:-/tmp}"/tmp.*) rm -rf -- "$STAGE" ;; esac' EXIT
: > "$STAGE/gnowork.toml"
for kp in p/signals p/assurance r/assurance r/effects; do
  kind="${kp%%/*}"; name="${kp#*/}"
  src="$REPO/gno.land/$kind/arobi/$name"; dst="$STAGE/$kind/$name"
  mkdir -p "$dst"
  cp "$src"/*.gno "$src"/gnomod.toml "$dst/"
  rm -f "$dst"/*_test.gno
  for f in "$dst"/*.gno "$dst"/gnomod.toml; do
    sed -i.bak \
      -e "s|gno.land/p/arobi/\([a-z_]*\)|gno.land/p/${NAMESPACE}/\1/${PKG_VERSION}|g" \
      -e "s|gno.land/r/arobi/\([a-z_]*\)|gno.land/r/${NAMESPACE}/\1/${PKG_VERSION}|g" \
      -e "s|/r/arobi/\([a-z_]*\)|/r/${NAMESPACE}/\1/${PKG_VERSION}|g" \
      "$f"
    rm -f "$f.bak"
  done
done
echo "=== gno lint, staged as deployed ($NAMESPACE, $PKG_VERSION), with $("$GNO_BIN" version 2>&1 | head -n 1) ==="
(cd "$STAGE" && "$GNO_BIN" lint ./p/signals ./p/assurance ./r/assurance ./r/effects)
echo "=== MAINNET TYPE CHECK PASSED ==="
