import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { rpc } from '../src/hc.mjs';
import { choose, converse } from './hct-closing-support.mjs';
import { answer, openBoard, shows, succeed, until, work } from './hct-live-support.mjs';

export const SESSION = '11111111-2222-4333-8444-555555555555';
export const OTHER = '99999999-2222-4333-8444-555555555555';
export const shipped = path.join(work, 'shipped');
export const LIST = /Enter: (詳細と開き方|操作を選ぶ)/;

export const addressOf = async name => (await rpc('terminal.get', { terminal: name })).address;
export const reaches = (name, state) => until(async () => (await rpc('terminal.get', { terminal: name })).status?.state === state, `${name} の ${state}`);
export async function goes(name, folder) {
  await rpc('terminal.send', { terminal: name, text: `go ${folder}`, force: true });
  await until(async () => (await rpc('terminal.get', { terminal: name })).foreground?.cwd === folder, `${name} の移動`);
  await reaches(name, 'idle');
}
export const openDetail = async title => {
  await shows('desk', LIST);
  await choose('desk', title, /❯ 一覧へ戻る/);
};

export async function openDesk({ withGate }) {
  const git = (...args) => execFileSync('git', ['-C', shipped, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim();
  execFileSync('git', ['init', '-q', '-b', 'main', shipped]);
  git('commit', '-q', '--allow-empty', '-m', 'first');
  git('remote', 'add', 'origin', 'https://github.com/acme/shop.git');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('switch', '-q', '-c', 'feature/shipped');
  git('commit', '-q', '--allow-empty', '-m', 'second');
  const head = git('rev-parse', 'HEAD');
  answer({ 'head:feature/shipped': head });
  await succeed('adopt', 'coord', '--as', 'coord');
  let gate;
  if (withGate) {
    await succeed('adopt', 'gate', '--as', 'gate', '--parent', 'coord');
    await converse('gate', SESSION);
    await goes('gate', shipped);
    gate = await rpc('terminal.get', { terminal: 'gate' });
  }
  await succeed('check');
  await openBoard('desk', 120, 44, '--all');
  return { gate, head };
}
