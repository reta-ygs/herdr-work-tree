import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import path from 'node:path';
import { check } from '../src/check.mjs';
import { rpc } from '../src/hc.mjs';
import { hctWith, register, until } from './hct-live-support.mjs';
import { terminal } from './hct-seat-support.mjs';

export const runCheck = async (env = {}, ...args) => {
  const { code, stdout, stderr } = await hctWith(env, 'check', '--json', ...args);
  assert.equal(code, 0, stderr);
  return JSON.parse(stdout);
};
export const reasonOf = ({ resumed }, id) => resumed.find(entry => entry.id === id)?.reason;
export const inSeconds = seconds => new Date(Math.ceil(Date.now() / 1000 + seconds) * 1000);
export const restart = async () => {
  execFileSync('hc', ['server', 'stop'], { stdio: 'ignore' });
  await until(async () => (await rpc('terminal.list', { all: true }).catch(() => null))?.terminals.every(found => found.state === 'finished'), 'hc の再起動');
};
export const received = async slug => (await rpc('terminal.read', { terminal: (await terminal(slug)).address, lines: 500 })).text.replaceAll('\n', '');
export const deliveries = async slug => (await received(slug)).split('got:[hct の自動通知]').length - 1;
export const waitFor = (slug, due, ...options) => register('time', due.toISOString(), '--slug', slug, '--then', `${slug} の続き`, ...options);
export const arrive = due => check({ now: () => due.getTime() + 1, restore: async () => ({ results: [], ready: null, restored: null }) });
export const loseWithWait = async slug => {
  const due = inSeconds(3_600);
  const id = await waitFor(slug, due, '--resume');
  await restart();
  await arrive(due);
  return id;
};
export const killedCheck = async (step, slug) => {
  const child = spawn(process.execPath, [path.join(import.meta.dirname, 'hct-check-killed.mjs'), step, slug], { stdio: 'ignore' });
  assert.equal(await new Promise(resolve => child.on('close', (_, name) => resolve(name))), 'SIGKILL', step);
};
