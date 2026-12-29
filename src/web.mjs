import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { usageError } from './errors.mjs';
import { clean } from './text.mjs';
import { createDemoStore } from './web-sample.mjs';
import {
  computeDependencyMetrics,
  defaultSources,
  fetchFromSource,
  flattenNodes,
  loadSourcesFile,
  replyToSource,
  sanitizeBoard,
  validateWaitId,
} from './web-sources.mjs';

const STATIC_DIR = fileURLToPath(new URL('./web/', import.meta.url));
const SESSION_COOKIE = 'hct_web_session';
const MAX_BODY_BYTES = 32 * 1024;
const MAX_NOTE_LENGTH = 4_000;
const ADDED_NOTE = '\n補足: ';
const MAX_IDEMPOTENCY_CACHE = 200;
const MAX_SESSIONS = 16;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const DEFAULT_PORT = 4380;
const DEFAULT_POLL_MS = 15_000;
const LOOPBACK_HOST = '127.0.0.1';

const TIER_ORDER = {
  human: 0,
  approval: 0,
  question: 0,
  starting: 0,
  requested: 0,
  resumable: 1,
  lifted: 1,
  stopped: 2,
  limited: 2,
  result: 2,
  unusable: 2,
  empty: 2,
  error: 2,
  other: 3,
  others: 3,
  watch: 3,
  planned: 4,
  closable: 5,
};

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join('; ');

const STATIC_FILES = new Map([
  ['/', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/style.css', { file: 'style.css', type: 'text/css; charset=utf-8' }],
  ['/app.js', { file: 'app.js', type: 'text/javascript; charset=utf-8' }],
  ['/board-state.js', { file: 'board-state.js', type: 'text/javascript; charset=utf-8' }],
]);

function timingEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function parseCookies(header) {
  const cookies = new Map();
  if (typeof header !== 'string') return cookies;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (key) cookies.set(key, value);
  }
  return cookies;
}

function setSecurityHeaders(res) {
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
}

function sendJson(res, status, payload) {
  setSecurityHeaders(res);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('リクエスト本文が大きすぎる'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(Object.assign(new Error('JSON オブジェクトが必要'), { status: 400 }));
          return;
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error('JSON 形式が正しくない'), { status: 400 }));
      }
    });
    req.on('error', () => reject(Object.assign(new Error('リクエストを読み取れない'), { status: 400 })));
  });
}

function allowedHosts(port) {
  return new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
}

function allowedOrigins(port) {
  return new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
}

function isAllowedHost(req, port) {
  const host = typeof req.headers.host === 'string' ? req.headers.host.trim().toLowerCase() : '';
  return allowedHosts(port).has(host);
}

function isAllowedOrigin(req, port) {
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim().toLowerCase() : '';
  if (!allowedOrigins(port).has(origin)) return false;
  const fetchSite = typeof req.headers['sec-fetch-site'] === 'string' ? req.headers['sec-fetch-site'].trim().toLowerCase() : '';
  if (fetchSite && !['same-origin', 'none'].includes(fetchSite)) return false;
  return true;
}

function isJsonContentType(req) {
  const type = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'].toLowerCase() : '';
  return type === 'application/json' || type.startsWith('application/json;');
}

function itemKey(sourceId, item) {
  if (item.wait?.id) return `wait:${sourceId}:${item.wait.id}`;
  return `seat:${sourceId}:${item.address ?? 'unknown'}:${item.category}`;
}

function rankTier(item) {
  if (Number.isInteger(item.tier)) return item.tier;
  if (item.wait?.category === 'human') return 0;
  if (Object.hasOwn(TIER_ORDER, item.category)) return TIER_ORDER[item.category];
  if (!item.wait) return 0;
  return 3;
}

function canReplyFor(sourceState, item, node, serverAllowReplies, isDemo, tier) {
  const { wait } = item;
  if (!wait) {
    if (tier === 0 || ['approval', 'question', 'starting', 'requested'].includes(item.category)) {
      return { ok: false, reason: '実行権限の許可や端末の確認は端末で直接行います（Web からは代理承認できません）' };
    }
    return { ok: false, reason: '回答対象の待ちではありません' };
  }
  if (wait.owner) return { ok: false, reason: 'ほかの利用者が登録した待ちには回答できません' };
  if (wait.category !== 'human' || !['question', 'review'].includes(wait.kind)) {
    return { ok: false, reason: '質問と確認の待ちだけが Web から回答できます' };
  }
  if (wait.refTruncated || wait.questionTruncated) {
    return { ok: false, reason: '確認内容や質問の全文が表示上限を超えているため、Web からは回答できません（hct view で全文を確認してください）' };
  }
  if (wait.targetRedacted) {
    return { ok: false, reason: '確認対象に秘密情報を含み得る URL が含まれるため Web では非表示にしており、対象不明な承認を防ぐため Web からは回答できません（hct view で確認してください）' };
  }
  if (!isDemo && sourceState.source.kind !== 'local') {
    return { ok: false, reason: '遠隔コマンド取得先は安全性と宛先の一意性を保証できないため閲覧専用です' };
  }
  if (!isDemo && (!serverAllowReplies || !sourceState.source.allowReplies)) {
    return { ok: false, reason: '読み取り専用モードです（起動時に --allow-replies を指定するとローカル環境で回答できます）' };
  }
  if (!isDemo && item.address !== null && !Number.isInteger(node?.created_ms)) {
    return { ok: false, reason: 'セッションの識別情報（created_ms）を確認できないため回答できません' };
  }
  if (sourceState.status !== 'ok') {
    return { ok: false, reason: '最新の状態を取得できていないため回答できません' };
  }
  return { ok: true, reason: null };
}

function buildAggregatedBoard(states, { demo, allowReplies }) {
  const sources = [];
  const items = [];
  const nodes = [];
  const dependencies = [];
  const summary = {
    user: 0,
    resumable: 0,
    stopped: 0,
    others: 0,
    planned: 0,
    questions: 0,
    working: 0,
    agents: 0,
    closable: 0,
    okSources: 0,
    staleSources: 0,
    errorSources: 0,
  };

  for (const state of states.values()) {
    const { source, data } = state;
    if (state.status === 'ok') summary.okSources += 1;
    else if (state.status === 'stale') summary.staleSources += 1;
    else summary.errorSources += 1;

    const sourceCanReply = demo || (allowReplies && source.kind === 'local' && source.allowReplies);

    sources.push({
      id: source.id,
      label: source.label,
      kind: source.kind,
      status: state.status,
      allowReplies: sourceCanReply,
      checkedAt: state.checkedAt,
      lastOkAt: state.lastOkAt,
      snapshotVersion: state.snapshotVersion,
      error: state.error,
      boardErrors: data ? data.errors : null,
      summary: data ? data.summary : null,
      limits: data ? data.limits : [],
      lost: data ? data.lost : [],
      dependenciesKnown: data ? data.dependencies !== null : false,
    });

    if (!data) continue;

    summary.user += data.summary.user;
    summary.resumable += data.summary.resumable;
    summary.stopped += data.summary.stopped;
    summary.others += data.summary.others;
    summary.planned += data.summary.planned;
    summary.questions += data.summary.questions;
    summary.working += data.summary.working;
    summary.agents += data.summary.agents;
    summary.closable += data.summary.closable;

    const nodeMap = flattenNodes(data.nodes);
    const metrics = computeDependencyMetrics(data.dependencies);

    nodes.push({
      sourceId: source.id,
      sourceLabel: source.label,
      status: state.status,
      roots: data.nodes,
    });

    if (Array.isArray(data.dependencies)) {
      for (const edge of data.dependencies) {
        dependencies.push({
          ...edge,
          sourceId: source.id,
          sourceLabel: source.label,
        });
      }
    }

    for (const item of data.items) {
      const node = item.address ? nodeMap.get(item.address) ?? null : null;
      const addrMetrics = item.address ? metrics.byAddress.get(item.address) ?? null : null;
      const waitMetrics = item.wait?.id ? metrics.byWait.get(item.wait.id) ?? null : null;
      const downstreamNames = addrMetrics?.downstreamNames ?? [];
      const unblockCount = downstreamNames.length;
      const tier = rankTier(item);
      const replyCheck = canReplyFor(state, item, node, allowReplies, demo, tier);

      items.push({
        key: itemKey(source.id, item),
        sourceId: source.id,
        sourceLabel: source.label,
        sourceStatus: state.status,
        snapshotVersion: state.snapshotVersion,
        tier,
        address: item.address,
        createdMs: node?.created_ms ?? null,
        name: item.name,
        category: item.category,
        label: item.label,
        text: item.text,
        title: item.title,
        since: item.since,
        links: item.links,
        wait: item.wait,
        held: item.held,
        node: node
          ? {
              address: node.address,
              slug: node.slug,
              role: node.role,
              agent: node.agent,
              status: node.status,
              reason: node.reason,
              title: node.title,
              note: node.note,
              seat: node.seat,
              closing: node.closing,
              links: node.links,
              waits: node.waits,
            }
          : null,
        dependenciesKnown: metrics.known,
        unblockCount,
        downstreamNames,
        blocks: addrMetrics?.blocks ?? [],
        blockedBy: addrMetrics?.blockedBy ?? [],
        inCycle: Boolean(addrMetrics?.inCycle || waitMetrics?.cycle),
        canReply: replyCheck.ok,
        replyBlockedReason: replyCheck.reason,
      });
    }
  }

  items.sort((a, b) => (
    a.tier - b.tier
    || b.unblockCount - a.unblockCount
    || String(a.since ?? '').localeCompare(String(b.since ?? ''))
    || a.key.localeCompare(b.key)
  ));

  return {
    generatedAt: new Date().toISOString(),
    demo,
    allowReplies: demo || (allowReplies && sources.some(s => s.allowReplies)),
    summary,
    sources,
    items,
    nodes,
    dependencies,
  };
}

export async function createWebServer({
  port = DEFAULT_PORT,
  sources: customSources = null,
  demo = false,
  allowReplies = false,
  token = crypto.randomBytes(32).toString('hex'),
  loginCode = crypto.randomBytes(24).toString('hex'),
  pollMs = DEFAULT_POLL_MS,
  sessionTtlMs = SESSION_TTL_MS,
  fetcher = null,
  replier = null,
} = {}) {
  const demoStore = demo ? createDemoStore() : null;
  const sourceList = demo ? demoStore.sources : customSources ?? defaultSources();
  const states = new Map(sourceList.map(source => [
    source.id,
    {
      source,
      status: 'error',
      checkedAt: null,
      lastOkAt: null,
      snapshotVersion: 0,
      snapshotHash: null,
      error: '初回取得前',
      data: null,
    },
  ]));

  let activeLoginCode = loginCode;
  const sessions = new Map();
  const inFlight = new Set();
  const refreshPromises = new Map();
  const completedKeys = new Map();

  const rememberIdempotency = (key, payload) => {
    if (completedKeys.size >= MAX_IDEMPOTENCY_CACHE) {
      const oldest = completedKeys.keys().next().value;
      completedKeys.delete(oldest);
    }
    completedKeys.set(key, payload);
  };

  function pruneSessions(now = Date.now()) {
    for (const [id, session] of sessions.entries()) {
      if (now - session.createdAt > sessionTtlMs) sessions.delete(id);
    }
    while (sessions.size >= MAX_SESSIONS) {
      const oldest = sessions.keys().next().value;
      sessions.delete(oldest);
    }
  }

  function refreshSource(sourceId, { force = false } = {}) {
    if (refreshPromises.has(sourceId)) {
      const running = refreshPromises.get(sourceId);
      if (!force) return running;
      return running.then(() => refreshSource(sourceId, { force: false }));
    }
    const state = states.get(sourceId);
    if (!state) return Promise.resolve();
    const promise = (async () => {
      await Promise.resolve();
      const now = new Date().toISOString();
      try {
        const raw = demo
          ? demoStore.read(sourceId)
          : fetcher
            ? await fetcher(state.source)
            : await fetchFromSource(state.source);
        const sanitized = sanitizeBoard(raw);
        const hash = crypto.createHash('sha256').update(JSON.stringify(sanitized)).digest('hex');
        state.data = sanitized;
        state.status = 'ok';
        state.checkedAt = now;
        state.lastOkAt = now;
        state.error = null;
        if (hash !== state.snapshotHash) {
          state.snapshotHash = hash;
          state.snapshotVersion += 1;
        }
      } catch (error) {
        state.checkedAt = now;
        state.error = clean(error?.message || '状態を取得できない').slice(0, 240);
        state.status = state.data ? 'stale' : 'error';
      } finally {
        refreshPromises.delete(sourceId);
      }
    })();
    refreshPromises.set(sourceId, promise);
    return promise;
  }

  async function refreshAll(options = {}) {
    await Promise.all([...states.keys()].map(id => refreshSource(id, options)));
  }

  const getBoard = () => buildAggregatedBoard(states, { demo, allowReplies });

  function getSession(req) {
    const cookieId = parseCookies(req.headers.cookie).get(SESSION_COOKIE);
    if (!cookieId) return null;
    const session = sessions.get(cookieId);
    if (!session) return null;
    if (Date.now() - session.createdAt > sessionTtlMs) {
      sessions.delete(cookieId);
      return null;
    }
    const apiHeader = typeof req.headers['x-hct-session'] === 'string' ? req.headers['x-hct-session'] : '';
    if (!timingEqual(apiHeader, session.apiToken)) return null;
    return session;
  }

  function createSession() {
    pruneSessions();
    const sessionId = crypto.randomBytes(32).toString('hex');
    const apiToken = crypto.randomBytes(32).toString('hex');
    const csrfToken = crypto.randomBytes(24).toString('hex');
    sessions.set(sessionId, { sessionId, apiToken, csrfToken, createdAt: Date.now() });
    return { sessionId, apiToken, csrfToken };
  }

  function cookieHeader(sessionId, clear = false) {
    if (clear) return `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
    return `${SESSION_COOKIE}=${sessionId}; HttpOnly; SameSite=Strict; Path=/`;
  }

  async function handleReply(req, res) {
    const body = await readJsonBody(req);
    const sourceId = typeof body.sourceId === 'string' ? body.sourceId : '';
    const waitId = typeof body.waitId === 'string' ? body.waitId : '';
    const waitKind = typeof body.waitKind === 'string' ? body.waitKind : '';
    const action = typeof body.action === 'string' ? body.action : '';
    const hasAddress = Object.hasOwn(body, 'address') && (body.address === null || typeof body.address === 'string');
    const address = hasAddress ? body.address : undefined;
    const hasCreatedMs = Object.hasOwn(body, 'createdMs') && (body.createdMs === null || Number.isInteger(body.createdMs));
    const createdMs = hasCreatedMs ? body.createdMs : undefined;
    const snapshotVersion = Number(body.snapshotVersion);
    const idempotencyKey = typeof body.idempotencyKey === 'string' ? body.idempotencyKey.trim() : '';

    if (!sourceId || !states.has(sourceId)) {
      sendJson(res, 400, { error: '指定された環境は登録されていません' });
      return;
    }
    if (!hasAddress) {
      sendJson(res, 400, { error: '対象の席（address）の指定が必要です' });
      return;
    }
    if (!hasCreatedMs) {
      sendJson(res, 400, { error: '対象のセッション識別情報（createdMs）の指定が必要です' });
      return;
    }
    if (!idempotencyKey || idempotencyKey.length > 80) {
      sendJson(res, 400, { error: '重複送信防止キーが必要です' });
      return;
    }
    const cachedKey = `${sourceId}:${waitId}:${idempotencyKey}`;
    if (completedKeys.has(cachedKey)) {
      sendJson(res, 200, { ...completedKeys.get(cachedKey), duplicate: true, board: getBoard() });
      return;
    }

    try {
      validateWaitId(waitId);
    } catch (error) {
      sendJson(res, 400, { error: error.message });
      return;
    }

    const state = states.get(sourceId);
    if (!demo && state.source.kind !== 'local') {
      sendJson(res, 403, { error: '遠隔コマンド取得先は閲覧専用のため回答できません' });
      return;
    }
    if (!demo && (!allowReplies || !state.source.allowReplies)) {
      sendJson(res, 403, { error: 'この環境では Web からの回答操作は無効です' });
      return;
    }
    if (state.status !== 'ok' || !state.data) {
      sendJson(res, 409, { error: '環境の状態が古いか取得失敗中のため回答できません。更新してからやり直してください' });
      return;
    }
    if (!Number.isInteger(snapshotVersion) || snapshotVersion !== state.snapshotVersion) {
      sendJson(res, 409, { error: 'データが更新されたため中止しました。最新の内容を確認してからやり直してください' });
      return;
    }

    const targetItem = state.data.items.find(item => item.wait?.id === waitId);
    if (!targetItem || !targetItem.wait) {
      sendJson(res, 409, { error: '対象の待ちはすでに終了しているか見つかりません' });
      return;
    }
    if (address !== undefined && (targetItem.address ?? null) !== address) {
      sendJson(res, 409, { error: '対象の席が最新状態と一致しないため中止しました' });
      return;
    }
    const targetNode = targetItem.address ? flattenNodes(state.data.nodes).get(targetItem.address) ?? null : null;
    const expectedCreatedMs = targetNode?.created_ms ?? null;
    if (!demo && targetItem.address !== null && !Number.isInteger(expectedCreatedMs)) {
      sendJson(res, 409, { error: 'セッションの識別情報（created_ms）を確認できないため回答できません' });
      return;
    }
    if (createdMs !== expectedCreatedMs) {
      sendJson(res, 409, { error: '対象のセッションが差し替わったため中止しました。最新の内容を確認してからやり直してください' });
      return;
    }
    const { wait } = targetItem;
    if (wait.owner || wait.category !== 'human' || !['question', 'review'].includes(wait.kind)) {
      sendJson(res, 403, { error: 'この待ちには Web から回答できません' });
      return;
    }
    if (wait.refTruncated || wait.questionTruncated) {
      sendJson(res, 409, { error: '確認内容や質問の全文が表示上限を超えているため、Web からは回答できません（hct view で全文を確認してください）' });
      return;
    }
    if (wait.targetRedacted) {
      sendJson(res, 409, { error: '確認対象に秘密情報を含み得る URL が含まれるため Web では非表示にしており、対象不明な承認を防ぐため Web からは回答できません（hct view で確認してください）' });
      return;
    }
    if (waitKind !== wait.kind) {
      sendJson(res, 409, { error: '待ちの種類が最新状態と一致しません' });
      return;
    }

    const rawNote = typeof body.note === 'string' ? body.note.trim() : '';
    let optionIndex = null;

    if (wait.kind === 'question') {
      if (action !== 'answered') {
        sendJson(res, 400, { error: '質問への操作が正しくありません' });
        return;
      }
      if (body.optionIndex !== undefined && body.optionIndex !== null) {
        if (!Number.isInteger(body.optionIndex) || body.optionIndex < 0 || body.optionIndex >= wait.options.length) {
          sendJson(res, 400, { error: '選択肢の指定が正しくありません' });
          return;
        }
        optionIndex = body.optionIndex;
      }
      if (optionIndex === null && !rawNote) {
        sendJson(res, 400, { error: '回答内容または選択肢を指定してください' });
        return;
      }
    } else {
      if (!['approved', 'changes'].includes(action)) {
        sendJson(res, 400, { error: '確認への操作は承認または変更依頼のみです' });
        return;
      }
      if (action === 'changes' && !rawNote) {
        sendJson(res, 400, { error: '変更依頼では理由の文章が必要です' });
        return;
      }
    }

    const combinedLength = optionIndex !== null
      ? wait.options[optionIndex].length + (rawNote ? ADDED_NOTE.length + rawNote.length : 0)
      : rawNote.length;

    if (combinedLength > MAX_NOTE_LENGTH) {
      sendJson(res, 400, { error: `回答は選択肢と補足を含めて ${MAX_NOTE_LENGTH} 文字以内にしてください` });
      return;
    }

    const lockKey = `${sourceId}:${waitId}`;
    if (inFlight.has(lockKey)) {
      sendJson(res, 409, { error: '同じ待ちへの回答を処理中です' });
      return;
    }

    inFlight.add(lockKey);
    try {
      const result = demo
        ? demoStore.reply(sourceId, waitId, { action, optionIndex, note: rawNote })
        : replier
          ? await replier(state.source, { waitId, waitKind: wait.kind, address: targetItem.address, createdMs: expectedCreatedMs, action, optionIndex, note: rawNote })
          : await replyToSource(state.source, { waitId, waitKind: wait.kind, address: targetItem.address, createdMs: expectedCreatedMs, action, optionIndex, note: rawNote });
      await refreshSource(sourceId, { force: true });
      if (result.state === 'elsewhere') {
        sendJson(res, 409, { ok: false, error: result.title || 'この待ちはほかで先に終わっていました', result, board: getBoard() });
        return;
      }
      if (result.state === 'failed' || result.state === 'unconfirmed') {
        sendJson(res, 502, { ok: false, error: result.title || '回答の結果を確認できませんでした', result, board: getBoard() });
        return;
      }
      const response = { ok: true, result };
      rememberIdempotency(cachedKey, response);
      sendJson(res, 200, { ...response, board: getBoard() });
    } catch (error) {
      await refreshSource(sourceId, { force: true }).catch(() => {});
      sendJson(res, 502, { ok: false, error: clean(error?.message || '回答の記録に失敗しました').slice(0, 240), board: getBoard() });
    } finally {
      inFlight.delete(lockKey);
    }
  }

  let actualPort = port;

  const server = http.createServer(async (req, res) => {
    try {
      if (!isAllowedHost(req, actualPort)) {
        sendJson(res, 403, { error: '許可されていない Host ヘッダーです' });
        return;
      }

      const parsedUrl = new URL(req.url ?? '/', `http://${LOOPBACK_HOST}:${actualPort}`);
      const { pathname } = parsedUrl;

      if (req.method === 'GET' && STATIC_FILES.has(pathname)) {
        const { file, type } = STATIC_FILES.get(pathname);
        const content = fs.readFileSync(`${STATIC_DIR}${file}`);
        setSecurityHeaders(res);
        res.writeHead(200, { 'Content-Type': type });
        res.end(content);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/session') {
        const session = getSession(req);
        if (!session) {
          sendJson(res, 200, { authenticated: false, demo, allowReplies: false, csrfToken: null });
          return;
        }
        sendJson(res, 200, {
          authenticated: true,
          demo,
          allowReplies: demo || (allowReplies && sourceList.some(s => s.kind === 'local' && s.allowReplies)),
          csrfToken: session.csrfToken,
        });
        return;
      }

      if (req.method === 'POST') {
        if (!isAllowedOrigin(req, actualPort)) {
          sendJson(res, 403, { error: '許可されていない Origin です' });
          return;
        }
        if (!isJsonContentType(req)) {
          sendJson(res, 415, { error: 'Content-Type は application/json が必要です' });
          return;
        }

        if (pathname === '/api/exchange') {
          const body = await readJsonBody(req);
          if (!activeLoginCode || !timingEqual(body.code ?? '', activeLoginCode)) {
            sendJson(res, 401, { error: 'ワンタイムログインコードが無効または使用済みです' });
            return;
          }
          activeLoginCode = null;
          const { sessionId, apiToken, csrfToken } = createSession();
          setSecurityHeaders(res);
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Set-Cookie': cookieHeader(sessionId),
          });
          res.end(JSON.stringify({ ok: true, apiToken, csrfToken }));
          return;
        }

        if (pathname === '/api/login') {
          const body = await readJsonBody(req);
          if (!timingEqual(body.token ?? '', token)) {
            sendJson(res, 401, { error: '認証トークンが正しくありません' });
            return;
          }
          const { sessionId, apiToken, csrfToken } = createSession();
          setSecurityHeaders(res);
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Set-Cookie': cookieHeader(sessionId),
          });
          res.end(JSON.stringify({ ok: true, apiToken, csrfToken }));
          return;
        }

        const session = getSession(req);
        if (!session) {
          sendJson(res, 401, { error: '認証が必要です' });
          return;
        }
        const csrfHeader = typeof req.headers['x-hct-csrf'] === 'string' ? req.headers['x-hct-csrf'] : '';
        if (!timingEqual(csrfHeader, session.csrfToken)) {
          sendJson(res, 403, { error: 'CSRF トークンが一致しません' });
          return;
        }

        if (pathname === '/api/logout') {
          sessions.delete(session.sessionId);
          setSecurityHeaders(res);
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Set-Cookie': cookieHeader('', true),
          });
          res.end(JSON.stringify({ ok: true }));
          return;
        }

        if (pathname === '/api/reply') {
          await handleReply(req, res);
          return;
        }

        sendJson(res, 404, { error: '見つかりません' });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/board') {
        const session = getSession(req);
        if (!session) {
          sendJson(res, 401, { error: '認証が必要です' });
          return;
        }
        if (parsedUrl.searchParams.get('refresh') === '1') {
          await refreshAll({ force: true });
        }
        sendJson(res, 200, getBoard());
        return;
      }

      sendJson(res, 404, { error: '見つかりません' });
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 500;
      sendJson(res, status, { error: status >= 500 ? '内部エラーが発生しました' : clean(error.message) });
    }
  });

  await refreshAll();

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, LOOPBACK_HOST, () => {
      server.off('error', reject);
      resolve();
    });
  });

  actualPort = server.address().port;
  const timer = pollMs > 0 ? setInterval(() => { refreshAll().catch(() => {}); }, pollMs) : null;
  if (timer) timer.unref();

  const close = () => new Promise(resolve => {
    if (timer) clearInterval(timer);
    server.close(() => resolve());
  });

  return {
    server,
    port: actualPort,
    url: `http://${LOOPBACK_HOST}:${actualPort}/`,
    loginUrl: `http://${LOOPBACK_HOST}:${actualPort}/?code=${loginCode}`,
    token,
    loginCode,
    refreshAll,
    refreshSource,
    getState: getBoard,
    close,
  };
}

export async function runWeb({ port = DEFAULT_PORT, sourcesFile = null, demo = false, allowReplies = false } = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw usageError('--port は 0〜65535 の整数で指定する');
  }
  if (demo && sourcesFile) {
    throw usageError('--demo と --sources は同時に指定できない');
  }
  const sources = sourcesFile ? loadSourcesFile(sourcesFile) : null;
  const instance = await createWebServer({ port, sources, demo, allowReplies });

  process.stdout.write([
    `hct web を起動した: ${instance.url}`,
    `ワンタイムログイン URL（1 回限り有効）: ${instance.loginUrl}`,
    `手動ログイン用トークン: ${instance.token}`,
    `モード: ${demo ? 'デモ（架空の 2 環境・模擬回答）' : sourcesFile ? `設定ファイル（${sources.length} 環境）` : 'ローカル環境'}`,
    `回答操作: ${demo ? '模擬回答のみ有効' : allowReplies ? 'ローカル環境のみ有効（遠隔コマンドは閲覧専用）' : '無効（読み取り専用）'}`,
    'Ctrl+C で停止する',
    '',
  ].join('\n'));

  await new Promise(resolve => {
    const stop = async () => {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      await instance.close();
      resolve();
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  });
}
