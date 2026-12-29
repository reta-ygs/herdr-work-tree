import fs from 'node:fs';
import path from 'node:path';

export function isIsolatedSocket(socket, workDir) {
  if (typeof socket !== 'string' || socket.trim() === '') return false;
  if (typeof workDir !== 'string' || workDir.trim() === '') return false;
  if (socket.includes('\0') || workDir.includes('\0')) return false;
  const resolvedSocket = path.resolve(socket);
  const resolvedWork = path.resolve(workDir);
  return resolvedSocket.startsWith(`${resolvedWork}${path.sep}`);
}

export function hasExactSocketEnv(environText, socket) {
  if (typeof environText !== 'string' || typeof socket !== 'string' || socket.trim() === '') return false;
  const wanted = `HC_SOCKET=${socket}`;
  return environText.split('\0').includes(wanted);
}

export function isViewArgv(argv) {
  if (!Array.isArray(argv) || argv.length === 0) return false;
  const first = argv[0] ?? '';
  const base = path.basename(first);
  if (base === 'hct-view' && (argv.includes('--ipc-in-fd') || argv.includes('--state-out'))) return true;
  if (argv.some(arg => arg.endsWith('/hct.mjs') || arg === 'hct.mjs') && argv.includes('view')) return true;
  if (argv.some(arg => path.basename(arg) === 'rex-json-render') && argv.includes('--watch')) return true;
  if (base === 'hc' && (argv[1] === 'events' || argv[1] === 'attach')) return true;
  return false;
}

function defaultReadProc() {
  return {
    listPids: () => fs.readdirSync('/proc').filter(pid => /^\d+$/.test(pid)),
    readEnviron: pid => fs.readFileSync(`/proc/${pid}/environ`, 'utf8'),
    readCmdline: pid => fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8'),
  };
}

export function findIsolatedProcesses({ socket, workDir, pattern = null, matchArgv = null, readProc = defaultReadProc() }) {
  if (!isIsolatedSocket(socket, workDir)) {
    return { ok: false, reason: '非隔離または未設定の HC_SOCKET のため走査しない', pids: [] };
  }
  const pids = [];
  for (const pid of readProc.listPids()) {
    try {
      const environ = readProc.readEnviron(pid);
      if (!hasExactSocketEnv(environ, socket)) continue;
      const rawCmd = readProc.readCmdline(pid);
      if (!rawCmd) continue;
      const argv = rawCmd.split('\0').filter(Boolean);
      const matched = matchArgv
        ? matchArgv(argv)
        : pattern
          ? pattern.test(argv.join(' '))
          : false;
      if (matched) pids.push(pid);
    } catch {
      continue;
    }
  }
  return { ok: true, reason: '', pids };
}

export async function cleanupOwnedHandles({ handles, socket, workDir, readTerminal, killTerminal }) {
  if (!isIsolatedSocket(socket, workDir)) {
    return {
      ok: false,
      closed: [],
      refused: handles.map(handle => ({ handle, reason: '非隔離または未設定の HC_SOCKET' })),
      errors: ['非隔離または未設定の HC_SOCKET のため後始末を行わない'],
    };
  }
  const closed = [];
  const refused = [];
  const errors = [];
  for (const handle of handles) {
    if (!handle || typeof handle.address !== 'string' || handle.address === '' || typeof handle.created_ms !== 'number') {
      refused.push({ handle, reason: '識別情報が不足しているため停止しない' });
      continue;
    }
    let terminal;
    try {
      terminal = await readTerminal(handle.address);
    } catch (error) {
      if (error?.kind === 'not_found') continue;
      errors.push(`${handle.address}: 状態確認に失敗したため停止しない（${error?.message ?? error}）`);
      continue;
    }
    if (!terminal || terminal.state !== 'live') continue;
    if (terminal.address !== handle.address || terminal.created_ms !== handle.created_ms) {
      refused.push({ handle, reason: '端末の識別子が変化しているため停止しない' });
      continue;
    }
    try {
      await killTerminal(handle.address);
      closed.push(handle.address);
    } catch (error) {
      errors.push(`${handle.address}: 終了に失敗した（${error?.message ?? error}）`);
    }
  }
  return {
    ok: refused.length === 0 && errors.length === 0,
    closed,
    refused,
    errors,
  };
}
