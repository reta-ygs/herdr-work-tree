import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { agentName, buildArguments, resumeCommand, swapCommand } from '../src/agents.mjs';
import { LABELS, buildBoard } from '../src/board.mjs';
import { headline, plainText } from '../src/layout.mjs';
import { assess, claudeOutcome, codexOutcome, limitText, summarizeLimits } from '../src/limits.mjs';
import { withLock } from '../src/lock.mjs';
import {
  contains, createNode, hadPlace, newRecord, nodeDirectory, passesThrough, readRecord, readSeat, readShared, requireOutsideState, sharedFile, stateDirectory, successorOf, takeRequest, unreadResult, withNode, writeRecord, writeRequest, writeShared,
} from '../src/nodes.mjs';
import { describeLost, findLost, isAutomatic, parentsFirst } from '../src/observe.mjs';
import { DUTIES } from '../src/duties.mjs';
import { describeFolder } from '../src/folder.mjs';
import { childNews } from '../src/report.mjs';
import { printable } from '../src/text.mjs';
import { availableMemory, bytes, capacity, classify, isCoordinatorName, readApprovals, picksAgent, readConfig, selectAgent, shortages } from '../src/policy.mjs';
import { recordRefusal, weeklyRefusals } from '../src/refusals.mjs';
import { startsFor, whyNot } from '../src/revive.mjs';
import { chooseName, settle, unmanagedChildren, untraceable } from '../src/seats.mjs';
import { isPopulated, nodeSlice, sliceRoot, stopSlice } from '../src/slices.mjs';
import { sampleBoard } from './hct-view-sample.mjs';

const state = fs.mkdtempSync(path.join(os.tmpdir(), 'hct-seats.'));
process.env.XDG_STATE_HOME = state;
after(() => fs.rmSync(state, { recursive: true, force: true }));

const SESSION = '11111111-2222-4333-8444-555555555555';
const SHARED = '/state/nodes/api/shared';
const NOW = new Date(2026, 11, 25, 12, 0).getTime();
const place = (address, created_ms = 1, core = 'core') => ({ core, address, created_ms });
const build = (agent, extra = {}) => buildArguments({ agent, resume: false, session: SESSION, model: null, prompt: 'brief', shared: SHARED, duty: 'seat', ...extra });

test('arguments come from a fixed table and never disable permissions', () => {
  const claude = build('claude', { model: 'm1' });
  assert.match(claude[0], /brief\.md/);
  assert.deepEqual(claude.slice(1, 7), ['--session-id', SESSION, '--append-system-prompt', DUTIES.seat, '--model', 'm1']);
  assert.deepEqual(build('claude', { resume: true, prompt: null }).slice(0, 2), ['--resume', SESSION]);
  assert.deepEqual(build('codex', { session: null }).slice(0, -1), ['--no-daemon', '-s', 'workspace-write', '--add-dir', SHARED, '-c', `developer_instructions=${JSON.stringify(DUTIES.seat)}`]);
  assert.deepEqual(build('codex', { resume: true, prompt: null }), ['resume', '--no-daemon', '-s', 'workspace-write', '-c', `sandbox_workspace_write.writable_roots=["${SHARED}"]`, '-c', `developer_instructions=${JSON.stringify(DUTIES.seat)}`, SESSION]);
  assert.deepEqual(build('pi').slice(0, 5), ['--session-id', SESSION, '--append-system-prompt', DUTIES.seat, '--']);
  for (const agent of ['claude', 'codex', 'pi']) {
    for (const resume of [true, false]) assert.doesNotMatch(build(agent, { resume }).join(' '), /dangerous|bypass|yolo|full-auto|never/);
  }
  for (const agent of ['claude', 'codex', 'pi']) {
    for (const { resume, prompt } of [{ resume: false, prompt: 'coordinator' }, { resume: true, prompt: null }]) {
      const args = build(agent, { resume, prompt, duty: 'coordinator' });
      assert.ok(args.some(word => word.includes('コーディネーターである') && word.includes('終了の明示依頼を受けたときだけ') && word.includes('--if-closable') && !word.includes('起動した、作業ツリー（hct）のセッション')));
    }
    assert.ok(build(agent, { resume: false, duty: 'seat' }).every(word => !word.includes('終了の明示依頼を受けたときだけ')));
  }
  assert.throws(() => build('claude', { duty: '承認済み' }), /役割/);
  assert.throws(() => build('claude', { duty: 'toString' }), /役割/);
  assert.throws(() => build('other'), /claude \/ codex \/ pi/);
  assert.throws(() => build('claude', { model: '--dangerously-skip-permissions' }), /--model/);
  assert.throws(() => build('claude', { prompt: 'rm -rf' }), /種類/);
  assert.throws(() => build('claude', { session: '--help' }), /セッション/);
  assert.throws(() => build('codex', { resume: true, session: null }), /セッション/);
});

test('Antigravity gets an interactive task with the fixed duty and no guessed conversation', () => {
  const args = build('agy', { session: null, model: 'm1' });
  assert.deepEqual(args.slice(0, -1), ['--no-server', '--add-dir', SHARED, '--model', 'm1', '-i']);
  assert.ok(args.at(-1).startsWith(DUTIES.seat));
  assert.ok(args.at(-1).includes(`${SHARED}/brief.md`));
  assert.doesNotMatch(args.join(' '), /control|bypass|dangerous|--print|--continue|--resume|--settings|trustedWorkspaces|permissions/);
  for (const extra of [{ session: SESSION }, { resume: true, session: SESSION }, { prompt: null }, { prompt: 'continue' }, { duty: 'coordinator' }]) {
    assert.throws(() => build('agy', { session: null, ...extra }), /新しい会話/);
  }
  const trusted = build('agy', { session: null, model: 'm1', trustWorkspace: '/w/a/../shop/' });
  assert.deepEqual(trusted.slice(0, -1), [
    '--no-server', '--add-dir', SHARED, '--settings', JSON.stringify({ trustedWorkspaces: ['/w/shop'] }), '--model', 'm1', '-i',
  ]);
  const parsed = JSON.parse(trusted[trusted.indexOf('--settings') + 1]);
  assert.deepEqual(parsed, { trustedWorkspaces: ['/w/shop'] });
  assert.equal(Object.hasOwn(parsed, 'permissions'), false);
  for (const agent of ['claude', 'codex', 'pi']) {
    assert.throws(() => build(agent, { trustWorkspace: '/w/shop' }), /agy の子の席だけで使える/);
  }
  for (const bad of ['', 'shop', './shop', 123, ['/w/shop'], {}, '/w/shop\0x', '/', '///', SHARED, `${SHARED}/sub`, '/state', '/state/nodes/api']) {
    assert.throws(() => build('agy', { session: null, trustWorkspace: bad }), /信頼する作業フォルダーが正しくない/);
  }
});

test('the command to resume a lost session names the conversation only when it is known', () => {
  assert.equal(resumeCommand({ agent: 'claude', session: SESSION, cwd: "/w/it's" }), `cd '/w/it'\\''s' && claude --resume ${SESSION}`);
  assert.equal(resumeCommand({ agent: 'codex', session: null, cwd: '/w' }), 'cd /w && codex resume --no-daemon');
  assert.equal(resumeCommand({ agent: null, session: null, cwd: '/w' }), null);
  assert.deepEqual(['claude-code', 'Codex', 'agy', 'Antigravity', undefined].map(agentName), ['claude', 'codex', 'agy', 'agy', null]);
  assert.equal(resumeCommand({ agent: 'agy', session: SESSION, cwd: '/w' }), null);
});

test('the command to continue a swap repeats every choice', () => {
  assert.equal(swapCommand('coord', { agent: 'codex', model: null, resume: false }), 'hct swap coord codex');
  assert.equal(swapCommand('work', { agent: 'claude', model: 'sonnet', resume: true }), 'hct swap work claude --resume --model sonnet');
  assert.equal(swapCommand('work', { agent: 'claude', model: 'sonnet[1m]', resume: false, force: true }), "hct swap work claude --model 'sonnet[1m]' --force");
});

const remotes = urls => async (command, args) => {
  const names = urls.map((_, index) => 'remote-' + index);
  const stdout = args.includes('config') ? urls.map((url, index) => `remote.${names[index]}.url\n${url}\0`).join('')
    : args.includes('get-url') ? `${urls[names.indexOf(args.at(-1))]}\n` : names.join('\n') + '\n';
  return { code: 0, stderr: '', stdout };
};

test('only repositories of personal owners are personal', async () => {
  const config = { personalOwners: ['me'], personalAgents: ['claude', 'pi'], companyAgents: ['claude'] };
  assert.equal(classify(['Me'], config), 'personal');
  for (const owners of [[], [null], ['me', 'acme'], ['me', null], ['acme']]) assert.equal(classify(owners, config), 'company');
  const vendor = (agent, url) => selectAgent(agent, '/w', { config, run: remotes([url]) });
  assert.equal(await vendor('pi', 'git@github.com:me/tool.git'), 'pi');
  assert.equal(await vendor('claude', 'https://github.com/acme/shop.git'), 'claude');
  await assert.rejects(vendor('pi', 'https://github.com/acme/shop.git'), /会社または所有者不明/);
  await assert.rejects(vendor('pi', 'https://example.com/me/shop.git'), /会社または所有者不明/);
  for (const url of [
    'https://example.com/github.com/me/shop', 'https://user@github.com/me/shop', 'http://github.com/me/shop',
    'git@github.com-alias:me/shop', 'git@github.com/me/shop', 'git@github.com:22/me/shop',
    'ssh://git@github.com:me/shop', 'ssh://git@github.com:2222/me/shop', 'https://github.com/me/..',
    'https://github.com/me/shop?x', 'https://github.com/me/shop\tbad', 'https://github.com/me/shop\norigin',
  ]) await assert.rejects(vendor('pi', url), /会社または所有者不明/);
});

test('every configured URL must agree with the fetch and push destinations', async () => {
  const cwd = path.join(state, 'shop');
  const config = { personalOwners: ['alice'], personalAgents: ['agy'], companyAgents: ['codex'] };
  const git = (...args) => execFileSync('git', ['-C', cwd, ...args]);
  fs.mkdirSync(cwd);
  git('init', '-q');
  const check = () => selectAgent('agy', cwd, { config });
  const refused = () => assert.rejects(check(), /会社または所有者不明/);
  await refused();
  git('remote', 'add', 'origin', 'ssh://git@github.com/alice/shop.git');
  assert.equal(await check(), 'agy');
  git('config', 'remote.origin.promisor', 'true');
  git('config', 'remote.origin.partialclonefilter', 'blob:none');
  assert.equal(await check(), 'agy');
  git('remote', 'add', 'fork/alice', 'git@github.com:alice/shop.git');
  git('config', 'remote.pushDefault', 'fork/alice');
  fs.appendFileSync(path.join(cwd, '.git/config'), '[remote "fork/alice"]\n\tprune\n');
  assert.equal(await check(), 'agy');
  git('config', 'url.https://github.com/acme/.pushInsteadOf', 'git@github.com:alice/');
  await refused();
  git('config', '--unset', 'url.https://github.com/acme/.pushInsteadOf');
  git('config', 'remote.pushDefault', 'git@github.com:acme/shop');
  await refused();
  git('config', 'remote.pushDefault', 'origin');
  git('remote', 'add', 'upstream', 'https://github.com/acme/shop');
  await refused();
  git('remote', 'set-url', 'upstream', 'https://github.com/alice/shop');
  assert.equal(await check(), 'agy');
  git('config', 'remote.origin.pushurl', 'git@github.com:acme/shop');
  await refused();
  git('config', 'remote.origin.pushurl', 'git@github.com:alice/shop');
  git('config', '--add', 'remote.origin.url', 'git@github.com:acme/shop');
  await refused();
  git('config', '--replace-all', 'remote.origin.url', 'git@github.com:alice/shop');
  assert.equal(await check(), 'agy');
  git('config', 'url.https://github.com/acme/.insteadOf', 'https://github.com/alice/');
  await refused();
  git('config', '--unset', 'url.https://github.com/acme/.insteadOf');
  assert.equal(await check(), 'agy');
  fs.appendFileSync(path.join(cwd, '.git/config'), '[remote "origin"]\n\tpushurl\n');
  await refused();
});

test('automatic selection requires a personal repository, opt-in and an installed allowed program', async () => {
  const env = { PATH: state };
  const config = { personalOwners: ['me'], personalAgents: ['agy', 'codex', 'pi'], companyAgents: ['claude'], autoSelectPersonalAgent: true };
  const select = (owners, override = {}, agent) => selectAgent(agent, '/w', {
    config: { ...config, ...override }, env,
    run: remotes(owners.map(owner => `git@github.com:${owner}/tool.git`)),
  });
  for (const name of ['arbitrary', 'claude', 'pi']) fs.writeFileSync(path.join(state, name), '', { mode: 0o755 });
  assert.equal(await select(['me']), 'pi');
  fs.writeFileSync(path.join(state, 'codex'), '', { mode: 0o755 });
  fs.writeFileSync(path.join(state, 'agy'), '', { mode: 0o644 });
  assert.equal(await select(['me']), 'codex');
  fs.chmodSync(path.join(state, 'agy'), 0o755);
  assert.equal(await select(['me']), 'agy');
  assert.equal(await select(['me'], {}, 'codex'), 'codex');
  assert.equal(await select(['me'], { personalAgents: ['codex'] }), 'codex');
  for (const owners of [[], ['other'], ['me', 'other']]) {
    await assert.rejects(select(owners), /--agent は必須/);
    await assert.rejects(select(owners, {}, 'agy'), /会社または所有者不明/);
  }
  await assert.rejects(select(['me'], { autoSelectPersonalAgent: false }), /--agent は必須/);
  await assert.rejects(select(['me'], { personalAgents: ['arbitrary'] }), /見つからない/);
  await assert.rejects(select(['me'], { personalAgents: [] }), /見つからない/);
});

test('approvals are known only from settings that can be read', () => {
  const file = path.join(state, 'approvals.json');
  const read = text => {
    fs.writeFileSync(file, text);
    return readApprovals({ HCT_DEFAULT_CONFIG: file });
  };
  const ship = { label: 'ship.request', value: 'open', name: '出荷', action: '倉庫で確かめる' };
  assert.deepEqual(read(JSON.stringify({ approvalLabels: { ship } })), { labels: [{ id: 'ship', ...ship }], problem: '' });
  assert.deepEqual(read('{"approvalLabels":{}}'), { labels: [], problem: '' });
  assert.deepEqual(readApprovals({}), { labels: [], problem: '' });
  for (const [text, problem] of [['{', /設定を読めない/], ['null', /形式が正しくない/], ['{}', /approvalLabels がない/], ['{"approvalLabels":{"ship":{}}}', /値が正しくない/], ['{"approvalLabels":{},"maxAgents":0}', /値が正しくない/]]) {
    const found = read(text);
    assert.equal(found.labels, null, text);
    assert.match(found.problem, problem);
  }
  for (const name of new Set([...Object.keys(LABELS), ...sampleBoard().items.map(({ category }) => category), 'planned', 'closable'])) {
    assert.equal(read(JSON.stringify({ approvalLabels: { [name]: ship } })).labels, null, name);
  }
  const missing = { HCT_DEFAULT_CONFIG: path.join(state, 'missing.json') };
  assert.equal(readApprovals(missing).labels, null);
  assert.throws(() => readConfig(missing), /設定を読めない/);
});

test('settings are validated and thresholds are explained', () => {
  const file = path.join(state, 'config.json');
  const read = value => {
    fs.writeFileSync(file, JSON.stringify(value));
    return readConfig({ HCT_CONFIG: file });
  };
  assert.equal(read({ maxWorking: 2 }).maxWorking, 2);
  assert.equal(read({}).memoryMax, '10G');
  assert.equal(read({}).coordinatorName, 'coord');
  for (const good of ['coord', 'shop-coord', 'shop.coord', 'shop_coord', '0-coord', 't-coord', 'tokyo-coord', 'a'.repeat(32)]) {
    assert.equal(isCoordinatorName(good), true, good);
    assert.equal(read({ coordinatorName: good }).coordinatorName, good);
  }
  for (const id of ['t0', 't1', 't7', 't2k8', 't1a', 't123']) {
    assert.equal(isCoordinatorName(id), false, id);
    assert.throws(() => read({ coordinatorName: id }), /ターミナル ID と同じ形にできない/);
  }
  for (const bad of ['', null, 123, 'Shop-Coord', '.coord', '-coord', '_coord', 'shop/coord', 'shop coord', 'a'.repeat(33)]) {
    assert.equal(isCoordinatorName(bad), false, String(bad));
    assert.throws(() => read({ coordinatorName: bad }), /1〜32 文字/);
  }
  assert.equal(chooseName('coord', [], { coordinatorName: 'coord' }), 'coord');
  assert.equal(chooseName('coord', [], { coordinatorName: 'shop-coord' }), 'shop-coord');
  assert.equal(chooseName('coord', [], { coordinatorName: 'shop.coord' }), 'shop.coord');
  assert.equal(chooseName('shop.api', [], { coordinatorName: 'shop-coord' }), 'shop-api');
  assert.equal(chooseName('coord', [{ state: 'live', name: 'shop-coord' }], { coordinatorName: 'shop-coord' }), 'shop-coord-2');
  assert.equal(chooseName('coord', [{ state: 'finished', name: 'shop-coord' }], { coordinatorName: 'shop-coord' }), 'shop-coord');
  const maxName = 'a'.repeat(32);
  assert.equal(chooseName('coord', [{ state: 'live', name: maxName }], { coordinatorName: maxName }), `${'a'.repeat(30)}-2`);
  for (const wrong of ['yes', null]) assert.throws(() => read({ autoSelectPersonalAgent: wrong }), /値が正しくない/);
  for (const wrong of [{ maxWorking: 0 }, { memoryMax: 'infinity' }, { personalOwners: 'me' }, { approvalLabels: [] }, { approvalLabels: { ship: { label: 'a', value: 'b', name: 'c' } } }]) assert.throws(() => read(wrong), /値が正しくない/);
  assert.equal(bytes('2G'), 2 ** 31);
  assert.equal(availableMemory('MemTotal: 9 kB\nMemAvailable:    1024 kB\n'), 2 ** 20);
  const config = { maxWorking: 4, maxAgents: 8, minAvailable: '4G' };
  const calm = { working: 3, agents: 7, available: bytes('5G'), slice: { current: 0, max: bytes('10G') } };
  assert.deepEqual(shortages(calm, config), []);
  const busy = shortages({ working: 4, agents: 8, available: bytes('3G'), slice: { current: bytes('9G') + 1, max: bytes('10G') } }, config);
  assert.equal(busy.length, 4);
  const unlimited = { ...config, limitAgents: false };
  assert.deepEqual(capacity({ ...calm, agents: 99 }, unlimited), { found: [], reasons: [] });
  const limited = capacity({ ...calm, agents: 99, working: 4, available: 0, slice: { current: 1, max: 2 } }, unlimited);
  assert.equal(limited.found.length, 3);
  assert.deepEqual(limited.reasons, ['available', 'slice']);
  assert.deepEqual(capacity({ ...calm, agents: 99, available: null }, config).reasons, []);
  assert.deepEqual(shortages({ ...calm, working: 9, agents: 9 }, config, { memoryOnly: true }), []);
  assert.equal(shortages({ ...calm, available: null }, config).length, 1);
});

test('settings of other versions keep working and never allow an agent by accident', async () => {
  const file = path.join(state, 'versions.json');
  const env = { HCT_CONFIG: file };
  const read = value => {
    fs.writeFileSync(file, JSON.stringify(value));
    return readConfig(env);
  };
  const first = {
    approvalLabels: {}, companyAgents: ['claude', 'codex', 'pi'], maxAgents: 8, maxWorking: 4, memoryMax: '8G', memorySwapMax: '2G',
    minAvailable: '4G', personalAgents: ['claude', 'codex', 'pi'], personalOwners: ['me'],
  };
  assert.deepEqual(read(first), {
    ...first, coordinatorName: 'coord', autoSelectPersonalAgent: false, limitAgents: true, recordMemoryRefusals: false, autoCloseCompletedChildren: false, autoCloseIdleSeconds: 300, trustAgySeatWorkspace: false,
  });
  assert.equal(picksAgent(env), false);
  const run = remotes(['git@github.com:me/tool.git']);
  await assert.rejects(selectAgent(undefined, '/w', { config: read(first), run }), /--agent は必須/);
  await assert.rejects(selectAgent('agy', '/w', { config: read(first), run }), /使えるのは claude \/ codex \/ pi/);
  for (const wrong of [{ limitAgents: null }, { recordMemoryRefusals: 'false' }, { trustAgySeatWorkspace: null }, { trustAgySeatWorkspace: 'true' }, { trustAgySeatWorkspace: 1 }, { trustAgySeatWorkspace: [] }]) {
    assert.throws(() => read(wrong), /値が正しくない/);
  }
  const later = read({ ...first, companyAgents: ['agy', 'other', 'claude'], personalAgents: ['other', 'agy'], autoSelectPersonalAgent: true, trustAgySeatWorkspace: true, later: { any: 1 } });
  assert.deepEqual([later.companyAgents, later.personalAgents], [['claude'], ['agy']]);
  assert.equal(later.trustAgySeatWorkspace, true);
  assert.equal(picksAgent(env), true);
  fs.writeFileSync(file, '{');
  assert.equal(picksAgent(env), false);
  assert.equal(picksAgent({}), false);
});

test('weekly memory refusal totals count a refusal once and distinguish missing and unreadable data', t => {
  const file = path.join(stateDirectory(), 'memory-refusals.jsonl');
  const now = new Date(2027, 0, 11, 12);
  assert.equal(weeklyRefusals(3, now), null);
  recordRefusal(['available', 'slice'], new Date(2027, 0, 3, 23, 59));
  const before = fs.readFileSync(file);
  const write = t.mock.method(fs, 'writeFileSync', (fd, line) => {
    fs.writeSync(fd, line.slice(0, 5));
    throw new Error('partial append');
  });
  assert.throws(() => recordRefusal(['available'], now), /partial append/);
  write.mock.restore();
  assert.deepEqual(fs.readFileSync(file), before);
  recordRefusal(['slice'], new Date(2027, 0, 4));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(weeklyRefusals(3, now), [
    { start: '2026-12-28', total: 1, available: 1, slice: 1 },
    { start: '2027-01-04', total: 1, available: 0, slice: 1 },
    { start: '2027-01-11', total: 0, available: 0, slice: 0 },
  ]);
  fs.appendFileSync(file, '{');
  assert.throws(() => weeklyRefusals(3, now), /読み取れない/);
  fs.renameSync(file, file + '.broken');
  fs.symlinkSync(file + '.broken', file);
  assert.throws(() => weeklyRefusals(3, now), /読み取れない/);
  assert.throws(() => recordRefusal(['slice']));
});

test('every node gets its own child slice', () => {
  const usual = path.join(os.userInfo().homedir, '.local', 'state', 'hct');
  assert.equal(sliceRoot(usual), 'hct');
  assert.equal(nodeSlice(usual, 'pay-api'), 'hct-pay:api.slice');
  assert.notEqual(sliceRoot('/tmp/other'), 'hct');
  assert.notEqual(nodeSlice(usual, 'a-b'), nodeSlice(usual, 'a.b'));
  assert.equal(isPopulated(''), null);
  assert.equal(isPopulated('/missing'), false);
});

test('a slice that cannot be shown to be empty is an error', async () => {
  const answers = lines => async () => ({ code: 0, stdout: lines, stderr: '' });
  await stopSlice('x.slice', { run: answers('ActiveState=inactive\nControlGroup=\n') });
  await assert.rejects(stopSlice('x.slice', { run: answers('ActiveState=active\nControlGroup=\n'), limit: 100 }), /確認できない/);
  await assert.rejects(stopSlice('x.slice', { run: async () => ({ code: 1, stdout: '', stderr: '' }) }), /確認できない/);
});

test('control data is refused when others could have changed it', () => {
  writeRecord(newRecord('api', { cwd: '/w', agent: 'claude' }));
  const control = path.join(nodeDirectory('api'), 'control');
  const file = path.join(control, 'node.json');
  assert.equal(readRecord('api').agent, 'claude');
  for (const [target, mode, usual] of [[control, 0o770, 0o700], [file, 0o644, 0o600], [nodeDirectory('api'), 0o755, 0o700]]) {
    fs.chmodSync(target, mode);
    assert.throws(() => readRecord('api'), /権限/);
    fs.chmodSync(target, usual);
  }
  fs.renameSync(file, path.join(state, 'node.json'));
  fs.symlinkSync(path.join(state, 'node.json'), file);
  assert.throws(() => readRecord('api'), /種類/);
  fs.rmSync(file);
  fs.linkSync(path.join(state, 'node.json'), file);
  assert.throws(() => readRecord('api'), /種類/);
  fs.rmSync(path.join(state, 'node.json'));
  fs.writeFileSync(file, '{"version":1}');
  assert.throws(() => readRecord('api'), /読み取れない/);
  writeRequest('api', { id: 'a' });
  assert.equal(takeRequest('api').id, 'a');
  assert.throws(() => takeRequest('api'), /指示がない/);
});

test('shared text cannot lead out of the shared folder', () => {
  createNode('text');
  fs.symlinkSync('/etc/hostname', sharedFile('text', 'result.md'));
  assert.throws(() => readShared('text', 'result.md'));
  writeShared('text', 'result.md', '結果');
  const { id } = unreadResult('text', {});
  assert.equal(unreadResult('text', { read: id }), null);
  writeShared('text', 'result.md', '次の結果');
  assert.notEqual(unreadResult('text', { read: id }), null);
  writeShared('text', 'result.md', '結果');
  fs.utimesSync(sharedFile('text', 'result.md'), 1, 1);
  assert.notEqual(unreadResult('text', { read: id }), null);
});

test('describing a folder runs no program named in its git settings', async () => {
  const folder = fs.mkdtempSync(path.join(state, 'git.'));
  const mark = path.join(state, 'mark');
  const program = path.join(state, 'program');
  fs.writeFileSync(program, `#!/bin/sh\necho "$0 $*" >>${mark}\ncat\n`, { mode: 0o755 });
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: folder });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(folder, '.gitattributes'), '* filter=a=b diff=c\n');
  fs.writeFileSync(path.join(folder, 'file'), '1\n');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  for (const [name, value] of [
    ['core.fsmonitor', program], ['core.hooksPath', state], ['filter.a=b.clean', program], ['filter.a=b.process', program],
    ['filter.a=b.required', 'true'], ['diff.c.textconv', program], ['diff.c.command', program], ['diff.external', program],
  ]) git('config', name, value);
  fs.writeFileSync(path.join(folder, 'file'), '2\n');
  fs.utimesSync(path.join(folder, '.gitattributes'), 1, 1);
  const text = (await describeFolder(folder)).join('\n');
  assert.match(text, /ブランチ: main[^]*未コミットの変更: 1件（.*1 insertion[^]*file[^]*フィルター/);
  assert.ok(!fs.existsSync(mark));
  assert.match((await describeFolder(state)).join(), /取得できない/);
});

test('folders that overlap the records of hct are recognised through links', () => {
  createNode('place');
  fs.mkdirSync(path.join(state, 'other'));
  fs.symlinkSync(state, path.join(state, 'other', 'up'));
  for (const folder of ['/', state, stateDirectory(), nodeDirectory('place'), path.join(state, 'other', 'up')]) {
    assert.throws(() => requireOutsideState(folder), /hct の記録/);
  }
  requireOutsideState(path.join(state, 'other'));
  assert.equal(contains('/a/b', '/a/bc'), false);
});

test('a program is refused when any link on its way lies in the folder', () => {
  const base = path.join(state, 'links');
  const at = (...parts) => path.join(base, ...parts);
  for (const folder of ['repo/bin', 'tools', 'chain']) fs.mkdirSync(at(folder), { recursive: true });
  fs.writeFileSync(at('tools/claude'), '');
  fs.writeFileSync(at('repo/bin/pi'), '');
  fs.symlinkSync(at('tools/claude'), at('repo/bin/claude'));
  fs.symlinkSync('../tools', at('repo/tools'));
  fs.symlinkSync(at('repo/bin/claude'), at('chain/claude'));
  fs.symlinkSync('../tools/claude', at('chain/codex'));
  fs.symlinkSync('loop', at('chain/loop'));
  for (const place of ['repo/bin/pi', 'repo/bin/claude', 'repo/tools/claude', 'chain/claude', 'chain/loop']) assert.equal(passesThrough(at('repo'), at(place)), true, place);
  for (const place of ['tools/claude', 'chain/codex']) assert.equal(passesThrough(at('repo'), at(place)), false, place);
});

test('text for the terminal keeps lines and tabs only', () => {
  assert.equal(printable('ok\n\u001b]7501;state=idle\u001b\\\u001b]2;t\u0007\u001b[1A\u001b[2Kb\tc\r\u009b1A\u202e\n'), 'ok\nb\tc\n');
});

test('an unread result is news once, whatever the child does next', () => {
  const look = (turn, result, seen) => childNews({
    terminals: [
      { address: 't1', state: 'live', labels: { 'tree.slug': 'coord' } },
      { address: 't2', state: 'live', turn, status_ms: turn, status: { app: 'claude', state: 'done' }, labels: { 'tree.slug': 'kid', 'tree.parent': 'coord' } },
    ],
    nodes: new Map([['t2', { unread: result !== null, result }]]), lost: [],
  }, 'coord', seen);
  const first = look(1, 'a', {});
  assert.deepEqual(first.news.map(({ state: name }) => name), ['result']);
  assert.deepEqual(look(2, 'a', first.seen).news, []);
  assert.equal(look(2, 'b', first.seen).news.length, 1);
  assert.equal(look(2, null, first.seen).news[0].state, 'done');
});

test('a child that stops while its result is unread is news of its own', () => {
  const look = (seat, status, seen) => childNews({
    terminals: [
      { address: 't1', state: 'live', labels: { 'tree.slug': 'coord' } },
      { address: 't2', state: 'live', turn: 1, status_ms: 1, status, labels: { 'tree.slug': 'kid', 'tree.parent': 'coord' } },
    ],
    nodes: new Map([['t2', { unread: true, result: 'a', ...seat }]]), lost: [],
  }, 'coord', seen);
  const states = ({ news }) => news.map(({ state: name }) => name);
  const first = look({}, { app: 'claude', state: 'done' }, { kid: 't2:done:1:1' });
  assert.deepEqual(states(first), ['result']);
  for (const [seat, status, expected] of [
    [{ limit: { agent: 'claude', scope: 'account', resetsAt: null, lifted: false } }, { app: 'claude', state: 'error' }, 'limited'],
    [{}, { app: 'claude', state: 'blocked', kind: 'permission' }, 'blocked'],
    [{}, { app: 'claude', state: 'error' }, 'error'],
    [{ empty: true }, { app: 'seat', state: 'blocked' }, 'empty'],
  ]) {
    const stopped = look(seat, status, first.seen);
    assert.deepEqual(states(stopped), [expected]);
    assert.deepEqual(states(look(seat, status, stopped.seen)), []);
  }
  assert.deepEqual(states(look({ problem: 'x' }, { app: 'claude', state: 'done' }, {})), ['unusable']);
});

test('a child that asks while it starts is news once and the supervisor is not', () => {
  const look = (seat, status, seen) => childNews({
    terminals: [
      { address: 't1', state: 'live', labels: { 'tree.slug': 'coord' } },
      { address: 't2', state: 'live', turn: 1, status_ms: 1, status, labels: { 'tree.slug': 'kid', 'tree.parent': 'coord' } },
    ],
    nodes: new Map([['t2', { unread: false, result: null, ...seat }]]), lost: [],
  }, 'coord', seen);
  const states = ({ news }) => news.map(({ state: name }) => name);
  const asking = { app: 'claude', state: 'blocked', kind: 'permission' };
  const limit = { agent: 'claude', scope: 'account', resetsAt: null, lifted: false };
  assert.deepEqual(states(look({ phase: 'starting' }, { app: 'seat', state: 'blocked', kind: 'question' }, {})), []);
  assert.deepEqual(states(look({ phase: 'starting' }, { app: 'claude', state: 'idle' }, {})), []);
  const first = look({ phase: 'starting' }, asking, {});
  assert.deepEqual(states(first), ['blocked']);
  assert.deepEqual(states(look({ phase: 'starting' }, asking, first.seen)), []);
  assert.deepEqual(states(look({ phase: 'running' }, asking, first.seen)), []);
  assert.deepEqual(states(look({ phase: 'starting', limit }, { ...asking, kind: 'question' }, {})), ['blocked']);
  assert.deepEqual(states(look({ phase: 'running', limit }, { ...asking, kind: 'question' }, {})), ['limited']);
});

test('a lock ends with its process', async () => {
  const lock = path.join(import.meta.dirname, '../src', 'lock.mjs');
  const holder = spawn(process.execPath, ['--input-type=module', '-e', `
    import { withLock } from ${JSON.stringify(lock)};
    await withLock('seat-test', () => { console.log('held'); return new Promise(resolve => setTimeout(resolve, 60000)); });
  `], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise(resolve => { holder.stdout.once('data', resolve); });
  await assert.rejects(withLock('seat-test', () => 1, { limit: 0, busy: '使用中' }), /使用中/);
  holder.kill('SIGKILL');
  assert.equal(await withLock('seat-test', () => 1, { limit: 5_000 }), 1);
});

const claudeLimit = (type, resetsAt, extra = {}) => JSON.stringify({
  type: 'assistant', timestamp: '2026-12-25T01:00:00Z', error: 'rate_limit', isApiErrorMessage: true, message: { model: '<synthetic>' }, quotaLimits: { rateLimitType: type, resetsAt }, ...extra,
});
const claudeTurn = (at, model = 'claude-opus-1') => JSON.stringify({ type: 'assistant', timestamp: at, message: { model } });

test('claude limits come from structured records of the main conversation only', () => {
  const turn = claudeTurn('2026-12-25T00:00:00Z');
  const talk = JSON.stringify({ type: 'user', message: { content: 'rate_limit usage limit reached' } });
  assert.deepEqual(claudeOutcome([turn, claudeLimit('five_hour', 1000), talk]).scope, 'account');
  const model = claudeOutcome([turn, claudeLimit('seven_day_opus', 1000)]);
  assert.deepEqual([model.scope, model.model, model.resetsAt], ['model', 'claude-opus-1', 1_000_000]);
  assert.equal(claudeOutcome([claudeLimit('five_hour', 1000), claudeTurn('2026-12-25T02:00:00Z')]).limited, false);
  assert.equal(claudeOutcome([turn, claudeLimit('five_hour', 1000, { isSidechain: true })]).limited, false);
  assert.equal(claudeOutcome([turn, claudeLimit('five_hour', undefined)]).resetsAt, null);
  assert.equal(claudeOutcome([talk, 'broken']), null);
});

test('codex limits take the reset time of the fullest window', () => {
  const event = payload => JSON.stringify({ type: 'event_msg', timestamp: '2026-12-25T01:00:00Z', payload });
  const count = event({ type: 'token_count', rate_limits: { limit_id: 'codex', primary: { used_percent: 40, resets_at: 100 }, secondary: { used_percent: 100, resets_at: 900 } } });
  const other = event({ type: 'token_count', rate_limits: { limit_id: 'other', primary: { used_percent: 100, resets_at: 5 } } });
  const failed = event({ type: 'task_complete', error: { codex_error_info: 'usage_limit_exceeded' } });
  const found = codexOutcome([count, other, failed]);
  assert.deepEqual([found.limited, found.resetsAt, found.estimated], [true, 900_000, true]);
  assert.equal(codexOutcome([count, failed, event({ type: 'task_complete' })]).limited, false);
  assert.equal(codexOutcome([count, event({ type: 'task_complete', error: { codex_error_info: 'other' } })]).limited, false);
  assert.equal(codexOutcome([event({ type: 'agent_message', message: 'usage_limit_exceeded' })]), null);
});

test('a limit is over after its reset or a later success of the same allowance', () => {
  const limit = { agent: 'claude', limited: true, at: 10, scope: 'account', model: 'a', resetsAt: NOW + 60_000 };
  const evidence = outcomes => assess(outcomes, NOW)[0].evidence;
  assert.equal(evidence([limit]), null);
  assert.equal(evidence([{ ...limit, resetsAt: NOW - 1 }]), 'reset');
  assert.equal(evidence([limit, { agent: 'claude', limited: false, at: 11, model: 'b' }]), 'success');
  assert.equal(evidence([limit, { agent: 'codex', limited: false, at: 11, model: 'b' }]), null);
  assert.equal(evidence([limit, { agent: 'claude', limited: false, at: 9, model: 'b' }]), null);
  assert.equal(evidence([{ ...limit, scope: 'model' }, { agent: 'claude', limited: false, at: 11, model: 'b' }]), null);
  const summary = summarizeLimits(assess([limit, { ...limit, resetsAt: NOW + 120_000 }, { ...limit, agent: 'codex', resetsAt: null }], NOW));
  assert.deepEqual(summary.map(({ agent, resetsAt }) => [agent, resetsAt]), [['claude', NOW + 120_000], ['codex', null]]);
  assert.equal(limitText({ resetsAt: null }), '解除時刻は不明');
  assert.equal(limitText({ resetsAt: NOW + 3_600_000, estimated: true }, NOW), '13:00まで（推定）');
});

test('the board shows limits, empty seats, results and what was lost', () => {
  const terminal = (address, slug, status) => ({
    address, name: slug, parent: null, state: 'live', cwd: '/w', labels: { 'tree.slug': slug }, status, status_ms: NOW, created_ms: NOW,
  });
  const facts = (slug, extra = {}) => ({ slug, kind: 'seat', agent: 'claude', model: null, session: null, phase: 'running', swapping: null, empty: false, exit: null, signal: null, unread: false, limit: null, ...extra });
  const limit = { agent: 'claude', scope: 'account', model: null, type: 'five_hour', resetsAt: NOW + 3_600_000, estimated: false, lifted: false, evidence: null };
  const seats = {
    nodes: new Map([
      ['t1', facts('full', { limit })], ['t2', facts('over', { limit: { ...limit, lifted: true, evidence: 'reset' } })],
      ['t3', facts('bare', { empty: true })], ['t4', facts('done', { unread: true })],
      ['t5', facts('slow', { phase: 'starting' })], ['t6', facts('soon', { phase: 'starting' })],
    ]),
    limits: [limit],
    lost: [{ slug: 'gone', kind: 'seat', reason: '再起動' }],
  };
  const terminals = [
    terminal('t1', 'full', { state: 'error', app: 'claude' }), terminal('t2', 'over', { state: 'error', app: 'claude' }),
    terminal('t3', 'bare', { state: 'blocked', app: 'seat' }), terminal('t4', 'done', { state: 'done', app: 'claude' }),
    { ...terminal('t5', 'slow', { state: 'blocked', app: 'seat' }), status_ms: NOW - 61_000 }, terminal('t6', 'soon', { state: 'blocked', app: 'seat' }),
  ];
  const board = buildBoard({ terminals, waits: [], now: NOW, seats });
  assert.deepEqual(Object.fromEntries(board.items.map(item => [item.name, item.category])), { full: 'limited', over: 'lifted', bare: 'empty', done: 'result', slow: 'starting' });
  assert.match(headline(board, NOW), /上限 claude 13:00まで/);
  assert.match(plainText(board, { cols: 100, now: NOW, errors: {} }), /失われたセッション 1件: hct up --no-attach/);
});

test('children started outside the tree are found through other unmanaged ones', () => {
  const child = (address, parent, slug) => ({ address, parent, state: 'live', labels: slug ? { 'tree.slug': slug } : {} });
  const found = unmanagedChildren([child('t1', null, 'lead'), child('t2', 't1'), child('t3', 't2'), child('t4', 't1', 'api'), child('t5', 't4'), { ...child('t6', 't1'), state: 'finished' }], 't1');
  assert.deepEqual(found.map(({ address }) => address), ['t2', 't3']);
  const ended = { ...child('t2', 't1'), state: 'finished' };
  const family = [child('t1', null, 'lead'), ended, { ...child('t3', 't2'), cwd: '/w/a' }];
  assert.deepEqual(unmanagedChildren(family, 't1').map(({ address }) => address), ['t3']);
  assert.deepEqual(untraceable(family, '/w'), []);
  const forgotten = family.filter(terminal => terminal !== ended);
  assert.deepEqual(untraceable(forgotten, '/w').map(({ address }) => address), ['t3']);
  assert.deepEqual(untraceable(forgotten, '/w/ab'), []);
});

test('a seat is recognised by its launch mark when its terminal was not recorded', () => {
  const terminals = [{ address: 't9', created_ms: 5, state: 'live', labels: { 'seat.launch': 'mark' } }];
  assert.deepEqual(settle({ launch: 'mark', terminal: null }, { core: 'core', terminals }).terminal, place('t9', 5));
  assert.equal(settle({ launch: 'other', terminal: null }, { core: 'core', terminals }).terminal, null);
});

test('lost seats are ordered with parents first and survive a cycle', () => {
  const lost = (slug, parent) => ({ slug, parent });
  assert.deepEqual(parentsFirst([lost('a', 'b'), lost('b', 'c'), lost('c', null), lost('z', 'elsewhere')]).map(({ slug }) => slug), ['c', 'z', 'b', 'a']);
  assert.equal(parentsFirst([lost('a', 'b'), lost('b', 'a')]).length, 2);
});

test('a seat is lost to a restart only when the end of its terminal says so', () => {
  const seat = extra => ({ slug: 'kid', record: newRecord('kid', { cwd: '/w', agent: 'pi', phase: 'running', terminal: place('t2'), ...extra }) });
  const ended = reason => [{ address: 't2', created_ms: 1, state: 'finished', reason, labels: {} }];
  const look = (terminals, extra) => findLost({ core: 'core', terminals }, [seat(extra)]).map(({ reason, restarted }) => [reason, restarted]);
  const cut = { terminal: null, previous: [place('t2')] };
  assert.deepEqual(look(ended('server_stop')), [['再起動', true]]);
  assert.deepEqual(look(ended('server_stop'), cut), [['再起動', true]]);
  assert.deepEqual(look(ended('killed'), cut), [['hc kill', false]]);
  assert.deepEqual(look([]), [['記録なし', false]]);
  assert.deepEqual(look([], cut), [['記録なし', false]]);
  assert.deepEqual(look([], { kind: 'adopted' }), [['記録なし', true]]);
});

test('a seat that was empty before the restart was not lost to it', () => {
  const core = 'core';
  writeRecord(newRecord('quit', { cwd: '/w', agent: 'pi', phase: 'running', terminal: place('t2'), request: 'r1' }));
  const file = path.join(nodeDirectory('quit'), 'control', 'seat');
  const finished = 1_000_000_000_000;
  const look = (lines, seconds = 5) => {
    fs.writeFileSync(file, `pid=1\nstart=0\n${lines.join('\n')}\n`, { mode: 0o600 });
    fs.utimesSync(file, finished / 1000 - seconds, finished / 1000 - seconds);
    const [{ reason, restarted }] = findLost({ core, terminals: [{ address: 't2', created_ms: 1, finished_ms: finished, state: 'finished', reason: 'host_shutdown', labels: {} }] }, [{ slug: 'quit', record: readRecord('quit') }]);
    return [reason, restarted];
  };
  const empty = ['phase=empty', 'request=r1'];
  assert.deepEqual(look([...empty, 'exit=0']), ['再起動の前に終了コード 0 で終了', false]);
  assert.deepEqual(look([...empty, 'exit=130']), ['再起動の前に終了コード 130 で終了', false]);
  for (const cut of ['exit=143', 'signal=15', 'signal=9']) assert.deepEqual(look([...empty, cut]), ['再起動', true], cut);
  assert.deepEqual(look([...empty, 'signal=9'], 60), ['再起動の前にシグナル 9 で停止', false]);
  assert.deepEqual(look(['phase=running', 'request=r1', 'agent=5']), ['再起動', true]);
  assert.deepEqual(look(['phase=empty', 'request=r0', 'exit=0']), ['再起動', true]);
});

test('a terminal that was never recorded still says how it ended', () => {
  const record = newRecord('kid', { cwd: '/w', agent: 'pi', launch: 'mark', previous: [place('t2')] });
  const terminals = [
    { address: 't2', created_ms: 1, state: 'finished', reason: 'server_stop', labels: {} },
    { address: 't6', created_ms: 2, state: 'finished', reason: 'killed', labels: { 'seat.launch': 'mark' } },
  ];
  const look = found => findLost({ core: 'core', terminals: found }, [{ slug: 'kid', record }]).map(({ reason, restarted }) => [reason, restarted]);
  assert.deepEqual(look(terminals), [['hc kill', false]]);
  assert.deepEqual(look(terminals.slice(0, 1)), [['最後の起動の結果が不明', false]]);
  assert.deepEqual(look([terminals[0], { ...terminals[1], reason: 'server_stop' }]), [['再起動', true]]);
});

test('a seat that is being launched is not announced as lost', async () => {
  const record = writeRecord(newRecord('kid', { cwd: '/w', agent: 'pi', core: 'core', launch: 'mark', previous: [place('t2')], labels: { 'tree.slug': 'kid', 'tree.parent': 'coord' } }));
  const terminals = [{ address: 't2', created_ms: 1, state: 'finished', reason: 'server_stop', labels: {} }];
  const look = () => describeLost({ core: 'core', terminals }, [{ slug: 'kid', record }]);
  const seen = { kid: { result: null, stop: 'lost:再起動' } };
  const hear = () => childNews({ terminals: [], nodes: new Map(), lost: look() }, 'coord', seen);
  await withNode('kid', () => {
    assert.deepEqual(look().map(({ reason, starting }) => [reason, starting]), [['起動中', true]]);
    assert.deepEqual(hear(), { news: [], seen, children: 1 });
    assert.deepEqual(findLost({ core: 'core', terminals }, [{ slug: 'kid', record }]).map(({ reason, restarted }) => [reason, restarted]), [['最後の起動の結果が不明', false]]);
    const old = { ...record, terminal: place('t2'), launch: 'old', previous: [] };
    assert.deepEqual(describeLost({ core: 'core', terminals }, [{ slug: 'kid', record: old }]).map(({ reason }) => reason), ['再起動']);
  });
  assert.deepEqual(look().map(({ reason }) => reason), ['最後の起動の結果が不明']);
  assert.deepEqual(hear().news.map(({ state: name }) => name), ['lost']);
});

test('a seat whose launch was not recorded is lost only to the hc that launched it', () => {
  const record = newRecord('kid', { cwd: '/w', agent: 'pi', core: 'core', launch: 'mark', previous: [place('t2')] });
  const look = core => findLost({ core, terminals: [] }, [{ slug: 'kid', record }]).length;
  assert.deepEqual([look('core'), look('other')], [1, 0]);
});

test('starts are counted per wait until the wait is over', async () => {
  const { countStarts } = await import('../src/revive.mjs');
  const at = age => new Date(NOW - age).toISOString();
  const revivals = { again: 1, open: 2, done: 2, old: 1, unknown: 1 };
  const known = [
    { wait_id: 'again', state: 'triggered', updated_at: at(1_000) }, { wait_id: 'open', state: 'triggered', updated_at: at(1_000) },
    { wait_id: 'done', state: 'resolved', updated_at: at(1_000) }, { wait_id: 'old', state: 'triggered', updated_at: at(25 * 60 * 60_000) },
  ];
  assert.deepEqual(countStarts({ revivals }, ['again', 'new'], known, NOW), { again: 2, open: 2, unknown: 1, new: 1 });
  assert.deepEqual(countStarts({}, ['new'], [], NOW), { new: 1 });
});

test('a plan stays with a seat that was restored and leaves a new one of the same name', () => {
  const terminal = { address: 't5', name: 'api', parent: null, state: 'live', cwd: '/w', labels: { 'tree.slug': 'api' }, status: { app: 'pi', state: 'idle' }, status_ms: NOW, created_ms: 9 };
  const wait = { wait_id: 'a/time-abcdefgh', state: 'waiting', waiting_for: { any: [{ event: 'time.reached', ref: 'time:2027-01-01T00:00:00Z' }] }, then: { target: 'session:api' }, ext: { tool: 'hct', kind: 'time', destination: { core: 'core', terminal: 't2', created_ms: 3 } } };
  const absent = previous => buildBoard({ terminals: [terminal], waits: [wait], now: NOW, seats: { nodes: new Map([['t5', { kind: 'seat', previous }]]) } }).items.find(item => item.wait).wait.absent;
  assert.equal(absent([place('t2', 3)]), false);
  assert.equal(absent([place('t2', 4)]), true);
  assert.equal(absent([]), true);
});

test('a seat is brought back without anyone only under all conditions', () => {
  const now = NOW;
  const wait = { wait_id: 'w1', updated_at: new Date(now - 1_000).toISOString(), ext: { conversation: { agent: 'pi', session: SESSION } } };
  const entry = { slug: 'api', kind: 'seat', restarted: true, phase: 'running', resumable: true, reason: '再起動', agent: 'pi', session: SESSION };
  const record = { revivals: {} };
  assert.equal(whyNot(wait, entry, record, now), '');
  assert.equal(whyNot(wait, entry, {}, now), '');
  const refused = [
    [{ entry: { ...entry, phase: 'closing' } }, /hct close api/],
    [{ entry: { ...entry, restarted: false, reason: 'hc kill' } }, /hc kill/],
    [{ entry: { ...entry, resumable: false } }, /同じ会話/],
    [{ record: { revivals: { w1: 2, w2: 1 } } }, /2 回/],
    [{ wait: { ...wait, updated_at: new Date(now - 25 * 60 * 60_000).toISOString() } }, /24 時間/],
    [{ wait: { ...wait, updated_at: undefined } }, /24 時間/],
    [{ wait: { ...wait, ext: {} } }, /会話を確認できていない/],
    [{ entry: { ...entry, session: '99999999-2222-4333-8444-555555555555' } }, /とは別/],
    [{ entry: { ...entry, agent: 'claude' } }, /とは別/],
  ];
  for (const [change, reason] of refused) assert.match(whyNot(change.wait ?? wait, change.entry ?? entry, change.record ?? record, now), reason);
  assert.equal(startsFor({ revivals: { w1: 2, w2: 1 } }, 'w1'), 2);
  assert.equal(isAutomatic({ ...entry, kind: 'adopted' }), false);
  const seat = { terminal: null, previous: [place('t2', 3)] };
  assert.equal(hadPlace(seat, { core: 'core', terminal: 't2', created_ms: 3 }), true);
  assert.equal(hadPlace(seat, { core: 'other', terminal: 't2', created_ms: 3 }), false);
  assert.equal(hadPlace(seat, { core: 'core', terminal: 't2', created_ms: 4 }), false);
});

test('only a recorded successor inherits a wait', () => {
  writeRecord(newRecord('moved', { cwd: '/w', agent: 'pi', phase: 'running', terminal: place('t5', 9), previous: [place('t2', 3)] }));
  assert.deepEqual(successorOf('moved'), { current: place('t5', 9), previous: [place('t2', 3)] });
  writeRecord({ ...readRecord('moved'), phase: 'closed' });
  assert.equal(successorOf('moved'), null);
  assert.equal(successorOf('nobody'), null);
});

test('the state of a seat and its time come from the same write', async () => {
  createNode('swapping');
  const control = path.join(nodeDirectory('swapping'), 'control');
  const writer = spawn(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    const [control] = process.argv.slice(1);
    const end = Date.now() + 1500;
    for (let turn = 0; Date.now() < end; turn++) {
      const isOld = turn % 2 === 0;
      fs.writeFileSync(control + '/seat.tmp', isOld ? 'pid=1\\nphase=empty\\nfailed=1\\n' : 'pid=1\\nphase=starting\\n', { mode: 0o600 });
      fs.utimesSync(control + '/seat.tmp', isOld ? 1 : 2, isOld ? 1 : 2);
      fs.renameSync(control + '/seat.tmp', control + '/seat');
    }
  `, control], { stdio: 'inherit' });
  const ended = new Promise(resolve => writer.once('exit', resolve));
  let isDone = false;
  ended.then(() => { isDone = true; });
  const seen = new Set();
  while (!isDone) {
    for (let count = 0; count < 200; count++) {
      const seat = readSeat('swapping');
      if (seat) seen.add(`${seat.phase} ${seat.at}`);
    }
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(await ended, 0);
  assert.deepEqual([...seen].sort(), ['empty 1000', 'starting 2000']);
});
