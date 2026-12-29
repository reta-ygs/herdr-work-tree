import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { rpc } from '../src/hc.mjs';
import { perform } from '../src/reply.mjs';
import {
  agents, hct, hctWith, killAgent, press, register, screen, shows, sql, start, succeed, until, work,
} from './hct-live-support.mjs';
import {
  stored, eventsOf, shortOf, reaches, becomes, received, count, review, LIST, EDITING, CHECKING, choose, leave, open, paste, send,
} from './hct-reply-support.mjs';

const withStore = async (script, run) => {
  const directory = fs.mkdtempSync(path.join(work, 'store-'));
  const { PATH } = process.env;
  fs.writeFileSync(path.join(directory, 'agent-wait-graph-surreal'), `#!/usr/bin/env bash
export PATH=${JSON.stringify(PATH)}
input=$(cat)
${script}
`, { mode: 0o755 });
  process.env.PATH = `${directory}:${PATH}`;
  try { return await run(); } finally { process.env.PATH = PATH; }
};
const answerFor = async (id, text, { action = { type: 'reply', outcome: 'approved' }, store = null } = {}) => {
  const { address, created_ms: created } = await rpc('terminal.get', { terminal: 'gate' });
  const item = { wait: { id }, address, node: { created, name: 'gate' }, name: 'gate' };
  const live = { waits: [stored(id)] };
  const answering = () => perform(action, item, text, () => live);
  return store ? withStore(store, answering) : answering();
};
const LOST = 'agent-wait-graph-surreal "$@" <<<"$input" >/dev/null; echo "timed out" >&2; exit 1';

test('an undelivered answer stays deliverable when its own session confirms the wait', async () => {
  const id = await review('自分で確かめる件', '--resume');
  await becomes('gate', 'working');
  assert.equal((await answerFor(id, '本番には触らないで')).state, 'pending');
  const { address } = await rpc('terminal.get', { terminal: 'gate' });
  const { code, stdout } = await hctWith({ HC_TERMINAL_ID: address }, 'ok', id);
  assert.equal(code, 0);
  assert.match(stdout, /利用者が hct view で入力した回答: 「本番には触らないで」/);
  assert.equal(stored(id).ext.resume.state, 'pending');
  await becomes('gate', 'idle');
  await succeed('check');
  await until(async () => await count('gate', '自分で確かめる件') === 1, '自動で届く回答');
  await succeed('ok', id, '--done');
});

test('an answer is delivered when only the response of the store is lost', async () => {
  await reaches('gate', 'idle');
  const id = await review('応答だけ失われた件');
  const lostOn = pattern => `if [[ $input == *"${pattern}"* ]]; then ${LOST}; fi
exec agent-wait-graph-surreal "$@" <<<"$input"`;
  assert.equal((await answerFor(id, '進めて', { store: lostOn('ext.reply = ') })).state, 'sent');
  assert.deepEqual([stored(id).ext.note, stored(id).ext.resume.state, eventsOf(id)], ['進めて', 'sent', 1]);
  await until(async () => await count('gate', '応答だけ失われた件') === 1, '回答');

  const later = await review('送り直しの応答が失われた件');
  await becomes('gate', 'working');
  assert.equal((await answerFor(later, '後で')).state, 'pending');
  await becomes('gate', 'idle');
  assert.equal((await answerFor(later, '', { action: { type: 'resend' }, store: lostOn('claimed_at') })).state, 'sent');
  await until(async () => await count('gate', '送り直しの応答が失われた件') === 1, '送り直した回答');

  const refused = await review('記録できない件');
  const failing = 'if [[ $input == *"UPDATE wait"* ]]; then echo broken >&2; exit 1; fi\nexec agent-wait-graph-surreal "$@" <<<"$input"';
  assert.equal((await answerFor(refused, 'x', { store: failing })).state, 'failed');
  assert.equal((await answerFor(refused, 'x', { store: 'echo broken >&2; exit 1' })).state, 'unconfirmed');
  assert.deepEqual([stored(refused).state, await count('gate', '記録できない件')], ['waiting', 0]);
  await succeed('cancel', refused);
  for (const done of [id, later]) await succeed('ok', done, '--done');
});

test('an answer refused for another destination is not sent there later by itself', async () => {
  await reaches('gate', 'idle');
  const id = await review('宛先が違う件', '--resume');
  const { core } = stored(id).ext.destination;
  const pin = value => sql(`UPDATE wait SET ext.destination.core = "${value}" WHERE wait_id = "${id}"`);
  pin('elsewhere');
  const refused = await answerFor(id, '本番に反映して');
  assert.deepEqual([refused.state, refused.isAutomatic], ['pending', false]);
  assert.match(refused.reason, /別の hc/);
  assert.equal(stored(id).ext.resume.state, 'unsent');

  const { address, created_ms: created } = await rpc('terminal.get', { terminal: 'gate' });
  const item = { wait: { id, category: 'resumable' }, address, node: { created, name: 'gate' }, name: 'gate' };
  const message = waits => perform({ type: 'message' }, item, '続けて', () => ({ waits }));
  assert.deepEqual([(await message([stored(id)])).state, (await message(null)).state], ['pending', 'failed']);

  pin(core);
  await succeed('check');
  assert.equal(await count('gate', '宛先が違う件'), 0);
  assert.equal((await message([stored(id)])).state, 'sent');
  await reaches('gate', 'idle');
  assert.equal((await answerFor(id, '', { action: { type: 'resend' } })).state, 'sent');
  await succeed('ok', id, '--done');
});

test('an answer whose wait was cancelled before it could be sent is not sent', async () => {
  await reaches('gate', 'idle');
  const id = await review('送る前に取り消された件');
  const store = `if [[ $input == *"ext.reply = "* ]]; then
  agent-wait-graph-surreal "$@" <<<"$input" >/dev/null
  agent-wait-graph-surreal "$@" <<<'UPDATE wait SET state = "cancelled" WHERE wait_id = "${id}";' >/dev/null
  echo "timed out" >&2; exit 1
fi
exec agent-wait-graph-surreal "$@" <<<"$input"`;
  const result = await answerFor(id, '進めて', { store });
  assert.deepEqual([result.state, result.isRecorded, stored(id).state], ['elsewhere', true, 'cancelled']);
  assert.equal(await count('gate', '送る前に取り消された件'), 0);
});

test('a session that became a shell gets nothing, and the answer stays recorded', async () => {
  const pwned = path.join(work, 'reply-pwned');
  await start('nested', ['bash', '--norc']);
  await succeed('adopt', 'nested', '--as', 'nested', '--parent', 'coord');
  await rpc('terminal.send', { terminal: 'nested', text: "PS1='inner$ ' bash --norc", force: true });
  await shows('nested', /^inner\$/m);
  await rpc('terminal.send', { terminal: 'nested', text: `bash ${path.join(agents, 'claude')} claude idle`, force: true });
  await reaches('nested', 'idle');
  const id = await register('review', 'シェルの件', '--slug', 'nested', '--then', 'x');
  await open(shortOf(id), 'シェルの件');
  await choose('承認する', EDITING);
  await paste(`$(touch ${pwned})`, CHECKING);
  await killAgent('nested');
  await send(/理由: 宛先で前面にあるのが報告元のエージェントではない/);
  assert.deepEqual([stored(id).state, stored(id).ext.resume.state, fs.existsSync(pwned)], ['triggered', 'unsent', false]);
  assert.doesNotMatch(await screen('nested'), /利用者の回答/);
  await press('desk', 'enter', LIST);
  await succeed('ok', id, '--done');
  await rpc('terminal.kill', { terminal: 'nested' });
});

test('a plain message reaches a session whose review is still pending and leaves the review alone', async () => {
  await reaches('gate', 'idle');
  const id = await review('まだ答えない件');
  await open(shortOf(id));
  const asked = await choose('メッセージを送る', EDITING);
  assert.match(asked, /宛先: gate（t\w+） {2}待機中/);
  assert.doesNotMatch(asked, /待ち: /);
  await paste('先に別の件を見て', CHECKING);
  await send(/gate（t\w+）に送った/);
  await until(async () => /利用者のメッセージ\] hct view の画面から入力された。 本文: 「先に別の件を見て」/.test(await received('gate')), 'メッセージ');
  assert.equal(stored(id).state, 'waiting');
  await shows('desk', LIST);
  await succeed('cancel', id);
});

test('a message goes to a managed session that is free, and never to one that asks something', async () => {
  await becomes('lead', 'done');
  await shows('desk', /✕ lead [^\n]*\n│? +codex[^\n]*次の予定が未登録/);
  assert.match(await choose('✕ lead', /操作選択中[^]*続きを頼む（メッセージを送る）/), /セッション: +lead（/);
  await choose('メッセージを送る', EDITING);
  await paste('続きを進めてください', CHECKING);
  await send(/lead（t\w+）に送った/);
  await until(async () => /利用者のメッセージ\].*本文: 「続きを進めてください」/.test(await received('lead')), 'メッセージ');
  await shows('desk', LIST);

  await becomes('api', 'blocked', 'permission');
  await shows('desk', /! api [^\n]*\n[^\n]*許可待ち/);
  const asking = await choose('! api', /操作選択中/);
  const detailText = asking.split('\n').map(line => {
    const right = line.indexOf('││');
    return right >= 0 ? line.slice(right + 2, line.lastIndexOf('│')).trimEnd() : line;
  }).join('\n');
  assert.match(detailText, /hc attach t\w+/);
  assert.match(detailText.replaceAll('\n', ''), /hc attach t\w+.*ここからは送れない。開いて答える/);
  assert.doesNotMatch(asking, /メッセージを送る/);
  await press('desk', 'esc', LIST);
  assert.equal((await hct('reply', 'x')).code, 2);
  await leave();
});
