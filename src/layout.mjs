import { chainLines, slugInRef } from './dependencies.mjs';
import { shortRef } from './entries.mjs';
import { KINDS } from './kinds.mjs';
import { hyperlink, markReference, plain, seal } from './hyperlinks.mjs';
import { limitName, limitText } from './limits.mjs';
import { compactLinks, describeLinks } from './links.mjs';
import { clean, fit, pad, startTime, unlinked, width } from './text.mjs';
import { formatDue } from './time.mjs';

const NAME_WIDTH = 22;
const MIN_NAME_WIDTH = 10;
const MIN_TEXT_WIDTH = 12;
const GAP = '  ';
const MIN_RESOURCE_WIDTH = 8;
const ARROW = ' → ';

export const WAITS_UNAVAILABLE = '待ち情報を取得できない';
export const HC_UNAVAILABLE = 'hc に接続できない（最後に取得した状態を表示）';
export const SESSIONS_UNAVAILABLE = 'hc に接続できない（セッション情報を取得できない）';

const UNKNOWN_DEPENDENCIES = { waits: WAITS_UNAVAILABLE, sessions: 'セッション情報を取得できない' };

export function lostText({ lost = [] }) {
  const count = lost.filter(({ starting }) => !starting).length;
  return count > 0 ? `動いていない席・失われたセッション ${count}件: hct up --no-attach で確認する` : '';
}

export const approvalsText = ({ approvalsProblem }) => (approvalsProblem ? `承認待ちを確認できない: ${approvalsProblem}` : '');

export function headline({ summary, waitsKnown, terminalsKnown, approvalsProblem, limits = [] }, now = Date.now()) {
  const waits = value => (waitsKnown ? value : '?');
  const either = value => {
    if (waitsKnown && terminalsKnown) return value;
    return waitsKnown || terminalsKnown ? `${value}+?` : '?';
  };
  return [
    `あなたの番 ${either(summary.user)}${approvalsProblem && waitsKnown && terminalsKnown ? '+?' : ''}`,
    `再開できる ${waits(summary.resumable)}`,
    `停止 ${terminalsKnown ? either(summary.stopped) : '?'}`,
    `他者待ち ${waits(summary.others)}`,
    ...(waitsKnown && summary.planned > 0 ? [`予定 ${summary.planned}`] : []),
    ...(waitsKnown && summary.asking > 0 ? [`作業中からの質問 ${summary.asking}`] : []),
    ...(summary.closable > 0 ? [`閉じてよさそう ${summary.closable}`] : []),
    `稼働 ${terminalsKnown ? `${summary.working}/${summary.agents}` : '?'}`,
    ...limits.map(limit => `上限 ${clean(limitName(limit))} ${limitText(limit, now)}`),
  ].join(' ・ ');
}

export function linkedTitle({ title, ref, link, url }, mark) {
  return link ? markReference(title, ref, link, mark) : mark(title, url);
}

const joined = parts => parts.filter(Boolean).join(GAP);
const taken = parts => parts.filter(Boolean).reduce((total, part) => total + width(part) + GAP.length, 0);

function linkedText({ text, wait }, mark) {
  if (!wait || wait.category === 'resumable' || !wait.title || !text.endsWith(wait.title)) return text;
  return text.slice(0, text.length - wait.title.length) + linkedTitle(wait, mark);
}

function tightRow(item, id, cols, mark) {
  const { when } = item.wait;
  const label = `${item.label} ${when}`;
  const roomBeside = shown => cols - taken([shown]) - width(label) - GAP.length;
  const kept = roomBeside(id) >= Math.min(MIN_NAME_WIDTH, width(item.name)) ? id : '';
  const lead = joined([label, fit(item.name, Math.min(NAME_WIDTH, roomBeside(kept)))]);
  const text = item.text.slice(when.length).trimStart();
  const space = cols - taken([lead, kept]);
  const body = space >= Math.min(MIN_TEXT_WIDTH, width(text)) ? fit(linkedText({ ...item, text }, mark), space) : '';
  return fit(joined([lead, body, kept]), cols);
}

export function itemRows(items, { cols, now, mark = plain }) {
  const columns = items.map(item => ({
    time: startTime(item.since, now),
    held: item.held > 1 ? `${item.held}件を停止中` : '',
    id: item.wait ? `[${item.wait.short}]` : '',
  }));
  const labelWidth = Math.max(0, ...items.map(item => width(item.label)));
  const spare = Math.min(...columns.map(({ time, id }) => cols - taken([time, id]) - labelWidth - GAP.length * 2 - MIN_TEXT_WIDTH));
  const nameWidth = Math.min(
    Math.max(MIN_NAME_WIDTH, Math.min(NAME_WIDTH, spare)),
    Math.max(0, ...items.map(item => width(item.name))),
  );
  return items.map((item, index) => {
    const { time, held, id } = columns[index];
    const lead = joined([pad(item.label, labelWidth), pad(item.name, nameWidth)]);
    const space = cols - width(lead) - GAP.length - taken([id]);
    if (item.wait?.when && !fit(item.text, space).startsWith(item.wait.when)) return { value: item.key, label: tightRow(item, id, cols, mark) };
    const wanted = Math.min(MIN_TEXT_WIDTH, width(item.text));
    const links = item.node ? compactLinks(item.node, undefined, mark) : [];
    const whole = links.findLastIndex((_, last) => space - taken([...links.slice(0, last + 1), time, held]) >= width(item.text));
    const extras = whole >= 0
      ? [...links.slice(0, whole + 1), time, held]
      : [[time, held], [time], []].find(parts => space - taken(parts) >= wanted) ?? [];
    const head = joined([lead, fit(linkedText(item, mark), space - taken(extras)), ...extras]);
    const label = id ? joined([fit(head, cols - taken([id])), id]) : head;
    return { value: item.key, label: fit(label, cols) };
  });
}

function nodeText(node, limit, mark) {
  const parts = [node.name, node.agent, node.reason];
  if (!node.managed) parts.push('未管理');
  if (node.note) parts.push(`（${node.note}）`);
  let text = parts.filter(Boolean).join(GAP);
  for (const link of compactLinks(node, undefined, mark)) {
    if (width(text) + GAP.length + width(link) > limit) break;
    text += GAP + link;
  }
  return text;
}

function externalName({ ref, actor, owner, unverified, self, wait }, { mark = plain, urlOf = () => null, now } = {}) {
  const linked = (text, url = urlOf(ref)) => mark(text, url);
  const slug = slugInRef(ref);
  if (slug) return `作業 ${owner ? `${owner}/` : ''}${slug}${owner ? '' : '（セッションなし）'}`;
  const holder = unverified ? '（担当は未確認）' : '';
  const [, scheme, rest] = /^(pr|issue|release|run|commit|branch):(.+)$/.exec(ref) ?? [];
  if (scheme === 'issue') return `作業 ${linked(rest)}${holder || (self ? '' : '（担当なし）')}`;
  if (scheme === 'pr') return `${actor === 'human' ? KINDS.review.label : 'PR'} ${linked(shortRef(ref))}${holder}`;
  if (scheme) return `${scheme === 'release' ? 'リリース' : 'CI'} ${linked(shortRef(ref))}`;
  if (!wait.kind) return ref || wait.title;
  if (wait.kind === 'time') return `${wait.recurring ? '定期' : KINDS.time.label} ${wait.due ? formatDue(new Date(wait.due).getTime(), now) : '時刻不明'}${wait.schedule ? `（${wait.schedule}）` : ''}`;
  return `${KINDS[wait.kind].label} ${linked(wait.title === ref ? shortRef(ref) : wait.title, wait.url)}`;
}

export const partyName = (party, options) => (party.type === 'external' ? externalName(party, options) : party.name);

export function edgeText({ from, wait, via, ref }, { mark, urlOf }) {
  const linked = () => mark(shortRef(ref), urlOf(ref));
  const label = wait.kind ? KINDS[wait.kind].label : wait.title;
  if (from.type === 'external') return label;
  if (via === 'slug') return '作業の完了';
  if (via === 'issue') return `${linked()} の完了`;
  return wait.kind && ref ? `${label} ${linked()}` : label;
}

function append(text, extras, cols) {
  let result = text;
  for (const extra of extras.filter(Boolean)) {
    if (width(result) + GAP.length + width(extra) <= cols) result += GAP + extra;
  }
  return result;
}

function dependencyLabel(line, cols, options) {
  const { party } = line;
  if (line.type === 'cycle') return fit(`互いに待っている: ${line.members.map(member => partyName(member)).join('・')}`, cols);
  const absent = party.type !== 'wait' ? '' : party.owner ? '別の所有者' : 'セッションなし';
  const context = party.node ? ['issue', 'project'].flatMap(kind => compactLinks(party.node, [kind], options.mark)) : [absent];
  if (line.type === 'root') {
    const count = `${line.count}件が待つ${line.hidden > 0 ? `（${line.hidden}件は非表示）` : ''}`;
    const limit = cols - GAP.length - width(count);
    const name = fit(partyName(party, options), party.type === 'external' ? limit : Math.min(limit, NAME_WIDTH));
    return append(name + GAP + count, [...context, party.node?.reason], cols);
  }
  const deepest = Math.max(4, Math.floor(cols / 3));
  const lead = line.lead.length > deepest ? `…${line.lead.slice(line.lead.length - deepest + 1)}` : line.lead;
  const space = cols - width(lead) - ARROW.length;
  const wanted = Math.min(NAME_WIDTH, width(party.name));
  const what = fit(edgeText(line.edge, options), Math.max(MIN_RESOURCE_WIDTH, space - wanted));
  const name = fit(party.name, Math.min(NAME_WIDTH, space - width(what)));
  return append(lead + what + ARROW + name, [line.again ? '（既出）' : '', ...context], cols);
}

export const unknownDependencies = ({ unknown }) => `依存 不明（${UNKNOWN_DEPENDENCIES[unknown]}）`;

export function dependencyRows({ dependencies, urlOf }, { cols, now, mark = plain }) {
  if (dependencies.unknown) {
    return [{ value: 'x:dependencies', label: fit(`── ${unknownDependencies(dependencies)} ──`, cols) }];
  }
  const lines = chainLines(dependencies);
  if (lines.length === 0) return [];
  return [
    { value: 'x:dependencies', label: '── 依存 ──' },
    ...lines.map(line => ({ value: line.key, label: dependencyLabel(line, cols, { mark, urlOf, now }) })),
  ];
}

export function treeLines(roots) {
  const lines = [];
  const walk = (nodes, indent, isTop) => nodes.forEach((node, index) => {
    const isLast = index === nodes.length - 1;
    lines.push({ node, lead: isTop ? '' : `${indent}${isLast ? '└ ' : '├ '}` });
    walk(node.children, isTop ? '' : `${indent}${isLast ? '  ' : '│ '}`, false);
  });
  walk(roots, '', true);
  return lines;
}

export function treeRows(roots, { cols, mark = plain }) {
  return treeLines(roots).map(({ node, lead }) => ({ value: `n:${node.address}`, label: fit(lead + nodeText(node, cols - width(lead), mark), cols) }));
}

export const TOGGLE_UNMANAGED = 'x:unmanaged';

export function unmanagedText({ count, attention, hidden, closable = 0 }) {
  const notes = [attention > 0 ? `承認待ちなど ${attention}件` : '', closable > 0 ? `閉じてよさそう ${closable}件` : ''].filter(Boolean).join('、');
  return hidden
    ? `未管理 ${count}件を表示${notes ? `（${notes}）` : ''}`
    : `未管理 ${count}件を隠す`;
}

export const markFor = links => (links ? hyperlink : plain);

export function plainText(board, { cols, now = Date.now(), errors, links: isLinked = false }) {
  const mark = markFor(isLinked);
  const lines = [headline(board, now)];
  if (lostText(board)) lines.push(lostText(board));
  const filtered = Boolean(board.unchecked);
  if (board.unchecked?.length > 0) {
    lines.push(`PR を確認できず、該当するか分からないセッションが ${board.unchecked.length} 件ある: ${board.unchecked.join(', ')}`);
  }
  if (errors.waits) lines.push(`${WAITS_UNAVAILABLE}: ${clean(errors.waits)}`);
  if (board.approvalsProblem) lines.push(approvalsText(board));
  if (board.watcher) lines.push(board.watcher);
  const rows = itemRows(board.items, { cols, now, mark });
  board.items.forEach((item, index) => {
    lines.push(`  ${rows[index].label}`);
    if (item.node && item.node.titleSource !== 'name') lines.push(`      ${fit(item.node.title, cols - 6)}`);
    const links = item.node ? describeLinks(item.node, mark) : '';
    if (links) lines.push(`      ${links}`);
    if (item.wait?.url) lines.push(`      ${mark(item.wait.url, item.wait.url)}`);
    if (item.wait && !unlinked(rows[index].label).includes(`[${item.wait.short}]`)) lines.push(`      [${item.wait.short}]`);
    if (item.wait?.category === 'human' && item.wait.options.length > 0) lines.push(`      選択肢: ${item.wait.options.join(' ／ ')}`);
    if (item.wait?.category === 'human') lines.push(`      hct ${item.wait.kind === 'question' ? 'answered' : 'ok'} ${item.wait.short}`);
  });
  if (filtered && board.roots.length === 0) lines.push('  該当するセッションはない');
  else if (board.items.length === 0 && board.waitsKnown && !board.approvalsProblem) lines.push('  止まっているものはない');
  for (const row of dependencyRows(board, { cols, now, mark })) lines.push(row.value === 'x:dependencies' ? row.label : `  ${row.label}`);
  lines.push('── ツリー ──', ...treeRows(board.roots, { cols, mark }).map(row => `  ${row.label}`));
  return `${lines.map(seal).join('\n')}\n`;
}
