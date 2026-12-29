import { autoCloseCompleted } from './auto-close.mjs';
import {
  chooseEnding, judgeCommit, judgeOwnReview, judgePullRequest, judgeRelease, judgeReleasePullRequest, judgeRun, lastReview, millis, newTags, tagCommit, tagRuns, tagTime,
} from './endings.mjs';
import { collectFileReports } from './file-report.mjs';
import { createGitHub } from './github.mjs';
import { dueOf, endingsOf, githubTarget } from './kinds.mjs';
import { MIN_DELIVERY_MS, SEND_LIMIT_MS, deliver } from './resume.mjs';
import { revive } from './revive.mjs';
import { readChecks, writeChecks } from './status.mjs';
import { clean } from './text.mjs';
import { describeArrival } from './time.mjs';
import { findRelease, isWaiting, listPending, trigger } from './waits.mjs';

const CHECK_LIMIT_MS = 60_000;
const DELIVERY_LIMIT_MS = 60_000;
const SERVICE_LIMIT_MS = 240_000;
const SPARE_MS = 10_000;
const LAST_DELIVERY_MS = SERVICE_LIMIT_MS - MIN_DELIVERY_MS - SPARE_MS;
const RESTORE_START_MS = 75_000;
const REGISTER_LIMIT_MS = 10_000;
const RETRY_MS = 90_000;
const RETRY_MAX_MS = 30 * 60_000;
const PAUSE_MAX_MS = 10 * 60_000;
const LIMITED_MS = 10 * 60_000;
const SLOW_MS = 30 * 60_000;
const OLD_MS = 24 * 60 * 60_000;
const OLD_INTERVAL_MS = 10 * 60_000;
const MAX_TAGS = 5;

const problem = reason => ({ error: { reason, everyone: false, limited: false } });
const endedBefore = ({ outcome }) => `登録前に終わっていた（${outcome}）。hct ok か hct cancel で片付ける`;
const later = (failures, limit) => Math.min(RETRY_MS * 2 ** Math.min(failures - 1, 10), limit);

async function inspect(target, answer, { github, now, baseline, previous: { seen, looked, tags: remembered } = {}, registering }) {
  if (target.part === 'run') {
    const { value, error } = await github.run(target);
    return error ? { error } : { ...judgeRun(value, baseline), facts: { run_attempt: value.run_attempt } };
  }
  if (answer.error) return answer;
  const { value, viewer } = answer;

  if (target.part === 'pr') {
    const pr = value.pullRequest;
    if (!pr) return problem('見つからないか、権限がない');
    const facts = { pr_state: pr.state === 'OPEN' ? 'open' : undefined, review_id: lastReview(pr), head_sha: pr.headRefOid };
    if (target.kind === 'pr') return { ...judgePullRequest(pr, viewer, baseline), facts };
    if (target.kind === 'review') return { ...judgeOwnReview(pr, viewer, baseline), facts };
    if (pr.state !== 'MERGED') return { ...judgeReleasePullRequest(pr, [], { now, baseline }), facts };
    if (!pr.mergeCommit?.oid) return problem('マージコミットを確認できない');
    const runs = await github.runs(target, pr.mergeCommit.oid);
    return runs.error ? runs : { ...judgeReleasePullRequest(pr, runs.value, { now, baseline }), facts };
  }

  if (target.kind === 'ci') {
    const pr = value.pullRequest;
    const commit = { head: pr?.commits?.nodes?.[0]?.commit, commit: value.object, branch: value.ref?.target }[target.part];
    if (!commit?.oid) return problem(target.part === 'branch' ? 'ブランチが見つからない' : '見つからないか、権限がない');
    if (pr && pr.headRefOid !== commit.oid) return { endings: [], notice: '最新のコミットの反映待ち' };
    const whole = await github.complete(target, commit);
    if (whole.error) return whole;
    return { ...judgeCommit(whole.value, { now, baseline, since: millis(pr?.createdAt) }), facts: { head_sha: commit.oid } };
  }

  const wildcard = target.part === 'tags';
  const listed = wildcard ? value.refs?.nodes : [value.ref].filter(Boolean);
  if (!Array.isArray(listed)) return problem('GitHub の応答を読み取れない');
  const facts = wildcard ? { tags: listed.map(tag => tag.name) } : { tag_sha: listed.length === 0 ? '' : tagCommit(listed[0]) ?? undefined };
  const isRegistered = !wildcard || registering || Array.isArray(baseline.tags);
  const prefix = target.tag.slice(0, -1);
  const memory = isRegistered ? undefined : remembered ?? {
    names: facts.tags,
    open: facts.tags.filter(name => name.startsWith(prefix)).slice(0, MAX_TAGS),
  };
  const matching = wildcard ? newTags(listed, target.tag, memory ? { tags: memory.names } : baseline).reverse() : listed;
  const fresh = matching.toSorted((a, b) => (looked?.[a.name] ?? 0) - (looked?.[b.name] ?? 0)).slice(0, MAX_TAGS);
  const uncertain = memory ? listed.filter(tag => memory.open.includes(tag.name)) : [];
  const observed = millis(baseline.observed_at);
  const known = memory?.names ?? baseline.tags;
  const isNewTag = (tag, sha) => (wildcard
    ? matching.includes(tag) && Array.isArray(known) && known.length < 100
    : typeof baseline.tag_sha === 'string' && baseline.tag_sha !== sha);
  const endings = [];
  const notices = [];
  const unknown = [];
  const settled = new Set();
  const nextSeen = Object.fromEntries(matching.map(({ name }) => [name, seen?.[name] ?? now]));
  const nextLooked = Object.fromEntries(matching.filter(({ name }) => looked?.[name]).map(({ name }) => [name, looked[name]]));
  const keep = () => ({
    seen: { ...seen, ...nextSeen },
    looked: wildcard ? nextLooked : undefined,
    tags: memory && { ...memory, open: memory.open.filter(name => !settled.has(name)) },
  });
  for (const tag of [...fresh, ...uncertain]) {
    if (matching.includes(tag)) nextLooked[tag.name] = now;
    const sha = tagCommit(tag);
    if (!sha) return { ...problem('タグのコミットを確認できない'), ...keep() };
    const runs = await github.runs(target, sha);
    if (runs.error) return { ...runs, ...keep() };
    if (uncertain.includes(tag) && !(tagTime(tag) > observed)) {
      const started = tagRuns(runs.value, tag.name).map(run => millis(run.created_at));
      const published = started.length > 0 ? null : await github.publishedAt(target, tag.name);
      if (published?.error) return { ...published, ...keep() };
      const created = published ? millis(published.value) : Math.min(...started);
      if (!(created > observed)) {
        if (Number.isFinite(created)) settled.add(tag.name);
        else unknown.push(clean(tag.name));
        continue;
      }
    }
    nextSeen[tag.name] = seen?.[tag.name] ?? now;
    const ref = `release:${target.owner}/${target.name}@${tag.name}`;
    const isNew = isNewTag(tag, sha);
    const judge = recorded => judgeRelease(runs.value, { sha, tag: tag.name, since: nextSeen[tag.name], now, after: observed, recorded, isNew });
    const first = judge(null);
    const recorded = first.idle ? await findRelease(ref, sha, { after: isNew ? observed : undefined }) : null;
    const result = recorded ? judge(recorded) : first;
    if (result.error) return { ...result, ...keep() };
    if (result.notice) notices.push(result.notice);
    endings.push(...result.endings.map(ending => ({
      ...ending,
      ref,
      note: `${wildcard ? `${tag.name}: ` : ''}${ending.note}`,
    })));
  }
  if (unknown.length > 0) notices.push(`登録時のタグが不明。${unknown.join('・')} が新しければ hct ok`);
  return { endings, notice: notices[0] ?? '', facts, ...keep(), seen: nextSeen };
}

async function examine(entries, github, now, onResult, { registering = false } = {}) {
  const asked = new Map();
  for (const { target } of entries) if (target.part !== 'run') asked.set(JSON.stringify({ ...target, kind: null }), target);
  const answers = await github.ask([...asked.values()]);
  const found = new Map([...asked.keys()].map((key, index) => [key, answers[index]]));
  for (const { wait, target, previous } of entries) {
    const baseline = wait.baseline && typeof wait.baseline === 'object' ? wait.baseline : {};
    const result = await inspect(target, found.get(JSON.stringify({ ...target, kind: null })), { github, now, baseline, previous, registering });
    await onResult(wait, result, baseline);
  }
}

const accepting = wait => {
  const leaves = new Map(endingsOf(wait).map(({ outcome, leaf }) => [outcome, leaf]));
  return { leaves, accepts: ending => leaves.has(ending.outcome) };
};

export async function inspectBeforeWait(wait, { run, now = Date.now, limit = REGISTER_LIMIT_MS } = {}) {
  const target = githubTarget(wait);
  if (!target) return { status: 'unsupported' };
  const github = createGitHub({ run, now, deadline: now() + limit });
  let outcome = null;
  await examine([{ wait, target }], github, now(), (_, result) => { outcome = result; }, { registering: true });
  if (outcome.error) return { status: 'unknown', reason: outcome.error.reason };
  const { accepts } = accepting(wait);
  const ended = outcome.endings.filter(ending => ending.level && accepts(ending)).sort((a, b) => a.time - b.time)[0];
  if (ended) return { status: 'ended', ending: ended };
  const existing = target.part === 'tags' ? outcome.facts.tags.find(name => name.startsWith(target.tag.slice(0, -1))) : undefined;
  return { status: 'open', notice: outcome.notice, facts: outcome.facts ?? {}, existing };
}

async function triggerDue(pending, now) {
  const reached = [];
  for (const [index, wait] of pending.entries()) {
    const due = dueOf(wait);
    const at = now();
    if (wait.state !== 'waiting' || due === null || due > at) continue;
    const [{ outcome, leaf }] = endingsOf(wait);
    const note = describeArrival(due, at);
    const changed = await trigger(wait, { outcome, leaf, time: due, key: ['time'], note }, { now: new Date(at) });
    if (!changed) continue;
    pending[index] = changed;
    reached.push({ id: wait.wait_id, outcome, note });
  }
  return reached;
}

const isUnsent = wait => wait.state === 'triggered' && wait.ext?.resume?.state === 'pending';

async function checkGitHub({ began, before, checks, watched, pending, report, scheduled, run, now }) {
  const paused = began < before.pause && (scheduled || before.limited);
  const due = paused ? [] : watched
    .map(entry => ({ ...entry, previous: checks.waits[entry.wait.wait_id] ?? {} }))
    .filter(({ previous: { next = 0 } }) => !scheduled || began >= next)
    .sort((a, b) => (a.previous.at ?? 0) - (b.previous.at ?? 0));
  if (paused) report.error = before.error;

  if (due.length > 0) {
    const github = createGitHub({ run, now, deadline: now() + CHECK_LIMIT_MS, ...(before.failures > 0 ? { batch: 1 } : {}) });
    await examine(due, github, began, async (wait, result, baseline) => {
      const id = wait.wait_id;
      const previous = checks.waits[id] ?? {};
      const memory = { seen: result.seen ?? previous.seen, looked: result.looked ?? previous.looked, tags: result.tags ?? previous.tags };
      if (result.error) {
        if (result.error.skipped || result.error.everyone) {
          if (memory.seen || memory.tags) checks.waits[id] = { ...previous, ...memory };
          return;
        }
        const failures = (previous.failures ?? 0) + 1;
        checks.waits[id] = { at: previous.at, ...memory, failures, error: result.error.reason, next: began + later(failures, RETRY_MAX_MS) };
        report.unresolved.push({ id, reason: result.error.reason });
        return;
      }
      report.checked += 1;
      const { leaves, accepts } = accepting(wait);
      const { chosen, before: old } = chooseEnding(result.endings, baseline, accepts);
      if (chosen) {
        const changed = await trigger(wait, { ...chosen, leaf: leaves.get(chosen.outcome) }, { now: new Date(now()) });
        if (changed) {
          delete checks.waits[id];
          report.triggered.push({ id, outcome: chosen.outcome });
          if (changed.ext?.resume?.state === 'pending') pending.push(changed);
        } else if (await isWaiting(id)) {
          checks.waits[id] = { at: began, ...memory, notice: endedBefore(chosen), next: 0 };
        } else delete checks.waits[id];
        return;
      }
      const slow = (Boolean(old) && githubTarget(wait).part !== 'tags') || result.slow === true;
      const aged = began - millis(wait.created_at) > OLD_MS;
      checks.waits[id] = {
        at: began,
        ...memory,
        notice: old ? endedBefore(old) : result.notice || undefined,
        next: slow ? began + SLOW_MS : aged ? began + OLD_INTERVAL_MS : 0,
      };
    });
    const { halted } = github;
    checks.ran = began;
    checks.error = halted?.reason ?? '';
    checks.limited = halted?.limited === true;
    checks.failures = halted ? before.failures + 1 : 0;
    checks.pause = 0;
    if (halted) {
      const fallback = now() + (halted.limited ? LIMITED_MS : later(checks.failures, PAUSE_MAX_MS));
      checks.pause = halted.until > now() ? Math.min(halted.until, now() + 60 * 60_000) : fallback;
      report.error = halted.reason;
    }
  } else if (watched.length > 0) {
    checks.ran = began;
  } else if (before.error) {
    Object.assign(checks, { error: '', failures: 0, pause: before.limited ? before.pause : 0 });
  }
}

export async function check({ scheduled = false, run, now = Date.now, send = deliver, restore = revive, collect = collectFileReports, autoClose = autoCloseCompleted, list = listPending, startedAt = now() } = {}) {
  const began = now();
  const pending = await list();
  const before = readChecks();
  const report = { checked: 0, triggered: [], unresolved: [], resumed: [], restored: [], error: null };
  const watched = pending.filter(wait => wait.state === 'waiting').map(wait => ({ wait, target: githubTarget(wait) })).filter(({ target }) => target);
  const checks = {
    ...before,
    waits: Object.fromEntries(watched.flatMap(({ wait }) => (before.waits[wait.wait_id] ? [[wait.wait_id, before.waits[wait.wait_id]]] : []))),
    resumes: Object.fromEntries(pending.flatMap(({ wait_id: id }) => (before.resumes[id] ? [[id, before.resumes[id]]] : []))),
  };

  report.triggered.push(...await triggerDue(pending, now));
  const plain = ({ ran, ...rest }) => JSON.stringify(rest);
  const save = () => {
    if (watched.length > 0 || plain(checks) !== plain(before)) writeChecks(checks);
  };
  const lastStart = startedAt + LAST_DELIVERY_MS;
  const options = { now, deadline: startedAt + SEND_LIMIT_MS, used: new Set() };
  const onTime = pending.filter(wait => isUnsent(wait) && dueOf(wait) !== null);
  const deliverAll = (waits, until, priority = []) => waits.length ? send(waits, { ...options, until, priority }) : [];
  const afterGitHub = async () => {
    await checkGitHub({ began, before, checks, watched, pending, report, scheduled, run, now });
    save();
    let collected = { entries: [], moved: [] };
    try {
      collected = await collect({ now, deadline: Math.min(now() + DELIVERY_LIMIT_MS, lastStart) });
    } catch {
      collected = { entries: [], moved: [] };
    }
    const entries = collected.entries ?? [];
    if (entries.length > 0) report.reports = entries;
    for (const wait of collected.moved ?? []) {
      report.triggered.push({ id: wait.wait_id, outcome: wait.ext?.outcome ?? 'done' });
      const existing = pending.findIndex(other => other.wait_id === wait.wait_id);
      if (existing >= 0) pending[existing] = wait;
      else if (isUnsent(wait)) pending.push(wait);
    }
    return deliverAll(pending.filter(wait => isUnsent(wait) && dueOf(wait) === null), Math.min(now() + DELIVERY_LIMIT_MS, lastStart), onTime);
  };
  const batches = await Promise.all([deliverAll(onTime, startedAt + DELIVERY_LIMIT_MS), afterGitHub()]);
  report.resumed = batches.flat();
  const undelivered = pending.filter(wait => isUnsent(wait) && report.resumed.some(({ id, state }) => id === wait.wait_id && state === 'pending'));
  const revived = await restore(undelivered, {
    now, startBy: startedAt + RESTORE_START_MS, confirmBy: lastStart, previous: before.resumes, isPatient: scheduled,
  });
  const retries = new Map(revived.results.map(({ id, failures, next }) => [id, { failures, next }]));
  const replace = results => {
    report.resumed = [...report.resumed.filter(({ id }) => !results.some(other => other.id === id)), ...results];
  };
  replace(revived.results.map(({ id, state, reason }) => ({ id, state, reason })));
  if (revived.restored) report.restored.push(revived.restored);
  if (revived.ready) {
    const ready = revived.ready.toSorted((a, b) => Number(dueOf(a) === null) - Number(dueOf(b) === null));
    replace(await deliverAll(ready, lastStart));
  }
  if (report.resumed.length > 0) {
    checks.resumes = Object.fromEntries(report.resumed.filter(({ state }) => state === 'pending').map(({ id, reason }) => [id, { reason, ...retries.get(id) }]));
    save();
  }
  const closed = await autoClose({ now }).catch(() => ({ released: [] }));
  const released = (closed?.released ?? []).map(({ slug }) => slug);
  if (released.length > 0) report.released = released;
  return report;
}

const RESUMES = { sent: '指示を送った', pending: '指示は未送信', unknown: '指示が届いたか不明' };

function deliveryCategory(reason) {
  switch (reason) {
    case 'hc が動いていない': return 'hc が動いていない';
    case 'hc に接続できない': return 'hc 接続失敗';
    case '送信用の hc を起動できない': return 'hc 起動失敗';
    case '送信を待つ時間が足りない': return '送信前の時間不足';
    case '同じ宛先の順番待ち': return '順番待ち';
    case 'hc の送信応答が時間切れ': return '応答時間切れ';
    case '送信中に hc との接続が切れた': return '送信中の切断';
    case 'hc の送信応答を読み取れない': return '応答形式不明';
    case 'hc が送信エラーを返した': return '送信エラー';
    default: return '宛先の確認・席の復元など';
  }
}

export function formatCheckOutput(report, { scheduled = false } = {}) {
  const sent = report.resumed.filter(({ state }) => state === 'sent').length;
  const released = report.released ?? [];
  const reports = report.reports ?? [];
  const reportOnly = reports.filter(({ status }) => status === 'report').length;
  const reportDone = reports.filter(({ done }) => done === 'done').length;
  const reportPending = reports.filter(({ status, done }) => status === 'invalid' || status === 'unconfirmed' || done === 'pending').length;
  const counts = [
    `確認 ${report.checked}件`,
    `終了 ${report.triggered.length}件`,
    `確認できない ${report.unresolved.length}件`,
    `再開の指示 ${sent}件`,
    ...(report.restored.length > 0 ? [`席の作り直し ${report.restored.length}件`] : []),
    ...(released.length > 0 ? [`解放 ${released.length}件`] : []),
    ...(reportOnly > 0 ? [`結果の報告 ${reportOnly}件`] : []),
    ...(reportDone > 0 ? [`作業完了 ${reportDone}件`] : []),
    ...(reportPending > 0 ? [`結果処理の保留 ${reportPending}件`] : []),
  ].join(' ・ ');
  if (scheduled) {
    if (report.triggered.length + report.unresolved.length + report.resumed.length + report.restored.length + released.length + reports.length === 0 && !report.error) {
      return '';
    }
    const failures = new Map();
    for (const { state, reason } of report.resumed) {
      if (state === 'sent') continue;
      const label = `${RESUMES[state]}（${deliveryCategory(reason)}）`;
      failures.set(label, (failures.get(label) ?? 0) + 1);
    }
    const details = Array.from(failures, ([label, count]) => `${label} ${count}件`);
    return `${[counts, ...details, report.error && 'GitHub の確認に失敗'].filter(Boolean).join(' ・ ')}\n`;
  }
  const reportLines = reports.flatMap(({ slug, status, markerStatus, done, reason, doneReason }) => {
    if (status === 'invalid') return [`  報告マーカーを使えない: ${clean(slug)}（${clean(reason)}）`];
    if (status === 'unconfirmed') {
      const recover = markerStatus === 'done'
        ? `hct result ${clean(slug)} で確認し、完了なら hct done ${clean(slug)}`
        : `hct result ${clean(slug)} で確認し、必要なら hct report <ファイル> --slug ${clean(slug)} で記録`;
      return [`  報告マーカーを確認できない: ${clean(slug)}（${clean(reason)}。${recover}）`];
    }
    if (status === 'report') return [`  結果報告を確認した: ${clean(slug)}`];
    if (done === 'done') return [`  作業完了を記録した: ${clean(slug)}`];
    if (done === 'pending') return [`  作業完了は未記録: ${clean(slug)}${doneReason ? `（${clean(doneReason)}）` : ''}`];
    return [];
  });
  return [
    counts,
    ...(report.error ? [`GitHub を確認できない: ${report.error}`] : []),
    ...report.triggered.map(({ id, outcome, note }) => `  再開できる: ${clean(id)}（${note ?? outcome}）`),
    ...report.unresolved.map(({ id, reason }) => `  確認できない: ${clean(id)}（${reason}）`),
    ...report.restored.map(slug => `  席を作り直した: ${slug}`),
    ...released.map(slug => `  完了後に解放した: ${slug}（復元: hct up --restore ${slug}）`),
    ...report.resumed.map(({ id, state, reason }) => `  ${RESUMES[state]}: ${clean(id)}${reason ? `（${reason}）` : ''}`),
    ...reportLines,
    '',
  ].join('\n');
}
