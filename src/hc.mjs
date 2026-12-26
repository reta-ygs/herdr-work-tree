import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { HctError } from './errors.mjs';

export const RPC_TIMEOUT_MS = 10_000;
const CONNECT_TIMEOUT_MS = 2_000;
const SILENCE_LIMIT_MS = 60_000;
const RETRY_MIN_MS = 300;
const RETRY_MAX_MS = 5_000;
const IRRELEVANT_EVENTS = new Set(['title', 'foreground', 'turn', 'doc', 'keep']);

function connectAll(requests, timeout = RPC_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let child;
    const responses = new Map();
    let stderr = '';
    let settled = false;
    let dispatched = false;
    const finish = (action, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child?.stdin?.destroy();
      child?.kill();
      action(value);
    };
    const fail = (message, failure = 'disconnected') => finish(reject, Object.assign(
      new HctError(`hc に接続できない: ${message}`), { transport: dispatched ? failure : 'not_started' },
    ));
    const timer = setTimeout(() => fail('応答がない', 'timeout'), timeout);
    try {
      child = spawn('hc', ['connect'], { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      fail(error.message);
      return;
    }
    child.on('error', error => fail(error.message));
    if (!child.pid) return;
    child.stdin.on('error', () => {});
    child.stderr.on('data', chunk => { stderr += chunk; });
    readline.createInterface({ input: child.stdout }).on('line', line => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (!Number.isInteger(message?.id) || message.id < 0 || message.id >= requests.length) return;
      responses.set(message.id, message);
      if (responses.size === requests.length) finish(resolve, requests.map((_, id) => responses.get(id)));
    });
    child.on('close', code => fail(stderr.trim() || `終了コード ${code}`));
    const body = requests.map(({ method, params }, id) => `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`).join('');
    child.once('spawn', () => {
      if (settled) return;
      dispatched = true;
      child.stdin.write(body);
    });
  });
}

function unwrap({ error, result }) {
  if (error) throw Object.assign(new HctError(`hc: ${error.message}`), { kind: error.data?.kind });
  return result;
}

export async function rpc(method, params = {}, { timeout } = {}) {
  return unwrap((await connectAll([{ method, params }], timeout))[0]);
}

async function rpcWithCore(method, params = {}, { timeout } = {}) {
  const [status, result] = (await connectAll([{ method: 'server.status', params: {} }, { method, params }], timeout)).map(unwrap);
  return { core: status.core?.id ?? null, result };
}

const onlyLive = terminals => terminals.filter(terminal => terminal.state === 'live');

export const listTerminals = async () => onlyLive((await rpc('terminal.list')).terminals);

export async function readSessions(options) {
  const { core, result } = await rpcWithCore('terminal.list', {}, options);
  return { core, terminals: onlyLive(result.terminals) };
}

export async function readAllSessions() {
  const { core, result } = await rpcWithCore('terminal.list', { all: true });
  return { core, terminals: result.terminals };
}

export async function readSession(address) {
  const { core, result } = await rpcWithCore('terminal.get', { terminal: address });
  return { core, terminal: result };
}

export async function readSessionAmongAll(address) {
  const [status, { terminals }, terminal] = (await connectAll([
    { method: 'server.status', params: {} }, { method: 'terminal.list', params: { all: true } }, { method: 'terminal.get', params: { terminal: address } },
  ])).map(unwrap);
  return { core: status.core?.id ?? null, terminals, terminal };
}

export async function currentFolders(terminals) {
  if (terminals.length === 0) return new Map();
  const requests = terminals.map(({ address }) => ({ method: 'terminal.get', params: { terminal: address } }));
  const responses = await connectAll(requests).catch(() => []);
  return new Map(terminals.flatMap(({ address, cwd }, index) => {
    const found = responses[index]?.result;
    return found ? [[address, found.foreground?.cwd || cwd || null]] : [];
  }));
}

export const setLabels = (terminal, labels) => rpc('terminal.label', { terminal, labels });

export function socketPath(env = process.env) {
  if (env.HC_SOCKET) return env.HC_SOCKET;
  const runtime = env.XDG_RUNTIME_DIR || `/run/user/${os.userInfo().uid}`;
  return path.join(runtime, 'herdr-core', `${env.HC_SESSION || 'default'}.sock`);
}

export function coreIsRunning() {
  return new Promise(resolve => {
    const socket = net.createConnection(socketPath());
    const finish = running => {
      socket.destroy();
      resolve(running);
    };
    socket.setTimeout(CONNECT_TIMEOUT_MS, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

export const usesDefaultCore = (env = process.env) => socketPath(env) === socketPath({ XDG_RUNTIME_DIR: env.XDG_RUNTIME_DIR });

export function terminalCommand(verb, address, env = process.env) {
  if (usesDefaultCore(env)) return `hc ${verb} ${address}`;
  return `HC_SOCKET='${socketPath(env).replaceAll("'", "'\\''")}' hc ${verb} ${address}`;
}

export const attachCommand = (address, env) => terminalCommand('attach', address, env);

export function isRelevant(message) {
  if (message.method === 'heartbeat') return false;
  return !(message.method === 'event' && IRRELEVANT_EVENTS.has(message.params?.type));
}

export function follow({ onChange, onDown }) {
  let child = null;
  let timer = null;
  let watchdog = null;
  let stopped = false;
  let delay = RETRY_MIN_MS;

  const retry = () => {
    if (stopped) return;
    timer = setTimeout(() => {
      if (fs.existsSync(socketPath())) connect();
      else {
        onDown();
        delay = Math.min(delay * 2, RETRY_MAX_MS);
        retry();
      }
    }, delay);
  };

  const connect = () => {
    const current = spawn('hc', ['events'], { stdio: ['ignore', 'pipe', 'ignore'] });
    child = current;
    let ended = false;
    const alive = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => current.kill(), SILENCE_LIMIT_MS);
    };
    const end = () => {
      if (ended) return;
      ended = true;
      clearTimeout(watchdog);
      if (stopped) return;
      onDown();
      retry();
      delay = Math.min(delay * 2, RETRY_MAX_MS);
    };
    alive();
    current.on('error', end);
    current.on('close', end);
    readline.createInterface({ input: current.stdout }).on('line', line => {
      alive();
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (Array.isArray(message.terminals)) delay = RETRY_MIN_MS;
      if (isRelevant(message)) onChange();
    });
  };

  connect();
  return () => {
    stopped = true;
    clearTimeout(timer);
    clearTimeout(watchdog);
    child?.kill();
  };
}
