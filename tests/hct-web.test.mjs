import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createWebServer } from '../src/web.mjs';
import { loadSourcesFile, sanitizeBoard } from '../src/web-sources.mjs';

const execFileAsync = promisify(execFile);
const ROOT = fileURLToPath(new URL('..', import.meta.url));

function rawRequest(port, { method = 'GET', path: reqPath = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers: {
        Host: `127.0.0.1:${port}`,
        ...headers,
      },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

async function loginClient(instance) {
  const res = await rawRequest(instance.port, {
    method: 'POST',
    path: '/api/login',
    headers: {
      Origin: `http://127.0.0.1:${instance.port}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ token: instance.token }),
  });
  assert.equal(res.status, 200);
  const setCookie = res.headers['set-cookie']?.[0] ?? '';
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Strict/i);
  const cookie = setCookie.split(';')[0];
  return { cookie, csrfToken: res.json.csrfToken };
}

test('demo server enforces auth, security headers, host/origin/csrf guards, and isolates two environments', async t => {
  const instance = await createWebServer({ port: 0, demo: true, pollMs: 0 });
  t.after(() => instance.close());

  const unauthBoard = await rawRequest(instance.port, { path: '/api/board' });
  assert.equal(unauthBoard.status, 401);
  assert.equal(unauthBoard.json.sources, undefined);
  assert.match(unauthBoard.headers['content-security-policy'], /script-src 'self'/);
  assert.doesNotMatch(unauthBoard.headers['content-security-policy'], /unsafe-inline/);
  assert.equal(unauthBoard.headers['x-content-type-options'], 'nosniff');
  assert.equal(unauthBoard.headers['x-frame-options'], 'DENY');
  assert.equal(unauthBoard.headers['referrer-policy'], 'no-referrer');

  const unauthSession = await rawRequest(instance.port, { path: '/api/session' });
  assert.equal(unauthSession.status, 200);
  assert.equal(unauthSession.json.authenticated, false);
  assert.equal(unauthSession.json.csrfToken, null);

  const badHost = await rawRequest(instance.port, {
    path: '/api/session',
    headers: { Host: `evil.example:${instance.port}` },
  });
  assert.equal(badHost.status, 403);

  const tokenRedirect = await rawRequest(instance.port, { path: `/?token=${instance.token}` });
  assert.equal(tokenRedirect.status, 303);
  assert.equal(tokenRedirect.headers.location, '/');
  assert.match(tokenRedirect.headers['set-cookie']?.[0] ?? '', /hct_web_session=/);

  const { cookie, csrfToken } = await loginClient(instance);

  const html = await rawRequest(instance.port, { path: '/', headers: { Cookie: cookie } });
  assert.equal(html.status, 200);
  assert.match(html.text, /hct Web/);

  const css = await rawRequest(instance.port, { path: '/style.css', headers: { Cookie: cookie } });
  assert.equal(css.status, 200);

  const js = await rawRequest(instance.port, { path: '/app.js', headers: { Cookie: cookie } });
  assert.equal(js.status, 200);

  const boardRes = await rawRequest(instance.port, { path: '/api/board', headers: { Cookie: cookie } });
  assert.equal(boardRes.status, 200);
  const board = boardRes.json;
  assert.equal(board.demo, true);
  assert.equal(board.sources.length, 2);

  const eastShop = board.items.find(item => item.sourceId === 'acme-east' && item.name === 'shop-api');
  const westShop = board.items.find(item => item.sourceId === 'acme-west' && item.name === 'shop-api');
  assert.ok(eastShop && westShop);
  assert.notEqual(eastShop.key, westShop.key);
  assert.equal(eastShop.address, westShop.address);
  assert.equal(eastShop.unblockCount, 2);
  assert.equal(westShop.unblockCount, 1);

  const permissionItem = board.items.find(item => item.name === 'db-migrate');
  assert.ok(permissionItem);
  assert.equal(permissionItem.canReply, false);
  assert.match(permissionItem.replyBlockedReason, /代理承認/);

  const badOrigin = await rawRequest(instance.port, {
    method: 'POST',
    path: '/api/reply',
    headers: {
      Cookie: cookie,
      Origin: 'http://evil.example',
      'Content-Type': 'application/json',
      'X-HCT-CSRF': csrfToken,
    },
    body: JSON.stringify({}),
  });
  assert.equal(badOrigin.status, 403);

  const badCsrf = await rawRequest(instance.port, {
    method: 'POST',
    path: '/api/reply',
    headers: {
      Cookie: cookie,
      Origin: `http://127.0.0.1:${instance.port}`,
      'Content-Type': 'application/json',
      'X-HCT-CSRF': 'wrong-token',
    },
    body: JSON.stringify({}),
  });
  assert.equal(badCsrf.status, 403);

  const badContentType = await rawRequest(instance.port, {
    method: 'POST',
    path: '/api/reply',
    headers: {
      Cookie: cookie,
      Origin: `http://127.0.0.1:${instance.port}`,
      'Content-Type': 'text/plain',
      'X-HCT-CSRF': csrfToken,
    },
    body: 'not-json',
  });
  assert.equal(badContentType.status, 415);

  const idempotencyKey = 'demo-q-1';
  const replyRes = await rawRequest(instance.port, {
    method: 'POST',
    path: '/api/reply',
    headers: {
      Cookie: cookie,
      Origin: `http://127.0.0.1:${instance.port}`,
      'Content-Type': 'application/json',
      'X-HCT-CSRF': csrfToken,
    },
    body: JSON.stringify({
      sourceId: 'acme-east',
      waitId: eastShop.wait.id,
      waitKind: 'question',
      snapshotVersion: eastShop.snapshotVersion,
      action: 'answered',
      optionIndex: 0,
      note: '互換は移行期間のみ維持',
      idempotencyKey,
    }),
  });
  assert.equal(replyRes.status, 200);
  assert.equal(replyRes.json.ok, true);
  assert.equal(replyRes.json.board.items.some(item => item.wait?.id === eastShop.wait.id), false);
  assert.equal(replyRes.json.board.items.some(item => item.wait?.id === westShop.wait.id), true);

  const dupRes = await rawRequest(instance.port, {
    method: 'POST',
    path: '/api/reply',
    headers: {
      Cookie: cookie,
      Origin: `http://127.0.0.1:${instance.port}`,
      'Content-Type': 'application/json',
      'X-HCT-CSRF': csrfToken,
    },
    body: JSON.stringify({
      sourceId: 'acme-east',
      waitId: eastShop.wait.id,
      waitKind: 'question',
      snapshotVersion: eastShop.snapshotVersion,
      action: 'answered',
      optionIndex: 0,
      note: '互換は移行期間のみ維持',
      idempotencyKey,
    }),
  });
  assert.equal(dupRes.status, 200);
  assert.equal(dupRes.json.duplicate, true);
});

test('fake CLI sources support read-only default, stale/error distinction, version guard, and official reply args', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hct-web-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const logFile = path.join(dir, 'calls.jsonl');
  const failFlag = path.join(dir, 'fail.flag');
  const fakeCli = path.join(dir, 'fake-hct.mjs');

  fs.writeFileSync(fakeCli, `
import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
if (args[0] === 'ls' && args[1] === '--json') {
  if (fs.existsSync(${JSON.stringify(failFlag)})) {
    process.stderr.write('temporary outage\\n');
    process.exit(1);
  }
  const payload = {
    summary: { user: 2, resumable: 0, stopped: 0, others: 0, planned: 0, questions: 2, asking: 0, working: 1, agents: 2, unmanaged: 0, closable: 0 },
    errors: { waits: null, approvals: null, watcher: null },
    limits: [],
    lost: [],
    items: [
      {
        address: 't2',
        name: 'shop-api',
        category: 'human',
        label: '質問',
        text: 'キャッシュの保持時間',
        wait: {
          id: 'alice/question-fake01',
          short: 'question-fake01',
          owner: null,
          kind: 'question',
          category: 'human',
          tier: 0,
          label: '質問',
          waiting: '回答待ち',
          title: 'キャッシュの保持時間',
          ref: 'question:キャッシュの保持時間を決めてください',
          url: 'javascript:alert(1)',
          subject: 'TSK-711',
          target: 'session:shop-api',
          instruction: '回答を設定へ反映する',
          question: 'キャッシュの保持時間を決めてください',
          options: ['5分', '30分'],
          outcome: '',
          note: '',
          due: null,
          when: '',
          since: '2026-12-28T09:00:00.000Z',
          check: null,
          resume: null,
          reply: false,
          notice: '',
          stale: false,
        },
        title: 'API キャッシュ調整',
        links: {
          pr: [{ ref: 'acme/shop#42', url: 'https://github.com/acme/shop/pull/42', source: 'detected' }],
          issue: [{ ref: 'TSK-711', url: 'https://linear.app/acme/issue/TSK-711', source: 'manual' }],
          project: [],
          url: [{ ref: 'untrusted', url: 'https://untrusted.example/x', source: 'manual' }],
        },
        held: 0,
        since: '2026-12-28T09:00:00.000Z',
      },
      {
        address: 't3',
        name: 'billing-ui',
        category: 'human',
        label: '確認',
        text: '仕様の確認',
        wait: {
          id: 'alice/review-fake02',
          short: 'review-fake02',
          owner: null,
          kind: 'review',
          category: 'human',
          tier: 0,
          label: '確認',
          waiting: '確認待ち',
          title: '仕様の確認',
          ref: 'review:仕様案を確認してください',
          url: 'https://github.com/acme/shop/pull/43',
          subject: 'TSK-712',
          target: 'session:billing-ui',
          instruction: '承認後に実装する',
          question: '',
          options: [],
          outcome: '',
          note: '',
          due: null,
          when: '',
          since: '2026-12-28T09:05:00.000Z',
          check: null,
          resume: null,
          reply: false,
          notice: '',
          stale: false,
        },
        title: '請求画面の仕様確認',
        links: { pr: [], issue: [], project: [], url: [] },
        held: 0,
        since: '2026-12-28T09:05:00.000Z',
      },
    ],
    dependencies: [],
    nodes: [],
  };
  process.stdout.write(JSON.stringify(payload));
  process.exit(0);
}
if (args[0] === 'answered') {
  process.stdout.write('答えを記録して閉じた: ' + args[1] + '\\n');
  process.exit(0);
}
if (args[0] === 'ok') {
  process.stdout.write('再開できる: ' + args[1] + '\\n');
  process.exit(0);
}
process.exit(2);
`);

  const sourcesPath = path.join(dir, 'sources.json');
  fs.writeFileSync(sourcesPath, JSON.stringify({
    sources: [
      { id: 'fake-a', label: '偽環境 A', kind: 'command', argv: [process.execPath, fakeCli], allowReplies: true, timeoutMs: 5000 },
      { id: 'broken-b', label: '障害環境 B', kind: 'command', argv: [process.execPath, '-e', 'process.exit(1)'], allowReplies: false, timeoutMs: 5000 },
    ],
  }));

  const sources = loadSourcesFile(sourcesPath);
  assert.equal(sources.length, 2);

  const readOnlyServer = await createWebServer({ port: 0, sources, allowReplies: false, pollMs: 0 });
  t.after(() => readOnlyServer.close());
  const roClient = await loginClient(readOnlyServer);

  const roBoard = await rawRequest(readOnlyServer.port, { path: '/api/board', headers: { Cookie: roClient.cookie } });
  assert.equal(roBoard.status, 200);
  const fakeA = roBoard.json.sources.find(s => s.id === 'fake-a');
  const brokenB = roBoard.json.sources.find(s => s.id === 'broken-b');
  assert.equal(fakeA.status, 'ok');
  assert.equal(brokenB.status, 'error');

  const qItem = roBoard.json.items.find(item => item.wait?.id === 'alice/question-fake01');
  assert.equal(qItem.canReply, false);
  assert.equal(qItem.wait.href, null);
  assert.equal(qItem.links.pr[0].href, 'https://github.com/acme/shop/pull/42');
  assert.equal(qItem.links.url[0].href, null);

  const roReply = await rawRequest(readOnlyServer.port, {
    method: 'POST',
    path: '/api/reply',
    headers: {
      Cookie: roClient.cookie,
      Origin: `http://127.0.0.1:${readOnlyServer.port}`,
      'Content-Type': 'application/json',
      'X-HCT-CSRF': roClient.csrfToken,
    },
    body: JSON.stringify({
      sourceId: 'fake-a',
      waitId: 'alice/question-fake01',
      waitKind: 'question',
      snapshotVersion: qItem.snapshotVersion,
      action: 'answered',
      optionIndex: 0,
      note: '',
      idempotencyKey: 'ro-1',
    }),
  });
  assert.equal(roReply.status, 403);

  const rwServer = await createWebServer({ port: 0, sources, allowReplies: true, pollMs: 0 });
  t.after(() => rwServer.close());
  const rwClient = await loginClient(rwServer);

  const rwBoard = await rawRequest(rwServer.port, { path: '/api/board', headers: { Cookie: rwClient.cookie } });
  const rwQuestion = rwBoard.json.items.find(item => item.wait?.id === 'alice/question-fake01');
  const rwReview = rwBoard.json.items.find(item => item.wait?.id === 'alice/review-fake02');
  assert.equal(rwQuestion.canReply, true);
  assert.equal(rwReview.canReply, true);

  const staleVerRes = await rawRequest(rwServer.port, {
    method: 'POST',
    path: '/api/reply',
    headers: {
      Cookie: rwClient.cookie,
      Origin: `http://127.0.0.1:${rwServer.port}`,
      'Content-Type': 'application/json',
      'X-HCT-CSRF': rwClient.csrfToken,
    },
    body: JSON.stringify({
      sourceId: 'fake-a',
      waitId: 'alice/question-fake01',
      waitKind: 'question',
      snapshotVersion: rwQuestion.snapshotVersion + 99,
      action: 'answered',
      optionIndex: 1,
      note: '',
      idempotencyKey: 'stale-ver-1',
    }),
  });
  assert.equal(staleVerRes.status, 409);

  const badWaitIdRes = await rawRequest(rwServer.port, {
    method: 'POST',
    path: '/api/reply',
    headers: {
      Cookie: rwClient.cookie,
      Origin: `http://127.0.0.1:${rwServer.port}`,
      'Content-Type': 'application/json',
      'X-HCT-CSRF': rwClient.csrfToken,
    },
    body: JSON.stringify({
      sourceId: 'fake-a',
      waitId: '--force',
      waitKind: 'question',
      snapshotVersion: rwQuestion.snapshotVersion,
      action: 'answered',
      note: 'test',
      idempotencyKey: 'bad-id-1',
    }),
  });
  assert.equal(badWaitIdRes.status, 400);

  const qOk = await rawRequest(rwServer.port, {
    method: 'POST',
    path: '/api/reply',
    headers: {
      Cookie: rwClient.cookie,
      Origin: `http://127.0.0.1:${rwServer.port}`,
      'Content-Type': 'application/json',
      'X-HCT-CSRF': rwClient.csrfToken,
    },
    body: JSON.stringify({
      sourceId: 'fake-a',
      waitId: 'alice/question-fake01',
      waitKind: 'question',
      snapshotVersion: rwQuestion.snapshotVersion,
      action: 'answered',
      optionIndex: 1,
      note: '負荷に応じて見直す',
      idempotencyKey: 'live-q-1',
    }),
  });
  assert.equal(qOk.status, 200);

  const latestReview = qOk.json.board.items.find(item => item.wait?.id === 'alice/review-fake02');
  const revMissingNote = await rawRequest(rwServer.port, {
    method: 'POST',
    path: '/api/reply',
    headers: {
      Cookie: rwClient.cookie,
      Origin: `http://127.0.0.1:${rwServer.port}`,
      'Content-Type': 'application/json',
      'X-HCT-CSRF': rwClient.csrfToken,
    },
    body: JSON.stringify({
      sourceId: 'fake-a',
      waitId: 'alice/review-fake02',
      waitKind: 'review',
      snapshotVersion: latestReview.snapshotVersion,
      action: 'changes',
      note: '',
      idempotencyKey: 'live-rev-missing',
    }),
  });
  assert.equal(revMissingNote.status, 400);

  const revOk = await rawRequest(rwServer.port, {
    method: 'POST',
    path: '/api/reply',
    headers: {
      Cookie: rwClient.cookie,
      Origin: `http://127.0.0.1:${rwServer.port}`,
      'Content-Type': 'application/json',
      'X-HCT-CSRF': rwClient.csrfToken,
    },
    body: JSON.stringify({
      sourceId: 'fake-a',
      waitId: 'alice/review-fake02',
      waitKind: 'review',
      snapshotVersion: latestReview.snapshotVersion,
      action: 'changes',
      note: 'エラー時の文言を追加してください',
      idempotencyKey: 'live-rev-1',
    }),
  });
  assert.equal(revOk.status, 200);

  fs.writeFileSync(failFlag, '1');
  await rwServer.refreshAll();
  const staleBoard = await rawRequest(rwServer.port, { path: '/api/board', headers: { Cookie: rwClient.cookie } });
  const staleSource = staleBoard.json.sources.find(s => s.id === 'fake-a');
  assert.equal(staleSource.status, 'stale');
  assert.equal(staleBoard.json.items.length > 0, true);

  const staleReply = await rawRequest(rwServer.port, {
    method: 'POST',
    path: '/api/reply',
    headers: {
      Cookie: rwClient.cookie,
      Origin: `http://127.0.0.1:${rwServer.port}`,
      'Content-Type': 'application/json',
      'X-HCT-CSRF': rwClient.csrfToken,
    },
    body: JSON.stringify({
      sourceId: 'fake-a',
      waitId: 'alice/review-fake02',
      waitKind: 'review',
      snapshotVersion: staleSource.snapshotVersion,
      action: 'approved',
      note: '',
      idempotencyKey: 'live-stale-1',
    }),
  });
  assert.equal(staleReply.status, 409);

  const calls = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(
    calls.find(argv => argv[0] === 'answered'),
    ['answered', 'alice/question-fake01', '--note', '30分\n補足: 負荷に応じて見直す'],
  );
  assert.deepEqual(
    calls.find(argv => argv[0] === 'ok'),
    ['ok', 'alice/review-fake02', '--outcome', 'changes', '--note', 'エラー時の文言を追加してください'],
  );
});

test('sanitizeBoard strips control characters and rejects untrusted URLs', () => {
  const sanitized = sanitizeBoard({
    summary: { user: 1 },
    errors: {},
    items: [{
      address: 't1',
      name: 'shop-api\u001b[31m',
      category: 'human',
      label: '質問',
      text: '本文\u0007',
      wait: {
        id: 'alice/q-1',
        kind: 'question',
        category: 'human',
        title: '題名',
        url: 'https://evil.example/path',
      },
      links: {
        url: [{ ref: 'bad', url: 'javascript:alert(1)' }],
      },
    }],
    dependencies: null,
    nodes: [],
  });
  assert.equal(sanitized.items[0].name, 'shop-api');
  assert.equal(sanitized.items[0].text, '本文');
  assert.equal(sanitized.items[0].wait.href, null);
  assert.equal(sanitized.items[0].links.url[0].href, null);
  assert.equal(sanitized.dependencies, null);
});

test('hct CLI help and web argument validation work without touching real hct state', async () => {
  const { stdout } = await execFileAsync(process.execPath, [path.join(ROOT, 'src/hct.mjs'), '--help']);
  assert.match(stdout, /hct web/);

  await assert.rejects(
    execFileAsync(process.execPath, [path.join(ROOT, 'src/hct.mjs'), 'web', '--demo', '--sources', 'a.json']),
    error => error.code === 2,
  );
});
