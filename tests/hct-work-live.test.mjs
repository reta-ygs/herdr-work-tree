import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { rpc } from '../src/hc.mjs';
import { hct, hctWith, list, moveTo, openBoard, press, processes, register, shows, sql, succeed, until } from './hct-live-support.mjs';

before(async () => {
  await succeed('adopt', 'coord', '--as', 'coord');
  for (const [name, parent] of [['lead', 'coord'], ['api', 'lead'], ['gate', 'coord']]) await succeed('adopt', name, '--as', name, '--parent', parent);
});

test('work waits end together with hct done, once, and only for that reference', async () => {
  const all = where => sql(`SELECT * OMIT id FROM wait WHERE ext.kind = "work" AND ${where}`);
  const addressOf = async name => (await rpc('terminal.get', { terminal: name })).address;
  await succeed('link', 'lead', '--url', 'https://linear.app/acme/issue/PAY-12');
  const [lead, gate] = await Promise.all(['lead', 'gate'].map(addressOf));

  const refused = await Promise.all([
    hct('wait', 'work', 'gate', '--slug', 'gate', '--then', 'x'),
    hctWith({ HC_TERMINAL_ID: lead }, 'wait', 'work', 'lead', '--then', 'x'),
    hctWith({ HC_TERMINAL_ID: lead }, 'wait', 'work', 'PAY-12', '--then', 'x'),
  ]);
  assert.deepEqual(refused.map(({ code }) => code), [1, 1, 1], JSON.stringify(refused));
  assert.equal((await hct('wait', 'work', 't12', '--slug', 'gate', '--then', 'x')).code, 2);
  assert.deepEqual(all('true'), []);

  const resumed = await hctWith({ HC_TERMINAL_ID: gate }, 'wait', 'work', 'lead', '--then', '続き', '--resume');
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.match(resumed.stdout, /担当: lead\n[^]*hct done lead/);
  const first = /: (\S+)\n/.exec(resumed.stdout)[1];
  const second = await register('work', 'lead', '--slug', 'api', '--then', 'x');
  const issue = await register('work', 'PAY-12', '--slug', 'gate', '--then', 'x');
  const other = await register('work', 'gate', '--slug', 'api', '--then', 'x');
  sql('CREATE wait CONTENT { wait_id: "bob/api/work-1", owner: "bob", state: "waiting", waiting_for: { any: [{ event: "work.done", ref: "work:lead" }] }, ext: { tool: "hct", kind: "work" } }');
  assert.match((await hct('wait', 'work', 'nobody', '--slug', 'gate', '--then', 'x')).stderr, /担当のセッションが見つからない/);
  await succeed('cancel', all('waiting_for.any[0].ref = "work:nobody"')[0].wait_id);

  const edges = async () => (await list()).dependencies.filter(edge => edge.to.owner === null).map(({ from, to, via, wait }) => [from.slug, to.slug, via, wait]);
  assert.deepEqual((await edges()).sort(), [['lead', 'gate', 'slug', first], ['lead', 'api', 'slug', second], ['lead', 'gate', 'issue', issue], ['gate', 'api', 'slug', other]].sort());
  assert.match(await succeed('ls'), /── 依存 ──\n {2}lead {2}\d件が待つ[^]*→ gate[^]*── ツリー ──/);

  await openBoard('chains', 80, 40);
  await shows('chains', /\[作業 \d+\]/);
  await press('chains', 'right', /\[質問 \d+\]/);
  await press('chains', 'right', /lead [^\n]*\d件が待つ[^]*└ ! api/);
  await moveTo('chains', /❯ \S lead [^\n]*\d件が待つ/);
  assert.match(await press('chains', 'enter', /❯ 一覧へ戻る/), new RegExp(`hc attach ${lead}\\b`));
  await press('chains', 'enter', /❯ \S lead [^\n]*\d件が待つ/);
  assert.deepEqual(processes(/hc attach/), []);

  const rename = await hct('adopt', 'lead', '--as', 'renamed');
  assert.notEqual(rename.code, 0);
  assert.equal((await hct('done')).code, 2);
  assert.equal((await hct('done', 'lead', '--outcome', 'merged')).code, 2);
  const mistaken = await hct('done', other);
  assert.equal(mistaken.code, 2);
  assert.match(mistaken.stderr, /hct ok work-\w+ --done/);
  assert.equal((await hct('done', other.split('/').at(-1))).code, 2);

  const results = await Promise.all(Array.from({ length: 4 }, () => hctWith({ HC_TERMINAL_ID: lead }, 'done', '--note', '公開済み')));
  assert.ok(results.every(({ code }) => code === 0), JSON.stringify(results));
  assert.equal(results.map(({ stdout }) => Number(/(\d+)件が再開できる/.exec(stdout)?.[1] ?? 0)).reduce((total, count) => total + count, 0), 2);
  assert.match(results[0].stdout, /hct done PAY-12/);
  const state = id => sql(`SELECT * OMIT id FROM wait WHERE wait_id = "${id}"`)[0];
  assert.deepEqual([first, second, issue, other, 'bob/api/work-1'].map(id => state(id).state), ['triggered', 'triggered', 'waiting', 'waiting', 'waiting']);
  assert.deepEqual([state(first).ext.outcome, state(first).ext.note, state(first).ext.resume.state], ['done', '公開済み', 'pending']);
  const reports = sql('SELECT * OMIT id FROM event WHERE ref = "work:lead"');
  assert.equal(reports.length, 4);
  for (const id of [first, second]) {
    assert.equal(state(id).triggered_by.length, 1);
    assert.ok(reports.some(event => event.event_id === state(id).triggered_by[0]));
  }
  assert.match(await succeed('done', 'lead'), /待っている登録はない/);

  await succeed('done', 'PAY-12', '--outcome', 'cancelled');
  assert.deepEqual([state(issue).state, state(issue).ext.outcome], ['triggered', 'cancelled']);
  await succeed('ok', other);
  assert.equal(state(other).ext.outcome, 'done');
  await shows('chains', /ほかのセッションを止めているものはない/);
  await press('chains', 'ctrl+c', /view exit 0/);
  sql('DELETE wait WHERE wait_id = "bob/api/work-1"');
  assert.deepEqual((await list()).dependencies, []);
  for (const id of [first, second, issue, other]) await succeed('ok', id, '--done');
  await succeed('link', 'lead', '--remove', 'issue');
});

test('work reported as finished is not waited for again by accident', async () => {
  const { address } = await rpc('terminal.get', { terminal: 'quiet' });
  const waiting = () => sql('SELECT * OMIT id FROM wait WHERE ext.kind = "work" AND state = "waiting"');
  const reports = ref => sql(`SELECT * OMIT id FROM event WHERE ref = "${ref}"`).length;
  await succeed('adopt', 'quiet', '--as', 'ci-pipeline');
  const own = await hctWith({ HC_TERMINAL_ID: address }, 'done', '--note', '公開済み');
  assert.equal(own.code, 0, own.stderr);
  assert.match(own.stdout, /ci-pipeline の作業を待っている登録はない/);
  assert.equal(reports('work:ci-pipeline'), 1);

  const late = await hct('wait', 'work', 'ci-pipeline', '--slug', 'gate', '--then', '続き');
  assert.equal(late.code, 0, late.stderr);
  assert.match(late.stdout, /すでに終わっているため登録していない: done（公開済み、[\d:]+）\n次にすること: 続き\n[^]*--again/);
  assert.deepEqual(waiting(), []);
  assert.equal((await hct('wait', 'ci', 'o/r#1', '--slug', 'gate', '--then', 'x', '--again')).code, 2);

  const again = await register('work', 'ci-pipeline', '--slug', 'gate', '--then', '続き', '--again');
  assert.equal(await register('work', 'ci-pipeline', '--slug', 'gate', '--then', '続き'), again);
  const mistaken = again.split('/').at(-1);
  assert.equal((await hct('done', mistaken)).code, 2);
  assert.equal(reports(`work:${mistaken}`), 0);
  assert.match(await succeed('done', 'ci-pipeline', '--outcome', 'cancelled'), /1件が再開できる/);
  assert.match(await succeed('wait', 'work', 'ci-pipeline', '--slug', 'gate', '--then', 'y'), /登録していない: cancelled/);
  assert.match(await succeed('done', 'review-comments'), /待っている登録はない/);
  await succeed('ok', again, '--done');

  await Promise.all(Array.from({ length: 3 }, async (_, index) => {
    await Promise.all([hct('wait', 'work', `race-${index}`, '--slug', 'gate', '--then', 'x'), succeed('done', `race-${index}`)]);
  }));
  assert.deepEqual(waiting(), []);
  for (const { wait_id: id } of sql('SELECT * OMIT id FROM wait WHERE ext.kind = "work" AND state = "triggered"')) await succeed('ok', id, '--done');
  await rpc('terminal.label', { terminal: 'quiet', labels: { 'tree.slug': '', 'tree.parent': '', 'tree.role': '', 'wait.subject': '' } });
});

test('issues of different Linear workspaces end separately', async () => {
  const url = workspace => `https://linear.app/${workspace}/issue/ABC-1/title`;
  const state = id => sql(`SELECT * OMIT id FROM wait WHERE wait_id = "${id}"`)[0].state;
  const acme = await register('work', url('acme'), '--slug', 'gate', '--then', 'x');
  const beta = await register('work', url('beta'), '--slug', 'gate', '--then', 'x');
  const vague = await hct('done', 'ABC-1');
  assert.equal(vague.code, 2);
  assert.match(vague.stderr, /acme\/ABC-1, beta\/ABC-1/);
  assert.deepEqual([state(acme), state(beta)], ['waiting', 'waiting']);
  assert.deepEqual(sql('SELECT * OMIT id FROM event WHERE string::ends_with(ref ?? "", "ABC-1")'), []);

  await succeed('done', url('acme'));
  assert.deepEqual([state(acme), state(beta)], ['triggered', 'waiting']);
  assert.match(await succeed('wait', 'work', 'acme/ABC-1', '--slug', 'api', '--then', 'y'), /登録していない: done/);
  const later = await register('work', url('beta'), '--slug', 'api', '--then', 'y');
  await succeed('done', 'ABC-1');
  assert.deepEqual([state(beta), state(later)], ['triggered', 'triggered']);
  assert.match(await succeed('wait', 'work', 'ABC-1', '--slug', 'api', '--then', 'z'), /登録していない: done/);
  for (const id of [acme, beta, later]) await succeed('ok', id, '--done');
});
