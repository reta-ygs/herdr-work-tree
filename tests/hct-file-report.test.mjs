import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { buildArguments } from '../src/agents.mjs';
import { buildBoard } from '../src/board.mjs';
import {
  collectFileReports, DONE_CLAIM_STALE_MS, hasUnrecordedDone, inspectFileReport, isEligibleSeat, MARKER_FILE, MAX_MARKER_BYTES, parentNotice, parseMarker, SEND_CLAIM_STALE_MS, turnFloor,
} from '../src/file-report.mjs';
import { createNode, newRecord, readRecord, reportOf, sharedFile, writeRecord, writeShared } from '../src/nodes.mjs';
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

test('collectFileReports separates report from done, avoids duplicates, retries DB failures and never repeats unknown sends', async () => {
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

  const sent = [];
  const completed = [];
  let failDb = true;
  const runCollect = (sendResult = { state: 'sent', reason: '' }) => collectFileReports({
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
    send: async (to, slug) => {
      sent.push({ to: to.address, slug, text: parentNotice(slug) });
      return sendResult;
    },
  });

  const first = await runCollect();
  assert.deepEqual(sent.map(({ slug }) => slug).sort(), [doneSlug, reportSlug]);
  assert.ok(sent.every(({ text }) => !text.includes('秘密の本文')));
  assert.deepEqual(completed, []);
  assert.equal(readRecord(reportSlug).fileReport.done, 'none');
  assert.equal(readRecord(reportSlug).fileReport.notified, 'sent');
  assert.equal(reportOf(reportSlug, readRecord(reportSlug)).session, null);
  assert.equal(readRecord(doneSlug).fileReport.done, 'pending');
  assert.equal(readRecord(doneSlug).fileReport.notified, 'sent');
  assert.equal(reportOf(doneSlug, readRecord(doneSlug)).session, null);
  assert.equal(readRecord(normalSlug).fileReport, undefined);
  assert.ok(first.entries.some(entry => entry.slug === brokenSlug && entry.status === 'invalid'));

  failDb = false;
  const second = await runCollect();
  assert.equal(sent.length, 2);
  assert.deepEqual(completed.map(({ ref }) => ref), [`work:${doneSlug}`]);
  assert.equal(readRecord(doneSlug).fileReport.done, 'done');
  assert.deepEqual(reportOf(doneSlug, readRecord(doneSlug)).session, { address: 't3', created_ms: BASE_MS, turn: 1 });
  assert.ok(second.entries.some(entry => entry.slug === doneSlug && entry.done === 'done'));

  const third = await runCollect();
  assert.equal(sent.length, 2);
  assert.equal(completed.length, 1);
  assert.deepEqual(third.entries.filter(entry => entry.slug !== brokenSlug), []);

  const unknownSlug = 'rep-unknown';
  writeRecord(makeRecord(unknownSlug, { agent: 'agy', sessions: {}, terminal: { core: 'core-1', address: 't6', created_ms: BASE_MS } }));
  writeShared(unknownSlug, 'result.md', '結果\n', { time: t1 });
  writeShared(unknownSlug, MARKER_FILE, JSON.stringify({ version: 1, status: 'report', generation: GEN }), { time: t2 });
  terminals.push(makeTerminal(unknownSlug, { address: 't6', pid: 4600, status: { app: 'antigravity', state: 'idle' } }));
  seats.set(unknownSlug, makeSeat({ pid: 4600 }));

  await runCollect({ state: 'unknown', reason: 'hc の送信応答が時間切れ' });
  assert.equal(readRecord(unknownSlug).fileReport.notified, 'unknown');
  const sentBefore = sent.length;
  await runCollect({ state: 'sent', reason: '' });
  assert.equal(sent.length, sentBefore);
});

test('concurrent collectFileReports claims done exclusively, rejects duplicate parents, skips stale pending on turn change, and sweeps abandoned claims', async () => {
  const raceSlug = 'rep-race';
  const dupParentSlug = 'rep-dup-parent';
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
  let sendCalls = 0;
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
    send: async () => {
      sendCalls += 1;
      await new Promise(resolve => setTimeout(resolve, 40));
      return { state: 'sent', reason: '' };
    },
  });

  const [r1, r2] = await Promise.all([runRace(), runRace()]);
  assert.equal(completeCalls, 1);
  assert.equal(sendCalls, 1);
  assert.equal(r1.moved.length + r2.moved.length, 1);
  assert.equal(readRecord(raceSlug).fileReport.done, 'done');

  writeRecord(makeRecord(dupParentSlug, { agent: 'agy', sessions: {}, terminal: { core: 'core-1', address: 't22', created_ms: BASE_MS } }));
  writeShared(dupParentSlug, 'result.md', '重複親テスト\n', { time: t1 });
  writeShared(dupParentSlug, MARKER_FILE, JSON.stringify({ version: 1, status: 'report', generation: GEN }), { time: t2 });
  const parentB = makeParent({ address: 't1b', pid: 4101 });
  const dupTerminal = makeTerminal(dupParentSlug, { address: 't22', pid: 5200, status: { app: 'antigravity', state: 'idle' } });
  let dupSends = 0;
  const dupResult = await collectFileReports({
    isRunning: async () => true,
    readAll: async () => ({ core: 'core-1', terminals: [parentA, parentB, dupTerminal] }),
    readOne: async address => ({ core: 'core-1', terminal: [parentA, parentB, dupTerminal].find(t => t.address === address) }),
    seatOf: () => makeSeat({ pid: 5200 }),
    conversationFor: () => null,
    send: async () => { dupSends += 1; return { state: 'sent', reason: '' }; },
  });
  assert.equal(dupSends, 0);
  assert.ok(dupResult.entries.some(entry => entry.slug === dupParentSlug && entry.notified === 'pending' && /1 つに絞れない/.test(entry.notifyReason)));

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
      notified: 'pending',
    },
  }));
  const staleTerminal = makeTerminal(staleSlug, { address: 't23', pid: 5300, created_ms: BASE_MS + 20_000, turn: 0, status: { app: 'antigravity', state: 'idle' } });
  let staleComplete = 0;
  let staleSend = 0;
  await collectFileReports({
    isRunning: async () => true,
    readAll: async () => ({ core: 'core-1', terminals: [parentA, staleTerminal] }),
    readOne: async address => ({ core: 'core-1', terminal: [parentA, staleTerminal].find(t => t.address === address) }),
    seatOf: () => makeSeat({ pid: 5300 }),
    conversationFor: () => null,
    complete: async () => { staleComplete += 1; return { moved: [], refused: [] }; },
    send: async () => { staleSend += 1; return { state: 'sent', reason: '' }; },
  });
  assert.equal(staleComplete, 0);
  assert.equal(staleSend, 0);
  assert.equal(readRecord(staleSlug).fileReport.done, 'skipped');
  assert.equal(readRecord(staleSlug).fileReport.notified, 'skipped');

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
      claim: 'dead-send',
      claimedAt: BASE_MS + 5_000,
    },
  });
  const abandonedTerminal = makeTerminal(abandonedSlug, { address: 't24', pid: 5400, status: { app: 'antigravity', state: 'idle' } });
  let recoveredComplete = 0;
  let resentAfterCrash = 0;
  const futureNow = BASE_MS + 5_000 + Math.max(DONE_CLAIM_STALE_MS, SEND_CLAIM_STALE_MS) + 1_000;
  await collectFileReports({
    now: () => futureNow,
    isRunning: async () => true,
    readAll: async () => ({ core: 'core-1', terminals: [parentA, abandonedTerminal] }),
    readOne: async address => ({ core: 'core-1', terminal: [parentA, abandonedTerminal].find(t => t.address === address) }),
    seatOf: () => makeSeat({ pid: 5400 }),
    conversationFor: () => null,
    complete: async () => { recoveredComplete += 1; return { moved: [], refused: [] }; },
    send: async () => { resentAfterCrash += 1; return { state: 'sent', reason: '' }; },
  });
  assert.equal(recoveredComplete, 1);
  assert.equal(resentAfterCrash, 0);
  assert.equal(readRecord(abandonedSlug).fileReport.done, 'done');
  assert.equal(readRecord(abandonedSlug).fileReport.notified, 'unknown');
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

  let completed = 0;
  let sent = 0;
  await collectFileReports({
    isRunning: async () => true,
    readAll: async () => ({ core: 'core-1', terminals: [parent, terminal] }),
    readOne: async address => ({ core: 'core-1', terminal: [parent, terminal].find(t => t.address === address) }),
    seatOf: () => makeSeat({ pid: 6000 }),
    conversationFor: () => ({ session: 'sess-new' }),
    complete: async () => { completed += 1; return { moved: [], refused: [] }; },
    send: async () => { sent += 1; return { state: 'sent', reason: '' }; },
  });
  assert.deepEqual([completed, sent], [0, 0]);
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
    const sentTo = [];
    const collected = await collectFileReports({
      isRunning: async () => true,
      readAll: async () => ({ core: 'core-1', terminals: [parent, brokenTerminal, goodTerminal] }),
      readOne: async address => ({ core: 'core-1', terminal: [parent, brokenTerminal, goodTerminal].find(t => t.address === address) }),
      seatOf: slug => makeSeat({ pid: slug === brokenSlug ? 6200 : 6300 }),
      conversationFor: () => null,
      complete: async () => ({ moved: [], refused: [] }),
      send: async (_parent, slug) => { sentTo.push(slug); return { state: 'sent', reason: '' }; },
    });
    assert.deepEqual(sentTo, [goodSlug]);
    assert.ok(collected.entries.some(entry => entry.slug === goodSlug && entry.notified === 'sent'));
  } finally {
    fs.chmodSync(brokenDir, 0o700);
  }
});

test('rechecks live child state before claiming done and before sending parent notice', async () => {
  const doneSlug = 'recheck-done';
  const notifySlug = 'recheck-notify';
  createNode(doneSlug);
  createNode(notifySlug);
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
  let doneSent = 0;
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
    send: async () => { doneSent += 1; return { state: 'sent', reason: '' }; },
  });
  assert.deepEqual([doneCompleted, doneSent], [0, 0]);
  assert.equal(readRecord(doneSlug).fileReport.done, 'skipped');
  assert.equal(readRecord(doneSlug).fileReport.notified, 'skipped');

  writeRecord(makeRecord(notifySlug, {
    agent: 'agy',
    sessions: {},
    terminal: { core: 'core-1', address: 't35', created_ms: BASE_MS },
  }));
  writeShared(notifySlug, 'result.md', '通知直前変化\n', { time: t1 });
  writeShared(notifySlug, MARKER_FILE, JSON.stringify({ version: 1, status: 'done', generation: GEN }), { time: t2 });

  const notifyIdle = makeTerminal(notifySlug, { address: 't35', pid: 6450, turn: 1, status: { app: 'antigravity', state: 'idle' } });
  const notifyMoved = makeTerminal(notifySlug, { address: 't35', pid: 6450, turn: 2, status: { app: 'antigravity', state: 'idle' } });

  let notifyReads = 0;
  let notifyCompleted = 0;
  let notifySent = 0;
  await collectFileReports({
    isRunning: async () => true,
    readAll: async () => ({ core: 'core-1', terminals: [parent, notifyIdle] }),
    readOne: async address => {
      if (address === 't35') {
        notifyReads += 1;
        return { core: 'core-1', terminal: notifyReads <= 2 ? notifyIdle : notifyMoved };
      }
      return { core: 'core-1', terminal: parent };
    },
    seatOf: () => makeSeat({ pid: 6450 }),
    conversationFor: () => null,
    complete: async () => { notifyCompleted += 1; return { moved: [], refused: [] }; },
    send: async () => { notifySent += 1; return { state: 'sent', reason: '' }; },
  });
  assert.equal(notifyCompleted, 1);
  assert.equal(notifySent, 0);
  assert.equal(readRecord(notifySlug).fileReport.done, 'done');
  assert.equal(readRecord(notifySlug).fileReport.notified, 'skipped');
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
