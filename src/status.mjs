import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { dueOf, githubTarget } from './kinds.mjs';
import { startTime } from './text.mjs';
import { changeFile } from './waits.mjs';

const OUTDATED_MS = 10 * 60_000;
const SENDING_MS = 5 * 60_000;

export const checkFile = (env = process.env) => path.join(path.dirname(changeFile(env)), 'check.json');

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const numbers = (value, names) => names.every(name => value[name] === undefined || Number.isFinite(value[name]));
const texts = (value, names) => names.every(name => value[name] === undefined || typeof value[name] === 'string');

const isNames = value => Array.isArray(value) && value.every(name => typeof name === 'string');

function pick(value, valid) {
  return Object.fromEntries(Object.entries(isObject(value) ? value : {}).filter(([, entry]) => isObject(entry) && valid(entry)));
}

export function readChecks(file = checkFile()) {
  let found = null;
  try { found = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { found = null; }
  const usable = isObject(found) && numbers(found, ['ran', 'pause', 'failures']) && texts(found, ['error']);
  const { ran = 0, pause = 0, failures = 0, error = '', limited = false } = usable ? found : {};
  return {
    ran,
    pause,
    failures,
    error,
    limited: limited === true,
    waits: pick(usable && found.waits, entry => numbers(entry, ['at', 'next', 'failures']) && texts(entry, ['error', 'notice'])
      && (entry.tags === undefined || (isObject(entry.tags) && [entry.tags.names, entry.tags.open].every(isNames)))
      && [entry.seen, entry.looked].every(times => times === undefined || (isObject(times) && Object.values(times).every(Number.isFinite)))),
    resumes: pick(usable && found.resumes, entry => texts(entry, ['reason', 'key']) && numbers(entry, ['next', 'failures'])),
  };
}

export function writeChecks(checks, file = checkFile()) {
  const temporary = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(temporary, JSON.stringify(checks), { mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export function checkStatus(wait, checks) {
  if (!checks || wait.state !== 'waiting' || !githubTarget(wait)) return null;
  const entry = checks.waits[wait.wait_id] ?? {};
  return {
    checked: entry.at ? new Date(entry.at).toISOString() : null,
    error: entry.error || null,
    notice: entry.error ? `確認できない（${entry.error}）` : entry.notice || '',
  };
}

export function resumeStatus(wait, checks, now) {
  const resume = wait.ext?.resume;
  if (!isObject(resume) || typeof resume.state !== 'string') return null;
  const lost = resume.state === 'unknown'
    || (resume.state === 'sending' && !(now - new Date(resume.claimed_at ?? NaN).getTime() < SENDING_MS));
  const state = lost ? 'unknown' : resume.state;
  const reason = {
    pending: checks?.resumes[wait.wait_id]?.reason || resume.reason,
    unsent: resume.reason,
    unknown: resume.state === 'sending' ? '送信中のまま結果の記録がない' : resume.reason,
  }[state] ?? '';
  const what = wait.ext.reply ? 'あなたの回答' : '再開の指示';
  const unsent = `${what}は未送信${reason ? `（${reason}）` : ''}`;
  const notices = {
    pending: unsent,
    unsent,
    sending: `${what}を送信中`,
    sent: `${what}を送信済み`,
    unknown: `${what}が届いたか不明${reason ? `（${reason}）` : ''}`,
  };
  return { state, reason: reason || null, notice: wait.state === 'triggered' ? notices[state] ?? '' : '' };
}

export function watcherNotice(waits, checks, now) {
  if (!checks) return '';
  const last = checks.ran ? `最終 ${startTime(checks.ran, now).replace('〜', '')}` : '未実行';
  const waiting = waits.filter(wait => wait.state === 'waiting');
  if (waiting.some(wait => dueOf(wait) !== null && now - dueOf(wait) > OUTDATED_MS)) return '予定の時刻を過ぎても、自動確認（hct check）が動いていない';
  const watched = waiting.filter(wait => githubTarget(wait));
  if (watched.length === 0) return '';
  const since = Math.min(...watched.map(wait => new Date(wait.created_at ?? NaN).getTime()).filter(Number.isFinite));
  if (now - Math.max(checks.ran, since) > OUTDATED_MS) return `GitHub の自動確認が動いていない（${last}）`;
  return checks.error ? `GitHub を自動確認できない: ${checks.error}（${last}）` : '';
}
