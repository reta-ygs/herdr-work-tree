import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { before, test } from 'node:test';
import { rpc } from '../src/hc.mjs';
import {
  hct, keys, list, moveTo, openBoard, press, processes, register, report, runtime, screen, shows, succeed, until, viewProcesses, work,
} from './hct-live-support.mjs';

before(async () => {
  await succeed('adopt', 'coord', '--as', 'coord');
  await succeed('adopt', 'lead', '--as', 'lead', '--parent', 'coord');
  await succeed('adopt', 'api', '--as', 'api', '--parent', 'lead');
  await succeed('adopt', 'gate', '--as', 'gate', '--parent', 'coord');
});

test('a failed redraw ends the board and restores the terminal', async () => {
  await openBoard('broken');
  await shows('broken', /Enter: 操作を選ぶ/);
  const [directory] = fs.readdirSync(runtime).filter(name => name.startsWith('hct-view-'));
  fs.rmSync(path.join(runtime, directory), { recursive: true });
  await report('quiet', 'working');
  assert.doesNotMatch(await shows('broken', /一覧を更新できない[^]*view exit 1/), /Enter: 操作を選ぶ/);
  const saved = suffix => fs.readFileSync(path.join(work, `broken.${suffix}`), 'utf8');
  await until(() => fs.existsSync(path.join(work, 'broken.after')) && saved('after').length > 0, 'stty');
  assert.equal(saved('after'), saved('before'));
  assert.deepEqual(viewProcesses(), []);
  await report('quiet', 'idle');
});

test('the board never types into a session, keeps the highlighted row and shows details', async () => {
  const id = await register('release-tag', 'o/r@v1.2*', '--slug', 'gone', '--then', 'デプロイを確認');
  const short = id.split('/').at(-1);
  await openBoard('view');
  await shows('view', /❯ ! api [^]*許可待ち/);
  await press('view', 'down', /❯ ! t\d+ loose[^]*質問/);
  await report('quiet', 'blocked', 'permission');
  assert.match(await shows('view', /! t\d+ quiet/), /❯ ! t\d+ loose/);

  const { address } = await rpc('terminal.get', { terminal: 'loose' });
  const session = await press('view', 'enter', /一覧へ戻る\s+Ctrl\+C/);
  assert.match(session, new RegExp(`hc attach ${address}\\b`));
  await keys('view', 'h', 'i');
  assert.deepEqual(processes(/hc attach/), []);
  await report('loose', 'idle');
  assert.match(await shows('view', /· そのほか {2}待機\s/), new RegExp(`hc attach ${address}\\b`));
  await press('view', 'enter', /Enter: 操作を選ぶ/);
  assert.doesNotMatch(await screen('loose'), /hi/);
  await until(async () => !/! t\d+ loose/.test(await screen('view')), '質問の解消');

  await moveTo('view', /❯ ◔ gone/);
  const detail = await press('view', 'enter', /一覧へ戻る\s+Ctrl\+C/);
  assert.match(detail, new RegExp(`hct ok ${short}`));
  assert.match(detail, /デプロイを確認/);
  await press('view', 'enter', /❯ ◔ gone/);
  await succeed('ok', id);
  await shows('view', /次にすること: デプロイを確認[^]*❯ ▸ gone/);

  await press('view', 'ctrl+c', /view exit 0/);
  await until(() => fs.existsSync(path.join(work, 'view.after')) && fs.statSync(path.join(work, 'view.after')).size > 0, 'stty');
  assert.equal(fs.readFileSync(path.join(work, 'view.after'), 'utf8'), fs.readFileSync(path.join(work, 'view.before'), 'utf8'));
  assert.deepEqual(viewProcesses(), []);
  assert.deepEqual(fs.readdirSync(runtime).filter(name => name.startsWith('hct-view-')), []);
});

test('the board hides unmanaged sessions until the last row is chosen', async () => {
  await openBoard('hidden', 110, 30, '');
  const initial = await shows('hidden', /未管理 \d+件を表示/);
  assert.match(initial, /lead/);
  assert.doesNotMatch(initial, /loose|シェル +未管理/);
  await report('loose', 'blocked', 'question');
  assert.doesNotMatch(await shows('hidden', /未管理 \d+件を表示（承認待ちなど 2件）/), /loose/);
  await moveTo('hidden', /❯ 未管理/);
  assert.match(await press('hidden', 'enter', /❯ 未管理 \d+件を隠す/), /そのほか \d|loose/);
  assert.doesNotMatch(await press('hidden', 'enter', /❯ 未管理 \d+件を表示/), /loose/);
  await report('loose', 'idle');
  await press('hidden', 'ctrl+c', /view exit 0/);
});

test('the board survives a core restart, a small pane and a lost store', async () => {
  for (let index = 0; index < 9; index += 1) await register('review', `確認${index}`, '--slug', 'gate', '--then', 'x');
  await openBoard('small', 80, 14);
  assert.match(await shows('small', /↓ \d+/), /あなたの番 3/);
  await rpc('server.restart').catch(() => {});
  await until(async () => (await hct('ls')).code === 0, '再起動した core');
  await report('api', 'working');
  await shows('small', /あなたの番 2/);

  process.kill(Number(process.env.HCT_TEST_SURREAL_PID));
  await shows('small', /待ち情報を取得できない/);
  const { errors, items } = await list();
  assert.ok(errors.waits);
  assert.ok(items.every(item => item.category !== 'stopped'));
  assert.match(await succeed('ls'), /待ち情報を取得できない/);
  assert.equal((await hct('wait', 'review', 'a', '--slug', 'gate', '--then', 'x')).code, 1);

  await press('small', 'enter', /hc attach t\w+[^]*セッションは動き続ける/);
  for (const pid of processes(/hct\.mjs view/)) process.kill(Number(pid), 'SIGTERM');
  await shows('small', /view exit 143/);
  assert.deepEqual(viewProcesses(), []);
});
