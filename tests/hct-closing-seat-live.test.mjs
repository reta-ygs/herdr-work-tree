import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { CLOSE, CONFIRM, back, choose, confirm, duringInspection, endings, isRunning, wasInspected } from './hct-closing-support.mjs';
import { rpc } from '../src/hc.mjs';
import { writeRecord } from '../src/nodes.mjs';
import { hct, openBoard, press, register, screen, shows, succeed, until, work } from './hct-live-support.mjs';
import { lastStart, members, move, order, readRecord, readSeat, ready, repo, run, terminal } from './hct-seat-support.mjs';

const OTHER = '99999999-2222-4333-8444-555555555555';
const LIST = /Enter: (詳細と開き方|操作を選ぶ)/;

test('a seat is closed from its detail by the same checks as hct close', async () => {
  const started = await run('api');
  assert.equal(started.code, 0, started.stderr);
  const { address } = await ready('api', 'claude');
  const { session } = lastStart('claude');
  await openBoard('desk', 120, 44, '--all');
  await shows('desk', LIST);

  const file = `${repo}/result.txt`;
  fs.writeFileSync(file, '終わった\n');
  const reported = await hct('report', file, '--slug', 'api');
  assert.equal(reported.code, 0, reported.stderr);
  await shows('desk', /api[^\n]*\n[^\n]*(結果|報告)/, 30_000);
  await choose('desk', 'api', /❯ 一覧へ戻る/);
  assert.match(await choose('desk', CLOSE, /閉じていない/), /席は、残っているものを片付けるまで閉じられない: [^]*読んでいない結果/);
  await back('desk');
  await succeed('result', 'api');
  assert.equal(await isRunning(address), true);

  await choose('desk', 'api', /❯ 一覧へ戻る/);
  assert.match(await choose('desk', CLOSE, CONFIRM), /コミットしていない変更|フィルター/);
  move('claude', OTHER);
  assert.match(await confirm('desk', /閉じていない/), /会話が変わった/);
  assert.equal(await isRunning(address), true);
  assert.deepEqual([readRecord('api').phase, endings().length], ['running', 0]);
  await back('desk');
  move('claude', session);

  await choose('desk', 'api', /❯ 一覧へ戻る/);
  await choose('desk', CLOSE, CONFIRM);
  order('api', 'busy');
  await until(async () => (await terminal('api')).status?.state === 'working', '作業の再開');
  assert.match(await confirm('desk', /閉じていない/), /作業中/);
  assert.equal(readRecord('api').phase, 'running');
  await back('desk');
  order('api', 'もう一度');
  await ready('api', 'claude');

  await choose('desk', 'api', /❯ 一覧へ戻る/);
  await choose('desk', CLOSE, CONFIRM);
  duringInspection(`hc run --bg --parent ${address} --name late sleep 1234.5`);
  assert.match(await confirm('desk', /閉じていない/), /子が(残っている|増えた)/);
  assert.equal(wasInspected(), true);
  assert.deepEqual([await isRunning(address), readRecord('api').phase], [true, 'running']);
  await back('desk');
  await rpc('terminal.kill', { terminal: 'late' });

  writeRecord({ ...readRecord('api'), terminal: null });
  assert.equal((await hct('report', file, '--slug', 'api')).code, 0);
  await choose('desk', 'api', /❯ 一覧へ戻る/);
  assert.match(await choose('desk', CLOSE, /閉じていない/), /席は、残っているものを片付けるまで閉じられない: [^]*読んでいない結果/);
  await back('desk');
  await succeed('result', 'api');
  const wait = await register('review', '仕様: 締め日', '--slug', 'api', '--then', '反映');
  await shows('desk', /❯[^\n]*仕様: 締め日/);
  await choose('desk', '仕様: 締め日', /❯ 一覧へ戻る/);
  assert.match(await choose('desk', CLOSE, /閉じていない/), /席は、残っているものを片付けるまで閉じられない: [^]*終わっていない待ちが 1件/);
  await back('desk');
  await succeed('cancel', wait);
  await until(async () => !(await screen('desk')).includes('仕様: 締め日'), '待ちの行の更新');
  assert.equal(await isRunning(address), true);

  await choose('desk', 'api', /❯ 一覧へ戻る/);
  assert.doesNotMatch(await choose('desk', CLOSE, CONFIRM), /動いているプロセス/);
  duringInspection(`printf 'daemon\\n' >"${work}/order.${readSeat('api').agent}"; sleep 1`);
  assert.match(await confirm('desk', /閉じていない|を閉じた/), /閉じていない[^]*動いているプロセスが/);
  assert.equal(wasInspected(), true);
  assert.deepEqual([await isRunning(address), readRecord('api').phase], [true, 'running']);
  await back('desk');
  order('api', 'same-name');
  await until(() => members('api').length === 4, 'エージェントと、残した 3 個のプロセス');

  const before = endings().length;
  await choose('desk', 'api', /❯ 一覧へ戻る/);
  const shown = await choose('desk', CLOSE, CONFIRM);
  assert.match(shown, /動いているプロセスが 3件: (?:coreutils 2個、node|node、sleep 2個)[^]*一緒に終わることがあるもの: [^\n]*node/);
  assert.match(shown, new RegExp(`席も閉じる[^]*claude --resume ${session}`));
  assert.match(await confirm('desk', /api（t\w+）を閉じた/), new RegExp(session));
  assert.equal(await isRunning(address), false);
  assert.equal(readRecord('api').phase, 'closed');
  assert.deepEqual(members('api'), []);
  assert.deepEqual(endings().slice(before).map(({ event }) => event), ['ending', 'ended']);
  await back('desk');
  assert.doesNotMatch(await screen('desk'), /❯.*api/);
  await press('desk', 'ctrl+c', /view exit 0/);
});
