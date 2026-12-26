#!/usr/bin/env bash
set -euo pipefail

for name in AGENT_WAIT_GRAPH_TEST_CLI AGENT_WAIT_GRAPH_TEST_PYTHON AGENT_WAIT_GRAPH_TEST_START; do
  [ -n "${!name:-}" ] || { printf 'agent-wait-graph-store: set %s\n' "$name" >&2; exit 1; }
done
CLI_WRAPPER=$AGENT_WAIT_GRAPH_TEST_CLI
PYTHON=$AGENT_WAIT_GRAPH_TEST_PYTHON
START_SCRIPT=$AGENT_WAIT_GRAPH_TEST_START

WORK=$(mktemp -d)
PID=""
cleanup() {
  if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then
    kill "$PID" 2>/dev/null || true
    wait "$PID" 2>/dev/null || true
  fi
  rm -rf "$WORK"
}
trap cleanup EXIT

PORT=$("$PYTHON" -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')
export HOME="$WORK/home"
export XDG_CONFIG_HOME="$HOME/.config"
export XDG_DATA_HOME="$HOME/.local/share"
export AGENT_WAIT_GRAPH_SURREAL_BIND="127.0.0.1:$PORT"
export AGENT_WAIT_GRAPH_SURREAL_ENDPOINT="http://127.0.0.1:$PORT"

start_and_wait() {
  "$START_SCRIPT" >"$WORK/surreal.log" 2>&1 &
  PID=$!
  for _ in $(seq 1 50); do
    if "$CLI_WRAPPER" is-ready >/dev/null 2>&1; then
      return 0
    fi
    if ! kill -0 "$PID" 2>/dev/null; then
      cat "$WORK/surreal.log" >&2
      return 1
    fi
    sleep 0.2
  done
  cat "$WORK/surreal.log" >&2
  return 1
}

start_and_wait
[ "$(stat -c '%a' "$XDG_CONFIG_HOME/agent-wait-graph/surreal.env")" = "600" ]
[ -d "$XDG_DATA_HOME/agent-wait-graph/surreal.db" ]

"$CLI_WRAPPER" <<'SQL' >/dev/null
CREATE wait CONTENT {
  wait_id: "me/wait-smoke-1",
  subject: "pr:org/repo#1",
  waiting_for: { event: "pr.merged", ref: "pr:org/repo#0", actor: "human" },
  state: "waiting",
  visibility: "private"
};
SQL

kill "$PID"
wait "$PID" 2>/dev/null || true
PID=""
start_and_wait

OUT=$("$CLI_WRAPPER" <<<'SELECT wait_id, state FROM wait WHERE wait_id = "me/wait-smoke-1";')
grep -Fq 'me/wait-smoke-1' <<<"$OUT"

mkdir "$WORK/caller"
(
  cd "$WORK/caller"
  "$CLI_WRAPPER" <<<'RETURN 1;' >/dev/null
  "$CLI_WRAPPER" sql --json --hide-welcome <<<'RETURN 1;' >/dev/null
  [ -z "$(ls -A)" ]
  "$CLI_WRAPPER" export dump.surql >/dev/null
  grep -Fq 'me/wait-smoke-1' dump.surql
  printf 'OPTION IMPORT;\nCREATE wait CONTENT { wait_id: "me/wait-imported" };\n' >more.surql
  "$CLI_WRAPPER" import more.surql >/dev/null
  [ "$(ls)" = $'dump.surql\nmore.surql' ]
)
OUT=$("$CLI_WRAPPER" <<<'SELECT wait_id FROM wait WHERE wait_id = "me/wait-imported";')
grep -Fq 'me/wait-imported' <<<"$OUT"

printf 'PASS: agent-wait-graph store\n'
