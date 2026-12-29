import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_AGENTS, assertAgent, assertModel, buildArguments, choosesSession, detectsSession, holdersOf, isSession, requireProgram, sessionOf, swapCommand } from './agents.mjs';
import { HctError, notFound, usageError } from './errors.mjs';
import { hasUnrecordedDone } from './file-report.mjs';
import { describeFolder } from './folder.mjs';
import { attachCommand, readAllSessions, readSession, rpc, setLabels } from './hc.mjs';
import { findTranscript, hasConversation } from './limits.mjs';
import { withLock } from './lock.mjs';
import {
  appendHistory, appendShared, archiveNode, conversationOf, createNode, currentResultId, dropRequest, fitsShared, hasRequest, isLive, keptLabels, listRecords, newId, newRecord, nodeDirectory, ownerOf, passesThrough,
  placeOf, readRecord, readSeat, readShared, readSupervisorConfig, readText, recordLabels, requireOutsideState, requireShared, resultState, samePlace, setAside, sharedDirectory, sharedFile, sliceOf, stateDirectory, storedLinkUrls, takeRequest,
  UNWRITTEN, withNode, writeRecord, writeRequest, writeShared, writeSupervisorConfig,
} from './nodes.mjs';
import { availableMemory, capacity, configFile, readConfig, selectForSeat } from './policy.mjs';
import { recordRefusal } from './refusals.mjs';
import { foregroundPids } from './resume.mjs';
import { requireLimit, sliceIsEmpty, stopSlice } from './slices.mjs';
import { clean } from './text.mjs';
import { assertSlug, roleFor, slugOf } from './tree.mjs';
import { isMeantFor, listActive, shortId } from './waits.mjs';

const CONFIRM_MS = 60_000;
const QUESTION_MS = 3_000;
const STOP_MS = 25_000;
const START_LOCK_MS = 90_000;
const UNATTENDED_LOCK_MS = 5_000;
const SESSION_MS = 5_000;
const PICK_UP_MS = 20_000;
const SETTLE_MS = 6_000;
const POLL_MS = 200;
const MAX_PREVIOUS = 20;
const NAME_LENGTH = 32;

const pause = time => new Promise(resolve => { setTimeout(resolve, time); });
const live = terminals => terminals.filter(terminal => terminal.state === 'live');

export const HANDOFF = `# 引き継ぎ

コミット・判断・外部への操作・待ちの登録のたびに更新する。
外部への操作は、実行前に意図を、実行後に結果を書く。

## 完了したこと

## 次の一手

## 判断と却下した案

## テスト結果

## 待ち

## 外部への操作（意図 → 結果）
`;

export function terminalOf(record, { core, terminals }) {
  return live(terminals).find(terminal => samePlace(record.terminal, placeOf(core, terminal))) ?? null;
}

export function settle(record, { core, terminals }) {
  const started = record.launch && live(terminals).find(terminal => terminal.labels?.['seat.launch'] === record.launch);
  if (!started || samePlace(record.terminal, placeOf(core, started))) return record;
  return { ...record, terminal: placeOf(core, started) };
}

export function unmanagedChildren(terminals, address) {
  const found = [];
  const seen = new Set([address]);
  const walk = parent => {
    for (const terminal of terminals) {
      if (terminal.parent !== parent || seen.has(terminal.address)) continue;
      seen.add(terminal.address);
      if (slugOf(terminal)) continue;
      if (terminal.state === 'live') found.push(terminal);
      walk(terminal.address);
    }
  };
  walk(address);
  return found;
}

export function untraceable(terminals, cwd) {
  const byAddress = new Map(terminals.map(terminal => [terminal.address, terminal]));
  const isBroken = terminal => {
    const seen = new Set();
    for (let current = terminal; !slugOf(current) && current.parent && !seen.has(current.address); current = byAddress.get(current.parent)) {
      if (!byAddress.has(current.parent)) return true;
      seen.add(current.address);
    }
    return false;
  };
  return live(terminals).filter(terminal => (terminal.cwd === cwd || terminal.cwd?.startsWith(`${cwd}/`)) && isBroken(terminal));
}

export function dependents({ terminals }, address) {
  const found = [];
  const seen = new Set([address]);
  const walk = parent => {
    for (const terminal of live(terminals)) {
      if (terminal.parent !== parent || !terminal.die_with_parent || seen.has(terminal.address)) continue;
      seen.add(terminal.address);
      found.push(terminal);
      walk(terminal.address);
    }
  };
  walk(address);
  return found;
}

const named = terminals => terminals.map(terminal => [terminal.address, clean(terminal.name)].filter(Boolean).join(' ')).join(', ');

function refuseChildren({ core, terminals }, { slug, terminal, cwd }, { isUnattended = false } = {}) {
  if (terminal?.core !== core) return;
  const unknown = untraceable(terminals, cwd);
  if (unknown.length > 0 && isUnattended) throw new HctError(`同じフォルダーで、起動元の記録がないターミナルが動いている: ${named(unknown)}`);
  if (unknown.length > 0) {
    process.stderr.write(`hct: 警告: 同じフォルダーで、起動元の記録がないターミナルが動いている: ${named(unknown)}。${slug} の旧エージェントが起動したものなら、書き込みが重なる前に止める\n`);
  }
  const found = unmanagedChildren(terminals, terminal.address);
  if (found.length === 0) return;
  throw new HctError(`${slug} のエージェントが起動した管理外のターミナルが動いている: ${named(found)}。内容を確認し、不要なら hc kill <ID>、続けるなら hct adopt <ID> --as <slug> --parent ${slug} を実行してからやり直す`);
}

function requireSeat(slug) {
  const record = readRecord(assertSlug(slug));
  if (!record || record.phase === 'closed') throw notFound(`席が見つからない: ${slug}`);
  if (record.kind !== 'seat') {
    throw new HctError(`${slug} は hct run で起動した席ではないため操作できない。引き継ぎを書かせ、エージェントを終了してから、同じ slug で hct run（coord は hct up）を実行する`);
  }
  return record;
}

const elsewhere = slug => new HctError(`${slug} は別の hc の席。その hc（HC_SESSION・HC_SOCKET）を使う環境で実行する`);

function refuseElsewhere(record, core) {
  const owner = ownerOf(record);
  if (owner && owner !== core) throw elsewhere(record.slug);
}

async function requireOwnProcesses(slug, record, all) {
  const terminal = record && terminalOf(record, all);
  const isOwn = Boolean(record) && ownerOf(record) === all.core;
  const strayPid = () => {
    const seat = readSeat(slug);
    return seat?.alive && seat.pid !== terminal?.pid ? seat.pid : null;
  };
  for (const deadline = Date.now() + SETTLE_MS; isOwn && strayPid() && Date.now() < deadline;) await pause(POLL_MS);
  const pid = strayPid();
  if (!pid && (isOwn || await sliceIsEmpty(sliceOf(slug)))) return;
  if (record) refuseElsewhere(record, all.core);
  throw new HctError(`${slug} のプロセス（${pid ? `監督プロセスの PID ${pid}` : sliceOf(slug)}）が動いているが、この hc の席のものと確認できないため止めない。どこで起動したものかを確かめてからやり直す`);
}

function cgroupOf(pid) {
  try { return fs.readFileSync(`/proc/${pid}/cgroup`, 'utf8'); } catch { return ''; }
}

function refuseOpenConversation({ terminals }, slug, agent, session) {
  const pid = holdersOf(agent, session).find(found => !cgroupOf(found).includes(`/${sliceOf(slug)}/`));
  if (!pid) return;
  const holder = live(terminals).find(terminal => foregroundPids(terminal.pid).map(Number).includes(pid));
  throw new HctError(`${slug} の会話（${session}）は ${holder ? `${named([holder])} で` : 'ほかで'}動作中（PID ${pid}）。同じ会話を 2 つのエージェントで開くと書き込みが重なるため再開しない。そちらを終了してからやり直す`);
}

function liveSeat(slug, all) {
  const seated = live(all.terminals).find(terminal => slugOf(terminal) === slug);
  const stored = readRecord(assertSlug(slug));
  if (seated && (!stored || stored.kind !== 'seat' || stored.phase === 'closed')) {
    throw new HctError(`${slug}（${seated.address}）は席ではないため差し替えられない。引き継ぎを書かせ、エージェントを終了してから、同じ slug で hct run（coord は hct up）を実行する`);
  }
  const record = settle(requireSeat(slug), all);
  refuseElsewhere(record, all.core);
  const terminal = terminalOf(record, all);
  if (!terminal) throw new HctError(`${slug} の席が動いていない。hct up --restore ${slug} で作り直す`);
  const seat = readSeat(slug);
  if (!seat?.alive || seat.pid !== terminal.pid) throw new HctError(`${slug} の監督プロセスを確認できない（${terminal.address}）`);
  return { record, terminal, seat };
}

function refuseSelf(slug, address) {
  if (process.env.HC_TERMINAL_ID === address || cgroupOf('self').includes(`/${sliceOf(slug)}/`)) {
    throw new HctError(`${slug} 自身の中からは実行できない。親のセッションか、別のシェルで実行する`);
  }
}

export function countAgents({ terminals, core }, except) {
  const running = live(terminals).filter(terminal => slugOf(terminal) !== except);
  const busy = new Set(running.filter(terminal => terminal.status?.state === 'working').map(terminal => terminal.address));
  let agents = 0;
  for (const { slug, record } of listRecords()) {
    if (slug === except || record?.kind !== 'seat' || record.phase === 'closed') continue;
    const terminal = terminalOf(settle(record, { core, terminals }), { core, terminals });
    if (!terminal) continue;
    const seat = readSeat(slug);
    const stopped = seat?.phase === 'empty' && (record.phase !== 'starting' || seat.request === record.request);
    if (stopped) continue;
    agents += 1;
    const hasReported = terminal.status && terminal.status.app !== 'seat';
    if (record.phase === 'starting' && !hasReported) busy.add(terminal.address);
  }
  return { working: busy.size, agents };
}

async function requireCapacity(all, slug, { force = false } = {}) {
  const config = readConfig();
  const slice = await requireLimit(stateDirectory(), { config });
  const { found, reasons } = capacity({ ...countAgents(all, slug), available: availableMemory(), slice }, config, { memoryOnly: slug === 'coord' });
  if (found.length === 0) return;
  if (!force && config.recordMemoryRefusals && reasons.length) {
    try {
      recordRefusal(reasons);
    } catch {
      found.push('メモリ不足による起動拒否を記録できない');
    }
  }
  if (!force) throw new HctError(`新しいエージェントを起動しない: ${found.join('、')}。ほかの作業を終えてからやり直す。承知で起動するなら --force を付ける`);
  process.stderr.write(`hct: 警告: 基準を外れたまま起動する: ${found.join('、')}\n`);
}

export function chooseName(slug, terminals, config = readConfig()) {
  const taken = new Set(live(terminals).map(terminal => terminal.name));
  const base = slug === 'coord' ? config.coordinatorName : slug.replaceAll('.', '-').slice(0, NAME_LENGTH);
  let name = base;
  for (let number = 2; taken.has(name); number += 1) {
    const suffix = `-${number}`;
    name = base.slice(0, NAME_LENGTH - suffix.length) + suffix;
  }
  return name;
}

const environment = () => ({
  ...(process.env.XDG_STATE_HOME && { XDG_STATE_HOME: process.env.XDG_STATE_HOME }),
  HCT_CONFIG: process.env.HCT_CONFIG ? path.resolve(process.env.HCT_CONFIG) : '',
});

function requestFor(record, { program, resume, prompt }) {
  return {
    id: record.request,
    slug: record.slug,
    agent: record.agent,
    program,
    resume,
    session: record.sessions[record.agent] ?? null,
    model: record.model,
    prompt,
    generation: record.generation ?? null,
  };
}

function requireSupervisor() {
  const supervisor = process.env.HCT_SEAT;
  if (!supervisor) throw new HctError('席の監督プロセスが見つからない');
  return supervisor;
}

export function requireSafeProgram(program, { slug, cwd }) {
  if ([cwd, nodeDirectory(slug)].some(place => passesThrough(place, program))) {
    throw new HctError(`エージェントが書き込めるフォルダーにある ${path.basename(program)} は起動しない`);
  }
  return program;
}

async function launch(record, all, start, { config = readConfig() } = {}) {
  const supervisor = requireSupervisor();
  const next = writeRecord({ ...record, phase: 'starting', core: all.core, launch: newId(), request: newId(), requested_ms: Date.now(), turn: 0 });
  dropRequest(next.slug);
  writeRequest(next.slug, requestFor(next, start));
  const parentSlug = next.labels['tree.parent'];
  const parent = parentSlug && parentSlug !== 'coord' && live(all.terminals).find(terminal => slugOf(terminal) === parentSlug);
  const request = {
    argv: [supervisor, 'run', nodeDirectory(next.slug)],
    name: chooseName(next.slug, all.terminals, config),
    cwd: next.cwd,
    labels: { ...recordLabels(next), 'seat.launch': next.launch, 'agent.name': next.agent },
    ...(parent ? { parent: parent.address } : { no_parent: true }),
    outlive_parent: true,
    no_notify: true,
    env: environment(),
  };
  const terminal = await rpc('terminal.run', request).catch(error => {
    if (error.kind) {
      dropRequest(next.slug);
      writeRecord({ ...record, core: all.core });
      throw error;
    }
    throw Object.assign(new HctError(`席を起動できたか確認できない: ${clean(error.message)}`), { isUncertain: true });
  });
  if (!terminal?.address) throw new HctError('hc がターミナルを作れなかった');
  return writeRecord({ ...next, terminal: placeOf(all.core, terminal) });
}

export async function confirmStart(record, { needsTurn, limit = CONFIRM_MS } = {}) {
  const { slug, request, terminal: { address }, turn } = record;
  const began = Date.now();
  let asked = null;
  for (;;) {
    const seat = readSeat(slug);
    const { terminal } = await readSession(address);
    const { status } = terminal;
    if (terminal.state !== 'live') return { started: false, reason: '席のターミナルが終了した' };
    if (seat?.request === request && seat.phase === 'empty') return { started: false, reason: `エージェントが起動しなかった（${clean(status?.app === 'seat' ? status.msg : '') || '理由不明'}）` };
    if (seat?.phase === 'empty' && seat.failed && seat.at >= record.requested_ms) return { started: false, reason: `起動指定を受け付けなかった（${clean(status?.msg) || '理由不明'}）` };
    if (seat?.request === request && seat.phase === 'running') {
      const own = status && status.app !== 'seat';
      if (own && (['working', 'done', 'error'].includes(status.state) || (terminal.turn > turn && status.state === 'idle'))) return { started: true };
      if (own && !needsTurn && status.state === 'idle') return { started: true };
      if (own && status.state === 'blocked') {
        asked ??= Date.now();
        if (Date.now() - asked > QUESTION_MS) return { started: false, reason: 'エージェントが起動時の確認への回答を待っている' };
      } else asked = null;
      if (!status && seat.alive) {
        try { process.kill(seat.pid, 'SIGUSR1'); } catch { asked = null; }
      }
    }
    if (Date.now() - began > limit) return { started: false, reason: '最初のターンが始まったことを確認できない' };
    await pause(POLL_MS);
  }
}

async function finishStart(record, event) {
  let session = record.sessions[record.agent] ?? null;
  for (const deadline = Date.now() + SESSION_MS; !session && detectsSession(record.agent) && Date.now() < deadline;) {
    const seat = readSeat(record.slug);
    session = seat?.agent ? sessionOf(record.agent, [seat.agent]) : null;
    if (!session) await pause(POLL_MS);
  }
  const { swap, swapped, ...rest } = record;
  const done = writeRecord({
    ...rest,
    phase: 'running',
    sessions: session ? { ...record.sessions, [record.agent]: session } : record.sessions,
    ...(record.generation ? { generationSession: record.generationSession ?? session ?? null } : {}),
  });
  appendHistory(record.slug, { ...event, agent: record.agent, model: record.model, session });
  await setLabels(record.terminal.address, { 'agent.name': record.agent, 'agent.session': session ?? '' });
  return done;
}

export const howToCheck = (record, again) => `別のペインで ${attachCommand(record.terminal.address)} を実行して画面を確認し、必要なら答える。その後 ${again} で確かめる`;

export const sessionFor = agent => (choosesSession(agent) ? { [agent]: randomUUID() } : {});

function withoutSession(sessions, agent) {
  return Object.fromEntries(Object.entries(sessions).filter(([name]) => name !== agent));
}

const withStart = (action, limit = START_LOCK_MS) => withLock('start', action, { limit });

const unusableNote = (kept, reason) => `\n注意: 前の handoff.md は使えなかったため ${kept} へ移した（${reason}）。\n必要なら、通常のファイルであることと大きさを確かめてから、要る部分だけを読む。\n`;

function readNotes(slug) {
  const file = sharedFile(slug, 'handoff.md');
  try {
    const text = readShared(slug, 'handoff.md');
    return text === null || text === HANDOFF ? { text: null } : { text, time: fs.lstatSync(file).mtime };
  } catch (error) {
    return { text: null, problem: clean(error.message).replaceAll(file, 'handoff.md') };
  }
}

export function assertSeatAgent(slug, agent) {
  assertAgent(agent);
  if (slug === 'coord' && !DEFAULT_AGENTS.includes(agent)) throw usageError(`${agent} は coord では使えない`);
}

async function requireKnown(agent, slug, { pid }) {
  if (DEFAULT_AGENTS.includes(agent)) return;
  let known = [];
  try {
    const supervisor = fs.readlinkSync(`/proc/${pid}/exe`);
    known = (await import(path.join(path.dirname(supervisor), 'agents.mjs'))).AGENTS ?? [];
  } catch {
    known = [];
  }
  if (!known.includes(agent)) {
    throw new HctError(`${slug} の席を動かしている hct が ${agent} に対応しているか確認できないため、差し替えない。hct close ${slug} の後、hct run で新しい席を作る`);
  }
}

export async function requireAllowed(agent, { cwd, origins = [], personal }, config = readConfig()) {
  let allPersonal = personal === true;
  for (const place of new Set([cwd, ...origins])) {
    if (!(await selectForSeat(agent, place, { config })).personal) allPersonal = false;
  }
  requireHistory(agent, allPersonal, config);
  return allPersonal;
}

function requireHistory(agent, personal, config) {
  if (!personal && !config.companyAgents.includes(agent)) {
    throw new HctError(`${agent} は引き継ぎ元がすべて個人の席と確認できないため使えない`);
  }
}

async function checkPlan(agent, record, config) {
  const personal = await requireAllowed(agent, record, config);
  if (record.personal && !personal) throw new HctError('起動の途中で所有者の判定が変わったため中止した');
}

async function passOn(record, before, { text, time, problem, refusal }, folder) {
  const { slug, agent, model } = record;
  if (refusal) return `前任の handoff.md は引き継いでいない（${refusal}）: ${path.join(folder, 'shared', 'handoff.md')}`;
  if (problem) {
    const kept = path.join(folder, 'shared', 'handoff.md');
    writeShared(slug, 'handoff.md', `${HANDOFF}${unusableNote(kept, problem)}`, { time: UNWRITTEN });
    return `前任の handoff.md は使えないため引き継いでいない（${problem}）: ${kept}`;
  }
  if (text === null) return '';
  writeShared(slug, 'handoff.md', text, { time });
  await appendHandoff(record, newId(), 'コーディネーターの交代', [
    ...describeSession({ agent: before.agent, session: before.sessions[before.agent] ?? null, model: before.model }),
    `- 新エージェント: ${agent}${model ? `（${model}）` : ''}`, `- 以前のフォルダー: ${folder}`,
  ]);
  return `前任の handoff.md を引き継いだ。以前のフォルダー: ${folder}`;
}

export async function createSeat({ slug, agent: requested, model, cwd, brief, prompt, labels, force, fresh = false, adopted = null }) {
  assertModel(model);
  const { record, all, handover } = await withStart(async () => {
    const sessions = await readAllSessions();
    const holder = live(sessions.terminals).find(terminal => slugOf(terminal) === slug);
    if (holder) throw new HctError(`slug ${slug} は ${holder.address} が使用中`);
    const existing = readRecord(slug);
    const isOpen = existing?.kind === 'seat' && existing.phase !== 'closed';
    const unfinished = isOpen && (existing.terminal || existing.previous.length > 0);
    if (unfinished && !fresh) {
      throw new HctError(`${slug} の席は閉じられていない。続けるなら hct up --restore ${slug}、不要なら hct close ${slug} を実行する`);
    }
    if (existing) refuseChildren(sessions, existing);
    requireOutsideState(cwd);
    const config = readConfig();
    const { agent, personal } = await selectForSeat(requested, cwd, { config });
    assertSeatAgent(slug, agent);
    if (adopted) requireHistory(agent, false, config);
    const program = requireSafeProgram(requireProgram(agent), { slug, cwd });
    requireSupervisor();
    if (adopted) refuseOpenConversation(sessions, slug, agent, adopted.session);
    await requireCapacity(sessions, slug, { force });
    await requireOwnProcesses(slug, existing && settle(existing, sessions), sessions);
    await stopSlice(sliceOf(slug));
    const notes = fresh && existing?.kind === 'seat' ? readNotes(slug) : null;
    if (notes) {
      try { notes.personal = await requireAllowed(agent, existing, config); } catch (error) { notes.refusal = clean(error.message); }
    }
    const origins = notes && !notes.refusal ? [...new Set([...(existing.origins ?? []), existing.cwd])] : [];
    const folder = existing ? archiveNode(slug) : null;
    createNode(slug);
    writeShared(slug, 'brief.md', brief);
    writeShared(slug, 'handoff.md', HANDOFF, { time: UNWRITTEN });
    const autoClose = config.autoCloseCompletedChildren === true && slug !== 'coord' && !adopted && Boolean(clean(labels?.['tree.parent']));
    const initialSessions = adopted ? { [agent]: adopted.session } : sessionFor(agent);
    const kept = keptLabels(labels);
    const linkUrls = storedLinkUrls(kept);
    const created = newRecord(slug, {
      agent, model: model ?? null, cwd, labels: kept,
      ...(linkUrls ? { link_urls: linkUrls } : {}),
      sessions: initialSessions,
      previous: adopted ? [adopted.terminal] : [], origins,
      personal: !adopted && personal && (!origins.length || notes.personal),
      ...(autoClose ? { auto_close: true } : {}),
      ...(slug !== 'coord' ? {
        generation: newId(),
        generationResult: null,
        generationSession: initialSessions[agent] ?? null,
        generationRevoked: false,
      } : {}),
    });
    const passed = notes ? await passOn(created, existing, notes, folder) : '';
    return { all: sessions, handover: passed, record: await launch(created, sessions, { program, resume: Boolean(adopted), prompt }, { config }) };
  });
  const result = await confirmStart(record, { needsTurn: true });
  if (result.started) return { record: await finishStart(record, { event: 'run' }), all, handover, ...result };
  return { record, all, handover, ...result };
}

export async function run(slug, { agent, model, cwd, brief, subject, parent, links = {}, force }) {
  assertSlug(slug);
  if (slug === 'coord') throw usageError('coord は hct up で起動する');
  if (agent !== undefined) assertAgent(agent);
  const folder = path.resolve(cwd);
  if (!fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) throw usageError(`--cwd のフォルダーがない: ${clean(folder)}`);
  requireOutsideState(folder);
  const text = readText(brief, '指示');
  return withNode(slug, async () => {
    const { terminals } = await readAllSessions();
    if (parent === slug) throw new HctError('自分自身を親にできない');
    if (parent && !live(terminals).some(terminal => slugOf(terminal) === parent)) throw notFound(`親が見つからない: ${clean(parent)}`);
    const real = fs.realpathSync(folder);
    const shared = live(terminals).filter(terminal => slugOf(terminal) && terminal.cwd === real);
    const { record, started, reason } = await createSeat({
      slug, agent, model, cwd: real, brief: text, prompt: 'brief', force,
      labels: {
        'tree.slug': slug,
        'tree.parent': parent || '',
        'tree.role': roleFor(slug, parent),
        'wait.subject': clean(subject) || `work:${slug}`,
        ...links,
      },
    });
    return { record, started, reason, sharing: shared.map(slugOf) };
  });
}

async function appendHandoff(record, id, title, lines, { isQuiet = false } = {}) {
  const { slug, cwd } = record;
  const marker = `<!-- hct:${id} -->`;
  const folder = await describeFolder(cwd);
  const entry = ['', marker, `## ${title}（hct の記録、${new Date().toLocaleString('sv-SE')}）`, '', ...lines, `- フォルダー: ${cwd}`, ...folder, ''].join('\n');
  try {
    const text = readShared(slug, 'handoff.md');
    if (text?.includes(marker)) return;
    if (text !== null && !fitsShared(text, entry)) {
      writeShared(slug, `handoff-record-${id}.md`, entry);
      if (!isQuiet) process.stderr.write(`hct: 警告: ${slug} の handoff.md は上限に近いため、記録を ${sharedFile(slug, `handoff-record-${id}.md`)} に分けた\n`);
      return;
    }
    if (text === null) writeShared(slug, 'handoff.md', HANDOFF, { time: UNWRITTEN });
    appendShared(slug, 'handoff.md', entry, { keepTime: true });
  } catch (error) {
    const kept = setAside(slug, 'handoff.md', `handoff.rejected-${id}.md`);
    writeShared(slug, 'handoff.md', `${HANDOFF}${unusableNote(kept, clean(error.message))}${entry}`, { time: UNWRITTEN });
    if (!isQuiet) process.stderr.write(`hct: 警告: ${slug} の handoff.md は使えないため ${kept} へ移し、新しく作った\n`);
  }
}

function requireHandoff(slug) {
  try {
    requireShared(slug, 'handoff.md');
  } catch (error) {
    throw new HctError(`${slug} の handoff.md に追記できないため、エージェントを止める前に中止した: ${error.message}。${sharedDirectory(slug)}/handoff.md を直すか、別の名前へ移してからやり直す`);
  }
}

function describeSession({ agent, session, model }) {
  const file = findTranscript(agent, session);
  return [
    `- 旧エージェント: ${agent}${model ? `（${model}）` : ''}`,
    `- 旧セッション: ${session ?? '不明'}`,
    ...(file ? [`- 旧セッションの記録: ${file}`] : []),
  ];
}

async function stopAgent(slug) {
  dropRequest(slug);
  for (const deadline = Date.now() + STOP_MS; ;) {
    await stopSlice(sliceOf(slug));
    const seat = readSeat(slug);
    if (!seat?.alive) throw new HctError(`${slug} の監督プロセスが動いていないため、停止を確認できない`);
    if (seat.phase === 'empty' && await sliceIsEmpty(sliceOf(slug))) return;
    if (Date.now() > deadline) throw new HctError(`${slug} の旧エージェントが止まったことを確認できないため、差し替えない`);
    process.kill(seat.pid, 'SIGUSR2');
    await pause(100);
  }
}

async function pickedUp(slug, record) {
  for (const deadline = Date.now() + PICK_UP_MS; ;) {
    const seat = readSeat(slug);
    const isWaiting = record.phase === 'starting' && seat?.alive && (seat.phase === 'starting' || (seat.phase === 'empty' && !seat.failed && hasRequest(slug)));
    if (!isWaiting || Date.now() > deadline) return seat;
    await pause(50);
  }
}

const hasStarted = (record, seat) => record.phase === 'starting' && seat.request === record.request && !seat.failed;
const isRunning = (record, seat) => hasStarted(record, seat) && seat.phase !== 'empty';

function hasWorked(record, seat, terminal, session) {
  if (!hasStarted(record, seat)) return false;
  return session ? hasConversation(record.agent, session) : terminal.turn > record.turn;
}

export async function replaceAgent(slug, agent, { resume = false, model, force = false, onStep = async () => {} } = {}) {
  assertSeatAgent(slug, agent);
  const wanted = { agent, model: assertModel(model), resume };
  const isWanted = known => Boolean(known) && ['agent', 'model', 'resume'].every(name => known[name] === wanted[name]);
  return withNode(slug, async () => {
    const all = await readAllSessions();
    const found = liveSeat(slug, all);
    let { record } = found;
    const { terminal } = found;
    refuseSelf(slug, terminal.address);
    const seat = await pickedUp(slug, record);
    const pending = record.swap ?? null;
    const isSame = isWanted(pending);
    const { swapped, ...known } = record;
    if (isWanted(swapped) && swapped.request === seat.request && seat.phase === 'running') {
      return { record: writeRecord(known), from: swapped.from, started: true, isRepeated: true };
    }
    record = known;

    if (!isSame || !pending.switched || !isRunning(record, seat)) {
      record = await withStart(async () => {
        await requireKnown(agent, slug, seat);
        const personal = await requireAllowed(agent, record);
        if (seat.checksPolicy) {
          const config = readConfig({ HCT_CONFIG: readSupervisorConfig(record) });
          await checkPlan(agent, { ...record, personal }, config);
        }
        requireOutsideState(record.cwd);
        const program = requireSafeProgram(requireProgram(agent), record);
        refuseChildren(all, record);
        const session = (seat.agent && sessionOf(record.agent, [seat.agent])) ?? record.sessions[record.agent] ?? null;
        const wasReplaced = pending && record.phase === 'starting' && !hasWorked(record, seat, terminal, session);
        const from = wasReplaced ? pending.from : { agent: record.agent, model: record.model, session };
        const sessions = { ...record.sessions, ...(from.session ? { [from.agent]: from.session } : {}) };
        if (resume && !findTranscript(agent, sessions[agent])) {
          throw new HctError(`${slug} には再開できる ${agent} の会話がない。--resume を外すと、引き継ぎを渡して新しく始める`);
        }
        if (resume) refuseOpenConversation(all, slug, agent, sessions[agent]);
        await requireCapacity(await readAllSessions(), slug, { force });
        if (seat.phase !== 'empty') requireHandoff(slug);
        let next = writeRecord({ ...record, personal, sessions, swap: { ...wanted, force, id: isSame && (wasReplaced || !pending.switched) ? pending.id : newId(), from, switched: false } });
        await onStep('intent');
        await stopAgent(slug);
        await onStep('stopped');
        const after = await readAllSessions();
        refuseChildren(after, record);
        await appendHandoff(next, next.swap.id, 'エージェントの交代', [
          ...describeSession(from), `- 新エージェント: ${agent}${wanted.model ? `（${wanted.model}）` : ''}${resume ? '、同じ会話を再開' : ''}`,
          '- 旧エージェントと、その slice のプロセスがすべて止まったことを確認済み',
        ]);
        await onStep('handoff');
        const { turn = 0 } = after.terminals.find(({ address }) => address === terminal.address) ?? {};
        const nextSessions = resume ? sessions : { ...withoutSession(sessions, agent), ...sessionFor(agent) };
        next = writeRecord({
          ...next, swap: { ...next.swap, switched: true }, agent, model: wanted.model, phase: 'starting', request: newId(), requested_ms: Date.now(), turn,
          sessions: nextSessions,
          ...(slug !== 'coord' ? {
            generation: newId(),
            generationResult: currentResultId(slug),
            generationSession: nextSessions[agent] ?? null,
            generationRevoked: false,
            fileReport: undefined,
            observed: undefined,
          } : {}),
        });
        await onStep('recorded');
        writeRequest(slug, requestFor(next, { program, resume, prompt: resume ? 'continue' : slug === 'coord' ? 'coordinator' : 'handoff' }));
        await onStep('requested');
        return next;
      });
    }
    const result = await confirmStart(record, { needsTurn: true });
    const { swap: { from } } = record;
    if (!result.started) return { record, from, ...result };
    await onStep('started');
    record = await finishStart(record, { event: 'swap', from });
    return { record, from, started: true };
  });
}

export async function swap(slug, agent, options) {
  const result = await replaceAgent(slug, agent, options);
  if (!result.started) {
    throw new HctError(`差し替えは完了していない: ${result.reason}。${howToCheck(result.record, swapCommand(slug, result.record.swap))}`);
  }
  return result;
}

function describeInterrupted({ swap: interrupted, agent }) {
  if (!interrupted) return [];
  if (!interrupted.switched) return ['- 途中だった交代は取り消した。必要ならもう一度 hct swap を実行する'];
  return [`- 確認の途中だった ${interrupted.from.agent} から ${agent} への交代は、この作り直しで ${agent} を起動して完了する。hct swap をやり直す必要はない`];
}

export async function restoreSeat(slug, { force = false, unattended = null } = {}) {
  const isUnattended = unattended !== null;
  return withNode(slug, async () => {
    const { record, resumed } = await withStart(async () => {
      const all = await readAllSessions();
      const before = settle(requireSeat(slug), all);
      if (isLive(before, all.core, all.terminals)) throw new HctError(`${slug} は動作中`);
      refuseElsewhere(before, all.core);
      const { agent } = before;
      if (!fs.statSync(before.cwd, { throwIfNoEntry: false })?.isDirectory()) throw new HctError(`${slug} のフォルダーがない: ${before.cwd}`);
      requireOutsideState(before.cwd);
      assertSeatAgent(slug, agent);
      const config = readConfig();
      const personal = await requireAllowed(agent, before, config);
      const program = requireSafeProgram(requireProgram(agent), before);
      requireSupervisor();
      refuseChildren(all, before, { isUnattended });
      const resume = Boolean(findTranscript(agent, before.sessions[agent]));
      if (isUnattended && !resume) throw new HctError('同じ会話を再開できない');
      if (resume) refuseOpenConversation(all, slug, agent, before.sessions[agent]);
      await requireCapacity(all, slug, { force });
      await requireOwnProcesses(slug, before, all);
      const revivals = isUnattended ? await unattended.approve(before, all) : before.revivals;
      await stopSlice(sliceOf(slug));
      await appendHandoff(before, newId(), '席の作り直し', [
        ...describeSession({ agent, session: before.sessions[agent] ?? null, model: before.model }),
        `- 会話: ${resume ? '同じ会話を再開' : '再開できないため新しく開始'}`,
        ...(isUnattended ? ['- 登録済みの待ちが終わったため、自動で作り直した'] : []),
        ...describeInterrupted(before),
      ], { isQuiet: isUnattended });
      const { swap: ignored, swapped, terminal, released_at: releasedAt, ...rest } = before;
      const nextSessions = resume ? before.sessions : { ...withoutSession(before.sessions, agent), ...sessionFor(agent) };
      const next = {
        ...rest,
        personal,
        terminal: null,
        previous: [...before.previous, ...(terminal ? [terminal] : [])].slice(-MAX_PREVIOUS),
        sessions: nextSessions,
        ...(slug !== 'coord' ? {
          generation: resume ? before.generation : newId(),
          generationResult: currentResultId(slug),
          generationSession: resume ? (before.generationSession ?? before.sessions?.[agent] ?? null) : (nextSessions[agent] ?? null),
          generationRevoked: resume ? Boolean(before.generationRevoked) : false,
          fileReport: undefined,
          observed: undefined,
        } : {}),
        revivals,
      };
      const prompt = isUnattended ? null : slug === 'coord' ? 'coordinator' : resume ? null : 'handoff';
      return { record: { ...await launch(next, all, { program, resume, prompt }, { config }), prompt }, resumed: resume };
    }, isUnattended ? UNATTENDED_LOCK_MS : START_LOCK_MS);
    const { prompt, ...stored } = record;
    try {
      const result = await confirmStart(stored, { needsTurn: prompt !== null, ...(isUnattended ? { limit: unattended.confirmLimit() } : {}) });
      if (!result.started) return { record: stored, resumed, ...result };
      return { record: await finishStart(stored, { event: 'restore', ...(isUnattended ? { unattended: true } : {}) }), resumed, ...result };
    } catch (error) {
      return { record: stored, resumed, started: false, reason: error instanceof HctError ? clean(error.message) : '起動の確認中に想定外のエラー' };
    }
  });
}

export const howToFixResult = slug => `${sharedDirectory(slug)}/result.md を直すか、別の名前へ移す。読まずに閉じるなら hct close ${slug} --force`;

const UNFINISHED = { working: '作業中', blocked: '承認か回答を待っている', error: 'エラーで止まった' };

export async function close(slug, { force = false, onlySeat = false, guard = async () => {} } = {}) {
  return withNode(slug, async () => {
    const all = await readAllSessions();
    const stored = readRecord(assertSlug(slug));
    if (!stored || stored.phase === 'closed') throw notFound(`閉じる席が見つからない: ${slug}`);
    const record = settle(stored, all);
    if (record.kind === 'adopted') {
      if (onlySeat || isLive(record, all.core, all.terminals)) throw new HctError(`${slug} は席ではないため、このコマンドでは終了しない。hct view の詳細で「閉じる」を選ぶか、エージェントを終了すればツリーから消える`);
      writeRecord({ ...record, phase: 'closed' });
      return { record, forgotten: true };
    }
    await requireOwnProcesses(slug, record, all);
    const terminal = terminalOf(record, all);
    if (terminal) refuseSelf(slug, terminal.address);
    const own = record.terminal?.core === all.core ? record.terminal.address : null;
    const records = listRecords();
    const unreadable = records.find(({ error }) => error);
    if (unreadable) throw new HctError(`${slug} に子が残っていないか確認できないため、閉じない。${unreadable.slug} の記録を読めない: ${unreadable.error}`);
    const children = [
      ...live(all.terminals).filter(other => other.labels?.['tree.parent'] === slug || (own && other.parent === own && !other.labels?.['tree.parent'])).map(other => slugOf(other) ?? other.address),
      ...(own ? unmanagedChildren(all.terminals, own) : []).map(({ address }) => address),
      ...records.filter(({ record: other }) => other?.kind === 'seat' && !['closed', 'released'].includes(other.phase) && other.labels['tree.parent'] === slug).map(other => other.slug),
    ];
    if (children.length > 0) throw new HctError(`${slug} には子が残っている: ${[...new Set(children)].join(', ')}`);
    const result = resultState(slug, record);
    if (result.problem && !force) {
      throw new HctError(`${slug} の結果は使えない: ${result.problem}。${howToFixResult(slug)}`);
    }
    if (result.id && !result.problem) throw new HctError(`${slug} の結果をまだ読んでいない。hct result ${slug} で確認する`);
    const seat = readSeat(slug);
    if (!force && terminal && record.phase !== 'closing' && seat?.phase !== 'empty' && !['idle', 'done'].includes(terminal.status?.state)) {
      throw new HctError(`${slug} のエージェントは作業を終えていない（${UNFINISHED[terminal.status?.state] ?? '状態不明'}）。打ち切って閉じるなら hct close ${slug} --force`);
    }
    if (!force && hasUnrecordedDone(slug, record, terminal)) {
      throw new HctError(`${slug} の完了報告がまだ記録されていない。hct check を実行してから閉じる`);
    }
    let waits;
    try {
      waits = (await listActive()).filter(wait => isMeantFor(wait, { address: record.terminal?.address, created: record.terminal?.created_ms, slug, previous: record.previous }));
    } catch (error) {
      throw new HctError(`${slug} の待ちが残っていないか確認できないため、閉じない: ${error.message}`);
    }
    if (waits.length > 0) {
      throw new HctError(`${slug} の待ちが残っている: ${waits.map(wait => clean(shortId(wait.wait_id))).join(', ')}。hct ok <ID> --done か hct cancel <ID> で片付ける`);
    }
    await guard();
    if (result.problem) {
      const kept = setAside(slug, 'result.md', `result.rejected-${newId()}.md`);
      process.stderr.write(`hct: 警告: ${slug} の結果は使えないため、読まずに ${kept} へ移した（${result.problem}）\n`);
    }
    writeRecord({ ...record, phase: 'closing' });
    if (terminal) await stopAgent(slug);
    else await stopSlice(sliceOf(slug));
    if (terminal) {
      const late = dependents(await readAllSessions(), terminal.address);
      if (late.length > 0) throw new HctError(`${slug} のエージェントを止めている間に、席と一緒に終了する子が増えた: ${named(late)}。席のターミナルは残した。子を終えてから hct close ${slug} をもう一度実行する`);
      await rpc('terminal.kill', { terminal: terminal.address });
      await rpc('terminal.wait', { terminal: terminal.address });
      await rpc('terminal.rm', { terminal: terminal.address });
    }
    writeRecord({ ...record, phase: 'closed' });
    appendHistory(slug, { event: 'close' });
    return { record, forgotten: false };
  });
}

export async function releaseSeat(slug, { guard = async () => {} } = {}) {
  return withNode(slug, async () => {
    const all = await readAllSessions();
    const stored = readRecord(assertSlug(slug));
    if (!stored || stored.kind !== 'seat' || stored.phase !== 'running') throw notFound(`解放できる席が見つからない: ${slug}`);
    if (stored.auto_close !== true || slug === 'coord' || !clean(stored.labels?.['tree.parent'])) {
      throw new HctError(`${slug} は自動解放の対象ではない`);
    }
    const record = settle(stored, all);
    refuseElsewhere(record, all.core);
    await requireOwnProcesses(slug, record, all);
    const terminal = terminalOf(record, all);
    if (!terminal) throw notFound(`${slug} の席は動いていない`);
    refuseSelf(slug, terminal.address);
    const own = record.terminal?.core === all.core ? record.terminal.address : null;
    const records = listRecords();
    const unreadable = records.find(({ error }) => error);
    if (unreadable) throw new HctError(`${slug} に子が残っていないか確認できないため、解放しない。${unreadable.slug} の記録を読めない: ${unreadable.error}`);
    const children = [
      ...live(all.terminals).filter(other => other.labels?.['tree.parent'] === slug || (own && other.parent === own && !other.labels?.['tree.parent'])).map(other => slugOf(other) ?? other.address),
      ...(own ? unmanagedChildren(all.terminals, own) : []).map(({ address }) => address),
      ...records.filter(({ record: other }) => other?.kind === 'seat' && !['closed', 'released'].includes(other.phase) && other.labels['tree.parent'] === slug).map(other => other.slug),
    ];
    if (children.length > 0) throw new HctError(`${slug} には子が残っている: ${[...new Set(children)].join(', ')}`);
    const result = resultState(slug, record);
    if (result.problem) throw new HctError(`${slug} の結果は使えない: ${result.problem}`);
    if (result.id) throw new HctError(`${slug} の結果をまだ読んでいない`);
    const seat = readSeat(slug);
    if (!seat?.alive || seat.pid !== terminal.pid || seat.phase !== 'running' || !['idle', 'done'].includes(terminal.status?.state)) {
      throw new HctError(`${slug} のエージェントは待機中ではない`);
    }
    if (hasUnrecordedDone(slug, record, terminal)) {
      throw new HctError(`${slug} の完了報告がまだ記録されていない`);
    }
    let waits;
    try {
      waits = (await listActive()).filter(wait => isMeantFor(wait, { address: record.terminal?.address, created: record.terminal?.created_ms, slug, previous: record.previous }));
    } catch (error) {
      throw new HctError(`${slug} の待ちが残っていないか確認できないため、解放しない: ${error.message}`);
    }
    if (waits.length > 0) throw new HctError(`${slug} の待ちが残っている`);
    const session = conversationOf(record)?.session ?? record.sessions[record.agent] ?? null;
    await guard({ all, record, terminal, seat, session });
    const sessions = session ? { ...record.sessions, [record.agent]: session } : record.sessions;
    writeRecord({ ...record, sessions, phase: 'releasing' });
    await stopAgent(slug);
    const late = dependents(await readAllSessions(), terminal.address);
    if (late.length > 0) {
      const resumeFlag = findTranscript(record.agent, session) ? ' --resume' : '';
      throw new HctError(`${slug} のエージェントを止めている間に、席と一緒に終了する子が増えた: ${named(late)}。席のターミナルは残した。子を終えてから hct swap ${slug} ${record.agent}${resumeFlag} で再開するか、不要なら hct close ${slug} を実行する`);
    }
    await rpc('terminal.kill', { terminal: terminal.address });
    await rpc('terminal.wait', { terminal: terminal.address });
    await rpc('terminal.rm', { terminal: terminal.address });
    const released = writeRecord({
      ...record,
      sessions,
      phase: 'released',
      released_at: new Date().toISOString(),
      terminal: null,
      previous: [...record.previous, record.terminal].filter(Boolean).slice(-MAX_PREVIOUS),
    });
    appendHistory(slug, { event: 'release', agent: record.agent, model: record.model, session });
    return { record: released, session };
  });
}

export async function plan(directory) {
  const slug = assertSlug(path.basename(directory));
  if (nodeDirectory(slug) !== directory) throw new HctError('席のフォルダーが正しくない');
  const record = requireSeat(slug);
  const request = takeRequest(slug);
  const { id, agent, program, resume, session, model, prompt, generation = null } = request;
  const isExpected = request.slug === slug && id === record.request && record.phase === 'starting' && agent === record.agent
    && typeof resume === 'boolean' && (session === null || isSession(session))
    && (generation === null || (typeof generation === 'string' && generation === record.generation));
  if (!isExpected) throw new HctError('起動の指示が記録と一致しない');
  assertSeatAgent(slug, agent);
  writeSupervisorConfig(record, configFile());
  const config = readConfig();
  await checkPlan(agent, record, config);
  if (typeof program !== 'string' || !path.isAbsolute(program) || path.basename(program) !== agent) throw new HctError('エージェントの場所が正しくない');
  requireSafeProgram(program, record);
  requireOutsideState(record.cwd);
  let trustWorkspace = null;
  if (agent === 'agy' && config.trustAgySeatWorkspace) {
    if (typeof record.cwd !== 'string' || !path.isAbsolute(record.cwd) || !fs.statSync(record.cwd, { throwIfNoEntry: false })?.isDirectory()) {
      throw new HctError('作業フォルダーを確認できない');
    }
    trustWorkspace = fs.realpathSync(record.cwd);
    requireOutsideState(trustWorkspace);
  }
  await requireLimit(stateDirectory());
  if (!await sliceIsEmpty(sliceOf(slug))) throw new HctError('前のエージェントのプロセスが残っている');
  const argv = buildArguments({
    agent, resume, session, model, prompt, shared: sharedDirectory(slug), duty: slug === 'coord' ? 'coordinator' : 'seat', picksAgent: config.autoSelectPersonalAgent, generation, trustWorkspace,
  });
  const words = [id, sliceOf(slug), record.cwd, program, ...argv];
  if (words.some(word => word.includes('\0'))) throw new HctError('起動指定に使えない文字がある');
  return `${words.join('\0')}\0`;
}
