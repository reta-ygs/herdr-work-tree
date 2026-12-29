import fs from 'node:fs';
import { agentName, detectsSession } from './agents.mjs';
import { markOf } from './closing.mjs';
import { coreIsRunning, readAllSessions, readSession } from './hc.mjs';
import { conversationOf, listRecords, newId, placeOf, readRecord, readSeat, readSharedFile, samePlace, sharedFile, withNode, writeRecord } from './nodes.mjs';
import { describeNodes } from './observe.mjs';
import { settle, terminalOf } from './seats.mjs';
import { clean } from './text.mjs';
import { slugOf } from './tree.mjs';
import { completeWork, listReports } from './waits.mjs';

export const MARKER_FILE = 'report.json';
export const MAX_MARKER_BYTES = 1024;
export const GENERATION_PATTERN = /^[0-9a-f]{16}$/;
export const DONE_CLAIM_STALE_MS = 60_000;

const STATUSES = new Set(['report', 'done']);
const ALLOWED_KEYS = ['generation', 'status', 'version'];

export function parseMarker(text) {
  let found;
  try {
    found = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'JSON を読み取れない' };
  }
  if (!found || typeof found !== 'object' || Array.isArray(found)) {
    return { ok: false, reason: 'オブジェクトではない' };
  }
  const keys = Object.keys(found).sort();
  if (keys.length !== ALLOWED_KEYS.length || keys.some((key, index) => key !== ALLOWED_KEYS[index])) {
    return { ok: false, reason: '許可されていない項目があるか、必須項目が足りない' };
  }
  if (found.version !== 1) return { ok: false, reason: '対応していない version' };
  if (typeof found.status !== 'string' || !STATUSES.has(found.status)) return { ok: false, reason: 'status は report か done にする' };
  if (typeof found.generation !== 'string' || !GENERATION_PATTERN.test(found.generation)) return { ok: false, reason: 'generation の形式が正しくない' };
  return { ok: true, status: found.status, generation: found.generation };
}

const isStillQuiet = (terminal, session) => Boolean(session) && terminal.address === session.address
  && terminal.created_ms === session.created_ms && Number.isInteger(terminal.turn) && terminal.turn <= session.turn;

export function turnFloor(record, terminal) {
  if (!Number.isInteger(terminal?.turn) || terminal.turn <= 0 || !Number.isFinite(terminal.created_ms)) return null;
  if (terminal.turn === (record.turn ?? 0) + 1 && Number.isFinite(record.requested_ms)) {
    return { floor: Math.max(record.requested_ms, terminal.created_ms), strict: false, exact: true };
  }
  const observed = record.observed;
  if (!observed || observed.address !== terminal.address || observed.created_ms !== terminal.created_ms || observed.generation !== record.generation) {
    return null;
  }
  if (observed.turn === terminal.turn && observed.previousTurn === terminal.turn - 1 && Number.isFinite(observed.previousEndedAt)) {
    return { floor: Math.max(observed.previousEndedAt, terminal.created_ms), strict: true, exact: true };
  }
  if (observed.turn === terminal.turn - 1 && Number.isFinite(observed.endedAt)) {
    return { floor: Math.max(observed.endedAt, terminal.created_ms), strict: true, exact: true };
  }
  if (observed.turn === terminal.turn && Number.isFinite(observed.startedAt)) {
    return { floor: Math.max(observed.startedAt, terminal.created_ms), strict: true, exact: false };
  }
  if (observed.activeTurn === terminal.turn && Number.isFinite(observed.activeSince)) {
    return { floor: Math.max(observed.activeSince, terminal.created_ms), strict: true, exact: false };
  }
  return null;
}

function tighten(best, candidate) {
  if (!candidate) return best;
  if (!best) return candidate;
  if (candidate.floor > best.floor) return candidate;
  if (candidate.floor === best.floor && candidate.strict && !best.strict) return candidate;
  return best;
}

function knownLowerBound(record, terminal) {
  if (!Number.isInteger(terminal?.turn) || terminal.turn <= 0 || !Number.isFinite(terminal.created_ms)) return null;
  let bound = Number.isFinite(record.requested_ms)
    ? { floor: Math.max(record.requested_ms, terminal.created_ms), strict: false }
    : { floor: terminal.created_ms, strict: false };
  const observed = record.observed;
  const sameObserved = observed && observed.address === terminal.address && observed.created_ms === terminal.created_ms && observed.generation === record.generation;
  if (!sameObserved) return bound;
  const baseTurn = record.turn ?? 0;
  if (observed.turn < terminal.turn && observed.turn > baseTurn && Number.isFinite(observed.endedAt)) {
    bound = tighten(bound, { floor: Math.max(observed.endedAt, terminal.created_ms), strict: true });
  }
  if (observed.turn === terminal.turn && Number.isInteger(observed.previousTurn) && observed.previousTurn > baseTurn && Number.isFinite(observed.previousEndedAt)) {
    bound = tighten(bound, { floor: Math.max(observed.previousEndedAt, terminal.created_ms), strict: true });
  }
  if (Number.isInteger(observed.priorActiveTurn) && observed.priorActiveTurn < terminal.turn && Number.isFinite(observed.priorActiveAt)) {
    bound = tighten(bound, { floor: Math.max(observed.priorActiveAt, terminal.created_ms), strict: true });
  }
  if (Number.isInteger(observed.activeTurn) && observed.activeTurn < terminal.turn && Number.isFinite(observed.activeSince)) {
    bound = tighten(bound, { floor: Math.max(observed.activeSince, terminal.created_ms), strict: true });
  }
  return bound;
}

const afterFloor = (time, { floor, strict }) => (strict ? time > floor : time >= floor);

export function inspectFileReport(slug, record, terminal = null) {
  let markerFile;
  try {
    markerFile = readSharedFile(slug, MARKER_FILE, { maxBytes: MAX_MARKER_BYTES });
  } catch (error) {
    return { state: 'invalid', reason: clean(error.message) };
  }
  if (markerFile === null) return { state: 'none' };
  const parsed = parseMarker(markerFile.text);
  if (!parsed.ok) return { state: 'invalid', reason: parsed.reason };
  if (!record?.generation || parsed.generation !== record.generation) {
    return { state: 'stale', reason: '現在の作業世代と一致しない' };
  }
  let resultFile;
  try {
    resultFile = readSharedFile(slug, 'result.md');
  } catch (error) {
    return { state: 'invalid', reason: clean(error.message) };
  }
  if (resultFile === null) return { state: 'invalid', reason: 'result.md がない' };
  if (!resultFile.text.trim()) return { state: 'invalid', reason: 'result.md が空' };
  if (resultFile.mtimeMs > markerFile.mtimeMs) {
    return { state: 'draft', reason: 'result.md がマーカーより新しい' };
  }
  if (record.generationResult && resultFile.id === record.generationResult) {
    return { state: 'stale', reason: '引き継ぎ前の result.md のまま' };
  }
  if (terminal) {
    if (record.fileReport?.markerId === markerFile.id && record.fileReport.generation === parsed.generation && !isStillQuiet(terminal, record.fileReport.session)) {
      return { state: 'stale', reason: '現在のターンより前の報告' };
    }
    const bound = turnFloor(record, terminal);
    if (!bound || !afterFloor(resultFile.mtimeMs, bound) || !afterFloor(markerFile.mtimeMs, bound)) {
      if (bound?.exact) {
        return { state: 'stale', reason: '現在のターンより前の報告' };
      }
      const lower = knownLowerBound(record, terminal);
      if (lower && (!afterFloor(resultFile.mtimeMs, lower) || !afterFloor(markerFile.mtimeMs, lower))) {
        return { state: 'stale', reason: '現在のターンより前の報告' };
      }
      return {
        state: 'unconfirmed',
        status: parsed.status,
        generation: parsed.generation,
        resultId: resultFile.id,
        markerId: markerFile.id,
        markerTime: markerFile.mtimeMs,
        reason: '現在のターンの開始時点を確認できない',
      };
    }
  }
  return {
    state: 'ready',
    status: parsed.status,
    generation: parsed.generation,
    resultId: resultFile.id,
    markerId: markerFile.id,
    markerTime: markerFile.mtimeMs,
  };
}

export function hasUnrecordedDone(slug, record, terminal = null) {
  if (!record || record.kind !== 'seat' || record.slug === 'coord' || !record.generation || record.generationRevoked) return false;
  if (['pending', 'recording'].includes(record.fileReport?.done)) return true;
  const marker = inspectFileReport(slug, record, terminal);
  return marker.state === 'ready' && marker.status === 'done'
    && !(record.fileReport?.markerId === marker.markerId && ['done', 'skipped'].includes(record.fileReport?.done));
}

export function isEligibleSeat(record, terminal, { core, seat, limit, conversation }) {
  if (record?.kind !== 'seat' || record.slug === 'coord' || record.phase !== 'running' || record.swap || !record.generation || record.generationRevoked) return false;
  if (!terminal || terminal.state !== 'live' || slugOf(terminal) !== record.slug) return false;
  if (!record.launch || terminal.labels?.['seat.launch'] !== record.launch) return false;
  if (!samePlace(record.terminal, placeOf(core, terminal))) return false;
  if (!seat?.alive || seat.pid !== terminal.pid || seat.phase !== 'running' || seat.request !== record.request) return false;
  if (!terminal.status || terminal.status.app === 'seat' || agentName(terminal.status.app) !== record.agent) return false;
  if (!['idle', 'done'].includes(terminal.status.state)) return false;
  if (limit && !limit.lifted) return false;
  const expected = record.generationSession ?? record.sessions?.[record.agent] ?? null;
  if (detectsSession(record.agent) && expected && conversation?.session !== expected) return false;
  return true;
}

function hasMarkerOrPending(slug, record) {
  if (['pending', 'recording'].includes(record.fileReport?.done)) return true;
  try {
    return Boolean(fs.lstatSync(sharedFile(slug, MARKER_FILE), { throwIfNoEntry: false }));
  } catch {
    return true;
  }
}

function sweepFileReport(fileReport, latest, at) {
  if (!fileReport) return { fileReport: null, changed: false };
  let next = fileReport;
  let changed = false;
  if (next.done === 'recording' && at - (next.doneClaimedAt ?? 0) > DONE_CLAIM_STALE_MS) {
    const { doneClaim: _claim, doneClaimedAt: _at, ...rest } = next;
    next = { ...rest, done: 'pending' };
    changed = true;
  }
  if (!isStillQuiet(latest, next.session) && next.done === 'pending') {
    next = { ...next, done: 'skipped' };
    changed = true;
  }
  return { fileReport: next, changed };
}

export function isUnconfirmedRecovered(reports, slug, terminal, marker) {
  if (!Array.isArray(reports) || !marker || marker.status !== 'done') return false;
  const own = reports.find(({ ref }) => ref === `work:${slug}`);
  if (!own || own.outcome !== 'done' || !isStillQuiet(terminal, own.session)) return false;
  return !Number.isFinite(marker.markerTime) || (Number.isFinite(own.time) && own.time >= marker.markerTime);
}

export async function collectFileReports({
  now = Date.now,
  complete = completeWork,
  readAll = readAllSessions,
  readOne = readSession,
  isRunning = coreIsRunning,
  seatOf = readSeat,
  conversationFor = conversationOf,
  readReports = listReports,
} = {}) {
  const candidates = listRecords().filter(({ slug, record }) => (
    record?.kind === 'seat' && record.phase === 'running' && slug !== 'coord' && Boolean(record.generation) && hasMarkerOrPending(slug, record)
  ));
  if (candidates.length === 0) return { entries: [], moved: [] };
  if (!await isRunning()) return { entries: [], moved: [] };
  let all;
  try {
    all = await readAll();
  } catch {
    return { entries: [], moved: [] };
  }
  const seen = describeNodes(all, now(), { seatOf, conversationFor });
  const entries = [];
  const moved = [];
  let reports;

  for (const { slug } of candidates) {
    try {
      const prepared = await withNode(slug, async () => {
        const record = readRecord(slug);
        if (!record || record.phase !== 'running' || record.kind !== 'seat' || !record.generation) return null;
        const settled = settle(record, all);
        const terminal = terminalOf(settled, all);
        if (!terminal) return null;
        const { core, terminal: latest } = await readOne(terminal.address);
        const seat = seatOf(slug);
        const node = seen.nodes.get(terminal.address);
        const conversation = conversationFor(record);
        if (!isEligibleSeat(settled, latest, { core, seat, limit: node?.limit, conversation })) return null;

        const swept = sweepFileReport(settled.fileReport, latest, now());
        const baseRecord = swept.changed ? writeRecord({ ...settled, fileReport: swept.fileReport }) : settled;

        const inspected = inspectFileReport(slug, baseRecord, latest);
        if (inspected.state === 'invalid') return { invalid: inspected.reason };
        if (inspected.state === 'unconfirmed') {
          return { unconfirmed: inspected.reason, status: inspected.status, markerTime: inspected.markerTime, terminal: latest };
        }
        if (inspected.state !== 'ready') return null;

        let current = baseRecord.fileReport;
        if (current?.markerId === inspected.markerId) {
          if (current.resultId !== inspected.resultId) return null;
          return { fileReport: current, newlyAccepted: false };
        }

        const session = markOf(latest);
        const acceptedAt = now();
        const eventAt = Number.isFinite(inspected.markerTime) ? Math.min(inspected.markerTime, acceptedAt) : acceptedAt;
        current = {
          resultId: inspected.resultId,
          markerId: inspected.markerId,
          generation: inspected.generation,
          status: inspected.status,
          acceptedAt,
          eventAt,
          session,
          done: inspected.status === 'done' ? 'pending' : 'none',
        };
        writeRecord({ ...baseRecord, fileReport: current });
        return { fileReport: current, newlyAccepted: true };
      }, { limit: 2_000 });

      if (!prepared) continue;
      if (prepared.invalid) {
        entries.push({ slug, status: 'invalid', done: 'none', reason: prepared.invalid });
        continue;
      }
      if (prepared.unconfirmed) {
        if (prepared.status === 'done') {
          if (reports === undefined) reports = await readReports().catch(() => null);
          if (isUnconfirmedRecovered(reports, slug, prepared.terminal, { status: prepared.status, markerTime: prepared.markerTime })) continue;
        }
        entries.push({ slug, status: 'unconfirmed', markerStatus: prepared.status, done: 'none', reason: prepared.unconfirmed });
        continue;
      }

      const { fileReport, newlyAccepted } = prepared;
      if (fileReport.done !== 'pending') {
        if (newlyAccepted && fileReport.status === 'report') {
          entries.push({ slug, status: 'report', done: 'none' });
        }
        continue;
      }

      const recheckQuiet = async (current, targetSession) => {
        let fresh;
        try {
          fresh = await readOne(targetSession.address);
        } catch {
          return { ok: false, skip: false };
        }
        const { core, terminal: nowTerminal } = fresh;
        if (!isStillQuiet(nowTerminal, targetSession) || current.generationRevoked) return { ok: false, skip: true };
        const seat = seatOf(slug);
        const node = seen.nodes.get(nowTerminal.address);
        const conversation = conversationFor(current);
        if (!isEligibleSeat(current, nowTerminal, { core, seat, limit: node?.limit, conversation })) {
          return { ok: false, skip: false };
        }
        return { ok: true, terminal: nowTerminal };
      };

      const claimedDone = await withNode(slug, async () => {
        const current = readRecord(slug);
        if (!current || current.phase !== 'running' || current.generation !== fileReport.generation) return null;
        if (current.fileReport?.markerId !== fileReport.markerId) return null;
        if (current.fileReport.done !== 'pending') return null;
        const fresh = await recheckQuiet(current, current.fileReport.session);
        if (fresh.skip) {
          writeRecord({ ...current, fileReport: { ...current.fileReport, done: 'skipped' } });
          return { skipped: true };
        }
        if (!fresh.ok) return null;
        const doneClaim = newId();
        writeRecord({ ...current, fileReport: { ...current.fileReport, done: 'recording', doneClaim, doneClaimedAt: now() } });
        return { doneClaim, terminal: fresh.terminal };
      }, { limit: 2_000 });

      if (!claimedDone?.doneClaim) continue;

      try {
        const eventTime = new Date(Number.isFinite(fileReport.eventAt) ? Math.min(fileReport.eventAt, now()) : (fileReport.acceptedAt ?? now()));
        const result = await complete(`work:${slug}`, { outcome: 'done', terminal: claimedDone.terminal.address, session: fileReport.session, now: eventTime });
        if (Array.isArray(result?.moved)) moved.push(...result.moved);
        await withNode(slug, () => {
          const current = readRecord(slug);
          if (current?.fileReport?.markerId === fileReport.markerId
            && current.generation === fileReport.generation
            && current.fileReport.done === 'recording'
            && current.fileReport.doneClaim === claimedDone.doneClaim) {
            const { doneClaim: _claim, doneClaimedAt: _at, ...rest } = current.fileReport;
            writeRecord({ ...current, fileReport: { ...rest, done: 'done' } });
          }
        }, { limit: 2_000 });
        entries.push({ slug, status: fileReport.status, done: 'done' });
      } catch (error) {
        await withNode(slug, () => {
          const current = readRecord(slug);
          if (current?.fileReport?.markerId === fileReport.markerId
            && current.generation === fileReport.generation
            && current.fileReport.done === 'recording'
            && current.fileReport.doneClaim === claimedDone.doneClaim) {
            const { doneClaim: _claim, doneClaimedAt: _at, ...rest } = current.fileReport;
            writeRecord({ ...current, fileReport: { ...rest, done: 'pending' } });
          }
        }, { limit: 2_000 });
        entries.push({ slug, status: fileReport.status, done: 'pending', doneReason: clean(error.message) });
      }
    } catch {
      continue;
    }
  }

  return { entries, moved };
}
