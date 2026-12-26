import fs from 'node:fs';
import path from 'node:path';
import { runCommand } from './lookup.mjs';
import { clean } from './text.mjs';

const MAX_CHANGES = 30;
const SAFE = [['core.fsmonitor', 'false'], ['core.hooksPath', '/dev/null']];

function gitIn(cwd, settings, limits = {}) {
  const env = {
    GIT_NO_LAZY_FETCH: '1',
    GIT_CONFIG_COUNT: String(settings.length),
    ...Object.fromEntries(settings.flatMap(([name, value], index) => [[`GIT_CONFIG_KEY_${index}`, name], [`GIT_CONFIG_VALUE_${index}`, value]])),
  };
  return (...args) => runCommand('git', ['-C', cwd, ...args], { ...limits, env });
}

async function withoutPrograms(cwd, limits) {
  const { code, stdout } = await gitIn(cwd, SAFE, limits)('config', '-z', '--name-only', '--get-regexp', '^filter\\.');
  if (code !== 0 && code !== 1) return null;
  const drivers = [...new Set(stdout.split('\0').filter(Boolean).map(name => name.slice(0, name.lastIndexOf('.'))))];
  const settings = drivers.flatMap(driver => [
    [`${driver}.clean`, ''], [`${driver}.smudge`, ''], [`${driver}.process`, ''], [`${driver}.required`, 'false'],
  ]);
  return { git: gitIn(cwd, [...SAFE, ...settings], limits), hasFilters: drivers.length > 0 };
}

export async function describeFolder(cwd) {
  const unknown = ['- git: 状態を取得できない（リポジトリではないか、読み取れない）'];
  const found = await withoutPrograms(cwd);
  if (!found) return unknown;
  const { git, hasFilters } = found;
  const [branch, head, changes, stat, lock] = await Promise.all([
    git('symbolic-ref', '--short', '-q', 'HEAD'), git('rev-parse', '--verify', '-q', 'HEAD'),
    git('status', '--porcelain=v1', '--untracked-files=normal', '--ignore-submodules=dirty'),
    git('diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty', '--shortstat', 'HEAD'),
    git('rev-parse', '--path-format=absolute', '--git-path', 'index.lock'),
  ]);
  if (changes.code !== 0) return unknown;
  const files = changes.stdout.split('\n').filter(Boolean);
  return [
    `- ブランチ: ${branch.stdout.trim() || '（detached HEAD）'}`,
    `- HEAD: ${head.stdout.trim() || '（コミットなし）'}`,
    `- 未コミットの変更: ${files.length}件${stat.stdout.trim() ? `（${stat.stdout.trim()}）` : ''}`,
    ...files.slice(0, MAX_CHANGES).map(file => `  - \`${clean(file).replaceAll('`', "'")}\``),
    ...(files.length > MAX_CHANGES ? [`  - ほか ${files.length - MAX_CHANGES}件`] : []),
    ...(hasFilters ? ['- 注意: Git のフィルター（LFS など）を動かさずに比べたため、変更は実際より多く見えることがある'] : []),
    ...(lock.code === 0 && fs.existsSync(lock.stdout.trim()) ? [`- 注意: \`${lock.stdout.trim()}\` が残っている。ほかの git が動いていないことを確認してから消す`] : []),
  ];
}

const HEADS = 'refs/heads/';
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const OPERATIONS = ['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG'];

export function worktreeOf(cwd) {
  for (let current = path.resolve(cwd); ; current = path.dirname(current)) {
    if (fs.existsSync(path.join(current, '.git'))) return current;
    if (current === path.dirname(current)) return null;
  }
}

async function hasSubmodules(git, top) {
  const { code, stdout } = await git('ls-files', '-s', '-z', '--full-name', '--', ':/');
  if (code !== 0) return true;
  return stdout.split('\0').filter(entry => entry.startsWith('160000 ')).some(entry => fs.existsSync(path.join(top, entry.slice(entry.indexOf('\t') + 1), '.git')));
}

function countStashes(stdout, label, branches) {
  const madeOn = stdout.split('\n').slice(0, -1).map(line => /^(?:WIP on|On) ([^:]+):/.exec(line)?.[1]);
  const own = madeOn.filter(name => name === label).length;
  return { stashes: own, unclaimed: madeOn.filter(name => name !== label && !branches.has(name)).length };
}

async function findLeftBehind(git, { directory, branches, current, heads, since }) {
  if (!fs.existsSync(path.join(directory, 'logs', 'HEAD'))) return null;
  const log = await git('log', '-g', '--no-show-signature', '--date=unix', '--format=%gd%x09%H%x09%gs', 'HEAD');
  if (log.code !== 0) return null;
  const visits = log.stdout.split('\n').slice(0, -1).map(line => line.split('\t'));
  const left = new Map();
  const isKept = new Map();
  for (const [index, [place, , subject]] of visits.entries()) {
    const [, from] = /^checkout: moving from (\S+) to /.exec(subject) ?? [];
    if (!from || from === current || Number(/\{(\d+)\}$/.exec(place)?.[1]) * 1_000 + 999 < since) continue;
    if (branches.has(from)) left.set(from, `${HEADS}${from}`);
    else if (COMMIT.test(from)) left.set(from, from);
    else {
      const [, tip] = visits[index + 1] ?? [];
      if (tip && !isKept.has(tip)) isKept.set(tip, await git('for-each-ref', '--count=1', `--contains=${tip}`, HEADS));
      if (isKept.get(tip)?.stdout) left.set(tip, tip);
      else if (isKept.has(tip) && isKept.get(tip).code !== 0) return null;
    }
  }
  const countOf = async tips => {
    const { code, stdout } = await git('rev-list', '--count', '--ignore-missing', ...tips, '--not', '--remotes', 'HEAD', ...heads);
    return code === 0 && /^\d+\n$/.test(stdout) ? Number(stdout) : null;
  };
  const count = left.size > 0 ? await countOf([...left.values()]) : 0;
  if (!count) return count === null ? null : { count, names: [] };
  const names = [];
  for (const [name, tip] of left) if (await countOf([tip]) !== 0) names.push(branches.has(name) ? name : name.slice(0, 10));
  return { count, names };
}

export async function inspectWork(cwd, heads = [], { since = 0, ...limits } = {}) {
  if (!cwd || !fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) return { status: 'missing' };
  const failed = { status: 'failed' };
  const safe = await withoutPrograms(cwd, limits);
  if (!safe) return failed;
  const { git, hasFilters } = safe;
  const place = await git('rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir');
  if (place.code === 128 && /not a git repository/.test(place.stderr)) return { status: 'outside' };
  const [top, directory] = place.stdout.split('\n');
  if (place.code !== 0 || !top || !directory) return failed;
  const [branch, head, changes, stashes, unpushed, refs] = await Promise.all([
    git('symbolic-ref', '--short', '-q', 'HEAD'),
    git('rev-parse', '--verify', '-q', 'HEAD'),
    git('status', '--porcelain=v1', '--untracked-files=normal', '--ignore-submodules=dirty'),
    git('stash', 'list', '--no-show-signature', '--format=%gs'),
    git('rev-list', '--count', 'HEAD', '--not', '--remotes'),
    git('for-each-ref', '--format=%(refname)', HEADS),
  ]);
  const count = /^\d+\n$/.test(unpushed.stdout) ? Number(unpushed.stdout) : null;
  if (![0, 1].includes(branch.code) || [head, changes, stashes, unpushed, refs].some(({ code }) => code !== 0) || count === null) return failed;
  const name = branch.stdout.trim();
  const branches = new Set(refs.stdout.split('\n').filter(Boolean).map(ref => ref.slice(HEADS.length)));
  const included = await Promise.all(heads.map(async commit => commit === head.stdout.trim() || (await git('merge-base', '--is-ancestor', 'HEAD', commit)).code === 0));
  return {
    status: 'known',
    branch: name || null,
    changes: changes.stdout.split('\n').filter(Boolean).length,
    hasFilters,
    ...countStashes(stashes.stdout, name || '(no branch)', branches),
    leftBehind: await findLeftBehind(git, { directory, branches, current: name, heads, since }),
    unpushed: included.some(Boolean) ? 0 : count,
    isIncluded: included.some(Boolean),
    isInterrupted: OPERATIONS.some(entry => fs.existsSync(path.join(directory, entry))),
    hasSubmodules: await hasSubmodules(git, top),
  };
}
