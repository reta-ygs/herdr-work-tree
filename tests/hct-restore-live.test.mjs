import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { buildBoard } from '../src/board.mjs';
import { rpc } from '../src/hc.mjs';
import { describeNodes } from '../src/observe.mjs';
import { actionsFor, perform, promptFor } from '../src/reply.mjs';
import { resolveTarget } from '../src/resume.mjs';
import { indexTargets } from '../src/sections.mjs';
import { readAllSessions } from '../src/hc.mjs';
import { lastEnded, listActive } from '../src/waits.mjs';
import { fake, hct, hctWith, list, register, sql, until, work } from './hct-live-support.mjs';
import { dutyOf, handoff, killedSwap, lastStart, members, nodeDirectory, order, programs, readRecord, readSeat, ready, repo, roleIn, run, sharedFile, starts, terminal } from './hct-seat-support.mjs';

const steps = async (...args) => {
  const result = await hct(...args);
  assert.equal(result.code, 0, `${args.join(' ')}: ${result.stdout}${result.stderr}`);
  return result.stdout;
};
const waitOf = id => sql(`SELECT * OMIT id FROM wait WHERE wait_id = "${id}"`)[0];
const resolve = async wait => {
  const all = await readAllSessions();
  return resolveTarget({ ...all, terminals: all.terminals.filter(found => found.state === 'live') }, wait);
};
const restart = async () => {
  execFileSync('hc', ['server', 'stop'], { stdio: 'ignore' });
  await until(async () => (await rpc('terminal.list', { all: true }).catch(() => null))?.terminals.every(found => found.state === 'finished'), 'hc の再起動');
};
const questions = async (slug, ...texts) => {
  const ids = [];
  for (const text of texts) ids.push(/: (\S+)\n/.exec(await steps('ask', text, '--slug', slug))[1]);
  return ids;
};
const answerIn = async (id, warning) => {
  const all = await readAllSessions();
  const terminals = all.terminals.filter(found => found.state === 'live');
  const waits = await listActive();
  const target = indexTargets(buildBoard({ terminals, waits, seats: describeNodes(all) })).get(`q:${id}`);
  const live = () => ({ terminals, waits });
  const [action] = actionsFor(target);
  assert.match(promptFor(action, action.item, live).warning(), warning);
  const result = await perform(action, action.item, '答えた', live);
  assert.deepEqual([result.state, result.isAutomatic], ['pending', true]);
};

test('up starts the coordinator as a seat once and swap works for it from outside', async () => {
  const results = await Promise.all(Array.from({ length: 3 }, () => hct('up', '--agent', 'claude', '--cwd', repo)));
  assert.ok(results.every(({ code }) => code === 0), JSON.stringify(results));
  assert.equal(results.filter(({ stdout }) => stdout.startsWith('コーディネーターを起動した')).length, 1);
  assert.deepEqual(starts(), ['claude']);
  assert.match(lastStart('claude').prompt, /Coordinator[^]*handoff\.md/);
  assert.match(dutyOf('claude'), /コーディネーターである/);
  const { address } = await ready('coord', 'claude');
  assert.match(await roleIn('coord'), /コーディネーター coord（t\d+）[^]*coord\/shared\/handoff\.md（まだ何も書いていない）/);
  await steps('swap', 'coord', 'codex');
  await ready('coord', 'codex');
  assert.match(handoff('coord'), /旧エージェント: claude/);
  assert.match(await roleIn('coord'), /handoff\.md（まだ何も書いていない）\n- .*いま書く/);
  await steps('swap', 'coord', 'claude');
  await ready('coord', 'claude');
  const written = new Date(Date.now() - 7_200_000);
  fs.appendFileSync(sharedFile('coord', 'handoff.md'), '決めたこと\n');
  fs.utimesSync(sharedFile('coord', 'handoff.md'), written, written);
  await steps('swap', 'coord', 'codex');
  assert.match(handoff('coord'), /決めたこと[^]*旧エージェント: claude/);
  assert.match(await roleIn('coord'), /最後に書いた時刻[^]*1 時間以上更新していない/);
  assert.equal((await ready('coord', 'codex')).address, address);
  assert.match(lastStart('codex').prompt, /Coordinator/);
  assert.ok(lastStart('codex').args.includes('--no-daemon'));
  assert.match(dutyOf('codex'), /コーディネーターである/);
  await steps('swap', 'coord', 'claude', '--resume');
  assert.match(dutyOf('claude'), /コーディネーターである/);
});

test('up starts over on request and with the agent that is installed', async () => {
  const only = path.join(work, 'only-codex');
  fs.mkdirSync(only);
  fs.copyFileSync(path.join(programs, 'codex'), path.join(only, 'codex'));
  const withoutClaude = { PATH: [only, ...process.env.PATH.split(':').filter(directory => !fs.existsSync(path.join(directory, 'claude')))].join(':') };
  const { session } = lastStart('claude');
  await ready('coord', 'claude');
  await rpc('terminal.kill', { terminal: (await terminal('coord')).address });
  assert.match((await hctWith(withoutClaude, 'up', '--agent', 'claude')).stderr, /claude が見つからない/);
  const other = await hctWith(withoutClaude, 'up', '--new', '--cwd', repo);
  assert.equal(other.code, 0, other.stderr);
  assert.match(other.stdout, /^コーディネーターを起動した/);
  await ready('coord', 'codex');
  await rpc('terminal.kill', { terminal: (await terminal('coord')).address });
  assert.match(await steps('up', '--agent', 'claude', '--cwd', repo), /^コーディネーターを起動した/);
  assert.notEqual(lastStart('claude').session, session);
  assert.equal(lastStart('claude').resumed, false);
});

test('a coordinator that starts over keeps what its predecessor wrote down', async () => {
  const file = sharedFile('coord', 'handoff.md');
  const kill = async slug => {
    const { address } = await terminal(slug);
    await rpc('terminal.kill', { terminal: address });
    await rpc('terminal.wait', { terminal: address });
  };
  const replace = async (agent, ...options) => {
    const shown = await steps('up', '--no-attach', '--agent', agent, ...options);
    assert.match(shown, /^コーディネーターを起動した/);
    await ready('coord', agent);
    return shown;
  };
  const written = new Date(Date.now() - 7_200_000);
  const other = path.join(work, 'other-folder');
  fs.mkdirSync(other);
  await ready('coord', 'claude');
  fs.appendFileSync(file, 'DECISION-X\n');
  fs.utimesSync(file, written, written);
  for (const [agent, ...options] of [['codex', '--cwd', repo], ['codex', '--cwd', other], ['codex', '--new', '--cwd', repo]]) {
    await kill('coord');
    const [, kept] = (await replace(agent, ...options)).match(/handoff\.md を引き継いだ。以前のフォルダー: (\S+)/);
    assert.match(fs.readFileSync(path.join(kept, 'shared', 'handoff.md'), 'utf8'), /DECISION-X/);
    assert.match(handoff('coord'), /DECISION-X/);
    assert.equal(fs.statSync(file).mtimeMs, written.getTime());
    assert.match(await roleIn('coord'), /最後に書いた時刻[^]*1 時間以上更新していない/);
  }
  assert.match(handoff('coord'), /DECISION-X[^]*旧エージェント: claude[^]*新エージェント: codex/);

  await kill('coord');
  fs.rmSync(file);
  await steps('up', '--no-attach');
  await ready('coord', 'codex');
  assert.match(handoff('coord'), /席の作り直し/);
  assert.match(await roleIn('coord'), /handoff\.md（まだ何も書いていない）\n- .*いま書く/);

  await kill('coord');
  fs.writeFileSync(file, 'x'.repeat(1024 * 1024 + 1));
  const [, kept] = (await replace('claude', '--cwd', repo)).match(/handoff\.md は使えないため引き継いでいない（.*大きすぎる.*）: (\S+)/);
  assert.ok(fs.statSync(kept).size > 1024 * 1024);
  assert.ok(handoff('coord').includes(kept));
  assert.match(await roleIn('coord'), /まだ何も書いていない/);
  await kill('coord');
  await replace('codex', '--cwd', repo);
  assert.ok(handoff('coord').includes(kept));
  assert.match(await roleIn('coord'), /まだ何も書いていない/);

  fs.appendFileSync(file, 'DECISION-Y\n');
  await steps('close', 'coord', '--force');
  await replace('claude', '--cwd', repo);
  assert.match(handoff('coord'), /DECISION-Y/);

  const closed = path.join(path.dirname(path.dirname(nodeDirectory('coord'))), 'closed');
  const interrupt = async () => {
    await kill('coord');
    fs.renameSync(nodeDirectory('coord'), path.join(closed, `coord-${Date.now()}`));
    for (const name of ['', 'control', 'shared']) fs.mkdirSync(path.join(nodeDirectory('coord'), name), { mode: 0o700 });
    fs.writeFileSync(file, '# template\n', { mode: 0o600 });
  };
  await interrupt();
  await replace('codex', '--cwd', repo);
  assert.match(handoff('coord'), /DECISION-Y[^]*旧エージェント: claude[^]*新エージェント: codex/);
  const { session } = lastStart('codex');
  await interrupt();
  assert.match(await steps('up', '--no-attach'), /同じ会話を再開した/);
  await ready('coord', 'codex');
  assert.equal(lastStart('codex').session, session);
  assert.match(handoff('coord'), /DECISION-Y/);

  const body = `DECISION-Z\n${'あ'.repeat(349_000)}`;
  const full = body + 'x'.repeat(1024 * 1024 - Buffer.byteLength(body));
  fs.writeFileSync(file, full);
  for (const agent of ['claude', 'codex']) {
    await kill('coord');
    await replace(agent, '--cwd', repo);
    assert.ok(handoff('coord') === full);
    assert.equal(fs.readdirSync(path.dirname(file)).filter(name => name.startsWith('handoff-record-')).length, 1);
  }

  const own = path.join(work, 'own-repo');
  execFileSync('git', ['init', '-q', own]);
  execFileSync('git', ['-C', own, 'remote', 'add', 'origin', 'git@github.com:me/tool.git']);
  const config = path.join(work, 'vendors.json');
  fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(process.env.HCT_CONFIG, 'utf8')), personalOwners: ['me'], personalAgents: ['claude', 'codex'], companyAgents: ['claude'] }));
  const upWith = async agent => {
    const result = await hctWith({ HCT_CONFIG: config }, 'up', '--no-attach', '--agent', agent, '--cwd', own);
    assert.equal(result.code, 0, result.stderr);
    await ready('coord', agent);
    return result.stdout;
  };
  await kill('coord');
  await replace('claude', '--cwd', repo);
  fs.writeFileSync(file, 'DECISION-W\n');
  await kill('coord');
  assert.match(await upWith('claude'), /handoff\.md を引き継いだ/);
  assert.match(handoff('coord'), /DECISION-W/);
  assert.match((await hctWith({ HCT_CONFIG: config }, 'swap', 'coord', 'codex')).stderr, /このリポジトリでは使えない/);
  await kill('coord');
  assert.match(await upWith('codex'), /handoff\.md は引き継いでいない（codex はこのリポジトリでは使えない/);
  assert.doesNotMatch(handoff('coord'), /DECISION-W/);
  await kill('coord');
  await replace('claude', '--cwd', repo);
});

test('a swap killed at any step is completed by running it again', async () => {
  assert.equal((await run('work-1', 'claude', '--parent', 'coord')).code, 0);
  assert.equal((await run('leaf', 'pi', '--parent', 'work-1')).code, 0);
  const seat = await ready('work-1', 'claude');
  let from = 'claude';
  for (const step of ['intent', 'stopped', 'handoff', 'recorded', 'requested', 'started']) {
    const to = from === 'claude' ? 'codex' : 'claude';
    await ready('work-1', from);
    const { session } = lastStart(from);
    const count = starts().length;
    order('work-1', 'daemon');
    await until(() => members('work-1').length >= 3, '切り離した子');
    const old = members('work-1');
    const killed = await killedSwap(step, 'work-1', to);
    assert.equal(killed.signal, 'SIGKILL', `${step}: ${killed.output}`);
    await steps('swap', 'work-1', to);
    const after = await ready('work-1', to);
    assert.equal(after.address, seat.address, step);
    assert.equal(starts().length, count + 1, step);
    assert.ok(old.every(pid => !fs.existsSync(`/proc/${pid}`)), step);
    const record = readRecord('work-1');
    assert.deepEqual([record.phase, record.agent, record.swap, record.sessions[from]], ['running', to, undefined, session], step);
    assert.equal(handoff('work-1').split(`旧セッション: ${session}`).length, 2, step);
    from = to;
  }
  assert.ok(await terminal('leaf'));
});

test('a seat whose supervisor was killed is restored after its leftovers are gone', async () => {
  await ready('work-1', 'claude');
  order('work-1', 'daemon');
  await until(() => members('work-1').length >= 3, '切り離した子');
  const old = members('work-1');
  const { address, pid } = await terminal('work-1');
  const { session } = lastStart('claude');
  process.kill(pid, 'SIGKILL');
  await until(async () => (await rpc('terminal.get', { terminal: address })).state === 'finished', '席の異常終了');
  assert.equal((await hct('swap', 'work-1', 'codex')).code, 1);
  assert.equal((await run('work-1')).code, 1);
  assert.deepEqual((await list()).lost.map(({ slug }) => slug), ['work-1']);
  assert.match(await steps('up', '--restore', 'work-1'), /同じ会話を再開/);
  assert.ok(old.every(other => !fs.existsSync(`/proc/${other}`)));
  const start = lastStart('claude');
  assert.deepEqual([start.session, start.resumed, start.prompt], [session, true, '']);
  assert.match(dutyOf('claude'), /hct が起動した、作業ツリー/);
  assert.notEqual((await ready('work-1', 'claude')).address, address);
  assert.equal(readRecord('work-1').previous.at(-1).address, address);
});

test('after a restart seats come back parents first with their waits, and nothing starts by itself', async () => {
  await fake('manual', 'claude', 'idle');
  await steps('adopt', 'manual', '--as', 'manual', '--parent', 'coord', '--url', 'https://linear.app/acme/issue/PAY-7');
  await fake('gone', 'codex', 'idle');
  await steps('adopt', 'gone', '--as', 'gone');
  await rpc('terminal.kill', { terminal: 'gone' });
  await steps('link', 'work-1', '--url', 'https://linear.app/acme/issue/PAY-12');
  const waitId = await register('work', 'later', '--slug', 'work-1', '--then', '続き', '--resume');
  const strange = await register('work', 'later', '--slug', 'manual', '--then', '続き', '--resume');
  const past = await register('review', '前の確認', '--slug', 'work-1', '--then', 'x');
  await steps('ok', past);
  await steps('ok', past, '--done');
  const planned = await register('time', new Date(Date.now() + 86_400_000).toISOString(), '--slug', 'work-1', '--title', '翌日の続き', '--then', 'x', '--resume');
  const before = Object.fromEntries(await Promise.all(['coord', 'work-1', 'leaf', 'manual'].map(async slug => [slug, await terminal(slug)])));
  const sessions = Object.fromEntries(['coord', 'work-1', 'leaf'].map(slug => [slug, readRecord(slug).sessions[readRecord(slug).agent]]));
  assert.equal((await resolve(waitOf(waitId))).terminal.address, before['work-1'].address);
  const asking = await questions('work-1', '失われた間に答える？', '戻った後に答える？');
  await restart();
  const count = starts().length;
  await answerIn(asking[0], /動作中のセッションがないため、回答だけを記録する。hct up --restore work-1 で席を作り直す/);
  assert.equal(waitOf(asking[0]).ext.resume.state, 'pending');
  await steps('check');
  assert.deepEqual([waitOf(asking[0]).ext.resume.state, starts().length], ['pending', count]);

  const { lost } = await list();
  assert.deepEqual(lost.map(({ slug }) => slug).sort(), ['coord', 'leaf', 'manual', 'work-1']);
  const manual = lost.find(({ slug }) => slug === 'manual');
  assert.deepEqual([manual.kind, manual.session, manual.agent, manual.labels['link.issue']], ['adopted', null, 'claude', 'https://linear.app/acme/issue/PAY-7']);
  assert.match(manual.command, /^cd \S+ && claude --resume$/);
  const shown = await steps('up', '--no-attach');
  assert.match(shown, /^コーディネーターを作り直し、同じ会話を再開した[^]*動いていない席:\n {2}work-1[^]*\n {2}leaf[^]*hct up --restore[^]*manual[^]*claude --resume/);
  assert.deepEqual(starts().slice(count), ['claude']);

  const config = path.join(work, 'narrow.json');
  fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(process.env.HCT_CONFIG, 'utf8')), maxAgents: 2 }));
  const partial = await hctWith({ HCT_CONFIG: config }, 'up', '--restore');
  assert.equal(partial.code, 1);
  assert.match(partial.stdout, /work-1 を作り直した/);
  assert.match(partial.stderr, /leaf: .*上限 2 件/);
  await steps('up', '--restore');
  for (const slug of ['coord', 'work-1', 'leaf']) {
    const after = await terminal(slug);
    const kept = found => Object.fromEntries(['tree.slug', 'tree.parent', 'tree.role', 'link.issue', 'wait.subject'].map(name => [name, found.labels[name]]));
    assert.notEqual(after.address, before[slug].address);
    assert.deepEqual(kept(after), kept(before[slug]));
    assert.equal(readRecord(slug).sessions[readRecord(slug).agent], sessions[slug]);
  }
  assert.equal((await terminal('leaf')).parent, (await terminal('work-1')).address);
  assert.equal((await terminal('work-1')).parent ?? null, null);
  assert.equal((await resolve(waitOf(waitId))).terminal.address, (await terminal('work-1')).address);
  const { address, created_ms: created } = await terminal('work-1');
  const seat = describeNodes(await readAllSessions()).nodes.get(address);
  assert.equal((await lastEnded({ address, slug: 'work-1', created, seat }))?.wait_id, past);
  assert.equal(await lastEnded({ address, slug: 'work-1', created, seat: { previous: [] } }), null);
  assert.equal((await list()).items.find(item => item.wait?.id === planned).address, address);
  assert.match(await roleIn('work-1'), /答えを待っている質問: 1件[^]*戻った後に答える？[^]*待ち: 3件[^]*翌日の続き[^]*回答あり[^]*失われた間に答える？/);
  assert.deepEqual(await questions('work-1', '戻った後に答える？'), [asking[1]]);
  await ready('work-1', readRecord('work-1').agent);
  await until(async () => { await steps('check'); return waitOf(asking[0]).ext.resume.state === 'sent'; }, '復元後の回答');
  await steps('check');
  const typed = (await rpc('terminal.read', { terminal: address, lines: 500 })).text.replaceAll('\n', '');
  assert.equal(typed.split('got:').filter(text => /^\[hct view での利用者の回答\] 質問 question-\w{8}「失われた間に答える？」への回答。[^「]*「答えた」/.test(text)).length, 1);
  await steps('ok', asking[0], '--done');
  await steps('cancel', asking[1]);
  await steps('cancel', planned);

  await fake('manual', 'claude', 'idle');
  await steps('adopt', 'manual', '--as', 'manual');
  assert.match((await resolve(waitOf(strange))).reason, /別のセッション/);
  assert.deepEqual((await list()).lost, []);
  for (const id of [waitId, strange]) await steps('cancel', id);
});

test('a slug that was closed and used again does not inherit old waits', async () => {
  const waitId = await register('work', 'later', '--slug', 'leaf', '--then', '続き', '--resume');
  const wait = waitOf(waitId);
  await steps('cancel', waitId);
  await ready('leaf', 'pi');
  await steps('close', 'leaf');
  assert.equal((await run('leaf', 'pi', '--parent', 'coord')).code, 0);
  assert.match((await resolve(wait)).reason, /別のセッション/);
});

test('killing a seat through hc leaves nothing running and close forgets it', async () => {
  const { address } = await ready('leaf', 'pi');
  order('leaf', 'daemon');
  await until(() => members('leaf').length >= 3, '切り離した子');
  await rpc('terminal.kill', { terminal: address });
  await until(() => members('leaf').length === 0, 'slice の停止');
  await steps('close', 'leaf');
  assert.deepEqual((await list()).lost, []);
  assert.equal(readSeat('leaf').alive, false);
  assert.ok(fs.existsSync(path.join(nodeDirectory('leaf'), 'shared', 'handoff.md')));
});

test('coordinatorName names only the coordinator terminal on start and restore without changing internal coord references', async () => {
  const baseConfig = JSON.parse(fs.readFileSync(process.env.HCT_CONFIG, 'utf8'));
  const configFile = path.join(work, 'coord-name.json');
  const writeConfig = extra => {
    fs.writeFileSync(configFile, JSON.stringify({ ...baseConfig, ...extra }));
    return { HCT_CONFIG: configFile };
  };
  await ready('work-1', readRecord('work-1').agent);
  await steps('close', 'work-1', '--force');
  await ready('coord', readRecord('coord').agent);
  await steps('close', 'coord', '--force');

  for (const [bad, pattern] of [['t2k8', /ターミナル ID と同じ形にできない/], ['Shop-Coord', /1〜32 文字/]]) {
    const refused = await hctWith(writeConfig({ coordinatorName: bad }), 'up', '--agent', 'claude', '--cwd', repo, '--no-attach');
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, pattern);
  }

  const shopEnv = writeConfig({ coordinatorName: 'shop-coord' });
  await fake('shop-coord', 'claude', 'idle');
  const stray = await rpc('terminal.get', { terminal: 'shop-coord' });
  const blocked = await hctWith(shopEnv, 'up', '--agent', 'claude', '--cwd', repo, '--no-attach');
  assert.equal(blocked.code, 1);
  assert.match(blocked.stderr, new RegExp(`${stray.address} が shop-coord という名前で動作中.*hct adopt ${stray.address} --as coord`));
  await rpc('terminal.kill', { terminal: stray.address });
  await rpc('terminal.wait', { terminal: stray.address });

  assert.equal((await run('shop-coord', 'claude')).code, 0);
  const otherSeat = await ready('shop-coord', 'claude');
  assert.equal(otherSeat.name, 'shop-coord');
  const collided = await hctWith(shopEnv, 'up', '--agent', 'claude', '--cwd', repo, '--no-attach');
  assert.equal(collided.code, 0, collided.stderr);
  const coordWithCollision = await ready('coord', 'claude');
  assert.notEqual(coordWithCollision.address, otherSeat.address);
  assert.equal(coordWithCollision.name, 'shop-coord-2');
  assert.equal(coordWithCollision.labels['tree.slug'], 'coord');
  await steps('close', 'shop-coord', '--force');
  await steps('close', 'coord', '--force');

  const started = await hctWith(shopEnv, 'up', '--agent', 'claude', '--cwd', repo, '--no-attach');
  assert.equal(started.code, 0, started.stderr);
  const coord = await ready('coord', 'claude');
  assert.equal(coord.name, 'shop-coord');
  assert.deepEqual(
    [coord.labels['tree.slug'], coord.labels['tree.role'], coord.labels['wait.subject']],
    ['coord', 'coordinator', 'work:coord'],
  );
  assert.ok(fs.existsSync(sharedFile('coord', 'handoff.md')));
  assert.match(await roleIn('coord'), new RegExp(`コーディネーター coord（${coord.address}）`));

  assert.equal((await run('shop-api', 'claude', '--parent', 'coord')).code, 0);
  const child = await ready('shop-api', 'claude');
  assert.equal(child.name, 'shop-api');
  assert.deepEqual([child.labels['tree.parent'], child.labels['tree.role'], child.parent ?? null], ['coord', 'lead', null]);
  const waitId = await register('work', 'coord', '--slug', 'shop-api', '--then', '続き');
  assert.equal((await hctWith({ HC_TERMINAL_ID: coord.address }, 'done')).code, 0);
  assert.equal(waitOf(waitId).state, 'triggered');
  await steps('ok', waitId, '--done');

  const otherEnv = writeConfig({ coordinatorName: 'shop.coord' });
  const brokenFile = path.join(work, 'broken-config.json');
  fs.writeFileSync(brokenFile, '{');
  const missingFile = path.join(work, 'missing-config.json');
  const invalidNameFile = path.join(work, 'invalid-name-config.json');
  fs.writeFileSync(invalidNameFile, JSON.stringify({ ...baseConfig, coordinatorName: 't2k8' }));
  const countBefore = starts().length;
  for (const env of [otherEnv, { HCT_CONFIG: brokenFile }, { HCT_CONFIG: missingFile }, { HCT_CONFIG: invalidNameFile }]) {
    const reattached = await hctWith(env, 'up', '--no-attach');
    assert.equal(reattached.code, 0, reattached.stderr);
    assert.match(reattached.stdout, /コーディネーターは動作中/);
    const same = await terminal('coord');
    assert.deepEqual([same.address, same.created_ms, same.name], [coord.address, coord.created_ms, 'shop-coord']);
    assert.equal(starts().length, countBefore);
  }

  assert.equal((await hctWith(otherEnv, 'swap', 'coord', 'codex')).code, 0);
  const swapped = await ready('coord', 'codex');
  assert.deepEqual([swapped.address, swapped.name], [coord.address, 'shop-coord']);

  order('coord', 'quit');
  await until(() => readSeat('coord')?.phase === 'empty', '空の席');
  for (const [env, pattern] of [[{ HCT_CONFIG: brokenFile }, /設定を読めない/], [{ HCT_CONFIG: invalidNameFile }, /ターミナル ID と同じ形にできない/]]) {
    const refused = await hctWith(env, 'up', '--no-attach');
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, pattern);
  }

  const sessionBefore = readRecord('coord').sessions.codex;
  await rpc('terminal.kill', { terminal: swapped.address });
  await rpc('terminal.wait', { terminal: swapped.address });
  const restored = await hctWith(otherEnv, 'up', '--restore', 'coord');
  assert.equal(restored.code, 0, restored.stderr);
  assert.match(restored.stdout, /coord を作り直した.*同じ会話を再開/);
  const after = await ready('coord', 'codex');
  assert.notEqual(after.address, swapped.address);
  assert.equal(after.name, 'shop.coord');
  assert.equal(after.labels['tree.slug'], 'coord');
  assert.equal(readRecord('coord').sessions.codex, sessionBefore);
  assert.equal((await terminal('shop-api')).labels['tree.parent'], 'coord');
  await steps('close', 'shop-api', '--force');
  await steps('close', 'coord', '--force');
});
