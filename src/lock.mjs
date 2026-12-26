import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { HctError } from './errors.mjs';

const LIMIT_MS = 15_000;
const RETRY_MS = 50;

function address(name) {
  const { XDG_STATE_HOME: state } = process.env;
  const place = [os.userInfo().uid, state || path.join(os.homedir(), '.local', 'state'), name];
  return `\0hct-${createHash('sha256').update(JSON.stringify(place)).digest('hex')}`;
}

const acquire = name => new Promise((resolve, reject) => {
  const server = net.createServer(socket => socket.destroy());
  server.once('error', error => (error.code === 'EADDRINUSE' ? resolve(null) : reject(error)));
  server.listen({ path: address(name) }, () => resolve(server));
});

export function isLocked(name) {
  try {
    return fs.readFileSync('/proc/net/unix', 'utf8').includes(address(name).replace('\0', '@'));
  } catch {
    return false;
  }
}

export async function withLock(name, action, { limit = LIMIT_MS, busy = 'ほかの hct が処理中。後でやり直す' } = {}) {
  let held;
  for (const deadline = Date.now() + limit; ;) {
    held = await acquire(name);
    if (held) break;
    if (Date.now() >= deadline) throw Object.assign(new HctError(busy), { busy: true });
    await new Promise(resolve => setTimeout(resolve, RETRY_MS));
  }
  try {
    return await action();
  } finally {
    await new Promise(resolve => held.close(resolve));
  }
}
