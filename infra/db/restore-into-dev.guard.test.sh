#!/usr/bin/env bash
# =============================================================================
# restore-into-dev.guard.test.sh
#
# Exercises the HARD SAFETY GUARD in restore-into-dev.sh in isolation, WITHOUT
# touching any database. It runs the script under GUARD_ONLY=1 (which exits right
# after guard_db_name succeeds, before any DB connection) and asserts the exit
# code for each DB_NAME:
#
#   • valid dev names          → guard passes → exit 0
#   • denylisted prod/system   → exit 3
#   • SQL-injection charset     → exit 3   (A1 regression)
#   • wrong shape (no _dev)     → exit 3
#
# Run:  bash infra/db/restore-into-dev.guard.test.sh
# Exit: 0 = all assertions passed, 1 = one or more failed.
# =============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$SCRIPT_DIR/restore-into-dev.sh"

[ -f "$SCRIPT" ] || { echo "FATAL: cannot find $SCRIPT" >&2; exit 2; }

fails=0

# expect <want-exit> <db-name> <description>
expect() {
  local want="$1" name="$2" desc="$3"
  local got=0
  # GUARD_ONLY makes the script exit right after the guard, before any DB call.
  GUARD_ONLY=1 DB_NAME="$name" bash "$SCRIPT" >/dev/null 2>&1 || got=$?
  if [ "$got" -eq "$want" ]; then
    printf 'PASS  want=%s got=%s  %s\n' "$want" "$got" "$desc"
  else
    printf 'FAIL  want=%s got=%s  %s\n' "$want" "$got" "$desc"
    fails=$((fails + 1))
  fi
}

echo "── restore-into-dev guard tests ──────────────────────────────"

# Legit dev names → guard passes (GUARD_ONLY exit 0)
expect 0 'clinic_dev'                    'clinic_dev accepted (ends in _dev)'
expect 0 'clinic_test'                   'clinic_test accepted (explicit allow)'

# Protected names → denylist → exit 3
expect 3 'clinic'                        'clinic rejected (denylist)'
expect 3 'noco'                          'noco rejected (denylist)'

# SQL injection via DB name → charset gate → exit 3 (A1)
expect 3 'x"; DROP DATABASE clinic; --_dev' 'SQL-injection name rejected (charset)'

# Wrong shape → shape check → exit 3
expect 3 'notdev'                        'notdev rejected (no _dev suffix)'

echo "──────────────────────────────────────────────────────────────"
if [ "$fails" -eq 0 ]; then
  echo "ALL PASS"
  exit 0
else
  echo "$fails FAILED"
  exit 1
fi
