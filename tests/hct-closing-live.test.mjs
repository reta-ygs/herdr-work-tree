import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { before, test } from 'node:test';
import { rpc, setLabels } from '../src/hc.mjs';
import { readRecord } from '../src/nodes.mjs';
import { LIST, SESSION, addressOf, openDesk, openDetail, shipped } from './hct-closing-desk.mjs';
import { CLOSE, CONFIRM, back, choose, confirm, endings, isRunning } from './hct-closing-support.mjs';
import { hct, hctWith, keys, moveTo, press, screen, shows, start, succeed, work } from './hct-live-support.mjs';

let gate;
before(async () => {
  ({ gate } = await openDesk({ withGate: true }));
});

test('a merged session is offered with the reason, and only its own detail can close it', async () => {
  await shows('desk', /閉じてよさそう[^]*gate[^]*PR shop#43 がマージ済み/, 60_000);
  assert.match(await screen('desk'), /coord/);
  await openDetail('gate');
  assert.match(await shows('desk', /閉じてよい理由: PR shop#43 がマージ済み/), new RegExp(CLOSE));
  await press('desk', 'esc', LIST).catch(async () => choose('desk', '一覧へ戻る', LIST));
  for (const name of ['coord', 'shell']) {
    await openDetail(name);
    assert.doesNotMatch(await screen('desk'), new RegExp(CLOSE), name);
    await choose('desk', '一覧へ戻る', LIST);
  }
});

test('an approval, or settings that cannot be read, keep a finished session from being offered', async () => {
  const config = path.join(work, 'approvals.json');
  const seen = async file => JSON.parse((await hctWith({ HCT_CONFIG: file }, 'ls', '--json')).stdout);
  const candidate = ({ nodes }) => nodes[0].children.find(({ slug }) => slug === 'gate').closing.candidate;
  const ship = { label: 'ship.request', value: 'open', name: '出荷', action: '倉庫で確かめる' };
  fs.writeFileSync(config, JSON.stringify({ approvalLabels: { ship } }));
  const free = await seen(config);
  assert.deepEqual([candidate(free), free.errors.approvals], [true, null]);
  await setLabels(gate.address, { 'ship.request': 'open' });
  const held = await seen(config);
  assert.equal(candidate(held), false);
  assert.deepEqual(held.items.filter(({ category }) => category === 'ship').map(({ key, label, text, approval }) => [key, label, text, approval]), [[`i:ship:${gate.address}`, '出荷承認', '倉庫で確かめる', undefined]]);
  await setLabels(gate.address, { 'ship.request': '' });
  const blind = await seen(path.join(work, 'missing.json'));
  assert.equal(candidate(blind), false);
  assert.match(blind.errors.approvals, /設定を読めない/);
  assert.match((await hctWith({ HCT_CONFIG: path.join(work, 'missing.json') }, 'why', 'gate')).stdout, /閉じる前に確認できないもの: [^\n]*承認待ち/);
});

test('no command and no timer ends a session that is not a seat', async () => {
  const refused = await hct('close', 'gate');
  assert.notEqual(refused.code, 0);
  assert.match(refused.stderr, /席ではないため、このコマンドでは終了しない/);
  assert.notEqual((await hct('close', 'gate', '--force')).code, 0);
  await succeed('check');
  await succeed('check', '--scheduled');
  assert.equal(await isRunning(gate.address), true);
  assert.deepEqual(endings(), []);
});

test('held keys and leaving the confirmation end nothing', async () => {
  await openDetail('gate');
  await moveTo('desk', new RegExp(`❯ .*${CLOSE}`));
  for (let index = 0; index < 40; index += 1) await keys('desk', 'enter');
  const shown = await shows('desk', CONFIRM);
  assert.match(shown, new RegExp(`claude --resume ${SESSION}`));
  assert.match(shown, /書きかけの文章があるかは、hc からは分からない/);
  for (let index = 0; index < 4; index += 1) {
    await keys('desk', 'enter');
    await new Promise(resolve => setTimeout(resolve, 900));
  }
  assert.match(await shows('desk', /y を 1回だけ押す/), CONFIRM);
  await rpc('terminal.send', { terminal: 'desk', text: 'y', force: true });
  await new Promise(resolve => setTimeout(resolve, 1_500));
  assert.match(await screen('desk'), CONFIRM);
  assert.equal(await isRunning(gate.address), true);
  assert.deepEqual(endings(), []);
  await press('desk', 'esc', /❯ 一覧へ戻る/);
  await press('desk', 'enter', LIST);
});

test('a session whose child would end with it is not closed', async () => {
  await start('helper', ['sleep', '1234.5'], { parent: gate.address });
  const child = await addressOf('helper');
  await openDetail('gate');
  assert.match(await choose('desk', CLOSE, /閉じていない/), /一緒に終了する子が動いている/);
  assert.deepEqual([await isRunning(gate.address), await isRunning(child)], [true, true]);
  await back('desk');
  await rpc('terminal.kill', { terminal: child });
});

test('an adopted session ends after the confirmation, and the way back is kept', async () => {
  await openDetail('gate');
  const shown = await choose('desk', CLOSE, CONFIRM);
  assert.match(shown, /終了するもの: エージェント（claude）と、そのターミナル/);
  assert.equal(await isRunning(gate.address), true);
  assert.match(await confirm('desk', /gate（t\w+）を閉じた/), new RegExp(`claude --resume ${SESSION}`));
  assert.equal(await isRunning(gate.address), false);
  const [start, end] = endings().slice(-2);
  assert.deepEqual([start.event, start.address, start.slug, start.session, start.command, end.event],
    ['ending', gate.address, 'gate', SESSION, `cd ${shipped} && claude --resume ${SESSION}`, 'ended']);
  assert.equal(readRecord('gate').phase, 'closed');
  await back('desk');
  assert.ok(fs.existsSync(shipped));
  await press('desk', 'ctrl+c', /view exit 0/);
});
