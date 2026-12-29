#!/usr/bin/env bash
set -euo pipefail
unset HCT_CONFIG HCT_DEFAULT_CONFIG HCT_SLUG HCT_NODE_SLICE

TESTS=$(cd "$(dirname "$0")" && pwd)
for name in HCT_CATALOG HCT_TEST_NODE HCT_TEST_PACKAGE HCT_TEST_RECORDER HCT_TEST_RUNTIME_PATH \
  HCT_TEST_SETSID HCT_TEST_SURREAL_START; do
  [ -n "${!name:-}" ] || { printf 'hct-suite: set %s\n' "$name" >&2; exit 1; }
  export "$name"
done
[ -n "${AGENT_WAIT_GRAPH_TEST_PYTHON:-}" ] && export AGENT_WAIT_GRAPH_TEST_PYTHON
package=$HCT_TEST_PACKAGE
node=$HCT_TEST_NODE
runtime_path=$HCT_TEST_RUNTIME_PATH
start_script=$HCT_TEST_SURREAL_START

run_isolated() (
  case "$1" in
    hct-seat-live* | hct-restore-live* | hct-recover-live* | hct-guard-live* | hct-mend-live* | hct-revive-* | hct-closing-seat-live* | hct-file-report-live*) export HCT_TEST_SESSIONS=0 ;;
  esac
  WORK=$(mktemp -d /tmp/hct.XXXXXX)
  surreal_pid=''
  unset HC_TERMINAL_ID HC_TOKEN XDG_CACHE_HOME GH_TOKEN GITHUB_TOKEN
  unset CODEX_HOME CLAUDE_CONFIG_DIR PI_CODING_AGENT_DIR
  export HCT_OWNER=hct-test
  export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
  export HOME="$WORK/home" XDG_STATE_HOME="$WORK/state" XDG_CONFIG_HOME="$WORK/config"
  export XDG_DATA_HOME="$WORK/data" XDG_RUNTIME_DIR="$WORK/run"
  export NODE_COMPILE_CACHE="$WORK/node-cache"
  export NODE_OPTIONS="${NODE_OPTIONS:-} --v8-pool-size=1" UV_THREADPOOL_SIZE=1
  export SURREAL_RUNTIME_WORKER_THREADS=2 SURREAL_KVS_THREADPOOL_SIZE=2
  export HC_SESSION=hct-test HC_SOCKET="$WORK/core.sock"
  mkdir -p "$HOME" "$XDG_STATE_HOME" "$XDG_CONFIG_HOME" "$XDG_DATA_HOME"
  install -d -m 700 "$XDG_RUNTIME_DIR"
  cleanup() {
    if [ -S "$HC_SOCKET" ]; then
      PATH="$runtime_path:$PATH" hc server stop >/dev/null 2>&1 || true
    fi
    if [ -n "$surreal_pid" ]; then
      kill "$surreal_pid" 2>/dev/null || true
      wait "$surreal_pid" 2>/dev/null || true
    fi
    if [ -s "$WORK/restarted.pid" ]; then
      kill "$(cat "$WORK/restarted.pid")" 2>/dev/null || true
    fi
    NODE_DISABLE_COMPILE_CACHE=1 "$node/bin/node" -e '
      require("node:fs").rmSync(process.argv[1], { recursive: true, force: true, maxRetries: 10 });
    ' "$WORK"
  }
  trap cleanup EXIT
  export HCT_SEAT="$package/libexec/hct/hct-seat" HCT_CONFIG="$WORK/hct.json"
  printf '{"minAvailable":"1M","memoryMax":"2G","maxWorking":50,"maxAgents":50,"approvalLabels":{}}\n' >"$HCT_CONFIG"

  export AGENT_WAIT_GRAPH_SURREAL_BIND="127.0.0.1:$2"
  export AGENT_WAIT_GRAPH_SURREAL_ENDPOINT="http://127.0.0.1:$2"
  "$start_script" >"$WORK/surreal.log" 2>&1 &
  surreal_pid=$!
  for _ in $(seq 1 100); do
    PATH="$runtime_path:$PATH" agent-wait-graph-surreal is-ready >/dev/null 2>&1 && break
    kill -0 "$surreal_pid" 2>/dev/null || { cat "$WORK/surreal.log" >&2; exit 1; }
    sleep 0.1
  done

  HCT_TEST_BIN="$package/bin/hct" HCT_TEST_WORK="$WORK" HCT_TEST_SURREAL_PID="$surreal_pid" \
    PATH="$runtime_path:$PATH" "$node/bin/node" --test "$TESTS/$1"
)

LOGS=$(mktemp -d /tmp/hct-logs.XXXXXX)
trap 'cat "$LOGS"/*; rm -rf "$LOGS"' EXIT
suites=(
  'live selection-live'
  'board-live rex-live'
  'waits-live sizes-live'
  'check-live work-live'
  'release-live answer-live'
  reply-live question-live time-live
  closing-live closing-changes-live closing-reports-live
)
if [ -S "/run/user/$(id -u)/bus" ] && [ -S "/run/user/$(id -u)/systemd/private" ]; then
  suites+=(resume-live 'role-live revive-retry-live' 'seat-live guard-live' restore-live 'recover-live mend-live' 'revive-live closing-seat-live' file-report-live)
else
  suites+=('resume-live role-live')
  printf 'SKIP: hct seats need a systemd user session\n'
fi
if [ "$#" -gt 0 ]; then suites=("$@"); fi
mapfile -t ports < <("$node/bin/node" -e '
  const net = require("node:net");
  const servers = process.argv.slice(1).map(() => net.createServer().listen(0, "127.0.0.1"));
  Promise.all(servers.map(server => new Promise(resolve => server.once("listening", resolve)))).then(() => {
    console.log(servers.map(server => server.address().port).join("\n"));
    for (const server of servers) server.close();
  });
' "${suites[@]}")
pids=()
if [ "$#" -eq 0 ]; then
  "$node/bin/node" --test --test-concurrency=2 "$TESTS/hct.test.mjs" \
    "$TESTS/hct-check.test.mjs" "$TESTS/hct-dependencies.test.mjs" \
    "$TESTS/hct-reply.test.mjs" "$TESTS/hct-role.test.mjs" \
    "$TESTS/hct-time.test.mjs" "$TESTS/hct-hyperlinks.test.mjs" \
    "$TESTS/hct-seats.test.mjs" "$TESTS/hct-rex.test.mjs" "$TESTS/hct-view.test.mjs" \
    "$TESTS/hct-view-ratatui.test.mjs" "$TESTS/hct-view-pty.test.mjs" "$TESTS/hct-live-guard.test.mjs" \
    "$TESTS/hct-question.test.mjs" "$TESTS/hct-closing.test.mjs" \
    "$TESTS/hct-auto-close.test.mjs" "$TESTS/hct-coord-close.test.mjs" \
    "$TESTS/hct-file-report.test.mjs" "$TESTS/hct-seat-links.test.mjs" \
    >"$LOGS/unit" 2>&1 &
  pids=("$!")
fi
for index in "${!suites[@]}"; do
  (
    lane=0
    for suite in ${suites[index]}; do
      run_isolated "hct-$suite.test.mjs" "${ports[index]}" >"$LOGS/$suite" 2>&1 &
      wait "$!" || lane=1
    done
    exit "$lane"
  ) &
  pids+=("$!")
done
result=0
for pid in "${pids[@]}"; do
  wait "$pid" || result=1
done
[ "$result" -eq 0 ]

printf 'PASS: hct unit tests and isolated end-to-end board (%ds)\n' "$SECONDS"
