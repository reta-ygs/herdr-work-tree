import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { autoCloseCompleted, evaluateAutoClose } from '../src/auto-close.mjs';
import { buildBoard } from '../src/board.mjs';
import { check } from '../src/check.mjs';
import { withLock } from '../src/lock.mjs';
import { appendShared, newRecord, reportOf, UNWRITTEN, writeRecord, writeShared } from '../src/nodes.mjs';
import { describeNodes, findLost, isAutomatic } from '../src/observe.mjs';
import { readConfig } from '../src/policy.mjs';
import { childNews } from '../src/report.mjs';
import { mayReturn } from '../src/resume.mjs';
import { whyNot } from '../src/revive.mjs';
import { HANDOFF } from '../src/seats.mjs';
import { lostLines } from '../src/up.mjs';
import { buildWait } from '../src/waits.mjs';
import { APPROVALS } from './hct-view-sample.mjs';

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'hct-auto-close-'));
after(() => fs.rmSync(work, { recursive: true, force: true }));

const NOW = Date.UTC(2099, 0, 2, 12, 0, 0);
const CREATED = NOW - 20 * 60_000;
const STOPPED = NOW - 10 * 60_000;
const SESSION = '11111111-2222-4333-8444-555555555555';
const RESULT_ID = '100-abc';
const HEAD = 'a'.repeat(40);
const CORE = 'core-1';
const CWD = path.join(work, 'repo');
fs.mkdirSync(CWD, { recursive: true });

const CONFIG = {
  coordinatorName: 'coord',
  personalOwners: ['alice'],
  autoSelectPersonalAgent: false,
  companyAgents: ['claude', 'codex', 'pi'],
  personalAgents: ['claude', 'codex', 'pi', 'agy'],
  memoryMax: '8G',
  memorySwapMax: '2G',
  maxWorking: 4,
  maxAgents: 8,
  limitAgents: true,
  recordMemoryRefusals: false,
  autoCloseCompletedChildren: true,
  autoCloseIdleSeconds: 300,
  minAvailable: '4G',
  approvalLabels: {},
};

const CLEAN = {
  status: 'known',
  branch: 'feature/a',
  changes: 0,
  hasFilters: false,
  stashes: 0,
  unclaimed: 0,
  unpushed: 0,
  leftBehind: { count: 0, names: [] },
  isIncluded: true,
  isInterrupted: false,
  hasSubmodules: false,
};

function makeTerminal({ address = 't2', slug = 'shop-api', parent = 'coord', state = 'idle', app = 'claude', status_ms = STOPPED, turn = 4, launch = 'l1', labels = {}, ...rest } = {}) {
  return {
    address,
    name: slug ?? '',
    state: 'live',
    created_ms: CREATED,
    status_ms,
    turn,
    cwd: CWD,
    parent: parent === 'coord' ? 't1' : null,
    foreground: { pid: 1001, cwd: CWD },
    labels: {
      ...(slug ? { 'tree.slug': slug } : {}),
      ...(parent ? { 'tree.parent': parent } : {}),
      ...(launch ? { 'seat.launch': launch } : {}),
      ...labels,
    },
    status: state ? { state, app } : null,
    ...rest,
  };
}

function makeRecord({ slug = 'shop-api', agent = 'claude', parent = 'coord', auto_close = true, phase = 'running', read = RESULT_ID, session = SESSION, launch = 'l1', terminal = { core: CORE, address: 't2', created_ms: CREATED }, ...rest } = {}) {
  return {
    ...newRecord(slug, {
      agent,
      cwd: CWD,
      phase,
      launch,
      terminal,
      labels: { 'tree.slug': slug, ...(parent ? { 'tree.parent': parent } : {}), 'tree.role': 'worker' },
      sessions: session ? { [agent]: session } : {},
      read,
      auto_close,
    }),
    ...rest,
  };
}

function makeFixture({
  term = {},
  rec = {},
  seat = {},
  config = CONFIG,
  waits = [],
  reports = [{ ref: 'work:shop-api', outcome: 'done', time: STOPPED - 50, session: { address: 't2', created_ms: CREATED, turn: 4 } }],
  folder = CLEAN,
  jobs = [],
  sharers = [],
  prs = [],
  fact = { status: 'known', issue: null, teams: new Set(), checked: new Date(NOW).toISOString(), stale: false, failed: false, outdated: false, prs },
  approvals = APPROVALS,
  others = [],
  seatsOpen = [],
  unreadable = [],
  latestResult = { id: RESULT_ID, text: 'done' },
  report = { id: RESULT_ID, time: STOPPED - 10, session: { address: 't2', created_ms: CREATED, turn: 4 }, completed: false },
  conversation = { agent: rec.agent ?? 'claude', session: rec.session ?? SESSION },
  unrecordedDone = false,
  handoffProblem = '',
  restoreReasons = [],
  readyProblem = '',
  now = NOW,
  self = 't1',
} = {}) {
  const parentTerm = makeTerminal({ address: 't1', slug: 'coord', parent: null, launch: 'l0', labels: { 'tree.role': 'coordinator' } });
  const targetTerm = makeTerminal(term);
  const record = makeRecord(rec);
  const terminals = [parentTerm, targetTerm, ...others];
  const all = { core: CORE, terminals };
  const seatInfo = {
    kind: record.kind,
    phase: record.phase,
    unread: false,
    problem: null,
    limit: null,
    reported: report,
    previous: record.previous,
    ...seat,
  };
  const nodes = new Map([[targetTerm.address, seatInfo]]);
  const facts = fact ? new Map([[targetTerm.address, fact]]) : null;
  const board = buildBoard({ terminals, waits: waits ?? [], now, facts, seats: { nodes, limits: [], lost: [] }, approvals });
  const flatten = list => list.flatMap(node => [node, ...flatten(node.children)]);
  const node = flatten(board.roots).find(({ address }) => address === targetTerm.address);
  return evaluateAutoClose(node, {
    all,
    terminal: targetTerm,
    record,
    config,
    waits,
    reports,
    seats: { open: seatsOpen, unreadable },
    folder,
    jobs,
    sharers,
    dependencies: board.dependencies,
    cwd: CWD,
    now,
    self,
    latestResult,
    report,
    conversation,
    unrecordedDone,
    checkReady: () => readyProblem,
    handoffCheck: () => handoffProblem,
    restoreCheck: async () => restoreReasons,
  });
}

test('eligible opt-in child seat passes all auto-close checks', async () => {
  const res = await makeFixture();
  assert.equal(res.eligible, true);
  assert.equal(res.restoreMode, 'resume');
  assert.equal(res.restoreCommand, 'hct up --restore shop-api');
});

test('agy child seat uses handoff restore mode without transcript', async () => {
  const res = await makeFixture({
    term: { app: 'antigravity' },
    rec: { agent: 'agy', session: null, personal: true },
    conversation: null,
  });
  assert.equal(res.eligible, true);
  assert.equal(res.restoreMode, 'handoff');
});

test('child-writable reported.json cannot bypass host-confirmed hct done', async () => {
  const res = await makeFixture({
    reports: [],
    report: { id: RESULT_ID, time: STOPPED - 10, session: { address: 't2', created_ms: CREATED, turn: 4 }, completed: true },
  });
  assert.equal(res.eligible, false);
  assert.match(res.reasons.join('、'), /明示的な完了/);
});

test('host-confirmed fileReport is accepted only when settled and refuses pending, recording, unknown, or mismatched states', async () => {
  const settledFileReport = {
    resultId: RESULT_ID,
    markerId: 'm1',
    generation: 'gen-1',
    status: 'done',
    done: 'done',
    notified: 'sent',
    session: { address: 't2', created_ms: CREATED, turn: 4 },
  };
  const ok = await makeFixture({
    rec: { generation: 'gen-1', fileReport: settledFileReport },
  });
  assert.equal(ok.eligible, true);

  for (const patch of [
    { done: 'pending' },
    { done: 'recording' },
    { done: 'unknown' },
    { done: 'failed' },
    { notified: 'pending' },
    { notified: 'sending' },
    { notified: 'unknown' },
    { generation: 'gen-old' },
  ]) {
    const blocked = await makeFixture({
      rec: { generation: 'gen-1', fileReport: { ...settledFileReport, ...patch } },
    });
    assert.equal(blocked.eligible, false, JSON.stringify(patch));
  }

  const markerBad = await makeFixture({ seat: { markerProblem: 'invalid json' } });
  assert.equal(markerBad.eligible, false);
  assert.match(markerBad.reasons.join('、'), /報告マーカー/);

  const unrecorded = await makeFixture({ rec: { generation: 'gen-1' }, unrecordedDone: true });
  assert.equal(unrecorded.eligible, false);
  assert.match(unrecorded.reasons.join('、'), /完了報告がまだ記録されていない/);

  const acceptedReportPlusDone = await makeFixture({
    rec: {
      generation: 'gen-1',
      fileReport: {
        resultId: RESULT_ID,
        markerId: 'm2',
        generation: 'gen-1',
        status: 'report',
        done: 'none',
        notified: 'sent',
        session: { address: 't2', created_ms: CREATED, turn: 4 },
      },
    },
    report: { id: RESULT_ID, time: STOPPED - 10, session: null },
  });
  assert.equal(acceptedReportPlusDone.eligible, true);

  const acceptedReportWithoutDone = await makeFixture({
    rec: {
      generation: 'gen-1',
      fileReport: {
        resultId: RESULT_ID,
        markerId: 'm2',
        generation: 'gen-1',
        status: 'report',
        done: 'none',
        notified: 'sent',
        session: { address: 't2', created_ms: CREATED, turn: 4 },
      },
    },
    report: { id: RESULT_ID, time: STOPPED - 10, session: null },
    reports: [],
  });
  assert.equal(acceptedReportWithoutDone.eligible, false);

  const acceptedReportUnread = await makeFixture({
    rec: {
      generation: 'gen-1',
      read: null,
      fileReport: {
        resultId: RESULT_ID,
        markerId: 'm2',
        generation: 'gen-1',
        status: 'report',
        done: 'none',
        notified: 'sent',
        session: { address: 't2', created_ms: CREATED, turn: 4 },
      },
    },
    seat: { unread: true },
    report: { id: RESULT_ID, time: STOPPED - 10, session: null },
  });
  assert.equal(acceptedReportUnread.eligible, false);
});

test('excludes disabled config, existing seats, coord, root, adopted, unmanaged, and self', async () => {
  assert.equal((await makeFixture({ config: { ...CONFIG, autoCloseCompletedChildren: false } })).eligible, false);
  assert.equal((await makeFixture({ rec: { auto_close: false } })).eligible, false);
  assert.equal((await makeFixture({ term: { slug: 'coord', parent: null, labels: { 'tree.role': 'coordinator' } }, rec: { slug: 'coord', parent: null } })).eligible, false);
  assert.equal((await makeFixture({ term: { parent: null }, rec: { parent: null } })).eligible, false);
  assert.equal((await makeFixture({ rec: { kind: 'adopted' }, seat: { kind: 'adopted' } })).eligible, false);
  assert.equal((await makeFixture({ term: { launch: null } })).eligible, false);
  assert.equal((await makeFixture({ self: 't2' })).eligible, false);
});

test('refuses plain report without explicit completion, unread results, stale turns, and short idle', async () => {
  const plainReport = await makeFixture({ reports: [] });
  assert.equal(plainReport.eligible, false);
  assert.match(plainReport.reasons.join('、'), /明示的な完了/);

  const unread = await makeFixture({ seat: { unread: true } });
  assert.equal(unread.eligible, false);
  assert.match(unread.reasons.join('、'), /読んでいない/);

  const staleDone = await makeFixture({
    reports: [{ ref: 'work:shop-api', outcome: 'done', time: STOPPED - 50, session: { address: 't2', created_ms: CREATED, turn: 3 } }],
  });
  assert.equal(staleDone.eligible, false);

  const shortIdle = await makeFixture({ term: { status_ms: NOW - 60_000 } });
  assert.equal(shortIdle.eligible, false);
  assert.match(shortIdle.reasons.join('、'), /アイドル継続が足りない/);

  const notReady = await makeFixture({ readyProblem: '宛先で前面にあるのが報告元のエージェントではない' });
  assert.equal(notReady.eligible, false);
});

test('refuses missing handoff, unrestorable state, open PRs, dirty git, waits, children, jobs, and unknown state', async () => {
  assert.equal((await makeFixture({ handoffProblem: '引き継ぎ（handoff.md）が書かれていない' })).eligible, false);
  assert.equal((await makeFixture({ restoreReasons: ['会話の履歴が見つからない'] })).eligible, false);

  const openPr = await makeFixture({
    prs: [{ ref: 'acme/shop#7', url: 'https://github.com/acme/shop/pull/7', title: 'PR', state: 'OPEN', head: HEAD, issues: { supported: [], bare: [], teams: [] } }],
  });
  assert.equal(openPr.eligible, false);
  assert.match(openPr.reasons.join('、'), /開いている PR/);

  assert.equal((await makeFixture({ folder: { ...CLEAN, changes: 1 } })).eligible, false);
  assert.equal((await makeFixture({ folder: { ...CLEAN, unpushed: 1 } })).eligible, false);
  assert.equal((await makeFixture({ folder: { ...CLEAN, stashes: 1 } })).eligible, false);
  assert.equal((await makeFixture({ folder: { ...CLEAN, isInterrupted: true } })).eligible, false);
  assert.equal((await makeFixture({ folder: { status: 'failed' } })).eligible, false);

  const sharedDirty = await makeFixture({
    folder: { ...CLEAN, changes: 2 },
    sharers: ['shop-web'],
  });
  assert.equal(sharedDirty.eligible, false);
  assert.match(sharedDirty.reasons.join('、'), /コミットしていない変更が 2件/);

  assert.equal((await makeFixture({ jobs: [{ pid: 9999, start: 1, name: 'vitest' }] })).eligible, false);
  assert.equal((await makeFixture({ jobs: null })).eligible, false);

  const wait = buildWait({ kind: 'review', reference: 'Spec', slug: 'shop-api', instruction: 'continue' });
  assert.equal((await makeFixture({ waits: [wait] })).eligible, false);
  assert.equal((await makeFixture({ waits: null })).eligible, false);

  const child = makeTerminal({ address: 't3', slug: 'child-1', parent: 'shop-api' });
  assert.equal((await makeFixture({ others: [child] })).eligible, false);
  assert.equal((await makeFixture({ unreadable: ['broken'] })).eligible, false);
  assert.equal((await makeFixture({ approvals: { labels: null, problem: 'unreadable' } })).eligible, false);
});

test('policy validates autoCloseCompletedChildren and autoCloseIdleSeconds', () => {
  const file = path.join(work, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ autoCloseCompletedChildren: true, autoCloseIdleSeconds: 120 }));
  const parsed = readConfig({ HCT_CONFIG: file });
  assert.equal(parsed.autoCloseCompletedChildren, true);
  assert.equal(parsed.autoCloseIdleSeconds, 120);

  fs.writeFileSync(file, JSON.stringify({ autoCloseIdleSeconds: 0 }));
  assert.throws(() => readConfig({ HCT_CONFIG: file }), /設定の値が正しくない/);

  fs.writeFileSync(file, JSON.stringify({ autoCloseCompletedChildren: 'yes' }));
  assert.throws(() => readConfig({ HCT_CONFIG: file }), /設定の値が正しくない/);
});

test('released seats are never auto-restored, do not notify hct next, do not block parent, and support explicit restore', () => {
  const stateDir = path.join(work, 'state-rel');
  const prevState = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = stateDir;
  try {
    const rec = writeRecord(makeRecord({
      slug: 'shop-rel',
      phase: 'released',
      released_at: new Date(NOW).toISOString(),
      terminal: null,
      previous: [{ core: CORE, address: 't2', created_ms: CREATED }],
    }));
    const all = { core: CORE, terminals: [] };
    const lost = findLost(all);
    assert.equal(lost.length, 1);
    assert.equal(lost[0].phase, 'released');
    assert.equal(lost[0].reason, '完了後に解放');
    assert.equal(lost[0].restarted, false);
    assert.equal(lost[0].command, 'hct up --restore shop-rel');
    assert.equal(isAutomatic(lost[0]), false);

    const wait = buildWait({ kind: 'time', reference: '10m', slug: 'shop-rel', instruction: 'go', resume: true });
    assert.match(whyNot(wait, lost[0], rec, NOW), /完了後に解放した席のため、自動では作り直さない/);
    assert.equal(mayReturn({ ...wait, ext: { ...wait.ext, destination: { core: CORE, terminal: 't2', created_ms: CREATED } } }, () => rec), false);

    const described = describeNodes(all, NOW);
    assert.deepEqual(described.open, []);
    const news = childNews({ terminals: [], nodes: described.nodes, lost: described.lost }, 'coord', {});
    assert.deepEqual(news.news, []);

    const lines = lostLines(lost).join('\n');
    assert.match(lines, /復元: hct up --restore shop-rel/);

    const interrupting = writeRecord(makeRecord({
      slug: 'shop-mid',
      phase: 'releasing',
      terminal: null,
      previous: [{ core: CORE, address: 't3', created_ms: CREATED }],
    }));
    const midLost = findLost(all).find(entry => entry.slug === 'shop-mid');
    assert.ok(midLost);
    assert.equal(midLost.phase, 'releasing');
    assert.equal(midLost.reason, '解放の途中で中断');
    assert.equal(midLost.restarted, false);
    assert.equal(midLost.command, 'hct up --restore shop-mid');
    assert.equal(isAutomatic(midLost), false);
    assert.match(whyNot(wait, midLost, interrupting, NOW), /解放の途中で中断した席のため、自動では作り直さない/);
    assert.equal(mayReturn({ ...wait, ext: { ...wait.ext, destination: { core: CORE, terminal: 't3', created_ms: CREATED } } }, () => interrupting), false);
    assert.match(lostLines([midLost]).join('\n'), /復元: hct up --restore shop-mid/);
    assert.equal(describeNodes(all, NOW).open.some(({ slug }) => slug === 'shop-mid'), true);
  } finally {
    if (prevState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevState;
  }
});

test('autoCloseCompleted supports dry-run, rejects mid-flight state changes, and skips concurrent runs', async () => {
  const stateDir = path.join(work, 'state-run');
  const claudeDir = path.join(work, 'claude');
  const prevState = process.env.XDG_STATE_HOME;
  const prevClaude = process.env.CLAUDE_CONFIG_DIR;
  const prevPath = process.env.PATH;
  const binDir = path.join(work, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const fakeClaude = path.join(binDir, 'claude');
  fs.writeFileSync(fakeClaude, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const transcriptDir = path.join(claudeDir, 'projects', 'p1');
  fs.mkdirSync(transcriptDir, { recursive: true });
  fs.writeFileSync(path.join(transcriptDir, `${SESSION}.jsonl`), '{"type":"assistant"}\n');

  process.env.XDG_STATE_HOME = stateDir;
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  process.env.PATH = `${binDir}:${prevPath}`;

  try {
    const slug = 'shop-live';
    writeRecord(makeRecord({ slug, read: null }));
    writeShared(slug, 'handoff.md', `${HANDOFF}\n- 完了済み\n`);
    writeShared(slug, 'result.md', 'all done\n');
    const latest = reportOf(slug);
    assert.ok(latest?.id);
    writeShared(slug, 'reported.json', `${JSON.stringify({ id: latest.id, session: { address: 't2', created_ms: CREATED, turn: 4 }, completed: true })}\n`);
    writeRecord(makeRecord({ slug, read: latest.id }));

    const parentTerm = makeTerminal({ address: 't1', slug: 'coord', parent: null, launch: 'l0', labels: { 'tree.role': 'coordinator' } });
    let targetState = 'idle';
    let targetTurn = 4;
    let targetCreated = CREATED;
    let currentConfig = CONFIG;
    const readSessions = async () => ({
      core: CORE,
      terminals: [parentTerm, makeTerminal({ address: 't2', slug, state: targetState, turn: targetTurn, created_ms: targetCreated, status_ms: STOPPED })],
    });
    const io = {
      now: () => NOW,
      self: 't1',
      loadConfig: () => currentConfig,
      coreRunning: async () => true,
      readSessions,
      readWaits: async () => [],
      readReports: async () => [{ ref: `work:${slug}`, outcome: 'done', time: STOPPED - 50, session: { address: 't2', created_ms: CREATED, turn: 4 } }],
      readFacts: async () => new Map([['t2', { status: 'known', issue: null, teams: new Set(), checked: new Date(NOW).toISOString(), stale: false, failed: false, outdated: false, prs: [] }]]),
      recheckPr: async () => ({ status: 'known', issue: null, teams: new Set(), checked: new Date(NOW).toISOString(), stale: false, failed: false, outdated: false, prs: [] }),
      folders: async () => new Map([['t1', CWD], ['t2', CWD]]),
      inspect: async () => CLEAN,
      findJobs: () => [],
      checkReady: () => '',
    };

    const preview = await autoCloseCompleted({ ...io, dryRun: true, release: () => { throw new Error('must not release in dry-run'); } });
    assert.equal(preview.enabled, true);
    assert.equal(preview.released.length, 0);
    assert.equal(preview.candidates.length, 1);
    assert.equal(preview.candidates[0].slug, slug);
    assert.equal(preview.skipped.length, 0);

    const busy = await withLock('auto-close', () => autoCloseCompleted({ ...io, dryRun: false }));
    assert.equal(busy.busy, true);

    let guardRan = false;
    const changedWorking = await autoCloseCompleted({
      ...io,
      dryRun: false,
      release: async (_slug, { guard }) => {
        guardRan = true;
        targetState = 'working';
        targetTurn = 5;
        await guard();
      },
    });
    assert.equal(guardRan, true);
    assert.equal(changedWorking.released.length, 0);
    assert.match(changedWorking.skipped[0].reasons[0], /解放直前に状態が変わった/);

    targetState = 'idle';
    targetTurn = 4;
    const changedGen = await autoCloseCompleted({
      ...io,
      dryRun: false,
      release: async (_slug, { guard }) => {
        targetCreated = CREATED + 1_000;
        await guard();
      },
    });
    assert.equal(changedGen.released.length, 0);
    assert.match(changedGen.skipped[0].reasons[0], /解放直前に状態が変わった/);

    targetCreated = CREATED;
    const disabledMidFlight = await autoCloseCompleted({
      ...io,
      dryRun: false,
      release: async (_slug, { guard }) => {
        currentConfig = { ...CONFIG, autoCloseCompletedChildren: false };
        await guard();
      },
    });
    assert.equal(disabledMidFlight.released.length, 0);
    assert.match(disabledMidFlight.skipped[0].reasons[0], /自動解放が無効になった/);

    currentConfig = CONFIG;
    const ok = await autoCloseCompleted({
      ...io,
      dryRun: false,
      release: async (_slug, { guard }) => {
        await guard();
        return { record: makeRecord({ slug, phase: 'released', terminal: null }), session: SESSION };
      },
    });
    assert.equal(ok.released.length, 1);
    assert.equal(ok.released[0].slug, slug);
    assert.equal(ok.released[0].restoreCommand, `hct up --restore ${slug}`);

    const foldersFailed = await autoCloseCompleted({
      ...io,
      dryRun: true,
      folders: async () => { throw new Error('proc failed'); },
    });
    assert.equal(foldersFailed.candidates.length, 0);
    assert.match(foldersFailed.skipped[0].reasons.join('、'), /同じフォルダーを使うセッションを確認できない/);

    const nearLimit = `${HANDOFF}\n${'a'.repeat(1024 * 1024 - Buffer.byteLength(HANDOFF) - 10)}`;
    writeShared(slug, 'handoff.md', nearLimit);
    const fullHandoff = await autoCloseCompleted({ ...io, dryRun: true });
    assert.equal(fullHandoff.candidates.length, 0);
    assert.match(fullHandoff.skipped[0].reasons.join('、'), /上限に近く、復元時に追記できない/);

    writeShared(slug, 'handoff.md', `${HANDOFF}\n- 完了済み\n`);
    const slug2 = 'shop-file-report';
    writeRecord(makeRecord({ slug: slug2, terminal: { core: CORE, address: 't3', created_ms: CREATED }, launch: 'l2', generation: 'g1' }));
    writeShared(slug2, 'handoff.md', `${HANDOFF}\n- 完了済み\n`);
    writeShared(slug2, 'result.md', 'file report done\n');
    const latest2 = reportOf(slug2);
    assert.ok(latest2?.id);
    writeRecord(makeRecord({
      slug: slug2,
      terminal: { core: CORE, address: 't3', created_ms: CREATED },
      launch: 'l2',
      generation: 'g1',
      read: latest2.id,
      fileReport: {
        resultId: latest2.id,
        markerId: 'm-1',
        generation: 'g1',
        status: 'done',
        done: 'done',
        notified: 'sent',
        session: { address: 't3', created_ms: CREATED, turn: 4 },
      },
    }));
    const inspected = [];
    const multi = await autoCloseCompleted({
      ...io,
      readSessions: async () => ({
        core: CORE,
        terminals: [
          parentTerm,
          makeTerminal({ address: 't2', slug, state: 'idle', turn: 4, status_ms: STOPPED }),
          makeTerminal({ address: 't3', slug: slug2, launch: 'l2', state: 'idle', turn: 4, status_ms: STOPPED }),
        ],
      }),
      readReports: async () => [
        { ref: `work:${slug}`, outcome: 'done', time: STOPPED - 50, session: { address: 't2', created_ms: CREATED, turn: 4 } },
        { ref: `work:${slug2}`, outcome: 'done', time: STOPPED - 50, session: { address: 't3', created_ms: CREATED, turn: 4 } },
      ],
      readFacts: async targets => new Map(targets.map(({ address }) => [address, { status: 'known', issue: null, teams: new Set(), checked: new Date(NOW).toISOString(), stale: false, failed: false, outdated: false, prs: [] }])),
      folders: async () => new Map([['t1', CWD], ['t2', CWD], ['t3', CWD]]),
      inspect: async node => { inspected.push(node.slug); return CLEAN; },
      dryRun: false,
      release: async (targetSlug, { guard }) => {
        inspected.length = 0;
        await guard();
        assert.deepEqual(inspected, [targetSlug]);
        return { record: makeRecord({ slug: targetSlug, phase: 'released', terminal: null }), session: SESSION };
      },
    });
    assert.deepEqual(multi.released.map(({ slug: s }) => s), [slug, slug2]);

    const legacySlug = 'shop-legacy';
    writeRecord(makeRecord({ slug: legacySlug, auto_close: false, terminal: { core: CORE, address: 't4', created_ms: CREATED }, launch: 'l3' }));
    const dryWithLegacy = await autoCloseCompleted({
      ...io,
      readSessions: async () => ({
        core: CORE,
        terminals: [
          parentTerm,
          makeTerminal({ address: 't4', slug: legacySlug, launch: 'l3', state: 'idle', turn: 4, status_ms: STOPPED }),
        ],
      }),
      readReports: async () => [
        { ref: `work:${legacySlug}`, outcome: 'done', time: STOPPED - 50, session: { address: 't4', created_ms: CREATED, turn: 4 } },
      ],
      readFacts: async targets => new Map(targets.map(({ address }) => [address, { status: 'known', issue: null, teams: new Set(), checked: new Date(NOW).toISOString(), stale: false, failed: false, outdated: false, prs: [] }])),
      folders: async () => new Map([['t1', CWD], ['t4', CWD]]),
      dryRun: true,
    });
    assert.equal(dryWithLegacy.candidates.length, 0);
    assert.equal(dryWithLegacy.skipped.some(entry => entry.slug === legacySlug && entry.reasons.includes('有効化前に作成された席')), true);

    const changedRecordGen = await autoCloseCompleted({
      ...io,
      readSessions: async () => ({
        core: CORE,
        terminals: [parentTerm, makeTerminal({ address: 't3', slug: slug2, launch: 'l2', state: 'idle', turn: 4, status_ms: STOPPED })],
      }),
      readReports: async () => [
        { ref: `work:${slug2}`, outcome: 'done', time: STOPPED - 50, session: { address: 't3', created_ms: CREATED, turn: 4 } },
      ],
      readFacts: async targets => new Map(targets.map(({ address }) => [address, { status: 'known', issue: null, teams: new Set(), checked: new Date(NOW).toISOString(), stale: false, failed: false, outdated: false, prs: [] }])),
      folders: async () => new Map([['t1', CWD], ['t3', CWD]]),
      dryRun: false,
      release: async (_slug, { guard }) => {
        writeRecord(makeRecord({
          slug: slug2,
          terminal: { core: CORE, address: 't3', created_ms: CREATED },
          launch: 'l2',
          generation: 'g2',
          read: latest2.id,
          fileReport: {
            resultId: latest2.id,
            markerId: 'm-1',
            generation: 'g2',
            status: 'done',
            done: 'done',
            notified: 'sent',
            session: { address: 't3', created_ms: CREATED, turn: 4 },
          },
        }));
        await guard();
      },
    });
    assert.equal(changedRecordGen.released.length, 0);
    assert.match(changedRecordGen.skipped[0].reasons[0], /作業世代が変わった/);

    writeShared(slug, 'handoff.md', HANDOFF, { time: UNWRITTEN });
    appendShared(slug, 'handoff.md', '\n## 席の作り直し\n', { keepTime: true });
    const unwrittenAfterAppend = await autoCloseCompleted({ ...io, dryRun: true });
    assert.equal(unwrittenAfterAppend.candidates.length, 0);
    assert.match(unwrittenAfterAppend.skipped[0].reasons.join('、'), /引き継ぎ（handoff\.md）が書かれていない/);
    writeShared(slug, 'handoff.md', `${HANDOFF}\n- 完了済み\n`);

    const reopenedPr = await autoCloseCompleted({
      ...io,
      dryRun: false,
      recheckPr: async () => ({
        status: 'known',
        issue: null,
        teams: new Set(),
        checked: new Date(NOW).toISOString(),
        stale: false,
        failed: false,
        outdated: false,
        prs: [{ ref: 'acme/shop#7', url: 'https://github.com/acme/shop/pull/7', title: 'PR', state: 'OPEN', head: HEAD, issues: { supported: [], bare: [], teams: [] } }],
      }),
      release: async (_slug, { guard }) => { await guard(); },
    });
    assert.equal(reopenedPr.released.length, 0);
    assert.match(reopenedPr.skipped[0].reasons[0], /開いている PR/);

    const failedPrRecheck = await autoCloseCompleted({
      ...io,
      dryRun: false,
      recheckPr: async () => null,
      release: async (_slug, { guard }) => { await guard(); },
    });
    assert.equal(failedPrRecheck.released.length, 0);
    assert.match(failedPrRecheck.skipped[0].reasons[0], /PR の状態を再確認できない/);

    let guardInspectCount = 0;
    let lateWait = [];
    let lateChildren = [];
    const raceIo = {
      ...io,
      readSessions: async () => ({
        core: CORE,
        terminals: [parentTerm, makeTerminal({ address: 't2', slug, state: targetState, turn: targetTurn, created_ms: targetCreated, status_ms: STOPPED }), ...lateChildren],
      }),
      readWaits: async () => lateWait,
      inspect: async () => {
        guardInspectCount += 1;
        if (guardInspectCount === 2) {
          targetState = 'working';
          targetTurn = 5;
        }
        return CLEAN;
      },
    };
    const lateTurn = await autoCloseCompleted({
      ...raceIo,
      dryRun: false,
      release: async (_slug, { guard }) => { await guard(); },
    });
    assert.equal(lateTurn.released.length, 0);
    assert.match(lateTurn.skipped[0].reasons[0], /解放直前に状態が変わった/);

    targetState = 'idle';
    targetTurn = 4;
    guardInspectCount = 0;
    const lateWaitRes = await autoCloseCompleted({
      ...raceIo,
      inspect: async () => {
        guardInspectCount += 1;
        if (guardInspectCount === 2) lateWait = [buildWait({ kind: 'review', reference: 'Late', slug, instruction: 'go' })];
        return CLEAN;
      },
      dryRun: false,
      release: async (_slug, { guard }) => { await guard(); },
    });
    assert.equal(lateWaitRes.released.length, 0);
    assert.match(lateWaitRes.skipped[0].reasons[0], /解放直前に待ちが増えた/);

    lateWait = [];
    guardInspectCount = 0;
    const lateChildRes = await autoCloseCompleted({
      ...raceIo,
      inspect: async () => {
        guardInspectCount += 1;
        if (guardInspectCount === 2) lateChildren = [makeTerminal({ address: 't9', slug: 'late-child', parent: slug, launch: 'l9' })];
        return CLEAN;
      },
      dryRun: false,
      release: async (_slug, { guard }) => { await guard(); },
    });
    assert.equal(lateChildRes.released.length, 0);
    assert.match(lateChildRes.skipped[0].reasons[0], /解放直前に子のセッションが増えた/);

    lateChildren = [];
    guardInspectCount = 0;
    const lateReportRes = await autoCloseCompleted({
      ...raceIo,
      inspect: async () => {
        guardInspectCount += 1;
        if (guardInspectCount === 2) writeShared(slug, 'result.md', 'newer unread result\n');
        return CLEAN;
      },
      dryRun: false,
      release: async (_slug, { guard }) => { await guard(); },
    });
    assert.equal(lateReportRes.released.length, 0);
    assert.match(lateReportRes.skipped[0].reasons[0], /報告結果/);

    writeShared(slug, 'result.md', 'all done\n');
    const restoredLatest = reportOf(slug);
    writeShared(slug, 'reported.json', `${JSON.stringify({ id: restoredLatest.id, session: { address: 't2', created_ms: CREATED, turn: 4 } })}\n`);
    writeRecord(makeRecord({ slug, read: restoredLatest.id }));

    let waitCalls = 0;
    let extraLabels = {};
    const dbRaceRes = await autoCloseCompleted({
      ...raceIo,
      readSessions: async () => ({
        core: CORE,
        terminals: [
          parentTerm,
          makeTerminal({ address: 't2', slug, state: targetState, turn: targetTurn, created_ms: targetCreated, status_ms: STOPPED, labels: extraLabels }),
          ...lateChildren,
        ],
      }),
      readWaits: async () => {
        waitCalls += 1;
        if (waitCalls === 3) {
          targetState = 'working';
          targetTurn = 5;
          lateChildren = [makeTerminal({ address: 't10', slug: 'sub-child', parent: slug, launch: 'l10' })];
          writeShared(slug, 'result.md', 'unread during db wait\n');
        }
        return [];
      },
      inspect: async () => CLEAN,
      dryRun: false,
      release: async (_slug, { guard }) => { await guard(); },
    });
    assert.equal(dbRaceRes.released.length, 0);
    assert.match(dbRaceRes.skipped[0].reasons[0], /解放直前に状態が変わった/);

    targetState = 'idle';
    targetTurn = 4;
    lateChildren = [];
    writeShared(slug, 'result.md', 'all done\n');
    const restoredLatest2 = reportOf(slug);
    writeShared(slug, 'reported.json', `${JSON.stringify({ id: restoredLatest2.id, session: { address: 't2', created_ms: CREATED, turn: 4 } })}\n`);
    writeRecord(makeRecord({ slug, read: restoredLatest2.id }));

    let approvalInspect = 0;
    const approvalConfig = {
      ...CONFIG,
      approvalLabels: { deploy: { label: 'deploy.request', value: 'pending', name: 'Deploy', action: 'Approve' } },
    };
    const lateApprovalRes = await autoCloseCompleted({
      ...raceIo,
      loadConfig: () => approvalConfig,
      readSessions: async () => ({
        core: CORE,
        terminals: [
          parentTerm,
          makeTerminal({ address: 't2', slug, state: 'idle', turn: 4, created_ms: CREATED, status_ms: STOPPED, labels: extraLabels }),
        ],
      }),
      readWaits: async () => [],
      inspect: async () => {
        approvalInspect += 1;
        if (approvalInspect === 2) extraLabels = { 'deploy.request': 'pending' };
        return CLEAN;
      },
      dryRun: false,
      release: async (_slug, { guard }) => { await guard(); },
    });
    assert.equal(lateApprovalRes.released.length, 0);
    assert.match(lateApprovalRes.skipped[0].reasons[0], /解放直前に承認待ちが増えた/);

    extraLabels = {};
    waitCalls = 0;
    const lateHandoffRes = await autoCloseCompleted({
      ...raceIo,
      readWaits: async () => {
        waitCalls += 1;
        if (waitCalls === 3) writeShared(slug, 'handoff.md', HANDOFF, { time: UNWRITTEN });
        return [];
      },
      inspect: async () => CLEAN,
      dryRun: false,
      release: async (_slug, { guard }) => { await guard(); },
    });
    assert.equal(lateHandoffRes.released.length, 0);
    assert.match(lateHandoffRes.skipped[0].reasons[0], /解放直前に引き継ぎを使えなくなった/);
  } finally {
    if (prevState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevState;
    if (prevClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevClaude;
    process.env.PATH = prevPath;
  }
});

test('auto-close respects closing permission import boundaries and check JSON compatibility', async () => {
  const srcDir = path.join(import.meta.dirname, '../src');
  const sources = fs.readdirSync(srcDir).filter(name => name.endsWith('.mjs')).map(name => [name, fs.readFileSync(path.join(srcDir, name), 'utf8')]);
  const having = pattern => sources.filter(([, text]) => pattern.test(text)).map(([name]) => name);
  assert.deepEqual(having(/from '\.\/end\.mjs'|import\('\.\/end\.mjs'\)/), ['view.mjs']);
  assert.deepEqual(having(/terminal\.kill/), ['end.mjs', 'seats.mjs']);

  const stateDir = path.join(work, 'state-check-json');
  const prevState = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = stateDir;
  try {
    const baseOpts = {
      now: () => NOW,
      list: async () => [],
      send: async () => [],
      restore: async () => ({ results: [], ready: null, restored: null }),
      collect: async () => ({ entries: [], moved: [] }),
    };
    const none = await check({ ...baseOpts, autoClose: async () => ({ enabled: false, released: [] }) });
    assert.deepEqual(none, { checked: 0, triggered: [], unresolved: [], resumed: [], restored: [], error: null });
    assert.equal(Object.hasOwn(none, 'released'), false);

    const some = await check({ ...baseOpts, autoClose: async () => ({ enabled: true, released: [{ slug: 'shop-api' }] }) });
    assert.deepEqual(some, { checked: 0, triggered: [], unresolved: [], resumed: [], restored: [], released: ['shop-api'], error: null });
  } finally {
    if (prevState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevState;
  }
});

test('close CLI enforces mutual exclusion between --auto and --if-closable options', () => {
  const cli = path.join(import.meta.dirname, '../src/hct.mjs');
  const cfg = path.join(work, 'cli-excl.json');
  fs.writeFileSync(cfg, JSON.stringify({ autoCloseCompletedChildren: false }));
  const env = { ...process.env, HCT_CONFIG: cfg, XDG_STATE_HOME: path.join(work, 'state-cli-excl') };
  for (const args of [
    ['close', '--auto', '--if-closable'],
    ['close', '--auto', '--parent', 'coord'],
    ['close', '--auto', '--address', 't2'],
    ['close', '--auto', '--created', '1'],
    ['close', '--auto', '--turn', '1'],
    ['close', '--auto', '--force'],
    ['close', '--auto', 'shop-api'],
    ['close', 'shop-api', '--if-closable', '--dry-run'],
    ['close', 'shop-api', '--if-closable', '--json'],
  ]) {
    assert.throws(
      () => execFileSync(process.execPath, [cli, ...args], { env, stdio: 'pipe' }),
      error => error.status === 2,
      args.join(' '),
    );
  }
});
