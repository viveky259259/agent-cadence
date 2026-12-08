#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

export AGENTS_CLOCK_KEYCHAIN_MODE=vault
export AGENTS_CLOCK_AI_BACKEND=mock

echo "[1/6] Building @agents-clock/extension-sdk and @agents-clock/core standalone..."
npm run build:core-only
echo "OK"

echo "[2/6] Verifying core/extension boundary purity..."
node scripts/check-core-purity.mjs
echo "OK"

echo "[3/6] Building all workspace packages, common extensions, reference packs, and tests..."
npm run build
npm run build:tests
echo "OK"

echo "[4/6] Validating macOS launchd plist via plutil -lint..."
TMP_PLIST_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_PLIST_DIR"' EXIT
node packages/cli/dist/index.js --data-dir "$TMP_PLIST_DIR" daemon launchd-plist > "$TMP_PLIST_DIR/com.agentsclock.daemon.plist"
/usr/bin/plutil -lint "$TMP_PLIST_DIR/com.agentsclock.daemon.plist"
echo "OK"

echo "[5/6] Running test suites (core, contracts, isolation, e2e)..."
npm run test:core
npm run test:contracts
npm run test:isolation
npm run test:e2e

echo "[6/6] ALL VERIFICATION CHECKS PASSED"
