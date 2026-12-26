import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { answer, checkCalls, ghMode, hct, register, sql, succeed } from './hct-live-support.mjs';

const stored = id => sql(`SELECT * OMIT id FROM wait WHERE wait_id = "${id}"`)[0];
const events = type => sql(`SELECT * OMIT id FROM event WHERE type = "${type}" AND string::ends_with(source, "/hct-check")`);
const checks = path.join(process.env.XDG_STATE_HOME, 'hct', 'check.json');
const runCheck = async (...args) => JSON.parse(await succeed('check', '--json', ...args));
const pullRequest = (extra = {}) => ({ pullRequest: { state: 'OPEN', createdAt: '2026-01-01T00:00:00Z', headRefOid: 'c0', author: { login: 'alice' }, reviews: { nodes: [] }, ...extra } });
const mergedAt = time => pullRequest({ state: 'MERGED', mergedAt: time, closedAt: time, mergeCommit: { oid: 'd1' } });

const ago = minutes => new Date(Date.now() - minutes * 60_000).toISOString();
const observedAgo = (id, minutes) => sql(`UPDATE wait SET baseline.observed_at = time::now() - ${minutes}m WHERE wait_id = "${id}"`);
const seenAgo = (id, tag, minutes) => {
  const found = JSON.parse(fs.readFileSync(checks, 'utf8'));
  found.waits[id].seen[tag] = Date.now() - minutes * 60_000;
  fs.writeFileSync(checks, JSON.stringify(found));
};

test('a release waits for the Actions of its merge commit', async () => {
  const id = await register('release-pr', 'acme/api#9', '--slug', 'gate', '--then', 'x');
  const merged = new Date(Date.now() - 1000).toISOString();
  const run = extra => ({ id: 1, run_attempt: 1, workflow_id: 1, event: 'push', head_branch: 'main', status: 'completed', conclusion: 'failure', created_at: merged, updated_at: merged, ...extra });
  answer({ 'acme/api#9': mergedAt(merged), 'runs:d1': [run({ status: 'in_progress', conclusion: null })] });
  assert.deepEqual((await runCheck()).triggered, []);
  answer({ 'acme/api#9': mergedAt(merged), 'runs:d1': [run()] });
  assert.deepEqual((await runCheck()).triggered, []);
  sql(`UPDATE wait SET baseline.observed_at = time::now() - 2h WHERE wait_id = "${id}"`);
  const earlier = new Date(Date.now() - 3_600_000).toISOString();
  answer({ 'acme/api#9': mergedAt(earlier), 'runs:d1': [run({ created_at: earlier, updated_at: earlier })] });
  assert.deepEqual((await runCheck()).triggered, [{ id, outcome: 'failed' }]);
  await succeed('ok', id, '--done');
});

test('a wildcard registered without the known tags still finds a new tag on an old commit', async () => {
  const minutes = value => new Date(Date.now() + value * 60_000).toISOString();
  const tag = (name, sha) => ({ name, target: { __typename: 'Commit', oid: sha, committedDate: minutes(-600) } });
  const run = (name, sha, created) => ({ [`runs:${sha}`]: [{ id: 1, run_attempt: 1, workflow_id: 1, event: 'push', head_branch: name, status: 'completed', conclusion: 'success', created_at: minutes(created), updated_at: minutes(created + 1) }] });
  const refs = (...nodes) => ({ 'acme/lib@v1.': { refs: { nodes } } });
  fs.writeFileSync(ghMode, 'offline');
  const id = await register('release-tag', 'acme/lib@v1.*', '--slug', 'gate', '--then', 'x');
  fs.writeFileSync(ghMode, 'ok');
  fs.rmSync(checks, { force: true });
  sql(`UPDATE wait SET baseline.observed_at = time::now() - 1h WHERE wait_id = "${id}"`);

  answer({ ...refs(tag('v1.2', 'e2'), tag('v1.1', 'e1'), tag('v1.0', 'e0')), ...run('v1.1', 'e1', -500), 'release:v1.0': minutes(-500) });
  assert.deepEqual((await runCheck()).triggered, []);
  assert.match(await succeed('ls'), /登録時のタグが不明。v1\.2 が新しければ hct ok/);
  assert.deepEqual(JSON.parse(fs.readFileSync(checks, 'utf8')).waits[id].tags, { names: ['v1.2', 'v1.1', 'v1.0'], open: ['v1.2'] });

  const known = [tag('v1.2', 'e2'), tag('v1.1', 'e1'), tag('v1.0', 'e0')];
  answer({ ...refs(tag('v1.3', 'e3'), ...known) });
  assert.deepEqual((await runCheck()).triggered, []);
  assert.equal(JSON.parse(fs.readFileSync(checks, 'utf8')).waits[id].notice, 'Actions の開始待ち');
  answer({ ...refs(...known), ...run('v1.2', 'e2', -30) });
  assert.deepEqual((await runCheck()).triggered, [{ id, outcome: 'published' }]);
  assert.equal(stored(id).ext.note.startsWith('v1.2: '), true);
  await succeed('ok', id, '--done');
  answer({});
});

test('every new tag of a wildcard is looked at even when nothing changes', async () => {
  const minutes = value => new Date(Date.now() + value * 60_000).toISOString();
  const id = await register('release-tag', 'acme/many@v1.*', '--slug', 'gate', '--then', 'x');
  assert.deepEqual(stored(id).baseline.tags, []);
  sql(`UPDATE wait SET baseline.observed_at = time::now() - 1h WHERE wait_id = "${id}"`);
  const names = Array.from({ length: 7 }, (_, index) => `v1.${7 - index}`);
  const running = name => ({ id: 1, run_attempt: 1, workflow_id: 1, event: 'push', head_branch: name, status: 'in_progress', conclusion: null, created_at: minutes(-20), updated_at: minutes(-10) });
  answer({
    'acme/many@v1.': { refs: { nodes: names.map(name => ({ name, target: { __typename: 'Commit', oid: `f${name}`, committedDate: minutes(-30) } })) } },
    ...Object.fromEntries(names.map(name => [`runs:f${name}`, [running(name)]])),
    'runs:fv1.7': [{ ...running('v1.7'), status: 'completed', conclusion: 'success' }],
  });
  const calls = checkCalls();
  assert.deepEqual((await runCheck()).triggered, []);
  assert.equal(checkCalls() - calls, 6);
  assert.deepEqual((await runCheck()).triggered, [{ id, outcome: 'published' }]);
  assert.equal(checkCalls() - calls, 12);
  assert.match(stored(id).ext.note, /^v1\.7: /);
  await succeed('ok', id, '--done');
  answer({});
});

test('a tag without Actions has one completion time for every wait', async () => {
  const minutes = value => new Date(Date.now() + value * 60_000).toISOString();
  const wait = title => register('release-tag', 'acme/quiet@v3.0', '--slug', 'gate', '--then', title);
  const state = () => JSON.parse(fs.readFileSync(checks, 'utf8'));
  const sawAt = (id, ago) => {
    const found = state();
    found.waits[id].seen['v3.0'] = Date.now() - ago * 60_000;
    fs.writeFileSync(checks, JSON.stringify(found));
  };
  answer({ 'acme/quiet@refs/tags/v3.0': { ref: { name: 'v3.0', target: { __typename: 'Commit', oid: 'q3', committedDate: minutes(-600) } } } });
  const first = await wait('最初');
  const early = await wait('同時');
  assert.deepEqual((await runCheck()).triggered, []);
  sawAt(first, 11);
  sql(`UPDATE wait SET baseline.observed_at = time::now() - 1h WHERE wait_id = "${first}"`);
  assert.deepEqual((await runCheck()).triggered, [{ id: first, outcome: 'published' }]);
  assert.match(await succeed('ls'), /登録前に終わっていた（published）/);
  assert.equal(stored(early).state, 'waiting');
  sql(`UPDATE wait SET baseline.observed_at = time::now() - 1h WHERE wait_id = "${early}"`);
  assert.deepEqual((await runCheck()).triggered, [{ id: early, outcome: 'published' }]);
  assert.deepEqual(stored(early).triggered_by, stored(first).triggered_by);

  assert.match(await succeed('wait', 'release-tag', 'acme/quiet@v3.0', '--slug', 'gate', '--then', '後から'), /すでに終わっているため登録していない: published/);
  fs.writeFileSync(ghMode, 'offline');
  const late = await wait('確認できずに登録');
  fs.writeFileSync(ghMode, 'ok');
  fs.rmSync(checks, { force: true });
  assert.deepEqual((await runCheck()).triggered, []);
  sawAt(late, 11);
  assert.deepEqual((await runCheck()).triggered, []);
  assert.equal(stored(late).state, 'waiting');
  assert.match(await succeed('ls'), /登録前に終わっていた（published）/);
  assert.equal(events('release.published').filter(({ ref }) => ref === 'release:acme/quiet@v3.0').length, 1);
  for (const id of [first, early]) await succeed('ok', id, '--done');
  await succeed('cancel', late);
  answer({});
});

test('a release that was rerun is reported with its current result', async () => {
  const show = extra => answer({
    'acme/a@refs/tags/v1': { ref: { name: 'v1', target: { __typename: 'Commit', oid: 'a1', committedDate: ago(600) } } },
    'runs:a1': [{ id: 1, run_attempt: 1, workflow_id: 1, event: 'push', head_branch: 'main', status: 'completed', conclusion: 'failure', created_at: ago(200), updated_at: ago(150), ...extra }],
  });
  const wait = title => register('release-tag', 'acme/a@v1', '--slug', 'gate', '--then', title);
  show({ status: 'in_progress', conclusion: null });
  const first = await wait('最初');
  observedAgo(first, 190);
  await runCheck();
  seenAgo(first, 'v1', 180);
  show();
  assert.deepEqual((await runCheck()).triggered, [{ id: first, outcome: 'failed' }]);
  assert.match(await succeed('wait', 'release-tag', 'acme/a@v1', '--slug', 'gate', '--then', '失敗のまま'), /登録していない: failed/);

  const rerun = { run_attempt: 2, conclusion: 'success', updated_at: ago(50) };
  show({ ...rerun, status: 'in_progress', conclusion: null });
  const second = await wait('再実行');
  observedAgo(second, 100);
  await runCheck();
  seenAgo(second, 'v1', 95);
  show(rerun);
  assert.match(await succeed('wait', 'release-tag', 'acme/a@v1', '--slug', 'gate', '--then', '記録前'), /登録していない: published/);
  assert.deepEqual((await runCheck()).triggered, [{ id: second, outcome: 'published' }]);
  assert.match(await succeed('wait', 'release-tag', 'acme/a@v1', '--slug', 'gate', '--then', '記録後'), /登録していない: published/);
  for (const id of [first, second]) await succeed('ok', id, '--done');
  answer({});
});

test('a tag created again on the same commit triggers the waits registered without it', async () => {
  const tag = { name: 'v1', target: { __typename: 'Commit', oid: 'c1', committedDate: ago(600) } };
  const show = () => answer({ 'acme/c@refs/tags/v1': { ref: tag }, 'acme/c@v': { refs: { nodes: [tag] } } });
  const wait = (title, reference = 'acme/c@v1') => register('release-tag', reference, '--slug', 'gate', '--then', title);
  show();
  const first = await wait('最初');
  assert.equal(stored(first).baseline.tag_sha, 'c1');
  observedAgo(first, 190);
  await runCheck();
  seenAgo(first, 'v1', 180);
  assert.deepEqual((await runCheck()).triggered, [{ id: first, outcome: 'published' }]);
  answer({});
  const again = [await wait('作り直し'), await wait('一致するタグ', 'acme/c@v*')];
  assert.deepEqual([stored(again[0]).baseline.tag_sha, stored(again[1]).baseline.tags], ['', []]);
  for (const id of again) observedAgo(id, 100);
  assert.deepEqual((await runCheck()).triggered, []);
  show();
  assert.deepEqual((await runCheck()).triggered, []);
  seenAgo(again[0], 'v1', 50);
  assert.deepEqual((await runCheck()).triggered, again.map(id => ({ id, outcome: 'published' })));
  assert.notDeepEqual(stored(again[0]).triggered_by, stored(first).triggered_by);
  assert.deepEqual(stored(again[1]).triggered_by, stored(again[0]).triggered_by);
  assert.match(await succeed('wait', 'release-tag', 'acme/c@v1', '--slug', 'gate', '--then', '後から'), /登録していない: published/);
  for (const id of [first, ...again]) await succeed('ok', id, '--done');
  answer({});
});
