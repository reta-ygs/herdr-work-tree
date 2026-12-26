import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { rpc } from '../src/hc.mjs';
import { hct, hctWith, list, register, sql, succeed } from './hct-live-support.mjs';

before(async () => { await succeed('adopt', 'gate', '--as', 'gate'); });

test('waits store hostile text verbatim and follow the lifecycle once', async () => {
  const hostile = '"; DELETE wait; \\ ` $x\n行2';
  const id = await register('review', '仕様: "締め日"; REMOVE TABLE wait', '--slug', 'gate', '--then', hostile);
  assert.equal(await register('review', '仕様: "締め日"; REMOVE TABLE wait', '--slug', 'gate', '--then', hostile), id);
  const [stored] = sql('SELECT * OMIT id FROM wait');
  assert.equal(stored.then.instruction, hostile);
  assert.equal(stored.then.target, 'session:gate');
  assert.deepEqual(stored.baseline, { observed_at: stored.created_at });
  assert.deepEqual(Object.keys(stored.ext).sort(), ['kind', 'origin', 'tool']);
  assert.equal((await list()).items.find(item => item.wait).category, 'human');

  const results = await Promise.all(Array.from({ length: 6 }, (_, index) => hct('ok', id, '--note', `n${index}`)));
  assert.ok(results.every(result => result.code === 0), JSON.stringify(results));
  assert.equal(results.filter(result => result.stdout.startsWith('再開できる')).length, 1);
  assert.equal(sql('SELECT * OMIT id FROM event').length, 1);
  const [triggered] = sql('SELECT * OMIT id FROM wait');
  assert.equal(triggered.state, 'triggered');
  assert.deepEqual(triggered.triggered_by, [sql('SELECT * OMIT id FROM event')[0].event_id]);
  assert.equal((await hct('ok', id, '--outcome', 'rejected')).code, 1);
  await succeed('ok', id, '--done');
  await succeed('ok', id, '--done');
  assert.equal((await hct('cancel', id)).code, 1);
  assert.equal(sql('SELECT * OMIT id FROM wait')[0].state, 'resolved');
});

test('concurrent ok and cancel leave one consistent result', async () => {
  const id = await register('ci', 'o/r#1', '--slug', 'gate', '--then', 'x');
  assert.equal((await hct('ok', id, '--done')).code, 1);
  await Promise.all([hct('cancel', id), hct('ok', id), hct('cancel', id), hct('ok', id)]);
  const [stored] = sql('SELECT * OMIT id FROM wait WHERE ext.kind = "ci"');
  assert.equal(stored.state, 'cancelled');
  assert.equal(sql('SELECT * OMIT id FROM event WHERE payload.outcome = "passed"').length, stored.triggered_by.length);
  await succeed('cancel', id);
  assert.equal((await hct('ok', id)).code, 1);
  assert.equal((await hct('ok', 'missing')).code, 3);
  assert.equal((await hct('wait', 'ci', 'o/r#1', '--slug', 'gate')).code, 2);
});

test('concurrent identical registrations share one wait and a finished one can recur', async () => {
  for (let round = 0; round < 4; round += 1) {
    const reference = `o/r#${20 + round}`;
    const results = await Promise.all(Array.from({ length: 6 }, () => hct('wait', 'ci', reference, '--slug', 'race', '--then', 'same')));
    assert.ok(results.every(result => result.code === 0), JSON.stringify(results));
    assert.equal(results.filter(result => result.stdout.startsWith('待ちを登録した')).length, 1);
    const [stored, ...rest] = sql(`SELECT * OMIT id FROM wait WHERE then.target = "session:race" AND waiting_for.any[0].ref = "pr:${reference}"`);
    assert.deepEqual(rest, []);
    await succeed('cancel', stored.wait_id);
    const again = await register('ci', reference, '--slug', 'race', '--then', 'same');
    assert.notEqual(again, stored.wait_id);
    await succeed('cancel', again);
  }
});

test('facts that are not newer than the baseline do not end a wait', async () => {
  sql('CREATE wait CONTENT { wait_id: "x/future", state: "waiting", waiting_for: { event: "a.b" }, baseline: { observed_at: time::now() + 1h } }');
  const refused = await hct('ok', 'x/future');
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /baseline/);
  assert.equal(sql('SELECT * OMIT id FROM wait WHERE wait_id = "x/future"')[0].state, 'waiting');
  sql('DELETE wait WHERE wait_id = "x/future"');
});

test('conditions written by other tools are read, not assumed', async () => {
  const create = (id, waitingFor, extra = '') => sql(`CREATE wait CONTENT { wait_id: "x/${id}", state: "waiting", waiting_for: ${waitingFor}${extra} }`);
  const events = () => sql('SELECT * OMIT id FROM event').length;
  const state = id => sql(`SELECT * OMIT id FROM wait WHERE wait_id = "x/${id}"`)[0].state;
  const before = events();
  create('match', '{ event: "deploy.finished", match: { environment: "production" } }');
  create('kind', '{ any: [{ event: "build.done" }, { event: "build.failed" }] }', ', ext: { kind: "ci" }');
  create('all', '{ all: [{ event: "a.b" }, { event: "c.d" }] }', ', ext: { tool: "hct", kind: "ci" }');
  for (const args of [['x/match'], ['x/kind'], ['x/kind', '--outcome', 'passed'], ['x/all']]) {
    assert.notEqual((await hct('ok', ...args)).code, 0, args.join(' '));
  }
  assert.deepEqual([state('match'), state('kind'), state('all'), events()], ['waiting', 'waiting', 'waiting', before]);
  await succeed('ok', 'x/kind', '--outcome', 'build.failed');
  await succeed('ok', 'x/kind');
  assert.deepEqual([state('kind'), events()], ['triggered', before + 1]);
  assert.equal(sql('SELECT * OMIT id FROM event WHERE payload.wait_id = "x/kind"')[0].type, 'build.failed');
  sql('DELETE wait WHERE string::starts_with(wait_id, "x/")');
});

test('a recurring watch is neither confirmed nor finished', async () => {
  sql('CREATE wait CONTENT { wait_id: "x/watch", state: "triggered", recurring: true, waiting_for: { event: "a.b" } }');
  for (const args of [[], ['--done']]) assert.equal((await hct('ok', 'x/watch', ...args)).code, 1);
  assert.equal(sql('SELECT * OMIT id FROM wait WHERE wait_id = "x/watch"')[0].state, 'triggered');
  sql('DELETE wait WHERE wait_id = "x/watch"');
});

test('a wait from an unmanaged terminal is addressed to that terminal', async () => {
  const { address } = (await rpc('terminal.get', { terminal: 'loose' }));
  const { code, stdout } = await hctWith({ HC_TERMINAL_ID: address }, 'wait', 'ci', 'o/r#50', '--then', 'x');
  assert.equal(code, 0);
  const id = /: (\S+)\n/.exec(stdout)[1];
  assert.equal(sql(`SELECT * OMIT id FROM wait WHERE wait_id = "${id}"`)[0].then.target, `terminal:${address}`);
  assert.equal((await list()).items.find(item => item.wait?.id === id).address, address);
  await succeed('cancel', id);
});
