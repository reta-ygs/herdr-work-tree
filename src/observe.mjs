import fs from 'node:fs';
import { agentName, resumeCommand, sessionOf, swapCommand } from './agents.mjs';
import { inspectFileReport, isEligibleSeat } from './file-report.mjs';
import { readSession, setLabels } from './hc.mjs';
import { assess, findTranscript, outcomeOf, summarizeLimits } from './limits.mjs';
import { appendHistory, archiveNode, conversationOf, isBusy, isLive, keptLabels, listRecords, newRecord, ownerOf, placeOf, readRecord, readSeat, recordLabels, reportOf, resultState, samePlace, storedLinkUrls, withNode, writeRecord } from './nodes.mjs';
import { foregroundPids } from './resume.mjs';
import { settle, terminalOf } from './seats.mjs';
import { isSlug, slugOf } from './tree.mjs';

const RESTARTED = new Set(['server_stop', 'stopped_by_restart', 'holder_lost', 'host_shutdown']);
const STOP_SIGNALS = new Set([1, 9, 15]);
const SHUTDOWN_MS = 30_000;
const UNRECORDED = '記録なし';
const UNKNOWN_LAUNCH = '最後の起動の結果が不明';

const isSame = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function currentAgent(terminal) {
  return terminal.status?.app === 'seat' ? null : agentName(terminal.status?.app);
}

function folderOf(terminal) {
  try {
    return fs.readlinkSync(`/proc/${foregroundPids(terminal.pid)[0] ?? terminal.pid}/cwd`);
  } catch {
    return terminal.cwd;
  }
}

function nextPriorActive(previous, targetTurn) {
  const fromActive = Number.isInteger(previous.activeTurn) && previous.activeTurn < targetTurn && Number.isFinite(previous.activeSince)
    ? { turn: previous.activeTurn, at: previous.activeSince }
    : null;
  const fromPrior = Number.isInteger(previous.priorActiveTurn) && previous.priorActiveTurn < targetTurn && Number.isFinite(previous.priorActiveAt)
    ? { turn: previous.priorActiveTurn, at: previous.priorActiveAt }
    : null;
  if (!fromActive) return fromPrior;
  if (!fromPrior) return fromActive;
  return fromActive.at >= fromPrior.at ? fromActive : fromPrior;
}

export function nextObserved(record, terminal) {
  const state = terminal.status?.state;
  if (!record.generation || !Number.isInteger(terminal.turn) || !Number.isFinite(terminal.status_ms) || !Number.isFinite(terminal.created_ms)) {
    return record.observed;
  }
  const previous = record.observed;
  const sameTerminal = previous && previous.address === terminal.address && previous.created_ms === terminal.created_ms && previous.generation === record.generation;
  if (['working', 'blocked'].includes(state)) {
    const baseTurn = record.turn ?? 0;
    if (terminal.turn < baseTurn) return record.observed;
    const activeTurn = terminal.turn + 1;
    if (sameTerminal) {
      if (activeTurn <= previous.turn || (Number.isInteger(previous.activeTurn) && activeTurn < previous.activeTurn)) return previous;
      if (previous.activeTurn === activeTurn) {
        const activeSince = Number.isFinite(previous.activeSince) ? Math.min(previous.activeSince, terminal.status_ms) : terminal.status_ms;
        return activeSince === previous.activeSince ? previous : { ...previous, activeSince };
      }
      const prior = nextPriorActive(previous, activeTurn);
      return {
        ...previous,
        activeTurn,
        activeSince: terminal.status_ms,
        ...(prior ? { priorActiveTurn: prior.turn, priorActiveAt: prior.at } : {}),
      };
    }
    return {
      address: terminal.address,
      created_ms: terminal.created_ms,
      generation: record.generation,
      turn: baseTurn,
      endedAt: record.requested_ms ?? null,
      previousTurn: null,
      previousEndedAt: null,
      activeTurn,
      activeSince: terminal.status_ms,
    };
  }
  if (!['idle', 'done'].includes(state) || terminal.turn <= 0) return record.observed;
  if (sameTerminal && terminal.turn <= previous.turn) return previous;
  const startedAt = sameTerminal && previous.activeTurn === terminal.turn && Number.isFinite(previous.activeSince) ? previous.activeSince : undefined;
  const prior = sameTerminal ? nextPriorActive(previous, terminal.turn) : null;
  return {
    address: terminal.address,
    created_ms: terminal.created_ms,
    generation: record.generation,
    turn: terminal.turn,
    endedAt: terminal.status_ms,
    previousTurn: sameTerminal ? previous.turn : (record.turn ?? 0),
    previousEndedAt: sameTerminal ? previous.endedAt : (record.requested_ms ?? null),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(prior ? { priorActiveTurn: prior.turn, priorActiveAt: prior.at } : {}),
  };
}

function refreshed(record, terminal, core) {
  const labels = keptLabels(terminal.labels);
  const linkUrls = storedLinkUrls(labels);
  const agent = currentAgent(terminal);
  if (record?.kind === 'seat') {
    const seat = readSeat(record.slug);
    const { session } = conversationOf(record) ?? {};
    const isStarted = record.phase === 'starting' && seat?.request === record.request && seat.phase === 'running'
      && agent === record.agent && ['idle', 'working', 'done', 'error'].includes(terminal.status.state);
    const { swap, ...rest } = record;
    const taken = swap?.switched ? { ...rest, swapped: { ...swap, request: record.request } } : record;
    const base = isStarted ? { ...taken, phase: 'running' } : record;
    const { link_urls: ignoredUrls, ...cleanBase } = base;
    const observed = nextObserved(base, terminal);
    const generationSession = base.generation
      ? (base.generationSession ?? session ?? null)
      : base.generationSession;
    const generationRevoked = Boolean(base.generationRevoked)
      || Boolean(base.generation && base.generationSession && session && base.generationSession !== session);
    return {
      ...cleanBase,
      ...(observed !== undefined ? { observed } : {}),
      ...(generationSession !== undefined ? { generationSession } : {}),
      ...(generationRevoked ? { generationRevoked: true } : {}),
      ...(linkUrls ? { link_urls: linkUrls } : {}),
      labels,
      sessions: session ? { ...record.sessions, [record.agent]: session } : record.sessions,
    };
  }
  const place = placeOf(core, terminal);
  const known = record && samePlace(record.terminal, place) ? record : null;
  const running = agent ?? known?.agent ?? null;
  const session = agent && sessionOf(agent, foregroundPids(terminal.pid));
  const base = known ?? newRecord(slugOf(terminal), {});
  const { link_urls: ignoredUrls, ...cleanBase } = base;
  return {
    ...cleanBase,
    kind: 'adopted',
    phase: 'running',
    terminal: place,
    agent: running,
    cwd: session || !known ? folderOf(terminal) : known.cwd,
    ...(linkUrls ? { link_urls: linkUrls } : {}),
    labels,
    sessions: session ? { [agent]: session } : known && running === known.agent ? known.sessions : {},
  };
}

async function remember(terminal, core, { limit = 0, read: readLive = readSession } = {}) {
  const slug = slugOf(terminal);
  const read = () => {
    const stored = readRecord(slug);
    return stored?.kind === 'seat' && stored.phase !== 'closed' ? settle(stored, { core, terminals: [terminal] }) : stored;
  };
  const isForeign = record => record?.kind === 'seat' && record.phase !== 'closed' && !samePlace(record.terminal, placeOf(core, terminal));
  const before = read();
  if (isForeign(before) || ['closing', 'releasing'].includes(before?.phase)) return;
  const usable = record => (record?.phase === 'closed' ? null : record);
  if (isSame(refreshed(usable(before), terminal, core), readRecord(slug))) return;
  await withNode(slug, async () => {
    const { core: owner, terminal: latest } = await readLive(terminal.address);
    if (owner !== core || latest.state !== 'live' || latest.created_ms !== terminal.created_ms || slugOf(latest) !== slug) return;
    const current = read();
    if (isForeign(current) || ['closing', 'releasing'].includes(current?.phase)) return;
    const next = refreshed(usable(current), latest, core);
    if (current?.kind === 'seat' && current.phase === 'closed') archiveNode(slug);
    writeRecord(next);
    if (!next.swapped || current.swapped) return;
    const { agent, model, sessions, swapped: { from } } = next;
    appendHistory(slug, { event: 'swap', from, agent, model, session: sessions[agent] ?? null });
    await setLabels(latest.address, { 'agent.name': agent, 'agent.session': sessions[agent] ?? '' });
  }, { limit });
}

export async function observe({ core, terminals }, { limit = 0, onError = null, read = readSession } = {}) {
  if (!core) return;
  const managed = terminals.filter(terminal => terminal.state === 'live' && isSlug(slugOf(terminal) ?? ''));
  for (const terminal of managed) {
    if (managed.some(other => other !== terminal && slugOf(other) === slugOf(terminal))) continue;
    try {
      await remember(terminal, core, { limit, read });
    } catch (error) {
      if (onError) onError(error);
      continue;
    }
  }
}

function endedBefore(record, { finished_ms: finished }) {
  if (record.kind !== 'seat') return '';
  let seat;
  try { seat = readSeat(record.slug); } catch { return '再起動の前の状態を読み取れない'; }
  if (seat?.phase !== 'empty' || seat.request !== record.request) return '';
  const { exit, signal, at } = seat;
  const isCutOff = STOP_SIGNALS.has(signal ?? exit - 128) && finished - at < SHUTDOWN_MS;
  if (isCutOff) return '';
  return `再起動の前に${signal ? `シグナル ${signal} で停止` : exit === null ? '終了' : `終了コード ${exit} で終了`}`;
}

function whyGone(record, { core, terminals }) {
  if (record.phase === 'released') return { reason: '完了後に解放', restarted: false };
  if (record.phase === 'releasing') return { reason: '解放の途中で中断', restarted: false };
  const last = record.terminal ?? record.previous.at(-1) ?? null;
  const gone = terminals.filter(terminal => terminal.state !== 'live');
  const launched = !record.terminal && record.launch ? gone.find(terminal => terminal.labels?.['seat.launch'] === record.launch) : null;
  if (!record.terminal && record.launch && !launched) return { reason: UNKNOWN_LAUNCH, restarted: false };
  const ended = launched ?? gone.find(terminal => samePlace(last, placeOf(core, terminal)));
  if (!ended) return { reason: UNRECORDED, restarted: record.kind === 'adopted' };
  if (RESTARTED.has(ended.reason)) {
    const before = endedBefore(record, ended);
    return { reason: before || '再起動', restarted: !before };
  }
  if (ended.reason === 'killed') return { reason: 'hc kill', restarted: false };
  return { reason: ended.signal ? `シグナル ${ended.signal}` : '終了', restarted: false };
}

export const isAutomatic = ({ kind, restarted, phase }) => kind === 'seat' && Boolean(restarted) && !['closing', 'releasing', 'released'].includes(phase);

export function findLost(all, records = listRecords()) {
  return records.flatMap(({ slug, record, error }) => {
    if (error) return [{ slug, error }];
    if (record.phase === 'closed') return [];
    const settled = settle(record, all);
    const owner = ownerOf(settled);
    if (owner && owner !== all.core) return [];
    if (isLive(settled, all.core, all.terminals)) return [];
    const { reason, restarted } = whyGone(settled, all);
    if (record.kind === 'adopted' && !restarted) return [];
    const session = record.sessions[record.agent] ?? null;
    return [{
      slug,
      kind: record.kind,
      reason,
      restarted,
      phase: record.phase,
      agent: record.agent ?? null,
      cwd: record.cwd,
      parent: record.labels['tree.parent'] || null,
      labels: recordLabels(settled),
      places: [record.terminal, ...record.previous].filter(Boolean),
      session,
      resumable: Boolean(findTranscript(record.agent, session)),
      command: record.phase === 'closing' ? `hct close ${slug}` : record.kind === 'seat' ? `hct up --restore ${slug}` : resumeCommand({ agent: record.agent, session, cwd: record.cwd }),
    }];
  });
}

export function describeLost(all, records) {
  return findLost(all, records).map(entry => {
    const starting = entry.kind === 'seat' && entry.phase === 'starting' && [UNKNOWN_LAUNCH, UNRECORDED].includes(entry.reason) && isBusy(entry.slug);
    return starting ? { ...entry, starting, reason: '起動中', command: null } : entry;
  });
}

export function parentsFirst(lost) {
  const bySlug = new Map(lost.map(entry => [entry.slug, entry]));
  const depth = entry => {
    const seen = new Set();
    let count = 0;
    for (let current = entry; current && !seen.has(current.slug); current = bySlug.get(current.parent)) {
      seen.add(current.slug);
      count += 1;
    }
    return count;
  };
  return [...lost].sort((a, b) => depth(a) - depth(b) || a.slug.localeCompare(b.slug));
}

export function describeNodes(all, now = Date.now(), { seatOf = readSeat, conversationFor = conversationOf } = {}) {
  const nodes = new Map();
  const outcomes = [];
  const markerCandidates = [];
  const records = listRecords();
  const lost = describeLost(all, records);
  for (const { slug, record, error } of records) {
    if (error || record.phase === 'closed') continue;
    const settled = settle(record, all);
    const terminal = terminalOf(settled, all);
    if (!terminal) continue;
    const seat = settled.kind === 'seat' ? seatOf(slug) : null;
    const { id: result, problem } = resultState(slug, settled);
    nodes.set(terminal.address, {
      slug,
      kind: settled.kind,
      agent: settled.agent ?? null,
      model: settled.model ?? null,
      session: settled.sessions[settled.agent] ?? null,
      phase: settled.phase,
      previous: settled.kind === 'seat' ? settled.previous : [],
      resumable: Boolean(findTranscript(settled.agent, settled.sessions[settled.agent])),
      swapping: settled.swap ? swapCommand(slug, settled.swap) : null,
      empty: settled.kind === 'seat' && seat?.phase === 'empty',
      exit: seat?.exit ?? null,
      signal: seat?.signal ?? null,
      unread: result !== null,
      result,
      problem,
      markerProblem: null,
      markerUnconfirmed: null,
      reported: result === null ? reportOf(slug, settled) : null,
      limit: null,
    });
    if (settled.kind === 'seat' && settled.generation) {
      markerCandidates.push({ slug, settled, terminal, seat });
    }
    for (const [agent, session] of Object.entries(settled.sessions)) {
      const outcome = outcomeOf(agent, session);
      if (outcome) outcomes.push({ ...outcome, agent, address: agent === settled.agent ? terminal.address : null });
    }
  }
  const limits = assess(outcomes, now);
  for (const limit of limits) {
    if (limit?.address) nodes.get(limit.address).limit = limit;
  }
  for (const { slug, settled, terminal, seat } of markerCandidates) {
    const node = nodes.get(terminal.address);
    const conversation = seat?.alive ? conversationFor(settled) : null;
    const canCheck = isEligibleSeat(settled, terminal, { core: all.core, seat, limit: node.limit, conversation });
    const marker = inspectFileReport(slug, settled, canCheck ? terminal : null);
    node.markerProblem = marker.state === 'invalid' ? marker.reason : null;
    node.markerUnconfirmed = marker.state === 'unconfirmed'
      ? { status: marker.status, reason: marker.reason, markerTime: marker.markerTime }
      : null;
  }
  return {
    nodes,
    limits: summarizeLimits(limits),
    lost,
    open: records.flatMap(({ slug, record }) => (record?.kind === 'seat' && !['closed', 'released'].includes(record.phase) ? [{ slug, parent: record.labels['tree.parent'] ?? null }] : [])),
    unreadable: records.filter(({ error }) => error).map(({ slug }) => slug),
  };
}
