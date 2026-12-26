import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildBoard, filterBoard, hideUnmanaged } from '../src/board.mjs';
import { serializeDependencies } from '../src/dependencies.mjs';
import { expand, sameWork, workTarget } from '../src/kinds.mjs';
import { plainText } from '../src/layout.mjs';
import { indexTargets } from '../src/sections.mjs';
import { parseFilters } from '../src/links.mjs';
import { boardSpec, detailSpec, loadCatalog, validateSpec } from '../src/spec.mjs';
import { width } from '../src/text.mjs';
import { buildWait } from '../src/waits.mjs';
import { layoutRows, targetOf } from './hct-rows.mjs';

const NOW = new Date(2026, 11, 25, 12, 0).getTime();
const settled = (extra = {}) => ({ status: 'known', issue: null, teams: new Set(), prs: [], checked: null, stale: false, ...extra });
const detected = (number, extra = {}) => settled({
  prs: [{ ref: `acme/shop#${number}`, url: 'https://github.com/acme/shop', state: 'OPEN', issues: { supported: [], bare: [], teams: [] } }], ...extra,
});

const session = (address, slug, labels = {}, extra = {}) => ({
  address, name: slug || address, parent: null, state: 'live', cwd: '/w/repo', labels: { ...(slug ? { 'tree.slug': slug } : {}), ...labels },
  status: { state: 'idle', app: 'codex', ...extra.status }, status_ms: NOW - 60_000, created_ms: NOW, ...(extra.parent ? { parent: extra.parent } : {}),
});
let serial = 0;
const wait = (kind, reference, slug, extra = {}) => {
  serial += 1;
  return { ...buildWait({ kind, reference, instruction: 'next', slug, now: new Date(NOW - 60_000 + serial) }), wait_id: `me/${slug}/${kind}-w${serial}`, owner: 'me', ...extra };
};
const generic = (id, waitingFor, extra = {}) => ({
  wait_id: `x/${id}`, owner: 'me', state: 'waiting', waiting_for: waitingFor, then: { target: `session:${id}` }, created_at: new Date(NOW - 1000), ...extra,
});
const board = (terminals, waits, facts = {}) => buildBoard({
  terminals, waits, now: NOW, me: 'me', facts: new Map(terminals.map(({ address }) => [address, facts[address] ?? settled()])),
});
const arrows = result => result.dependencies.edges.map(({ from, to, via, cycle }) => `${from.name ?? 'external'} ${via ?? '-'} ${to.name}${cycle ? ' cycle' : ''}`);
const section = (result, options) => {
  const rows = layoutRows(result, { cols: 76, now: NOW, ...options }).map(row => row.label);
  const start = rows.indexOf('── 依存 ──');
  const end = rows.findIndex((label, index) => index > start && label.startsWith('── ツリー'));
  return start < 0 ? [] : rows.slice(start + 1, end < 0 ? undefined : end);
};

test('a work reference is a lower-case slug or an issue key', () => {
  assert.equal(workTarget('shop-1234').ref, 'work:shop-1234');
  assert.equal(workTarget('work:api').ref, 'work:api');
  assert.equal(workTarget('TSK-711').ref, 'issue:TSK-711');
  assert.equal(workTarget('issue:tsk-711').ref, 'issue:TSK-711');
  assert.equal(workTarget('https://linear.app/Acme/issue/tsk-711/title').ref, 'issue:acme/TSK-711');
  assert.equal(workTarget('acme/TSK-711').ref, 'issue:acme/TSK-711');
  assert.deepEqual([['issue:acme/A-1', 'issue:beta/A-1'], ['issue:acme/A-1', 'issue:A-1'], ['issue:A-1', 'issue:A-2'], ['work:a', 'work:a']].map(([a, b]) => sameWork(a, b)), [false, true, false, true]);
  for (const bad of ['t12', 'A b', 'acme/shop#1', 'work:TSK-1', 'api*']) assert.throws(() => workTarget(bad), error => error.exitCode === 2, bad);
  assert.deepEqual(expand('work', 'api').waitingFor.any.map(leaf => [leaf.event, leaf.actor]), [['work.done', 'agent'], ['work.cancelled', 'agent']]);
});

test('the session responsible for a pull request, an issue or a slug blocks the waiting one', () => {
  const terminals = [
    session('t1', 'manual', { 'link.pr': 'Acme/Shop#1', 'link.issue': 'TSK-1' }), session('t2', 'auto'),
    session('t3', 'child', {}, { parent: 't1' }), session('t4', 'guess'), session('t5', 'web'),
  ];
  const facts = { t2: detected(2), t4: settled({ issue: 'ZOO-9' }) };
  const edges = (...waits) => arrows(board(terminals, waits, facts));
  assert.deepEqual(edges(wait('pr', 'acme/shop#1', 'web')), ['manual pr web']);
  assert.deepEqual(edges(wait('ci', 'acme/shop#2', 'web')), ['auto pr web']);
  assert.deepEqual(edges(wait('release-pr', 'acme/shop#2', 'web')), ['auto pr web']);
  assert.deepEqual(edges(wait('work', 'TSK-1', 'web')), ['manual issue web']);
  assert.deepEqual(edges(wait('work', 'auto', 'web')), ['auto slug web']);
  assert.deepEqual(edges(wait('work', 'ZOO-9', 'web')), ['external - web']);
  assert.deepEqual(edges(wait('pr', 'acme/shop#1', 'child')), ['manual pr child']);
  assert.deepEqual(edges(wait('pr', 'acme/shop#1', 'manual')), ['external - manual']);
  assert.deepEqual(edges(wait('review', 'https://github.com/acme/shop/pull/1', 'web')), ['external - web']);
  for (const change of [{ state: 'triggered' }, { recurring: true }]) assert.deepEqual(edges(wait('pr', 'acme/shop#1', 'web', change)), []);
});

test('every qualifying session is shown, but sessions sharing one pull request do not block each other', () => {
  const twins = [session('t1', 'a'), session('t2', 'b'), session('t3', 'web')];
  const facts = { t1: detected(1), t2: detected(1) };
  assert.deepEqual(arrows(board(twins, [wait('pr', 'acme/shop#1', 'web')], facts)), ['a pr web', 'b pr web']);
  const shared = board(twins, [wait('ci', 'acme/shop#1', 'a'), wait('ci', 'acme/shop#1', 'b')], facts);
  assert.deepEqual(arrows(shared), ['external - a', 'external - b']);
  assert.match(section(shared)[0], /^PR shop#1 {2}2件が待つ/);
});

test('produces links waits, and alternatives of one any are one blocker', () => {
  const any = (...events) => ({ any: events.map(event => ({ event, ref: 'build:x', actor: 'external' })) });
  const maker = generic('maker', { event: 'go', ref: 'approval:x', actor: 'human' }, { produces: [{ event: 'build.done', ref: 'build:*' }, null, 1] });
  const result = board([session('t1', 'maker'), session('t2', 'user')], [maker, generic('user', any('build.done', 'build.failed'))]);
  assert.deepEqual(arrows(result), ['external - maker', 'maker produces user']);
  assert.match(section(result)[0], /2件が待つ/);
  assert.equal(board([], [generic('u', any('a', 'b', 'c'))]).dependencies.edges.length, 1);
  assert.equal(board([], [generic('u', { all: [{ event: 'ok', ref: 'approval:a' }, { event: 'ok', ref: 'approval:b' }] })]).dependencies.edges.length, 2);
  assert.deepEqual(arrows(board([session('t1', 'self')], [generic('self', any('build.done'), { produces: [{ event: 'build.done', ref: 'build:x' }] })])), ['external - self']);
  for (const odd of [undefined, null, 'x', {}, { any: [null, 3] }]) board([], [generic('odd', odd, { produces: 'x' })]);
});

test('waits of another owner are shown but their slugs are not ours', () => {
  const terminals = [session('t1', 'api', { 'link.pr': 'acme/shop#1' })];
  const foreign = (kind, reference) => wait(kind, reference, 'api', { owner: 'bob' });
  const result = board(terminals, [foreign('pr', 'acme/shop#1'), foreign('work', 'api')]);
  assert.deepEqual(arrows(result), ['api pr bob/api', 'external - bob/api']);
  assert.match(section(result).join('\n'), /api {2}1件が待つ[^]*→ bob\/api {2}別の所有者/);
});

test('an unknown holder is said to be unknown', () => {
  const terminals = [session('t1', 'a'), session('t2', 'b'), session('t3', 'c')];
  const waits = [wait('pr', 'acme/shop#1', 'a'), wait('pr', 'acme/shop#1', 'b')];
  const uncertain = board(terminals, waits, { t3: { status: 'unknown' } });
  assert.match(section(uncertain)[0], /PR shop#1（担当は未確認）/);
  assert.equal(serializeDependencies(uncertain.dependencies)[0].from.unverified, true);
  assert.doesNotMatch(section(board(terminals, waits))[0], /未確認/);

  const lost = buildBoard({ terminals, waits: null, now: NOW });
  assert.equal(serializeDependencies(lost.dependencies), null);
  assert.ok(layoutRows(lost, { cols: 76, now: NOW }).some(row => /依存 不明（待ち情報を取得できない）/.test(row.label)));
  assert.match(plainText(lost, { cols: 100, now: NOW, errors: { waits: 'x' } }), /依存 不明/);
  const blind = buildBoard({ terminals: null, waits, now: NOW, me: 'me' });
  assert.ok(layoutRows(blind, { cols: 76, now: NOW }).some(row => /依存 不明（セッション情報/.test(row.label)));
});

test('only waits of the same owner produce the work of a slug', () => {
  const maker = owner => generic('maker', { event: 'go', ref: 'approval:x' }, { owner, produces: [{ event: 'work.done', ref: 'work:api' }] });
  const edges = owner => board([session('t1', 'web')], [maker(owner), wait('work', 'api', 'web')]);
  assert.ok(arrows(edges('me')).includes('maker produces web'));
  const foreign = edges('bob');
  assert.ok(!arrows(foreign).some(arrow => / produces /.test(arrow)));
  assert.equal(foreign.items.find(item => item.wait?.kind === 'work').wait.notice, 'api のセッションがない');
});

test('waits without a destination stay separate even with the same subject', () => {
  const same = { subject: '同じ作業', then: undefined };
  const first = generic('one', { event: 'go', ref: 'approval:x' }, { ...same, produces: [{ event: 'build.done', ref: 'build:x' }] });
  const second = generic('two', { event: 'build.done', ref: 'build:x' }, same);
  const result = board([], [second, first]);
  const edge = result.dependencies.edges.find(({ via }) => via === 'produces');
  assert.ok(edge);
  assert.deepEqual([edge.from.waitId, edge.to.waitId], ['x/one', 'x/two']);
  assert.notEqual(edge.from.key, edge.to.key);
  const targets = indexTargets(result);
  assert.equal(targets.get(`d:${edge.key}`).items[0].wait.id, 'x/two');
  const ready = board([], [second, { ...first, state: 'triggered' }]);
  const { from } = ready.dependencies.edges.find(({ via }) => via === 'produces');
  assert.equal(indexTargets(ready).get(`d:${from.key}`).items[0].wait.id, 'x/one');
});

test('a pull request link that could not be checked again does not settle who is responsible', () => {
  const terminals = [session('t1', 'auto'), session('t2', 'web'), session('t3', 'manual', { 'link.pr': 'acme/shop#2' })];
  const failed = { failed: true, stale: true };
  const edges = (reference, fact) => board(terminals, [wait('pr', reference, 'web')], { t1: fact, t3: settled(failed) }).dependencies.edges;
  const view = found => found.map(({ from, via }) => [from.name ?? 'external', via, Boolean(from.unverified)]);
  assert.deepEqual(view(edges('acme/shop#1', detected(1))), [['auto', 'pr', false]]);
  assert.deepEqual(view(edges('acme/shop#1', detected(1, failed))), [['external', null, true]]);
  assert.deepEqual(view(edges('acme/shop#1', settled(failed))), [['external', null, true]]);
  assert.deepEqual(view(edges('acme/shop#2', settled(failed))), [['manual', 'pr', false]]);
});

test('nothing is shown for a single external blocker', () => {
  const result = board([session('t1', 'a')], [wait('release-tag', 'acme/shop@v1', 'a')]);
  assert.deepEqual(section(result), []);
  assert.equal(serializeDependencies(result.dependencies).length, 1);
});

test('each question to the user is its own cause, even when the wording is the same', () => {
  const terminals = [session('t1', 'aa'), session('t2', 'bb'), session('t3', 'cc')];
  const waits = [
    wait('review', '別の確認', 'cc'), wait('review', '計画の確認', 'aa'), wait('review', '計画の確認', 'bb'), wait('review', '計画の確認', 'zz', { owner: 'bob' }),
  ];
  const result = board(terminals, waits);
  assert.deepEqual(section(result), []);
  assert.equal(result.dependencies.edges.length, 4);
  assert.deepEqual(result.items.filter(item => item.tier === 0).map(item => [item.name, item.held]), [['cc', 1], ['aa', 1], ['bb', 1]]);
  const shared = board(terminals, ['aa', 'bb'].map(slug => wait('review', 'https://example.com/plan', slug)));
  assert.match(section(shared)[0], /2件が待つ/);
});

test('a work wait that nobody can end says so', async () => {
  const catalog = await loadCatalog();
  const notices = (terminals, waits, facts) => board(terminals, waits, facts).items.filter(item => item.wait).map(item => item.wait.notice);
  const terminals = [session('t1', 'aa'), session('t2', 'bb', { 'link.issue': 'TSK-1' })];
  const gone = wait('work', 'gone', 'aa');
  assert.deepEqual(notices(terminals, [gone]), ['gone のセッションがない']);
  assert.deepEqual(notices(terminals, [gone, wait('slack', 'C1AB/1700000000.123456', 'gone')]).filter(Boolean), ['gone のセッションがない']);
  assert.deepEqual(notices(terminals, [wait('work', 'TSK-9', 'aa')]), ['担当なし']);
  assert.deepEqual(notices(terminals, [wait('work', 'TSK-9', 'bb')], { t1: { status: 'unknown' } }), ['担当は未確認']);
  for (const quiet of [
    wait('work', 'bb', 'aa'), wait('work', 'TSK-1', 'aa'), wait('work', 'TSK-1', 'bb'), wait('pr', 'acme/shop#1', 'aa'),
    wait('work', 'gone', 'aa', { state: 'triggered' }), wait('work', 'gone', 'zz', { owner: 'bob' }),
  ]) assert.deepEqual(notices(terminals, [quiet]), [''], quiet.wait_id);
  const blind = buildBoard({ terminals: null, waits: [gone], now: NOW, me: 'me' });
  assert.equal(blind.items[0].wait.notice, '');

  const result = board([session('t1', 'aa')], [gone]);
  assert.match(layoutRows(result, { cols: 76, now: NOW })[0].label, /gone のセッションがない gone の完了/);
  const detail = JSON.stringify(validateSpec(detailSpec(targetOf(result, result.items[0]), { cols: 80 }), catalog));
  assert.match(detail, /gone のセッションがない/);
});

const chain = () => {
  const project = (issue, name) => ({ 'link.issue': issue, 'link.project': name });
  const terminals = [
    session('t1', 'pay-api', { ...project('PAY-12', '決済基盤の刷新'), 'link.pr': 'acme/pay#41' }, { status: { state: 'blocked', kind: 'permission' } }),
    session('t2', 'web-checkout', project('WEB-7', '購入画面の改善')), session('t3', 'help-docs', project('DOC-3', 'ヘルプの整備')),
    session('t4', 'mobile', project('APP-5', 'アプリ刷新')), session('t5', 'other', {}, { status: { state: 'blocked', kind: 'permission' } }),
  ];
  const waits = [wait('pr', 'acme/pay#41', 'web-checkout'), wait('work', 'web-checkout', 'help-docs'), wait('work', 'PAY-12', 'mobile')];
  return { terminals, waits };
};

test('a chain is shown end to end with the projects involved', () => {
  const { terminals, waits } = chain();
  const result = board(terminals, waits);
  assert.deepEqual(section(result), [
    'pay-api  3件が待つ  PAY-12  決済基盤の刷新  承認待ち',
    '├ PR pay#41 → web-checkout  WEB-7  購入画面の改善',
    '│ └ 作業の完了 → help-docs  DOC-3  ヘルプの整備',
    '└ PAY-12 の完了 → mobile  APP-5  アプリ刷新',
  ]);
  for (let cols = 36; cols <= 120; cols += 1) {
    const rows = section(result, { cols });
    assert.equal(rows.length, 4);
    for (const row of rows) assert.ok(width(row) <= cols, `${cols}: ${row}`);
    for (const [index, name] of ['pay-api', 'web-checkout', 'help-docs', 'mobile'].entries()) assert.ok(rows[index].includes(name), `${cols}: ${rows[index]}`);
  }
  assert.deepEqual(result.items.filter(item => item.tier === 0).map(item => [item.name, item.held]), [['pay-api', 4], ['other', 1]]);
  assert.deepEqual(serializeDependencies(result.dependencies)[0], {
    from: { type: 'session', address: 't1', slug: 'pay-api', name: 'pay-api', owner: null },
    to: { type: 'session', address: 't2', slug: 'web-checkout', name: 'web-checkout', owner: null },
    via: 'pr', resource: 'pr:acme/pay#41', events: ['pr.approved', 'pr.changes_requested', 'pr.merged', 'pr.closed'], wait: waits[0].wait_id, cycle: false,
  });
});

test('the most blocking chain comes first and a repeated branch is not repeated', () => {
  const terminals = ['a', 'b', 'c', 'd', 'e', 'f'].map((slug, index) => session(`t${index + 1}`, slug));
  const waits = [wait('work', 'e', 'f'), wait('work', 'a', 'b'), wait('work', 'a', 'c'), wait('work', 'b', 'd'), wait('work', 'c', 'd'), wait('work', 'd', 'f')];
  const rows = section(board(terminals, waits));
  assert.match(rows[0], /^a {2}4件が待つ/);
  assert.equal(rows.filter(row => /→ d/.test(row)).length, 2);
  assert.equal(rows.filter(row => /→ d {2}（既出）/.test(row)).length, 1);
  assert.match(rows.at(-2), /^e {2}1件が待つ/);
});

test('cycles end, are flagged and keep what leads into them', () => {
  const terminals = ['a', 'b', 'c', 'd'].map((slug, index) => session(`t${index + 1}`, slug));
  const loop = [wait('work', 'a', 'b'), wait('work', 'b', 'a')];
  const alone = section(board(terminals, loop));
  assert.deepEqual(alone.map(row => row.trimEnd()), ['互いに待っている: a・b', 'a  1件が待つ  作業待ち', '└ 作業の完了 → b', '  └ 作業の完了 → a  （既出）']);
  const led = board(terminals, [...loop, wait('work', 'c', 'a'), wait('work', 'b', 'd')]);
  assert.deepEqual(led.dependencies.edges.map(edge => edge.cycle), [true, true, false, false]);
  const rows = section(led, { cols: 36 });
  assert.equal(rows.filter(row => row.startsWith('互いに待っている')).length, 1);
  assert.match(rows[1], /^c {2}3件が待つ/);
  assert.equal(rows.filter(row => /→/.test(row)).length, 4);
  assert.ok(rows.every(row => width(row) <= 36));
});

test('a very long chain stays readable in a narrow pane', () => {
  const slugs = Array.from({ length: 14 }, (_, index) => `step-${index}`);
  const result = board(slugs.map((slug, index) => session(`t${index + 1}`, slug)), slugs.slice(1).map((slug, index) => wait('work', slugs[index], slug)));
  const rows = section(result, { cols: 36 });
  assert.equal(rows.length, 14);
  rows.forEach((row, index) => assert.ok(width(row) <= 36 && row.includes(`step-${index}`), row));
});

test('rows open the detail of the waiting session, the blocker or the external cause', async () => {
  const catalog = await loadCatalog();
  const { terminals, waits } = chain();
  const loose = session('t9', '', { 'link.pr': 'acme/pay#50' });
  const extra = [wait('pr', 'acme/pay#50', 'other'), wait('slack', 'C1AB/1700000000.123456', 'other'), wait('slack', 'C1AB/1700000000.123456', 'mobile'), wait('work', 'other', 'gone')];
  const result = hideUnmanaged(board([...terminals, loose], [...waits, ...extra]));
  assert.ok(result.roots.every(root => root.address !== 't9'));
  const rows = layoutRows(result, { cols: 76, now: NOW });
  const targets = indexTargets(result);
  const open = pattern => {
    const row = rows.find(({ value, label }) => value.startsWith('d:') && pattern.test(label));
    assert.ok(row, `${pattern}\n${rows.map(({ label }) => label).join('\n')}`);
    return JSON.stringify(validateSpec(detailSpec(targets.get(row.value), { cols: 80 }), catalog));
  };
  for (const { value } of rows.filter(row => row.value.startsWith('d:'))) assert.ok(targets.has(value), value);
  assert.match(open(/^pay-api/), /hc attach t1"/);
  assert.match(open(/→ web-checkout/), /hct ok pr-w[^]*hc attach t2"/);
  assert.match(open(/^t9 /), /hc attach t9"/);
  assert.match(open(/→ gone {2}セッションなし/), /動作中のセッションなし/);
  const external = open(/^Slack C1AB/);
  assert.match(external, /待っている[^]*mobile/);
  assert.doesNotMatch(external, /hc attach/);
  validateSpec(boardSpec(result, { rows: 24, cols: 80, now: NOW }), catalog);
});

test('a filter keeps the chains that touch the selected sessions', () => {
  const { terminals, waits } = chain();
  const more = [session('t6', 'x'), session('t7', 'y')];
  const result = filterBoard(board([...terminals, ...more], [...waits, wait('work', 'x', 'y')]), parseFilters({ issue: ['DOC-3'] }));
  assert.deepEqual(arrows(result), ['pay-api pr web-checkout', 'web-checkout slug help-docs']);
  assert.deepEqual(section(result), [
    'pay-api  3件が待つ（1件は非表示）  PAY-12  決済基盤の刷新  承認待ち',
    '└ PR pay#41 → web-checkout  WEB-7  購入画面の改善',
    '  └ 作業の完了 → help-docs  DOC-3  ヘルプの整備',
  ]);
  for (let cols = 36; cols <= 76; cols += 1) assert.match(section(result, { cols })[0], /^pay-api {2}3件が待つ（1件は非表示）/);
});
