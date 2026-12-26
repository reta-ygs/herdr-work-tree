import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { before, test } from 'node:test';
import { rpc } from '../src/hc.mjs';
import { jobsOf } from '../src/resume.mjs';
import { LIST, OTHER, SESSION, addressOf, goes, openDesk, openDetail, reaches, shipped } from './hct-closing-desk.mjs';
import { CLOSE, CONFIRM, back, choose, confirm, converse, endings, isRunning } from './hct-closing-support.mjs';
import { agents, answer, fake, ghMode, press, processes, report, screen, shows, start, succeed, until, work } from './hct-live-support.mjs';

let head;
before(async () => {
  ({ head } = await openDesk({ withGate: false }));
});

test('a reported end is enough until the session works again', async () => {
  const folder = path.join(work, 'detached');
  execFileSync('git', ['-C', shipped, 'worktree', 'add', '-q', '--detach', folder, 'main'], { stdio: 'ignore' });
  await succeed('adopt', 'lead', '--as', 'lead', '--parent', 'coord');
  await goes('lead', folder);
  await shows('desk', /✕ lead/);
  await succeed('done', 'lead');
  await shows('desk', /閉じてよさそう[^]*□ lead[^]*完了を報告済み（hct done）/, 60_000);
  const listed = await succeed('ls');
  assert.match(listed, /停止 0 .*閉じてよさそう \d/);
  assert.match(listed, /閉じてよさそう +lead +完了を報告済み（hct done）/);
  assert.doesNotMatch(listed, /次の予定が未登録 +lead/);
  assert.match(await succeed('why', 'lead'), /^lead: 閉じてよさそう\n[^]*閉じてよい理由: 完了を報告済み（hct done）/);
  fs.writeFileSync(path.join(folder, 'left.txt'), 'x');
  assert.match(await succeed('ls'), /完了を報告済み +lead +残っているもの: コミットしていない変更が 1件/);
  assert.match(await succeed('why', 'lead'), /^lead: 完了を報告済み\n[^]*閉じる前に残っているもの: コミットしていない変更が 1件/);
  fs.rmSync(path.join(folder, 'left.txt'));
  await report('lead', 'idle');
  await shows('desk', /✕ lead/, 60_000);
  await openDetail('lead');
  await shows('desk', /完了を報告した[^]*にも動いている/);
  await choose('desk', '一覧へ戻る', LIST);
});

test('a report made by an earlier session of the same name is not used', async () => {
  for (const name of ['first', 'second']) await fake(name, 'claude', 'idle');
  const folder = path.join(work, 'reused');
  execFileSync('git', ['-C', shipped, 'worktree', 'add', '-q', '--detach', folder, 'main'], { stdio: 'ignore' });
  await goes('second', folder);
  await succeed('adopt', 'first', '--as', 'reused');
  await succeed('done', 'reused');
  await rpc('terminal.kill', { terminal: await addressOf('first') });
  await succeed('adopt', 'second', '--as', 'reused');
  assert.match(await succeed('why', 'reused'), /^reused: 次の予定が未登録\n[^]*完了の報告は、別のセッションのもの/);
  await succeed('done', 'reused');
  assert.match(await succeed('why', 'reused'), /^reused: 閉じてよさそう\n/);
});

test('programs left running are named, and ending by itself is told apart from being closed', async () => {
  const address = await addressOf('second');
  await rpc('terminal.send', { terminal: 'second', text: 'job', force: true });
  await reaches('second', 'idle');
  assert.match(await succeed('why', 'reused'), /動いているプロセスが 2件: (sleep|coreutils) 2個/);
  await converse('second', OTHER);
  await openDetail('reused');
  const shown = await choose('desk', CLOSE, CONFIRM);
  assert.match(shown, /動いているプロセスが 2件: (sleep|coreutils) 2個[^]*このセッションが動かしているプロセス（(sleep|coreutils) 2個）/);
  assert.doesNotMatch(shown, /432[12]/);
  await rpc('terminal.kill', { terminal: address });
  for (const pid of processes(/^sleep 432[12]/)) process.kill(Number(pid));
  const over = await confirm('desk', /はすでに終了している/);
  assert.match(over, new RegExp(`claude --resume ${OTHER}`));
  assert.doesNotMatch(over, /hc attach|開き直して/);
  assert.deepEqual([endings().at(-1).event, endings().at(-1).session], ['gone', OTHER]);
  await back('desk');
});

test('a finished report is enough while GitHub cannot be reached, whatever the pull request was', async () => {
  const pullRequest = (number, state) => [{
    url: `https://github.com/acme/shop/pull/${number}`, state, closedAt: state === 'OPEN' ? null : '2099-01-01T00:00:00Z', headRefOid: head, body: '', isCrossRepository: false, headRepositoryOwner: { login: 'acme' },
  }];
  const known = { 'head:feature/shipped': head, 'pr:feature/open': pullRequest(51, 'OPEN'), 'pr:feature/dropped': pullRequest(52, 'CLOSED'), 'pr:feature/later': pullRequest(53, 'OPEN') };
  answer(known);
  const cases = [['ready', null, 'offline', /完了を報告済み/], ['open', 'offline', /shop#51 は開いている/], ['dropped', 'hang', /完了を報告済み/], ['later', 'hang', /shop#53 は開いている/]]
    .map(found => (found.length === 4 ? found : [found[0], `feature/${found[0]}`, ...found.slice(1)]));
  for (const [name, branch, mode, reason] of cases) {
    const folder = branch ? path.join(work, `tree-${name}`) : shipped;
    if (branch) execFileSync('git', ['-C', shipped, 'worktree', 'add', '-q', '-b', branch, folder, 'main'], { stdio: 'ignore' });
    await fake(name, 'claude', 'idle');
    const address = await addressOf(name);
    await succeed('adopt', name, '--as', name);
    await goes(name, folder);
    await converse(name, SESSION);
    await succeed('done', name);
    await shows('desk', new RegExp(`閉じてよさそう[^]*□ ${name}[^]*完了を報告済み（hct done）`), 60_000);
    await openDetail(name);
    await choose('desk', CLOSE, CONFIRM);
    await shows('desk', reason);
    fs.writeFileSync(ghMode, mode);
    const shown = await confirm('desk', /を閉じた|閉じていない/);
    fs.writeFileSync(ghMode, 'ok');
    assert.match(shown, new RegExp(`${name}（t\\w+）を閉じた`));
    assert.equal(await isRunning(address), false);
    await back('desk');
  }
});

test('a second agent of the same name is a program left running, and a launcher is not', async () => {
  await fake('twin', 'claude', 'idle');
  const { pid } = await rpc('terminal.get', { terminal: 'twin' });
  assert.deepEqual(jobsOf(pid, 'claude'), []);
  await rpc('terminal.send', { terminal: 'twin', text: 'same-name', force: true });
  await reaches('twin', 'idle');
  await until(() => processes(/^claude -e .*4325000/).length === 1, '同じ名前のプロセス');
  assert.deepEqual(jobsOf(pid, 'claude').map(({ name }) => name), ['node']);
  await rpc('terminal.kill', { terminal: 'twin' });
  for (const found of processes(/^claude -e .*4325000/)) process.kill(Number(found));

  const launcher = path.join(work, 'codex.js');
  fs.writeFileSync(launcher, `require('node:child_process').spawn('bash', [${JSON.stringify(path.join(agents, 'codex'))}, ...process.argv.slice(2)], { stdio: 'inherit' });\n`);
  await start('launched', [process.execPath, launcher, 'codex', 'idle']);
  await reaches('launched', 'idle');
  const { pid: top } = await rpc('terminal.get', { terminal: 'launched' });
  assert.deepEqual(jobsOf(top, 'codex'), []);
  await rpc('terminal.kill', { terminal: 'launched' });
});

test('a replaced process stops the end, and what a program was told is never shown', async () => {
  await fake('jobs', 'claude', 'idle');
  const address = await addressOf('jobs');
  await succeed('adopt', 'jobs', '--as', 'jobs');
  for (const text of ['loop', 'script']) {
    await rpc('terminal.send', { terminal: 'jobs', text, force: true });
    await reaches('jobs', 'idle');
  }
  const running = () => processes(/^sleep 4323/);
  const [first] = await until(() => running().length === 1 && running(), 'くり返すプロセス');
  const parent = Number(fs.readFileSync(`/proc/${first}/stat`, 'utf8').split(') ')[1].split(' ')[1]);
  const texts = [await succeed('why', 'jobs'), await succeed('ls'), await succeed('ls', '--json')];
  assert.match(texts[0], /動いているプロセスが 3件: bash、(coreutils、node|node、sleep)/);
  await openDetail('jobs');
  texts.push(await screen('desk'), await choose('desk', CLOSE, CONFIRM));
  assert.match(texts.at(-1), /このセッションが動かしているプロセス（[^）]*node/);
  for (const text of texts) assert.doesNotMatch(text.replaceAll(/\s/g, ''), /dummy|secret/i);
  process.kill(Number(first));
  await until(() => running().length === 1 && running()[0] !== first, '同じ名前の新しいプロセス');
  assert.match(await confirm('desk', /閉じていない|を閉じた/), /閉じていない[^]*動いているプロセスが入れ替わった/);
  assert.equal(await isRunning(address), true);
  await back('desk');
  process.kill(parent);
  for (const pid of [...running(), ...processes(/DuMmY-SeCrEt/)]) process.kill(Number(pid));
  await rpc('terminal.kill', { terminal: address });
});

test('an unmanaged session without a known conversation says so before it ends, and what remains', async () => {
  await fake('plain', 'codex', 'idle');
  const address = await addressOf('plain');
  await shows('desk', /plain/);
  await openDetail('plain');
  assert.match(await shows('desk', /閉じる前に確認できないもの[^\n]*/), /作業が終わったか/);
  const shown = await choose('desk', CLOSE, CONFIRM);
  assert.match(shown, /再開のコマンドを案内できない（会話の ID を読み取れない）/);
  assert.match(shown, /確認できないもの:[^]*PR も完了の報告もない/);
  assert.match(await confirm('desk', /を閉じた/), /再開のコマンドを決められなかった/);
  assert.equal(await isRunning(address), false);
  assert.deepEqual(endings().slice(-2).map(({ event, slug, command }) => [event, slug ?? null, command ?? null]), [['ending', null, null], ['ended', null, null]]);
  await back('desk');
  for (const name of ['coord', 'quiet', 'lead']) assert.equal(await isRunning(await addressOf(name)), true);
  await press('desk', 'ctrl+c', /view exit 0/);
});
