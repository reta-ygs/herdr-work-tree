import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { rpc } from '../src/hc.mjs';
import {
  agents, fake, ghCalls, ghLog, ghMode, hct, hctWith, list, moveTo, openBoard, press, processes, register,
  report, screen, shows, sql, start, succeed, until, work,
} from './hct-live-support.mjs';

test('unmanaged sessions already show approvals and questions', async () => {
  const { items, nodes } = await list();
  assert.deepEqual(items.map(item => item.category).sort(), ['approval', 'question']);
  assert.ok(nodes.every(entry => !entry.managed));
});

test('up keeps a session that an earlier hct up started and refuses unclear ones', async () => {
  const stop = async name => {
    await rpc('terminal.kill', { terminal: name });
    await rpc('terminal.wait', { terminal: name });
    await rpc('terminal.rm', { terminal: name });
  };
  const occupied = await hct('up');
  assert.equal(occupied.code, 1);
  assert.match(occupied.stderr, /hct adopt t\d+ --as coord/);
  await stop('coord');
  assert.equal((await hct('up', '--agent', 'agy')).code, 2);
  assert.equal((await hct('up', '--agent', 'claude', '--cwd', path.join(work, 'missing'))).code, 2);
  const withoutAgents = process.env.PATH.split(':').filter(directory => !['claude', 'codex', 'pi'].some(name => fs.existsSync(path.join(directory, name)))).join(':');
  assert.match((await hctWith({ PATH: withoutAgents }, 'up')).stderr, /見つからない/);

  const earlier = { 'tree.slug': 'coord', 'tree.parent': '', 'tree.role': 'coordinator', 'wait.subject': 'work:coord' };
  await start('coord', ['bash', path.join(agents, 'claude'), 'claude', 'idle'], { labels: earlier });
  const { address } = await rpc('terminal.get', { terminal: 'coord' });
  await until(async () => (await rpc('terminal.get', { terminal: 'coord' })).status?.state === 'idle', 'coord の状態報告');
  assert.match(await succeed('up', '--cwd', path.join(work, 'missing')), new RegExp(`動作中: ${address}\n`));
  const { items, nodes, lost } = await list();
  assert.equal(nodes.find(entry => entry.slug === 'coord').role, 'coordinator');
  assert.ok(items.every(item => item.category !== 'stopped'));
  assert.deepEqual(lost, []);
  const refused = await hct('swap', 'coord', 'codex');
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /席ではない/);
  const unsupported = await hct('swap', 'coord', 'agy');
  assert.equal(unsupported.code, 2);
  assert.match(unsupported.stderr, /agy は coord では使えない/);
  assert.equal((await rpc('terminal.get', { terminal: 'coord' })).state, 'live');
  await stop('coord');
  await fake('coord', 'claude', 'idle');
  await until(async () => (await list()).summary.agents === 6, 'coord の再作成');
});

test('adopt labels sessions and refuses unsafe placements', async () => {
  await succeed('adopt', 'coord', '--as', 'coord');
  await succeed('adopt', 'lead', '--as', 'lead', '--parent', 'coord', '--subject', 'work:shop/1');
  await succeed('adopt', 'api', '--as', 'api', '--parent', 'lead');
  await succeed('adopt', 'gate', '--as', 'gate', '--parent', 'coord');
  assert.equal((await hct('adopt', 'quiet', '--as', 'gate')).code, 1);
  assert.equal((await hct('adopt', 'quiet', '--as', 'x', '--parent', 'nope')).code, 3);
  assert.equal((await hct('adopt', 'coord', '--as', 'coord', '--parent', 'api')).code, 1);
  const { items, nodes } = await list();
  assert.deepEqual(items.map(item => [item.category, item.name.split(' ').at(-1)]), [['approval', 'api'], ['question', 'loose'], ['stopped', 'gate']]);
  assert.equal(items[0].held, 2);
  assert.deepEqual(nodes[0].children.map(child => child.slug), ['lead', 'gate']);
});

test('links are recorded, detected from the current folder, inherited and searchable', async () => {
  const git = (...args) => execFileSync('git', args, { cwd: work, stdio: 'pipe' });
  const repository = path.join(work, 'shop');
  git('init', '-q', '-b', 'main', repository);
  const inside = (...args) => git('-C', repository, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args);
  inside('commit', '-q', '--allow-empty', '-m', 'x');
  inside('remote', 'add', 'origin', 'https://github.com/acme/shop.git');
  inside('worktree', 'add', '-q', '-b', 'feature/tsk-101-panel', path.join(work, 'build'));
  inside('branch', 'lab-7-first');
  inside('worktree', 'add', '-q', '-b', 'react-19-upgrade', path.join(work, 'upgrade'));
  assert.deepEqual(ghCalls(), []);

  const flatten = nodes => nodes.flatMap(entry => [entry, ...flatten(entry.children)]);
  const links = async name => {
    const { address } = await rpc('terminal.get', { terminal: name });
    return flatten((await list()).nodes).find(entry => entry.address === address).links;
  };
  const go = async (name, folder) => {
    await rpc('terminal.send', { terminal: name, text: `go ${folder}`, force: true });
    await until(async () => (await rpc('terminal.get', { terminal: name })).foreground?.cwd === folder, folder);
  };
  await go('gate', repository);
  assert.equal((await links('gate')).pr_lookup.status, 'skipped');
  assert.deepEqual(ghCalls(), []);

  await go('lead', path.join(work, 'upgrade'));
  assert.deepEqual((await links('lead')).issue.map(link => [link.ref, link.candidate]), [['REACT-19', true]]);
  inside('branch', 'tsk-103-next');
  fs.rmSync(ghLog);
  fs.rmSync(path.join(process.env.HOME, '.cache/hct'), { recursive: true });

  await go('lead', path.join(work, 'build'));
  const lead = await links('lead');
  assert.deepEqual(lead.pr.map(link => [link.ref, link.source, link.state]), [['acme/shop#41', 'branch', 'open']]);
  assert.deepEqual(lead.issue.map(link => [link.ref, link.source, link.candidate]), [['TSK-101', 'branch', false], ['OPS-7', 'body', true]]);
  const inherited = await links('api');
  assert.deepEqual([...inherited.pr, inherited.issue[0]].map(link => [link.ref, link.source, link.from]), [['acme/shop#41', 'inherited', 'lead'], ['TSK-101', 'inherited', 'lead']]);
  assert.match(await succeed('ls'), /lead .*shop#41 {2}TSK-101\n.*api .*↑shop#41 {2}↑TSK-101\n/);
  const calls = ghCalls();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['api', 'graphql', '--hostname', 'github.com', '--input', '-']);

  const { address: builder } = await rpc('terminal.get', { terminal: 'lead' });
  const upstream = await register('work', 'TSK-101', '--slug', 'gate', '--then', 'x');
  const finished = await hctWith({ HC_TERMINAL_ID: builder }, 'done');
  assert.equal(finished.code, 0, finished.stderr);
  assert.match(finished.stdout, /TSK-101 を待つ登録が 1件残っている。[^]*hct done TSK-101/);
  const outsider = await hctWith({ HC_TERMINAL_ID: (await rpc('terminal.get', { terminal: 'gate' })).address }, 'done');
  assert.doesNotMatch(outsider.stdout, /TSK-101/);
  await succeed('cancel', upstream);

  await succeed('link', 'coord', '--url', 'https://linear.app/acme/project/%E5%9F%BA%E7%9B%A4-0123456789ab', '--url', 'https://example.slack.com/archives/C0123ABC');
  const stored = (await rpc('terminal.get', { terminal: 'coord' })).labels['link.url'];
  assert.equal(stored, 'https://linear.app/acme/project/%25E5%259F%25BA%25E7%259B%25A4-0123456789ab,https://example.slack.com/archives/C0123ABC');
  assert.deepEqual((await links('api')).url.map(link => [link.ref, link.from]), [
    ['https://linear.app/acme/project/%E5%9F%BA%E7%9B%A4-0123456789ab', 'coord'],
    ['https://example.slack.com/archives/C0123ABC', 'coord'],
  ]);
  await Promise.all(Array.from({ length: 5 }, (_, index) => succeed('link', 'loose', '--url', `https://linear.app/acme/issue/ENG-${index + 1}`)));
  assert.equal((await links('loose')).url.length, 5);
  await succeed('link', 'loose', '--remove', 'url', '--url', 'https://github.com/acme/shop/pull/9');
  assert.deepEqual([(await links('loose')).url.map(link => link.url), (await links('loose')).url[0].source], [['https://github.com/acme/shop/pull/9'], 'manual']);
  assert.equal((await hct('link', 'loose', '--remove', 'ENG-1')).code, 3);
  assert.equal((await hct('link', 'loose', '--url', 'nope')).code, 2);
  assert.equal((await hct('link', 'nobody', '--url', 'https://github.com/a/b/pull/1')).code, 3);

  await succeed('adopt', 'quiet', '--as', 'quiet', '--parent', 'gate', '--url', 'https://linear.app/acme/issue/OPS-7/title');
  const search = async (...args) => flatten(JSON.parse(await succeed('ls', '--json', ...args)).nodes).map(entry => [entry.slug ?? '-', entry.matched]);
  assert.deepEqual(await search('--issue', 'ops-7'), [['coord', false], ['lead', true], ['api', true], ['gate', false], ['quiet', true]]);
  assert.deepEqual(await search('--pr', 'acme/shop#9'), [['-', true]]);
  assert.deepEqual(await search('--project', '基盤', '--issue', 'TSK-101'), [['coord', false], ['lead', true], ['api', true]]);
  assert.deepEqual(await search('--url', 'https://example.slack.com/archives/C0123ABC'), [['coord', true], ['lead', true], ['api', true], ['gate', true]]);
  assert.match(await succeed('ls', '--issue', 'ENG-404'), /該当するセッションはない/);

  const cache = path.join(process.env.HOME, '.cache/hct/pull-requests');
  const [entry] = fs.readdirSync(cache).map(name => path.join(cache, name));
  const age = change => fs.writeFileSync(entry, JSON.stringify({ ...JSON.parse(fs.readFileSync(entry, 'utf8')), ...change }));
  fs.writeFileSync(ghMode, 'offline');
  age({ checked: Date.now() - 7_200_000 });
  assert.deepEqual([(await links('lead')).pr[0].ref, (await links('lead')).pr_lookup.stale], ['acme/shop#41', true]);
  assert.match(await succeed('ls'), /lead .*shop#41 .*PR情報が古い/);
  assert.equal(ghCalls().length, 2);
  fs.rmSync(entry);
  assert.match(await succeed('ls'), /lead .*TSK-101.*PR不明/);

  fs.writeFileSync(ghMode, 'hang');
  fs.rmSync(entry);
  await openBoard('linked');
  await moveTo('linked', /❯ \S lead/);
  await shows('linked', /PR: 確認中[^]*Issue: TSK-101/);
  await report('api', 'working');
  await shows('linked', /⟳ api/);
  await report('api', 'blocked', 'permission');
  await shows('linked', /! api [^]*許可待ち/);
  await press('linked', 'ctrl+c', /view exit 0/);
  assert.deepEqual(processes(/\/gh /), []);

  fs.writeFileSync(ghMode, 'stubborn');
  const began = Date.now();
  assert.match(await succeed('ls'), /lead .*PR不明/);
  assert.ok(Date.now() - began < 15_000);
  await until(() => processes(/\/gh /).length === 0, '応答しない gh の終了');

  fs.rmSync(entry, { force: true });
  fs.writeFileSync(ghMode, 'ok');
  await openBoard('found');
  await moveTo('found', /❯ \S 一覧の見た目を直す/);
  await shows('found', /PR: acme\/shop#41 は開いている[^]*Issue: TSK-101[^]*題名の出所: PR の題名/);
  assert.match(await succeed('link', 'lead', '--title', '締め日を直す'), /題名: 締め日を直す/);
  await until(async () => {
    const text = await screen('found');
    return /題名の出所: 登録した題名/.test(text) && /❯ \S 締め日を直す/.test(text);
  }, 'found に登録した題名とカーソル');
  const titled = async () => { const found = (await list()).nodes.flatMap(function flat(node) { return [node, ...node.children.flatMap(flat)]; }).find(({ slug }) => slug === 'lead'); return [found.title, found.title_source]; };
  assert.deepEqual(await titled(), ['締め日を直す', 'registered']);
  await succeed('link', 'lead', '--title', '');
  assert.deepEqual(await titled(), ['一覧の見た目を直す', 'pr']);
  await press('found', 'ctrl+c', /view exit 0/);

  await rpc('terminal.label', { terminal: 'quiet', labels: { 'tree.slug': '', 'tree.parent': '', 'tree.role': '', 'wait.subject': '', 'link.url': '' } });
  await succeed('link', 'coord', '--remove', 'url');
  await succeed('link', 'loose', '--remove', 'url');
});

test('a malformed foreign record does not break the listing', async () => {
  sql('CREATE wait CONTENT { wait_id: "x/odd", state: "waiting", created_at: "yesterday" }');
  assert.equal((await list()).items.find(item => item.wait?.id === 'x/odd').since, null);
  sql('DELETE wait WHERE wait_id = "x/odd"');
});

test('a wait is stored even when hc cannot be reached', async () => {
  const offline = { HC_TERMINAL_ID: 't1', HC_SOCKET: path.join(work, 'missing.sock') };
  for (const place of [['--slug', 'gate'], []]) {
    const { code, stdout, stderr } = await hctWith(offline, 'wait', 'ci', 'o/r#30', ...place, '--then', 'x');
    assert.equal(code, 0, stderr);
    assert.match(stderr, /警告/);
    await succeed('cancel', /: (\S+)\n/.exec(stdout)[1]);
  }
});

test('a rename is refused while waits still name the old slug', async () => {
  await succeed('adopt', 'quiet', '--as', 'old');
  const id = await register('ci', 'o/r#40', '--slug', 'old', '--then', 'x');
  const refused = await hct('adopt', 'quiet', '--as', 'new');
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, new RegExp(id.split('/').at(-1)));
  const lost = await hctWith({ AGENT_WAIT_GRAPH_SURREAL_ENDPOINT: 'http://127.0.0.1:9' }, 'adopt', 'quiet', '--as', 'new');
  assert.equal(lost.code, 1);
  assert.match(lost.stderr, /確認できないため/);
  assert.equal((await rpc('terminal.get', { terminal: 'quiet' })).labels['tree.slug'], 'old');
  await succeed('adopt', 'quiet', '--as', 'old');
  await succeed('cancel', id);
  await succeed('adopt', 'quiet', '--as', 'new');
  await rpc('terminal.label', { terminal: 'quiet', labels: { 'tree.slug': '', 'tree.parent': '', 'tree.role': '', 'wait.subject': '' } });
});
