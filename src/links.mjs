import { notFound, usageError } from './errors.mjs';
import { decodePart, hasSecretToken, hasSecretUrl, isSecretParam, issueUrl, onlyWorkspace, plain } from './hyperlinks.mjs';
import { conditionLeaves, issueInRef, issueKey, requirePullRequest } from './kinds.mjs';
import { clean, fit } from './text.mjs';
import { TITLE_LABEL, parseTitle } from './titles.mjs';

export const LINK_KINDS = ['pr', 'issue', 'project', 'url'];
export const KIND_NAMES = { pr: 'PR', issue: 'Issue', project: 'プロジェクト', url: 'URL' };
const MAX_PROJECT = 200;
const MAX_URL = 2_000;
const PROJECT_WIDTH = 20;
const URL_WIDTH = 28;

const PROJECT_URL = /^(?:https?:\/\/)?linear\.app\/([^/\s]+)\/project\/([^/?#\s]+)(?:[/?#].*)?$/i;
const ISSUE_URL = /^(?:https?:\/\/)?linear\.app\/([a-z0-9][a-z0-9-]*)\/issue\/([a-z][a-z0-9]{0,6}-[1-9][0-9]{0,5})(?:[/?#].*)?$/i;
const PROJECT_ID = /-?([0-9a-f]{12})$/;
const RAW_CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/u;
const LOOKS_LIKE_URL = /^[a-z][a-z0-9+.-]*:\/\//i;

const NOT_TEAMS = new Set(`
  AES ALPHA ANSI ARM ASCII BASE BETA BUG CHANGE CLAUDE CODE COMMIT CP CVE CWE DAY DEV EC ED ERR ERROR ES EXIT FEAT FIX
  GEMINI GH GPT HAIKU HMAC HS HTTP HTTPS IEEE IOS IPV ISO ISSUE JAVA JDK JIS LAYER LEVEL LINE MAC MD MR NODE OPUS PART
  PATCH PEP PHASE PHP PLAN PORT PR PRD PS PULL PY PYTHON RC RELEASE REV RFC ROUND RS RSA RUBY SHA SONNET SPEC SSL STAGE
  STEP STG TASK TCP TEST TIER TLS TOP TRY UBUNTU UDP UTF VER VERSION WAVE WEEK WIN YEAR
  JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC
`.trim().split(/\s+/));
const AUTOMATED_BRANCH = /^(?:renovate|dependabot|gh-readonly-queue|release|releases)\//i;
const BRANCH_KEY = /^([a-z][a-z0-9]{1,6})-([1-9][0-9]{0,4})(?=-|$)(-[0-9]+(?=-|$))?/i;
const TEXT_KEY = /(?<![\w./#-])([A-Z][A-Z0-9]{1,6})-([1-9][0-9]{0,4})(?![\w-]|\.[0-9])/g;
const TEXT_URL = /linear\.app\/([a-z0-9][a-z0-9-]*)\/issue\/([A-Za-z][A-Za-z0-9]{0,6}-[1-9][0-9]{0,5})(?![0-9])/gi;
const TEXT_ACTION = /\b(?:[Cc]lose[sd]?|[Ff]ix(?:e[sd])?|[Rr]esolve[sd]?|[Rr]efs?|[Pp]art of|[Rr]elated to)[:\s]+\[?([A-Z][A-Z0-9]{1,6}-[1-9][0-9]{0,4})(?![\w-]|\.[0-9])/g;
const MAX_KEYS = 20;

export const teamOf = key => key.slice(0, key.lastIndexOf('-'));
const plausible = team => !NOT_TEAMS.has(team) && !/^[A-Z][0-9]+$/.test(team);

function branchKey(branch) {
  if (AUTOMATED_BRANCH.test(branch)) return null;
  const match = BRANCH_KEY.exec(branch.split('/').at(-1));
  const team = match?.[1].toUpperCase();
  return match && plausible(team) ? { key: `${team}-${match[2]}`, team, versionLike: Boolean(match[3]) } : null;
}

export function branchTeams(branches) {
  const numbers = new Map();
  for (const branch of branches) {
    const found = branchKey(branch);
    if (found && !found.versionLike) numbers.set(found.team, (numbers.get(found.team) ?? new Set()).add(found.key));
  }
  return new Set([...numbers].filter(([, keys]) => keys.size > 1).map(([team]) => team));
}

export function issueFromBranch(branch, teams = new Set()) {
  const found = branchKey(branch);
  return found && (!found.versionLike || teams.has(found.team)) ? found.key : null;
}

export function issuesInText(body) {
  const text = String(body ?? '').replace(/<!--[^]*?(?:-->|$)/g, ' ');
  const supported = new Set();
  const bare = new Set();
  const teams = new Set();
  const workspaces = new Set();
  for (const pattern of [TEXT_URL, TEXT_ACTION]) {
    for (const match of text.matchAll(pattern)) {
      const key = match.at(-1);
      const team = teamOf(key).toUpperCase();
      if (!plausible(team)) continue;
      supported.add(key.toUpperCase());
      if (pattern !== TEXT_URL) continue;
      teams.add(team);
      workspaces.add(`${match[1].toLowerCase()}/${team}`);
    }
  }
  for (const [, team, number] of text.matchAll(TEXT_KEY)) {
    if (plausible(team) && !supported.has(`${team}-${number}`)) bare.add(`${team}-${number}`);
  }
  const [first, second, third, fourth] = [supported, bare, teams, workspaces].map(found => [...found].slice(0, MAX_KEYS));
  return { supported: first, bare: second, teams: third, workspaces: fourth };
}

function decode(text) {
  try { return decodeURIComponent(text); } catch { return text; }
}

function hasSecretText(raw) {
  const text = String(raw ?? '');
  const decoded = decodePart(text);
  if (hasSecretToken(text) || hasSecretToken(decoded)) return true;
  if (URL.canParse(text) && hasSecretUrl(new URL(text))) return true;
  for (const candidate of text === decoded ? [text] : [text, decoded]) {
    for (const part of candidate.split(/[?&#;]/)) {
      const eq = part.indexOf('=');
      if (eq > 0 && isSecretParam(part.slice(0, eq))) return true;
    }
  }
  return false;
}

function parseGenericUrl(raw) {
  const value = String(raw ?? '');
  if (RAW_CONTROL.test(value)) throw usageError('URL に制御文字は使えない');
  const text = value.replace(/^[ \t]+|[ \t]+$/g, '');
  if (!text) throw usageError('URL の指定が空');
  if (text.length > MAX_URL || !URL.canParse(text)) throw usageError('URL の形式が不正');
  const parsed = new URL(text);
  if (parsed.href.length > MAX_URL) throw usageError(`URL は ${MAX_URL} 文字以内にする`);
  if (parsed.protocol !== 'https:') throw usageError('URL は https:// で指定する');
  if (parsed.username || parsed.password) throw usageError('認証情報を含む URL は指定できない');
  if (hasSecretUrl(parsed)) throw usageError('秘密情報を含み得る URL は指定できない');
  return { ref: parsed.href, url: parsed.href };
}

const parsers = {
  pr(text) {
    if (hasSecretText(text)) throw usageError('秘密情報を含み得る URL は指定できない');
    const found = requirePullRequest(text);
    return { ref: found.ref.replace(/^pr:/, ''), url: found.url };
  },
  issue(text) {
    if (hasSecretText(text)) throw usageError('秘密情報を含み得る URL は指定できない');
    const key = issueKey(text);
    if (!key) {
      throw usageError(LOOKS_LIKE_URL.test(text) || /^linear\.app\//i.test(text) || hasSecretText(text)
        ? 'Issue は TSK-711 の形か linear.app の URL で指定する'
        : `Issue は TSK-711 の形か linear.app の URL で指定する: ${text}`);
    }
    return { ref: key, url: issueUrl(key, ISSUE_URL.exec(text)?.[1].toLowerCase()) };
  },
  project(text) {
    if (hasSecretText(text)) throw usageError('秘密情報を含み得る URL は指定できない');
    const match = PROJECT_URL.exec(text);
    if (match) {
      const slug = clean(decode(match[2]));
      return {
        ref: slug.replace(PROJECT_ID, '') || slug,
        url: `https://linear.app/${match[1]}/project/${match[2].replaceAll(',', '%2C')}`,
      };
    }
    if (/^https?:\/\//i.test(text) || /^linear\.app\//i.test(text)) {
      throw usageError('プロジェクトは名前か linear.app のプロジェクト URL で指定する');
    }
    if (text.length > MAX_PROJECT) throw usageError(`プロジェクト名は ${MAX_PROJECT} 文字以内にする`);
    return { ref: text, url: null };
  },
  url: parseGenericUrl,
};

export function parseLink(kind, value) {
  if (kind === 'url') return parseGenericUrl(value);
  const text = clean(value);
  if (!text) throw usageError(`${KIND_NAMES[kind]}の指定が空`);
  return parsers[kind](text);
}

export function readLink(kind, value) {
  try { return parseLink(kind, value); } catch { return null; }
}

const folded = text => text.normalize('NFKC').toLowerCase();
const words = text => folded(text).replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') || folded(text);
const projectId = link => PROJECT_ID.exec(link.url ?? '')?.[1] ?? link.url;

export function sameLink(kind, a, b) {
  if (kind === 'url') return a.url === b.url;
  if (kind === 'issue' && a.url && b.url) return folded(a.url) === folded(b.url);
  if (kind !== 'project') return folded(a.ref) === folded(b.ref);
  if (a.url && b.url) return projectId(a) === projectId(b);
  const comparable = a.url || b.url ? words : folded;
  return comparable(a.ref) === comparable(b.ref);
}

export function matchesKind(kind, entry, wanted) {
  if (kind === 'url') return sameLink('url', entry, wanted);
  const parsed = entry.url ? readLink(kind, entry.url) : null;
  return Boolean(parsed && sameLink(kind, parsed, wanted));
}

const addressesOf = (links, { ref }) => links.filter(link => link.url && folded(link.ref) === folded(ref))
  .filter((link, index, found) => found.findIndex(other => sameLink('issue', other, link)) === index);

function withKnownUrl(link, links) {
  const known = link.url ? [] : addressesOf(links, link);
  return known.length === 1 ? known[0] : link;
}

function unique(kind, given) {
  if (kind !== 'issue') return given.filter((link, index) => given.findIndex(other => sameLink(kind, other, link)) === index);
  const links = given.map(link => withKnownUrl(link, given));
  return links.filter((link, index) => links.findIndex(other => Boolean(other.url) === Boolean(link.url) && sameLink(kind, other, link)) === index);
}

const decodeUrlPart = part => part.trim().replace(/%2[cC]|%25/g, code => (code === '%25' ? '%' : ','));

export function readLinks(terminal, kind) {
  const value = terminal.labels?.[`link.${kind}`];
  if (!value) return [];
  return unique(kind, String(value).split(',').flatMap(part => {
    try {
      const raw = kind === 'url' ? decodeUrlPart(part) : /^https?:/i.test(part.trim()) ? part : decode(part);
      return [parseLink(kind, raw)];
    } catch {
      return [];
    }
  }));
}

const writeLinks = (kind, links) => links
  .map(link => (kind === 'url' ? link.url.replace(/[%,]/g, encodeURIComponent) : (kind !== 'pr' && link.url) || link.ref.replace(/[%,]/g, encodeURIComponent)))
  .join(',');

export const sanitizeLinkLabel = (kind, value) => writeLinks(kind, readLinks({ labels: { [`link.${kind}`]: value } }, kind));

export const encodeUrlList = urls => writeLinks('url', unique('url', (urls ?? []).flatMap(raw => {
  try { return [parseGenericUrl(raw)]; } catch { return []; }
})));

const REMOVAL_ORDER = ['url', 'pr', 'issue', 'project'];

function normalizeStoredUrl(raw) {
  const value = String(raw ?? '');
  if (RAW_CONTROL.test(value)) return null;
  const text = value.replace(/^[ \t]+|[ \t]+$/g, '');
  if (!text || !URL.canParse(text)) return null;
  return new URL(text).href;
}

function readRejectedUrls(terminal, kind) {
  const value = terminal.labels?.[`link.${kind}`];
  if (!value) return [];
  const found = [];
  for (const part of String(value).split(',')) {
    const raw = kind === 'url' ? decodeUrlPart(part) : /^https?:/i.test(part.trim()) ? part.trim() : decode(part);
    try {
      parseLink(kind, raw);
      continue;
    } catch {
      const normalized = normalizeStoredUrl(raw);
      if (normalized && !found.includes(normalized)) found.push(normalized);
    }
  }
  return found;
}

function removal(current, rejected, value) {
  const text = clean(value);
  if (LINK_KINDS.includes(text)) return { kind: text, matches: () => true };
  for (const kind of REMOVAL_ORDER) {
    let wanted;
    try { wanted = parseLink(kind, kind === 'url' ? value : text); } catch { continue; }
    if (kind === 'issue' && !wanted.url && addressesOf(current.issue, wanted).length > 1) {
      throw usageError(`${wanted.ref} は複数のワークスペースにある。URL で指定する`);
    }
    if (current[kind].some(link => sameLink(kind, link, wanted))) {
      const isExact = kind === 'issue' && wanted.url && current.issue.some(link => link.url && sameLink(kind, link, wanted));
      return { kind, matches: link => sameLink(kind, link, wanted) && (!isExact || Boolean(link.url)) };
    }
  }
  const wantedRejected = normalizeStoredUrl(value);
  if (wantedRejected) {
    for (const kind of REMOVAL_ORDER) {
      if (rejected[kind].includes(wantedRejected)) {
        return { kind, rejected: true, matches: entry => entry === wantedRejected };
      }
    }
  }
  if (LOOKS_LIKE_URL.test(text) || /^linear\.app\//i.test(text) || /[/?#]/.test(text)) throw notFound('指定した URL は手動で付けたリンクにない');
  if (hasSecretText(value) || text.includes('=')) throw notFound('指定した対象は手動で付けたリンクにない');
  throw notFound(`手動で付けたリンクにない: ${text}`);
}

export function editLinks(terminal, options) {
  const current = Object.fromEntries(LINK_KINDS.map(kind => [kind, readLinks(terminal, kind)]));
  const rejected = Object.fromEntries(LINK_KINDS.map(kind => [kind, readRejectedUrls(terminal, kind)]));
  const touched = new Set();
  for (const value of options.remove ?? []) {
    const found = removal(current, rejected, value);
    if (found.rejected) rejected[found.kind] = rejected[found.kind].filter(entry => !found.matches(entry));
    else current[found.kind] = current[found.kind].filter(link => !found.matches(link));
    touched.add(found.kind);
  }
  if (options.url?.length) {
    current.url = unique('url', [...current.url, ...options.url.map(value => parseLink('url', value))]);
    touched.add('url');
  }
  return {
    ...Object.fromEntries([...touched].map(kind => [`link.${kind}`, writeLinks(kind, current[kind])])),
    ...(options.title === undefined ? {} : { [TITLE_LABEL]: parseTitle(options.title) }),
  };
}

function ownLinks(node, fact, teams) {
  const { manual } = node;
  const tag = (links, source) => links.map(link => ({ ...link, source }));
  const found = fact?.prs ?? [];
  const pr = manual.pr.length > 0
    ? tag(manual.pr, 'manual').map(link => {
      const { title, state, ended, head } = found.find(other => sameLink('pr', other, link)) ?? {};
      return { ...link, title, state, ended, head };
    })
    : found.map(({ ref, url, title, state, ended, head }) => ({ ref, url, title, state, ended, head, source: 'branch' }));
  let issue = tag(manual.issue, 'manual');
  if (issue.length === 0) {
    const known = new Set([...teams, ...(fact?.teams ?? [])]);
    const mentioned = found.filter(link => pr.some(other => sameLink('pr', other, link)))
      .flatMap(({ issues }) => [...issues.supported, ...issues.bare.filter(key => known.has(teamOf(key)))]);
    issue = unique('issue', [
      ...(fact?.issue ? [{ ref: fact.issue, url: null, source: 'branch', candidate: !known.has(teamOf(fact.issue)) }] : []),
      ...mentioned.map(ref => ({ ref, url: null, source: 'body', candidate: true })),
    ]);
  }
  return { pr, issue, project: tag(manual.project, 'manual'), url: tag(manual.url, 'manual') };
}

function findWorkspaces(nodes, facts, waits) {
  const found = new Map();
  const add = (workspace, team) => found.set(team, (found.get(team) ?? new Set()).add(workspace.toLowerCase()));
  const addIssue = url => {
    const [, workspace, key] = ISSUE_URL.exec(url ?? '') ?? [];
    if (key) add(workspace, teamOf(key.toUpperCase()));
  };
  for (const { manual } of nodes) {
    manual.issue.forEach(({ url }) => addIssue(url));
    manual.url.forEach(({ url }) => addIssue(url));
    for (const { url } of manual.project) {
      const [, workspace] = PROJECT_URL.exec(url ?? '') ?? [];
      if (workspace) manual.issue.filter(link => !link.url).forEach(({ ref }) => add(workspace, teamOf(ref)));
    }
  }
  for (const { prs } of facts?.values() ?? []) {
    for (const { issues } of prs ?? []) for (const [workspace, team] of (issues.workspaces ?? []).map(entry => entry.split('/'))) add(workspace, team);
  }
  for (const wait of waits ?? []) {
    if (typeof wait.ext?.url === 'string') addIssue(wait.ext.url);
    for (const { ref } of conditionLeaves(wait.waiting_for)) {
      if (typeof ref !== 'string') continue;
      addIssue(ref);
      const { workspace, key } = issueInRef(ref) ?? {};
      if (workspace) add(workspace, teamOf(key));
    }
  }
  return found;
}

export function attachLinks(roots, facts, waits = []) {
  const nodes = [];
  const teams = new Set();
  const collect = node => {
    nodes.push(node);
    node.manual.issue.forEach(link => teams.add(teamOf(link.ref)));
    node.manual.url.forEach(({ url }) => {
      const issue = readLink('issue', url);
      if (issue) teams.add(teamOf(issue.ref));
    });
    node.children.forEach(collect);
  };
  roots.forEach(collect);
  for (const { prs = [] } of facts?.values() ?? []) prs.forEach(({ issues }) => issues.teams.forEach(team => teams.add(team)));
  const workspaces = findWorkspaces(nodes, facts, waits);
  const visit = node => {
    const fact = facts?.get(node.address);
    node.links = ownLinks(node, fact, teams);
    node.links.issue = node.links.issue.map(link => ({ ...link, url: link.url ?? issueUrl(link.ref, onlyWorkspace(workspaces, link.ref)) }));
    node.workspacesOf = key => [...workspaces.get(teamOf(key)) ?? []];
    node.lookup = { status: fact?.status ?? 'unchecked', stale: fact?.stale ?? false, checked: fact?.checked ?? null };
    node.outdated = fact?.outdated ?? false;
    node.unconfirmed = node.outdated || (fact?.failed ?? false);
    for (const kind of LINK_KINDS) {
      if (node.links[kind].length > 0 || !node.parent) continue;
      node.links[kind] = node.parent.links[kind].map(link => ({
        ...link,
        source: 'inherited',
        from: link.from ?? node.parent.slug ?? node.parent.address,
        origin: link.origin ?? link.source,
      }));
    }
    node.children.forEach(visit);
  };
  roots.forEach(visit);
  return workspaces;
}

const STATES = { MERGED: 'マージ済', CLOSED: 'クローズ' };
const PR_STATES = { OPEN: '開いている', MERGED: 'マージ済み', CLOSED: 'クローズ済み' };

export const workspaceOf = link => ISSUE_URL.exec(link.url ?? '')?.[1].toLowerCase() ?? null;
export const ownPullRequests = node => node.links.pr.filter(link => link.source !== 'inherited' && !link.candidate);
export function ownIssues(node) {
  const fromIssue = node.links.issue.filter(({ source }) => source !== 'inherited');
  const fromUrl = node.links.url
    .filter(({ source }) => source !== 'inherited')
    .flatMap(link => {
      const parsed = readLink('issue', link.url);
      return parsed ? [{ ...parsed, source: link.source, candidate: false }] : [];
    });
  return unique('issue', [...fromUrl, ...fromIssue]);
}
export const isTrusted = (node, state) => node.lookup.status === 'known' && !(state === 'MERGED' ? node.outdated : node.unconfirmed);

export function endedPullRequest(node) {
  const own = ownPullRequests(node);
  if (own.some(({ state }) => !['MERGED', 'CLOSED'].includes(state) || !isTrusted(node, state))) return '';
  const later = own.filter(({ ended }) => ended > node.stopped);
  const { state } = later.find(link => link.state === 'MERGED') ?? later[0] ?? {};
  return PR_STATES[state] ?? '';
}

export const pullRequestStates = node => ownPullRequests(node)
  .map(({ ref, state }) => `${clean(ref)} は${PR_STATES[state] ?? '状態を確認していない'}${state && !isTrusted(node, state) ? '（再確認できていない）' : ''}`).join('、');

const LOOKUP_NOTES = { pending: '確認中', unknown: '確認できない' };

export function linkLines(node, mark = plain) {
  const own = ownPullRequests(node);
  const describe = {
    pr: link => {
      const { ref, state, title } = link;
      const isOwn = own.includes(link);
      const what = isOwn || state ? ` は${PR_STATES[state] ?? '状態を確認していない'}${isOwn && state && !isTrusted(node, state) ? '（再確認できていない）' : ''}` : '';
      return `${mark(clean(ref), link.url)}${what}${clean(title) ? `「${clean(title)}」` : ''}`;
    },
    issue: link => mark(clean(link.ref), link.url),
    project: link => mark(clean(link.ref), link.url),
    url: link => mark(clean(link.ref), link.url),
  };
  return LINK_KINDS.flatMap(kind => {
    const values = node.links[kind].map(link => {
      const notes = [link.candidate ? '推定' : '', link.source === 'inherited' ? `親 ${clean(link.from)} から` : ''].filter(Boolean).join('、');
      return `${describe[kind](link)}${notes ? `（${notes}）` : ''}`;
    });
    if (kind === 'pr' && own.length === 0 && LOOKUP_NOTES[node.lookup.status]) values.push(LOOKUP_NOTES[node.lookup.status]);
    return values.length > 0 ? [{ kind, label: KIND_NAMES[kind], value: values.join('、') }] : [];
  });
}

export const firstUrl = node => LINK_KINDS.flatMap(kind => node.links[kind]).find(({ url }) => url)?.url ?? '';
const LOOKUPS = { pending: 'PR確認中', unknown: 'PR不明' };

const lookupText = node => {
  if (node.outdated && node.manual.pr.length === 0) return 'PR情報が古い';
  const settled = node.links.pr.some(link => link.source !== 'inherited');
  return (!settled && LOOKUPS[node.lookup.status]) || '';
};

export function compactLinks(node, kinds = LINK_KINDS, mark = plain) {
  const shorten = {
    pr: ref => ref.split('/').at(-1),
    issue: ref => ref,
    project: ref => fit(ref, PROJECT_WIDTH),
    url: ref => fit(ref.replace(/^https:\/\//, ''), URL_WIDTH),
  };
  return [...kinds.map(kind => {
    const links = node.links[kind];
    if (links.length === 0) return '';
    const [first] = links;
    const more = links.filter(link => Boolean(link.candidate) === Boolean(first.candidate)).length - 1;
    return [
      first.source === 'inherited' ? '↑' : '',
      mark(clean(shorten[kind](first.ref)), first.url),
      first.candidate ? '?' : '',
      STATES[first.state] ? ` ${STATES[first.state]}` : '',
      more > 0 ? `+${more}` : '',
    ].join('');
  }), kinds.includes('pr') ? lookupText(node) : ''].filter(Boolean);
}

export function describeLinks(node, mark = plain) {
  const parts = LINK_KINDS.filter(kind => node.links[kind].length > 0).map(kind => {
    const links = node.links[kind].map(link => {
      const from = link.source === 'inherited' ? `↑${clean(link.from)}` : '';
      const notes = [STATES[link.state], from].filter(Boolean).join('、');
      return `${mark(clean(link.ref), link.url)}${link.candidate ? '?' : ''}${notes ? `（${notes}）` : ''}`;
    });
    return `${KIND_NAMES[kind]} ${links.join(', ')}`;
  });
  return [...parts, lookupText(node)].filter(Boolean).join(' ・ ');
}

export function serializeLinks({ links, lookup }) {
  const plain = Object.fromEntries(LINK_KINDS.map(kind => [kind, links[kind].map(link => ({
    ref: clean(link.ref),
    url: link.url ?? null,
    source: link.source,
    candidate: Boolean(link.candidate),
    ...(kind === 'pr' ? { title: clean(link.title) || null, state: link.state?.toLowerCase() ?? null } : {}),
    ...(link.source === 'inherited' ? { from: clean(link.from), origin: link.origin } : {}),
  }))]));
  return { ...plain, pr_lookup: { ...lookup } };
}

export function parseFilters(options) {
  const filters = Object.fromEntries(LINK_KINDS
    .filter(kind => options[kind]?.length > 0)
    .map(kind => [kind, options[kind].map(value => parseLink(kind, value))]));
  return Object.keys(filters).length > 0 ? filters : null;
}

export const matchesFilters = (filters, links) => Object.entries(filters).every(([kind, wanted]) => {
  if (kind === 'url') {
    return wanted.some(other => links.url.some(link => sameLink('url', link, other))
      || ['pr', 'issue', 'project'].some(legacy => links[legacy].some(link => link.url && sameLink('url', { url: link.url }, other))));
  }
  return wanted.some(other => links[kind].some(link => sameLink(kind, link, other))
    || links.url.some(link => matchesKind(kind, link, other)));
});
