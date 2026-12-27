import { HctError } from './errors.mjs';
import { coreIsRunning, readAllSessions } from './hc.mjs';
import { dueOf, isRecurringTime } from './kinds.mjs';
import { hadPlace, readRecord } from './nodes.mjs';
import { findLost, isAutomatic } from './observe.mjs';
import { restoreSeat } from './seats.mjs';
import { clean } from './text.mjs';
import { isSlug } from './tree.mjs';
import { endedByCheck, readWait, readWaits } from './waits.mjs';

const MAX_STARTS = 2;
const MAX_AGE_MS = 24 * 60 * 60_000;
const RETRY_MS = 3 * 60_000;
const RETRY_MAX_MS = 30 * 60_000;
const MIN_CONFIRM_MS = 5_000;
const MAX_CONFIRM_MS = 30_000;

const slugIn = wait => /^session:(.+)$/.exec(wait.then?.target ?? '')?.[1] ?? '';
const isUnsent = wait => wait?.state === 'triggered' && wait.ext?.resume?.state === 'pending' && !wait.ext.reply;
const mayRevive = wait => isUnsent(wait) && endedByCheck(wait) && Boolean(wait.ext.destination) && isSlug(slugIn(wait));

const isExpired = (wait, now) => !(now - new Date(wait.updated_at ?? NaN).getTime() < MAX_AGE_MS);

const OCCURRENCE = /^(.+)@(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)$/;
export const revivalKey = wait => (isRecurringTime(wait) && dueOf(wait) !== null ? `${wait.wait_id}@${new Date(dueOf(wait)).toISOString()}` : wait.wait_id);
const waitIdOf = key => OCCURRENCE.exec(key)?.[1] ?? key;
const isOccurrenceKey = key => OCCURRENCE.test(key);

export const startsFor = (record, id) => record.revivals?.[id] ?? 0;

export function countStarts(record, ids, known, now) {
  const byId = new Map(known.map(wait => [wait.wait_id, wait]));
  const isOver = key => {
    const wait = byId.get(waitIdOf(key));
    if (!wait) return false;
    if (['resolved', 'cancelled'].includes(wait.state) || isExpired(wait, now)) return true;
    return isOccurrenceKey(key) && (wait.state !== 'triggered' || revivalKey(wait) !== key);
  };
  const kept = Object.entries(record.revivals ?? {}).filter(([key]) => !isOver(key));
  return { ...Object.fromEntries(kept), ...Object.fromEntries(ids.map(id => [id, startsFor(record, id) + 1])) };
}

export function whyNot(wait, entry, record, now) {
  const command = `hct up --restore ${entry.slug}`;
  if (entry.phase === 'closing') return `閉じる途中の席のため作り直さない。続き: hct close ${entry.slug}`;
  if (!isAutomatic(entry)) return `席は再起動で失われたのではないため、自動では作り直さない（${entry.reason}）。続けるなら ${command}`;
  if (!entry.resumable) return `同じ会話を再開できないため、席を自動では作り直さない。続けるなら ${command}`;
  const { agent, session } = wait.ext?.conversation ?? {};
  if (!session) return `待ちを登録したときの会話を確認できていないため、席を自動では作り直さない。続けるなら ${command}`;
  if (agent !== entry.agent || session !== entry.session) return `席の会話が、待ちを登録したときとは別のため、自動では作り直さない。続けるなら ${command}`;
  if (startsFor(record, revivalKey(wait)) >= MAX_STARTS) return `席を ${MAX_STARTS} 回作り直しても送れていないため、自動では続けない。続けるなら ${command}`;
  if (isExpired(wait, now)) return `待ちが終わってから 24 時間を過ぎたため、席を自動では作り直さない。続けるなら ${command}`;
  return '';
}

async function approve(wait, ids, record, all, now) {
  const [entry] = findLost(all, [{ slug: record.slug, record }]);
  const changed = !entry || !hadPlace(record, wait.ext.destination) || whyNot(wait, entry, record, now) || !isUnsent(await readWait(wait.wait_id));
  if (changed) throw new HctError('確認の間に、席か待ちの状態が変わった');
  return countStarts(record, ids, await readWaits([...new Set(Object.keys(record.revivals ?? {}).map(waitIdOf))]), now);
}

export async function revive(waits, { now = Date.now, startBy, confirmBy, previous = {}, isPatient = false } = {}) {
  const results = [];
  const prevOf = wait => {
    const entry = previous[wait.wait_id];
    return entry && (!entry.key || entry.key === revivalKey(wait)) ? entry : undefined;
  };
  const candidates = waits.filter(mayRevive).sort((a, b) => (prevOf(a)?.next ?? 0) - (prevOf(b)?.next ?? 0));
  if (candidates.length === 0 || !await coreIsRunning()) return { results, ready: null, restored: null };
  let lost;
  try { lost = findLost(await readAllSessions()); } catch { return { results, ready: null, restored: null }; }

  const eligible = [];
  for (const wait of candidates) {
    const entry = lost.find(({ slug, kind }) => kind === 'seat' && slug === slugIn(wait));
    const record = entry && readRecord(entry.slug);
    if (!record || !hadPlace(record, wait.ext.destination)) continue;
    const reason = whyNot(wait, entry, record, now());
    if (reason) results.push({ id: wait.wait_id, state: 'pending', reason });
    else eligible.push(wait);
  }

  const held = eligible.filter(wait => isPatient && now() < (prevOf(wait)?.next ?? 0));
  for (const wait of held) results.push({ id: wait.wait_id, state: 'pending', ...prevOf(wait), key: revivalKey(wait) });
  const [chosen, ...others] = eligible.filter(wait => !held.includes(wait));
  const postpone = (list, reason) => results.push(...list.map(wait => ({
    id: wait.wait_id, state: 'pending', reason, key: revivalKey(wait), failures: prevOf(wait)?.failures, next: prevOf(wait)?.next,
  })));
  if (!chosen) return { results, ready: null, restored: null };
  if (now() > startBy) {
    postpone([chosen, ...others], '席の作り直しの順番待ち');
    return { results, ready: null, restored: null };
  }

  const slug = slugIn(chosen);
  const together = [chosen, ...others.filter(wait => slugIn(wait) === slug)];
  postpone(others.filter(wait => !together.includes(wait)), '席の作り直しの順番待ち');
  try {
    const { started, reason } = await restoreSeat(slug, {
      unattended: {
        approve: (record, all) => approve(chosen, together.map(revivalKey), record, all, now()),
        confirmLimit: () => Math.max(MIN_CONFIRM_MS, Math.min(MAX_CONFIRM_MS, confirmBy - now())),
      },
    });
    postpone(together, started ? '席を作り直した。次の確認で送る' : `席を作り直したが、まだ送れない: ${clean(reason)}`);
    return { results, ready: started ? together : null, restored: slug };
  } catch (error) {
    const known = error instanceof HctError;
    for (const wait of together) {
      const failures = (prevOf(wait)?.failures ?? 0) + (error.busy ? 0 : 1);
      const retry = error.busy ? {} : { failures, next: now() + Math.min(RETRY_MS * 2 ** Math.min(failures - 1, 10), RETRY_MAX_MS) };
      results.push({ id: wait.wait_id, state: 'pending', key: revivalKey(wait), reason: `${error.isUncertain ? '' : '席を作り直していない: '}${known ? clean(error.message) : '想定外のエラー'}`, ...retry });
    }
    return { results, ready: null, restored: null };
  }
}
