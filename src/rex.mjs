import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { locate } from './agents.mjs';
import { HctError } from './errors.mjs';
import { attachCommand, usesDefaultCore } from './hc.mjs';
import { withLock } from './lock.mjs';
import { runCommand } from './lookup.mjs';
import { clean } from './text.mjs';

const CALL_MS = 8_000;
const PERFORM_MS = 3_000;
const POLL_MS = 400;
const NEW_MS = 60_000;
const WAIT_UP_MS = 10_000;
const WAIT_KEY_MS = 4_000;
const START_MS = 1_500;
const OPEN_LOCK_MS = 30_000;
const MIN_FAILURES = 2;
const MAX_LABEL = 128;
const TERMINAL = 'com.superlogical.terminal';
const ATTACHERS = ['hc', 'hc-rex', 'hc-rex-attach'];
const ADDRESS = /\[([a-z0-9]+)\]$/;

function kindOf(code, stderr) {
  if (code === 'ENOENT' || stderr.includes('no Rex server is running')) return 'unreachable';
  const status = /\(status=\d+(?: code=(\w+))?/.exec(stderr);
  return status ? status[1] ?? 'refused' : 'unanswered';
}

async function callRex(method, payload = {}) {
  const { code, stdout, stderr } = await runCommand('rex', ['--autostart=false', '--timeout', '5s', 'api', 'call', method, JSON.stringify(payload)], { timeout: CALL_MS });
  if (code !== 0) throw Object.assign(new HctError(`Rex を操作できない: ${clean(stderr).slice(0, 200) || code}`), { kind: kindOf(code, stderr) });
  return JSON.parse(stdout || '{}');
}

const addressIn = label => ADDRESS.exec(label ?? '')?.[1] ?? null;

function blocksOf(session, view) {
  return (view.windows ?? []).flatMap(window => (window.layers ?? []).flatMap(layer => (layer.blocks ?? []).map(block => {
    const isAlone = layer.kind !== 'floating' && window.layers.length === 1 && layer.blocks.length === 1;
    return {
      id: block.block_id,
      owner: block.owner ?? null,
      address: addressIn(block.label) ?? (isAlone ? addressIn(window.label) : null),
      session: session.session_id,
      window: window.window_id,
      layer: layer.kind === 'floating' ? layer.layer_id : null,
      isMinimized: layer.state === 'minimized',
      place: clean(`${session.label} / ${window.label}`),
    };
  })));
}

async function readRex(call) {
  const sessions = (await call('session.list')).sessions ?? [];
  const views = await Promise.all(sessions.map(({ session_id: id }) => call('session.view', { session_id: id }).catch(error => {
    if (error.kind === 'session_not_found') return null;
    throw error;
  })));
  const present = sessions.map((session, index) => ({ session, view: views[index] })).filter(({ view }) => view);
  return { sessions: present.map(({ session }) => session), blocks: present.flatMap(({ session, view }) => blocksOf(session, view)) };
}

const processOf = (call, block) => call(`${TERMINAL}.process`, { session_id: block.session, block_id: block.id, args: {} });

function commandLine(pid) {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
  } catch {
    return [];
  }
}

const pidsIn = ({ child, foreground, ancestors }) => [child, foreground, ...(ancestors ?? [])].filter(Boolean).map(({ pid }) => pid);

function environmentOf(pid) {
  try {
    return Object.fromEntries(fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').filter(line => line.includes('=')).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  } catch {
    return null;
  }
}

function attachesTo(pid, { address, name }) {
  const words = commandLine(pid).filter(Boolean);
  const start = words.slice(0, 2).findIndex(word => ATTACHERS.includes(path.basename(word)));
  if (start < 0) return false;
  const rest = words.slice(start + 1);
  const targets = path.basename(words[start]) === 'hc-rex-attach' ? rest : rest.slice(rest.indexOf('attach') + 1 || rest.length);
  if (!targets.some(word => word === address || word === name)) return false;
  const env = environmentOf(pid);
  return env !== null && usesDefaultCore(env);
}

const isAttached = async (call, block, terminal) => pidsIn(await processOf(call, block)).some(pid => attachesTo(pid, terminal));

async function findByHand(call, { blocks }, terminal) {
  const plain = blocks.filter(({ address }) => address === null);
  const processes = await Promise.all(plain.map(block => processOf(call, block).catch(() => ({}))));
  return plain.find((_, index) => pidsIn(processes[index]).some(pid => attachesTo(pid, terminal))) ?? null;
}

function ancestorsOf(pid) {
  const found = [];
  for (let current = pid; current > 1 && !found.includes(current);) {
    found.push(current);
    try {
      const stat = fs.readFileSync(`/proc/${current}/stat`, 'utf8');
      current = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
    } catch {
      break;
    }
  }
  return found;
}

async function findOwn(call, { blocks }, env) {
  const id = env.HC_TERMINAL_ID;
  if (id) {
    for (const block of blocks.filter(({ address }) => address === id)) if (await isAttached(call, block, { address: id })) return block;
    return null;
  }
  const block = blocks.find(({ id: blockId }) => blockId === env.REX_BLOCK);
  const child = block && (await processOf(call, block)).child;
  return child && ancestorsOf(process.pid).includes(child.pid) ? block : null;
}

async function findView(call, { blocks }, terminal) {
  for (const block of blocks.filter(({ address }) => address === terminal.address)) {
    if (await isAttached(call, block, terminal)) return block;
  }
  return null;
}

async function clientOf(call, own) {
  const clients = ((await call('client.list')).clients ?? []).filter(client => client.connection_state !== 'lost');
  const owner = clients.find(client => client.client_id === own.owner);
  if (owner) return owner.client_id;
  const apps = clients.filter(client => client.info?.kind === 'app' && client.session_ids?.includes(own.session));
  if (apps.length !== 1) throw new HctError('使っている Rex の画面が分からない');
  return apps[0].client_id;
}

async function raise(call, view) {
  if (view.layer) {
    await call('session.set_layer_state', { session_id: view.session, layer_id: view.layer, state: 'normal', focus: true })
      .catch(error => (view.isMinimized ? Promise.reject(error) : null));
  }
  await call('session.focus_block', { session_id: view.session, block_id: view.id });
}

async function select(call, view, own) {
  const client = await clientOf(call, own);
  const perform = (action, args) => call('client.perform', { client_id: client, action, ...(args ? { args } : {}), timeout_ms: PERFORM_MS });
  const move = () => perform('session.select', { session_id: view.session, window_id: view.window });
  await move().catch(async () => {
    await perform('session.refresh');
    await move();
  });
}

const realPath = place => {
  try { return fs.realpathSync(place); } catch { return path.resolve(place); }
};

export async function locationOf(cwd, { run = runCommand, env = process.env } = {}) {
  if (!cwd?.trim()) return { group: 'herdr', worktree: '' };
  const place = realPath(cwd.trim());
  const relative = path.relative(realPath(env.HERDR_WORKTREE_ROOT || path.join(os.homedir(), '.herdr', 'worktrees')), place);
  const inside = relative === '' || relative.split(path.sep)[0] === '..' ? [] : relative.split(path.sep);
  const ask = async question => {
    const { code, stdout } = await run('git', ['-C', place, 'rev-parse', '--path-format=absolute', question]);
    return code === 0 && stdout.trim() ? realPath(stdout.trim()) : '';
  };
  const [common, top] = await Promise.all([ask('--git-common-dir'), ask('--show-toplevel')]);
  const main = path.basename(common) === '.git' ? path.dirname(common) : common;
  return {
    group: clean(path.basename(main) || path.basename(top) || inside[0] || path.basename(place)) || 'herdr',
    worktree: clean((main && top && top !== main ? path.basename(top) : '') || (inside.length > 1 ? inside[1] : '')),
  };
}

async function createOnce(call, method, payload) {
  const request = { ...payload, idempotency_key: randomUUID() };
  return call(method, request).catch(error => (error.kind === 'unanswered' ? call(method, request) : Promise.reject(error)));
}

async function open(call, { sessions }, terminal) {
  const program = locate('hc-rex-attach');
  if (!program) throw new HctError('hc-rex-attach が見つからない');
  const { group, worktree } = await locationOf(terminal.cwd);
  const suffix = ` [${terminal.address}]`;
  const name = clean(terminal.name) || clean(terminal.status?.app) || path.basename(terminal.argv?.[0] ?? '') || terminal.address;
  const label = `${worktree ? `${worktree}: ` : ''}${name}`.slice(0, MAX_LABEL - suffix.length) + suffix;
  const isFolder = fs.statSync(terminal.cwd ?? '', { throwIfNoEntry: false })?.isDirectory();
  const options = { command: [program, terminal.address], ...(isFolder ? { cwd: terminal.cwd } : {}) };
  const layout = { block: { flavor: `${TERMINAL}.shell`, label, options } };
  const session = sessions.find(entry => entry.label === group);
  const created = session ? null : await createOnce(call, 'session.create', { label: group, initial_windows: [{ window_label: label, layout }] });
  const window = created ? created.initial_windows[0]
    : await createOnce(call, 'session.new_window', { session_id: session.session_id, window_label: label, focus: false, layout });
  return {
    id: window.block_ids[0], session: created?.session_id ?? session.session_id, window: window.window_id, place: `${group} / ${label}`,
  };
}

export function syncIsRunning(runtime = process.env.XDG_RUNTIME_DIR) {
  return fs.readdirSync('/proc').filter(name => /^\d+$/.test(name)).some(pid => {
    if (path.basename(commandLine(pid)[0] ?? '') !== 'hc-rex-sync') return false;
    try {
      return fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').includes(`XDG_RUNTIME_DIR=${runtime}`);
    } catch {
      return false;
    }
  });
}

const patience = (terminal, isSyncing, limit) => (isSyncing && Date.now() - terminal.created_ms < NEW_MS ? limit : 0);

async function readOnce(call, terminal, env) {
  const rex = await readRex(call);
  const own = await findOwn(call, rex, env);
  const view = own && await findView(call, rex, terminal);
  return { rex, own, view, isMarked: rex.blocks.some(({ address }) => address === terminal.address) };
}

async function look(call, terminal, env, limit = 0) {
  let failures = 0;
  for (const began = Date.now(); ;) {
    const found = await readOnce(call, terminal, env).catch(error => ({ error }));
    const waited = Date.now() - began;
    if (found.error) {
      failures += 1;
      if (found.error.kind === 'unreachable' || (failures >= MIN_FAILURES && waited >= Math.max(limit, START_MS))) throw found.error;
    } else {
      if (!found.own) throw new HctError('この画面を表示している Rex のタブが分からない');
      if (found.view) return found;
      if (waited >= Math.max(limit, found.isMarked ? START_MS : 0)) return { ...found, view: await findByHand(call, found.rex, terminal) };
    }
    await sleep(POLL_MS);
  }
}

async function reveal(call, view, own, state) {
  const shown = { state, place: view.place, isFloating: Boolean(view.layer), isFocused: false };
  try {
    await raise(call, view);
  } catch {
    return { ...shown, isMinimized: Boolean(view.isMinimized) };
  }
  return select(call, view, own).then(() => ({ ...shown, isFocused: true }), () => shown);
}

async function openOnce(call, { rex, own }, terminal, env) {
  try {
    return await reveal(call, await open(call, rex, terminal), own, 'opened');
  } catch (error) {
    if (error.kind !== 'unanswered') throw error;
    const { view } = await look(call, terminal, env, WAIT_KEY_MS).catch(() => ({}));
    if (!view) throw error;
    return reveal(call, view, own, 'opened');
  }
}

const openAlone = (call, terminal, env) => withLock(`rex-${terminal.address}-${terminal.created_ms}`, async () => {
  const found = await look(call, terminal, env);
  return found.view ? reveal(call, found.view, found.own, 'shown') : openOnce(call, found, terminal, env);
}, { limit: OPEN_LOCK_MS });

export async function openInRex(terminal, { call = callRex, env = process.env, isSyncing = syncIsRunning() } = {}) {
  if (!env.REX_BLOCK && !env.HC_TERMINAL_ID) throw new HctError('Rex の外で動いている');
  if (!usesDefaultCore(env)) throw new HctError('既定ではない hc に接続している');
  const found = await look(call, terminal, env, patience(terminal, isSyncing, WAIT_KEY_MS));
  const result = found.view ? await reveal(call, found.view, found.own, 'shown') : await openAlone(call, terminal, env);
  return env.HC_TERMINAL_ID ? { ...result, attach: attachCommand(terminal.address, env) } : result;
}

export async function showInsteadOfAttaching(terminal, { call = callRex, env = process.env, isSyncing = syncIsRunning() } = {}) {
  if (!env.REX_BLOCK || !usesDefaultCore(env)) return null;
  try {
    const found = await look(call, terminal, env, patience(terminal, isSyncing, WAIT_UP_MS));
    if (!found.view) return found.isMarked || !isSyncing ? null : await openAlone(call, terminal, env);
    const result = await reveal(call, found.view, found.own, 'shown');
    if (result.isFocused) return result;
    const isGone = await look(call, terminal, env).then(({ view }) => !view, error => error.kind === 'unreachable');
    return isGone ? null : result;
  } catch {
    return null;
  }
}

export function describeShown({ state, place, isFloating, isFocused, isMinimized, attach }) {
  const where = `Rex のタブ「${place}」${isFloating ? 'のフロート' : ''}`;
  const elsewhere = attach ? `。ここに表示されない場合は ${attach} を別のペインで実行する` : '';
  if (isMinimized) return `${where}を元の大きさに戻せない。そのタブを選び、右下のカプセルをクリックする${elsewhere}`;
  if (!isFocused) return `${where}に表示している。自動では移動できないため、そのタブを選ぶ${elsewhere}`;
  return `${where}${state === 'opened' ? 'を開いて移動した' : 'へ移動した'}${elsewhere}`;
}
