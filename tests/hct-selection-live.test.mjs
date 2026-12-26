import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rpc } from '../src/hc.mjs';
import { fake, moveTo, openBoard, press, register, screen, shows, succeed, until } from './hct-live-support.mjs';
import { calls, choose, inRex, write } from './hct-rex-live-support.mjs';

test('the cursor stays on work adopted while the board is open when its session ends', async () => {
  await fake('late', 'claude', 'idle');
  await succeed('adopt', 'gate', '--as', 'gate', '--parent', 'coord');
  await openBoard('adopting');
  await choose('adopting', 'late');
  await succeed('adopt', 'late', '--as', 'late', '--parent', 'coord');
  const waits = [await register('review', '塗り色', '--slug', 'late', '--then', '塗る'), await register('review', '床の材料', '--slug', 'gate', '--then', '張る')];
  await shows('adopting', /床の材料[^]*塗り色|塗り色[^]*床の材料/);
  await moveTo('adopting', /❯ ! 塗り色/);
  await rpc('terminal.kill', { terminal: 'late' });
  await shows('adopting', /❯ ! 塗り色[^\n]*\n +セッションなし/);
  await press('adopting', 'o', /開けるセッションがない[^]*❯ ! 塗り色/);
  await press('adopting', 'ctrl+c', /view exit 0/);
  for (const id of waits) await succeed('cancel', id);
});

test('an open detail does not move to another session that takes the slug', async () => {
  write({ tabs: [] });
  await fake('first', 'claude', 'idle');
  await succeed('adopt', 'first', '--as', 'pinned', '--parent', 'coord');
  const { address } = await rpc('terminal.get', { terminal: 'first' });
  const wait = await register('time', '明日 9:00', '--slug', 'pinned', '--then', '見直す', '--resume');
  await openBoard('pins', 80, 24, '--all', inRex);
  await choose('pins', 'pinned');
  await press('pins', 'enter', new RegExp(`hc attach ${address}[^]*❯ 一覧へ戻る`));
  await rpc('terminal.kill', { terminal: 'first' });
  await shows('pins', /動作中のセッションなし/);
  await fake('second', 'claude', 'idle');
  await succeed('adopt', 'second', '--as', 'pinned', '--parent', 'coord');
  await until(async () => (await rpc('terminal.get', { terminal: 'second' })).labels['tree.slug'] === 'pinned', '新しいセッション');
  const seen = calls('session.create').length;
  await press('pins', 'o', /開けるセッションがない[^]*動作中のセッションなし/);
  await press('pins', 'enter', /Enter: 詳細/);
  await shows('pins', /pinned[^]*pinned/);
  assert.match(await screen('pins'), /❯ ◔ pinned[^\n]*\n +セッションなし/);
  await press('pins', 'enter', /動作中のセッションなし/);
  await press('pins', 'o', /開けるセッションがない/);
  assert.equal(calls('session.create').length, seen);
  await press('pins', 'ctrl+c', /./).catch(() => {});
  await succeed('cancel', wait);
  await rpc('terminal.kill', { terminal: 'second' });
});

test('a wait without an action of its own can be read in a small pane from both tabs', async () => {
  const waits = [];
  for (const slug of ['lead', 'coord']) waits.push(await register('work', slug, '--slug', 'gate', '--title', `${slug}の作業`, '--then', `${slug}の後の手順`));
  const [first, second] = waits.map(id => id.split('/').at(-1));
  await succeed('adopt', 'gate', '--as', 'gate', '--parent', 'coord', '--title', '門の作業');
  await openBoard('low', 60, 15);
  await choose('low', '門の作業');
  await press('low', 'enter', /❯ 一覧へ戻る/);
  await shows('low', new RegExp(`leadの後の手順[^]*hct ok ${first}`));
  await moveTo('low', /❯ 待ちを見る 2\/2: coordの作業/);
  await shows('low', new RegExp(`coordの後の手順[^]*hct ok ${second}`));
  await press('low', 'enter', new RegExp(`coordの後の手順[^]*hct ok ${second}[^]*❯ 一覧へ戻る`));
  await press('low', 'enter', /Enter: 詳細/);
  await press('low', 'right', /\[質問 \d+\]/);
  await press('low', 'right', /\[依存 \d+\]/);
  for (const [slug, shown, other] of [['lead', first, second], ['coord', second, first]]) {
    await moveTo('low', new RegExp(`${slug} [^\\n]*\\d件が待つ\\n❯ └ \\S 門の作業`));
    await press('low', 'enter', new RegExp(`hct ok ${shown}[^]*❯ 一覧へ戻る`));
    await moveTo('low', /❯ 待ちを見る/);
    await shows('low', new RegExp(`hct ok ${other}`));
    await moveTo('low', /❯ 一覧へ戻る/);
    await press('low', 'enter', /\[依存 \d+\]/);
  }
  await press('low', 'ctrl+c', /view exit 0/);
  for (const id of waits) await succeed('cancel', id);
});

test('a small pane shows the whole command and keeps the list and the keys', async () => {
  const { address } = await rpc('terminal.get', { terminal: 'lead' });
  const whole = `hc attach ${address} を別のペインで実行する（既定ではない hc に接続している）`.replaceAll(' ', '');
  const complete = async () => (await screen('small')).replaceAll(/\s/g, '').includes(whole);
  await openBoard('small', 60, 15);
  await choose('small', 'lead');
  await press('small', 'o', /hc attach[^]*❯ [^│\n]*lead[^]*Ctrl\+C: 終了/);
  await until(complete, '一覧の案内');
  await press('small', 'enter', /❯ 一覧へ戻る/);
  await press('small', 'o', /hc attach[^]*❯ 一覧へ戻る[^]*Ctrl\+C: 終了/);
  await until(complete, '詳細の案内');
  await press('small', 'ctrl+c', /view exit 0/);
});
