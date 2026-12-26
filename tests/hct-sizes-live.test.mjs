import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rpc } from '../src/hc.mjs';
import { keys, openBoard, press, register, screen, shows, succeed, until } from './hct-live-support.mjs';
import { calls, choose, inRex, write } from './hct-rex-live-support.mjs';

test('o works on every tab and in the details, narrow and wide', async () => {
  const { address } = await rpc('terminal.get', { terminal: 'lead' });
  write({ tabs: [`lead [${address}]`] });
  await succeed('adopt', 'gate', '--as', 'gate', '--parent', 'coord');
  const wait = await register('work', 'lead', '--slug', 'gate', '--then', '続ける');
  const question = /: (\S+)\n/.exec(await succeed('ask', '先に進めてよいですか？', '--slug', 'lead', '--option', '進める'))[1];
  for (const [cols, rows] of [[60, 15], [120, 30]]) {
    const board = `size-${cols}`;
    const open = async () => {
      const selects = () => calls('session.focus_block').filter(([, params]) => params.block_id === `lead [${address}]`).length;
      const before = selects();
      await keys(board, 'o');
      await until(() => selects() > before, `${board} の o`);
      await shows(board, /へ移動した[^]*❯/);
    };
    await openBoard(board, cols, rows, '--all', inRex);
    for (const tab of ['作業', '質問', '依存', 'ツリー']) {
      const row = tab === '質問' ? '先に進めて' : 'lead';
      if (tab !== '作業') await press(board, 'right', new RegExp(`\\[${tab} \\d+\\]`));
      await choose(board, row, { stableList: true });
      assert.match(await screen(board), /o: Rex で表示/);
      await open();
      assert.match(await screen(board), new RegExp(`\\[${tab} \\d+\\][^]*❯ [^│\\n]*${row}`));
      await press(board, 'enter', /❯ 一覧へ戻る[^]*o: Rex で表示/);
      await open();
      await shows(board, /❯ 一覧へ戻る/);
      await press(board, 'enter', new RegExp(`\\[${tab} \\d+\\]`));
    }
    await press(board, 'ctrl+c', /./).catch(() => {});
  }
  for (const id of [wait, question]) await succeed('cancel', id);
});
