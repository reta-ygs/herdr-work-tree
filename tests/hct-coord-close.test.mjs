import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { buildBoard, serializeNode } from '../src/board.mjs';
import { hasUnrecordedDone } from '../src/file-report.mjs';
import { issuesInText } from '../src/links.mjs';
import { createNode, writeShared } from '../src/nodes.mjs';
import { closeClosableChild, verifyClosableChild } from '../src/seat-close.mjs';
import { buildWait } from '../src/waits.mjs';

const state = fs.mkdtempSync(path.join(os.tmpdir(), 'hct-coord-close.'));
const configFile = path.join(state, 'config.json');
fs.writeFileSync(configFile, JSON.stringify({
  approvalLabels: { review: { label: 'review_needed', value: '1', name: '承認依頼', action: '確認する' } },
}));
const prevConfig = process.env.HCT_CONFIG;
const prevState = process.env.XDG_STATE_HOME;
process.env.HCT_CONFIG = configFile;
process.env.XDG_STATE_HOME = state;
after(() => {
  if (prevConfig === undefined) delete process.env.HCT_CONFIG;
  else process.env.HCT_CONFIG = prevConfig;
  if (prevState === undefined) delete process.env.XDG_STATE_HOME;
  else process.env.XDG_STATE_HOME = prevState;
  fs.rmSync(state, { recursive: true, force: true });
});

const CORE = 'core-1';
const CREATED = 1_735_095_600_000;
const STOPPED = CREATED + 60_000;
const NOW = STOPPED + 60_000;
const PIN = { parent: 'coord', address: 't2', created_ms: CREATED, turn: 3 };
const CLEAN_FOLDER = {
  status: 'known', changes: 0, hasFilters: false, stashes: 0, unclaimed: 0, unpushed: 0,
  leftBehind: { count: 0, names: [] }, isInterrupted: false, hasSubmodules: false, isIncluded: true,
};

const coordTerminal = {
  address: 't1', name: 'coord', parent: null, state: 'live', cwd: '/w',
  created_ms: CREATED - 10_000, status_ms: STOPPED, turn: 1,
  status: { state: 'idle', app: 'codex' },
  labels: { 'tree.slug': 'coord', 'tree.role': 'coordinator', 'seat.launch': 'l0' },
};

const childTerminal = ({
  address = 't2', slug = 'shop-api', parent = 'coord', created = CREATED, turn = 3,
  state: termState = 'live', statusState = 'idle', app = 'codex', seatLaunch = 'l1',
  labels = {}, ...extra
} = {}) => ({
  address, name: slug, parent: null, state: termState, cwd: '/w/shop-api',
  created_ms: created, status_ms: STOPPED, turn,
  status: statusState ? { state: statusState, app } : null,
  labels: {
    ...(slug ? { 'tree.slug': slug } : {}),
    ...(parent ? { 'tree.parent': parent } : {}),
    'tree.role': parent === 'coord' ? 'lead' : 'worker',
    ...(seatLaunch ? { 'seat.launch': seatLaunch } : {}),
    ...labels,
  },
  ...extra,
});

const seatRecord = ({ slug = 'shop-api', kind = 'seat', phase = 'running', address = 't2', created = CREATED, agent = 'codex', launch = 'l1', session = '11111111-2222-4333-8444-555555555555' } = {}) => ({
  slug, kind, phase, agent, launch, cwd: '/w/shop-api',
  terminal: { core: CORE, address, created_ms: created },
  conversations: session ? { [agent]: { session, updated_ms: STOPPED } } : {},
  previous: [],
  labels: { 'tree.parent': 'coord' },
});

const doneReport = ({ slug = 'shop-api', address = 't2', created = CREATED, turn = 3, outcome = 'done' } = {}) => ({
  ref: `work:${slug}`,
  outcome,
  time: STOPPED,
  session: { address, created_ms: created, turn },
});

const seatInfo = ({ address = 't2', slug = 'shop-api', kind = 'seat', unread = false, problem = null, limit = null } = {}) => ({
  nodes: new Map([[address, { slug, kind, phase: 'running', empty: false, session: null, unread, problem, limit, previous: [] }]]),
  open: [{ slug, parent: 'coord' }],
  unreadable: [],
  limits: [],
  lost: [],
});

const makeDeps = ({
  terminals = [coordTerminal, childTerminal()],
  record = seatRecord(),
  waits = [],
  reports = [doneReport()],
  seats = seatInfo(),
  facts = new Map([['t2', { status: 'known', prs: [], outdated: false, failed: false }]]),
  recheck = async () => null,
  folder = CLEAN_FOLDER,
  jobs = [],
  isCoreRunning = async () => true,
  checkReadiness = terminal => (terminal.status?.app ? null : '宛先のエージェントが動いていない'),
  self = 't1',
} = {}) => ({
  isCoreRunning,
  readSessions: async () => ({ core: CORE, terminals }),
  readWaits: async () => waits,
  readReports: async () => reports,
  readFolders: async list => new Map(list.map(terminal => [terminal.address, terminal.cwd])),
  readSeats: () => seats,
  readFacts: async () => facts,
  recheck,
  inspectFolder: async () => folder,
  findJobs: () => jobs,
  readSeatRecord: slug => (slug === record?.slug ? record : null),
  checksOf: () => ({}),
  checkReadiness,
  self,
});

test('serializeNode includes parent_slug, created_ms and turn for machine-readable matching', () => {
  const board = buildBoard({ terminals: [coordTerminal, childTerminal()], waits: [], now: NOW });
  const [coord] = board.roots.map(serializeNode);
  const [child] = coord.children;
  assert.equal(coord.parent_slug, null);
  assert.equal(coord.created_ms, CREATED - 10_000);
  assert.equal(coord.turn, 1);
  assert.equal(child.address, 't2');
  assert.equal(child.parent_slug, 'coord');
  assert.equal(child.created_ms, CREATED);
  assert.equal(child.turn, 3);
});

test('closeClosableChild verifies under guard with force:false and onlySeat:true for eligible direct child', async () => {
  const calls = [];
  await closeClosableChild('shop-api', PIN, {
    ...makeDeps(),
    closeSeat: async (slug, options) => {
      calls.push({ slug, force: options.force, onlySeat: options.onlySeat });
      await options.guard();
      return { record: seatRecord(), forgotten: false };
    },
  });
  assert.deepEqual(calls, [{ slug: 'shop-api', force: false, onlySeat: true }]);
});

test('verifyClosableChild refuses coord, self, grandchildren, adopted, lost, and TOCTOU identity or state changes', async () => {
  await assert.rejects(closeClosableChild('coord', PIN, makeDeps()), /管理下の子の席ではない/);
  await assert.rejects(verifyClosableChild('shop-api', PIN, makeDeps({ self: 't2' })), /閉じられる状態ではない/);
  await assert.rejects(verifyClosableChild('shop-api', PIN, makeDeps({ isCoreRunning: async () => false })), /hc が動いていない/);
  await assert.rejects(verifyClosableChild('shop-api', PIN, makeDeps({ terminals: [coordTerminal] })), /すでに終了している/);
  await assert.rejects(verifyClosableChild('shop-api', PIN, makeDeps({
    terminals: [coordTerminal, childTerminal({ created: CREATED + 1 })],
    record: seatRecord({ created: CREATED + 1 }),
  })), /作成時刻が異なる/);
  await assert.rejects(verifyClosableChild('shop-api', PIN, makeDeps({
    terminals: [coordTerminal, childTerminal({ slug: 'other-api' })],
  })), /名前が変わっている/);
  await assert.rejects(verifyClosableChild('shop-api', PIN, makeDeps({
    terminals: [coordTerminal, childTerminal({ address: 't3', slug: 'lead-a' }), childTerminal({ parent: 'lead-a' })],
  })), /coord 直下の管理された子ではない/);
  await assert.rejects(verifyClosableChild('shop-api', PIN, makeDeps({
    terminals: [coordTerminal, childTerminal({ seatLaunch: null })],
    record: seatRecord({ kind: 'adopted' }),
    seats: seatInfo({ kind: 'adopted' }),
  })), /席ではない/);
  await assert.rejects(verifyClosableChild('shop-api', PIN, makeDeps({
    terminals: [coordTerminal, childTerminal({ turn: 4 })],
  })), /依頼後にエージェントが動いた/);
  await assert.rejects(verifyClosableChild('shop-api', PIN, makeDeps({
    terminals: [coordTerminal, childTerminal({ statusState: 'working' })],
  })), /作業中/);
  await assert.rejects(verifyClosableChild('shop-api', PIN, makeDeps({
    terminals: [coordTerminal, childTerminal({ statusState: 'blocked' })],
  })), /回答待ち/);
  await assert.rejects(verifyClosableChild('shop-api', PIN, makeDeps({
    terminals: [coordTerminal, childTerminal({ statusState: null })],
  })), /動いていない|閉じられる状態ではない/);
});

test('verifyClosableChild refuses remaining work, waits, folder changes, processes, unread results, and PR recheck failures', async () => {
  await assert.rejects(verifyClosableChild('shop-api', PIN, makeDeps({ reports: [] })), /閉じてよさそう.*ではない/);
  await assert.rejects(verifyClosableChild('shop-api', PIN, makeDeps({ reports: null })), /完了の報告を取得できない/);
  await assert.rejects(verifyClosableChild('shop-api', PIN, makeDeps({ waits: null })), /待ち情報を取得できない/);
  await assert.rejects(verifyClosableChild('shop-api', PIN, makeDeps({
    waits: [buildWait({ kind: 'review', reference: 'Spec', instruction: 'next', slug: 'shop-api', now: new Date(STOPPED) })],
  })), /終わっていない待ち/);
  await assert.rejects(verifyClosableChild('shop-api', PIN, makeDeps({
    waits: [buildWait({ kind: 'work', reference: 'shop-api', instruction: 'next', slug: 'web', now: new Date(STOPPED) })],
  })), /完了を待つ登録/);
  await assert.rejects(verifyClosableChild('shop-api', PIN, makeDeps({
    folder: { ...CLEAN_FOLDER, changes: 2 },
  })), /コミットしていない変更/);
  await assert.rejects(verifyClosableChild('shop-api', PIN, makeDeps({
    folder: { status: 'failed' },
  })), /フォルダーの変更（Git の状態を取得できない）/);
  await assert.rejects(verifyClosableChild('shop-api', PIN, makeDeps({
    jobs: [{ name: 'node', pid: 999, start: '1' }],
  })), /動いているプロセス/);
  await assert.rejects(verifyClosableChild('shop-api', PIN, makeDeps({
    jobs: null,
  })), /動いているプロセス（確認できない）/);
  await assert.rejects(verifyClosableChild('shop-api', PIN, makeDeps({
    seats: seatInfo({ unread: true }),
  })), /読んでいない/);
  await assert.rejects(verifyClosableChild('shop-api', PIN, makeDeps({
    terminals: [coordTerminal, childTerminal(), childTerminal({ address: 't9', slug: 'worker-a', parent: 'shop-api' })],
  })), /子のセッション/);

  const prFact = prState => ({
    status: 'known',
    prs: [{
      ref: 'acme/shop#42', title: 'Fix', state: prState,
      ended: prState === 'MERGED' ? STOPPED + 10_000 : null,
      head: 'abc123', issues: issuesInText(''),
    }],
    outdated: false,
    failed: false,
  });
  await assert.rejects(verifyClosableChild('shop-api', PIN, makeDeps({
    reports: [],
    facts: new Map([['t2', prFact('MERGED')]]),
    recheck: async () => null,
  })), /GitHub で確かめ直せない/);
  await assert.rejects(verifyClosableChild('shop-api', PIN, makeDeps({
    reports: [],
    facts: new Map([['t2', prFact('MERGED')]]),
    recheck: async () => prFact('OPEN'),
  })), /閉じてよさそう.*ではない/);
  const verified = await verifyClosableChild('shop-api', PIN, makeDeps({
    reports: [],
    facts: new Map([['t2', prFact('MERGED')]]),
    recheck: async () => prFact('MERGED'),
  }));
  assert.equal(verified.closing.isCandidate, true);
});

test('hct close CLI rejects --force with --if-closable and incomplete or stray pin flags', () => {
  const cli = path.resolve(import.meta.dirname, '../src/hct.mjs');
  const fail = args => {
    try {
      execFileSync(process.execPath, [cli, 'close', ...args], { encoding: 'utf8', stdio: 'pipe' });
      assert.fail(`expected failure for ${args.join(' ')}`);
    } catch (error) {
      return `${error.stdout ?? ''}${error.stderr ?? ''}`;
    }
  };
  assert.match(fail(['shop-api', '--if-closable', '--force', '--parent', 'coord', '--address', 't2', '--created', '1', '--turn', '1']), /--if-closable と --force は同時に使えない/);
  assert.match(fail(['shop-api', '--if-closable', '--parent', 'coord']), /--parent・--address・--created・--turn がすべて必要/);
  assert.match(fail(['shop-api', '--parent', 'coord']), /--if-closable と一緒に指定する/);
  assert.match(fail(['shop-api', '--if-closable', '--parent', 'coord', '--address', 't2', '--created', 'abc', '--turn', '1']), /--created は 0 以上の整数/);
  assert.match(fail(['shop-api', '--if-closable', '--parent', 'coord', '--address', 't2', '--created', '1', '--turn=-1']), /--turn は 0 以上の整数/);
});

test('verifyClosableChild refuses approvalLabels, unrecorded file-report done, and post-I/O TOCTOU changes', async () => {
  await assert.rejects(verifyClosableChild('shop-api', PIN, makeDeps({
    terminals: [coordTerminal, childTerminal({ labels: { review_needed: '1' } })],
  })), /承認依頼 の承認待ち/);

  createNode('shop-api');
  writeShared('shop-api', 'result.md', '完了');
  writeShared('shop-api', 'report.json', JSON.stringify({ version: 1, status: 'done', generation: '0123456789abcdef' }));
  const recordWithGen = { ...seatRecord(), generation: '0123456789abcdef', requested_ms: CREATED };
  assert.equal(hasUnrecordedDone('shop-api', recordWithGen, childTerminal({ turn: 1 })), true);
  await assert.rejects(closeClosableChild('shop-api', { ...PIN, turn: 1 }, {
    ...makeDeps({ record: recordWithGen, terminals: [coordTerminal, childTerminal({ turn: 1 })] }),
    closeSeat: async (slug, options) => {
      if (!options.force && hasUnrecordedDone(slug, recordWithGen, childTerminal({ turn: 1 }))) {
        throw new Error(`${slug} の完了報告がまだ記録されていない。hct check を実行してから閉じる`);
      }
      await options.guard();
    },
  }), /完了報告がまだ記録されていない/);

  const race = async ({
    afterTerminal = childTerminal(),
    afterRecord = seatRecord(),
    afterJobs = [],
    extraAfterTerminals = [],
    afterWaits = [],
    afterReports = undefined,
    afterSeats = undefined,
    afterUnrecordedDone = false,
    via = 'inspect',
  } = {}) => {
    let phase = 'before';
    const initialReports = via === 'recheck' ? [] : [doneReport()];
    const deps = makeDeps({
      reports: initialReports,
      facts: via === 'recheck' ? new Map([['t2', {
        status: 'known',
        prs: [{ ref: 'acme/shop#42', title: 'Fix', state: 'MERGED', ended: STOPPED + 10_000, head: 'abc123', issues: issuesInText('') }],
        outdated: false,
        failed: false,
      }]]) : new Map([['t2', { status: 'known', prs: [], outdated: false, failed: false }]]),
      recheck: async () => {
        phase = 'after';
        return {
          status: 'known',
          prs: [{ ref: 'acme/shop#42', title: 'Fix', state: 'MERGED', ended: STOPPED + 10_000, head: 'abc123', issues: issuesInText('') }],
          outdated: false,
          failed: false,
        };
      },
    });
    deps.inspectFolder = async () => {
      if (via === 'inspect') phase = 'after';
      return CLEAN_FOLDER;
    };
    let jobCalls = 0;
    deps.findJobs = () => {
      jobCalls += 1;
      return jobCalls >= 2 ? afterJobs : [];
    };
    deps.readSessions = async () => ({
      core: CORE,
      terminals: phase === 'after' ? [coordTerminal, afterTerminal, ...extraAfterTerminals] : [coordTerminal, childTerminal()],
    });
    deps.readWaits = async () => (phase === 'after' ? afterWaits : []);
    deps.readReports = async () => (phase === 'after' && afterReports !== undefined ? afterReports : initialReports);
    deps.readSeats = () => (phase === 'after' && afterSeats !== undefined ? afterSeats : seatInfo());
    deps.readSeatRecord = slug => (slug === 'shop-api' ? (phase === 'after' ? afterRecord : seatRecord()) : null);
    deps.readConversation = record => (record.conversations?.[record.agent] ?? null);
    deps.checkUnrecordedDone = () => (phase === 'after' ? afterUnrecordedDone : false);
    return verifyClosableChild('shop-api', PIN, deps);
  };

  await assert.rejects(race({ via: 'recheck', afterTerminal: childTerminal({ turn: 4 }) }), /確認中にエージェントが動いた/);
  await assert.rejects(race({ afterTerminal: childTerminal({ statusState: 'working' }) }), /確認中にエージェントが作業中になった/);
  await assert.rejects(race({ afterTerminal: childTerminal({ status_ms: STOPPED + 500 }) }), /確認中にエージェントの状態が変わった/);
  await assert.rejects(race({ afterRecord: seatRecord({ session: '99999999-2222-4333-8444-555555555555' }) }), /確認中に会話が変わった/);
  await assert.rejects(race({ afterJobs: [{ name: 'node', pid: 42, start: '1' }] }), /終了直前に動いているプロセスが見つかった/);
  await assert.rejects(race({ afterJobs: null }), /終了直前に動いているプロセスを確認できない/);
  await assert.rejects(race({ extraAfterTerminals: [{ address: 't9', name: 'sub', parent: 't2', die_with_parent: true, state: 'live', cwd: '/w', created_ms: NOW, status_ms: NOW, labels: {} }] }), /確認中に一緒に終了する子が増えた/);
  await assert.rejects(race({ extraAfterTerminals: [childTerminal({ address: 't9', slug: 'worker-a', parent: 'shop-api' })] }), /子のセッション/);
  await assert.rejects(race({
    afterSeats: { ...seatInfo(), open: [...seatInfo().open, { slug: 'worker-b', parent: 'shop-api' }] },
  }), /子のセッション/);
  await assert.rejects(race({ afterSeats: { ...seatInfo(), unreadable: ['worker-c'] } }), /記録を読めない/);
  await assert.rejects(race({ afterSeats: seatInfo({ unread: true }) }), /読んでいない結果/);
  await assert.rejects(race({ afterSeats: seatInfo({ problem: '大きすぎる' }) }), /報告された結果（読めない）/);
  await assert.rejects(race({ afterUnrecordedDone: true }), /完了報告がまだ記録されていない/);
  await assert.rejects(race({
    afterWaits: [buildWait({ kind: 'review', reference: 'Spec', instruction: 'next', slug: 'shop-api', now: new Date(NOW) })],
  }), /終わっていない待ち/);
  await assert.rejects(race({
    afterWaits: [buildWait({ kind: 'work', reference: 'shop-api', instruction: 'next', slug: 'web', now: new Date(NOW) })],
  }), /完了を待つ登録/);
  await assert.rejects(race({ afterWaits: null }), /待ち情報を取得できない/);
  await assert.rejects(race({ afterReports: null }), /完了の報告を取得できない/);
  await assert.rejects(race({ afterTerminal: childTerminal({ labels: { review_needed: '1' } }) }), /承認依頼 の承認待ち/);

  const dbRace = async afterTerminal => {
    let waitCalls = 0;
    let dbChanged = false;
    const deps = makeDeps();
    deps.readWaits = async () => {
      waitCalls += 1;
      if (waitCalls === 2) {
        await new Promise(resolve => { setTimeout(resolve, 20); });
        dbChanged = true;
      }
      return [];
    };
    deps.readSessions = async () => ({
      core: CORE,
      terminals: [coordTerminal, dbChanged ? afterTerminal : childTerminal()],
    });
    return verifyClosableChild('shop-api', PIN, deps);
  };

  await assert.rejects(dbRace(childTerminal({ turn: 4 })), /確認中にエージェントが動いた/);
  await assert.rejects(dbRace(childTerminal({ statusState: 'working' })), /確認中にエージェントが作業中になった/);
  await assert.rejects(dbRace(childTerminal({ labels: { review_needed: '1' } })), /承認依頼 の承認待ち/);
});

test('verifyClosableChild refuses manual-only candidate with shared-folder notices', async () => {
  const sharedDir = fs.mkdtempSync(path.join(state, 'shared-repo-'));
  fs.mkdirSync(path.join(sharedDir, '.git'));
  const peer = {
    address: 't3',
    name: 'shop-web',
    state: 'live',
    created_ms: CREATED,
    status_ms: STOPPED,
    turn: 2,
    parent: 't1',
    cwd: sharedDir,
    labels: { 'tree.slug': 'shop-web', 'tree.parent': 'coord', 'seat.launch': 'launch-peer' },
    status: { state: 'working', app: 'claude' },
  };
  const deps = makeDeps({
    terminals: [coordTerminal, childTerminal({ cwd: sharedDir }), peer],
    folder: { ...CLEAN_FOLDER, changes: 2 },
  });
  deps.readFolders = async () => new Map([['t1', '/w'], ['t2', sharedDir], ['t3', sharedDir]]);
  await assert.rejects(verifyClosableChild('shop-api', PIN, deps), /共有フォルダーの注意があるため --if-closable では閉じない.*コミットしていない変更が 2件/);
});
