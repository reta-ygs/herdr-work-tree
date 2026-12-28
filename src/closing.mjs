import { inspectWork, worktreeOf } from './folder.mjs';
import { currentFolders } from './hc.mjs';
import { responsibleFor, slugInRef } from './dependencies.mjs';
import { issueInRef, kindOf } from './kinds.mjs';
import { GROUPS, REPORTED, shortRef } from './entries.mjs';
import { isTrusted, ownIssues, ownPullRequests, workspaceOf } from './links.mjs';
import { sliceOf } from './nodes.mjs';
import { jobsOf } from './resume.mjs';
import { clean } from './text.mjs';
import { slugOf } from './tree.mjs';
import { isMeantFor, workRef } from './waits.mjs';

const FRESH_MS = 60_000;
const USABLE_MS = 3 * 60_000;
const PARALLEL = 2;
const COMMAND_MS = 5_000;
const MAX_NAMES = 3;
const INSPECT_LIMIT_MS = 10_000;
const ENDED = { MERGED: 'マージ済み', CLOSED: 'クローズ済み' };
const LOOKING = ['pending', 'unchecked'];
const BUSY_STATES = { working: '作業中', blocked: '許可か質問への回答待ち', error: 'エラーで停止中' };
const SHARED_FOLDER_KEYS = new Set(['changes', 'unpushed', 'left', 'stash']);

export const isIdleAgent = node => Boolean(node?.agent) && ['idle', 'done'].includes(node.status);
export const isCoordinator = node => node?.role === 'coordinator' || node?.slug === 'coord';
export const isClosable = (node, self = process.env.HC_TERMINAL_ID) => isIdleAgent(node) && !isCoordinator(node) && node.address !== self;
const isManagedChildSeat = node => Boolean(
  node?.managed
  && !isCoordinator(node)
  && node.seat?.kind === 'seat'
  && node.seat.phase === 'running'
  && !node.seat.swapping
  && !node.seat.empty
  && !node.seat.markerProblem
  && node.parent?.slug,
);

export function compareIdentity(before, after) {
  const differs = (...names) => names.some(name => before[name] !== after[name]);
  if (differs('core', 'address', 'created_ms')) return ['セッションが別のものになった'];
  return [
    ...(differs('agent', 'app', 'pid', 'isSeat') ? ['エージェントが入れ替わった'] : []),
    ...(differs('session') ? ['会話が変わった'] : []),
    ...(before.state !== after.state && BUSY_STATES[after.state] ? [`エージェントが${BUSY_STATES[after.state]}になった`] : differs('state', 'turn', 'changed') ? ['確認の画面を開いた後に、エージェントが動いた'] : []),
    ...(differs('slug', 'cwd') ? ['名前かフォルダーが変わった'] : []),
  ];
}

export function compareJobs(before, after) {
  if (before && !after) return ['動いているプロセスを確認できない'];
  const keys = jobs => (jobs ?? []).map(({ pid, start }) => `${pid}:${start}`).sort().join();
  return keys(before) === keys(after) ? [] : ['動いているプロセスが入れ替わった'];
}

const named = list => `${list.slice(0, MAX_NAMES).join('、')}${list.length > MAX_NAMES ? `、ほか ${list.length - MAX_NAMES}件` : ''}`;
const prName = ({ ref }) => `PR ${shortRef(`pr:${clean(ref)}`)}`;

export const markOf = terminal => (terminal && Number.isInteger(terminal.turn) && terminal.created_ms ? {
  address: terminal.address, created_ms: terminal.created_ms, turn: terminal.turn + Number(terminal.status?.state === 'working'),
} : null);

const isHere = (node, session) => session?.address === node.address && session.created_ms === node.created;

const isQuietSince = ({ session }, node) => isHere(node, session) && Number.isInteger(node.turn) && node.turn <= session.turn;
const isElsewhere = ({ session }, node) => Boolean(session) && !isHere(node, session);

function issueReport(node, link, reports) {
  const own = workspaceOf(link);
  const same = reports.flatMap(report => {
    const { key, workspace } = issueInRef(report.ref) ?? {};
    return key === link.ref ? [{ report, workspace: workspace?.toLowerCase() ?? null }] : [];
  });
  const isAlone = new Set([...node.workspacesOf(link.ref), own, ...same.map(({ workspace }) => workspace)].filter(Boolean)).size < 2;
  const here = same.filter(({ report, workspace }) => isHere(node, report.session) && (!workspace || !own || workspace === own));
  const isExact = ({ workspace }) => isAlone || (Boolean(own) && workspace === own);
  const [exact, vague] = [here.find(isExact)?.report, here.find(found => !isExact(found))?.report];
  return vague && !(exact?.time >= vague.time) ? { isVague: true } : { report: exact };
}

function reportedDone(node, reports) {
  const own = node.slug && reports.find(({ ref }) => ref === `work:${node.slug}`);
  if (own && (own.time >= node.created || isHere(node, own.session))) return { done: own.outcome === 'done' ? own : null };
  const issues = ownIssues(node);
  const manual = issues.filter(({ source }) => source === 'manual');
  const active = manual.length > 0 ? issues.filter(({ candidate }) => !candidate) : issues;
  if (active.length === 0 || active.some(({ candidate }) => candidate)) return {};
  const found = active.map(link => issueReport(node, link, reports));
  if (found.some(({ isVague }) => isVague)) return { isVague: true };
  return { done: found.every(({ report }) => report?.outcome === 'done') ? found.map(({ report }) => report).toSorted((a, b) => b.time - a.time)[0] : null };
}

const isLookedUp = ({ lookup }) => ['known', 'skipped'].includes(lookup.status);

function finishOf(node, { reports, folder, sharers }) {
  const doubts = [];
  const { done, isVague } = reports ? reportedDone(node, reports) : {};
  if (done && isQuietSince(done, node)) return { basis: `${REPORTED}（hct done）`, isReported: true };
  if (done) doubts.push(isElsewhere(done, node) ? '完了の報告は、別のセッションのもの' : done.session ? '完了を報告した後にも動いている' : '完了を報告した後に動いていないと確認できない');
  if (isVague) doubts.push('完了の報告が、どの Linear ワークスペースの Issue のものか分からない');
  const reported = node.seat?.unread ? null : node.seat?.reported;
  if (reported && isQuietSince(reported, node)) return { basis: '結果を報告し、読まれている', isReported: true };
  if (reported) doubts.push('結果を報告した後に動いていないと確認できない');
  if (node.seat?.problem) doubts.push('報告された結果を読めない');
  else if (node.seat?.unread) doubts.push('報告された結果をまだ読んでいない');

  const own = ownPullRequests(node);
  if (own.length > 0 && own.every(({ state }) => Object.hasOwn(ENDED, state ?? '') && isTrusted(node, state))) {
    const isLast = own.some(({ ended }) => ended > node.stopped);
    if (!isLast) doubts.push('PR が終わった後に動いていないと確認できない');
    else if (sharers.length > 0 && own.some(({ source }) => source === 'branch')) doubts.push(`同じフォルダーを ${named(sharers)} も使っていて、どちらの PR か分からない`);
    else if (folder?.status === 'known' && !folder.isIncluded) doubts.push('最後のコミットが、終わった PR に入っていると確認できない');
    else return { basis: own.length === 1 ? `${prName(own[0])} が${ENDED[own[0].state]}` : `PR ${own.length}件がすべてマージ済みかクローズ済み` };
  }
  if (own.length === 0 && node.links.pr.some(({ candidate }) => candidate)) doubts.push('PR は推測で、この作業のものと確認できない');
  if (!reports) doubts.push('完了の報告を取得できない');
  if (doubts.length > 0) return { doubt: doubts.join('、') };
  return { doubt: own.length > 0 ? '完了の報告がない' : isLookedUp(node) ? 'PR も完了の報告もない' : 'PR を確認できず、完了の報告もない' };
}

function waitItems(node, waits) {
  const mine = waits.filter(wait => isMeantFor(wait, { ...node, previous: node.seat?.previous }));
  const groups = [
    ['question', '答えていない質問', wait => wait.state === 'waiting' && kindOf(wait) === 'question'],
    ['wait', '終わっていない待ち', wait => wait.state === 'waiting' && kindOf(wait) !== 'question'],
    ['resumable', '後続作業が済んでいない待ち', wait => wait.state !== 'waiting'],
  ];
  const list = groups.flatMap(([key, label, wanted]) => {
    const found = mine.filter(wanted);
    return found.length > 0 ? [{ key, text: `${label}が ${found.length}件: ${named(found.map(({ title, wait_id: id }) => clean(title) || clean(id)))}` }] : [];
  });
  const others = Map.groupBy(waits.filter(wait => workRef(wait) && !mine.includes(wait)), workRef);
  for (const [ref, { length }] of others) {
    if (responsibleFor(ref, [node]).nodes.length === 0) continue;
    const name = clean(ref.replace(/^\w+:/, ''));
    list.push({ key: 'awaited', text: `${slugInRef(ref) ? 'この作業の' : `Issue ${name} の`}完了を待つ登録が ${length}件（伝えるなら hct done ${name}）` });
  }
  return list;
}

export function childrenOf({ address, slug }, terminals, seats) {
  const live = terminals.filter(terminal => terminal.state === 'live');
  const found = new Map();
  const add = parent => {
    for (const terminal of live) {
      const label = terminal.labels?.['tree.parent'];
      const isChild = label ? Boolean(parent.slug) && label === parent.slug : terminal.parent === parent.address;
      if (!isChild || terminal.address === address || found.has(terminal.address)) continue;
      found.set(terminal.address, slugOf(terminal) ? clean(slugOf(terminal)) : [terminal.address, clean(terminal.name)].filter(Boolean).join(' '));
      if (!slugOf(terminal)) add({ address: terminal.address, slug: null });
    }
  };
  add({ address, slug });
  return [...new Set([...found.values(), ...(slug ? seats.filter(({ parent }) => parent === slug).map(seat => seat.slug) : [])])];
}

function folderItems(folder, sharers, isWanted) {
  const unsure = text => ({ remaining: [], unconfirmed: [{ key: 'folder', text }] });
  if (!folder) return unsure(`フォルダーの変更（${isWanted ? '確認中' : '詳細を開くと確認する'}）`);
  if (folder.status === 'missing') return unsure('フォルダーの変更（フォルダーがない）');
  if (folder.status === 'outside') return unsure('フォルダーの変更（Git のリポジトリではない）');
  if (folder.status !== 'known') return unsure('フォルダーの変更（Git の状態を取得できない）');
  const { changes, hasFilters, stashes, unclaimed, unpushed, leftBehind, isInterrupted, hasSubmodules } = folder;
  const shared = sharers.length > 0 ? `（同じフォルダーを ${named(sharers)} も使っている）` : '';
  return {
    remaining: [
      ...(changes > 0 && !hasFilters ? [{ key: 'changes', text: `コミットしていない変更が ${changes}件${shared}` }] : []),
      ...(unpushed > 0 ? [{ key: 'unpushed', text: `push していないコミットが ${unpushed}件${shared}` }] : []),
      ...(leftBehind?.count > 0 ? [{ key: 'left', text: `切り替える前のブランチなどに、push していないコミットが ${leftBehind.count}件（${named(leftBehind.names.map(clean))}）${shared}` }] : []),
      ...(stashes > 0 ? [{ key: 'stash', text: `git stash に退避した変更が ${stashes}件${shared}` }] : []),
      ...(isInterrupted ? [{ key: 'operation', text: '途中の git 操作（rebase・merge など）' }] : []),
    ],
    unconfirmed: [
      ...(changes > 0 && hasFilters ? [{ key: 'changes', text: `コミットしていない変更（Git のフィルターを動かさずに比べると ${changes}件）` }] : []),
      ...(hasSubmodules ? [{ key: 'submodules', text: 'サブモジュールの中の変更' }] : []),
      ...(unclaimed > 0 ? [{ key: 'unclaimed', text: `どのブランチのものか分からない git stash が ${unclaimed}件` }] : []),
      ...(leftBehind ? [] : [{ key: 'left', text: '切り替える前のブランチのコミット（移動の記録を読めない）' }]),
    ],
  };
}

export const jobsText = jobs => named([...Map.groupBy(jobs, ({ name }) => name)].map(([name, list]) => (list.length > 1 ? `${name} ${list.length}個` : name)));

export function judge(node, { waits, reports = null, terminals, seats = [], unreadable = [], folder, jobs, sharers = [], dependencies = null, isWanted = false }) {
  const remaining = [];
  const unconfirmed = [];
  const { basis, doubt, isReported = false } = finishOf(node, { reports, folder, sharers });
  const early = finishOf(node, { reports, sharers: [] });

  if (waits) remaining.push(...waitItems(node, waits));
  else unconfirmed.push({ key: 'waits', text: '質問と待ち（待ち情報を取得できない）' });
  if (terminals) {
    const children = childrenOf(node, terminals, seats);
    if (children.length > 0) remaining.push({ key: 'children', text: `子のセッション: ${named(children)}` });
  } else unconfirmed.push({ key: 'children', text: '子のセッション（hc に接続できない）' });
  if (unreadable.length > 0) unconfirmed.push({ key: 'records', text: `子の席（${named(unreadable)} の記録を読めない）` });
  if (node.slug && !node.seat) unconfirmed.push({ key: 'result', text: '報告された結果（セッションの記録がまだない）' });
  else if (node.seat?.problem) unconfirmed.push({ key: 'result', text: '報告された結果（読めない）' });
  else if (node.seat?.unread) remaining.push({ key: 'result', text: `読んでいない結果（hct result ${node.slug}）` });
  if (node.starting || (node.seat && (node.seat.phase !== 'running' || node.seat.swapping))) remaining.push({ key: 'phase', text: '起動・差し替え・終了の途中の操作' });
  if (node.seat?.limit) remaining.push({ key: 'limit', text: '利用上限で止まった作業' });
  if (node.approvals) remaining.push(...node.approvals.map(({ id, name }) => ({ key: 'approval', id, text: `${name} の承認待ち` })));
  else unconfirmed.push({ key: 'approval', text: '承認待ち（hct の設定を確認できない）' });

  const own = ownPullRequests(node);
  const unsure = own.filter(({ state }) => !state || !isTrusted(node, state));
  const open = own.filter(({ state }) => state === 'OPEN');
  if (unsure.length > 0) unconfirmed.push({ key: 'pr', text: `PR の状態（${named(unsure.map(prName))}）` });
  else if (own.length === 0 && !isLookedUp(node)) {
    unconfirmed.push({ key: 'pr', text: `PR の状態（${LOOKING.includes(node.lookup.status) ? '確認中' : 'Git か GitHub を確認できない'}）` });
  } else if (open.length > 0 && !basis) remaining.push({ key: 'pr', text: `開いている PR: ${named(open.map(prName))}` });
  const needsFolder = Boolean(early.basis) && remaining.length === 0 && unconfirmed.length === 0;
  if (!basis) unconfirmed.push({ key: 'finish', text: `作業が終わったか（${doubt}）` });

  const left = folderItems(folder, sharers, needsFolder || isWanted);
  const jobRemaining = jobs?.length > 0 ? [{ key: 'jobs', text: `動いているプロセスが ${jobs.length}件: ${jobsText(jobs)}` }] : [];
  const jobUnconfirmed = !jobs && folder ? [{ key: 'jobs', text: '動いているプロセス（確認できない）' }] : [];
  const ownDone = node.slug && reports?.find(({ ref }) => ref === `work:${node.slug}`);
  const isOwnDone = Boolean(ownDone && ownDone.outcome === 'done' && isQuietSince(ownDone, node));
  const hasDependency = !dependencies
    || Boolean(dependencies.unknown)
    || Boolean(dependencies.edges?.some(({ from, to }) => from.node?.address === node.address || to.node?.address === node.address));
  const canSeparateShared = isIdleAgent(node)
    && isManagedChildSeat(node)
    && isOwnDone
    && Boolean(basis)
    && sharers.length > 0
    && folder?.status === 'known'
    && !folder.isInterrupted
    && !hasDependency
    && remaining.length === 0
    && unconfirmed.length === 0
    && jobRemaining.length === 0
    && jobUnconfirmed.length === 0
    && left.unconfirmed.length === 0
    && left.remaining.length > 0
    && left.remaining.every(({ key }) => SHARED_FOLDER_KEYS.has(key));
  const notices = canSeparateShared ? left.remaining : [];
  if (!canSeparateShared) remaining.push(...left.remaining);
  unconfirmed.push(...left.unconfirmed);
  remaining.push(...jobRemaining);
  unconfirmed.push(...jobUnconfirmed);
  const isCandidate = remaining.length === 0 && unconfirmed.length === 0;
  const isAutoClosable = isCandidate && notices.length === 0;
  const stillOpen = open.length > 0 ? `（${named(open.map(prName))} は開いている）` : '';
  const basisText = isCandidate ? `${basis}${stillOpen}` : '';
  const noticeText = notices.length > 0 ? `共有フォルダーの注意: ${notices.map(({ text }) => text).join('、')}。閉じてもフォルダーと変更は消さない` : '';
  const reason = !isCandidate ? '' : notices.length > 0 ? `${basisText}。この席の未処理作業はない（${noticeText}）` : `${basisText}。残っているものはない`;
  return { isCandidate, isAutoClosable, needsFolder, isReported, restsOnPull: Boolean(basis) && !isReported, basis: basisText, reason, remaining, unconfirmed, notices };
}

const flatten = nodes => nodes.flatMap(node => [node, ...flatten(node.children)]);

export const known = ({ waits, reports, terminals, seats, errors = {} }) => ({
  waits, reports, terminals: errors.hc ? null : terminals, seats: seats?.open, unreadable: seats?.unreadable,
});

export function judgeAll(board, facts, { read = () => ({}), isShown = () => false, isAsked = () => true, self }) {
  const wanted = flatten(board.roots).filter(node => isClosable(node, self) && isAsked(node)).filter(node => {
    const isWanted = isShown(node);
    node.closing = judge(node, { ...facts, ...read(node), dependencies: board.dependencies, isWanted });
    if (node.closing.isCandidate) node.reason = GROUPS.closable.name;
    else if (node.closing.isReported && node.unexplained && !node.unknown && !node.ended) node.reason = REPORTED;
    return node.closing.needsFolder || isWanted;
  });
  for (const item of board.items) if (item.category === 'stopped' && item.node.reason === REPORTED) item.label = REPORTED;
  return wanted;
}

export async function judgeNow(board, facts, only = null) {
  const options = { self: null, ...(only && { isShown: () => true, isAsked: node => node === only }) };
  const all = judgeAll(board, facts, options);
  if (all.length === 0) return;
  const places = await currentFolders(facts.terminals ?? []);
  const inspector = createInspector();
  let timer;
  await Promise.race([inspector.refresh(all, facts.terminals ?? [], places), new Promise(resolve => { timer = setTimeout(resolve, INSPECT_LIMIT_MS); })]);
  clearTimeout(timer);
  inspector.stop();
  judgeAll(board, facts, { ...options, read: node => inspector.read(node, places.get(node.address)) });
}

const sinceOf = ({ created, seat }) => Math.min(created ?? 0, ...(seat?.previous ?? []).map(({ created_ms: at }) => at));
export const headsOf = node => ownPullRequests(node).filter(({ state, head }) => Object.hasOwn(ENDED, state ?? '') && head).map(({ head }) => head);

export function findSharers(address, cwd, terminals, places) {
  const top = cwd && worktreeOf(cwd);
  if (!top) return [];
  return terminals.filter(terminal => terminal.address !== address
    && terminal.state === 'live'
    && terminal.status
    && terminal.status.app !== 'seat'
    && places.get(terminal.address)
    && worktreeOf(places.get(terminal.address)) === top)
    .map(terminal => clean(slugOf(terminal)) || terminal.address);
}

export function jobsIn(terminal, find = jobsOf) {
  try {
    const slug = slugOf(terminal);
    return find(terminal.pid, terminal.status.app, { slice: slug && sliceOf(slug), isSeat: Boolean(terminal.labels?.['seat.launch']) });
  } catch {
    return null;
  }
}

export function createInspector({ inspect = inspectWork, findJobs = jobsOf, now = Date.now } = {}) {
  const abort = new AbortController();
  const found = new Map();
  const keyOf = (node, cwd) => JSON.stringify([node.address, node.created, node.stopped, cwd, headsOf(node)]);
  const ageOf = (node, cwd) => now() - (found.get(keyOf(node, cwd))?.at ?? -Infinity);
  return {
    read: (node, cwd, terminals, places) => {
      if (ageOf(node, cwd) >= USABLE_MS) return { sharers: [] };
      const entry = found.get(keyOf(node, cwd));
      return terminals && places ? { ...entry, sharers: findSharers(node.address, cwd, terminals, places) } : entry;
    },
    isDue: (node, cwd) => cwd !== undefined && ageOf(node, cwd) >= FRESH_MS,
    async refresh(wanted, terminals, places) {
      const queue = wanted.filter(node => places.has(node.address) && ageOf(node, places.get(node.address)) >= FRESH_MS);
      const keep = new Set(wanted.map(node => keyOf(node, places.get(node.address))));
      for (const key of found.keys()) if (!keep.has(key)) found.delete(key);
      await Promise.all(Array.from({ length: PARALLEL }, async () => {
        for (let node = queue.shift(); node && !abort.signal.aborted; node = queue.shift()) {
          const cwd = places.get(node.address);
          const sharers = findSharers(node.address, cwd, terminals, places);
          const folder = await inspect(cwd, headsOf(node), { since: sinceOf(node), signal: abort.signal, timeout: COMMAND_MS }).catch(() => ({ status: 'failed' }));
          if (abort.signal.aborted) return;
          found.set(keyOf(node, cwd), { at: now(), folder, sharers, jobs: jobsIn(terminals.find(({ address }) => address === node.address), findJobs) });
        }
      }));
    },
    stop() { abort.abort(); },
  };
}

export const inspectNow = (node, cwd) => inspectWork(cwd, headsOf(node), { since: sinceOf(node), timeout: COMMAND_MS }).catch(() => ({ status: 'failed' }));
