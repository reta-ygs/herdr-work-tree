import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { HctError, usageError } from './errors.mjs';
import { decodePart, hasSecretToken, hasSecretUrl, isSecretParam, trustedUrl } from './hyperlinks.mjs';
import { clean } from './text.mjs';

const HCT_SCRIPT = fileURLToPath(new URL('./hct.mjs', import.meta.url));
const SOURCE_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const WAIT_ID = /^[A-Za-z0-9][A-Za-z0-9._/@:-]{0,127}$/;
const DEFAULT_TIMEOUT_MS = 10_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 30_000;
const DEFAULT_REPLY_TIMEOUT_MS = 60_000;
const MIN_REPLY_TIMEOUT_MS = 5_000;
const MAX_REPLY_TIMEOUT_MS = 120_000;
const KILL_GRACE_MS = 500;
const MAX_BUFFER = 4 * 1024 * 1024;
const MAX_SOURCES = 20;
const MAX_WAIT_TEXT = 4_100;
const REDACTED_URL_TEXT = '秘密情報を含む URL（Web では非表示）';

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const cleanText = (value, max = 500) => (typeof value === 'string' ? clean(value).slice(0, max) : '');
const cleanTracked = (value, max) => {
  if (typeof value !== 'string') return { text: '', truncated: false };
  const cleaned = clean(value);
  return { text: cleaned.slice(0, max), truncated: cleaned.length > max };
};
const cleanOptional = (value, max = 500) => {
  const text = cleanText(value, max);
  return text || null;
};
const countOf = value => (Number.isInteger(value) && value >= 0 ? value : 0);

const URL_IN_TEXT = /https?:\/\/[^\s<>"'`「」『』（）【】、。]+/gi;

function hasSecretUrlCandidate(candidate) {
  const trimmed = candidate.trim();
  if (!trimmed) return false;
  const decoded = decodePart(trimmed);
  if (hasSecretToken(trimmed) || hasSecretToken(decoded)) return true;
  if (URL.canParse(trimmed) && hasSecretUrl(new URL(trimmed))) return true;
  for (const text of trimmed === decoded ? [trimmed] : [trimmed, decoded]) {
    for (const part of text.split(/[?&#;]/)) {
      const eq = part.indexOf('=');
      if (eq > 0 && isSecretParam(part.slice(0, eq))) return true;
    }
  }
  return false;
}

function hasSecretUrlValue(raw) {
  if (typeof raw !== 'string' || !raw) return false;
  const cleaned = clean(raw);
  for (const text of cleaned === raw ? [raw] : [raw, cleaned]) {
    if (hasSecretUrlCandidate(text)) return true;
  }
  return false;
}

function hasSecretUrlInText(raw) {
  if (typeof raw !== 'string' || !raw) return false;
  const cleaned = clean(raw);
  for (const text of cleaned === raw ? [raw] : [raw, cleaned]) {
    const trimmed = text.trim();
    if (!trimmed) continue;
    const decoded = decodePart(trimmed);
    if (hasSecretToken(trimmed) || hasSecretToken(decoded)) return true;
    const direct = trimmed.startsWith('review:') ? trimmed.slice('review:'.length) : trimmed;
    if (/^https?:\/\//i.test(direct) && URL.canParse(direct) && hasSecretUrl(new URL(direct))) return true;
    for (const match of trimmed.matchAll(URL_IN_TEXT)) {
      const token = match[0].replace(/[),.;:\]}>]+$/, '');
      if (hasSecretUrlCandidate(match[0]) || (token !== match[0] && hasSecretUrlCandidate(token))) return true;
    }
  }
  return false;
}

function sanitizeLinkEntry(entry, urlRef = false) {
  if (!isRecord(entry)) return null;
  const rawRef = typeof entry.ref === 'string' ? entry.ref : '';
  const rawUrl = typeof entry.url === 'string' ? entry.url : typeof entry.href === 'string' ? entry.href : '';
  if (hasSecretUrlValue(rawUrl) || (urlRef ? hasSecretUrlValue(rawRef) : hasSecretUrlInText(rawRef))) return null;
  const ref = cleanText(rawRef, 200);
  const href = trustedUrl(rawUrl);
  const label = ref || cleanText(rawUrl, 200);
  if (!label && !href) return null;
  return {
    ref: label,
    href,
    source: cleanOptional(entry.source, 32),
  };
}

function sanitizeLinks(links) {
  if (!isRecord(links)) return { pr: [], issue: [], project: [], url: [] };
  const pick = (key, urlRef = false) => (Array.isArray(links[key]) ? links[key].map(entry => sanitizeLinkEntry(entry, urlRef)).filter(Boolean) : []);
  return {
    pr: pick('pr'),
    issue: pick('issue'),
    project: pick('project'),
    url: pick('url', true),
  };
}

function sanitizeLimit(limit) {
  if (!isRecord(limit)) return null;
  return {
    agent: cleanOptional(limit.agent, 40),
    scope: cleanOptional(limit.scope, 40),
    model: cleanOptional(limit.model, 80),
    type: cleanOptional(limit.type, 40),
    resets_at: cleanOptional(limit.resets_at, 64),
    estimated: Boolean(limit.estimated),
    lifted: Boolean(limit.lifted),
  };
}

function sanitizeWait(wait) {
  if (!isRecord(wait)) return null;
  const id = cleanText(wait.id, 160);
  if (!id) return null;
  const rawRef = typeof wait.ref === 'string' ? wait.ref : '';
  const rawTitle = typeof wait.title === 'string' ? wait.title : '';
  const rawUrl = typeof wait.url === 'string' ? wait.url : typeof wait.href === 'string' ? wait.href : '';
  const rawUrlText = typeof wait.url === 'string' ? wait.url : typeof wait.urlText === 'string' ? wait.urlText : '';
  const secretRef = hasSecretUrlInText(rawRef);
  const secretTitle = hasSecretUrlInText(rawTitle);
  const secretUrl = hasSecretUrlValue(rawUrl) || hasSecretUrlValue(rawUrlText);
  const targetRedacted = Boolean(wait.targetRedacted || secretRef || secretTitle || (wait.kind === 'review' && secretUrl));
  const ref = secretRef ? { text: '', truncated: false } : cleanTracked(rawRef, MAX_WAIT_TEXT);
  const question = cleanTracked(wait.question, MAX_WAIT_TEXT);
  return {
    id,
    short: cleanText(wait.short, 80) || id.split('/').at(-1),
    owner: cleanOptional(wait.owner, 64),
    kind: cleanOptional(wait.kind, 32),
    category: cleanOptional(wait.category, 32),
    tier: Number.isInteger(wait.tier) ? wait.tier : 3,
    label: cleanText(wait.label, 64),
    waiting: cleanText(wait.waiting, 64),
    title: secretTitle ? REDACTED_URL_TEXT : cleanText(rawTitle, 500),
    ref: ref.text,
    refTruncated: Boolean(wait.refTruncated || ref.truncated),
    targetRedacted,
    href: secretUrl ? null : trustedUrl(rawUrl),
    urlText: secretUrl ? '' : cleanText(rawUrlText, 300),
    subject: cleanText(wait.subject, 120),
    target: cleanText(wait.target, 120),
    instruction: cleanText(wait.instruction, MAX_WAIT_TEXT),
    question: question.text,
    questionTruncated: Boolean(wait.questionTruncated || question.truncated),
    options: Array.isArray(wait.options) ? wait.options.map(opt => cleanText(opt, 300)).filter(Boolean).slice(0, 8) : [],
    outcome: cleanText(wait.outcome, 64),
    note: cleanText(wait.note, MAX_WAIT_TEXT),
    due: cleanOptional(wait.due, 64),
    when: cleanText(wait.when, 80),
    since: cleanOptional(wait.since, 64),
    resumeState: cleanOptional(wait.resume?.state ?? wait.resumeState, 32),
    reply: Boolean(wait.reply),
    notice: cleanText(wait.notice, 300),
    stale: Boolean(wait.stale),
  };
}

function sanitizeNode(node, depth = 0) {
  if (!isRecord(node) || depth > 12) return null;
  const address = cleanText(node.address, 64);
  if (!address) return null;
  return {
    address,
    slug: cleanOptional(node.slug, 80),
    managed: Boolean(node.managed),
    role: cleanOptional(node.role, 32),
    parent: cleanOptional(node.parent, 64),
    created_ms: Number.isInteger(node.created_ms) ? node.created_ms : null,
    agent: cleanOptional(node.agent, 40),
    title: hasSecretUrlInText(typeof node.title === 'string' ? node.title : '') ? REDACTED_URL_TEXT : cleanOptional(node.title, 200),
    title_source: cleanOptional(node.title_source, 32),
    status: cleanOptional(node.status, 32),
    reason: cleanText(node.reason, 120),
    seat: isRecord(node.seat)
      ? {
          kind: cleanOptional(node.seat.kind, 32),
          phase: cleanOptional(node.seat.phase, 32),
          empty: Boolean(node.seat.empty),
          result: Boolean(node.seat.result),
          result_problem: cleanOptional(node.seat.result_problem, 200),
          limit: sanitizeLimit(node.seat.limit),
        }
      : null,
    note: cleanOptional(node.note, 300),
    since: cleanOptional(node.since, 64),
    closing: isRecord(node.closing)
      ? {
          candidate: Boolean(node.closing.candidate),
          reported: Boolean(node.closing.reported),
          basis: cleanOptional(node.closing.basis, 200),
        }
      : null,
    links: sanitizeLinks(node.links),
    waits: Array.isArray(node.waits) ? node.waits.map(id => cleanText(id, 160)).filter(Boolean) : [],
    children: Array.isArray(node.children) ? node.children.map(child => sanitizeNode(child, depth + 1)).filter(Boolean) : [],
  };
}

function sanitizeParty(party) {
  if (!isRecord(party)) return null;
  const rawName = typeof party.name === 'string' ? party.name : '';
  return {
    type: cleanOptional(party.type, 32) ?? 'session',
    address: cleanOptional(party.address, 64),
    slug: cleanOptional(party.slug, 80),
    name: hasSecretUrlInText(rawName) ? REDACTED_URL_TEXT : cleanText(rawName, 160),
    owner: cleanOptional(party.owner, 64),
    actor: cleanOptional(party.actor, 32),
    unverified: Boolean(party.unverified),
  };
}

function sanitizeDependency(edge) {
  if (!isRecord(edge)) return null;
  const from = sanitizeParty(edge.from);
  const to = sanitizeParty(edge.to);
  if (!from || !to) return null;
  const rawResource = typeof edge.resource === 'string' ? edge.resource : '';
  return {
    from,
    to,
    via: cleanText(edge.via, 64),
    resource: hasSecretUrlInText(rawResource) ? REDACTED_URL_TEXT : cleanOptional(rawResource, 200),
    events: Array.isArray(edge.events) ? edge.events.map(ev => cleanText(ev, 80)).filter(Boolean) : [],
    wait: cleanOptional(edge.wait, 160),
    cycle: Boolean(edge.cycle),
  };
}

function sanitizeItem(item) {
  if (!isRecord(item)) return null;
  const address = cleanOptional(item.address, 64);
  const wait = sanitizeWait(item.wait);
  if (!address && !wait) return null;
  const rawText = typeof item.text === 'string' ? item.text : '';
  const rawTitle = typeof item.title === 'string' ? item.title : '';
  return {
    key: cleanOptional(item.key, 200),
    tier: Number.isInteger(item.tier) && item.tier >= 0 && item.tier <= 5 ? item.tier : null,
    address,
    name: cleanText(item.name, 120),
    category: cleanText(item.category, 64) || 'other',
    label: cleanText(item.label, 64),
    text: hasSecretUrlInText(rawText) ? REDACTED_URL_TEXT : cleanText(rawText, 500),
    wait,
    title: hasSecretUrlInText(rawTitle) ? REDACTED_URL_TEXT : cleanOptional(rawTitle, 200),
    links: sanitizeLinks(item.links),
    held: countOf(item.held),
    since: cleanOptional(item.since, 64),
  };
}

export function sanitizeBoard(raw) {
  if (!isRecord(raw)) throw new HctError('hct ls --json の出力形式が正しくない');
  const summary = isRecord(raw.summary) ? raw.summary : {};
  const errors = isRecord(raw.errors) ? raw.errors : {};
  return {
    summary: {
      user: countOf(summary.user),
      resumable: countOf(summary.resumable),
      stopped: countOf(summary.stopped),
      others: countOf(summary.others),
      planned: countOf(summary.planned),
      questions: countOf(summary.questions),
      asking: countOf(summary.asking),
      working: countOf(summary.working),
      agents: countOf(summary.agents),
      unmanaged: countOf(summary.unmanaged),
      closable: countOf(summary.closable),
    },
    errors: {
      waits: cleanOptional(errors.waits, 300),
      approvals: cleanOptional(errors.approvals, 300),
      watcher: cleanOptional(errors.watcher, 300),
    },
    limits: Array.isArray(raw.limits) ? raw.limits.map(sanitizeLimit).filter(Boolean) : [],
    lost: Array.isArray(raw.lost)
      ? raw.lost
          .filter(isRecord)
          .map(entry => ({
            slug: cleanOptional(entry.slug, 80),
            kind: cleanOptional(entry.kind, 32),
            phase: cleanOptional(entry.phase, 32),
            reason: cleanOptional(entry.reason ?? entry.error, 200),
          }))
      : [],
    items: Array.isArray(raw.items) ? raw.items.map(sanitizeItem).filter(Boolean) : [],
    dependencies: raw.dependencies === null ? null : Array.isArray(raw.dependencies) ? raw.dependencies.map(sanitizeDependency).filter(Boolean) : null,
    nodes: Array.isArray(raw.nodes) ? raw.nodes.map(node => sanitizeNode(node)).filter(Boolean) : [],
  };
}

export function flattenNodes(roots) {
  const map = new Map();
  const visit = nodes => {
    for (const node of nodes) {
      map.set(node.address, node);
      if (node.children.length > 0) visit(node.children);
    }
  };
  visit(roots);
  return map;
}

const partyKey = party => (party.address ? `addr:${party.address}` : party.slug ? `slug:${party.slug}` : `ext:${party.name}`);

export function computeDependencyMetrics(dependencies) {
  if (dependencies === null) return { known: false, byAddress: new Map(), byWait: new Map() };
  const outgoing = new Map();
  const incoming = new Map();
  const labels = new Map();
  const cycles = new Set();

  for (const edge of dependencies) {
    const fromKey = partyKey(edge.from);
    const toKey = partyKey(edge.to);
    labels.set(fromKey, edge.from.slug || edge.from.name || fromKey);
    labels.set(toKey, edge.to.slug || edge.to.name || toKey);
    if (!outgoing.has(fromKey)) outgoing.set(fromKey, []);
    outgoing.get(fromKey).push(edge);
    if (!incoming.has(toKey)) incoming.set(toKey, []);
    incoming.get(toKey).push(edge);
    if (edge.cycle) {
      cycles.add(fromKey);
      cycles.add(toKey);
    }
  }

  const reachable = startKey => {
    const seen = new Set();
    const queue = [startKey];
    while (queue.length > 0) {
      const current = queue.shift();
      for (const edge of outgoing.get(current) ?? []) {
        const nextKey = partyKey(edge.to);
        if (nextKey === startKey || seen.has(nextKey)) continue;
        seen.add(nextKey);
        queue.push(nextKey);
      }
    }
    return seen;
  };

  const byAddress = new Map();
  const allAddresses = new Set();
  for (const edge of dependencies) {
    if (edge.from.address) allAddresses.add(edge.from.address);
    if (edge.to.address) allAddresses.add(edge.to.address);
  }

  for (const address of allAddresses) {
    const key = `addr:${address}`;
    const downstream = reachable(key);
    const directBlocks = (outgoing.get(key) ?? []).map(edge => ({
      name: edge.to.slug || edge.to.name,
      address: edge.to.address,
      via: edge.via,
      waitId: edge.wait,
      cycle: edge.cycle,
    }));
    const directBlockedBy = (incoming.get(key) ?? []).map(edge => ({
      name: edge.from.slug || edge.from.name,
      address: edge.from.address,
      via: edge.via,
      waitId: edge.wait,
      cycle: edge.cycle,
    }));
    byAddress.set(address, {
      unblockCount: downstream.size,
      downstreamNames: [...downstream].map(target => labels.get(target) ?? target),
      blocks: directBlocks,
      blockedBy: directBlockedBy,
      inCycle: cycles.has(key),
    });
  }

  const byWait = new Map();
  for (const edge of dependencies) {
    if (!edge.wait) continue;
    const toKey = partyKey(edge.to);
    const downstream = reachable(toKey);
    byWait.set(edge.wait, {
      unblockCount: downstream.size + 1,
      fromName: edge.from.slug || edge.from.name,
      toName: edge.to.slug || edge.to.name,
      cycle: edge.cycle,
    });
  }

  return { known: true, byAddress, byWait };
}

export function defaultSources(argv = [process.execPath, HCT_SCRIPT]) {
  return [{
    id: 'local',
    label: 'ローカル環境',
    kind: 'local',
    argv: [...argv],
    allowReplies: true,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    replyTimeoutMs: DEFAULT_REPLY_TIMEOUT_MS,
  }];
}

export function loadSourcesFile(filePath) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    throw usageError(`取得先ファイルを読めない: ${clean(error.message)}`);
  }
  const entries = Array.isArray(raw) ? raw : isRecord(raw) && Array.isArray(raw.sources) ? raw.sources : null;
  if (!entries || entries.length === 0) throw usageError('取得先ファイルには 1 件以上の sources 配列が必要');
  if (entries.length > MAX_SOURCES) throw usageError(`取得先は最大 ${MAX_SOURCES} 件まで`);

  const seen = new Set();
  return entries.map((entry, index) => {
    if (!isRecord(entry)) throw usageError(`取得先 #${index + 1} の形式が正しくない`);
    const id = typeof entry.id === 'string' ? entry.id : '';
    if (!SOURCE_ID.test(id)) throw usageError(`取得先 ID が不正: ${clean(id)}（英小文字・数字で始まり、英小文字・数字・_ - の 1〜32 文字）`);
    if (seen.has(id)) throw usageError(`取得先 ID が重複している: ${id}`);
    seen.add(id);

    const label = cleanText(entry.label, 60) || id;
    const kind = entry.kind ?? 'command';
    if (!['local', 'command'].includes(kind)) throw usageError(`取得先 ${id} の kind は local か command にする`);

    let argv;
    if (kind === 'local') {
      if (entry.argv !== undefined) throw usageError(`取得先 ${id} は kind=local のため argv を指定できない`);
      argv = [process.execPath, HCT_SCRIPT];
    } else {
      if (!Array.isArray(entry.argv) || entry.argv.length === 0 || !entry.argv.every(arg => typeof arg === 'string' && arg.length > 0)) {
        throw usageError(`取得先 ${id} には空でない文字列配列の argv が必要`);
      }
      argv = [...entry.argv];
    }

    const allowReplies = kind === 'local' && entry.allowReplies === true;
    const timeoutMs = entry.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : Number(entry.timeoutMs);
    if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
      throw usageError(`取得先 ${id} の timeoutMs は ${MIN_TIMEOUT_MS}〜${MAX_TIMEOUT_MS} の整数にする`);
    }
    const replyTimeoutMs = entry.replyTimeoutMs === undefined ? DEFAULT_REPLY_TIMEOUT_MS : Number(entry.replyTimeoutMs);
    if (!Number.isInteger(replyTimeoutMs) || replyTimeoutMs < MIN_REPLY_TIMEOUT_MS || replyTimeoutMs > MAX_REPLY_TIMEOUT_MS) {
      throw usageError(`取得先 ${id} の replyTimeoutMs は ${MIN_REPLY_TIMEOUT_MS}〜${MAX_REPLY_TIMEOUT_MS} の整数にする`);
    }

    return { id, label, kind, argv, allowReplies, timeoutMs, replyTimeoutMs };
  });
}

export function validateWaitId(waitId) {
  if (typeof waitId !== 'string' || !WAIT_ID.test(waitId) || waitId.startsWith('-')) {
    throw usageError('待ち ID の形式が正しくない');
  }
  return waitId;
}

export async function fetchFromSource(source) {
  const [command, ...baseArgs] = source.argv;
  const { stdout } = await execWithTimeout(command, [...baseArgs, 'ls', '--json'], {
    timeoutMs: source.timeoutMs,
    timeoutMessage: '状態取得コマンドが時間切れになった',
  });
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new HctError('JSON 出力を解釈できない');
  }
  return sanitizeBoard(parsed);
}

function execWithTimeout(command, args, { stdinText = null, timeoutMs, timeoutMessage, killGraceMs = KILL_GRACE_MS }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      shell: false,
      windowsHide: true,
      stdio: [stdinText === null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    const outChunks = [];
    const errChunks = [];
    let outBytes = 0;
    let errBytes = 0;
    let timedOut = false;
    let settled = false;
    let killTimer = null;

    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (error) reject(error);
      else resolve(value);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {}
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {}
        finish(Object.assign(new HctError(timeoutMessage), { timedOut: true }));
      }, killGraceMs);
      killTimer.unref();
    }, timeoutMs);
    timer.unref();

    child.stdout.on('data', chunk => {
      outBytes += chunk.length;
      if (outBytes <= MAX_BUFFER) outChunks.push(chunk);
    });
    child.stderr.on('data', chunk => {
      errBytes += chunk.length;
      if (errBytes <= MAX_BUFFER) errChunks.push(chunk);
    });
    child.on('error', error => {
      finish(error);
    });
    child.on('close', code => {
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      if (timedOut) {
        finish(Object.assign(new HctError(timeoutMessage), { timedOut: true }));
        return;
      }
      if (code !== 0) {
        finish(new HctError(cleanText(stderr.split('\n').find(line => line.trim()) || `終了コード ${code}`, 240)));
        return;
      }
      finish(null, { stdout, stderr });
    });
    if (stdinText !== null) child.stdin.end(stdinText);
  });
}

function sanitizeReplyLines(lines) {
  if (!Array.isArray(lines)) return [];
  return lines
    .filter(pair => Array.isArray(pair) && pair.length >= 2)
    .map(([label, text]) => [cleanText(label, 40), cleanText(text, 300)])
    .filter(([label, text]) => label && text)
    .slice(0, 8);
}

export async function replyToSource(source, { waitId, waitKind, address, createdMs, action, optionIndex, note }) {
  if (source.kind !== 'local') {
    throw new HctError('遠隔コマンド取得先には Web から回答できない');
  }
  const id = validateWaitId(waitId);
  if (waitKind === 'question' && action !== 'answered') throw usageError('質問への操作は answered のみ');
  if (waitKind === 'review' && !['approved', 'changes'].includes(action)) throw usageError('レビューへの操作は approved か changes のみ');
  if (!['question', 'review'].includes(waitKind)) throw usageError('質問と確認以外の待ちには回答できない');

  const [command, ...baseArgs] = source.argv;
  const payload = JSON.stringify({
    waitId: id,
    waitKind,
    address: address ?? null,
    createdMs: Number.isInteger(createdMs) ? createdMs : null,
    action,
    optionIndex: optionIndex ?? null,
    note: note ?? '',
  });

  const replyTimeoutMs = Number.isInteger(source.replyTimeoutMs) ? source.replyTimeoutMs : DEFAULT_REPLY_TIMEOUT_MS;
  let stdout;
  try {
    ({ stdout } = await execWithTimeout(command, [...baseArgs, 'reply', '--json'], {
      stdinText: payload,
      timeoutMs: replyTimeoutMs,
      timeoutMessage: '回答コマンドが時間切れになった',
    }));
  } catch (error) {
    if (error?.timedOut) {
      return {
        mode: 'live',
        command: 'reply',
        state: 'unconfirmed',
        ok: false,
        delivered: false,
        recorded: false,
        automatic: false,
        outcome: action,
        title: '回答コマンドが時間切れになり、結果を確認できない',
        lines: [['次にすること', '一覧を更新して状態を確認する。二重送信を防ぐため自動では再送しない']],
        message: '回答コマンドが時間切れになり、結果を確認できない（一覧を更新して状態を確認する。二重送信を防ぐため自動では再送しない）',
      };
    }
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new HctError('回答コマンドの出力を解釈できない');
  }
  if (!isRecord(parsed)) throw new HctError('回答コマンドの出力形式が正しくない');

  const state = cleanText(parsed.state, 32) || 'unknown';
  const title = cleanText(parsed.title, 240) || '回答を処理した';
  const lines = sanitizeReplyLines(parsed.lines);
  return {
    mode: 'live',
    command: 'reply',
    state,
    ok: Boolean(parsed.ok),
    delivered: Boolean(parsed.delivered),
    recorded: Boolean(parsed.recorded),
    automatic: Boolean(parsed.automatic),
    outcome: cleanText(parsed.outcome, 32) || action,
    title,
    lines,
    message: lines.length > 0 ? `${title}（${lines.map(([k, v]) => `${k}: ${v}`).join(' / ')}）` : title,
  };
}
