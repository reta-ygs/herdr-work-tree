import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { buildArguments } from '../src/agents.mjs';
import { buildBoard } from '../src/board.mjs';
import { collectFileReports, inspectFileReport, isEligibleSeat, MARKER_FILE, MAX_MARKER_BYTES, parentNotice, parseMarker } from '../src/file-report.mjs';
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

const makeRecord = (slug, overrides = {}) => newRecord(slug, {
  phase: 'running',
  agent: 'codex',
  cwd: '/tmp/work',
  launch: `launch-${slug}`,
  request: 'req-1',
  generation: GEN,
  generationResult: null,
  terminal: { core: 'core-1', address: 't2', created_ms: 1000 },
  labels: { 'tree.slug': slug, 'tree.parent': 'coord', 'tree.role': 'lead' },
  sessions: { codex: '11111111-1111-4111-8111-111111111111' },
  ...overrides,
});

const makeTerminal = (slug, overrides = {}) => ({
  address: 't2',
  name: slug,
  state: 'live',
  pid: 4200,
  created_ms: 1000,
  turn: 2,
  labels: { 'tree.slug': slug, 'tree.parent': 'coord', 'tree.role': 'lead', 'seat.launch': `launch-${slug}` },
  status: { app: 'codex', state: 'idle' },
  ...overrides,
});

const makeParent = (overrides = {}) => ({
  address: 't1',
  name: 'coord',
  state: 'live',
  pid: 4100,
  created_ms: 500,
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

  const older = new Date(Date.now() - 10_000);
  const newer = new Date(Date.now() - 5_000);
  writeShared(slug, 'result.md', '結果本文\n', { time: older });
  writeShared(slug, MARKER_FILE, JSON.stringify({ version: 1, status: 'report', generation: GEN }), { time: newer });
  const ready = inspectFileReport(slug, record);
  assert.equal(ready.state, 'ready');
  assert.equal(ready.status, 'report');

  writeShared(slug, 'result.md', '新しい下書き\n', { time: new Date(Date.now() - 1_000) });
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

test('collectFileReports separates report from done, avoids duplicates, retries DB failures and never repeats unknown sends', async () => {
  const reportSlug = 'rep-only';
  const doneSlug = 'rep-done';
  const brokenSlug = 'rep-broken';
  const normalSlug = 'rep-normal';

  const reportRecord = makeRecord(reportSlug, { terminal: { core: 'core-1', address: 't2', created_ms: 1000 } });
  const doneRecord = makeRecord(doneSlug, { agent: 'agy', sessions: {}, terminal: { core: 'core-1', address: 't3', created_ms: 1000 } });
  const brokenRecord = makeRecord(brokenSlug, { terminal: { core: 'core-1', address: 't4', created_ms: 1000 } });
  const normalRecord = makeRecord(normalSlug, { terminal: { core: 'core-1', address: 't5', created_ms: 1000 } });
  for (const rec of [reportRecord, doneRecord, brokenRecord, normalRecord]) writeRecord(rec);

  const t1 = new Date(Date.now() - 10_000);
  const t2 = new Date(Date.now() - 5_000);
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
  assert.deepEqual(reportOf(doneSlug, readRecord(doneSlug)).session, { address: 't3', created_ms: 1000, turn: 2 });
  assert.ok(second.entries.some(entry => entry.slug === doneSlug && entry.done === 'done'));

  const third = await runCollect();
  assert.equal(sent.length, 2);
  assert.equal(completed.length, 1);
  assert.deepEqual(third.entries.filter(entry => entry.slug !== brokenSlug), []);

  const unknownSlug = 'rep-unknown';
  writeRecord(makeRecord(unknownSlug, { agent: 'agy', sessions: {}, terminal: { core: 'core-1', address: 't6', created_ms: 1000 } }));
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
  const coordRole = describeRole(board, 't1', { isSeat: true, generation: GEN });
  assert.doesNotMatch(coordRole, /report\.json/);
});
