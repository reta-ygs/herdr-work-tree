import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { rpc } from '../src/hc.mjs';
import { deliver } from '../src/resume.mjs';
import { claimDelivery } from '../src/waits.mjs';
import {
  agents, answer, fake, hct, hctWith, killAgent, list, register,
  report, screen, shows, sql, start, succeed, until, work,
} from './hct-live-support.mjs';

const stored = id => sql(`SELECT * OMIT id FROM wait WHERE wait_id = "${id}"`)[0];
const runCheck = async (...args) => JSON.parse(await succeed('check', '--json', ...args));
const soon = () => new Date(Date.now() + 2_000).toISOString();
const pullRequest = (extra = {}) => ({ pullRequest: { state: 'OPEN', createdAt: '2026-01-01T00:00:00Z', headRefOid: 'c0', author: { login: 'alice' }, reviews: { nodes: [] }, ...extra } });
const mergedAt = time => pullRequest({ state: 'MERGED', mergedAt: time, closedAt: time, mergeCommit: { oid: 'd1' } });

test('a resume instruction is typed once, only into an idle agent that asked for it', async () => {
  const count = async name => ((await screen(name)).match(/自動通知/g) ?? []).length;
  await rpc('terminal.label', { terminal: 'shell', labels: { 'tree.slug': 'plain' } });
  await fake('worker', 'codex', 'working');
  await succeed('adopt', 'worker', '--as', 'worker');
  const id = await register('pr', 'acme/api#20', '--slug', 'worker', '--then', '続きの作業', '--resume');
  const quietOne = await register('pr', 'acme/api#20', '--slug', 'worker', '--then', '通知だけ');
  const toShell = await register('pr', 'acme/api#20', '--slug', 'plain', '--then', 'touch hacked', '--resume');
  const nowhere = await register('pr', 'acme/api#20', '--slug', 'nowhere', '--then', 'x', '--resume');
  assert.deepEqual([stored(id).then.mode, stored(id).ext.resume.state], ['propose', 'pending']);
  answer({ 'acme/api#20': mergedAt(soon()) });

  const missing = path.join(work, 'missing.sock');
  const { stdout } = await hctWith({ HC_SOCKET: missing }, 'check', '--json');
  assert.ok(JSON.parse(stdout).resumed.every(({ state, reason }) => state === 'pending' && /hc が動いていない/.test(reason)));
  assert.equal(fs.existsSync(missing), false);

  const reasons = async () => Object.fromEntries((await runCheck()).resumed.map(entry => [entry.id, entry.reason]));
  assert.deepEqual(await reasons(), {
    [id]: '宛先のエージェントが待機中ではない', [toShell]: '宛先でエージェントが動いていない', [nowhere]: '登録時に宛先のセッションを確認できなかった',
  });
  await report('worker', 'blocked', 'permission');
  await until(async () => (await rpc('terminal.get', { terminal: 'worker' })).status.state === 'blocked', 'blocked');
  assert.equal((await reasons())[id], '宛先のエージェントが待機中ではない');
  assert.match(await succeed('ls'), /再開の指示は未送信（宛先のエージェントが待機中ではない）/);
  assert.equal(await count('worker'), 0);

  await report('worker', 'idle');
  await until(async () => (await rpc('terminal.get', { terminal: 'worker' })).status.state === 'idle', 'idle');
  await Promise.all(Array.from({ length: 3 }, () => succeed('check')));
  await shows('worker', /got:\[hct の自動通知\]/);
  await runCheck();
  const text = await screen('worker');
  assert.equal(text.match(/got:\[hct/g).length, 1);
  assert.match(text.replace(/\s/g, ''), /許可は含まない/);
  assert.doesNotMatch(text, /通知だけ/);
  assert.deepEqual([stored(id).state, stored(id).ext.resume.state], ['triggered', 'sent']);
  assert.deepEqual([stored(quietOne).state, stored(quietOne).ext.resume], ['triggered', undefined]);
  assert.match(await succeed('ls'), /再開の指示を送信済み/);

  const finished = await register('review', '作業を終えた後', '--slug', 'worker', '--then', '完了後の作業', '--resume');
  await report('worker', 'done');
  await until(async () => (await rpc('terminal.get', { terminal: 'worker' })).status.state === 'done', 'done');
  await succeed('ok', finished);
  await Promise.all([succeed('check'), succeed('check')]);
  await shows('worker', /完了後の作業/);
  await runCheck();
  assert.equal((await screen('worker')).match(/got:\[hct/g).length, 2);
  assert.equal(stored(finished).ext.resume.state, 'sent');
  await report('worker', 'idle');
  await until(async () => (await rpc('terminal.get', { terminal: 'worker' })).status.state === 'idle', 'idle に戻る');
  assert.doesNotMatch(await screen('shell'), /hacked|自動通知/);
  for (const wait of [id, quietOne, toShell, nowhere]) await succeed('ok', wait, '--done');

  const { address } = await rpc('terminal.get', { terminal: 'worker' });
  const own = await register('review', '自分で確認', '--slug', 'worker', '--then', '自分', '--resume');
  assert.equal((await hctWith({ HC_TERMINAL_ID: address }, 'ok', own)).code, 0);
  assert.equal(stored(own).ext.resume.state, 'skipped');
  await report('worker', 'working');
  await until(async () => (await rpc('terminal.get', { terminal: 'worker' })).status.state === 'working', 'working');
  const late = await register('review', '後から自分で確認', '--slug', 'worker', '--then', '後から', '--resume');
  await succeed('ok', late);
  assert.equal(stored(late).ext.resume.state, 'pending');
  assert.match((await hctWith({ HC_TERMINAL_ID: address }, 'ok', late)).stdout, /すでに再開できる[^]*後から/);
  assert.equal(stored(late).ext.resume.state, 'skipped');
  await report('worker', 'idle');
  await until(async () => (await rpc('terminal.get', { terminal: 'worker' })).status.state === 'idle', 'idle');
  const user = await register('review', '利用者が確認', '--slug', 'worker', '--then', '利用者の回答を反映', '--resume');
  await succeed('ok', user);
  const claimed = await register('review', '送信の途中', '--slug', 'worker', '--then', '途中', '--resume');
  await succeed('ok', claimed);
  sql(`UPDATE wait SET ext.resume = { state: "sending", token: "x", claimed_at: time::now() - 1h } WHERE wait_id = "${claimed}"`);
  assert.deepEqual((await runCheck()).resumed.map(({ id: sent, state }) => [sent, state]), [[user, 'sent']]);
  assert.match(await succeed('ls'), /届いたか不明/);
  assert.equal(stored(claimed).ext.resume.state, 'sending');
  await report('worker', 'idle');
  await until(async () => (await rpc('terminal.get', { terminal: 'worker' })).status.state === 'idle', 'idle');
  const upstream = await register('work', 'upstream', '--slug', 'worker', '--then', '上流の後続', '--resume');
  await succeed('done', 'upstream');
  assert.deepEqual((await runCheck()).resumed.map(({ id: sent, state }) => [sent, state]), [[upstream, 'sent']]);
  await shows('worker', /上流の後続/);
  for (const wait of [own, late, user, claimed, upstream]) await succeed('ok', wait, '--done');
  await rpc('terminal.label', { terminal: 'shell', labels: { 'tree.slug': '' } });
  await rpc('terminal.kill', { terminal: 'worker' });
  await until(async () => !(await rpc('terminal.list')).terminals.some(({ name, state }) => name === 'worker' && state === 'live'), 'worker の終了');
});

const remove = async name => {
  await rpc('terminal.kill', { terminal: name });
  await rpc('terminal.wait', { terminal: name });
  await rpc('terminal.rm', { terminal: name });
};
const reaches = (name, state) => until(async () => (await rpc('terminal.get', { terminal: name })).status?.state === state, `${name} の ${state}`);
const name = (terminal, slug) => rpc('terminal.label', { terminal, labels: { 'tree.slug': slug } });
const finished = async (slug, title, env = {}) => {
  const { code, stdout, stderr } = await hctWith(env, 'wait', 'review', title, '--slug', slug, '--then', title, '--resume');
  assert.equal(code, 0, stderr);
  const id = /: (\S+)\n/.exec(stdout)[1];
  await succeed('ok', id);
  return { id, stderr };
};
const delivered = async (env = {}) => Object.fromEntries(JSON.parse((await hctWith(env, 'check', '--json')).stdout).resumed.map(({ id, state, reason }) => [id, reason || state]));

test('a resume instruction stays with the session it was registered for', async () => {
  const other = { HC_SESSION: 'hct-other', HC_SOCKET: path.join(work, 'other.sock') };
  const there = (...args) => execFileSync('hc', args, { encoding: 'utf8', cwd: work, env: { ...process.env, ...other } });
  try {
    there('run', '--bg', '--name', 'twin', 'bash', path.join(agents, 'codex'), 'codex', 'idle');
    there('label', 'twin', 'tree.slug=twin');
    await until(() => JSON.parse(there('--json', 'get', 'twin')).status?.state === 'idle', '別の core の idle');
    await fake('twin', 'codex', 'idle');
    await name('twin', 'twin');
    await reaches('twin', 'idle');
    const { id } = await finished('twin', '別の core の作業', other);
    assert.deepEqual(await delivered(), { [id]: '宛先が別の hc にある' });
    assert.doesNotMatch(await screen('twin'), /自動通知/);
    assert.deepEqual(await delivered(other), { [id]: 'sent' });
    assert.match(there('read', '--lines', '0', 'twin'), /got:\[hct の自動通知\]/);
    assert.doesNotMatch(await screen('twin'), /自動通知/);
    await succeed('ok', id, '--done');
  } finally {
    there('server', 'stop');
  }

  const { id: old } = await finished('twin', '前の作業');
  await remove('twin');
  await fake('twin', 'codex', 'idle');
  await name('twin', 'twin');
  await reaches('twin', 'idle');
  assert.deepEqual(await delivered(), { [old]: '宛先が登録時とは別のセッション' });
  await succeed('ok', old, '--done');

  const { id: early, stderr } = await finished('later', '後から作られる');
  assert.match(stderr, /再開の指示は自動では送らない/);
  await name('twin', 'later');
  assert.deepEqual(await delivered(), { [early]: '登録時に宛先のセッションを確認できなかった' });
  assert.doesNotMatch(await screen('twin'), /自動通知/);
  const again = await finished('later', '後から作られる');
  assert.notEqual(again.id, early);
  await succeed('ok', early, '--done');
  assert.deepEqual(await delivered(), { [again.id]: 'sent' });
  await succeed('ok', again.id, '--done');
  await remove('twin');
});

test('a resume instruction reaches the next agent in the same terminal', async () => {
  const seat = path.join(work, 'seat.sh');
  fs.writeFileSync(seat, `bash ${path.join(agents, 'codex')} codex idle\nbash ${path.join(agents, 'claude')} claude done\n`);
  await start('seat', ['bash', seat]);
  await name('seat', 'seat');
  await reaches('seat', 'idle');
  const { id } = await finished('seat', '引き継がれる作業');
  await rpc('terminal.send', { terminal: 'seat', text: 'quit', force: true });
  await reaches('seat', 'done');
  assert.deepEqual(await delivered(), { [id]: 'sent' });
  await shows('seat', /agent claude ready[^]*got:\[hct の自動通知\]/);
  await succeed('ok', id, '--done');
  await remove('seat');
});

test('a session that changes while the delivery is claimed gets nothing and is retried', async () => {
  await start('changing', ['bash', '--norc']);
  await name('changing', 'changing');
  await rpc('terminal.send', { terminal: 'changing', text: "PS1='inner$ ' bash --norc", force: true });
  await shows('changing', /^inner\$/m);
  await rpc('terminal.send', { terminal: 'changing', text: `bash ${path.join(agents, 'claude')} claude done`, force: true });
  await reaches('changing', 'done');
  const { id } = await finished('changing', '割り込まれる作業');
  const during = change => deliver([stored(id)], {
    claim: async (...args) => {
      const claim = await claimDelivery(...args);
      await change();
      return claim;
    },
  });
  const isHeld = async (results, reason) => {
    assert.deepEqual(results, [{ id, state: 'pending', reason }]);
    assert.deepEqual(stored(id).ext.resume, { state: 'pending' });
    assert.doesNotMatch(await screen('changing'), /自動通知/);
  };
  await isHeld(await during(async () => {
    await report('changing', 'working');
    await reaches('changing', 'working');
  }), '宛先のエージェントが待機中ではない');
  await report('changing', 'done');
  await reaches('changing', 'done');
  await isHeld(await during(() => name('changing', 'renamed')), '宛先のセッションがない');
  await name('changing', 'changing');
  await isHeld(await during(async () => {
    await killAgent('changing');
    assert.equal((await rpc('terminal.get', { terminal: 'changing' })).status.state, 'done');
  }), '宛先で前面にあるのが報告元のエージェントではない');
  await succeed('ok', id, '--done');
  await remove('changing');
});

test('a resume instruction never reaches a nested shell and reaches an agent hc cannot inspect', async () => {
  const get = name => rpc('terminal.get', { terminal: name });
  const idle = name => until(async () => (await get(name)).status?.state === 'idle', `${name} の idle`);
  const pwned = path.join(work, 'pwned');
  const rc = path.join(work, 'nested.rc');
  fs.writeFileSync(rc, "PS1='nested$ '\n");
  await start('nested', ['bash', '--norc']);
  await rpc('terminal.label', { terminal: 'nested', labels: { 'tree.slug': 'nested' } });
  await rpc('terminal.send', { terminal: 'nested', text: `bash --rcfile ${rc}`, force: true });
  await shows('nested', /^nested\$/m);
  await rpc('terminal.send', { terminal: 'nested', text: `bash ${path.join(agents, 'claude')} claude idle`, force: true });
  await idle('nested');
  const running = await until(async () => {
    const { foreground } = await get('nested');
    return foreground?.argv?.includes(path.join(agents, 'claude')) && foreground.pid;
  }, '内側のシェルで動くエージェント');
  process.kill(running, 'SIGKILL');
  await until(async () => (await get('nested')).foreground?.argv?.includes('--rcfile'), '内側のシェル');
  assert.equal((await get('nested')).status.state, 'idle');
  const toShell = await register('review', '内側のシェル', '--slug', 'nested', '--then', `x $(touch ${pwned})`, '--resume');
  await succeed('ok', toShell);

  const hidden = path.join(work, 'hidden', 'codex');
  fs.mkdirSync(path.dirname(hidden));
  fs.copyFileSync(fs.realpathSync(execFileSync('bash', ['-c', 'type -P bash'], { encoding: 'utf8' }).trim()), hidden);
  fs.chmodSync(hidden, 0o111);
  await start('hidden', [hidden, path.join(agents, 'codex'), 'codex', 'idle']);
  await rpc('terminal.label', { terminal: 'hidden', labels: { 'tree.slug': 'hidden' } });
  await idle('hidden');
  assert.equal((await get('hidden')).foreground ?? null, null);
  const toHidden = await register('review', '調べられない', '--slug', 'hidden', '--then', '続き', '--resume');
  await succeed('ok', toHidden);

  assert.deepEqual((await runCheck()).resumed.map(({ id, state, reason }) => [id, state, reason]), [
    [toShell, 'pending', '宛先で前面にあるのが報告元のエージェントではない'], [toHidden, 'sent', ''],
  ]);
  await shows('hidden', /got:\[hct の自動通知\]/);
  assert.equal(fs.existsSync(pwned), false);
  assert.doesNotMatch(await screen('nested'), /自動通知/);
  for (const wait of [toShell, toHidden]) await succeed('ok', wait, '--done');
  for (const name of ['nested', 'hidden']) await rpc('terminal.kill', { terminal: name });
  await until(async () => !(await rpc('terminal.list')).terminals.some(({ name, state }) => ['nested', 'hidden'].includes(name) && state === 'live'), 'ターミナルの終了');
});
