import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { check } from '../src/check.mjs';
import { rpc } from '../src/hc.mjs';
import { deliver } from '../src/resume.mjs';
import { dueOf } from '../src/kinds.mjs';
import { readChecks, writeChecks } from '../src/status.mjs';
import { formatWhen } from '../src/time.mjs';
import { claimDelivery } from '../src/waits.mjs';
import {
  fake, hct, list, register, sql, succeed, until,
} from './hct-live-support.mjs';

const stored = id => sql(`SELECT * OMIT id FROM wait WHERE wait_id = "${id}"`)[0];
const shortOf = id => id.split('/').at(-1);
const received = async name => (await rpc('terminal.read', { terminal: name, lines: 500 })).text.replaceAll('\n', '');
const inSeconds = seconds => new Date(Math.ceil(Date.now() / 1000 + seconds) * 1000);
const pause = target => new Promise(resolve => setTimeout(resolve, Math.max(0, target - Date.now()) + 50));
const itemOf = async id => (await list()).items.find(item => item.wait?.id === id);

before(async () => {
  for (const name of ['lead', 'gate', 'quiet']) await succeed('adopt', name, '--as', name);
});

test('a recurring schedule shows its plan and refuses hct ok before due time', async () => {
  const printed = await succeed('wait', 'time', '明後日 9:00', '--every', '30m', '--slug', 'gate', '--resume', '--title', '定期ヘルスチェック', '--then', '状態を確認して報告する');
  const id = /: (\S+)\n/.exec(printed)[1];
  try {
    assert.match(printed, /次回: /);
    assert.match(printed, /周期: 30分ごと/);
    assert.match(printed, new RegExp(`hct ok ${shortOf(id)} --done`));

    const initial = await itemOf(id);
    assert.deepEqual([initial.category, initial.label, initial.wait.recurring, initial.wait.schedule], ['planned', '定期', true, '30分ごと']);

    const early = await hct('ok', id);
    assert.deepEqual([early.code, /予定の時刻.*の前には進められない/.test(early.stderr)], [1, true]);
    assert.deepEqual((await check({ now: () => dueOf(stored(id)) - 1 })).triggered, []);
    assert.equal(stored(id).state, 'waiting');
  } finally {
    await hct('cancel', id);
  }
});

test('a recurring schedule deduplicates concurrent checks, avoids overlap and advances on --done', async () => {
  const firstDue = inSeconds(6);
  const id = await register('time', firstDue.toISOString(), '--every', '30m', '--slug', 'gate', '--resume', '--title', '定期ヘルスチェック', '--then', '状態を確認して報告する');
  try {
    assert.deepEqual((await check({ now: () => firstDue.getTime() - 1 })).triggered, []);
    assert.equal(stored(id).state, 'waiting');

    await pause(firstDue);
    const reports = await Promise.all([1, 2, 3].map(() => hct('check', '--json')));
    const triggered = reports.map(({ stdout }) => JSON.parse(stdout)).flatMap(entry => entry.triggered);
    assert.deepEqual(triggered.map(({ id: found, outcome }) => [found, outcome]), [[id, 'reached']]);
    const line = await until(async () => /\[hct の自動通知\] 定期予定 time-\w+（定期ヘルスチェック、30分ごと）.*状態を確認して報告する/.exec(await received('gate'))?.[0], '定期予定の自動通知');
    assert.match(line, /利用者の発言ではない.*許可は含まない.*hct ok time-\w+ --done を実行して次回の予定へ進む/);

    const skippedOverlap = await check({ now: () => firstDue.getTime() + 45 * 60_000 });
    assert.deepEqual(skippedOverlap.triggered, []);
    assert.equal((await received('gate')).split('got:[hct の自動通知]').length, 2);

    const [firstDone, secondDone] = await Promise.all([hct('ok', id, '--done'), hct('ok', id, '--done')]);
    const doneResults = [firstDone, secondDone];
    assert.equal(doneResults.filter(({ code, stdout }) => code === 0 && /次回の予定へ進めた/.test(stdout)).length, 1);
    for (const other of doneResults.filter(({ stdout }) => !/次回の予定へ進めた/.test(stdout))) {
      if (other.code === 0) assert.match(other.stdout, /すでに次回の待機に戻っている/);
      else assert.match(other.stderr, /再開できる状態の待ちだけを完了にできる/);
    }

    const rearmed = stored(id);
    assert.equal(rearmed.state, 'waiting');
    assert.equal(rearmed.ext.run_count, 1);
    assert.equal(rearmed.ext.resume.state, 'pending');
    const waitingDone = await hct('ok', id, '--done');
    assert.deepEqual([waitingDone.code, /再開できる状態の待ちだけを完了にできる/.test(waitingDone.stderr)], [1, true]);
    const secondDue = dueOf(rearmed);
    assert.ok(secondDue > Date.now(), `expected future due, got ${secondDue}`);

    const secondCheck = await check({ now: () => secondDue + 1_000 });
    assert.deepEqual(secondCheck.triggered.map(({ id: found }) => found), [id]);
    assert.equal(stored(id).triggered_by.length, 2);
  } finally {
    await hct('cancel', id);
  }
});

test('a cancelled recurring schedule never triggers again and refuses --done', async () => {
  const due = inSeconds(3_600);
  const id = await register('time', due.toISOString(), '--every', 'daily', '--slug', 'quiet', '--then', '朝の巡回');
  assert.match(await succeed('cancel', id), /取り消した/);
  assert.equal(stored(id).state, 'cancelled');
  const after = await check({ now: () => due.getTime() + 5_000 });
  assert.deepEqual(after.triggered, []);
  const done = await hct('ok', id, '--done');
  assert.deepEqual([done.code, /取り消し済みの定期予定/.test(done.stderr)], [1, true]);
});

test('an unknown delivery result on a recurring schedule does not resend or advance', async () => {
  const due = inSeconds(3_600);
  const id = await register('time', due.toISOString(), '--every', '1h', '--slug', 'quiet', '--resume', '--then', '送信不明の確認');
  const clock = due.getTime() + 1_000;
  const first = await check({
    now: () => clock,
    send: (waits, options) => deliver(waits, {
      ...options,
      request: async () => {
        const error = new Error('timeout');
        error.transport = 'timeout';
        throw error;
      },
    }),
  });
  assert.deepEqual(first.triggered.map(({ id: found }) => found), [id]);
  assert.deepEqual([stored(id).state, stored(id).ext.resume.state], ['triggered', 'unknown']);

  let calls = 0;
  const second = await check({
    now: () => clock + 2 * 3_600_000,
    send: async () => {
      calls += 1;
      return [];
    },
  });
  assert.deepEqual([second.triggered.length, calls, stored(id).state, stored(id).ext.resume.state], [0, 0, 'triggered', 'unknown']);
  await succeed('cancel', id);
});

test('recurring schedules without --resume do not send, and recreated sessions of the same slug do not receive notifications', async () => {
  const due = inSeconds(3_600);
  const notifyOnly = await register('time', due.toISOString(), '--every', 'daily', '--slug', 'lead', '--then', '手動で進める');
  const beforeText = await received('lead');
  await check({ now: () => due.getTime() + 1_000 });
  assert.equal(stored(notifyOnly).state, 'triggered');
  assert.equal(await received('lead'), beforeText);
  await succeed('cancel', notifyOnly);

  const open = async () => {
    await fake('cron-reused', 'codex', 'idle');
    await until(async () => (await rpc('terminal.get', { terminal: 'cron-reused' })).status?.state === 'idle', 'cron-reused');
    await succeed('adopt', 'cron-reused', '--as', 'cron-reused');
  };
  await open();
  const pinned = await register('time', due.toISOString(), '--every', 'daily', '--slug', 'cron-reused', '--resume', '--then', '元の会話だけへ送る');
  for (const action of ['kill', 'wait', 'rm']) await rpc(`terminal.${action}`, { terminal: 'cron-reused' });
  await open();
  await check({ now: () => due.getTime() + 1_000 });
  assert.deepEqual([stored(pinned).state, stored(pinned).ext.resume.state], ['triggered', 'pending']);
  assert.doesNotMatch(await received('cron-reused'), /元の会話だけへ送る/);
  await succeed('cancel', pinned);
});

test('external recurring watches without hct schedule stay untouched by hct check and hct ok', async () => {
  const externalId = 'hct-test/lead/watch-ext00001';
  sql(`CREATE wait:ext00001 CONTENT {
    wait_id: "${externalId}",
    owner: "hct-test",
    title: "外部の継続監視",
    subject: "work:lead",
    actor: "agent",
    state: "waiting",
    recurring: true,
    visibility: "private",
    waiting_for: { any: [{ event: "time.reached", ref: "time:2020-01-01T00:00:00.000Z", actor: "external" }] },
    then: { mode: "notify", instruction: "x", target: "session:lead" },
    baseline: { observed_at: d"2020-01-01T00:00:00Z" },
    triggered_by: [],
    created_at: d"2020-01-01T00:00:00Z",
    updated_at: d"2020-01-01T00:00:00Z",
    ext: { tool: "hct", kind: "time" }
  }`);
  const checked = await check();
  assert.deepEqual(checked.triggered, []);
  assert.equal(stored(externalId).state, 'waiting');
  const refused = await hct('ok', externalId);
  assert.deepEqual([refused.code, /継続監視/.test(refused.stderr)], [1, true]);
  assert.equal((await itemOf(externalId)).category, 'watch');
  await succeed('cancel', externalId);
});

test('finish refuses while sending, caps triggered_by while preserving events, avoids duplicate re-registration and ignores unknown schedule formats', async () => {
  const due = inSeconds(3_600);
  const otherDue = inSeconds(14_400);
  const id = await register('time', due.toISOString(), '--every', '1h', '--slug', 'quiet', '--resume', '--then', '競合と再登録の確認');

  const dupWaiting = await succeed('wait', 'time', otherDue.toISOString(), '--every', '1h', '--slug', 'quiet', '--resume', '--then', '競合と再登録の確認');
  assert.match(dupWaiting, new RegExp(`同じ待ちが登録済み: ${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.ok(dupWaiting.includes(`次回: ${formatWhen(due.getTime())}`), dupWaiting);
  assert.ok(!dupWaiting.includes(formatWhen(otherDue.getTime())), dupWaiting);

  const clock = due.getTime() + 1_000;
  await check({ now: () => clock, send: async () => [] });
  assert.equal(stored(id).state, 'triggered');

  const dupTriggered = await succeed('wait', 'time', otherDue.toISOString(), '--every', '1h', '--slug', 'quiet', '--resume', '--then', '競合と再登録の確認');
  assert.match(dupTriggered, new RegExp(`同じ待ちが登録済み: ${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.ok(dupTriggered.includes(`状態: 再開できる（予定 ${formatWhen(due.getTime())}、`), dupTriggered);
  assert.match(dupTriggered, new RegExp(`次回は hct ok ${shortOf(id)} --done の後に決まる`));
  assert.doesNotMatch(dupTriggered, /^次回:/m);
  assert.ok(!dupTriggered.includes(formatWhen(otherDue.getTime())), dupTriggered);

  const token = await claimDelivery(id, { now: new Date() });
  assert.ok(token);
  const whileSending = await hct('ok', id, '--done');
  assert.deepEqual([whileSending.code, /自動通知を送信中/.test(whileSending.stderr)], [1, true]);

  const history = Array.from({ length: 55 }, (_, index) => `hct-test/evt-old-${index}`);
  sql(`UPDATE wait SET ext.resume.state = "sent", triggered_by = ${JSON.stringify(history)} WHERE wait_id = "${id}"`);
  await succeed('ok', id, '--done');
  assert.equal(stored(id).triggered_by.length, 50);

  writeChecks({
    ...readChecks(),
    resumes: { [id]: { reason: '古い失敗', failures: 2, next: Date.now() + 600_000, key: `${id}@${due.toISOString()}` } },
  });
  await check({ now: () => due.getTime() + 10_000, send: async () => [] });
  assert.equal(readChecks().resumes[id], undefined);
  await succeed('cancel', id);

  const futureId = 'hct-test/lead/time-fut00001';
  sql(`CREATE wait:fut00001 CONTENT { wait_id: "${futureId}", owner: "hct-test", title: "未知形式の定期予定", subject: "work:lead", actor: "agent", state: "triggered", recurring: true, visibility: "private", waiting_for: { any: [{ event: "time.reached", ref: "time:2020-01-01T00:00:00.000Z", actor: "external" }] }, then: { mode: "propose", instruction: "送らない", target: "session:lead" }, baseline: { observed_at: d"2020-01-01T00:00:00Z" }, triggered_by: [], created_at: d"2020-01-01T00:00:00Z", updated_at: d"2020-01-01T00:00:00Z", ext: { tool: "hct", kind: "time", schedule: { kind: "cron", expr: "0 9 * * *" }, resume: { state: "pending" } } }`);
  let sendCalls = 0;
  const checked = await check({
    send: async waits => {
      sendCalls += waits.length;
      return [];
    },
  });
  assert.deepEqual([checked.resumed.length, sendCalls, stored(futureId).ext.resume.state], [0, 0, 'pending']);
  await succeed('cancel', futureId);
});
