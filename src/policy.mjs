import fs from 'node:fs';
import { AGENTS, DEFAULT_AGENTS, locate } from './agents.mjs';
import CATEGORIES from './categories.json' with { type: 'json' };
import { HctError, usageError } from './errors.mjs';
import { remoteOwners, runCommand } from './lookup.mjs';
import { clean } from './text.mjs';

const DEFAULTS = {
  coordinatorName: 'coord',
  personalOwners: [],
  autoSelectPersonalAgent: false,
  companyAgents: DEFAULT_AGENTS,
  personalAgents: DEFAULT_AGENTS,
  memoryMax: '10G',
  memorySwapMax: '2G',
  maxWorking: 4,
  maxAgents: 8,
  limitAgents: true,
  recordMemoryRefusals: false,
  autoCloseCompletedChildren: false,
  autoCloseIdleSeconds: 300,
  trustAgySeatWorkspace: false,
  minAvailable: '4G',
};
const UNITS = { K: 2 ** 10, M: 2 ** 20, G: 2 ** 30, T: 2 ** 40 };
const HEADROOM = 2 ** 30;
const COORDINATOR_NAME = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const TERMINAL_ADDRESS = /^t[0-9][0-9a-z]*$/;

export const isCoordinatorName = value => typeof value === 'string' && COORDINATOR_NAME.test(value) && !TERMINAL_ADDRESS.test(value);

export function bytes(text) {
  const match = /^([0-9]+)([KMGT]?)$/.exec(String(text));
  return match ? Number(match[1]) * (UNITS[match[2]] ?? 1) : NaN;
}

const names = value => Array.isArray(value) && value.every(name => typeof name === 'string');
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isApproval = ([id, value]) => !CATEGORIES.includes(id) && isRecord(value) && ['label', 'value', 'name', 'action'].every(name => typeof value[name] === 'string' && clean(value[name]) !== '');

export const configFile = (env = process.env) => env.HCT_CONFIG || env.HCT_DEFAULT_CONFIG || null;

export function readConfig(env = process.env) {
  const file = configFile(env);
  if (!file) return { ...DEFAULTS, approvalLabels: {} };
  let found;
  try {
    found = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new HctError(`hct の設定を読めない: ${error.message}`);
  }
  if (!isRecord(found)) throw new HctError(`hct の設定の形式が正しくない: ${file}`);
  found = { ...DEFAULTS, ...found };
  if (!isCoordinatorName(found.coordinatorName)) {
    if (typeof found.coordinatorName === 'string' && TERMINAL_ADDRESS.test(found.coordinatorName)) {
      throw new HctError(`hct の設定の coordinatorName はターミナル ID と同じ形にできない: ${clean(found.coordinatorName)}（${file}）`);
    }
    throw new HctError(`hct の設定の coordinatorName は英小文字・数字で始まり、英小文字・数字・ . _ - の 1〜32 文字にする: ${file}`);
  }
  const valid = ['personalOwners', 'companyAgents', 'personalAgents'].every(name => names(found[name]))
    && ['autoSelectPersonalAgent', 'limitAgents', 'recordMemoryRefusals', 'autoCloseCompletedChildren', 'trustAgySeatWorkspace'].every(name => typeof found[name] === 'boolean')
    && ['memoryMax', 'memorySwapMax', 'minAvailable'].every(name => Number.isFinite(bytes(found[name])))
    && ['maxWorking', 'maxAgents', 'autoCloseIdleSeconds'].every(name => Number.isInteger(found[name]) && found[name] > 0)
    && (found.approvalLabels === undefined || (isRecord(found.approvalLabels) && Object.entries(found.approvalLabels).every(isApproval)));
  if (!valid) throw new HctError(`hct の設定の値が正しくない: ${file}`);
  return {
    ...found,
    companyAgents: found.companyAgents.filter(agent => DEFAULT_AGENTS.includes(agent)),
    personalAgents: found.personalAgents.filter(agent => AGENTS.includes(agent)),
  };
}

export function picksAgent(env = process.env) {
  try {
    return readConfig(env).autoSelectPersonalAgent;
  } catch {
    return false;
  }
}

export function readApprovals(env = process.env) {
  try {
    const { approvalLabels } = readConfig(env);
    if (!approvalLabels) throw new HctError('hct の設定に approvalLabels がない');
    return { labels: Object.entries(approvalLabels).map(([id, { label, value, name, action }]) => ({ id, label, value, name: clean(name), action: clean(action) })), problem: '' };
  } catch (error) {
    return { labels: null, problem: clean(error.message) };
  }
}

export function classify(owners, { personalOwners }) {
  const personal = new Set(personalOwners.map(name => name.toLowerCase()));
  return owners.length > 0 && owners.every(name => name !== null && personal.has(name.toLowerCase())) ? 'personal' : 'company';
}

export async function selectAgent(requested, cwd, options) {
  return (await selectForSeat(requested, cwd, options)).agent;
}

export async function selectForSeat(requested, cwd, { config = readConfig(), run = runCommand, env = process.env } = {}) {
  const kind = classify(await remoteOwners(cwd, run), config);
  const allowed = kind === 'personal' ? config.personalAgents : config.companyAgents;
  if (requested === undefined) {
    if (!config.autoSelectPersonalAgent || kind !== 'personal') throw usageError('このリポジトリでは --agent は必須');
    const agent = allowed.find(name => AGENTS.includes(name) && locate(name, env));
    if (!agent) throw new HctError('このリポジトリで使えるエージェントが見つからない');
    return { agent, personal: true };
  }
  requireVendor(requested, kind, allowed);
  return { agent: requested, personal: kind === 'personal' };
}

function requireVendor(agent, kind, allowed) {
  if (!allowed.includes(agent)) {
    throw new HctError(`${agent} はこのリポジトリでは使えない（${kind === 'personal' ? '個人' : '会社または所有者不明'}の扱い。使えるのは ${allowed.join(' / ')}）`);
  }
}

export function availableMemory(text = fs.readFileSync('/proc/meminfo', 'utf8')) {
  const match = /^MemAvailable:\s+(\d+) kB$/m.exec(text);
  return match ? Number(match[1]) * 1024 : null;
}

const gigabytes = value => `${(value / UNITS.G).toFixed(1)}G`;

export function capacity({ working, agents, available, slice }, config, { memoryOnly = false } = {}) {
  const found = [];
  const reasons = [];
  if (!memoryOnly && working >= config.maxWorking) found.push(`稼働中のエージェントが ${working} 件（上限 ${config.maxWorking} 件）`);
  if (!memoryOnly && config.limitAgents !== false && agents >= config.maxAgents) found.push(`席のエージェントが ${agents} 件（上限 ${config.maxAgents} 件）`);
  if (available === null) found.push('空きメモリを確認できない');
  else if (available < bytes(config.minAvailable)) {
    reasons.push('available');
    found.push(`空きメモリが ${gigabytes(available)}（下限 ${config.minAvailable}）`);
  }
  if (slice.current !== null && slice.max - slice.current < HEADROOM) {
    reasons.push('slice');
    found.push(`エージェント全体の使用量が ${gigabytes(slice.current)}（上限 ${gigabytes(slice.max)}、残り 1G 未満）`);
  }
  return { found, reasons };
}

export const shortages = (...args) => capacity(...args).found;
