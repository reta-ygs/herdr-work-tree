import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { rpc } from '../src/hc.mjs';
import { fake, gh, keys, openBoard, press, processes, screen, shows, start, succeed, until, viewProcesses } from './hct-live-support.mjs';
import { calls, choose, inRex, write } from './hct-rex-live-support.mjs';

test('o opens the session in a tab, focuses it the next time and keeps the board', async () => {
  write({ tabs: [] });
  const { address } = await rpc('terminal.get', { terminal: 'lead' });
  await openBoard('tabs', 110, 30, '--all', inRex);
  await shows('tabs', /o: Rex で表示/);
  await choose('tabs', 'lead');
  assert.match(await press('tabs', 'o', /タブ「.*」を開いて移動した/, 45_000), /❯ [^│\n]*lead/);
  await press('tabs', 'enter', /❯ 一覧へ戻る/);
  await press('tabs', 'o', /タブ「.*」へ移動した/);
  assert.equal(calls('session.create').length, 1);
  assert.deepEqual(calls('session.create')[0][1].initial_windows[0].layout.block.options.command, [path.join(gh, 'hc-rex-attach'), address]);
  assert.equal(calls('client.perform').length, 2);
  assert.deepEqual(processes(/hc attach/), []);

  await press('tabs', 'enter', /Enter: 操作を選ぶ/);
  await choose('tabs', 'quiet');
  await press('tabs', 'enter', /❯ 一覧へ戻る/);
  await rpc('terminal.kill', { terminal: 'quiet' });
  await until(async () => (await rpc('terminal.get', { terminal: 'quiet' }).catch(() => ({}))).state !== 'live', 'quiet の終了');
  await shows('tabs', /一覧にもうない/);
  await press('tabs', 'o', /終了している|確認できない|開けるセッションがない/);
  assert.equal(calls('session.create').length, 1);
  await press('tabs', 'ctrl+c', /./).catch(() => {});
});

test('o restores the minimized layer of a child instead of opening a tab', async () => {
  const { address } = await rpc('terminal.get', { terminal: 'lead' });
  const label = `lead [${address}]`;
  write({ tabs: [], floats: [label] });
  const made = calls('session.create').length;
  await openBoard('floats', 110, 30, '--all', inRex);
  await choose('floats', 'lead');
  await press('floats', 'o', /のフロートへ移動した/);
  assert.deepEqual(calls('session.set_layer_state').map(([, params]) => params), [{ session_id: 's1', layer_id: `l-${label}`, state: 'normal', focus: true }]);
  assert.equal(calls('session.create').length, made);
  await press('floats', 'ctrl+c', /./).catch(() => {});
});

test('o shows the command and opens nothing when Rex cannot be used', async () => {
  const { address } = await rpc('terminal.get', { terminal: 'lead' });
  const seen = calls().length;
  await openBoard('outside');
  await shows('outside', /o: Rex で表示/);
  await choose('outside', 'lead');
  await press('outside', 'o', new RegExp(`hc attach ${address} を別のペインで実行する`));
  assert.equal(calls().length, seen);
  assert.deepEqual(processes(/hc attach/), []);
  await press('outside', 'ctrl+c', /view exit 0/);
  assert.deepEqual(viewProcesses(), []);
});

test('o never opens the entry of the tab that was just left', async () => {
  const { address } = await rpc('terminal.get', { terminal: 'lead' });
  const question = /: (\S+)\n/.exec(await succeed('ask', '先に進めてよいですか？', '--slug', 'coord'))[1];
  await openBoard('hasty');
  await choose('hasty', 'lead');
  const signal = name => { for (const pid of processes(/node.*rex-json-render.* --watch/)) process.kill(Number(pid), name); };
  signal('SIGSTOP');
  await keys('hasty', 'right', 'o');
  signal('SIGCONT');
  assert.doesNotMatch(await shows('hasty', /もう一度押す|を別のペインで/), new RegExp(`hc attach ${address} を別のペインで`));
  await shows('hasty', /\[質問 1\]/);
  await press('hasty', 'ctrl+c', /view exit 0/);
  await succeed('cancel', question);
});

test('a key pressed while the chosen entry disappears never acts on its neighbour', async () => {
  await openBoard('vanish');
  const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
  for (const key of ['o', 'enter']) {
    const slug = `brief-${key}`;
    await fake(slug, 'claude', 'idle');
    await succeed('adopt', slug, '--as', slug, '--parent', 'coord');
    await choose('vanish', slug);
    const [pid] = processes(/node.*rex-json-render.* --watch/).map(Number);
    const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    const [spec, state] = ['--watch', '--state-out'].map(option => argv[argv.indexOf(option) + 1]);
    const chosen = JSON.parse(fs.readFileSync(state, 'utf8')).cursors.work;
    const isGone = file => !fs.readFileSync(file, 'utf8').includes(`"${chosen}"`);
    process.kill(pid, 'SIGSTOP');
    await rpc('terminal.kill', { terminal: slug });
    await until(() => isGone(spec), '新しい一覧');
    process.kill(pid, 'SIGCONT');
    for (const deadline = Date.now() + 10_000; Date.now() < deadline && !isGone(state););
    process.kill(pid, 'SIGSTOP');
    await keys('vanish', key);
    await pause(1_000);
    process.kill(pid, 'SIGCONT');
    await pause(1_000);
    assert.deepEqual(processes(/node.*rex-json-render.* --watch/).map(Number), [pid], key);
    await choose('vanish', 'coord');
    await press('vanish', key, key === 'o' ? /を別のペインで実行する/ : /❯ 一覧へ戻る/);
  }
  await press('vanish', 'ctrl+c', /view exit 0/);
});

test('hct up moves to the tab of the coordinator, and attaches in the pane without Rex', async () => {
  const { address } = await rpc('terminal.get', { terminal: 'coord' });
  const up = (name, ...options) => start(name, inRex(['bash', '-c', '"$@"; echo "up exit $?"; exec sleep 600', 'up', process.env.HCT_TEST_BIN, 'up', ...options]), {
    size: { cols: 160, rows: 30 }, env: Object.fromEntries(['HCT_OWNER', 'HCT_CONFIG', 'XDG_STATE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR', 'AGENT_WAIT_GRAPH_SURREAL_ENDPOINT', 'HOME', 'PATH'].map(key => [key, process.env[key]])),
  });
  write({ tabs: [`coord [${address}]`] });
  await up('up-shown');
  assert.match(await shows('up-shown', /up exit 0/), /へ移動した/);
  const made = calls('session.create').length;
  write({ tabs: [] });
  await up('up-closed');
  assert.match(await shows('up-closed', /up exit 0/), /を開いて移動した/);
  assert.equal(calls('session.create').length, made + 1);

  const seen = calls().length;
  await up('up-plain', '--no-attach');
  assert.match(await shows('up-plain', /up exit 0/), new RegExp(`接続: hc attach ${address}`));
  assert.equal(calls().length, seen);
  write({ tabs: [], isDown: true });
  await up('up-down');
  await shows('up-down', /agent claude ready/);
  assert.doesNotMatch(await screen('up-down'), /up exit/);
  for (const name of ['up-shown', 'up-closed', 'up-plain', 'up-down']) await rpc('terminal.kill', { terminal: name });
});
