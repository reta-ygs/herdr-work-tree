import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  answer, checkCalls, gh, ghMode, hct, hctWith, list, openBoard, press, register,
  report, screen, shows, sql, succeed, until, work,
} from './hct-live-support.mjs';

const stored = id => sql(`SELECT * OMIT id FROM wait WHERE wait_id = "${id}"`)[0];
const events = type => sql(`SELECT * OMIT id FROM event WHERE type = "${type}" AND string::ends_with(source, "/hct-check")`);
const checks = path.join(process.env.XDG_STATE_HOME, 'hct', 'check.json');
const runCheck = async (...args) => JSON.parse(await succeed('check', '--json', ...args));
const soon = () => new Date(Date.now() + 2_000).toISOString();
const pullRequest = (extra = {}) => ({ pullRequest: { state: 'OPEN', createdAt: '2026-01-01T00:00:00Z', headRefOid: 'c0', author: { login: 'alice' }, reviews: { nodes: [] }, ...extra } });
const mergedAt = time => pullRequest({ state: 'MERGED', mergedAt: time, closedAt: time, mergeCommit: { oid: 'd1' } });

test('a check without GitHub waits calls nothing and writes nothing', async () => {
  const id = await register('review', '文章', '--slug', 'gate', '--then', 'x');
  const slack = await register('slack', 'C1AB/1700000000.123456', '--slug', 'gate', '--then', 'x');
  const before = checkCalls();
  fs.rmSync(checks, { force: true });
  assert.deepEqual(await runCheck(), { checked: 0, triggered: [], unresolved: [], resumed: [], restored: [], released: [], error: null });
  assert.equal(await succeed('check', '--scheduled'), '');
  assert.deepEqual([checkCalls(), fs.existsSync(checks)], [before, false]);
  for (const wait of [id, slack]) await succeed('cancel', wait);
});

test('a merged pull request triggers its waits exactly once', async () => {
  const id = await register('pr', 'acme/api#7', '--slug', 'gate', '--then', 'マージ後の作業');
  const other = await register('pr', 'acme/api#7', '--slug', 'lead', '--then', '別の作業');
  assert.deepEqual([stored(id).baseline.pr_state, stored(id).baseline.review_id, stored(id).then.mode], ['open', 0, 'notify']);
  assert.deepEqual((await runCheck()).triggered, []);
  const time = soon();
  answer({ 'acme/api#7': mergedAt(time) });
  const reports = await Promise.all(Array.from({ length: 5 }, () => hct('check', '--json')));
  assert.ok(reports.every(report => report.code === 0), JSON.stringify(reports));
  assert.deepEqual(reports.flatMap(report => JSON.parse(report.stdout).triggered.map(entry => entry.id)).sort(), [id, other].sort());
  const [event, ...rest] = events('pr.merged');
  assert.deepEqual([rest, event.time, event.ref, event.payload.outcome], [[], time, 'pr:acme/api#7', 'merged']);
  for (const wait of [id, other]) assert.deepEqual([stored(wait).state, stored(wait).triggered_by, stored(wait).ext.outcome], ['triggered', [event.event_id], 'merged']);
  assert.deepEqual((await runCheck()).triggered, []);
  assert.equal(events('pr.merged').length, 1);
  assert.equal((await list()).items.find(item => item.wait?.id === id).category, 'resumable');
  for (const wait of [id, other]) await succeed('ok', wait, '--done');
  const again = await hct('wait', 'pr', 'acme/api#7', '--slug', 'gate', '--then', '次');
  assert.deepEqual([again.code, /すでに終わっているため登録していない: merged/.test(again.stdout)], [0, true]);
  assert.equal(sql('SELECT * OMIT id FROM wait WHERE then.instruction = "次"').length, 0);
});

test('a check and hct ok racing leave one outcome', async () => {
  const id = await register('pr', 'acme/api#8', '--slug', 'gate', '--then', 'x');
  answer({ 'acme/api#8': mergedAt(soon()) });
  await Promise.all([hct('check'), hct('ok', id, '--outcome', 'closed'), hct('check')]);
  const { state, triggered_by: by, ext } = stored(id);
  assert.deepEqual([state, by.length], ['triggered', 1]);
  assert.equal(sql(`SELECT * OMIT id FROM event WHERE event_id = "${by[0]}"`)[0].payload.outcome, ext.outcome);
  await succeed('ok', id, '--done');
});

const ago = minutes => new Date(Date.now() - minutes * 60_000).toISOString();
const observedAgo = (id, minutes) => sql(`UPDATE wait SET baseline.observed_at = time::now() - ${minutes}m WHERE wait_id = "${id}"`);
const seenAgo = (id, tag, minutes) => {
  const found = JSON.parse(fs.readFileSync(checks, 'utf8'));
  found.waits[id].seen[tag] = Date.now() - minutes * 60_000;
  fs.writeFileSync(checks, JSON.stringify(found));
};

test('a check run that fails again in place triggers a second wait', async () => {
  const show = run => {
    const checkSuite = { databaseId: 70, createdAt: ago(200), app: { slug: 'x' } };
    const context = { __typename: 'CheckRun', databaseId: 77, name: 'test', startedAt: ago(200), checkSuite, ...run };
    const commit = { oid: 'b1', statusCheckRollup: { contexts: { nodes: [context] } }, checkSuites: { nodes: [] } };
    answer({ 'acme/b#1': { pullRequest: { createdAt: ago(300), headRefOid: 'b1', commits: { nodes: [{ commit }] } } } });
  };
  const wait = title => register('ci', 'acme/b#1', '--slug', 'gate', '--then', title);
  const running = { status: 'IN_PROGRESS', conclusion: null, completedAt: null };
  show(running);
  const first = await wait('最初');
  observedAgo(first, 190);
  show({ status: 'COMPLETED', conclusion: 'FAILURE', completedAt: ago(150) });
  assert.deepEqual((await runCheck()).triggered, [{ id: first, outcome: 'failed' }]);
  show(running);
  const second = await wait('再実行');
  observedAgo(second, 100);
  assert.deepEqual((await runCheck()).triggered, []);
  show({ status: 'COMPLETED', conclusion: 'FAILURE', completedAt: ago(50) });
  assert.deepEqual((await runCheck()).triggered, [{ id: second, outcome: 'failed' }]);
  assert.notDeepEqual(stored(second).triggered_by, stored(first).triggered_by);
  for (const id of [first, second]) await succeed('ok', id, '--done');
  answer({});
});

test('a wait refused by the store stays on the board', async () => {
  const wait = title => register('release-tag', 'acme/d@v1', '--slug', 'gate', '--then', title);
  answer({ 'acme/d@refs/tags/v1': { ref: { name: 'v1', target: { __typename: 'Commit', oid: 'd9', committedDate: ago(600) } } } });
  const first = await wait('最初');
  observedAgo(first, 190);
  await runCheck();
  seenAgo(first, 'v1', 180);
  assert.deepEqual((await runCheck()).triggered, [{ id: first, outcome: 'published' }]);
  sql(`UPDATE event SET source = "hidden" WHERE event_id = "${stored(first).triggered_by[0]}"`);
  const second = await wait('同時');
  observedAgo(second, 30);
  await runCheck();
  seenAgo(second, 'v1', 20);
  for (let round = 0; round < 2; round += 1) {
    assert.deepEqual((await runCheck()).triggered, []);
    const entry = JSON.parse(fs.readFileSync(checks, 'utf8')).waits[second];
    assert.match(entry.notice, /登録前に終わっていた（published）/);
    assert.ok(entry.seen.v1 < Date.now() - 19 * 60_000);
  }
  assert.equal(stored(second).state, 'waiting');
  await succeed('cancel', second);
  await succeed('ok', first, '--done');
  answer({});
});

test('a failing scheduled check names no wait in its log', async () => {
  const id = await register('pr', 'acme/api#12', '--slug', 'gate', '--then', 'x');
  answer({ 'acme/api#12': mergedAt(soon()) });
  sql('DEFINE EVENT boom ON TABLE wait WHEN true THEN { THROW "boom " + $after.wait_id }');
  const manual = await hct('check');
  const scheduled = await hct('check', '--scheduled');
  sql('REMOVE EVENT boom ON TABLE wait');
  assert.deepEqual([manual.code, manual.stderr.includes(id)], [1, true]);
  assert.deepEqual(scheduled, { code: 1, stdout: '', stderr: 'hct: 待ち情報の保存先でエラー。詳しくは hct check で確認する\n' });
  const lost = await hctWith({ AGENT_WAIT_GRAPH_SURREAL_ENDPOINT: 'http://127.0.0.1:9' }, 'check', '--scheduled');
  assert.deepEqual([lost.code, lost.stderr], [1, 'hct: 待ち情報の保存先に接続できない。詳しくは hct check で確認する\n']);
  await succeed('cancel', id);
  answer({});
});

test('a source that cannot be read never ends a wait and is shown', async () => {
  fs.writeFileSync(ghMode, 'offline');
  const { code, stdout, stderr } = await hct('wait', 'pr', 'acme/api#10', '--slug', 'gate', '--then', 'x');
  assert.equal(code, 0);
  assert.match(stderr, /GitHub を確認できないまま登録する/);
  const id = /: (\S+)\n/.exec(stdout)[1];
  assert.deepEqual(Object.keys(stored(id).baseline), ['observed_at']);
  assert.match((await runCheck()).error, /接続できない/);
  assert.match(await succeed('ls'), /GitHub を自動確認できない: GitHub に接続できない/);
  const calls = checkCalls();
  await runCheck('--scheduled');
  assert.equal(checkCalls(), calls);
  fs.writeFileSync(ghMode, 'limited');
  assert.match((await runCheck()).error, /レート制限/);
  await runCheck();
  assert.equal(checkCalls(), calls + 1);

  fs.rmSync(checks);
  fs.writeFileSync(ghMode, 'ok');
  answer({ 'acme/api#10': null });
  assert.deepEqual((await runCheck()).unresolved, [{ id, reason: '見つからないか、権限がない' }]);
  assert.match(await succeed('ls'), /確認できない（見つからないか、権限がない）/);
  const made = checkCalls();
  await runCheck('--scheduled');
  assert.equal(checkCalls(), made);

  answer({ 'acme/api#10': mergedAt('2026-01-02T00:00:00Z') });
  assert.deepEqual((await runCheck()).triggered, []);
  assert.match(await succeed('ls'), /登録前に終わっていた（merged）/);
  assert.equal(stored(id).state, 'waiting');
  const missing = await hctWith({ PATH: process.env.PATH.replace(`${gh}:`, ''), GH_CONFIG_DIR: path.join(work, 'none') }, 'wait', 'pr', 'acme/api#11', '--slug', 'gate', '--then', 'y');
  assert.match(missing.stderr, /確認できないまま/);
  sql('DELETE wait WHERE then.instruction = "y"');
  await succeed('cancel', id);
});

test('an open board shows a finished check at once', async () => {
  answer({});
  const id = await register('pr', 'acme/api#30', '--slug', 'gone', '--then', '盤面に出る');
  await openBoard('watching');
  await shows('watching', /◔ gone[^\n]*\n +セッションなし/);
  answer({ 'acme/api#30': null });
  await succeed('check');
  await until(async () => /確認できない/.test(await screen('watching')), '確認できない', 3_000);
  answer({ 'acme/api#30': mergedAt(soon()) });
  await succeed('check');
  await until(async () => /▸ gone[^\n]*\n[^\n]*次: 盤面/.test(await screen('watching')), '再開できる', 3_000);
  await press('watching', 'ctrl+c', /view exit 0/);
  await succeed('ok', id, '--done');
  answer({});
});

test('a merge-only wait outlives the approval', async () => {
  answer({});
  const any = await register('pr', 'acme/api#40', '--slug', 'gone', '--then', '同じ指示');
  const merge = await register('pr', 'acme/api#40', '--merged', '--slug', 'gone', '--then', '同じ指示');
  assert.notEqual(any, merge);
  const approval = {
    databaseId: 900, state: 'APPROVED', submittedAt: soon(), authorAssociation: 'MEMBER', authorCanPushToRepository: true,
    author: { __typename: 'User', login: 'bob' },
  };
  answer({ 'acme/api#40': { pullRequest: { state: 'OPEN', createdAt: '2026-01-01T00:00:00Z', headRefOid: 'c0', author: { login: 'alice' }, reviews: { nodes: [approval] } } } });
  await succeed('check');
  assert.deepEqual([stored(any).ext.outcome, stored(merge).state], ['approved', 'waiting']);
  answer({ 'acme/api#40': mergedAt(soon()) });
  await until(async () => {
    await succeed('check');
    return stored(merge).ext.outcome === 'merged';
  }, 'マージで終わる');
  for (const id of [any, merge]) await succeed('ok', id, '--done');
  answer({});
});
