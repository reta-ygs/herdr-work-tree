import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buildBoard, serializeNode, serializeWait } from '../src/board.mjs';
import { serializeDependencies } from '../src/dependencies.mjs';
import { serializeLinks } from '../src/links.mjs';
import { buildWait } from '../src/waits.mjs';
import { createWebServer } from '../src/web.mjs';
import { defaultSources, loadSourcesFile, sanitizeBoard } from '../src/web-sources.mjs';
import {
  advanceAuthGen,
  applyFetchedBoard,
  applyReplyBoard,
  beginBoardFetch,
  createBoardSyncState,
  flushPendingBoard,
  formatReplyFeedback,
  isCurrentAuthGen,
  shouldKeepDraft,
} from '../src/web/board-state.js';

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
  assert.ok(typeof res.json.apiToken === 'string' && res.json.apiToken.length > 0);
  return {
    cookie,
    apiToken: res.json.apiToken,
    csrfToken: res.json.csrfToken,
    getHeaders: { Cookie: cookie, 'X-HCT-Session': res.json.apiToken },
    postHeaders: {
      Cookie: cookie,
      'X-HCT-Session': res.json.apiToken,
      Origin: `http://127.0.0.1:${instance.port}`,
      'Content-Type': 'application/json',
      'X-HCT-CSRF': res.json.csrfToken,
    },
  };
}

test('demo server enforces one-time login code, auth, security headers, host/origin/csrf guards, and isolates two environments', async t => {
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

  const badHost = await rawRequest(instance.port, {
    path: '/api/session',
    headers: { Host: `evil.example:${instance.port}` },
  });
  assert.equal(badHost.status, 403);

  const firstCode = await rawRequest(instance.port, {
    method: 'POST',
    path: '/api/exchange',
    headers: {
      Origin: `http://127.0.0.1:${instance.port}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ code: instance.loginCode }),
  });
  assert.equal(firstCode.status, 200);
  assert.match(firstCode.headers['set-cookie']?.[0] ?? '', /hct_web_session=/);
  assert.ok(typeof firstCode.json.apiToken === 'string' && firstCode.json.apiToken.length > 0);

  const replayCode = await rawRequest(instance.port, {
    method: 'POST',
    path: '/api/exchange',
    headers: {
      Origin: `http://127.0.0.1:${instance.port}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ code: instance.loginCode }),
  });
  assert.equal(replayCode.status, 401);

  const client = await loginClient(instance);
  const { cookie, apiToken, csrfToken, getHeaders, postHeaders } = client;

  const cookieOnlyBoard = await rawRequest(instance.port, { path: '/api/board', headers: { Cookie: cookie } });
  assert.equal(cookieOnlyBoard.status, 401);

  const cookieOnlySession = await rawRequest(instance.port, { path: '/api/session', headers: { Cookie: cookie } });
  assert.equal(cookieOnlySession.status, 200);
  assert.equal(cookieOnlySession.json.authenticated, false);
  assert.equal(cookieOnlySession.json.csrfToken, null);

  const headerOnlyBoard = await rawRequest(instance.port, { path: '/api/board', headers: { 'X-HCT-Session': apiToken } });
  assert.equal(headerOnlyBoard.status, 401);

  const boardStateJs = await rawRequest(instance.port, { path: '/board-state.js', headers: getHeaders });
  assert.equal(boardStateJs.status, 200);
  assert.match(boardStateJs.headers['content-type'] ?? '', /text\/javascript/);

  const boardRes = await rawRequest(instance.port, { path: '/api/board', headers: getHeaders });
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
  assert.equal(eastShop.downstreamNames.length, 2);
  assert.equal(westShop.unblockCount, 1);
  assert.equal(westShop.downstreamNames.length, 1);

  const permissionItem = board.items.find(item => item.name === 'db-migrate');
  assert.ok(permissionItem);
  assert.equal(permissionItem.tier, 0);
  assert.equal(permissionItem.unblockCount, 0);
  assert.equal(permissionItem.canReply, false);
  assert.match(permissionItem.replyBlockedReason, /代理承認/);

  const resultItem = board.items.find(item => item.category === 'result' && item.name === 'release-ops');
  assert.ok(resultItem);
  assert.equal(resultItem.tier, 2);

  const versionBefore = eastShop.snapshotVersion;
  await instance.refreshAll();
  const boardAfterRefresh = await rawRequest(instance.port, { path: '/api/board', headers: getHeaders });
  const eastAfterRefresh = boardAfterRefresh.json.items.find(item => item.sourceId === 'acme-east' && item.wait?.id === eastShop.wait.id);
  assert.equal(eastAfterRefresh.snapshotVersion, versionBefore);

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
      'X-HCT-Session': apiToken,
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
      'X-HCT-Session': apiToken,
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
    headers: postHeaders,
    body: JSON.stringify({
      sourceId: 'acme-east',
      waitId: eastShop.wait.id,
      waitKind: 'question',
      address: eastShop.address,
      createdMs: eastShop.createdMs,
      snapshotVersion: eastShop.snapshotVersion,
      action: 'answered',
      optionIndex: 0,
      note: '互換は移行期間のみ維持',
      idempotencyKey,
    }),
  });
  assert.equal(replyRes.status, 200);
  assert.equal(replyRes.json.ok, true);
  assert.equal(replyRes.json.result.state, 'sent');
  assert.equal(replyRes.json.result.delivered, true);
  const movedEast = replyRes.json.board.items.find(item => item.sourceId === 'acme-east' && item.wait?.id === eastShop.wait.id);
  assert.equal(movedEast.category, 'resumable');
  assert.equal(movedEast.wait.reply, true);
  const stillWest = replyRes.json.board.items.find(item => item.sourceId === 'acme-west' && item.wait?.id === westShop.wait.id);
  assert.equal(stillWest.category, 'human');

  const dupRes = await rawRequest(instance.port, {
    method: 'POST',
    path: '/api/reply',
    headers: postHeaders,
    body: JSON.stringify({
      sourceId: 'acme-east',
      waitId: eastShop.wait.id,
      waitKind: 'question',
      address: eastShop.address,
      createdMs: eastShop.createdMs,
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

test('local fake CLI uses stdin JSON for replies, never passes free text in argv, distinguishes pending/elsewhere, and forces remote command sources read-only', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hct-web-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const logFile = path.join(dir, 'calls.jsonl');
  const failFlag = path.join(dir, 'fail.flag');
  const replyModeFile = path.join(dir, 'reply-mode.txt');
  const fakeCli = path.join(dir, 'fake-hct.mjs');

  fs.writeFileSync(replyModeFile, 'pending');
  fs.writeFileSync(fakeCli, `
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'ls' && args[1] === '--json') {
  fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args, stdin: '' }) + '\\n');
  if (fs.existsSync(${JSON.stringify(failFlag)})) {
    process.stderr.write('temporary outage\\n');
    process.exit(1);
  }
  const payload = {
    summary: { user: 4, resumable: 1, stopped: 1, others: 1, planned: 0, questions: 2, asking: 0, working: 1, agents: 4, unmanaged: 0, closable: 0 },
    errors: { waits: null, approvals: null, watcher: null },
    limits: [],
    lost: [],
    items: [
      {
        key: 'i:human:alice/question-fake01',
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
        held: 1,
        since: '2026-12-28T09:00:00.000Z',
      },
      {
        key: 'i:human:alice/review-fake02',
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
        held: 1,
        since: '2026-12-28T09:05:00.000Z',
      },
      {
        key: 'i:question:t4',
        address: 't4',
        name: 'terminal-ask',
        category: 'question',
        label: '質問',
        text: '端末ダイアログの質問',
        wait: null,
        title: '端末質問テスト',
        links: { pr: [], issue: [], project: [], url: [] },
        held: 1,
        since: '2026-12-28T09:06:00.000Z',
      },
      {
        key: 'i:deploy-approval:t5',
        address: 't5',
        name: 'deploy-seat',
        category: 'deploy-approval',
        label: '本番承認',
        text: 'デプロイ承認待ち',
        wait: null,
        title: 'カスタム承認ラベル',
        links: { pr: [], issue: [], project: [], url: [] },
        held: 1,
        since: '2026-12-28T09:07:00.000Z',
      },
      {
        key: 'i:lifted:t6',
        address: 't6',
        name: 'lifted-seat',
        category: 'lifted',
        label: '上限解除',
        text: 'codex 利用できる',
        wait: null,
        title: '上限解除',
        links: { pr: [], issue: [], project: [], url: [] },
        held: 1,
        since: '2026-12-28T09:08:00.000Z',
      },
      {
        key: 'i:limited:t7',
        address: 't7',
        name: 'limited-seat',
        category: 'limited',
        label: '上限',
        text: 'codex 上限中',
        wait: null,
        title: '上限中',
        links: { pr: [], issue: [], project: [], url: [] },
        held: 1,
        since: '2026-12-28T09:09:00.000Z',
      },
      {
        key: 'i:other:alice/work-fake03',
        address: 't8',
        name: 'waiting-seat',
        category: 'other',
        label: '作業待ち',
        text: '外部待ち',
        wait: {
          id: 'alice/work-fake03',
          short: 'work-fake03',
          owner: null,
          kind: 'work',
          category: 'other',
          tier: 3,
          label: '作業待ち',
          waiting: '作業待ち',
          title: '外部待ち',
          ref: 'work:other-seat',
          url: '',
          subject: '',
          target: 'session:waiting-seat',
          instruction: '続ける',
          question: '',
          options: [],
          outcome: '',
          note: '',
          due: null,
          when: '',
          since: '2026-12-28T09:10:00.000Z',
          check: null,
          resume: null,
          reply: false,
          notice: '',
          stale: false,
        },
        title: '単数形 other テスト',
        links: { pr: [], issue: [], project: [], url: [] },
        held: 1,
        since: '2026-12-28T09:10:00.000Z',
      },
    ],
    dependencies: [],
    nodes: [
      { address: 't2', slug: 'shop-api', managed: true, role: 'lead', parent: null, created_ms: 1700000001000, agent: 'claude', title: 'API キャッシュ調整', status: 'idle', reason: '回答待ち', seat: null, note: null, since: null, links: { pr: [], issue: [], project: [], url: [] }, waits: ['alice/question-fake01'], children: [] },
      { address: 't3', slug: 'billing-ui', managed: true, role: 'lead', parent: null, created_ms: 1700000002000, agent: 'codex', title: '請求画面の仕様確認', status: 'idle', reason: '確認待ち', seat: null, note: null, since: null, links: { pr: [], issue: [], project: [], url: [] }, waits: ['alice/review-fake02'], children: [] },
    ],
  };
  process.stdout.write(JSON.stringify(payload));
  process.exit(0);
}
if (args[0] === 'reply' && args[1] === '--json') {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const stdinText = Buffer.concat(chunks).toString('utf8');
  fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args, stdin: stdinText }) + '\\n');
  const mode = fs.readFileSync(${JSON.stringify(replyModeFile)}, 'utf8').trim();
  const body = JSON.parse(stdinText);
  if (mode === 'elsewhere') {
    process.stdout.write(JSON.stringify({
      state: 'elsewhere',
      ok: false,
      delivered: false,
      recorded: false,
      automatic: false,
      command: 'reply',
      outcome: body.action,
      title: 'この待ちは、ほかで先に終わっていた',
      lines: [['結果', 'この回答は記録していない。何も送っていない']],
    }));
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({
    state: 'pending',
    ok: false,
    delivered: false,
    recorded: true,
    automatic: true,
    command: 'reply',
    outcome: body.action,
    title: '回答は記録したが、セッションには届いていない',
    lines: [['理由', '作業中のため、待機中になると自動で届く']],
  }));
  process.exit(0);
}
process.exit(2);
`);

  const sourcesPath = path.join(dir, 'sources.json');
  fs.writeFileSync(sourcesPath, JSON.stringify({
    sources: [
      { id: 'remote-ssh', label: '遠隔 SSH', kind: 'command', argv: [process.execPath, fakeCli], allowReplies: true, timeoutMs: 5000 },
      { id: 'broken-b', label: '障害環境 B', kind: 'command', argv: [process.execPath, '-e', 'process.exit(1)'], allowReplies: false, timeoutMs: 5000 },
    ],
  }));

  const loadedRemote = loadSourcesFile(sourcesPath);
  assert.equal(loadedRemote[0].allowReplies, false);

  const localSource = defaultSources([process.execPath, fakeCli])[0];
  const combinedSources = [localSource, ...loadedRemote];

  const rwServer = await createWebServer({ port: 0, sources: combinedSources, allowReplies: true, pollMs: 0 });
  t.after(() => rwServer.close());
  const client = await loginClient(rwServer);

  const boardRes = await rawRequest(rwServer.port, { path: '/api/board', headers: client.getHeaders });
  assert.equal(boardRes.status, 200);
  const { items, sources } = boardRes.json;

  assert.equal(sources.find(s => s.id === 'local').allowReplies, true);
  assert.equal(sources.find(s => s.id === 'remote-ssh').allowReplies, false);
  assert.equal(sources.find(s => s.id === 'broken-b').status, 'error');

  const localQ = items.find(i => i.sourceId === 'local' && i.wait?.id === 'alice/question-fake01');
  const remoteQ = items.find(i => i.sourceId === 'remote-ssh' && i.wait?.id === 'alice/question-fake01');
  const dialogQ = items.find(i => i.sourceId === 'local' && i.category === 'question');
  const customApproval = items.find(i => i.sourceId === 'local' && i.category === 'deploy-approval');
  const lifted = items.find(i => i.sourceId === 'local' && i.category === 'lifted');
  const limited = items.find(i => i.sourceId === 'local' && i.category === 'limited');
  const otherWait = items.find(i => i.sourceId === 'local' && i.category === 'other');

  assert.equal(localQ.tier, 0);
  assert.equal(localQ.unblockCount, 0);
  assert.equal(localQ.canReply, true);
  assert.equal(localQ.wait.href, null);
  assert.equal(localQ.links.pr[0].href, 'https://github.com/acme/shop/pull/42');
  assert.equal(localQ.links.url[0].href, null);

  assert.equal(remoteQ.canReply, false);
  assert.match(remoteQ.replyBlockedReason, /閲覧専用/);

  assert.equal(dialogQ.tier, 0);
  assert.equal(dialogQ.canReply, false);
  assert.match(dialogQ.replyBlockedReason, /代理承認/);

  assert.equal(customApproval.tier, 0);
  assert.equal(customApproval.canReply, false);
  assert.match(customApproval.replyBlockedReason, /代理承認/);

  assert.equal(lifted.tier, 1);
  assert.equal(limited.tier, 2);
  assert.equal(otherWait.tier, 3);

  const remoteReply = await rawRequest(rwServer.port, {
    method: 'POST',
    path: '/api/reply',
    headers: client.postHeaders,
    body: JSON.stringify({
      sourceId: 'remote-ssh',
      waitId: 'alice/question-fake01',
      waitKind: 'question',
      address: 't2',
      createdMs: remoteQ.createdMs,
      snapshotVersion: remoteQ.snapshotVersion,
      action: 'answered',
      optionIndex: 0,
      note: 'remote attempt; $(id)',
      idempotencyKey: 'remote-blocked-1',
    }),
  });
  assert.equal(remoteReply.status, 403);

  const wrongSeat = await rawRequest(rwServer.port, {
    method: 'POST',
    path: '/api/reply',
    headers: client.postHeaders,
    body: JSON.stringify({
      sourceId: 'local',
      waitId: 'alice/question-fake01',
      waitKind: 'question',
      address: 't99',
      createdMs: localQ.createdMs,
      snapshotVersion: localQ.snapshotVersion,
      action: 'answered',
      optionIndex: 0,
      note: 'wrong seat',
      idempotencyKey: 'wrong-seat-1',
    }),
  });
  assert.equal(wrongSeat.status, 409);

  const wrongCreatedMs = await rawRequest(rwServer.port, {
    method: 'POST',
    path: '/api/reply',
    headers: client.postHeaders,
    body: JSON.stringify({
      sourceId: 'local',
      waitId: 'alice/question-fake01',
      waitKind: 'question',
      address: 't2',
      createdMs: 9999999999999,
      snapshotVersion: localQ.snapshotVersion,
      action: 'answered',
      optionIndex: 0,
      note: 'replaced session',
      idempotencyKey: 'wrong-created-1',
    }),
  });
  assert.equal(wrongCreatedMs.status, 409);

  const shellCharsNote = '改行あり\n; $(whoami) `id` "quotes"';
  const localReply = await rawRequest(rwServer.port, {
    method: 'POST',
    path: '/api/reply',
    headers: client.postHeaders,
    body: JSON.stringify({
      sourceId: 'local',
      waitId: 'alice/question-fake01',
      waitKind: 'question',
      address: 't2',
      createdMs: localQ.createdMs,
      snapshotVersion: localQ.snapshotVersion,
      action: 'answered',
      optionIndex: 1,
      note: shellCharsNote,
      idempotencyKey: 'local-stdin-1',
    }),
  });
  assert.equal(localReply.status, 200);
  assert.equal(localReply.json.result.state, 'pending');
  assert.equal(localReply.json.result.delivered, false);
  assert.equal(localReply.json.result.recorded, true);
  assert.match(localReply.json.result.title, /届いていない/);

  fs.writeFileSync(replyModeFile, 'elsewhere');
  const elsewhereReply = await rawRequest(rwServer.port, {
    method: 'POST',
    path: '/api/reply',
    headers: client.postHeaders,
    body: JSON.stringify({
      sourceId: 'local',
      waitId: 'alice/review-fake02',
      waitKind: 'review',
      address: 't3',
      createdMs: 1700000002000,
      snapshotVersion: localQ.snapshotVersion,
      action: 'approved',
      note: '',
      idempotencyKey: 'local-elsewhere-1',
    }),
  });
  assert.equal(elsewhereReply.status, 409);
  assert.equal(elsewhereReply.json.result.state, 'elsewhere');

  fs.writeFileSync(failFlag, '1');
  await rwServer.refreshAll();
  const staleBoard = await rawRequest(rwServer.port, { path: '/api/board', headers: client.getHeaders });
  const staleSource = staleBoard.json.sources.find(s => s.id === 'local');
  assert.equal(staleSource.status, 'stale');

  const staleReply = await rawRequest(rwServer.port, {
    method: 'POST',
    path: '/api/reply',
    headers: client.postHeaders,
    body: JSON.stringify({
      sourceId: 'local',
      waitId: 'alice/review-fake02',
      waitKind: 'review',
      address: 't3',
      createdMs: 1700000002000,
      snapshotVersion: staleSource.snapshotVersion,
      action: 'approved',
      note: '',
      idempotencyKey: 'local-stale-1',
    }),
  });
  assert.equal(staleReply.status, 409);

  const calls = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const replyCalls = calls.filter(entry => entry.args[0] === 'reply');
  assert.equal(replyCalls.length, 2);
  assert.deepEqual(replyCalls[0].args, ['reply', '--json']);
  const sentPayload = JSON.parse(replyCalls[0].stdin);
  assert.equal(sentPayload.waitId, 'alice/question-fake01');
  assert.equal(sentPayload.address, 't2');
  assert.equal(sentPayload.createdMs, 1700000001000);
  assert.equal(sentPayload.optionIndex, 1);
  assert.equal(sentPayload.note, shellCharsNote);
});

test('expired sessions are rejected with 401', async t => {
  const instance = await createWebServer({ port: 0, demo: true, pollMs: 0, sessionTtlMs: 25 });
  t.after(() => instance.close());
  const client = await loginClient(instance);
  await new Promise(resolve => setTimeout(resolve, 60));
  const res = await rawRequest(instance.port, { path: '/api/board', headers: client.getHeaders });
  assert.equal(res.status, 401);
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

test('failed and unconfirmed replies return 502 without idempotency caching, and boundary checks reject missing address or oversized combined note', async t => {
  let replyState = 'failed';
  let replyCalls = 0;
  const localSource = defaultSources()[0];
  const sampleBoard = () => ({
    summary: { user: 1, resumable: 0, stopped: 0, others: 0, planned: 0, questions: 1, asking: 0, working: 0, agents: 1, unmanaged: 0, closable: 0 },
    errors: { waits: null, approvals: null, watcher: null },
    limits: [],
    lost: [],
    items: [{
      key: 'i:human:alice/q-bound',
      tier: 0,
      address: 't2',
      name: 'shop-api',
      category: 'human',
      label: '質問',
      text: '境界テスト',
      wait: {
        id: 'alice/q-bound',
        short: 'q-bound',
        owner: null,
        kind: 'question',
        category: 'human',
        tier: 0,
        label: '質問',
        waiting: '回答待ち',
        title: '境界テスト',
        ref: 'question:境界テスト',
        url: '',
        subject: 'TSK-711',
        target: 'session:shop-api',
        instruction: '続ける',
        question: '境界テスト',
        options: ['選択肢A（10文字）'],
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
      title: '境界テスト',
      links: { pr: [], issue: [], project: [], url: [] },
      held: 1,
      since: '2026-12-28T09:00:00.000Z',
    }],
    dependencies: [],
    nodes: [
      { address: 't2', slug: 'shop-api', managed: true, role: 'lead', parent: null, created_ms: 1700000010000, agent: 'claude', title: '境界テスト', status: 'idle', reason: '回答待ち', seat: null, note: null, since: null, links: { pr: [], issue: [], project: [], url: [] }, waits: ['alice/q-bound'], children: [] },
    ],
  });

  const instance = await createWebServer({
    port: 0,
    sources: [localSource],
    allowReplies: true,
    pollMs: 0,
    fetcher: async () => sampleBoard(),
    replier: async () => {
      replyCalls += 1;
      if (replyState === 'failed') {
        return { mode: 'live', command: 'reply', state: 'failed', ok: false, delivered: false, recorded: false, automatic: false, outcome: 'answered', title: '回答を記録できなかった', lines: [] };
      }
      if (replyState === 'unconfirmed') {
        return { mode: 'live', command: 'reply', state: 'unconfirmed', ok: false, delivered: false, recorded: false, automatic: false, outcome: 'answered', title: '回答を記録できたか確認できない', lines: [] };
      }
      return { mode: 'live', command: 'reply', state: 'sent', ok: true, delivered: true, recorded: true, automatic: false, outcome: 'answered', title: '回答を記録し、shop-api（t2）に送った', lines: [] };
    },
  });
  t.after(() => instance.close());
  const client = await loginClient(instance);
  const board = (await rawRequest(instance.port, { path: '/api/board', headers: client.getHeaders })).json;
  const qItem = board.items[0];

  const missingAddr = await rawRequest(instance.port, {
    method: 'POST',
    path: '/api/reply',
    headers: client.postHeaders,
    body: JSON.stringify({
      sourceId: 'local',
      waitId: 'alice/q-bound',
      waitKind: 'question',
      createdMs: qItem.createdMs,
      snapshotVersion: qItem.snapshotVersion,
      action: 'answered',
      optionIndex: 0,
      note: '補足',
      idempotencyKey: 'no-addr',
    }),
  });
  assert.equal(missingAddr.status, 400);

  const missingCreated = await rawRequest(instance.port, {
    method: 'POST',
    path: '/api/reply',
    headers: client.postHeaders,
    body: JSON.stringify({
      sourceId: 'local',
      waitId: 'alice/q-bound',
      waitKind: 'question',
      address: 't2',
      snapshotVersion: qItem.snapshotVersion,
      action: 'answered',
      optionIndex: 0,
      note: '補足',
      idempotencyKey: 'no-created',
    }),
  });
  assert.equal(missingCreated.status, 400);

  const oversized = await rawRequest(instance.port, {
    method: 'POST',
    path: '/api/reply',
    headers: client.postHeaders,
    body: JSON.stringify({
      sourceId: 'local',
      waitId: 'alice/q-bound',
      waitKind: 'question',
      address: 't2',
      createdMs: qItem.createdMs,
      snapshotVersion: qItem.snapshotVersion,
      action: 'answered',
      optionIndex: 0,
      note: 'あ'.repeat(3990),
      idempotencyKey: 'oversized-1',
    }),
  });
  assert.equal(oversized.status, 400);
  assert.equal(replyCalls, 0);

  const failedRes = await rawRequest(instance.port, {
    method: 'POST',
    path: '/api/reply',
    headers: client.postHeaders,
    body: JSON.stringify({
      sourceId: 'local',
      waitId: 'alice/q-bound',
      waitKind: 'question',
      address: 't2',
      createdMs: qItem.createdMs,
      snapshotVersion: qItem.snapshotVersion,
      action: 'answered',
      optionIndex: 0,
      note: '再試行テスト',
      idempotencyKey: 'retry-key-1',
    }),
  });
  assert.equal(failedRes.status, 502);
  assert.equal(failedRes.json.result.state, 'failed');

  replyState = 'unconfirmed';
  const unconfirmedRes = await rawRequest(instance.port, {
    method: 'POST',
    path: '/api/reply',
    headers: client.postHeaders,
    body: JSON.stringify({
      sourceId: 'local',
      waitId: 'alice/q-bound',
      waitKind: 'question',
      address: 't2',
      createdMs: qItem.createdMs,
      snapshotVersion: qItem.snapshotVersion,
      action: 'answered',
      optionIndex: 0,
      note: '再試行テスト',
      idempotencyKey: 'retry-key-1',
    }),
  });
  assert.equal(unconfirmedRes.status, 502);
  assert.equal(unconfirmedRes.json.result.state, 'unconfirmed');

  replyState = 'sent';
  const sentRes = await rawRequest(instance.port, {
    method: 'POST',
    path: '/api/reply',
    headers: client.postHeaders,
    body: JSON.stringify({
      sourceId: 'local',
      waitId: 'alice/q-bound',
      waitKind: 'question',
      address: 't2',
      createdMs: qItem.createdMs,
      snapshotVersion: qItem.snapshotVersion,
      action: 'answered',
      optionIndex: 0,
      note: '再試行テスト',
      idempotencyKey: 'retry-key-1',
    }),
  });
  assert.equal(sentRes.status, 200);
  assert.equal(sentRes.json.result.state, 'sent');
  assert.equal(replyCalls, 3);

  const cachedDup = await rawRequest(instance.port, {
    method: 'POST',
    path: '/api/reply',
    headers: client.postHeaders,
    body: JSON.stringify({
      sourceId: 'local',
      waitId: 'alice/q-bound',
      waitKind: 'question',
      address: 't2',
      createdMs: qItem.createdMs,
      snapshotVersion: qItem.snapshotVersion,
      action: 'answered',
      optionIndex: 0,
      note: '再試行テスト',
      idempotencyKey: 'retry-key-1',
    }),
  });
  assert.equal(cachedDup.status, 200);
  assert.equal(cachedDup.json.duplicate, true);
  assert.equal(replyCalls, 3);
});

test('post-reply refresh waits for in-flight poll and fetches fresh state instead of returning stale poll result', async t => {
  let answered = false;
  let fetchCount = 0;
  let releaseSlowPoll = null;
  const localSource = defaultSources()[0];

  const makeBoard = isAnswered => ({
    summary: { user: isAnswered ? 0 : 1, resumable: isAnswered ? 1 : 0, stopped: 0, others: 0, planned: 0, questions: isAnswered ? 0 : 1, asking: 0, working: 0, agents: 1, unmanaged: 0, closable: 0 },
    errors: { waits: null, approvals: null, watcher: null },
    limits: [],
    lost: [],
    items: [{
      key: isAnswered ? 'i:resumable:alice/q-race' : 'i:human:alice/q-race',
      tier: isAnswered ? 1 : 0,
      address: 't2',
      name: 'shop-api',
      category: isAnswered ? 'resumable' : 'human',
      label: isAnswered ? '再開できる' : '質問',
      text: '競合テスト',
      wait: {
        id: 'alice/q-race',
        short: 'q-race',
        owner: null,
        kind: 'question',
        category: isAnswered ? 'resumable' : 'human',
        tier: isAnswered ? 1 : 0,
        label: isAnswered ? '再開できる' : '質問',
        waiting: '回答待ち',
        title: '競合テスト',
        ref: 'question:競合テスト',
        url: '',
        subject: 'TSK-711',
        target: 'session:shop-api',
        instruction: '続ける',
        question: '競合テスト',
        options: ['はい'],
        outcome: isAnswered ? 'answered' : '',
        note: isAnswered ? 'はい' : '',
        due: null,
        when: '',
        since: '2026-12-28T09:00:00.000Z',
        check: null,
        resume: null,
        reply: isAnswered,
        notice: '',
        stale: false,
      },
      title: '競合テスト',
      links: { pr: [], issue: [], project: [], url: [] },
      held: 1,
      since: '2026-12-28T09:00:00.000Z',
    }],
    dependencies: [],
    nodes: [
      { address: 't2', slug: 'shop-api', managed: true, role: 'lead', parent: null, created_ms: 1700000020000, agent: 'claude', title: '競合テスト', status: 'idle', reason: '回答待ち', seat: null, note: null, since: null, links: { pr: [], issue: [], project: [], url: [] }, waits: ['alice/q-race'], children: [] },
    ],
  });

  const instance = await createWebServer({
    port: 0,
    sources: [localSource],
    allowReplies: true,
    pollMs: 0,
    fetcher: async () => {
      fetchCount += 1;
      if (fetchCount === 2) {
        await new Promise(resolve => { releaseSlowPoll = resolve; });
        return makeBoard(false);
      }
      return makeBoard(answered);
    },
    replier: async () => {
      answered = true;
      return { mode: 'live', command: 'reply', state: 'sent', ok: true, delivered: true, recorded: true, automatic: false, outcome: 'answered', title: '回答を記録し、shop-api（t2）に送った', lines: [] };
    },
  });
  t.after(() => instance.close());
  const client = await loginClient(instance);
  const initialBoard = (await rawRequest(instance.port, { path: '/api/board', headers: client.getHeaders })).json;
  const qItem = initialBoard.items[0];

  const slowPoll = instance.refreshAll();
  await new Promise(resolve => setTimeout(resolve, 20));

  const replyPromise = rawRequest(instance.port, {
    method: 'POST',
    path: '/api/reply',
    headers: client.postHeaders,
    body: JSON.stringify({
      sourceId: 'local',
      waitId: 'alice/q-race',
      waitKind: 'question',
      address: 't2',
      createdMs: qItem.createdMs,
      snapshotVersion: qItem.snapshotVersion,
      action: 'answered',
      optionIndex: 0,
      note: '',
      idempotencyKey: 'race-1',
    }),
  });

  await new Promise(resolve => setTimeout(resolve, 30));
  releaseSlowPoll();
  await slowPoll;
  const replyRes = await replyPromise;

  assert.equal(replyRes.status, 200);
  assert.equal(fetchCount, 3);
  assert.equal(replyRes.json.board.items[0].category, 'resumable');
});

test('reply timeout is separated from ls timeout and returns unconfirmed 502 without auto-retry', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hct-web-timeout-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fakeCli = path.join(dir, 'slow-reply.mjs');
  fs.writeFileSync(fakeCli, `
const args = process.argv.slice(2);
if (args[0] === 'ls' && args[1] === '--json') {
  process.stdout.write(JSON.stringify({
    summary: { user: 1, resumable: 0, stopped: 0, others: 0, planned: 0, questions: 1, asking: 0, working: 0, agents: 1, unmanaged: 0, closable: 0 },
    errors: { waits: null, approvals: null, watcher: null },
    limits: [],
    lost: [],
    items: [{
      key: 'i:human:alice/q-slow',
      tier: 0,
      address: 't2',
      name: 'shop-api',
      category: 'human',
      label: '質問',
      text: '遅延テスト',
      wait: {
        id: 'alice/q-slow',
        short: 'q-slow',
        owner: null,
        kind: 'question',
        category: 'human',
        tier: 0,
        label: '質問',
        waiting: '回答待ち',
        title: '遅延テスト',
        ref: 'question:遅延テスト',
        url: '',
        subject: 'TSK-711',
        target: 'session:shop-api',
        instruction: '続ける',
        question: '遅延テスト',
        options: ['はい'],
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
      title: '遅延テスト',
      links: { pr: [], issue: [], project: [], url: [] },
      held: 1,
      since: '2026-12-28T09:00:00.000Z',
    }],
    dependencies: [],
    nodes: [
      { address: 't2', slug: 'shop-api', managed: true, role: 'lead', parent: null, created_ms: 1700000030000, agent: 'claude', title: '遅延テスト', status: 'idle', reason: '回答待ち', seat: null, note: null, since: null, links: { pr: [], issue: [], project: [], url: [] }, waits: ['alice/q-slow'], children: [] },
    ],
  }));
  process.exit(0);
}
if (args[0] === 'reply' && args[1] === '--json') {
  setTimeout(() => { process.exit(0); }, 2000);
}
`);

  const source = { ...defaultSources([process.execPath, fakeCli])[0], timeoutMs: 5000, replyTimeoutMs: 120 };
  assert.equal(defaultSources()[0].replyTimeoutMs, 60_000);
  const instance = await createWebServer({ port: 0, sources: [source], allowReplies: true, pollMs: 0 });
  t.after(() => instance.close());
  const client = await loginClient(instance);
  const board = (await rawRequest(instance.port, { path: '/api/board', headers: client.getHeaders })).json;
  const qItem = board.items[0];

  const res = await rawRequest(instance.port, {
    method: 'POST',
    path: '/api/reply',
    headers: client.postHeaders,
    body: JSON.stringify({
      sourceId: 'local',
      waitId: 'alice/q-slow',
      waitKind: 'question',
      address: 't2',
      createdMs: qItem.createdMs,
      snapshotVersion: qItem.snapshotVersion,
      action: 'answered',
      optionIndex: 0,
      note: '',
      idempotencyKey: 'timeout-1',
    }),
  });
  assert.equal(res.status, 502);
  assert.equal(res.json.result.state, 'unconfirmed');
  assert.match(res.json.result.title, /時間切れ/);
});

test('unknown created_ms, truncated long review text, and reply feedback guidance are enforced safely', async t => {
  const localSource = defaultSources()[0];
  const mediumReview = `review:${'確認条件'.repeat(300)}`;
  const hugeReview = `review:${'長文条件'.repeat(1200)}`;
  const instance = await createWebServer({
    port: 0,
    sources: [localSource],
    allowReplies: true,
    pollMs: 0,
    fetcher: async () => ({
      summary: { user: 2, resumable: 0, stopped: 0, others: 1, planned: 0, questions: 3, asking: 1, working: 1, agents: 3, unmanaged: 0, closable: 0 },
      errors: { waits: null, approvals: null, watcher: null },
      limits: [],
      lost: [],
      items: [
        {
          key: 'i:human:alice/rev-medium',
          tier: 0,
          address: 't2',
          name: 'shop-api',
          category: 'human',
          label: '確認',
          text: '中長文確認',
          wait: { id: 'alice/rev-medium', short: 'rev-medium', owner: null, kind: 'review', category: 'human', tier: 0, label: '確認', waiting: '確認待ち', title: '中長文確認', ref: mediumReview, url: '', subject: '', target: 'session:shop-api', instruction: '続ける', question: '', options: [], outcome: '', note: '', due: null, when: '', since: '2026-12-28T09:00:00.000Z', check: null, resume: null, reply: false, notice: '', stale: false },
          title: '中長文確認',
          links: { pr: [], issue: [], project: [], url: [] },
          held: 1,
          since: '2026-12-28T09:00:00.000Z',
        },
        {
          key: 'i:human:alice/rev-huge',
          tier: 0,
          address: 't2',
          name: 'shop-api',
          category: 'human',
          label: '確認',
          text: '超長文確認',
          wait: { id: 'alice/rev-huge', short: 'rev-huge', owner: null, kind: 'review', category: 'human', tier: 0, label: '確認', waiting: '確認待ち', title: '超長文確認', ref: hugeReview, url: '', subject: '', target: 'session:shop-api', instruction: '続ける', question: '', options: [], outcome: '', note: '', due: null, when: '', since: '2026-12-28T09:01:00.000Z', check: null, resume: null, reply: false, notice: '', stale: false },
          title: '超長文確認',
          links: { pr: [], issue: [], project: [], url: [] },
          held: 1,
          since: '2026-12-28T09:01:00.000Z',
        },
        {
          key: 'i:human:alice/q-no-created',
          tier: 3,
          address: 't3',
          name: 'working-seat',
          category: 'human',
          label: '質問',
          text: '作業中の質問',
          wait: { id: 'alice/q-no-created', short: 'q-no-created', owner: null, kind: 'question', category: 'human', tier: 3, label: '質問', waiting: '回答待ち', title: '作業中の質問', ref: 'question:作業中', url: '', subject: '', target: 'session:working-seat', instruction: '続ける', question: '作業中の質問', options: ['はい'], outcome: '', note: '', due: null, when: '', since: '2026-12-28T09:02:00.000Z', check: null, resume: null, reply: false, notice: '', stale: false },
          title: '作業中の質問',
          links: { pr: [], issue: [], project: [], url: [] },
          held: 0,
          since: '2026-12-28T09:02:00.000Z',
        },
      ],
      dependencies: [],
      nodes: [
        { address: 't2', slug: 'shop-api', managed: true, role: 'lead', parent: null, created_ms: 1700000040000, agent: 'claude', title: '確認', status: 'idle', reason: '確認待ち', seat: null, note: null, since: null, links: { pr: [], issue: [], project: [], url: [] }, waits: ['alice/rev-medium', 'alice/rev-huge'], children: [] },
        { address: 't3', slug: 'working-seat', managed: true, role: 'lead', parent: null, created_ms: null, agent: 'codex', title: '作業中', status: 'working', reason: '稼働', seat: null, note: null, since: null, links: { pr: [], issue: [], project: [], url: [] }, waits: ['alice/q-no-created'], children: [] },
      ],
    }),
  });
  t.after(() => instance.close());
  const client = await loginClient(instance);
  const board = (await rawRequest(instance.port, { path: '/api/board', headers: client.getHeaders })).json;

  const med = board.items.find(i => i.wait?.id === 'alice/rev-medium');
  const huge = board.items.find(i => i.wait?.id === 'alice/rev-huge');
  const noCreated = board.items.find(i => i.wait?.id === 'alice/q-no-created');

  assert.equal(med.wait.ref, mediumReview);
  assert.equal(med.wait.refTruncated, false);
  assert.equal(med.canReply, true);

  assert.equal(huge.wait.refTruncated, true);
  assert.equal(huge.canReply, false);
  assert.match(huge.replyBlockedReason, /全文/);

  assert.equal(noCreated.tier, 3);
  assert.equal(noCreated.wait.category, 'human');
  assert.equal(noCreated.canReply, false);
  assert.match(noCreated.replyBlockedReason, /created_ms/);

  const hugeAttempt = await rawRequest(instance.port, {
    method: 'POST',
    path: '/api/reply',
    headers: client.postHeaders,
    body: JSON.stringify({
      sourceId: 'local',
      waitId: 'alice/rev-huge',
      waitKind: 'review',
      address: 't2',
      createdMs: 1700000040000,
      snapshotVersion: huge.snapshotVersion,
      action: 'approved',
      note: '',
      idempotencyKey: 'huge-1',
    }),
  });
  assert.equal(hugeAttempt.status, 409);

  const noCreatedAttempt = await rawRequest(instance.port, {
    method: 'POST',
    path: '/api/reply',
    headers: client.postHeaders,
    body: JSON.stringify({
      sourceId: 'local',
      waitId: 'alice/q-no-created',
      waitKind: 'question',
      address: 't3',
      createdMs: null,
      snapshotVersion: noCreated.snapshotVersion,
      action: 'answered',
      optionIndex: 0,
      note: '',
      idempotencyKey: 'no-created-node-1',
    }),
  });
  assert.equal(noCreatedAttempt.status, 409);

  const pendingManual = formatReplyFeedback({
    state: 'pending',
    automatic: false,
    title: '回答は記録したが、セッションには届いていない',
    lines: [['理由', '作業中'], ['次にすること', 'この待ちの詳細から「回答をもう一度送る」を選ぶ']],
  });
  assert.equal(pendingManual.tone, 'warn');
  assert.match(pendingManual.message, /hct view/);
  assert.doesNotMatch(pendingManual.message, /^.*この待ちの詳細から「回答をもう一度送る」を選ぶ$/);

  const unknownRes = formatReplyFeedback({
    state: 'unknown',
    automatic: false,
    title: '回答は記録した。回答が届いたか確認できない',
    lines: [['次にすること', '確認する']],
  });
  assert.equal(unknownRes.tone, 'warn');
  assert.match(unknownRes.message, /再送せず/);

  const pendingAuto = formatReplyFeedback({
    state: 'pending',
    automatic: true,
    title: '回答を記録した',
    lines: [['届くとき', '待機中になると自動で届く']],
  });
  assert.equal(pendingAuto.ok, true);
  assert.match(pendingAuto.message, /自動で届く/);

  const pendingUnpinned = formatReplyFeedback({
    state: 'pending',
    ok: true,
    automatic: false,
    title: '回答を記録した',
    lines: [
      ['結果', '宛先のセッションを特定できないため、どのセッションにも送っていない'],
      ['次にすること', '必要なら、続きを任せるセッションの行を開き、「メッセージを送る」で伝える'],
    ],
  });
  assert.equal(pendingUnpinned.ok, true);
  assert.equal(pendingUnpinned.tone, 'warn');
  assert.match(pendingUnpinned.message, /メッセージを送る/);
  assert.doesNotMatch(pendingUnpinned.message, /回答をもう一度送る/);
  assert.match(pendingManual.message, /。\n/);
});

test('SIGTERM-ignoring source times out cleanly via SIGKILL without blocking healthy sources at startup', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hct-web-sigterm-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stubbornCli = path.join(dir, 'stubborn.mjs');
  const healthyCli = path.join(dir, 'healthy.mjs');
  fs.writeFileSync(stubbornCli, `
process.on('SIGTERM', () => {});
setInterval(() => {}, 1000);
`);
  fs.writeFileSync(healthyCli, `
process.stdout.write(JSON.stringify({
  summary: { user: 0, resumable: 0, stopped: 0, others: 0, planned: 0, questions: 0, asking: 0, working: 1, agents: 1, unmanaged: 0, closable: 0 },
  errors: { waits: null, approvals: null, watcher: null },
  limits: [],
  lost: [],
  items: [],
  dependencies: [],
  nodes: [],
}));
`);

  const startedAt = Date.now();
  const instance = await createWebServer({
    port: 0,
    sources: [
      { id: 'healthy-a', label: '正常環境', kind: 'command', argv: [process.execPath, healthyCli], allowReplies: false, timeoutMs: 2000, replyTimeoutMs: 5000 },
      { id: 'stubborn-b', label: '応答なし環境', kind: 'command', argv: [process.execPath, stubbornCli], allowReplies: false, timeoutMs: 150, replyTimeoutMs: 5000 },
    ],
    pollMs: 0,
  });
  t.after(() => instance.close());
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 4000, `expected startup within 4s, took ${elapsed}ms`);

  const client = await loginClient(instance);
  const boardRes = await rawRequest(instance.port, { path: '/api/board', headers: client.getHeaders });
  assert.equal(boardRes.status, 200);
  const healthy = boardRes.json.sources.find(s => s.id === 'healthy-a');
  const stubborn = boardRes.json.sources.find(s => s.id === 'stubborn-b');
  assert.equal(healthy.status, 'ok');
  assert.equal(stubborn.status, 'error');
  assert.match(stubborn.error, /時間切れ/);
});

test('frontend board sync clears stale pendingBoard on failed/unconfirmed/elsewhere replies, discards delayed out-of-order fetches, and keeps drafts', () => {
  const sync = createBoardSyncState();
  const boardV1 = { generatedAt: '2026-12-28T09:00:00Z', items: [{ key: 'w1', category: 'human' }] };
  const boardV2 = { generatedAt: '2026-12-28T09:00:15Z', items: [{ key: 'w1', category: 'human' }] };
  const boardV3 = { generatedAt: '2026-12-28T09:00:20Z', items: [{ key: 'w1', category: 'resumable' }] };
  const boardV4 = { generatedAt: '2026-12-28T09:00:35Z', items: [{ key: 'w1', category: 'resumable' }] };

  const seq1 = beginBoardFetch(sync);
  assert.deepEqual(applyFetchedBoard(sync, seq1, boardV1, { defer: false }), { applied: true, deferred: false, stale: false });
  assert.equal(sync.board, boardV1);

  const seq2 = beginBoardFetch(sync);
  assert.deepEqual(applyFetchedBoard(sync, seq2, boardV2, { defer: true }), { applied: false, deferred: true, stale: false });
  assert.equal(sync.pendingBoard, boardV2);

  const seqDelayedBeforeReply = beginBoardFetch(sync);

  applyReplyBoard(sync, boardV3);
  assert.equal(sync.board, boardV3);
  assert.equal(sync.pendingBoard, null);
  assert.equal(flushPendingBoard(sync), false);

  assert.deepEqual(applyFetchedBoard(sync, seqDelayedBeforeReply, boardV2, { defer: false }), { applied: false, deferred: false, stale: true });
  assert.equal(sync.board, boardV3);
  assert.equal(sync.pendingBoard, null);

  assert.deepEqual(applyFetchedBoard(sync, seqDelayedBeforeReply, boardV2, { defer: true }), { applied: false, deferred: false, stale: true });
  assert.equal(sync.pendingBoard, null);

  const seqOldPoll = beginBoardFetch(sync);
  const seqManualRefresh = beginBoardFetch(sync);
  assert.deepEqual(applyFetchedBoard(sync, seqManualRefresh, boardV4, { defer: false }), { applied: true, deferred: false, stale: false });
  assert.equal(sync.board, boardV4);
  assert.deepEqual(applyFetchedBoard(sync, seqOldPoll, boardV3, { defer: false }), { applied: false, deferred: false, stale: true });
  assert.equal(sync.board, boardV4);

  assert.equal(shouldKeepDraft(false, 'failed'), true);
  assert.equal(shouldKeepDraft(false, 'unconfirmed'), true);
  assert.equal(shouldKeepDraft(false, 'elsewhere'), true);
  assert.equal(shouldKeepDraft(false, undefined), true);
  assert.equal(shouldKeepDraft(true, 'failed'), true);
  assert.equal(shouldKeepDraft(true, 'unconfirmed'), true);
  assert.equal(shouldKeepDraft(true, 'elsewhere'), true);
  assert.equal(shouldKeepDraft(true, 'sent'), false);
  assert.equal(shouldKeepDraft(true, 'pending'), false);
  assert.equal(shouldKeepDraft(true, 'unknown'), false);

  const gen1 = advanceAuthGen(sync);
  assert.equal(isCurrentAuthGen(sync, gen1), true);
  const gen2 = advanceAuthGen(sync);
  assert.equal(isCurrentAuthGen(sync, gen1), false);
  assert.equal(isCurrentAuthGen(sync, gen2), true);
});

test('sanitizeBoard and /api/board strip secret-bearing link and wait URLs while preserving trusted and non-allowed domain URLs', async t => {
  const userinfoUrl = Object.assign(new URL('https://example.slack.com/archives/C0123ABC'), { username: 'alice', password: 'dummy-password' }).href;
  const tokenParamUrl = 'https://github.com/acme/shop/pull/42?token=dummy_secret_param_1';
  const encodedParamUrl = 'https://github.com/acme/shop/pull/42?%74oken=dummy_secret_encoded_2';
  const fragmentSecretUrl = 'https://linear.app/acme/issue/TSK-711#access_token=dummy_secret_frag_3';
  const nonAllowedSecretUrl = 'https://docs.example.com/spec?client_secret=dummy_secret_ext_4';
  const malformedEscapeSecretUrl = 'https://docs.example.com/spec?%E0%A4%A&api_key=dummy_secret_esc_5';
  const bearerTokenUrl = `https://docs.example.com/cb?x=${'ghp_'}${'a'.repeat(24)}`;
  const jwtUrl = `https://docs.example.com/cb?v=${['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJhbGljZSJ9', 'dummySignature12345'].join('.')}`;
  const longSecretUrl = `https://docs.example.com/${'a'.repeat(2200)}?client_secret=dummy_secret_long_6`;
  const safeTrustedPr = 'https://github.com/acme/shop/pull/42?w=1';
  const safeTrustedIssue = 'https://linear.app/acme/issue/TSK-711';
  const safeNonAllowedUrl = 'https://docs.example.com/public-spec?page=2#overview';
  const safeWaitTrustedUrl = 'https://github.com/acme/shop/issues/99';
  const safeWaitNonAllowedUrl = 'https://docs.example.com/review-notes?section=3';

  const rawBoard = {
    summary: { user: 3, resumable: 0, stopped: 0, others: 0, planned: 0, questions: 3, asking: 0, working: 0, agents: 1, unmanaged: 0, closable: 0 },
    errors: { waits: null, approvals: null, watcher: null },
    limits: [],
    lost: [],
    items: [
      {
        key: 'i:human:alice/q-secret-wait',
        tier: 0,
        address: 't1',
        name: 'shop-api',
        category: 'human',
        label: '質問',
        text: '仕様確認',
        wait: {
          id: 'alice/q-secret-wait',
          short: 'q-secret-wait',
          owner: null,
          kind: 'question',
          category: 'human',
          tier: 0,
          label: '質問',
          waiting: '回答待ち',
          title: '仕様確認',
          ref: 'question:仕様確認',
          url: nonAllowedSecretUrl,
          subject: 'work:shop-api',
          target: 'session:shop-api',
          instruction: '続ける',
          question: '仕様確認',
          options: ['はい'],
          outcome: '',
          note: '',
          due: null,
          when: '',
          since: '2026-12-28T09:00:00.000Z',
          reply: false,
          notice: '',
          stale: false,
        },
        title: '仕様確認',
        links: {
          pr: [
            { ref: 'acme/shop#42', url: safeTrustedPr, source: 'manual' },
            { ref: 'acme/shop#42', url: tokenParamUrl, source: 'manual' },
          ],
          issue: [
            { ref: 'TSK-711', url: safeTrustedIssue, source: 'manual' },
            { ref: 'TSK-711', url: fragmentSecretUrl, source: 'manual' },
          ],
          project: [
            { ref: 'Rotate API keys and tokens', url: null, source: 'manual' },
          ],
          url: [
            { ref: safeNonAllowedUrl, url: safeNonAllowedUrl, source: 'manual' },
            { ref: tokenParamUrl, url: tokenParamUrl, source: 'manual' },
            { ref: '', url: userinfoUrl, source: 'manual' },
            { ref: encodedParamUrl, url: encodedParamUrl, source: 'manual' },
            { ref: malformedEscapeSecretUrl, url: malformedEscapeSecretUrl, source: 'manual' },
            { ref: bearerTokenUrl, url: bearerTokenUrl, source: 'manual' },
            { ref: jwtUrl, url: jwtUrl, source: 'manual' },
            { ref: '', url: longSecretUrl, source: 'manual' },
            { ref: 'docs.example.com/legacy?client_secret=dummy_secret_ref_7', url: '', source: 'manual' },
          ],
        },
        held: 0,
        since: '2026-12-28T09:00:00.000Z',
      },
      {
        key: 'i:human:alice/q-trusted-wait',
        tier: 0,
        address: 't1',
        name: 'shop-api',
        category: 'human',
        label: '質問',
        text: 'PR 確認',
        wait: {
          id: 'alice/q-trusted-wait',
          short: 'q-trusted-wait',
          owner: null,
          kind: 'question',
          category: 'human',
          tier: 0,
          label: '質問',
          waiting: '回答待ち',
          title: 'PR 確認',
          ref: 'question:PR 確認',
          url: safeWaitTrustedUrl,
          subject: 'work:shop-api',
          target: 'session:shop-api',
          instruction: '続ける',
          question: 'PR 確認',
          options: ['はい'],
          outcome: '',
          note: '',
          due: null,
          when: '',
          since: '2026-12-28T09:01:00.000Z',
          reply: false,
          notice: '',
          stale: false,
        },
        title: 'PR 確認',
        links: { pr: [], issue: [], project: [], url: [] },
        held: 0,
        since: '2026-12-28T09:01:00.000Z',
      },
      {
        key: 'i:human:alice/q-nonallowed-wait',
        tier: 0,
        address: 't1',
        name: 'shop-api',
        category: 'human',
        label: '質問',
        text: '外部資料確認',
        wait: {
          id: 'alice/q-nonallowed-wait',
          short: 'q-nonallowed-wait',
          owner: null,
          kind: 'question',
          category: 'human',
          tier: 0,
          label: '質問',
          waiting: '回答待ち',
          title: '外部資料確認',
          ref: 'question:外部資料確認',
          url: safeWaitNonAllowedUrl,
          subject: 'work:shop-api',
          target: 'session:shop-api',
          instruction: '続ける',
          question: '外部資料確認',
          options: ['はい'],
          outcome: '',
          note: '',
          due: null,
          when: '',
          since: '2026-12-28T09:02:00.000Z',
          reply: false,
          notice: '',
          stale: false,
        },
        title: '外部資料確認',
        links: { pr: [], issue: [], project: [], url: [] },
        held: 0,
        since: '2026-12-28T09:02:00.000Z',
      },
      {
        key: 'i:human:alice/q-secret-urltext',
        tier: 0,
        address: 't1',
        name: 'shop-api',
        category: 'human',
        label: '質問',
        text: '旧 urlText 確認',
        wait: {
          id: 'alice/q-secret-urltext',
          short: 'q-secret-urltext',
          owner: null,
          kind: 'question',
          category: 'human',
          tier: 0,
          label: '質問',
          waiting: '回答待ち',
          title: '旧 urlText 確認',
          ref: 'question:旧 urlText 確認',
          href: safeWaitTrustedUrl,
          urlText: 'https://github.com/acme/shop/issues/99?token=dummy_secret_urltext_8',
          subject: 'work:shop-api',
          target: 'session:shop-api',
          instruction: '続ける',
          question: '旧 urlText 確認',
          options: ['はい'],
          outcome: '',
          note: '',
          due: null,
          when: '',
          since: '2026-12-28T09:03:00.000Z',
          reply: false,
          notice: '',
          stale: false,
        },
        title: '旧 urlText 確認',
        links: { pr: [], issue: [], project: [], url: [] },
        held: 0,
        since: '2026-12-28T09:03:00.000Z',
      },
    ],
    dependencies: [],
    nodes: [
      {
        address: 't1',
        slug: 'shop-api',
        managed: true,
        role: 'lead',
        parent: null,
        created_ms: 1700000050000,
        agent: 'claude',
        title: '仕様確認',
        status: 'idle',
        reason: '回答待ち',
        seat: null,
        note: null,
        since: null,
        links: {
          pr: [{ ref: 'acme/shop#42', url: safeTrustedPr, source: 'manual' }],
          issue: [{ ref: 'TSK-711', url: safeTrustedIssue, source: 'manual' }],
          project: [{ ref: 'Rotate API keys and tokens', url: null, source: 'manual' }],
          url: [
            { ref: safeNonAllowedUrl, url: safeNonAllowedUrl, source: 'manual' },
            { ref: tokenParamUrl, url: tokenParamUrl, source: 'manual' },
            { ref: '', url: userinfoUrl, source: 'manual' },
          ],
        },
        waits: ['alice/q-secret-wait', 'alice/q-trusted-wait', 'alice/q-nonallowed-wait', 'alice/q-secret-urltext'],
        children: [],
      },
    ],
  };

  const sanitized = sanitizeBoard(rawBoard);
  const sanitizedText = JSON.stringify(sanitized);
  for (const leaked of [
    'dummy-password',
    'dummy_secret_param_1',
    'dummy_secret_encoded_2',
    'dummy_secret_frag_3',
    'dummy_secret_ext_4',
    'dummy_secret_esc_5',
    'dummy_secret_long_6',
    'dummy_secret_ref_7',
    'dummy_secret_urltext_8',
    `${'ghp_'}${'a'.repeat(24)}`,
    'dummySignature12345',
  ]) {
    assert.equal(sanitizedText.includes(leaked), false, `expected secret stripped: ${leaked}`);
  }

  const instance = await createWebServer({
    port: 0,
    sources: [{ id: 'remote-legacy', label: '旧版遠隔環境', kind: 'command', argv: ['true'], allowReplies: false, timeoutMs: 2000, replyTimeoutMs: 5000 }],
    pollMs: 0,
    fetcher: async () => rawBoard,
  });
  t.after(() => instance.close());

  const client = await loginClient(instance);
  const boardRes = await rawRequest(instance.port, { path: '/api/board', headers: client.getHeaders });
  assert.equal(boardRes.status, 200);
  for (const leaked of [
    'dummy-password',
    'dummy_secret_param_1',
    'dummy_secret_encoded_2',
    'dummy_secret_frag_3',
    'dummy_secret_ext_4',
    'dummy_secret_esc_5',
    'dummy_secret_long_6',
    'dummy_secret_ref_7',
    'dummy_secret_urltext_8',
    `${'ghp_'}${'a'.repeat(24)}`,
    'dummySignature12345',
  ]) {
    assert.equal(boardRes.text.includes(leaked), false, `/api/board leaked secret: ${leaked}`);
  }

  const secretItem = boardRes.json.items.find(i => i.wait?.id === 'alice/q-secret-wait');
  assert.equal(secretItem.wait.href, null);
  assert.equal(secretItem.wait.urlText, '');
  assert.deepEqual(secretItem.links.pr, [{ ref: 'acme/shop#42', href: safeTrustedPr, source: 'manual' }]);
  assert.deepEqual(secretItem.links.issue, [{ ref: 'TSK-711', href: safeTrustedIssue, source: 'manual' }]);
  assert.deepEqual(secretItem.links.project, [{ ref: 'Rotate API keys and tokens', href: null, source: 'manual' }]);
  assert.deepEqual(secretItem.links.url, [{ ref: safeNonAllowedUrl, href: null, source: 'manual' }]);
  assert.deepEqual(secretItem.node.links.url, [{ ref: safeNonAllowedUrl, href: null, source: 'manual' }]);

  const trustedWaitItem = boardRes.json.items.find(i => i.wait?.id === 'alice/q-trusted-wait');
  assert.equal(trustedWaitItem.wait.href, safeWaitTrustedUrl);
  assert.equal(trustedWaitItem.wait.urlText, safeWaitTrustedUrl);

  const nonAllowedWaitItem = boardRes.json.items.find(i => i.wait?.id === 'alice/q-nonallowed-wait');
  assert.equal(nonAllowedWaitItem.wait.href, null);
  assert.equal(nonAllowedWaitItem.wait.urlText, safeWaitNonAllowedUrl);

  const secretUrlTextItem = boardRes.json.items.find(i => i.wait?.id === 'alice/q-secret-urltext');
  assert.equal(secretUrlTextItem.wait.href, null);
  assert.equal(secretUrlTextItem.wait.urlText, '');
});

test('review waits built from secret-bearing URLs redact ref/title/dependencies and block web approval while preserving safe URL reviews', async t => {
  const secretReviewUrl = 'https://docs.example.com/spec?client_secret=dummy_review_secret_1';
  const titledSecretReviewUrl = 'https://linear.app/acme/issue/TSK-711?token=dummy_review_secret_2';
  const attachedSecretUrl = 'https://docs.example.com/notes?api_key=dummy_review_secret_3';
  const userinfoReviewUrl = Object.assign(new URL('https://docs.example.com/private'), { username: 'alice', password: 'dummy_review_secret_4' }).href;
  const safeNonAllowedReviewUrl = 'https://docs.example.com/public-spec?page=2';
  const now = Date.parse('2026-12-28T09:00:00.000Z');

  const waits = [
    buildWait({
      kind: 'review',
      reference: secretReviewUrl,
      instruction: '承認後に進める',
      slug: 'shop-api',
      terminal: 't1',
      now: new Date(now),
    }),
    buildWait({
      kind: 'review',
      reference: titledSecretReviewUrl,
      title: '仕様書レビュー',
      instruction: '承認後に進める',
      slug: 'shop-api',
      terminal: 't1',
      now: new Date(now + 1000),
    }),
    buildWait({
      kind: 'review',
      reference: '設計メモ確認',
      url: attachedSecretUrl,
      instruction: '承認後に進める',
      slug: 'shop-api',
      terminal: 't1',
      now: new Date(now + 2000),
    }),
    buildWait({
      kind: 'review',
      reference: userinfoReviewUrl,
      instruction: '承認後に進める',
      slug: 'shop-api',
      terminal: 't1',
      now: new Date(now + 3000),
    }),
    buildWait({
      kind: 'review',
      reference: safeNonAllowedReviewUrl,
      instruction: '承認後に進める',
      slug: 'shop-api',
      terminal: 't1',
      now: new Date(now + 4000),
    }),
  ];

  const built = buildBoard({
    terminals: [{
      address: 't1',
      slug: 'shop-api',
      managed: true,
      role: 'lead',
      parent: null,
      created_ms: 1700000060000,
      agent: 'claude',
      status: 'idle',
      labels: { 'tree.slug': 'shop-api', 'tree.role': 'lead' },
    }],
    waits,
    approvals: [],
    me: waits[0].owner,
    now: now + 5000,
  });

  const rawJson = {
    summary: built.summary,
    errors: { waits: null, approvals: null, watcher: null },
    limits: [],
    lost: [],
    items: built.items.map(({ key, tier, node, name, category, label, text, wait, held, since }) => ({
      key,
      tier,
      address: node?.address ?? null,
      name,
      category,
      label,
      text,
      wait: wait ? serializeWait(wait) : null,
      title: node?.plainTitle ?? null,
      links: node ? serializeLinks(node) : null,
      held,
      since: since ? new Date(since).toISOString() : null,
    })),
    dependencies: serializeDependencies(built.dependencies),
    nodes: built.roots.map(serializeNode),
  };

  let replyCalls = 0;
  const instance = await createWebServer({
    port: 0,
    allowReplies: true,
    pollMs: 0,
    fetcher: async () => rawJson,
    replier: async () => {
      replyCalls += 1;
      return { state: 'sent', ok: true, delivered: true, recorded: true, automatic: false, outcome: 'approved', title: '承認した', lines: [] };
    },
  });
  t.after(() => instance.close());

  const client = await loginClient(instance);
  const boardRes = await rawRequest(instance.port, { path: '/api/board', headers: client.getHeaders });
  assert.equal(boardRes.status, 200);

  for (const secret of [
    'dummy_review_secret_1',
    'dummy_review_secret_2',
    'dummy_review_secret_3',
    'dummy_review_secret_4',
  ]) {
    assert.equal(boardRes.text.includes(secret), false, `/api/board leaked review secret: ${secret}`);
  }

  const byId = id => boardRes.json.items.find(item => item.wait?.id === id);
  const untitledSecret = byId(waits[0].wait_id);
  const titledSecret = byId(waits[1].wait_id);
  const attachedSecret = byId(waits[2].wait_id);
  const userinfoSecret = byId(waits[3].wait_id);
  const safeReview = byId(waits[4].wait_id);

  assert.equal(untitledSecret.wait.targetRedacted, true);
  assert.equal(untitledSecret.wait.ref, '');
  assert.equal(untitledSecret.wait.href, null);
  assert.equal(untitledSecret.wait.urlText, '');
  assert.equal(untitledSecret.canReply, false);
  assert.match(untitledSecret.replyBlockedReason, /秘密情報/);

  assert.equal(titledSecret.wait.title, '仕様書レビュー');
  assert.equal(titledSecret.wait.targetRedacted, true);
  assert.equal(titledSecret.wait.ref, '');
  assert.equal(titledSecret.wait.href, null);
  assert.equal(titledSecret.wait.urlText, '');
  assert.equal(titledSecret.canReply, false);

  assert.equal(attachedSecret.wait.targetRedacted, true);
  assert.equal(attachedSecret.wait.href, null);
  assert.equal(attachedSecret.wait.urlText, '');
  assert.equal(attachedSecret.canReply, false);

  assert.equal(userinfoSecret.wait.targetRedacted, true);
  assert.equal(userinfoSecret.wait.ref, '');
  assert.equal(userinfoSecret.canReply, false);

  for (const [index, blockedItem] of [untitledSecret, titledSecret, attachedSecret, userinfoSecret].entries()) {
    const attempt = await rawRequest(instance.port, {
      method: 'POST',
      path: '/api/reply',
      headers: client.postHeaders,
      body: JSON.stringify({
        sourceId: 'local',
        waitId: blockedItem.wait.id,
        waitKind: 'review',
        address: blockedItem.address,
        createdMs: blockedItem.createdMs,
        snapshotVersion: blockedItem.snapshotVersion,
        action: 'approved',
        note: '',
        idempotencyKey: `redacted-review-${index}`,
      }),
    });
    assert.equal(attempt.status, 409);
    assert.match(attempt.json.error, /対象不明な承認/);
  }
  assert.equal(replyCalls, 0);

  assert.equal(safeReview.wait.targetRedacted, false);
  assert.equal(safeReview.wait.href, null);
  assert.equal(safeReview.wait.urlText, safeNonAllowedReviewUrl);
  assert.equal(safeReview.wait.title, safeNonAllowedReviewUrl);
  assert.equal(safeReview.canReply, true);

  const safeApprove = await rawRequest(instance.port, {
    method: 'POST',
    path: '/api/reply',
    headers: client.postHeaders,
    body: JSON.stringify({
      sourceId: 'local',
      waitId: safeReview.wait.id,
      waitKind: 'review',
      address: safeReview.address,
      createdMs: safeReview.createdMs,
      snapshotVersion: safeReview.snapshotVersion,
      action: 'approved',
      note: '',
      idempotencyKey: 'safe-review-1',
    }),
  });
  assert.equal(safeApprove.status, 200);
  assert.equal(replyCalls, 1);
});

test('normal prose questions, reviews, titles, and dependencies with = are not redacted or blocked while embedded secret URLs remain blocked', async t => {
  const proseQuestion = 'auth の設定で SameSite=Strict にしますか？';
  const proseNodeTitle = 'Fix auth cookie SameSite=Strict';
  const proseReview = 'session timeout=12h の仕様確認';
  const proseProject = 'API key ローテーション (limit=100)';
  const safeEmbeddedReview = '確認: https://docs.example.com/public-spec?page=2 を確認してください';
  const secretEmbeddedReview = '確認: https://docs.example.com/spec?client_secret=dummy_prose_secret_1 を確認してください';
  const secretUserinfoEmbedded = `確認（${Object.assign(new URL('https://docs.example.com/private'), { username: 'alice', password: 'dummy_prose_secret_2' }).href}）`;
  const now = Date.parse('2026-12-28T09:10:00.000Z');

  const waits = [
    buildWait({
      kind: 'question',
      reference: proseQuestion,
      options: ['SameSite=Strict', 'SameSite=Lax'],
      instruction: '回答を反映する',
      slug: 'shop-api',
      terminal: 't1',
      destination: { core: 'c1', terminal: 't1', created_ms: 1700000070000 },
      now: new Date(now),
    }),
    buildWait({
      kind: 'review',
      reference: proseReview,
      title: proseProject,
      instruction: '承認後に進める',
      slug: 'shop-api',
      terminal: 't1',
      now: new Date(now + 1000),
    }),
    buildWait({
      kind: 'review',
      reference: safeEmbeddedReview,
      instruction: '承認後に進める',
      slug: 'shop-api',
      terminal: 't1',
      now: new Date(now + 2000),
    }),
    buildWait({
      kind: 'review',
      reference: secretEmbeddedReview,
      instruction: '承認後に進める',
      slug: 'shop-api',
      terminal: 't1',
      now: new Date(now + 3000),
    }),
    buildWait({
      kind: 'review',
      reference: secretUserinfoEmbedded,
      instruction: '承認後に進める',
      slug: 'shop-api',
      terminal: 't1',
      now: new Date(now + 4000),
    }),
  ];

  const built = buildBoard({
    terminals: [{
      address: 't1',
      slug: 'shop-api',
      managed: true,
      role: 'lead',
      parent: null,
      created_ms: 1700000070000,
      agent: 'claude',
      status: 'idle',
      labels: {
        'tree.slug': 'shop-api',
        'tree.role': 'lead',
        'tree.title': proseNodeTitle,
      },
    }],
    waits,
    approvals: [],
    me: waits[0].owner,
    now: now + 5000,
  });

  const rawJson = {
    summary: built.summary,
    errors: { waits: null, approvals: null, watcher: null },
    limits: [],
    lost: [],
    items: built.items.map(({ key, tier, node, name, category, label, text, wait, held, since }) => ({
      key,
      tier,
      address: node?.address ?? null,
      name,
      category,
      label,
      text,
      wait: wait ? serializeWait(wait) : null,
      title: node?.plainTitle ?? proseNodeTitle,
      links: { ...(node ? serializeLinks(node) : { pr: [], issue: [], project: [], url: [] }), project: [{ ref: proseProject, url: null, source: 'manual' }] },
      held,
      since: since ? new Date(since).toISOString() : null,
    })),
    dependencies: serializeDependencies(built.dependencies),
    nodes: built.roots.map(root => ({ ...serializeNode(root), title: proseNodeTitle })),
  };

  const replied = [];
  const instance = await createWebServer({
    port: 0,
    allowReplies: true,
    pollMs: 0,
    fetcher: async () => rawJson,
    replier: async (_source, payload) => {
      replied.push(payload.waitId);
      return { state: 'sent', ok: true, delivered: true, recorded: true, automatic: false, outcome: payload.action, title: '処理した', lines: [] };
    },
  });
  t.after(() => instance.close());

  const client = await loginClient(instance);
  const boardRes = await rawRequest(instance.port, { path: '/api/board', headers: client.getHeaders });
  assert.equal(boardRes.status, 200);
  assert.equal(boardRes.text.includes('dummy_prose_secret_1'), false);
  assert.equal(boardRes.text.includes('dummy_prose_secret_2'), false);

  const byId = id => boardRes.json.items.find(item => item.wait?.id === id);
  const qItem = byId(waits[0].wait_id);
  const rItem = byId(waits[1].wait_id);
  const safeEmbeddedItem = byId(waits[2].wait_id);
  const secretEmbeddedItem = byId(waits[3].wait_id);
  const secretUserinfoItem = byId(waits[4].wait_id);

  assert.equal(qItem.text, proseQuestion);
  assert.equal(qItem.title, proseNodeTitle);
  assert.equal(qItem.node.title, proseNodeTitle);
  assert.equal(qItem.wait.title, proseQuestion);
  assert.equal(qItem.wait.ref, `question:${proseQuestion}`);
  assert.equal(qItem.wait.targetRedacted, false);
  assert.equal(qItem.canReply, true);
  assert.deepEqual(qItem.links.project, [{ ref: proseProject, href: null, source: 'manual' }]);

  assert.equal(rItem.text, proseProject);
  assert.equal(rItem.title, proseNodeTitle);
  assert.equal(rItem.wait.title, proseProject);
  assert.equal(rItem.wait.ref, `review:${proseReview}`);
  assert.equal(rItem.wait.targetRedacted, false);
  assert.equal(rItem.canReply, true);

  const reviewDep = boardRes.json.dependencies.find(edge => edge.wait === waits[1].wait_id);
  assert.ok(reviewDep);
  assert.equal(reviewDep.resource, `review:${proseReview}`);
  assert.notEqual(reviewDep.from.name, '秘密情報を含む URL（Web では非表示）');

  assert.equal(safeEmbeddedItem.wait.title, safeEmbeddedReview);
  assert.equal(safeEmbeddedItem.wait.ref, `review:${safeEmbeddedReview}`);
  assert.equal(safeEmbeddedItem.wait.targetRedacted, false);
  assert.equal(safeEmbeddedItem.canReply, true);

  for (const [item, action, optionIndex] of [
    [qItem, 'answered', 0],
    [rItem, 'approved', null],
    [safeEmbeddedItem, 'approved', null],
  ]) {
    const res = await rawRequest(instance.port, {
      method: 'POST',
      path: '/api/reply',
      headers: client.postHeaders,
      body: JSON.stringify({
        sourceId: 'local',
        waitId: item.wait.id,
        waitKind: item.wait.kind,
        address: item.address,
        createdMs: item.createdMs,
        snapshotVersion: item.snapshotVersion,
        action,
        optionIndex,
        note: '',
        idempotencyKey: `prose-ok-${item.wait.short}`,
      }),
    });
    assert.equal(res.status, 200);
  }
  assert.deepEqual(replied, [waits[0].wait_id, waits[1].wait_id, waits[2].wait_id]);

  for (const blocked of [secretEmbeddedItem, secretUserinfoItem]) {
    assert.equal(blocked.wait.targetRedacted, true);
    assert.equal(blocked.wait.ref, '');
    assert.equal(blocked.canReply, false);
    const res = await rawRequest(instance.port, {
      method: 'POST',
      path: '/api/reply',
      headers: client.postHeaders,
      body: JSON.stringify({
        sourceId: 'local',
        waitId: blocked.wait.id,
        waitKind: 'review',
        address: blocked.address,
        createdMs: blocked.createdMs,
        snapshotVersion: blocked.snapshotVersion,
        action: 'approved',
        note: '',
        idempotencyKey: `prose-blocked-${blocked.wait.short}`,
      }),
    });
    assert.equal(res.status, 409);
  }
  assert.equal(replied.length, 3);
});

test('hct CLI help and web argument validation work without touching real hct state', async () => {
  const { stdout } = await execFileAsync(process.execPath, [path.join(ROOT, 'src/hct.mjs'), '--help']);
  assert.match(stdout, /hct web/);
  assert.match(stdout, /hct reply --json/);

  await assert.rejects(
    execFileAsync(process.execPath, [path.join(ROOT, 'src/hct.mjs'), 'web', '--demo', '--sources', 'a.json']),
    error => error.code === 2,
  );
});
