import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { buildBoard, filterBoard, hideUnmanaged, serializeNode } from '../src/board.mjs';
import { attachCommand, currentFolders, isRelevant, socketPath } from '../src/hc.mjs';
import { expand } from '../src/kinds.mjs';
import { plainText } from '../src/layout.mjs';
import { followTarget, indexTargets } from '../src/sections.mjs';
import { branchTeams, compactLinks, editLinks, issueFromBranch, issuesInText, parseFilters, parseLink, readLinks } from '../src/links.mjs';
import { choosePullRequests, createLookup, inspectFolder, runCommand } from '../src/lookup.mjs';
import { boardSpec, detailSpec, loadCatalog, validateSpec } from '../src/spec.mjs';
import { literal, surql } from '../src/surreal.mjs';
import { clean, fit, isoTime, pad, startTime, width } from '../src/text.mjs';
import { findSession, planAdoption } from '../src/tree.mjs';
import { buildWait } from '../src/waits.mjs';
import { layoutRows, targetOf, visible } from './hct-rows.mjs';
import { APPROVALS } from './hct-view-sample.mjs';

const NOW = new Date(2026, 11, 25, 12, 0).getTime();

const terminal = (address, status = null, labels = {}, extra = {}) => ({
  address, name: null, parent: null, state: 'live', cwd: '/w/repo', labels, status, status_ms: NOW - 60_000, created_ms: NOW, ...extra,
});
const node = (address, slug, parent, state, extra = {}) => terminal(
  address,
  state ? { state, app: 'codex', ...extra } : null,
  { 'tree.slug': slug, ...(parent ? { 'tree.parent': parent } : {}), ...(slug === 'coord' ? { 'tree.role': 'coordinator' } : {}) },
);
const wait = (kind, slug, extra = {}) => {
  const reference = { review: '仕様', pr: 'o/r#1', ci: 'o/r#1', 'release-pr': 'o/r#1', 'release-tag': 'o/r@v1', slack: 'C1/1700000000.123456' }[kind];
  return { ...buildWait({ kind, reference, instruction: 'next', slug, now: new Date(NOW - 1000) }), ...extra };
};
const board = (terminals, waits = [], extra = {}) => buildBoard({ terminals, waits, now: NOW, ...extra });
const categories = result => result.items.map(item => `${item.category}:${item.name}`);

test('text is measured in terminal cells and stripped of control sequences', () => {
  assert.equal(width('承認 a…'), 7);
  assert.equal(fit('承認待ち', 5), '承認…');
  assert.equal(width(pad('承認', 9)), 9);
  assert.equal(clean('a\u001b[31mb\u001b[0m\n\u202ec\u0007'), 'ab c');
  assert.equal(startTime(NOW - 60_000, NOW), '11:59〜');
  assert.equal(startTime(undefined, NOW), '');
  assert.equal(isoTime('yesterday'), null);
  assert.equal(isoTime('2026-12-25T00:00:00Z'), '2026-12-25T00:00:00.000Z');
});

test('SurrealQL values never carry raw text', () => {
  const hostile = '"; DELETE wait; \\ ` $x \n あ';
  const statement = surql`SELECT * FROM wait WHERE a = ${hostile} AND b IN ${[1, true, null]}`;
  assert.match(statement, /^SELECT \* FROM wait WHERE a = <string>encoding::base64::decode\("[A-Za-z0-9+/=]+"\) AND b IN \[1, true, NONE\]$/);
  assert.equal(Buffer.from(/"(.*)"/.exec(literal(hostile))[1], 'base64').toString(), hostile);
  assert.throws(() => literal({ 'a: 1 } ;': 1 }), TypeError);
  assert.throws(() => literal(1.5), TypeError);
});

test('each kind expands to every ending with sensor metadata', () => {
  const events = (kind, reference) => expand(kind, reference).waitingFor.any.map(leaf => leaf.event);
  assert.deepEqual(events('pr', 'o/r#1'), ['pr.approved', 'pr.changes_requested', 'pr.merged', 'pr.closed']);
  assert.deepEqual(events('ci', 'o/r#1'), ['ci.passed', 'ci.failed', 'ci.cancelled']);
  assert.deepEqual(events('release-pr', 'o/r#1'), ['release.published', 'release.failed', 'release.cancelled', 'pr.closed']);
  assert.deepEqual(expand('release-pr', 'https://github.com/o/r/pull/7/files').github, { repo: 'o/r', pr: 7, release: 'pull-request', actions_after: 'merge' });
  assert.deepEqual(expand('release-tag', 'o/r@v1.*').github, { repo: 'o/r', tag: 'v1.*', release: 'tag', actions_after: 'tag' });
  assert.equal(expand('ci', 'https://github.com/o/r/actions/runs/42/job/1').github.run_id, 42);
  assert.equal(expand('ci', 'o/r@0123abc').ref, 'commit:o/r@0123abc');
  assert.equal(expand('ci', 'o/r@main').ref, 'branch:o/r@main');
  assert.equal(expand('slack', 'https://x.slack.com/archives/C1AB/p1700000000123456?thread_ts=1690000000.000001&cid=C1AB').ref, 'slack:C1AB/1690000000.000001');
  for (const [kind, reference] of [['pr', 'foo'], ['slack', 'general'], ['release-tag', 'o/r'], ['nope', 'x'], ['constructor', 'x'], ['review', ' ']]) {
    assert.throws(() => expand(kind, reference), error => error.exitCode === 2, `${kind} ${reference}`);
  }
});

test('a release tag has one name however it is written', () => {
  const link = expand('release-tag', 'https://github.com/o/r/releases/tag/%40scope%2Fpkg%401.0.0');
  const reference = expand('release-tag', 'o/r@@scope/pkg@1.0.0');
  assert.deepEqual(link, reference);
  assert.equal(link.ref, 'release:o/r@@scope/pkg@1.0.0');
  assert.equal(link.github.tag, '@scope/pkg@1.0.0');
  assert.equal(link.url, 'https://github.com/o/r/releases/tag/%40scope%2Fpkg%401.0.0');
  for (const bad of ['%zz', 'v1%2A', 'a%20b', 'a%1bb']) {
    assert.throws(() => expand('release-tag', `https://github.com/o/r/releases/tag/${bad}`), error => error.exitCode === 2, bad);
  }
});

test('a wait follows the contract and requires an instruction and an owner node', () => {
  const record = buildWait({ kind: 'review', reference: '締め日', instruction: 'x', terminal: 't5', now: new Date(NOW) });
  assert.equal(record.state, 'waiting');
  assert.equal(record.then.instruction, 'x');
  assert.equal(record.title, '締め日');
  assert.equal(record.then.target, 'terminal:t5');
  assert.equal(buildWait({ kind: 'review', reference: 'a', instruction: 'x', slug: 'api', terminal: 't5' }).then.target, 'session:api');
  assert.deepEqual(record.baseline, { observed_at: record.created_at });
  assert.deepEqual(Object.keys(record.ext).filter(key => record.ext[key] !== undefined).sort(), ['kind', 'tool']);
  assert.throws(() => buildWait({ kind: 'review', reference: 'a', instruction: ' ', slug: 'a' }), /--then/);
  assert.throws(() => buildWait({ kind: 'review', reference: 'a', instruction: 'x' }), /--slug/);
  assert.throws(() => buildWait({ kind: 'review', reference: 'a', instruction: 'x', slug: 'a', url: 'javascript:1' }), /--url/);
});

test('adoption rejects duplicates, unknown parents, cycles and orphaning renames', () => {
  const live = [node('t1', 'coord'), node('t2', 'lead', 'coord'), node('t3', 'api', 'lead'), terminal('t4'), terminal('t5', null, {}, { parent: 't4' })];
  const plan = (target, options) => planAdoption(live, target, options);
  assert.deepEqual(plan('t4', { slug: 'new', parent: 'lead' }).labels, { 'tree.slug': 'new', 'tree.parent': 'lead', 'tree.role': 'worker', 'wait.subject': 'work:new' });
  assert.equal(plan('t3', { slug: 'api' }).labels['tree.parent'], 'lead');
  assert.equal(plan('t3', { slug: 'api', parent: '' }).labels['tree.parent'], '');
  assert.throws(() => plan('t4', { slug: 'api' }), /使用中/);
  assert.throws(() => plan('t4', { slug: 'x', parent: 'nope' }), /親が見つからない/);
  assert.throws(() => plan('t4', { slug: 'x', parent: 'x' }), /自分自身/);
  assert.throws(() => plan('t1', { slug: 'coord', parent: 'api' }), /循環/);
  assert.throws(() => plan('t2', { slug: 'other' }), /名前を変えられない/);
  assert.throws(() => plan('t4', { slug: 'A b' }), /slug/);
  assert.throws(() => plan('t9', { slug: 'x' }), error => error.exitCode === 3);
});

test('unmanaged terminals show approvals and questions but idle and shells are quiet', () => {
  const result = board([
    terminal('t1', { state: 'blocked', kind: 'permission', app: 'codex' }),
    terminal('t2', { state: 'blocked', kind: 'question', app: 'claude' }),
    terminal('t3', { state: 'blocked', app: 'claude' }),
    terminal('t4', { state: 'idle', app: 'codex' }),
    terminal('t5'),
    terminal('t6', { state: 'error', app: 'pi' }),
    terminal('t7', { state: 'idle' }, { 'deploy.request': 'pending' }),
  ], [], { approvals: APPROVALS });
  assert.deepEqual(categories(result).map(name => name.slice(0, name.indexOf(' '))).sort(), ['approval:t1', 'error:t6', 'question:t2', 'question:t3', 'requested:t7']);
  assert.equal(result.summary.user, 4);
  assert.equal(result.summary.unmanaged, 7);
});

test('the view hides unmanaged sessions but keeps children of the tree and registered waits', () => {
  const lead = node('t1', 'lead', null, 'idle');
  const child = { ...terminal('t2', { state: 'blocked', kind: 'permission', app: 'codex' }), parent: 't1' };
  const loose = terminal('t3', { state: 'blocked', kind: 'question', app: 'claude' });
  const shown = result => visible(boardSpec(result, { rows: 24, cols: 80, now: NOW }));
  const whole = board([lead, child, loose, terminal('t4')]);
  assert.equal(whole.outside.count, 2);
  assert.match(shown(whole), /未管理 2件を隠す/);
  const hidden = hideUnmanaged(whole);
  assert.deepEqual(hidden.items.map(item => item.address), ['t2']);
  assert.deepEqual(hidden.roots.map(root => root.address), ['t1']);
  assert.deepEqual([hidden.summary.user, hidden.summary.agents], [1, 2]);
  assert.match(shown(hidden), /未管理 2件を表示（承認待ちなど 1件）/);
  assert.doesNotMatch(shown(hidden), /t3|t4/);

  const waits = ['a', 'b', 'c', 'd', 'e', 'f'].map(slug => wait('review', slug)).concat(wait('ci', 'g'))
    .map((entry, index) => ({ ...entry, wait_id: `me/x/w${index}` }));
  const waiting = hideUnmanaged(board([node('t1', 'lead', null, 'working'), loose], waits));
  assert.equal(waiting.items.filter(item => item.wait).length, 7);
  for (const slug of ['a', 'b', 'c', 'd', 'e', 'f', 'g']) assert.match(shown(waiting), new RegExp(`[ （]${slug}[ ）]`));

  const calm = terminals => JSON.stringify(boardSpec(hideUnmanaged(board(terminals)), { rows: 24, cols: 80, now: NOW })).includes('止まっているものはない');
  assert.equal(calm([loose]), false);
  assert.equal(calm([terminal('t4')]), true);
  const managed = hideUnmanaged(board([lead, child]));
  assert.doesNotMatch(shown(managed), /未管理/);
});

test('a managed stop is unexplained only without a wait or active child', () => {
  const tree = [node('t1', 'coord', null, 'idle'), node('t2', 'lead', 'coord', 'idle'), node('t3', 'api', 'lead', 'working'), node('t4', 'gate', 'coord', 'done'), node('t5', 'shell', 'coord', null)];
  assert.deepEqual(categories(board(tree)), ['stopped:gate']);
  assert.deepEqual(categories(board(tree, [wait('slack', 'gate')])), ['other:gate']);
  const triggered = wait('ci', 'gate', { state: 'triggered' });
  assert.deepEqual(categories(board(tree, [triggered])), ['resumable:gate']);
  assert.deepEqual(categories(board(tree, [wait('ci', 'gate', { recurring: true })])), ['watch:gate']);
});

test('without wait data stops are not called unexplained', () => {
  const result = buildBoard({ terminals: [node('t1', 'lead', null, 'idle')], waits: null, now: NOW });
  assert.deepEqual(result.items, []);
  assert.equal(result.roots[0].reason, '停止（待ち情報なし）');
  assert.equal(result.roots[0].healthy, false);
  const spec = boardSpec(result, { rows: 24, cols: 80, now: NOW, errors: { waits: 'x' } });
  assert.match(JSON.stringify(spec), /待ち情報を取得できない/);
  assert.doesNotMatch(JSON.stringify(spec), /止まっているものはない/);
});

test('rows the user can unblock come first, ordered by nodes held up', () => {
  const result = board([
    node('t1', 'coord', null, 'idle'), node('t2', 'lead', 'coord', 'idle'), node('t3', 'api', 'lead', 'blocked', { kind: 'permission' }),
    node('t4', 'solo', 'coord', 'blocked', { kind: 'question' }), node('t5', 'gate', 'coord', 'idle'), node('t6', 'lost', 'coord', 'idle'),
  ], [wait('slack', 'gate'), wait('review', 'gate'), wait('ci', 'gate', { state: 'triggered' })]);
  assert.deepEqual(categories(result), ['approval:api', 'question:solo', 'human:gate', 'resumable:gate', 'stopped:lost', 'other:gate']);
  assert.equal(result.items[0].held, 2);
});

test('the attach command names the core only when it is not the default one', () => {
  const env = { XDG_RUNTIME_DIR: '/run/user/1' };
  assert.equal(attachCommand('t5', env), 'hc attach t5');
  assert.equal(attachCommand('t5', { ...env, HC_SESSION: 'default' }), 'hc attach t5');
  assert.equal(attachCommand('t5', { ...env, HC_SOCKET: '/run/user/1/herdr-core/default.sock' }), 'hc attach t5');
  assert.equal(attachCommand('t5', { ...env, HC_SESSION: 'project' }), "HC_SOCKET='/run/user/1/herdr-core/project.sock' hc attach t5");
  assert.equal(attachCommand('t5', { ...env, HC_SOCKET: "/tmp/a'b c" }), "HC_SOCKET='/tmp/a'\\''b c' hc attach t5");
});

test('an open detail follows its session and drops the command once it is gone', () => {
  const targets = (...terminals) => indexTargets(board(terminals));
  const opened = targets(terminal('t1', { state: 'blocked', kind: 'permission', app: 'codex' })).get('e:t1');
  const shown = now => JSON.stringify(detailSpec(followTarget(now, 'e:t1', opened), { cols: 80 }));
  assert.match(shown(targets(terminal('t1', { state: 'working', app: 'codex' }))), /稼働.*hc attach t1"/);
  const gone = shown(targets());
  assert.match(gone, /一覧にもうない/);
  assert.doesNotMatch(gone, /hc attach/);
  const [waiting] = indexTargets(board([], [{ ...wait('review', 'api'), wait_id: 'me/x/w1' }])).values();
  assert.match(JSON.stringify(detailSpec(waiting, { cols: 80 })), /hct ok w1/);
  assert.doesNotMatch(JSON.stringify(detailSpec(followTarget(targets(), waiting.key, waiting), { cols: 80 })), /hct ok/);
});

test('waits attach only to their target and survive without a session', () => {
  const byTerminal = buildWait({ kind: 'ci', reference: 'o/r#1', instruction: 'x', terminal: 't1' });
  const result = board([terminal('t1', { state: 'idle' })], [byTerminal, wait('review', 'gone'), { wait_id: 'x/odd', state: 'waiting' }]);
  const target = category => targetOf(result, result.items.find(item => item.category === category));
  assert.equal(target('human').address, null);
  assert.equal(targetOf(result, result.items.find(({ wait: found }) => found?.id === byTerminal.wait_id)).address, 't1');
  assert.equal(result.items.length, 3);
});

test('waits written by other tools are shown without guessing a session', () => {
  const generic = (id, then, extra = {}) => ({ wait_id: `x/${id}`, subject: 'work:api', state: 'waiting', waiting_for: { event: 'deploy.finished' }, then, ...extra });
  const terminals = [node('t1', 'api', null, 'working'), node('t2', 'twin', null, 'working'), node('t3', 'twin', null, 'working')];
  const result = board(terminals, [
    generic('none', undefined), generic('known', { target: 'session:api' }), generic('gone', { target: 'terminal:t9' }),
    generic('odd', { target: 'mailto:someone' }), generic('bad', { target: { a: 1 } }), generic('twin', { target: 'session:twin' }, { state: 'triggered' }),
  ]);
  const shown = Object.fromEntries(result.items.map(item => [item.wait.short, [item.address, item.name]]));
  assert.deepEqual(shown, {
    none: [null, 'work:api'], known: ['t1', 'api'], gone: [null, 't9'], odd: [null, 'mailto:someone'], bad: [null, 'work:api'], twin: [null, 'twin'],
  });
});

test('a wait of another owner never touches a local session', () => {
  const local = [node('t1', 'api', null, 'idle')];
  const foreign = (target, extra) => wait('review', 'api', { wait_id: `bob/${target}`, owner: 'bob', then: { target, instruction: 'x' }, ...extra });
  const result = board(local, [foreign('session:api'), foreign('terminal:t1', { state: 'triggered' })]);
  assert.equal(result.roots[0].reason, '次の予定が未登録');
  assert.deepEqual(result.roots[0].waits, []);
  assert.deepEqual([result.summary.user, result.summary.resumable, result.summary.others], [0, 0, 2]);
  for (const item of result.items.filter(entry => entry.wait)) {
    assert.deepEqual([item.address, item.wait.owner, targetOf(result, item).node], [null, 'bob', null]);
    assert.match(item.name, /^bob\/(api|t1)$/);
    const detail = JSON.stringify(detailSpec(item, { cols: 100 }));
    assert.match(detail, /別の所有者の待ち/);
    assert.doesNotMatch(detail, /hct (ok|cancel)/);
  }
  assert.doesNotMatch(plainText(result, { cols: 160, now: NOW, errors: {} }), /hct ok/);
});

test('an explicitly cleared parent makes a native child a root', () => {
  const native = (labels = {}) => [node('t1', 'lead', null, 'idle'), terminal('t2', { state: 'idle' }, labels, { parent: 't1' })];
  const kept = planAdoption(native(), 't2', { slug: 'api' }).labels;
  assert.deepEqual([kept['tree.parent'], kept['tree.role']], ['', 'worker']);
  assert.equal(board(native(kept)).roots.length, 1);
  const cleared = planAdoption(native(kept), 't2', { slug: 'api', parent: '' }).labels;
  assert.equal(cleared['tree.role'], 'lead');
  const { roots } = board(native(cleared));
  assert.deepEqual(roots.map(root => [root.slug, root.note]), [['lead', ''], ['api', '']]);
  assert.equal(planAdoption(native(cleared), 't2', { slug: 'api' }).labels['tree.parent'], cleared['tree.parent']);
  assert.equal(planAdoption(native(cleared), 't2', { slug: 'api', parent: 'lead' }).labels['tree.parent'], 'lead');
});

test('an outdated empty answer leaves a filtered session unchecked', () => {
  const terminals = [linked('t1', {}), linked('t2', {}), linked('t3', { 'link.pr': 'acme/shop#9' })];
  const facts = new Map([['t1', known([], { stale: true })], ['t2', known([])], ['t3', known([], { stale: true })]]);
  const whole = buildBoard({ terminals, waits: [], facts, now: NOW });
  assert.deepEqual(filterBoard(whole, parseFilters({ pr: ['acme/shop#1'] })).unchecked, ['t1']);
});

test('a terminal ID always means that terminal', () => {
  const live = [terminal('t1'), node('t2', 't1', null, 'idle')];
  assert.equal(findSession(live, 't1').address, 't1');
  for (const slug of ['t1', 't4h', 't105']) assert.throws(() => planAdoption(live, 't2', { slug }), error => error.exitCode === 2, slug);
  assert.equal(planAdoption(live, 't1', { slug: 'team-1' }).labels['tree.slug'], 'team-1');
});

const linked = (address, labels, extra = {}) => terminal(address, { state: 'idle', app: 'codex' }, labels, extra);
const pullRequestFact = (number, extra = {}) => ({
  ref: `acme/shop#${number}`, url: `https://github.com/acme/shop/pull/${number}`, state: 'OPEN', ...extra, issues: { supported: [], bare: [], teams: [], ...extra.issues },
});
const known = (prs, extra = {}) => ({ status: 'known', issue: null, teams: new Set(), prs, checked: '2026-12-25T00:00:00.000Z', stale: false, ...extra });

test('links are parsed, encoded in labels and edited per kind', () => {
  assert.deepEqual(parseLink('pr', 'https://github.com/acme/shop/pull/7/files'), { ref: 'acme/shop#7', url: 'https://github.com/acme/shop/pull/7' });
  assert.equal(parseLink('issue', 'https://linear.app/acme/issue/tsk-711/some-title').ref, 'TSK-711');
  assert.deepEqual(parseLink('project', 'https://linear.app/acme/project/billing-revamp-0123456789ab/overview'), {
    ref: 'billing-revamp', url: 'https://linear.app/acme/project/billing-revamp-0123456789ab',
  });
  for (const [kind, value] of [['pr', '#7'], ['issue', 'TSK'], ['issue', 'https://example.com/TSK-1'], ['project', 'https://example.com/x'], ['project', ' \u0007'], ['project', 'x'.repeat(201)]]) {
    assert.throws(() => parseLink(kind, value), error => error.exitCode === 2, `${kind} ${value}`);
  }
  let labels = { 'link.project': '決済%2C 刷新 100%25,a%252Cb' };
  const edit = options => { labels = { ...labels, ...editLinks({ labels }, options) }; };
  const names = kind => readLinks({ labels }, kind).map(link => link.ref);
  edit({ url: ['https://linear.app/acme/project/%E6%B1%BA-0123456789ab', 'https://github.com/acme/shop/pull/1', 'https://github.com/acme/shop/pull/2', 'https://github.com/Acme/Shop/pull/1'] });
  assert.equal(labels['link.project'], '決済%2C 刷新 100%25,a%252Cb,https://linear.app/acme/project/%E6%B1%BA-0123456789ab');
  assert.deepEqual(names('project'), ['決済, 刷新 100%', 'a%2Cb', '決']);
  assert.deepEqual(names('pr'), ['acme/shop#1', 'acme/shop#2']);
  edit({ remove: ['決済, 刷新 100%', 'https://github.com/acme/shop/pull/1'] });
  assert.deepEqual([names('project'), names('pr')], [['a%2Cb', '決'], ['acme/shop#2']]);
  edit({ remove: ['project'], url: ['https://linear.app/acme/issue/tsk-1'] });
  labels['link.project'] = 'C++,C#,Phase 1.5,Phase 1-5,ｃ＋＋';
  assert.deepEqual(names('project'), ['C++', 'C#', 'Phase 1.5', 'Phase 1-5']);
  edit({ url: ['https://linear.app/acme/project/phase-1-5-0123456789ab'], remove: ['c#'] });
  assert.deepEqual(names('project'), ['C++', 'Phase 1.5', 'Phase 1-5']);
  edit({ remove: ['project'] });
  assert.deepEqual(labels, { 'link.project': '', 'link.pr': 'acme/shop#2', 'link.issue': 'https://linear.app/acme/issue/TSK-1' });
  assert.throws(() => edit({ remove: ['TSK-9'] }), error => error.exitCode === 3);
  assert.deepEqual(readLinks({ labels: { 'link.pr': 'junk,acme/shop#3', 'link.project': '100%達成' } }, 'pr').map(link => link.ref), ['acme/shop#3']);
  assert.equal(readLinks({ labels: { 'link.project': '100%達成' } }, 'project')[0].ref, '100%達成');
});

test('issue keys come from plausible team prefixes only', () => {
  const branches = {
    'feature/abc-101-panel': 'ABC-101', 'pay-31': 'PAY-31', 'claude/abc-1205-new-form-x1y2z3': 'ABC-1205', 'someone/ZOO-12-きりん': 'ZOO-12',
    'claude/sample-topic-a1b2c3': null, 'fix/utf-8-names': null, 'feature/sha-256': null, 'cve-2026-1234': null, 'renovate/ink-8.x': null,
    'renovate/abc-12': null, 'bugfix/lib-4-4-sample': null, 'feature/node-22': null, 'q4-2026': null, '11-05-demo': null, 'add-tsk-12': null, 'phase-2': null,
  };
  for (const [branch, key] of Object.entries(branches)) assert.equal(issueFromBranch(branch), key, branch);
  assert.deepEqual([...branchTeams(['a/tsk-1-x', 'tsk-2', 'lab-9', 'x/lab-9-again', 'utf-8', 'utf-16'])], ['TSK']);
  assert.equal(issueFromBranch('tsk-12-2-parts', new Set(['TSK'])), 'TSK-12');
  assert.deepEqual(issuesInText(`<!-- e.g. OLD-1 --> Fixes ENG-5, see https://linear.app/acme/issue/OPS-7/title and TSK-3.
    UTF-8 SHA-256 ISO-27001 CVE-2026-1234 TLS-13 X-TSK-4 TSK-5-draft v/TSK-6 GPT-5.6 P1-2 Closes RFC-9110`), { supported: ['OPS-7', 'ENG-5'], bare: ['TSK-3'], teams: ['OPS'], workspaces: ['acme/OPS'] });
});

test('a branch key is certain only when its team has other evidence', () => {
  const shown = (address, entries, labels = {}) => {
    const facts = new Map(Object.entries(entries));
    const result = buildBoard({ terminals: [...facts.keys()].map(name => linked(name, labels[name] ?? {})), waits: [], facts, now: NOW });
    return result.roots.find(entry => entry.address === address).links.issue.map(link => [link.ref, link.source, link.candidate]);
  };
  for (const branch of ['fix/react-19', 'feature/next-15-upgrade', 'rails-8', 'oauth-2-login', 'agent-1', 'tsk-101-panel']) {
    const issue = issueFromBranch(branch);
    assert.deepEqual(shown('t1', { t1: known([], { issue }) }), [[issue, 'branch', true]], branch);
  }
  const certain = [['TSK-101', 'branch', false]];
  const fact = known([], { issue: 'TSK-101' });
  assert.deepEqual(shown('t1', { t1: { ...fact, teams: branchTeams(['tsk-101-panel', 'tsk-9']) } }), certain);
  assert.deepEqual(shown('t1', { t1: fact, t2: known([]) }, { t2: { 'link.issue': 'TSK-1' } }), certain);
  const linkedBody = issuesInText('https://linear.app/acme/issue/TSK-7/title');
  assert.deepEqual(shown('t1', { t1: fact, t2: known([pullRequestFact(1, { issues: linkedBody })]) }), certain);
});

test('manual links win per kind, candidates are marked and children inherit', () => {
  const facts = new Map([
    ['t1', known([pullRequestFact(5, { issues: { supported: ['OPS-7'], bare: ['TSK-3', 'XYZ-9'] } })], { teams: new Set(['TSK']) })],
    ['t2', { status: 'skipped' }],
    ['t3', { status: 'unknown', issue: 'TSK-101', teams: new Set() }],
    ['t4', known([pullRequestFact(6, { state: 'MERGED', issues: { supported: ['OPS-8'], bare: [] } })], { issue: 'TSK-4' })],
    ['t5', known([])],
  ]);
  const terminals = [
    linked('t1', { 'link.project': '決済\u001b[31m' }), linked('t2', {}, { parent: 't1' }), linked('t3', {}, { parent: 't2' }),
    linked('t4', { 'link.pr': 'acme/shop#9', 'link.issue': 'ops-1' }), linked('t5', {}),
  ];
  const result = buildBoard({ terminals, waits: [], facts, now: NOW });
  const nodes = {};
  const collect = entry => { nodes[entry.address] = entry; entry.children.forEach(collect); };
  result.roots.forEach(collect);
  const compact = address => compactLinks(nodes[address]).join(' | ');
  assert.equal(compact('t1'), 'shop#5 | OPS-7?+1 | 決済');
  assert.equal(compact('t2'), '↑shop#5 | ↑OPS-7?+1 | ↑決済');
  assert.equal(compact('t3'), '↑shop#5 | TSK-101? | ↑決済 | PR不明');
  assert.equal(compact('t4'), 'shop#9 | OPS-1');
  assert.equal(compact('t5'), '');
  const json = serializeNode(nodes.t1).children[0].children[0].links;
  assert.deepEqual(json.pr, [{ ref: 'acme/shop#5', url: 'https://github.com/acme/shop/pull/5', source: 'inherited', candidate: false, title: null, state: 'open', from: 't1', origin: 'branch' }]);
  assert.deepEqual([json.issue[0].source, json.pr_lookup.status], ['branch', 'unknown']);
  assert.doesNotMatch(JSON.stringify(serializeNode(nodes.t1)), /\\u001b/);

  const filtered = options => filterBoard(result, parseFilters(options));
  const tree = entries => entries.map(entry => [entry.address, entry.matched, tree(entry.children)]);
  assert.deepEqual(tree(filtered({ issue: ['tsk-101'] }).roots), [['t1', false, [['t2', false, [['t3', true, []]]]]]]);
  assert.deepEqual(tree(filtered({ issue: ['OPS-1', 'TSK-1'] }).roots), [['t4', true, []]]);
  assert.deepEqual(tree(filtered({ pr: ['acme/shop#9'], issue: ['TSK-3'] }).roots), []);
  assert.deepEqual(filtered({ pr: ['acme/shop#77'] }).unchecked, ['t3']);
  assert.deepEqual(filtered({ pr: ['acme/shop#77'], project: ['別'] }).unchecked, []);
  const settled = buildBoard({
    terminals: [linked('t1', { 'link.pr': 'acme/shop#9' }), linked('t2', { 'link.issue': 'TSK-1' })],
    waits: [], facts: new Map([['t1', { status: 'unknown' }], ['t2', { status: 'unknown' }]]), now: NOW,
  });
  const unchecked = options => filterBoard(settled, parseFilters(options)).unchecked;
  assert.deepEqual(unchecked({ pr: ['acme/shop#1'] }), ['t2']);
  assert.deepEqual(unchecked({ issue: ['TSK-2'] }), ['t1']);
  assert.deepEqual(unchecked({ pr: ['acme/shop#9'], issue: ['TSK-2'] }), ['t1']);
  assert.deepEqual(unchecked({ pr: ['acme/shop#1'], issue: ['TSK-2'] }), []);
  assert.match(plainText(filtered({ pr: ['acme/shop#77'] }), { cols: 100, now: NOW, errors: {} }), /確認できず[^]*該当するセッションはない/);
  assert.equal(parseFilters({}), null);
});

test('links give way to everything else in a row', () => {
  const labels = { 'link.pr': 'acme/shop#12', 'link.issue': 'TSK-101', 'link.project': '決済基盤の刷新' };
  const asking = { state: 'blocked', kind: 'question', app: 'claude', msg: '本番のデータベースへ移行を実行してよいか確認したい' };
  const result = board([terminal('t1', asking, labels)], [wait('review', 'gone')]);
  for (let cols = 40; cols <= 130; cols += 1) {
    const [item, , , row] = layoutRows(result, { cols, now: NOW }).map(entry => entry.label);
    const plain = layoutRows(board([terminal('t1', asking)], [wait('review', 'gone')]), { cols, now: NOW }).map(entry => entry.label);
    assert.ok(width(item) <= cols && width(row) <= cols, `${cols}`);
    if (!item.includes('shop#12')) assert.equal(item, plain[0]);
    else assert.ok(item.includes(asking.msg), item);
    assert.ok(row.startsWith(plain[3]), row);
    assert.doesNotMatch(row.slice(plain[3].length), /shop(?!#12)|TSK(?!-101)/);
  }
});

const reply = (stdout = '', code = 0, stderr = '') => ({ code, stdout, stderr });
function fakeGit({ branch, upstream = '', push = '', refs = [], remotes = { origin: 'git@github.com:acme/shop.git' }, main = 'main' }) {
  return args => {
    if (args[2] === 'symbolic-ref') return branch ? reply(`refs/heads/${branch}\n`) : reply('', 1);
    if (args[2] === 'remote') return reply(Object.entries(remotes).map(([name, url]) => `${name}\t${url} (fetch)\n${name}\t${url} (push)\n`).join(''));
    return reply([
      `*\0refs/heads/${branch}\0\0${upstream}\0${push}`, ...(main ? [` \0refs/remotes/origin/HEAD\0refs/remotes/origin/${main}\0`] : []),
      ...refs.map(ref => ` \0${ref}\0\0`),
    ].join('\n'));
  };
}

test('the branch decides which pull request to ask for', async () => {
  const target = async repository => {
    const git = fakeGit(repository);
    const found = await inspectFolder('/w', async (_, args) => git(args));
    return found.target ? `${found.target.head}:${found.target.owner}/${found.target.name}@${found.target.branch}` : found.status;
  };
  assert.equal(await target({ branch: 'feat' }), 'acme:acme/shop@feat');
  assert.equal(await target({ branch: 'feat', upstream: 'refs/remotes/origin/main' }), 'acme:acme/shop@feat');
  assert.equal(await target({ branch: 'feat', upstream: 'refs/remotes/origin/parent' }), 'acme:acme/shop@feat');
  assert.equal(await target({ branch: 'feat', upstream: 'refs/remotes/origin/renamed', push: 'refs/remotes/origin/renamed' }), 'acme:acme/shop@renamed');
  assert.equal(await target({ branch: 'feat', upstream: 'refs/remotes/origin/main', push: 'refs/remotes/origin/main' }), 'acme:acme/shop@feat');
  assert.equal(await target({ branch: 'feat', upstream: 'refs/remotes/origin/base', push: 'refs/remotes/origin/base', refs: ['refs/remotes/origin/feat'] }), 'acme:acme/shop@feat');
  assert.equal(await target({ branch: 'feat', remotes: { origin: 'https://github.com/me/shop', upstream: 'https://github.com/acme/shop' }, upstream: 'refs/remotes/upstream/main' }), 'me:acme/shop@feat');
  const forked = { origin: 'https://github.com/acme/shop', fork: 'https://github.com/me/shop' };
  for (const upstream of ['refs/remotes/origin/feat', 'refs/remotes/origin/main', '']) {
    assert.equal(await target({ branch: 'feat', upstream, push: 'refs/remotes/fork/feat', remotes: forked }), 'me:acme/shop@feat', upstream);
  }
  assert.equal(await target({ branch: 'feat', upstream: 'refs/remotes/origin/main', push: 'refs/remotes/fork/topic', remotes: forked }), 'me:acme/shop@topic');
  assert.equal(await target({ branch: 'main' }), 'skipped');
  assert.equal(await target({ branch: 'master', main: null }), 'skipped');
  assert.equal(await target({ branch: 'develop', main: 'develop' }), 'skipped');
  assert.equal(await target({ branch: null }), 'skipped');
  assert.equal(await target({ branch: 'feat', remotes: { origin: 'https://gitlab.com/acme/shop' } }), 'skipped');
  assert.equal((await inspectFolder('/w', async () => reply('', 128, 'fatal: not a git repository'))).status, 'skipped');
  assert.equal((await inspectFolder('/w', async () => reply('', 'ENOENT'))).status, 'unknown');
});

test('a stacked branch does not take the pull request of its parent', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hct-git-'));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  const git = async (...args) => {
    const result = await runCommand('git', ['-C', directory, ...args]);
    assert.equal(result.code, 0, result.stderr);
  };
  await git('init', '-q', '-b', 'main');
  await git('config', 'push.default', 'simple');
  await git('-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'x');
  await git('remote', 'add', 'origin', 'https://github.com/acme/shop.git');
  await git('update-ref', 'refs/remotes/origin/feature/tsk-77-parent', 'HEAD');
  await git('switch', '-q', '-c', 'feature/tsk-78-child', 'origin/feature/tsk-77-parent');
  assert.equal((await inspectFolder(directory, runCommand)).target.branch, 'feature/tsk-78-child');
  await git('config', 'push.default', 'upstream');
  assert.equal((await inspectFolder(directory, runCommand)).target.branch, 'feature/tsk-77-parent');
});

test('a folder that cannot be read keeps its last value', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hct-hc-'));
  const before = process.env.PATH;
  t.after(() => {
    process.env.PATH = before;
    fs.rmSync(directory, { recursive: true });
  });
  const mode = path.join(directory, 'mode');
  fs.writeFileSync(path.join(directory, 'hc'), `#!${process.execPath}
const mode = require('node:fs').readFileSync(${JSON.stringify(mode)}, 'utf8');
if (mode === 'down') process.exit(1);
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, params } = JSON.parse(line);
  const answer = mode === 'error' && params.terminal === 't1' ? { error: { message: 'x' } }
    : { result: params.terminal === 't1' ? { foreground: { cwd: '/w22' } } : {} };
  console.log(JSON.stringify({ id, ...answer }));
});
`, { mode: 0o755 });
  process.env.PATH = `${directory}:${before}`;
  const run = async (command, args) => (command === 'git' ? fakeGit({ branch: `tsk-${args[1].slice(2)}` })(args) : reply('', 'ENOENT'));
  const terminals = [terminal('t1', null, {}, { cwd: '/w11' }), terminal('t2', null, {}, { cwd: '/w33' })];
  const create = () => createLookup({ run, directory: path.join(directory, 'cache') });
  const lookup = create();
  const issues = () => terminals.map(({ address }) => lookup.facts(terminals).get(address).issue);
  for (const state of ['ok', 'error', 'down', 'ok']) {
    fs.writeFileSync(mode, state);
    await lookup.refresh(terminals, currentFolders);
    assert.deepEqual(issues(), ['TSK-22', 'TSK-33'], state);
  }
  fs.writeFileSync(mode, 'down');
  const fresh = create();
  assert.equal(fresh.facts(terminals).get('t1').status, 'unchecked');
  await fresh.refresh(terminals, currentFolders);
  assert.deepEqual(fresh.facts(terminals).get('t1'), { status: 'unknown' });
});

test('a command that ignores SIGTERM is abandoned at its limit', async () => {
  const stubborn = ['-e', 'process.on("SIGTERM", () => {}); console.log(process.pid); setTimeout(() => {}, 20_000)'];
  const began = Date.now();
  assert.equal((await runCommand(process.execPath, stubborn, { timeout: 500 })).code, 'ETIMEDOUT');
  const abort = new AbortController();
  setTimeout(() => abort.abort(), 500);
  assert.equal((await runCommand(process.execPath, stubborn, { signal: abort.signal })).code, 'ETIMEDOUT');
  assert.equal((await runCommand(process.execPath, stubborn, { signal: abort.signal })).code, 'ETIMEDOUT');
  assert.ok(Date.now() - began < 5_000);
});

const pull = (number, extra = {}) => ({ url: `https://github.com/acme/shop/pull/${number}`, state: 'OPEN', body: '', isCrossRepository: false, headRepositoryOwner: { login: 'acme' }, ...extra });

test('pull requests of other forks and of the default branch are ignored', () => {
  const choose = (nodes, target = {}, name = 'main') => choosePullRequests(
    { owner: 'acme', name: 'shop', head: 'acme', branch: 'feat', ...target },
    { defaultBranchRef: { name }, pullRequests: { nodes } },
  )?.map(pr => pr.ref);
  assert.deepEqual(choose([pull(3, { state: 'MERGED' }), pull(2), pull(1, { isCrossRepository: true })]), ['acme/shop#2']);
  assert.deepEqual(choose([pull(3, { state: 'MERGED' }), pull(2, { state: 'CLOSED' })]), ['acme/shop#3']);
  assert.deepEqual(choose([pull(2), pull(1, { isCrossRepository: true, headRepositoryOwner: { login: 'Me' } })], { head: 'me' }), ['acme/shop#1']);
  assert.deepEqual(choose([pull(2)], {}, 'feat'), []);
  const endOf = extra => choosePullRequests({ owner: 'acme', name: 'shop', head: 'acme', branch: 'feat' }, { pullRequests: { nodes: [pull(1, extra)] } })[0].ended;
  const [merged, closed] = ['2026-12-25T01:00:00Z', '2026-12-25T01:00:01Z'];
  assert.deepEqual([endOf({ mergedAt: merged, closedAt: closed }), endOf({ mergedAt: null, closedAt: closed }), endOf({})], [Date.parse(merged), Date.parse(closed), undefined]);
  assert.equal(choosePullRequests({}, null), null);
});

test('a pull request is asked about again at once, within a limit, and a failure is not an answer', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hct-cache-'));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  let mode = 'MERGED';
  let calls = 0;
  const run = async (command, args) => {
    if (command === 'git') return fakeGit({ branch: 'tsk-1-x' })(args);
    calls += 1;
    if (mode === 'offline') return reply('', 1, 'error connecting to api.github.com');
    if (mode === 'hang') return new Promise(() => {});
    return reply(JSON.stringify({ data: { r0: { defaultBranchRef: { name: 'main' }, pullRequests: { nodes: [pull(1, { state: mode })] } } } }));
  };
  const lookup = createLookup({ run, directory });
  const terminals = [terminal('t1')];
  await lookup.refresh(terminals, async () => new Map([['t1', '/w1']]));
  const cached = () => lookup.facts(terminals).get('t1').prs[0].state;
  mode = 'OPEN';
  await lookup.refresh(terminals, async () => new Map([['t1', '/w1']]));
  assert.deepEqual([calls, cached()], [1, 'MERGED']);
  assert.equal((await lookup.recheck('/w1')).prs[0].state, 'OPEN');
  assert.deepEqual([calls, cached()], [2, 'OPEN']);
  mode = 'offline';
  assert.equal(await lookup.recheck('/w1'), null);
  mode = 'hang';
  const began = Date.now();
  assert.equal(await lookup.recheck('/w1', { limit: 50 }), null);
  assert.ok(Date.now() - began < 2_000);
});

test('lookups are batched, cached, retried later and never forget the last answer', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hct-cache-'));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  let clock = NOW;
  let mode = 'ok';
  let running = 0;
  let most = 0;
  const calls = [];
  const run = async (command, args, { input } = {}) => {
    running += 1;
    most = Math.max(most, running);
    await new Promise(resolve => setImmediate(resolve));
    running -= 1;
    if (command === 'git') return fakeGit({ branch: `tsk-${args[1].slice(2)}-x` })(args);
    assert.deepEqual(args, ['api', 'graphql', '--hostname', 'github.com', '--input', '-']);
    const { query, variables } = JSON.parse(input);
    assert.match(query, /^query\([^]*\bclosedAt mergedAt\b/);
    calls.push(Object.keys(variables).length / 3);
    if (mode === 'missing') return reply('', 'ENOENT');
    if (mode === 'limited') return reply('{"errors":[{"type":"RATE_LIMITED","message":"API rate limit exceeded"}]}', 1, 'gh: API rate limit exceeded');
    const data = Object.fromEntries(Array.from({ length: calls.at(-1) }, (_, index) => [`r${index}`, mode === 'partial' && index === 0 ? null : {
      defaultBranchRef: { name: 'main' }, pullRequests: { nodes: [pull(Number(variables[`b${index}`].split('-')[1]), { body: '秘密の本文 TSK-900' })] },
    }]));
    return reply(JSON.stringify({ data }), mode === 'partial' ? 1 : 0);
  };
  const terminals = Array.from({ length: 25 }, (_, index) => terminal(`t${index + 1}`));
  const folders = async found => new Map(found.map(({ address }) => [address, `/w${address.slice(1)}`]));
  const create = () => createLookup({ run, directory, now: () => clock });
  const first = create();
  assert.equal(first.facts(terminals).get('t1').status, 'unchecked');
  const seen = [];
  await first.refresh(terminals, folders, () => seen.push(first.facts(terminals).get('t25').status));
  assert.deepEqual(seen, ['pending', 'pending', 'known']);
  assert.deepEqual(calls, [20, 5]);
  assert.ok(most <= 8, `${most}`);
  assert.equal(first.facts(terminals).get('t7').prs[0].ref, 'acme/shop#7');
  assert.doesNotMatch(fs.readdirSync(directory).map(name => fs.readFileSync(path.join(directory, name), 'utf8')).join(), /秘密/);
  assert.equal(fs.statSync(path.join(directory, fs.readdirSync(directory)[0])).mode & 0o777, 0o600);

  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'hct-cache-'));
  t.after(() => fs.rmSync(copy, { recursive: true }));
  fs.cpSync(directory, copy, { recursive: true });
  clock += 20 * 24 * 60 * 60_000;
  const waiting = createLookup({ run, directory: copy, now: () => clock });
  const interim = [];
  await waiting.refresh(terminals.slice(0, 1), folders, () => interim.push(waiting.facts(terminals).get('t1')));
  assert.deepEqual(interim.map(({ stale, outdated }) => [stale, outdated]), [[true, true], [false, false]]);
  assert.match(compactLinks(buildBoard({ terminals: terminals.slice(0, 1), waits: [], facts: new Map([['t1', interim[0]]]), now: NOW }).roots[0]).join(), /shop#1,TSK-1\?,PR情報が古い/);
  clock -= 20 * 24 * 60 * 60_000;
  assert.equal(calls.pop(), 1);

  const second = create();
  await second.refresh(terminals, folders);
  assert.equal(calls.length, 2);
  for (const failure of ['missing', 'limited']) {
    clock += 11 * 60_000;
    mode = failure;
    await second.refresh(terminals, folders);
    const made = calls.length;
    const fact = second.facts(terminals).get('t7');
    assert.deepEqual([fact.status, fact.stale, fact.failed, fact.prs[0].ref], ['known', true, true, 'acme/shop#7'], failure);
    clock += 30_000;
    await create().refresh(terminals, folders);
    assert.equal(calls.length, made, failure);
  }
  clock += 5 * 60_000;
  await second.refresh(terminals, folders);
  assert.equal(calls.length, 6);
  clock += 6 * 60_000;
  mode = 'partial';
  await second.refresh(terminals, folders);
  assert.deepEqual([second.facts(terminals).get('t1').stale, second.facts(terminals).get('t2').stale], [true, false]);

  fs.rmSync(directory, { recursive: true });
  mode = 'missing';
  const offline = create();
  await offline.refresh(terminals, folders);
  assert.equal(offline.facts(terminals).get('t1').status, 'unknown');
  assert.equal(offline.facts(terminals).get('t1').issue, 'TSK-1');
});

test('cycles and missing parents made by hand do not hide nodes', () => {
  const result = board([node('t1', 'a', 'b', 'idle'), node('t2', 'b', 'a', 'idle'), node('t3', 'c', 'gone', 'idle')]);
  assert.equal(result.roots.length, 3);
  assert.match(result.roots.map(root => root.note).join(), /循環.*循環.*親 gone なし/);
});

test('wait IDs stay complete in an 80-column pane', () => {
  const name = 'shop-billing-api-main2';
  assert.equal(width(name), 22);
  const old = new Date(NOW - 26 * 60 * 60 * 1000);
  const waits = ['review', 'pr', 'ci', 'release-pr', 'release-tag', 'slack'].flatMap(kind => [
    wait(kind, name, { created_at: old }),
    wait(kind, name, { state: 'triggered', updated_at: old }),
  ]);
  const child = node('t2', name, 'lead', 'idle');
  const result = board([node('t1', 'lead', null, 'idle'), child, node('t3', 'lost', null, 'idle')], waits);
  const rows = layoutRows(result, { cols: 76, now: NOW });
  for (const item of result.items.filter(entry => entry.wait)) {
    const { label } = rows.find(row => row.value === item.key);
    assert.ok(label.endsWith(`[${item.wait.short}]`), label);
    assert.ok(width(label) <= 76, label);
    assert.match(label, /shop-bill/);
  }
  assert.match(rows.map(row => row.label).join('\n'), /仕様/);
});

test('an unreachable hc is never shown as an empty board', () => {
  const texts = (terminals, errors) => {
    const result = buildBoard({ terminals, waits: [], now: NOW });
    return JSON.stringify(boardSpec(result, { rows: 24, cols: 80, now: NOW, errors }));
  };
  const never = texts(null, { hc: 'x' });
  assert.match(never, /セッション情報を取得できない/);
  assert.match(never, /あなたの番 0\+\?.*止まっている \?.*動いている \?/);
  assert.doesNotMatch(never, /止まっているものはない|最後に取得/);
  const lost = texts([], { hc: 'x' });
  assert.match(lost, /最後に取得した状態/);
  assert.doesNotMatch(lost, /止まっているものはない/);
  assert.match(texts([], {}), /止まっているものはない/);
});

test('specs match the real component catalog and invalid ones are refused', async () => {
  const catalog = await loadCatalog();
  const result = board([node('t1', 'a', null, 'blocked', { kind: 'auth', msg: '\u001b]0;x\u0007login' })], [wait('review', 'gone')]);
  const spec = boardSpec(result, { rows: 24, cols: 80, now: NOW, notice: 'n', errors: { hc: 'x' } });
  validateSpec(spec, catalog);
  assert.doesNotMatch(JSON.stringify(spec), /\\u001b/);
  const detail = validateSpec(detailSpec(result.items.find(item => item.wait), { cols: 80 }), catalog);
  assert.match(JSON.stringify(detail), /hct ok review-/);
  const targets = indexTargets(result);
  for (const key of ['n:t1', 'e:session:a']) {
    const session = JSON.stringify(validateSpec(detailSpec(targets.get(key), { cols: 80 }), catalog));
    assert.match(session, /hc attach t1"/);
    assert.doesNotMatch(session, /hct ok/);
  }
  validateSpec(boardSpec(board([]), { rows: 24, cols: 80, now: NOW }), catalog);
  const broken = change => { const copy = structuredClone(spec); change(copy); return () => validateSpec(copy, catalog); };
  assert.throws(broken(copy => { copy.elements['list-work'].type = 'Selct'; }), /未知の部品/);
  assert.throws(broken(copy => { copy.elements['list-work'].props.sections[0].entries[0].value = 1; }), /画面の定義が不正/);
  assert.throws(broken(copy => { copy.elements['list-work'].props.sectons = []; }), /未知の属性/);
  assert.throws(broken(copy => { copy.elements.root.children.push('gone'); }), /子 gone/);
});

test('only state-bearing hc events trigger a refresh', () => {
  const event = type => ({ method: 'event', params: { type } });
  for (const type of ['status', 'labels', 'created', 'finished', 'removed', 'lost', 'restarted']) assert.ok(isRelevant(event(type)), type);
  assert.ok(isRelevant({ method: 'missed' }));
  for (const type of ['title', 'foreground', 'turn', 'doc']) assert.ok(!isRelevant(event(type)), type);
  assert.ok(!isRelevant({ method: 'heartbeat' }));
  assert.equal(socketPath({ XDG_RUNTIME_DIR: '/r', HC_SESSION: 's' }), '/r/herdr-core/s.sock');
});
