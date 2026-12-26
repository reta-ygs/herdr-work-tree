import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { buildBoard } from '../src/board.mjs';
import { runCommand } from '../src/lookup.mjs';
import { describeShown, locationOf, openInRex, showInsteadOfAttaching, syncIsRunning } from '../src/rex.mjs';
import { boardSpec, detailSpec } from '../src/spec.mjs';
import { buildEntries } from '../src/entries.mjs';
import { indexTargets } from '../src/sections.mjs';
import { width } from '../src/text.mjs';
import { visible } from './hct-rows.mjs';

const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hct-rex.')));
const programs = path.join(work, 'bin');
fs.mkdirSync(programs);
fs.writeFileSync(path.join(programs, 'hc-rex-attach'), '#!/bin/sh\n', { mode: 0o755 });
process.env.PATH = `${programs}:${process.env.PATH}`;

const standins = [];
const standin = async (program, args = [], session = 'default') => {
  const env = { ...process.env, XDG_RUNTIME_DIR: work, HC_SESSION: session };
  delete env.HC_SOCKET;
  const child = spawn('bash', ['-c', 'echo ready; read -r _', ...args], { argv0: program, stdio: ['pipe', 'pipe', 'ignore'], env });
  standins.push(child);
  await once(child.stdout, 'data', { signal: AbortSignal.timeout(10_000) });
  return child.pid;
};
after(() => {
  for (const child of standins) child.kill('SIGKILL');
  fs.rmSync(work, { recursive: true, force: true });
});

const attached = await standin('hc-rex-attach', ['t5']);
const shell = await standin('zsh');
const env = { REX_BLOCK: 'own', XDG_RUNTIME_DIR: work };
const block = (id, label, extra = {}) => ({ block_id: id, label, owner: null, ...extra });
const tiled = (id, label, ...blocks) => ({ window_id: id, label, layers: [{ kind: 'tiled', blocks }] });
const own = tiled('w-own', 'zsh', block('own', 'zsh', { owner: 'me' }));
const coord = { address: 't5', name: 'coord', cwd: work, parent: null, labels: {}, created_ms: 1, state: 'live' };

const failure = kind => Object.assign(new Error(`Rex: ${kind}`), { kind });

function fakeRex({ sessions, pids = {}, clients = [{ client_id: 'me', connection_state: 'connected', info: { kind: 'app' }, session_ids: ['s1'] }], fail = [], onCall = () => {} }) {
  const calls = [];
  const views = structuredClone(sessions);
  const call = async (method, params = {}) => {
    calls.push([method, params]);
    await onCall(method, views, params, calls);
    if (fail.includes(method)) throw failure('refused');
    const session = views.find(({ session_id: id }) => id === params.session_id);
    if (method === 'session.list') return { sessions: views.map(({ session_id, label }) => ({ session_id, label })) };
    if (method === 'session.view') return session;
    if (method === 'client.list') return { clients };
    if (method === 'com.superlogical.terminal.process') return { child: { pid: { own: process.pid, ...pids }[params.block_id] ?? attached } };
    if (method === 'session.new_window') {
      session.windows.push(tiled('w-new', params.window_label, block('new', params.layout.block.label)));
      return { window_id: 'w-new', block_ids: ['new'] };
    }
    if (method === 'session.set_layer_state') {
      for (const window of session.windows) {
        const layer = window.layers.find(({ layer_id: id }) => id === params.layer_id);
        if (!layer) continue;
        delete layer.state;
        if (params.focus) window.focused_block_id = layer.blocks[0].block_id;
      }
    }
    if (method === 'session.focus_block') {
      const window = session?.windows.find(({ layers }) => layers.some(({ blocks }) => blocks.some(({ block_id: id }) => id === params.block_id)));
      if (window) window.focused_block_id = params.block_id;
    }
    if (method === 'session.create') return { session_id: 's-new', initial_windows: [{ window_id: 'w-new', block_ids: ['new'] }] };
    return {};
  };
  const of = method => calls.filter(([name]) => name === method).map(([, params]) => params);
  return { call, of, views };
}
const session = (...windows) => ({ session_id: 's1', label: path.basename(work), windows });
const opened = rex => rex.of('session.new_window').length + rex.of('session.create').length;

test('a session that is already shown is focused for the client in use and never opened twice', async () => {
  const other = { client_id: 'other', connection_state: 'connected', info: { kind: 'app' }, session_ids: ['s1'] };
  const mine = { ...other, client_id: 'me' };
  const windows = {
    'block label': tiled('w5', 'renamed', block('b5', 'coord [t5]')),
    'window label': tiled('w5', 'coord [t5]', block('b5', 'zsh')),
    floating: { window_id: 'w5', label: 'x', layers: [{ kind: 'tiled', blocks: [block('b1', 'x')] }, { kind: 'floating', layer_id: 'l5', blocks: [block('b5', 'coord [t5]')] }] },
    minimized: { window_id: 'w5', label: 'x', layers: [{ kind: 'tiled', blocks: [block('b1', 'x')] }, { kind: 'floating', layer_id: 'l5', state: 'minimized', blocks: [block('b5', 'coord [t5]')] }] },
  };
  for (const [name, window] of Object.entries(windows)) {
    for (const show of [openInRex, showInsteadOfAttaching]) {
      const rex = fakeRex({ sessions: [session(own, window)], clients: [other, mine] });
      const result = await show(coord, { call: rex.call, env, isSyncing: true });
      assert.deepEqual([result.state, result.isFocused], ['shown', true], name);
      const isFloat = ['floating', 'minimized'].includes(name);
      assert.deepEqual(rex.of('session.set_layer_state'), isFloat ? [{ session_id: 's1', layer_id: 'l5', state: 'normal', focus: true }] : []);
      assert.deepEqual(rex.of('session.focus_block'), [{ session_id: 's1', block_id: 'b5' }]);
      assert.match(describeShown(result), isFloat ? /」のフロートへ移動した$/ : /」へ移動した$/);
      const [selected] = rex.of('client.perform');
      assert.deepEqual([selected.client_id, selected.action, selected.args], ['me', 'session.select', { session_id: 's1', window_id: 'w5' }]);
      assert.equal(opened(rex), 0);
    }
  }
});

test('a pane that someone attached by hand is used, and other panes are not mistaken for it', async () => {
  const cases = [
    [['hc', 'attach', 't5'], true], [['hc', 'attach', 'coord'], true], [['hc-rex', 'attach', 't5'], true], [['hc-rex-attach', 't5'], true],
    [['hc', 'attach', 't55'], false], [['hc', 'logs', 't5'], false], [['vim', 'attach', 't5'], false],
  ];
  for (const [command, isFound] of cases) {
    const rex = fakeRex({ sessions: [session(own, tiled('w7', 'zsh', block('b7', 'zsh')))], pids: { b7: await standin(command[0], command.slice(1)) } });
    const result = await openInRex(coord, { call: rex.call, env, isSyncing: true });
    assert.deepEqual([result.state, opened(rex)], isFound ? ['shown', 0] : ['opened', 1], command.join(' '));
    if (isFound) assert.deepEqual(rex.of('session.focus_block'), [{ session_id: 's1', block_id: 'b7' }]);
  }
  const elsewhere = await standin('hc', ['attach', 't5'], 'other');
  const rex = fakeRex({ sessions: [session(own, tiled('w7', 'zsh', block('b7', 'zsh')))], pids: { b7: elsewhere } });
  assert.equal((await openInRex(coord, { call: rex.call, env, isSyncing: true })).state, 'opened');
});

test('a labelled pane is not focused unless it is known to show the session', async () => {
  const elsewhere = await standin('hc-rex-attach', ['t5'], 'other');
  const other = fakeRex({ sessions: [session(own, coordTab())], pids: { b5: elsewhere } });
  assert.equal((await openInRex(coord, { call: other.call, env, isSyncing: true })).state, 'opened');
  assert.ok(other.of('session.focus_block').every(({ block_id: id }) => id !== 'b5'));
  const silent = fakeRex({
    sessions: [session(own, coordTab())],
    onCall: (method, _views, params) => { if (method.endsWith('.process') && params.block_id === 'b5') throw failure('refused'); },
  });
  await assert.rejects(openInRex(coord, { call: silent.call, env, isSyncing: true }), /refused/);
  assert.equal(await showInsteadOfAttaching(coord, { call: silent.call, env, isSyncing: true }), null);
  assert.deepEqual([opened(silent), silent.of('session.focus_block').length], [0, 0]);
});

test('opening a session twice at the same time makes one tab, and others do not wait for it', async () => {
  const other = { ...coord, address: 't6', name: 'lead' };
  const rex = fakeRex({ sessions: [session(own)], pids: { t5: attached, t6: await standin('hc-rex-attach', ['t6']) } });
  const call = async (method, params) => {
    const result = await rex.call(method, params);
    if (method !== 'session.new_window') return result;
    const made = rex.views[0].windows.at(-1);
    const id = params.window_label.slice(-3, -1);
    made.layers[0].blocks[0].block_id = id;
    made.window_id = `w-${id}`;
    return { window_id: made.window_id, block_ids: [id] };
  };
  const results = await Promise.all([openInRex, showInsteadOfAttaching].map(show => show(coord, { call, env, isSyncing: true })).concat(openInRex(other, { call, env, isSyncing: true })));
  assert.deepEqual(results.map(({ state }) => state).sort(), ['opened', 'opened', 'shown']);
  assert.deepEqual(rex.of('session.new_window').map(params => params.window_label).sort(), ['coord [t5]', 'lead [t6]']);
});

const coordTab = () => tiled('w5', 'coord [t5]', block('b5', 'coord [t5]'));

test('a failed read during the wait does not lead to a second view', async () => {
  const other = { session_id: 's2', label: 'other', windows: [] };
  for (const kind of ['session_not_found', 'unanswered']) {
    for (const created_ms of [Date.now(), 1]) {
      let reads = 0;
      const rex = fakeRex({
        sessions: [session(own), other],
        onCall: (method, views, params) => {
          if (method !== 'session.view' || params.session_id !== 's2') return;
          reads += 1;
          if (reads === 1 && created_ms === 1) views[0].windows.push(coordTab());
          if (reads === 3) views[0].windows.push(coordTab());
          if (reads === 1) throw failure(kind);
        },
      });
      const result = await showInsteadOfAttaching({ ...coord, created_ms }, { call: rex.call, env, isSyncing: true });
      assert.deepEqual([result?.state, result?.isFocused, opened(rex)], ['shown', true, 0], `${kind} ${created_ms}`);
    }
  }
});

test('a Rex that has stopped is not waited for', async () => {
  const rex = fakeRex({ sessions: [session(own)], onCall: () => { throw failure('unreachable'); } });
  assert.equal(await showInsteadOfAttaching({ ...coord, created_ms: Date.now() }, { call: rex.call, env, isSyncing: true }), null);
  assert.equal(rex.of('session.list').length, 1);
});

test('a tab is opened once when Rex does not answer in time', async () => {
  const late = { ...coord, cwd: work };
  for (const [method, label] of [['session.new_window', path.basename(work)], ['session.create', 'other']]) {
    const rex = fakeRex({
      sessions: [{ ...session(own), label }],
      onCall: (name, _views, _params, calls) => { if (name === method && calls.filter(([other]) => other === method).length === 1) throw failure('unanswered'); },
    });
    const result = await showInsteadOfAttaching(late, { call: rex.call, env, isSyncing: true });
    assert.equal(result?.state, 'opened', method);
    const keys = rex.of(method).map(params => params.idempotency_key);
    assert.equal(keys.length, 2);
    assert.ok(keys[0]);
    assert.equal(keys[0], keys[1]);
  }
  for (const show of [showInsteadOfAttaching, openInRex]) {
    const rex = fakeRex({
      sessions: [session(own)],
      onCall: (name, views, _params, calls) => {
        if (name !== 'session.new_window') return;
        if (calls.filter(([other]) => other === name).length === 2) setTimeout(() => views[0].windows.push(coordTab()), 900);
        throw failure('unanswered');
      },
    });
    const result = await show(late, { call: rex.call, env, isSyncing: true });
    assert.deepEqual([result?.state, result?.isFocused, opened(rex)], ['opened', true, 2]);
  }
});

test('a layer is restored and its own session focused even when the client in use is unknown', async () => {
  const layer = { kind: 'floating', layer_id: 'l5', state: 'minimized', blocks: [block('b4', 'one [t4]'), block('b5', 'coord [t5]')] };
  const float = { window_id: 'w5', label: 'x', layers: [{ kind: 'tiled', blocks: [block('b1', 'x')] }, layer] };
  const app = id => ({ client_id: id, connection_state: 'connected', info: { kind: 'app' }, session_ids: ['s1'] });
  const unowned = tiled('w-own', 'zsh', block('own', 'zsh'));
  for (const [clients, isFocused] of [[[app('a'), app('b')], false], [[app('a')], true]]) {
    const rex = fakeRex({ sessions: [session(unowned, float)], clients });
    const result = await openInRex(coord, { call: rex.call, env, isSyncing: true });
    assert.equal(result.isFocused, isFocused);
    const [, shown] = rex.views[0].windows;
    assert.deepEqual([shown.layers[1].state, shown.focused_block_id], [undefined, 'b5']);
    assert.match(describeShown(result), isFocused ? /へ移動した$/ : /のフロートに表示している。.*そのタブを選ぶ$/);
  }
});

test('a board inside an hc terminal also names the command, as it may be watched outside Rex', async () => {
  const board = tiled('w9', 'board [t9]', block('b9', 'board [t9]', { owner: 'me' }));
  const rex = fakeRex({ sessions: [session(board, coordTab())], pids: { b9: await standin('hc-rex-attach', ['t9']) } });
  const result = await openInRex(coord, { call: rex.call, env: { XDG_RUNTIME_DIR: work, HC_TERMINAL_ID: 't9' }, isSyncing: true });
  assert.equal(result.isFocused, true);
  assert.match(describeShown(result), /へ移動した。ここに表示されない場合は hc attach t5 を別のペインで実行する$/);
});

test('a new coordinator is waited for, and one closed earlier is opened again', async () => {
  let views = 0;
  const rex = fakeRex({
    sessions: [session(own)],
    onCall: (method, sessions) => {
      if (method === 'session.view' && (views += 1) === 3) sessions[0].windows.push(tiled('w5', 'coord [t5]', block('b5', 'coord [t5]')));
    },
  });
  const fresh = await showInsteadOfAttaching({ ...coord, created_ms: Date.now() }, { call: rex.call, env, isSyncing: true });
  assert.deepEqual([fresh.state, fresh.isFocused, opened(rex)], ['shown', true, 0]);

  const dismissed = fakeRex({ sessions: [session(own)] });
  const result = await showInsteadOfAttaching(coord, { call: dismissed.call, env, isSyncing: true });
  assert.deepEqual([result.state, result.isFocused], ['opened', true]);
  const [params] = dismissed.of('session.new_window');
  assert.equal(params.session_id, 's1');
  assert.equal(params.focus, false);
  assert.equal(params.window_label, 'coord [t5]');
  assert.deepEqual(params.layout.block.options, { command: [path.join(programs, 'hc-rex-attach'), 't5'], cwd: work });
});

test('hct up attaches in the pane when the sync shows nothing', async () => {
  const show = (rex, extra = {}, terminal = coord) => showInsteadOfAttaching(terminal, { call: rex.call, env, isSyncing: true, ...extra });
  const none = () => fakeRex({ sessions: [session(own)] });
  const outside = none();
  assert.equal(await show(outside, { env: { XDG_RUNTIME_DIR: work } }), null);
  assert.equal(await show(outside, { env: { ...env, HC_SESSION: 'other' } }), null);
  assert.deepEqual(outside.of('session.list'), []);
  const inherited = fakeRex({ sessions: [session(own)], pids: { own: shell } });
  assert.equal(await show(inherited), null);
  assert.equal(opened(inherited), 0);
  const off = none();
  assert.equal(await show(off, { isSyncing: false }), null);
  assert.equal(opened(off), 0);
  assert.equal(await show(fakeRex({ sessions: [session(own)], fail: ['session.list'] })), null);
  assert.equal(await show(fakeRex({ sessions: [session(own)], fail: ['session.new_window'] })), null);
  const stale = fakeRex({ sessions: [session(own, tiled('w5', 'coord [t5]', block('b5', 'coord [t5]')))], pids: { b5: shell } });
  assert.equal(await show(stale), null);
  assert.equal(opened(stale), 0);
});

test('a failed focus never leads to a second view', async () => {
  const shown = fakeRex({ sessions: [session(own, tiled('w5', 'coord [t5]', block('b5', 'coord [t5]')))], fail: ['client.perform'] });
  const result = await showInsteadOfAttaching(coord, { call: shown.call, env, isSyncing: true });
  assert.deepEqual([result.state, result.isFocused], ['shown', false]);
  assert.match(describeShown(result), /に表示している.*そのタブを選ぶ/);
  const gone = fakeRex({
    sessions: [session(own, tiled('w5', 'coord [t5]', block('b5', 'coord [t5]')))], fail: ['session.focus_block'],
    onCall: (method, sessions) => { if (method === 'session.focus_block') sessions[0].windows.pop(); },
  });
  assert.equal(await showInsteadOfAttaching(coord, { call: gone.call, env, isSyncing: true }), null);
});

test('a layer that cannot be restored is reported, and a normal one is focused without the call', async () => {
  const float = extra => ({ window_id: 'w5', label: 'x', layers: [{ kind: 'tiled', blocks: [block('b1', 'x')] }, { kind: 'floating', layer_id: 'l5', ...extra, blocks: [block('b5', 'coord [t5]')] }] });
  for (const [extra, isFocused] of [[{ state: 'minimized' }, false], [{}, true]]) {
    const rex = fakeRex({ sessions: [session(own, float(extra))], fail: ['session.set_layer_state'] });
    const result = await openInRex(coord, { call: rex.call, env, isSyncing: true });
    assert.deepEqual([result.state, result.isFocused, opened(rex)], ['shown', isFocused, 0]);
    assert.equal(rex.of('session.focus_block').length, isFocused ? 1 : 0);
    assert.match(describeShown(result), isFocused ? /へ移動した$/ : /元の大きさに戻せない。.*カプセルをクリックする$/);
  }
});

test('the board waits for the layer of a child that has just started', async () => {
  let views = 0;
  const rex = fakeRex({
    sessions: [session(own)],
    onCall: (method, sessions) => {
      if (method === 'session.view' && (views += 1) === 3) sessions[0].windows[0].layers.push({ kind: 'floating', layer_id: 'l5', state: 'minimized', blocks: [block('b5', 'coord [t5]')] });
    },
  });
  const result = await openInRex({ ...coord, parent: 't1', created_ms: Date.now() }, { call: rex.call, env, isSyncing: true });
  assert.deepEqual([result.state, result.isFloating, opened(rex)], ['shown', true, 0]);
});

test('the board opens nothing outside Rex and makes the session of the repository when it is missing', async () => {
  const rex = fakeRex({ sessions: [session(own)] });
  await assert.rejects(openInRex(coord, { call: rex.call, env: { XDG_RUNTIME_DIR: work }, isSyncing: true }), /Rex の外/);
  await assert.rejects(openInRex(coord, { call: rex.call, env: { ...env, HC_TERMINAL_ID: 't9' }, isSyncing: true }), /分からない/);
  assert.equal(opened(rex), 0);
  const elsewhere = path.join(work, 'elsewhere');
  fs.mkdirSync(elsewhere);
  await openInRex({ ...coord, cwd: elsewhere, parent: 't1' }, { call: rex.call, env, isSyncing: true });
  assert.equal(rex.of('session.create')[0].label, 'elsewhere');
  assert.equal(rex.of('client.perform')[0].args.session_id, 's-new');
});

test('a tab goes to the session of its repository, also from a worktree', async () => {
  const run = (...args) => runCommand('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args]);
  const repo = path.join(work, 'shop');
  const tree = path.join(work, 'worktrees', 'shop', 'fix-1');
  await run('init', '-q', repo);
  await run('-C', repo, 'commit', '-q', '--allow-empty', '-m', 'x');
  assert.equal((await run('-C', repo, 'worktree', 'add', '-q', '-b', 'fix-1', tree)).code, 0);
  const options = { env: { HERDR_WORKTREE_ROOT: path.join(work, 'worktrees') } };
  assert.deepEqual(await locationOf(repo, options), { group: 'shop', worktree: '' });
  assert.deepEqual(await locationOf(tree, options), { group: 'shop', worktree: 'fix-1' });
  assert.deepEqual(await locationOf(path.join(work, 'worktrees', 'gone', 'old'), options), { group: 'gone', worktree: 'old' });
  assert.deepEqual(await locationOf('', options), { group: 'herdr', worktree: '' });
});

test('only a sync of the same user session counts as running', async () => {
  const before = syncIsRunning(work);
  await standin('hc-rex-sync');
  assert.deepEqual([before, syncIsRunning(work), syncIsRunning(`${work}/other`)], [false, true, false]);
});

const NOW = Date.now();
const node = (address, slug, parent, status) => ({
  address, name: slug, parent: null, state: 'live', cwd: work, status, status_ms: NOW - 60_000, created_ms: NOW,
  labels: { 'tree.slug': slug, ...(parent ? { 'tree.parent': parent } : {}) },
});

test('children that hct started and that need the user are in the section for the user', () => {
  const board = buildBoard({
    now: NOW, waits: [],
    terminals: [
      node('t1', 'coord', null, { state: 'working', app: 'claude' }),
      node('t2', 'asks', 'coord', { state: 'blocked', kind: 'question', app: 'claude' }),
      node('t3', 'approves', 'coord', { state: 'blocked', kind: 'permission', app: 'codex' }),
      node('t4', 'deep', 'asks', { state: 'blocked', app: 'codex' }),
      node('t5', 'orphan', 'gone', { state: 'blocked', kind: 'permission', app: 'codex' }),
    ],
  });
  assert.equal(board.summary.user, 4);
  assert.deepEqual(board.items.map(item => item.category).sort(), ['approval', 'approval', 'question', 'question']);
});

const textsOf = (spec, prefix) => Object.entries(spec.elements).filter(([id]) => id.startsWith(prefix)).map(([, { props }]) => props.text);
const rowsOf = ({ elements }, id = 'root') => {
  const { type, props, children } = elements[id];
  if (props.height) return props.height;
  if (type === 'EntryList') return props.sections.reduce((total, { title, entries }) => total + Number(Boolean(title)) + entries.length, 0);
  if (type !== 'Box') return 1;
  const inner = children.map(child => rowsOf({ elements }, child));
  return props.flexDirection === 'row' ? Math.max(...inner) : inner.reduce((total, rows) => total + rows, 0);
};

test('the key is shown on the board and on the details of a session only', () => {
  const board = buildBoard({ now: NOW, waits: [], terminals: [node('t1', 'lead', null, { state: 'idle', app: 'codex' })] });
  const entries = buildEntries(board, NOW);
  const target = indexTargets(board).get('n:t1');
  const footer = spec => spec.elements.keys.props.text;
  for (const cols of [40, 60, 80, 120, 160]) {
    for (const tab of ['work', 'questions', 'dependencies', 'tree']) {
      const hint = footer(boardSpec(board, { rows: 24, cols, now: NOW, tab }));
      assert.match(hint, cols === 40 ? /o: Rex .*←→: .*Ctrl\+C: 終了/ : /Enter: .*o: Rex で表示.*←→: .*Ctrl\+C: 終了/);
      assert.ok(width(hint) < cols, hint);
    }
    if (cols > 40) assert.match(footer(detailSpec(target, { rows: 24, cols, now: NOW, board, entries })), /o: Rex で表示.*Ctrl\+C: 終了/);
  }
  assert.match(visible(detailSpec(target, { cols: 100 })), /o で開くか、別のペインで実行する/);
  assert.doesNotMatch(footer(detailSpec({ ...target, address: null }, { cols: 100 })), /Rex で表示/);
});

test('the whole result of opening a session stays on the screen of the board and of the details', () => {
  const notice = describeShown({ state: 'shown', place: `shop / ${'長い名前'.repeat(6)} [t1]`, isFloating: true, isFocused: false, attach: 'hc attach t1' });
  const board = buildBoard({ now: NOW, waits: [], terminals: [node('t1', 'lead', null, { state: 'idle', app: 'codex' })] });
  const entries = buildEntries(board, NOW);
  const target = indexTargets(board).get('n:t1');
  const squeeze = rows => rows.join('').replaceAll(' ', '');
  for (const [cols, rows] of [[60, 15], [80, 24], [120, 15], [160, 45]]) {
    for (const errors of [{}, { hc: 'x', waits: 'x' }]) {
      const spec = boardSpec(board, { rows, cols, now: NOW, notice, errors });
      const alerts = textsOf(spec, 'alert');
      assert.ok(squeeze(alerts).endsWith(squeeze([notice])), `${cols}x${rows}`);
      assert.equal(alerts.some(row => row.includes('待ち情報を取得できない')), Boolean(errors.waits));
      assert.ok(alerts.every(row => width(row) < cols));
      const list = spec.elements['list-work'].props.height;
      const { body } = spec.elements;
      assert.ok(list >= 3 && spec.elements.root.children.length - 1 + (body.props.height ?? list) <= rows - 1, `${cols}x${rows}`);
    }
    const detail = detailSpec(target, { rows, cols, now: NOW, board, entries, notice });
    assert.equal(squeeze(textsOf(detail, 'notice')), squeeze([notice]));
    assert.ok(rowsOf(detail) <= rows - 1, `${cols}x${rows}: ${rowsOf(detail)}`);
    assert.match(visible(detail), /lead[^]*一覧へ戻る[^]*o: Rex で表示/);
  }
});
