import { isContinuing } from './board.mjs';
import { COMMENT_FILTERS, KINDS } from './kinds.mjs';
import { limitName, limitText } from './limits.mjs';
import { clean } from './text.mjs';
import { formatDue } from './time.mjs';
import { nameTwins } from './titles.mjs';

export const GROUPS = {
  user: { name: 'あなたの番', short: '要対応', icon: '!', color: 'magenta' },
  resumable: { name: '再開できる', short: '再開', icon: '▸', color: 'green' },
  stopped: { name: '止まっている', short: '停止', icon: '✕', color: 'red' },
  waiting: { name: '待っている', short: '待ち', icon: '◔' },
  running: { name: '動いている', short: '稼働', icon: '⟳' },
  closable: { name: '閉じてよさそう', short: '閉じる', icon: '□' },
  rest: { name: 'そのほか', short: '他', icon: '·' },
};
export const REPORTED = '完了を報告済み';
const BY_TIER = ['user', 'resumable', 'stopped', 'waiting', 'waiting'];

const ENDED = {
  'pr.approved': 'PR が承認された', 'pr.changes_requested': 'PR に変更の依頼が来た', 'pr.commented': 'PR に新着コメントが来た', 'pr.merged': 'PR がマージされた', 'pr.closed': 'PR が閉じられた',
  'ci.passed': 'CI が成功した', 'ci.failed': 'CI が失敗した', 'ci.cancelled': 'CI が取り消された',
  'release.published': 'リリースが済んだ', 'release.failed': 'リリースが失敗した', 'release.cancelled': 'リリースが取り消された',
  'review.approved': '承認の回答があった', 'review.changes_requested': '変更の依頼があった', 'review.rejected': '却下の回答があった', 'question.answered': '質問への回答があった',
  'slack.replied': 'Slack に返信があった', 'slack.reacted': 'Slack に反応があった', 'slack.closed': 'Slack の会話が閉じられた',
  'work.done': '待っていた作業が終わった', 'work.cancelled': '待っていた作業が中止された', 'time.reached': '予定の時刻になった',
};

export const shortRef = ref => ref.replace(/^(?:pr|release|run|commit|branch):[^/\s]+\//, '').replace(/^[a-z]+:/, '');
export const endedText = wait => ENDED[KINDS[wait.kind]?.outcomes[wait.outcome]] ?? '待っていたものが終わった';

function awaitedThing(wait) {
  const ref = shortRef(wait.ref);
  switch (wait.kind) {
    case 'pr': return wait.comments ? `PR ${ref} のコメント（${COMMENT_FILTERS[wait.comments.from]}）` : `PR ${ref}`;
    case 'work': return `${ref} の完了`;
    case 'ci': return `CI の結果（${ref}）`;
    case 'release-pr':
    case 'release-tag': return `リリース ${ref}`;
    case 'slack': return 'Slack の返信';
    case 'review': return '確認';
    case 'question': return '質問への回答';
    default: return '外部の終わり';
  }
}

export function awaitedDetail(wait) {
  return `${awaitedThing(wait)}${wait.isTitled || !wait.kind ? `: ${wait.title}` : ''}`;
}

export function awaitedText(wait, now) {
  if (wait.category === 'watch') return `監視中: ${wait.title}`;
  if (wait.kind === 'time') {
    const next = wait.isNamed ? wait.title : wait.instruction;
    const when = wait.due ? `${formatDue(new Date(wait.due).getTime(), now)} まで待つ` : '時刻が分からない予定';
    return `${when}${next ? `: ${next}` : ''}`;
  }
  const [other] = wait.blockers ?? [];
  const what = wait.isTitled || !wait.kind ? wait.title : other && other.title !== shortRef(wait.ref) ? other.title : '';
  const thing = awaitedThing(wait);
  return `${thing}${/[!-~]$/.test(thing) ? ' ' : ''}を待っている${what ? `: ${what}` : ''}`;
}

export function reasonOf(item, now = Date.now(), title = '') {
  const { wait, node, category } = item;
  const text = clean(item.text);
  if (wait) {
    if (wait.category === 'resumable') return `${endedText(wait)}${wait.instruction ? `。次: ${wait.instruction}` : ''}`;
    if (wait.kind === 'question' && wait.category === 'human') return `質問: ${wait.title}`;
    if (wait.category === 'human') return wait.title === title ? 'この確認への回答を待っている' : `確認: ${wait.title}`;
    return awaitedText(wait, now);
  }
  switch (category) {
    case 'approval': return `許可待ち${text ? `: ${text}` : ''}`;
    case 'question': return `質問${text ? `: ${text}` : 'への回答待ち'}`;
    case 'requested': return `${item.approval.name} の承認待ち: ${text}`;
    case 'starting': return `起動の確認: ${text}`;
    case 'error': return `エラーで停止${text ? `: ${text}` : ''}`;
    case 'limited': return `利用上限: ${clean(limitName(node.seat.limit))} は ${limitText(node.seat.limit, now)}使えない`;
    case 'lifted': return `利用上限が解除された: ${clean(limitName(node.seat.limit))}`;
    case 'result': return `結果が届いている: ${text}`;
    case 'unusable': return `結果を読めない: ${text}`;
    case 'empty': return `エージェントが終了している: ${text}`;
    case 'stopped': return node?.ended ? text : node?.closing?.isReported ? `${REPORTED}: 残っているものを確かめて、閉じるか決める` : '次の予定が未登録: 続けるか閉じるかを決める';
    default: return text || item.label;
  }
}

function idleReason(node) {
  if (node.status === 'working') return node.message ? `作業中: ${node.message}` : '作業中';
  if (node.starting) return '起動中';
  if (node.unknown) return '待ち情報を取得できないため、理由が分からない';
  if (node.reason === '子を待機') return '子の作業を待っている';
  if (node.role === 'coordinator') return 'あなたの指示を待っている';
  return node.reason;
}

function idleGroup(node) {
  if (node.status === 'working' || node.starting) return 'running';
  if (node.unknown) return 'stopped';
  return node.managed ? 'waiting' : 'rest';
}

const problemOf = ({ wait }) => [wait?.absent ? wait.notice.replace('セッションなし', '').trim() : wait?.notice, wait?.stale ? '3日以上待っている' : ''].filter(Boolean).join('、');

function describe(entry, now) {
  const { node, items, title: shown } = entry;
  const title = node?.plainTitle ?? shown;
  const lead = items.filter(({ tier }) => tier === items[0]?.tier);
  if (items.length === 0 || (entry.group === 'running' && node.status === 'working')) {
    const asked = items.filter(({ wait }) => wait?.kind === 'question' && wait.category === 'human').length;
    const ended = items.filter(isContinuing).length;
    return { reason: `${asked > 0 ? `質問 ${asked}  ` : ''}${ended > 0 ? `終わった待ち ${ended}  ` : ''}${idleReason(node)}`, more: items.length - asked - ended };
  }
  if (lead.length > 1 && lead.every(({ wait }) => wait?.category === 'human')) {
    const kinds = [...new Set(lead.map(({ wait }) => (wait.kind === 'question' ? '質問' : '確認')))].sort().join('と');
    return { reason: `${kinds}が ${lead.length}件: ${lead.map(({ wait }) => wait.title).join(' ／ ')}`, more: items.length - lead.length };
  }
  return { reason: reasonOf(items[0], now, title), more: items.length - 1 };
}

const flatten = roots => roots.flatMap(node => [node, ...flatten(node.children)]);
const instant = value => { const found = new Date(value ?? NaN).getTime(); return Number.isFinite(found) ? found : null; };

function keysFor(nodes, items, kept) {
  const slugs = nodes.map(({ slug }) => slug);
  const left = items.filter(({ node, wait }) => !node && !wait.owner).map(({ wait }) => wait);
  const targets = new Set(left.map(({ target }) => target));
  const sessionOf = ({ address, created }) => `${address} ${created}`;
  const chooseKey = ({ slug, address, created }) => {
    const key = `e:session:${slug}`;
    const isFree = slug && slugs.indexOf(slug) === slugs.lastIndexOf(slug) && !targets.has(`session:${slug}`) && nodes.every(node => kept.get(sessionOf(node)) !== key);
    if (isFree) return key;
    return [...kept.values()].includes(`e:${address}`) ? `e:${address}:${created}` : `e:${address}`;
  };
  const nodeKey = node => {
    const session = sessionOf(node);
    if (!kept.has(session)) kept.set(session, chooseKey(node));
    return kept.get(session);
  };
  const taken = new Set(nodes.map(nodeKey));
  const waitKey = ({ id, owner, target }) => {
    const key = `e:${target.replace(/^terminal:/, '')}`;
    return target && !owner && !taken.has(key) ? key : `e:w:${JSON.stringify([owner, target || id])}`;
  };
  const nameOf = ({ id }) => `wait ${id}`;
  for (const { node, wait } of items) if (node && wait) kept.set(nameOf(wait), nodeKey(node));
  for (const waits of Map.groupBy(left, ({ id, target }) => target || id).values()) {
    const key = waits.map(wait => kept.get(nameOf(wait))).find(known => known && !taken.has(known)) ?? waitKey(waits[0]);
    for (const wait of waits) kept.set(nameOf(wait), key);
  }
  return { nodeKey, keyOf: ({ node, wait }) => (node ? nodeKey(node) : kept.get(nameOf(wait)) ?? waitKey(wait)) };
}

const statesFirst = items => items.toSorted((a, b) => (a.tier === 0 && b.tier === 0 ? Boolean(a.wait) - Boolean(b.wait) : 0));

function complete(entry, now) {
  const { node } = entry;
  const items = statesFirst(entry.items);
  const [first] = items;
  const titled = items.find(({ wait }) => wait?.isTitled)?.wait.title;
  const group = first ? BY_TIER[first.tier] : idleGroup(node);
  const isClosable = Boolean(node?.closing?.isCandidate);
  const whole = {
    ...entry,
    items,
    group: isClosable ? 'closable' : group === 'waiting' && node?.status === 'working' ? 'running' : group,
    title: node?.title ?? titled ?? entry.name,
    titleSource: node?.titleSource ?? (titled ? 'wait' : 'name'),
    holds: [...new Set(items.flatMap(({ holds }) => holds))],
    problem: [...new Set(items.map(problemOf).filter(Boolean))].join('、'),
  };
  const isDue = whole.group === 'waiting' && first?.wait?.category === 'planned';
  const times = items.filter(({ tier }) => tier === first.tier).map(({ since }) => instant(since)).filter(time => time !== null);
  return {
    ...whole,
    ...(isClosable ? { reason: node.closing.basis, more: 0 } : describe(whole, now)),
    due: isDue ? instant(first.wait.due) : null,
    since: isDue ? null : times.length > 0 && whole.group !== 'running' ? Math.min(...times) : instant(node?.since),
  };
}

export const nodeEntry = (node, now = Date.now(), key = `e:${node.address}`) => complete({ key, node, address: node.address, name: node.name, items: [] }, now);

export const absentEntry = ({ key, name, items }, now = Date.now()) => complete({
  key, node: null, address: null, name, absent: 'セッションなし', items: items.map(item => ({ ...item, node: null, address: null })),
}, now);

export function buildEntries(board, now = Date.now(), kept = new Map()) {
  const nodes = flatten(board.roots);
  const { nodeKey, keyOf } = keysFor(nodes, board.items, kept);
  const found = new Map();
  for (const item of board.items) {
    const key = keyOf(item);
    if (!found.has(key)) {
      const absent = item.node ? '' : item.wait.owner ? `${item.wait.owner} の待ち` : board.terminalsKnown ? 'セッションなし' : '';
      found.set(key, { key, node: item.node, address: item.address, name: item.name, absent, items: [] });
    }
    found.get(key).items.push(item);
  }
  const idle = nodes.filter(node => !found.has(nodeKey(node))).map(node => nodeEntry(node, now, nodeKey(node)));
  const entries = [...[...found.values()].map(entry => complete(entry, now)), ...idle];
  const titles = nameTwins(entries);
  return entries.map((entry, index) => ({ ...entry, title: titles[index] }));
}

export const QUESTION_KEY = 'q:';
export const isQuestionTarget = ({ key }) => Boolean(key?.startsWith(QUESTION_KEY));

export function questionGroups(entries) {
  const oldest = ([first]) => first.since ?? Infinity;
  return entries.map(entry => entry.items.filter(({ wait }) => wait?.category === 'human').map(item => ({
    ...entry,
    key: `${QUESTION_KEY}${item.wait.id}`,
    items: [item],
    group: entry.group === 'running' ? 'running' : 'user',
    holds: item.holds,
    due: null,
    since: instant(item.since),
  })).sort((a, b) => oldest([a]) - oldest([b]))).filter(group => group.length > 0).sort((a, b) => oldest(a) - oldest(b));
}

export function countEntries(entries) {
  return Object.fromEntries(Object.keys(GROUPS).map(name => [name, entries.filter(({ group }) => group === name).length]));
}
