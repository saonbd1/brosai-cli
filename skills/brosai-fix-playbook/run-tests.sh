#!/usr/bin/env bash
# Runs every fix test against this repo's src/. Needs Node >= 22.18 (runs .ts directly).
cd "$(dirname "$0")" || exit 2
export SRC="$(cd ../../src && pwd)"
fail=0
for t in bugfix perf perf-rg telegram fixes; do
  printf "%-10s " "$t"
  log=$(mktemp)
  timeout 180 node "tests/$t.test.ts" > "$log" 2>&1
  last=$(tail -n 1 "$log" | tr -cd '[:print:]')
  echo "$last"
  case "$last" in
    *"all passed"*) ;;
    *) fail=1; grep -a -E "^FAIL|Error" "$log" | tr -cd '[:print:]\n' | cut -c1-200 | sed 's/^/           /' | head -8 ;;
  esac
  rm -f "$log"
done
[ $fail -eq 0 ] && echo "ALL TEST SUITES PASSED" || echo "SOME TESTS FAILED"
exit $fail
