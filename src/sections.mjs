import { chainLines } from './dependencies.mjs';
import { GROUPS, QUESTION_KEY, absentEntry, buildEntries, isQuestionTarget, nodeEntry, questionGroups } from './entries.mjs';
import { seal } from './hyperlinks.mjs';
import { TOGGLE_UNMANAGED, WAITS_UNAVAILABLE, edgeText, markFor, partyName, treeLines, unknownDependencies, unmanagedText } from './layout.mjs';
import { waitOrder } from './reply.mjs';
import { fit, splitRows, width } from './text.mjs';
import { fitTitle, showsName } from './titles.mjs';

const MINUTE = 60_000;
const GAP = '  ';
const DOT = ' · ';
const MIN_REASON = 34;
const MIN_TITLE = 12;
const MIN_NAME = 16;
const MIN_ABSENT_NAME = 6;
const MAX_ASKED_ROWS = 3;

function amount(milliseconds) {
  const minutes = Math.floor(milliseconds / MINUTE);
  if (minutes < 60) return `${Math.max(1, minutes)}分`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}時間`;
  return `${Math.floor(minutes / 1440)}日`;
}

export function ageOf({ due, since }, now) {
  if (due !== null && due !== undefined) return due > now ? `あと${amount(due - now)}` : '時刻を過ぎた';
  if (since === null || since === undefined) return '';
  return now - since < MINUTE ? 'たった今' : `${amount(now - since)}前`;
}

const span = (text, props = {}) => ({ text: seal(text), ...props });
const dim = text => span(text, { dimColor: true });
const size = spans => spans.reduce((total, { text }) => total + width(text), 0);
const spread = (left, right, limit) => (size(right) === 0 ? left : [...left, span(' '.repeat(Math.max(1, limit - size(left) - size(right)))), ...right]);

export const iconOf = group => span(`${GROUPS[group].icon} `, { color: GROUPS[group].color ?? null, bold: true });

function context({ node, name, title, absent }, room) {
  const place = node?.place && ![node.slug, name].includes(node.place) ? node.place : '';
  const lead = absent ? `${absent}${DOT}` : '';
  const parts = [showsName(title, name) ? '' : name, node?.agent, place].filter(Boolean);
  while (parts.length > 1 && width(lead + parts.join(DOT)) > room) parts.pop();
  return parts.length > 0 ? lead + fit(parts.join(DOT), Math.max(absent ? MIN_ABSENT_NAME : MIN_NAME, room - width(lead))) : absent;
}

export function entryLines(entry, limit, now) {
  const age = ageOf(entry, now);
  const right = [entry.holds.length > 0 ? `ほか${entry.holds.length}件を止めている` : '', age].filter(Boolean);
  while (right.length > 1 && limit - 2 - width(right.join(GAP)) < Math.min(width(entry.title) + 2, 40)) right.shift();
  const aside = right.length > 0 ? [dim(right.join(GAP))] : [];
  const title = fitTitle(entry.title, entry.name, limit - 2 - (aside.length > 0 ? size(aside) + 2 : 0));
  const more = entry.more > 0 ? `（ほか ${entry.more}件）` : '';
  const problem = entry.problem ? `${entry.problem}  ` : '';
  const wanted = Math.min(MIN_REASON, width(problem) + width(entry.reason) + width(more));
  const place = fit(context(entry, limit - 2 - GAP.length - wanted), limit - 2 - GAP.length - width(more));
  const room = limit - 2 - (place ? width(place) + GAP.length : 0);
  const free = room - width(more);
  const trouble = fit(problem, free);
  const reason = trouble === problem ? fit(entry.reason, free - width(trouble)) : '';
  return [
    spread([iconOf(entry.group), span(title, { bold: true })], aside, limit),
    [
      dim(`  ${place}${place ? GAP : ''}`),
      ...(trouble ? [span(trouble, { color: 'red' })] : []),
      dim(`${reason}${more}`),
    ],
  ];
}

const toggleSection = outside => (outside?.count
  ? [{ title: null, entries: [{ value: TOGGLE_UNMANAGED, lines: [[dim(unmanagedText(outside))]] }] }] : []);

export function workSections(board, entries, { limit, now }) {
  return [
    ...Object.entries(GROUPS).flatMap(([group, { name, color }]) => {
      const mine = entries.filter(entry => entry.group === group);
      if (mine.length === 0) return [];
      return [{
        title: [span(`${name} ${mine.length}`, { color: color ?? null, bold: true })],
        entries: mine.map(entry => ({ value: entry.key, lines: entryLines(entry, limit - 2, now) })),
      }];
    }),
    ...toggleSection(board.outside),
  ];
}

function questionLines(entry, limit, now) {
  const [{ wait }] = entry.items;
  const rows = splitRows(wait.question || `確認: ${wait.title}`, limit - 2);
  const shown = rows.length > MAX_ASKED_ROWS ? [...rows.slice(0, MAX_ASKED_ROWS - 1), fit(`${rows[MAX_ASKED_ROWS - 1]}…`, limit - 2)] : rows;
  const aside = [fit(wait.notice, Math.floor(limit / 3)), ageOf(entry, now)].filter(Boolean).join(GAP);
  const state = entry.absent || (entry.node?.status === 'working' ? '作業中' : '');
  const room = limit - 2 - width(aside) - GAP.length - (state ? width(state) + DOT.length : 0);
  const work = entry.title === wait.title ? entry.name : entry.title;
  const name = showsName(work, entry.name) ? '' : `${DOT}${entry.name}`;
  const title = fitTitle(work, entry.name, Math.max(MIN_TITLE, room - width(name)));
  const place = fit(`${title}${name}${state ? `${DOT}${state}` : ''}`, limit - 2 - width(aside) - GAP.length);
  return [
    ...shown.map((row, index) => [index === 0 ? span('? ', { color: GROUPS.user.color, bold: true }) : span(GAP), span(row, { bold: true })]),
    spread([dim(`${GAP}${place}`)], [dim(aside)], limit),
  ];
}

export function questionSections(board, entries, { limit, now }) {
  if (!board.waitsKnown) return [{ title: [span(fit(`質問は不明（${WAITS_UNAVAILABLE}）`, limit), { color: 'red' })], entries: [] }];
  const groups = questionGroups(entries);
  if (groups.length === 0) return [{ title: [dim('答えを待っている質問はない')], entries: [] }];
  return groups.map(group => ({ title: null, entries: group.map(entry => ({ value: entry.key, lines: questionLines(entry, limit - 2, now) })) }));
}

function titled(node, name, title, tail, limit, { lead = '', icon = null, right = [] } = {}) {
  const slug = showsName(title, name) ? '' : name;
  const before = [...(lead ? [dim(lead)] : []), ...(icon ? [icon] : [])];
  const room = limit - size(before) - (size(right) > 0 ? size(right) + 2 : 0);
  const extras = [[slug, ...tail], [slug, tail[0]], [slug], []]
    .map(parts => parts.filter(Boolean).join(GAP))
    .find(text => room - width(text) - GAP.length >= Math.min(width(title), Math.max(MIN_TITLE, Math.floor(room / 2)))) ?? '';
  const shown = fitTitle(title, name, room - (extras ? width(extras) + GAP.length : 0));
  return spread([...before, span(shown, { bold: true }), ...(extras ? [dim(GAP + extras)] : [])], right, limit);
}

const trimLead = (lead, limit) => {
  const deepest = Math.max(4, Math.floor(limit / 3));
  return lead.length > deepest ? `…${lead.slice(lead.length - deepest + 1)}` : lead;
};

export function dependencySections(board, entries, { limit: whole, now, links }) {
  const limit = whole - 2;
  const { dependencies, urlOf } = board;
  if (dependencies.unknown) return [{ title: [span(fit(unknownDependencies(dependencies), whole), { color: 'red' })], entries: [] }];
  const lines = chainLines(dependencies);
  if (lines.length === 0) return [{ title: [dim('ほかのセッションを止めているものはない')], entries: [] }];
  const options = { mark: markFor(links), urlOf, now };
  const groupOf = party => entries.find(({ node, items }) => (party.node ? node?.address === party.node.address : items.some(({ wait }) => wait && wait.id === party.waitId)))?.group ?? (party.node && nodeEntry(party.node, now).group);
  const chains = [];
  for (const line of lines) {
    if (line.type !== 'edge' && chains.at(-1)?.at(-1)?.type !== 'cycle') chains.push([]);
    chains.at(-1).push(line);
  }
  const draw = line => {
    const { party } = line;
    const name = partyName(party, options);
    const title = party.node?.title ?? name;
    const group = groupOf(party);
    const icon = group ? iconOf(group) : null;
    const absent = party.type !== 'wait' ? '' : party.owner ? '別の所有者' : 'セッションなし';
    if (line.type === 'cycle') return [span(fit(`互いに待っている: ${line.members.map(member => partyName(member, options)).join('・')}`, limit), { color: 'red' })];
    if (line.type === 'root') return titled(party.node, name, title, [absent, party.node?.reason], limit, { icon, right: [dim(`${line.count}件が待つ`)] });
    return titled(party.node, name, title, [`${edgeText(line.edge, options)}を待つ`.replace(/(?<=[!-~]|\u001b\\)を待つ$/u, ' を待つ'), line.again ? '（既出）' : absent], limit, { lead: trimLead(line.lead, limit), icon });
  };
  return [
    { title: [dim(fit('上の作業が終わると、下の作業が進む', whole))], entries: [] },
    ...chains.map(chain => ({ title: null, entries: chain.map(line => ({ value: line.key, lines: [draw(line)] })) })),
  ];
}

export function treeSections(board, entries, { limit: whole }) {
  const limit = whole - 2;
  const groups = new Map(entries.filter(({ node }) => node).map(({ node, group }) => [node.address, group]));
  const rows = roots => treeLines(roots).map(({ node, lead }) => ({
    value: `n:${node.address}`,
    lines: [titled(node, node.name, node.title, [[node.reason, node.note].filter(Boolean).join('  '), node.agent], limit, { lead: trimLead(lead, limit), icon: iconOf(groups.get(node.address)) })],
  }));
  const [managed, outside] = [true, false].map(inTree => rows(board.roots.filter(root => root.inTree === inTree)));
  return [
    ...(managed.length > 0 ? [{ title: [dim(fit('親のセッションの下に、子のセッションを並べる', whole))], entries: managed }] : [{ title: [dim('ツリーに加えたセッションはない')], entries: [] }]),
    ...(outside.length > 0 ? [{ title: [span('未管理', { bold: true })], entries: outside }] : []),
    ...toggleSection(board.outside),
  ];
}

export function indexTargets(board, entries = buildEntries(board)) {
  const targets = new Map(entries.map(entry => [entry.key, entry]));
  for (const entry of entries) if (entry.node) targets.set(`n:${entry.address}`, entry);
  const holding = id => entries.find(({ items }) => items.some(({ wait }) => wait && wait.id === id));
  for (const line of chainLines(board.dependencies)) {
    const { party } = line;
    const waiting = board.dependencies.edges.filter(edge => edge.from.key === party.key);
    let target = party.node ? targets.get(`n:${party.node.address}`) ?? nodeEntry(party.node) : holding(party.waitId);
    if (party.type === 'external') {
      target = {
        label: '外部の待ち', name: partyName(party), address: null, text: partyName(party), wait: null, node: null,
        ref: party.wait.kind === 'time' ? '' : party.ref, link: board.urlOf(party.ref), url: party.wait.url, waiting: [...new Set(waiting.map(({ to }) => to.name))],
      };
    }
    const waits = (target?.items ?? []).filter(({ wait }) => wait).map(({ wait }) => wait.id);
    if (waits.length > 1 && waits.includes(line.edge?.wait.id)) target = { ...target, focus: line.edge.wait.id };
    if (target) targets.set(line.key, target);
  }
  for (const entry of questionGroups(entries).flat()) targets.set(entry.key, entry);
  return targets;
}

function isSameSession(before, after) {
  const isAt = ({ address, created, created_ms: at = created }) => address === before.address && at === before.created;
  return isAt(after) || Boolean(after.seat?.previous?.some(isAt));
}

export function neighbour(before, key, now) {
  const at = before.indexOf(key);
  const isLeft = other => now.includes(other);
  return at < 0 ? '' : before.slice(at + 1).find(isLeft) ?? before.slice(0, at).findLast(isLeft) ?? '';
}

export function followTarget(targets, key, last, now = Date.now(), { waitsKnown = true } = {}) {
  const origin = last.origin ?? last.node ?? null;
  const waits = waitOrder(last);
  const isForeign = ({ node }) => Boolean(node) && (origin ? !isSameSession(origin, node) : Boolean(last.absent));
  const holds = ({ items = [] }) => items.some(({ wait }) => wait && waits.includes(wait.id));
  const detach = found => absentEntry({ ...found, items: found.items.filter(({ wait }) => wait && waits.includes(wait.id)) }, now);
  const isQuestion = isQuestionTarget(last);
  const near = (isQuestion ? [last.key] : [key, last.key, `n:${last.address}`]).map(name => targets.get(name)).find(found => found && !isForeign(found));
  const holding = near ? null : [...targets.values()].filter(target => holds(target) && isQuestionTarget(target) === isQuestion).sort((a, b) => isForeign(a) - isForeign(b))[0];
  const found = near ?? (holding && isForeign(holding) ? detach(holding) : holding);
  if (!found && !waitsKnown && !last.gone && (isQuestion || !last.node)) return { ...last, unknown: true, origin, order: waits };
  if (!found) return { ...last, unknown: false, ended: last.ended ?? (isQuestion ? last.items[0].wait : null), label: '一覧にもうない', address: null, node: null, items: [], gone: true, origin, order: waits };
  const order = [...new Set([...waits, ...waitOrder(found)])];
  const focus = (found.items ?? []).some(({ wait }) => wait && wait.id === last.focus) ? last.focus : found.focus;
  return { ...found, order, focus, origin: found.node ?? origin };
}

const PREFIXES = { work: 'e:', questions: QUESTION_KEY, dependencies: 'd:', tree: 'n:' };

export const isOnTab = (tab, value) => value === TOGGLE_UNMANAGED || value.startsWith(PREFIXES[tab]);
