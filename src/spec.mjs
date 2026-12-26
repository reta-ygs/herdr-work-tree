import { pathToFileURL } from 'node:url';
import { detailParts, fitRows, text } from './detail.mjs';
import { GROUPS, buildEntries, countEntries } from './entries.mjs';
import { HctError } from './errors.mjs';
import { seal } from './hyperlinks.mjs';
import { HC_UNAVAILABLE, SESSIONS_UNAVAILABLE, WAITS_UNAVAILABLE, approvalsText, lostText } from './layout.mjs';
import { limitName, limitText } from './limits.mjs';
import { actionsFor, withLooks, withReaders } from './reply.mjs';
import { dependencySections, indexTargets, questionSections, treeSections, workSections } from './sections.mjs';
import { clean, fit, splitRows, width } from './text.mjs';

export const ENTER_CODE = 10;
export const OPEN_CODE = 11;
export const BACK = 'x:back';
const SECTIONS = { work: workSections, questions: questionSections, dependencies: dependencySections, tree: treeSections };
const TABS = Object.keys(SECTIONS);
export const START = { tab: 'work', cursors: { work: '', questions: '', dependencies: '', tree: '' } };

const WIDE_COLS = 110;
const ROOMY_ROWS = 20;
const MIN_LIST_ROWS = 5;
const LEAST_LIST_ROWS = 3;
const MIN_ACTION_ROWS = 3;
const ACTION_SHARE = 0.4;
const ROW = { flexDirection: 'row' };
const COLUMN = { flexDirection: 'column' };

export async function loadCatalog(file = process.env.HCT_CATALOG) {
  if (!file) throw new HctError('HCT_CATALOG が未設定。Nix で配布した hct を使う');
  const { componentDefinitions } = await import(pathToFileURL(file));
  return componentDefinitions;
}

function resolve(value, state) {
  const binding = value?.$bindState ?? value?.$state;
  if (typeof binding !== 'string') return value;
  return binding.split('/').slice(1).reduce((current, key) => current?.[key], state);
}

export function validateSpec(spec, catalog) {
  const problems = [];
  if (!Object.hasOwn(spec.elements, spec.root)) problems.push(`root ${spec.root} がない`);
  for (const [id, element] of Object.entries(spec.elements)) {
    const definition = Object.hasOwn(catalog, element.type) ? catalog[element.type] : null;
    if (!definition) {
      problems.push(`${id}: 未知の部品 ${element.type}`);
      continue;
    }
    const { shape } = definition.props;
    for (const name of Object.keys(element.props)) {
      if (!Object.hasOwn(shape, name)) problems.push(`${id}: 未知の属性 ${name}`);
    }
    for (const [name, schema] of Object.entries(shape)) {
      const result = schema.safeParse(resolve(element.props[name], spec.state) ?? null);
      if (!result.success) problems.push(`${id}.${name}: ${result.error.issues[0].message}`);
    }
    for (const child of element.children) {
      if (!Object.hasOwn(spec.elements, child)) problems.push(`${id}: 子 ${child} がない`);
    }
    for (const event of Object.keys(element.on ?? {})) {
      if (!(definition.events ?? []).includes(event)) problems.push(`${id}: 未知のイベント ${event}`);
    }
  }
  if (problems.length > 0) throw new HctError(`画面の定義が不正: ${problems.join(' / ')}`);
  return spec;
}

const choose = { change: { action: 'exit', params: { code: ENTER_CODE } } };

function builder(state) {
  const elements = {};
  const add = (id, element) => {
    elements[id] = element;
    return id;
  };
  const box = (id, props, children, visible) => add(id, { type: 'Box', props, children, ...(visible ? { visible } : {}) });
  const rows = (prefix, list) => list.map((element, index) => add(`${prefix}${index}`, element));
  const finish = children => {
    box('root', COLUMN, children);
    return { root: 'root', state, elements };
  };
  return { add, box, rows, finish };
}

function listElement(sections, { cursor, height = null, spacing = 0, active = true, fallback }) {
  return {
    type: 'EntryList',
    props: { sections, value: { $bindState: '/selected' }, ...(cursor === undefined ? {} : { cursor }), ...(fallback === undefined ? {} : { fallback }), height, spacing, active },
    on: choose,
    children: [],
  };
}

function actionList(actions, limit, height = null) {
  const options = [{ value: BACK, label: '一覧へ戻る' }, ...actions];
  return listElement([{ entries: options.map(({ value, label }) => ({ value, lines: [[{ text: seal(fit(label, limit)) }]] })) }], { cursor: { $bindState: '/cursor' }, fallback: BACK, height });
}

function countsLine({ waitsKnown, terminalsKnown, approvalsProblem }, entries, limit) {
  const counts = countEntries(entries);
  const known = {
    user: waitsKnown && terminalsKnown ? approvalsProblem ? '+?' : '' : waitsKnown || terminalsKnown ? '+?' : null,
    resumable: waitsKnown ? '' : null,
    stopped: terminalsKnown ? waitsKnown ? '' : '+?' : null,
    waiting: waitsKnown ? '' : null,
    running: terminalsKnown ? '' : null,
  };
  const parts = Object.entries(known).map(([group, suffix]) => ({ ...GROUPS[group], value: suffix === null ? '?' : `${counts[group]}${suffix}` }));
  const forms = [
    ({ icon, name, value }) => `${icon} ${name} ${value}`,
    ({ name, value }) => `${name} ${value}`,
    ({ short, value }) => `${short} ${value}`,
    ({ icon, value }) => `${icon} ${value}`,
  ];
  const chosen = forms.find(form => parts.reduce((total, part) => total + width(form(part)) + 3, -3) <= limit);
  if (!chosen) return [text(fit(parts.map(forms.at(-1)).join(' '), limit), { bold: true })];
  return parts.map((part, index) => text(`${index > 0 ? '   ' : ''}${chosen(part)}`, part.value === '0' ? { dimColor: true } : { bold: true, color: part.color ?? null }));
}

function layDetail(target, room, options) {
  const waits = (target.items ?? [target]).filter(({ wait }) => wait).map(({ wait }) => wait.id);
  const first = waits.includes(target.focus) ? target.focus : waits[0];
  const whole = fitRows(detailParts(target, options), room);
  return { whole: waits.length < 2 || !whole.isReduced ? whole : null, waits, first, about: focus => fitRows(detailParts(target, { ...options, focus }), room) };
}

const previewOf = (target, { height, ...options }) => {
  const { whole, first, about } = layDetail(target, height, { ...options, isPreview: true });
  return (whole ?? about(first)).rows;
};

function bodyVariants(target, actions, room, options) {
  const { whole, waits, first, about } = layDetail(target, room, options);
  const chosenRows = choice => {
    const all = fitRows(detailParts(target, { ...options, choice }), room);
    return waits.length > 1 && all.isReduced ? fitRows(detailParts(target, { ...options, choice, focus: choice.id }), room) : all;
  };
  const chosen = actions.filter(({ option, label }) => option && width(label) > options.limit - 2).map(({ value, place, item: { wait } }) => {
    const laid = chosenRows({ id: wait.id, place });
    return { ...laid, isCut: laid.isClipped, values: [value], visible: { $state: '/cursor', eq: value } };
  });
  const isChosen = value => chosen.some(({ values }) => values.includes(value));
  const others = whole ? [] : waits.filter(id => id !== first).map(id => {
    const values = actions.filter(({ item, value }) => item.wait?.id === id && !isChosen(value)).map(({ value }) => value);
    return { ...about(id), values, visible: { $or: values.map(value => ({ $state: '/cursor', eq: value })) } };
  }).filter(({ values }) => values.length > 0);
  const found = [...others, ...chosen];
  const base = whole ? { ...whole, isCut: whole.isClipped } : about(first);
  if (found.length === 0) return [base];
  const elsewhere = found.flatMap(({ values }) => values);
  return [
    { ...base, visible: { $and: elsewhere.map(value => ({ $state: '/cursor', neq: value })) } },
    ...found,
  ];
}

const paneWidths = cols => {
  const left = Math.min(74, Math.max(50, Math.floor(cols * 0.46)));
  return { left, right: cols - left - 1 };
};
const noticeRows = (notice, limit) => (notice ? splitRows(notice, limit).map(row => text(row, { bold: true })) : []);
const RIGHT_PANE = { ...COLUMN, borderStyle: 'single', borderTop: false, borderRight: false, borderBottom: false, borderDimColor: true, paddingLeft: 1 };

function alertRows(board, { errors, limit, isRoomy, now, limitShown }) {
  const red = { color: 'red' };
  return [
    ...(errors.waits ? [text(fit(`${WAITS_UNAVAILABLE}（SurrealDB）`, limit), { ...red, bold: true })] : []),
    ...(errors.hc ? [text(fit(board.terminalsKnown ? HC_UNAVAILABLE : SESSIONS_UNAVAILABLE, limit), { ...red, bold: true })] : []),
    ...(board.approvalsProblem ? [text(fit(approvalsText(board), limit), { ...red, bold: true })] : []),
    ...(lostText(board) ? [text(fit(lostText(board), limit), red)] : []),
    ...(board.watcher ? [text(fit(board.watcher, limit), red)] : []),
    ...(board.limits?.length > 0 && !limitShown && isRoomy ? [text(fit(limitsText(board, now), limit), red)] : []),
  ];
}

const limitsText = ({ limits = [] }, now) => (limits.length > 0 ? `利用上限: ${limits.map(found => `${clean(limitName(found))} ${limitText(found, now)}`).join('、')}` : '');

export function boardSpec(board, { rows, cols, now = Date.now(), links = false, tab = START.tab, cursors = START.cursors, notice = '', errors = {}, entries = buildEntries(board, now), past }) {
  const limit = Math.max(10, cols - 1);
  const isWide = cols >= WIDE_COLS;
  const isRoomy = rows >= ROOMY_ROWS;
  const { left, right } = isWide ? paneWidths(cols) : { left: limit, right: 0 };
  const targets = indexTargets(board, entries);
  const lists = Object.fromEntries(TABS.map(name => [name, SECTIONS[name](board, entries, { limit: left - 1, now, links })]));
  const sizeOf = list => list.reduce((total, section) => total + section.entries.filter(({ value }) => !value.startsWith('x:')).length, 0);
  const tabs = [
    { label: `作業 ${sizeOf(lists.work)}`, value: 'work' },
    { label: `質問 ${board.waitsKnown ? sizeOf(lists.questions) : '?'}`, value: 'questions' },
    { label: board.dependencies.unknown ? '依存 ?' : `依存 ${board.dependencies.edges.filter(({ from }) => from.type !== 'external').length}`, value: 'dependencies' },
    { label: `ツリー ${sizeOf(lists.tree)}`, value: 'tree' },
  ].map(entry => ({ ...entry, icon: null }));
  const tabsWidth = tabs.reduce((total, { label }) => total + width(label) + 3, 0);
  const limits = limitsText(board, now);
  const limitShown = limits !== '' && tabsWidth + width(limits) + 2 <= limit;

  const { add, box, rows: many, finish } = builder({ selected: '', tab, cursors: { ...START.cursors, ...cursors } });
  const known = board.waitsKnown && board.terminalsKnown && !board.approvalsProblem && !errors.hc;
  const alerts = alertRows(board, { errors, limit, isRoomy, now, limitShown });
  if (board.items.length === 0 && known && !board.outside?.attention) alerts.push(text('止まっているものはない', { dimColor: true }));
  const chrome = 3 + (isRoomy ? 2 : 0);
  const room = rows - 1 - chrome;
  const notices = noticeRows(notice, limit).slice(0, Math.max(1, room - LEAST_LIST_ROWS));
  const free = room - notices.length;
  const shown = [...alerts.slice(0, Math.max(notices.length > 0 ? 0 : 1, Math.min(1, free - LEAST_LIST_ROWS), free - MIN_LIST_ROWS)), ...notices];
  const height = Math.max(LEAST_LIST_ROWS, room - shown.length);

  box('counts', ROW, many('count', countsLine(board, entries, limit)));
  box('bar', ROW, [
    add('tabs', { type: 'Tabs', props: { tabs, value: { $bindState: '/tab' }, color: null }, children: [] }),
    ...(limitShown ? [add('limits', text(`  ${limits}`, { color: 'red' }))] : []),
  ]);
  const panes = TABS.map(name => box(`pane-${name}`, COLUMN, [
    add(`list-${name}`, listElement(lists[name], { cursor: { $bindState: `/cursors/${name}` }, height, spacing: isRoomy ? 1 : 0 })),
  ], { $state: '/tab', eq: name }));
  if (isWide) {
    const drawn = new Map();
    for (const name of TABS) {
      for (const { value } of lists[name].flatMap(section => section.entries)) {
        const target = targets.get(value);
        if (!target) continue;
        const condition = { $and: [{ $state: '/tab', eq: name }, { $state: `/cursors/${name}`, eq: value }] };
        drawn.set(target, [...(drawn.get(target) ?? []), condition]);
      }
    }
    const previews = [...drawn].map(([target, conditions], index) => box(
      `preview${index}`, COLUMN,
      many(`preview${index}-`, previewOf(target, { limit: right - 3, height, now, links, past: past?.address && past.address === target.address ? past : undefined, dependencies: board.dependencies })),
      { $or: conditions },
    ));
    box('body', { ...ROW, height }, [
      box('left', { ...COLUMN, width: left, flexShrink: 0 }, panes),
      box('right', { ...RIGHT_PANE, width: right, height }, previews),
    ]);
  } else box('body', isRoomy ? { ...COLUMN, height } : COLUMN, panes);

  const enter = isWide ? 'Enter: 操作を選ぶ' : 'Enter: 詳細と開き方';
  const [open, turn, quit] = ['o: Rex で表示', '←→: 切り替え', 'Ctrl+C: 終了'];
  const keys = [['↑↓: 選ぶ', enter, open, '←→: 作業 / 質問 / 依存 / ツリー', quit], [enter, open, turn, quit], ['Enter: 詳細', open, turn, quit], [open, turn, quit], ['o: Rex', turn, quit], [turn, quit]]
    .map(parts => parts.join('  ')).find((line, index, all) => width(line) <= limit || index === all.length - 1);
  add('keys', text(fit(keys, limit), { dimColor: true }));
  const gap = id => add(id, text(' '));
  return finish([
    'counts', 'bar', ...many('alert', shown), ...(isRoomy ? [gap('gap-top')] : []), 'body', ...(isRoomy ? [gap('gap-bottom')] : []), 'keys',
  ]);
}

function footer(count, limit, canOpen = false) {
  const keys = `${count > 1 ? '↑↓: 選ぶ  Enter: 決定' : 'Enter: 一覧へ戻る'}  Ctrl+C: 終了`;
  const all = canOpen ? `o: Rex で表示  ${keys}` : keys;
  return text(fit(width(all) <= limit ? all : keys, limit), { dimColor: true });
}

export function resultSpec({ ok = false, title, lines, attach }) {
  const pairs = [...lines, ...(attach ? [['開く', attach]] : [])];
  const { add, rows, finish } = builder({ selected: BACK, cursor: BACK });
  return finish([
    add('title', text(title, { bold: true, wrap: 'wrap', color: ok ? 'green' : 'red' })),
    ...rows('line', pairs.map(([label, value]) => text(`${label}: ${value}`, { wrap: 'wrap' }))),
    add('rows', actionList([], Infinity)),
    add('keys', footer(1, Infinity)),
  ]);
}

export function detailSpec(target, { rows = Infinity, cols, now = Date.now(), links = false, past, board = null, entries = null, tab = START.tab, cursor = '', notice = '' }) {
  const isWide = Boolean(board && entries) && cols >= WIDE_COLS;
  const { left, right } = isWide ? paneWidths(cols) : { left: 0, right: cols };
  const limit = Math.max(10, isWide ? right - 3 : cols - 4);
  const { add, box, rows: many, finish } = builder({ selected: BACK, cursor: BACK });
  const isRoomy = rows >= ROOMY_ROWS;
  const whole = rows - 2 - (isRoomy ? 2 : 0);
  const notices = many('notice', noticeRows(notice, cols - 1).slice(0, Math.max(1, whole - MIN_ACTION_ROWS - 1)));
  const space = Math.max(MIN_ACTION_ROWS + 1, whole - notices.length);
  const options = { limit, now, links, past, dependencies: board?.dependencies };
  const share = Math.max(MIN_ACTION_ROWS, Math.floor(space * ACTION_SHARE));
  const roomBeside = (list, most = share) => space - Math.min(list.length + 1, most);
  const own = actionsFor(target);
  const { whole: complete, first } = layDetail(target, roomBeside(own), options);
  const offered = complete ? own : withLooks(target, own, first);
  const lay = (list, most) => bodyVariants(target, list, roomBeside(list, most), options);
  const shared = lay(offered);
  const roomiest = shared.some(({ isCut, unread }) => isCut || unread.length > 0) ? lay(offered, MIN_ACTION_ROWS) : shared;
  const actions = withReaders(target, offered, new Set(roomiest.flatMap(({ unread }) => unread)));
  const variants = actions.length > offered.length ? lay(actions, MIN_ACTION_ROWS) : roomiest;
  const count = actions.length + 1;
  const tallest = Math.max(...variants.map(({ rows: lines }) => lines.length));
  const height = Math.min(count, space - tallest);
  const body = [
    ...(variants.length === 1 ? many('line', variants[0].rows)
      : [box('about', { ...COLUMN, height: tallest }, variants.map(({ rows: lines, visible }, index) => box(`about${index}`, COLUMN, many(`about${index}-`, lines), visible)))]),
    ...(isRoomy ? [add('gap-actions', text(' '))] : []),
    add('rows', actionList(actions, limit - 2, height < count ? height : null)),
  ];
  const keys = add('keys', footer(count, cols - 1, Boolean(target.address)));
  const gap = isRoomy ? [add('gap-bottom', text(' '))] : [];
  if (!isWide) return finish([...notices, ...body, ...gap, keys]);
  const paneHeight = space + Number(isRoomy);
  return finish([
    ...notices,
    box('body', { ...ROW, height: paneHeight }, [
      box('left', { ...COLUMN, width: left, flexShrink: 0 }, [
        add('list', { type: 'EntryList', props: { sections: SECTIONS[tab](board, entries, { limit: left - 1, now, links }), value: null, cursor, height: paneHeight, spacing: Number(isRoomy), active: false }, children: [] }),
      ]),
      box('right', { ...RIGHT_PANE, width: right, height: paneHeight }, body),
    ]),
    ...gap, keys,
  ]);
}
