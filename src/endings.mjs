import { clean } from './text.mjs';

export const SETTLE_MS = 60_000;
export const NO_RUN_MS = 10 * 60_000;

const FAILED = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);
const CANCELLED = new Set(['CANCELLED', 'STALE']);
const PASSED = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
const COMMIT_EVENTS = new Set(['push', 'pull_request', 'pull_request_target', 'merge_group']);
const MANAGED_EVENT = 'dynamic';
export const RELEASE_EVENTS = ['push', 'create', 'release'];
const TRUSTED = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const REVIEWS = { APPROVED: 'approved', CHANGES_REQUESTED: 'changes' };

export const millis = value => (value === null || value === undefined ? NaN : new Date(value).getTime());
const short = sha => String(sha).slice(0, 7);
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const waiting = (notice = '', extra = {}) => ({ endings: [], notice, ...extra });
const unreadable = { error: { reason: 'GitHub の応答を読み取れない', everyone: false, limited: false } };

const conclusionOf = item => String(item.conclusion ?? '').toUpperCase();
const isSkipped = item => conclusionOf(item) === 'SKIPPED';

function latest(items, keyOf, orderOf) {
  const compare = (a, b) => isSkipped(a) - isSkipped(b) || orderOf(b)[0] - orderOf(a)[0] || orderOf(b)[1] - orderOf(a)[1];
  return [...Map.groupBy(items, item => JSON.stringify(keyOf(item))).values()].map(group => group.toSorted(compare)[0]);
}

function replacements(items, keyOf, orderOf, isEmpty = isSkipped) {
  const groups = Map.groupBy(items, item => JSON.stringify(keyOf(item)));
  return item => {
    const [time, id] = orderOf(item);
    return groups.get(JSON.stringify(keyOf(item))).filter(other => {
      const [otherTime, otherId] = orderOf(other);
      return !isEmpty(other) && (otherTime > time || (otherTime === time && otherId > id));
    });
  };
}

function verdict(conclusions) {
  if (!conclusions.every(value => FAILED.has(value) || CANCELLED.has(value) || PASSED.has(value))) return null;
  if (conclusions.some(value => FAILED.has(value))) return 'failed';
  return conclusions.some(value => CANCELLED.has(value)) ? 'cancelled' : 'passed';
}

const tally = (conclusions, unit) => {
  const failed = conclusions.filter(value => FAILED.has(value)).length;
  const cancelled = conclusions.filter(value => CANCELLED.has(value)).length;
  return [`${unit} ${conclusions.length}件`, failed > 0 && `失敗 ${failed}件`, cancelled > 0 && `取消 ${cancelled}件`].filter(Boolean).join('、');
};

function closing(pr, baseline) {
  if (pr.state === 'MERGED') {
    return { outcome: 'merged', time: millis(pr.mergedAt), level: true, tie: baseline.pr_state === 'open', key: ['merged', pr.mergeCommit?.oid ?? null] };
  }
  if (pr.state === 'CLOSED') {
    return { outcome: 'closed', time: millis(pr.closedAt), level: true, tie: baseline.pr_state === 'open', key: ['closed', pr.closedAt] };
  }
  return null;
}

function reviewEndings(pr, baseline, counts) {
  return (pr.reviews?.nodes ?? []).filter(review => Object.hasOwn(REVIEWS, review.state) && counts(review)).map(review => ({
    outcome: REVIEWS[review.state],
    time: millis(review.submittedAt),
    level: false,
    tie: Number.isSafeInteger(baseline.review_id) && review.databaseId > baseline.review_id,
    key: ['review', review.databaseId],
    payload: { url: review.url },
  }));
}

export const lastReview = pr => Math.max(0, ...(pr.reviews?.nodes ?? []).map(review => review.databaseId).filter(Number.isSafeInteger));

const GITHUB_ACTIONS_BOT = 'github-actions';
const HUMAN_ACTORS = new Set(['User', 'EnterpriseUserAccount']);
const ACTOR_LABELS = { human: '人間', ci: 'CI', bot: 'Bot', unknown: '不明' };
const COMMENT_SOURCES = { issue_comment: 'PR コメント', review: 'レビュー本文', review_comment: 'コードコメント' };
const SAFE_GITHUB_URL = /^https:\/\/github\.com\/[^\s]+$/;

const maxId = items => Math.max(0, ...(items ?? []).map(item => item?.databaseId).filter(Number.isSafeInteger));

export const commentBaseline = data => ({
  issue_comment_id: maxId(data?.comments),
  review_id: maxId(data?.reviews),
  review_comment_id: maxId(data?.reviewComments),
});

export function classifyCommentActor(author, ciActors = []) {
  const login = typeof author?.login === 'string' ? author.login.trim() : '';
  if (!author || !login || same(login, 'ghost')) return 'unknown';
  const configured = new Set((ciActors ?? []).map(actor => actor.toLowerCase()));
  if (author.__typename === 'Bot') {
    const lower = login.toLowerCase();
    return lower === GITHUB_ACTIONS_BOT || configured.has(lower) || configured.has(`${lower}[bot]`) ? 'ci' : 'bot';
  }
  if (HUMAN_ACTORS.has(author.__typename)) {
    return configured.has(login.toLowerCase()) ? 'ci' : 'human';
  }
  return 'unknown';
}

const isSelfActor = (author, viewer) => HUMAN_ACTORS.has(author?.__typename) && same(author?.login, viewer);
const matchesCommentFilter = (actorKind, filter) => (filter === 'all' ? true : actorKind === filter);
const safeUrl = url => (typeof url === 'string' && SAFE_GITHUB_URL.test(url) && clean(url) === url ? url : undefined);
const displayAuthor = author => {
  const login = typeof author?.login === 'string' ? clean(author.login) : '';
  if (!login || same(login, 'ghost')) return null;
  return author.__typename === 'Bot' && !login.toLowerCase().endsWith('[bot]') ? `${login}[bot]` : login;
};

function commentNote({ actorKind, author, source, url }) {
  const who = author ? `${ACTOR_LABELS[actorKind]}（${author}）` : ACTOR_LABELS[actorKind];
  return [who + 'の' + COMMENT_SOURCES[source], url].filter(Boolean).join(' ');
}

export function judgePullRequestComments(pr, data, viewer, baseline = {}, comments = { from: 'all' }) {
  if (typeof viewer !== 'string' || !viewer) return unreadable;
  if (!data || !Array.isArray(data.comments) || !Array.isArray(data.reviews) || !Array.isArray(data.reviewComments)) return unreadable;
  const from = comments?.from ?? 'all';
  const ciActors = comments?.ci_actors ?? [];
  const endings = [];
  const collect = (items, { source, keyType, timeOf, baselineKey, accept = () => true }) => {
    for (const item of items) {
      if (!item || !Number.isSafeInteger(item.databaseId) || !accept(item)) continue;
      if (isSelfActor(item.author, viewer)) continue;
      const actorKind = classifyCommentActor(item.author, ciActors);
      if (!matchesCommentFilter(actorKind, from)) continue;
      const time = millis(timeOf(item));
      if (!Number.isFinite(time)) continue;
      const url = safeUrl(item.url);
      const author = displayAuthor(item.author);
      endings.push({
        outcome: 'commented',
        time,
        level: false,
        tie: Number.isSafeInteger(baseline[baselineKey]) && item.databaseId > baseline[baselineKey],
        key: ['comment', keyType, item.databaseId],
        note: commentNote({ actorKind, author, source, url }),
        payload: {
          ...(url ? { url } : {}),
          comment_kind: source,
          actor_kind: actorKind,
          ...(author ? { author } : {}),
          filter: from,
        },
      });
    }
  };
  collect(data.comments, {
    source: 'issue_comment',
    keyType: 'issue',
    timeOf: item => item.createdAt,
    baselineKey: 'issue_comment_id',
  });
  collect(data.reviews, {
    source: 'review',
    keyType: 'review',
    timeOf: item => item.submittedAt,
    baselineKey: 'review_id',
    accept: item => item.state !== 'PENDING' && typeof item.body === 'string' && item.body.trim().length > 0,
  });
  collect(data.reviewComments, {
    source: 'review_comment',
    keyType: 'review_comment',
    timeOf: item => {
      const created = millis(item.createdAt);
      const submitted = millis(item.pullRequestReview?.submittedAt);
      return Number.isFinite(submitted) && (!Number.isFinite(created) || submitted > created) ? submitted : created;
    },
    baselineKey: 'review_comment_id',
    accept: item => item.state !== 'PENDING' && item.pullRequestReview?.state !== 'PENDING',
  });
  const end = closing(pr, baseline);
  if (end) endings.push(end);
  return { endings, notice: '' };
}

export function judgePullRequest(pr, viewer, baseline = {}) {
  const end = closing(pr, baseline);
  const reviews = reviewEndings(pr, baseline, ({ author, authorAssociation, authorCanPushToRepository }) => (
    author?.__typename === 'User' && !same(author.login, pr.author?.login) && !same(author.login, viewer)
    && (authorCanPushToRepository === true || TRUSTED.has(authorAssociation))));
  return { endings: [...reviews, ...(end ? [end] : [])], notice: '' };
}

export function judgeOwnReview(pr, viewer, baseline = {}) {
  if (typeof viewer !== 'string' || !viewer) return unreadable;
  const endings = reviewEndings(pr, baseline, ({ author }) => author?.__typename === 'User' && same(author.login, viewer));
  if (same(pr.author?.login, viewer)) return waiting('自分の PR には承認を付けられないため hct ok で記録する', { slow: true });
  const ended = { MERGED: 'マージ済み', CLOSED: 'クローズ済み' }[pr.state];
  return { endings, notice: ended ? `PR は${ended}。hct ok か hct cancel で片付ける` : '', slow: Boolean(ended) };
}

export function judgeCommit({ oid, contexts, suites }, { now, baseline = {}, since = NaN }) {
  const workflows = suites.filter(suite => COMMIT_EVENTS.has(suite.workflowRun?.event));
  const origin = new Map(suites.map(suite => [suite.databaseId, suite.workflowRun]));
  const all = contexts.filter(context => context.__typename === 'CheckRun');
  const runsOf = Map.groupBy(all, run => run.checkSuite?.databaseId);
  const replacing = replacements(
    workflows,
    suite => [suite.workflowRun.workflow?.databaseId, suite.workflowRun.event, suite.branch?.name],
    suite => [millis(suite.createdAt), suite.databaseId],
    suite => {
      const own = runsOf.get(suite.databaseId) ?? [];
      return isSkipped(suite) || (suite.status === 'COMPLETED' && own.length > 0 && own.every(isSkipped));
    },
  );
  const bare = [];
  const runs = latest(
    all.filter(run => [undefined, MANAGED_EVENT].includes(origin.get(run.checkSuite?.databaseId)?.event)),
    run => {
      const workflow = origin.get(run.checkSuite?.databaseId);
      return [run.checkSuite?.app?.slug, workflow?.event, workflow?.workflow?.databaseId, run.name];
    },
    run => [millis(run.startedAt) || 0, run.databaseId],
  );
  for (const suite of workflows) {
    const own = runsOf.get(suite.databaseId) ?? [];
    const newer = replacing(suite);
    if (newer.length > 0 && own.length === 0) continue;
    const isSuperseded = newer.length > 0 && CANCELLED.has(suite.conclusion);
    const successors = newer.flatMap(({ databaseId }) => runsOf.get(databaseId) ?? []);
    const replaced = new Set(successors.filter(run => !isSkipped(run)).map(run => run.name));
    const skipped = new Set(successors.filter(isSkipped).map(run => run.name));
    const isLost = run => FAILED.has(run.conclusion) || (CANCELLED.has(run.conclusion) && skipped.has(run.name));
    if (own.length === 0) bare.push(suite);
    else runs.push(...own.filter(run => !replaced.has(run.name) && (!isSuperseded || isLost(run))));
  }
  const statuses = contexts.filter(context => context.__typename === 'StatusContext');
  if (runs.length + statuses.length + bare.length === 0) return waiting(`チェックがまだない（${short(oid)}）`);

  const isUnfinished = item => item.status !== 'COMPLETED';
  if (workflows.some(isUnfinished) || runs.some(isUnfinished) || statuses.some(({ state }) => ['PENDING', 'EXPECTED'].includes(state))) return waiting();
  const finished = Math.max(
    ...runs.map(run => millis(run.completedAt ?? run.startedAt)),
    ...statuses.map(status => millis(status.createdAt)),
    ...bare.map(suite => millis(suite.updatedAt)),
  );
  const conclusions = [...runs.map(run => run.conclusion), ...statuses.map(status => status.state), ...bare.map(suite => suite.conclusion)];
  const outcome = verdict(conclusions);
  if (!outcome || !Number.isFinite(finished)) return unreadable;
  const began = Math.min(...[...all.map(run => run.checkSuite), ...suites, ...statuses].map(item => millis(item?.createdAt)).filter(Number.isFinite));
  const settled = Math.max(...[began, since].filter(Number.isFinite)) + SETTLE_MS;
  const time = Math.max(finished, settled);
  if (now < time) return waiting();
  return waiting('', {
    endings: [{
      outcome,
      time,
      level: true,
      tie: baseline.head_sha === oid,
      key: ['checks', oid, finished, ...[...runs, ...bare].map(item => item.databaseId).sort((a, b) => a - b), ...statuses.map(status => status.id).sort()],
      note: `${short(oid)}: ${tally(conclusions, 'チェック')}`,
      payload: { head_sha: oid },
    }],
  });
}

const isDone = run => run.status === 'completed';
const validRun = run => Number.isSafeInteger(run?.id) && typeof run.status === 'string' && Number.isFinite(millis(run.created_at)) && Number.isFinite(millis(run.updated_at));

export function judgeRun(run, baseline = {}) {
  if (!validRun(run)) return unreadable;
  if (!isDone(run)) return waiting();
  const outcome = verdict([conclusionOf(run)]);
  if (!outcome) return unreadable;
  return waiting('', {
    endings: [{
      outcome,
      time: millis(run.updated_at),
      level: true,
      tie: baseline.run_attempt === run.run_attempt,
      key: ['run', run.id, run.run_attempt],
      note: `${run.run_attempt > 1 ? `${run.run_attempt} 回目の実行` : ''}`,
      payload: { head_sha: run.head_sha },
    }],
  });
}

export const tagRuns = (runs, tag) => runs.filter(run => RELEASE_EVENTS.includes(run.event) && run.head_branch === tag);

function releaseRuns(runs, tag, after, recorded) {
  const roots = runs.filter(run => RELEASE_EVENTS.includes(run.event));
  const tagged = tag ? tagRuns(roots, tag) : [];
  if (tagged.length > 0 || !tag) return { started: tag ? tagged : roots, isDated: true };
  const changedSince = time => roots.filter(run => !isDone(run) || millis(run.updated_at) > time);
  const started = changedSince(after);
  const isRerun = started.length === 0 && recorded !== null && changedSince(millis(recorded.time)).length > 0;
  return { started: isRerun ? roots : started, isDated: isRerun };
}

export function judgeRelease(runs, { sha, since, now, tag = null, after = -Infinity, recorded = null, isNew = false }) {
  if (!runs.every(validRun) || !Number.isFinite(since)) return unreadable;
  const { started, isDated } = releaseRuns(runs, tag, after, recorded);
  const payload = { head_sha: sha, tag: tag ?? undefined };
  if (started.length === 0) {
    if (recorded) {
      return waiting('', { endings: [{ outcome: recorded.outcome, time: millis(recorded.time), level: true, once: true, key: ['recorded', recorded.event_id], recorded: recorded.event_id, note: '記録済みの完了', payload }] });
    }
    const time = since + NO_RUN_MS;
    if (now < time) return waiting('Actions の開始待ち', { idle: true });
    return waiting('', { idle: true, endings: [{ outcome: 'published', time, level: true, once: true, key: ['no-runs', sha, tag, ...(isNew ? [since] : [])], note: 'Actions の実行なし', payload }] });
  }
  if (!started.every(isDone)) return waiting();
  const replacing = replacements(started, run => [run.workflow_id, run.event, run.head_branch], run => [millis(run.created_at), run.id]);
  const members = started.filter(run => replacing(run).length === 0);
  const conclusions = members.map(conclusionOf);
  const result = verdict(conclusions);
  if (!result) return unreadable;
  const time = Math.max(...members.map(run => millis(run.updated_at)), isDated ? -Infinity : since) + SETTLE_MS;
  if (now < time) return waiting();
  return waiting('', {
    endings: [{
      outcome: result === 'passed' ? 'published' : result,
      time,
      level: true,
      key: ['runs', sha, tag, ...members.map(run => `${run.id}.${run.run_attempt}`).sort()],
      note: `${tally(conclusions, 'Actions')}${result === 'passed' ? '。workflow_run などの後続は未確認' : ''}`,
      payload,
    }],
  });
}

export function judgeReleasePullRequest(pr, runs, { now, baseline = {} }) {
  const end = closing(pr, baseline);
  if (!end) return waiting();
  return end.outcome === 'closed' ? { endings: [end], notice: '' } : judgeRelease(runs, { sha: pr.mergeCommit.oid, since: end.time, now });
}

export const tagCommit = tag => (tag.target?.__typename === 'Tag' ? tag.target.target?.oid : tag.target?.oid) ?? null;

export const tagTime = tag => millis(tag.target?.tagger?.date ?? tag.target?.committedDate);

export function newTags(tags, pattern, baseline = {}) {
  const prefix = pattern.slice(0, -1);
  const names = tags.map(tag => tag.name);
  if (Array.isArray(baseline.tags)) {
    const known = new Set(baseline.tags);
    const last = names.findLastIndex(name => known.has(name));
    const isFull = baseline.tags.length >= 100;
    return tags.filter((tag, index) => tag.name.startsWith(prefix) && !known.has(tag.name) && !(isFull && last !== -1 && index > last));
  }
  const observed = millis(baseline.observed_at);
  return tags.filter(tag => tag.name.startsWith(prefix) && tagTime(tag) > observed);
}

export function chooseEnding(endings, baseline = {}, accepts = () => true) {
  const observed = millis(baseline.observed_at);
  const isNewer = ({ time, tie }) => time > observed
    || (tie === true && Math.floor(time / 1000) === Math.floor(observed / 1000));
  const usable = endings.filter(ending => Number.isFinite(ending.time) && accepts(ending))
    .sort((a, b) => a.time - b.time || JSON.stringify(a.key).localeCompare(JSON.stringify(b.key)));
  const chosen = usable.find(isNewer) ?? null;
  return { chosen, before: chosen ? null : usable.findLast(ending => ending.level) ?? null };
}
