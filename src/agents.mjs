import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DUTIES, dutyFor } from './duties.mjs';
import { HctError, usageError } from './errors.mjs';
import { clean } from './text.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MODEL = /^[A-Za-z0-9][\w.:/[\]-]{0,99}$/;
const ROLLOUT = /\/sessions\/\d{4}\/\d{2}\/\d{2}\/rollout-[^/]*-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/;
const HEAD_BYTES = 256 * 1024;

export const isSession = text => typeof text === 'string' && UUID.test(text);

export function assertAgent(agent) {
  if (!AGENTS.includes(agent)) throw usageError(`エージェントは ${AGENTS.join(' / ')} のどれか: ${clean(agent)}`);
  return agent;
}

export function assertModel(model) {
  if (model !== undefined && model !== null && !MODEL.test(model)) throw usageError(`--model の形式が正しくない: ${clean(model)}`);
  return model ?? null;
}

export function locate(program, env = process.env) {
  for (const directory of (env.PATH ?? '').split(path.delimiter).filter(path.isAbsolute)) {
    const file = path.join(directory, program);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch {
      continue;
    }
  }
  return null;
}

export function requireProgram(agent) {
  const program = locate(assertAgent(agent));
  if (!program) throw new HctError(`${agent} が見つからない`);
  return program;
}

const COMMON = (shared, generation) => [
  `指示は ${shared}/brief.md、引き継ぎは ${shared}/handoff.md にある。`,
  'work-tree スキルの「Seats」に従い、コミット・判断・外部への操作の前後に handoff.md を更新する。',
  ...(generation
    ? [
      `終わったとき、または進めなくなったときは、${shared}/result.md に結果を書き、続けて ${shared}/report.json に {"version":1,"status":"report","generation":"${generation}"}（自分の作業完了も伝えるときは "status":"done"）を書く。`,
      '監視が動いていない環境や旧ホストでは、従来どおり結果をファイルに書いて hct report <ファイル>（完了時は hct done）を実行する。',
    ]
    : ['終わったとき、または進めなくなったときは、結果をファイルに書いて hct report <ファイル> を実行する。']),
];

export const PROMPTS = {
  brief: (shared, generation = null) => ['次の作業を担当してください。', ...COMMON(shared, generation), 'まず brief.md を読んで始める。'],
  handoff: (shared, generation = null) => [
    '別のエージェントが途中まで進めた作業を引き継いでください。', ...COMMON(shared, generation),
    'まず brief.md と handoff.md を読み、git の状態と照らし合わせてから続ける。',
    'handoff.md に結果のない外部への操作があれば、やり直す前に実際の状態を確認する。',
  ],
  continue: (shared, generation = null) => [
    '利用上限などで中断した作業を、この会話の続きから再開してください。', ...COMMON(shared, generation),
    '先に git の状態と、途中だった外部への操作の結果を確認する。',
  ],
  coordinator: shared => [
    'work-tree スキルの「Coordinator」に従い、コーディネーターとして働いてください。',
    `前任の引き継ぎは ${shared}/handoff.md にある。`,
    'まず handoff.md を読み、hct ls で状況を確認し、要約して、私の指示を待ってください。',
  ],
};

const CONTRACTS = {
  claude: {
    alias: 'claude-code',
    assignsSession: true,
    detect: claudeSession,
    holders: session => claudePids().filter(pid => claudeSession(pid) === session),
    resume: session => ['claude', '--resume', ...(session ? [session] : [])],
    build: ({ resume, session, model, prompt, shared, duty }) => [
      ...(prompt ? [prompt] : []),
      resume ? '--resume' : '--session-id', session,
      '--append-system-prompt', duty,
      ...(model ? ['--model', model] : []),
      '--settings', JSON.stringify({ permissions: { allow: [`Read(/${shared}/**)`, `Edit(/${shared}/**)`] } }),
    ],
  },
  codex: {
    detect: codexSession,
    holders: session => allPids().filter(pid => openRollouts(pid).some(link => ROLLOUT.exec(link)[1] === session)),
    resume: session => ['codex', 'resume', ...(session ? [session] : []), '--no-daemon'],
    build: ({ resume, session, model, prompt, shared, duty }) => [
      ...(resume ? ['resume'] : []),
      '--no-daemon', '-s', 'workspace-write',
      ...(resume ? ['-c', `sandbox_workspace_write.writable_roots=${JSON.stringify([shared])}`] : ['--add-dir', shared]),
      '-c', `developer_instructions=${JSON.stringify(duty)}`,
      ...(model ? ['--model', model] : []),
      ...(resume ? [session] : []),
      ...(prompt ? [prompt] : []),
    ],
  },
  pi: {
    assignsSession: true,
    detect: piSession,
    holders: session => allPids().filter(pid => piSession(pid) === session),
    resume: session => (session ? ['pi', '--session-id', session] : ['pi', '--resume']),
    build: ({ session, model, prompt, duty }) => [
      '--session-id', session, '--append-system-prompt', duty, ...(model ? ['--model', model] : []), ...(prompt ? ['--', prompt] : []),
    ],
  },
  agy: {
    alias: 'antigravity',
    build: ({ model, prompt, shared, duty, trustWorkspace }) => [
      '--no-server', '--add-dir', shared,
      ...(trustWorkspace ? ['--settings', JSON.stringify({ trustedWorkspaces: [trustWorkspace] })] : []),
      ...(model ? ['--model', model] : []),
      '-i', `${duty}\n\n${prompt}`,
    ],
  },
};

export const AGENTS = Object.keys(CONTRACTS);
export const DEFAULT_AGENTS = ['claude', 'codex', 'pi'];
const contract = agent => AGENTS.includes(agent) ? CONTRACTS[agent] : null;
export const choosesSession = agent => Boolean(contract(agent)?.assignsSession);
export const detectsSession = agent => Boolean(contract(agent)?.detect);

export function buildArguments({ agent, resume, session, model, prompt, shared, duty, picksAgent, generation = null, trustWorkspace = null }) {
  assertAgent(agent);
  assertModel(model);
  if (prompt !== null && !Object.hasOwn(PROMPTS, prompt)) throw new HctError('起動の指示の種類が正しくない');
  if (!Object.hasOwn(DUTIES, duty)) throw new HctError('役割の種類が正しくない');
  if ((resume || choosesSession(agent)) && !isSession(session)) throw new HctError('セッション ID が正しくない');
  if (!path.isAbsolute(shared)) throw new HctError('共有フォルダーが正しくない');
  if (generation !== null && (typeof generation !== 'string' || !/^[0-9a-f]{16}$/.test(generation))) {
    throw new HctError('作業世代の指定が正しくない');
  }
  if (!detectsSession(agent) && (resume || session != null || !['brief', 'handoff'].includes(prompt) || duty !== 'seat')) {
    throw new HctError(`${agent} は子の席の新しい会話でのみ使える`);
  }
  let trusted = null;
  if (trustWorkspace !== null && trustWorkspace !== undefined) {
    if (agent !== 'agy' || duty !== 'seat') throw new HctError('信頼する作業フォルダーは agy の子の席だけで使える');
    if (typeof trustWorkspace !== 'string' || !path.isAbsolute(trustWorkspace) || trustWorkspace.includes('\0')) {
      throw new HctError('信頼する作業フォルダーが正しくない');
    }
    const normalized = path.resolve(trustWorkspace);
    const resolvedShared = path.resolve(shared);
    if (
      normalized === path.parse(normalized).root
      || normalized === resolvedShared
      || normalized.startsWith(`${resolvedShared}/`)
      || resolvedShared.startsWith(`${normalized}/`)
    ) {
      throw new HctError('信頼する作業フォルダーが正しくない');
    }
    trusted = normalized;
  }
  return CONTRACTS[agent].build({
    resume,
    session,
    model,
    prompt: prompt && PROMPTS[prompt](shared, generation).join(' '),
    shared,
    duty: dutyFor(duty, { picksAgent }),
    trustWorkspace: trusted,
  });
}

const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const ESCAPED = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}'\\]/gu;
const hexOf = character => Array.from(Buffer.from(character), byte => `\\x${byte.toString(16).padStart(2, '0')}`).join('');

export function quote(text) {
  if (/^[\w./:@%+=-]+$/.test(text)) return text;
  if (UNSEEN.test(text)) return `$'${text.replace(ESCAPED, hexOf)}'`;
  return `'${text.replaceAll("'", "'\\''")}'`;
}

export function resumeCommand({ agent, session, cwd }) {
  const words = contract(agent)?.resume?.(session);
  return words ? `cd ${quote(cwd)} && ${words.map(quote).join(' ')}` : null;
}

export const swapCommand = (slug, { agent, model, resume, force }) => [
  'hct', 'swap', slug, agent, ...(resume ? ['--resume'] : []), ...(model ? ['--model', model] : []), ...(force ? ['--force'] : []),
].map(quote).join(' ');

const home = (env = process.env) => env.HOME || os.homedir();
export const claudeFolder = (env = process.env) => env.CLAUDE_CONFIG_DIR || path.join(home(env), '.claude');
export const codexFolder = (env = process.env) => env.CODEX_HOME || path.join(home(env), '.codex');
export const piFolder = (env = process.env) => env.PI_CODING_AGENT_DIR || path.join(home(env), '.pi', 'agent');

export function processStart(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  } catch {
    return null;
  }
}

function claudeSession(pid) {
  try {
    const found = JSON.parse(fs.readFileSync(path.join(claudeFolder(), 'sessions', `${pid}.json`), 'utf8'));
    return isSession(found.sessionId) && String(found.procStart) === processStart(pid) ? found.sessionId : null;
  } catch {
    return null;
  }
}

export function firstLine(file) {
  const descriptor = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(HEAD_BYTES);
    const text = buffer.toString('utf8', 0, fs.readSync(descriptor, buffer, 0, HEAD_BYTES, 0));
    return text.split('\n', 1)[0];
  } finally {
    fs.closeSync(descriptor);
  }
}

function openRollouts(pid) {
  let names;
  try { names = fs.readdirSync(`/proc/${pid}/fd`); } catch { return []; }
  return names.flatMap(name => {
    try { return [fs.readlinkSync(`/proc/${pid}/fd/${name}`)]; } catch { return []; }
  }).filter(link => ROLLOUT.test(link));
}

function codexSession(pid) {
  const found = new Set(openRollouts(pid).filter(link => {
    try {
      const { payload } = JSON.parse(firstLine(link));
      return payload.id === ROLLOUT.exec(link)[1] && payload.source === 'cli';
    } catch {
      return false;
    }
  }).map(link => ROLLOUT.exec(link)[1]));
  return found.size === 1 ? [...found][0] : null;
}

function piSession(pid) {
  try {
    const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    const session = argv[argv.indexOf('--session-id') + 1];
    return argv.includes('--session-id') && isSession(session) ? session : null;
  } catch {
    return null;
  }
}

export function sessionOf(agent, pids) {
  const detect = contract(agent)?.detect;
  if (!detect) return null;
  const found = new Set(pids.map(pid => detect(pid)).filter(Boolean));
  return found.size === 1 ? [...found][0] : null;
}

const allPids = () => fs.readdirSync('/proc').filter(name => /^\d+$/.test(name)).map(Number);

function claudePids() {
  try {
    return fs.readdirSync(path.join(claudeFolder(), 'sessions')).filter(name => /^\d+\.json$/.test(name)).map(name => Number.parseInt(name, 10));
  } catch {
    return [];
  }
}

export const holdersOf = (agent, session) => isSession(session) ? contract(agent)?.holders?.(session) ?? [] : [];

export function agentName(app) {
  const name = String(app ?? '').toLowerCase();
  return AGENTS.find(agent => agent === name || CONTRACTS[agent].alias === name) ?? null;
}
