import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { before, test } from 'node:test';
import { rpc } from '../src/hc.mjs';
import { fake, hct, hctWith, list, succeed, until, work } from './hct-live-support.mjs';
import { brief, handoff, killedSwap, lastStart, move, order, programs, readRecord, readSeat, ready, repo, run, sharedFile, starts, terminal } from './hct-seat-support.mjs';

const refusal = async (...args) => {
  const result = await hct(...args);
  assert.equal(result.code, 1, result.stdout);
  return result.stderr;
};
const kill = async slug => {
  const { address } = await terminal(slug);
  await rpc('terminal.kill', { terminal: address });
  await rpc('terminal.wait', { terminal: address });
  return address;
};
const quit = async slug => {
  order(slug, 'quit');
  await until(() => readSeat(slug).phase === 'empty', '空の席');
};
const ask = async (slug, app) => {
  const file = path.join(work, `ask.${app}`);
  fs.writeFileSync(file, '');
  assert.match(await refusal('swap', slug, app), /確認への回答/);
  fs.rmSync(file);
};

before(async () => {
  await fake('coord', 'claude', 'idle');
  await succeed('adopt', 'coord', '--as', 'coord');
  assert.equal((await run('work', 'claude', '--parent', 'coord')).code, 0);
  await ready('work', 'claude');
});

test('a seat that was killed and removed is restored only by name', async () => {
  const address = await kill('work');
  await rpc('terminal.rm', { terminal: address });
  const count = starts().length;
  assert.match(await succeed('up', '--restore'), /work .*記録なし[^]*hct up --restore work[^]*作り直す席はない/);
  assert.equal(starts().length, count);
  await succeed('up', '--restore', 'work');
  await ready('work', 'claude');
  assert.equal(starts().length, count + 1);
});

test('a swap that stopped before the old agent did does not bring back an older conversation', async () => {
  const second = '22222222-2222-4333-8444-555555555555';
  const killed = await killedSwap('intent', 'work', 'codex');
  assert.equal(killed.signal, 'SIGKILL', killed.output);
  move('claude', second);
  await list();
  assert.equal(readRecord('work').sessions.claude, second);
  await quit('work');
  await succeed('swap', 'work', 'claude', '--resume');
  assert.deepEqual([lastStart('claude').session, lastStart('claude').resumed], [second, true]);
  assert.match(handoff('work'), new RegExp(`旧セッション: ${second}`));
  await ready('work', 'claude');
});

test('a swap that stopped before an unconfirmed agent was replaced still replaces it', async () => {
  fs.writeFileSync(path.join(work, 'ask.pi'), '');
  assert.equal((await run('early', 'pi')).code, 1);
  fs.rmSync(path.join(work, 'ask.pi'));
  const killed = await killedSwap('intent', 'early', 'codex');
  assert.equal(killed.signal, 'SIGKILL', killed.output);
  await rpc('terminal.keys', { terminal: (await terminal('early')).address, keys: ['enter'] });
  await ready('early', 'pi');
  await list();
  assert.deepEqual([readRecord('early').phase, readRecord('early').agent, readRecord('early').swapped], ['running', 'pi', undefined]);
  await succeed('swap', 'early', 'codex');
  await ready('early', 'codex');
  assert.match(handoff('early'), /旧エージェント: pi[^]*新エージェント: codex/);
  await succeed('close', 'early');
});

test('restoring a seat says what became of a swap that was not confirmed', async () => {
  await killedSwap('intent', 'work', 'codex');
  await kill('work');
  await succeed('up', '--restore', 'work');
  await ready('work', 'claude');
  assert.match(handoff('work'), /途中だった交代は取り消した/);
  assert.doesNotMatch(handoff('work'), /この作り直しで/);

  await ask('work', 'codex');
  await kill('work');
  await succeed('up', '--restore', 'work');
  await ready('work', 'codex');
  assert.match(handoff('work'), /claude から codex への交代は、この作り直しで codex を起動して完了する/);
  assert.equal(handoff('work').split('途中だった交代は取り消した').length, 2);
});

test('a program reached through a link in the work folder is not started', async () => {
  const bin = path.join(repo, 'bin');
  fs.mkdirSync(bin);
  fs.symlinkSync(path.join(programs, 'pi'), path.join(bin, 'pi'));
  const count = starts().length;
  const refused = await hctWith({ PATH: `${bin}:${process.env.PATH}` }, 'run', 'linked', '--agent', 'pi', '--cwd', repo, '--brief', brief);
  assert.equal(refused.code, 1, refused.stdout);
  assert.match(refused.stderr, /書き込めるフォルダーにある pi は起動しない/);
  assert.equal(starts().length, count);
  assert.equal(readRecord('linked'), null);

  const inside = { PATH: `${bin}:${process.env.PATH}` };
  const { address } = await ready('work', 'codex');
  const { pid, agent } = readSeat('work');
  const record = readRecord('work');
  const text = handoff('work');
  const swapped = await hctWith(inside, 'swap', 'work', 'pi');
  assert.match(swapped.stderr, /書き込めるフォルダーにある pi は起動しない/);
  assert.deepEqual([(await terminal('work')).address, readSeat('work').pid, readSeat('work').agent, readSeat('work').phase], [address, pid, agent, 'running']);
  assert.ok(fs.existsSync(`/proc/${agent}`));
  assert.deepEqual(readRecord('work'), record);
  await kill('work');
  const lost = readRecord('work');
  fs.symlinkSync(path.join(programs, 'codex'), path.join(bin, 'codex'));
  const restored = await hctWith(inside, 'up', '--restore', 'work');
  assert.match(restored.stderr, /書き込めるフォルダーにある codex は起動しない/);
  assert.deepEqual([readRecord('work'), handoff('work'), starts().length], [lost, text, count]);
  fs.rmSync(bin, { recursive: true });
  await succeed('up', '--restore', 'work');
  await ready('work', 'codex');
});

test('the parent hears once that a child asks something while it starts', async () => {
  const next = () => succeed('next', '--parent', 'coord', '--timeout', '0');
  while (!/時間内/.test(await next()));
  const file = path.join(work, 'ask.pi');
  fs.writeFileSync(file, '');
  assert.equal((await run('asks', 'pi', '--parent', 'coord')).code, 1);
  fs.rmSync(file);
  assert.equal(readRecord('asks').phase, 'starting');
  assert.match(await next(), /^asks {2}承認待ち.*\n$/);
  assert.match(await next(), /時間内/);
  await rpc('terminal.keys', { terminal: (await terminal('asks')).address, keys: ['enter'] });
  await ready('asks', 'pi');
  await succeed('close', 'asks');
});

test('the parent does not hear of a loss again while the seat is being restored', async () => {
  const next = () => succeed('next', '--parent', 'coord', '--timeout', '0');
  const slow = path.join(work, 'slow');
  const gate = path.join(work, 'gate');
  const hc = execFileSync('bash', ['-c', 'command -v hc'], { encoding: 'utf8' }).trim();
  fs.mkdirSync(slow);
  fs.writeFileSync(path.join(slow, 'hc'), `#!/usr/bin/env bash
if [ "$1" != connect ]; then exec "${hc}" "$@"; fi
read -r line
case "$line" in *'"terminal.run"'*) while [ -e "${gate}" ]; do sleep 0.05; done ;; esac
exec "${hc}" "$@" < <(printf '%s\\n' "$line"; exec cat)
`, { mode: 0o755 });
  await ready('work', 'codex');
  await kill('work');
  assert.match(await next(), /^work {2}席が失われた（hc kill）.*\n$/);
  assert.match(await next(), /時間内/);
  const { launch } = readRecord('work');
  fs.writeFileSync(gate, '');
  const command = path.join(import.meta.dirname, '../src', 'hct.mjs');
  const restoring = spawn(process.execPath, [command, 'up', '--restore', 'work'], { env: { ...process.env, PATH: `${slow}:${process.env.PATH}` }, stdio: 'ignore' });
  const ended = new Promise(resolve => { restoring.on('close', resolve); });
  let shown;
  try {
    await until(() => readRecord('work').launch !== launch, '起動の印');
    shown = [await next(), (await list()).lost.find(({ slug }) => slug === 'work')?.reason, await succeed('why', 'work'), readRecord('work').terminal];
  } finally {
    fs.rmSync(gate);
  }
  assert.equal(await ended, 0);
  assert.match(shown[0], /時間内/);
  assert.deepEqual([shown[1], shown[3]], ['起動中', null]);
  assert.match(shown[2], /^work: 起動中/);
  await ready('work', 'codex');
});

test('a child that reaches a limit or ends is announced although its result is unread', async () => {
  await succeed('swap', 'work', 'claude');
  await ready('work', 'claude');
  const file = path.join(work, 'result.md');
  fs.writeFileSync(file, '途中の結果\n');
  await succeed('report', file, '--slug', 'work');
  const next = () => succeed('next', '--parent', 'coord', '--timeout', '0');
  assert.match(await next(), /^work {2}結果あり.*\n$/);
  assert.match(await next(), /時間内/);
  order('work', `limit ${Math.floor(Date.now() / 1000) + 7200}`);
  await until(async () => (await terminal('work')).status.state === 'error', '上限');
  assert.match(await next(), /^work {2}上限 .*\n$/);
  assert.match(await next(), /時間内/);
  await quit('work');
  assert.match(await next(), /^work {2}エージェントなし.*\n$/);
  await succeed('result', 'work');
});

test('a result that cannot be read is shown and given up only on request', async () => {
  const file = sharedFile('work', 'result.md');
  const outside = path.join(work, 'outside.md');
  fs.writeFileSync(outside, 'x'.repeat(1024 * 1024 + 1));
  fs.rmSync(file);
  fs.symlinkSync(outside, file);
  assert.match(await refusal('close', 'work'), /種類.*result\.md を直すか.*hct close work --force/);
  fs.rmSync(file);
  fs.copyFileSync(outside, file);
  for (const command of ['result', 'close']) assert.match(await refusal(command, 'work'), /大きすぎる.*result\.md を直すか.*hct close work --force/);
  assert.match(await succeed('ls'), /結果を読めない/);
  assert.match(await succeed('why', 'work'), /結果: 使えない.*大きすぎる/);
  assert.match(await succeed('next', '--parent', 'coord', '--timeout', '0'), /work {2}結果を読めない.*hct why work/);
  assert.equal(readRecord('work').phase, 'running');
  await succeed('close', 'work', '--force');
  assert.equal(readRecord('work').phase, 'closed');
  assert.ok(!fs.existsSync(file));
  const [kept] = fs.readdirSync(path.dirname(file)).filter(name => name.startsWith('result.rejected-'));
  assert.equal(fs.statSync(path.join(path.dirname(file), kept)).size, 1024 * 1024 + 1);
});

test('why gives the same reason as the list when the pull request was merged after the stop', async () => {
  const folder = path.join(work, 'shipped');
  fs.mkdirSync(folder);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: folder, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'x');
  git('remote', 'add', 'origin', 'https://github.com/acme/shop.git');
  git('switch', '-q', '-c', 'feature/shipped');
  await succeed('run', 'shipped', '--agent', 'claude', '--cwd', folder, '--brief', brief, '--parent', '');
  await ready('shipped', 'claude');
  const listed = (await list()).nodes.find(node => node.slug === 'shipped').reason;
  assert.equal(listed, '再開できる');
  assert.equal(JSON.parse(await succeed('why', 'shipped', '--json')).node.reason, listed);
  assert.match(await succeed('why', 'shipped'), /^shipped: 再開できる\n/);
  await succeed('close', 'shipped');
});
