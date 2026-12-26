import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildBoard } from '../src/board.mjs';
import { createPrompt, createReader, wrap } from '../src/prompt.mjs';
import { actionsOf, describeResult, keepsDraft, promptFor } from '../src/reply.mjs';
import { replyText, resolveSeen, userText } from '../src/resume.mjs';
import { detailSpec, loadCatalog, resultSpec, validateSpec } from '../src/spec.mjs';
import { width } from '../src/text.mjs';
import { buildWait, owner } from '../src/waits.mjs';

const terminal = (state, extra = {}) => ({
  address: 't1', created_ms: 1_000, state: 'live', labels: { 'tree.slug': 'api' }, cwd: '/w', ...(state && { status: { state, app: 'codex' } }), ...extra,
});
const wait = (extra = {}, options = {}) => ({
  ...buildWait({ kind: 'review', reference: '仕様: 締め日', instruction: '仕様に反映する', slug: 'api', ...options }), ...extra,
});
const answered = (outcome, note, extra = {}) => {
  const base = wait();
  return { ...base, state: 'triggered', ext: { ...base.ext, outcome, note, reply: { at: new Date() }, resume: { state: 'unsent', reason: '作業中' }, ...extra } };
};
const itemOf = (waits, terminals = [terminal('idle')]) => buildBoard({ terminals, waits }).items.find(item => waits.length === 0 || item.wait);
const labels = item => actionsOf(item).map(({ label }) => label);

test('the menu offers only what the session and the wait allow', () => {
  const reply = ['承認する（文章は任意）', '変更を依頼する（文章が必要）'];
  assert.deepEqual(labels(itemOf([wait()])), reply);
  assert.deepEqual(labels(itemOf([wait()], [])), reply);
  assert.deepEqual(labels(itemOf([wait({ owner: `${owner()}-other` })])), []);
  assert.deepEqual(labels(itemOf([wait({ recurring: true })], [terminal('working')])), []);
  const about = 'この待ちについてメッセージを送る';
  assert.deepEqual(labels(itemOf([wait({ state: 'triggered' })])), [about]);
  assert.deepEqual(labels(itemOf([answered('approved', '')])), ['回答をもう一度送る', about]);
  assert.deepEqual(labels(itemOf([answered('approved', '')], [terminal('working')])), ['回答をもう一度送る']);
  for (const state of ['sent', 'unknown', 'sending', 'skipped']) {
    assert.deepEqual(labels(itemOf([answered('approved', '', { resume: { state, claimed_at: new Date(0) } })])), [about], state);
  }
  assert.deepEqual(labels(itemOf([])), ['続きを頼む（メッセージを送る）', '何かを待っている（待ちの登録を頼む）']);
  assert.deepEqual(labels(itemOf([], [terminal('idle', { labels: {} }), terminal('blocked', { address: 't2' })])), []);
  for (const kind of ['permission', 'question']) {
    const item = itemOf([], [terminal(null, { status: { state: 'blocked', kind, app: 'codex' } })]);
    assert.deepEqual(actionsOf(item), []);
    assert.match(JSON.stringify(detailSpec(item, { cols: 100 })), /ここからは送れない。開いて答える/);
  }
  assert.deepEqual(actionsOf({ ...itemOf([wait()]), gone: true }), []);
});

test('the detail starts on going back and the screens match the catalog', async () => {
  const catalog = await loadCatalog();
  const item = itemOf([wait()]);
  const spec = validateSpec(detailSpec(item, { cols: 80 }), catalog);
  const [back] = spec.elements.rows.props.sections[0].entries;
  assert.equal(spec.state.selected, back.value);
  assert.equal(back.lines[0][0].text, '一覧へ戻る');
  for (const type of ['reply', 'resend', 'message']) {
    for (const result of [
      { state: 'sent' }, { state: 'unknown' }, { state: 'elsewhere' }, { state: 'failed', reason: 'x' }, { state: 'unconfirmed', reason: 'x' },
      { state: 'pending', reason: 'x' }, { state: 'pending', reason: 'x', found: true, status: 'blocked' }, { state: 'pending', reason: 'x', found: true, isAutomatic: true },
    ]) {
      const described = describeResult({ type }, item, result);
      validateSpec(resultSpec(described), catalog);
      assert.equal(Boolean(described.ok), result.state === 'sent');
    }
  }
  assert.match(JSON.stringify(describeResult({ type: 'reply' }, item, { state: 'pending', reason: 'x', found: true, isAutomatic: true })), /自動で届く/);
  assert.match(JSON.stringify(describeResult({ type: 'reply' }, item, { state: 'unknown' })), /自動では送り直さない/);
  assert.match(JSON.stringify(describeResult({ type: 'message' }, item, { state: 'unknown' })), /書いた文章は残っている。届いていないことを確かめてから、もう一度送る/);
  assert.deepEqual([undefined, 'failed', 'elsewhere', 'unconfirmed', 'pending', 'sent', 'unknown'].map(state => ['reply', 'message', 'resend'].map(type => keepsDraft({ type }, state && { state }))), [
    [true, true, false], [true, true, false], [true, true, false], [true, true, false], [false, true, false], [false, false, false], [false, true, false],
  ]);
});

test('the detail keeps its first lines in a small pane and drops the less useful ones', () => {
  const long = '長い題名'.repeat(20);
  const url = `https://example.com/${'path/'.repeat(20)}`;
  const socket = process.env.HC_SOCKET;
  process.env.HC_SOCKET = `/tmp/${'long-directory/'.repeat(4)}core.sock`;
  try {
    const review = wait({}, { title: long, url, instruction: '次の手順'.repeat(20) });
    const unsent = answered('changes', 'あ'.repeat(120));
    Object.assign(unsent, { title: long, then: { ...unsent.then, instruction: '次の手順'.repeat(20) }, ext: { ...unsent.ext, url } });
    for (const [record, expected] of [[review, /確認してほしいこと .*終わったら.*URL.*セッション.*hc attach t1/], [unsent, /再開できる.*結果.*回答の送信.*未送信.*セッション.*hc attach t1/]]) {
      const item = itemOf([record]);
      for (const size of [{ rows: 24, cols: 40 }, { rows: 16, cols: 40 }, { rows: 24, cols: 80 }]) {
        const { elements } = detailSpec(item, size);
        const { rows: menu, root, ...lines } = elements;
        assert.ok(Object.keys(lines).length + menu.props.sections[0].entries.length <= size.rows - 1, JSON.stringify(size));
        for (const { props } of Object.values(lines)) {
          if (!props.label && !props.text) continue;
          const drawn = props.label ? `${props.label}: ${props.value}` : props.text;
          assert.ok(width(drawn) <= size.cols - 4, drawn);
        }
        const shownText = root.children.map(id => elements[id].props).map(({ label, value, text }) => (label ? `${label} ${value}` : text)).join('');
        if (size.rows === 24) assert.match(shownText, expected);
        assert.match(shownText, /セッション api（t1）/);
      }
    }
    const roomy = JSON.stringify(detailSpec(itemOf([unsent]), { rows: 60, cols: 40 }));
    assert.match(roomy, /取り消す.*別のペインで実行する.*離れるとき/);
  } finally {
    if (socket === undefined) delete process.env.HC_SOCKET;
    else process.env.HC_SOCKET = socket;
  }
});

test('a resume instruction that will not be sent is not announced', () => {
  const skipped = base => ({ ...base, state: 'triggered', ext: { ...base.ext, outcome: 'approved', resume: { state: 'skipped' } } });
  const shownFor = record => JSON.stringify(detailSpec(itemOf([record]), { cols: 100 }));
  assert.match(shownFor(wait({}, { resume: true })), /終わったら指示を送る/);
  for (const record of [skipped(wait({}, { resume: true })), skipped(answered('approved', ''))]) assert.doesNotMatch(shownFor(record), /終わったら指示を送る/);
});

test('the delivered text is one line with the whole answer, its limits and the next step', () => {
  const long = `${'あ'.repeat(3_990)}\n終わり`;
  const approved = replyText(answered('approved', long));
  assert.match(approved, /^\[hct view での利用者の回答\] 待ち review-\w+（仕様: 締め日）への回答: 承認（approved）。/);
  assert.ok(approved.includes(`「${'あ'.repeat(3_990)} ⏎ 終わり」（⏎ は改行）`));
  assert.match(approved, /確認を求めた内容だけ.*許可は含まない.*利用者の発言ではない）: 「仕様に反映する」 後続作業が済んだら hct ok review-\w+ --done/);
  assert.match(replyText(answered('approved', undefined)), /本文: なし。/);
  const changes = replyText(answered('changes', '月末に\u001b[31mする\u0003\r\n  以上'));
  assert.match(changes, /変更の依頼（changes）.*「月末にする ⏎ {3}以上」.*承認ではない/);
  for (const text of [approved, changes, userText('a\nb'), userText('a\nb', answered('approved', ''))]) assert.doesNotMatch(text, /[\u0000-\u001f\u007f]/);
  assert.match(userText('続けて'), /^\[hct view での利用者のメッセージ\] hct view の画面から.*本文: 「続けて」$/);
  assert.match(userText('続けて', answered('changes', '')), /待ち review-\w+（仕様: 締め日、結果: changes）.*hct ok review-\w+ --done/);
});

test('an answer goes only to the session that was shown and recorded', () => {
  const seen = { address: 't1', created_ms: 1_000 };
  const to = (terminals, shown = seen, extra = {}) => resolveSeen({ core: 'c1', terminals }, shown, wait(extra)).reason ?? 'ok';
  assert.equal(to([terminal('idle')]), 'ok');
  assert.match(to([]), /宛先のセッションがない/);
  assert.match(to([terminal('idle')], null), /表示していたセッションではない/);
  assert.match(to([terminal('idle', { created_ms: 2_000 })]), /表示していたセッションではない/);
  assert.match(to([terminal('idle'), terminal('idle', { address: 't2' })]), /1 つに絞れない/);
  assert.match(to([terminal('idle')], seen, { then: { target: 'mailto:x' } }), /読み取れない/);
  const pinned = destination => ({ ext: { ...wait().ext, destination } });
  assert.equal(to([terminal('idle')], seen, pinned({ core: 'c1', terminal: 't1', created_ms: 1_000 })), 'ok');
  assert.match(to([terminal('idle')], seen, pinned({ core: 'c2', terminal: 't1', created_ms: 1_000 })), /別の hc/);
  assert.match(to([terminal('idle')], seen, pinned({ core: 'c1', terminal: 't1', created_ms: 5 })), /登録時とは別/);
  assert.equal(resolveSeen({ core: 'c1', terminals: [terminal('idle', { labels: {} })] }, seen).terminal.address, 't1');
  assert.match(resolveSeen({ core: 'c1', terminals: [terminal('idle', { created_ms: 2 })] }, seen).reason, /宛先のセッションがない/);
});

const read = (...chunks) => {
  const events = [];
  const reader = createReader((type, value) => events.push(value === undefined ? type : [type, value]));
  chunks.forEach(reader.feed);
  return { events, reader };
};

test('keys and pastes are told apart, also when they arrive in pieces', async () => {
  assert.deepEqual(read('日本語', '\r').events, [['text', '日本語'], 'enter']);
  assert.deepEqual(read('\u001b[200~一\r二\r\n', '三\u001b[20', '1~\r').events, [['text', '一\r二\r\n三'], 'enter']);
  assert.deepEqual(read('一\r二\r').events, [['text', '一'], 'newline', ['text', '二'], 'enter']);
  assert.deepEqual(read('\n', '\u001b\r', '\u001b[27;2;13~').events, ['newline', 'newline', 'newline']);
  assert.deepEqual(read('\u001b', '[A', '\u001b[1;5Q\u001b]11;rgb:0/0/0\u0007x').events, ['up', ['text', 'x']]);
  assert.deepEqual(read('\u001b\u001b[B').events, ['escape', 'down']);
  const { events } = read('\u001b');
  assert.deepEqual(events, []);
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.deepEqual(events, ['escape']);
});

test('a paste whose end never arrives is kept and the keys work again', async () => {
  const { events, reader } = read('\u001b[200~途中\r二行目\u001b[20');
  assert.deepEqual(events, []);
  await new Promise(resolve => setTimeout(resolve, 1_200));
  assert.deepEqual(events, [['text', '途中\r二行目']]);
  reader.feed('\u0003');
  assert.deepEqual(events.at(-1), 'cancel');
  reader.stop();
});

function typed(options = {}) {
  let clock = 0;
  const prompt = createPrompt({ title: '回答', about: () => [['宛先', 'api']], limit: 20, now: () => clock, ...options });
  return { ...prompt, press: (type, value, wait = 1_000) => { clock += wait; return prompt.press(type, value); } };
}
const shown = (prompt, size = { rows: 24, cols: 60 }) => prompt.frame(size).lines.join('\n');

test('nothing is submitted without a look at the whole text', () => {
  const prompt = typed({ required: true });
  assert.equal(prompt.press('enter'), '');
  assert.match(shown(prompt), /文章を入力する/);
  prompt.press('text', 'あ'.repeat(25));
  prompt.press('enter');
  assert.match(shown(prompt), /25 \/ 20 文字[^]*あと 5 文字減らす/);
  assert.equal(prompt.text().length, 25);
  for (let count = 0; count < 5; count += 1) prompt.press('backspace');
  assert.equal(prompt.press('enter'), '');
  assert.match(shown(prompt), /送る前の確認/);
  assert.equal(prompt.press('enter', undefined, 100), '');
  assert.equal(prompt.press('enter', undefined, 600), '');
  assert.equal(prompt.press('enter'), 'submit');
  prompt.press('escape');
  assert.doesNotMatch(shown(prompt), /送る前の確認/);
  assert.equal(prompt.press('escape'), 'cancel');
  assert.equal(prompt.answer(), 'あ'.repeat(20));

  const fixed = typed({ text: '前の回答', fixed: true });
  assert.match(shown(fixed), /前の回答/);
  assert.equal(fixed.press('enter', undefined, 100), '');
  fixed.press('text', 'x');
  assert.match(shown(fixed), /書き足せない/);
  assert.equal(fixed.press('enter', undefined, 0), '');
  assert.equal(fixed.press('enter'), 'submit');
  assert.equal(fixed.answer(), '前の回答');
  assert.equal(fixed.press('escape'), 'cancel');
});

test('text added on the check screen goes back to editing and is never left out', () => {
  const prompt = typed({ limit: 100 });
  prompt.press('text', '進めてください');
  prompt.press('enter');
  prompt.press('text', '。ただし本番は触らない', 2_000);
  assert.equal(prompt.text(), '進めてください。ただし本番は触らない');
  assert.match(shown(prompt), /書き足したため、入力に戻した/);
  assert.equal(prompt.press('enter', undefined, 0), '');
  assert.equal(prompt.press('enter', undefined, 600), '');
  assert.doesNotMatch(shown(prompt), /送る前の確認/);
  assert.equal(prompt.press('enter'), '');
  assert.match(shown(prompt), /送る前の確認[^]*ただし本番は触らない/);
  assert.doesNotMatch(shown(prompt), /入力に戻した/);
  prompt.press('newline', undefined, 2_000);
  assert.doesNotMatch(shown(prompt), /送る前の確認/);
  prompt.press('enter');
  assert.equal(prompt.press('enter'), 'submit');

  const pasted = typed({ limit: 100, text: 'はい' });
  pasted.press('enter');
  pasted.press('text', '一', 2_000);
  pasted.press('enter', undefined, 0);
  pasted.press('text', '二', 20);
  assert.equal(pasted.text(), 'はい一\n二');
});

test('a paste split at a line end goes on instead of being cut there', () => {
  const prompt = typed();
  prompt.press('text', '一行目');
  prompt.press('enter');
  prompt.press('text', '二行目', 20);
  assert.equal(prompt.text(), '一行目\n二行目');
  assert.doesNotMatch(shown(prompt), /送る前の確認/);
});

test('editing keeps characters whole and the cursor in place', () => {
  const prompt = typed();
  prompt.press('text', 'ab👨‍👩‍👧\r\nか\u3099\u001b[31m');
  assert.equal(prompt.text(), 'ab👨‍👩‍👧\nか\u3099');
  assert.deepEqual(prompt.frame({ rows: 24, cols: 40 }).cursor, { row: 4, column: 2 });
  prompt.press('backspace');
  prompt.press('left');
  prompt.press('backspace');
  assert.equal(prompt.text(), 'ab\n');
  prompt.press('home');
  prompt.press('text', 'x');
  prompt.press('down');
  prompt.press('text', 'y');
  assert.equal(prompt.text(), 'xab\ny');
  assert.deepEqual(wrap('あいう\n', 4), [{ text: 'あい', start: 0 }, { text: 'う', start: 2 }, { text: '', start: 4 }]);
  prompt.press('text', 'z'.repeat(100_001));
  assert.match(shown(prompt), /入れていない/);
  assert.equal(prompt.text(), 'xab\ny');
});

test('every frame fits the pane and long text can be read before sending', () => {
  const text = Array.from({ length: 40 }, (_, index) => `行${index}`).join('\n');
  const prompt = typed({ limit: 4_000, text, warning: () => '作業中のため、いま送ると回答の記録だけになる' });
  for (const size of [{ rows: 8, cols: 30 }, { rows: 14, cols: 80 }, { rows: 50, cols: 200 }]) {
    const { lines, cursor } = prompt.frame(size);
    assert.ok(lines.length <= size.rows, `${lines.length} > ${size.rows}`);
    assert.ok(lines.every(line => width(line.replaceAll(/\u001b\[\d+m/g, '')) < size.cols));
    assert.ok(cursor.row < size.rows);
    assert.match(lines[cursor.row], /行39/);
  }
  prompt.press('enter');
  const pane = { rows: 14, cols: 80 };
  assert.match(shown(prompt, pane), /行0\n/);
  for (let step = 0; step < 60; step += 1) {
    prompt.press('down');
    prompt.frame(pane);
  }
  assert.match(shown(prompt, pane), /行39[^]*記録だけになる/);
});

test('the prompt says who gets it and what changed while typing', () => {
  const record = wait();
  const item = itemOf([record]);
  let live = { terminals: [terminal('idle')], waits: [record] };
  const { about, warning, required, limit } = promptFor(actionsOf(item)[1], item, () => live);
  assert.deepEqual([required, limit], [true, 4_000]);
  assert.match(about().flat().join(' '), /api（t1） {2}待機中 待ち 仕様: 締め日 {2}\[review-/);
  assert.equal(warning(), '');
  live = { ...live, terminals: [terminal('blocked')] };
  assert.match(warning(), /回答待ちのため、いま送ると回答の記録だけになる/);
  live = { ...live, terminals: [terminal('idle', { created_ms: 5 })] };
  assert.match(warning(), /動作中のセッションがない/);
  live = { ...live, waits: [] };
  assert.match(warning(), /ほかで先に終わった/);
});
