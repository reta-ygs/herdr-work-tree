import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { rpc } from '../src/hc.mjs';
import {
  fake, keys, moveTo, press, register, shows, succeed, until, work,
} from './hct-live-support.mjs';
import {
  stored, eventsOf, shortOf, reaches, becomes, received, count, review, LIST, EDITING, CHECKING, choose, leave, open, paste, send,
} from './hct-reply-support.mjs';

test('an approval typed in the view is recorded and reaches the waiting session once', async () => {
  const id = await review('仕様: 締め日');
  const detail = await open(shortOf(id));
  assert.match(detail, /承認する（文章は任意）[^]*変更を依頼する（文章が必要）/);
  await press('desk', 'esc', LIST);
  assert.equal(stored(id).state, 'waiting');

  await open(shortOf(id));
  assert.match(await choose('承認する', EDITING), /回答: 承認[^\n]*\n[^\n]*│宛先: gate（t\w+） {2}待機中 *│[^\n]*\n[^\n]*│待ち: 仕様: 締め日/);
  assert.match(await paste('月末締めで進めてください。$(touch pwned) `x`', CHECKING), /宛先: gate（t\w+）[^]*月末締めで進めてください。/);
  assert.equal(stored(id).state, 'waiting');
  await send(/回答を記録し、gate（t\w+）に送った/);
  const wait = stored(id);
  assert.deepEqual([wait.state, wait.ext.outcome, wait.ext.note, wait.ext.resume.state], ['triggered', 'approved', '月末締めで進めてください。$(touch pwned) `x`', 'sent']);
  assert.equal(eventsOf(id), 1);
  await shows('gate', /got:\[hct view での利用者の回答\]/);
  const text = await received('gate');
  assert.match(text, /回答: 承認（approved）.*「月末締めで進めてください。\$\(touch pwned\) `x`」.*「仕様: 締め日を反映」 後続作業が済んだら hct ok review-\w+ --done/);
  assert.equal(fs.existsSync(path.join(work, 'pwned')), false);
  await shows('desk', LIST);
  await shows('desk', /│再開できる 1 *│[^\n]*\n│[^\n]*▸ 受付の作業/);
  await succeed('check');
  assert.equal(await count('gate', '仕様: 締め日'), 1);
  await succeed('ok', id, '--done');
});

test('a change request keeps pasted lines and typed text through redraws, a cancel and a busy session', async () => {
  const id = await review('画面の案');
  await reaches('gate', 'idle');
  await open(shortOf(id));
  await choose('変更を依頼する', EDITING);
  await press('desk', 'enter', /文章を入力する/);
  await paste('一行目\n二行目', CHECKING);
  await press('desk', 'esc', EDITING);
  await becomes('api', 'working');
  await becomes('gate', 'working');
  const editing = await shows('desk', /作業中のため、いま送ると回答の記録だけになる/);
  assert.match(editing, /│一行目 *│[^\n]*\n[^\n]*│二行目/);
  await keys('desk', 'x');
  await shows('desk', /二行目x/);

  await press('desk', 'esc', /操作選択中/);
  assert.deepEqual([stored(id).state, eventsOf(id)], ['waiting', 0]);
  assert.match(await choose('変更を依頼する', EDITING), /│一行目 *│[^\n]*\n[^\n]*│二行目x/);
  await press('desk', 'enter', CHECKING);
  assert.match(await send(/セッションには届いていない/), /│理由: 宛先のエージェントが待機中ではない *│[^\n]*\n[^\n]*│次にすること: 待機中になったら、この待ちの詳細から「回答をもう一度送る」/);
  const wait = stored(id);
  assert.deepEqual([wait.state, wait.ext.outcome, wait.ext.note, wait.ext.resume.state], ['triggered', 'changes', '一行目\n二行目x', 'unsent']);
  await becomes('gate', 'idle');
  await succeed('check');
  assert.equal(await count('gate', '画面の案'), 0);

  await press('desk', 'enter', LIST);
  await shows('desk', /あなたの回答は未送信/);
  await open(shortOf(id));
  assert.match(await choose('回答をもう一度送る', CHECKING), /回答: 変更の依頼[^]*│一行目 *│[^\n]*\n[^\n]*│二行目x/);
  await send(/gate（t\w+）に送った/);
  await until(async () => /「一行目 ⏎ 二行目x」（⏎ は改行）/.test(await received('gate')), '改行を含む回答');
  assert.equal(await count('gate', '画面の案'), 1);
  assert.equal(stored(id).ext.resume.state, 'sent');
  await shows('desk', LIST);
  await succeed('ok', id, '--done');
});

test('a wait that ends elsewhere while typing is neither overwritten nor sent', async () => {
  const id = await review('先に終わる件');
  await reaches('gate', 'idle');
  await open(shortOf(id));
  await choose('承認する', EDITING);
  await paste('これでよい', CHECKING);
  await succeed('ok', id, '--note', '別の回答');
  await shows('desk', /ほかで先に終わった/);
  await send(/この待ちは、ほかで先に終わっていた[^]*何も送っていない/);
  assert.deepEqual([stored(id).ext.note, stored(id).ext.reply, eventsOf(id)], ['別の回答', undefined, 1]);
  assert.equal(await count('gate', '先に終わる件'), 0);
  await press('desk', 'enter', LIST);
  await succeed('ok', id, '--done');
});

test('an open detail never moves the cursor to another wait and outlives its session', async () => {
  await fake('spare', 'claude', 'idle');
  await succeed('adopt', 'spare', '--as', 'spare', '--parent', 'coord', '--title', '予備の作業');
  const ask = title => register('review', title, '--slug', 'spare', '--then', `${title}を反映`);
  const first = await ask('壁の色');
  const second = await ask('扉の色');
  await shows('desk', /確認が 2件/);
  await choose('予備の作業', /操作選択中/);
  await moveTo('desk', /❯ .*承認する 1\/2: 壁の色/);
  await succeed('ok', first);
  await shows('desk', /承認する 2\/2: 扉の色/);
  await succeed('ok', first, '--done');
  await shows('desk', /確認してほしいこと 2\/2: 扉の色[^]*承認する 2\/2: 扉の色/);

  await rpc('terminal.kill', { terminal: 'spare' });
  assert.match(await shows('desk', /動作中のセッションなし/), /承認する 2\/2: 扉の色/);
  await press('desk', 'esc', /❯ ! 扉の色[^\n]*\n│? +セッションなし · spare/);
  await succeed('ok', second);
  await shows('desk', /❯ ▸ 扉の色/);
  await succeed('ok', second, '--done');
});

test('a reply replaces the pending resume instruction, now or when the session is free', async () => {
  const now = await review('すぐ届く件', '--resume');
  await reaches('gate', 'idle');
  await open(shortOf(now));
  await choose('承認する', EDITING);
  await press('desk', 'enter', /（文章なし）/);
  await send(/gate（t\w+）に送った/);
  await succeed('check');
  await until(async () => await count('gate', 'すぐ届く件') === 1, '回答');
  assert.match(await received('gate'), /本文: なし。/);
  assert.doesNotMatch(await received('gate'), /自動通知/);
  await shows('desk', LIST);

  const later = await review('後で届く件', '--resume');
  await becomes('gate', 'working');
  await open(shortOf(later));
  await choose('承認する', EDITING);
  await paste('後でも読める', CHECKING);
  await send(/約 2 分ごとの確認で自動で届く/);
  assert.equal(stored(later).ext.resume.state, 'pending');
  await becomes('gate', 'idle');
  await succeed('check');
  await until(async () => /後で届く件）への回答: 承認.*「後でも読める」/.test(await received('gate')), '後から届く回答');
  await reaches('gate', 'idle');
  await succeed('check');
  assert.deepEqual([await count('gate', '後で届く件'), /自動通知/.test(await received('gate')), stored(later).ext.resume.state], [1, false, 'sent']);
  await press('desk', 'enter', LIST);
  for (const id of [now, later]) await succeed('ok', id, '--done');
  await leave();
});
