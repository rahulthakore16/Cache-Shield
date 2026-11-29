#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

strict_directory=0
live_smoke=0

usage() {
  cat <<'EOF'
Usage: scripts/verify.sh [--strict-directory] [--live-smoke]

  --strict-directory  Also run the plugin-directory profile in strict mode.
  --live-smoke        Make one real headless API call with the plugin loaded.
                      Off by default so verification stays fully offline.
EOF
}

for arg in "$@"; do
  case "$arg" in
    --strict-directory) strict_directory=1 ;;
    --live-smoke) live_smoke=1 ;;
    -h|--help) usage; exit 0 ;;
    *)
      echo "verify: unknown option: $arg" >&2
      usage >&2
      exit 2
      ;;
  esac
done

fail=0

check_absent() {
  local label="$1"
  local pattern="$2"
  shift 2
  local hits
  hits="$(grep -rInE "$pattern" "$@" --include='*.ts' --include='*.tsx' 2>&1 || true)"
  if [ -n "$hits" ]; then
    echo "FAIL: $label"
    printf '%s\n' "$hits"
    fail=1
  else
    echo "ok:   $label"
  fi
}

check_present() {
  local label="$1"
  local pattern="$2"
  local path="$3"
  if grep -qE "$pattern" "$path"; then
    echo "ok:   $label"
  else
    echo "FAIL: $label"
    fail=1
  fi
}

echo "== source hygiene =="
check_absent \
  "no .ts/.tsx extensions on relative imports" \
  "from[[:space:]]+[\"']\\.\\.?/[^\"']*\\.(ts|tsx)[\"']" \
  src hooks tests
check_absent \
  "types/index.d.ts has no imports, re-exports, or require" \
  "^[[:space:]]*(import|export)[[:space:]]|require[[:space:]]*\\(" \
  "types/index.d.ts"
check_absent \
  "no engine \$. calls in src" \
  '\$\.[A-Za-z_]' \
  src
check_absent \
  "no Node built-ins in src" \
  "from[[:space:]]+[\"'](node:|fs|path|os|child_process|crypto)([/\"'])" \
  src
check_absent \
  "no Node require in src" \
  "require[[:space:]]*\\(" \
  src
check_absent \
  "no destructured \$ in hooks" \
  '(const|let|var)[[:space:]]*\{[^}]*\$[^}]*\}[[:space:]]*=' \
  hooks
check_absent \
  "no slash-prefixed prompt.submit" \
  "prompt\\.submit[[:space:]]*\\([[:space:]]*\\{[^}]*text:[[:space:]]*[\"']/" \
  hooks src
check_present \
  "compact runs through command.run" \
  "command\\.run\\(\\{ command: 'compact' \\}\\)" \
  "hooks/register.ts"

echo
echo "== claude plugin validate =="
validate_out="$(claude plugin validate . 2>&1)" || {
  printf '%s\n' "$validate_out"
  fail=1
}
printf '%s\n' "$validate_out"

# Test-file type errors surface as code warnings; the directory icon warning is
# informational and does not change the verdict.
code_warnings="${validate_out%%Plugin directory checks for*}"
if printf '%s\n' "$code_warnings" | grep -qE '⚠ Found [0-9]+ warnings|error TS[0-9]+'; then
  echo "FAIL: plugin validation reported code or TypeScript warnings"
  fail=1
fi

if [ "$strict_directory" -eq 1 ]; then
  echo
  echo "== claude plugin validate --profile directory --strict =="
  claude plugin validate . --profile directory --strict || fail=1
fi

echo
echo "== claude plugin test =="
claude plugin test . || fail=1

if [ "$live_smoke" -eq 1 ]; then
  echo
  echo "== live smoke (network) =="
  claude --plugin-dir "$ROOT" -p 'Reply with exactly: ok' || fail=1
fi

echo
if [ "$fail" -ne 0 ]; then
  echo "VERIFY FAILED"
  exit 1
fi
echo "VERIFY PASSED"
