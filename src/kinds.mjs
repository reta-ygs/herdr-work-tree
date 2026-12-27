import { usageError } from './errors.mjs';
import { clean } from './text.mjs';
import { parseWhen } from './time.mjs';
import { assertSlug, isSlug } from './tree.mjs';

const REPO = '([A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9._-]+)';
const PR_FORMS = [
  new RegExp(`^(?:pr:)?${REPO}#([1-9][0-9]*)$`),
  new RegExp(`^https://github\\.com/${REPO}/pull/([1-9][0-9]*)(?:[/?#].*)?$`),
];
const RUN_FORM = new RegExp(`^https://github\\.com/${REPO}/actions/runs/([1-9][0-9]*)(?:[/?#].*)?$`);
const REVISION_FORM = new RegExp(`^(?:commit:|branch:)?${REPO}@([^\\s*]+)$`);
const TAG_FORMS = [
  new RegExp(`^(?:release:)?${REPO}@([^\\s*]+\\*?)$`),
  new RegExp(`^https://github\\.com/${REPO}/releases/tag/([^\\s?#*]+)(?:[?#].*)?$`),
];
const SLACK_LINK = /^https:\/\/[a-z0-9-]+(?:\.enterprise)?\.slack\.com\/archives\/([A-Z0-9]+)\/p([0-9]{10})([0-9]{6})(?:\?(.*))?$/;
const SLACK_REF = /^(?:slack:)?([A-Z][A-Z0-9]+)\/([0-9]{10}\.[0-9]{6})$/;

const ISSUE_KEY = /^([A-Za-z][A-Za-z0-9]{0,6})-([1-9][0-9]{0,5})$/;
const ISSUE_URL = /^(?:https?:\/\/)?linear\.app\/[^/\s]+\/issue\/([A-Za-z0-9]+-[0-9]+)(?:[/?#].*)?$/i;

const firstMatch = (forms, text) => forms.map(form => form.exec(text)).find(Boolean);

function pullRequest(text) {
  const match = firstMatch(PR_FORMS, text);
  if (!match) return null;
  const [, repo, number] = match;
  return {
    ref: `pr:${repo}#${number}`,
    url: `https://github.com/${repo}/pull/${number}`,
    github: { repo, pr: Number(number) },
  };
}

export function requirePullRequest(text) {
  const found = pullRequest(text);
  if (!found) throw usageError(`PR は org/repo#番号 か GitHub の URL で指定する: ${text}`);
  return found;
}

export function issueKey(text) {
  const key = ISSUE_URL.exec(text)?.[1] ?? text;
  return ISSUE_KEY.test(key) ? key.toUpperCase() : null;
}

function ciTarget(text) {
  const pr = pullRequest(text);
  if (pr) return pr;
  const run = RUN_FORM.exec(text);
  if (run) {
    return {
      ref: `run:${run[1]}#${run[2]}`,
      url: `https://github.com/${run[1]}/actions/runs/${run[2]}`,
      github: { repo: run[1], run_id: Number(run[2]) },
    };
  }
  const revision = REVISION_FORM.exec(text);
  if (!revision) {
    throw usageError(`CI は org/repo#番号、org/repo@コミットまたはブランチ、実行の URL で指定する: ${text}`);
  }
  const [, repo, name] = revision;
  const isCommit = /^[0-9a-f]{7,40}$/.test(name);
  return {
    ref: `${isCommit ? 'commit' : 'branch'}:${repo}@${name}`,
    url: `https://github.com/${repo}/${isCommit ? 'commit' : 'tree'}/${name}`,
    github: { repo, [isCommit ? 'sha' : 'branch']: name },
  };
}

function releasePullRequest(text) {
  const found = requirePullRequest(text);
  return { ...found, github: { ...found.github, release: 'pull-request', actions_after: 'merge' } };
}

function decodeTag(encoded) {
  let tag = '';
  try { tag = decodeURIComponent(encoded); } catch { tag = ''; }
  if (!tag || /[\s*]/.test(tag) || clean(tag) !== tag) throw usageError(`URL のタグ名を読み取れない: ${encoded}`);
  return tag;
}

function releaseTag(text) {
  const [reference, link] = TAG_FORMS.map(form => form.exec(text));
  const match = reference ?? link;
  if (!match) throw usageError(`リリースタグは org/repo@タグ（末尾の * は前方一致）か URL で指定する: ${text}`);
  const [, repo, name] = match;
  const tag = reference ? name : decodeTag(name);
  return {
    ref: `release:${repo}@${tag}`,
    url: tag.endsWith('*')
      ? `https://github.com/${repo}/releases`
      : `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}`,
    github: { repo, tag, release: 'tag', actions_after: 'tag' },
  };
}

function slackThread(text) {
  const link = SLACK_LINK.exec(text);
  if (link) {
    const [, channel, seconds, fraction, query] = link;
    const message = `${seconds}.${fraction}`;
    const parent = new URLSearchParams(query ?? '').get('thread_ts');
    const thread = /^[0-9]{10}\.[0-9]{6}$/.test(parent ?? '') ? parent : message;
    return { ref: `slack:${channel}/${thread}`, url: text, slack: { channel, thread_ts: thread, message_ts: message } };
  }
  const reference = SLACK_REF.exec(text);
  if (!reference) throw usageError(`Slack はメッセージのリンクか チャンネルID/スレッドts で指定する: ${text}`);
  const [, channel, thread] = reference;
  return { ref: `slack:${channel}/${thread}`, url: null, slack: { channel, thread_ts: thread, message_ts: thread } };
}

function reviewTarget(text) {
  const pr = pullRequest(text);
  if (pr) return pr;
  const isUrl = /^https?:\/\/\S+$/.test(text);
  if (text.endsWith('*')) throw usageError(`確認の対象の末尾に * は使えない: ${text}`);
  return { ref: isUrl || /^[a-z][a-z0-9+.-]*:\S+$/.test(text) ? text : `review:${text}`, url: isUrl ? text : null, title: text };
}

const WORKSPACE_ISSUE = /^([a-z0-9][a-z0-9-]*)\/([^/]+)$/i;

export function issueInRef(ref) {
  const [, workspace, key] = /^issue:(?:([^/]+)\/)?([^/]+)$/.exec(ref ?? '') ?? [];
  return key ? { workspace: workspace ?? null, key } : null;
}

export function sameWork(a, b) {
  const [one, other] = [issueInRef(a), issueInRef(b)];
  if (!one || !other) return a === b;
  return one.key === other.key && (one.workspace === other.workspace || !one.workspace || !other.workspace);
}

function issueTarget(text) {
  const [, fromUrl] = /^(?:https?:\/\/)?linear\.app\/([^/\s]+)\/issue\//i.exec(text) ?? [];
  const [, prefix, rest] = (!fromUrl && WORKSPACE_ISSUE.exec(text)) || [];
  const key = issueKey(prefix ? rest : text);
  const workspace = (fromUrl ?? prefix)?.toLowerCase();
  return key && { key, workspace };
}

export function workTarget(text) {
  const [, scheme, name] = /^(?:(work|issue):)?(.+)$/.exec(text);
  if (scheme !== 'issue' && isSlug(name)) return { ref: `work:${assertSlug(name)}`, url: null, title: `${name} の完了` };
  const issue = scheme === 'work' ? null : issueTarget(name);
  if (!issue) throw usageError(`作業は slug か Issue（大文字の TSK-711 か linear.app の URL）で指定する: ${text}`);
  const { key, workspace } = issue;
  return {
    ref: `issue:${workspace ? `${workspace}/` : ''}${key}`,
    url: workspace ? `https://linear.app/${workspace}/issue/${key}` : null,
    title: `${key} の完了`,
  };
}

const TIME_REF = /^time:(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)$/;
export const TIME_TITLE = '予定した時刻';

const timeTarget = (text, now) => ({ ref: `time:${new Date(parseWhen(text, now)).toISOString()}`, url: null, title: TIME_TITLE });

const QUESTION = 'question:';
const MAX_QUESTION = 1_000;
const MAX_OPTION = 200;
const MAX_OPTIONS = 8;

function questionTarget(text) {
  if (text.length > MAX_QUESTION) throw usageError(`質問は ${MAX_QUESTION} 文字以内にする`);
  if (text.endsWith('*')) throw usageError('質問の末尾に * は使えない');
  return { ref: `${QUESTION}${text}`, url: null, title: text };
}

export const questionIn = ref => (ref.startsWith(QUESTION) ? ref.slice(QUESTION.length) : '');

export function parseOptions(given = []) {
  const options = given.map(clean);
  if (options.length > MAX_OPTIONS) throw usageError(`--option は ${MAX_OPTIONS} 個以内にする`);
  if (options.some(option => !option)) throw usageError('--option に空の選択肢は指定できない');
  if (options.some(option => option.length > MAX_OPTION)) throw usageError(`--option は ${MAX_OPTION} 文字以内にする`);
  if (new Set(options).size < options.length) throw usageError('--option に同じ選択肢がある');
  return options;
}

const releaseOutcomes = {
  published: 'release.published',
  failed: 'release.failed',
  cancelled: 'release.cancelled',
};

export const COMMENT_FILTERS = {
  all: '全員',
  human: '人間',
  ci: 'CI',
  bot: 'Bot',
};

const CI_ACTOR = /^[A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?(?:\[bot\])?$/;
const WAIT_VALUE_OPTIONS = new Set(['--then', '--slug', '--title', '--url', '--ci-actor']);

export function normalizeWaitArgs(args) {
  const result = [];
  let commentsCount = 0;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--') {
      result.push(...args.slice(index));
      break;
    }
    if (WAIT_VALUE_OPTIONS.has(arg)) {
      result.push(arg);
      if (index + 1 < args.length) {
        result.push(args[index + 1]);
        index += 1;
      }
      continue;
    }
    if (arg === '--comments' || arg.startsWith('--comments=')) {
      commentsCount += 1;
      if (commentsCount > 1) throw usageError('--comments は 1 回だけ指定する');
    }
    if (arg === '--comments') {
      const next = args[index + 1];
      if (next !== undefined && Object.hasOwn(COMMENT_FILTERS, next.toLowerCase())) {
        result.push(`--comments=${next}`);
        index += 1;
      } else result.push('--comments=all');
      continue;
    }
    result.push(arg);
  }
  return result;
}

export function parseComments(value) {
  if (value === undefined || value === null) return null;
  const text = clean(value).toLowerCase();
  if (!Object.hasOwn(COMMENT_FILTERS, text)) {
    throw usageError(`--comments は ${Object.keys(COMMENT_FILTERS).join(' / ')} のどれか: ${clean(value)}`);
  }
  return text;
}

export function parseCiActors(given = []) {
  const normalized = given.map(value => {
    const text = clean(value);
    if (!CI_ACTOR.test(text)) throw usageError(`--ci-actor は GitHub のユーザー名か App 名（例: acme-ci、codecov[bot]）で指定する: ${text}`);
    return text.toLowerCase();
  });
  return [...new Set(normalized)].sort();
}

export function commentConfig(wait) {
  const raw = wait?.ext?.github?.comments;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.from !== 'string' || !Object.hasOwn(COMMENT_FILTERS, raw.from)) return null;
  if (raw.ci_actors !== undefined && (!Array.isArray(raw.ci_actors) || !raw.ci_actors.every(actor => typeof actor === 'string' && CI_ACTOR.test(actor)))) return null;
  const ciActors = raw.ci_actors ? [...new Set(raw.ci_actors.map(actor => actor.toLowerCase()))].sort() : [];
  return { from: raw.from, ...(ciActors.length > 0 ? { ci_actors: ciActors } : {}) };
}

export function commentSummary(comments) {
  if (!comments) return '';
  const base = COMMENT_FILTERS[comments.from] ?? comments.from;
  return comments.ci_actors?.length > 0 ? `${base}（CI 指定: ${comments.ci_actors.join(', ')}）` : base;
}

export const KINDS = {
  work: {
    label: '作業',
    waiting: '作業待ち',
    actor: 'agent',
    parse: workTarget,
    outcomes: { done: 'work.done', cancelled: 'work.cancelled' },
  },
  review: {
    label: '確認',
    waiting: '確認待ち',
    actor: 'human',
    parse: reviewTarget,
    outcomes: {
      approved: 'review.approved',
      changes: 'review.changes_requested',
      rejected: 'review.rejected',
    },
  },
  question: {
    label: '質問',
    waiting: '回答待ち',
    actor: 'human',
    parse: questionTarget,
    outcomes: { answered: 'question.answered' },
  },
  pr: {
    label: 'PR',
    waiting: 'PR待ち',
    actor: 'external',
    parse: requirePullRequest,
    outcomes: {
      approved: 'pr.approved',
      changes: 'pr.changes_requested',
      commented: 'pr.commented',
      merged: 'pr.merged',
      closed: 'pr.closed',
    },
  },
  ci: {
    label: 'CI',
    waiting: 'CI待ち',
    actor: 'external',
    parse: ciTarget,
    outcomes: { passed: 'ci.passed', failed: 'ci.failed', cancelled: 'ci.cancelled' },
  },
  'release-pr': {
    label: 'リリースPR',
    waiting: 'リリース待ち',
    actor: 'external',
    parse: releasePullRequest,
    outcomes: { ...releaseOutcomes, closed: 'pr.closed' },
  },
  'release-tag': {
    label: 'リリースタグ',
    waiting: 'リリース待ち',
    actor: 'external',
    parse: releaseTag,
    outcomes: releaseOutcomes,
  },
  slack: {
    label: 'Slack',
    waiting: 'Slack待ち',
    actor: 'external',
    parse: slackThread,
    outcomes: { replied: 'slack.replied', reacted: 'slack.reacted', closed: 'slack.closed' },
  },
  time: {
    label: '予定',
    waiting: '予定待ち',
    actor: 'external',
    parse: timeTarget,
    outcomes: { reached: 'time.reached' },
  },
};

export function conditionLeaves(condition) {
  if (!condition || typeof condition !== 'object') return [];
  const children = [condition.any, condition.all].find(Array.isArray);
  return children ? children.flatMap(conditionLeaves) : [condition];
}

export function kindOf(wait) {
  const kind = wait.ext?.kind;
  if (wait.ext?.tool !== 'hct' || !Object.hasOwn(KINDS, kind ?? '')) return null;
  const events = Object.values(KINDS[kind].outcomes);
  const leaves = conditionLeaves(wait.waiting_for);
  return leaves.length > 0 && leaves.every(leaf => events.includes(leaf?.event)) ? kind : null;
}

export function endingsOf(wait) {
  const condition = wait.waiting_for ?? {};
  const leaves = Array.isArray(condition.any) ? condition.any : [condition];
  if (Array.isArray(condition.all) || leaves.length === 0 || leaves.some(leaf => typeof leaf?.event !== 'string')) return null;
  const kind = kindOf(wait);
  return kind
    ? Object.entries(KINDS[kind].outcomes).flatMap(([outcome, event]) => leaves
      .filter(leaf => leaf.event === event).map(leaf => ({ outcome, leaf })))
    : leaves.map(leaf => ({ outcome: leaf.event, leaf }));
}

export function dueOf(wait) {
  if (kindOf(wait) !== 'time' || wait.recurring === true) return null;
  const [{ leaf } = {}, ...others] = endingsOf(wait) ?? [];
  const at = others.length === 0 && (leaf?.match ?? null) === null ? new Date(TIME_REF.exec(leaf?.ref ?? '')?.[1] ?? NaN).getTime() : NaN;
  return Number.isFinite(at) ? at : null;
}

const isText = value => typeof value === 'string' && value !== '';
const isNumber = value => Number.isSafeInteger(value) && value > 0;

export function githubTarget(wait) {
  const kind = kindOf(wait);
  const github = wait.ext?.github;
  const [, owner, name] = /^([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+)$/.exec(github?.repo ?? '') ?? [];
  if (!kind || wait.recurring === true || !owner || ['.', '..'].includes(name)) return null;
  if (!endingsOf(wait)?.every(({ leaf }) => leaf.match === undefined || leaf.match === null)) return null;
  const base = { kind, owner, name };
  if (['pr', 'review', 'release-pr'].includes(kind)) {
    if (!isNumber(github.pr)) return null;
    if (kind === 'pr' && github.comments !== undefined) {
      const comments = commentConfig(wait);
      return comments ? { ...base, part: 'pr', pr: github.pr, comments } : null;
    }
    return { ...base, part: 'pr', pr: github.pr };
  }
  if (kind === 'release-tag') {
    return isText(github.tag) ? { ...base, part: github.tag.endsWith('*') ? 'tags' : 'tag', tag: github.tag } : null;
  }
  if (kind !== 'ci') return null;
  if (isNumber(github.pr)) return { ...base, part: 'head', pr: github.pr };
  if (isNumber(github.run_id)) return { ...base, part: 'run', run_id: github.run_id };
  if (isText(github.sha)) return { ...base, part: 'commit', sha: github.sha };
  return isText(github.branch) ? { ...base, part: 'branch', branch: github.branch } : null;
}

const DEFAULT_PR_OUTCOMES = ['approved', 'changes', 'merged', 'closed'];
const MERGE_OUTCOMES = ['merged', 'closed'];
const COMMENT_OUTCOMES = ['commented', 'merged', 'closed'];

export function expand(kind, reference, { merged = false, comments = null, ciActors = [], now = Date.now() } = {}) {
  const definition = Object.hasOwn(KINDS, kind) ? KINDS[kind] : null;
  if (!definition) throw usageError(`待ちの種類が不正: ${kind}（${Object.keys(KINDS).join(' / ')}）`);
  if (merged && kind !== 'pr') throw usageError('--merged は pr の待ちだけに使える');
  if (comments !== null && comments !== undefined && kind !== 'pr') throw usageError('--comments は pr の待ちだけに使える');
  if (merged && comments !== null && comments !== undefined) throw usageError('--merged と --comments は同時に使えない');
  if (ciActors.length > 0 && (kind !== 'pr' || comments === null || comments === undefined)) {
    throw usageError('--ci-actor は pr の --comments 待ちだけに使える');
  }
  const commentFilter = parseComments(comments);
  const actors = parseCiActors(ciActors);
  const text = clean(reference);
  if (!text) throw usageError('待つ対象を指定する');
  const target = definition.parse(text, now);
  const allowed = kind !== 'pr' ? null : commentFilter ? COMMENT_OUTCOMES : merged ? MERGE_OUTCOMES : DEFAULT_PR_OUTCOMES;
  return {
    ...target,
    ...(commentFilter ? {
      github: {
        ...target.github,
        comments: { from: commentFilter, ...(actors.length > 0 ? { ci_actors: actors } : {}) },
      },
    } : {}),
    waitingFor: {
      any: Object.entries(definition.outcomes).filter(([outcome]) => !allowed || allowed.includes(outcome)).map(([, event]) => ({
        event,
        ref: target.ref,
        actor: definition.actor,
      })),
    },
  };
}
