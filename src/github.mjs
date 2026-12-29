import { RELEASE_EVENTS } from './endings.mjs';
import { runCommand } from './lookup.mjs';

const BATCH = 10;
const PAGES = 20;
const RUN_PAGES = 5;
const LOW_BUDGET = 100;
const PAGE_INFO = 'pageInfo { hasNextPage endCursor }';
const BACK_PAGE_INFO = 'pageInfo { hasPreviousPage startCursor }';
const ACTOR = 'author { __typename login }';
const PR_STATE = 'state mergedAt closedAt mergeCommit { oid }';
const ISSUE_COMMENTS = `${BACK_PAGE_INFO} nodes { databaseId url createdAt ${ACTOR} }`;
const ALL_REVIEWS = `${BACK_PAGE_INFO} nodes { databaseId url state submittedAt createdAt body ${ACTOR} }`;
const REVIEW_COMMENTS = `${BACK_PAGE_INFO} nodes { databaseId url createdAt state pullRequestReview { state submittedAt } ${ACTOR} }`;
const REVIEW_THREADS = `${PAGE_INFO} nodes { id comments(last: 100) { ${REVIEW_COMMENTS} } }`;

const CONTEXTS = `${PAGE_INFO} nodes {
  __typename
  ... on CheckRun { databaseId name status conclusion startedAt completedAt checkSuite { databaseId createdAt app { slug } } }
  ... on StatusContext { id context state createdAt }
}`;
const SUITES = `${PAGE_INFO} nodes {
  databaseId status conclusion createdAt updatedAt branch { name } workflowRun { event workflow { databaseId } }
}`;
const COMMIT = `oid
  statusCheckRollup { contexts(first: 100) { ${CONTEXTS} } }
  checkSuites(first: 100) { ${SUITES} }`;
const TAG = `name target {
  __typename oid
  ... on Commit { committedDate }
  ... on Tag { tagger { date } target { oid } }
}`;

const FIELDS = {
  pr: {
    variables: { p: 'Int!' },
    body: index => `pullRequest(number: $p${index}) {
      state createdAt mergedAt closedAt headRefOid author { login } mergeCommit { oid }
      reviews(last: 100, states: [APPROVED, CHANGES_REQUESTED]) {
        nodes { databaseId url state submittedAt authorAssociation authorCanPushToRepository author { __typename login } }
      }
    }`,
    values: target => ({ p: target.pr }),
  },
  head: {
    variables: { p: 'Int!' },
    body: index => `pullRequest(number: $p${index}) {
      createdAt headRefOid commits(last: 1) { nodes { commit { ${COMMIT} } } }
    }`,
    values: target => ({ p: target.pr }),
  },
  commit: {
    variables: { s: 'String!' },
    body: index => `object(expression: $s${index}) { __typename ... on Commit { ${COMMIT} } }`,
    values: target => ({ s: target.sha }),
  },
  branch: {
    variables: { s: 'String!' },
    body: index => `ref(qualifiedName: $s${index}) { target { __typename ... on Commit { ${COMMIT} } } }`,
    values: target => ({ s: `refs/heads/${target.branch}` }),
  },
  tag: {
    variables: { s: 'String!' },
    body: index => `ref(qualifiedName: $s${index}) { ${TAG} }`,
    values: target => ({ s: `refs/tags/${target.tag}` }),
  },
  tags: {
    variables: { s: 'String!' },
    body: index => `refs(refPrefix: "refs/tags/", query: $s${index}, first: 100, orderBy: { field: TAG_COMMIT_DATE, direction: DESC }) {
      nodes { ${TAG} }
    }`,
    values: target => ({ s: target.tag.slice(0, -1) }),
  },
};

const failure = (reason, extra = {}) => ({ error: { reason, everyone: false, limited: false, ...extra } });

export function explain({ code, stdout = '', stderr = '' }) {
  const text = `${stderr}\n${stdout.slice(0, 2_000)}`;
  if (code === 'ENOENT') return failure('gh がない', { everyone: true });
  if (code === 'ETIMEDOUT') return failure('GitHub が応答しない');
  if (/rate limit|"RATE_LIMITED"|abuse detection/i.test(text)) return failure('GitHub のレート制限', { everyone: true, limited: true });
  if (/HTTP 401|gh auth login|Bad credentials/i.test(text)) return failure('gh がログインしていない', { everyone: true });
  if (/HTTP 40[34]|"(?:NOT_FOUND|FORBIDDEN)"/.test(text)) return failure('見つからないか、権限がない', { missing: /HTTP 404/.test(text) });
  if (/error connecting|dial tcp|no such host|connection re(?:fused|set)|network is unreachable|TLS handshake/i.test(text)) {
    return failure('GitHub に接続できない', { everyone: true });
  }
  return failure('GitHub の応答を読み取れない');
}

export function buildRequest(targets) {
  const declared = [];
  const variables = {};
  const fields = targets.map((target, index) => {
    const { variables: types, body, values } = FIELDS[target.part];
    for (const [name, type] of Object.entries({ o: 'String!', n: 'String!', ...types })) declared.push(`$${name}${index}: ${type}`);
    for (const [name, value] of Object.entries({ o: target.owner, n: target.name, ...values(target) })) variables[`${name}${index}`] = value;
    return `r${index}: repository(owner: $o${index}, name: $n${index}) { ${body(index)} }`;
  });
  return {
    query: `query(${declared.join(', ')}) { viewer { login } rateLimit { remaining resetAt } ${fields.join('\n')} }`,
    variables,
  };
}

const parse = text => {
  try { return JSON.parse(text); } catch { return null; }
};

export function createGitHub({ run = runCommand, now = Date.now, deadline = Infinity, batch = BATCH } = {}) {
  let halted = null;
  let silent = 0;
  let calls = 0;
  let answered = false;

  const call = async (args, input) => {
    if (halted) return halted;
    const left = deadline - now();
    if (left <= 0) return { error: { reason: '時間切れ', everyone: false, limited: false, skipped: true } };
    calls += 1;
    const result = await run('gh', ['api', ...args], { input, timeout: Math.min(15_000, left) });
    const body = parse(result.stdout);
    if (result.code === 0 && body) {
      silent = 0;
      answered = true;
      return { body };
    }
    const failed = explain(result);
    silent = result.code === 'ETIMEDOUT' ? silent + 1 : 0;
    if (failed.error.everyone || silent > 1) halted = { error: { ...failed.error, everyone: true } };
    return { ...failed, body };
  };

  const graphql = async request => {
    const { body, error } = await call(['graphql', '--hostname', 'github.com', '--input', '-'], JSON.stringify(request));
    if (error && (error.everyone || error.skipped || !body?.data)) return { error };
    answered = true;
    const { remaining, resetAt } = body.data.rateLimit ?? {};
    if (Number.isFinite(remaining) && remaining < LOW_BUDGET) {
      halted = failure('GitHub のレート制限', { everyone: true, limited: true, until: new Date(resetAt ?? NaN).getTime() || undefined });
    }
    return { data: body.data, errors: Array.isArray(body.errors) ? body.errors : [] };
  };

  const ask = async targets => {
    const answers = [];
    const groups = Array.from({ length: Math.ceil(targets.length / batch) }, (_, index) => targets.slice(index * batch, (index + 1) * batch));
    while (groups.length > 0) {
      const group = groups.shift();
      const { data, errors, error } = await graphql(buildRequest(group));
      const isWhole = error ? !error.everyone && !error.skipped : errors.some(item => !Array.isArray(item?.path));
      if (isWhole && group.length > 1) {
        const middle = Math.ceil(group.length / 2);
        groups.unshift(group.slice(0, middle), group.slice(middle));
        continue;
      }
      group.forEach((_, index) => {
        if (error) {
          answers.push({ error });
          return;
        }
        const alias = `r${index}`;
        const problem = errors.find(item => !Array.isArray(item?.path) || item.path[0] === alias);
        if (problem) {
          const missing = ['NOT_FOUND', 'FORBIDDEN'].includes(problem.type);
          answers.push(failure(missing ? '見つからないか、権限がない' : 'GitHub の応答を読み取れない'));
        } else answers.push(data[alias] ? { value: data[alias], viewer: data.viewer?.login } : failure('見つからないか、権限がない'));
      });
    }
    return answers;
  };

  const complete = async (target, commit) => {
    const contexts = [...(commit.statusCheckRollup?.contexts?.nodes ?? [])];
    const suites = [...(commit.checkSuites?.nodes ?? [])];
    let more = [commit.statusCheckRollup?.contexts?.pageInfo, commit.checkSuites?.pageInfo];
    for (let page = 1; more.some(info => info?.hasNextPage); page += 1) {
      if (page > PAGES) return failure('チェックが多すぎる');
      const [context, suite] = more;
      const parts = [
        ...(context?.hasNextPage ? [`statusCheckRollup { contexts(first: 100, after: $c) { ${CONTEXTS} } }`] : []),
        ...(suite?.hasNextPage ? [`checkSuites(first: 100, after: $d) { ${SUITES} }`] : []),
      ];
      const declared = ['$o: String!', '$n: String!', '$s: String!', ...(context?.hasNextPage ? ['$c: String!'] : []), ...(suite?.hasNextPage ? ['$d: String!'] : [])];
      const { data, errors, error } = await graphql({
        query: `query(${declared.join(', ')}) { rateLimit { remaining resetAt } r0: repository(owner: $o, name: $n) {
          object(expression: $s) { ... on Commit { ${parts.join(' ')} } }
        } }`,
        variables: {
          o: target.owner,
          n: target.name,
          s: commit.oid,
          ...(context?.hasNextPage ? { c: context.endCursor } : {}),
          ...(suite?.hasNextPage ? { d: suite.endCursor } : {}),
        },
      });
      if (error) return { error };
      const next = data.r0?.object;
      const found = [next?.statusCheckRollup?.contexts, next?.checkSuites];
      if (errors.length > 0 || more.some((info, index) => info?.hasNextPage && !found[index])) return failure('GitHub の応答を読み取れない');
      contexts.push(...(found[0]?.nodes ?? []));
      suites.push(...(found[1]?.nodes ?? []));
      more = found.map(part => part?.pageInfo);
    }
    return { value: { oid: commit.oid, contexts, suites } };
  };

  const rest = async (path, fields = []) => {
    const { body, error } = await call(['--hostname', 'github.com', '--method', 'GET', path, ...fields]);
    return error ? { error } : { value: body };
  };

  const listRuns = async ({ owner, name }, sha, { event, pages = 1 } = {}) => {
    const found = new Map();
    for (let page = 1; page <= pages; page += 1) {
      const { value, error } = await rest(`repos/${owner}/${name}/actions/runs`, [
        '-f', `head_sha=${sha}`, '-F', 'per_page=100', ...(event ? ['-f', `event=${event}`, '-F', `page=${page}`] : []),
      ]);
      if (error) return { error };
      if (!Array.isArray(value.workflow_runs)) return failure('GitHub の応答を読み取れない');
      for (const run of value.workflow_runs) found.set(run?.id, run);
      if (!(value.total_count > found.size)) return { value: [...found.values()] };
      if (value.workflow_runs.length === 0) break;
    }
    return failure('Actions の実行が多すぎる', { crowded: true });
  };

  const oldestTime = (nodes, field) => {
    const times = nodes.map(node => new Date(node?.[field] ?? NaN).getTime()).filter(Number.isFinite);
    return times.length > 0 ? Math.min(...times) : Infinity;
  };

  const prComments = async (target, { since = NaN, registering = false } = {}) => {
    const sinceSec = Number.isFinite(since) ? Math.floor(since / 1000) * 1000 : NaN;
    const needsEarlier = (info, nodes, field) => !registering && Boolean(info?.hasPreviousPage)
      && (!Number.isFinite(sinceSec) || !(oldestTime(nodes, field) < sinceSec));
    const initial = await graphql({
      query: `query($o: String!, $n: String!, $p: Int!) {
        rateLimit { remaining resetAt }
        r0: repository(owner: $o, name: $n) {
          pullRequest(number: $p) {
            ${PR_STATE}
            comments(last: 100) { ${ISSUE_COMMENTS} }
            reviews(last: 100) { ${ALL_REVIEWS} }
            reviewThreads(first: 100) { ${REVIEW_THREADS} }
          }
        }
      }`,
      variables: { o: target.owner, n: target.name, p: target.pr },
    });
    if (initial.error) return { error: initial.error };
    const found = initial.data.r0?.pullRequest;
    if (initial.errors.length > 0 || !found || !Array.isArray(found.comments?.nodes) || !Array.isArray(found.reviews?.nodes) || !Array.isArray(found.reviewThreads?.nodes)) {
      return failure('GitHub の応答を読み取れない');
    }
    const readPrState = pull => (typeof pull?.state === 'string'
      ? { state: pull.state, mergedAt: pull.mergedAt ?? null, closedAt: pull.closedAt ?? null, mergeCommit: pull.mergeCommit ?? null }
      : null);
    let prState = readPrState(found);

    const comments = [...found.comments.nodes];
    let commentsPage = found.comments.pageInfo;
    let commentsBatch = found.comments.nodes;
    for (let page = 1; needsEarlier(commentsPage, commentsBatch, 'createdAt'); page += 1) {
      if (page > PAGES) return failure('コメントが多すぎる');
      const next = await graphql({
        query: `query($o: String!, $n: String!, $p: Int!, $c: String!) {
          rateLimit { remaining resetAt }
          r0: repository(owner: $o, name: $n) {
            pullRequest(number: $p) { ${PR_STATE} comments(last: 100, before: $c) { ${ISSUE_COMMENTS} } }
          }
        }`,
        variables: { o: target.owner, n: target.name, p: target.pr, c: commentsPage.startCursor },
      });
      if (next.error) return { error: next.error };
      const pull = next.data.r0?.pullRequest;
      const part = pull?.comments;
      if (next.errors.length > 0 || !Array.isArray(part?.nodes)) return failure('GitHub の応答を読み取れない');
      prState = readPrState(pull) ?? prState;
      comments.unshift(...part.nodes);
      commentsBatch = part.nodes;
      commentsPage = part.pageInfo;
    }

    const reviews = [...found.reviews.nodes];
    let reviewsPage = found.reviews.pageInfo;
    for (let page = 1; !registering && reviewsPage?.hasPreviousPage; page += 1) {
      if (page > PAGES) return failure('コメントが多すぎる');
      const next = await graphql({
        query: `query($o: String!, $n: String!, $p: Int!, $c: String!) {
          rateLimit { remaining resetAt }
          r0: repository(owner: $o, name: $n) {
            pullRequest(number: $p) { ${PR_STATE} reviews(last: 100, before: $c) { ${ALL_REVIEWS} } }
          }
        }`,
        variables: { o: target.owner, n: target.name, p: target.pr, c: reviewsPage.startCursor },
      });
      if (next.error) return { error: next.error };
      const pull = next.data.r0?.pullRequest;
      const part = pull?.reviews;
      if (next.errors.length > 0 || !Array.isArray(part?.nodes)) return failure('GitHub の応答を読み取れない');
      prState = readPrState(pull) ?? prState;
      reviews.unshift(...part.nodes);
      reviewsPage = part.pageInfo;
    }

    const threads = [...found.reviewThreads.nodes];
    let threadsPage = found.reviewThreads.pageInfo;
    for (let page = 1; threadsPage?.hasNextPage; page += 1) {
      if (page > PAGES) return failure('コメントが多すぎる');
      const next = await graphql({
        query: `query($o: String!, $n: String!, $p: Int!, $c: String!) {
          rateLimit { remaining resetAt }
          r0: repository(owner: $o, name: $n) {
            pullRequest(number: $p) { ${PR_STATE} reviewThreads(first: 100, after: $c) { ${REVIEW_THREADS} } }
          }
        }`,
        variables: { o: target.owner, n: target.name, p: target.pr, c: threadsPage.endCursor },
      });
      if (next.error) return { error: next.error };
      const pull = next.data.r0?.pullRequest;
      const part = pull?.reviewThreads;
      if (next.errors.length > 0 || !Array.isArray(part?.nodes)) return failure('GitHub の応答を読み取れない');
      prState = readPrState(pull) ?? prState;
      threads.push(...part.nodes);
      threadsPage = part.pageInfo;
    }

    const reviewComments = [];
    for (const thread of threads) {
      if (!Array.isArray(thread?.comments?.nodes)) return failure('GitHub の応答を読み取れない');
      const items = [...thread.comments.nodes];
      let pageInfo = thread.comments.pageInfo;
      for (let page = 1; !registering && pageInfo?.hasPreviousPage; page += 1) {
        if (page > PAGES) return failure('コメントが多すぎる');
        if (!thread.id) return failure('GitHub の応答を読み取れない');
        const next = await graphql({
          query: `query($t: ID!, $c: String!) {
            rateLimit { remaining resetAt }
            r0: node(id: $t) { ... on PullRequestReviewThread { comments(last: 100, before: $c) { ${REVIEW_COMMENTS} } } }
          }`,
          variables: { t: thread.id, c: pageInfo.startCursor },
        });
        if (next.error) return { error: next.error };
        const part = next.data.r0?.comments;
        if (next.errors.length > 0 || !Array.isArray(part?.nodes)) return failure('GitHub の応答を読み取れない');
        items.unshift(...part.nodes);
        pageInfo = part.pageInfo;
      }
      reviewComments.push(...items);
    }

    return { value: { pr: prState, comments, reviews, reviewComments } };
  };

  return {
    ask,
    complete,
    prComments,
    run: ({ owner, name, run_id: id }) => rest(`repos/${owner}/${name}/actions/runs/${id}`),
    async runs(target, sha) {
      const whole = await listRuns(target, sha);
      if (!whole.error?.crowded) return whole;
      const runs = [];
      for (const event of RELEASE_EVENTS) {
        const { value, error } = await listRuns(target, sha, { event, pages: RUN_PAGES });
        if (error) return { error };
        runs.push(...value);
      }
      return { value: runs };
    },
    async publishedAt({ owner, name }, tag) {
      const { value, error } = await rest(`repos/${owner}/${name}/releases/tags/${encodeURIComponent(tag)}`);
      if (error) return error.missing ? { value: null } : { error };
      return { value: value.published_at ?? null };
    },
    get calls() { return calls; },
    get answered() { return answered; },
    get halted() { return halted?.error ?? null; },
  };
}
