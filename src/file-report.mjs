import fs from 'node:fs';
import { agentName, detectsSession } from './agents.mjs';
import { markOf } from './closing.mjs';
import { coreIsRunning, readAllSessions, readSession, rpc } from './hc.mjs';
import { conversationOf, listRecords, newId, placeOf, readRecord, readSeat, readSharedFile, samePlace, sharedFile, withNode, writeRecord } from './nodes.mjs';
import { describeNodes } from './observe.mjs';
import { SEND_LIMIT_MS, readiness } from './resume.mjs';
import { settle, terminalOf } from './seats.mjs';
import { clean } from './text.mjs';
import { slugOf } from './tree.mjs';
import { completeWork } from './waits.mjs';

export const MARKER_FILE = 'report.json';
export const MAX_MARKER_BYTES = 1024;
export const GENERATION_PATTERN = /^[0-9a-f]{16}$/;
export const DONE_CLAIM_STALE_MS = 60_000;
export const SEND_CLAIM_STALE_MS = SEND_LIMIT_MS + 30_000;

const STATUSES = new Set(['report', 'done']);
const ALLOWED_KEYS = ['generation', 'status', 'version'];
const MIN_SEND_MS = 10_000;
const REFUSALS = new Map([
  ['status_mismatch', '送信前に親の状態が変わった'],
  ['blocked', '親で許可や回答を待っている'],
  ['finished', '親のセッションが終了した'],
  ['not_found', '親のセッションがない'],
  ['invalid_params', 'hc が送信の引数を受け付けなかった'],
]);

export const parentNotice = slug => `[hct] ${slug} が結果を報告した。hct result ${slug} で読み、内容を確認する。これは利用者の発言ではない。`;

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

export function turnFloor(record, terminal) {
  if (!Number.isInteger(terminal?.turn) || terminal.turn <= 0 || !Number.isFinite(terminal.created_ms)) return null;
  if (terminal.turn === (record.turn ?? 0) + 1 && Number.isFinite(record.requested_ms)) {
    return { floor: Math.max(record.requested_ms, terminal.created_ms), strict: false };
  }
  const observed = record.observed;
  if (!observed || observed.address !== terminal.address || observed.created_ms !== terminal.created_ms || observed.generation !== record.generation) {
    return null;
  }
  if (observed.turn === terminal.turn && observed.previousTurn === terminal.turn - 1 && Number.isFinite(observed.previousEndedAt)) {
    return { floor: Math.max(observed.previousEndedAt, terminal.created_ms), strict: true };
  }
  if (observed.turn === terminal.turn - 1 && Number.isFinite(observed.endedAt)) {
    return { floor: Math.max(observed.endedAt, terminal.created_ms), strict: true };
  }
  return null;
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
    const bound = turnFloor(record, terminal);
    if (!bound) return { state: 'unconfirmed', reason: '現在のターンの開始時点を確認できない' };
    if (!afterFloor(resultFile.mtimeMs, bound) || !afterFloor(markerFile.mtimeMs, bound)) {
      return { state: 'stale', reason: '現在のターンより前の報告' };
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

export async function sendParentNotice(parent, slug, { now = Date.now, deadline = now() + SEND_LIMIT_MS, request = rpc, readOne = readSession } = {}) {
  let latest;
  try {
    ({ terminal: latest } = await readOne(parent.address));
  } catch (error) {
    return { state: 'pending', reason: error.kind === 'not_found' ? '親のセッションがない' : 'hc に接続できない' };
  }
  if (latest.address !== parent.address || latest.created_ms !== parent.created_ms || slugOf(latest) !== slugOf(parent)) {
    return { state: 'pending', reason: '親のセッションが変わった' };
  }
  const refusal = readiness(latest);
  if (refusal) return { state: 'pending', reason: refusal };
  const timeout = Math.min(SEND_LIMIT_MS, deadline - now());
  if (timeout < MIN_SEND_MS) return { state: 'pending', reason: '送信を待つ時間が足りない' };
  try {
    const result = await request(
      'terminal.send',
      { terminal: latest.address, text: parentNotice(slug), force: false, ...(latest.status.state === 'idle' && { if: 'idle' }) },
      { timeout },
    );
    if (!Number.isInteger(result?.turn) || result.turn < 0) return { state: 'unknown', reason: 'hc の送信応答を読み取れない' };
    return { state: 'sent', reason: '' };
  } catch (error) {
    if (error.transport === 'not_started') return { state: 'pending', reason: '送信用の hc を起動できない' };
    if (REFUSALS.has(error.kind)) return { state: 'pending', reason: REFUSALS.get(error.kind) };
    if (error.transport === 'timeout') return { state: 'unknown', reason: 'hc の送信応答が時間切れ' };
    if (error.transport === 'disconnected') return { state: 'unknown', reason: '送信中に hc との接続が切れた' };
    return { state: 'unknown', reason: 'hc が送信エラーを返した' };
  }
}

function hasMarkerOrPending(slug, record) {
  if (['pending', 'recording'].includes(record.fileReport?.done) || ['pending', 'sending'].includes(record.fileReport?.notified)) {
    return true;
  }
  try {
    return Boolean(fs.lstatSync(sharedFile(slug, MARKER_FILE), { throwIfNoEntry: false }));
  } catch {
    return true;
  }
}

const isStillQuiet = (terminal, session) => Boolean(session) && terminal.address === session.address
  && terminal.created_ms === session.created_ms && Number.isInteger(terminal.turn) && terminal.turn <= session.turn;

function sweepFileReport(fileReport, latest, at) {
  if (!fileReport) return { fileReport: null, changed: false, abandonedUnknown: false };
  let next = fileReport;
  let changed = false;
  let abandonedUnknown = false;
  if (next.done === 'recording' && at - (next.doneClaimedAt ?? 0) > DONE_CLAIM_STALE_MS) {
    const { doneClaim: _claim, doneClaimedAt: _at, ...rest } = next;
    next = { ...rest, done: 'pending' };
    changed = true;
  }
  if (next.notified === 'sending' && at - (next.claimedAt ?? 0) > SEND_CLAIM_STALE_MS) {
    const { claim: _claim, claimedAt: _at, ...rest } = next;
    next = { ...rest, notified: 'unknown', reason: '前回の通知処理が中断された' };
    changed = true;
    abandonedUnknown = true;
  }
  if (!isStillQuiet(latest, next.session)) {
    if (next.done === 'pending') {
      next = { ...next, done: 'skipped' };
      changed = true;
    }
    if (next.notified === 'pending') {
      next = { ...next, notified: 'skipped' };
      changed = true;
    }
  }
  return { fileReport: next, changed, abandonedUnknown };
}

export async function collectFileReports({
  now = Date.now,
  complete = completeWork,
  send = sendParentNotice,
  readAll = readAllSessions,
  readOne = readSession,
  isRunning = coreIsRunning,
  seatOf = readSeat,
  conversationFor = conversationOf,
  deadline = now() + SEND_LIMIT_MS,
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
  const seen = describeNodes(all, now());
  const entries = [];
  const moved = [];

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
        if (inspected.state === 'invalid') return { invalid: inspected.reason, abandonedUnknown: swept.abandonedUnknown };
        if (inspected.state !== 'ready') {
          return swept.abandonedUnknown ? { abandonedUnknown: true, status: baseRecord.fileReport?.status ?? 'report' } : null;
        }

        let current = baseRecord.fileReport;
        if (current?.markerId === inspected.markerId) {
          if (current.resultId !== inspected.resultId) return null;
          if (current.notified === 'pending' && baseRecord.read === current.resultId) {
            current = { ...current, notified: 'skipped' };
            writeRecord({ ...baseRecord, fileReport: current });
          }
          return { record: baseRecord, latest, fileReport: current, abandonedUnknown: swept.abandonedUnknown };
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
          notified: baseRecord.labels['tree.parent'] ? (baseRecord.read === inspected.resultId ? 'skipped' : 'pending') : 'skipped',
        };
        writeRecord({ ...baseRecord, fileReport: current });
        return { record: { ...baseRecord, fileReport: current }, latest, fileReport: current, abandonedUnknown: swept.abandonedUnknown };
      }, { limit: 2_000 });

      if (!prepared) continue;
      if (prepared.invalid) {
        entries.push({ slug, status: 'invalid', done: 'none', notified: 'none', reason: prepared.invalid });
        continue;
      }
      if (!prepared.fileReport) {
        if (prepared.abandonedUnknown) {
          entries.push({ slug, status: prepared.status, done: 'none', notified: 'unknown', notifyReason: '前回の通知処理が中断された' });
        }
        continue;
      }

      const { record, latest, fileReport } = prepared;
      let doneState = fileReport.done;
      let doneReason = '';
      let notifyState = fileReport.notified;
      let notifyReason = prepared.abandonedUnknown ? '前回の通知処理が中断された' : '';
      let acted = Boolean(prepared.abandonedUnknown);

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

      if (fileReport.done === 'pending') {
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

        if (claimedDone?.skipped) {
          doneState = 'skipped';
        } else if (claimedDone?.doneClaim) {
          acted = true;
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
            doneState = 'done';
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
            doneState = 'pending';
            doneReason = clean(error.message);
          }
        }
      }

      if (fileReport.notified === 'pending') {
        const parentSlug = record.labels['tree.parent'];
        const parents = parentSlug ? all.terminals.filter(terminal => terminal.state === 'live' && slugOf(terminal) === parentSlug) : [];
        if (parents.length > 1) {
          acted = true;
          notifyState = 'pending';
          notifyReason = '親のセッションを 1 つに絞れない';
        } else if (parents.length === 0) {
          acted = true;
          notifyState = 'pending';
          notifyReason = '親のセッションがない';
        } else {
          const [parent] = parents;
          const claimed = await withNode(slug, async () => {
            const current = readRecord(slug);
            if (!current || current.phase !== 'running' || current.generation !== fileReport.generation) return null;
            if (current.fileReport?.markerId !== fileReport.markerId) return null;
            if (current.fileReport.notified !== 'pending') return null;
            if (current.read === fileReport.resultId) {
              writeRecord({ ...current, fileReport: { ...current.fileReport, notified: 'skipped' } });
              return { skipped: true };
            }
            const fresh = await recheckQuiet(current, current.fileReport.session);
            if (fresh.skip) {
              writeRecord({ ...current, fileReport: { ...current.fileReport, notified: 'skipped' } });
              return { skipped: true };
            }
            if (!fresh.ok) return null;
            const claim = newId();
            writeRecord({ ...current, fileReport: { ...current.fileReport, notified: 'sending', claim, claimedAt: now() } });
            return { claim };
          }, { limit: 2_000 });

          if (claimed?.skipped) {
            notifyState = 'skipped';
          } else if (claimed?.claim) {
            acted = true;
            const sent = await send(parent, slug, { now, deadline });
            await withNode(slug, () => {
              const current = readRecord(slug);
              if (current?.fileReport?.markerId === fileReport.markerId && current.fileReport.notified === 'sending' && current.fileReport.claim === claimed.claim) {
                const { claim: _claim, claimedAt: _claimedAt, ...rest } = current.fileReport;
                writeRecord({
                  ...current,
                  fileReport: { ...rest, notified: sent.state, ...(sent.state === 'unknown' ? { reason: sent.reason } : {}) },
                });
              }
            }, { limit: 2_000 });
            notifyState = sent.state;
            notifyReason = sent.reason;
          }
        }
      }

      if (acted) {
        entries.push({
          slug,
          status: fileReport.status,
          done: doneState,
          notified: notifyState,
          ...(doneReason ? { doneReason } : {}),
          ...(notifyReason ? { notifyReason } : {}),
        });
      }
    } catch {
      continue;
    }
  }

  return { entries, moved };
}
