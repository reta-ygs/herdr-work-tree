import { fit, graphemes, sanitize, width } from './text.mjs';

const ESCAPE_WAIT_MS = 50;
const PASTE_GAP_MS = 300;
const PASTE_IDLE_MS = 1_000;
const CONFIRM_WAIT_MS = 700;
const MAX_TYPED = 100_000;
const MIN_BODY_ROWS = 3;
const KEPT_ROWS = 3;
const ESC = '\u001b';
const PASTE_START = '\u001b[200~';
const PASTE_END = '\u001b[201~';
const PARTIAL_END = /\u001b(?:\[(?:20?1?)?)?$/u;
const RETURNED = '書き足したため、入力に戻した。もう一度 Enter で確かめる';
const NOT_EDITABLE = '記録済みの回答のため、ここでは書き足せない';
const OPEN_SCREEN = '\u001b[?1049h\u001b[2J\u001b[?2004h';
export const WORDS = { confirm: '送る前の確認', submit: '送る', sending: '送信中…', waiting: '相手の画面に書きかけの文章があるときは、最長 60 秒待つ', empty: '（文章なし）', locked: NOT_EDITABLE };
const SEQUENCE = /^\u001b(?:\[[0-?]*[ -/]*[@-~]|O[@-~]|[\]P_^X][^\u0007\u001b]*(?:\u0007|\u001b\\)|[^\u001b[\]OP_^X])/u;

const KEYS = new Map(Object.entries({
  cancel: ['\u0003'],
  newline: ['\n', '\u001b\r', '\u001b\n', '\u001b[13;2u', '\u001b[13;3u', '\u001b[27;2;13~'],
  backspace: ['\u007f', '\b'],
  delete: ['\u001b[3~'],
  left: ['\u001b[D', '\u001bOD'],
  right: ['\u001b[C', '\u001bOC'],
  up: ['\u001b[A', '\u001bOA'],
  down: ['\u001b[B', '\u001bOB'],
  home: ['\u001b[H', '\u001bOH', '\u001b[1~', '\u0001'],
  end: ['\u001b[F', '\u001bOF', '\u001b[4~', '\u0005'],
  clear: ['\u0015'],
}).flatMap(([name, codes]) => codes.map(code => [code, name])));

export function createReader(emit) {
  let buffer = '';
  let pasting = false;
  let stalled = false;
  let timer = null;

  const take = length => {
    const taken = buffer.slice(0, length);
    buffer = buffer.slice(length);
    return taken;
  };
  const escape = expired => {
    const [sequence] = SEQUENCE.exec(buffer) ?? [];
    if (sequence) {
      take(sequence.length);
      if (sequence === PASTE_START) pasting = true;
      else if (sequence === PASTE_END) stalled = false;
      else if (KEYS.has(sequence)) emit(KEYS.get(sequence));
      return true;
    }
    if (buffer[1] !== ESC && !expired) return false;
    if (buffer === ESC || buffer[1] === ESC) {
      take(1);
      emit('escape');
    } else take(buffer.length);
    return true;
  };
  const step = expired => {
    if (pasting) {
      const end = buffer.indexOf(PASTE_END);
      if (end === -1) return false;
      const pasted = take(end);
      take(PASTE_END.length);
      pasting = false;
      stalled = false;
      emit('text', pasted, true);
      return true;
    }
    if (buffer === '') return false;
    if (buffer[0] === ESC) return escape(expired);
    const [run] = /^[^\u0000-\u0008\u000a-\u001f\u007f]+/.exec(buffer) ?? [];
    if (run) emit('text', take(run.length));
    else if (buffer[0] !== '\r') {
      const name = KEYS.get(take(1));
      if (name) emit(name);
    } else if (buffer.length === 1) {
      take(1);
      emit('enter');
    } else {
      take(buffer[1] === '\n' ? 2 : 1);
      emit('newline');
    }
    return true;
  };
  const endPaste = () => {
    const pasted = take(buffer.length).replace(PARTIAL_END, '');
    pasting = false;
    stalled = true;
    if (pasted) emit('text', pasted, true);
  };
  const drain = expired => {
    clearTimeout(timer);
    while (step(expired));
    if (pasting) timer = setTimeout(endPaste, PASTE_IDLE_MS);
    else if (buffer !== '') timer = setTimeout(() => drain(true), ESCAPE_WAIT_MS);
  };
  return {
    feed(data) {
      buffer += data;
      drain(false);
    },
    stop() { clearTimeout(timer); },
    isIdle: () => buffer === '' && !pasting && !stalled,
    isStalled: () => stalled,
  };
}

export function wrap(text, limit) {
  const rows = [];
  let start = 0;
  let used = 0;
  let row = '';
  const close = next => {
    rows.push({ text: row, start });
    start = next;
    used = 0;
    row = '';
  };
  let offset = 0;
  for (const grapheme of graphemes(text)) {
    if (grapheme === '\n') close(offset + 1);
    else {
      const size = width(grapheme);
      if (used + size > limit) close(offset);
      used += size;
      row += grapheme;
    }
    offset += grapheme.length;
  }
  close(offset);
  return rows;
}

const rowAt = (rows, offset) => rows.findLastIndex(row => row.start <= offset);
const bold = line => `\u001b[1m${line}\u001b[0m`;
const dim = line => `\u001b[2m${line}\u001b[0m`;
const yellow = line => `\u001b[33m${line}\u001b[0m`;

function aboutRows(entries, room, columns) {
  const drawn = entries.map(([label, value, most = 1, hint = '']) => ({ rows: wrap(`${label}: ${value}`, columns).map(({ text }) => text), most, hint }));
  const needed = list => list.reduce((total, { rows, most }) => total + Math.min(rows.length, most, KEPT_ROWS), 0);
  const isExtra = ({ most }) => most === 1;
  while (needed(drawn) > room && drawn.some(isExtra)) drawn.splice(drawn.findLastIndex(isExtra), 1);
  const hints = [];
  const rows = drawn.flatMap(({ rows: all, most, hint }) => {
    const count = Math.min(most, 1 + Math.max(0, room - drawn.length));
    if (all.length <= count) return all;
    if (hint) hints.push(hint);
    return [...all.slice(0, count - 1), fit(all.slice(count - 1).join(''), columns)];
  });
  return { rows, hints };
}

export function createPrompt({ title, about, warning = () => '', limit, required = false, text: initial = '', whole = null, fixed = false, isReading = false, words = WORDS, now = Date.now }) {
  let text = sanitize(initial);
  let offset = text.length;
  let confirming = fixed;
  let entered = fixed ? now() : -Infinity;
  let returned = -Infinity;
  let scroll = 0;
  let notice = '';
  let armed = false;
  let columns = 80;

  const answer = () => text.trim();
  const insert = added => {
    const clean = sanitize(added);
    if (text.length + clean.length > MAX_TYPED) {
      notice = `長すぎるため、いまの ${clean.length} 文字は入れていない`;
      return;
    }
    text = text.slice(0, offset) + clean + text.slice(offset);
    offset += clean.length;
  };
  const remove = (from, to) => {
    text = text.slice(0, from) + text.slice(to);
    offset = from;
  };
  const before = () => offset - (graphemes(text.slice(0, offset)).at(-1)?.length ?? 0);
  const after = () => offset + (graphemes(text.slice(offset))[0]?.length ?? 0);
  const lineStart = () => text.lastIndexOf('\n', offset - 1) + 1;
  const lineEnd = () => {
    const end = text.indexOf('\n', offset);
    return end === -1 ? text.length : end;
  };
  const moveRow = step => {
    const rows = wrap(text, columns);
    const index = rowAt(rows, offset);
    const target = rows[index + step];
    if (!target) return;
    const wanted = width(text.slice(rows[index].start, offset));
    let used = 0;
    offset = target.start;
    for (const grapheme of graphemes(target.text)) {
      used += width(grapheme);
      if (used > wanted) break;
      offset += grapheme.length;
    }
  };
  const edits = {
    newline: () => insert('\n'),
    backspace: () => remove(before(), offset),
    delete: () => remove(offset, after()),
    clear: () => remove(lineStart(), offset),
    left: () => { offset = before(); },
    right: () => { offset = after(); },
    home: () => { offset = lineStart(); },
    end: () => { offset = lineEnd(); },
    up: () => moveRow(-1),
    down: () => moveRow(1),
  };

  const pressKey = (type, value, isPasted, since) => {
    armed = type === 'text' && value === words.key && !isPasted && !armed && since >= CONFIRM_WAIT_MS;
    entered = now();
    if (type === 'up') scroll -= 1;
    else if (type === 'down') scroll += 1;
    if (armed) notice = words.armed;
    else notice = ['up', 'down'].includes(type) ? '' : words.locked;
    return armed ? 'settle' : '';
  };

  const interrupt = () => {
    if (!fixed || !words.key) return false;
    const wasArmed = armed;
    if (wasArmed) notice = words.locked;
    armed = false;
    entered = now();
    return wasArmed;
  };

  const press = (type, value, isPasted = false) => {
    const since = now() - entered;
    if (type === 'cancel') return 'cancel';
    if (type === 'escape') {
      if (!confirming || fixed) return 'cancel';
      confirming = false;
      return '';
    }
    if (fixed && words.key) return pressKey(type, value, isPasted, since);
    const isTyped = ['text', 'newline'].includes(type);
    const isSplitPaste = since < PASTE_GAP_MS;
    if (isTyped && fixed) {
      notice = words.locked;
      entered = now();
      return '';
    }
    if (isTyped && (confirming || isSplitPaste)) {
      if (confirming) {
        notice = RETURNED;
        returned = now();
      }
      confirming = false;
      entered = -Infinity;
      insert(`${isSplitPaste && text ? '\n' : ''}${type === 'text' ? value : '\n'}`);
      return '';
    }
    if (confirming) {
      if (type === 'up') scroll -= 1;
      if (type === 'down') scroll += 1;
      if (type !== 'enter') return '';
      entered = now();
      return since < CONFIRM_WAIT_MS ? '' : isReading ? 'cancel' : 'submit';
    }
    const hasJustReturned = now() - returned < CONFIRM_WAIT_MS;
    if (type === 'enter' && hasJustReturned) {
      entered = now();
      return '';
    }
    if (!hasJustReturned) notice = '';
    if (type === 'text') insert(value);
    else if (type !== 'enter') edits[type]?.();
    else {
      entered = now();
      const excess = answer().length - limit;
      if (excess > 0) notice = `長すぎる。あと ${excess} 文字減らす`;
      else if (required && !answer()) notice = '文章を入力する';
      else {
        confirming = true;
        scroll = 0;
      }
    }
    return '';
  };

  const frame = ({ rows, cols }) => {
    columns = Math.max(4, cols - 3);
    const line = value => fit(value, columns);
    const alert = warning();
    const shown = !confirming ? text : whole ? whole(answer()) : answer();
    const lines = wrap(shown, columns);
    const foot = [
      ...(notice ? wrap(notice, columns).map(row => yellow(row.text)) : []),
      ...(alert ? wrap(alert, columns).map(row => yellow(row.text)) : []),
      ...wrap(isReading ? `↑↓: 読む  Enter: ${words.submit}` : confirming
        ? `${words.key ?? 'Enter'}: ${words.submit}  ${fixed ? 'Esc: やめる' : 'Esc: 書き直す  Ctrl+C: やめる'}`
        : 'Enter: 内容を確かめる  Ctrl+J: 改行  Esc: やめる', columns).map(row => dim(row.text)),
    ];
    const body = confirming && whole ? Math.max(MIN_BODY_ROWS, Math.min(lines.length, Math.floor(rows / 2))) : MIN_BODY_ROWS;
    const entries = about(confirming);
    const describe = () => aboutRows(entries, rows - foot.length - 2 - body, columns);
    const { hints } = describe();
    foot.unshift(...hints.flatMap(hint => wrap(hint, columns)).map(row => dim(row.text)));
    const head = [bold(line(confirming && !isReading ? `${title}（${words.confirm}）` : title)), ...describe().rows];
    const room = Math.max(1, rows - head.length - foot.length - 1);
    const last = Math.max(0, lines.length - room);
    const current = rowAt(lines, offset);
    if (confirming) scroll = Math.max(0, Math.min(scroll, last));
    const top = confirming ? scroll : Math.max(0, Math.min(current - Math.floor(room / 2), last));
    const visible = lines.slice(top, top + room);
    const place = lines.length > room ? `  ${top + 1}〜${top + visible.length} / ${lines.length} 行${confirming ? '（↑↓ で読む）' : ''}` : '';
    const count = isReading || words.count === false ? `──${place && `${place} ──`}` : `── ${answer().length} / ${limit} 文字${place} ──`;
    return {
      lines: [
        ...head,
        dim(line(count)),
        ...visible.map(row => (shown === '' && confirming ? dim(line(words.empty)) : row.text)),
        ...foot,
      ],
      cursor: confirming ? null : {
        row: head.length + 1 + current - top,
        column: width(text.slice(lines[current].start, offset)),
      },
    };
  };

  return { press, interrupt, warn: text => { notice = text; }, settle: () => (armed ? 'submit' : ''), frame, text: () => text, answer };
}

export function openPrompt(options, submit, { stdin = process.stdin, stdout = process.stdout } = {}) {
  const prompt = createPrompt(options);
  const { words = WORDS } = options;
  let phase = 'open';
  let settling = null;
  let isAlone = false;

  const paint = () => {
    if (phase === 'closed') return;
    const size = { rows: stdout.rows || 24, cols: stdout.columns || 80 };
    const { lines, cursor } = phase === 'sending'
      ? { lines: [bold(words.sending), fit(words.waiting, size.cols - 1)], cursor: null }
      : prompt.frame(size);
    stdout.write([
      '\u001b[?25l',
      ...lines.slice(0, size.rows).map((line, index) => `\u001b[${index + 1};1H${line}\u001b[K`),
      lines.length < size.rows ? '\n\r\u001b[J' : '',
      cursor ? `\u001b[${cursor.row + 1};${cursor.column + 1}H\u001b[?25h` : '',
    ].join(''));
  };

  const done = new Promise((resolve, reject) => {
    const act = action => {
      if (action === 'cancel') close(resolve, { text: prompt.text(), result: null });
      else if (action === 'submit') {
        phase = 'sending';
        submit(prompt.answer()).then(
          result => close(resolve, { text: prompt.text(), result }),
          error => close(reject, error),
        );
      }
      else if (action === 'settle') settling = setTimeout(() => setImmediate(() => { if (phase === 'open' && reader.isIdle()) act(prompt.settle()); }), CONFIRM_WAIT_MS);
      paint();
    };
    const reader = createReader((type, value, isPasted = false) => {
      if (phase !== 'open') return;
      clearTimeout(settling);
      const action = prompt.press(type, value, isPasted || !isAlone);
      if (words.unfinished && reader.isStalled()) prompt.warn(words.unfinished);
      act(action);
    });
    const receive = data => {
      if (phase === 'open') {
        clearTimeout(settling);
        isAlone = data === words.key && reader.isIdle();
        if (!isAlone && prompt.interrupt()) paint();
      }
      reader.feed(data);
      isAlone = false;
    };
    const close = (settle, value) => {
      phase = 'closed';
      clearTimeout(settling);
      reader.stop();
      stdin.off('data', receive);
      stdin.setRawMode(false);
      stdin.pause();
      settle(value);
    };
    stdin.setEncoding('utf8');
    stdin.setRawMode(true);
    stdin.on('data', receive);
    stdin.resume();
    stdout.write(OPEN_SCREEN);
    paint();
  });
  return { done, paint };
}
