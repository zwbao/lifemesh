#!/bin/zsh
# Everything, end to end: every tsc project (erasable syntax enforced), the whole unit project with the real
# Python sidecar and the browser e2e, the sidecar's own pytest, the server bundles, a four-vault peer rehearsal, the demand
# portal's browser e2e, the AC-01~AC-08 acceptance walk, and — when a dsh launcher is found — the real dsh
# loading the suite in a throwaway DSH_HOME.
#
#   LIFEMESH_SIDECAR_PYTHON=.sidecar-venv/bin/python scripts/regression.sh [--dsh <path to dsh>]
#   (--dsh omitted: DSH_BIN, then `dsh` on PATH; pass --no-dsh to skip the real-dsh step)
set -o pipefail
cd "$(dirname "$0")/.."
: "${LIFEMESH_SIDECAR_PYTHON:=.sidecar-venv/bin/python}"
export LIFEMESH_SIDECAR_PYTHON
export LIFEMESH_UI_E2E=1
if [[ -z "$LIFEMESH_CHROMIUM" ]]; then
  for candidate in "$HOME"/Library/Caches/ms-playwright/chromium-*/chrome-mac-arm64/*/Contents/MacOS/*; do
    [[ -x "$candidate" ]] && export LIFEMESH_CHROMIUM="$candidate"
  done
fi
logs=$(mktemp -d "${TMPDIR:-/tmp}/lifemesh-regression-XXXXXX")
dsh=""
skip_dsh=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dsh) dsh="$2"; shift 2 ;;
    --no-dsh) skip_dsh=1; shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
fail=0
step() {  # step <label> <log file> <command…>
  local label="$1" log="$2"; shift 2
  if "$@" > "$log" 2>&1; then echo "ok   $label"; else echo "FAIL $label  (log: $log)"; tail -20 "$log"; fail=1; fi
}
in_dir() { local dir="$1"; shift; (cd "$dir" && "$@"); }

echo "== tsc =="
for project in packages/dsh-health-*/tsconfig.json server/*/tsconfig.json tests/acceptance/tsconfig.json; do
  step "$project" "$logs/tsc-${project//\//_}.log" npx tsc --noEmit -p "$project"
done
echo "== vitest (unit project: sidecar + browser e2e) =="
step "vitest" "$logs/vitest.log" npx vitest run --project unit
grep -E "Test Files|Tests |Duration" "$logs/vitest.log"
echo "== sidecar pytest =="
step "pytest" "$logs/pytest.log" in_dir sidecar/lifemesh-bio-sidecar "$LIFEMESH_SIDECAR_PYTHON" -m pytest -q -p no:cacheprovider
tail -1 "$logs/pytest.log"
echo "== tsdown =="
for server in blind-relay trial-mirror-worker dap-aggregator measurement-discovery; do
  step "$server" "$logs/tsdown-$server.log" in_dir "server/$server" npx tsdown
done
echo "== independent checks and automatic release =="
step "discovery protocol" "$logs/contract.log" node docs/discovery/contract.mjs
step "four encrypted vaults" "$logs/discovery.log" node docs/discovery/rehearse.mjs
step "ten admitted keys" "$logs/stable.log" node docs/discovery/rehearse.mjs --stable
echo "== demand portal e2e =="
step "portal build" "$logs/portal.log" in_dir server/demand-portal npx vite build
step "portal e2e" "$logs/portal-e2e.log" env LIFEMESH_PORTAL_E2E=1 npx vitest run --project unit server/demand-portal/src/e2e/browser.e2e.test.ts
grep -E "Tests " "$logs/portal-e2e.log"
echo "== acceptance (AC-01~AC-08) =="
step "acceptance" "$logs/acceptance.log" npx vitest run --project acceptance
grep -E "✓|×|Tests |Duration" "$logs/acceptance.log" | grep -v "^     ✓" | head -14
if [[ $skip_dsh -eq 0 ]]; then
  echo "== real dsh (throwaway DSH_HOME; nothing under your own dsh home is read or changed) =="
  dsh="${dsh:-${DSH_BIN:-dsh}}"
  if command -v "$dsh" > /dev/null 2>&1 || [[ -x "$dsh" ]]; then
    step "dsh-isolated" "$logs/dsh-isolated.log" node scripts/dsh-isolated.mjs --dsh "$dsh"
    grep -E "checks passed|✗" "$logs/dsh-isolated.log" | head -12
  else
    echo "skip dsh-isolated (no dsh launcher found; pass --dsh <path>)"
  fi
fi
echo "== done: $([[ $fail -eq 0 ]] && echo all green || echo FAILURES) — logs in $logs =="
exit $fail
