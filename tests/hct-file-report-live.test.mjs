import assert from 'node:assert/strict';
import fs from 'node:fs';
import { before, test } from 'node:test';
import { rpc } from '../src/hc.mjs';
import { fake, hct, hctWith, list, register, screen, sql, succeed, until } from './hct-live-support.mjs';
import { lastStart, order, readRecord, ready, run, sharedFile, terminal } from './hct-seat-support.mjs';

before(async () => {
  await fake('coord', 'claude', 'idle');
  await succeed('adopt', 'coord', '--as', 'coord');
  await fake('peer', 'claude', 'idle');
  await succeed('adopt', 'peer', '--as', 'peer', '--parent', 'coord');
});

test('file-based report separates report-only from done, keeps read-only commands side-effect-free, and handles swap and normal seats', async () => {
  assert.equal((await run('worker-a', 'claude', '--parent', 'coord')).code, 0);
  await ready('worker-a', 'claude');
  const firstGen = readRecord('worker-a').generation;
  assert.match(firstGen, /^[0-9a-f]{16}$/);
  assert.match(lastStart('claude').prompt, new RegExp(`"generation":"${firstGen}"`));

  const peer = (await rpc('terminal.get', { terminal: 'peer' })).address;
  const wait = await hctWith({ HC_TERMINAL_ID: peer }, 'wait', 'work', 'worker-a', '--then', '続きを進める', '--resume');
  assert.equal(wait.code, 0, wait.stderr);
  const waitId = /: (\S+)\n/.exec(wait.stdout)[1];
  const waitState = () => sql(`SELECT * OMIT id FROM wait WHERE wait_id = "${waitId}"`)[0];

  const emptyCheck = { checked: 0, triggered: [], unresolved: [], resumed: [], restored: [], error: null };
  const coordBefore = (await terminal('coord')).turn;
  const resultPath = sharedFile('worker-a', 'result.md');
  const markerPath = sharedFile('worker-a', 'report.json');

  fs.writeFileSync(resultPath, '下書きのメモ\n');
  assert.equal((await hct('ls')).code, 0);
  assert.equal((await hct('why', 'worker-a')).code, 0);
  assert.equal((await hct('check')).code, 0);
  assert.equal((await terminal('coord')).turn, coordBefore);
  assert.equal(waitState().state, 'waiting');

  const firstNow = Date.now();
  fs.writeFileSync(resultPath, '途中の確認結果\n');
  fs.utimesSync(resultPath, new Date(firstNow), new Date(firstNow));
  fs.writeFileSync(markerPath, JSON.stringify({ version: 1, status: 'report', generation: firstGen }));
  fs.utimesSync(markerPath, new Date(firstNow + 10), new Date(firstNow + 10));

  assert.equal((await hct('ls')).code, 0);
  assert.equal((await hct('why', 'worker-a')).code, 0);
  assert.equal((await terminal('coord')).turn, coordBefore);
  assert.equal(waitState().state, 'waiting');

  const firstCheck = await succeed('check', '--json');
  const firstParsed = JSON.parse(firstCheck);
  assert.ok(Array.isArray(firstParsed.reports));
  assert.ok(firstParsed.reports.some(entry => entry.slug === 'worker-a' && entry.status === 'report' && entry.notified === 'sent' && entry.done === 'none'));
  await until(async () => (await terminal('coord')).turn > coordBefore, '親への定型通知');
  assert.match(await screen('coord'), /worker-a が結果を報告した/);
  assert.doesNotMatch(await screen('coord'), /途中の確認結果/);
  assert.equal(waitState().state, 'waiting');

  const coordAfterReport = (await terminal('coord')).turn;
  const secondCheck = JSON.parse(await succeed('check', '--json'));
  assert.deepEqual(secondCheck, emptyCheck);
  assert.equal((await terminal('coord')).turn, coordAfterReport);

  assert.match(await succeed('result', 'worker-a'), /途中の確認結果/);
  const whyAfterReport = await succeed('why', 'worker-a');
  assert.doesNotMatch(whyAfterReport, /閉じてよさそう|完了を報告済み/);

  order('worker-a', 'busy');
  await until(async () => (await terminal('worker-a')).status?.state === 'working', '作業中');
  const busyNow = Date.now();
  fs.writeFileSync(resultPath, '作業中の結果\n');
  fs.utimesSync(resultPath, new Date(busyNow), new Date(busyNow));
  fs.writeFileSync(markerPath, JSON.stringify({ version: 1, status: 'done', generation: firstGen }));
  fs.utimesSync(markerPath, new Date(busyNow + 10), new Date(busyNow + 10));
  assert.deepEqual(JSON.parse(await succeed('check', '--json')), emptyCheck);
  assert.equal(waitState().state, 'waiting');

  order('worker-a', 'idle');
  await ready('worker-a', 'claude');

  const doneCheck = JSON.parse(await succeed('check', '--json'));
  assert.ok(Array.isArray(doneCheck.reports));
  assert.ok(doneCheck.reports.some(entry => entry.slug === 'worker-a' && entry.status === 'done' && entry.done === 'done' && entry.notified === 'sent'));
  assert.ok(doneCheck.triggered.some(entry => entry.id === waitId && entry.outcome === 'done'));
  assert.equal(waitState().state, 'triggered');
  assert.equal(waitState().ext.outcome, 'done');
  await until(async () => (await screen('peer')).includes('続きを進める'), 'work 待ちの自動再開');
  assert.match(await succeed('result', 'worker-a'), /作業中の結果/);

  order('worker-a', 'next-turn');
  await until(async () => (await terminal('worker-a')).turn >= 3 && ['idle', 'done'].includes((await terminal('worker-a')).status?.state), '後続ターン完了');
  assert.deepEqual(JSON.parse(await succeed('check', '--json')), emptyCheck);
  assert.doesNotMatch(await succeed('why', 'worker-a'), /閉じてよさそう|完了を報告済み/);

  const scheduled = await succeed('check', '--scheduled');
  assert.equal(scheduled, '');

  await succeed('swap', 'worker-a', 'claude');
  await ready('worker-a', 'claude');
  const secondGen = readRecord('worker-a').generation;
  assert.notEqual(secondGen, firstGen);

  const staleNow = Date.now();
  fs.writeFileSync(markerPath, JSON.stringify({ version: 1, status: 'done', generation: firstGen }));
  fs.utimesSync(markerPath, new Date(staleNow), new Date(staleNow));
  assert.deepEqual(JSON.parse(await succeed('check', '--json')), emptyCheck);

  fs.writeFileSync(markerPath, JSON.stringify({ version: 1, status: 'done', generation: secondGen }));
  fs.utimesSync(markerPath, new Date(staleNow + 1_000), new Date(staleNow + 1_000));
  assert.deepEqual(JSON.parse(await succeed('check', '--json')), emptyCheck);

  assert.equal((await run('normal-seat', 'claude', '--parent', 'coord')).code, 0);
  await ready('normal-seat', 'claude');
  const legacyFile = sharedFile('normal-seat', 'legacy.txt');
  fs.writeFileSync(legacyFile, '従来の報告\n');
  assert.equal((await hct('report', legacyFile, '--slug', 'normal-seat')).code, 0);
  assert.deepEqual(JSON.parse(await succeed('check', '--json')), emptyCheck);
  assert.match(await succeed('result', 'normal-seat'), /従来の報告/);

  assert.equal((await list()).errors.waits, null);
  await succeed('ok', waitId, '--done');
  await succeed('close', 'worker-a');
  await succeed('close', 'normal-seat');
});
