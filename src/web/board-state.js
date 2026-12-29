export function createBoardSyncState() {
  return {
    board: null,
    pendingBoard: null,
    nextSeq: 0,
    latestAppliedSeq: 0,
    authGen: 0,
  };
}

export function advanceAuthGen(sync) {
  sync.authGen += 1;
  sync.pendingBoard = null;
  return sync.authGen;
}

export function isCurrentAuthGen(sync, gen) {
  return gen === sync.authGen;
}

export function beginBoardFetch(sync) {
  sync.nextSeq += 1;
  return sync.nextSeq;
}

export function applyFetchedBoard(sync, seq, board, { defer = false } = {}) {
  if (!Number.isInteger(seq) || seq < sync.latestAppliedSeq) {
    return { applied: false, deferred: false, stale: true };
  }
  sync.latestAppliedSeq = seq;
  if (defer) {
    sync.pendingBoard = board;
    return { applied: false, deferred: true, stale: false };
  }
  sync.board = board;
  sync.pendingBoard = null;
  return { applied: true, deferred: false, stale: false };
}

export function applyReplyBoard(sync, board) {
  sync.nextSeq += 1;
  sync.latestAppliedSeq = sync.nextSeq;
  sync.board = board;
  sync.pendingBoard = null;
  return sync.latestAppliedSeq;
}

export function flushPendingBoard(sync) {
  if (!sync.pendingBoard) return false;
  sync.board = sync.pendingBoard;
  sync.pendingBoard = null;
  return true;
}

export function clearPendingBoard(sync) {
  sync.pendingBoard = null;
}

export function shouldKeepDraft(ok, resultState) {
  return !ok || ['failed', 'elsewhere', 'unconfirmed'].includes(resultState);
}

export function formatReplyFeedback(result) {
  if (!result) return { ok: true, tone: 'ok', message: '回答を処理しました。' };
  const title = result.title || result.message || '回答を処理しました。';
  const rawLines = Array.isArray(result.lines) ? result.lines : [];
  if (result.state === 'sent') {
    const detail = rawLines.length > 0 ? `\n${rawLines.map(([label, text]) => `${label}: ${text}`).join('\n')}` : '';
    return { ok: true, tone: 'ok', message: `${title}${detail}` };
  }
  if (result.state === 'pending' && (result.automatic || result.ok)) {
    const detail = rawLines.length > 0 ? `\n${rawLines.map(([label, text]) => `${label}: ${text}`).join('\n')}` : '';
    return { ok: true, tone: 'warn', message: `${title}${detail}` };
  }
  if (result.state === 'pending') {
    const filtered = rawLines.filter(([label]) => label !== '次にすること');
    const reasonPart = filtered.length > 0 ? `\n${filtered.map(([label, text]) => `${label}: ${text}`).join('\n')}` : '';
    return {
      ok: false,
      tone: 'warn',
      message: `${title}${reasonPart}\n次にすること: Web 画面には再送操作がありません。\n再送が必要な場合は端末で hct view を開き、この待ちの詳細から「回答をもう一度送る」を実行してください。`,
    };
  }
  if (result.state === 'unknown') {
    const filtered = rawLines.filter(([label]) => label !== '次にすること');
    const reasonPart = filtered.length > 0 ? `\n${filtered.map(([label, text]) => `${label}: ${text}`).join('\n')}` : '';
    return {
      ok: false,
      tone: 'warn',
      message: `${title}${reasonPart}\n次にすること: 二重送信を防ぐため再送せず、端末で対象セッションの状態を確認してください。`,
    };
  }
  const detail = rawLines.length > 0 ? `\n${rawLines.map(([label, text]) => `${label}: ${text}`).join('\n')}` : '';
  return { ok: false, tone: 'error', message: `${title}${detail}` };
}
