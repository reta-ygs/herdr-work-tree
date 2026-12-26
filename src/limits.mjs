import fs from 'node:fs';
import path from 'node:path';
import { claudeFolder, codexFolder, isSession, piFolder } from './agents.mjs';
import { clean } from './text.mjs';

const FIRST_WINDOW = 64 * 1024;
const LAST_WINDOW = 4 * 1024 * 1024;
const DAY_MS = 24 * 60 * 60_000;
const MODEL_LIMITS = /^seven_day_(?:overage_included|opus|sonnet)$/;

const list = place => { try { return fs.readdirSync(place); } catch { return []; } };
const isFile = file => Boolean(fs.lstatSync(file, { throwIfNoEntry: false })?.isFile());
const two = number => String(number).padStart(2, '0');

function claudeTranscript(session) {
  const projects = path.join(claudeFolder(), 'projects');
  return list(projects).map(name => path.join(projects, name, `${session}.jsonl`)).filter(isFile);
}

function codexTranscript(session) {
  const time = Number.parseInt(session.replaceAll('-', '').slice(0, 12), 16);
  return [0, -DAY_MS, DAY_MS].flatMap(shift => {
    const day = new Date(time + shift);
    if (Number.isNaN(day.getTime())) return [];
    const folder = path.join(codexFolder(), 'sessions', String(day.getFullYear()), two(day.getMonth() + 1), two(day.getDate()));
    return list(folder).filter(name => name.startsWith('rollout-') && name.endsWith(`-${session}.jsonl`)).map(name => path.join(folder, name));
  }).filter(isFile);
}

function piTranscript(session) {
  const sessions = path.join(piFolder(), 'sessions');
  return list(sessions).flatMap(folder => list(path.join(sessions, folder))
    .filter(name => name.endsWith(`_${session}.jsonl`)).map(name => path.join(sessions, folder, name))).filter(isFile);
}

const FINDERS = { claude: claudeTranscript, codex: codexTranscript, pi: piTranscript };

const places = new Map();

export function findTranscript(agent, session) {
  if (!Object.hasOwn(FINDERS, agent ?? '') || !isSession(session)) return null;
  const known = places.get(session);
  if (known && isFile(known)) return known;
  const found = FINDERS[agent](session);
  if (found.length !== 1) return null;
  places.set(session, found[0]);
  return found[0];
}

export function hasConversation(agent, session) {
  const file = findTranscript(agent, session);
  return file !== null && (fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > 0;
}

const parse = line => { try { return JSON.parse(line); } catch { return null; } };
const time = value => { const found = new Date(value ?? NaN).getTime(); return Number.isNaN(found) ? null : found; };
const seconds = value => (Number.isFinite(value) ? value * 1000 : null);

export function claudeOutcome(lines) {
  let limit = null;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const entry = parse(lines[index]);
    if (entry?.type !== 'assistant' || entry.isSidechain === true) continue;
    if (entry.error === 'rate_limit' && entry.isApiErrorMessage === true) {
      const quota = entry.quotaLimits ?? {};
      limit ??= { limited: true, at: time(entry.timestamp), type: clean(quota.rateLimitType) || null, resetsAt: seconds(quota.resetsAt), estimated: false };
      continue;
    }
    const model = clean(entry.message?.model);
    if (entry.isApiErrorMessage === true || !model || model === '<synthetic>') continue;
    if (!limit) return { limited: false, at: time(entry.timestamp), model };
    return { ...limit, model, scope: MODEL_LIMITS.test(limit.type ?? '') ? 'model' : 'account' };
  }
  return limit && { ...limit, model: null, scope: MODEL_LIMITS.test(limit.type ?? '') ? 'model' : 'account', partial: true };
}

export function codexOutcome(lines) {
  let limit = null;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const entry = parse(lines[index]);
    if (entry?.type !== 'event_msg') continue;
    const { payload } = entry;
    if (!limit && payload?.type === 'task_complete') {
      if (payload.error?.codex_error_info !== 'usage_limit_exceeded') return { limited: false, at: time(entry.timestamp), model: null };
      limit = { limited: true, at: time(entry.timestamp), type: null, model: null, scope: 'account', resetsAt: null, estimated: true };
    } else if (limit && payload?.type === 'token_count' && payload.rate_limits?.limit_id === 'codex') {
      const [window] = [payload.rate_limits.primary, payload.rate_limits.secondary]
        .filter(found => Number.isFinite(found?.used_percent)).sort((a, b) => b.used_percent - a.used_percent);
      return { ...limit, resetsAt: seconds(window?.resets_at) };
    }
  }
  return limit && { ...limit, partial: true };
}

const READERS = { claude: claudeOutcome, codex: codexOutcome };
const cache = new Map();

export function readOutcome(agent, file) {
  if (!Object.hasOwn(READERS, agent ?? '') || !file) return null;
  const found = fs.statSync(file, { throwIfNoEntry: false });
  if (!found) return null;
  const key = `${found.size}:${found.mtimeMs}`;
  if (cache.get(file)?.key === key) return cache.get(file).outcome;
  const descriptor = fs.openSync(file, 'r');
  let outcome = null;
  try {
    for (let size = FIRST_WINDOW; ; size *= 2) {
      const length = Math.min(size, found.size);
      const buffer = Buffer.alloc(length);
      const read = fs.readSync(descriptor, buffer, 0, length, found.size - length);
      const lines = buffer.toString('utf8', 0, read).split('\n');
      if (length < found.size) lines.shift();
      outcome = READERS[agent](lines);
      if ((outcome && !outcome.partial) || length === found.size || size >= LAST_WINDOW) break;
    }
  } finally {
    fs.closeSync(descriptor);
  }
  if (outcome) delete outcome.partial;
  cache.set(file, { key, outcome });
  return outcome;
}

export function outcomeOf(agent, session) {
  try {
    return readOutcome(agent, findTranscript(agent, session));
  } catch {
    return null;
  }
}

const covers = (limit, other) => other.agent === limit.agent && !other.limited && other.at > limit.at
  && (limit.scope !== 'model' || (limit.model !== null && other.model === limit.model));

export function assess(outcomes, now = Date.now()) {
  return outcomes.map(outcome => {
    if (!outcome?.limited) return null;
    const reset = outcome.resetsAt !== null && outcome.resetsAt <= now;
    const used = outcomes.some(other => other && covers(outcome, other));
    return { ...outcome, lifted: reset || used, evidence: reset ? 'reset' : used ? 'success' : null };
  });
}

export function summarizeLimits(limits) {
  const groups = new Map();
  for (const limit of limits) {
    if (!limit || limit.lifted) continue;
    const key = JSON.stringify([limit.agent, limit.scope === 'model' ? limit.model : null]);
    const known = groups.get(key);
    if (!known || (limit.resetsAt ?? 0) > (known.resetsAt ?? 0)) groups.set(key, limit);
  }
  return [...groups.values()].map(({ agent, scope, model, type, resetsAt, estimated }) => ({ agent, scope, model: scope === 'model' ? model : null, type, resetsAt, estimated }));
}

export function limitText({ resetsAt, estimated }, now = Date.now()) {
  if (resetsAt === null) return '解除時刻は不明';
  const at = new Date(resetsAt);
  const day = at.toDateString() === new Date(now).toDateString() ? '' : `${at.getMonth() + 1}/${at.getDate()} `;
  return `${day}${two(at.getHours())}:${two(at.getMinutes())}まで${estimated ? '（推定）' : ''}`;
}

export const limitName = ({ agent, scope, model }) => (scope === 'model' ? `${agent} ${(model ?? 'モデル不明').replace(/^claude-/, '')}` : agent);
