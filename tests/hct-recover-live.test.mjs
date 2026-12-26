import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { readAllSessions, rpc } from '../src/hc.mjs';
import { observe } from '../src/observe.mjs';
import { restoreSeat } from '../src/seats.mjs';
import { hct, hctWith, list, start, succeed, until, work } from './hct-live-support.mjs';
import { handoff, killedSwap, lastStart, order, programs, readRecord, readSeat, ready, repo, roleIn, run, starts, terminal } from './hct-seat-support.mjs';

const kill = async slug => {
  const { address } = await terminal(slug);
  await rpc('terminal.kill', { terminal: address });
  await until(async () => !await terminal(slug), `${slug} の終了`);
  return address;
};
const quit = async slug => {
  order(slug, 'quit');
  await until(() => readSeat(slug).phase === 'empty', '空の席');
};
const restart = async () => {
  execFileSync('hc', ['server', 'stop'], { stdio: 'ignore' });
  await until(async () => (await rpc('terminal.list', { all: true }).catch(() => null))?.terminals.every(found => found.state === 'finished'), 'hc の再起動');
};
const askedSwap = async (slug, app) => {
  fs.writeFileSync(path.join(work, `ask.${app}`), '');
  const asked = await hct('swap', slug, app);
  fs.rmSync(path.join(work, `ask.${app}`));
  assert.match(asked.stderr, /確認への回答/);
  await rpc('terminal.keys', { terminal: (await terminal(slug)).address, keys: ['enter'] });
  await ready(slug, app);
  return lastStart(app).session;
};

test('an unconfirmed swap whose agent went on to work is finished, and its conversation is the one that is resumed', async () => {
  assert.equal((await run('work', 'claude')).code, 0);
  const first = lastStart('claude').session;
  const second = await askedSwap('work', 'claude');
  assert.notEqual(second, first);
  await quit('work');
  await succeed('swap', 'work', 'claude', '--resume');
  assert.deepEqual([lastStart('claude').session, lastStart('claude').resumed], [second, true]);
  assert.match(handoff('work'), new RegExp(`旧セッション: ${second}`));

  const third = await askedSwap('work', 'codex');
  await list();
  const { phase, swap, sessions } = readRecord('work');
  assert.deepEqual([phase, swap, sessions.codex, sessions.claude], ['running', undefined, third, second]);
  assert.equal((await terminal('work')).labels['agent.session'], third);
  const count = starts().length;
  assert.match(await succeed('swap', 'work', 'codex'), /前回の実行で claude から codex に/);
  assert.equal(starts().length, count);
  await quit('work');
  await succeed('swap', 'work', 'codex');
  assert.equal(starts().length, count + 1);
  assert.match(handoff('work'), new RegExp(`旧セッション: ${third}`));
});

test('up restores the coordinator after a restore that was cut short', async () => {
  await succeed('up', '--agent', 'claude', '--cwd', repo);
  const { session } = lastStart('claude');
  await ready('coord', 'claude');
  await kill('coord');
  const { launch, request } = readRecord('coord');
  const supervisor = process.env.HCT_SEAT;
  process.env.HCT_SEAT = path.join(work, 'missing');
  await assert.rejects(restoreSeat('coord'));
  process.env.HCT_SEAT = supervisor;
  assert.deepEqual([readRecord('coord').terminal, readRecord('coord').launch, readRecord('coord').request], [null, launch, request]);
  assert.match(await succeed('up', '--no-attach', '--cwd', repo), /^コーディネーターを作り直し、同じ会話を再開した/);
  assert.deepEqual([lastStart('claude').session, lastStart('claude').resumed], [session, true]);
});

test('up brings back an agent that ended in the coordinator seat', async () => {
  const { address } = await ready('coord', 'claude');
  const { session } = lastStart('claude');
  await quit('coord');
  assert.match((await hct('up', '--restore', 'coord')).stderr, /hct swap coord claude --resume/);
  assert.match(await succeed('up', '--no-attach'), /同じ席で同じ会話を再開した/);
  assert.deepEqual([lastStart('claude').session, (await ready('coord', 'claude')).address], [session, address]);
  assert.match(await succeed('up', '--no-attach', '--new'), /動作中[^]*--new は使っていない/);
  const asked = /: (\S+)\n/.exec(await succeed('ask', '次はどの作業を始めますか？', '--slug', 'coord'))[1];
  await quit('coord');
  assert.match(await succeed('up', '--no-attach', '--new'), /新しく起動した/);
  assert.notEqual(lastStart('claude').session, session);
  assert.match(await roleIn('coord'), /答えを待っている質問: 1件[^]*次はどの作業を始めますか？/);
  await succeed('cancel', asked);
  await quit('coord');
  await succeed('up', '--no-attach', '--agent', 'codex');
  assert.equal((await ready('coord', 'codex')).address, address);
  const codex = lastStart('codex').session;
  await quit('coord');
  assert.match(await succeed('up', '--no-attach'), /同じ席で同じ会話を再開した/);
  await ready('coord', 'codex');
  assert.deepEqual([lastStart('codex').session, lastStart('codex').resumed], [codex, true]);
  await kill('coord');
  assert.match(await succeed('up', '--no-attach'), /同じ会話を再開した/);
  await ready('coord', 'codex');
  assert.deepEqual([lastStart('codex').session, lastStart('codex').resumed], [codex, true]);
});

test('the coordinator opens although the count thresholds are reached', async () => {
  await ready('coord', 'codex');
  await kill('coord');
  await ready('work', 'codex');
  order('work', 'busy');
  await until(async () => (await terminal('work')).status.state === 'working', '稼働');
  const config = path.join(work, 'one.json');
  fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(process.env.HCT_CONFIG, 'utf8')), maxWorking: 1, maxAgents: 1 }));
  const opened = await hctWith({ HCT_CONFIG: config }, 'up', '--no-attach');
  assert.equal(opened.code, 0, opened.stderr);
  await ready('coord', 'codex');
  const refused = await hctWith({ HCT_CONFIG: config }, 'run', 'more', '--agent', 'pi', '--cwd', repo, '--brief', path.join(work, 'brief.md'));
  assert.match(refused.stderr, /上限 1 件/);
  order('work', 'on');
  await ready('work', 'codex');
});

test('a conversation that is open elsewhere is not opened twice', async () => {
  await succeed('swap', 'work', 'claude');
  const { session } = lastStart('claude');
  await ready('work', 'claude');
  await kill('work');
  const count = starts().length;
  await start('byhand', [path.join(programs, 'claude'), '--resume', session], { env: { HOME: process.env.HOME } });
  await until(() => starts().length === count + 1, '手動の再開');
  const refused = await hct('up', '--restore', 'work');
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /byhand で動作中/);
  assert.equal(starts().length, count + 1);
  await rpc('terminal.kill', { terminal: 'byhand' });
  await rpc('terminal.wait', { terminal: 'byhand' });
  await succeed('up', '--restore', 'work');
  assert.equal(lastStart('claude').session, session);

  await succeed('swap', 'work', 'pi');
  await start('byhand', [path.join(programs, 'claude'), '--resume', session], { env: { HOME: process.env.HOME } });
  await until(() => starts().length === count + 4, '手動の再開');
  const { pid } = lastStart('pi');
  assert.match((await hct('swap', 'work', 'claude', '--resume')).stderr, /byhand で動作中/);
  assert.ok(fs.existsSync(`/proc/${pid}`));
  await rpc('terminal.kill', { terminal: 'byhand' });
});

test('restoring all leaves out seats that were stopped on purpose or are being closed', async () => {
  assert.equal((await run('half', 'claude')).code, 0);
  await ready('half', 'claude');
  await ready('work', 'pi');
  await kill('work');
  const closing = await killedSwap('close', 'half');
  assert.equal(closing.signal, 'SIGKILL', closing.output);
  assert.equal(readRecord('half').phase, 'closing');
  await restart();
  const count = starts().length;
  const shown = await succeed('up', '--restore');
  assert.match(shown, /half .*閉じる途中[^]*hct close half/);
  assert.match(shown, /work .*hc kill[^]*hct up --restore work/);
  assert.match(shown, /coord を作り直した/);
  assert.deepEqual(starts().slice(count), ['codex']);
  assert.match(await succeed('why', 'half'), /続き: hct close half/);
  await succeed('close', 'half');
  await succeed('up', '--restore', 'work');
  await ready('work', 'pi');
});

test('a list read before a close does not bring the seat back', async () => {
  const before = await readAllSessions();
  await succeed('close', 'work');
  await observe(before);
  assert.deepEqual([readRecord('work').phase, readRecord('work').kind], ['closed', 'seat']);
  assert.ok(!(await list()).lost.some(({ slug }) => slug === 'work'));
});

test('an adopted coordinator becomes a seat with the same conversation after a restart', async () => {
  await ready('coord', 'codex');
  await succeed('close', 'coord');
  const session = '11111111-2222-4333-8444-555555555555';
  execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', 'git@github.com:alice/shop.git']);
  const config = process.env.HCT_CONFIG;
  fs.writeFileSync(config, JSON.stringify({
    ...JSON.parse(fs.readFileSync(config)), personalOwners: ['alice'], personalAgents: ['agy', 'claude', 'codex'], companyAgents: ['claude'],
  }));
  const open = async (...args) => {
    await start('old', [path.join(programs, 'claude'), ...args], { cwd: repo, env: { HOME: process.env.HOME } });
    await until(async () => (await readAllSessions()).terminals.some(found => found.state === 'live' && found.name === 'old' && found.status?.state === 'done'), '以前のコーディネーター');
    await succeed('adopt', 'old', '--as', 'coord');
    assert.equal(readRecord('coord').kind, 'adopted');
  };
  await open('--session-id', session, 'hello');
  await restart();
  assert.match(await succeed('up', '--no-attach'), /^コーディネーターを作り直し、同じ会話を再開した/);
  assert.deepEqual([lastStart('claude').session, lastStart('claude').resumed, lastStart('claude').cwd], [session, true, fs.realpathSync(repo)]);
  assert.equal(readRecord('coord').kind, 'seat');
  await ready('coord', 'claude');
  assert.equal(readRecord('coord').personal, false);
  const pid = readSeat('coord').agent;
  assert.match((await hct('swap', 'coord', 'agy', '--force')).stderr, /coord では使えない/);
  assert.match((await hct('swap', 'coord', 'codex', '--force')).stderr, /引き継ぎ元/);
  assert.equal(readSeat('coord').agent, pid);
  process.kill(pid, 0);
  await succeed('close', 'coord');
  await open('--resume', session, 'hello');
  await restart();
  const fresh = await succeed('up', '--no-attach', '--new', '--cwd', repo);
  assert.match(fresh, new RegExp(`会話は引き継いでいない.*claude --resume ${session}`));
  assert.equal(readRecord('coord').personal, true);
});
