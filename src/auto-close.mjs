import fs from 'node:fs';
import { detectsSession, holdersOf, isSession, locate } from './agents.mjs';
import { buildBoard } from './board.mjs';
import { childrenOf, compareIdentity, compareJobs, findSharers, inspectNow, isClosable, isCoordinator, jobsIn, judge } from './closing.mjs';
import { HctError } from './errors.mjs';
import { hasUnrecordedDone } from './file-report.mjs';
import { coreIsRunning, currentFolders, readAllSessions } from './hc.mjs';
import { findTranscript } from './limits.mjs';
import { isTrusted, ownPullRequests } from './links.mjs';
import { withLock } from './lock.mjs';
import { createLookup, linkFacts } from './lookup.mjs';
import {
  conversationOf, fitsShared, listRecords, ownerOf, placeOf, readRecord, readSharedFile, reportOf, requireOutsideState, requireShared, resultState, samePlace, sliceOf, unreadResult, UNWRITTEN,
} from './nodes.mjs';
import { describeNodes } from './observe.mjs';
import { readConfig } from './policy.mjs';
import { readiness } from './resume.mjs';
import {
  assertSeatAgent, dependents, HANDOFF, releaseSeat, requireAllowed, requireSafeProgram, settle, unmanagedChildren, untraceable,
} from './seats.mjs';
import { clean } from './text.mjs';
import { isMeantFor, listActive, listReports, workRef } from './waits.mjs';

const flatten = nodes => nodes.flatMap(node => [node, ...flatten(node.children)]);
const isHere = (node, session) => session?.address === node.address && session.created_ms === node.created;
const isQuietSince = (mark, node) => isHere(node, mark?.session) && Number.isInteger(node.turn) && node.turn <= mark.session.turn;
const HANDOFF_HEADROOM = 'x'.repeat(4096);
const UNSETTLED_FILE_REPORT = new Set(['pending', 'recording', 'sending', 'unknown', 'failed', 'error']);

function cgroupOf(pid) {
  try { return fs.readFileSync(`/proc/${pid}/cgroup`, 'utf8'); } catch { return ''; }
}

function checkHandoff(slug, { readFile = readSharedFile, requireWritable = requireShared } = {}) {
  try {
    const file = readFile(slug, 'handoff.md');
    if (file === null || !file.text.trim() || file.text === HANDOFF || file.mtimeMs <= UNWRITTEN.getTime()) {
      return '引き継ぎ（handoff.md）が書かれていない';
    }
    if (!fitsShared(file.text, HANDOFF_HEADROOM)) return '引き継ぎ（handoff.md）が上限に近く、復元時に追記できない';
    requireWritable(slug, 'handoff.md');
    return '';
  } catch (error) {
    return `引き継ぎ（handoff.md）を使えない: ${clean(error.message)}`;
  }
}

async function recheckFolder(cwd) {
  const lookup = createLookup();
  try {
    return await lookup.recheck(cwd);
  } finally {
    lookup.stop();
  }
}

async function checkRestorable(record, {
  config, session, find = findTranscript, locateProgram = locate, holders = holdersOf, allowed = requireAllowed,
  safeProgram = requireSafeProgram, outsideState = requireOutsideState, seatAgent = assertSeatAgent,
  isDir = place => Boolean(fs.statSync(place, { throwIfNoEntry: false })?.isDirectory()),
  cgroup = cgroupOf,
} = {}) {
  const reasons = [];
  if (!isDir(record.cwd)) reasons.push('作業フォルダーがない');
  else {
    try { outsideState(record.cwd); } catch (error) { reasons.push(clean(error.message)); }
  }
  try {
    seatAgent(record.slug, record.agent);
    await allowed(record.agent, record, config);
  } catch (error) {
    reasons.push(clean(error.message));
  }
  const program = locateProgram(record.agent);
  if (!program) reasons.push(`${record.agent} が見つからない`);
  else {
    try { safeProgram(program, record); } catch (error) { reasons.push(clean(error.message)); }
  }
  if (detectsSession(record.agent)) {
    if (!isSession(session)) reasons.push('会話の ID を確認できない');
    else if (!find(record.agent, session)) reasons.push('会話の履歴が見つからない');
    else if (holders(record.agent, session).some(pid => !cgroup(pid).includes(`/${sliceOf(record.slug)}/`))) {
      reasons.push('同じ会話が別のプロセスで開かれている');
    }
  }
  return reasons;
}

function identityOf(all, terminal, record, session) {
  return {
    ...placeOf(all.core, terminal),
    slug: record.slug,
    isSeat: true,
    agent: record.agent,
    app: clean(terminal.status?.app),
    session,
    pid: terminal.foreground?.pid ?? null,
    cwd: terminal.foreground?.cwd || terminal.cwd,
    state: terminal.status?.state ?? null,
    turn: terminal.turn ?? null,
    changed: terminal.status_ms ?? null,
  };
}

export async function evaluateAutoClose(node, {
  all, terminal, record, config, waits, reports, seats, folder, jobs, sharers = [], foldersKnown = true, dependencies, cwd,
  now = Date.now(), self = process.env.HC_TERMINAL_ID,
  latestResult, report, conversation, unrecordedDone = null, checkReady = readiness, handoffCheck = checkHandoff, restoreCheck = checkRestorable,
}) {
  const reasons = [];
  const label = node?.slug || node?.address || '';
  const notTracked = reason => ({ eligible: false, tracked: false, slug: node?.slug ?? null, address: node?.address ?? null, name: label, reasons: [reason] });
  if (!config?.autoCloseCompletedChildren) return notTracked('自動解放は無効');
  if (!node?.slug || isCoordinator(node) || node.slug === 'coord') return notTracked(isCoordinator(node) || node?.slug === 'coord' ? 'コーディネーターは対象外' : '管理外のセッションは対象外');
  if (node.address === self) return notTracked('現在の端末は対象外');
  if (!record || record.kind !== 'seat' || node.seat?.kind !== 'seat' || !terminal?.labels?.['seat.launch']) {
    return notTracked('hct 管理の席ではない');
  }
  const settled = settle(record, all);
  if (!samePlace(settled.terminal, placeOf(all.core, terminal)) || ownerOf(settled) !== all.core) {
    return notTracked('席の記録とターミナルが一致しない');
  }
  if (!clean(settled.labels?.['tree.parent'])) return notTracked('親のない席は対象外');
  if (settled.auto_close !== true) return notTracked('有効化前に作成された席');

  if (!isClosable(node, self)) reasons.push('待機中のエージェントではない');
  if (settled.phase !== 'running' || settled.swap || node.starting || node.seat?.empty) reasons.push('起動・交代・終了の途中');
  if (node.seat?.limit) reasons.push('利用上限で停止中');
  const readyProblem = checkReady(terminal);
  if (readyProblem) reasons.push(readyProblem);

  const idleMs = config.autoCloseIdleSeconds * 1_000;
  if (!Number.isFinite(terminal.status_ms)) reasons.push('アイドル開始時刻を確認できない');
  else if (now - terminal.status_ms < idleMs) {
    const left = Math.ceil((idleMs - (now - terminal.status_ms)) / 1_000);
    reasons.push(`アイドル継続が足りない（あと ${left}秒）`);
  }

  if (node.seat?.markerProblem) reasons.push(`報告マーカーを使えない: ${clean(node.seat.markerProblem)}`);
  if (unrecordedDone ?? hasUnrecordedDone(node.slug, settled, terminal)) {
    reasons.push('共有ファイルの完了報告がまだ記録されていない');
  }
  const fileReport = settled.fileReport;
  if (fileReport && typeof fileReport === 'object') {
    if (UNSETTLED_FILE_REPORT.has(fileReport.done) || (fileReport.status === 'done' && fileReport.done !== 'done')) {
      reasons.push('完了記録の処理が未完了または不明');
    }
    if (UNSETTLED_FILE_REPORT.has(fileReport.notified)) {
      reasons.push('親への報告通知が未完了または不明');
    }
    if (settled.generation !== undefined && fileReport.generation !== settled.generation) {
      reasons.push('報告の世代が現在の席と一致しない');
    }
  }

  const hasAcceptedFileReport = Boolean(
    fileReport && typeof fileReport === 'object'
    && fileReport.status === 'report'
    && latestResult && fileReport.resultId === latestResult.id
    && (settled.generation === undefined || fileReport.generation === settled.generation)
    && isQuietSince({ session: fileReport.session }, node),
  );

  if (node.seat?.problem) reasons.push('報告された結果を読めない');
  else if (node.seat?.unread) reasons.push('最新の結果を親がまだ読んでいない');
  else if (!latestResult) reasons.push('報告結果（result.md）がない');
  else if (settled.read !== latestResult.id) reasons.push('最新の結果を親がまだ読んでいない');
  else if (!((report && report.id === latestResult.id && isQuietSince(report, node)) || hasAcceptedFileReport)) {
    reasons.push('報告結果が今の作業のものと確認できない');
  }

  if (!reports) {
    reasons.push('完了の報告を取得できない');
  } else {
    const ownDone = reports.find(({ ref }) => ref === `work:${node.slug}`);
    const hasDone = Boolean(ownDone && ownDone.outcome === 'done' && isQuietSince(ownDone, node));
    if (!hasDone) reasons.push('今の作業の明示的な完了（hct done）がない');
  }

  if (!foldersKnown) reasons.push('確認できない: 同じフォルダーを使うセッションを確認できない');

  const liveTerminals = all.terminals.filter(other => other.state === 'live');
  const closing = judge(node, {
    waits, reports, terminals: liveTerminals, seats: seats?.open ?? [], unreadable: seats?.unreadable ?? [], folder, jobs, sharers, dependencies, isWanted: true,
  });
  for (const item of closing.remaining) reasons.push(item.text);
  for (const item of closing.notices ?? []) reasons.push(item.text);
  for (const item of closing.unconfirmed) reasons.push(`確認できない: ${item.text}`);

  const ownPrs = ownPullRequests(node);
  if (ownPrs.some(({ state }) => state === 'OPEN')) reasons.push('開いている PR がある');
  if (ownPrs.some(({ state }) => !state || !isTrusted(node, state))) reasons.push('PR の状態を確認できない');
  if (node.links.pr.some(({ candidate }) => candidate)) reasons.push('推測の PR があり状態を確認できない');

  if (!dependencies || dependencies.unknown) reasons.push('依存関係を確認できない');
  else if (dependencies.edges.some(({ from, to }) => from.node?.address === node.address || to.node?.address === node.address)) {
    reasons.push('未処理の依存関係がある');
  }

  if (dependents(all, node.address).length > 0) reasons.push('一緒に終了する子がある');
  if (unmanagedChildren(all.terminals, node.address).length > 0) reasons.push('管理外の子ターミナルが動いている');
  if (cwd && untraceable(all.terminals, cwd).length > 0) reasons.push('同じフォルダーで起動元不明のターミナルが動いている');

  const handoffProblem = handoffCheck(node.slug);
  if (handoffProblem) reasons.push(handoffProblem);

  const session = conversation?.session ?? settled.sessions[settled.agent] ?? null;
  reasons.push(...await restoreCheck(settled, { config, session }));

  const unique = [...new Set(reasons)];
  return {
    eligible: unique.length === 0,
    tracked: true,
    slug: node.slug,
    address: node.address,
    agent: settled.agent,
    restoreMode: detectsSession(settled.agent) ? 'resume' : 'handoff',
    restoreCommand: `hct up --restore ${node.slug}`,
    reasons: unique,
    identity: identityOf(all, terminal, settled, session),
    jobs,
    resultId: latestResult?.id ?? null,
    generation: settled.generation ?? null,
  };
}

async function snapshot(config, {
  now, self, onlySlug = null, includeClosable = false, readSessions = readAllSessions, readWaits = listActive, readReports = listReports,
  readFacts = linkFacts, folders = currentFolders, inspect = inspectNow, findJobs = jobsIn, checkReady = readiness,
} = {}) {
  const all = await readSessions();
  const terminals = all.terminals.filter(terminal => terminal.state === 'live');
  const factTargets = onlySlug ? terminals.filter(terminal => terminal.labels?.['tree.slug'] === onlySlug) : terminals;
  const [waits, reports, facts, places] = await Promise.all([
    readWaits().catch(() => null),
    readReports().catch(() => null),
    readFacts(factTargets).catch(() => null),
    folders(terminals).catch(() => null),
  ]);
  const seats = describeNodes(all, now());
  const board = buildBoard({ terminals, waits, facts, seats, now: now() });
  const nodes = flatten(board.roots);
  const byAddress = new Map(terminals.map(terminal => [terminal.address, terminal]));
  const items = [];
  for (const node of nodes) {
    if (onlySlug && node.slug !== onlySlug) continue;
    let record = null;
    if (node.slug) {
      try { record = readRecord(node.slug); } catch { record = null; }
    }
    const isOptIn = Boolean(record && record.auto_close === true && record.kind === 'seat' && node.seat?.kind === 'seat');
    if (!isOptIn && (!includeClosable || !isClosable(node, self))) continue;
    const terminal = byAddress.get(node.address);
    const foldersKnown = places !== null;
    const cwd = (places?.get(node.address)) ?? terminal?.cwd ?? record?.cwd ?? null;
    const folder = await inspect(node, cwd);
    const sharers = foldersKnown && cwd ? findSharers(node.address, cwd, terminals, places) : [];
    const jobs = terminal ? findJobs(terminal) : null;
    if (!isOptIn) {
      const display = judge(node, { waits, reports, terminals, seats: seats.open, unreadable: seats.unreadable, folder, jobs, sharers, dependencies: board.dependencies, isWanted: true });
      if (!display.isCandidate) continue;
    }
    let latestResult = null;
    if (node.slug) {
      try { latestResult = unreadResult(node.slug, null); } catch { latestResult = null; }
    }
    const report = node.slug ? reportOf(node.slug, record) : null;
    const conversation = record?.kind === 'seat' ? conversationOf(record) : null;
    items.push(await evaluateAutoClose(node, {
      all, terminal, record, config, waits, reports, seats, folder, jobs, sharers, foldersKnown, dependencies: board.dependencies, cwd,
      now: now(), self, latestResult, report, conversation, checkReady,
    }));
  }
  return { all, items };
}

export async function autoCloseCompleted({
  dryRun = false, now = Date.now, self = process.env.HC_TERMINAL_ID, release = releaseSeat,
  loadConfig = readConfig, coreRunning = coreIsRunning, recheckPr = recheckFolder, ...io
} = {}) {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    return { enabled: false, error: clean(error.message), candidates: [], released: [], skipped: [] };
  }
  if (!config.autoCloseCompletedChildren) {
    return { enabled: false, candidates: [], released: [], skipped: [] };
  }
  if (!await coreRunning()) {
    return { enabled: true, error: 'hc が動いていない', candidates: [], released: [], skipped: [] };
  }

  const readSessions = io.readSessions ?? readAllSessions;
  const readWaits = io.readWaits ?? listActive;
  const findJobs = io.findJobs ?? jobsIn;
  const checkReady = io.checkReady ?? readiness;

  const verifyRightBeforeStop = async ({ slug, identity, jobs, resultId, generation }) => {
    let latestWaits;
    try {
      latestWaits = await readWaits();
    } catch {
      throw new HctError('解放直前に待ちを確認できない');
    }
    if (!Array.isArray(latestWaits)) throw new HctError('解放直前に待ちを確認できない');
    const latestConfig = loadConfig();
    if (!latestConfig.autoCloseCompletedChildren) throw new HctError('自動解放が無効になった');
    if (!latestConfig.approvalLabels || typeof latestConfig.approvalLabels !== 'object' || Array.isArray(latestConfig.approvalLabels)) {
      throw new HctError('解放直前に承認待ち設定を確認できない');
    }
    const latestAll = await readSessions();
    const liveTerminals = latestAll.terminals.filter(terminal => terminal.state === 'live');
    const terminal = liveTerminals.find(other => other.address === identity.address && other.created_ms === identity.created_ms);
    if (!terminal) throw new HctError('解放直前に対象ターミナルを確認できない');
    const stored = readRecord(slug);
    if (!stored || stored.kind !== 'seat' || stored.phase !== 'running' || stored.swap || stored.auto_close !== true) {
      throw new HctError('解放直前に席の状態が変わった');
    }
    const record = settle(stored, latestAll);
    if ((record.generation ?? null) !== generation) throw new HctError('解放直前に作業世代が変わった');
    const holder = { address: identity.address, created: identity.created_ms, slug, previous: record.previous };
    if (latestWaits.some(wait => isMeantFor(wait, holder) || workRef(wait) === `work:${slug}`)) {
      throw new HctError('解放直前に待ちが増えた');
    }
    if (Object.values(latestConfig.approvalLabels).some(({ label, value }) => terminal.labels?.[label] === value)) {
      throw new HctError('解放直前に承認待ちが増えた');
    }
    const readyProblem = checkReady(terminal);
    if (readyProblem) throw new HctError(`解放直前に状態が変わった: ${readyProblem}`);
    const latestSession = conversationOf(record)?.session ?? record.sessions[record.agent] ?? null;
    const latestIdentity = identityOf(latestAll, terminal, record, latestSession);
    const latestJobs = findJobs(terminal);
    const diff = [
      ...compareIdentity(identity, latestIdentity),
      ...compareJobs(jobs, latestJobs),
    ];
    if (diff.length > 0) throw new HctError(`解放直前に状態が変わった: ${diff.join('、')}`);
    const records = listRecords();
    if (records.some(({ error }) => error)) throw new HctError('解放直前に子の記録を確認できない');
    const openSeats = records.flatMap(({ slug: otherSlug, record: other }) => (
      other?.kind === 'seat' && !['closed', 'released'].includes(other.phase) ? [{ slug: otherSlug, parent: other.labels['tree.parent'] ?? null }] : []
    ));
    if (childrenOf({ address: identity.address, slug }, liveTerminals, openSeats).length > 0
      || dependents(latestAll, identity.address).length > 0
      || unmanagedChildren(latestAll.terminals, identity.address).length > 0) {
      throw new HctError('解放直前に子のセッションが増えた');
    }
    const result = resultState(slug, record);
    const latestResult = unreadResult(slug, null);
    if (result.problem || result.id || !latestResult || latestResult.id !== resultId || record.read !== resultId || hasUnrecordedDone(slug, record, terminal)) {
      throw new HctError('解放直前に報告結果が変わった');
    }
    const handoffProblem = checkHandoff(slug);
    if (handoffProblem) throw new HctError(`解放直前に引き継ぎを使えなくなった: ${handoffProblem}`);
  };

  const runPass = async () => {
    const first = await snapshot(config, { now, self, includeClosable: dryRun, ...io });
    const candidates = first.items.filter(item => item.eligible);
    const skipped = first.items.filter(item => !item.eligible).map(({ slug, address, name, reasons }) => ({ slug: slug ?? name ?? address, address, reasons }));
    if (dryRun) {
      return {
        enabled: true,
        candidates: candidates.map(({ slug, address, agent, restoreMode, restoreCommand }) => ({ slug, address, agent, restoreMode, restoreCommand })),
        released: [],
        skipped,
      };
    }

    const released = [];
    for (const candidate of candidates) {
      const { slug, identity, jobs, resultId, generation, restoreMode, restoreCommand } = candidate;
      try {
        await withLock(`end-${identity.core}-${identity.address}`, async () => {
          await release(slug, {
            guard: async () => {
              const latestConfig = loadConfig();
              if (!latestConfig.autoCloseCompletedChildren) throw new HctError('自動解放が無効になった');
              const freshFact = await recheckPr(identity.cwd);
              if (!freshFact) throw new HctError('解放直前に PR の状態を再確認できない');
              const fresh = await snapshot(latestConfig, {
                now, self, onlySlug: slug, ...io, readFacts: async () => new Map([[identity.address, freshFact]]),
              });
              const again = fresh.items.find(item => item.slug === slug);
              if (!again) throw new HctError('対象を確認できない');
              const diff = [
                ...compareIdentity(identity, again.identity),
                ...compareJobs(jobs, again.jobs),
                ...(again.resultId !== resultId ? ['報告結果が更新された'] : []),
                ...(again.generation !== generation ? ['作業世代が変わった'] : []),
              ];
              if (diff.length > 0) throw new HctError(`解放直前に状態が変わった: ${diff.join('、')}`);
              if (!again.eligible) throw new HctError(`解放条件を満たさなくなった: ${again.reasons.join('、')}`);
              await verifyRightBeforeStop({ slug, identity, jobs, resultId, generation });
            },
          });
        }, { limit: 0, busy: 'ほかの処理が同じセッションを操作中' });
        released.push({ slug, address: identity.address, agent: identity.agent, restoreMode, restoreCommand });
      } catch (error) {
        skipped.push({ slug, address: identity.address, reasons: [error instanceof HctError ? clean(error.message) : '解放に失敗した'] });
      }
    }
    return {
      enabled: true,
      candidates: candidates.map(({ slug, address, agent, restoreMode, restoreCommand }) => ({ slug, address, agent, restoreMode, restoreCommand })),
      released,
      skipped,
    };
  };

  if (dryRun) return runPass();
  try {
    return await withLock('auto-close', runPass, { limit: 0, busy: 'ほかの自動解放が実行中' });
  } catch (error) {
    if (error.busy) return { enabled: true, busy: true, candidates: [], released: [], skipped: [] };
    throw error;
  }
}