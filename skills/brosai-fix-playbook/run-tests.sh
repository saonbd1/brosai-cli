#!/usr/bin/env bash
# Runs every fix test (and the repo's own test/ files) against this repo's src/. Needs Node >= 22.18.
cd "$(dirname "$0")" || exit 2
export SRC="$(cd ../../src && pwd)"
fail=0
for t in bugfix perf perf-rg telegram fixes privacy cache-logs; do
  printf "%-12s " "$t"
  log=$(mktemp)
  timeout 180 node "tests/$t.test.ts" > "$log" 2>&1
  last=$(tail -n 1 "$log" | tr -cd '[:print:]')
  echo "$last"
  case "$last" in
    *"all passed"*) ;;
    *) fail=1; grep -a -E "^FAIL|Error" "$log" | tr -cd '[:print:]\n' | cut -c1-200 | sed 's/^/             /' | head -8 ;;
  esac
  rm -f "$log"
done
for f in ../../test/*.test.ts; do
  [ -e "$f" ] || continue
  printf "%-12s " "repo:$(basename "$f" .test.ts | cut -c1-6)"
  if timeout 180 node "$f" > /dev/null 2>&1; then echo "ok"; else echo "FAILED ($f)"; fail=1; fi
done
[ $fail -eq 0 ] && echo "ALL TEST SUITES PASSED" || echo "SOME TESTS FAILED"
exit $fail
