import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HctError, notFound, usageError } from './errors.mjs';
import { KINDS, conditionLeaves, dueOf, endingsOf, expand, isRecurringTime, issueInRef, kindOf, sameWork, scheduleOf } from './kinds.mjs';
import { withLock } from './lock.mjs';
import { query, surql, transaction } from './surreal.mjs';
import { clean } from './text.mjs';
import { formatWhen, nextOccurrence } from './time.mjs';

export const MAX_TEXT = 4_000;
const MAX_REPORTS = 500;
const MAX_TRIGGERED_BY = 50;
const SENDING_MS = 5 * 60_000;
const SCHEDULE_KINDS = ['interval', 'daily', 'weekdays', 'weekly'];

export const owner = () => process.env.HCT_OWNER || os.userInfo().username;

const refuseWatch = wait => {
  if (wait.recurring === true && !isRecurringTime(wait)) throw new HctError('継続監視（recurring）の待ちは hct ok で扱えない');
};

export function changeFile(env = process.env) {
  const state = env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  return path.join(state, 'hct', 'waits.changed');
}

function announce() {
  const file = changeFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, `${Date.now()}\n`, { mode: 0o600 });
  } catch {
    return;
  }
}

export const token = () => Array.from(randomBytes(8), byte => 'abcdefghjkmnpqrstuvwxyz23456789'[byte % 31]).join('');

export const LOOKS_LIKE_ID = new RegExp(`^(?:${Object.keys(KINDS).join('|')})-[a-z2-9]{8}$`);

export const shortId = id => id.split('/').at(-1);

function limited(name, value) {
  const text = value.trim();
  if (text.length > MAX_TEXT) throw usageError(`${name} は ${MAX_TEXT} 文字以内にする`);
  return text;
}

const sessionTarget = slug => `session:${slug}`;
export const targetOf = ({ slug, terminal }) => (slug ? sessionTarget(slug) : `terminal:${terminal}`);

export function buildWait({ kind, reference, instruction, slug, terminal, title, url, subject, resume = false, merged = false, every = undefined, options = [], destination, origin, now = new Date() }) {
  const target = expand(kind, reference, { merged, every, now: now.getTime() });
  const then = limited('--then', instruction ?? '');
  if (!then) throw usageError('--then "<再開時にすること>" は必須');
  if (!slug && !terminal) throw usageError('hc の外で登録するときは --slug でノードを指定する');
  if (url !== undefined && !/^https?:\/\/\S+$/.test(url)) throw usageError(`--url は http(s) の URL にする: ${url}`);
  const place = slug ?? terminal;
  return {
    wait_id: `${owner()}/${place.replaceAll('/', '-')}/${kind}-${token()}`,
    owner: owner(),
    title: limited('--title', title ?? '') || target.title || target.ref,
    subject: subject || `work:${place}`,
    actor: 'agent',
    state: 'waiting',
    recurring: Boolean(target.schedule),
    visibility: 'private',
    waiting_for: target.waitingFor,
    then: { mode: resume ? 'propose' : 'notify', instruction: then, target: targetOf({ slug, terminal }) },
    baseline: { observed_at: now },
    triggered_by: [],
    created_at: now,
    updated_at: now,
    ext: {
      tool: 'hct',
      kind,
      options: options.length > 0 ? options : undefined,
      url: url ?? target.url ?? undefined,
      github: target.github,
      slack: target.slack,
      schedule: target.schedule ?? undefined,
      resume: resume ? { state: 'pending' } : undefined,
      destination: destination ?? undefined,
      origin: origin ?? undefined,
    },
  };
}

const doneSource = () => `${owner()}/hct-done`;
const lockName = ref => createHash('sha256').update(JSON.stringify([owner(), issueInRef(ref)?.key ?? ref])).digest('hex');
const withWorkLock = (ref, action) => withLock(`work-${lockName(ref)}`, action);

function reportsOf(ref) {
  const { workspace, key } = issueInRef(ref) ?? {};
  if (!key) return surql`ref = ${ref}`;
  return workspace
    ? surql`ref IN ${[ref, `issue:${key}`]}`
    : surql`(ref = ${ref} OR (string::starts_with(ref ?? "", "issue:") AND string::ends_with(ref ?? "", ${`/${key}`})))`;
}

export const registerWork = (wait, ref, { again = false } = {}) => withWorkLock(ref, () => register(wait, { finishedRef: again ? null : ref }));

export async function register(wait, { finishedRef = null, earlier = [] } = {}) {
  const { kind, destination, conversation, schedule } = wait.ext;
  const { instruction, target, mode } = wait.then;
  const places = earlier.map(({ core, address: terminal, created_ms: created }) => ({ core, terminal, created_ms: created }));
  const identity = createHash('sha256').update(JSON.stringify(wait.recurring
    ? [wait.owner, target, kind, instruction, mode, destination, true, schedule ?? null]
    : [wait.owner, target, kind, wait.waiting_for, instruction, mode, destination])).digest('hex');
  const matcher = wait.recurring
    ? surql` AND recurring = true AND ext.schedule = ${schedule ?? null}`
    : surql` AND waiting_for = ${wait.waiting_for} AND recurring != true`;
  const sameFilter = wait.recurring ? 'state IN ["waiting", "triggered"]' : 'state = "waiting"';
  const { id, existing, report } = await transaction([
    `LET $known = (SELECT * OMIT id FROM wait WHERE ${surql`then.target = ${target}
      AND owner = ${wait.owner} AND ext.kind = ${kind}
      AND then.instruction = ${instruction} AND then.mode = ${mode} AND (ext.destination = ${destination} OR ext.destination IN ${places})`}${matcher} ORDER BY wait_id)`,
    `LET $same = $known[WHERE ${sameFilter}]`,
    `LET $reports = ${finishedRef ? surql`(SELECT time, payload.outcome AS outcome, payload.note AS note FROM event
      WHERE source = ${doneSource()} AND ` + reportsOf(finishedRef) + ' ORDER BY time DESC LIMIT 1)' : '[]'}`,
    `IF array::len($same) = 0 AND array::len($reports) = 0 {
      CREATE type::record("wait", crypto::sha256(${surql`${identity}`} + array::join($known.wait_id, " ")))
      CONTENT ${surql`${wait}`}
    }`,
    ...(wait.ext.resume ? [`IF array::len($same) > 0 {
      UPDATE wait SET ${surql`ext.conversation = ${conversation}`} WHERE wait_id = $same[0].wait_id AND ${surql`ext.conversation != ${conversation}`}
    }`] : []),
  ], `{ id: $same[0].wait_id ?? ${surql`${wait.wait_id}`}, existing: $same[0], report: IF array::len($same) = 0 { $reports[0] } ELSE { NONE } }`);
  if (report) return { id: null, created: false, existing: null, report };
  announce();
  return { id, created: id === wait.wait_id, existing: id === wait.wait_id ? null : existing };
}

export const listActive = options => query(
  'SELECT * OMIT id FROM wait WHERE state IN ["waiting", "triggered"] ORDER BY created_at ASC',
  options,
);

export async function waitsFor(slug) {
  const active = await listActive();
  return active.filter(wait => (!wait.owner || wait.owner === owner())
    && (wait.then?.target === sessionTarget(slug) || conditionLeaves(wait.waiting_for).some(leaf => leaf.ref === `work:${slug}`)));
}

export async function isWaitId(short) {
  const found = await query(surql`SELECT wait_id FROM wait
    WHERE owner = ${owner()} AND string::ends_with(<string>wait_id, ${`/${short}`}) LIMIT 1`);
  return found.length > 0;
}

async function find(id) {
  const text = id.trim();
  if (!text) throw usageError('待ちの ID を指定する');
  const found = await query(surql`SELECT * OMIT id FROM wait
    WHERE wait_id = ${text} OR string::ends_with(<string>wait_id, ${`/${text}`}) LIMIT 10`);
  const exact = found.filter(wait => wait.wait_id === text);
  const candidates = exact.length > 0 ? exact : found;
  if (candidates.length === 0) throw notFound(`待ちが見つからない: ${clean(id)}`);
  if (candidates.length > 1) {
    throw usageError(`待ちを 1 つに絞れない: ${candidates.map(wait => clean(wait.wait_id)).join(', ')}`);
  }
  const [wait] = candidates;
  if (wait.owner && wait.owner !== owner()) {
    throw new HctError(`${clean(wait.owner)} の待ちは変更できない: ${clean(wait.wait_id)}`);
  }
  return wait;
}

function chooseEvent(wait, outcome) {
  const endings = endingsOf(wait);
  if (!endings) {
    throw new HctError('複合条件の待ちは hct ok で扱えない。agent-wait-graph の手順でイベントを記録する');
  }
  const kind = kindOf(wait);
  const names = [...new Set(endings.map(ending => clean(ending.outcome)))].join(' / ');
  if (outcome === undefined && !kind && endings.length > 1) {
    throw usageError(`結果を推測できない。--outcome で指定する: ${names}`);
  }
  const matching = outcome === undefined ? endings.slice(0, 1) : endings.filter(ending => ending.outcome === outcome);
  if (matching.length === 0) throw usageError(`--outcome は ${names} のどれか: ${clean(outcome)}`);
  if (matching.length > 1) {
    throw new HctError(`${clean(outcome)} の対象を 1 つに絞れない。agent-wait-graph の手順でイベントを記録する`);
  }
  const [chosen] = matching;
  if (chosen.leaf.match !== undefined && chosen.leaf.match !== null) {
    throw new HctError('match 条件のある待ちは hct ok で確認できない。agent-wait-graph の手順でイベントを記録する');
  }
  return chosen;
}

const change = (id, from, assignments, condition = '') => `(UPDATE wait SET ${assignments}
  WHERE ${surql`wait_id = ${id} AND state IN ${from}`} ${condition} RETURN AFTER)`;

async function move(id, from, assignments, condition = '') {
  const [wait] = await transaction([`LET $changed = ${change(id, from, assignments, condition)}`], '$changed');
  if (wait) announce();
  return wait;
}

const claimed = (claim, now) => ({ state: 'sending', token: claim, claimed_at: now });

async function record(wait, event, { note, now, resumed = false, once = false, claim = null, endedBy = null, state = 'triggered' }) {
  const [changed] = await transaction([
    `LET $known = (${surql`SELECT VALUE time FROM event WHERE event_id = ${event.event_id}`})`,
    `LET $changed = ${change(wait.wait_id, ['waiting'], surql`state = ${state},
      triggered_by = array::union(triggered_by ?? [], ${[event.event_id]}), updated_at = ${now},
      ext.outcome = ${event.payload.outcome}, ext.note = ${note || undefined}, ext.ended_by = ${endedBy ?? undefined}`
      + (claim ? surql`, ext.reply = ${{ at: now }}, ext.resume = ${claimed(claim, now)}` : resumed ? ', ext.resume.state = "skipped"' : ''),
    once ? `AND (array::len($known) = 0 OR $known[0] = ${surql`${event.time}`} OR $known[0] > baseline.observed_at)` : '')}`,
    `IF array::len($changed) = 1 AND array::len($known) = 0 {
      ${surql`CREATE event CONTENT ${event}`}
    }`,
  ], '$changed');
  if (changed) announce();
  return changed ?? null;
}

const CHECK = 'hct-check';
const checkSource = () => `${owner()}/${CHECK}`;

export async function findRelease(ref, sha, { after = 0 } = {}) {
  const [event] = await query(surql`SELECT event_id, time, payload.outcome AS outcome FROM event
    WHERE ref = ${ref} AND payload.head_sha = ${sha} AND source = ${checkSource()}
      AND time > ${new Date(after)} ORDER BY time DESC LIMIT 1`);
  return event ?? null;
}

export function trigger(wait, { outcome, leaf, ref, time, key, recorded, once, note = '', payload = {} }, { now = new Date() } = {}) {
  const target = ref ?? leaf.ref;
  const id = createHash('sha256').update(JSON.stringify([leaf.event, target, key])).digest('hex').slice(0, 24);
  return record(wait, {
    event_id: recorded ?? `${owner()}/evt-${leaf.event.replaceAll('.', '-')}-${id}`,
    type: leaf.event,
    time: new Date(time),
    ref: target,
    source: checkSource(),
    visibility: 'private',
    payload: { ...payload, outcome },
  }, { note, now, once, endedBy: CHECK });
}

export const endedByCheck = wait => wait.ext?.ended_by === CHECK;

export async function lastEnded({ address, slug, created, seat }) {
  const targets = [targetOf({ terminal: address }), ...(slug ? [sessionTarget(slug)] : [])];
  const earlier = (seat?.previous ?? []).map(({ core, address: terminal, created_ms: at }) => ({ core, terminal, created_ms: at }));
  const [wait] = await query(surql`SELECT * OMIT id FROM wait
    WHERE owner = ${owner()} AND state IN ${['resolved', 'cancelled']} AND then.target IN ${targets}
      AND ((ext.origin.terminal = ${address} AND ext.origin.created_ms = ${created ?? null})
        OR (then.target = ${slug ? sessionTarget(slug) : null} AND ext.origin IN ${earlier}))
    ORDER BY updated_at DESC LIMIT 1`);
  return wait ?? null;
}

export async function readWait(id) {
  const [wait] = await query(surql`SELECT * OMIT id FROM wait WHERE wait_id = ${id}`);
  return wait ?? null;
}

const isAt = (place, destination) => Boolean(place) && place.core === destination.core && place.address === destination.terminal && place.created_ms === destination.created_ms;

export function isRegisteredBy(destination, target, { address, created, slug, previous = [] }) {
  return (destination.terminal === address && destination.created_ms === created) || (target === sessionTarget(slug) && previous.some(place => isAt(place, destination)));
}

export function isMeantFor(wait, node, me = owner()) {
  const { address, slug } = node;
  const { target } = wait.then ?? {};
  if ((wait.owner && wait.owner !== me) || (target !== targetOf({ terminal: address }) && !(slug && target === sessionTarget(slug)))) return false;
  const kind = kindOf(wait);
  const destination = wait.ext?.destination;
  if (!destination) return kind !== 'question';
  if (!['time', 'question'].includes(kind)) return true;
  return isRegisteredBy(destination, target, node);
}

export const readWaits = async ids => (ids.length === 0 ? [] : query(surql`SELECT * OMIT id FROM wait WHERE wait_id IN ${ids}`));

export async function isWaiting(id) {
  const [state] = await query(surql`SELECT VALUE state FROM wait WHERE wait_id = ${id}`);
  return state === 'waiting';
}

const MINE = () => surql`owner = ${owner()} AND ext.tool = "hct" AND (recurring != true OR (recurring = true AND ext.kind = "time" AND ext.schedule.kind IN ${SCHEDULE_KINDS}))`;

export const listPending = async () => (await query(`SELECT * OMIT id FROM wait
  WHERE (state = "waiting" OR (state = "triggered" AND ext.resume.state = "pending")) AND ${MINE()} ORDER BY created_at ASC`))
  .filter(wait => wait.recurring !== true || isRecurringTime(wait));

const delivery = (id, from, token, assignments) => transaction([
  `LET $changed = (UPDATE wait SET ${assignments} WHERE ${surql`wait_id = ${id} AND state = "triggered"
    AND ext.resume.state = ${from} AND (ext.resume.token = ${token} OR ${from} != "sending")`} AND ${MINE()} RETURN AFTER)`,
], '$changed').then(([changed]) => {
  if (changed) announce();
  return changed ?? null;
});

export async function claimDelivery(id, { now = new Date(), from = 'pending', claim = token() } = {}) {
  const changed = await delivery(id, from, claim, surql`ext.resume = ${claimed(claim, now)}`);
  return changed && claim;
}

export const UNSENT = ['pending', 'unsent'];

export const settleDelivery = (id, claim, state, { now = new Date(), reason } = {}) => delivery(id, 'sending', claim, UNSENT.includes(state)
  ? surql`ext.resume = ${{ state, reason }}`
  : surql`ext.resume.state = ${state}, ext.resume.finished_at = ${now}, ext.resume.reason = ${reason}`);

const isRecent = (wait, now) => new Date(wait.baseline?.observed_at ?? NaN).getTime() >= now.getTime();

const newEventId = () => `${owner()}/evt-${token()}${token()}`;

const isOwnResume = async (wait, isOwn) => Boolean(wait.ext?.resume) && await isOwn(wait);

async function fire(wait, chosen, { note, terminal, isOwn, now, claim, state }) {
  const text = limited('--note', note ?? '');
  const event = {
    event_id: newEventId(),
    type: chosen.leaf.event,
    time: now,
    ref: typeof chosen.leaf.ref === 'string' ? chosen.leaf.ref.replace(/\*$/, '') : undefined,
    source: `${owner()}/hct`,
    subject: typeof wait.subject === 'string' ? wait.subject : undefined,
    visibility: 'private',
    payload: { wait_id: wait.wait_id, outcome: chosen.outcome, note: text || undefined, terminal },
  };
  return record(wait, event, { note: text, now, claim, state, resumed: !claim && await isOwnResume(wait, isOwn) });
}

export function workRef(wait) {
  if (wait.state !== 'waiting' || wait.recurring === true || wait.owner !== owner() || kindOf(wait) !== 'work') return null;
  const leaves = endingsOf(wait)?.map(({ leaf }) => leaf) ?? [];
  const ref = leaves[0]?.ref;
  return leaves.every(leaf => leaf.ref === ref && (leaf.match === undefined || leaf.match === null)) ? ref ?? null : null;
}

export async function listReports() {
  const found = await query(surql`SELECT ref, time, payload.outcome AS outcome, payload.session AS session FROM event
    WHERE source = ${doneSource()} ORDER BY time DESC LIMIT ${MAX_REPORTS}`);
  return found.map(({ time, ...report }) => ({ ...report, time: new Date(time).getTime() }));
}

export async function completeWork(ref, { outcome = 'done', note, terminal, session, isOwn = async () => false } = {}) {
  const text = limited('--note', note ?? '');
  return withWorkLock(ref, async () => {
    const now = new Date();
    const waiting = (await listActive()).filter(other => workRef(other) && sameWork(workRef(other), ref));
    const workspaces = new Set(waiting.map(other => issueInRef(workRef(other))?.workspace).filter(Boolean));
    if (issueInRef(ref) && !issueInRef(ref).workspace && workspaces.size > 1) {
      const { key } = issueInRef(ref);
      throw usageError(`${key} を待つ登録が複数の Linear ワークスペースにある。どれか指定する: ${[...workspaces].map(name => `${name}/${key}`).join(', ')}`);
    }
    const refs = new Set(waiting.map(workRef));
    if (refs.size === 0 || issueInRef(ref)?.workspace) refs.add(ref);
    const events = new Map([...refs].map(target => [target, {
      event_id: newEventId(),
      type: KINDS.work.outcomes[outcome],
      time: now,
      ref: target,
      source: doneSource(),
      visibility: 'private',
      payload: { outcome, note: text || undefined, terminal, session: session ?? undefined },
    }]));
    await transaction([...events.values()].map(event => surql`CREATE event CONTENT ${event}`), 'true');
    const moved = [];
    const refused = [];
    for (const wait of waiting) {
      if (isRecent(wait, now)) {
        refused.push(wait);
        continue;
      }
      chooseEvent(wait, outcome);
      const changed = await record(wait, events.get(workRef(wait)), { note: text, now, resumed: await isOwnResume(wait, isOwn) });
      if (changed) moved.push(changed);
    }
    return { moved, refused };
  });
}

export async function confirm(id, { outcome, note, terminal, isOwn = async () => false, now = new Date(), claim = null } = {}) {
  const wait = await find(id);
  refuseWatch(wait);
  const chosen = wait.state === 'waiting' || outcome !== undefined ? chooseEvent(wait, outcome) : null;
  if (wait.state === 'waiting' && dueOf(wait) > now.getTime()) {
    throw new HctError(`予定の時刻（${formatWhen(dueOf(wait))}）の前には進められない。不要なら hct cancel ${clean(shortId(wait.wait_id))} で取り消す`);
  }
  if (wait.state === 'waiting' && kindOf(wait) === 'question' && !claim) {
    throw usageError(`質問の答えは hct answered ${clean(shortId(wait.wait_id))} --note "<回答の要点>" で記録する`);
  }
  if (wait.state === 'waiting') {
    if (isRecent(wait, now)) {
      throw new HctError(`登録時点（baseline）より新しい出来事ではないため確定できない: ${clean(wait.wait_id)}`);
    }
    const changed = await fire(wait, chosen, { note, terminal, isOwn, now, claim });
    if (changed) return { wait: changed, changed: true };
  }
  const current = wait.state === 'waiting' ? await find(wait.wait_id) : wait;
  if (!['triggered', 'resolved'].includes(current.state)) {
    throw new HctError(`取り消し済みの待ちは確定できない: ${clean(current.wait_id)}`);
  }
  if (outcome !== undefined && current.ext?.outcome !== chosen.outcome) {
    throw new HctError(`すでに ${clean(current.ext?.outcome) || '別の結果'} で記録済み: ${clean(current.wait_id)}`);
  }
  const isUnsent = current.state === 'triggered' && !current.ext?.reply && UNSENT.includes(current.ext?.resume?.state);
  const skipped = isUnsent && await isOwn(current)
    ? await delivery(current.wait_id, current.ext.resume.state, undefined, 'ext.resume.state = "skipped"')
    : null;
  return { wait: skipped ?? current, changed: false };
}

export async function answer(id, { outcome, note, claim = token(), now = new Date() }) {
  const { wait, changed } = await confirm(id, { outcome, note, now, claim });
  return { wait, claim: changed ? claim : null };
}

export async function closeQuestion(id, { note, terminal, now = new Date() } = {}) {
  const wait = await find(id);
  if (kindOf(wait) !== 'question' || wait.recurring === true) throw usageError(`質問の待ちではない: ${clean(wait.wait_id)}`);
  if (wait.state === 'waiting') {
    const changed = await fire(wait, chooseEvent(wait, 'answered'), { note, terminal, isOwn: async () => true, now, claim: null, state: 'resolved' });
    if (changed) return { wait: changed, changed: true };
  }
  const current = wait.state === 'waiting' ? await find(wait.wait_id) : wait;
  if (!['triggered', 'resolved'].includes(current.state)) throw new HctError(`取り消し済みの質問には答えを記録できない: ${clean(current.wait_id)}`);
  return { wait: current, changed: false };
}

export async function finish(id, { now = new Date() } = {}) {
  const wait = await find(id);
  refuseWatch(wait);
  if (isRecurringTime(wait)) {
    if (wait.state === 'cancelled') {
      throw new HctError(`取り消し済みの定期予定は次回へ進められない: ${clean(wait.wait_id)}`);
    }
    if (wait.state !== 'triggered') {
      throw new HctError(`再開できる状態の待ちだけを完了にできる（現在: ${clean(wait.state)}）: ${clean(wait.wait_id)}`);
    }
    const nextDue = nextOccurrence(scheduleOf(wait), now.getTime(), dueOf(wait));
    const nextWaitingFor = {
      any: [{ event: KINDS.time.outcomes.reached, ref: `time:${new Date(nextDue).toISOString()}`, actor: KINDS.time.actor }],
    };
    const nextResume = wait.then?.mode === 'propose' ? { state: 'pending' } : undefined;
    const staleBefore = new Date(now.getTime() - SENDING_MS);
    const keep = MAX_TRIGGERED_BY;
    const changed = await move(
      wait.wait_id,
      ['triggered'],
      `${surql`state = "waiting",
        waiting_for = ${nextWaitingFor}, baseline.observed_at = ${now}, updated_at = ${now},
        ext.outcome = NONE, ext.note = NONE, ext.ended_by = NONE, ext.reply = NONE,
        ext.last_done_at = ${now}, ext.run_count = (ext.run_count ?? 0) + 1, ext.resume = ${nextResume}`},
        triggered_by = (IF array::len(triggered_by ?? []) > ${keep} { array::slice(triggered_by, array::len(triggered_by) - ${keep}) } ELSE { triggered_by ?? [] })`,
      surql`AND (ext.resume.state != "sending" OR ext.resume.claimed_at <= ${staleBefore})`,
    );
    if (changed) return { wait: changed, changed: true, recurring: true };
    const current = await find(wait.wait_id);
    if (current.state === 'triggered' && current.ext?.resume?.state === 'sending') {
      throw new HctError(`自動通知を送信中のため、まだ次回へ進められない。送信が終わってからもう一度実行する: ${clean(current.wait_id)}`);
    }
    if (current.state === 'waiting' && (current.ext?.run_count ?? 0) > (wait.ext?.run_count ?? 0)) {
      return { wait: current, changed: false, recurring: true };
    }
    if (current.state === 'cancelled') {
      throw new HctError(`取り消し済みの定期予定は次回へ進められない: ${clean(current.wait_id)}`);
    }
    throw new HctError(`再開できる状態の待ちだけを完了にできる（現在: ${clean(current.state)}）: ${clean(current.wait_id)}`);
  }
  const changed = await move(wait.wait_id, ['triggered'], surql`state = "resolved", updated_at = ${now}`);
  if (changed) return { wait: changed, changed: true, recurring: false };
  const current = await find(wait.wait_id);
  if (current.state !== 'resolved') {
    throw new HctError(`再開できる状態の待ちだけを完了にできる（現在: ${clean(current.state)}）: ${clean(current.wait_id)}`);
  }
  return { wait: current, changed: false, recurring: false };
}

export async function cancel(id, { now = new Date() } = {}) {
  const wait = await find(id);
  const changed = await move(wait.wait_id, ['waiting', 'triggered'], surql`state = "cancelled", updated_at = ${now}`);
  if (changed) return { wait: changed, changed: true };
  const current = await find(wait.wait_id);
  if (current.state !== 'cancelled') {
    throw new HctError(`完了済みの待ちは取り消せない: ${clean(current.wait_id)}`);
  }
  return { wait: current, changed: false };
}
