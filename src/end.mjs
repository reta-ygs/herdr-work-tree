import fs from 'node:fs';
import { agentName, resumeCommand, sessionOf } from './agents.mjs';
import { buildBoard } from './board.mjs';
import { findSharers, inspectNow, isClosable, isCoordinator, jobsIn, jobsText, judge } from './closing.mjs';
import { HctError } from './errors.mjs';
import { attachCommand, coreIsRunning, currentFolders, readAllSessions, readSession, readSessionAmongAll, rpc, terminalCommand } from './hc.mjs';
import { findTranscript } from './limits.mjs';
import { ownPullRequests } from './links.mjs';
import { withLock } from './lock.mjs';
import { createLookup, linkFacts } from './lookup.mjs';
import { conversationOf, endingsFile, placeOf, readRecord, recordEnding, samePlace, withNode, writeRecord } from './nodes.mjs';
import { describeNodes } from './observe.mjs';
import { foregroundPids, readiness } from './resume.mjs';
import { close, dependents, settle } from './seats.mjs';
import { readChecks } from './status.mjs';
import { clean } from './text.mjs';
import { assertSlug, slugOf } from './tree.mjs';
import { listActive, listReports } from './waits.mjs';

const KILL_LIMIT_MS = 30_000;
const LOOKS = 5;
const LOOK_AGAIN_MS = 1_000;
const RECORD_LIMIT_MS = 5_000;
const REFUSED_BY_SEAT = ['children', 'result', 'question', 'wait', 'resumable', 'waits', 'records'];
const STATES = { working: '作業中', blocked: '許可か質問への回答待ち', error: 'エラーで停止中' };
const WORDS = {
  key: 'y', confirm: '閉じる前の確認', submit: '閉じる', sending: 'もう一度確かめてから閉じている…', waiting: '終わるまで待つ。やり直しはしない', count: false, empty: '',
  unfinished: '貼り付けの終わりが届いていないため、y を受け付けない。Esc でやめて、開き直す',
  locked: '閉じるなら、少し待ってから y を 1回だけ押す。Enter や貼り付けでは閉じない',
  armed: 'y を受け付けた。まもなく閉じる。Esc でやめられる',
};
const GONE = 'セッションがすでに終了している';
const DRAFT = '入力欄に書きかけの文章があるかは、hc からは分からない。残っていれば失われる';

const pause = time => new Promise(resolve => { setTimeout(resolve, time); });
const flatten = nodes => nodes.flatMap(node => [node, ...flatten(node.children)]);

export function seatIn(stored, all, terminal) {
  const isOpen = stored?.kind === 'seat' && stored.phase !== 'closed';
  if (!isOpen && !terminal.labels?.['seat.launch']) return null;
  const record = isOpen ? settle(stored, all) : null;
  if (samePlace(record?.terminal, placeOf(all.core, terminal))) return record;
  throw new HctError('席の記録とターミナルが合わず、席かどうかを確かめられない');
}

function identityOf(all, terminal) {
  const { core } = all;
  const slug = slugOf(terminal);
  const record = seatIn(slug ? readRecord(slug) : null, all, terminal);
  const isSeat = Boolean(record);
  const agent = isSeat ? record.agent : agentName(terminal.status?.app);
  return {
    ...placeOf(core, terminal),
    slug,
    isSeat,
    agent,
    app: clean(terminal.status?.app),
    session: isSeat ? conversationOf(record)?.session ?? null : sessionOf(agent, foregroundPids(terminal.pid)),
    pid: terminal.foreground?.pid ?? null,
    cwd: terminal.foreground?.cwd || terminal.cwd,
    state: terminal.status?.state ?? null,
    turn: terminal.turn ?? null,
    changed: terminal.status_ms ?? null,
  };
}

async function readIdentity({ address, created_ms: created }) {
  let found;
  try {
    found = await readSessionAmongAll(address);
  } catch (error) {
    if (error.kind === 'not_found') return { refusal: GONE, isGone: true };
    throw error;
  }
  const { terminal, ...all } = found;
  if (terminal.state !== 'live' || terminal.created_ms !== created) return { refusal: GONE, isGone: true };
  const busy = STATES[terminal.status?.state];
  return { all, terminal, identity: identityOf(all, terminal), refusal: busy ? `エージェントが${busy}` : readiness(terminal).replace('宛先', 'このセッション') };
}

export function compareIdentity(before, after) {
  const differs = (...names) => names.some(name => before[name] !== after[name]);
  if (differs('core', 'address', 'created_ms')) return ['セッションが別のものになった'];
  return [
    ...(differs('agent', 'app', 'pid', 'isSeat') ? ['エージェントが入れ替わった'] : []),
    ...(differs('session') ? ['会話が変わった'] : []),
    ...(before.state !== after.state && STATES[after.state] ? [`エージェントが${STATES[after.state]}になった`] : differs('state', 'turn', 'changed') ? ['確認の画面を開いた後に、エージェントが動いた'] : []),
    ...(differs('slug', 'cwd') ? ['名前かフォルダーが変わった'] : []),
  ];
}

export function compareItems(before, after) {
  const list = ({ remaining, unconfirmed }) => [...remaining, ...unconfirmed.map(({ text }) => ({ text: `確認できない: ${text}` }))];
  const missingFrom = (others, items) => items.filter(({ id, text }) => !others.some(other => other.id === id && other.text === text)).map(({ text }) => text);
  const [shown, found] = [list(before), list(after)];
  const added = missingFrom(shown, found);
  const gone = missingFrom(found, shown);
  return [...(added.length > 0 ? [`新しく分かったこと: ${added.join('、')}`] : []), ...(gone.length > 0 ? [`表示した後になくなったもの: ${gone.join('、')}`] : [])];
}

const dyingWith = (all, address) => dependents(all, address).map(terminal => clean(slugOf(terminal)) || terminal.address);

export function compareJobs(before, after) {
  if (before && !after) return ['動いているプロセスを確認できない'];
  const keys = jobs => (jobs ?? []).map(({ pid, start }) => `${pid}:${start}`).sort().join();
  return keys(before) === keys(after) ? [] : ['動いているプロセスが入れ替わった'];
}

const pullsOf = node => ownPullRequests(node).map(({ ref, state }) => `${ref} ${state ?? ''}`).sort();

export function withoutAsking(shown, current) {
  return shown?.status === 'known' && current?.status === 'known' ? { ...current, failed: shown.failed } : current;
}

async function look(place, factsOf) {
  if (!await coreIsRunning()) return { refusal: 'hc が動いていない' };
  const all = await readAllSessions();
  const terminals = all.terminals.filter(terminal => terminal.state === 'live');
  const [waits, reports, places, current] = await Promise.all([
    listActive().catch(() => null), listReports().catch(() => null), currentFolders(terminals), readIdentity(place),
  ]);
  if (current.refusal) return { refusal: current.refusal, isGone: current.isGone };
  const seats = describeNodes(all);
  const facts = factsOf(terminals);
  const node = flatten(buildBoard({ terminals, waits, facts, seats }).roots).find(({ address }) => address === place.address);
  if (!isClosable(node)) return { refusal: node && STATES[node.status] ? `エージェントが${STATES[node.status]}` : 'この画面から閉じられるセッションではない' };
  const dying = dyingWith(all, place.address);
  if (dying.length > 0) return { refusal: `一緒に終了する子が動いている: ${dying.join('、')}` };
  const cwd = places.get(place.address);
  const folder = await inspectNow(node, cwd);
  const sharers = findSharers(place.address, cwd, terminals, places);
  const jobs = jobsIn(current.terminal);
  return { identity: current.identity, node, jobs, fact: facts.get(place.address), closing: judge(node, { waits, reports, terminals, seats: seats.open, unreadable: seats.unreadable, folder, jobs, sharers }) };
}

const isFolder = cwd => Boolean(fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory());

export function howToResume({ app, agent, session, cwd }) {
  if (!agent) return { command: null, reason: `${app || 'このエージェント'} の再開の方法を知らない` };
  if (!session) return { command: null, reason: '会話の ID を読み取れない' };
  if (!findTranscript(agent, session)) return { command: null, reason: '会話の記録が見つからない' };
  return { command: resumeCommand({ agent, session, cwd }), reason: '', caution: isFolder(cwd) ? '' : `フォルダー ${clean(cwd)} がない。作り直してから実行する` };
}

const refused = error => ({ refusal: error instanceof HctError ? clean(error.message) : '想定外のエラー' });

export async function prepareEnding({ node, name }, factsOf) {
  try {
    const found = await look({ address: node.address, created_ms: node.created }, factsOf);
    if (found.refusal) return found;
    const { identity, closing, jobs, fact } = found;
    const blocking = identity.isSeat ? [...closing.remaining, ...closing.unconfirmed].filter(({ key }) => REFUSED_BY_SEAT.includes(key)) : [];
    if (blocking.length > 0) return { refusal: `席は、残っているものを片付けるまで閉じられない: ${blocking.map(({ text }) => text).join('、')}` };
    return { name, title: found.node.title, node: found.node, identity, closing, jobs, fact, resume: howToResume(identity) };
  } catch (error) {
    return refused(error);
  }
}

const listed = (title, items) => (items.length > 0 ? [`${title}:`, ...items.map(({ text }) => `・${text}`)] : []);

export function endingText({ identity, closing, jobs, resume }) {
  return [
    ...(closing.isCandidate ? [`閉じてよい理由: ${closing.reason}`] : [...listed('残っているもの', closing.remaining), ...listed('確認できないもの', closing.unconfirmed)]),
    `終了するもの: エージェント（${identity.app}）と、そのターミナル ${identity.address}。${identity.isSeat ? '席も閉じる。' : ''}フォルダー・ブランチ・会話の記録は消さない`,
    ...(jobs?.length > 0 ? [`一緒に終わることがあるもの: このセッションが動かしているプロセス（${jobsText(jobs)}）`] : []),
    ...(resume.caution ? [`続ける前に: ${resume.caution}`] : []),
    resume.command ? `続けるとき: ${resume.command}` : `続けるとき: 再開のコマンドを決められない（${resume.reason}）`,
  ].join('\n');
}

export function endingPrompt(plan, live) {
  const { name, title, identity, closing, resume } = plan;
  const text = endingText(plan);
  const counts = [[closing.remaining, '残っているもの'], [closing.unconfirmed, '確認できないもの']].filter(([list]) => list.length > 0).map(([list, label]) => `${label} ${list.length}件`);
  return {
    title: 'セッションを閉じる',
    fixed: true,
    words: WORDS,
    limit: 0,
    whole: () => text,
    about: () => [
      ['対象', `${title && title !== name ? `${title}  ` : ''}${name}（${identity.address}）`, 2],
      ['確かめた結果', closing.isCandidate ? '残っているものはない' : `${counts.join('、')}（下に表示）`, 2],
      ...(resume.caution ? [['注意', resume.caution, 2]] : []),
      ...(resume.command ? [] : [['注意', `閉じると、再開のコマンドを案内できない（${resume.reason}）`, 2]]),
    ],
    warning: () => {
      const terminal = live().terminals?.find(({ address, created_ms: created }) => address === identity.address && created === identity.created_ms);
      if (!terminal) return 'セッションを確認できない。終了したか、hc に接続できない';
      if (STATES[terminal.status?.state]) return `エージェントが${STATES[terminal.status.state]}になったため、閉じられない`;
      return DRAFT;
    },
  };
}

export async function killOnce({ address, created_ms: created }, { request = rpc, read = readSession, wait = pause } = {}) {
  const isEnded = terminal => terminal.created_ms !== created || terminal.state === 'finished';
  let reason = 'hc は終了を確認できていない';
  try {
    if (isEnded(await request('terminal.kill', { terminal: address }, { timeout: KILL_LIMIT_MS }))) return { state: 'ended' };
  } catch (error) {
    if (error.transport === 'not_started') return { state: 'refused', reason: 'hc を起動できない' };
    reason = error.transport === 'timeout' ? 'hc の応答が時間切れ' : error.transport ? 'hc との接続が切れた' : 'hc がエラーを返した';
  }
  for (let count = 1; ; count += 1) {
    try {
      if (isEnded((await read(address)).terminal)) return { state: 'ended' };
    } catch (error) {
      if (error.kind === 'not_found') return { state: 'ended' };
    }
    if (count === LOOKS) return { state: 'unknown', reason };
    await wait(LOOK_AGAIN_MS);
  }
}

async function forget({ slug, core, address, created_ms: created }) {
  if (!slug) return;
  await withNode(slug, () => {
    const record = readRecord(slug);
    if (record?.kind === 'adopted' && samePlace(record.terminal, { core, address, created_ms: created })) writeRecord({ ...record, phase: 'closed' });
  }, { limit: RECORD_LIMIT_MS }).catch(() => {});
}

const changedError = (changes, isGone = false) => Object.assign(new HctError('確認した内容から変わった'), { changes, isGone });

async function requireSame({ identity: before, jobs }) {
  const { all, terminal, identity, refusal, isGone } = await readIdentity(before);
  const dying = identity ? dyingWith(all, before.address) : [];
  const changes = identity ? [
    ...compareIdentity(before, identity),
    ...(dying.length > 0 ? [`一緒に終了する子が増えた: ${dying.join('、')}`] : []),
    ...compareJobs(jobs, jobsIn(terminal)),
  ] : [];
  if (changes.length > 0 || refusal) throw changedError(changes.length > 0 ? changes : [refusal], isGone);
}

async function endSeat(plan) {
  const { identity } = plan;
  try {
    await close(identity.slug, { guard: () => requireSame(plan) });
    return { state: 'ended' };
  } catch (error) {
    if (error.changes) throw error;
    const reason = refused(error).refusal;
    let phase = 'unknown';
    try { phase = readRecord(identity.slug)?.phase; } catch { phase = 'unknown'; }
    return { state: ['closing', 'closed', 'unknown'].includes(phase) ? 'unknown' : 'refused', reason };
  }
}

async function readPulls({ identity, node, closing }, recheck) {
  if (pullsOf(node).length === 0) return {};
  const fact = await recheck(identity.cwd).catch(() => null);
  return fact ? { fact } : { failed: closing.restsOnPull, isUnasked: !closing.restsOnPull };
}

export async function endSession(plan, factsOf, recheck) {
  const { identity, title, resume } = plan;
  const { address, created_ms: created, core } = identity;
  try {
    return await withLock(`end-${core}-${address}`, async () => {
      const pulls = await readPulls(plan, recheck);
      const found = await look(identity, terminals => {
        const facts = new Map(factsOf(terminals));
        if (pulls.fact) facts.set(address, pulls.fact);
        else if (pulls.isUnasked) facts.set(address, withoutAsking(plan.fact, facts.get(address)));
        return facts;
      });
      const entry = {
        core, address, created_ms: created, slug: identity.slug, title, agent: identity.app, session: identity.session, cwd: identity.cwd, command: resume.command,
        folder_missing: Boolean(resume.caution) || undefined,
      };
      if (found.isGone) {
        try { recordEnding({ event: 'gone', ...entry }); } catch { return { state: 'gone', isUnrecorded: true }; }
        return { state: 'gone' };
      }
      if (found.refusal) return { state: 'changed', changes: [found.refusal] };
      if (pulls.failed) return { state: 'refused', reason: '閉じる理由の PR の状態を、GitHub で確かめ直せない。時間をおいてもう一度試す' };
      const items = compareItems(plan.closing, found.closing);
      const changes = [
        ...compareIdentity(identity, found.identity), ...items,
        ...(items.length === 0 && pullsOf(plan.node).join() !== pullsOf(found.node).join() ? ['PR の状態が変わった'] : []),
        ...(items.length === 0 ? compareJobs(plan.jobs, found.jobs) : []),
      ];
      if (changes.length > 0) return { state: 'changed', changes };
      recordEnding({ event: 'ending', ...entry });
      let result;
      try {
        if (!identity.isSeat) await requireSame(plan);
        result = await (identity.isSeat ? endSeat(plan) : killOnce(identity));
      } catch (error) {
        result = error.isGone ? { state: 'gone' } : error.changes ? { state: 'changed', changes: error.changes } : { state: 'refused', reason: refused(error).refusal };
      }
      try { recordEnding({ event: result.state, core, address, created_ms: created }); } catch { result = { ...result, isUnrecorded: true }; }
      if (result.state === 'ended' && !identity.isSeat) await forget(identity);
      return result;
    }, { limit: 0, busy: 'ほかの画面で、同じセッションを閉じている' });
  } catch (error) {
    return { state: 'refused', reason: error instanceof HctError ? clean(error.message) : `閉じる前の記録か確認に失敗した（${clean(error.code ?? error.name)}）` };
  }
}

export const describeRefusal = ({ name, address }, reason, isGone = false) => ({
  title: isGone ? `${name}（${address}）はすでに終了している` : `${name}（${address}）は閉じていない`, lines: [['理由', reason]], attach: isGone ? undefined : attachCommand(address),
});

export function describeEnding({ name, identity, resume }, { state, reason, changes, isUnrecorded }) {
  const { address, isSeat, slug } = identity;
  const place = `${name}（${address}）`;
  const again = [
    ...(resume.caution ? [['続ける前に', resume.caution]] : []),
    ['続けるとき', resume.command ?? `再開のコマンドを決められなかった（${resume.reason}）`],
    ['記録', isUnrecorded ? `${endingsFile()} に結果を書けなかった` : endingsFile()],
  ];
  switch (state) {
    case 'ended': return { ok: true, title: `${place}を閉じた`, lines: again };
    case 'gone': return {
      ok: true,
      title: `${place}はすでに終了している`,
      lines: [['理由', '確認の画面を開いている間に終了した。この画面からは終了していない'], ...(isSeat ? [['次にすること', `hct why ${slug} で状態を確かめる`]] : []), ...again],
    };
    case 'changed': return {
      title: `確認した内容から変わったため、${place}は閉じていない`,
      lines: [['変わったこと', changes.join('、')], ['次にすること', '詳細を開き直して、もう一度確かめる']],
      attach: attachCommand(address),
    };
    case 'unknown': return {
      title: `${place}が終了したか確認できない`,
      lines: [
        ['理由', reason],
        ['次にすること', isSeat ? `自動ではやり直さない。hct why ${slug} で状態を確かめる` : `自動ではやり直さない。${terminalCommand('get', address)} で状態を確かめる`],
        ...again,
      ],
    };
    default: return describeRefusal({ name, address }, reason);
  }
}

const refusalList = ({ remaining, unconfirmed, doubt }) => [
  ...remaining.map(({ text }) => text),
  ...unconfirmed.map(({ text }) => `確認できない: ${text}`),
  ...(remaining.length === 0 && unconfirmed.length === 0 && doubt ? [doubt] : []),
];

async function defaultRecheck(cwd) {
  const lookup = createLookup();
  try {
    return await lookup.recheck(cwd);
  } finally {
    lookup.stop();
  }
}

export async function verifyClosableChild(slug, { parent, address, created_ms: created, turn }, {
  isCoreRunning = coreIsRunning,
  readSessions = readAllSessions,
  readWaits = () => listActive().catch(() => null),
  readReports = () => listReports().catch(() => null),
  readFolders = currentFolders,
  readSeats = describeNodes,
  readFacts = linkFacts,
  recheck = defaultRecheck,
  inspectFolder = inspectNow,
  findJobs = jobsIn,
  readSeatRecord = readRecord,
  checksOf = readChecks,
  checkReadiness = readiness,
  self = process.env.HC_TERMINAL_ID,
} = {}) {
  assertSlug(slug);
  assertSlug(parent);
  if (slug === 'coord' || slug === parent) throw new HctError(`${slug} は管理下の子の席ではないため閉じない`);
  if (!await isCoreRunning()) throw new HctError('hc が動いていないため閉じない');
  const all = await readSessions();
  const terminals = all.terminals.filter(terminal => terminal.state === 'live');
  const terminal = terminals.find(other => other.address === address);
  if (!terminal) throw new HctError(`${slug}（${address}）はすでに終了している`);
  if (terminal.created_ms !== created) throw new HctError(`${slug} は依頼時とは別の席（作成時刻が異なる）に入れ替わっているため閉じない`);
  if (slugOf(terminal) !== slug) throw new HctError(`端末 ${address} の名前が変わっているため閉じない`);
  if (terminal.labels?.['tree.parent'] !== parent) throw new HctError(`${slug} は ${parent} 直下の管理された子ではないため閉じない`);
  const record = seatIn(readSeatRecord(slug), all, terminal);
  if (!record) throw new HctError(`${slug} は席ではないため閉じない`);
  if (!Number.isInteger(terminal.turn) || terminal.turn !== turn) throw new HctError(`${slug} は依頼後にエージェントが動いたか、ターンを確認できないため閉じない`);
  const busy = STATES[terminal.status?.state];
  if (busy) throw new HctError(`${slug} のエージェントが${busy}のため閉じない`);
  const notReady = checkReadiness(terminal);
  if (notReady) throw new HctError(`${slug}: ${notReady.replace('宛先', 'このセッション')}`);
  const dying = dyingWith(all, address);
  if (dying.length > 0) throw new HctError(`${slug} には一緒に終了する子が動いている: ${dying.join('、')}`);

  const [waits, reports, places, initialFacts] = await Promise.all([
    readWaits(), readReports(), readFolders(terminals), readFacts(terminals),
  ]);
  const seats = readSeats(all);
  const checks = checksOf();
  const facts = new Map(initialFacts ?? []);
  const nodeFrom = currentFacts => flatten(buildBoard({ terminals, waits, facts: currentFacts, seats, checks }).roots).find(entry => entry.address === address);
  let node = nodeFrom(facts);
  if (!node?.managed || node.parent?.slug !== parent) throw new HctError(`${slug} は ${parent} 直下の管理された子として確認できないため閉じない`);
  if (isCoordinator(node) || !isClosable(node, self)) throw new HctError(`${slug} は閉じられる状態ではないため閉じない`);

  const cwd = places.get(address);
  let pullsFailed = false;
  if (pullsOf(node).length > 0) {
    const fresh = cwd ? await recheck(cwd).catch(() => null) : null;
    if (fresh) {
      facts.set(address, fresh);
      node = nodeFrom(facts);
      if (!node?.managed || node.parent?.slug !== parent || isCoordinator(node) || !isClosable(node, self)) {
        throw new HctError(`${slug} の状態が変わったため閉じない`);
      }
    } else {
      pullsFailed = true;
    }
  }
  const folder = await inspectFolder(node, cwd);
  const sharers = findSharers(address, cwd, terminals, places);
  const jobs = findJobs(terminal);
  const closing = judge(node, { waits, reports, terminals, seats: seats.open, unreadable: seats.unreadable, folder, jobs, sharers });
  if (pullsFailed && closing.restsOnPull) throw new HctError('閉じる理由の PR の状態を、GitHub で確かめ直せないため閉じない');
  if (!closing.isCandidate) {
    const reasons = refusalList(closing);
    throw new HctError(`${slug} は「閉じてよさそう」ではないため閉じない${reasons.length > 0 ? `: ${reasons.join('、')}` : ''}`);
  }
  return { terminal, node, closing };
}

export async function closeClosableChild(slug, expected, { closeSeat = close, ...deps } = {}) {
  assertSlug(slug);
  assertSlug(expected.parent);
  if (slug === 'coord' || slug === expected.parent) throw new HctError(`${slug} は管理下の子の席ではないため閉じない`);
  return closeSeat(slug, {
    force: false,
    onlySeat: true,
    guard: () => verifyClosableChild(slug, expected, deps),
  });
}
