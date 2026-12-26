import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HctError } from './errors.mjs';
import { runCommand } from './lookup.mjs';
import { readConfig } from './policy.mjs';
import { clean } from './text.mjs';

const ROOT = 'hct';
const CGROUPS = '/sys/fs/cgroup';
const STOP_LIMIT_MS = 15_000;
const SHOW_ATTEMPTS = 3;
const SHOW_RETRY_MS = 300;
const pause = time => new Promise(resolve => { setTimeout(resolve, time); });

export function sliceRoot(stateDirectory) {
  const usual = path.join(os.userInfo().homedir, '.local', 'state', 'hct');
  return stateDirectory === usual ? ROOT : `${ROOT}_${createHash('sha256').update(stateDirectory).digest('hex').slice(0, 10)}`;
}

export const nodeSlice = (stateDirectory, slug) => `${sliceRoot(stateDirectory)}-${slug.replaceAll('-', ':')}.slice`;

function busEnvironment() {
  const runtime = `/run/user/${os.userInfo().uid}`;
  return { XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus` };
}

export const systemctl = (...args) => runCommand('systemctl', ['--user', '--no-pager', ...args], { env: busEnvironment() });

async function show(unit, run) {
  for (let attempt = 1; ; attempt += 1) {
    const result = await run('show', '--property=ActiveState,ControlGroup,MemoryMax,MemoryCurrent', '--', unit);
    const found = Object.fromEntries(result.stdout.split('\n').filter(Boolean).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
    if (result.code === 0 && found.ActiveState) return found;
    if (attempt === SHOW_ATTEMPTS) {
      const why = clean(result.stderr);
      throw new HctError(`systemd のユーザーセッションで ${unit} を確認できない${why ? `（${why}）` : ''}`);
    }
    await pause(SHOW_RETRY_MS);
  }
}

export function isPopulated(group, root = CGROUPS) {
  if (!group || group === '/') return null;
  let text;
  try {
    text = fs.readFileSync(path.join(root, group, 'cgroup.events'), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENODEV') return false;
    throw error;
  }
  const match = /^populated ([01])$/m.exec(text);
  if (!match) throw new HctError('cgroup の状態を読み取れない');
  return match[1] === '1';
}

export function groupOf(pid, unit) {
  const [, group = ''] = /^0::(.+)$/m.exec(fs.readFileSync(`/proc/${pid}/cgroup`, 'utf8')) ?? [];
  const parts = group.split('/');
  const index = parts.indexOf(unit);
  return index === -1 ? null : parts.slice(0, index + 1).join('/');
}

export function membersOf(group, root = CGROUPS) {
  const read = (folder, isTop) => {
    try {
      const own = fs.readFileSync(path.join(folder, 'cgroup.procs'), 'utf8').split('\n').filter(Boolean).map(Number);
      const inner = fs.readdirSync(folder, { withFileTypes: true }).filter(entry => entry.isDirectory());
      return [...own, ...inner.flatMap(({ name }) => read(path.join(folder, name), false))];
    } catch (error) {
      if (!isTop && ['ENOENT', 'ENODEV'].includes(error.code)) return [];
      throw error;
    }
  };
  return read(path.join(root, group), true);
}

const isGone = state => state === 'inactive' || state === 'failed';

export async function sliceIsEmpty(unit, run = systemctl) {
  const { ActiveState: state, ControlGroup: group } = await show(unit, run);
  if (group) return isPopulated(group) === false;
  return isGone(state);
}

export async function stopSlice(unit, { run = systemctl, limit = STOP_LIMIT_MS } = {}) {
  const deadline = Date.now() + limit;
  const refuse = () => { throw new HctError(`${unit} のプロセスが止まったことを確認できない`); };
  let group = '';
  for (;;) {
    const { ActiveState: state, ControlGroup: current } = await show(unit, run);
    group = current || group;
    if (!current && isGone(state)) break;
    if (current && isPopulated(current) === false) {
      await run('stop', '--', unit);
      const after = await show(unit, run);
      if (isGone(after.ActiveState)) break;
    } else await run('kill', '--signal=KILL', '--', unit);
    if (Date.now() > deadline) refuse();
    await pause(50);
  }
  if (group && isPopulated(group)) refuse();
}

const amount = text => (/^[0-9]+$/.test(text ?? '') ? Number(text) : null);

export async function requireLimit(stateDirectory, { config = readConfig(), run = systemctl } = {}) {
  const unit = `${sliceRoot(stateDirectory)}.slice`;
  let found = await show(unit, run);
  if (amount(found.MemoryMax) === null) {
    await run('set-property', '--runtime', '--', unit, `MemoryMax=${config.memoryMax}`, `MemorySwapMax=${config.memorySwapMax}`);
    found = await show(unit, run);
  }
  const max = amount(found.MemoryMax);
  if (max === null) {
    throw new HctError(`${unit} のメモリ上限（${config.memoryMax}）を確認できないため起動しない`);
  }
  return { max, current: isGone(found.ActiveState) ? 0 : amount(found.MemoryCurrent) };
}
