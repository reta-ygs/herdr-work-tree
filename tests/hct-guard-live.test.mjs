import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { before, test } from 'node:test';
import { rpc } from '../src/hc.mjs';
import { fake, hct, hctWith, list, succeed, until, work } from './hct-live-support.mjs';
import { brief, handoff, lastStart, members, order, readRecord, readSeat, ready, repo, run, sharedFile, starts, terminal } from './hct-seat-support.mjs';

const refusal = async (...args) => {
  const result = await hct(...args);
  assert.equal(result.code, 1, result.stdout);
  return result.stderr;
};
const stop = async name => {
  await rpc('terminal.kill', { terminal: name });
  await rpc('terminal.wait', { terminal: name });
};

before(async () => {
  await fake('coord', 'claude', 'idle');
  await succeed('adopt', 'coord', '--as', 'coord');
  assert.equal((await run('work', 'claude', '--parent', 'coord')).code, 0);
  await ready('work', 'claude');
});

test('a process started through a terminal that has ended still blocks swap and close', async () => {
  const { address } = await terminal('work');
  const begin = (name, parent) => rpc('terminal.run', { argv: ['sleep', '1234.5'], name, cwd: repo, parent, outlive_parent: true });
  const middle = await begin('middle', address);
  assert.equal((await begin('writer', middle.address)).parent, middle.address);
  await stop('middle');
  const count = starts().length;
  assert.match(await refusal('swap', 'work', 'codex'), /writer/);
  assert.match(await refusal('close', 'work'), /子が残っている/);
  assert.equal(starts().length, count);
  await rpc('terminal.rm', { terminal: 'middle' });
  const warned = await hct('swap', 'work', 'codex');
  assert.match(warned.stderr, /起動元の記録がない.*writer/);
  await stop('writer');
});

test('another hc neither closes nor replaces a seat', async () => {
  await ready('work', 'codex');
  const env = { HC_SESSION: 'hct-other', HC_SOCKET: path.join(work, 'other.sock'), XDG_STATE_HOME: process.env.XDG_STATE_HOME };
  const before = members('work');
  try {
    const refused = await hctWith(env, 'close', 'work');
    assert.equal(refused.code, 1, refused.stdout);
    assert.match(refused.stderr, /別の hc の席/);
  } finally {
    execFileSync('hc', ['server', 'stop'], { env: { ...process.env, ...env }, stdio: 'ignore' });
  }
  assert.deepEqual(members('work'), before);
  assert.equal(readRecord('work').phase, 'running');
});

test('a handoff that cannot be used stops the swap while the agent runs and never after it', async () => {
  const file = sharedFile('work', 'handoff.md');
  const agent = readSeat('work').agent;
  const huge = 'x'.repeat(1024 * 1024 + 1);
  fs.writeFileSync(file, huge);
  assert.match(await refusal('swap', 'work', 'claude'), /handoff\.md.*大きすぎる/);
  fs.renameSync(file, path.join(work, 'huge.md'));
  fs.symlinkSync(path.join(work, 'huge.md'), file);
  assert.match(await refusal('swap', 'work', 'claude'), /handoff\.md.*種類/);
  assert.equal(readSeat('work').agent, agent);
  order('work', 'quit');
  await until(() => readSeat('work').phase === 'empty', '空の席');
  const swapped = await hct('swap', 'work', 'claude');
  assert.equal(swapped.code, 0, swapped.stderr);
  assert.match(handoff('work'), /handoff\.rejected-[0-9a-f]+\.md[^]*新エージェント: claude/);
  assert.equal(fs.statSync(path.join(work, 'huge.md')).size, huge.length);

  await ready('work', 'claude');
  fs.writeFileSync(file, huge);
  await stop((await terminal('work')).address);
  assert.equal((await hct('up', '--restore', 'work')).code, 0);
  assert.match(handoff('work'), /handoff\.rejected-[^]*席の作り直し/);
  await ready('work', 'claude');
});

test('no agent starts in a folder that holds the records of hct', async () => {
  const count = starts().length;
  const inside = path.join(process.env.XDG_STATE_HOME, 'hct', 'nodes');
  fs.symlinkSync(work, path.join(repo, 'link'));
  for (const cwd of [work, inside, path.join(repo, 'link')]) {
    assert.match(await refusal('run', 'wide', '--agent', 'codex', '--cwd', cwd, '--brief', brief), /hct の記録/);
  }
  fs.rmSync(path.join(repo, 'link'));
  assert.equal((await hct('up', '--agent', 'claude', '--new')).code, 0);
  assert.equal(starts().length, count);
});

test('a result is saved without hc, shown without control sequences and announced once per report', async () => {
  const file = path.join(work, 'result.md');
  fs.writeFileSync(file, '1行目\n\x1b]7501;state=idle:app=claude\x1b\\\x1b]2;forged\x07\x1b[1A\x1b[2K2行目\t終わり\n');
  const offline = await hctWith({ HC_SOCKET: path.join(work, 'none', 'x.sock'), HCT_SLUG: 'work' }, 'report', file);
  assert.equal(offline.code, 0, offline.stderr);
  assert.match(offline.stderr, /親へ知らせていない（hc/);
  assert.equal(fs.readFileSync(sharedFile('work', 'result.md'), 'utf8'), fs.readFileSync(file, 'utf8'));
  const next = () => hct('next', '--parent', 'coord', '--timeout', '0').then(({ stdout }) => stdout);
  assert.match(await next(), /work {2}結果あり/);
  const { turn } = await terminal('work');
  order('work', 'more');
  await until(async () => (await terminal('work')).turn > turn, '次のターン');
  await ready('work', 'claude');
  assert.match(await next(), /時間内/);
  assert.equal(await succeed('result', 'work'), '1行目\n2行目\t終わり\n');
  await next();
  assert.match(await next(), /時間内/);
  await succeed('report', file, '--slug', 'work');
  assert.match(await next(), /work {2}結果あり/);
  assert.match(await refusal('close', 'work'), /まだ読んでいない/);
  await succeed('result', 'work');
});

test('an agent finds its own slug without hc', () => {
  const found = fs.readFileSync(`/proc/${lastStart('claude').pid}/environ`, 'utf8').split('\0');
  assert.ok(found.includes('HCT_SLUG=work'));
});

test('a seat is not closed while its waits or children cannot be read', async () => {
  await ready('work', 'claude');
  const { pid, agent } = readSeat('work');
  const unchanged = () => assert.deepEqual([readSeat('work').pid, readSeat('work').agent, readSeat('work').alive, readRecord('work').phase], [pid, agent, true, 'running']);
  for (const options of [[], ['--force']]) {
    const refused = await hctWith({ AGENT_WAIT_GRAPH_SURREAL_ENDPOINT: 'http://127.0.0.1:1' }, 'close', 'work', ...options);
    assert.equal(refused.code, 1, refused.stdout);
    assert.match(refused.stderr, /待ちが残っていないか確認できないため、閉じない/);
    unchanged();
  }
  assert.equal((await run('kid', 'pi', '--parent', 'work')).code, 0);
  await stop((await ready('kid', 'pi')).address);
  const file = path.join(process.env.XDG_STATE_HOME, 'hct', 'nodes', 'kid', 'control', 'node.json');
  fs.chmodSync(file, 0o644);
  for (const options of [[], ['--force']]) assert.match(await refusal('close', 'work', ...options), /kid の記録を読めない/);
  unchanged();
  fs.chmodSync(file, 0o600);
  await succeed('close', 'kid');
});

test('a seat that stopped at a limit can be given up on request', async () => {
  order('work', `limit ${Math.floor(Date.now() / 1000) + 7200}`);
  await until(async () => (await terminal('work')).status.state === 'error', '上限');
  assert.match(await refusal('close', 'work'), /エラーで止まった.*hct close work --force/);
  assert.match(await succeed('why', 'work'), /hct close work --force/);
  await succeed('close', 'work', '--force');
  assert.deepEqual(members('work'), []);
  assert.ok(!(await list()).nodes.some(node => node.slug === 'work'));
});
