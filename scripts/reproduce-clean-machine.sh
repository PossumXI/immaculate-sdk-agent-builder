#!/usr/bin/env bash
# Clean-machine reproduction (issue #22).
#
#   scripts/reproduce-clean-machine.sh [commit-sha]
#
# Proves the claims reproduce on a machine we do not control: a fresh container,
# pinned Node base, and Gno v1.8.0 cloned and compiled from source because the
# image is built with --no-cache. No build cache, no preinstalled gno.
#
# Prints a markdown block suitable for experiments/verified-reproduction.md and
# writes the raw log to experiments/clean-machine-run.log.
#
# Requires docker with Linux containers. Safe to run from git-bash on Windows.

set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# Docker Desktop on Windows rejects an MSYS path (/c/...) as a build context, and
# this git rejects one for -C. Use a native path for both.
REPO_NATIVE="$(cygpath -m "$REPO" 2>/dev/null || echo "$REPO")"
REPO_DOCKER="$(cygpath -w "$REPO" 2>/dev/null || echo "$REPO")"
COMMIT="${1:-$(git -C "$REPO_NATIVE" rev-parse HEAD)}"
IMAGE="${IMAGE:-immaculate-verify}"
LOG="${LOG:-$REPO/experiments/clean-machine-run.log}"
MD="${MD:-$REPO/experiments/verified-reproduction.md}"

command -v docker >/dev/null 2>&1 || { echo "docker is required" >&2; exit 1; }

# The build context is the working tree, so an uncommitted change would make the
# run describe a tree that is not the commit. Refuse that unless ALLOW_DIRTY=1.
DIRTY="$(git -C "$REPO_NATIVE" status --porcelain | grep -v 'experiments/clean-machine-run.log' || true)"
if [ -n "$DIRTY" ] && [ "${ALLOW_DIRTY:-0}" != "1" ]; then
  echo "working tree is dirty; commit first, or set ALLOW_DIRTY=1" >&2
  echo "$DIRTY" | head -10 >&2
  exit 1
fi

echo "commit: $COMMIT"
START=$(date +%s)
echo "building $IMAGE with --no-cache (fresh Gno v1.8.0 clone + build)"
docker build --no-cache -t "$IMAGE" "$REPO_DOCKER"

echo "running every check inside the clean container"
docker run --rm "$IMAGE" bash -c '
  set -e
  . /etc/os-release; echo "os: $PRETTY_NAME"
  echo "node: $(node --version)"
  echo "gno: $(/opt/gno/build/gno version 2>&1 | head -1)"
  echo "--- reproduce.sh ---"
  bash scripts/reproduce.sh
  echo "--- results hash ---"
  sha256sum experiments/results.json
' 2>&1 | tee "$LOG"
END=$(date +%s)

HASH="$(grep -oE '[0-9a-f]{64}' "$LOG" | tail -1 || true)"
NODEV="$(grep -E '^node: ' "$LOG" | tail -1 | cut -d' ' -f2 || true)"
GNOV="$(grep -E '^gno: ' "$LOG" | head -1 | cut -d' ' -f2- || true)"
OSV="$(grep -E '^os: ' "$LOG" | tail -1 | cut -d' ' -f2- || true)"

cat <<EOF

--- append to experiments/verified-reproduction.md ---

### Clean machine — \`${OSV}\` (commit \`${COMMIT:0:7}\`)

\`\`\`bash
scripts/reproduce-clean-machine.sh ${COMMIT}
# wall time: $((END - START))s   node: ${NODEV}   gno: ${GNOV}
# sha256(experiments/results.json): ${HASH}
\`\`\`

Raw log: \`experiments/clean-machine-run.log\`.
EOF
