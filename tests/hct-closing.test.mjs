import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { resumeCommand } from '../src/agents.mjs';
import { buildBoard, hideUnmanaged, serializeNode, settleClosable } from '../src/board.mjs';
import { createInspector, findSharers, isClosable, judge, judgeAll, known, markOf } from '../src/closing.mjs';
import { compareIdentity, compareItems, compareJobs, describeEnding, endingPrompt, endingText, howToResume, killOnce, seatIn, withoutAsking } from '../src/end.mjs';
import { buildEntries } from '../src/entries.mjs';
import { inspectWork } from '../src/folder.mjs';
import { endingsFile, recordEnding } from '../src/nodes.mjs';
import { headline, treeRows } from '../src/layout.mjs';
import { createPrompt, openPrompt } from '../src/prompt.mjs';
import { actionsFor } from '../src/reply.mjs';
import { jobsOf, launchChain } from '../src/resume.mjs';
import { dependents } from '../src/seats.mjs';
import { membersOf } from '../src/slices.mjs';
import { boardSpec, detailSpec, loadCatalog, resultSpec, validateSpec } from '../src/spec.mjs';
import { width } from '../src/text.mjs';
import { buildWait } from '../src/waits.mjs';
import { visible } from './hct-rows.mjs';
import { APPROVALS, UNREADABLE } from './hct-view-sample.mjs';

const catalog = await loadCatalog();
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'hct-closing-'));
after(() => fs.rmSync(work, { recursive: true, force: true }));
const NOW = Date.UTC(2099, 0, 2);
const [CREATED, STOPPED, ENDED] = [NOW - 9e6, NOW - 6e6, NOW - 3e6];
const HEAD = 'a'.repeat(40);

const terminal = ({ address = 't1', slug = 'web', state = 'idle', ...rest } = {}) => ({
  address, name: slug ?? '', state: 'live', created_ms: CREATED, status_ms: STOPPED, turn: 4, parent: null,
  labels: slug ? { 'tree.slug': slug } : {}, status: state && { state, app: 'claude' }, ...rest,
});
const pullRequest = (state = 'MERGED', rest = {}) => ({
  ref: 'acme/shop#7', url: 'https://github.com/acme/shop/pull/7', title: '返品', state, ...(state === 'OPEN' ? {} : { ended: ENDED }), head: HEAD,
  issues: { supported: [], bare: [], teams: [] }, ...rest,
});
const fact = (prs = [pullRequest()], rest = {}) => ({ status: 'known', issue: null, teams: new Set(), checked: new Date(NOW).toISOString(), stale: false, failed: false, outdated: false, prs, ...rest });
const CLEAN = { status: 'known', branch: 'feature/a', changes: 0, hasFilters: false, stashes: 0, unclaimed: 0, unpushed: 0, leftBehind: { count: 0, names: [] }, isIncluded: true, isInterrupted: false, hasSubmodules: false };
const SEAT = { kind: 'seat', phase: 'running', unread: false, problem: null, limit: null, reported: null };
const waitFor = (kind, title, target = 'session:web', rest = {}) => {
  const wait = buildWait({ kind, reference: title, slug: 'web', instruction: '進める' });
  return { ...wait, then: { ...wait.then, target }, ...rest };
};
const done = (rest = {}) => ({ ref: 'work:web', outcome: 'done', time: STOPPED - 10, session: { address: 't1', created_ms: CREATED, turn: 4 }, ...rest });

function nodeOf({ own = {}, facts = fact(), seat = SEAT, others = [], waits = [], approvals = APPROVALS } = {}) {
  const terminals = [terminal(own), ...others];
  const nodes = seat ? new Map([['t1', seat]]) : new Map();
  const board = buildBoard({ terminals, waits, now: NOW, facts: facts && new Map([['t1', facts]]), seats: { nodes, limits: [], lost: [] }, approvals });
  const find = list => list.flatMap(node => (node.address === 't1' ? [node] : find(node.children)));
  return { node: find(board.roots)[0], terminals, board };
}

function judged({ waits = [], reports = [], folder = CLEAN, jobs = [], sharers = [], seats = [], unreadable = [], terminals, ...given } = {}) {
  const found = nodeOf({ ...given, waits: waits ?? [] });
  return judge(found.node, { waits, reports, terminals: terminals === undefined ? found.terminals : terminals, seats, unreadable, folder, jobs, sharers });
}
const said = ({ remaining, unconfirmed }) => [...remaining, ...unconfirmed].map(({ text }) => text).join('、');

function refuses(name, options, kind, pattern) {
  const found = judged(options);
  assert.equal(found.isCandidate, false, name);
  assert.match(found[kind].map(({ text }) => text).join('、'), pattern, name);
  return found;
}

test('a session whose pull requests ended, or that reported the end, may be closed', () => {
  assert.deepEqual([judged().isCandidate, judged().reason], [true, 'PR shop#7 がマージ済み。残っているものはない']);
  assert.match(judged({ facts: fact([pullRequest('CLOSED')]) }).reason, /クローズ済み/);
  const both = [pullRequest(), pullRequest('CLOSED', { ref: 'acme/shop#8', url: 'https://github.com/acme/shop/pull/8' })];
  assert.match(judged({ facts: fact(both) }).reason, /PR 2件がすべてマージ済みかクローズ済み/);
  assert.match(judged({ facts: fact([]), reports: [done()] }).reason, /^完了を報告済み（hct done）/);
  assert.match(judged({ facts: fact([]), seat: { ...SEAT, reported: { time: STOPPED - 5, session: { address: 't1', created_ms: CREATED, turn: 4 } } } }).reason, /^結果を報告し、読まれている/);
  assert.match(judged({ facts: fact([pullRequest('OPEN')]), reports: [done()] }).reason, /PR shop#7 は開いている/);
  assert.equal(judged({ own: { slug: null }, seat: null }).isCandidate, true);
});

test('each remaining item alone keeps a finished session from being offered', () => {
  const refused = (name, options, pattern) => refuses(name, options, 'remaining', pattern);
  const asked = waitFor('question', '色は何にする？');
  refused('question', { waits: [{ ...asked, ext: { ...asked.ext, destination: { core: 'c', terminal: 't1', created_ms: CREATED } } }] }, /答えていない質問が 1件/);
  refused('open wait', { waits: [waitFor('review', '仕様: 締め日')] }, /終わっていない待ちが 1件/);
  refused('triggered wait', { waits: [waitFor('review', '仕様: 締め日', 'session:web', { state: 'triggered' })] }, /後続作業が済んでいない待ちが 1件/);
  refused('wait of the terminal', { waits: [waitFor('review', '仕様: 締め日', 'terminal:t1')] }, /終わっていない待ち/);
  refused('awaited work', { waits: [waitFor('work', 'web', 'session:lead')] }, /この作業の完了を待つ登録が 1件/);
  refused('child in the tree', { others: [terminal({ address: 't2', slug: 'api', labels: { 'tree.slug': 'api', 'tree.parent': 'web' } })] }, /子のセッション: api/);
  refused('child in hc', { others: [terminal({ address: 't2', slug: null, parent: 't1', status: null })] }, /子のセッション: t2/);
  refused('grandchild', { others: [terminal({ address: 't2', slug: null, parent: 't1' }), terminal({ address: 't3', slug: null, parent: 't2' })] }, /t2、t3/);
  refused('child seat', { seats: [{ slug: 'api', parent: 'web' }] }, /子のセッション: api/);
  refused('unread result', { seat: { ...SEAT, unread: true, result: 'x' } }, /読んでいない結果/);
  refused('usage limit', { seat: { ...SEAT, limit: { agent: 'claude', address: 't1' } } }, /利用上限/);
  refused('swap in progress', { seat: { ...SEAT, phase: 'closing' } }, /途中の操作/);
  refused('approval of a label', { own: { labels: { 'tree.slug': 'web', 'deploy.request': 'pending' } } }, /配布 の承認待ち/);
  refused('uncommitted', { folder: { ...CLEAN, changes: 2 } }, /コミットしていない変更が 2件/);
  refused('unpushed', { reports: [done()], folder: { ...CLEAN, unpushed: 3, isIncluded: false } }, /push していないコミットが 3件/);
  refused('stash', { folder: { ...CLEAN, stashes: 1 } }, /git stash/);
  refused('left branch', { folder: { ...CLEAN, leftBehind: { count: 2, names: ['topic'] } } }, /push していないコミットが 2件（topic）/);
  refused('processes', { jobs: ['node', 'sleep', 'sleep'].map((name, pid) => ({ pid, start: 1, name })) }, /動いているプロセスが 3件: node、sleep 2個/);
  refused('rebase', { folder: { ...CLEAN, isInterrupted: true } }, /途中の git 操作/);
  refused('open pull request', { facts: fact([pullRequest(), pullRequest('OPEN', { ref: 'acme/shop#8', url: 'https://github.com/acme/shop/pull/8' })]) }, /開いている PR: PR shop#8/);
  assert.match(judged({ folder: { ...CLEAN, changes: 2 }, sharers: ['api'], reports: [done()] }).remaining[0].text, /同じフォルダーを api も使っている/);
});

test('whatever cannot be confirmed is named and never passes', () => {
  const unsure = (name, options, pattern) => refuses(name, options, 'unconfirmed', pattern);
  unsure('settings', { approvals: UNREADABLE }, /承認待ち（hct の設定を確認できない）/);
  unsure('settings of a reported end', { approvals: UNREADABLE, facts: fact([]), reports: [done()] }, /承認待ち（hct の設定を確認できない）/);
  unsure('store', { waits: null }, /待ち情報を取得できない/);
  unsure('hc', { terminals: null }, /hc に接続できない/);
  unsure('records', { unreadable: ['api'] }, /api の記録を読めない/);
  unsure('no record yet', { seat: null }, /セッションの記録がまだない/);
  unsure('result', { seat: { ...SEAT, problem: 'リンク' } }, /報告された結果（読めない）/);
  unsure('no folder yet', { folder: null }, /フォルダーの変更/);
  unsure('missing folder', { folder: { status: 'missing' } }, /フォルダーがない/);
  unsure('no repository', { folder: { status: 'outside' } }, /Git のリポジトリではない/);
  unsure('git failure', { folder: { status: 'failed' } }, /Git の状態を取得できない/);
  unsure('filters', { folder: { ...CLEAN, changes: 1, hasFilters: true } }, /フィルター/);
  unsure('unclaimed stash', { folder: { ...CLEAN, unclaimed: 1 } }, /どのブランチのものか分からない git stash が 1件/);
  unsure('no record of moves', { folder: { ...CLEAN, leftBehind: null } }, /移動の記録を読めない/);
  unsure('unread processes', { jobs: null }, /動いているプロセス（確認できない）/);
  unsure('submodules', { folder: { ...CLEAN, hasSubmodules: true } }, /サブモジュール/);
  unsure('github', { facts: { status: 'unknown' }, reports: [done()] }, /Git か GitHub を確認できない/);
  unsure('looking', { facts: { status: 'pending' }, reports: [done()] }, /確認中/);
  unsure('outdated', { facts: fact([pullRequest('MERGED')], { outdated: true }) }, /PR の状態（PR shop#7）/);
  unsure('closed but not rechecked', { facts: fact([pullRequest('CLOSED')], { failed: true }) }, /PR の状態/);
  unsure('nothing known', { facts: fact([]) }, /PR も完了の報告もない/);
  unsure('github and no report', { facts: { status: 'unknown' } }, /PR を確認できず、完了の報告もない/);
  unsure('unread result', { facts: fact([]), seat: { ...SEAT, unread: true, result: 'x' } }, /作業が終わったか（報告された結果をまだ読んでいない）/);
  unsure('broken result', { facts: fact([]), seat: { ...SEAT, unread: true, problem: 'リンク' } }, /作業が終わったか（報告された結果を読めない）/);
  unsure('reports', { facts: fact([]), reports: null }, /完了の報告を取得できない/);
  unsure('commits after the merge', { folder: { ...CLEAN, isIncluded: false } }, /最後のコミットが、終わった PR に入っていると確認できない/);
  unsure('shared folder', { sharers: ['api'] }, /api も使っていて、どちらの PR か分からない/);
});

test('work after the end of a pull request or a report is not ignored', () => {
  refuses('later than the merge', { own: { status_ms: ENDED + 1 } }, 'unconfirmed', /PR が終わった後に動いていないと確認できない/);
  refuses('no time', { facts: fact([pullRequest('MERGED', { ended: undefined })]) }, 'unconfirmed', /PR が終わった後/);
  const none = { facts: fact([]) };
  refuses('later turn', { ...none, own: { turn: 5 }, reports: [done()] }, 'unconfirmed', /完了を報告した後にも動いている/);
  const elsewhere = { address: 't9', created_ms: CREATED, turn: 9 };
  for (const time of [STOPPED - 10, STOPPED + 10]) {
    refuses('old event', { ...none, reports: [done({ time, session: null })] }, 'unconfirmed', /完了を報告した後に動いていないと確認できない/);
    refuses('earlier terminal', { ...none, reports: [done({ time, session: { ...elsewhere, address: 't1', created_ms: 1 } })] }, 'unconfirmed', /別のセッションのもの/);
    refuses('other terminal', { ...none, reports: [done({ time, session: elsewhere })] }, 'unconfirmed', /別のセッションのもの/);
    refuses('result elsewhere', { ...none, seat: { ...SEAT, reported: { time, session: elsewhere } } }, 'unconfirmed', /結果を報告した後/);
  }
  refuses('before this session', { ...none, reports: [done({ time: CREATED - 1, session: null })] }, 'unconfirmed', /完了の報告もない/);
  refuses('cancelled', { ...none, reports: [done({ outcome: 'cancelled' })] }, 'unconfirmed', /完了の報告もない/);
  refuses('result', { ...none, seat: { ...SEAT, reported: { time: STOPPED - 1, session: null } } }, 'unconfirmed', /結果を報告した後/);
  assert.deepEqual(markOf(terminal({ state: 'working' })).turn, 5);
  assert.deepEqual(markOf(terminal()).turn, 4);
  assert.equal(markOf(undefined), null);
});

test('closing is offered for idle agents only, never for the coordinator or a shell', () => {
  const offered = own => isClosable(nodeOf({ own, seat: null }).node, 't9');
  assert.deepEqual(['idle', 'done', 'working', 'blocked', 'error'].map(state => offered({ state })), [true, true, false, false, false]);
  assert.equal(offered({ slug: null }), true);
  assert.equal(offered({ slug: 'coord' }), false);
  assert.equal(offered({ status: null }), false);
  assert.equal(offered({ slug: null, status: null }), false);
  assert.equal(isClosable(nodeOf({ seat: null }).node, 't1'), false);
});

const boardWith = (options, judgement) => {
  const { board, node } = nodeOf(options);
  node.closing = judgement;
  return board;
};

test('the list and the detail say why a session may be closed, or what is in the way', () => {
  for (const cols of [60, 120]) {
    const board = boardWith({}, judged());
    const entries = buildEntries(board, NOW);
    assert.deepEqual([entries[0].group, entries[0].reason], ['closable', 'PR shop#7 がマージ済み']);
    const rows = visible(validateSpec(boardSpec(board, { rows: 24, cols, now: NOW, tab: 'work', entries }), catalog));
    assert.match(rows, /閉じてよさそう[^]*PR shop#7 がマージ済み/);
    const shown = visible(validateSpec(detailSpec(entries[0], { rows: 24, cols, now: NOW, board, entries }), catalog));
    assert.match(shown, /閉じてよい理由: PR shop#7 がマージ済み(?!。|…)/);
    assert.match(shown, /残っているもの: なし/);
    const small = visible(validateSpec(detailSpec(entries[0], { rows: 15, cols, now: NOW, board, entries }), catalog));
    assert.match(small, /閉じてよい理由: PR shop#7 がマージ済み(?!。|…)/);
    assert.doesNotMatch(small, /残っているもの…/);
    assert.ok(actionsFor(entries[0]).some(({ value }) => value === 'x:close'));
  }
  const board = boardWith({ facts: fact([]) }, judged({ facts: fact([]), folder: { ...CLEAN, changes: 2 } }));
  const entries = buildEntries(board, NOW);
  assert.equal(entries[0].group, 'stopped');
  const shown = visible(validateSpec(detailSpec(entries[0], { rows: 40, cols: 120, now: NOW, board, entries }), catalog));
  assert.match(shown, /閉じる前に残っているもの: コミットしていない変更が 2件/);
  assert.match(shown, /閉じる前に確認できないもの: 作業が終わったか/);
  const child = { others: [terminal({ address: 't2', slug: 'api', state: 'working', labels: { 'tree.slug': 'api', 'tree.parent': 'web' } })] };
  const waiting = boardWith(child, judged(child));
  const parent = buildEntries(waiting, NOW).find(({ address }) => address === 't1');
  const size = { rows: 40, cols: 120, now: NOW };
  assert.equal(parent.group, 'waiting');
  assert.match(visible(detailSpec(parent, { ...size, board: waiting, entries: buildEntries(waiting, NOW) })), /閉じる前に残っているもの: 子のセッション: api/);
  assert.doesNotMatch(visible(boardSpec(waiting, { ...size, tab: 'work', entries: buildEntries(waiting, NOW), cursors: { work: parent.key } })), /閉じる前に/);
  const hidden = hideUnmanaged(boardWith({ own: { slug: null }, seat: null }, judged({ own: { slug: null }, seat: null })));
  assert.equal(hidden.outside.closable, 1);
});

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
}).trim();
function repository(name) {
  const [remote, cwd] = [path.join(work, `${name}.git`), path.join(work, name)];
  execFileSync('git', ['init', '-q', '--bare', remote]);
  execFileSync('git', ['init', '-q', '-b', 'main', cwd]);
  git(cwd, 'remote', 'add', 'origin', remote);
  const commit = file => {
    fs.writeFileSync(path.join(cwd, file), file);
    git(cwd, 'add', file);
    git(cwd, 'commit', '-q', '-m', file);
    return git(cwd, 'rev-parse', 'HEAD');
  };
  commit('first');
  git(cwd, 'push', '-q', 'origin', 'main');
  return { cwd, commit };
}

test('the folder tells what is not committed, pushed or restored', async () => {
  const { cwd, commit } = repository('shop');
  const { changes, unpushed, stashes, isInterrupted, status, branch } = await inspectWork(cwd);
  assert.deepEqual({ changes, unpushed, stashes, isInterrupted, status, branch }, { changes: 0, unpushed: 0, stashes: 0, isInterrupted: false, status: 'known', branch: 'main' });
  git(cwd, 'switch', '-q', '-c', 'feature/a');
  const head = commit('second');
  assert.equal((await inspectWork(cwd)).unpushed, 1);
  const merged = await inspectWork(cwd, [head]);
  assert.deepEqual([merged.unpushed, merged.isIncluded], [0, true]);
  commit('third');
  const later = await inspectWork(cwd, [head]);
  assert.deepEqual([later.unpushed, later.isIncluded], [2, false]);
  fs.writeFileSync(path.join(cwd, 'first'), 'edited');
  fs.writeFileSync(path.join(cwd, 'new'), 'x');
  assert.equal((await inspectWork(cwd)).changes, 2);
  git(cwd, 'stash', '-q');
  assert.equal((await inspectWork(cwd)).stashes, 1);
  git(cwd, 'switch', '-q', 'main');
  assert.equal((await inspectWork(cwd)).stashes, 0);
  const detached = path.join(work, 'detached');
  git(cwd, 'worktree', 'add', '-q', '--detach', detached, 'main');
  assert.deepEqual([(await inspectWork(detached)).branch, (await inspectWork(detached)).unpushed], [null, 0]);
  fs.writeFileSync(path.join(cwd, '.git', 'MERGE_HEAD'), `${head}\n`);
  assert.equal((await inspectWork(cwd)).isInterrupted, true);
});

test('a folder that cannot be read is never taken as clean, and its programs do not run', async () => {
  const { cwd } = repository('hostile');
  assert.equal((await inspectWork(path.join(work, 'absent'))).status, 'missing');
  assert.equal((await inspectWork(null)).status, 'missing');
  const outside = fs.mkdtempSync(path.join(work, 'plain-'));
  assert.equal((await inspectWork(outside)).status, 'outside');
  const [ran, program] = [path.join(work, 'ran'), path.join(work, 'program')];
  fs.writeFileSync(program, `#!/bin/sh\ntouch ${ran}\n`, { mode: 0o755 });
  git(cwd, 'config', 'core.fsmonitor', program);
  git(cwd, 'config', 'filter.x.clean', program);
  fs.writeFileSync(path.join(cwd, '.gitattributes'), '* filter=x\n');
  fs.writeFileSync(path.join(cwd, 'first'), 'other');
  const index = fs.readFileSync(path.join(cwd, '.git', 'index'));
  const found = await inspectWork(cwd);
  assert.deepEqual([found.status, found.hasFilters, fs.existsSync(ran)], ['known', true, false]);
  assert.deepEqual(fs.readFileSync(path.join(cwd, '.git', 'index')), index);
  assert.equal((await inspectWork(cwd, [], { timeout: 1 })).status, 'failed');
  fs.writeFileSync(path.join(cwd, '.git', 'HEAD'), 'broken');
  assert.notEqual((await inspectWork(cwd)).status, 'known');
});

test('changes that git put aside, or that only an earlier branch or a nested repository has, are noticed', async () => {
  const { cwd, commit } = repository('aside');
  const other = path.join(work, 'aside-other');
  git(work, 'clone', '-q', path.join(work, 'aside.git'), other);
  git(other, 'switch', '-q', '-C', 'main', 'origin/main');
  fs.writeFileSync(path.join(other, 'first'), 'theirs');
  git(other, 'commit', '-qam', 'theirs');
  git(other, 'push', '-q', 'origin', 'main');
  fs.writeFileSync(path.join(cwd, 'first'), 'ours');
  git(cwd, 'pull', '-q', '--rebase', '--autostash', 'origin', 'main');
  git(cwd, 'reset', '-q', '--hard');
  assert.equal(git(cwd, 'stash', 'list', '--format=%gs'), 'autostash');
  const put = await inspectWork(cwd);
  assert.deepEqual([put.changes, put.stashes, put.unclaimed], [0, 0, 1]);
  git(cwd, 'stash', 'drop', '-q');

  git(cwd, 'switch', '-q', '-c', 'old');
  fs.writeFileSync(path.join(cwd, 'first'), 'again');
  git(cwd, 'stash', '-q');
  git(cwd, 'switch', '-q', 'main');
  assert.deepEqual([(await inspectWork(cwd)).stashes, (await inspectWork(cwd)).unclaimed], [0, 0]);
  git(cwd, 'branch', '-q', '-m', 'old', 'new');
  assert.deepEqual([(await inspectWork(cwd)).stashes, (await inspectWork(cwd)).unclaimed], [0, 1]);
  git(cwd, 'stash', 'drop', '-q');

  const left = async (...given) => (await inspectWork(cwd, ...given)).leftBehind;
  assert.deepEqual(await left(), { count: 0, names: [] });
  git(cwd, 'switch', '-q', '-c', 'topic');
  const head = commit('topic');
  assert.deepEqual(await left(), { count: 0, names: [] });
  git(cwd, 'switch', '-q', 'main');
  assert.deepEqual(await left(), { count: 1, names: ['topic'] });
  assert.deepEqual(await left([head]), { count: 0, names: [] });
  assert.deepEqual(await left([], { since: Date.now() + 60_000 }), { count: 0, names: [] });
  git(cwd, 'branch', '-q', '-m', 'topic', 'renamed');
  assert.deepEqual(await left(), { count: 1, names: [head.slice(0, 10)] });
  git(cwd, 'push', '-q', 'origin', 'renamed');
  assert.deepEqual(await left(), { count: 0, names: [] });
  git(cwd, 'switch', '-q', '--detach');
  const lost = commit('detached');
  git(cwd, 'switch', '-q', 'main');
  assert.deepEqual(await left(), { count: 1, names: [lost.slice(0, 10)] });
  git(cwd, 'switch', '-q', '-c', 'squashed');
  commit('squashed');
  git(cwd, 'switch', '-q', 'main');
  git(cwd, 'branch', '-q', '-D', 'squashed');
  assert.deepEqual(await left(), { count: 1, names: [lost.slice(0, 10)] });
  fs.rmSync(path.join(cwd, '.git', 'logs', 'HEAD'));
  assert.equal(await left(), null);

  const nested = path.join(cwd, 'nested');
  git(work, 'init', '-q', '-b', 'main', nested);
  fs.writeFileSync(path.join(nested, 'inner'), 'a');
  git(nested, 'add', 'inner');
  git(nested, 'commit', '-qm', 'inner');
  git(cwd, 'add', 'nested');
  git(cwd, 'commit', '-qm', 'nested');
  fs.writeFileSync(path.join(nested, 'inner'), 'b');
  fs.mkdirSync(path.join(cwd, 'sub'));
  for (const place of [cwd, path.join(cwd, 'sub')]) assert.equal((await inspectWork(place)).hasSubmodules, true);
});

test('the list, the tree and the commands agree on what was reported and what may be closed', () => {
  assert.deepEqual([jobsOf(undefined, 'claude'), jobsOf(2 ** 30, 'claude')], [null, null]);
  const drawn = (options, { reports = [done()], errors, folder = CLEAN } = {}) => {
    const { board, terminals } = nodeOf(options);
    const facts = known({ waits: [], reports, terminals, seats: { open: [], unreadable: [] }, errors });
    judgeAll(board, facts, { self: null, read: () => ({ folder, jobs: [], sharers: [] }) });
    return board;
  };
  const none = { facts: fact([]) };
  const ended = drawn(none);
  assert.match(treeRows(ended.roots, { cols: 120 })[0].label, /閉じてよさそう/);
  assert.doesNotMatch(visible(boardSpec(ended, { rows: 24, cols: 120, now: NOW, tab: 'tree' })), /次の予定が未登録|再開できる {2}/);
  const listed = settleClosable(ended);
  assert.deepEqual([listed.items[0].label, listed.summary.stopped, listed.summary.closable], ['閉じてよさそう', 0, 1]);
  assert.match(headline(listed, NOW), /停止 0 .*閉じてよさそう 1/);
  assert.match(listed.items[0].text, /^完了を報告済み（hct done）/);
  assert.deepEqual(serializeNode(listed.roots[0]).closing, { candidate: true, auto_closable: true, reported: true, basis: '完了を報告済み（hct done）', notices: [] });
  const merged = settleClosable(drawn({}, { reports: [] }));
  assert.deepEqual([merged.items[0].label, merged.summary.resumable], ['閉じてよさそう', 0]);

  const left = drawn(none, { folder: { ...CLEAN, changes: 1 } });
  assert.deepEqual([left.roots[0].reason, left.items[0].label], ['完了を報告済み', '完了を報告済み']);
  assert.match(settleClosable(left).items[0].text, /残っているもの: コミットしていない変更が 1件/);
  assert.match(buildEntries(left, NOW)[0].reason, /^完了を報告済み: /);
  assert.equal(drawn(none, { reports: [] }).roots[0].reason, '次の予定が未登録');

  const offline = drawn(none, { errors: { hc: 'disconnected' } });
  assert.equal(offline.roots[0].closing.isCandidate, false);
  assert.match(said(offline.roots[0].closing), /hc に接続できない/);
});

test('the folder is read again when it is old, and is not used for another state', async () => {
  let [clock, count] = [0, 0];
  const inspector = createInspector({ now: () => clock, findJobs: () => ['sleep'], inspect: async () => { count += 1; return CLEAN; } });
  const { node, terminals } = nodeOf();
  const places = new Map([['t1', work]]);
  const refresh = () => inspector.refresh([node], terminals, places);
  assert.equal(inspector.read(node, work).folder, undefined);
  await refresh();
  await refresh();
  assert.deepEqual([count, inspector.read(node, work).folder, inspector.read(node, work).jobs], [1, CLEAN, ['sleep']]);
  assert.equal(inspector.read({ ...node, stopped: node.stopped + 1 }, work).folder, undefined);
  assert.equal(inspector.read(node, '/elsewhere').folder, undefined);
  clock = 61_000;
  assert.equal(inspector.isDue(node, work), true);
  await refresh();
  assert.equal(count, 2);
  const broken = createInspector({ now: () => clock, inspect: async () => { throw new Error('x'); } });
  await broken.refresh([node], terminals, places);
  assert.deepEqual([broken.read(node, work).folder.status, broken.isDue(node, work)], ['failed', false]);
  clock += 181_000;
  assert.equal(inspector.read(node, work).folder, undefined);
});

const identity = { core: 'c', address: 't1', created_ms: CREATED, slug: 'web', isSeat: false, agent: 'claude', app: 'claude', session: 's', pid: 9, cwd: '/w', state: 'idle', turn: 4, changed: STOPPED };
const plan = (rest = {}) => ({ name: 'web', title: '購入画面', identity, closing: judged(), resume: { command: 'cd /w && claude --resume s', reason: '' }, ...rest });
const live = (state = 'idle') => () => ({ terminals: [terminal({ state })] });

test('any difference from what was confirmed is noticed and named', () => {
  assert.deepEqual(compareIdentity(identity, { ...identity }), []);
  const cases = [
    [{ core: 'd' }, /別のもの/], [{ created_ms: 1 }, /別のもの/], [{ address: 't2' }, /別のもの/], [{ pid: 10 }, /入れ替わった/], [{ agent: 'codex' }, /入れ替わった/],
    [{ session: 'z' }, /会話が変わった/], [{ session: null }, /会話が変わった/], [{ state: 'working' }, /作業中/], [{ state: 'blocked' }, /回答待ち/], [{ turn: 5 }, /動いた/],
    [{ changed: 1 }, /動いた/], [{ cwd: '/z' }, /フォルダー/], [{ slug: 'api' }, /名前/], [{ isSeat: true }, /入れ替わった/],
  ];
  for (const [change, pattern] of cases) assert.match(compareIdentity(identity, { ...identity, ...change }).join('、'), pattern);
  const [before, dirty] = [judged(), judged({ folder: { ...CLEAN, changes: 1 } })];
  assert.deepEqual(compareItems(before, judged()), []);
  assert.match(compareItems(before, dirty).join(), /新しく分かったこと: コミットしていない変更/);
  assert.match(compareItems(dirty, before).join(), /なくなったもの/);
  const labels = ['a', 'b'].map(id => ({ id, label: `${id}.request`, value: 'pending', name: '出荷', action: 'する' }));
  const asking = (order, ...ids) => judged({ approvals: { labels: order, problem: '' }, own: { labels: { 'tree.slug': 'web', ...Object.fromEntries(ids.map(id => [`${id}.request`, 'pending'])) } } });
  assert.match(compareItems(asking(labels, 'a'), asking(labels, 'b')).join(), /新しく分かったこと: 出荷 の承認待ち.*なくなったもの: 出荷 の承認待ち/);
  assert.match(compareItems(asking(labels, 'a'), asking(labels, 'a', 'b')).join(), /新しく分かったこと: 出荷 の承認待ち$/);
  assert.deepEqual(compareItems(asking(labels, 'a', 'b'), asking(labels.toReversed(), 'a', 'b')), []);
});

test('the confirmation names what ends, what remains, the draft and how to resume, in every size', () => {
  const left = judged({ facts: fact([]), folder: { ...CLEAN, changes: 2 } });
  for (const size of [{ rows: 15, cols: 60 }, { rows: 24, cols: 80 }, { rows: 45, cols: 120 }]) {
    const { lines } = createPrompt(endingPrompt(plan({ closing: left }), live())).frame(size);
    assert.ok(lines.length <= size.rows && lines.every(line => width(line.replaceAll(/\u001b\[\d*m/g, '')) < size.cols), JSON.stringify(size));
    const shown = lines.join('');
    for (const part of [/web（t1）/, /残っているもの 1件、確認できないもの 1件/, /書きかけの文章/, /y: 閉じる {2}Esc: やめる/]) assert.match(shown, part);
  }
  const { lines } = createPrompt(endingPrompt(plan({ closing: left }), live())).frame({ rows: 45, cols: 120 });
  for (const part of [/コミットしていない変更が 2件/, /終了するもの: エージェント（claude）と、そのターミナル t1/, /cd \/w && claude --resume s/]) assert.match(lines.join('\n'), part);
  const missing = path.join(work, 'gone');
  const session = '11111111-2222-4333-8444-555555555555';
  fs.mkdirSync(path.join(work, 'config', 'projects', 'p'), { recursive: true });
  fs.writeFileSync(path.join(work, 'config', 'projects', 'p', `${session}.jsonl`), '{}\n');
  const configured = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = path.join(work, 'config');
  const [here, there] = [work, missing].map(cwd => howToResume({ app: 'claude', agent: 'claude', session, cwd }));
  if (configured === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = configured;
  assert.equal(here.caution, '');
  assert.match(there.caution, /gone がない。作り直してから実行する/);
  assert.match(there.command, new RegExp(session));
  for (const size of [{ rows: 15, cols: 60 }, { rows: 45, cols: 120 }]) {
    assert.match(createPrompt(endingPrompt(plan({ resume: there }), live())).frame(size).lines.join('').replaceAll(/\u001b\[\d*m|\s/g, ''), /作り直してから実行する/);
  }
  assert.match(JSON.stringify(describeEnding(plan({ resume: there }), { state: 'ended' })), /作り直してから実行する/);
  assert.match(endingText(plan({ jobs: ['node', 'sleep'].map((name, pid) => ({ pid, start: 1, name })) })), /このセッションが動かしているプロセス（node、sleep）/);
  const lost = createPrompt(endingPrompt(plan({ resume: { command: null, reason: '会話の ID を読み取れない' } }), live())).frame({ rows: 15, cols: 60 });
  assert.match(lost.lines.join(''), /再開のコマンドを案内できない/);
  assert.match(createPrompt(endingPrompt(plan(), live('working'))).frame({ rows: 24, cols: 80 }).lines.join(''), /作業中になったため、閉じられない/);
});

test('only a single y on its own confirms the end of a session', () => {
  let clock = 0;
  const prompt = createPrompt({ ...endingPrompt(plan(), live()), now: () => clock });
  const shown = () => prompt.frame({ rows: 45, cols: 120 }).lines.join('\n');
  const press = (after, ...event) => {
    clock += after;
    return [prompt.press(...event), prompt.settle()];
  };
  for (let count = 0; count < 200; count += 1) assert.deepEqual(press(40, 'enter'), ['', '']);
  for (let count = 0; count < 5; count += 1) assert.deepEqual(press(900, 'enter'), ['', '']);
  assert.match(shown(), /y を 1回だけ押す。Enter や貼り付けでは閉じない/);
  assert.deepEqual(press(699, 'text', 'y'), ['', '']);
  for (const event of [['text', 'yy'], ['text', 'yes'], ['text', 'n'], ['text', 'Y'], ['text', 'y', true], ['newline'], ['up'], ['down']]) assert.deepEqual(press(900, ...event), ['', ''], event.join());
  for (const next of [['text', 'y'], ['enter'], ['down'], ['text', 'es']]) {
    assert.deepEqual(press(900, 'text', 'y'), ['settle', 'submit']);
    assert.deepEqual(press(1, ...next), ['', ''], next.join());
  }
  assert.deepEqual(press(900, 'text', 'y'), ['settle', 'submit']);
  assert.match(shown(), /y を受け付けた/);
  assert.equal(prompt.press('escape'), 'cancel');
});

function openEnding() {
  const stdin = Object.assign(new EventEmitter(), { setEncoding() {}, setRawMode() {}, resume() {}, pause() {} });
  let [count, drawn] = [0, ''];
  const { done: closed } = openPrompt(endingPrompt(plan(), live()), async () => { count += 1; return 'sent'; }, { stdin, stdout: { rows: 24, columns: 80, write(text) { drawn = text; } } });
  return { type: data => stdin.emit('data', data), sent: () => count, drawn: () => drawn, closed };
}
const pause = time => new Promise(resolve => { setTimeout(resolve, time); });

test('a y typed into the confirmation is sent only after nothing follows it', async () => {
  const [single, pasted, burst, held, left] = Array.from({ length: 5 }, openEnding);
  const all = [single, pasted, burst, held, left];
  await pause(800);
  single.type('y');
  pasted.type('\u001b[200~y\u001b[201~');
  burst.type('y');
  burst.type('es\r');
  held.type('y');
  left.type('y');
  assert.equal(single.sent(), 0);
  await pause(300);
  held.type('y');
  left.type('\u001b');
  await pause(900);
  assert.deepEqual(all.map(({ sent }) => sent()), [1, 0, 0, 0, 0]);
  assert.equal((await single.closed).result, 'sent');
  assert.equal((await left.closed).result, null);
  for (const prompt of [pasted, burst, held]) prompt.type('\u0003');
  await Promise.all([pasted, burst, held].map(({ closed }) => closed));
});

function clockFor(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  return async time => {
    for (let passed = 0; passed < time; passed += 1) {
      t.mock.timers.tick(1);
      await new Promise(resolve => { setImmediate(resolve); });
    }
  };
}

test('anything that reaches the confirmation after a y, even unfinished or unknown, stops it', async t => {
  const tick = clockFor(t);
  const cases = {
    'escape at the last moment': [['y', 699], ['\u001b', 0]],
    'an unfinished paste': [['y', 200], ['\u001b[200~', 800], ['x\u001b[201~', 0]],
    'an unknown key': [['y', 100], ['\u001b[15~', 0]],
    'a control character': [['y', 100], ['\u0018', 0]],
    'half a sequence': [['y', 699], ['\u001b[', 0]],
    'a control character in front': [['\u0018y', 0]],
    'escape in the same read': [['y\u001b', 0]],
    'a paste that stalls': [['\u001b[200~', 1_900], ['y', 0]],
    'a paste that stalls for long': [['\u001b[200~first', 2_600], ['y', 900], ['y', 0]],
  };
  const sentAfter = async steps => {
    const prompt = openEnding();
    await tick(800);
    for (const [data, wait] of steps) {
      prompt.type(data);
      await tick(wait);
    }
    await tick(1_000);
    const sent = prompt.sent();
    if (sent === 0) prompt.type('\u0003');
    await prompt.closed;
    return sent;
  };
  const results = {};
  for (const [name, steps] of Object.entries(cases)) results[name] = await sentAfter(steps);
  assert.deepEqual(results, Object.fromEntries(Object.keys(cases).map(name => [name, 0])));
  assert.equal(await sentAfter([['y', 0]]), 1);
  assert.equal(await sentAfter([['y', 701], ['\u001b', 0]]), 1);
});

test('a y is accepted again after other keys, and after a stalled paste has ended', async t => {
  const tick = clockFor(t);
  const [later, resumed] = [openEnding(), openEnding()];
  resumed.type('\u001b[200~first');
  await tick(1_300);
  assert.match(resumed.drawn(), /貼り付けの終わりが届いていない/);
  resumed.type('\u001b[201~');
  later.type('y');
  await tick(100);
  later.type('\u001b[15~');
  assert.doesNotMatch(later.drawn(), /y を受け付けた/);
  await tick(800);
  for (const prompt of [later, resumed]) prompt.type('y');
  await tick(900);
  assert.deepEqual([later.sent(), resumed.sent()], [1, 1]);
  await Promise.all([later.closed, resumed.closed]);
});

test('a seat is recognised by its launch, and an unclear one is never taken for an ordinary session', () => {
  const seat = { kind: 'seat', phase: 'running', launch: 'mark', terminal: null };
  const own = terminal({ labels: { 'tree.slug': 'web', 'seat.launch': 'mark' } });
  const all = { core: 'c', terminals: [own] };
  const place = { core: 'c', address: 't1', created_ms: CREATED };
  assert.deepEqual(seatIn(seat, all, own).terminal, place);
  assert.deepEqual(seatIn({ ...seat, launch: 'old', terminal: place }, all, own).terminal, place);
  assert.equal(seatIn(null, all, terminal()), null);
  assert.equal(seatIn({ kind: 'adopted', phase: 'running', terminal: place }, all, terminal()), null);
  assert.equal(seatIn({ ...seat, phase: 'closed' }, all, terminal()), null);
  for (const stored of [null, { ...seat, launch: 'other' }, { ...seat, phase: 'closed' }, { kind: 'adopted', phase: 'running', terminal: place }]) {
    assert.throws(() => seatIn(stored, all, own), /席かどうかを確かめられない/);
  }
  assert.throws(() => seatIn({ ...seat, terminal: { ...place, address: 't8' } }, { core: 'c', terminals: [terminal()] }, terminal()), /席かどうかを確かめられない/);
});

test('everything that would end with a session is found, and nothing else', () => {
  const child = (address, parent, rest = {}) => terminal({ address, slug: null, parent, die_with_parent: true, ...rest });
  const terminals = [
    terminal(), child('t2', 't1'), child('t3', 't2'), child('t4', 't1', { die_with_parent: false }), child('t5', 't4'), child('t6', 't1'), child('t7', 't9'),
  ];
  assert.deepEqual(dependents({ terminals: terminals.map(found => ({ ...found, state: found.address === 't6' ? 'finished' : 'live' })) }, 't1').map(({ address }) => address), ['t2', 't3']);
});

test('a process replaced by another of the same name is noticed', () => {
  const jobs = (...pids) => pids.map(pid => ({ pid, start: pid * 10, name: 'sleep' }));
  assert.deepEqual(compareItems(judged({ jobs: jobs(5, 6) }), judged({ jobs: jobs(5, 7) })), []);
  assert.deepEqual(compareJobs(jobs(5, 6), jobs(6, 5)), []);
  assert.match(compareJobs(jobs(5, 6), jobs(5, 7)).join(), /入れ替わった/);
  assert.match(compareJobs(jobs(5), [{ pid: 5, start: 51, name: 'sleep' }]).join(), /入れ替わった/);
  assert.doesNotMatch(said(judged({ jobs: jobs(4321) })), /4321/);
  for (const before of [[], jobs(5)]) assert.match(compareJobs(before, null).join(), /プロセスを確認できない/);
  assert.deepEqual(compareJobs(null, null), []);
});

test('only the agent and what launched it are left out of the programs', () => {
  const run = processes => {
    const found = processes.map(([pid, parent, executable, ...argv]) => ({ pid, parent, start: pid, executable, argv }));
    const by = name => pid => found.find(process => process.pid === pid)[name];
    return launchChain(found, { argumentsOf: by('argv'), executableOf: by('executable') }).map(({ pid }) => pid);
  };
  const launcher = [2, 1, '/bin/node', 'node', '/lib/codex.js', 'resume', 'x'];
  assert.deepEqual(run([[3, 2, '/lib/codex', '/lib/codex', 'resume', 'x'], launcher]), [2, 3]);
  assert.deepEqual(run([[2, 1, '/bin/bash', 'bash', '/bin/codex', '-c', 'a'], [3, 2, '/bin/node', 'node', '/lib/codex.js', '-c', 'a'], [4, 3, '/lib/codex', 'codex', '-c', 'a']]), [2, 3, 4]);
  assert.deepEqual(run([launcher, [3, 2, '/lib/codex', 'codex', 'exec', 'y']]), [2]);
  assert.deepEqual(run([launcher, [3, 2, '/lib/codex', 'codex', 'resume', 'x'], [4, 2, '/lib/codex', 'codex', 'resume', 'x']]), [2]);
  assert.deepEqual(run([launcher, [3, 2, '/lib/codex', 'codex', 'resume', 'x'], [4, 3, '/lib/codex', 'codex', 'resume', 'x']]), [2, 3]);
  assert.deepEqual(run([launcher, [3, 2, '', 'codex', 'resume', 'x']]), [2]);
  assert.deepEqual(run([[2, 1, '/bin/claude', 'claude'], [3, 2, '/bin/claude', 'claude'], [4, 1, '/bin/claude', 'claude']]), [2]);
});

test('every process of a slice is listed, and an unreadable slice is never empty', () => {
  const group = path.join(work, 'slice');
  fs.mkdirSync(path.join(group, 'a.scope', 'inner'), { recursive: true });
  fs.mkdirSync(path.join(group, 'gone.scope'));
  fs.writeFileSync(path.join(group, 'cgroup.procs'), '');
  fs.writeFileSync(path.join(group, 'a.scope', 'cgroup.procs'), '11\n12\n');
  fs.writeFileSync(path.join(group, 'a.scope', 'inner', 'cgroup.procs'), '13\n');
  assert.deepEqual(membersOf('slice', work), [11, 12, 13]);
  assert.throws(() => membersOf('absent', work));
  fs.mkdirSync(path.join(group, 'b.scope', 'cgroup.procs'), { recursive: true });
  assert.throws(() => membersOf('slice', work));
});

test('GitHub being unavailable changes nothing that was reported, but a new state still does', () => {
  const reports = [done()];
  for (const state of ['OPEN', 'CLOSED', 'MERGED']) {
    const shown = fact([pullRequest(state)]);
    const before = judged({ facts: shown, reports });
    const after = current => compareItems(before, judged({ facts: withoutAsking(shown, current), reports })).join();
    assert.equal(before.isCandidate, true);
    assert.equal(after({ ...shown, stale: true, failed: true }), '', state);
    assert.match(after({ status: 'unknown', issue: null, teams: new Set() }), /PR の状態/);
  }
  const reopened = withoutAsking(fact([pullRequest('CLOSED')]), fact([pullRequest('OPEN')], { failed: true }));
  assert.deepEqual([reopened.prs[0].state, reopened.failed], ['OPEN', false]);
  const unsure = fact([pullRequest('CLOSED')], { failed: true });
  assert.equal(withoutAsking(unsure, unsure).failed, true);
});

test('only waits meant for this session keep it open', () => {
  const place = { core: 'c', terminal: 't1', created_ms: CREATED };
  const at = (wait, destination) => ({ ...wait, ext: { ...wait.ext, destination } });
  const blocks = (wait, seat = SEAT) => judged({ waits: [wait], seat }).remaining.length > 0;
  const old = { ...place, created_ms: 1 };
  const question = waitFor('question', '色は何にする？');
  assert.equal(blocks(at(question, place)), true);
  assert.equal(blocks(at(question, old)), false);
  for (const owner of [question.owner, undefined]) {
    const lost = { ...question, owner };
    assert.equal(blocks(lost), false);
    assert.equal(nodeOf({ waits: [lost] }).node.waits.length, 0);
  }
  assert.equal(blocks({ ...at(question, place), owner: 'someone' }), false);
  assert.equal(blocks({ ...waitFor('review', '仕様: 締め日'), owner: 'someone' }), false);
  assert.equal(blocks(at(waitFor('review', '仕様: 締め日', 'terminal:t1'), place)), true);
  const previous = { ...SEAT, previous: [{ core: 'c', address: 't1', created_ms: 1 }] };
  assert.equal(blocks(at(question, old), previous), true);
  assert.equal(blocks(at({ ...question, then: { ...question.then, target: 'terminal:t1' } }, old), previous), false);
});

const issueLink = workspace => (workspace ? `https://linear.app/${workspace}/issue/TSK-9` : 'TSK-9');
const linked = (workspace, rest = {}) => terminal({ labels: { 'tree.slug': 'web', 'link.issue': issueLink(workspace) }, ...rest });
const forIssue = ref => waitFor('work', ref.replace('issue:', ''), 'session:lead');

test('a wait for a linked issue keeps the session open, in its own workspace only', () => {
  const blocks = (own, ref) => said(judged({ own, reports: [done()], waits: [forIssue(ref)] }));
  assert.match(blocks(linked('acme'), 'issue:TSK-9'), /Issue TSK-9 の完了を待つ登録が 1件（伝えるなら hct done TSK-9）/);
  assert.match(blocks(linked('acme'), 'issue:acme/TSK-9'), /Issue acme\/TSK-9 の完了を待つ/);
  assert.equal(blocks(linked('acme'), 'issue:other/TSK-9'), '');
  assert.equal(blocks(linked('acme'), 'issue:TSK-8'), '');
  const children = [terminal({ address: 't0', slug: 'lead', labels: { 'tree.slug': 'lead', 'link.issue': issueLink('acme') } })];
  assert.equal(blocks({ labels: { 'tree.slug': 'web', 'tree.parent': 'lead' }, others: children }, 'issue:TSK-9'), '');
});

test('a report about an issue counts only in the workspace of that issue', () => {
  const none = { facts: fact([]) };
  const report = (ref, rest) => done({ ref, ...rest });
  const own = linked('acme');
  const elsewhere = [terminal({ address: 't2', slug: 'api', labels: { 'tree.slug': 'api', 'link.issue': issueLink('other') } })];
  const reason = options => { const found = judged({ ...none, ...options }); return found.isCandidate ? found.reason : said(found); };
  assert.match(reason({ own, reports: [report('issue:TSK-9')] }), /^完了を報告済み/);
  assert.match(reason({ own, reports: [report('issue:acme/TSK-9')], others: elsewhere }), /^完了を報告済み/);
  assert.match(reason({ own, reports: [report('issue:other/TSK-9')] }), /PR も完了の報告もない/);
  assert.match(reason({ own, reports: [report('issue:TSK-9')], others: elsewhere }), /どの Linear ワークスペースの Issue のものか分からない/);
  assert.match(reason({ own, reports: [report('issue:TSK-9', { time: STOPPED - 5 }), report('issue:acme/TSK-9')], others: elsewhere }), /どの Linear ワークスペース/);
  assert.match(reason({ own: linked(null), reports: [report('issue:TSK-9')], others: elsewhere }), /^完了を報告済み/);
  const third = terminal({ address: 't3', slug: 'ui', labels: { 'tree.slug': 'ui', 'link.issue': issueLink('third') } });
  assert.match(reason({ own: linked(null), reports: [report('issue:TSK-9')], others: [...elsewhere, third] }), /どの Linear ワークスペース/);
});

test('a folder name with control characters is shown safely and still works when pasted', () => {
  const folder = path.join(work, "a\u001b]0;x\u0007 'b\\n\u202e\n\u0085");
  fs.mkdirSync(folder);
  const command = resumeCommand({ agent: 'claude', session: '11111111-2222-4333-8444-555555555555', cwd: folder });
  const [change] = command.split(' && ');
  assert.equal(execFileSync('bash', ['-c', `${change} && printf %s "$PWD"`], { encoding: 'utf8' }), folder);
  const unsafe = /[\p{Cc}\p{Cf}]/u;
  assert.doesNotMatch(command, unsafe);
  const risky = plan({ resume: { command, reason: '' } });
  assert.ok(endingText(risky).includes(command));
  assert.doesNotMatch(endingText(risky).replaceAll('\n', ''), unsafe);
  for (const state of ['ended', 'gone', 'unknown']) assert.ok(describeEnding(risky, { state }).lines.some(([, value]) => value === command));
  for (const line of createPrompt(endingPrompt(risky, live())).frame({ rows: 45, cols: 120 }).lines) assert.doesNotMatch(line.replaceAll(/\u001b\[\d*m/g, ''), unsafe);
});

test('a branch name cannot alter what is shown before a session ends', async () => {
  const { cwd, commit } = repository('disguised');
  git(cwd, 'switch', '-q', '-c', 'x\u009b31m\u202etopic');
  commit('hidden');
  git(cwd, 'switch', '-q', 'main');
  const folder = await inspectWork(cwd);
  assert.equal(folder.leftBehind.count, 1);
  const closing = judged({ folder, reports: [done()], facts: fact([]) });
  const board = boardWith({ facts: fact([]) }, closing);
  const [entry] = buildEntries(board, NOW);
  const texts = [
    said(closing), endingText(plan({ closing })), ...compareItems(judged(), closing), entry.reason, settleClosable(board).items[0].text,
    ...createPrompt(endingPrompt(plan({ closing }), live())).frame({ rows: 45, cols: 120 }).lines,
  ];
  assert.match(texts[0], /topic/);
  for (const text of texts) assert.doesNotMatch(text.replaceAll(/\u001b\[\d*m|\n/g, ''), /[\p{Cc}\p{Cf}]/u);
});

test('a session is asked to end once, and an unclear answer stays unclear', async () => {
  const run = async (answer, looks) => {
    const calls = [];
    const found = await killOnce(identity, {
      request: async (method, params) => { calls.push([method, params]); return answer(); },
      read: async () => looks(),
      wait: async () => {},
    });
    assert.deepEqual(calls, [['terminal.kill', { terminal: 't1' }]]);
    return found.state;
  };
  const fail = fields => () => { throw Object.assign(new Error('x'), fields); };
  const still = () => ({ terminal: terminal() });
  assert.equal(await run(() => ({ ...terminal(), state: 'finished' }), still), 'ended');
  assert.equal(await run(fail({ transport: 'timeout' }), still), 'unknown');
  assert.equal(await run(fail({ transport: 'disconnected' }), fail({ transport: 'not_started' })), 'unknown');
  assert.equal(await run(fail({ transport: 'timeout' }), fail({ kind: 'not_found' })), 'ended');
  assert.equal(await run(fail({ transport: 'not_started' }), still), 'refused');
  assert.equal(await run(() => terminal(), still), 'unknown');
  const texts = Object.fromEntries([['ended'], ['unknown', '時間切れ'], ['refused', '理由'], ['changed', '', ['会話が変わった']], ['gone']]
    .map(([state, reason, changes]) => [state, JSON.stringify(validateSpec(resultSpec(describeEnding(plan(), { state, reason, changes })), catalog))]));
  assert.match(texts.ended, /を閉じた.*claude --resume s/);
  assert.match(texts.unknown, /終了したか確認できない.*自動ではやり直さない.*claude --resume s/);
  assert.match(texts.changed, /閉じていない.*会話が変わった/);
  assert.match(texts.refused, /閉じていない/);
  assert.match(texts.gone, /すでに終了している.*claude --resume s/);
  assert.doesNotMatch(texts.gone, /hc attach|開き直して/);
});

test('the way to resume is kept in a private file', () => {
  const before = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = path.join(work, 'state');
  try {
    recordEnding({ event: 'ending', command: 'a', cwd: '/w\u001b\u0085\u202e' });
    recordEnding({ event: 'ended' });
    assert.equal(fs.statSync(endingsFile()).mode & 0o777, 0o600);
    assert.deepEqual(fs.readFileSync(endingsFile(), 'utf8').trim().split('\n').map(line => JSON.parse(line).event), ['ending', 'ended']);
    assert.doesNotMatch(fs.readFileSync(endingsFile(), 'utf8').replaceAll('\n', ''), /[\p{Cc}\p{Cf}]/u);
    assert.equal(JSON.parse(fs.readFileSync(endingsFile(), 'utf8').split('\n')[0]).cwd, '/w\u001b\u0085\u202e');
    fs.rmSync(endingsFile());
    fs.symlinkSync('/dev/null', endingsFile());
    assert.throws(() => recordEnding({ event: 'ending' }));
  } finally {
    if (before === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = before;
  }
});

test('only the board can end a session', () => {
  const folder = path.join(import.meta.dirname, '../src');
  const sources = fs.readdirSync(folder).filter(name => name.endsWith('.mjs')).map(name => [name, fs.readFileSync(path.join(folder, name), 'utf8')]);
  const having = pattern => sources.filter(([, text]) => pattern.test(text)).map(([name]) => name);
  assert.deepEqual(having(/from '\.\/end\.mjs'|import\('\.\/end\.mjs'\)/), ['view.mjs']);
  assert.deepEqual(having(/terminal\.kill/), ['end.mjs', 'seats.mjs']);
});

test('completed managed child seats separate confirmed shared-folder changes into manual notices only', () => {
  const parent = terminal({ address: 't0', slug: 'coord', labels: { 'tree.slug': 'coord', 'tree.role': 'coordinator' } });
  const peer = terminal({ address: 't2', slug: 'shop-api', labels: { 'tree.slug': 'shop-api', 'tree.parent': 'coord' } });
  const childOwn = (extra = {}) => ({
    address: 't1',
    slug: 'web',
    labels: { 'tree.slug': 'web', 'tree.parent': 'coord', ...(extra.labels ?? {}) },
    ...extra,
  });
  const sharedChild = ({ own = {}, facts = fact([]), seat = SEAT, others = [parent, peer], waits = [], reports = [done()], folder = { ...CLEAN, changes: 2 }, jobs = [], sharers = ['shop-api'], seats = [], unreadable = [], approvals = APPROVALS, dependencies } = {}) => {
    const found = nodeOf({ own: childOwn(own), facts, seat, others, waits, approvals });
    const closing = judge(found.node, {
      waits,
      reports,
      terminals: found.terminals,
      seats,
      unreadable,
      folder,
      jobs,
      sharers,
      dependencies: dependencies === undefined ? found.board.dependencies : dependencies,
    });
    return { ...found, closing };
  };

  for (const [label, folder, key, pattern] of [
    ['uncommitted', { ...CLEAN, changes: 2 }, 'changes', /コミットしていない変更が 2件（同じフォルダーを shop-api も使っている）/],
    ['unpushed', { ...CLEAN, unpushed: 3, isIncluded: false }, 'unpushed', /push していないコミットが 3件（同じフォルダーを shop-api も使っている）/],
    ['left branch', { ...CLEAN, leftBehind: { count: 2, names: ['topic'] } }, 'left', /push していないコミットが 2件（topic）（同じフォルダーを shop-api も使っている）/],
    ['stash', { ...CLEAN, stashes: 1 }, 'stash', /git stash に退避した変更が 1件（同じフォルダーを shop-api も使っている）/],
  ]) {
    const { closing } = sharedChild({ folder });
    assert.equal(closing.isCandidate, true, label);
    assert.equal(closing.isAutoClosable, false, label);
    assert.deepEqual(closing.remaining, [], label);
    assert.deepEqual(closing.unconfirmed, [], label);
    assert.equal(closing.notices.length, 1, label);
    assert.equal(closing.notices[0].key, key, label);
    assert.match(closing.notices[0].text, pattern, label);
    assert.match(closing.reason, /閉じてもフォルダーと変更は消さない/, label);
  }

  const allFour = sharedChild({
    reports: [done()],
    folder: { ...CLEAN, changes: 1, unpushed: 2, stashes: 1, leftBehind: { count: 1, names: ['feature/b'] }, isIncluded: false },
  });
  assert.equal(allFour.closing.isCandidate, true);
  assert.equal(allFour.closing.isAutoClosable, false);
  assert.deepEqual(allFour.closing.notices.map(({ key }) => key), ['changes', 'unpushed', 'left', 'stash']);

  const { board, node, closing } = sharedChild({ folder: { ...CLEAN, changes: 2 } });
  node.closing = closing;
  node.reason = '閉じてよさそう';
  const listed = settleClosable(board);
  const item = listed.items.find(({ address }) => address === 't1');
  assert.equal(item.category, 'closable');
  assert.match(item.text, /共有フォルダーの注意: コミットしていない変更が 2件.*閉じてもフォルダーと変更は消さない/);
  const json = serializeNode(listed.roots[0]).children.find(({ slug }) => slug === 'web').closing;
  assert.deepEqual(json, {
    candidate: true,
    auto_closable: false,
    reported: true,
    basis: '完了を報告済み（hct done）',
    notices: [{ key: 'changes', text: 'コミットしていない変更が 2件（同じフォルダーを shop-api も使っている）' }],
  });

  const entries = buildEntries(board, NOW);
  const entry = entries.find(({ address }) => address === 't1');
  assert.equal(entry.group, 'closable');
  assert.match(entry.reason, /完了を報告済み（hct done）（共有フォルダーに注意あり）/);
  const detailText = visible(validateSpec(detailSpec(entry, { rows: 30, cols: 120, now: NOW, board, entries }), catalog));
  const detailFlat = detailText.replaceAll('\n', '');
  assert.match(detailFlat, /この席の未処理作業: なし/);
  assert.match(detailFlat, /共有フォルダーの注意: コミットしていない変更が 2件/);
  assert.match(detailFlat, /閉じてもフォルダーと変更は消さない/);

  const plan = {
    name: 'web',
    title: 'web',
    identity: { address: 't1', created_ms: CREATED, app: 'claude', isSeat: true, slug: 'web' },
    closing,
    jobs: [],
    resume: { command: 'cd /w && claude --resume s', reason: '', caution: '' },
  };
  const confirmBody = endingText(plan);
  assert.match(confirmBody, /この席の未処理作業はない/);
  assert.match(confirmBody, /共有フォルダーの注意（閉じてもフォルダーと変更は消さない）/);
  assert.match(confirmBody, /コミットしていない変更が 2件/);
  const prompt = endingPrompt(plan, () => ({ terminals: [terminal(childOwn())] }));
  assert.match(prompt.about().find(([label]) => label === '確かめた結果')[1], /共有フォルダーの注意 1件/);

  const changedNotice = sharedChild({ folder: { ...CLEAN, changes: 3 } }).closing;
  assert.match(compareItems(closing, changedNotice).join('、'), /新しく分かったこと: 注意: コミットしていない変更が 3件/);
  const lostSharer = sharedChild({ sharers: [], folder: { ...CLEAN, changes: 2 } }).closing;
  assert.equal(lostSharer.isCandidate, false);
  assert.match(compareItems(closing, lostSharer).join('、'), /新しく分かったこと: コミットしていない変更が 2件/);
});

test('shared-folder notice separation preserves all strict safety protections', () => {
  const parent = terminal({ address: 't0', slug: 'coord', labels: { 'tree.slug': 'coord', 'tree.role': 'coordinator' } });
  const peer = terminal({ address: 't2', slug: 'shop-api', labels: { 'tree.slug': 'shop-api', 'tree.parent': 'coord' } });
  const dirty = { ...CLEAN, changes: 2 };
  const check = ({ own = {}, facts = fact([]), seat = SEAT, others = [parent, peer], waits = [], reports = [done()], folder = dirty, jobs = [], sharers = ['shop-api'], seats = [], unreadable = [], approvals = APPROVALS, dependencies } = {}) => {
    const found = nodeOf({
      own: { address: 't1', slug: 'web', labels: { 'tree.slug': 'web', 'tree.parent': 'coord', ...(own.labels ?? {}) }, ...own },
      facts,
      seat,
      others,
      waits,
      approvals,
    });
    return judge(found.node, {
      waits,
      reports,
      terminals: found.terminals,
      seats,
      unreadable,
      folder,
      jobs,
      sharers,
      dependencies: dependencies === undefined ? found.board.dependencies : dependencies,
    });
  };

  for (const [name, options] of [
    ['unshared folder', { sharers: [] }],
    ['no report', { reports: [] }],
    ['plain hct report without hct done', { reports: [], seat: { ...SEAT, reported: { time: STOPPED - 5, session: { address: 't1', created_ms: CREATED, turn: 4 } } } }],
    ['file report status report only', { reports: [], seat: { ...SEAT, reported: { time: STOPPED - 5, session: null } } }],
    ['unrecorded done without reports entry', { reports: [] }],
    ['pr ended only', { reports: [], facts: fact([pullRequest('MERGED', { source: 'manual' })]) }],
    ['unread result', { seat: { ...SEAT, unread: true, result: 'x' } }],
    ['unreadable result', { seat: { ...SEAT, problem: 'broken' } }],
    ['broken report marker', { seat: { ...SEAT, markerProblem: 'invalid json' } }],
    ['resumed after report', { own: { turn: 5 } }],
    ['working agent', { own: { state: 'working' } }],
    ['blocked agent', { own: { state: 'blocked' } }],
    ['error agent', { own: { state: 'error' } }],
    ['interrupted git operation', { folder: { ...dirty, isInterrupted: true } }],
    ['git filters', { folder: { ...dirty, hasFilters: true } }],
    ['submodules', { folder: { ...dirty, hasSubmodules: true } }],
    ['unclaimed stash', { folder: { ...dirty, unclaimed: 1 } }],
    ['unreadable reflog', { folder: { ...dirty, leftBehind: null } }],
    ['failed git', { folder: { status: 'failed' } }],
    ['missing folder', { folder: { status: 'missing' } }],
    ['no parent root seat', { own: { labels: { 'tree.slug': 'web' } }, others: [peer] }],
    ['adopted session', { seat: { ...SEAT, kind: 'adopted' } }],
    ['unmanaged session', { own: { slug: null, labels: {} }, seat: null }],
    ['coordinator', { own: { slug: 'coord', labels: { 'tree.slug': 'coord', 'tree.role': 'coordinator' } }, others: [peer] }],
    ['approval waiting', { own: { labels: { 'tree.slug': 'web', 'tree.parent': 'coord', 'deploy.request': 'pending' } } }],
    ['unreadable settings', { approvals: UNREADABLE }],
    ['active wait', { waits: [waitFor('review', 'Spec')] }],
    ['awaited work', { waits: [waitFor('work', 'web', 'session:coord')] }],
    ['dependency edge', { dependencies: { unknown: null, edges: [{ from: { node: { address: 't1' } }, to: { node: { address: 't2' } } }] } }],
    ['unknown dependencies', { dependencies: { unknown: 'waits', edges: [] } }],
    ['missing dependencies', { dependencies: null }],
    ['child seat', { seats: [{ slug: 'sub', parent: 'web' }] }],
    ['running job', { jobs: [{ pid: 99, start: 1, name: 'node' }] }],
    ['unreadable jobs', { jobs: null }],
    ['seat closing phase', { seat: { ...SEAT, phase: 'closing' } }],
    ['seat swapping in running phase', { seat: { ...SEAT, phase: 'running', swapping: 'hct swap web codex' } }],
    ['usage limit', { seat: { ...SEAT, limit: { agent: 'claude', address: 't1' } } }],
  ]) {
    const result = check(options);
    assert.equal(result.isCandidate, false, name);
    assert.equal(result.isAutoClosable, false, name);
    assert.deepEqual(result.notices, [], name);
  }
});

test('findSharers excludes empty seats and finished terminals and inspector read drops departed sharers', async () => {
  const sharedDir = fs.mkdtempSync(path.join(work, 'shared-seat-'));
  fs.mkdirSync(path.join(sharedDir, '.git'));
  const selfTerm = terminal({ address: 't1', slug: 'web', labels: { 'tree.slug': 'web', 'tree.parent': 'coord' } });
  const emptySeat = terminal({ address: 't2', slug: 'empty-peer', status: { state: 'idle', app: 'seat' } });
  const finishedPeer = { ...terminal({ address: 't3', slug: 'gone-peer' }), state: 'finished' };
  const shellPeer = terminal({ address: 't4', slug: null, status: null });
  const liveAgent = terminal({ address: 't5', slug: 'shop-api', status: { state: 'working', app: 'claude' } });
  const places = new Map([['t1', sharedDir], ['t2', sharedDir], ['t3', sharedDir], ['t4', sharedDir], ['t5', sharedDir]]);

  assert.deepEqual(findSharers('t1', sharedDir, [selfTerm, emptySeat, finishedPeer, shellPeer], places), []);
  assert.deepEqual(findSharers('t1', sharedDir, [selfTerm, emptySeat, finishedPeer, shellPeer, liveAgent], places), ['shop-api']);

  const inspector = createInspector({ now: () => 0, findJobs: () => [], inspect: async () => ({ ...CLEAN, changes: 2 }) });
  const { node } = nodeOf({ own: selfTerm, facts: fact([]), others: [liveAgent] });
  await inspector.refresh([node], [selfTerm, liveAgent], places);
  assert.deepEqual(inspector.read(node, sharedDir, [selfTerm, liveAgent], places).sharers, ['shop-api']);
  assert.deepEqual(inspector.read(node, sharedDir, [selfTerm, emptySeat], places).sharers, []);
  assert.deepEqual(inspector.read(node, sharedDir, [selfTerm], places).sharers, []);
});
