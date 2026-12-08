#!/usr/bin/env bash
set -euo pipefail

DRY_RUN=false
if [[ "${1:-}" == "--dry-run" ]]; then
  DRY_RUN=true
elif [[ "${1:-}" != "" ]]; then
  echo "Usage: $0 [--dry-run]" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

echo "[1/3] Building all packages..."
npm run build

echo "[2/3] Checking core boundary purity..."
node scripts/check-core-purity.mjs

if [[ "$DRY_RUN" == "false" ]]; then
  echo "[3/3] Checking npm authentication..."
  if ! npm whoami >/dev/null 2>&1; then
    echo "Error: Not authenticated with npm (run 'npm login' first, and ensure your account has publish rights for the @agents-clock scope)." >&2
    exit 1
  fi
else
  echo "[3/3] Dry-run mode: skipping npm whoami check..."
fi

PACKAGES=(
  "packages/extension-sdk"
  "packages/ui"
  "packages/core"
  "packages/contract-test-kit"
  "packages/mcp"
  "packages/cli"
)

for pkg in "${PACKAGES[@]}"; do
  echo "==> Publishing ${pkg} (dry_run=${DRY_RUN})..."
  if [[ "$DRY_RUN" == "true" ]]; then
    npm publish --workspace "$pkg" --access public --dry-run
  else
    npm publish --workspace "$pkg" --access public
  fi
done

echo "Done (dry_run=${DRY_RUN})."
