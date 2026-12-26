import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DUTIES } from './duties.mjs';
import { HctError, usageError } from './errors.mjs';
import { AGENTS } from './policy.mjs';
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

const COMMON = shared => [
  `指示は ${shared}/brief.md、引き継ぎは ${shared}/handoff.md にある。`,
  'work-tree スキルの「Seats」に従い、コミット・判断・外部への操作の前後に handoff.md を更新する。',
  '終わったとき、または進めなくなったときは、結果をファイルに書いて hct report <ファイル> を実行する。',
];

export const PROMPTS = {
  brief: shared => ['次の作業を担当してください。', ...COMMON(shared), 'まず brief.md を読んで始める。'],
  handoff: shared => [
    '別のエージェントが途中まで進めた作業を引き継いでください。', ...COMMON(shared),
    'まず brief.md と handoff.md を読み、git の状態と照らし合わせてから続ける。',
    'handoff.md に結果のない外部への操作があれば、やり直す前に実際の状態を確認する。',
  ],
  continue: shared => [
    '利用上限などで中断した作業を、この会話の続きから再開してください。', ...COMMON(shared),
    '先に git の状態と、途中だった外部への操作の結果を確認する。',
  ],
  coordinator: shared => [
    'work-tree スキルの「Coordinator」に従い、コーディネーターとして働いてください。',
    `前任の引き継ぎは ${shared}/handoff.md にある。`,
    'まず handoff.md を読み、hct ls で状況を確認し、要約して、私の指示を待ってください。',
  ],
};

const BUILDERS = {
  claude({ resume, session, model, prompt, shared, duty }) {
    return [
      ...(prompt ? [prompt] : []),
      resume ? '--resume' : '--session-id', session,
      '--append-system-prompt', duty,
      ...(model ? ['--model', model] : []),
      '--settings', JSON.stringify({ permissions: { allow: [`Read(/${shared}/**)`, `Edit(/${shared}/**)`] } }),
    ];
  },
  codex({ resume, session, model, prompt, shared, duty }) {
    return [
      ...(resume ? ['resume'] : []),
      '--no-daemon', '-s', 'workspace-write',
      ...(resume ? ['-c', `sandbox_workspace_write.writable_roots=${JSON.stringify([shared])}`] : ['--add-dir', shared]),
      '-c', `developer_instructions=${JSON.stringify(duty)}`,
      ...(model ? ['--model', model] : []),
      ...(resume ? [session] : []),
      ...(prompt ? [prompt] : []),
    ];
  },
  agy({ resume, model, prompt, shared, duty }) {
    if (resume) throw new HctError('agy の会話 ID を確認できないため再開しない');
    return ['--add-dir', shared, ...(model ? ['--model', model] : []), '--prompt-interactive', [duty, prompt].filter(Boolean).join('\n')];
  },
  pi({ session, model, prompt, duty }) {
    return ['--session-id', session, '--append-system-prompt', duty, ...(model ? ['--model', model] : []), ...(prompt ? ['--', prompt] : [])];
  },
};

export const choosesSession = agent => agent === 'claude' || agent === 'pi';

export function buildArguments({ agent, resume, session, model, prompt, shared, duty }) {
  assertAgent(agent);
  assertModel(model);
  if (prompt !== null && !Object.hasOwn(PROMPTS, prompt)) throw new HctError('起動の指示の種類が正しくない');
  if (!Object.hasOwn(DUTIES, duty)) throw new HctError('役割の種類が正しくない');
  if ((resume || choosesSession(agent)) && !isSession(session)) throw new HctError('セッション ID が正しくない');
  if (!path.isAbsolute(shared)) throw new HctError('共有フォルダーが正しくない');
  return BUILDERS[agent]({ resume, session, model, prompt: prompt && PROMPTS[prompt](shared).join(' '), shared, duty: DUTIES[duty] });
}

const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const ESCAPED = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}'\\]/gu;
const hexOf = character => Array.from(Buffer.from(character), byte => `\\x${byte.toString(16).padStart(2, '0')}`).join('');

export function quote(text) {
  if (/^[\w./:@%+=-]+$/.test(text)) return text;
  if (UNSEEN.test(text)) return `$'${text.replace(ESCAPED, hexOf)}'`;
  return `'${text.replaceAll("'", "'\\''")}'`;
}

const RESUMES = {
  claude: session => ['claude', '--resume', ...(session ? [session] : [])],
  codex: session => ['codex', 'resume', ...(session ? [session] : []), '--no-daemon'],
  pi: session => (session ? ['pi', '--session-id', session] : ['pi', '--resume']),
};

export function resumeCommand({ agent, session, cwd }) {
  if (!Object.hasOwn(RESUMES, agent ?? '')) return null;
  return `cd ${quote(cwd)} && ${RESUMES[agent](session).map(quote).join(' ')}`;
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

const DETECTORS = { claude: claudeSession, codex: codexSession, pi: piSession };

export function sessionOf(agent, pids) {
  if (!Object.hasOwn(DETECTORS, agent ?? '')) return null;
  const found = new Set(pids.map(pid => DETECTORS[agent](pid)).filter(Boolean));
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

const HOLDERS = {
  claude: session => claudePids().filter(pid => claudeSession(pid) === session),
  codex: session => allPids().filter(pid => openRollouts(pid).some(link => ROLLOUT.exec(link)[1] === session)),
  pi: session => allPids().filter(pid => piSession(pid) === session),
};

export const holdersOf = (agent, session) => (Object.hasOwn(HOLDERS, agent ?? '') && isSession(session) ? HOLDERS[agent](session) : []);

export function agentName(app) {
  const name = String(app ?? '').toLowerCase();
  if (name === 'antigravity') return 'agy';
  if (name === 'claude-code') return 'claude';
  return AGENTS.includes(name) ? name : null;
}
