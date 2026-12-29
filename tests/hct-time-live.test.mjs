import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { before, test } from 'node:test';
import { check } from '../src/check.mjs';
import { rpc } from '../src/hc.mjs';
import { perform } from '../src/reply.mjs';
import { MIN_DELIVERY_MS, deliver } from '../src/resume.mjs';
import { unlinked } from '../src/text.mjs';
import { formatWhen } from '../src/time.mjs';
import { claimDelivery, lastEnded } from '../src/waits.mjs';
import {
  answer, checkCalls, fake, ghMode, hct, hctWith, list, moveTo, openBoard, press, register, report, screen, shows, sql, succeed, until, work,
} from './hct-live-support.mjs';

const stored = id => sql(`SELECT * OMIT id FROM wait WHERE wait_id = "${id}"`)[0];
const eventsOf = id => sql(`SELECT * OMIT id FROM event WHERE payload.wait_id = "${id}" OR event_id IN (SELECT VALUE triggered_by FROM wait WHERE wait_id = "${id}")[0]`);
const shortOf = id => id.split('/').at(-1);
const runCheck = async (...args) => JSON.parse(await succeed('check', '--json', ...args));
const received = async name => (await rpc('terminal.read', { terminal: name, lines: 500 })).text.replaceAll('\n', '');
const inSeconds = seconds => new Date(Math.ceil(Date.now() / 1000 + seconds) * 1000);
const pause = until => new Promise(resolve => setTimeout(resolve, Math.max(0, until - Date.now()) + 50));
const itemOf = async id => (await list()).items.find(item => item.wait?.id === id);

before(async () => {
  for (const name of ['lead', 'gate', 'quiet']) await succeed('adopt', name, '--as', name);
});

test('a time wait shows its plan, refuses hct ok and is never early', async () => {
  const calls = checkCalls();
  const printed = await succeed('wait', 'time', '明後日 9:00', '--slug', 'gate', '--then', '結果を見る');
  const id = /: (\S+)\n/.exec(printed)[1];
  assert.match(printed, /予定: \d{4}-\d{2}-\d{2}\(.\) 9:00（UTC[+-]\d{2}:\d{2}、いまから \d+日/);
  assert.match(printed, new RegExp(`hct cancel ${shortOf(id)}`));
  const item = await itemOf(id);
  assert.deepEqual([item.category, item.label, /^明後日 9:00 {2}結果を見る$/.test(item.text)], ['planned', '予定', true], item.text);
  const early = await hct('ok', id);
  assert.deepEqual([early.code, /予定の時刻.*の前には進められない/.test(early.stderr)], [1, true]);
  assert.deepEqual(await runCheck(), { checked: 0, triggered: [], unresolved: [], resumed: [], restored: [], error: null });
  assert.deepEqual([stored(id).state, checkCalls()], ['waiting', calls]);
  for (const when of ['今日 0:00', '2026-02-30 9:00', '9時', '400d']) assert.equal((await hct('wait', 'time', when, '--then', 'x')).code, 2, when);
  await succeed('cancel', id);
});

test('a reached time resumes its session once, without GitHub and beside waits GitHub cannot answer', async () => {
  const due = inSeconds(4);
  const id = await register('time', due.toISOString(), '--slug', 'gate', '--resume', '--then', '本番の動きを確かめる');
  const blocked = await register('pr', 'acme/api#7', '--slug', 'lead', '--then', 'x');
  fs.writeFileSync(ghMode, 'limited');
  try {
    assert.deepEqual((await check({ now: () => due.getTime() - 1 })).triggered, []);
    await pause(due);
    const reports = await Promise.all([1, 2, 3].map(() => hct('check', '--json')));
    const all = reports.map(({ stdout }) => JSON.parse(stdout));
    assert.deepEqual(all.flatMap(({ triggered }) => triggered.map(entry => [entry.id, entry.outcome])), [[id, 'reached']]);
    assert.match(all.flatMap(({ triggered }) => triggered)[0].note, /^予定 .*、実際 .*（遅れ /);
    const line = await until(async () => /\[hct の自動通知\] 待ち time-\w+.*本番の動きを確かめる/.exec(await received('gate'))?.[0], '再開の指示');
    assert.ok(line.includes(`予定 ${formatWhen(due.getTime())}、実際 `), line);
    assert.match(line, /利用者の発言ではない.*現在の状況を確認し/);
    await runCheck();
    assert.equal((await received('gate')).split('got:[hct の自動通知]').length, 2);
    assert.deepEqual([stored(id).state, stored(id).ext.outcome, stored(id).ext.resume.state, stored(blocked).state], ['triggered', 'reached', 'sent', 'waiting']);
    const [event, ...others] = eventsOf(id);
    assert.deepEqual([others.length, event.type, new Date(event.time).getTime()], [0, 'time.reached', due.getTime()]);
  } finally {
    fs.writeFileSync(ghMode, 'ok');
  }
  assert.match(await succeed('ok', id), /予定 .*遅れ.*先に現在の状況を確認する[^]*本番の動きを確かめる/);
  await succeed('ok', id, '--done');
  await succeed('cancel', blocked);
});

test('a time that passed while the store was down is caught up, also without gh and for a session that is gone', async () => {
  await fake('leaver', 'codex', 'idle');
  await until(async () => (await rpc('terminal.get', { terminal: 'leaver' })).status?.state === 'idle', 'leaver');
  await succeed('adopt', 'leaver', '--as', 'leaver');
  const due = inSeconds(10);
  const [id, gone] = await Promise.all([
    register('time', due.toISOString(), '--slug', 'quiet', '--resume', '--then', '朝の確認をする'),
    register('time', due.toISOString(), '--slug', 'leaver', '--resume', '--then', '続きを始める'),
  ]);
  await rpc('terminal.kill', { terminal: 'leaver' });
  process.kill(Number(process.env.HCT_TEST_SURREAL_PID), 'SIGKILL');
  await until(async () => (await hct('check')).code !== 0, '保存先の停止');
  await pause(due.getTime() + 1_000);
  const store = spawn(process.env.HCT_TEST_SURREAL_START, [], { detached: true, stdio: 'ignore' });
  store.unref();
  fs.writeFileSync(path.join(work, 'restarted.pid'), String(store.pid));
  await until(() => {
    try { return Boolean(execFileSync('agent-wait-graph-surreal', ['is-ready'], { stdio: 'pipe' })); } catch { return false; }
  }, '保存先の再開', 30_000);
  assert.equal(stored(id).state, 'waiting');

  const calls = checkCalls();
  const checked = await hctWith({ PATH: process.env.PATH.split(':').slice(1).join(':') }, 'check', '--scheduled', '--json');
  assert.equal(checked.code, 0, checked.stderr);
  assert.deepEqual(JSON.parse(checked.stdout).triggered.map(entry => entry.id).sort(), [id, gone].sort());
  assert.equal(checkCalls(), calls);
  await until(async () => /朝の確認をする/.test(await received('quiet')), '遅れた再開の指示');
  const item = await itemOf(gone);
  assert.equal(item.category, 'resumable');
  assert.match(item.text, /セッションなし .*続きを始める/);
  assert.notEqual(stored(gone).ext.resume.state, 'sent');
  for (const wait of [id, gone]) await succeed('ok', wait, '--done');
});

test('a planned time is not handed to a new session of the same name', async () => {
  const open = async () => {
    await fake('reused', 'codex', 'idle');
    await until(async () => (await rpc('terminal.get', { terminal: 'reused' })).status?.state === 'idle', 'reused');
    await succeed('adopt', 'reused', '--as', 'reused');
    const { address, created_ms: created } = await rpc('terminal.get', { terminal: 'reused' });
    return { address, created_ms: created, name: 'reused' };
  };
  await open();
  const due = inSeconds(3_600);
  const id = await register('time', due.toISOString(), '--slug', 'reused', '--resume', '--then', '前の作業を続ける');
  for (const action of ['kill', 'wait', 'rm']) await rpc(`terminal.${action}`, { terminal: 'reused' });
  const seen = await open();
  const item = await itemOf(id);
  assert.deepEqual([item.wait.absent, item.address ?? null], [true, null]);
  const record = stored(id);
  const sent = await perform({ type: 'message' }, { wait: { id, category: 'planned' }, address: seen.address, node: { created: seen.created_ms, name: 'reused' } }, '前の相手への文', () => ({ waits: [record], terminals: [] }));
  assert.equal(sent.state, 'pending');
  await check({ now: () => due.getTime() + 1_000 });
  assert.deepEqual([stored(id).state, stored(id).ext.resume.state], ['triggered', 'pending']);
  assert.doesNotMatch(await received('reused'), /前の相手への文|前の作業を続ける/);
  await succeed('ok', id, '--done');

  const { created_ms: created } = seen;
  const node = { address: seen.address, slug: 'reused', created };
  assert.equal(await lastEnded(node), null);
  const own = await register('review', '仕様', '--slug', 'reused', '--then', 'x');
  await succeed('ok', own);
  await succeed('ok', own, '--done');
  assert.equal((await lastEnded(node)).wait_id, own);
  assert.equal(await lastEnded({ ...node, created: created + 1 }), null);
  sql(`UPDATE wait SET ext.origin = NONE WHERE wait_id = "${own}"`);
  assert.equal(await lastEnded(node), null);
});

test('a slow resume of a reached time leaves GitHub its own time', async () => {
  const due = inSeconds(3_600);
  const id = await register('time', due.toISOString(), '--slug', 'gate', '--resume', '--then', '続きを始める');
  const watched = await register('pr', 'acme/api#8', '--slug', 'lead', '--then', 'x');
  const mergedAt = new Date(Math.ceil(Date.now() / 1000 + 1) * 1000).toISOString();
  answer({ 'acme/api#8': { pullRequest: { state: 'MERGED', createdAt: '2026-01-01T00:00:00Z', mergedAt, closedAt: mergedAt, mergeCommit: { oid: 'd1' }, headRefOid: 'c0', author: { login: 'alice' }, reviews: { nodes: [] }, commits: { nodes: [{ commit: { oid: 'c0' } }] } } } });
  let clock = due.getTime() + 1_000;
  const report = await check({ now: () => clock, send: async waits => {
    clock += 61_000;
    return waits.map(({ wait_id: sent }) => ({ id: sent, state: 'pending', reason: 'x' }));
  } });
  assert.deepEqual([report.checked, report.error, report.triggered.map(entry => entry.outcome)], [1, null, ['reached', 'merged']]);
  for (const wait of [id, watched]) await succeed('ok', wait, '--done');
});

const ready = async (slug, title) => {
  const id = await register('review', title, '--slug', slug, '--resume', '--then', title);
  await succeed('ok', id);
  return id;
};

test('a slow time delivery reserves its destination while GitHub and other terminals progress', async () => {
  const due = inSeconds(3_600);
  const first = await register('time', due.toISOString(), '--slug', 'gate', '--resume', '--then', '時刻を優先');
  const same = await ready('gate', '同じ宛先');
  const other = await ready('quiet', '別の宛先');
  const watched = await register('pr', 'acme/api#19', '--slug', 'lead', '--then', '確認する');
  const sent = [];
  const clock = due.getTime() + 1_000;
  const send = async (waits, options) => {
    if (waits[0].wait_id === first) await until(() => sent.length > 0, '別の宛先の送信');
    return deliver(waits, { ...options, request: async (method, params, { timeout }) => {
      sent.push({ method, params, timeout });
      return { turn: 1, started: false };
    } });
  };
  const result = await check({ now: () => clock, send });
  assert.equal(result.checked, 1);
  assert.deepEqual(result.resumed.map(({ id, state }) => [id, state]), [[first, 'sent'], [same, 'pending'], [other, 'sent']]);
  assert.deepEqual(sent.map(({ method, params }) => [method, params.force, params.if]), [['terminal.send', false, 'idle'], ['terminal.send', false, 'idle']]);
  assert.match(sent[0].params.text, /別の宛先/);
  assert.match(sent[1].params.text, /時刻を優先/);
  assert.ok(sent.every(({ timeout }) => timeout > 26_000 + 60_000 && timeout < 240_000));
  assert.equal(stored(same).ext.resume.state, 'pending');
  await succeed('cancel', watched);
  assert.deepEqual((await runCheck()).resumed.map(({ id, state }) => [id, state]), [[same, 'sent']]);
  for (const id of [first, same, other]) await succeed('ok', id, '--done');
});

test('a short budget after claiming defers the send, a response timeout never retries', async () => {
  const id = await ready('gate', '非公開の題名');
  let clock = Date.now();
  let attempts = 0;
  const [late] = await deliver([stored(id)], {
    now: () => clock,
    claim: async (...args) => {
      const token = await claimDelivery(...args);
      clock += 130_000;
      return token;
    },
    request: async () => { attempts += 1; },
  });
  assert.deepEqual([late.state, attempts, stored(id).ext.resume.state], ['pending', 0, 'pending']);
  assert.match(late.reason, /時間が足りない/);
  const log = await hctWith({ HC_SOCKET: path.join(work, 'absent.sock') }, 'check', '--scheduled');
  assert.match(log.stdout, /未送信（hc が動いていない） 1件/);
  assert.doesNotMatch(log.stdout + log.stderr, /非公開|review-|gate/);
  const request = async () => {
    attempts += 1;
    return rpc('terminal.wait', { terminal: 'shell' }, { timeout: 50 });
  };
  const run = () => check({ send: (waits, options) => deliver(waits, { ...options, request }) });
  const [lost] = (await run()).resumed;
  assert.equal(lost.state, 'unknown');
  assert.match(lost.reason, /時間切れ/);
  assert.equal(stored(id).ext.resume.reason, lost.reason);
  assert.match((await itemOf(id)).text, /届いたか不明（hc の送信応答が時間切れ）/);
  assert.deepEqual((await run()).resumed, []);
  assert.equal(attempts, 1);
  await succeed('ok', id, '--done');
});

test('only known pre-send failures release the claim for another check', async () => {
  const id = await ready('gate', '送信前の失敗');
  const attempt = async request => (await deliver([stored(id)], { request }))[0];
  const missing = await attempt(async (...args) => {
    const original = process.env.PATH;
    try {
      process.env.PATH = work;
      return await rpc(...args);
    } finally {
      process.env.PATH = original;
    }
  });
  assert.deepEqual([missing.state, stored(id).ext.resume.state], ['pending', 'pending']);
  assert.match(missing.reason, /起動できない/);
  const refuse = kind => async () => { throw Object.assign(new Error('非公開の詳細'), { kind }); };
  const changed = await attempt(refuse('status_mismatch'));
  assert.equal(changed.state, 'pending');
  assert.match(changed.reason, /状態が変わった/);
  assert.deepEqual((await runCheck()).resumed.map(entry => entry.state), ['sent']);
  await succeed('ok', id, '--done');
  for (const request of [refuse('cancelled'), refuse('unavailable'), async () => ({ started: false })]) {
    const lost = await ready('quiet', '送信結果が不明');
    const [result] = await deliver([stored(lost)], { request });
    assert.equal(result.state, 'unknown');
    assert.doesNotMatch(result.reason, /非公開/);
    assert.deepEqual((await runCheck()).resumed, []);
    await succeed('ok', lost, '--done');
  }
});

test('no delivery begins so late that the service could end it', async () => {
  const due = inSeconds(3_600);
  const id = await register('time', due.toISOString(), '--slug', 'gate', '--resume', '--then', '続き');
  await check({ now: () => due.getTime() + 1_000, send: async () => [] });
  sql(`UPDATE wait SET ext.kind = "ci", waiting_for = { any: [{ event: "ci.passed", ref: "pr:acme/api#1" }] } WHERE wait_id = "${id}"`);
  let clock = due.getTime() + 100_000;
  const startedAt = clock - 70_000;
  const limits = [];
  let attempted = false;
  const result = await check({
    now: () => clock, startedAt,
    send: async (waits, options) => {
      limits.push(options.until);
      assert.equal(options.deadline, startedAt + 210_000);
      if (limits.length > 1) return deliver(waits, { ...options, request: async () => { attempted = true; } });
      return waits.map(({ wait_id: sent }) => ({ id: sent, state: 'pending', reason: 'x' }));
    },
    restore: async (waits, { startBy, confirmBy }) => {
      assert.equal(startBy, startedAt + 75_000);
      limits.push(confirmBy);
      clock = confirmBy + 1;
      return { results: [], ready: waits, restored: 'gate' };
    },
  });
  assert.deepEqual([result.restored, attempted, stored(id).ext.resume.state], [['gate'], false, 'pending']);
  assert.match(result.resumed[0].reason, /時間が足りない/);
  assert.equal(limits.length, 3);
  assert.equal(MIN_DELIVERY_MS, 140_000);
  for (const limit of limits) assert.ok(limit + MIN_DELIVERY_MS < startedAt + 240_000, String(limit - startedAt));
  assert.deepEqual((await runCheck()).resumed.map(entry => entry.state), ['sent']);
  await succeed('cancel', id);
});

test('the board links references, pipes and the switch keep them out', async () => {
  answer({});
  await succeed('link', 'lead', '--url', 'https://linear.app/acme/issue/OPS-7', '--url', 'https://github.com/acme/shop/pull/41');
  const id = await register('pr', 'acme/api#9', '--slug', 'gate', '--then', 'x');
  const raw = path.join(work, 'linked.raw');
  const quote = word => `'${word.replaceAll("'", "'\\''")}'`;
  const record = file => argv => [process.env.HCT_TEST_RECORDER, '-qfc', argv.map(quote).join(' '), file];
  await openBoard('linked', 110, 30, '--all', record(raw));
  const plain = path.join(work, 'plain.raw');
  await openBoard('plain', 110, 30, '--all', argv => record(plain)(['env', 'HCT_HYPERLINKS=0', ...argv]));
  const seen = {};
  for (const name of ['linked', 'plain']) {
    await shows(name, /←→: タブ/);
    await moveTo(name, /❯ ◔ gate/, { stableList: true });
    seen[name] = await shows(name, /対象: pr:acme\/api#9/);
    await moveTo(name, /❯ \S lead/, { stableList: true });
    seen[name] += await shows(name, /URL: https:\/\/linear\.app\/acme\/issue\/OPS-7[^]*https:\/\/github\.com\/acme\/shop\/pull\/41/);
  }
  const rows = text => text.split('\n').filter(line => /acme\/api#9|OPS-7/.test(line)).map(line => {
    const right = line.indexOf('││');
    return line.slice(right >= 0 ? right + 1 : line.indexOf('│'));
  });
  assert.deepEqual(rows(seen.linked), rows(seen.plain));
  const written = fs.readFileSync(raw, 'utf8');
  for (const [url, text] of [
    ['https://github.com/acme/api/pull/9', 'pr:acme/api#9'],
    ['https://linear.app/acme/issue/OPS-7', 'https://linear.app/acme/issue/OPS-7'],
    ['https://github.com/acme/shop/pull/41', 'https://github.com/acme/shop/pull/41'],
  ]) {
    assert.ok(written.includes(`\u001b]8;;${url}\u0007${text}\u001b]8;;\u0007`), url);
  }
  assert.ok(!fs.readFileSync(plain, 'utf8').includes('\u001b]8;'));

  const piped = await succeed('ls');
  assert.doesNotMatch(piped, /\u001b/);
  assert.doesNotMatch(await succeed('ls', '--json'), /\\u001b|\u001b/);
  const terminal = execFileSync(process.env.HCT_TEST_RECORDER, ['-qc', `${process.env.HCT_TEST_BIN} ls`, '/dev/null'], { encoding: 'utf8', env: { ...process.env, TERM: 'xterm-256color', TERM_PROGRAM: '' }, stdio: ['ignore', 'pipe', 'ignore'] });
  assert.match(terminal, /\u001b\]8;;https:\/\/github\.com\/acme\/api\/pull\/9\u001b\\/);
  assert.match(unlinked(terminal), /acme\/api#9/);
  for (const name of ['linked', 'plain']) await press(name, 'ctrl+c', /view exit 0/);
  await succeed('cancel', id);
});

test('a stopped session shows its last wait and the ways to go on', async () => {
  await report('lead', 'idle');
  const id = await register('review', '仕様: 締め日', '--slug', 'lead', '--then', '仕様に反映する');
  await succeed('ok', id, '--note', '月末締め');
  await succeed('ok', id, '--done');
  await openBoard('desk', 100, 40);
  await shows('desk', /✕ lead [^\n]*\n│? +codex[^\n]*次の予定が未登録/);
  const choose = async (label, after) => {
    await moveTo('desk', new RegExp(`❯ .*${label}`));
    return press('desk', 'enter', after);
  };
  await choose('✕ lead', /前回の待ち[^]*仕様: 締め日 → approved 月末締め/);
  const detail = await screen('desk');
  assert.match(detail, /止まってから[^]*仕様に反映する[^]*続きを頼む[^]*待ちの登録を頼む[^]*閉じる（/);
  await choose('待ちの登録を頼む', /いま何かの終わりを待っているなら/);
  await press('desk', 'esc', /Esc|閉じる（/);
  assert.doesNotMatch(await received('lead'), /利用者のメッセージ/);
  await press('desk', 'ctrl+c', /view exit 0|閉じる（|❯/);
  if (!/view exit 0/.test(await screen('desk'))) await press('desk', 'ctrl+c', /view exit 0/);
});
