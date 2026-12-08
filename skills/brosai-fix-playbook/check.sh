#!/usr/bin/env bash
# Verifies the BrosAi fix set is present in this tree. Run from anywhere; exits 1 if anything is missing.
cd "$(dirname "$0")/../.." || exit 2
fail=0
has()    { if grep -qF -- "$3" "$2" 2>/dev/null; then echo "ok    $1"; else echo "MISS  $1   ($2)"; fail=1; fi; }
lacks()  { if grep -qF -- "$3" "$2" 2>/dev/null; then echo "BAD   $1   ($2)"; fail=1; else echo "ok    $1"; fi; }
absent() { if [ -e "$2" ]; then echo "BAD   $1   ($2 exists)"; fail=1; else echo "ok    $1"; fi; }

absent "15 no stray src/index.ts"                        src/index.ts
has    "15 tools/index.ts uses fast.ts"                  src/tools/index.ts 'from "./fast.ts"'
has    "1  allowlist rejects shell metacharacters"       src/allow.ts 'const SHELL_META'
has    "2  allowlist escapes * and ? before restoring"   src/allow.ts '.replace(/\\\*/g, ".*")'
has    "3  edit_file uses slice-splice"                  src/tools/index.ts 'content.slice(0, hit.start) + newS'
lacks  "3  no String.replace with model text"            src/tools/index.ts 'content.replace(args.old_string'
has    "4  cancel answers remaining tool_calls"          src/agent.ts 'Cancelled by user before this tool ran'
has    "5  writeAtomic keeps mode"                       src/tools/index.ts 'function writeAtomic'
has    "6  symlink-aware sandbox"                        src/tools/index.ts 'function realish'
has    "6  safePath exported (telegram needs it)"        src/tools/index.ts 'export function safePath'
has    "7  read-only blocks rg --pre"                    src/allow.ts '"--pre"'
has    "8  installer refuses macOS"                      install.sh 'No prebuilt macOS binary'
has    "9  git ls-files listing"                         src/tools/fast.ts '"ls-files"'
has    "10 ripgrep with -e / -- argument order"          src/tools/fast.ts 'args.push("-e", o.pattern, "--", o.target)'
has    "11 streaming read_file"                          src/tools/fast.ts 'export function readLineRange'
has    "12 runShell with process-group kill"             src/tools/fast.ts 'export function killTree'
lacks  "12 no per-command login shell via execFile"      src/tools/index.ts '"-lc", args.command'
has    "12 agent passes abort signal to tools"           src/agent.ts 'signal: opts.signal }'
has    "13 web_fetch body cap"                           src/tools/index.ts 'readBodyCapped(res'
has    "14 parallel read-only tool calls"                src/agent.ts 'function parallelSafe'
has    "16 updateTarget guard"                           src/update.ts 'export function updateTarget'
lacks  "16 no overwrite of process.argv[1]"              src/update.ts 'process.argv[1]'
has    "17 web approver auto-approve hook"               src/web.ts 'autoApprove?: (cmd: string) => boolean'
has    "17 monotonic approval ids"                       src/web.ts 'nextId++'
has    "17 web approver wired with auto-approve in cli"  src/cli.ts 'makeWebApprover(approvals, webApproveState, (cmd)'
has    "18 web busy lock"                                src/web.ts 'let busy = false'
has    "18 cancel denies pending approvals"              src/web.ts 'denyAllApprovals'
has    "19 doctor clears its race timer"                 src/doctor.ts 'clearTimeout(waitTimer)'
has    "22 netguard module present"                      src/tools/netguard.ts 'export function canUseReaderProxy'
has    "22 reader proxy gated in fetchViaJina"           src/tools/index.ts 'if (!canUseReaderProxy(u)) return null;'
has    "22 thin-content retry is HTML-only"              src/tools/index.ts 'if (!usedJina && wasHtml'
lacks  "22 no ungated thin-content retry"                src/tools/index.ts 'if (!usedJina && text.trim().length < 80)'
has    "23 file list cache dropped every turn"           src/runtime.ts 'invalidateFileListCache();'
has    "24 log secrets redacted before writing"          src/runlog.ts 'redactDeep(obj)'
has    "24 log retention pruning"                        src/runlog.ts 'pruneLogsOnce(file);'
has    "24 log files created 0600"                       src/runlog.ts '{ mode: 0o600 }'
has    "20 model-aware context window"                   src/cli.ts 'guessContextWindow(provider.def.id'
has    "21 telegram goes idle before replying"           src/telegram.ts 'idle BEFORE the reply goes out'

echo
if [ $fail -eq 0 ]; then echo "All fixes present."; else echo "Some fixes are missing - see skills/brosai-fix-playbook/reference.md for the code, then run run-tests.sh."; fi
exit $fail
