import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { before } from 'node:test';
import { socketPath } from '../src/hc.mjs';
import { gh, moveTo, shows, succeed, work } from './hct-live-support.mjs';

const stateFile = path.join(work, 'rex.json');
const logFile = path.join(work, 'rex.log');
export const write = state => fs.writeFileSync(stateFile, JSON.stringify(state));
export const calls = method => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []).filter(([name]) => !method || name === method);
const sync = spawn('bash', ['-c', 'read -r _'], { argv0: 'hc-rex-sync', stdio: ['pipe', 'ignore', 'ignore'] });
sync.unref();
sync.stdin.unref();
const { HC_TERMINAL_ID: terminalId, HC_SOCKET: socket, HC_SESSION: name, ...plain } = process.env;
const attached = spawn('bash', ['-c', 'read -r _', ...Array.from({ length: 40 }, (_, index) => `t${index + 1}`)], { argv0: 'hc-rex-attach', stdio: ['pipe', 'ignore', 'ignore'], env: plain });
attached.unref();
attached.stdin.unref();
process.on('exit', () => {
  sync.kill('SIGKILL');
  attached.kill('SIGKILL');
});

fs.writeFileSync(path.join(gh, 'hc-rex-attach'), '#!/bin/sh\n', { mode: 0o755 });
fs.writeFileSync(path.join(gh, 'rex'), `#!/usr/bin/env bash
set -eu
while [ "$1" != call ]; do shift; done
method=$2
state=${stateFile}
jq -cn --arg method "$method" --argjson params "$3" '[$method, $params]' >>${logFile}
status=$(jq -ser '
  select(length == 1 and (.[0] | type == "object")) |
  if .[0].isDown then "down" else "up" end
' "$state")
if [ "$status" = down ]; then
  echo 'Error: no Rex server is running at /none, and autostart is disabled' >&2
  exit 1
fi
case "$method" in
  session.list) echo '{"sessions":[{"session_id":"s1","label":"main"}]}' ;;
  session.view)
    jq -c '
      def tab($id; $label; $owner):
        {window_id: ("w-" + $id), label: $label, layers: [{kind: "tiled", blocks: [{block_id: $id, label: $label, owner: $owner}]}]};
      (.floats // [] | map({kind: "floating", layer_id: ("l-" + .), state: "minimized", blocks: [{block_id: ., label: .}]})) as $layers |
      {windows: [(tab("own"; "zsh"; "me") | .layers += $layers), (.tabs[] | tab(.; .; null))]}
    ' "$state" ;;
  client.list) echo '{"clients":[{"client_id":"me","connection_state":"connected","info":{"kind":"app"}}]}' ;;
  com.superlogical.terminal.process)
    jq -cn --argjson params "$3" --argjson own "$(<${work}/own.pid)" '
      {child: {pid: (if $params.block_id == "own" then $own else ${attached.pid} end)}}
    ' ;;
  session.create)
    mkdir "$state.lock"
    trap 'rmdir "$state.lock"' EXIT
    jq -c --argjson params "$3" '.tabs += [$params.initial_windows[0].window_label]' "$state" >"$state.tmp"
    mv "$state.tmp" "$state"
    jq -c '.tabs[-1] as $label | {session_id: "s1", initial_windows: [{window_id: ("w-" + $label), block_ids: [$label]}]}' "$state" ;;
  *) echo '{}' ;;
esac
`, { mode: 0o755 });

export const inRex = argv => ['bash', '-c', `echo $$ >${work}/own.pid; unset HC_TERMINAL_ID HC_SOCKET HC_SESSION; export REX_BLOCK=own; "$@"; exit`, 'rex-pane', ...argv];
export const choose = async (board, name, options) => {
  await shows(board, /❯/);
  await moveTo(board, new RegExp(`❯ [^│\\n]*${name}`), options);
};

before(async () => {
  const usual = socketPath({ XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR });
  fs.mkdirSync(path.dirname(usual), { recursive: true, mode: 0o700 });
  fs.symlinkSync(process.env.HC_SOCKET, usual);
  await succeed('adopt', 'coord', '--as', 'coord');
  await succeed('adopt', 'lead', '--as', 'lead', '--parent', 'coord');
  await succeed('adopt', 'quiet', '--as', 'quiet', '--parent', 'coord');
});
