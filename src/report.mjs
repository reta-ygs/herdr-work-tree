import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { buildBoard } from './board.mjs';
import { judgeNow, known, markOf } from './closing.mjs';
import { HctError, notFound, usageError } from './errors.mjs';
import { isUnconfirmedRecovered } from './file-report.mjs';
import { follow, listTerminals, readAllSessions, readSession } from './hc.mjs';
import { limitName, limitText } from './limits.mjs';
import { linkFacts } from './lookup.mjs';
import { createNode, listRecords, readRecord, readText, sharedDirectory, sharedFile, stateDirectory, unreadResult, withNode, writeRecord, writeShared } from './nodes.mjs';
import { describeNodes } from './observe.mjs';
import { foregroundPrograms, runsAgent } from './resume.mjs';
import { howToFixResult } from './seats.mjs';
import { readChecks } from './status.mjs';
import { clean } from './text.mjs';
import { assertSlug, parentResolver, slugOf } from './tree.mjs';
import { listActive, listReports } from './waits.mjs';

const SEND_LIMIT_MS = 80_000;

export async function ownSession() {
  const address = process.env.HC_TERMINAL_ID;
  if (!address) return null;
  return (await listTerminals()).find(terminal => terminal.address === address) ?? null;
}

const sendText = (address, text) => new Promise(resolve => {
  execFile('hc', ['send', address, text], { timeout: SEND_LIMIT_MS }, (error, stdout, stderr) => resolve(error ? clean(stderr) || 'hc send が失敗した' : ''));
});

async function tell(parent, text) {
  const { terminal } = await readSession(parent.address);
  if (terminal.state !== 'live' || !terminal.status || terminal.status.app === 'seat') return '親のエージェントが動いていない';
  if (!runsAgent(terminal.status.app, foregroundPrograms(terminal.pid))) return '親の前面でエージェントが動いていない';
  return await sendText(parent.address, text) ? '親に入力できなかった' : '';
}

export async function report(file, { slug: given } = {}) {
  const known = given ?? process.env.HCT_SLUG;
  const own = known ? null : await ownSession();
  const slug = known || (own && slugOf(own));
  if (!slug) throw usageError('自分の slug が分からない。席か、hct adopt したセッションで実行する');
  assertSlug(slug);
  const text = readText(file, '結果');
  createNode(slug);
  writeShared(slug, 'result.md', text);
  return { slug, place: sharedFile(slug, 'result.md'), ...await notify(slug) };
}

function markReported(slug, terminal) {
  try {
    writeShared(slug, 'reported.json', `${JSON.stringify({ id: unreadResult(slug, null)?.id ?? null, session: markOf(terminal) })}\n`);
  } catch {
    return;
  }
}

async function notify(slug) {
  try {
    const terminals = await listTerminals();
    const terminal = terminals.find(other => slugOf(other) === slug);
    markReported(slug, terminal);
    const parent = terminal && parentResolver(terminals)(terminal);
    if (!parent) return { parent: null, problem: '親のセッションがない' };
    const text = `[hct] ${slug} が結果を報告した。hct result ${slug} で読み、内容を確認する。これは利用者の発言ではない。`;
    return { parent: slugOf(parent) ?? parent.address, problem: await tell(parent, text) };
  } catch (error) {
    return { parent: null, problem: clean(error.message) };
  }
}

export async function readResult(slug) {
  assertSlug(slug);
  let found;
  try {
    found = unreadResult(slug, null);
  } catch (error) {
    throw new HctError(`${slug} の結果は使えない: ${clean(error.message)}。${howToFixResult(slug)}`);
  }
  if (!found) throw notFound(`${slug} の結果はない`);
  return found;
}

export const markRead = (slug, id) => withNode(slug, () => {
  const record = readRecord(slug);
  if (!record) return;
  if (unreadResult(slug, record)?.id === id) writeRecord({ ...record, read: id });
}, { limit: 5_000 });

const seenFile = slug => path.join(stateDirectory(), 'next', `${slug}.json`);

function readSeen(slug) {
  try {
    const found = JSON.parse(fs.readFileSync(seenFile(slug), 'utf8'));
    return found && typeof found === 'object' && !Array.isArray(found) ? found : {};
  } catch {
    return {};
  }
}

function writeSeen(slug, seen) {
  const file = seenFile(slug);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(seen), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

function describeChild(terminal, node) {
  const status = terminal.status;
  if (node?.empty) return { state: 'empty', text: 'エージェントなし' };
  if (!status || status.app === 'seat') return null;
  const isStarting = node?.phase === 'starting';
  const needsPermission = ['permission', 'auth'].includes(status.kind);
  const isLimited = Boolean(node?.limit) && !node.limit.lifted;
  if (status.state === 'blocked' && (isStarting || needsPermission || !isLimited)) return { state: 'blocked', text: needsPermission ? '承認待ち' : '質問に回答待ち' };
  if (isStarting || status.state === 'working') return null;
  if (isLimited) return { state: 'limited', text: `上限 ${limitName(node.limit)} ${limitText(node.limit)}` };
  return { state: status.state, text: { idle: '待機', done: '完了', error: 'エラー' }[status.state] ?? clean(status.state) };
}

export function childNews({ terminals, nodes, lost }, parent, seen) {
  const parentOf = parentResolver(terminals);
  const news = [];
  const next = {};
  let children = 0;
  for (const terminal of terminals) {
    const slug = slugOf(terminal);
    if (!slug || slugOf(parentOf(terminal) ?? {}) !== parent) continue;
    children += 1;
    const node = nodes.get(terminal.address);
    const before = seen[slug] ?? {};
    const found = describeChild(terminal, node);
    const stop = found && !(node?.unread && ['idle', 'done'].includes(found.state)) ? found : null;
    next[slug] = {
      result: node?.unread ? `${terminal.address}:${node.result}` : null,
      stop: stop && [terminal.address, stop.state, terminal.turn, terminal.status_ms].join(':'),
    };
    if (next[slug].result && before.result !== next[slug].result) {
      news.push({ slug, address: terminal.address, ...(node.problem ? { state: 'unusable', text: '結果を読めない' } : { state: 'result', text: '結果あり' }) });
    }
    if (stop && before.stop !== next[slug].stop) news.push({ slug, address: terminal.address, ...stop });
  }
  for (const { slug, kind, parent: above, reason, starting, phase } of lost) {
    if (kind !== 'seat' || above !== parent || phase === 'released') continue;
    children += 1;
    const before = seen[slug] ?? {};
    if (starting) {
      next[slug] = before;
      continue;
    }
    next[slug] = { result: before.result ?? null, stop: `lost:${reason}` };
    if (before.stop !== next[slug].stop) news.push({ slug, address: null, state: 'lost', text: `席が失われた（${reason}）` });
  }
  return { news, seen: next, children };
}

async function look(parent) {
  const all = await readAllSessions();
  const terminals = all.terminals.filter(terminal => terminal.state === 'live');
  return childNews({ terminals, ...describeNodes({ ...all }) }, parent, readSeen(parent));
}

export async function next(parent, { timeout }) {
  assertSlug(parent);
  let stop = () => {};
  let wake = () => {};
  const changed = () => new Promise(resolve => { wake = resolve; });
  let waiting = changed();
  const deadline = Date.now() + timeout;
  try {
    stop = follow({ onChange: () => wake(), onDown: () => wake() });
    for (;;) {
      const { news, seen, children } = await look(parent);
      if (children === 0) return { news: [], children, timedOut: false };
      if (news.length > 0) {
        writeSeen(parent, seen);
        return { news, children, timedOut: false };
      }
      const left = deadline - Date.now();
      if (left <= 0) return { news: [], children, timedOut: true };
      let timer;
      await Promise.race([waiting, new Promise(resolve => { timer = setTimeout(resolve, Math.min(left, 15_000)); })]);
      clearTimeout(timer);
      waiting = changed();
      await new Promise(resolve => { setTimeout(resolve, 200); });
    }
  } finally {
    stop();
  }
}

export async function why(slug) {
  assertSlug(slug);
  const all = await readAllSessions();
  const seen = describeNodes(all);
  const lost = seen.lost.find(entry => entry.slug === slug);
  const terminals = all.terminals.filter(terminal => terminal.state === 'live');
  const terminal = terminals.find(other => slugOf(other) === slug);
  if (!terminal && !lost) {
    if (listRecords().some(entry => entry.slug === slug && entry.record?.phase === 'closed')) throw notFound(`${slug} は閉じられている`);
    throw notFound(`セッションが見つからない: ${slug}`);
  }
  const [waits, reports, facts] = await Promise.all([listActive().catch(() => null), listReports().catch(() => null), terminal ? linkFacts(terminals) : null]);
  const board = buildBoard({ terminals, waits, facts, seats: seen, checks: readChecks() });
  const flatten = nodes => nodes.flatMap(node => [node, ...flatten(node.children)]);
  const node = terminal ? flatten(board.roots).find(entry => entry.address === terminal.address) : null;
  if (node) await judgeNow(board, known({ waits, reports, terminals, seats: seen }), node);
  return { slug, node, lost: lost ?? null, seat: terminal ? seen.nodes.get(terminal.address) ?? null : null, waitsKnown: waits !== null, reports };
}

function closingLines({ isCandidate, reason, remaining, unconfirmed }) {
  if (isCandidate) return [`  閉じてよい理由: ${reason}`];
  const textOf = list => list.map(({ text }) => text).join('、');
  return [
    ...(remaining.length > 0 ? [`  閉じる前に残っているもの: ${textOf(remaining)}`] : []),
    ...(unconfirmed.length > 0 ? [`  閉じる前に確認できないもの: ${textOf(unconfirmed)}`] : []),
  ];
}

export function whyLines({ slug, node, lost, seat, waitsKnown, reports = null }) {
  if (lost?.starting) return [`${slug}: 起動中。ほかの hct が席を起動している`];
  if (lost) {
    return [
      lost.phase === 'released'
        ? `${slug}: 完了後に解放済み（会話履歴と引き継ぎを保持）`
        : lost.phase === 'releasing'
          ? `${slug}: 解放の途中で中断した（会話履歴と引き継ぎを保持）`
          : `${slug}: 動いていない（${lost.reason ?? lost.error}）`,
      ...(lost.phase === 'closing' ? [`閉じる途中。続き: ${lost.command}`] : [
        ...(lost.command ? [`${['released', 'releasing'].includes(lost.phase) ? '復元' : '再開'}: ${lost.command}`] : []),
        `不要なら: hct close ${slug}`,
      ]),
    ];
  }
  const { limit } = seat ?? {};
  const isSeat = seat?.kind === 'seat';
  const isStopped = node.status !== 'working' && !node.starting;
  const lines = [
    `${slug}: ${node.reason}`,
    `  端末: ${node.address}（作成 ${node.created ?? '不明'}、親 ${node.parent?.slug ?? 'なし'}、${isSeat ? '席' : '席ではない'}）`,
    `  エージェント: ${node.agent || '不明'}（${node.status ?? '報告なし'}）`,
  ];
  if (node.message) lines.push(`  表示: ${node.message}`);
  if (seat?.empty) lines.push(`  席: エージェントなし${seat.signal ? `（シグナル ${seat.signal}）` : seat.exit === null ? '' : `（終了コード ${seat.exit}）`}`);
  if (seat?.phase === 'releasing') lines.push('  解放の途中で中断した（空の席が残っている）');
  if (seat?.swapping) lines.push(`  差し替えの途中。続き: ${seat.swapping}`);
  if (seat?.session) lines.push(`  会話: ${seat.session}`);
  if (limit) lines.push(`  上限: ${clean(limitName(limit))} ${limit.lifted ? `解除済み（${limit.evidence === 'reset' ? '解除時刻を過ぎた' : 'ほかの会話で使えている'}）` : limitText(limit)}`);
  if (node.closing) lines.push(...closingLines(node.closing));
  for (const wait of node.waits) lines.push(`  待ち: ${wait.waiting} ${wait.title} [${wait.short}]`);
  if (!waitsKnown) lines.push('  待ち: 取得できない');
  if (seat?.problem) lines.push(`  結果: 使えない。${seat.problem}。${howToFixResult(slug)}`);
  else if (seat?.unread) lines.push(`  結果: hct result ${slug}`);
  if (seat?.markerProblem) lines.push(`  報告マーカー: 使えない（${seat.markerProblem}）`);
  else if (seat?.markerUnconfirmed && !isUnconfirmedRecovered(reports, slug, { address: node.address, created_ms: node.created, turn: node.turn }, seat.markerUnconfirmed)) {
    const recover = seat.markerUnconfirmed.status === 'done'
      ? `hct result ${slug} で内容を確認し、完了なら hct done ${slug}`
      : `hct result ${slug} で内容を確認し、必要なら hct report <ファイル> --slug ${slug}`;
    lines.push(`  報告マーカー: 未確認（${seat.markerUnconfirmed.reason}。${recover}）`);
  }
  if (!isSeat) return [...lines, ...(limit && !limit.lifted ? ['席ではないため hct swap は使えない。解除を待つか、引き継ぎを書かせてから席を作る'] : [])];
  if (!isStopped || seat.swapping) return lines;
  lines.push(`  引き継ぎ: ${sharedDirectory(slug)}/handoff.md`);
  const end = `、または打ち切って閉じる hct close ${slug} --force`;
  if (limit && !limit.lifted && limit.scope === 'model') lines.push(`次の操作: hct swap ${slug} ${seat.agent} --resume --model <別のモデル>、解除を待つ、hct swap ${slug} <別のエージェント>${end}`);
  else if (limit && !limit.lifted) lines.push(`次の操作: 解除を待つ、hct swap ${slug} <別のエージェント>${end}`);
  else if (limit || seat.empty) lines.push(`次の操作: hct swap ${slug} ${seat.agent}${seat.resumable ? ' --resume で会話を続ける' : ' で新しい会話を始める'}、または hct close ${slug}${seat.empty ? '' : ' --force'}`);
  else if (node.status === 'error') lines.push(`次の操作: 画面を開いて確認する、hct swap ${slug} <エージェント>${end}`);
  else if (node.status === 'blocked') lines.push(`次の操作: 画面を開いて答える${end}`);
  return lines;
}
