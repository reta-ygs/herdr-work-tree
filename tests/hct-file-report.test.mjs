import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { buildArguments } from '../src/agents.mjs';
import { buildBoard } from '../src/board.mjs';
import { formatCheckOutput } from '../src/check.mjs';
import {
  collectFileReports, DONE_CLAIM_STALE_MS, hasUnrecordedDone, inspectFileReport, isEligibleSeat, MARKER_FILE, MAX_MARKER_BYTES, parseMarker, turnFloor,
} from '../src/file-report.mjs';
import { createNode, newRecord, readRecord, reportOf, sharedFile, writeRecord, writeShared } from '../src/nodes.mjs';
import { describeNodes, nextObserved } from '../src/observe.mjs';
import { whyLines } from '../src/report.mjs';
import { describeRole } from '../src/role.mjs';

let state;
let previousState;

before(() => {
  state = fs.mkdtempSync(path.join(os.tmpdir(), 'hct-file-report.'));
  previousState = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
});

after(() => {
  if (previousState === undefined) delete process.env.XDG_STATE_HOME;
  else process.env.XDG_STATE_HOME = previousState;
  fs.rmSync(state, { recursive: true, force: true });
});

const GEN = '0123456789abcdef';
const OTHER_GEN = 'fedcba9876543210';
const BASE_MS = Date.now() - 60_000;

const makeRecord = (slug, overrides = {}) => newRecord(slug, {
  phase: 'running',
  agent: 'codex',
  cwd: '/tmp/work',
  launch: `launch-${slug}`,
  request: 'req-1',
  requested_ms: BASE_MS,
  turn: 0,
  generation: GEN,
  generationResult: null,
  terminal: { core: 'core-1', address: 't2', created_ms: BASE_MS },
  labels: { 'tree.slug': slug, 'tree.parent': 'coord', 'tree.role': 'lead' },
  sessions: { codex: '11111111-1111-4111-8111-111111111111' },
  ...overrides,
});

const makeTerminal = (slug, overrides = {}) => ({
  address: 't2',
  name: slug,
  state: 'live',
  pid: 4200,
  created_ms: BASE_MS,
  status_ms: BASE_MS + 10_000,
  turn: 1,
  labels: { 'tree.slug': slug, 'tree.parent': 'coord', 'tree.role': 'lead', 'seat.launch': `launch-${slug}` },
  status: { app: 'codex', state: 'idle' },
  ...overrides,
});

const makeParent = (overrides = {}) => ({
  address: 't1',
  name: 'coord',
  state: 'live',
  pid: 4100,
  created_ms: BASE_MS - 5_000,
  status_ms: BASE_MS,
  turn: 1,
  labels: { 'tree.slug': 'coord', 'tree.role': 'coordinator' },
  status: { app: 'claude', state: 'idle' },
  ...overrides,
});

const makeSeat = (overrides = {}) => ({
  pid: 4200,
  alive: true,
  phase: 'running',
  request: 'req-1',
  agent: 4201,
  exit: null,
  signal: null,
  failed: false,
  ...overrides,
});

test('parseMarker allows only the fixed 3-key schema and rejects arbitrary fields', () => {
  assert.deepEqual(parseMarker(JSON.stringify({ version: 1, status: 'report', generation: GEN })), { ok: true, status: 'report', generation: GEN });
  assert.deepEqual(parseMarker(JSON.stringify({ version: 1, status: 'done', generation: GEN })), { ok: true, status: 'done', generation: GEN });

  for (const bad of [
    'not json',
    '[]',
    'null',
    JSON.stringify({ version: 2, status: 'report', generation: GEN }),
    JSON.stringify({ version: 1, status: 'cancelled', generation: GEN }),
    JSON.stringify({ version: 1, status: 'done', generation: 'short' }),
    JSON.stringify({ version: 1, status: 'report' }),
    JSON.stringify({ version: 1, status: 'report', generation: GEN, path: '/etc/passwd' }),
    JSON.stringify({ version: 1, status: 'done', generation: GEN, message: 'arbitrary text' }),
    JSON.stringify({ version: 1, status: 'done', generation: GEN, command: 'rm -rf /' }),
    JSON.stringify({ version: 1, status: 'done', generation: GEN, target: 'coord' }),
    JSON.stringify({ version: 1, status: 'done', generation: GEN, slug: 'other-seat' }),
    JSON.stringify({ version: 1, status: 'done', generation: GEN, issue: 'TSK-711' }),
  ]) {
    assert.equal(parseMarker(bad).ok, false, bad);
  }
});

test('inspectFileReport rejects drafts, stale results, symlinks, hardlinks, oversized and broken files', () => {
  const slug = 'inspect-1';
  const record = makeRecord(slug);
  createNode(slug);
  writeRecord(record);

  assert.equal(inspectFileReport(slug, record).state, 'none');

  writeShared(slug, 'result.md', '下書き\n');
  assert.equal(inspectFileReport(slug, record).state, 'none');

  const older = new Date(BASE_MS + 2_000);
  const newer = new Date(BASE_MS + 4_000);
  writeShared(slug, 'result.md', '結果本文\n', { time: older });
  writeShared(slug, MARKER_FILE, JSON.stringify({ version: 1, status: 'report', generation: GEN }), { time: newer });
  const ready = inspectFileReport(slug, record);
  assert.equal(ready.state, 'ready');
  assert.equal(ready.status, 'report');

  writeShared(slug, 'result.md', '新しい下書き\n', { time: new Date(BASE_MS + 6_000) });
  assert.equal(inspectFileReport(slug, record).state, 'draft');

  writeShared(slug, 'result.md', '結果本文\n', { time: older });
  writeShared(slug, MARKER_FILE, JSON.stringify({ version: 1, status: 'done', generation: OTHER_GEN }), { time: newer });
  assert.equal(inspectFileReport(slug, record).state, 'stale');

  writeShared(slug, MARKER_FILE, JSON.stringify({ version: 1, status: 'done', generation: GEN }), { time: newer });
  assert.equal(inspectFileReport(slug, { ...record, generationResult: ready.resultId }).state, 'stale');

  writeShared(slug, 'result.md', '   \n\t  ', { time: older });
  assert.equal(inspectFileReport(slug, record).state, 'invalid');

  writeShared(slug, 'result.md', '有効\n', { time: older });
  writeShared(slug, MARKER_FILE, `${' '.repeat(MAX_MARKER_BYTES + 1)}`, { time: newer });
  assert.equal(inspectFileReport(slug, record).state, 'invalid');

  fs.rmSync(sharedFile(slug, MARKER_FILE), { force: true });
  fs.symlinkSync('/etc/hostname', sharedFile(slug, MARKER_FILE));
  assert.equal(inspectFileReport(slug, record).state, 'invalid');

  fs.rmSync(sharedFile(slug, MARKER_FILE), { force: true });
  const outside = path.join(state, 'outside.json');
  fs.writeFileSync(outside, JSON.stringify({ version: 1, status: 'done', generation: GEN }));
  fs.linkSync(outside, sharedFile(slug, MARKER_FILE));
  assert.equal(inspectFileReport(slug, record).state, 'invalid');
});

test('isEligibleSeat rejects working, blocked, error, limited, empty, swapped, coord, adopted and changed conversations', () => {
  const slug = 'elig-1';
  const record = makeRecord(slug);
  const terminal = makeTerminal(slug);
  const seat = makeSeat();
  const base = { core: 'core-1', seat, limit: null, conversation: { agent: 'codex', session: record.sessions.codex } };

  assert.equal(isEligibleSeat(record, terminal, base), true);
  assert.equal(isEligibleSeat(record, { ...terminal, status: { app: 'codex', state: 'done' } }, base), true);
  assert.equal(isEligibleSeat({ ...record, slug: 'coord' }, makeTerminal('coord'), base), false);
  assert.equal(isEligibleSeat({ ...record, kind: 'adopted' }, terminal, base), false);
  assert.equal(isEligibleSeat({ ...record, phase: 'starting' }, terminal, base), false);
  assert.equal(isEligibleSeat({ ...record, swap: { agent: 'claude' } }, terminal, base), false);
  assert.equal(isEligibleSeat({ ...record, generation: undefined }, terminal, base), false);
  assert.equal(isEligibleSeat(record, { ...terminal, status: { app: 'codex', state: 'working' } }, base), false);
  assert.equal(isEligibleSeat(record, { ...terminal, status: { app: 'codex', state: 'blocked', kind: 'permission' } }, base), false);
  assert.equal(isEligibleSeat(record, { ...terminal, status: { app: 'codex', state: 'error' } }, base), false);
  assert.equal(isEligibleSeat(record, terminal, { ...base, seat: { ...seat, phase: 'empty' } }), false);
  assert.equal(isEligibleSeat(record, terminal, { ...base, seat: { ...seat, request: 'old-req' } }), false);
  assert.equal(isEligibleSeat(record, terminal, { ...base, limit: { lifted: false } }), false);
  assert.equal(isEligibleSeat(record, terminal, { ...base, conversation: { agent: 'codex', session: '22222222-2222-4222-8222-222222222222' } }), false);

  const agyRecord = makeRecord('agy-1', { agent: 'agy', sessions: {} });
  const agyTerminal = makeTerminal('agy-1', { status: { app: 'antigravity', state: 'idle' } });
  assert.equal(isEligibleSeat(agyRecord, agyTerminal, { core: 'core-1', seat, limit: null, conversation: null }), true);
});

test('turnFloor and inspectFileReport prevent past-turn and pre-reboot misattribution', () => {
  const slug = 'turn-guard';
  const t1End = BASE_MS + 10_000;
  const t2End = BASE_MS + 20_000;
  const t3End = BASE_MS + 30_000;
  const record = makeRecord(slug);
  createNode(slug);
  writeRecord(record);

  writeShared(slug, 'result.md', 'ターン2の結果\n', { time: new Date(BASE_MS + 15_000) });
  writeShared(slug, MARKER_FILE, JSON.stringify({ version: 1, status: 'done', generation: GEN }), { time: new Date(BASE_MS + 16_000) });

  const turn3 = makeTerminal(slug, { turn: 3, status_ms: t3End });
  const observedTurn2 = {
    ...record,
    observed: { address: 't2', created_ms: BASE_MS, generation: GEN, turn: 3, endedAt: t3End, previousTurn: 2, previousEndedAt: t2End },
  };
  assert.equal(inspectFileReport(slug, observedTurn2, turn3).state, 'stale');

  const missedTurn2 = {
    ...record,
    observed: { address: 't2', created_ms: BASE_MS, generation: GEN, turn: 3, endedAt: t3End, previousTurn: 1, previousEndedAt: t1End },
  };
  assert.equal(turnFloor(missedTurn2, turn3), null);
  assert.equal(inspectFileReport(slug, missedTurn2, turn3).state, 'unconfirmed');

  const restoredZero = makeTerminal(slug, { address: 't9', created_ms: BASE_MS + 40_000, turn: 0, status_ms: BASE_MS + 40_500 });
  assert.equal(turnFloor(record, restoredZero), null);
  assert.equal(inspectFileReport(slug, record, restoredZero).state, 'unconfirmed');

  const restoredTurn1 = makeTerminal(slug, { address: 't9', created_ms: BASE_MS + 40_000, turn: 1, status_ms: BASE_MS + 45_000 });
  const restoredRecord = makeRecord(slug, { requested_ms: BASE_MS + 40_000, terminal: { core: 'core-1', address: 't9', created_ms: BASE_MS + 40_000 } });
  assert.equal(inspectFileReport(slug, restoredRecord, restoredTurn1).state, 'stale');

  writeShared(slug, 'result.md', 'ターン3の新しい結果\n', { time: new Date(BASE_MS + 25_000) });
  writeShared(slug, MARKER_FILE, JSON.stringify({ version: 1, status: 'done', generation: GEN }), { time: new Date(BASE_MS + 26_000) });
  assert.equal(inspectFileReport(slug, observedTurn2, turn3).state, 'ready');
});

test('collectFileReports separates report from done, avoids duplicates, retries DB failures and never types into parents', async () => {
  const reportSlug = 'rep-only';
  const doneSlug = 'rep-done';
  const brokenSlug = 'rep-broken';
  const normalSlug = 'rep-normal';

  const reportRecord = makeRecord(reportSlug, { terminal: { core: 'core-1', address: 't2', created_ms: BASE_MS } });
  const doneRecord = makeRecord(doneSlug, { agent: 'agy', sessions: {}, terminal: { core: 'core-1', address: 't3', created_ms: BASE_MS } });
  const brokenRecord = makeRecord(brokenSlug, { terminal: { core: 'core-1', address: 't4', created_ms: BASE_MS } });
  const normalRecord = makeRecord(normalSlug, { terminal: { core: 'core-1', address: 't5', created_ms: BASE_MS } });
  for (const rec of [reportRecord, doneRecord, brokenRecord, normalRecord]) writeRecord(rec);

  const t1 = new Date(BASE_MS + 2_000);
  const t2 = new Date(BASE_MS + 4_000);
  writeShared(reportSlug, 'result.md', '秘密の本文は親へ送らない\n', { time: t1 });
  writeShared(reportSlug, MARKER_FILE, JSON.stringify({ version: 1, status: 'report', generation: GEN }), { time: t2 });
  writeShared(doneSlug, 'result.md', '作業完了の結果\n', { time: t1 });
  writeShared(doneSlug, MARKER_FILE, JSON.stringify({ version: 1, status: 'done', generation: GEN }), { time: t2 });
  writeShared(brokenSlug, 'result.md', '本文\n', { time: t1 });
  writeShared(brokenSlug, MARKER_FILE, '{broken', { time: t2 });
  writeShared(normalSlug, 'result.md', '通常の報告\n', { time: t1 });

  const parent = makeParent();
  const terminals = [
    parent,
    makeTerminal(reportSlug, { address: 't2', pid: 4200 }),
    makeTerminal(doneSlug, { address: 't3', pid: 4300, status: { app: 'antigravity', state: 'idle' } }),
    makeTerminal(brokenSlug, { address: 't4', pid: 4400 }),
    makeTerminal(normalSlug, { address: 't5', pid: 4500 }),
  ];
  const seats = new Map([
    [reportSlug, makeSeat({ pid: 4200 })],
    [doneSlug, makeSeat({ pid: 4300 })],
    [brokenSlug, makeSeat({ pid: 4400 })],
    [normalSlug, makeSeat({ pid: 4500 })],
  ]);

  const completed = [];
  let failDb = true;
  const runCollect = () => collectFileReports({
    isRunning: async () => true,
    readAll: async () => ({ core: 'core-1', terminals }),
    readOne: async address => ({ core: 'core-1', terminal: terminals.find(t => t.address === address) }),
    seatOf: slug => seats.get(slug),
    conversationFor: record => (record.agent === 'codex' ? { agent: 'codex', session: record.sessions.codex } : null),
    complete: async (ref, options) => {
      if (failDb) throw new Error('DB に接続できない');
      completed.push({ ref, options });
      return { moved: [], refused: [] };
    },
  });

  const first = await runCollect();
  assert.deepEqual(completed, []);
  assert.equal(readRecord(reportSlug).fileReport.done, 'none');
  assert.equal(readRecord(reportSlug).fileReport.notified, undefined);
  assert.equal(reportOf(reportSlug, readRecord(reportSlug)).session, null);
  assert.equal(readRecord(doneSlug).fileReport.done, 'pending');
  assert.equal(reportOf(doneSlug, readRecord(doneSlug)).session, null);
  assert.equal(readRecord(normalSlug).fileReport, undefined);
  assert.ok(first.entries.some(entry => entry.slug === reportSlug && entry.status === 'report' && entry.done === 'none'));
  assert.ok(first.entries.some(entry => entry.slug === doneSlug && entry.status === 'done' && entry.done === 'pending'));
  assert.ok(first.entries.some(entry => entry.slug === brokenSlug && entry.status === 'invalid'));

  failDb = false;
  const second = await runCollect();
  assert.deepEqual(completed.map(({ ref }) => ref), [`work:${doneSlug}`]);
  assert.equal(readRecord(doneSlug).fileReport.done, 'done');
  assert.deepEqual(reportOf(doneSlug, readRecord(doneSlug)).session, { address: 't3', created_ms: BASE_MS, turn: 1 });
  assert.ok(second.entries.some(entry => entry.slug === doneSlug && entry.done === 'done'));
  assert.equal(second.entries.some(entry => entry.slug === reportSlug), false);

  const third = await runCollect();
  assert.equal(completed.length, 1);
  assert.deepEqual(third.entries.filter(entry => entry.slug !== brokenSlug), []);
});

test('concurrent collectFileReports claims done exclusively, skips stale pending on turn change, and sweeps abandoned claims', async () => {
  const raceSlug = 'rep-race';
  const staleSlug = 'rep-stale-pending';
  const abandonedSlug = 'rep-abandoned';

  const t1 = new Date(BASE_MS + 2_000);
  const t2 = new Date(BASE_MS + 4_000);

  writeRecord(makeRecord(raceSlug, { agent: 'agy', sessions: {}, terminal: { core: 'core-1', address: 't21', created_ms: BASE_MS } }));
  writeShared(raceSlug, 'result.md', '同時実行テスト\n', { time: t1 });
  writeShared(raceSlug, MARKER_FILE, JSON.stringify({ version: 1, status: 'done', generation: GEN }), { time: t2 });

  const parentA = makeParent({ address: 't1', pid: 4100 });
  const raceTerminal = makeTerminal(raceSlug, { address: 't21', pid: 5100, status: { app: 'antigravity', state: 'idle' } });
  let completeCalls = 0;
  const runRace = () => collectFileReports({
    isRunning: async () => true,
    readAll: async () => ({ core: 'core-1', terminals: [parentA, raceTerminal] }),
    readOne: async address => ({ core: 'core-1', terminal: [parentA, raceTerminal].find(t => t.address === address) }),
    seatOf: () => makeSeat({ pid: 5100 }),
    conversationFor: () => null,
    complete: async () => {
      completeCalls += 1;
      await new Promise(resolve => setTimeout(resolve, 40));
      return { moved: [{ wait_id: 'me/peer/work-12345678', ext: { outcome: 'done' } }], refused: [] };
    },
  });

  const [r1, r2] = await Promise.all([runRace(), runRace()]);
  assert.equal(completeCalls, 1);
  assert.equal(r1.moved.length + r2.moved.length, 1);
  assert.equal(readRecord(raceSlug).fileReport.done, 'done');

  writeRecord(makeRecord(staleSlug, {
    agent: 'agy',
    sessions: {},
    terminal: { core: 'core-1', address: 't23', created_ms: BASE_MS + 20_000 },
    requested_ms: BASE_MS + 20_000,
    fileReport: {
      resultId: 'old-result',
      markerId: 'old-marker',
      generation: GEN,
      status: 'done',
      acceptedAt: BASE_MS,
      session: { address: 't20', created_ms: BASE_MS, turn: 2 },
      done: 'pending',
    },
  }));
  const staleTerminal = makeTerminal(staleSlug, { address: 't23', pid: 5300, created_ms: BASE_MS + 20_000, turn: 0, status: { app: 'antigravity', state: 'idle' } });
  let staleComplete = 0;
  await collectFileReports({
    isRunning: async () => true,
    readAll: async () => ({ core: 'core-1', terminals: [parentA, staleTerminal] }),
    readOne: async address => ({ core: 'core-1', terminal: [parentA, staleTerminal].find(t => t.address === address) }),
    seatOf: () => makeSeat({ pid: 5300 }),
    conversationFor: () => null,
    complete: async () => { staleComplete += 1; return { moved: [], refused: [] }; },
  });
  assert.equal(staleComplete, 0);
  assert.equal(readRecord(staleSlug).fileReport.done, 'skipped');

  writeRecord(makeRecord(abandonedSlug, {
    agent: 'agy',
    sessions: {},
    terminal: { core: 'core-1', address: 't24', created_ms: BASE_MS },
  }));
  writeShared(abandonedSlug, 'result.md', '中断復旧テスト\n', { time: t1 });
  writeShared(abandonedSlug, MARKER_FILE, JSON.stringify({ version: 1, status: 'done', generation: GEN }), { time: t2 });
  const inspectedAbandoned = inspectFileReport(abandonedSlug, readRecord(abandonedSlug));
  writeRecord({
    ...readRecord(abandonedSlug),
    fileReport: {
      resultId: inspectedAbandoned.resultId,
      markerId: inspectedAbandoned.markerId,
      generation: GEN,
      status: 'done',
      acceptedAt: BASE_MS + 5_000,
      session: { address: 't24', created_ms: BASE_MS, turn: 1 },
      done: 'recording',
      doneClaim: 'dead-claim',
      doneClaimedAt: BASE_MS + 5_000,
      notified: 'sending',
    },
  });
  const abandonedTerminal = makeTerminal(abandonedSlug, { address: 't24', pid: 5400, status: { app: 'antigravity', state: 'idle' } });
  let recoveredComplete = 0;
  const futureNow = BASE_MS + 5_000 + DONE_CLAIM_STALE_MS + 1_000;
  await collectFileReports({
    now: () => futureNow,
    isRunning: async () => true,
    readAll: async () => ({ core: 'core-1', terminals: [parentA, abandonedTerminal] }),
    readOne: async address => ({ core: 'core-1', terminal: [parentA, abandonedTerminal].find(t => t.address === address) }),
    seatOf: () => makeSeat({ pid: 5400 }),
    conversationFor: () => null,
    complete: async () => { recoveredComplete += 1; return { moved: [], refused: [] }; },
  });
  assert.equal(recoveredComplete, 1);
  assert.equal(readRecord(abandonedSlug).fileReport.done, 'done');
});

test('buildArguments and describeRole include generation marker guidance for seats only', () => {
  const args = buildArguments({
    agent: 'agy',
    resume: false,
    session: null,
    model: null,
    prompt: 'brief',
    shared: '/tmp/shared',
    duty: 'seat',
    picksAgent: false,
    generation: GEN,
  });
  const prompt = args.at(-1);
  assert.match(prompt, /\/tmp\/shared\/result\.md/);
  assert.match(prompt, new RegExp(`"status":"report","generation":"${GEN}"`));
  assert.match(prompt, /"status":"done"/);
  assert.match(prompt, /hct report <ファイル>/);

  const legacy = buildArguments({
    agent: 'codex',
    resume: false,
    session: null,
    model: null,
    prompt: 'brief',
    shared: '/tmp/shared',
    duty: 'seat',
    picksAgent: false,
  });
  assert.doesNotMatch(legacy.at(-1), /report\.json/);

  const board = buildBoard({
    terminals: [makeParent(), makeTerminal('lead-1', { address: 't2' })],
    waits: [],
  });
  const seatRole = describeRole(board, 't2', { isSeat: true, generation: GEN });
  assert.match(seatRole, new RegExp(`report\\.json[^\\n]*"generation":"${GEN}"`));
  assert.match(seatRole, /report\.json に "status":"done" を書く/);
  assert.doesNotMatch(seatRole, /担当した作業が終わり、ほかが待ち得るときは hct done を実行する/);
  const legacySeatRole = describeRole(board, 't2', { isSeat: true });
  assert.match(legacySeatRole, /担当した作業が終わり、ほかが待ち得るときは hct done を実行する/);
  const coordRole = describeRole(board, 't1', { isSeat: true, generation: GEN });
  assert.doesNotMatch(coordRole, /report\.json/);
});

test('conversation change revokes generation eligibility even after sessions map updates', async () => {
  const slug = 'revoked-conv';
  createNode(slug);
  const t1 = new Date(BASE_MS + 1_000);
  const t2 = new Date(BASE_MS + 2_000);
  const record = makeRecord(slug, {
    agent: 'claude',
    sessions: { claude: 'sess-new' },
    generationSession: 'sess-old',
    terminal: { core: 'core-1', address: 't30', created_ms: BASE_MS },
  });
  writeRecord(record);
  writeShared(slug, 'result.md', '旧会話の結果\n', { time: t1 });
  writeShared(slug, MARKER_FILE, JSON.stringify({ version: 1, status: 'done', generation: GEN }), { time: t2 });

  const terminal = makeTerminal(slug, { address: 't30', pid: 6000, status: { app: 'claude', state: 'idle' } });
  const parent = makeParent();
  assert.equal(isEligibleSeat(record, terminal, { core: 'core-1', seat: makeSeat({ pid: 6000 }), conversation: { session: 'sess-new' } }), false);
  assert.equal(isEligibleSeat({ ...record, generationRevoked: true }, terminal, { core: 'core-1', seat: makeSeat({ pid: 6000 }), conversation: { session: 'sess-old' } }), false);
  const pinnedCodex = makeRecord('codex-pinned', {
    agent: 'codex',
    sessions: { codex: 'sess-initial' },
    generationSession: 'sess-initial',
    terminal: { core: 'core-1', address: 't30b', created_ms: BASE_MS },
  });
  const codexTerminal = makeTerminal('codex-pinned', { address: 't30b', pid: 6001, status: { app: 'codex', state: 'idle' } });
  assert.equal(isEligibleSeat(pinnedCodex, codexTerminal, { core: 'core-1', seat: makeSeat({ pid: 6001 }), conversation: { session: 'sess-switched' } }), false);

  let completed = 0;
  await collectFileReports({
    isRunning: async () => true,
    readAll: async () => ({ core: 'core-1', terminals: [parent, terminal] }),
    readOne: async address => ({ core: 'core-1', terminal: [parent, terminal].find(t => t.address === address) }),
    seatOf: () => makeSeat({ pid: 6000 }),
    conversationFor: () => ({ session: 'sess-new' }),
    complete: async () => { completed += 1; return { moved: [], refused: [] }; },
  });
  assert.equal(completed, 0);
});

test('collectFileReports passes marker timestamp to completeWork across retries', async () => {
  const slug = 'marker-time';
  createNode(slug);
  const markerMs = BASE_MS + 2_000;
  writeRecord(makeRecord(slug, {
    agent: 'agy',
    sessions: {},
    terminal: { core: 'core-1', address: 't31', created_ms: BASE_MS },
  }));
  writeShared(slug, 'result.md', '時刻固定テスト\n', { time: new Date(BASE_MS + 1_000) });
  writeShared(slug, MARKER_FILE, JSON.stringify({ version: 1, status: 'done', generation: GEN }), { time: new Date(markerMs) });

  const parent = makeParent();
  const terminal = makeTerminal(slug, { address: 't31', pid: 6100, status: { app: 'antigravity', state: 'idle' } });
  const seenTimes = [];
  let failOnce = true;
  const runAt = at => collectFileReports({
    now: () => at,
    isRunning: async () => true,
    readAll: async () => ({ core: 'core-1', terminals: [parent, terminal] }),
    readOne: async address => ({ core: 'core-1', terminal: [parent, terminal].find(t => t.address === address) }),
    seatOf: () => makeSeat({ pid: 6100 }),
    conversationFor: () => null,
    complete: async (_ref, opts) => {
      seenTimes.push(opts.now.getTime());
      if (failOnce) {
        failOnce = false;
        throw new Error('store unavailable');
      }
      return { moved: [], refused: [] };
    },
    send: async () => ({ state: 'sent', reason: '' }),
  });

  await runAt(markerMs + 60_000);
  assert.equal(readRecord(slug).fileReport.done, 'pending');
  assert.equal(readRecord(slug).fileReport.eventAt, markerMs);
  await runAt(markerMs + 180_000);
  assert.equal(readRecord(slug).fileReport.done, 'done');
  assert.deepEqual(seenTimes, [markerMs, markerMs]);
});

test('unreadable shared directory on one seat does not block other seats', async () => {
  const brokenSlug = 'broken-perm';
  const goodSlug = 'good-peer';
  createNode(brokenSlug);
  createNode(goodSlug);
  const t1 = new Date(BASE_MS + 1_000);
  const t2 = new Date(BASE_MS + 2_000);
  writeRecord(makeRecord(brokenSlug, {
    agent: 'agy',
    sessions: {},
    terminal: { core: 'core-1', address: 't32', created_ms: BASE_MS },
  }));
  writeRecord(makeRecord(goodSlug, {
    agent: 'agy',
    sessions: {},
    terminal: { core: 'core-1', address: 't33', created_ms: BASE_MS },
  }));
  writeShared(goodSlug, 'result.md', '正常席の結果\n', { time: t1 });
  writeShared(goodSlug, MARKER_FILE, JSON.stringify({ version: 1, status: 'report', generation: GEN }), { time: t2 });

  const parent = makeParent();
  const brokenTerminal = makeTerminal(brokenSlug, { address: 't32', pid: 6200, status: { app: 'antigravity', state: 'idle' } });
  const goodTerminal = makeTerminal(goodSlug, { address: 't33', pid: 6300, status: { app: 'antigravity', state: 'idle' } });
  const brokenDir = path.dirname(sharedFile(brokenSlug, MARKER_FILE));
  fs.chmodSync(brokenDir, 0o000);
  try {
    const collected = await collectFileReports({
      isRunning: async () => true,
      readAll: async () => ({ core: 'core-1', terminals: [parent, brokenTerminal, goodTerminal] }),
      readOne: async address => ({ core: 'core-1', terminal: [parent, brokenTerminal, goodTerminal].find(t => t.address === address) }),
      seatOf: slug => makeSeat({ pid: slug === brokenSlug ? 6200 : 6300 }),
      conversationFor: () => null,
      complete: async () => ({ moved: [], refused: [] }),
    });
    assert.ok(collected.entries.some(entry => entry.slug === goodSlug && entry.status === 'report' && entry.done === 'none'));
  } finally {
    fs.chmodSync(brokenDir, 0o700);
  }
});

test('rechecks live child state before claiming done', async () => {
  const doneSlug = 'recheck-done';
  const busySlug = 'recheck-busy';
  createNode(doneSlug);
  createNode(busySlug);
  const t1 = new Date(BASE_MS + 1_000);
  const t2 = new Date(BASE_MS + 2_000);
  writeRecord(makeRecord(doneSlug, {
    agent: 'agy',
    sessions: {},
    terminal: { core: 'core-1', address: 't34', created_ms: BASE_MS },
  }));
  writeShared(doneSlug, 'result.md', '完了直前変化\n', { time: t1 });
  writeShared(doneSlug, MARKER_FILE, JSON.stringify({ version: 1, status: 'done', generation: GEN }), { time: t2 });

  const parent = makeParent();
  const doneIdle = makeTerminal(doneSlug, { address: 't34', pid: 6400, turn: 1, status: { app: 'antigravity', state: 'idle' } });
  const doneMoved = makeTerminal(doneSlug, { address: 't34', pid: 6400, turn: 2, status: { app: 'antigravity', state: 'idle' } });

  let doneReads = 0;
  let doneCompleted = 0;
  await collectFileReports({
    isRunning: async () => true,
    readAll: async () => ({ core: 'core-1', terminals: [parent, doneIdle] }),
    readOne: async address => {
      if (address === 't34') {
        doneReads += 1;
        return { core: 'core-1', terminal: doneReads === 1 ? doneIdle : doneMoved };
      }
      return { core: 'core-1', terminal: parent };
    },
    seatOf: () => makeSeat({ pid: 6400 }),
    conversationFor: () => null,
    complete: async () => { doneCompleted += 1; return { moved: [], refused: [] }; },
  });
  assert.equal(doneCompleted, 0);
  assert.equal(readRecord(doneSlug).fileReport.done, 'skipped');

  writeRecord(makeRecord(busySlug, {
    agent: 'agy',
    sessions: {},
    terminal: { core: 'core-1', address: 't35', created_ms: BASE_MS },
  }));
  writeShared(busySlug, 'result.md', '作業中変化\n', { time: t1 });
  writeShared(busySlug, MARKER_FILE, JSON.stringify({ version: 1, status: 'done', generation: GEN }), { time: t2 });

  const busyIdle = makeTerminal(busySlug, { address: 't35', pid: 6450, turn: 1, status: { app: 'antigravity', state: 'idle' } });
  const busyWorking = makeTerminal(busySlug, { address: 't35', pid: 6450, turn: 1, status: { app: 'antigravity', state: 'working' } });

  let busyReads = 0;
  let busyCompleted = 0;
  await collectFileReports({
    isRunning: async () => true,
    readAll: async () => ({ core: 'core-1', terminals: [parent, busyIdle] }),
    readOne: async address => {
      if (address === 't35') {
        busyReads += 1;
        return { core: 'core-1', terminal: busyReads === 1 ? busyIdle : busyWorking };
      }
      return { core: 'core-1', terminal: parent };
    },
    seatOf: () => makeSeat({ pid: 6450 }),
    conversationFor: () => null,
    complete: async () => { busyCompleted += 1; return { moved: [], refused: [] }; },
  });
  assert.equal(busyCompleted, 0);
  assert.equal(readRecord(busySlug).fileReport.done, 'pending');
});

test('hasUnrecordedDone blocks premature close after hct result until hct check records done', () => {
  const slug = 'early-close';
  createNode(slug);
  const t1 = new Date(BASE_MS + 1_000);
  const t2 = new Date(BASE_MS + 2_000);
  const record = makeRecord(slug, {
    agent: 'agy',
    sessions: {},
    terminal: { core: 'core-1', address: 't36', created_ms: BASE_MS },
  });
  writeRecord(record);
  writeShared(slug, 'result.md', '早期クローズ防止\n', { time: t1 });
  writeShared(slug, MARKER_FILE, JSON.stringify({ version: 1, status: 'done', generation: GEN }), { time: t2 });
  const terminal = makeTerminal(slug, { address: 't36', pid: 6500, turn: 1, status: { app: 'antigravity', state: 'idle' } });
  const inspected = inspectFileReport(slug, record, terminal);
  assert.equal(inspected.state, 'ready');

  const afterRead = { ...record, read: inspected.resultId };
  assert.equal(hasUnrecordedDone(slug, afterRead, terminal), true);
  assert.equal(hasUnrecordedDone(slug, { ...afterRead, fileReport: { markerId: inspected.markerId, done: 'pending' } }, terminal), true);
  assert.equal(hasUnrecordedDone(slug, { ...afterRead, fileReport: { markerId: inspected.markerId, done: 'recording' } }, terminal), true);
  assert.equal(hasUnrecordedDone(slug, { ...afterRead, fileReport: { markerId: inspected.markerId, done: 'done' } }, terminal), false);
  assert.equal(hasUnrecordedDone(slug, { ...afterRead, generationRevoked: true }, terminal), false);

  writeShared(slug, MARKER_FILE, JSON.stringify({ version: 1, status: 'report', generation: GEN }), { time: new Date(BASE_MS + 3_000) });
  assert.equal(hasUnrecordedDone(slug, afterRead, terminal), false);
});

test('nextObserved and turnFloor prove freshness across 0->2 and 1->3 when working is observed, while rejecting past turns and recreated terminals', async () => {
  const slug02 = 'gap-work-0-2';
  createNode(slug02);
  let rec02 = makeRecord(slug02, { agent: 'agy', sessions: {}, terminal: { core: 'core-1', address: 't40', created_ms: BASE_MS } });
  const working2 = makeTerminal(slug02, { address: 't40', pid: 7000, turn: 1, status_ms: BASE_MS + 15_000, status: { app: 'antigravity', state: 'working' } });
  rec02 = { ...rec02, observed: nextObserved(rec02, working2) };
  assert.equal(rec02.observed.activeTurn, 2);
  assert.equal(rec02.observed.activeSince, BASE_MS + 15_000);

  const blocked2 = makeTerminal(slug02, { address: 't40', pid: 7000, turn: 1, status_ms: BASE_MS + 17_000, status: { app: 'antigravity', state: 'blocked', kind: 'permission' } });
  rec02 = { ...rec02, observed: nextObserved(rec02, blocked2) };
  assert.equal(rec02.observed.activeSince, BASE_MS + 15_000);

  const idle2 = makeTerminal(slug02, { address: 't40', pid: 7000, turn: 2, status_ms: BASE_MS + 20_000, status: { app: 'antigravity', state: 'idle' } });
  assert.deepEqual(turnFloor(rec02, idle2), { floor: BASE_MS + 15_000, strict: true, exact: false });

  writeShared(slug02, 'result.md', '起動前の古い結果\n', { time: new Date(BASE_MS - 1_000) });
  writeShared(slug02, MARKER_FILE, JSON.stringify({ version: 1, status: 'done', generation: GEN }), { time: new Date(BASE_MS - 500) });
  assert.equal(inspectFileReport(slug02, rec02, idle2).state, 'stale');

  writeShared(slug02, 'result.md', 'ターン1または2前半の結果\n', { time: new Date(BASE_MS + 12_000) });
  writeShared(slug02, MARKER_FILE, JSON.stringify({ version: 1, status: 'done', generation: GEN }), { time: new Date(BASE_MS + 13_000) });
  assert.equal(inspectFileReport(slug02, rec02, idle2).state, 'unconfirmed');

  rec02 = { ...rec02, observed: nextObserved(rec02, idle2) };
  assert.equal(rec02.observed.turn, 2);
  assert.equal(rec02.observed.startedAt, BASE_MS + 15_000);
  assert.equal(rec02.observed.activeTurn, undefined);
  assert.equal(inspectFileReport(slug02, rec02, idle2).state, 'unconfirmed');

  writeShared(slug02, 'result.md', 'ターン2の新しい結果\n', { time: new Date(BASE_MS + 18_000) });
  writeShared(slug02, MARKER_FILE, JSON.stringify({ version: 1, status: 'done', generation: GEN }), { time: new Date(BASE_MS + 19_000) });
  writeRecord(rec02);
  assert.equal(inspectFileReport(slug02, rec02, idle2).state, 'ready');

  const completed = [];
  const res02 = await collectFileReports({
    isRunning: async () => true,
    readAll: async () => ({ core: 'core-1', terminals: [makeParent(), idle2] }),
    readOne: async address => ({ core: 'core-1', terminal: address === 't40' ? idle2 : makeParent() }),
    seatOf: () => makeSeat({ pid: 7000 }),
    conversationFor: () => null,
    readReports: async () => [],
    complete: async ref => { completed.push(ref); return { moved: [], refused: [] }; },
  });
  assert.deepEqual(completed, [`work:${slug02}`]);
  assert.ok(res02.entries.some(entry => entry.slug === slug02 && entry.done === 'done'));

  const slug13 = 'gap-work-1-3';
  createNode(slug13);
  let rec13 = makeRecord(slug13, {
    agent: 'agy',
    sessions: {},
    terminal: { core: 'core-1', address: 't41', created_ms: BASE_MS },
    observed: { address: 't41', created_ms: BASE_MS, generation: GEN, turn: 1, endedAt: BASE_MS + 10_000, previousTurn: 0, previousEndedAt: BASE_MS },
  });
  const working3 = makeTerminal(slug13, { address: 't41', pid: 7100, turn: 2, status_ms: BASE_MS + 25_000, status: { app: 'antigravity', state: 'working' } });
  rec13 = { ...rec13, observed: nextObserved(rec13, working3) };
  const idle3 = makeTerminal(slug13, { address: 't41', pid: 7100, turn: 3, status_ms: BASE_MS + 30_000, status: { app: 'antigravity', state: 'idle' } });
  rec13 = { ...rec13, observed: nextObserved(rec13, idle3) };
  assert.equal(rec13.observed.startedAt, BASE_MS + 25_000);
  writeShared(slug13, 'result.md', 'ターン1の古い結果\n', { time: new Date(BASE_MS + 8_000) });
  writeShared(slug13, MARKER_FILE, JSON.stringify({ version: 1, status: 'done', generation: GEN }), { time: new Date(BASE_MS + 9_000) });
  assert.equal(inspectFileReport(slug13, rec13, idle3).state, 'stale');
  writeShared(slug13, 'result.md', 'ターン2または3前半の結果\n', { time: new Date(BASE_MS + 20_000) });
  writeShared(slug13, MARKER_FILE, JSON.stringify({ version: 1, status: 'done', generation: GEN }), { time: new Date(BASE_MS + 21_000) });
  assert.equal(inspectFileReport(slug13, rec13, idle3).state, 'unconfirmed');
  writeShared(slug13, 'result.md', 'ターン3の新しい結果\n', { time: new Date(BASE_MS + 27_000) });
  writeShared(slug13, MARKER_FILE, JSON.stringify({ version: 1, status: 'done', generation: GEN }), { time: new Date(BASE_MS + 28_000) });
  assert.equal(inspectFileReport(slug13, rec13, idle3).state, 'ready');

  const recSkip = makeRecord('gap-work-skip', {
    agent: 'agy',
    sessions: {},
    terminal: { core: 'core-1', address: 't42', created_ms: BASE_MS },
    observed: { address: 't42', created_ms: BASE_MS, generation: GEN, turn: 1, endedAt: BASE_MS + 10_000, previousTurn: 0, previousEndedAt: BASE_MS, activeTurn: 2, activeSince: BASE_MS + 15_000 },
  });
  const skipped3 = makeTerminal('gap-work-skip', { address: 't42', pid: 7200, turn: 3, status_ms: BASE_MS + 30_000, status: { app: 'antigravity', state: 'idle' } });
  const afterSkip = { ...recSkip, observed: nextObserved(recSkip, skipped3) };
  assert.equal(afterSkip.observed.startedAt, undefined);
  assert.equal(turnFloor(afterSkip, skipped3), null);

  const recreated = makeTerminal(slug02, { address: 't40', created_ms: BASE_MS + 50_000, turn: 2, status_ms: BASE_MS + 55_000, status: { app: 'antigravity', state: 'idle' } });
  assert.equal(turnFloor(rec02, recreated), null);
});

test('unobserved multi-turn jumps surface unconfirmed state without silent stall, avoid false warnings on old reports, and clear after explicit report', async () => {
  const slug02 = 'gap-unconf-0-2';
  const slug13 = 'gap-unconf-1-3';
  const slugOld = 'gap-already-accepted';
  createNode(slug02);
  createNode(slug13);
  createNode(slugOld);

  const rec02 = makeRecord(slug02, { agent: 'agy', sessions: {}, terminal: { core: 'core-1', address: 't50', created_ms: BASE_MS } });
  writeRecord(rec02);
  writeShared(slug02, 'result.md', '初回観測前2ターン目の結果\n', { time: new Date(BASE_MS + 18_000) });
  writeShared(slug02, MARKER_FILE, JSON.stringify({ version: 1, status: 'done', generation: GEN }), { time: new Date(BASE_MS + 19_000) });

  const rec13 = makeRecord(slug13, {
    agent: 'agy',
    sessions: {},
    terminal: { core: 'core-1', address: 't51', created_ms: BASE_MS },
    observed: { address: 't51', created_ms: BASE_MS, generation: GEN, turn: 3, endedAt: BASE_MS + 30_000, previousTurn: 1, previousEndedAt: BASE_MS + 10_000 },
  });
  writeRecord(rec13);
  writeShared(slug13, 'result.md', '観測間1から3ターン目の結果\n', { time: new Date(BASE_MS + 25_000) });
  writeShared(slug13, MARKER_FILE, JSON.stringify({ version: 1, status: 'report', generation: GEN }), { time: new Date(BASE_MS + 26_000) });

  writeShared(slugOld, 'result.md', 'ターン1で既受理の結果\n', { time: new Date(BASE_MS + 5_000) });
  writeShared(slugOld, MARKER_FILE, JSON.stringify({ version: 1, status: 'done', generation: GEN }), { time: new Date(BASE_MS + 6_000) });
  const initialOld = makeRecord(slugOld, { agent: 'agy', sessions: {}, terminal: { core: 'core-1', address: 't52', created_ms: BASE_MS } });
  const acceptedOld = inspectFileReport(slugOld, initialOld);
  const recOld = makeRecord(slugOld, {
    agent: 'agy',
    sessions: {},
    terminal: { core: 'core-1', address: 't52', created_ms: BASE_MS },
    observed: { address: 't52', created_ms: BASE_MS, generation: GEN, turn: 3, endedAt: BASE_MS + 30_000, previousTurn: 1, previousEndedAt: BASE_MS + 10_000 },
    fileReport: {
      resultId: acceptedOld.resultId,
      markerId: acceptedOld.markerId,
      generation: GEN,
      status: 'done',
      acceptedAt: BASE_MS + 7_000,
      eventAt: BASE_MS + 6_000,
      session: { address: 't52', created_ms: BASE_MS, turn: 1 },
      done: 'done',
    },
  });
  writeRecord(recOld);

  const term02 = makeTerminal(slug02, { address: 't50', pid: 8000, turn: 2, status_ms: BASE_MS + 20_000, status: { app: 'antigravity', state: 'idle' } });
  const term13 = makeTerminal(slug13, { address: 't51', pid: 8100, turn: 3, status_ms: BASE_MS + 30_000, status: { app: 'antigravity', state: 'idle' } });
  const termOld = makeTerminal(slugOld, { address: 't52', pid: 8200, turn: 3, status_ms: BASE_MS + 30_000, status: { app: 'antigravity', state: 'idle' } });

  assert.equal(inspectFileReport(slug02, rec02, term02).state, 'unconfirmed');
  assert.equal(inspectFileReport(slug02, rec02, term02).status, 'done');
  assert.equal(hasUnrecordedDone(slug02, rec02, term02), false);
  assert.equal(inspectFileReport(slug13, rec13, term13).state, 'unconfirmed');
  assert.equal(inspectFileReport(slug13, rec13, term13).status, 'report');
  assert.equal(inspectFileReport(slugOld, recOld, termOld).state, 'stale');

  let completed = 0;
  const collected = await collectFileReports({
    isRunning: async () => true,
    readAll: async () => ({ core: 'core-1', terminals: [makeParent(), term02, term13, termOld] }),
    readOne: async address => ({ core: 'core-1', terminal: [makeParent(), term02, term13, termOld].find(t => t.address === address) }),
    seatOf: slug => makeSeat({ pid: slug === slug02 ? 8000 : slug === slug13 ? 8100 : 8200 }),
    conversationFor: () => null,
    readReports: async () => [],
    complete: async () => { completed += 1; return { moved: [], refused: [] }; },
  });
  assert.equal(completed, 0);
  assert.equal(readRecord(slug02).fileReport, undefined);
  assert.equal(readRecord(slug13).fileReport, undefined);
  assert.ok(collected.entries.some(entry => entry.slug === slug02 && entry.status === 'unconfirmed' && entry.markerStatus === 'done' && entry.done === 'none'));
  assert.ok(collected.entries.some(entry => entry.slug === slug13 && entry.status === 'unconfirmed' && entry.markerStatus === 'report' && entry.done === 'none'));
  assert.equal(collected.entries.some(entry => entry.slug === slugOld), false);

  const describedWorking = describeNodes({ core: 'core-1', terminals: [{ ...term02, status: { app: 'antigravity', state: 'working' } }] }, Date.now(), {
    seatOf: () => makeSeat({ pid: 8000 }),
    conversationFor: () => null,
  });
  assert.equal(describedWorking.nodes.get('t50').markerUnconfirmed, null);

  writeShared(slug02, 'result.md', '明示報告で上書き\n', { time: new Date(BASE_MS + 25_000) });
  assert.equal(inspectFileReport(slug02, rec02, term02).state, 'draft');
  const afterExplicit = await collectFileReports({
    isRunning: async () => true,
    readAll: async () => ({ core: 'core-1', terminals: [makeParent(), term02] }),
    readOne: async address => ({ core: 'core-1', terminal: address === 't50' ? term02 : makeParent() }),
    seatOf: () => makeSeat({ pid: 8000 }),
    conversationFor: () => null,
    readReports: async () => [],
    complete: async () => { completed += 1; return { moved: [], refused: [] }; },
  });
  assert.equal(afterExplicit.entries.some(entry => entry.slug === slug02), false);
});

test('explicit hct done clears unconfirmed marker only for matching session and current turn', async () => {
  const slug = 'gap-done-recover';
  createNode(slug);
  const rec = makeRecord(slug, { agent: 'agy', sessions: {}, terminal: { core: 'core-1', address: 't60', created_ms: BASE_MS } });
  writeRecord(rec);
  writeShared(slug, 'result.md', '未確認の完了報告\n', { time: new Date(BASE_MS + 18_000) });
  writeShared(slug, MARKER_FILE, JSON.stringify({ version: 1, status: 'done', generation: GEN }), { time: new Date(BASE_MS + 19_000) });

  const term2 = makeTerminal(slug, { address: 't60', pid: 8500, turn: 2, status_ms: BASE_MS + 20_000, status: { app: 'antigravity', state: 'idle' } });
  const term3 = makeTerminal(slug, { address: 't60', pid: 8500, turn: 3, status_ms: BASE_MS + 30_000, status: { app: 'antigravity', state: 'idle' } });
  const collectWith = (terminal, readReports) => collectFileReports({
    isRunning: async () => true,
    readAll: async () => ({ core: 'core-1', terminals: [makeParent(), terminal] }),
    readOne: async address => ({ core: 'core-1', terminal: address === 't60' ? terminal : makeParent() }),
    seatOf: () => makeSeat({ pid: 8500 }),
    conversationFor: () => null,
    readReports,
    complete: async () => ({ moved: [], refused: [] }),
  });

  const beforeDone = await collectWith(term2, async () => []);
  assert.ok(beforeDone.entries.some(entry => entry.slug === slug && entry.status === 'unconfirmed' && entry.markerStatus === 'done'));

  const oldTurnDone = await collectWith(term2, async () => [
    { ref: `work:${slug}`, outcome: 'done', time: BASE_MS + 10_000, session: { address: 't60', created_ms: BASE_MS, turn: 1 } },
  ]);
  assert.ok(oldTurnDone.entries.some(entry => entry.slug === slug && entry.status === 'unconfirmed'));

  const otherTerminalDone = await collectWith(term2, async () => [
    { ref: `work:${slug}`, outcome: 'done', time: BASE_MS + 21_000, session: { address: 't60', created_ms: BASE_MS - 1_000, turn: 2 } },
  ]);
  assert.ok(otherTerminalDone.entries.some(entry => entry.slug === slug && entry.status === 'unconfirmed'));

  const sessionlessDone = await collectWith(term2, async () => [
    { ref: `work:${slug}`, outcome: 'done', time: BASE_MS + 21_000, session: null },
  ]);
  assert.ok(sessionlessDone.entries.some(entry => entry.slug === slug && entry.status === 'unconfirmed'));

  const cancelledDone = await collectWith(term2, async () => [
    { ref: `work:${slug}`, outcome: 'cancelled', time: BASE_MS + 22_000, session: { address: 't60', created_ms: BASE_MS, turn: 2 } },
    { ref: `work:${slug}`, outcome: 'done', time: BASE_MS + 21_000, session: { address: 't60', created_ms: BASE_MS, turn: 2 } },
  ]);
  assert.ok(cancelledDone.entries.some(entry => entry.slug === slug && entry.status === 'unconfirmed'));

  const dbDown = await collectWith(term2, async () => { throw new Error('DB down'); });
  assert.ok(dbDown.entries.some(entry => entry.slug === slug && entry.status === 'unconfirmed'));

  const currentTurnDone = await collectWith(term2, async () => [
    { ref: `work:${slug}`, outcome: 'done', time: BASE_MS + 21_000, session: { address: 't60', created_ms: BASE_MS, turn: 2 } },
  ]);
  assert.equal(currentTurnDone.entries.some(entry => entry.slug === slug), false);

  const nextTurnAfterDone = await collectWith(term3, async () => [
    { ref: `work:${slug}`, outcome: 'done', time: BASE_MS + 21_000, session: { address: 't60', created_ms: BASE_MS, turn: 2 } },
  ]);
  assert.ok(nextTurnAfterDone.entries.some(entry => entry.slug === slug && entry.status === 'unconfirmed'));
});

test('first observation at mid-turn blocked surfaces legitimate earlier-in-turn report as unconfirmed instead of silent stale drop', async () => {
  const slug = 'gap-blocked-first';
  createNode(slug);
  let rec = makeRecord(slug, { agent: 'agy', sessions: {}, terminal: { core: 'core-1', address: 't61', created_ms: BASE_MS } });

  writeShared(slug, 'result.md', 'ターン2前半に書いた正規の結果\n', { time: new Date(BASE_MS + 12_000) });
  const blocked2 = makeTerminal(slug, { address: 't61', pid: 8600, turn: 1, status_ms: BASE_MS + 14_000, status: { app: 'antigravity', state: 'blocked', kind: 'permission' } });
  rec = { ...rec, observed: nextObserved(rec, blocked2) };
  assert.equal(rec.observed.activeTurn, 2);
  assert.equal(rec.observed.activeSince, BASE_MS + 14_000);

  writeShared(slug, MARKER_FILE, JSON.stringify({ version: 1, status: 'done', generation: GEN }), { time: new Date(BASE_MS + 15_000) });
  const idle2 = makeTerminal(slug, { address: 't61', pid: 8600, turn: 2, status_ms: BASE_MS + 16_000, status: { app: 'antigravity', state: 'idle' } });
  rec = { ...rec, observed: nextObserved(rec, idle2) };
  writeRecord(rec);

  const inspected = inspectFileReport(slug, rec, idle2);
  assert.equal(inspected.state, 'unconfirmed');
  assert.equal(inspected.status, 'done');

  let completed = 0;
  const collected = await collectFileReports({
    isRunning: async () => true,
    readAll: async () => ({ core: 'core-1', terminals: [makeParent(), idle2] }),
    readOne: async address => ({ core: 'core-1', terminal: address === 't61' ? idle2 : makeParent() }),
    seatOf: () => makeSeat({ pid: 8600 }),
    conversationFor: () => null,
    readReports: async () => [],
    complete: async () => { completed += 1; return { moved: [], refused: [] }; },
  });
  assert.equal(completed, 0);
  assert.ok(collected.entries.some(entry => entry.slug === slug && entry.status === 'unconfirmed' && entry.markerStatus === 'done'));

  const described = describeNodes({ core: 'core-1', terminals: [idle2] }, Date.now(), {
    seatOf: () => makeSeat({ pid: 8600 }),
    conversationFor: () => null,
  });
  assert.equal(described.nodes.get('t61').markerUnconfirmed?.status, 'done');
});

test('describeNodes matches isEligibleSeat rules and formatCheckOutput / whyLines format recovery guidance safely', () => {
  const slug = 'gap-ui-parity';
  createNode(slug);
  const rec = makeRecord(slug, {
    agent: 'codex',
    terminal: null,
    generationSession: '11111111-1111-4111-8111-111111111111',
  });
  writeRecord(rec);
  writeShared(slug, 'result.md', '未確認の途中報告\n', { time: new Date(BASE_MS + 18_000) });
  writeShared(slug, MARKER_FILE, JSON.stringify({ version: 1, status: 'report', generation: GEN }), { time: new Date(BASE_MS + 19_000) });

  const term = makeTerminal(slug, { address: 't62', pid: 8700, turn: 2, status_ms: BASE_MS + 20_000, status: { app: 'codex', state: 'idle' } });
  const goodConv = () => ({ agent: 'codex', session: '11111111-1111-4111-8111-111111111111' });

  const eligible = describeNodes({ core: 'core-1', terminals: [term] }, Date.now(), {
    seatOf: () => makeSeat({ pid: 8700 }),
    conversationFor: goodConv,
  });
  assert.equal(eligible.nodes.get('t62').markerUnconfirmed?.status, 'report');

  const wrongPid = describeNodes({ core: 'core-1', terminals: [term] }, Date.now(), {
    seatOf: () => makeSeat({ pid: 9999 }),
    conversationFor: goodConv,
  });
  assert.equal(wrongPid.nodes.get('t62').markerUnconfirmed, null);

  const wrongApp = describeNodes({ core: 'core-1', terminals: [{ ...term, status: { app: 'claude', state: 'idle' } }] }, Date.now(), {
    seatOf: () => makeSeat({ pid: 8700 }),
    conversationFor: goodConv,
  });
  assert.equal(wrongApp.nodes.get('t62').markerUnconfirmed, null);

  const changedConv = describeNodes({ core: 'core-1', terminals: [term] }, Date.now(), {
    seatOf: () => makeSeat({ pid: 8700 }),
    conversationFor: () => ({ agent: 'codex', session: '22222222-2222-4222-8222-222222222222' }),
  });
  assert.equal(changedConv.nodes.get('t62').markerUnconfirmed, null);

  const checkReport = {
    checked: 0,
    triggered: [],
    unresolved: [],
    resumed: [],
    restored: [],
    error: null,
    reports: [
      { slug: 'shop-api', status: 'unconfirmed', markerStatus: 'done', done: 'none', reason: '現在のターンの開始時点を確認できない' },
      { slug: 'shop-web', status: 'unconfirmed', markerStatus: 'report', done: 'none', reason: '現在のターンの開始時点を確認できない' },
    ],
  };
  const normalText = formatCheckOutput(checkReport);
  assert.match(normalText, /結果処理の保留 2件/);
  assert.match(normalText, /hct result shop-api で確認し、完了なら hct done shop-api/);
  assert.match(normalText, /hct result shop-web で確認し、必要なら hct report <ファイル> --slug shop-web で記録/);

  const scheduledText = formatCheckOutput(checkReport, { scheduled: true });
  assert.match(scheduledText, /結果処理の保留 2件/);
  assert.doesNotMatch(scheduledText, /shop-api|shop-web/);

  const clearedScheduled = formatCheckOutput({ ...checkReport, reports: [] }, { scheduled: true });
  assert.equal(clearedScheduled, '');

  const baseWhy = {
    slug: 'shop-web',
    node: { address: 't62', created: BASE_MS, turn: 2, reason: '次の予定が未登録', agent: 'codex', status: 'idle', waits: [], closing: { isCandidate: false, isReported: false, remaining: [], unconfirmed: [] } },
    lost: null,
    seat: { kind: 'seat', agent: 'codex', markerUnconfirmed: { status: 'report', markerTime: BASE_MS + 19_000, reason: '現在のターンの開始時点を確認できない' } },
    waitsKnown: true,
    reports: [],
  };
  assert.ok(whyLines(baseWhy).some(line => line.includes('hct report <ファイル> --slug shop-web')));
  const doneWhy = {
    ...baseWhy,
    slug: 'shop-api',
    seat: { ...baseWhy.seat, markerUnconfirmed: { status: 'done', markerTime: BASE_MS + 19_000, reason: '現在のターンの開始時点を確認できない' } },
  };
  assert.ok(whyLines(doneWhy).some(line => line.includes('hct result shop-api で内容を確認し、完了なら hct done shop-api')));

  assert.equal(whyLines({
    ...doneWhy,
    node: { ...doneWhy.node, closing: { isCandidate: false, isReported: true, remaining: [], unconfirmed: [] } },
    reports: [{ ref: 'issue:TSK-711', outcome: 'done', time: BASE_MS + 21_000, session: { address: 't62', created_ms: BASE_MS, turn: 2 } }],
  }).some(line => line.includes('報告マーカー: 未確認')), true);

  assert.equal(whyLines({
    ...baseWhy,
    node: { ...baseWhy.node, closing: { isCandidate: false, isReported: true, remaining: [], unconfirmed: [] } },
    reports: [{ ref: 'work:shop-web', outcome: 'done', time: BASE_MS + 21_000, session: { address: 't62', created_ms: BASE_MS, turn: 2 } }],
  }).some(line => line.includes('報告マーカー: 未確認')), true);

  assert.equal(whyLines({
    ...doneWhy,
    node: { ...doneWhy.node, closing: { isCandidate: false, isReported: true, remaining: [], unconfirmed: [] } },
    reports: [{ ref: 'work:shop-api', outcome: 'done', time: BASE_MS + 18_000, session: { address: 't62', created_ms: BASE_MS, turn: 2 } }],
  }).some(line => line.includes('報告マーカー: 未確認')), true);

  assert.equal(whyLines({
    ...doneWhy,
    node: { ...doneWhy.node, closing: { isCandidate: false, isReported: true, remaining: [], unconfirmed: [] } },
    reports: [{ ref: 'work:shop-api', outcome: 'done', time: BASE_MS + 21_000, session: { address: 't62', created_ms: BASE_MS, turn: 2 } }],
  }).some(line => line.includes('報告マーカー: 未確認')), false);
});

test('unconfirmed report markers and newer done markers are not suppressed by earlier hct done in collectFileReports', async () => {
  const reportSlug = 'gap-report-keep';
  const newerDoneSlug = 'gap-newer-done';
  createNode(reportSlug);
  createNode(newerDoneSlug);

  writeRecord(makeRecord(reportSlug, { agent: 'agy', sessions: {}, terminal: { core: 'core-1', address: 't70', created_ms: BASE_MS } }));
  writeShared(reportSlug, 'result.md', '途中報告の本文\n', { time: new Date(BASE_MS + 18_000) });
  writeShared(reportSlug, MARKER_FILE, JSON.stringify({ version: 1, status: 'report', generation: GEN }), { time: new Date(BASE_MS + 19_000) });

  writeRecord(makeRecord(newerDoneSlug, { agent: 'agy', sessions: {}, terminal: { core: 'core-1', address: 't71', created_ms: BASE_MS } }));
  writeShared(newerDoneSlug, 'result.md', '新しい完了本文\n', { time: new Date(BASE_MS + 22_000) });
  writeShared(newerDoneSlug, MARKER_FILE, JSON.stringify({ version: 1, status: 'done', generation: GEN }), { time: new Date(BASE_MS + 23_000) });

  const termReport = makeTerminal(reportSlug, { address: 't70', pid: 9000, turn: 2, status_ms: BASE_MS + 25_000, status: { app: 'antigravity', state: 'idle' } });
  const termNewer = makeTerminal(newerDoneSlug, { address: 't71', pid: 9001, turn: 2, status_ms: BASE_MS + 25_000, status: { app: 'antigravity', state: 'idle' } });
  const collected = await collectFileReports({
    isRunning: async () => true,
    readAll: async () => ({ core: 'core-1', terminals: [makeParent(), termReport, termNewer] }),
    readOne: async address => ({ core: 'core-1', terminal: [makeParent(), termReport, termNewer].find(t => t.address === address) }),
    seatOf: slug => makeSeat({ pid: slug === reportSlug ? 9000 : 9001 }),
    conversationFor: () => null,
    readReports: async () => [
      { ref: `work:${reportSlug}`, outcome: 'done', time: BASE_MS + 24_000, session: { address: 't70', created_ms: BASE_MS, turn: 2 } },
      { ref: `work:${newerDoneSlug}`, outcome: 'done', time: BASE_MS + 21_000, session: { address: 't71', created_ms: BASE_MS, turn: 2 } },
    ],
    complete: async () => ({ moved: [], refused: [] }),
  });
  assert.ok(collected.entries.some(entry => entry.slug === reportSlug && entry.status === 'unconfirmed' && entry.markerStatus === 'report'));
  assert.ok(collected.entries.some(entry => entry.slug === newerDoneSlug && entry.status === 'unconfirmed' && entry.markerStatus === 'done'));
});

test('skipped active turn preserves priorActiveAt only as stale lower bound and never enables auto-acceptance', () => {
  const slug = 'gap-prior-active';
  createNode(slug);
  let rec = makeRecord(slug, { agent: 'agy', sessions: {}, terminal: { core: 'core-1', address: 't72', created_ms: BASE_MS } });

  writeShared(slug, 'result.md', 'ターン1の古い結果\n', { time: new Date(BASE_MS + 1_000) });
  writeShared(slug, MARKER_FILE, JSON.stringify({ version: 1, status: 'done', generation: GEN }), { time: new Date(BASE_MS + 1_500) });

  const working2 = makeTerminal(slug, { address: 't72', pid: 9100, turn: 1, status_ms: BASE_MS + 2_000, status: { app: 'antigravity', state: 'working' } });
  rec = { ...rec, observed: nextObserved(rec, working2) };
  assert.equal(rec.observed.activeTurn, 2);
  assert.equal(rec.observed.activeSince, BASE_MS + 2_000);

  const idle3 = makeTerminal(slug, { address: 't72', pid: 9100, turn: 3, status_ms: BASE_MS + 4_000, status: { app: 'antigravity', state: 'idle' } });
  assert.equal(turnFloor(rec, idle3), null);
  assert.equal(inspectFileReport(slug, rec, idle3).state, 'stale');

  rec = { ...rec, observed: nextObserved(rec, idle3) };
  assert.equal(rec.observed.turn, 3);
  assert.equal(rec.observed.startedAt, undefined);
  assert.equal(rec.observed.priorActiveTurn, 2);
  assert.equal(rec.observed.priorActiveAt, BASE_MS + 2_000);
  assert.equal(turnFloor(rec, idle3), null);
  assert.equal(inspectFileReport(slug, rec, idle3).state, 'stale');

  writeShared(slug, 'result.md', 'ターン2後半か3の結果\n', { time: new Date(BASE_MS + 2_500) });
  writeShared(slug, MARKER_FILE, JSON.stringify({ version: 1, status: 'done', generation: GEN }), { time: new Date(BASE_MS + 3_000) });
  assert.equal(inspectFileReport(slug, rec, idle3).state, 'unconfirmed');
});
