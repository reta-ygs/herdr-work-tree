import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { currentFolders } from './hc.mjs';
import { branchTeams, issueFromBranch, issuesInText, parseLink } from './links.mjs';
import { clean } from './text.mjs';

const COMMAND_TIMEOUT_MS = 10_000;
const FACTS_COMMAND_MS = 4_000;
const FACTS_LIMIT_MS = 8_000;
const FOLDER_FRESH_MS = 5 * 60_000;
const OPEN_FRESH_MS = 3 * 60_000;
const ENDED_FRESH_MS = 30 * 60_000;
const RETRY_MS = 60_000;
const LIMITED_RETRY_MS = 10 * 60_000;
const OUTDATED_MS = 60 * 60_000;
const KEEP_MS = 30 * 24 * 60 * 60_000;
const RECHECK_COMMAND_MS = 5_000;
const RECHECK_LIMIT_MS = 10_000;
const PARALLEL_FOLDERS = 4;
const BATCH = 20;

const GITHUB = /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|(?:ssh:\/\/)?git@(?:ssh\.)?github\.com(?:-[\w-]+)?(?::[0-9]+)?[:/])([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/i;
const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const HEADS = 'refs/heads/';
const REMOTES = 'refs/remotes/';

export function cacheDirectory(env = process.env) {
  return path.join(env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'hct', 'pull-requests');
}

function environment() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  return {
    ...env,
    LC_ALL: 'C',
    GIT_OPTIONAL_LOCKS: '0',
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
  };
}

export function runCommand(command, args, { input = '', signal, timeout = COMMAND_TIMEOUT_MS, env = {} } = {}) {
  return new Promise(resolve => {
    let timer = null;
    const finish = result => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abandon);
      resolve(result);
    };
    const options = { encoding: 'utf8', env: { ...environment(), ...env }, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024 };
    const child = execFile(command, args, options, (error, stdout, stderr) => {
      finish({ code: error ? error.code : 0, stdout, stderr });
    });
    const abandon = () => {
      child.kill('SIGKILL');
      for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.destroy();
      child.unref();
      finish({ code: 'ETIMEDOUT', stdout: '', stderr: '' });
    };
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
    timer = setTimeout(abandon, timeout);
    if (signal?.aborted) abandon();
    else signal?.addEventListener('abort', abandon, { once: true });
  });
}

function repository(url) {
  const match = GITHUB.exec(url);
  return match && { owner: match[1], name: match[2] };
}

function parseRefs(text) {
  const branches = new Set();
  const pushed = new Set();
  const defaults = new Map();
  let upstream = '';
  let push = '';
  for (const line of text.split('\n')) {
    const [head, name, target, tracked, sent] = line.split('\0');
    if (!name) continue;
    if (head === '*') [upstream, push] = [tracked, sent];
    if (name.startsWith(HEADS)) branches.add(name.slice(HEADS.length));
    else if (target && name.endsWith('/HEAD')) defaults.set(name.slice(REMOTES.length, -'/HEAD'.length), target);
    else {
      branches.add(name.split('/').slice(3).join('/'));
      pushed.add(name);
    }
  }
  return { branches, pushed, defaults, upstream, push };
}

function parseRemotes(text) {
  const remotes = new Map();
  for (const line of text.split('\n')) {
    const [name, address] = line.split('\t');
    if (address?.endsWith(' (fetch)')) remotes.set(name, repository(address.slice(0, -' (fetch)'.length)));
  }
  return remotes;
}

const TRUSTED_REMOTE = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([a-z0-9](?:-?[a-z0-9]){0,38})\/(?!\.{1,2}(?:\.git)?\/?$)[a-z0-9._-]{1,100}(?:\.git)?\/?$/i;

export async function remoteOwners(cwd, run = runCommand) {
  const git = (...args) => run('git', ['-C', cwd, ...args]);
  const raw = await git('config', '-z', '--get-regexp', '^remote\\.');
  if (raw.code !== 0 || raw.stderr || !raw.stdout.endsWith('\0')) return [];
  const remotes = new Map();
  let pushDefault;
  for (const entry of raw.stdout.slice(0, -1).split('\0')) {
    if (entry.startsWith('remote.pushdefault\n')) {
      pushDefault = entry.slice('remote.pushdefault\n'.length);
      continue;
    }
    const [, name, key, value] = /^remote\.([\w./-]+)\.([\w-]+)(?:\n([^\r\n]*))?$/.exec(entry) ?? [];
    if (!name || key === 'vcs') return [];
    const remote = remotes.get(name) ?? { url: [], pushurl: [] };
    if (key === 'url' || key === 'pushurl') {
      if (!value) return [];
      remote[key].push(value);
    }
    remotes.set(name, remote);
  }
  if (pushDefault !== undefined && !remotes.has(pushDefault)) return [];
  const listed = await git('remote');
  if (listed.code !== 0 || listed.stderr || !listed.stdout.endsWith('\n')) return [];
  const names = new Set(listed.stdout.slice(0, -1).split('\n'));
  if (names.size !== remotes.size) return [];
  const owners = new Set();
  for (const [name, { url, pushurl }] of remotes) {
    if (!names.has(name) || url.length !== 1 || pushurl.length > 1) return [];
    for (const [flags, address] of [[[], url[0]], [['--push'], pushurl[0] ?? url[0]]]) {
      const owner = TRUSTED_REMOTE.exec(address)?.[1];
      if (!owner) return [];
      const effective = await git('remote', 'get-url', '--all', ...flags, '--', name);
      if (effective.code !== 0 || effective.stderr || effective.stdout !== `${address}\n`) return [];
      owners.add(owner.toLowerCase());
    }
  }
  return [...owners];
}

export async function inspectFolder(cwd, run, previous = null, now = Date.now()) {
  const git = (...args) => run('git', ['-C', cwd, ...args]);
  const head = await git('symbolic-ref', '--quiet', 'HEAD');
  if (head.code === 1 || (head.code === 128 && /not a git repository|cannot change to/.test(head.stderr))) {
    return { status: 'skipped' };
  }
  const ref = head.stdout.trim();
  if (head.code !== 0 || !ref.startsWith(HEADS)) return previous ?? { status: 'unknown' };
  const branch = ref.slice(HEADS.length);
  if (previous?.branch === branch && now - previous.at < FOLDER_FRESH_MS) return previous;

  const [refs, remote] = await Promise.all([
    git('for-each-ref', '--format=%(HEAD)%00%(refname)%00%(symref)%00%(upstream)%00%(push)', 'refs/heads', 'refs/remotes'),
    git('remote', '-v'),
  ]);
  if (refs.code !== 0 || remote.code !== 0) {
    return previous?.branch === branch ? previous : { status: 'unknown', issue: issueFromBranch(branch) };
  }
  const { branches, pushed, defaults, upstream, push } = parseRefs(refs.stdout);
  const remotes = parseRemotes(remote.stdout);
  const teams = branchTeams(branches);
  const within = (remote, name) => name.slice(`${REMOTES}${remote}/`.length);
  const names = [...remotes.keys()].sort((a, b) => b.length - a.length);
  const locate = ref => {
    const remote = names.find(name => ref?.startsWith(`${REMOTES}${name}/`));
    return remote && { remote, name: within(remote, ref) };
  };
  const tracked = locate(upstream);
  const sent = locate(push);
  const main = remotes.has('origin') ? 'origin' : [...remotes.keys()][0];
  const defaultRef = defaults.get(tracked?.remote ?? main);
  const defaultName = defaultRef && within(tracked?.remote ?? main, defaultRef);
  const isDefault = name => (defaultName ? name === defaultName : ['main', 'master'].includes(name));
  if (isDefault(branch)) return { status: 'skipped', branch, at: now };

  const found = { branch, at: now, teams, issue: issueFromBranch(branch, teams) };
  const has = remote => pushed.has(`${REMOTES}${remote}/${branch}`);
  const renamed = sent && sent.name !== branch && !isDefault(sent.name) && !has(sent.remote);
  const follows = tracked && !isDefault(tracked.name) && (tracked.name === branch || has(tracked.remote));
  let source = follows ? tracked.remote : main;
  if (renamed || sent?.name === branch) source = sent.remote;
  const from = remotes.get(source);
  const base = remotes.get('upstream') ?? remotes.get(sent && sent.remote === source ? tracked?.remote ?? main : source);
  if (!from || !base) return { ...found, status: 'skipped' };
  return { ...found, status: 'known', target: { ...base, head: from.owner, branch: renamed ? sent.name : branch } };
}

export function buildQuery(targets) {
  const variables = {};
  const fields = targets.map((target, index) => {
    variables[`o${index}`] = target.owner;
    variables[`n${index}`] = target.name;
    variables[`b${index}`] = target.branch;
    return `r${index}: repository(owner: $o${index}, name: $n${index}) {
      defaultBranchRef { name }
      pullRequests(headRefName: $b${index}, first: 20, orderBy: { field: UPDATED_AT, direction: DESC }) {
        nodes { url title state closedAt mergedAt headRefOid body isCrossRepository headRepositoryOwner { login } }
      }
    }`;
  });
  const names = Object.keys(variables).map(name => `$${name}: String!`).join(', ');
  return { query: `query(${names}) { ${fields.join('\n')} }`, variables };
}

const lower = value => String(value ?? '').toLowerCase();

const endTime = ({ mergedAt, closedAt }) => {
  const time = Date.parse(mergedAt ?? closedAt ?? '');
  return Number.isFinite(time) ? time : undefined;
};

export function choosePullRequests(target, answer) {
  if (!answer?.pullRequests || !Array.isArray(answer.pullRequests.nodes)) return null;
  if (answer.defaultBranchRef?.name === target.branch) return [];
  const fork = lower(target.head) !== lower(target.owner);
  const own = answer.pullRequests.nodes.filter(node => (fork
    ? lower(node.headRepositoryOwner?.login) === lower(target.head)
    : node.isCrossRepository === false));
  const open = own.filter(node => node.state === 'OPEN');
  return (open.length > 0 ? open : own.slice(0, 1)).map(node => ({
    ...parseLink('pr', node.url),
    title: clean(node.title),
    state: node.state,
    ended: endTime(node),
    head: COMMIT.test(node.headRefOid ?? '') ? node.headRefOid : undefined,
    issues: issuesInText(node.body),
  }));
}

const keyOf = ({ owner, name, head, branch }) => createHash('sha256')
  .update(JSON.stringify([lower(owner), lower(name), lower(head), branch])).digest('hex');

const isStrings = value => Array.isArray(value) && value.every(item => typeof item === 'string');

function validEntry(value) {
  if (!value || typeof value !== 'object') return null;
  if (value.prs === null) return Number.isFinite(value.failed) ? value : null;
  const valid = Number.isFinite(value.checked) && Array.isArray(value.prs) && value.prs.every(pr => (
    typeof pr?.ref === 'string' && typeof pr.url === 'string' && typeof pr.state === 'string'
    && (pr.title === undefined || typeof pr.title === 'string') && (pr.ended === undefined || Number.isFinite(pr.ended))
    && (pr.head === undefined || COMMIT.test(pr.head))
    && ['supported', 'bare', 'teams'].every(name => isStrings(pr.issues?.[name]))
    && (pr.issues.workspaces === undefined || isStrings(pr.issues.workspaces))));
  return valid ? value : null;
}

export function createLookup({ run = runCommand, directory = cacheDirectory(), now = Date.now, timeout } = {}) {
  const abort = new AbortController();
  const command = (name, args, options) => run(name, args, { timeout, ...options, signal: abort.signal });
  const entries = new Map();
  let folders = new Map();
  let places = new Map();
  let stopped = false;

  const fileOf = key => path.join(directory, `${key}.json`);
  const load = key => {
    try {
      const entry = validEntry(JSON.parse(fs.readFileSync(fileOf(key), 'utf8')));
      if (entry) entries.set(key, entry);
    } catch {
      return;
    }
  };
  const save = (key, entry) => {
    entries.set(key, entry);
    const temporary = `${fileOf(key)}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      fs.writeFileSync(temporary, JSON.stringify(entry), { mode: 0o600 });
      fs.renameSync(temporary, fileOf(key));
    } catch {
      fs.rmSync(temporary, { force: true });
    }
  };
  const prune = () => {
    try {
      for (const name of fs.readdirSync(directory)) {
        const file = path.join(directory, name);
        if (now() - fs.statSync(file).mtimeMs > KEEP_MS) fs.rmSync(file, { force: true });
      }
    } catch {
      return;
    }
  };
  const isDue = key => {
    const entry = entries.get(key);
    if (!entry) return true;
    if (entry.failed) return now() - entry.failed >= (entry.limited ? LIMITED_RETRY_MS : RETRY_MS);
    const ended = entry.prs.length > 0 && entry.prs.every(pr => pr.state !== 'OPEN');
    return now() - entry.checked >= (ended ? ENDED_FRESH_MS : OPEN_FRESH_MS);
  };

  const inspectAll = async () => {
    const queue = [...new Set(places.values())].filter(Boolean);
    const next = new Map();
    await Promise.all(Array.from({ length: PARALLEL_FOLDERS }, async () => {
      while (queue.length > 0 && !stopped) {
        const cwd = queue.shift();
        next.set(cwd, await inspectFolder(cwd, command, folders.get(cwd), now()));
      }
    }));
    if (!stopped) folders = next;
  };

  const ask = async (batch, options = {}) => {
    const input = JSON.stringify(buildQuery(batch.map(([, target]) => target)));
    const result = await command('gh', ['api', 'graphql', '--hostname', 'github.com', '--input', '-'], { ...options, input });
    if (stopped) return;
    let data = null;
    try { data = JSON.parse(result.stdout).data; } catch { data = null; }
    const limited = /rate limit/i.test(`${result.stderr}${result.stdout.slice(0, 2_000)}`);
    batch.forEach(([key, target], index) => {
      const prs = choosePullRequests(target, data?.[`r${index}`]);
      if (prs) save(key, { checked: now(), prs });
      else save(key, { ...(entries.get(key) ?? { checked: null, prs: null }), failed: now(), limited });
    });
  };

  const factOf = ({ status, issue = null, teams = new Set(), target }, settled = false) => {
    if (status !== 'known') return { status, issue, teams };
    const entry = entries.get(keyOf(target));
    if (!entry?.prs) return { status: entry || settled ? 'unknown' : 'pending', issue, teams };
    return {
      status,
      issue,
      teams,
      prs: entry.prs,
      checked: new Date(entry.checked).toISOString(),
      stale: Boolean(entry.failed) || isDue(keyOf(target)),
      failed: Boolean(entry.failed),
      outdated: now() - entry.checked > OUTDATED_MS,
    };
  };

  return {
    places: () => places,
    async recheck(cwd, { limit = RECHECK_LIMIT_MS } = {}) {
      const options = { timeout: RECHECK_COMMAND_MS };
      const read = async () => {
        const folder = await inspectFolder(cwd, (name, args) => command(name, args, options), null, now());
        if (folder.status === 'skipped') return factOf(folder);
        if (folder.status !== 'known') return null;
        const key = keyOf(folder.target);
        if (!entries.has(key)) load(key);
        await ask([[key, folder.target]], options);
        const entry = entries.get(key);
        return stopped || !entry?.prs || entry.failed ? null : factOf(folder);
      };
      let timer;
      const late = new Promise(resolve => { timer = setTimeout(resolve, limit, null); });
      return Promise.race([read().catch(() => null), late]).finally(() => clearTimeout(timer));
    },
    facts(terminals, { settled = false } = {}) {
      return new Map(terminals.map(({ address }) => {
        const place = places.get(address);
        const folder = folders.get(place);
        const failed = place === undefined && places.has(address);
        if (!folder) return [address, { status: failed || (settled && place !== null) ? 'unknown' : 'unchecked' }];
        return [address, factOf(folder, settled)];
      }));
    },
    async refresh(terminals, foldersOf, onProgress = () => {}) {
      const current = await foldersOf(terminals);
      if (stopped) return;
      places = new Map(terminals.map(({ address }) => [address, current.has(address) ? current.get(address) : places.get(address)]));
      await inspectAll();
      if (stopped) return;
      const targets = new Map([...folders.values()].filter(({ target }) => target).map(({ target }) => [keyOf(target), target]));
      for (const key of targets.keys()) if (isDue(key)) load(key);
      onProgress();
      const due = [...targets].filter(([key]) => isDue(key));
      for (let start = 0; start < due.length && !stopped; start += BATCH) {
        await ask(due.slice(start, start + BATCH));
        if (!stopped) onProgress();
      }
      if (due.length > 0) prune();
    },
    stop() {
      stopped = true;
      abort.abort();
    },
  };
}

export async function linkFacts(terminals) {
  const lookup = createLookup({ timeout: FACTS_COMMAND_MS });
  let timer;
  const limit = new Promise(resolve => { timer = setTimeout(resolve, FACTS_LIMIT_MS); });
  try {
    await Promise.race([lookup.refresh(terminals, currentFolders), limit]);
  } finally {
    clearTimeout(timer);
    lookup.stop();
  }
  return lookup.facts(terminals, { settled: true });
}
