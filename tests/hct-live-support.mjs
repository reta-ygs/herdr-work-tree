import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { rpc } from '../src/hc.mjs';
import { moveCursor, readCursor, readTab } from './hct-cursor.mjs';
import { cleanupOwnedHandles, findIsolatedProcesses, isViewArgv } from './hct-live-guard.mjs';

const bin = process.env.HCT_TEST_BIN;
export const work = process.env.HCT_TEST_WORK;
export const runtime = process.env.XDG_RUNTIME_DIR;
export const agents = path.join(work, 'agents');
const board = path.join(work, 'board.sh');
const callerDirectory = path.join(work, 'caller');
fs.mkdirSync(callerDirectory);

fs.mkdirSync(agents);
for (const app of ['claude', 'codex']) fs.writeFileSync(path.join(agents, app), `status() { printf '\\033]7501;state=%s:app=%s%s\\033\\\\' "$1" "$app" "\${2:+:kind=$2}"; }
app=$1 state=$2 kind=$3
status "$state" "$kind"
echo "agent $app ready"
while read -r line; do
  status working
  case "$line" in
    report\\ *) read -r _ state kind <<<"$line" ;;
    go\\ *) cd "\${line#go }" ;;
    job) sleep 4321 & "${process.env.HCT_TEST_SETSID}" sleep 4322 </dev/null >/dev/null 2>&1 & ;;
    loop) (while :; do sleep 4323; done) & ;;
    script) "${process.execPath}" -e "/*DuMmY-SeCrEt*/ setTimeout(() => {}, 4324000)" & ;;
    same-name) (exec -a "$app" "${process.execPath}" -e "setTimeout(() => {}, 4325000)") & ;;
    quit) exit ;;
    *) echo "got:$line" ;;
  esac
  status "$state" "$kind"
done
`);

export const gh = path.join(work, 'gh');
export const ghMode = path.join(work, 'gh.mode');
export const ghLog = path.join(work, 'gh.log');
const ghAnswers = path.join(work, 'gh.answers');
fs.mkdirSync(gh);
fs.writeFileSync(path.join(gh, 'gh'), `#!${process.execPath}
const fs = require('node:fs');
const { query = '', variables = {} } = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
const mode = fs.readFileSync(${JSON.stringify(ghMode)}, 'utf8');
fs.appendFileSync(${JSON.stringify(ghLog)}, JSON.stringify({ args: process.argv.slice(2), variables, watcher: !query.includes('headRefName:') }) + '\\n');
if (mode === 'stubborn') process.on('SIGTERM', () => {});
if (mode === 'hang' || mode === 'stubborn') return setInterval(() => {}, 1000);
if (mode === 'offline') { console.error('error connecting to api.github.com'); process.exit(1); }
if (mode === 'limited') { console.error('gh: API rate limit exceeded (HTTP 403)'); process.exit(1); }
const answers = JSON.parse(fs.readFileSync(${JSON.stringify(ghAnswers)}, 'utf8'));
const data = {};
if (!query && process.argv.some(word => word.includes('/releases/tags/'))) {
  const published_at = answers['release:' + process.argv.find(word => word.includes('/releases/tags/')).split('/').at(-1)];
  if (!published_at) { console.log('{}'); console.error('gh: Not Found (HTTP 404)'); process.exit(1); }
  console.log(JSON.stringify({ published_at }));
  process.exit(0);
}
if (!query) {
  const sha = process.argv.find(word => word.startsWith('head_sha='))?.slice(9);
  const workflow_runs = answers['runs:' + sha] ?? [];
  console.log(JSON.stringify({ total_count: workflow_runs.length, workflow_runs }));
  process.exit(0);
}
if (!query.includes('headRefName:')) {
  const errors = [];
  for (let index = 0; variables['o' + index]; index += 1) {
    const place = variables['o' + index] + '/' + variables['n' + index];
    const key = variables['p' + index] ? place + '#' + variables['p' + index] : place + '@' + variables['s' + index];
    data['r' + index] = key in answers ? answers[key] : variables['p' + index]
      ? { pullRequest: { state: 'OPEN', createdAt: '2026-01-01T00:00:00Z', headRefOid: 'c0', author: { login: 'alice' }, reviews: { nodes: [] }, commits: { nodes: [{ commit: { oid: 'c0' } }] } } }
      : { ref: null, object: null, refs: { nodes: [] } };
    if (!data['r' + index]) errors.push({ type: 'NOT_FOUND', path: ['r' + index], message: 'x' });
  }
  console.log(JSON.stringify({ data: { viewer: { login: 'me' }, rateLimit: { remaining: 4000 }, ...data }, errors }));
  process.exit(errors.length > 0 ? 1 : 0);
}
for (let index = 0; variables['b' + index]; index += 1) {
  data['r' + index] = { defaultBranchRef: { name: 'main' }, pullRequests: { nodes: variables['b' + index] === 'feature/tsk-101-panel' ? [{
    url: 'https://github.com/acme/shop/pull/41', title: '一覧の見た目を直す', state: 'OPEN', body: 'Fixes OPS-7', isCrossRepository: false, headRepositoryOwner: { login: 'acme' },
  }] : variables['b' + index] === 'feature/shipped' ? [{
    url: 'https://github.com/acme/shop/pull/43', state: answers['state:feature/shipped'] ?? 'MERGED', mergedAt: answers['state:feature/shipped'] ? null : '2099-01-01T00:00:00Z', headRefOid: answers['head:feature/shipped'], body: '', isCrossRepository: false, headRepositoryOwner: { login: 'acme' },
  }] : answers['pr:' + variables['b' + index]] ?? [] } };
}
console.log(JSON.stringify({ data }));
`, { mode: 0o755 });
fs.writeFileSync(path.join(gh, 'claude'), `#!/usr/bin/env bash
exec bash "${agents}/claude" claude idle
`, { mode: 0o755 });
fs.writeFileSync(ghMode, 'ok');
export const answer = answers => fs.writeFileSync(ghAnswers, JSON.stringify(answers));
answer({});
process.env.PATH = `${gh}:${process.env.PATH}`;
const allCalls = () => (fs.existsSync(ghLog) ? fs.readFileSync(ghLog, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []);
export const ghCalls = () => allCalls().filter(call => !call.watcher);
export const checkCalls = () => allCalls().filter(call => call.watcher).length;

export const hct = (...args) => hctWith({}, ...args);
export function hctWith(env, ...args) {
  return new Promise(resolve => {
    execFile(bin, args, { encoding: 'utf8', cwd: callerDirectory, env: { ...process.env, ...env } }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }));
  });
}
export async function succeed(...args) {
  const result = await hct(...args);
  assert.equal(result.code, 0, `hct ${args.join(' ')}: ${result.stderr}`);
  return result.stdout;
}
export const register = async (...args) => /: (\S+)\n/.exec(await succeed('wait', ...args))[1];
export const sql = statement => JSON.parse(execFileSync('agent-wait-graph-surreal', [], { input: `${statement};\n`, encoding: 'utf8', cwd: work }))[0];
export const list = async () => JSON.parse(await succeed('ls', '--json'));

export async function start(name, argv, extra = {}) {
  const { terminal } = await rpc('terminal.run', { argv, name, cwd: work, ...extra });
  return terminal?.address;
}
export const fake = (name, app, state, kind = '') => start(name, ['bash', path.join(agents, app), app, state, kind]);
export const screen = async name => execFileSync('hc', ['read', '--lines', '0', name], { encoding: 'utf8' });
export const keys = (name, ...names) => rpc('terminal.keys', { terminal: name, keys: names });
export const report = (name, ...words) => rpc('terminal.send', { terminal: name, text: `report ${words.join(' ')}`, force: true });

export async function until(check, what, limit = 15_000) {
  let last;
  for (const deadline = Date.now() + limit; Date.now() < deadline;) {
    last = await check();
    if (last) return last;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.fail(`時間内に確認できない: ${what}`);
}
export async function killAgent(name, app = 'claude') {
  const front = async () => (await rpc('terminal.get', { terminal: name })).foreground;
  const pid = await until(async () => {
    const found = await front();
    return found?.argv?.includes(app) && found.pid;
  }, `${name} の前面のエージェント`);
  process.kill(pid, 'SIGKILL');
  await until(async () => {
    const found = await front();
    return found?.argv && !found.argv.includes(app);
  }, `${name} の内側のシェル`);
}
export const shows = (name, pattern, limit) => until(async () => {
  const text = await screen(name);
  return pattern.test(text) && text;
}, `${name} に ${pattern}\n`, limit).catch(async error => {
  throw new Error(`${error.message}\n${await screen(name)}`);
});
async function keyEffect(name, key) {
  if (['right', 'enter', 'o'].includes(key)) {
    const { pid } = await rpc('terminal.get', { terminal: name });
    if (key === 'right') {
      const tab = await until(() => readTab(pid), `${name} の切り替え前のタブ`);
      return () => {
        const current = readTab(pid);
        return current && current !== tab;
      };
    }
    const cursor = readCursor(pid);
    if (cursor && !cursor.isRatatui) return () => !fs.existsSync(`/proc/${cursor.renderer}`);
    if (cursor?.isRatatui) {
      const before = await screen(name);
      return async () => {
        const next = readCursor(pid);
        if (next && (next.focus !== cursor.focus || next.modal !== cursor.modal || next.key !== cursor.key)) return true;
        return await screen(name) !== before;
      };
    }
  }
  const before = await screen(name);
  return async () => await screen(name) !== before;
}
export async function press(name, key, pattern, limit) {
  const changed = await keyEffect(name, key);
  if (key === 'ctrl+c') {
    const { pid } = await rpc('terminal.get', { terminal: name });
    await until(() => /-isig\b/.test(execFileSync('stty', ['-F', `/proc/${pid}/fd/0`, '-a'], { encoding: 'utf8' })), `${name} の Ctrl+C 入力`);
  }
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await keys(name, key);
    const moved = await until(changed, key, 2_000).catch(() => false);
    if (moved || key === 'ctrl+c') break;
  }
  return shows(name, pattern, limit);
}
const KEYS_HELD_MS = 1_000;
export async function moveTo(name, pattern, { stableList = false } = {}) {
  const { pid } = await rpc('terminal.get', { terminal: name });
  const isFound = await moveCursor(pattern, {
    look: async () => readCursor(pid), down: () => keys(name, 'down'), until: check => until(check, `${name} のカーソルの移動`),
  });
  if (!isFound) assert.fail(`選べない: ${name} の ${pattern}\n${await screen(name)}`);
  if (!stableList) await new Promise(resolve => setTimeout(resolve, KEYS_HELD_MS));
  await shows(name, pattern);
}
export const processes = pattern => findIsolatedProcesses({
  socket: process.env.HC_SOCKET,
  workDir: work,
  pattern,
}).pids;
export const viewProcesses = () => findIsolatedProcesses({
  socket: process.env.HC_SOCKET,
  workDir: work,
  matchArgv: isViewArgv,
}).pids;

const ownedBoards = [];

export async function openBoard(name, cols = 110, rows = 30, option = '--all', wrap = argv => argv) {
  const variables = ['HCT_OWNER', 'HCT_CONFIG', 'XDG_STATE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR', 'HC_SESSION', 'HC_SOCKET', 'AGENT_WAIT_GRAPH_SURREAL_ENDPOINT', 'HOME', 'PATH', 'NODE_COMPILE_CACHE'];
  const env = Object.fromEntries(variables.map(variable => [variable, process.env[variable]]));
  const created = await rpc('terminal.run', { argv: wrap(['bash', board, bin, path.join(work, name), option]), name, cwd: work, size: { cols, rows }, env });
  const terminal = created?.address ? created : created?.terminal;
  if (terminal?.address) {
    const info = typeof terminal.created_ms === 'number' ? terminal : await rpc('terminal.get', { terminal: terminal.address }).catch(() => null);
    ownedBoards.push({ name, address: terminal.address, created_ms: info?.created_ms ?? null });
  }
  return terminal?.address;
}

fs.writeFileSync(board, 'stty -a >"$2.before"\n"$1" view $3\necho "view exit $?"\nstty -a >"$2.after"\nexec sleep 600\n');
if (process.env.HCT_TEST_SESSIONS !== '0') {
  for (const session of [
    ['coord', 'claude', 'idle'], ['lead', 'codex', 'idle'], ['api', 'codex', 'blocked', 'permission'],
    ['gate', 'claude', 'idle'], ['loose', 'codex', 'blocked', 'question'], ['quiet', 'codex', 'idle'],
  ]) await fake(...session);
  await start('shell', ['bash', '--norc']);
  await until(async () => (await list()).summary.agents === 6, '仮のエージェントの状態報告');
}
after(async () => {
  const leftover = viewProcesses();
  const cleaned = leftover.length > 0
    ? await cleanupOwnedHandles({
        handles: ownedBoards,
        socket: process.env.HC_SOCKET,
        workDir: work,
        readTerminal: address => rpc('terminal.get', { terminal: address }),
        killTerminal: address => rpc('terminal.kill', { terminal: address }),
      })
    : { ok: true, closed: [], refused: [], errors: [] };
  assert.deepEqual(fs.readdirSync(callerDirectory), []);
  assert.deepEqual(cleaned.errors, []);
  assert.deepEqual(cleaned.refused, []);
  assert.deepEqual(leftover, []);
});
