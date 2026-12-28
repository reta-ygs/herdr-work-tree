import { GROUPS, awaitedDetail, endedText, isQuestionTarget, reasonOf } from './entries.mjs';
import { attachCommand } from './hc.mjs';
import { hyperlink, plain, seal } from './hyperlinks.mjs';
import { KINDS } from './kinds.mjs';
import { WAITS_UNAVAILABLE, linkedTitle } from './layout.mjs';
import { firstUrl, linkLines } from './links.mjs';
import { MAX_QUESTION_ROWS, askedIn, isUnplanned, restoreHint, waitOrder } from './reply.mjs';
import { NO_DESTINATION } from './resume.mjs';
import { ageOf } from './sections.mjs';
import { clean, fit, splitRows, startTime, width } from './text.mjs';
import { formatLength, formatWhen, formatZone } from './time.mjs';
import { TITLE_SOURCES } from './titles.mjs';

const GROUP_BY_TIER = ['user', 'resumable', 'stopped', 'waiting', 'waiting'];
const MAX_RELATIVES = 3;
const MINOR = 3;
const SPARE = 9;
const HINT = 18;
const MAX_ASKED_ROWS = 40;
const VITAL_ROWS = [12, 8, 6, 5, 4, 3, 2, 1];

export const text = (content, props = {}) => ({ type: 'Text', props: { text: seal(content), wrap: 'truncate', ...props }, children: [] });

function pairRows(label, value, limit, { isWhole, lines }) {
  const first = Math.max(2, limit - width(label) - 2);
  const [head, ...others] = splitRows(isWhole ? value : fit(value, lines < 2 ? first : limit * lines), limit, first);
  return [{ type: 'KeyValue', props: { label, value: seal(head) }, children: [] }, ...others.map(row => text(row))];
}

const drawn = new WeakMap();

function rowsOf(part, most) {
  if (!drawn.has(part)) drawn.set(part, new Map());
  const known = drawn.get(part);
  if (!known.has(most)) known.set(most, part.draw(most));
  return known.get(most);
}

const contentOf = ({ props }) => props.value ?? props.text;

function isShort({ asks }, rows) {
  const whole = asks.draw();
  return rows.length < whole.length || contentOf(rows.at(-1)) !== contentOf(whole.at(-1));
}

function shrink(parts, room) {
  const most = new Map();
  let kept = parts;
  const draw = () => kept.flatMap(part => rowsOf(part, most.get(part) ?? Infinity));
  const byValue = [...parts].sort((a, b) => b.drop - a.drop);
  const shorten = (lines, wanted, isVital = false) => ({ list: byValue.filter(part => !part.isWhole && Boolean(part.isVital) === isVital && wanted(part)), apply: part => most.set(part, lines) });
  const remove = wanted => ({ list: byValue.filter(({ drop }) => drop > 0 && wanted(drop)), apply: part => { kept = kept.filter(other => other !== part); } });
  const steps = [
    shorten(1, ({ drop, isLate }) => drop >= MINOR && !isLate),
    remove(drop => drop >= SPARE),
    shorten(2, () => true),
    remove(drop => drop >= MINOR),
    shorten(1, () => true),
    remove(() => true),
    ...VITAL_ROWS.map(lines => shorten(lines, () => true, true)),
  ];
  const isClipped = () => kept.some(part => part.isVital && rowsOf(part, most.get(part) ?? Infinity).length < rowsOf(part, Infinity).length);
  const unread = () => parts.filter(part => part.asks && (!kept.includes(part) || isShort(part, rowsOf(part, most.get(part) ?? Infinity)))).map(({ asks }) => asks.id);
  const end = isReduced => ({ rows: draw(), kept, isReduced, isClipped: isClipped(), unread: unread() });
  for (const [index, { list, apply }] of steps.entries()) {
    for (const part of list) {
      if (draw().length <= room) return end(index > 1);
      apply(part);
    }
  }
  return end(true);
}

export function fitRows(parts, room) {
  const lost = ({ kept }) => parts.filter(part => part.drop < HINT && !kept.includes(part)).length;
  const whole = shrink(parts, room);
  if (whole.rows.length <= room && lost(whole) === 0) return whole;
  const cut = shrink(parts, Math.max(1, room - 1));
  const count = lost(cut);
  const rows = cut.rows.slice(0, Math.max(1, room - 1));
  const isSliced = rows.length < cut.rows.length;
  const unread = isSliced ? parts.filter(({ asks }) => asks).map(({ asks }) => asks.id) : cut.unread;
  const isCut = isSliced || parts.some(part => part.drop < MINOR && !cut.kept.includes(part));
  return { ...cut, isCut, unread, rows: room > 1 ? [...rows, text(count > 0 ? `… ほか ${count}項目` : '…', { dimColor: true })] : rows };
}

function describePast({ status = 'loading', wait } = {}) {
  if (status !== 'ready') return { last: status === 'failed' ? '確認できない' : '確認中' };
  if (!wait) return { last: 'なし（登録された待ちがない）' };
  const result = wait.state === 'cancelled' ? '取り消した' : [clean(wait.ext?.outcome) || '終わった', clean(wait.ext?.note)].filter(Boolean).join(' ');
  const kind = Object.hasOwn(KINDS, wait.ext?.kind ?? '') ? `${KINDS[wait.ext.kind].label} ` : '';
  return { last: `${kind}${clean(wait.title)} → ${result}`, next: clean(wait.then?.instruction) };
}

const TODO = {
  approval: () => 'セッションを開いて、許可するか断る',
  question: () => 'セッションを開いて答える',
  requested: ({ approvals }, { approval }) => (approvals.length > 1 ? `${approval.name} の承認: ${approval.action}` : approval.action),
  starting: () => 'セッションを開いて、フォルダーの信頼などの確認に答える',
  error: () => 'セッションを開いて原因を確かめる',
  limited: ({ slug }) => `解除を待つか、別のエージェントに替える（hct swap ${slug ?? '<slug>'} <エージェント>）`,
  lifted: () => '続きを頼む',
  result: ({ slug }) => `結果を読む（hct result ${slug}）`,
  unusable: ({ slug }) => `理由を調べる（hct why ${slug}）`,
  empty: ({ slug }) => `理由と作り直し方を調べる（hct why ${slug}）`,
  stopped: ({ closing }) => (closing?.isCandidate ? '閉じてよいか確かめて、「閉じる」を選ぶ' : '続きを頼むか、待ちを登録させるか、閉じるかを決める'),
};
const UNDELIVERED = { unknown: '届いたか不明', unsent: '未送信', pending: '未送信' };
const MESSAGES = { approval: '求められている許可', question: '質問', error: 'エラー' };

const named = ({ name, plainTitle, title = plainTitle }) => (title && title !== name ? `${title}（${name}）` : name);
const several = list => `${list.slice(0, MAX_RELATIVES).join('、')}${list.length > MAX_RELATIVES ? `、ほか ${list.length - MAX_RELATIVES}件` : ''}`;

export function detailParts(target, { limit, now = Date.now(), links = false, past, dependencies = null, isPreview = false, focus = null, choice = null }) {
  const items = target.items ?? [target];
  const { node, gone, unknown, ended } = target;
  const isAsking = isQuestionTarget(target);
  const isAnswering = isAsking || choice !== null;
  const mark = links ? hyperlink : plain;
  const waits = gone ? [] : items.filter(({ wait }) => wait);
  const states = gone ? [] : items.filter(({ wait, category }) => !wait && category);
  const unplanned = !gone && waits.length === 0 && isUnplanned(node);

  const line = (label, value, drop, isWhole = false, lines = 2) => (value ? [{ drop, isWhole, draw: most => pairRows(label, value, limit, { isWhole, lines: Math.min(lines, most) }) }] : []);
  const note = (content, props, drop) => ({ drop, isWhole: true, draw: () => splitRows(content, limit).map(row => text(row, props)) });
  const hint = (content, drop) => ({ drop, isWhole: true, draw: () => [text(fit(content, limit), { dimColor: true })] });
  const blank = { drop: 30, isWhole: true, draw: () => [text(' ')] };
  const page = url => (url ? mark(url, url) : '');
  const askedLine = (label, value, { isVital = isAsking, id = null } = {}) => ({
    drop: 0, isWhole: false, isVital,
    asks: id && { id, draw: () => pairRows(label, value, limit, { isWhole: true }) },
    draw: most => pairRows(label, value, limit, { isWhole: false, lines: Math.min(MAX_ASKED_ROWS, isVital ? most : 2 * most) }),
  });
  const question = wait => {
    const asked = askedIn(wait);
    if (!asked) return [];
    if (wait.question) return [askedLine(asked.label, asked.value, { id: wait.id })];
    const value = asked.value === wait.ref ? mark(wait.ref, wait.link ?? wait.url) : asked.value;
    return [{ drop: 0, isWhole: false, draw: most => pairRows(asked.label, value, limit, { isWhole: false, lines: Math.min(MAX_QUESTION_ROWS, 2 * most) }) }];
  };

  const heading = target.title ?? node?.title ?? waits.find(({ wait }) => wait.isTitled)?.wait.title ?? (waits.length > 0 ? target.name : target.text ?? target.name);
  const group = target.group ?? GROUP_BY_TIER[target.tier];
  const { name: groupName, icon, color } = GROUPS[group] ?? {};
  const age = ageOf({ due: target.due, since: target.since }, now);
  const status = unknown ? `${WAITS_UNAVAILABLE}。いまは答えられない` : gone ? (ended ? `この${ended.question ? '質問' : '確認'}は、ほかで答えられたか閉じられた` : target.label) : [
    groupName ? `${icon} ${groupName}` : target.label,
    group === 'closable' ? '' : node?.reason && node.reason !== groupName ? node.reason : items[0]?.label !== groupName ? items[0]?.label : '',
    age,
  ].filter(Boolean).join('  ');

  const stopped = new Date(node?.since ?? NaN).getTime();
  const { last, next } = unplanned && !(isPreview && !past) ? describePast(past) : {};
  const stateBlocks = states.flatMap(item => [
    ...line(MESSAGES[item.category] ?? '', MESSAGES[item.category] ? clean(item.text) : '', 0, false, 8),
    ...(MESSAGES[item.category] || item.category === 'stopped' || item.category === 'requested' ? [] : [note(reasonOf(item, now), {}, 1)]),
    ...(item.category === 'stopped' && node.ended && !node.closing?.isCandidate ? line('PR', `${node.ended}。残りの作業がないか確かめる`, 7) : []),
    ...line('次にすること', TODO[item.category]?.(node, item), 1),
  ]);

  const closing = gone || unknown || isAsking ? null : node?.closing;
  const isIdle = waits.length === 0 && group !== 'waiting';
  const itemsText = list => list.map(({ text: value }) => value).join('、');
  const closingLines = !closing || (isPreview && !isIdle && !closing.isCandidate) ? [] : closing.isCandidate ? [
    ...line('閉じてよい理由', closing.basis, 1),
    ...(closing.notices?.length > 0
      ? [...line('この席の未処理作業', 'なし', 1), ...line('共有フォルダーの注意', `${itemsText(closing.notices)}。閉じてもフォルダーと変更は消さない`, 1, false, 4)]
      : line('残っているもの', 'なし', 1)),
  ] : [
    ...line('閉じる前に残っているもの', itemsText(closing.remaining), isIdle ? 2.4 : 10, false, 4),
    ...line('閉じる前に確認できないもの', itemsText(closing.unconfirmed), isIdle ? 2.5 : 11, false, 4),
  ];
  const order = waitOrder(target);
  const headOf = wait => {
    const isResumable = wait.category === 'resumable';
    const number = order.length > 1 ? ` ${order.indexOf(wait.id) + 1}/${order.length}` : '';
    const stale = wait.stale ? '（3日以上待っている）' : '';
    if (wait.question && wait.category === 'human') return [`質問${number}`, `${linkedTitle(wait, mark)}${stale}`];
    if (wait.category === 'human') return [`確認してほしいこと${number}`, `${linkedTitle(wait, mark)}${stale}`];
    if (isResumable) return [`終わったこと${number}`, `${wait.isTitled ? `${linkedTitle(wait, mark)}: ` : ''}${endedText(wait)}`];
    if (wait.kind !== 'time') return [`待っているもの${number}`, `${wait.category === 'watch' ? wait.title : awaitedDetail(wait)}${stale}`];
    const due = new Date(wait.due ?? NaN).getTime();
    const left = due > now ? `あと ${formatLength(due - now)}` : '時刻を過ぎた';
    return [`予定${number}`, Number.isFinite(due) ? `${formatWhen(due)}（${formatZone(due)}、${left}）` : '時刻が分からない'];
  };
  const deliveryLabel = wait => (wait.reply || wait.question ? '回答の送信' : '自動再開');
  const isUndelivered = ({ resume }) => Boolean(resume?.notice) && Object.hasOwn(UNDELIVERED, resume.state);
  const undeliveredText = (state, why) => `${UNDELIVERED[state]}${why ? `（${why}）` : ''}`;
  const noticeOf = wait => (focus !== null && isUndelivered(wait) ? undeliveredText(wait.resume.state, wait.resume.reason) : wait.resume.notice);
  const optionLines = ({ id, options }) => {
    if (choice?.id === id) return [askedLine(`選択肢 ${choice.place + 1}/${options.length}`, options[choice.place], { isVital: true })];
    return line('選択肢', options.map((option, place) => `${place + 1}. ${option}`).join('  '), isPreview ? 0 : 3.5, false, MAX_ASKED_ROWS).map(part => ({ ...part, isLate: true }));
  };
  const deliveryPlan = ({ question, away, target: to }) => {
    if (!question) return '終わったら指示を送る';
    if (away === 'unpinned') return `${NO_DESTINATION}ため、答えは記録だけになり、どのセッションにも届かない`;
    if (away === 'lost') return `答えは記録しておく。${restoreHint(to.replace(/^session:/, ''))}`;
    return away === 'ended' ? '質問したセッションは終了しているため、答えは記録だけになり、届かない' : '答えると、セッションが待機中のときに届く';
  };
  const waitBlock = (item, index) => {
    const { wait, name } = item;
    const isResumable = wait.category === 'resumable';
    const isHuman = wait.category === 'human';
    const isTime = wait.kind === 'time';
    const due = new Date(wait.due ?? NaN).getTime();
    const blockers = wait.blockers ?? [];
    const isCancelOnly = ['watch', 'planned'].includes(wait.category);
    const isFocused = focus !== null;
    return [
      ...(index > 0 ? [blank] : []),
      ...(isHuman && (wait.question || isAsking) ? [askedLine(...headOf(wait), { id: wait.question && !askedIn(wait) ? wait.id : null })] : line(...headOf(wait), 0)),
      ...question(wait),
      ...(isHuman ? optionLines(wait) : []),
      ...(isTime && isResumable ? line('予定', Number.isFinite(due) ? `${formatWhen(due)}（${formatZone(due)}）` : '時刻が分からない', 0) : []),
      ...line('結果', [isResumable && !wait.kind ? wait.outcome : '', wait.note].filter(Boolean).join(' '), 0),
      ...(isHuman && !unknown && wait.kind === 'review' ? line('次にすること', '承認するか、変更を依頼する', 9) : []),
      ...(isHuman && !unknown && wait.question ? line('次にすること', wait.options.length > 0 ? '選択肢を選ぶか、文章で答える' : '文章で答える', 9) : []),
      ...line(isResumable ? '次にすること' : wait.question ? '答えた後' : '終わったら', wait.instruction, isResumable ? 0 : 1.6, false, 4),
      ...(isTime && isResumable ? [note('先に現在の状況を確認する。マージ・リリースなどの許可ではない', { color: 'red' }, 1)] : []),
      ...line('注意', wait.holder, 5),
      ...line(deliveryLabel(wait), wait.resume && (noticeOf(wait) || (isResumable || unknown ? '' : deliveryPlan(wait))), isAnswering ? 2.6 : 0, wait.resume?.state === 'unknown'),
      ...line('相手', several(blockers.map(named)), 6),
      ...(isTime || wait.question || wait.ref.startsWith('review:') || askedIn(wait) ? [] : line('対象', mark(wait.ref, wait.link ?? wait.url), 13)),
      ...(isPreview && links && !wait.url ? [] : line('URL', page(wait.url || wait.link), isHuman ? 1.5 : 4)),
      ...line('自動確認', wait.check && (wait.check.notice || (wait.check.checked ? '終わっていない' : 'まだ確認していない')), 14),
      ...(node || !name ? [] : line('ノード', `${name}（${wait.owner ? '別の所有者の待ち' : wait.away === 'unpinned' ? '宛先のセッションが決まっていない' : '動作中のセッションなし'}）`, isAnswering ? 1.7 : 0)),
      ...(isCancelOnly || wait.owner ? [] : line(isResumable ? '完了にする' : wait.question ? '送らずに閉じる' : '解消する', `hct ${wait.question && !isResumable ? 'answered' : 'ok'} ${wait.short}${isResumable ? ' --done' : ''}`, isFocused ? 0.9 : 8, true)),
      ...(wait.owner ? [] : line('取り消す', `hct cancel ${wait.short}`, !isCancelOnly || waits.length < 2 ? 12 : isFocused ? 0.9 : 8, true)),
    ];
  };

  const focused = focus === null ? waits : waits.filter(({ wait }) => wait.id === focus);
  const collapsed = waits.filter(item => !focused.includes(item)).map(({ wait }) => wait);
  const rest = collapsed.map(headOf);
  const others = rest.length > 0 ? [{
    drop: 2.5, isWhole: false,
    draw: most => (most === Infinity || rest.length === 1 ? rest : [[`ほか ${rest.length}件`, rest.map(([, value]) => value).join('、')]]).flatMap(([label, value]) => pairRows(label, value, limit, { isWhole: false, lines: 1 })),
  }] : [];

  const deliveries = [...Map.groupBy(collapsed.filter(isUndelivered), wait => `${deliveryLabel(wait)} ${UNDELIVERED[wait.resume.state]}`).values()].flatMap(group => {
    const numberOf = ({ id }) => order.indexOf(id) + 1;
    const reasons = [...Map.groupBy(group, ({ resume }) => resume.reason ?? '')].filter(([reason]) => reason);
    const isShared = reasons.length === 1 && reasons[0][1].length === group.length;
    const why = reasons.map(([reason, list]) => (isShared ? reason : `${list.map(numberOf).join('・')}: ${reason}`)).join('、');
    return line(`${deliveryLabel(group[0])} ${group.map(numberOf).join('・')}/${order.length}`, undeliveredText(group[0].resume.state, why), 0, true);
  });

  const related = node ? linkLines(node, mark) : [];
  const link = node ? firstUrl(node) : '';
  const url = waits.some(({ wait }) => [wait.url, wait.link].includes(link)) || node?.links.url.some(entry => entry.url === link) || (isPreview && links) ? '' : link;
  const children = node?.children ?? [];
  const holds = target.holds ?? [];
  const waiting = dependencies && node ? [...new Map(dependencies.edges.filter(({ from }) => from.node?.address === node.address).map(({ to }) => [to.key, to.node ?? to])).values()].filter(party => !holds.includes(party)) : [];
  const relations = [
    ...related.flatMap(({ kind, label, value }) => line(label, value, kind === 'pr' ? 3 : 7)),
    ...line('止めている作業', several(holds.map(named)), 5),
    ...line('この作業を待つ', several(waiting.map(named)), 6),
    ...line('親', node?.parent && named(node.parent), 15),
    ...children.slice(0, MAX_RELATIVES).flatMap(child => line('子', `${named(child)}  ${child.reason}`, 14)),
    ...(children.length > MAX_RELATIVES ? line('子', `ほか ${children.length - MAX_RELATIVES}件`, 14) : []),
  ];
  const session = target.address && !gone ? [
    ...line('セッション', `${target.name}（${target.address}）${[node?.agent, node?.place].filter(Boolean).map(part => `  ${part}`).join('')}`, isAnswering ? 1.8 : 0),
    ...line('理由と操作', node?.seat ? `hct why ${node.slug}` : '', 16),
    ...line('開く', attachCommand(target.address), 2, true),
    ...(isPreview ? [] : [
      hint('o で開くか、別のペインで実行する', 20),
      hint('離れるときは Ctrl+\\ かペインを閉じる（セッションは動き続ける）', 21),
    ]),
    ...(node?.status === 'blocked' && !isPreview ? [note('許可か質問への回答を待っているため、ここからは送れない。開いて答える', {}, 1)] : []),
  ] : [];
  const source = target.titleSource ?? node?.titleSource;
  const between = list => (list.length > 0 ? [blank, ...list] : []);
  return [
    { drop: 0, isWhole: false, draw: most => splitRows(fit(heading, limit * Math.min(2, most)), limit).map(row => text(row, { bold: true })) },
    { drop: unknown || gone ? 0 : 1, isWhole: true, draw: () => [text(fit(status, limit), unknown ? { color: 'red' } : color && !gone ? { color } : {})] },
    ...between([
      ...(gone && ended ? [askedLine(ended.question ? '質問' : '確認', ended.question || ended.title)] : []),
      ...closingLines,
      ...(unplanned && !closing?.isCandidate ? [hint('再開のきっかけが登録されていない', 18)] : []),
      ...stateBlocks,
      ...(items.length === 0 && node?.message ? line('いましていること', node.message, 2) : []),
      ...(waits.length > 0 && states.length > 0 ? [blank] : []),
      ...focused.flatMap(waitBlock),
      ...others,
      ...deliveries,
      ...(unplanned ? [
        ...line('止まってから', Number.isFinite(stopped) ? `${formatLength(Math.max(0, now - stopped))}（${startTime(stopped, now)}）` : '', 1),
        ...line('前回の待ち', last, 4),
        ...line('その次の手順', next, 5),
      ] : []),
      ...(items.length === 1 && !node && !waits.length ? [
        ...line('対象', target.ref && mark(target.ref, target.link ?? target.url), 7),
        ...line('待っている', target.waiting?.join('、'), 3),
        ...line('URL', page(target.url || target.link), 4),
      ] : []),
    ]),
    ...between(relations),
    ...between([
      ...session,
      ...line('URL', page(url), 9),
      ...(source && !gone ? line('題名の出所', TITLE_SOURCES[source], 22) : []),
    ]),
  ];
}
