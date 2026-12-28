import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_AGENTS, assertAgent, locate, requireProgram, resumeCommand } from './agents.mjs';
import { HctError, usageError } from './errors.mjs';
import { attachCommand, listTerminals, readAllSessions } from './hc.mjs';
import { findTranscript } from './limits.mjs';
import { withLock } from './lock.mjs';
import { hasRequest, keptLabels, readRecord, readSeat, recoverNode, withNode } from './nodes.mjs';
import { describeLost, findLost, isAutomatic, observe, parentsFirst } from './observe.mjs';
import { readConfig } from './policy.mjs';
import { describeShown, showInsteadOfAttaching } from './rex.mjs';
import { createSeat, howToCheck, replaceAgent, restoreSeat } from './seats.mjs';
import { clean } from './text.mjs';
import { isSlug, slugOf } from './tree.mjs';

const SLUG = 'coord';
const UP_LOCK_MS = 240_000;
const BRIEF = `# コーディネーター

work-tree スキルの「Coordinator」に従い、作業の分割・指示・結果の回収を行う。
リポジトリは編集しない。
`;

function defaultFolder() {
  const workspace = path.join(os.homedir(), 'workspace');
  if (!fs.existsSync(workspace)) throw usageError('~/workspace がないため、作業用のフォルダーを --cwd で指定する');
  return workspace;
}

function chooseAgent(agent) {
  if (agent !== undefined) {
    if (!DEFAULT_AGENTS.includes(agent)) throw usageError(`--agent は ${DEFAULT_AGENTS.join(' / ')} のどれか: ${clean(agent)}`);
    requireProgram(assertAgent(agent));
    return agent;
  }
  const found = DEFAULT_AGENTS.find(name => locate(name));
  if (!found) throw new HctError(`${DEFAULT_AGENTS.join(' / ')} が見つからない`);
  return found;
}

const isFolder = place => Boolean(fs.statSync(place, { throwIfNoEntry: false })?.isDirectory());

function chooseFolder(cwd) {
  const folder = path.resolve(cwd ?? defaultFolder());
  if (!isFolder(folder)) throw usageError(`--cwd のフォルダーがない: ${clean(folder)}`);
  return fs.realpathSync(folder);
}

async function find() {
  const terminals = await listTerminals();
  const holders = terminals.filter(terminal => slugOf(terminal) === SLUG);
  if (holders.length > 1) throw new HctError(`${SLUG} が複数ある: ${holders.map(({ address }) => address).join(', ')}`);
  if (holders.length === 1) return holders[0];
  const { coordinatorName } = readConfig();
  const unmanaged = terminals.find(terminal => terminal.name === coordinatorName && !slugOf(terminal));
  if (unmanaged) {
    throw new HctError(`${unmanaged.address} が ${coordinatorName} という名前で動作中。使うなら hct adopt ${unmanaged.address} --as ${SLUG} を実行する`);
  }
  return undefined;
}

function hasNoAgent(record, holder) {
  if (record?.kind !== 'seat' || record.phase === 'closed') return false;
  const seat = readSeat(SLUG);
  return Boolean(seat?.alive) && seat.pid === holder.pid && seat.phase === 'empty' && !hasRequest(SLUG);
}

async function refill(record, { agent, cwd, fresh, force }) {
  const chosen = agent === undefined ? record.agent : chooseAgent(agent);
  const isSame = chosen === record.agent;
  const resume = !fresh && isSame && Boolean(findTranscript(chosen, record.sessions[chosen]));
  const result = await replaceAgent(SLUG, chosen, { resume, model: isSame ? record.model : undefined, force });
  return {
    address: result.record.terminal.address,
    message: `コーディネーターのエージェントがいなかったため、同じ席で${resume ? '同じ会話を再開した' : '新しく起動した'}`,
    problem: result.started ? '' : result.reason,
    notice: cwd !== undefined && chooseFolder(cwd) !== record.cwd ? `席のフォルダーは変えられないため --cwd は使っていない: ${clean(record.cwd)}` : '',
  };
}

async function openCoordinator({ agent, cwd, fresh, force }) {
  const holder = await find();
  if (!holder) await withNode(SLUG, () => recoverNode(SLUG));
  const record = readRecord(SLUG);
  if (holder && hasNoAgent(record, holder)) {
    try {
      return await refill(record, { agent, cwd, fresh, force });
    } catch (error) {
      if (!error.busy) throw error;
    }
  }
  if (holder) {
    return {
      address: holder.address, message: 'コーディネーターは動作中', isSilent: !holder.status,
      notice: fresh ? `動作中のため --new は使っていない。新しい会話で始めるなら hct swap ${SLUG} <エージェント>` : '',
    };
  }
  const isOpen = Boolean(record) && record.phase !== 'closed';
  const canContinue = isOpen && !fresh && (agent === undefined || agent === record.agent)
    && (cwd === undefined || chooseFolder(cwd) === record.cwd);
  const isAdopted = isOpen && record.kind === 'adopted';
  const session = isAdopted ? record.sessions[record.agent] ?? null : null;
  const adopted = isAdopted && canContinue && isFolder(record.cwd) && findTranscript(record.agent, session) ? { session, terminal: record.terminal } : null;
  const start = () => withNode(SLUG, () => createSeat({
    slug: SLUG, agent: adopted ? record.agent : chooseAgent(agent), cwd: adopted ? record.cwd : chooseFolder(cwd),
    brief: BRIEF, prompt: 'coordinator', force, fresh: true, adopted,
    labels: { ...(adopted ? keptLabels(record.labels) : {}), 'tree.slug': SLUG, 'tree.role': 'coordinator', 'wait.subject': `work:${SLUG}` },
  }));
  const canRestore = canContinue && record.kind === 'seat' && (record.terminal !== null || record.previous.length > 0);
  const result = canRestore ? await restoreSeat(SLUG, { force }) : await start();
  const before = isAdopted && !adopted ? resumeCommand({ agent: record.agent, session, cwd: record.cwd }) : null;
  return {
    address: result.record.terminal.address,
    message: result.resumed || adopted ? 'コーディネーターを作り直し、同じ会話を再開した' : 'コーディネーターを起動した',
    problem: result.started ? '' : result.reason,
    notice: before ? `以前のコーディネーターの会話は引き継いでいない。開くなら: ${before}` : result.handover ?? '',
  };
}

const write = line => process.stdout.write(`${line}\n`);

function setApart(lost) {
  const seats = parentsFirst(lost.filter(entry => entry.kind === 'seat' && !isAutomatic(entry)));
  return [
    ...(seats.length > 0 ? ['止められたか終了した席と、失われた理由が分からない席（まとめての作り直しには含めない）:'] : []),
    ...seats.flatMap(({ slug, agent, reason, phase, cwd, command }) => [
      `  ${slug}  ${agent}  ${phase === 'closing' ? '閉じる途中' : phase === 'releasing' ? '解放の途中で中断' : reason}  ${clean(cwd)}`,
      phase === 'closing' ? `    続き: ${command}` : `    ${['released', 'releasing'].includes(phase) ? '復元' : '作り直す'}: ${command}。不要なら: hct close ${slug}`,
    ]),
  ];
}

export function lostLines(lost) {
  const seats = parentsFirst(lost.filter(isAutomatic));
  const adopted = lost.filter(({ kind }) => kind === 'adopted');
  const broken = lost.filter(({ error }) => error);
  return [
    ...(seats.length > 0 ? ['動いていない席:'] : []),
    ...seats.map(({ slug, agent, reason, resumable, cwd }) => `  ${slug}  ${agent}  ${reason}  ${resumable ? '会話を再開できる' : '会話は新しく始まる'}  ${clean(cwd)}`),
    ...(seats.length > 0 ? [`作り直す: hct up --restore${seats.length > 1 ? '（すべて）、または hct up --restore <slug>' : ''}`, '不要なら: hct close <slug>'] : []),
    ...setApart(lost),
    ...(adopted.length > 0 ? ['再起動で失われたセッション（席ではないため自動では作り直さない）:'] : []),
    ...adopted.flatMap(({ slug, agent, session, cwd, command }) => [
      `  ${slug}  ${agent ?? 'エージェント不明'}  ${clean(cwd)}`,
      `    ${command ? `再開: ${command}${session ? '' : '（会話の ID は不明。一覧から選ぶ）'}` : '再開のコマンドは不明'}`,
    ]),
    ...(adopted.length > 0 ? ['再開した後: hct adopt <ID> --as <slug>。不要なら: hct close <slug>'] : []),
    ...broken.map(({ slug, error }) => `  ${slug}: ${error}`),
  ];
}

export async function restore(slugs, { force }) {
  const lost = findLost(await readAllSessions());
  const seats = parentsFirst(lost.filter(({ kind }) => kind === 'seat'));
  const unknown = slugs.filter(slug => !seats.some(entry => entry.slug === slug));
  const [empty] = unknown.map(slug => [slug, isSlug(slug) ? readRecord(slug) : null]).filter(([slug, record]) => record?.kind === 'seat' && record.phase !== 'closed' && readSeat(slug)?.alive);
  if (empty) {
    const [slug, { agent, sessions }] = empty;
    const action = findTranscript(agent, sessions[agent]) ? ' --resume で会話を続ける' : ' で新しい会話を始める';
    throw new HctError(`${slug} の席は残っている。エージェントがいないなら hct swap ${slug} ${agent}${action}`);
  }
  if (unknown.length > 0) throw new HctError(`作り直せる席がない: ${unknown.map(clean).join(', ')}。hct up --no-attach で確認する`, 3);
  const wanted = slugs.length > 0 ? seats.filter(({ slug }) => slugs.includes(slug)) : seats.filter(isAutomatic);
  if (slugs.length === 0) setApart(lost).forEach(write);
  if (wanted.length === 0) {
    write('作り直す席はない');
    return;
  }
  const failed = [];
  for (const { slug } of wanted) {
    try {
      const { record, started, resumed, reason } = await restoreSeat(slug, { force });
      write(`${slug} を作り直した: ${record.terminal.address}（${resumed ? '同じ会話を再開' : '新しい会話'}）`);
      if (!started) write(`  確認が必要: ${reason}。${howToCheck(record, `hct why ${slug}`)}`);
    } catch (error) {
      failed.push(slug);
      process.stderr.write(`hct: ${slug}: ${error.message}\n`);
    }
  }
  if (failed.length > 0) throw new HctError(`作り直していない席: ${failed.join(', ')}`);
}

export async function up({ agent, cwd, attach = true, fresh = false, force = false } = {}) {
  const all = await readAllSessions();
  await observe(all);
  const { address, message, problem, isSilent, notice } = await withLock('up', () => openCoordinator({ agent, cwd, fresh, force }), { limit: UP_LOCK_MS });
  write(`${message}: ${address}`);
  if (notice) write(notice);
  if (problem) write(`確認が必要: ${problem}。接続して画面を確認する`);
  if (isSilent) write('エージェントの状態が報告されていない。シェルだけが残っている場合は、接続して exit してから hct up をやり直す');
  const now = await readAllSessions();
  for (const line of lostLines(describeLost(now).filter(({ starting }) => !starting))) write(line);
  if (!attach || process.env.HC_TERMINAL_ID || !process.stdin.isTTY || !process.stdout.isTTY) {
    write(`接続: ${attachCommand(address)}`);
    return;
  }
  const terminal = now.terminals.find(other => other.address === address);
  const shown = terminal && await showInsteadOfAttaching(terminal);
  if (shown) {
    write(describeShown(shown));
    return;
  }
  const code = await new Promise((resolve, reject) => {
    spawn('hc', ['attach', address], { stdio: 'inherit' }).on('error', reject).on('close', resolve);
  });
  if (code !== 0) throw new HctError(`${address} に接続できない（終了コード ${code}）`);
}
