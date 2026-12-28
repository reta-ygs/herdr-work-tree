import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { before, test } from 'node:test';
import { CHILD_RULE } from '../src/duties.mjs';
import { rpc } from '../src/hc.mjs';
import { fake, hct, hctWith, list, screen, succeed, until, work } from './hct-live-support.mjs';
import {
  brief, dutyOf, handoff, lastStart, members, nodeDirectory, order, programs, readRecord, readSeat, ready, repo, roleIn, run, sharedFile, sliceOf, starts, terminal,
} from './hct-seat-support.mjs';

const steps = async (...args) => {
  const result = await hct(...args);
  assert.equal(result.code, 0, `${args.join(' ')}: ${result.stdout}${result.stderr}`);
  return result.stdout;
};

before(async () => {
  await fake('coord', 'claude', 'idle');
  await succeed('adopt', 'coord', '--as', 'coord');
});

test('run starts an agent in its own slice with a brief and nothing from hc that could replace the seat', async () => {
  const result = await run('lead-1', 'claude', '--parent', 'coord', '--url', 'https://linear.app/acme/issue/PAY-12', '--model', 'test-model');
  assert.equal(result.code, 0, result.stderr);
  const found = await ready('lead-1', 'claude');
  const start = lastStart('claude');
  assert.equal(start.cwd, fs.realpathSync(repo));
  assert.equal(start.slice, sliceOf('lead-1'));
  assert.equal(start.token, 'none');
  assert.match(start.prompt, /shared\/brief\.md/);
  assert.equal(start.args[0], start.prompt);
  assert.deepEqual([...start.args.slice(1, 3), ...start.args.slice(5, 7)], ['--session-id', start.session, '--model', 'test-model']);
  assert.ok(members('lead-1').includes(String(start.pid)));
  assert.deepEqual([found.labels['tree.parent'], found.labels['link.url'], found.labels['agent.session']], ['coord', 'https://linear.app/acme/issue/PAY-12', start.session]);
  assert.equal(found.parent ?? null, null);
  assert.equal(found.keep, false);
  assert.equal(found.notify, false);
  assert.equal(readRecord('lead-1').phase, 'running');
  for (const place of ['', 'control', 'shared']) assert.equal(fs.statSync(path.join(nodeDirectory('lead-1'), place)).mode & 0o777, 0o700);
  assert.equal(fs.readFileSync(sharedFile('lead-1', 'brief.md'), 'utf8'), fs.readFileSync(brief, 'utf8'));
  assert.equal((await run('lead-1')).code, 1);
  assert.equal((await run('coord')).code, 2);
  assert.match((await run('other', 'agy')).stderr, /会社または所有者不明/);
  assert.equal((await run('other', 'unknown')).code, 2);
  assert.equal((await run('other', 'claude', '--parent', 'nobody')).code, 3);
});

test('a session in a seat learns its role from inside, nested agents do not', async () => {
  const { address } = await terminal('coord');
  const role = await roleIn('lead-1');
  assert.match(role, new RegExp(`リード lead-1（t\\d+）[^]*URL https://linear\\.app/acme/issue/PAY-12[^]*親: coord（${address}）[^]*hct report <ファイル>`));
  assert.doesNotMatch(role, /hc send/);
  assert.equal(await roleIn('lead-1', 'nested'), '');
  assert.equal((await run('worker-1', 'pi', '--parent', 'lead-1')).code, 0);
  await ready('worker-1', 'pi');
  for (const app of ['claude', 'pi']) {
    assert.match(dutyOf(app), /hct が起動した、作業ツリー[^]*hct role/);
    assert.doesNotMatch(dutyOf(app), /--agent/);
  }
  assert.match(await roleIn('worker-1'), /ワーカー worker-1[^]*親: lead-1[^]*hct report/);
  await ready('worker-1', 'pi');
  await steps('close', 'worker-1');
});

test('an empty seat swallows text, keys and interrupts', async () => {
  const { address } = await terminal('lead-1');
  order('lead-1', 'quit');
  await until(() => readSeat('lead-1').phase === 'empty', '空の席');
  assert.equal(readSeat('lead-1').exit, 3);
  const refused = await rpc('terminal.send', { terminal: address, text: `touch ${work}/typed` }).catch(error => error.kind);
  assert.equal(refused, 'blocked');
  await rpc('terminal.send', { terminal: address, text: `touch ${work}/typed`, force: true });
  await rpc('terminal.keys', { terminal: address, keys: ['ctrl+c', 'ctrl+z', 'ctrl+d', 'enter'] });
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.ok(!fs.existsSync(path.join(work, 'typed')));
  assert.equal((await terminal('lead-1')).status.app, 'seat');
  assert.match(await screen(address), /エージェントがいない/);
  const { items, nodes } = await list();
  assert.ok(items.some(item => item.category === 'empty' && item.address === address));
  assert.equal(nodes.find(node => node.slug === 'coord').children[0].reason, 'エージェントなし');
  assert.match(await steps('why', 'lead-1'), /終了コード 3[^]*hct swap lead-1 claude --resume/);
});

test('swap keeps the terminal, resumes the recorded conversation and stops daemonised children', async () => {
  const seat = await terminal('lead-1');
  const { session } = lastStart('claude');
  await steps('swap', 'lead-1', 'claude', '--resume');
  assert.deepEqual([lastStart('claude').resumed, lastStart('claude').session], [true, session]);
  assert.equal((await run('api-1', 'codex', '--parent', 'lead-1')).code, 0);
  const child = await ready('api-1', 'codex');
  assert.equal(child.parent, seat.address);
  order('lead-1', 'daemon');
  await until(() => members('lead-1').length >= 3, '切り離した子');
  const before = members('lead-1');
  assert.equal((await hctWith({ HC_TERMINAL_ID: seat.address }, 'swap', 'lead-1', 'codex')).code, 1);
  await steps('swap', 'lead-1', 'codex');
  const after = await ready('lead-1', 'codex');
  assert.deepEqual([after.address, after.created_ms, after.labels['tree.parent'], after.labels['link.url']], [seat.address, seat.created_ms, 'coord', 'https://linear.app/acme/issue/PAY-12']);
  assert.ok(before.every(pid => !fs.existsSync(`/proc/${pid}`)), before.join());
  assert.equal(after.parent ?? null, null);
  assert.deepEqual([(await terminal('api-1')).address, (await terminal('api-1')).parent], [child.address, seat.address]);
  assert.ok(members('api-1').length > 0);
  const text = handoff('lead-1');
  assert.match(text, new RegExp(`旧セッション: ${session}`));
  assert.match(text, /ブランチ: main[^]*未コミットの変更: 1件[^]*draft\.txt/);
  assert.match(lastStart('codex').prompt, /handoff\.md/);
  assert.equal(readRecord('lead-1').sessions.claude, session);
  await steps('swap', 'lead-1', 'claude', '--resume');
  assert.equal(lastStart('claude').session, session);
});

test('an unmanaged hc child stops the swap before anything is killed', async () => {
  const { address } = await ready('lead-1', 'claude');
  order('lead-1', 'child stray');
  await until(async () => (await rpc('terminal.list')).terminals.some(found => found.name === 'stray'), '管理外の子');
  await ready('lead-1', 'claude');
  const before = members('lead-1');
  const refused = await hct('swap', 'lead-1', 'codex');
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /stray/);
  assert.deepEqual(members('lead-1'), before);
  await rpc('terminal.kill', { terminal: 'stray' });
  await rpc('terminal.wait', { terminal: 'stray' });
});

test('concurrent swaps start one agent', async () => {
  const count = starts().length;
  const results = await Promise.all([hct('swap', 'lead-1', 'codex'), hct('swap', 'lead-1', 'pi'), hct('swap', 'lead-1', 'codex')]);
  assert.deepEqual(results.map(({ code }) => code).sort(), [0, 1, 1], JSON.stringify(results));
  assert.equal(starts().length, count + 1);
  await ready('lead-1', readRecord('lead-1').agent);
});

test('a start that fails or waits for an answer is reported and can be repeated', async () => {
  const noted = () => handoff('lead-1').split('新エージェント: pi').length;
  const before = noted();
  fs.writeFileSync(path.join(work, 'refuse.pi'), '');
  const tight = path.join(work, 'tight.json');
  fs.writeFileSync(tight, JSON.stringify({ ...JSON.parse(fs.readFileSync(process.env.HCT_CONFIG, 'utf8')), minAvailable: '900G' }));
  const forced = await hctWith({ HCT_CONFIG: tight }, 'swap', 'lead-1', 'pi', '--force');
  assert.equal(forced.code, 1);
  assert.match(forced.stderr, /終了コード 7[^]*その後 hct swap lead-1 pi --force で確かめる/);
  assert.match((await hct('why', 'lead-1')).stdout, /差し替えの途中。続き: hct swap lead-1 pi --force\n/);
  const count = starts().length;
  assert.equal((await hctWith({ HCT_CONFIG: tight }, 'swap', 'lead-1', 'pi')).code, 1);
  assert.equal(starts().length, count);
  const failed = await hct('swap', 'lead-1', 'pi');
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /終了コード 7[^]*その後 hct swap lead-1 pi で確かめる/);
  assert.match((await hct('why', 'lead-1')).stdout, /差し替えの途中。続き: hct swap lead-1 pi\n/);
  assert.match((await hct('swap', 'pi')).stderr, /引数は <slug> <claude\|codex\|pi\|agy>/);
  fs.rmSync(path.join(work, 'refuse.pi'));
  fs.writeFileSync(path.join(work, 'ask.pi'), '');
  const asked = await hct('swap', 'lead-1', 'pi');
  assert.equal(asked.code, 1);
  assert.match(asked.stderr, /確認への回答/);
  fs.rmSync(path.join(work, 'ask.pi'));
  const started = starts().length;
  await rpc('terminal.keys', { terminal: (await terminal('lead-1')).address, keys: ['enter'] });
  await steps('swap', 'lead-1', 'pi');
  assert.equal(starts().length, started);
  assert.equal(noted(), before + 1);
});

test('control data with wrong permissions or content is refused', async () => {
  const control = path.join(nodeDirectory('lead-1'), 'control');
  fs.chmodSync(control, 0o755);
  assert.match((await hct('swap', 'lead-1', 'codex')).stderr, /権限/);
  fs.chmodSync(control, 0o700);
  const { address } = await terminal('lead-1');
  order('lead-1', 'quit');
  await until(() => readSeat('lead-1').phase === 'empty', '空の席');
  fs.writeFileSync(path.join(control, 'x'), JSON.stringify({ version: 1, id: 'forged', slug: 'lead-1', agent: 'pi', program: '/bin/sh', resume: false, session: null, model: null, prompt: null }), { mode: 0o600 });
  fs.renameSync(path.join(control, 'x'), path.join(control, 'next.json'));
  await until(() => readSeat('lead-1').failed, '起動の拒否');
  assert.deepEqual(members('lead-1'), []);
  await steps('swap', 'lead-1', 'claude', '--resume');
});

test('a usage limit is shown with its reset time until it is over', async () => {
  const { address } = await ready('lead-1', 'claude');
  order('lead-1', `limit ${Math.floor(Date.now() / 1000) + 7200}`);
  await until(async () => (await terminal('lead-1')).status.state === 'error', '上限');
  const board = await list();
  assert.ok(board.items.some(item => item.category === 'limited' && item.address === address));
  assert.deepEqual([board.limits[0].agent, board.limits[0].scope], ['claude', 'account']);
  assert.match(await steps('ls'), /上限 claude .*まで/);
  assert.match(await steps('why', 'lead-1'), /次の操作: 解除を待つ、hct swap lead-1 .*hct close lead-1 --force/);
  order('lead-1', `limit ${Math.floor(Date.now() / 1000) - 60}`);
  await until(async () => (await list()).items.some(item => item.category === 'lifted'), '上限の解除');
  assert.deepEqual((await list()).limits, []);
  order('lead-1', 'again');
  await until(async () => (await terminal('lead-1')).status.state === 'done', '再開');
  assert.ok(!(await list()).items.some(item => ['limited', 'lifted'].includes(item.category)));
});

test('results reach the parent, next returns news once and close checks what is left', async () => {
  const lead = await terminal('lead-1');
  const child = await terminal('api-1');
  await steps('next', '--parent', 'lead-1', '--timeout', '0');
  assert.match(await steps('next', '--parent', 'lead-1', '--timeout', '1'), /時間内/);
  const waiting = steps('next', '--parent', 'lead-1', '--timeout', '30');
  const file = path.join(work, 'answer.md');
  fs.writeFileSync(file, '結果の本文\n');
  const reported = await hctWith({ HC_TERMINAL_ID: child.address }, 'report', file);
  assert.equal(reported.code, 0, reported.stderr);
  assert.match(reported.stdout, /lead-1 へ知らせた/);
  assert.match(await waiting, /api-1 {2}結果あり/);
  await until(async () => /got:.*hct result api-1/.test(await screen(lead.address)), '親への連絡');
  assert.equal((await hct('close', 'lead-1')).code, 1);
  assert.match((await hct('close', 'api-1')).stderr, /結果をまだ読んでいない/);
  assert.equal(await steps('result', 'api-1'), '結果の本文\n');
  await steps('close', 'api-1');
  assert.equal(await terminal('api-1'), undefined);
  assert.deepEqual(members('api-1'), []);
  assert.equal((await hct('close', 'api-1')).code, 3);
  await ready('lead-1', 'claude');
  await steps('close', 'lead-1');
  const inside = await hctWith({ HC_TERMINAL_ID: (await terminal('coord')).address }, 'run', 'api-1', '--agent', 'pi', '--cwd', repo, '--brief', brief);
  assert.equal(inside.code, 0, inside.stderr);
  const started = await terminal('api-1');
  assert.deepEqual([started.labels['tree.parent'], started.labels['tree.role'], started.parent ?? null], ['coord', 'lead', null]);
  assert.equal(readRecord('api-1').previous.length, 0);
  await ready('api-1', 'pi');
  await steps('close', 'api-1');
});

test('no agent starts beyond the thresholds unless it is forced', async () => {
  const config = path.join(work, 'tight.json');
  fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(process.env.HCT_CONFIG, 'utf8')), minAvailable: '900G' }));
  const count = starts().length;
  const args = ['run', 'tight', '--agent', 'pi', '--cwd', repo, '--brief', brief];
  const refused = await hctWith({ HCT_CONFIG: config }, ...args);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /空きメモリ.*--force/);
  assert.equal(starts().length, count);
  const stats = async () => JSON.parse((await hctWith({ HCT_CONFIG: config }, 'memory-refusals', '--weeks', '1', '--json')).stdout);
  assert.deepEqual(await stats(), { recording: false, weeks: null });
  fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(config)), recordMemoryRefusals: true }));
  assert.equal((await hctWith({ HCT_CONFIG: config }, ...args)).code, 1);
  const forced = await hctWith({ HCT_CONFIG: config }, ...args, '--force');
  assert.equal(forced.code, 0, forced.stderr);
  const { weeks: [row] } = await stats();
  assert.deepEqual([row.total, row.available, row.slice], [1, 1, 0]);
  const line = fs.readFileSync(path.join(process.env.XDG_STATE_HOME, 'hct', 'memory-refusals.jsonl'), 'utf8');
  assert.match(line, /^\{"at":"[\dT:.-]+Z","reasons":\["available"\]\}\n$/);
  await ready('tight', 'pi');
  await steps('close', 'tight');
  const begun = starts().length;
  for (const force of [[], ['--force']]) {
    const blind = await hctWith({ HCT_CONFIG: path.join(work, 'missing.json') }, ...args, ...force);
    assert.equal(blind.code, 1);
    assert.match(blind.stderr, /hct の設定を読めない/);
  }
  const unnamed = await hctWith({ HCT_CONFIG: path.join(work, 'missing.json') }, 'run', 'tight', '--cwd', repo, '--brief', brief);
  assert.equal(unnamed.code, 1);
  assert.match(unnamed.stderr, /hct の設定を読めない/);
  const omitted = await hct('run', 'tight', '--cwd', repo, '--brief', brief);
  assert.equal(omitted.code, 2);
  assert.match(omitted.stderr, /--agent は必須/);
  assert.equal(starts().length, begun);
  fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(process.env.HCT_CONFIG, 'utf8')), companyAgents: ['claude'] }));
  assert.match((await hctWith({ HCT_CONFIG: config }, ...args)).stderr, /このリポジトリでは使えない/);
});

test('only opted-in personal child seats choose Antigravity and hand over without guessing a session', async () => {
  const config = path.join(work, 'personal.json');
  const cwd = path.join(work, 'personal');
  execFileSync('git', ['init', '-q', cwd]);
  const args = ['run', 'auto', '--cwd', cwd, '--brief', brief, '--parent', 'coord'];
  const env = { HCT_CONFIG: config };
  const options = { ...JSON.parse(fs.readFileSync(process.env.HCT_CONFIG, 'utf8')), personalOwners: ['me'], autoSelectPersonalAgent: true };
  const allow = personalAgents => fs.writeFileSync(config, JSON.stringify({ ...options, personalAgents }));
  await steps('link', 'coord', '--url', 'https://linear.app/acme/issue/TSK-711');
  allow(['agy', 'codex']);
  const count = starts().length;
  assert.equal((await hctWith(env, ...args)).code, 2);
  assert.match((await hctWith(env, ...args, '--agent', 'agy', '--force')).stderr, /会社または所有者不明/);
  execFileSync('git', ['-C', cwd, 'remote', 'add', 'origin', 'git@github.com:me/tool.git']);
  assert.equal((await hct(...args)).code, 2);
  const bin = path.join(work, 'untrusted');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(cwd, 'agy'), '#!/bin/sh\nexit 7\n', { mode: 0o755 });
  fs.symlinkSync(path.join(cwd, 'agy'), path.join(bin, 'agy'));
  for (const directory of [cwd, bin]) {
    const unsafe = await hctWith({ ...env, PATH: `${directory}:${process.env.PATH}` }, ...args, '--force');
    assert.match(unsafe.stderr, /書き込めるフォルダー/);
  }
  assert.equal(starts().length, count);
  const result = await hctWith(env, ...args, '--model', 'm1');
  assert.equal(result.code, 0, result.stderr);
  const seat = await ready('auto', 'antigravity');
  const start = lastStart('agy');
  assert.equal(seat.labels['agent.name'], 'agy');
  assert.deepEqual(readRecord('auto').sessions, {});
  assert.deepEqual(start.args, ['--no-server', '--add-dir', path.dirname(sharedFile('auto', 'brief.md')), '--model', 'm1', '-i', start.prompt]);
  assert.match(start.prompt, /hct role[^]*brief\.md/);
  assert.ok(start.prompt.includes(CHILD_RULE));
  assert.match(await roleIn('auto'), /リード auto[^]*--agent を省いて[^]*hct report|リード auto[^]*hct report[^]*--agent を省いて/);
  assert.doesNotMatch(await roleIn('auto'), /TSK-711/);
  assert.match((await hctWith(env, 'swap', 'auto', 'agy', '--resume')).stderr, /再開できる agy の会話がない/);
  assert.equal(readSeat('auto').agent, start.pid);
  assert.deepEqual(starts().slice(count), ['agy']);
  await rpc('terminal.kill', { terminal: seat.address });
  await rpc('terminal.wait', { terminal: seat.address });
  allow(['codex', 'agy']);
  const restored = await hctWith(env, 'up', '--restore', 'auto');
  assert.match(restored.stdout, /新しい会話/);
  await ready('auto', 'antigravity');
  assert.match(lastStart('agy').prompt, /引き継いでください/);
  assert.equal(lastStart('agy').args.includes('--settings'), false);
  assert.deepEqual(readRecord('auto').sessions, {});
  await steps('close', 'auto');
  allow(['agy', 'codex']);
  const explicit = await hctWith(env, ...args, '--agent', 'codex');
  assert.equal(explicit.code, 0, explicit.stderr);
  await ready('auto', 'codex');
  assert.equal((await hctWith(env, 'swap', 'auto', 'agy')).code, 0);
  await ready('auto', 'antigravity');
  assert.match(lastStart('agy').prompt, /引き継いでください/);
  assert.equal(lastStart('agy').args.includes('--settings'), false);
  const remote = owner => execFileSync('git', ['-C', cwd, 'remote', 'set-url', 'origin', `git@github.com:${owner}/tool.git`]);
  remote('acme');
  assert.equal((await hctWith(env, 'swap', 'auto', 'codex')).code, 0);
  await ready('auto', 'codex');
  const current = readSeat('auto');
  const record = readRecord('auto');
  remote('me');
  assert.match((await hctWith(env, 'swap', 'auto', 'agy', '--force')).stderr, /引き継ぎ元/);
  assertStillRunning('auto', current, record);
  await steps('close', 'auto');
  const only = path.join(work, 'only-codex');
  fs.mkdirSync(only);
  fs.copyFileSync(path.join(programs, 'codex'), path.join(only, 'codex'));
  const withoutAgy = { ...env, PATH: [only, ...process.env.PATH.split(':').filter(dir => !fs.existsSync(path.join(dir, 'agy')))].join(':') };
  assert.match((await hctWith(withoutAgy, ...args, '--agent', 'agy')).stderr, /agy が見つからない/);
  const fallback = await hctWith(withoutAgy, ...args);
  assert.equal(fallback.code, 0, fallback.stderr);
  await ready('auto', 'codex');
  await steps('close', 'auto');
});

test('trustAgySeatWorkspace passes only the normalized cwd in trustedWorkspaces for agy run, restore, and swap', async () => {
  const config = path.join(work, 'trust-agy.json');
  const realCwd = path.join(work, 'trust-real');
  const linkCwd = path.join(work, 'trust-link');
  execFileSync('git', ['init', '-q', realCwd]);
  execFileSync('git', ['-C', realCwd, 'remote', 'add', 'origin', 'git@github.com:me/tool.git']);
  fs.symlinkSync(realCwd, linkCwd);
  const env = { HCT_CONFIG: config };
  fs.writeFileSync(config, JSON.stringify({
    ...JSON.parse(fs.readFileSync(process.env.HCT_CONFIG, 'utf8')),
    personalOwners: ['me'],
    personalAgents: ['agy', 'codex'],
    trustAgySeatWorkspace: true,
  }));
  const expectedSettings = JSON.stringify({ trustedWorkspaces: [fs.realpathSync(realCwd)] });
  const assertTrusted = () => {
    const start = lastStart('agy');
    const shared = path.dirname(sharedFile('trust-agy', 'brief.md'));
    assert.deepEqual(start.args, ['--no-server', '--add-dir', shared, '--settings', expectedSettings, '-i', start.prompt]);
    const parsed = JSON.parse(start.args[start.args.indexOf('--settings') + 1]);
    assert.deepEqual(parsed, { trustedWorkspaces: [fs.realpathSync(realCwd)] });
    assert.equal(Object.hasOwn(parsed, 'permissions'), false);
  };
  const runResult = await hctWith(env, 'run', 'trust-agy', '--agent', 'agy', '--cwd', linkCwd, '--brief', brief, '--parent', 'coord');
  assert.equal(runResult.code, 0, runResult.stderr);
  const seat = await ready('trust-agy', 'antigravity');
  assertTrusted();
  await rpc('terminal.kill', { terminal: seat.address });
  await rpc('terminal.wait', { terminal: seat.address });
  const restoreResult = await hctWith(env, 'up', '--restore', 'trust-agy');
  assert.equal(restoreResult.code, 0, restoreResult.stderr);
  await ready('trust-agy', 'antigravity');
  assertTrusted();
  const toCodex = await hctWith(env, 'swap', 'trust-agy', 'codex');
  assert.equal(toCodex.code, 0, toCodex.stderr);
  await ready('trust-agy', 'codex');
  assert.equal(lastStart('codex').args.includes('--settings'), false);
  const backToAgy = await hctWith(env, 'swap', 'trust-agy', 'agy');
  assert.equal(backToAgy.code, 0, backToAgy.stderr);
  await ready('trust-agy', 'antigravity');
  assertTrusted();
  await steps('close', 'trust-agy');
});

test('a seat of an older hct keeps its agent when it cannot start the new one', async () => {
  const config = path.join(work, 'older.json');
  const cwd = path.join(work, 'older');
  const library = path.join(path.dirname(process.env.HCT_TEST_BIN), '..', 'libexec', 'hct');
  const former = path.join(work, 'former');
  fs.mkdirSync(former);
  fs.copyFileSync(path.join(library, 'hct-seat'), path.join(former, 'hct-seat'));
  fs.writeFileSync(path.join(former, 'agents.mjs'), 'export const isSession = () => true;\n');
  execFileSync('git', ['init', '-q', cwd]);
  execFileSync('git', ['-C', cwd, 'remote', 'add', 'origin', 'git@github.com:me/tool.git']);
  fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(process.env.HCT_CONFIG, 'utf8')), personalOwners: ['me'], personalAgents: ['claude', 'pi', 'agy'] }));
  const env = { HCT_CONFIG: config };
  execFileSync(process.execPath, [path.join(library, 'hct.mjs'), 'run', 'older', '--agent', 'claude', '--cwd', cwd, '--brief', brief, '--parent', 'coord'], {
    env: { ...process.env, ...env, HCT_SEAT: path.join(former, 'hct-seat') },
  });
  await ready('older', 'claude');
  const { agent } = readSeat('older');
  const refused = await hctWith(env, 'swap', 'older', 'agy');
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /agy に対応しているか確認できない[^]*hct close older/);
  assert.equal(readSeat('older').agent, agent);
  assert.equal((await hctWith(env, 'swap', 'older', 'pi')).code, 0);
  await ready('older', 'pi');
  await steps('close', 'older');
});

function assertStillRunning(slug, seat, record) {
  assert.deepEqual(readRecord(slug), record);
  assert.equal(readSeat(slug).pid, seat.pid);
  assert.equal(readSeat(slug).agent, seat.agent);
  assert.ok(members(slug).includes(String(seat.agent)));
  process.kill(seat.agent, 0);
}

test('swap checks the running supervisor’s own settings before stopping the agent', async () => {
  const cwd = path.join(work, 'settings');
  execFileSync('git', ['init', '-q', cwd]);
  execFileSync('git', ['-C', cwd, 'remote', 'add', 'origin', 'git@github.com:alice/shop.git']);
  const file = path.join(work, 'restricted.json');
  const settings = { ...JSON.parse(fs.readFileSync(process.env.HCT_CONFIG)), personalOwners: ['alice'], personalAgents: ['codex'] };
  fs.writeFileSync(file, JSON.stringify(settings));
  const call = (bin, config, ...args) => spawnSync(bin, args, { encoding: 'utf8', env: { ...process.env, HCT_CONFIG: config } });
  const { HCT_TEST_RESTRICTED_BIN: restricted, HCT_TEST_EXPANDED_BIN: expanded } = process.env;
  for (const [slug, config] of [['wrapped', ''], ['explicit', file]]) {
    const start = call(restricted, config, 'run', slug, '--cwd', cwd, '--brief', brief, '--agent', 'codex');
    assert.equal(start.status, 0, start.stderr);
    await ready(slug, 'codex');
    const seat = readSeat(slug);
    const record = readRecord(slug);
    const swap = agent => call(expanded, '', 'swap', slug, agent, '--force');
    assert.match(swap('agy').stderr, /agy はこのリポジトリでは使えない/);
    assertStillRunning(slug, seat, record);
    assert.match(await roleIn(slug), /hct role/);
    if (config) {
      assert.match(swap('claude').stderr, /claude はこのリポジトリでは使えない/);
      assertStillRunning(slug, seat, record);
      fs.unlinkSync(config);
      assert.match(swap('claude').stderr, /設定を読めない/);
      assertStillRunning(slug, seat, record);
      fs.writeFileSync(config, JSON.stringify({ ...settings, personalOwners: [] }));
      assert.match(swap('claude').stderr, /所有者の判定が変わった/);
      assertStillRunning(slug, seat, record);
      fs.writeFileSync(config, JSON.stringify({ ...settings, personalAgents: ['codex', 'claude'] }));
    }
    const result = swap('claude');
    assert.equal(result.status, 0, result.stderr);
    await ready(slug, 'claude');
    await steps('close', slug);
  }
});

for (const [slug, bin, reason] of [
  ['previous', process.env.HCT_TEST_PREVIOUS_BIN, /agy に対応しているか確認できない/],
  ['prior', process.env.HCT_TEST_PRIOR_BIN, /引き継ぎ元/],
]) {
  if (!bin) continue;
  test(`a ${slug} supervisor keeps its agent with new settings and unknown history`, async () => {
    const cwd = path.join(work, slug);
    execFileSync('git', ['init', '-q', cwd]);
    execFileSync('git', ['-C', cwd, 'remote', 'add', 'origin', 'git@github.com:alice/shop.git']);
    const config = path.join(work, slug + '.json');
    const settings = {
      ...JSON.parse(fs.readFileSync(process.env.HCT_CONFIG)), personalOwners: ['alice'], personalAgents: ['agy', 'codex', 'claude'],
      autoSelectPersonalAgent: true, limitAgents: false, recordMemoryRefusals: true,
    };
    fs.writeFileSync(config, JSON.stringify(settings));
    execFileSync(bin, ['run', slug, '--cwd', cwd, '--brief', brief, '--agent', 'codex', '--parent', 'coord'], {
      env: { ...process.env, HCT_CONFIG: config },
    });
    await ready(slug, 'codex');
    const seat = readSeat(slug);
    const record = readRecord(slug);
    const next = path.join(work, slug + '-new.json');
    fs.writeFileSync(next, JSON.stringify({ ...settings, personalAgents: ['future', ...settings.personalAgents], future: true }));
    const swap = agent => hctWith({ HCT_CONFIG: next }, 'swap', slug, agent, '--force');
    assert.match((await swap('agy')).stderr, reason);
    assertStillRunning(slug, seat, record);
    const changed = await swap('claude');
    assert.equal(changed.code, 0, changed.stderr);
    await ready(slug, 'claude');
    assert.equal(readRecord(slug).personal, false);
    await steps('close', slug);
  });
}
