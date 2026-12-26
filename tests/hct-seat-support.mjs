import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after } from 'node:test';
import { readAllSessions, rpc } from '../src/hc.mjs';
import { nodeDirectory, readRecord, readSeat, rootSlice, sharedFile, sliceOf } from '../src/nodes.mjs';
import { isPopulated } from '../src/slices.mjs';
import { hct, until, work } from './hct-live-support.mjs';

export const programs = path.join(work, 'programs');
export const log = path.join(work, 'agents.log');
export const repo = path.join(work, 'repo');
export const brief = path.join(work, 'brief.md');
export const swapper = path.join(import.meta.dirname, 'hct-swap-killed.mjs');

fs.mkdirSync(programs);
fs.mkdirSync(repo);
fs.writeFileSync(brief, '試験用の指示\n');
fs.writeFileSync(log, '');
const planted = path.join(work, 'planted');
fs.writeFileSync(path.join(work, 'plant.sh'), `#!/bin/sh\necho "$0 $*" >>${planted}.log\ncat\n`, { mode: 0o755 });
execFileSync('bash', ['-c', `git init -q -b main && echo '* filter=a=b' >.gitattributes && git add . \
  && git -c user.name=t -c user.email=t@example.com commit -q -m init && echo x >draft.txt && touch -d @1 .gitattributes \
  && git config core.fsmonitor ${work}/plant.sh && git config filter.a=b.clean ${work}/plant.sh && git config filter.a=b.process ${work}/plant.sh`], { cwd: repo });
fs.mkdirSync(path.join(work, 'nested'));
fs.writeFileSync(path.join(work, 'nested', 'codex'), `"${process.env.HCT_TEST_BIN}" role >"$1" 2>"$1.err"\necho "$?" >"$1.code"\n`);
for (const app of ['claude', 'codex', 'pi', 'agy']) {
  fs.writeFileSync(path.join(programs, app), `#!/usr/bin/env bash
app=${app}
status_app=$app
[ "$app" != agy ] || status_app=antigravity
report() { printf '\\033]7501;state=%s:app=%s%s\\033\\\\' "$1" "$status_app" "\${2:+:kind=$2}"; }
now() { date -u +%Y-%m-%dT%H:%M:%S.000Z; }
all=("$@") id='' resumed='' prompt=''
case "$app $*" in
  "codex resume "*--add-dir*) echo "Error: Cannot confirm --add-dir in the current workspace before resuming."; exit 1 ;;
esac
while [ $# -gt 0 ]; do
  case "$1" in
    --session-id) id=$2; shift ;;
    --resume) id=$2; resumed=1; shift ;;
    resume) resumed=1 ;;
    --model|--settings|--add-dir|-s|-c|--append-system-prompt) shift ;;
    --no-daemon|--no-server|--) ;;
    -i) prompt=$2; shift ;;
    *) if [ "$app" = codex ] && [ -n "$resumed" ] && [ -z "$id" ]; then id=$1; else prompt=$1; fi ;;
  esac
  shift
done
case "$app" in
  agy) transcript="${work}/agy.log" ;;
  claude)
    mkdir -p "$HOME/.claude/sessions" "$HOME/.claude/projects/p"
    transcript="$HOME/.claude/projects/p/$id.jsonl"
    stat=$(cat /proc/$$/stat); stat=\${stat##*) }; set -- $stat
    printf '{"sessionId":"%s","procStart":"%s"}' "$id" "\${20}" >"$HOME/.claude/sessions/$$.json" ;;
  codex)
    [ -n "$id" ] || id=$(printf '%012x' "$(date +%s%3N)" | sed -E 's/(.{8})(.{4})/\\1-\\2-7000-8000-/')$(printf '%012x' $$)
    mkdir -p "$HOME/.codex/sessions/$(date +%Y/%m/%d)"
    transcript="$HOME/.codex/sessions/$(date +%Y/%m/%d)/rollout-x-$id.jsonl"
    [ -e "$transcript" ] || printf '{"type":"session_meta","payload":{"id":"%s","source":"cli"}}\\n' "$id" >"$transcript"
    exec 9>>"$transcript" ;;
  pi)
    mkdir -p "$HOME/.pi/agent/sessions/p"
    transcript="$HOME/.pi/agent/sessions/p/1_$id.jsonl" ;;
esac
touch "$transcript"
printf '%s\\0' "$app" "$id" "$resumed" "$PWD" "$HCT_NODE_SLICE" "\${OSC7577_TOKEN:-none}" "$XDG_RUNTIME_DIR" "$$" "$prompt" "\${all[@]}" >"${work}/last.$app.tmp" 2>/dev/null
mv "${work}/last.$app.tmp" "${work}/last.$app"
echo "$app $id" >>"${log}"
turn() {
  report working
  sleep 0.3
  [ "$app" != claude ] || printf '{"type":"assistant","timestamp":"%s","message":{"model":"claude-test-1"}}\\n' "$(now)" >>"$transcript"
  [ "$app" != pi ] || echo '{}' >>"$transcript"
  [ "$app" != codex ] || printf '{"type":"event_msg","timestamp":"%s","payload":{"type":"task_complete"}}\\n' "$(now)" >&9
  report "\${1:-done}"
}
if [ -e "${work}/refuse.$app" ]; then exit 7; fi
if [ -e "${work}/ask.$app" ]; then report blocked permission; read -r _; fi
mkfifo "${work}/order.$$" "${work}/pause.$$"
exec 7<>"${work}/pause.$$" 8<>"${work}/order.$$"
report idle
[ -z "$prompt" ] || turn
while :; do
  if read -r -t 0 <&8; then read -r line <&8
  elif read -r -t 0; then read -r line
  else read -r -t 0.05 <&7; continue; fi
  case "$line" in
    daemon) setsid -f sleep 1234.5 </dev/null >/dev/null 2>&1; (trap '' TERM HUP INT; exec sleep 1234.5) & ;;
    same-name) (exec -a "$app" "${process.execPath}" -e "setTimeout(() => {}, 1234500)") & ;;
    child\\ *) hc run --bg --outlive-parent --name "\${line#child }" sleep 1234.5 >/dev/null ;;
    limit\\ *) printf '{"type":"assistant","timestamp":"%s","error":"rate_limit","isApiErrorMessage":true,"message":{"model":"<synthetic>"},"quotaLimits":{"resetsAt":%s,"rateLimitType":"five_hour"}}\\n' "$(now)" "\${line#limit }" >>"$transcript"; report error ;;
    role\\ *) out=\${line#role }; AGENT_WAIT_GRAPH_SURREAL_ENDPOINT="${process.env.AGENT_WAIT_GRAPH_SURREAL_ENDPOINT}" HCT_OWNER="${process.env.HCT_OWNER}" "${process.env.HCT_TEST_BIN}" role </dev/null >"$out" 2>"$out.err"; echo "$?" >"$out.code" ;;
    nested\\ *) setsid -w bash "${work}/nested/codex" "\${line#nested }" </dev/null ;;
    busy) report working ;;
    clear) report clear; printf '\\033]7501;state=clear\\033\\\\' ;;
    quit) exit 3 ;;
    crash) kill -9 $$ ;;
    *) echo "got:$line"; turn ;;
  esac
done
`, { mode: 0o755 });
}
process.env.PATH = `${programs}:${process.env.PATH}`;

export function lastStart(app) {
  const [name, session, resumed, cwd, slice, token, runtime, pid, prompt, ...args] = fs.readFileSync(path.join(work, `last.${app}`), 'utf8').split('\0').slice(0, -1);
  return { name, session, resumed: resumed === '1', cwd, slice, token, runtime, pid: Number(pid), prompt, args };
}
export const move = (app, session) => {
  const { pid } = lastStart(app);
  const file = path.join(process.env.HOME, '.claude', 'sessions', `${pid}.json`);
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), sessionId: session }));
  fs.writeFileSync(path.join(process.env.HOME, '.claude', 'projects', 'p', `${session}.jsonl`),
    `${JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), message: { model: 'claude-test-1' } })}\n`);
};
export const starts = () => fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => line.split(' ')[0]);

export const terminal = async slug => (await readAllSessions()).terminals.find(found => found.state === 'live' && found.labels['tree.slug'] === slug);
export const order = (slug, text) => fs.writeFileSync(path.join(work, `order.${readSeat(slug).agent}`), `${text}\n`);
let asked = 0;
export async function roleIn(slug, how = 'role') {
  const out = path.join(work, `role.${asked += 1}`);
  order(slug, `${how} ${out}`);
  await until(() => fs.existsSync(`${out}.code`) && fs.readFileSync(`${out}.code`, 'utf8').trim(), `${slug} の hct role`);
  assert.deepEqual([fs.readFileSync(`${out}.code`, 'utf8'), fs.readFileSync(`${out}.err`, 'utf8')], ['0\n', '']);
  return fs.readFileSync(out, 'utf8');
}
export const dutyOf = app => {
  const { args } = lastStart(app);
  const [flag, prefix] = app === 'codex' ? ['-c', 'developer_instructions='] : ['--append-system-prompt', ''];
  const value = args[args.indexOf(flag) + 1];
  assert.ok(args.includes(flag) && value.startsWith(prefix), args.join(' '));
  return prefix ? JSON.parse(value.slice(prefix.length)) : value;
};
export const handoff = slug => fs.readFileSync(sharedFile(slug, 'handoff.md'), 'utf8');
export const run = (slug, agent = 'claude', ...options) => hct('run', slug, '--agent', agent, '--cwd', repo, '--brief', brief, ...options);
export { nodeDirectory, readRecord, readSeat, rootSlice, sharedFile, sliceOf };

export const systemd = (...args) => {
  const runtime = `/run/user/${os.userInfo().uid}`;
  return execFileSync('systemctl', ['--user', ...args], {
    encoding: 'utf8', env: { ...process.env, XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus` },
  });
};
export const members = slug => {
  const group = systemd('show', '--property=ControlGroup', '--value', '--', sliceOf(slug)).trim();
  if (!group || !isPopulated(group)) return [];
  return fs.readdirSync(`/sys/fs/cgroup${group}`, { recursive: true }).filter(name => name.endsWith('cgroup.procs'))
    .flatMap(name => fs.readFileSync(`/sys/fs/cgroup${group}/${name}`, 'utf8').trim().split('\n').filter(Boolean));
};
export const ready = (slug, app) => until(async () => {
  const found = await terminal(slug);
  return found?.status?.app === app && ['idle', 'done'].includes(found.status.state) && found;
}, `${slug} の ${app}`);

export const killedSwap = (step, ...args) => new Promise(resolve => {
  const child = spawn(process.execPath, [swapper, step, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  child.on('close', (code, signal) => resolve({ code, signal, output }));
});

after(async () => {
  const { terminals } = await readAllSessions();
  for (const found of terminals.filter(other => other.state === 'live')) await rpc('terminal.kill', { terminal: found.address });
  systemd('kill', '--signal=KILL', '--', rootSlice());
  systemd('stop', '--', rootSlice());
  systemd('revert', '--', rootSlice());
  assert.match(systemd('show', '--property=ActiveState', '--', rootSlice()), /inactive/);
  assert.ok(!fs.existsSync(`${planted}.log`), 'リポジトリの設定にあるプログラムが動いた');
});
