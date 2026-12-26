import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { before, test } from 'node:test';
import { rpc } from '../src/hc.mjs';
import { hct, succeed, until } from './hct-live-support.mjs';
import { readRecord, readSeat, ready, run, sliceOf, starts } from './hct-seat-support.mjs';
import { arrive, deliveries, inSeconds, killedCheck, loseWithWait, reasonOf, restart, runCheck, waitFor } from './hct-revive-support.mjs';

const pause = until => new Promise(resolve => setTimeout(resolve, Math.max(0, until - Date.now()) + 50));

before(async () => {
  assert.equal((await run('work', 'claude')).code, 0);
});

test('a seat whose start could not be confirmed is reported as restored', async () => {
  await ready('work', 'claude');
  const id = await loseWithWait('work');
  const count = starts().length;
  const { launch } = readRecord('work');
  const { pid } = await rpc('server.status');
  const checking = runCheck();
  try {
    await until(() => readRecord('work').launch !== launch && readRecord('work').terminal, '起動した席の記録');
    process.kill(pid, 'SIGSTOP');
    const report = await checking;
    assert.deepEqual(report.restored, ['work']);
    assert.match(reasonOf(report, id), /席を作り直したが、まだ送れない: .*応答がない/);
  } finally {
    process.kill(pid, 'SIGCONT');
  }
  const { resumes } = JSON.parse(fs.readFileSync(path.join(process.env.XDG_STATE_HOME, 'hct', 'check.json'), 'utf8'));
  assert.equal(resumes[id].failures, undefined);
  await ready('work', 'claude');
  await runCheck({}, '--scheduled');
  await until(async () => await deliveries('work') === 1, '次の確認での指示');
  assert.equal(starts().length, count + 1);
  await succeed('ok', id, '--done');
});

test('an agent restored by a service outlives that service', async () => {
  await ready('work', 'claude');
  const due = inSeconds(15);
  const id = await waitFor('work', due, '--resume');
  await restart();
  await pause(due.getTime());
  const unit = `hct-test-check-${process.pid}.service`;
  const runtime = `/run/user/${os.userInfo().uid}`;
  const passed = Object.entries(process.env).filter(([name]) => /^(HC|HCT|XDG|AGENT_WAIT_GRAPH|GIT_CONFIG)_|^(HOME|PATH)$/.test(name));
  const output = execFileSync('systemd-run', [
    '--user', '--wait', '--collect', '--pipe', '--quiet', `--unit=${unit}`, '--property=NoNewPrivileges=true',
    ...passed.map(([name, value]) => `--setenv=${name}=${value}`), process.env.HCT_TEST_BIN, 'check', '--scheduled', '--json',
  ], { encoding: 'utf8', env: { ...process.env, XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus` } });
  assert.deepEqual(JSON.parse(output).restored, ['work']);
  const { pid, agent } = readSeat('work');
  const groupOf = id => fs.readFileSync(`/proc/${id}/cgroup`, 'utf8');
  assert.ok(!groupOf(pid).includes(unit), groupOf(pid));
  assert.ok(groupOf(agent).includes(`/${sliceOf('work')}/`), groupOf(agent));
  await until(async () => await deliveries('work') === 1, '再開の指示');
  await succeed('ok', id, '--done');
});

test('many waits restored together do not start their seat a third time', async () => {
  await ready('work', 'claude');
  const due = inSeconds(3_600);
  const ids = [];
  for (let number = 1; number <= 26; number += 1) ids.push(await waitFor('work', due, '--resume', '--title', `予定 ${number}`, '--url', `https://example.com/${number}`, '--then', `続き ${number}`));
  assert.equal(new Set(ids).size, ids.length);
  await restart();
  await arrive(due);
  const count = starts().length;
  for (const total of [1, 2]) {
    await killedCheck('restored', 'work');
    assert.equal(starts().length, count + total);
    await ready('work', 'claude');
    await restart();
  }
  const report = await runCheck();
  assert.deepEqual([report.restored, starts().length], [[], count + 2]);
  for (const id of ids) assert.match(reasonOf(report, id), /2 回作り直しても/);
  assert.deepEqual(ids.filter(id => readRecord('work').revivals[id] !== 2), []);
  for (const id of ids) await succeed('ok', id, '--done');
  await succeed('up', '--restore', 'work');
  await ready('work', 'claude');
  const id = await loseWithWait('work');
  assert.deepEqual((await runCheck()).restored, ['work']);
  assert.deepEqual(readRecord('work').revivals, { [id]: 1 });
  await succeed('ok', id, '--done');
});

test('a wait does not start its seat a third time and a closed seat stays closed', async () => {
  await ready('work', 'claude');
  const id = await loseWithWait('work');
  const file = path.join(process.env.XDG_STATE_HOME, 'hct', 'nodes', 'work', 'control', 'node.json');
  assert.ok(fs.existsSync(file), fs.readdirSync(path.dirname(file)).join());
  fs.writeFileSync(file, JSON.stringify({ ...readRecord('work'), revivals: { [id]: 2 } }), { mode: 0o600 });
  const count = starts().length;
  const report = await runCheck();
  assert.match(reasonOf(report, id), /2 回作り直しても/);
  assert.deepEqual([report.restored, starts().length], [[], count]);
  await succeed('ok', id, '--done');
  await succeed('close', 'work');
  assert.equal((await hct('up', '--restore', 'work')).code, 3);
});
