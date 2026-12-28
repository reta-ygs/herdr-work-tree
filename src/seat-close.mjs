import { buildBoard } from './board.mjs';
import { findSharers, inspectNow, isClosable, isCoordinator, jobsIn, judge } from './closing.mjs';
import { HctError } from './errors.mjs';
import { hasUnrecordedDone } from './file-report.mjs';
import { coreIsRunning, currentFolders, readAllSessions } from './hc.mjs';
import { ownPullRequests } from './links.mjs';
import { createLookup, linkFacts } from './lookup.mjs';
import { conversationOf, placeOf, readRecord, samePlace } from './nodes.mjs';
import { describeNodes } from './observe.mjs';
import { readiness } from './resume.mjs';
import { close, dependents, settle } from './seats.mjs';
import { readChecks } from './status.mjs';
import { clean } from './text.mjs';
import { assertSlug, slugOf } from './tree.mjs';
import { listActive, listReports } from './waits.mjs';

const STATES = { working: '作業中', blocked: '許可か質問への回答待ち', error: 'エラーで停止中' };

const flatten = nodes => nodes.flatMap(node => [node, ...flatten(node.children)]);
const dyingWith = (all, address) => dependents(all, address).map(terminal => clean(slugOf(terminal)) || terminal.address);
const pullsOf = node => ownPullRequests(node).map(({ ref, state }) => `${ref} ${state ?? ''}`).sort();

const refusalList = ({ remaining, notices = [], unconfirmed, doubt }) => [
  ...remaining.map(({ text }) => text),
  ...notices.map(({ text }) => text),
  ...unconfirmed.map(({ text }) => `確認できない: ${text}`),
  ...(remaining.length === 0 && notices.length === 0 && unconfirmed.length === 0 && doubt ? [doubt] : []),
];

async function defaultRecheck(cwd) {
  const lookup = createLookup();
  try {
    return await lookup.recheck(cwd);
  } finally {
    lookup.stop();
  }
}

export function seatIn(stored, all, terminal) {
  const isOpen = stored?.kind === 'seat' && stored.phase !== 'closed';
  if (!isOpen && !terminal.labels?.['seat.launch']) return null;
  const record = isOpen ? settle(stored, all) : null;
  if (samePlace(record?.terminal, placeOf(all.core, terminal))) return record;
  throw new HctError('席の記録とターミナルが合わず、席かどうかを確かめられない');
}

export async function verifyClosableChild(slug, { parent, address, created_ms: created, turn }, {
  isCoreRunning = coreIsRunning,
  readSessions = readAllSessions,
  readWaits = () => listActive().catch(() => null),
  readReports = () => listReports().catch(() => null),
  readFolders = currentFolders,
  readSeats = describeNodes,
  readFacts = linkFacts,
  recheck = defaultRecheck,
  inspectFolder = inspectNow,
  findJobs = jobsIn,
  readSeatRecord = readRecord,
  readConversation = conversationOf,
  checksOf = readChecks,
  checkReadiness = readiness,
  checkUnrecordedDone = hasUnrecordedDone,
  self = process.env.HC_TERMINAL_ID,
} = {}) {
  assertSlug(slug);
  assertSlug(parent);
  if (slug === 'coord' || slug === parent) throw new HctError(`${slug} は管理下の子の席ではないため閉じない`);
  if (!await isCoreRunning()) throw new HctError('hc が動いていないため閉じない');
  const all = await readSessions();
  const terminals = all.terminals.filter(terminal => terminal.state === 'live');
  const terminal = terminals.find(other => other.address === address);
  if (!terminal) throw new HctError(`${slug}（${address}）はすでに終了している`);
  if (terminal.created_ms !== created) throw new HctError(`${slug} は依頼時とは別の席（作成時刻が異なる）に入れ替わっているため閉じない`);
  if (slugOf(terminal) !== slug) throw new HctError(`端末 ${address} の名前が変わっているため閉じない`);
  if (terminal.labels?.['tree.parent'] !== parent) throw new HctError(`${slug} は ${parent} 直下の管理された子ではないため閉じない`);
  const record = seatIn(readSeatRecord(slug), all, terminal);
  if (!record) throw new HctError(`${slug} は席ではないため閉じない`);
  if (!Number.isInteger(terminal.turn) || terminal.turn !== turn) throw new HctError(`${slug} は依頼後にエージェントが動いたか、ターンを確認できないため閉じない`);
  const busy = STATES[terminal.status?.state];
  if (busy) throw new HctError(`${slug} のエージェントが${busy}のため閉じない`);
  const notReady = checkReadiness(terminal);
  if (notReady) throw new HctError(`${slug}: ${notReady.replace('宛先', 'このセッション')}`);
  const dying = dyingWith(all, address);
  if (dying.length > 0) throw new HctError(`${slug} には一緒に終了する子が動いている: ${dying.join('、')}`);

  const snapshot = {
    core: all.core,
    agent: record.agent,
    session: readConversation(record)?.session ?? null,
    app: clean(terminal.status?.app),
    pid: terminal.foreground?.pid ?? null,
    cwd: terminal.foreground?.cwd || terminal.cwd,
    state: terminal.status?.state ?? null,
    changed: terminal.status_ms ?? null,
  };

  const [waits, reports, places, initialFacts] = await Promise.all([
    readWaits(), readReports(), readFolders(terminals), readFacts(terminals),
  ]);
  const seats = readSeats(all);
  const checks = checksOf();
  const facts = new Map(initialFacts ?? []);
  const boardFrom = currentFacts => buildBoard({ terminals, waits, facts: currentFacts, seats, checks });
  const nodeIn = board => flatten(board.roots).find(entry => entry.address === address);
  let board = boardFrom(facts);
  let node = nodeIn(board);
  if (!node?.managed || node.parent?.slug !== parent) throw new HctError(`${slug} は ${parent} 直下の管理された子として確認できないため閉じない`);
  if (isCoordinator(node) || !isClosable(node, self)) throw new HctError(`${slug} は閉じられる状態ではないため閉じない`);

  const cwd = places.get(address);
  let pullsFailed = false;
  if (pullsOf(node).length > 0) {
    const fresh = cwd ? await recheck(cwd).catch(() => null) : null;
    if (fresh) {
      facts.set(address, fresh);
      board = boardFrom(facts);
      node = nodeIn(board);
      if (!node?.managed || node.parent?.slug !== parent || isCoordinator(node) || !isClosable(node, self)) {
        throw new HctError(`${slug} の状態が変わったため閉じない`);
      }
    } else {
      pullsFailed = true;
    }
  }
  const folder = await inspectFolder(node, cwd);
  const sharers = findSharers(address, cwd, terminals, places);
  const jobs = findJobs(terminal);
  const closing = judge(node, { waits, reports, terminals, seats: seats.open, unreadable: seats.unreadable, folder, jobs, sharers, dependencies: board.dependencies });
  if (pullsFailed && closing.restsOnPull) throw new HctError('閉じる理由の PR の状態を、GitHub で確かめ直せないため閉じない');
  if (!closing.isAutoClosable) {
    const reasons = refusalList(closing);
    if (closing.isCandidate) throw new HctError(`${slug} は共有フォルダーの注意があるため --if-closable では閉じない${reasons.length > 0 ? `: ${reasons.join('、')}` : ''}`);
    throw new HctError(`${slug} は「閉じてよさそう」ではないため閉じない${reasons.length > 0 ? `: ${reasons.join('、')}` : ''}`);
  }

  const [afterWaits, afterReports] = await Promise.all([readWaits(), readReports()]);
  const after = await readSessions();
  if (after.core !== snapshot.core) throw new HctError(`${slug} は確認中に別の hc へ切り替わったため閉じない`);
  const afterTerminals = after.terminals.filter(other => other.state === 'live');
  const current = afterTerminals.find(other => other.address === address);
  if (!current) throw new HctError(`${slug}（${address}）は確認中に終了したため閉じない`);
  if (current.created_ms !== created) throw new HctError(`${slug} は確認中に別の席（作成時刻が異なる）へ入れ替わったため閉じない`);
  if (slugOf(current) !== slug) throw new HctError(`端末 ${address} は確認中に名前が変わったため閉じない`);
  if (current.labels?.['tree.parent'] !== parent) throw new HctError(`${slug} は確認中に親が変わったため閉じない`);
  const afterRecord = seatIn(readSeatRecord(slug), after, current);
  if (!afterRecord) throw new HctError(`${slug} は確認中に席ではなくなったため閉じない`);
  if ((readConversation(afterRecord)?.session ?? null) !== snapshot.session) throw new HctError(`${slug} は確認中に会話が変わったため閉じない`);
  if (
    afterRecord.agent !== snapshot.agent
    || clean(current.status?.app) !== snapshot.app
    || (current.foreground?.pid ?? null) !== snapshot.pid
    || (current.foreground?.cwd || current.cwd) !== snapshot.cwd
  ) {
    throw new HctError(`${slug} は確認中にエージェントかフォルダーが変わったため閉じない`);
  }
  if (!Number.isInteger(current.turn) || current.turn !== turn) throw new HctError(`${slug} は確認中にエージェントが動いたため閉じない`);
  const afterBusy = STATES[current.status?.state];
  if (afterBusy) throw new HctError(`${slug} は確認中にエージェントが${afterBusy}になったため閉じない`);
  if ((current.status?.state ?? null) !== snapshot.state || (current.status_ms ?? null) !== snapshot.changed) {
    throw new HctError(`${slug} は確認中にエージェントの状態が変わったため閉じない`);
  }
  const afterNotReady = checkReadiness(current);
  if (afterNotReady) throw new HctError(`${slug}: ${afterNotReady.replace('宛先', 'このセッション')}`);
  const afterDying = dyingWith(after, address);
  if (afterDying.length > 0) throw new HctError(`${slug} は確認中に一緒に終了する子が増えたため閉じない: ${afterDying.join('、')}`);
  const afterJobs = findJobs(current);
  if (!afterJobs) throw new HctError(`${slug} は終了直前に動いているプロセスを確認できないため閉じない`);
  if (afterJobs.length > 0) throw new HctError(`${slug} は終了直前に動いているプロセスが見つかったため閉じない`);
  if (checkUnrecordedDone(slug, afterRecord, current)) {
    throw new HctError(`${slug} の完了報告がまだ記録されていない。hct check を実行してから閉じる`);
  }

  const afterSeats = readSeats(after);
  const afterBoard = buildBoard({ terminals: afterTerminals, waits: afterWaits, facts, seats: afterSeats, checks: checksOf() });
  const afterNode = flatten(afterBoard.roots).find(entry => entry.address === address);
  if (!afterNode?.managed || afterNode.parent?.slug !== parent || isCoordinator(afterNode) || !isClosable(afterNode, self)) {
    throw new HctError(`${slug} の状態が確認中に変わったため閉じない`);
  }
  const afterClosing = judge(afterNode, {
    waits: afterWaits,
    reports: afterReports,
    terminals: afterTerminals,
    seats: afterSeats.open,
    unreadable: afterSeats.unreadable,
    folder,
    jobs: afterJobs,
    sharers,
    dependencies: afterBoard.dependencies,
  });
  if (pullsFailed && afterClosing.restsOnPull) throw new HctError('閉じる理由の PR の状態を、GitHub で確かめ直せないため閉じない');
  if (!afterClosing.isAutoClosable) {
    const reasons = refusalList(afterClosing);
    if (afterClosing.isCandidate) throw new HctError(`${slug} は確認中に共有フォルダーの注意が見つかったため --if-closable では閉じない${reasons.length > 0 ? `: ${reasons.join('、')}` : ''}`);
    throw new HctError(`${slug} は確認中に「閉じてよさそう」ではなくなったため閉じない${reasons.length > 0 ? `: ${reasons.join('、')}` : ''}`);
  }

  return { terminal: current, node: afterNode, closing: afterClosing };
}

export async function closeClosableChild(slug, expected, { closeSeat = close, ...deps } = {}) {
  assertSlug(slug);
  assertSlug(expected.parent);
  if (slug === 'coord' || slug === expected.parent) throw new HctError(`${slug} は管理下の子の席ではないため閉じない`);
  return closeSeat(slug, {
    force: false,
    onlySeat: true,
    guard: () => verifyClosableChild(slug, expected, deps),
  });
}
