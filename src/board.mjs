import { COMMENT_FILTERS, KINDS, TIME_TITLE, commentConfig, conditionLeaves, dueOf, kindOf, questionIn } from './kinds.mjs';
import { deriveDependencies, holderNotice, restrictDependencies, waitingOn } from './dependencies.mjs';
import { referenceUrl } from './hyperlinks.mjs';
import { limitName, limitText } from './limits.mjs';
import { LINK_KINDS, attachLinks, endedPullRequest, matchesFilters, readLink, readLinks, sameLink, serializeLinks } from './links.mjs';
import { readApprovals } from './policy.mjs';
import { checkStatus, resumeStatus, watcherNotice } from './status.mjs';
import { NO_PARENT, ancestors, parentResolver, slugOf } from './tree.mjs';
import { clean, isoTime } from './text.mjs';
import { formatDue, formatWhen } from './time.mjs';
import { TITLE_LABEL, nameTwins, titleOf } from './titles.mjs';
import { isMeantFor, isRegisteredBy, owner } from './waits.mjs';

const STALE_MS = 72 * 60 * 60 * 1000;

export const TIER = { user: 0, resumable: 1, stopped: 2, others: 3, planned: 4, closable: 5 };

export const LABELS = {
  approval: '承認',
  question: '質問',
  resumable: '再開できる',
  error: 'エラー（未分類）',
  stopped: '次の予定が未登録',
  watch: '監視',
  other: '外部待ち',
  human: '確認',
  limited: '上限',
  lifted: '上限解除',
  empty: 'エージェントなし',
  starting: '起動の確認',
  result: '結果あり',
  unusable: '結果を読めない',
};

const SLOW_START_MS = 60_000;
const byAddress = (a, b) => a.address.localeCompare(b.address, 'en', { numeric: true });

export function describeWait(wait, now = Date.now(), me = owner(), checks = null) {
  const ext = wait.ext && typeof wait.ext === 'object' ? wait.ext : {};
  const foreign = Boolean(wait.owner) && wait.owner !== me;
  const kind = kindOf(wait);
  const comments = kind === 'pr' ? commentConfig(wait) : null;
  const conditions = conditionLeaves(wait.waiting_for);
  const check = foreign ? null : checkStatus(wait, checks);
  const resume = foreign ? null : resumeStatus(wait, checks, now);
  const human = foreign ? false : kind ? KINDS[kind].actor === 'human' : conditions.some(leaf => leaf.actor === 'human');
  const reply = !foreign && Boolean(ext.reply);
  const watch = wait.recurring === true;
  const resumable = wait.state === 'triggered' && !watch && !foreign;
  const id = clean(wait.wait_id);
  const url = clean(ext.url);
  const began = new Date(wait.created_at ?? NaN).getTime();
  const due = dueOf(wait);
  const planned = kind === 'time' && wait.state === 'waiting' && !watch;
  const given = clean(wait.title);
  const isNamed = kind !== 'time' || (given && given !== TIME_TITLE);
  const ref = clean(conditions.find(leaf => leaf.ref)?.ref);
  const isTitled = kind !== 'question' && isNamed && Boolean(given) && given !== ref && !(kind === 'work' && given === `${ref.split(/[:/]/).at(-1)} の完了`) && !/^https?:\/\/\S+$/.test(given);
  let category = human ? 'human' : 'other';
  if (watch) category = 'watch';
  else if (resumable) category = 'resumable';
  else if (planned) category = 'planned';
  let tier = human ? TIER.user : TIER.others;
  if (watch) tier = TIER.others;
  else if (resumable) tier = TIER.resumable;
  else if (planned) tier = TIER.planned;
  return {
    id,
    short: id.split('/').at(-1),
    owner: foreign ? clean(wait.owner) || '不明' : null,
    kind,
    category,
    tier,
    label: comments && !resumable && !watch ? `PRコメント（${COMMENT_FILTERS[comments.from]}）` : kind && !resumable && !watch ? KINDS[kind].label : LABELS[category],
    waiting: comments ? `PRコメント待ち（${COMMENT_FILTERS[comments.from]}）` : kind ? KINDS[kind].waiting : human ? '確認待ち' : '外部待ち',
    ...(comments ? { comments } : {}),
    title: !isNamed && due !== null ? formatWhen(due) : given || clean(conditions[0]?.note) || clean(conditions[0]?.event) || clean(wait.subject),
    ref,
    url: /^https?:\/\//.test(url) ? url : '',
    subject: clean(wait.subject),
    target: typeof wait.then?.target === 'string' ? clean(wait.then.target) : '',
    instruction: clean(wait.then?.instruction),
    question: kind === 'question' ? questionIn(ref) : '',
    options: kind === 'question' && Array.isArray(ext.options) ? ext.options.map(clean).filter(Boolean) : [],
    outcome: clean(ext.outcome),
    note: clean(ext.note),
    due: due === null ? null : new Date(due).toISOString(),
    when: planned ? (due === null ? '時刻不明' : formatDue(due, now)) : '',
    isNamed,
    isTitled,
    since: (resumable ? wait.updated_at : wait.created_at) ?? null,
    check,
    resume,
    reply,
    notice: check?.notice || resume?.notice || '',
    stale: wait.state === 'waiting' && !watch && !planned && now - began > STALE_MS,
  };
}

function describeTerminal(terminal, approvals, seat = null) {
  const slug = slugOf(terminal);
  const place = clean(terminal.labels?.where) || clean(terminal.cwd).split('/').at(-1);
  const isSeat = terminal.status?.app === 'seat';
  const folder = clean(terminal.cwd);
  return {
    address: terminal.address,
    slug: slug && clean(slug),
    managed: Boolean(slug),
    role: clean(terminal.labels?.['tree.role']) || null,
    name: slug ? clean(slug) : `${terminal.address} ${clean(terminal.name) || place}`,
    agent: clean(isSeat ? seat?.agent ?? terminal.labels?.['agent.name'] : terminal.status?.app),
    status: isSeat ? 'empty' : terminal.status?.state ?? null,
    starting: isSeat && Boolean(seat) && !seat.empty,
    seat,
    kind: terminal.status?.kind ?? null,
    message: clean(terminal.status?.msg) || clean(terminal.status?.title),
    approvals: approvals?.filter(({ label, value }) => terminal.labels?.[label] === value) ?? null,
    created: terminal.created_ms ?? null,
    since: terminal.status_ms ?? terminal.created_ms ?? null,
    stopped: terminal.status_ms ?? NaN,
    turn: terminal.turn ?? null,
    waits: [],
    children: [],
    parent: null,
    note: '',
    place: clean(terminal.labels?.where) || /\/worktrees\/([^/]+)\/[^/]+/.exec(folder)?.[1] || folder.split('/').at(-1),
    registered: clean(terminal.labels?.[TITLE_LABEL]),
    screen: clean(terminal.title),
    manual: Object.fromEntries(LINK_KINDS.map(kind => [kind, readLinks(terminal, kind)])),
  };
}

const isCoordinator = node => node.role === 'coordinator';
const isBusy = node => node.status === 'working';
const isStopped = node => node.status !== null && !isBusy(node);
const isPlanned = node => ['idle', 'done'].includes(node.status) && node.waits.length > 0 && node.waits.every(wait => wait.category === 'planned')
  && !limitOf(node) && !hasResult(node);

function limitOf(node) {
  const isAsking = node.status === 'blocked' && ['permission', 'auth'].includes(node.kind);
  return node.status === null || node.status === 'empty' || isBusy(node) || isAsking ? null : node.seat?.limit ?? null;
}

const hasResult = node => Boolean(node.seat?.unread) && !isBusy(node);
const resultCategory = node => (node.seat.problem ? 'unusable' : 'result');

function ownReason(node, now) {
  if (node.status === 'empty') return node.starting ? '起動中' : hasResult(node) ? LABELS[resultCategory(node)] : LABELS.empty;
  const limit = limitOf(node);
  if (limit) return limit.lifted ? LABELS.lifted : `上限 ${limitText(limit, now)}`;
  if (node.status === 'blocked') {
    return ['permission', 'auth'].includes(node.kind) ? '承認待ち' : '質問に回答待ち';
  }
  if (node.approvals?.length > 0) return `${node.approvals.map(({ name }) => name).join('・')}承認待ち`;
  if (node.status === 'error') return LABELS.error;
  if (node.status === 'working') return '稼働';
  const wait = [...node.waits].sort((a, b) => a.tier - b.tier)[0];
  if (wait) return wait.category === 'resumable' ? LABELS.resumable : wait.category === 'watch' ? '監視中' : wait.waiting;
  if (hasResult(node)) return LABELS[resultCategory(node)];
  if (node.status === null) return 'シェル';
  if (!node.managed) return '待機';
  return null;
}

const isUnpinned = (wait, destination) => wait.kind === 'question' && !wait.owner && !destination;

const findSeat = (lost = [], target, destination) => lost.find(({ slug, kind, phase, places = [] }) => kind === 'seat' && phase !== 'closing' && target === `session:${slug}`
  && places.some(place => place.core === destination?.core && place.address === destination.terminal && place.created_ms === destination.created_ms));

function targetResolver(nodes) {
  const sessions = new Map();
  for (const node of nodes.values()) {
    if (node.slug) sessions.set(node.slug, sessions.has(node.slug) ? null : node);
  }
  return target => {
    const [, scheme, name] = /^(session|terminal):(.+)$/.exec(target) ?? [];
    return (scheme === 'session' ? sessions.get(name) : nodes.get(name)) ?? null;
  };
}

const isAsking = ({ wait, tier }) => wait?.kind === 'question' && wait.category === 'human' && tier !== TIER.user;
export const isContinuing = ({ wait, tier }) => wait?.category === 'resumable' && tier !== TIER.resumable;

function summarize(items, nodes) {
  const count = tier => items.filter(item => item.tier === tier && !isAsking(item) && !isContinuing(item)).length;
  return {
    user: count(TIER.user),
    resumable: count(TIER.resumable),
    stopped: count(TIER.stopped),
    others: count(TIER.others),
    planned: count(TIER.planned),
    questions: items.filter(({ wait }) => wait?.category === 'human').length,
    asking: items.filter(isAsking).length,
    working: nodes.filter(isBusy).length,
    agents: nodes.filter(node => node.status !== null && node.status !== 'empty').length,
    unmanaged: nodes.filter(node => !node.managed).length,
    closable: nodes.filter(node => node.closing?.isCandidate).length,
  };
}

export function buildBoard({ terminals, waits, checks = null, facts = null, now = Date.now(), hide = null, me = owner(), seats = null, previousOf = node => node.seat?.previous ?? [], approvals = readApprovals() }) {
  const waitsKnown = Array.isArray(waits);
  const terminalsKnown = Array.isArray(terminals);
  const live = [...(terminals ?? [])].sort(byAddress);
  const visible = live.filter(terminal => terminal.address !== hide || slugOf(terminal) || terminal.status);
  const parentOf = parentResolver(visible);
  const nodes = new Map(visible.map(terminal => [terminal.address, describeTerminal(terminal, approvals.labels, seats?.nodes.get(terminal.address))]));
  const roots = [];
  for (const terminal of visible) {
    const node = nodes.get(terminal.address);
    const parent = parentOf(terminal);
    const label = clean(terminal.labels?.['tree.parent']);
    if (parent && !ancestors(terminal, parentOf).cyclic) {
      node.parent = nodes.get(parent.address);
      node.parent.children.push(node);
    } else {
      roots.push(node);
      if (parent) node.note = '親子関係が循環';
      else if (label && label !== NO_PARENT) node.note = `親 ${label} なし`;
    }
  }

  const workspaces = attachLinks(roots, facts, waits ?? []);

  const described = (waits ?? []).map(wait => describeWait(wait, now, me, checks));
  const resolveTarget = targetResolver(nodes);
  for (const [index, wait] of described.entries()) {
    wait.node = wait.owner ? null : resolveTarget(wait.target);
    const destination = waits[index].ext?.destination;
    const holder = wait.node && { ...wait.node, previous: previousOf(wait.node) };
    if (holder && !isMeantFor(waits[index], holder, me)) wait.node = null;
    if (isUnpinned(wait, destination)) Object.assign(wait, { node: null, away: 'unpinned' });
    else if (wait.kind === 'question' && terminalsKnown && !wait.owner && !wait.node) wait.away = findSeat(seats?.lost, wait.target, destination) ? 'lost' : 'ended';
    const isTakenUp = wait.category === 'resumable' && (!destination || (holder && isRegisteredBy(destination, waits[index].then?.target, holder)));
    if (wait.node && isBusy(wait.node) && (isTakenUp || (wait.kind === 'question' && wait.category === 'human'))) wait.tier = TIER.others;
    wait.node?.waits.push(wait);
    wait.link = referenceUrl(wait.ref, workspaces);
    wait.absent = terminalsKnown && wait.kind === 'time' && !wait.owner && !wait.node;
    wait.name = wait.node?.name ?? `${wait.owner ? `${wait.owner}/` : ''}${wait.target.replace(/^(?:session|terminal):/, '') || wait.subject}`;
  }

  for (const node of nodes.values()) Object.assign(node, titleOf(node));
  const titles = nameTwins([...nodes.values()]);
  [...nodes.values()].forEach((node, index) => { node.title = titles[index]; });

  const visit = node => {
    const activeChild = node.children.map(visit).some(Boolean);
    const reason = ownReason(node, now);
    node.unexplained = reason === null && !activeChild && !isCoordinator(node);
    node.unknown = node.unexplained && !waitsKnown;
    node.ended = node.unexplained && !node.unknown ? endedPullRequest(node) : '';
    node.reason = reason ?? (node.unknown ? '停止（待ち情報なし）' : node.ended ? LABELS.resumable : node.unexplained ? LABELS.stopped : activeChild ? '子を待機' : '待機');
    return activeChild || isBusy(node) || ['blocked', 'error', 'empty'].includes(node.status)
      || node.approvals?.length > 0 || node.waits.length > 0 || Boolean(limitOf(node)) || hasResult(node);
  };
  roots.forEach(visit);

  const dependencies = deriveDependencies({ nodes: [...nodes.values()], records: waits, waits: described, terminalsKnown });
  for (const wait of described) {
    wait.holder = holderNotice(dependencies, wait);
    wait.blockers = dependencies.edges.filter(edge => edge.wait.id === wait.id && edge.from.type === 'session').map(({ from: { node } }) => ({ name: node.name, title: node.plainTitle }));
    wait.notice = [wait.holder, wait.absent ? 'セッションなし' : '', wait.notice].filter(Boolean).join(' ');
  }
  const heldBy = (node, wait) => {
    const held = new Set([...waitingOn(dependencies, node, wait)].map(party => party.node).filter(other => other && isStopped(other) && !isPlanned(other)));
    for (let current = node; current; current = current.parent) {
      if (isStopped(current) && !isCoordinator(current) && !isPlanned(current)) held.add(current);
    }
    return { held: held.size, holds: [...held].filter(other => other !== node) };
  };

  const items = [];
  const add = (node, category, tier, details = {}) => items.push({
    key: `i:${details.approval?.id ?? category}:${details.wait?.id ?? node.address}`,
    category,
    tier,
    label: LABELS[category],
    name: node ? node.name : '',
    address: node?.address ?? null,
    text: node?.message ?? '',
    since: node?.since ?? null,
    ...heldBy(node, details.wait),
    wait: null,
    node,
    ...details,
  });
  for (const node of nodes.values()) {
    const limit = limitOf(node);
    if (limit) {
      const text = `${clean(limitName(limit))} ${limit.lifted ? '利用できる' : limitText(limit, now)}`;
      add(node, limit.lifted ? 'lifted' : 'limited', limit.lifted ? TIER.resumable : TIER.stopped, { text });
    }
    if (hasResult(node)) add(node, resultCategory(node), TIER.stopped, { text: node.seat.problem ? `hct why ${node.name}` : `hct result ${node.name}` });
    else if (node.status === 'empty' && !node.starting) add(node, 'empty', TIER.stopped, { text: `${node.message} hct why ${node.name}` });
    if (node.starting && node.since !== null && now - node.since > SLOW_START_MS) {
      add(node, 'starting', TIER.user, { text: '画面を開き、フォルダーの信頼などの確認に答える' });
    }
    if (node.status === 'blocked' && !limit) {
      add(node, ['permission', 'auth'].includes(node.kind) ? 'approval' : 'question', TIER.user);
    }
    for (const approval of node.approvals ?? []) {
      add(node, 'requested', TIER.user, { label: `${approval.name}承認`, text: approval.action.replace(/する$/, ''), since: null, approval });
    }
    if (node.status === 'error' && !limit) add(node, 'error', TIER.stopped);
    if (node.ended) {
      add(node, 'stopped', TIER.resumable, { label: LABELS.resumable, text: `PR が${node.ended}。続きを確認` });
    } else if (node.unexplained && !node.unknown) add(node, 'stopped', TIER.stopped);
  }
  for (const wait of described) {
    const { node, name, ...plain } = wait;
    add(node, wait.category, wait.tier, {
      label: isContinuing({ wait, tier: wait.tier }) ? '作業中' : wait.label,
      name,
      text: `${wait.when ? `${wait.when}  ` : ''}${wait.stale ? '要確認 ' : ''}${wait.notice ? `${wait.notice} ` : ''}${(wait.category === 'resumable' || !wait.isNamed) && wait.instruction ? wait.instruction : wait.title}`,
      since: wait.category === 'planned' ? null : wait.since,
      wait: plain,
    });
  }
  const time = item => new Date(item.since ?? 0).getTime() || 0;
  const due = item => (item.tier === TIER.planned && item.wait.due ? new Date(item.wait.due).getTime() : 0);
  items.sort((a, b) => a.tier - b.tier || due(a) - due(b) || b.held - a.held || time(a) - time(b) || a.key.localeCompare(b.key));

  const attention = new Set(items.filter(item => item.tier !== TIER.planned).map(item => item.address).filter(Boolean));
  const mark = node => {
    const childrenHealthy = node.children.map(mark).every(Boolean);
    node.healthy = childrenHealthy && !attention.has(node.address) && !node.note && !node.unknown;
    return node.healthy;
  };
  roots.forEach(mark);
  for (const root of roots) root.inTree = hasManaged(root);

  const all = [...nodes.values()];
  const count = list => list.reduce((total, node) => total + 1 + count(node.children), 0);
  return {
    items,
    roots: [...roots.filter(root => root.inTree), ...roots.filter(root => !root.inTree)],
    dependencies,
    urlOf: ref => referenceUrl(ref, workspaces),
    waitsKnown,
    terminalsKnown,
    approvalsProblem: approvals.problem,
    watcher: watcherNotice((waits ?? []).filter(wait => wait.owner === me), checks, now),
    limits: seats?.limits ?? [],
    lost: seats?.lost ?? [],
    outside: { count: count(roots.filter(root => !root.inTree)), attention: 0, hidden: false },
    summary: summarize(items, all),
  };
}

const closableIn = nodes => nodes.reduce((total, node) => total + Number(Boolean(node.closing?.isCandidate)) + closableIn(node.children), 0);

const flatten = nodes => nodes.flatMap(node => [node, ...flatten(node.children)]);

export function settleClosable(board) {
  const items = board.items.map(item => {
    const { closing } = item.node ?? {};
    if (item.category !== 'stopped' || !closing) return item;
    if (closing.isCandidate) return { ...item, category: 'closable', tier: TIER.closable, label: item.node.reason, text: closing.reason };
    if (!closing.isReported || item.node.ended) return item;
    const { remaining, unconfirmed } = closing;
    const [title, left] = remaining.length > 0 ? ['残っているもの', remaining] : ['確認できないもの', unconfirmed];
    return { ...item, text: `${title}: ${left.map(({ text }) => text).join('、')}` };
  }).toSorted((a, b) => a.tier - b.tier);
  return { ...board, items, summary: summarize(items, flatten(board.roots)) };
}

export function hideUnmanaged(board) {
  const roots = board.roots.filter(root => root.inTree);
  const kept = new Map();
  const keep = node => {
    kept.set(node.address, node);
    node.children.forEach(keep);
  };
  roots.forEach(keep);
  const items = board.items.filter(item => item.wait || kept.has(item.address));
  return {
    ...board,
    items,
    roots,
    outside: { count: board.outside.count, attention: board.items.length - items.length, closable: closableIn(board.roots.filter(root => !root.inTree)), hidden: true },
    summary: summarize(items, [...kept.values()]),
  };
}

export function filterBoard(board, filters) {
  const matched = new Map();
  const unchecked = [];
  const mayMatch = node => (node.lookup.status === 'unknown' || node.lookup.stale) && Object.entries(filters).every(([kind, wanted]) => (
    matchesFilters({ [kind]: wanted }, node.links)
    || (kind === 'url' ? wanted.some(link => readLink('pr', link.url)?.url === link.url) && node.manual.pr.length === 0 : kind !== 'project' && node.manual[kind].length === 0)));
  const prune = node => {
    const children = node.children.map(prune).filter(Boolean);
    const isMatch = matchesFilters(filters, node.links);
    if (!isMatch && mayMatch(node)) unchecked.push(node.address);
    if (!isMatch && children.length === 0) return null;
    const copy = { ...node, children, matched: isMatch };
    if (isMatch) matched.set(node.address, copy);
    return copy;
  };
  const roots = board.roots.map(prune).filter(Boolean);
  const waitsForWanted = wait => Object.keys(filters).join() === 'pr'
    && filters.pr.some(link => sameLink('pr', link, { ref: wait.ref.replace(/^pr:/, '') }));
  const items = board.items.filter(item => matched.has(item.address) || (item.wait && waitsForWanted(item.wait)));
  const dependencies = restrictDependencies(board.dependencies, matched, new Set(items.map(item => item.wait?.id)));
  return { ...board, items, roots, dependencies, unchecked, summary: summarize(items, [...matched.values()]) };
}

const hasManaged = node => node.managed || node.children.some(hasManaged);

export const serializeLimit = limit => limit && {
  agent: limit.agent,
  scope: limit.scope,
  model: limit.model ?? null,
  type: limit.type ?? null,
  resets_at: isoTime(limit.resetsAt ?? undefined),
  estimated: limit.estimated,
  lifted: limit.lifted ?? false,
};

export const serializeLost = ({ places, ...entry }) => entry;

export function serializeWait(wait) {
  if (!wait) return null;
  const { isNamed, isTitled, blockers, away, ...plain } = wait;
  return plain;
}

const serializeClosing = ({ isCandidate, isReported, basis }) => ({ candidate: isCandidate, reported: isReported, basis: basis || null });

export function serializeNode(node) {
  return {
    address: node.address,
    slug: node.slug,
    managed: node.managed,
    role: node.role,
    parent: node.parent?.address ?? null,
    parent_slug: node.parent?.slug ?? null,
    created_ms: node.created ?? null,
    turn: Number.isInteger(node.turn) ? node.turn : null,
    agent: node.agent || null,
    title: node.plainTitle,
    title_source: node.titleSource,
    status: node.status,
    reason: node.reason,
    seat: node.seat ? { kind: node.seat.kind, phase: node.seat.phase, empty: node.seat.empty, session: node.seat.session, result: node.seat.unread, result_problem: node.seat.problem ?? null, limit: serializeLimit(node.seat.limit) } : null,
    note: node.note || null,
    since: isoTime(node.since),
    ...(node.closing ? { closing: serializeClosing(node.closing) } : {}),
    links: serializeLinks(node),
    ...(node.matched === undefined ? {} : { matched: node.matched }),
    waits: node.waits.map(wait => wait.id),
    children: node.children.map(serializeNode),
  };
}
