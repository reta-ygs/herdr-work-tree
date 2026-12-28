export function createBoardSyncState() {
  return {
    board: null,
    pendingBoard: null,
    nextSeq: 0,
    latestAppliedSeq: 0,
  };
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
