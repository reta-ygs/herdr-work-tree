import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { before, test } from 'node:test';
import { rpc } from '../src/hc.mjs';
import { OTHER, SESSION, addressOf, openDesk, openDetail, reaches, shipped } from './hct-closing-desk.mjs';
import { CLOSE, CONFIRM, back, choose, confirm, converse, duringInspection, endings, isRunning, wasInspected } from './hct-closing-support.mjs';
import { answer, ghMode, press, register, report, shows, succeed, until } from './hct-live-support.mjs';

let gate;
let head;
before(async () => {
  ({ gate, head } = await openDesk({ withGate: true }));
  await shows('desk', /閉じてよさそう[^]*gate[^]*PR shop#43 がマージ済み/, 60_000);
});

async function refuses(change, pattern, expected = CONFIRM) {
  await openDetail('gate');
  await choose('desk', CLOSE, CONFIRM);
  await shows('desk', expected);
  const count = endings().length;
  await change();
  const shown = await confirm('desk', /閉じていない/);
  assert.match(shown, pattern);
  assert.equal(await isRunning(gate.address), true);
  assert.equal(endings().length, count);
  await back('desk');
}

test('a child that starts while the session is inspected stops the end', async () => {
  await openDetail('gate');
  await choose('desk', CLOSE, CONFIRM);
  duringInspection(`hc run --bg --parent ${gate.address} --name late sleep 1234.5`);
  const shown = await confirm('desk', /閉じていない|を閉じた/);
  assert.equal(wasInspected(), true);
  assert.match(shown, /閉じていない[^]*一緒に終了する子が増えた/);
  const child = await addressOf('late');
  assert.deepEqual([await isRunning(gate.address), await isRunning(child)], [true, true]);
  await back('desk');
  await rpc('terminal.kill', { terminal: child });
});

test('a change after the confirmation opened stops the end and is named', async () => {
  await refuses(() => converse('gate', OTHER), /会話が変わった/);
  await converse('gate', SESSION);
  await refuses(async () => {
    await report('gate', 'idle');
    await until(async () => (await rpc('terminal.get', { terminal: 'gate' })).turn > gate.turn, 'gate の次のターン');
    await reaches('gate', 'idle');
  }, /エージェントが動いた/);
  await refuses(async () => {
    await report('gate', 'blocked', 'permission');
    await reaches('gate', 'blocked');
  }, /許可か質問への回答待ち/);
  await report('gate', 'idle');
  await reaches('gate', 'idle');
  await refuses(async () => fs.writeFileSync(path.join(shipped, 'draft.txt'), 'x'), /新しく分かったこと: コミットしていない変更が 1件/);
  fs.rmSync(path.join(shipped, 'draft.txt'));
  let id;
  await refuses(async () => { id = await register('review', '仕様: 締め日', '--slug', 'gate', '--then', '反映'); }, /新しく分かったこと: 終わっていない待ちが 1件/);
  await succeed('cancel', id);
});

test('a pull request that is reopened, or cannot be asked about again, stops the end', async () => {
  await refuses(async () => answer({ 'head:feature/shipped': head, 'state:feature/shipped': 'OPEN' }), /開いている PR: PR shop#43/, /閉じてよい理由: PR shop#43 がマージ済み/);
  await refuses(async () => answer({ 'head:feature/shipped': head }), /なくなったもの: [^]*開いている PR/, /開いている PR: PR shop#43/);
  await refuses(async () => fs.writeFileSync(ghMode, 'offline'), /GitHub で確かめ直せない/, /閉じてよい理由: PR shop#43 がマージ済み/);
  await refuses(async () => fs.writeFileSync(ghMode, 'hang'), /GitHub で確かめ直せない/, /閉じてよい理由: PR shop#43 がマージ済み/);
  fs.writeFileSync(ghMode, 'ok');
  await press('desk', 'ctrl+c', /view exit 0/);
});
