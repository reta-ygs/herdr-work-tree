import { chainLines } from './dependencies.mjs';
import { GROUPS, awaitedDetail, buildEntries, countEntries, endedText, isQuestionTarget, nodeEntry, questionGroups, reasonOf } from './entries.mjs';
import { attachCommand } from './hc.mjs';
import { hyperlink, trustedUrl } from './hyperlinks.mjs';
import { KINDS } from './kinds.mjs';
import { HC_UNAVAILABLE, SESSIONS_UNAVAILABLE, TOGGLE_UNMANAGED, WAITS_UNAVAILABLE, approvalsText, edgeText, lostText, partyName, treeLines, unknownDependencies, unmanagedText } from './layout.mjs';
import { limitName, limitText } from './limits.mjs';
import { firstUrl, linkLines } from './links.mjs';
import { actionsFor, askedIn, isUnplanned, restoreHint, waitOrder } from './reply.mjs';
import { NO_DESTINATION } from './resume.mjs';
import { ageOf, indexTargets } from './sections.mjs';
import { clean, startTime } from './text.mjs';
import { formatLength, formatWhen, formatZone } from './time.mjs';
import { TITLE_SOURCES, showsName } from './titles.mjs';

const GROUP_BY_TIER = ['user', 'resumable', 'stopped', 'waiting', 'waiting'];
const ACTIONABLE_GROUPS = new Set(['user', 'resumable', 'stopped', 'closable']);
const MAX_RELATIVES = 6;
const UNDELIVERED = { unknown: '届いたか不明', unsent: '未送信', pending: '未送信' };
const MESSAGES = { approval: '求められている許可', question: '質問', error: 'エラー' };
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

const kv = (label, value, extra = {}) => ({ kind: 'kv', label, value: String(value), color: extra.color ?? null, bold: Boolean(extra.bold), dim: Boolean(extra.dim), links: extra.links ?? [] });
const noteLine = (value, extra = {}) => ({ kind: 'note', label: null, value: String(value), color: extra.color ?? null, bold: Boolean(extra.bold), dim: Boolean(extra.dim), links: extra.links ?? [] });
const hintLine = value => ({ kind: 'hint', label: null, value: String(value), color: null, bold: false, dim: true, links: [] });
const blankLine = () => ({ kind: 'blank', label: null, value: '', color: null, bold: false, dim: false, links: [] });

function linkSpan(text, url) {
  const safe = trustedUrl(url);
  return safe && text ? [{ text: String(text), url: safe }] : [];
}

const named = ({ name, plainTitle, title = plainTitle }) => (title && title !== name ? `${title}（${name}）` : name);
const several = list => `${list.slice(0, MAX_RELATIVES).join('、')}${list.length > MAX_RELATIVES ? `、ほか ${list.length - MAX_RELATIVES}件` : ''}`;

function describePast({ status = 'loading', wait } = {}) {
  if (status !== 'ready') return { last: status === 'failed' ? '確認できない' : '確認中' };
  if (!wait) return { last: 'なし（登録された待ちがない）' };
  const result = wait.state === 'cancelled' ? '取り消した' : [clean(wait.ext?.outcome) || '終わった', clean(wait.ext?.note)].filter(Boolean).join(' ');
  const kind = Object.hasOwn(KINDS, wait.ext?.kind ?? '') ? `${KINDS[wait.ext.kind].label} ` : '';
  return { last: `${kind}${clean(wait.title)} → ${result}`, next: clean(wait.then?.instruction) };
}

function actionKindOf(action) {
  if (action.option) return 'option';
  if (action.type === 'close') return 'close';
  if (action.type === 'dismiss') return 'dismiss';
  if (action.type === 'resend') return 'resend';
  if (action.type === 'message') return 'message';
  if (action.outcome === 'approved') return 'approve';
  if (action.outcome === 'changes') return 'changes';
  return 'answer';
}

function assignShortcuts(actions) {
  const used = new Set();
  return actions.map(action => {
    const kind = actionKindOf(action);
    let candidate = null;
    if (kind === 'option') candidate = String((action.place ?? 0) + 1);
    else if (kind === 'approve') candidate = 'a';
    else if (kind === 'changes') candidate = 'c';
    else if (kind === 'answer') candidate = 'r';
    else if (kind === 'dismiss') candidate = 'd';
    else if (kind === 'resend') candidate = 's';
    else if (kind === 'message') candidate = 'm';
    else if (kind === 'close') candidate = 'x';
    const shortcut = candidate && !used.has(candidate) ? candidate : null;
    if (shortcut) used.add(shortcut);
    return {
      id: action.value,
      label: action.label,
      kind,
      shortcut,
      wait_id: action.item.wait?.id ?? null,
      requires_text: Boolean(action.required),
      is_dangerous: kind === 'close',
    };
  });
}

export function buildDetailData(target, { now = Date.now(), past = null, dependencies = null } = {}) {
  if (!target) return null;
  const items = target.items ?? [target];
  const { node, gone, unknown, ended } = target;
  const isAsking = isQuestionTarget(target);
  const waits = gone ? [] : items.filter(({ wait }) => wait);
  const states = gone ? [] : items.filter(({ wait, category }) => !wait && category);
  const unplanned = !gone && waits.length === 0 && isUnplanned(node);

  const heading = target.title ?? node?.title ?? waits.find(({ wait }) => wait.isTitled)?.wait.title ?? (waits.length > 0 ? target.name : target.text ?? target.name);
  const group = target.group ?? GROUP_BY_TIER[target.tier];
  const { name: groupName, icon, color } = GROUPS[group] ?? {};
  const age = ageOf({ due: target.due, since: target.since }, now);
  const status_text = unknown
    ? `${WAITS_UNAVAILABLE}。いまは答えられない`
    : gone
      ? (ended ? `この${ended.question ? '質問' : '確認'}は、ほかで答えられたか閉じられた` : target.label)
      : [
          groupName ? `${icon} ${groupName}` : target.label,
          group === 'closable' ? '' : node?.reason && node.reason !== groupName ? node.reason : items[0]?.label !== groupName ? items[0]?.label : '',
          age,
        ].filter(Boolean).join('  ');
  const status_color = unknown ? 'red' : (color && !gone ? color : null);

  const lines = [];
  const pushKv = (label, value, extra) => {
    if (value) lines.push(kv(label, value, extra));
  };
  const pushSection = itemsList => {
    if (itemsList.length === 0) return;
    if (lines.length > 0) lines.push(blankLine());
    lines.push(...itemsList);
  };

  const mainLines = [];
  if (gone && ended) {
    mainLines.push(kv(ended.question ? '質問' : '確認', ended.question || ended.title));
  }
  const closing = gone || unknown || isAsking ? null : node?.closing;
  if (closing?.isCandidate) {
    mainLines.push(kv('閉じてよい理由', closing.basis));
    mainLines.push(kv('残っているもの', 'なし'));
  }
  if (unplanned && !closing?.isCandidate) {
    mainLines.push(hintLine('再開のきっかけが登録されていない'));
  }

  for (const item of states) {
    if (MESSAGES[item.category] && clean(item.text)) {
      mainLines.push(kv(MESSAGES[item.category], clean(item.text)));
    } else if (!MESSAGES[item.category] && item.category !== 'stopped' && item.category !== 'requested') {
      mainLines.push(noteLine(reasonOf(item, now)));
    }
    if (item.category === 'stopped' && node?.ended && !node.closing?.isCandidate) {
      mainLines.push(kv('PR', `${node.ended}。残りの作業がないか確かめる`));
    }
    const todo = TODO[item.category]?.(node, item);
    if (todo) mainLines.push(kv('次にすること', todo));
  }

  if (items.length === 0 && node?.message) {
    mainLines.push(kv('いましていること', node.message));
  }

  const order = waitOrder(target);
  const headOf = wait => {
    const isResumable = wait.category === 'resumable';
    const number = order.length > 1 ? ` ${order.indexOf(wait.id) + 1}/${order.length}` : '';
    const stale = wait.stale ? '（3日以上待っている）' : '';
    if (wait.question && wait.category === 'human') return [`質問${number}`, `${wait.title}${stale}`];
    if (wait.category === 'human') return [`確認してほしいこと${number}`, `${wait.title}${stale}`];
    if (isResumable) return [`終わったこと${number}`, `${wait.isTitled ? `${wait.title}: ` : ''}${endedText(wait)}`];
    if (wait.kind !== 'time') return [`待っているもの${number}`, `${wait.category === 'watch' ? wait.title : awaitedDetail(wait)}${stale}`];
    const due = new Date(wait.due ?? NaN).getTime();
    const left = due > now ? `あと ${formatLength(due - now)}` : '時刻を過ぎた';
    return [`予定${number}`, Number.isFinite(due) ? `${formatWhen(due)}（${formatZone(due)}、${left}）` : '時刻が分からない'];
  };
  const deliveryLabel = wait => (wait.reply || wait.question ? '回答の送信' : '自動再開');
  const deliveryPlan = ({ question, away, target: to }) => {
    if (!question) return '終わったら指示を送る';
    if (away === 'unpinned') return `${NO_DESTINATION}ため、答えは記録だけになり、どのセッションにも届かない`;
    if (away === 'lost') return `答えは記録しておく。${restoreHint(to.replace(/^session:/, ''))}`;
    return away === 'ended' ? '質問したセッションは終了しているため、答えは記録だけになり、届かない' : '答えると、セッションが待機中のときに届く';
  };

  if (waits.length > 0 && states.length > 0) mainLines.push(blankLine());
  waits.forEach((item, index) => {
    const { wait, name } = item;
    if (index > 0) mainLines.push(blankLine());
    const [hLabel, hVal] = headOf(wait);
    mainLines.push(kv(hLabel, hVal, { bold: wait.category === 'human' }));
    const asked = askedIn(wait);
    if (asked) mainLines.push(kv(asked.label, asked.value));
    if (wait.category === 'human' && wait.options.length > 0) {
      mainLines.push(kv('選択肢', wait.options.map((option, place) => `${place + 1}. ${option}`).join('  ')));
    }
    const isResumable = wait.category === 'resumable';
    const isHuman = wait.category === 'human';
    const isTime = wait.kind === 'time';
    const due = new Date(wait.due ?? NaN).getTime();
    if (isTime && isResumable) {
      mainLines.push(kv('予定', Number.isFinite(due) ? `${formatWhen(due)}（${formatZone(due)}）` : '時刻が分からない'));
    }
    const resultText = [isResumable && !wait.kind ? wait.outcome : '', wait.note].filter(Boolean).join(' ');
    if (resultText) mainLines.push(kv('結果', resultText));
    if (isHuman && !unknown && wait.kind === 'review') mainLines.push(kv('次にすること', '承認するか、変更を依頼する'));
    if (isHuman && !unknown && wait.question) mainLines.push(kv('次にすること', wait.options.length > 0 ? '選択肢を選ぶか、文章で答える' : '文章で答える'));
    if (wait.instruction) mainLines.push(kv(isResumable ? '次にすること' : wait.question ? '答えた後' : '終わったら', wait.instruction));
    if (isTime && isResumable) mainLines.push(noteLine('先に現在の状況を確認する。マージ・リリースなどの許可ではない', { color: 'red' }));
    if (wait.holder) mainLines.push(kv('注意', wait.holder));
    if (wait.resume) {
      const undelivered = wait.resume.notice && Object.hasOwn(UNDELIVERED, wait.resume.state);
      const deliveryText = undelivered
        ? `${UNDELIVERED[wait.resume.state]}${wait.resume.reason ? `（${wait.resume.reason}）` : ''}`
        : (wait.resume.notice || (isResumable || unknown ? '' : deliveryPlan(wait)));
      if (deliveryText) mainLines.push(kv(deliveryLabel(wait), deliveryText, { color: undelivered ? 'red' : null }));
    }
    if ((wait.blockers ?? []).length > 0) mainLines.push(kv('相手', several(wait.blockers.map(named))));
    if (!isTime && !wait.question && !wait.ref.startsWith('review:') && !asked) {
      mainLines.push(kv('対象', wait.ref, { links: linkSpan(wait.ref, wait.link ?? wait.url) }));
    }
    if (wait.url || wait.link) {
      const targetUrl = wait.url || wait.link;
      mainLines.push(kv('URL', targetUrl, { links: linkSpan(targetUrl, targetUrl) }));
    }
    if (wait.check) mainLines.push(kv('自動確認', wait.check.notice || (wait.check.checked ? '終わっていない' : 'まだ確認していない')));
    if (!node && name) {
      mainLines.push(kv('ノード', `${name}（${wait.owner ? '別の所有者の待ち' : wait.away === 'unpinned' ? '宛先のセッションが決まっていない' : '動作中のセッションなし'}）`));
    }
    const isCancelOnly = ['watch', 'planned'].includes(wait.category);
    if (!isCancelOnly && !wait.owner) {
      mainLines.push(kv(isResumable ? '完了にする' : wait.question ? '送らずに閉じる' : '解消する', `hct ${wait.question && !isResumable ? 'answered' : 'ok'} ${wait.short}${isResumable ? ' --done' : ''}`, { dim: true }));
    }
    if (!wait.owner) mainLines.push(kv('取り消す', `hct cancel ${wait.short}`, { dim: true }));
  });

  if (closing && !closing.isCandidate) {
    if (closing.remaining.length > 0) mainLines.push(kv('閉じる前に残っているもの', closing.remaining.map(({ text }) => text).join('、')));
    if (closing.unconfirmed.length > 0) mainLines.push(kv('閉じる前に確認できないもの', closing.unconfirmed.map(({ text }) => text).join('、')));
  }

  if (unplanned) {
    const stopped = new Date(node?.since ?? NaN).getTime();
    if (Number.isFinite(stopped)) mainLines.push(kv('止まってから', `${formatLength(Math.max(0, now - stopped))}（${startTime(stopped, now)}）`));
    const { last, next } = describePast(past?.address === target.address ? past : undefined);
    if (last) mainLines.push(kv('前回の待ち', last));
    if (next) mainLines.push(kv('その次の手順', next));
  }

  if (items.length === 1 && !node && waits.length === 0) {
    if (target.ref) mainLines.push(kv('対象', target.ref));
    if (target.waiting?.length > 0) mainLines.push(kv('待っている', target.waiting.join('、')));
    if (target.url || target.link) mainLines.push(kv('URL', target.url || target.link));
  }

  pushSection(mainLines);

  const relLines = [];
  if (node) {
    for (const { label, value, links } of collectLinkLines(node)) {
      relLines.push(kv(label, value, { links }));
    }
  }
  const holds = target.holds ?? [];
  if (holds.length > 0) relLines.push(kv('止めている作業', several(holds.map(named))));
  const waiting = dependencies && node
    ? [...new Map(dependencies.edges.filter(({ from }) => from.node?.address === node.address).map(({ to }) => [to.key, to.node ?? to])).values()].filter(party => !holds.includes(party))
    : [];
  if (waiting.length > 0) relLines.push(kv('この作業を待つ', several(waiting.map(named))));
  if (node?.parent) relLines.push(kv('親', named(node.parent)));
  for (const child of (node?.children ?? []).slice(0, MAX_RELATIVES)) {
    relLines.push(kv('子', `${named(child)}  ${child.reason}`));
  }
  if ((node?.children?.length ?? 0) > MAX_RELATIVES) {
    relLines.push(kv('子', `ほか ${node.children.length - MAX_RELATIVES}件`));
  }
  pushSection(relLines);

  const sessionLines = [];
  if (target.address && !gone) {
    sessionLines.push(kv('セッション', `${target.name}（${target.address}）${[node?.agent, node?.place].filter(Boolean).map(part => `  ${part}`).join('')}`));
    if (node?.seat) sessionLines.push(kv('理由と操作', `hct why ${node.slug}`));
    sessionLines.push(kv('開く', attachCommand(target.address)));
    sessionLines.push(hintLine('o で開くか、別のペインで実行する（離れるときは Ctrl+\\ かペインを閉じる）'));
    if (node?.status === 'blocked') {
      sessionLines.push(noteLine('許可か質問への回答を待っているため、ここからは送れない。開いて答える', { color: 'yellow' }));
    }
  }
  const link = node ? firstUrl(node) : '';
  const hasLink = waits.some(({ wait }) => [wait.url, wait.link].includes(link))
    || Boolean(node?.links?.url?.some(entry => entry.url === link));
  if (link && !hasLink) {
    sessionLines.push(kv('URL', link, { links: linkSpan(link, link) }));
  }
  const source = target.titleSource ?? node?.titleSource;
  if (source && !gone && TITLE_SOURCES[source]) sessionLines.push(kv('題名の出所', TITLE_SOURCES[source], { dim: true }));
  pushSection(sessionLines);

  const actions = assignShortcuts(actionsFor(target));
  return { heading, status_text, status_color, lines, actions };
}

function searchTextOf(target, extra = []) {
  const parts = [
    target.title,
    target.name,
    target.address,
    target.node?.slug,
    target.node?.agent,
    target.node?.place,
    target.reason,
    target.problem,
    ...extra,
  ];
  for (const item of target.items ?? []) {
    if (item.wait) {
      parts.push(item.wait.title, item.wait.question, item.wait.ref, item.wait.note, item.wait.instruction);
    }
    if (item.text) parts.push(item.text);
  }
  if (target.node) {
    for (const { value } of linkLines(target.node, v => v)) parts.push(value);
  }
  return parts.filter(Boolean).join(' ').toLowerCase();
}

function subtitleOf({ node, name, title, absent }) {
  const place = node?.place && ![node.slug, name].includes(node.place) ? node.place : '';
  const lead = absent ? [absent] : [];
  const parts = [...lead, showsName(title, name) ? '' : name, node?.agent, place].filter(Boolean);
  return parts.join(' · ');
}

function countsData({ waitsKnown, terminalsKnown, approvalsProblem }, entries) {
  const counts = countEntries(entries);
  const known = {
    user: waitsKnown && terminalsKnown ? (approvalsProblem ? '+?' : '') : (waitsKnown || terminalsKnown ? '+?' : null),
    resumable: waitsKnown ? '' : null,
    stopped: terminalsKnown ? (waitsKnown ? '' : '+?') : null,
    waiting: waitsKnown ? '' : null,
    running: terminalsKnown ? '' : null,
    closable: terminalsKnown && waitsKnown ? '' : null,
  };
  return Object.entries(known).map(([key, suffix]) => {
    const info = GROUPS[key];
    const value = suffix === null ? '?' : `${counts[key]}${suffix}`;
    return { key, icon: info.icon, name: info.name, short: info.short, value, color: info.color ?? null, dim: value === '0' };
  });
}

const limitsTextOf = ({ limits = [] }, now) => (limits.length > 0 ? `利用上限: ${limits.map(found => `${clean(limitName(found))} ${limitText(found, now)}`).join('、')}` : '');

function alertsData(board, { errors }) {
  const list = [];
  if (errors.waits) list.push({ text: `${WAITS_UNAVAILABLE}（SurrealDB）`, color: 'red', bold: true, dim: false });
  if (errors.hc) list.push({ text: board.terminalsKnown ? HC_UNAVAILABLE : SESSIONS_UNAVAILABLE, color: 'red', bold: true, dim: false });
  if (board.approvalsProblem) list.push({ text: approvalsText(board), color: 'red', bold: true, dim: false });
  if (lostText(board)) list.push({ text: lostText(board), color: 'red', bold: false, dim: false });
  if (board.watcher) list.push({ text: board.watcher, color: 'red', bold: false, dim: false });
  return list;
}

function toggleItem(outside) {
  if (!outside?.count) return [];
  return [{
    title: null,
    color: null,
    dim: true,
    items: [{
      key: TOGGLE_UNMANAGED,
      group: 'toggle',
      icon: '',
      color: null,
      lead: '',
      title: unmanagedText(outside),
      subtitle: '',
      reason: '',
      problem: '',
      more: '',
      right_tags: [],
      search_text: '',
      is_actionable: false,
      can_open: false,
      address: null,
      created_ms: null,
      detail: null,
    }],
  }];
}

function workTab(board, entries, { now, past }) {
  const sections = Object.entries(GROUPS).flatMap(([group, { name, icon, color }]) => {
    const mine = entries.filter(entry => entry.group === group);
    if (mine.length === 0) return [];
    return [{
      title: `${name} ${mine.length}`,
      color: color ?? null,
      dim: false,
      items: mine.map(entry => ({
        key: entry.key,
        group: entry.group,
        icon,
        color: color ?? null,
        lead: '',
        title: entry.title,
        subtitle: subtitleOf(entry),
        reason: entry.reason,
        problem: entry.problem,
        more: entry.more > 0 ? `（ほか ${entry.more}件）` : '',
        right_tags: [entry.holds.length > 0 ? `ほか${entry.holds.length}件を止めている` : '', ageOf(entry, now)].filter(Boolean),
        search_text: searchTextOf(entry),
        is_actionable: ACTIONABLE_GROUPS.has(entry.group),
        can_open: Boolean(entry.address),
        address: entry.address ?? null,
        created_ms: entry.node?.created ?? null,
        detail: buildDetailData(entry, { now, past, dependencies: board.dependencies }),
      })),
    }];
  });
  return {
    id: 'work',
    label: `作業 ${entries.length}`,
    empty_message: '止まっているものはない',
    empty_is_error: false,
    sections: [...sections, ...toggleItem(board.outside)],
  };
}

function questionsTab(board, entries, { now, past }) {
  if (!board.waitsKnown) {
    return {
      id: 'questions',
      label: '質問 ?',
      empty_message: `質問は不明（${WAITS_UNAVAILABLE}）`,
      empty_is_error: true,
      sections: [],
    };
  }
  const groups = questionGroups(entries);
  const count = groups.reduce((total, g) => total + g.length, 0);
  const sections = groups.map(group => ({
    title: null,
    color: null,
    dim: false,
    items: group.map(entry => {
      const [{ wait }] = entry.items;
      const state = entry.absent || (entry.node?.status === 'working' ? '作業中' : '');
      const work = entry.title === wait.title ? entry.name : entry.title;
      const name = showsName(work, entry.name) ? '' : ` · ${entry.name}`;
      return {
        key: entry.key,
        group: entry.group,
        icon: '?',
        color: GROUPS.user.color,
        lead: '',
        title: wait.question || `確認: ${wait.title}`,
        subtitle: `${work}${name}${state ? ` · ${state}` : ''}`,
        reason: wait.options.length > 0 ? `選択肢 ${wait.options.length}件` : (wait.kind === 'review' ? '承認 / 変更依頼' : '自由回答'),
        problem: wait.notice || '',
        more: '',
        right_tags: [ageOf(entry, now)].filter(Boolean),
        search_text: searchTextOf(entry),
        is_actionable: true,
        can_open: Boolean(entry.address),
        address: entry.address ?? null,
        created_ms: entry.node?.created ?? null,
        detail: buildDetailData(entry, { now, past, dependencies: board.dependencies }),
      };
    }),
  }));
  return {
    id: 'questions',
    label: `質問 ${count}`,
    empty_message: '答えを待っている質問はない',
    empty_is_error: false,
    sections,
  };
}

function dependenciesTab(board, entries, targets, { now, past }) {
  const { dependencies, urlOf } = board;
  if (dependencies.unknown) {
    return {
      id: 'dependencies',
      label: '依存 ?',
      empty_message: unknownDependencies(dependencies),
      empty_is_error: true,
      sections: [],
    };
  }
  const lines = chainLines(dependencies);
  const edgeCount = dependencies.edges.filter(({ from }) => from.type !== 'external').length;
  const options = { mark: v => v, urlOf, now };
  const groupOf = party => entries.find(({ node, items }) => (party.node ? node?.address === party.node.address : items.some(({ wait }) => wait && wait.id === party.waitId)))?.group ?? (party.node && nodeEntry(party.node, now).group);

  const items = lines.map(line => {
    const { party } = line;
    const target = targets.get(line.key) ?? null;
    if (line.type === 'cycle') {
      const text = `互いに待っている: ${line.members.map(member => partyName(member, options)).join('・')}`;
      return {
        key: line.key,
        group: 'cycle',
        icon: '!',
        color: 'red',
        lead: '',
        title: text,
        subtitle: '',
        reason: '',
        problem: '',
        more: '',
        right_tags: [],
        search_text: text.toLowerCase(),
        is_actionable: true,
        can_open: false,
        address: null,
        created_ms: null,
        detail: null,
      };
    }
    const name = partyName(party, options);
    const title = party.node?.title ?? name;
    const group = groupOf(party) ?? 'waiting';
    const info = GROUPS[group] ?? { icon: '·', color: null };
    const absent = party.type !== 'wait' ? '' : party.owner ? '別の所有者' : 'セッションなし';
    const subtitle = line.type === 'root'
      ? [showsName(title, name) ? '' : name, absent, party.node?.reason].filter(Boolean).join(' · ')
      : [showsName(title, name) ? '' : name, `${edgeText(line.edge, options)}を待つ`, line.again ? '（既出）' : absent].filter(Boolean).join(' · ');
    return {
      key: line.key,
      group,
      icon: info.icon,
      color: info.color ?? null,
      lead: line.type === 'edge' ? line.lead : '',
      title,
      subtitle,
      reason: '',
      problem: '',
      more: '',
      right_tags: line.type === 'root' ? [`${line.count}件が待つ`] : [],
      search_text: target ? searchTextOf(target, [subtitle]) : `${title} ${subtitle}`.toLowerCase(),
      is_actionable: ACTIONABLE_GROUPS.has(group),
      can_open: Boolean(target?.address),
      address: target?.address ?? null,
      created_ms: target?.node?.created ?? null,
      detail: buildDetailData(target, { now, past, dependencies }),
    };
  });

  return {
    id: 'dependencies',
    label: `依存 ${edgeCount}`,
    empty_message: 'ほかのセッションを止めているものはない',
    empty_is_error: false,
    sections: items.length > 0 ? [{ title: '上の作業が終わると、下の作業が進む', color: null, dim: true, items }] : [],
  };
}

function treeTab(board, entries, targets, { now, past }) {
  const groups = new Map(entries.filter(({ node }) => node).map(({ node, group }) => [node.address, group]));
  const mapRows = roots => treeLines(roots).map(({ node, lead }) => {
    const key = `n:${node.address}`;
    const target = targets.get(key) ?? nodeEntry(node, now, key);
    const group = groups.get(node.address) ?? target.group;
    const info = GROUPS[group] ?? { icon: '·', color: null };
    return {
      key,
      group,
      icon: info.icon,
      color: info.color ?? null,
      lead,
      title: node.title,
      subtitle: [showsName(node.title, node.name) ? '' : node.name, node.agent, node.reason, node.note].filter(Boolean).join(' · '),
      reason: '',
      problem: '',
      more: '',
      right_tags: [],
      search_text: searchTextOf(target),
      is_actionable: ACTIONABLE_GROUPS.has(group),
      can_open: Boolean(node.address),
      address: node.address,
      created_ms: node.created ?? null,
      detail: buildDetailData(target, { now, past, dependencies: board.dependencies }),
    };
  });
  const managed = mapRows(board.roots.filter(root => root.inTree));
  const outside = mapRows(board.roots.filter(root => !root.inTree));
  const sections = [];
  if (managed.length > 0) sections.push({ title: '親のセッションの下に、子のセッションを並べる', color: null, dim: true, items: managed });
  if (outside.length > 0) sections.push({ title: '未管理', color: null, dim: false, items: outside });
  sections.push(...toggleItem(board.outside));
  return {
    id: 'tree',
    label: `ツリー ${managed.length + outside.length}`,
    empty_message: 'ツリーに加えたセッションはない',
    empty_is_error: false,
    sections,
  };
}

const OSC8 = /\u001b\]8;;([!-~]+)\u001b\\([^\u0000-\u001f\u007f-\u009f]*)\u001b\]8;;\u001b\\/gu;

function extractOsc8(text) {
  const links = [];
  let plain = '';
  let last = 0;
  for (const match of text.matchAll(OSC8)) {
    plain += text.slice(last, match.index) + match[2];
    const safe = trustedUrl(match[1]);
    if (safe && match[2]) links.push({ text: match[2], url: safe });
    last = match.index + match[0].length;
  }
  plain += text.slice(last);
  return { plain, links };
}

function collectLinkLines(node) {
  return linkLines(node, hyperlink).map(({ kind, label, value }) => {
    const { plain, links } = extractOsc8(value);
    const formatted = kind === 'url' ? plain.replaceAll('、', '\n') : plain;
    return { kind, label, value: formatted, links };
  });
}

export function buildSnapshot(board, { revision = 1, now = Date.now(), errors = {}, showUnmanaged = false, past = null, links = false, entries = buildEntries(board, now), openDetail = null } = {}) {
  const applyOrder = target => {
    if (!target || !openDetail?.order || openDetail.order.length <= 1) return target;
    const orderSet = new Set(openDetail.order);
    const waits = (target.items ?? [target]).filter(({ wait }) => wait);
    if (target.key === openDetail.key || waits.some(({ wait }) => orderSet.has(wait.id))) {
      return { ...target, order: openDetail.order };
    }
    return target;
  };
  const pinnedEntries = openDetail?.order?.length > 1 ? entries.map(applyOrder) : entries;
  const targets = indexTargets(board, pinnedEntries);
  if (openDetail?.order?.length > 1) {
    for (const [k, target] of targets.entries()) {
      const updated = applyOrder(target);
      if (updated !== target) targets.set(k, updated);
    }
  }
  const tabs = [
    workTab(board, pinnedEntries, { now, past }),
    questionsTab(board, pinnedEntries, { now, past }),
    dependenciesTab(board, pinnedEntries, targets, { now, past }),
    treeTab(board, pinnedEntries, targets, { now, past }),
  ];
  return {
    snapshot: {
      revision,
      links_enabled: Boolean(links),
      counts: countsData(board, entries),
      alerts: alertsData(board, { errors }),
      limits_text: limitsTextOf(board, now),
      show_unmanaged: showUnmanaged,
      unmanaged_count: board.outside?.count ?? 0,
      unmanaged_label: board.outside?.count ? unmanagedText(board.outside) : '',
      tabs,
    },
    entries,
    targets,
  };
}

export function buildPromptPayload(requestId, options, { isClose = false, fixedBody = null, draft = '', optionPrefix = null } = {}) {
  const words = options.words ?? {};
  const mode = isClose ? 'close_confirm' : options.fixed ? 'confirm' : 'input';
  const about = (options.about?.(false) ?? []).map(([label, value]) => [String(label), String(value)]);
  const aboutConfirm = (options.about?.(true) ?? []).map(([label, value]) => [String(label), String(value)]);
  return {
    request_id: requestId,
    mode,
    title: options.title ?? '',
    confirm_title: words.confirm ?? '送る前の確認',
    submit_label: words.submit ?? '送る',
    sending_label: words.sending ?? '送信中…',
    waiting_hint: words.waiting ?? '',
    empty_label: words.empty ?? '（文章なし）',
    locked_hint: words.locked ?? '',
    armed_hint: words.armed ?? '',
    about,
    about_confirm: aboutConfirm,
    warning: options.warning?.() ?? '',
    initial_text: draft || options.text || '',
    whole_preview_prefix: optionPrefix,
    fixed_body: fixedBody,
    required: Boolean(options.required),
    max_chars: Number(options.limit) || 0,
    count_chars: words.count !== false,
  };
}
