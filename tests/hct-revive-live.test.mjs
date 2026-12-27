import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { before, test } from 'node:test';
import { rpc } from '../src/hc.mjs';
import { fake, hct, hctWith, list, sql, succeed, until, work } from './hct-live-support.mjs';
import { brief, dutyOf, handoff, lastStart, move, order, readRecord, readSeat, ready, repo, run, starts, terminal } from './hct-seat-support.mjs';
import { arrive, deliveries, inSeconds, killedCheck, loseWithWait, reasonOf, received, restart, runCheck, waitFor } from './hct-revive-support.mjs';

const stored = id => sql(`SELECT * OMIT id FROM wait WHERE wait_id = "${id}"`)[0];
before(async () => {
  assert.equal((await run('work', 'claude')).code, 0);
  assert.equal((await run('other', 'pi')).code, 0);
  assert.equal((await run('gone', 'codex')).code, 0);
  await fake('manual', 'claude', 'idle');
  await succeed('adopt', 'manual', '--as', 'manual');
});

test('a due wait restores only the seat lost in a restart, once, and delivers once', async () => {
  await ready('work', 'claude');
  const { session } = lastStart('claude');
  const { address } = await terminal('work');
  const due = inSeconds(3_600);
  const id = await waitFor('work', due, '--resume');
  const silent = await waitFor('other', due);
  const killed = await waitFor('gone', due, '--resume');
  const adopted = await waitFor('manual', due, '--resume');
  await rpc('terminal.kill', { terminal: (await terminal('gone')).address });
  await until(async () => !await terminal('gone'), 'gone の終了');
  await restart();
  const count = starts().length;
  assert.deepEqual((await runCheck()).restored, []);
  assert.equal(starts().length, count);
  await arrive(due);

  const config = path.join(work, 'tight.json');
  fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(process.env.HCT_CONFIG, 'utf8')), minAvailable: '900G' }));
  const refused = await runCheck({ HCT_CONFIG: config });
  assert.match(reasonOf(refused, id), /席を作り直していない: .*空きメモリ/);
  assert.deepEqual([refused.restored, starts().length, stored(id).state, stored(id).ext.resume.state], [[], count, 'triggered', 'pending']);
  const item = (await list()).items.find(entry => entry.wait?.id === id);
  assert.equal(item.category, 'resumable');
  assert.match(JSON.stringify(item), /空きメモリ/);
  const held = await runCheck({}, '--scheduled');
  assert.match(reasonOf(held, id), /空きメモリ/);
  assert.equal(starts().length, count);
  const log = await succeed('check', '--scheduled');
  assert.match(log, /指示は未送信（宛先の確認・席の復元など）/);
  assert.doesNotMatch(log, /work|gone|manual|空きメモリ|--restore|time-/);

  const reports = await Promise.all([1, 2, 3].map(() => runCheck()));
  assert.deepEqual(reports.flatMap(({ restored }) => restored), ['work']);
  await runCheck();
  await until(async () => await deliveries('work') === 1, '再開の指示');
  await runCheck();
  assert.equal(await deliveries('work'), 1);
  assert.match(await received('work'), /work の続き/);
  assert.deepEqual(starts().slice(count), ['claude']);
  const start = lastStart('claude');
  assert.deepEqual([start.session, start.resumed, start.prompt], [session, true, '']);
  assert.match(dutyOf('claude'), /hct が起動した、作業ツリー/);
  assert.notEqual((await terminal('work')).address, address);
  assert.equal(stored(id).ext.resume.state, 'sent');
  assert.match(handoff('work'), /自動で作り直した/);

  const last = await runCheck();
  assert.match(reasonOf(last, killed), /再起動で失われたのではない.*hc kill.*hct up --restore gone/);
  assert.match(reasonOf(last, adopted), /宛先のセッションがない/);
  assert.equal(reasonOf(last, silent), undefined);
  for (const slug of ['gone', 'other', 'manual']) assert.equal(await terminal(slug), undefined, slug);
  for (const wait of [id, silent, killed, adopted]) await succeed('ok', wait, '--done');
});

test('a check killed while it restores is completed by the next one with one agent and one delivery', async () => {
  for (const step of ['launched', 'restored']) {
    await ready('work', 'claude');
    const id = await loseWithWait('work');
    const count = starts().length;
    await killedCheck(step, 'work');
    assert.equal(stored(id).ext.resume.state, 'pending', step);
    await ready('work', 'claude');
    assert.deepEqual((await runCheck()).restored, [], step);
    await until(async () => await deliveries('work') === 1, `${step} の再開の指示`);
    await runCheck();
    assert.equal(await deliveries('work'), 1, step);
    assert.equal(starts().length, count + 1, step);
    assert.equal(stored(id).ext.resume.state, 'sent', step);
    await succeed('ok', id, '--done');
  }
});

test('a restored agent that asks something gets no text until it is answered', async () => {
  await ready('work', 'claude');
  const id = await loseWithWait('work');
  const count = starts().length;
  const ask = path.join(work, 'ask.claude');
  fs.writeFileSync(ask, '');
  const asked = await runCheck();
  fs.rmSync(ask);
  assert.deepEqual(asked.restored, ['work']);
  assert.match(reasonOf(asked, id), /まだ送れない: .*確認への回答/);
  await runCheck();
  assert.deepEqual([starts().length, stored(id).ext.resume.state], [count + 1, 'pending']);
  assert.equal(await deliveries('work'), 0);
  await rpc('terminal.keys', { terminal: (await terminal('work')).address, keys: ['enter'] });
  await ready('work', 'claude');
  await runCheck();
  await until(async () => await deliveries('work') === 1, '回答後の再開の指示');
  assert.equal(starts().length, count + 1);
  await succeed('ok', id, '--done');
});

test('the parent hears once that a child restored for a wait asks something', async () => {
  await succeed('up', '--restore', 'other');
  assert.equal((await run('kid', 'claude', '--parent', 'other')).code, 0);
  await ready('kid', 'claude');
  const id = await loseWithWait('kid');
  await succeed('up', '--restore', 'other');
  const ask = path.join(work, 'ask.claude');
  fs.writeFileSync(ask, '');
  assert.deepEqual((await runCheck()).restored, ['kid']);
  assert.equal((await terminal('kid')).parent, (await terminal('other')).address);
  fs.rmSync(ask);
  assert.equal(readRecord('kid').phase, 'starting');
  const next = () => succeed('next', '--parent', 'other', '--timeout', '0');
  assert.match(await next(), /^kid {2}承認待ち.*\n$/);
  assert.match(await next(), /時間内/);
  await runCheck();
  assert.match(await next(), /時間内/);
  await rpc('terminal.keys', { terminal: (await terminal('kid')).address, keys: ['enter'] });
  await ready('kid', 'claude');
  await runCheck();
  await until(async () => await deliveries('kid') === 1, '回答後の再開の指示');
  await succeed('ok', id, '--done');
  await ready('kid', 'claude');
  await succeed('close', 'kid');
  await succeed('close', 'other');
  await succeed('up', '--restore', 'work');
});

test('a lead of the coordinator that is restored for a wait gets no hc parent', async () => {
  const coordinate = async () => {
    await fake('coord', 'claude', 'idle');
    await succeed('adopt', 'coord', '--as', 'coord');
  };
  await coordinate();
  assert.equal((await run('lead', 'claude', '--parent', 'coord')).code, 0);
  await ready('lead', 'claude');
  const id = await loseWithWait('lead');
  await coordinate();
  assert.deepEqual((await runCheck()).restored, ['lead']);
  const { labels, parent } = await terminal('lead');
  assert.deepEqual([labels['tree.parent'], parent ?? null], ['coord', null]);
  await until(async () => await deliveries('lead') === 1, '再開の指示');
  await succeed('ok', id, '--done');
  await ready('lead', 'claude');
  await succeed('close', 'lead');
  await rpc('terminal.kill', { terminal: 'coord' });
  await succeed('up', '--restore', 'work');
});

test('an agent that had ended before the restart is not started again', async () => {
  assert.equal((await run('left', 'claude')).code, 0);
  await ready('left', 'claude');
  const due = inSeconds(3_600);
  const id = await waitFor('left', due, '--resume');
  order('left', 'quit');
  await until(() => readSeat('left').phase === 'empty', '空の席');
  await arrive(due);
  assert.match(reasonOf(await runCheck(), id), /席にエージェントがいない/);
  await restart();
  const count = starts().length;
  const report = await runCheck();
  assert.match(reasonOf(report, id), /再起動の前に終了コード 3 で終了.*hct up --restore left/);
  assert.deepEqual([report.restored, starts().length], [[], count]);
  assert.match(await succeed('up', '--restore'), /left .*終了コード 3[^]*hct up --restore left/);
  assert.equal(await terminal('left'), undefined);
  await succeed('ok', id, '--done');
  await succeed('close', 'left');
});

test('only the conversation in which the wait was registered is resumed without anyone', async () => {
  await ready('work', 'claude');
  const [first, second] = [randomUUID(), randomUUID()];
  const due = inSeconds(3_600);
  move('claude', first);
  const id = await waitFor('work', due, '--resume');
  assert.equal(readRecord('work').sessions.claude, first);
  assert.deepEqual(stored(id).ext.conversation, { agent: 'claude', session: first });
  await restart();
  await arrive(due);
  assert.deepEqual((await runCheck()).restored, ['work']);
  assert.equal(lastStart('claude').session, first);
  await until(async () => await deliveries('work') === 1, '登録した会話への指示');
  await succeed('ok', id, '--done');

  const old = await waitFor('work', due, '--resume');
  move('claude', second);
  await succeed('check');
  assert.equal(readRecord('work').sessions.claude, second);
  await restart();
  await arrive(due);
  const count = starts().length;
  const refused = await runCheck();
  assert.match(reasonOf(refused, old), /登録したときとは別/);
  assert.deepEqual([refused.restored, starts().length], [[], count]);
  await succeed('ok', old, '--done');
  await succeed('up', '--restore', 'work');

  await ready('work', 'claude');
  const again = await waitFor('work', due, '--resume');
  move('claude', first);
  assert.equal(await waitFor('work', due, '--resume'), again);
  assert.equal(stored(again).ext.conversation.session, first);
  await succeed('cancel', again);
});

test('another hc does not stop a restored seat whose terminal was not recorded', async () => {
  await ready('work', 'claude');
  const id = await loseWithWait('work');
  await killedCheck('unrecorded', 'work');
  const { pid, address } = await ready('work', 'claude');
  await succeed('ok', id, '--done');
  const { agent } = readSeat('work');
  const record = readRecord('work');
  assert.deepEqual([record.terminal, readSeat('work').pid], [null, pid]);
  const count = starts().length;
  const env = { HC_SESSION: 'hct-other', HC_SOCKET: path.join(work, 'other.sock') };
  try {
    for (const args of [['close', 'work'], ['close', 'work', '--force'], ['up', '--restore', 'work'], ['up', '--restore'], ['run', 'work', '--agent', 'claude', '--cwd', repo, '--brief', brief], ['swap', 'work', 'claude']]) {
      const { code, stdout, stderr } = await hctWith(env, ...args);
      assert.equal(code === 0, args.length === 2 && args[0] === 'up', `${args.join(' ')}: ${stdout}${stderr}`);
      assert.deepEqual([readSeat('work').pid, readSeat('work').agent, readSeat('work').alive], [pid, agent, true], args.join(' '));
      assert.ok(fs.existsSync(`/proc/${agent}`), args.join(' '));
      assert.deepEqual(readRecord('work'), record, args.join(' '));
    }
    assert.match((await hctWith(env, 'close', 'work')).stderr, /別の hc の席/);
  } finally {
    execFileSync('hc', ['server', 'stop'], { env: { ...process.env, ...env }, stdio: 'ignore' });
  }
  assert.equal(starts().length, count);
  await list();
  assert.equal(readRecord('work').terminal.address, address);
});

test('a seat that was killed and removed before it was recorded is restored only by name', async () => {
  await ready('work', 'claude');
  const id = await loseWithWait('work');
  const count = starts().length;
  await killedCheck('unrecorded', 'work');
  const { address } = await ready('work', 'claude');
  await rpc('terminal.kill', { terminal: address });
  await rpc('terminal.wait', { terminal: address });
  await rpc('terminal.rm', { terminal: address });
  const report = await runCheck();
  assert.match(reasonOf(report, id), /最後の起動の結果が不明.*hct up --restore work/);
  assert.deepEqual([report.restored, stored(id).ext.resume.state], [[], 'pending']);
  assert.match(await succeed('up', '--restore'), /work .*最後の起動の結果が不明[^]*hct up --restore work/);
  assert.equal(await terminal('work'), undefined);
  assert.equal(starts().length, count + 1);
  await succeed('ok', id, '--done');
  await succeed('up', '--restore', 'work');
  await ready('work', 'claude');
  assert.equal(await deliveries('work'), 0);
});

test('a restored seat that was killed before it was recorded stays stopped', async () => {
  await ready('work', 'claude');
  const id = await loseWithWait('work');
  const count = starts().length;
  await killedCheck('unrecorded', 'work');
  assert.equal(readRecord('work').terminal, null);
  const { address } = await ready('work', 'claude');
  await rpc('terminal.kill', { terminal: address });
  await until(async () => !await terminal('work'), 'work の終了');
  const report = await runCheck();
  assert.match(reasonOf(report, id), /hc kill/);
  assert.deepEqual([report.restored, starts().length], [[], count + 1]);
  await succeed('ok', id, '--done');
  await succeed('up', '--restore', 'work');
});

test('a due wait restores the coordinator with coordinatorName and keeps coord internally', async () => {
  const baseConfig = JSON.parse(fs.readFileSync(process.env.HCT_CONFIG, 'utf8'));
  const configFile = path.join(work, 'revive-coord-name.json');
  const writeConfig = coordinatorName => {
    fs.writeFileSync(configFile, JSON.stringify({ ...baseConfig, coordinatorName }));
    return { HCT_CONFIG: configFile };
  };
  const started = await hctWith(writeConfig('shop.coord'), 'up', '--agent', 'claude', '--cwd', repo, '--no-attach');
  assert.equal(started.code, 0, started.stderr);
  const before = await ready('coord', 'claude');
  assert.equal(before.name, 'shop.coord');
  assert.equal(before.labels['tree.slug'], 'coord');
  const id = await loseWithWait('coord');
  const report = await runCheck(writeConfig('revived.coord'));
  assert.deepEqual(report.restored, ['coord']);
  const after = await ready('coord', 'claude');
  assert.notEqual(after.address, before.address);
  assert.equal(after.name, 'revived.coord');
  assert.equal(after.labels['tree.slug'], 'coord');
  await runCheck(writeConfig('revived.coord'));
  await until(async () => await deliveries('coord') === 1, '再開の指示');
  await succeed('ok', id, '--done');
  await succeed('close', 'coord', '--force');
});
