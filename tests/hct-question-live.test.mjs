import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rpc } from '../src/hc.mjs';
import { perform } from '../src/reply.mjs';
import { fake, hct, hctWith, keys, list, moveTo, openBoard, press, screen, shows, sql, succeed, until } from './hct-live-support.mjs';
import { CHECKING, EDITING, LIST, becomes, choose, eventsOf, leave, paste, reaches, received, send, shortOf, stored } from './hct-reply-support.mjs';

const QUESTIONS = /\[質問 \d+\]/;
const DETAIL = /❯ 一覧へ戻る/;
const askAs = async (name, question, ...options) => {
  const { address } = await rpc('terminal.get', { terminal: name });
  const result = await hctWith({ HC_TERMINAL_ID: address }, 'ask', question, ...options);
  assert.equal(result.code, 0, result.stderr);
  return { ...result, id: /: (\S+)\n/.exec(result.stdout)[1] };
};
const answersFor = async (name, question) => (await received(name)).split('got:').filter(text => /^\[hct view での利用者の回答\] 質問 question-\w{8}/.test(text) && text.slice(text.indexOf('「')).startsWith(`「${question}」への回答。`));
const openQuestion = async question => {
  await shows('desk', QUESTIONS);
  return choose(question, DETAIL);
};

test('a question is registered once, with its options, by a session that may go on', async () => {
  await becomes('gate', 'working');
  const question = '門は何色にしますか？';
  const first = await askAs('gate', question, '--option', '赤', '--option', '青');
  assert.match(first.stdout, /^質問を登録した: \S+\/question-\w{8}\nチャットで答えをもらったら: hct answered question-\w{8} --note/);
  const again = await askAs('gate', question, '--option', '赤', '--option', '青');
  assert.deepEqual([again.id, again.stderr], [first.id, '']);
  assert.match(again.stdout, /同じ質問が登録済み/);
  const changed = await askAs('gate', question, '--option', '白');
  assert.equal(changed.id, first.id);
  assert.match(changed.stderr, /選択肢は登録済みのもののまま/);
  const retitled = await askAs('gate', question, '--option', '赤', '--option', '青', '--title', '門の色', '--url', 'https://example.com/gate');
  assert.equal(retitled.id, first.id);
  assert.match(retitled.stderr, /題名・URLは登録済みのもののまま/);
  const wait = stored(first.id);
  assert.deepEqual([wait.state, wait.then.mode, wait.then.target, wait.ext.kind, wait.ext.options, wait.ext.resume.state], ['waiting', 'propose', 'session:gate', 'question', ['赤', '青'], 'pending']);
  assert.ok(wait.then.instruction && wait.ext.destination);

  const { items, summary } = await list();
  const shown = items.find(item => item.wait?.id === first.id);
  assert.deepEqual([shown.label, shown.wait.question, shown.wait.options, summary.questions], ['質問', question, ['赤', '青'], 1]);
  assert.match(await succeed('ls'), new RegExp(`質問 +gate +門は何色にしますか？[^]*選択肢: 赤 ／ 青\\n +hct answered ${shortOf(first.id)}`));
  for (const args of [['ask'], ['ask', ' '], ['ask', 'x', '--option', ' ', '--slug', 'gate'], ['wait', 'question', 'x', '--then', 'y', '--slug', 'gate'], ['ok', first.id]]) {
    assert.equal((await hct(...args)).code, 2, args.join(' '));
  }
  assert.equal(stored(first.id).state, 'waiting');
  assert.match(await shows('desk', /⟳ 受付の作業[^\n]*\n[^\n]*質問 1 {2}作業中/), /動いている/);
  await succeed('cancel', first.id);
});

test('an option chosen in the view reaches the idle session with the question and the added text', async () => {
  await becomes('gate', 'idle');
  const question = '扉はどちら向きに開けますか？';
  const { id } = await askAs('gate', question, '--option', '内側（狭い）', '--option', '外側', '--then', '扉を付ける');
  await shows('desk', LIST);
  await press('desk', 'right', /\[質問 1\][^]*扉はどちら向き[^\n]*\n +受付の作業 · gate/);
  const detail = await openQuestion('扉はどちら');
  assert.match(detail, /内側（狭い）\n +外側\n +文章で答える\n +もう答えた（送らずに一覧から消す）/);
  assert.match(await choose('内側（狭い）', EDITING), /質問: 扉はどちら向きに開けますか？\n答え: 内側（狭い）/);
  await paste('取っ手は左', CHECKING);
  await send(/gate（t\w+）に送った/);
  await until(async () => (await answersFor('gate', question)).length === 1, '回答');
  assert.match((await answersFor('gate', question))[0], /回答: 「内側（狭い） ⏎ 補足: 取っ手は左」[^]*「扉を付ける」/);
  assert.deepEqual([stored(id).state, stored(id).ext.outcome, stored(id).ext.note, stored(id).ext.resume.state, eventsOf(id)], ['triggered', 'answered', '内側（狭い）\n補足: 取っ手は左', 'sent', 1]);
  await press('desk', 'enter', /\[質問 0\][^]*答えを待っている質問はない/);
  await succeed('ok', id, '--done');
});

test('an answer given while the session works is kept and delivered once when it is idle', async () => {
  await becomes('gate', 'working');
  const question = '窓を増やしますか？';
  const other = '床は木でよいですか？';
  const { id } = await askAs('gate', question);
  const { id: second } = await askAs('gate', other);
  await shows('desk', /\[質問 2\][^]*窓を増やしますか？[^\n]*\n[^\n]*作業中[^]*床は木で/);
  await openQuestion('窓を増やし');
  await choose('文章で答える', EDITING);
  assert.match(await paste('2 つ増やす', CHECKING), /回答を記録し、待機中になったら自動で届ける/);
  await send(/回答を記録した[^]*自動で届く/);
  await press('desk', 'enter', /\[質問 1\]/);
  await succeed('check');
  assert.deepEqual([stored(id).state, stored(id).ext.resume.state, (await answersFor('gate', question)).length], ['triggered', 'pending', 0]);

  const late = await hct('answered', id, '--note', '増やさない');
  assert.equal(late.code, 0);
  assert.match(late.stdout, /すでに回答がある[^]*「2 つ増やす」/);
  assert.deepEqual([stored(id).ext.note, stored(id).ext.resume.state], ['2 つ増やす', 'pending']);

  await becomes('gate', 'idle');
  await Promise.all(Array.from({ length: 3 }, () => succeed('check')));
  await until(async () => (await answersFor('gate', question)).length > 0, '後から届く回答');
  await succeed('check');
  await reaches('gate', 'idle');
  assert.deepEqual([(await answersFor('gate', question)).length, (await answersFor('gate', other)).length, stored(id).ext.resume.state], [1, 0, 'sent']);
  assert.match((await answersFor('gate', question))[0], /回答: 「2 つ増やす」/);
  assert.equal(stored(second).state, 'waiting');
  await succeed('ok', id, '--done');
  await succeed('cancel', second);
});

test('an answer given while the agent shows an error says that it is sent later, and is sent once', async () => {
  await reaches('gate', 'idle');
  await becomes('gate', 'error');
  const question = '呼び鈴を付けますか？';
  const { id } = await askAs('gate', question);
  await openQuestion('呼び鈴を付け');
  await choose('文章で答える', EDITING);
  assert.match(await paste('付ける', CHECKING), /エラーで停止中のため、回答を記録し、待機中になったら自動で届ける/);
  await send(/自動で届く/);
  await press('desk', 'enter', /\[質問 0\]/);
  await succeed('check');
  assert.deepEqual([stored(id).ext.resume.state, (await answersFor('gate', question)).length], ['pending', 0]);
  await becomes('gate', 'idle');
  await succeed('check');
  await until(async () => (await answersFor('gate', question)).length > 0, '復旧後に届く回答');
  await succeed('check');
  assert.deepEqual([(await answersFor('gate', question)).length, stored(id).ext.resume.state], [1, 'sent']);
  await reaches('gate', 'idle');
  await succeed('ok', id, '--done');
});

test('a question answered in the chat is closed without sending anything', async () => {
  await reaches('gate', 'idle');
  const question = '看板を替えますか？';
  const { id } = await askAs('gate', question);
  const { address } = await rpc('terminal.get', { terminal: 'gate' });
  const before = await received('gate');
  const closed = await hctWith({ HC_TERMINAL_ID: address }, 'answered', shortOf(id), '--note', '替える');
  assert.deepEqual([closed.code, closed.stdout], [0, `答えを記録して閉じた: ${id}\n`]);
  assert.match(await succeed('answered', id, '--note', '別の答え'), /すでに閉じている/);
  assert.deepEqual([stored(id).state, stored(id).ext.outcome, stored(id).ext.note, stored(id).ext.resume.state, eventsOf(id)], ['resolved', 'answered', '替える', 'skipped', 1]);
  await succeed('check');
  assert.equal(await received('gate'), before);

  const fromElsewhere = await askAs('gate', question);
  assert.notEqual(fromElsewhere.id, id);
  assert.match(await succeed('answered', fromElsewhere.id), /質問を登録したセッションには送っていない/);
  const review = /: (\S+)\n/.exec(await succeed('wait', 'review', '看板の案', '--slug', 'gate', '--then', 'x'))[1];
  assert.equal((await hct('answered', review)).code, 2);
  assert.equal(stored(review).state, 'waiting');
  await succeed('cancel', review);
  const withdrawn = await askAs('gate', '灯りは要りますか？');
  await succeed('cancel', withdrawn.id);
  assert.equal((await hct('answered', withdrawn.id)).code, 1);
  assert.equal(await received('gate'), before);
});

test('the view closes a question without sending, and refuses one that ended meanwhile', async () => {
  await reaches('gate', 'idle');
  const before = await received('gate');
  const { id } = await askAs('gate', '柵を直しますか？');
  const { id: raced } = await askAs('gate', '池を広げますか？');
  await openQuestion('柵を直し');
  assert.match(await choose('もう答えた', /もう答えた質問を一覧から消す（確認）/), /セッションには何も送らない[^]*Enter: 一覧から消す/);
  await send(/質問を一覧から消した[^]*何も送っていない/);
  assert.deepEqual([stored(id).state, stored(id).ext.resume.state], ['resolved', 'skipped']);
  await press('desk', 'enter', /\[質問 1\]/);

  await openQuestion('池を広げ');
  await choose('文章で答える', EDITING);
  await paste('広げる', CHECKING);
  await succeed('answered', raced, '--note', 'そのまま');
  await shows('desk', /この質問は、ほかで先に閉じられたか答えられた/);
  await send(/ほかで先に終わっていた/);
  assert.deepEqual([stored(raced).ext.note, eventsOf(raced), await received('gate')], ['そのまま', 1, before]);
  await press('desk', 'enter', /\[質問 0\]/);
  await leave();
});

test('after a question ends the next one is selected, and an outage does not hide the open one', async () => {
  await reaches('gate', 'idle');
  await openBoard('row', 120, 40, '');
  const ids = [];
  for (const place of ['東', '西', '南', '北']) ids.push((await askAs('gate', `${place}の門を閉めますか？`)).id);
  await shows('row', /\[作業 \d+\]/);
  await press('row', 'right', /\[質問 4\]/);
  await moveTo('row', /❯ \? 西の門/);
  await press('row', 'enter', /❯ 一覧へ戻る/);
  await succeed('answered', ids[1]);
  const ended = await shows('row', /この質問は、ほかで答えられたか閉じられた/);
  assert.match(ended, /質問: 西の門を閉めますか？/);
  assert.doesNotMatch(ended, /›/);
  await press('row', 'enter', /\[質問 3\][^]*❯ \? 南の門/);

  await press('row', 'enter', /› \? 南の門[^]*❯ 一覧へ戻る/);
  const store = Number(process.env.HCT_TEST_SURREAL_PID);
  process.kill(store, 'SIGSTOP');
  try {
    const outage = await until(async () => {
      const text = await screen('row');
      return /待ち情報を取得できない。いまは答えられない/.test(text) && text;
    }, '取得できない表示', 45_000);
    assert.match(outage, /質問: 南の門を閉めますか？/);
    assert.doesNotMatch(outage, /一覧にもうない|文章で答える/);
  } finally {
    process.kill(store, 'SIGCONT');
  }
  await until(async () => /質問: 南の門を閉めますか？[^]*文章で答える/.test(await screen('row')), '取得できた後の表示', 45_000);
  await press('row', 'enter', /\[質問 3\][^]*❯ \? 南の門/);
  await press('row', 'ctrl+c', /view exit 0/);
  for (const id of [ids[0], ids[2], ids[3]]) await succeed('cancel', id);
});

test('a question asked for a session that does not exist is never sent to the one that takes its name', async () => {
  const question = '倉の鍵は替えますか？';
  const asked = await hct('ask', question, '--slug', 'later');
  assert.equal(asked.code, 0);
  assert.match(asked.stderr, /回答は記録だけになり、どのセッションにも送らない/);
  const id = /: (\S+)\n/.exec(asked.stdout)[1];
  assert.equal(stored(id).ext.destination, undefined);
  await fake('later', 'claude', 'idle');
  await succeed('adopt', 'later', '--as', 'later', '--parent', 'coord');
  await reaches('later', 'idle');
  assert.equal((await list()).items.find(item => item.wait?.id === id).address, null);

  const { address, created_ms: created } = await rpc('terminal.get', { terminal: 'later' });
  const item = { wait: { id }, address, node: { created, name: 'later' }, name: 'later' };
  const result = await perform({ type: 'reply', outcome: 'answered' }, item, '替える', () => ({ waits: [stored(id)] }));
  assert.deepEqual([result.state, result.isAutomatic], ['pending', false]);
  await succeed('check');
  assert.deepEqual([stored(id).state, stored(id).ext.note, stored(id).ext.resume.state], ['triggered', '替える', 'unsent']);
  assert.doesNotMatch(await received('later'), /got:/);
  await succeed('ok', id, '--done');
  await rpc('terminal.kill', { terminal: 'later' });
});

test('a small pane shows a long question and all of its options', async () => {
  const question = `${Array.from({ length: 24 }, (_, index) => `${index + 1} 番の檻`).join('と')}のうち、先に直すのはどれですか？`;
  const { id } = await askAs('gate', question, ...Array.from({ length: 8 }, (_, index) => ['--option', `${index + 1} 番から直す`]).flat());
  await openBoard('low', 60, 15, '');
  await shows('low', /\[作業 \d+\]/);
  await press('low', 'right', /\[質問 1\][^]*❯ \? 1 番の檻[^\n]*\n[^\n]*\n[^\n]*…[^\n]*\n +受付の作業/);
  await press('low', 'enter', /質問: 1 番の檻[^]*❯ 一覧へ戻る[^]*↓ \d/);
  await moveTo('low', /❯ 8 番から直す/);
  await shows('low', /質問: 1 番の檻[^]*❯ 8 番から直す/);
  await press('low', 'enter', EDITING);
  await shows('low', /答え: 8 番から直す/);
  await press('low', 'enter', CHECKING);
  await new Promise(resolve => setTimeout(resolve, 800));
  await press('low', 'enter', /gate（t\w+）に送った/);
  await until(async () => (await answersFor('gate', question)).length === 1, '回答');
  await press('low', 'enter', /\[質問 0\]/);
  await succeed('ok', id, '--done');

  const long = `${'倉庫の担当者が毎朝在庫を数え直し、差が出た商品だけを画面で直す。'.repeat(40).slice(0, 988)}ここが質問の最後ですか？`;
  const { id: longest } = await askAs('gate', long);
  await shows('low', /\[質問 1\][^]*❯ \? 倉庫の担当者/);
  await press('low', 'enter', /❯ 一覧へ戻る\n +質問の全文を読む/);
  await moveTo('low', /❯ 質問の全文を読む/);
  await press('low', 'enter', /質問の全文\n[^\n]*1〜\d+ \/ \d+ 行（↑↓ で読む）/);
  await keys('low', ...Array.from({ length: 50 }, () => 'down'));
  await shows('low', /ここが質問の最後ですか？[^]*Enter: 詳細へ戻る/);
  await new Promise(resolve => setTimeout(resolve, 800));
  await press('low', 'enter', /❯ 一覧へ戻る/);
  assert.equal(stored(longest).state, 'waiting');
  await press('low', 'enter', /\[質問 1\]/);
  await press('low', 'ctrl+c', /view exit 0/);
  await succeed('cancel', longest);
  assert.deepEqual(sql('SELECT VALUE wait_id FROM wait WHERE ext.kind = "question" AND state IN ["waiting", "triggered"]'), []);
});
