import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { before } from 'node:test';
import { rpc } from '../src/hc.mjs';
import {
  moveTo, openBoard, press, register, report, shows, sql, succeed, until, work,
} from './hct-live-support.mjs';

export const stored = id => sql(`SELECT * OMIT id FROM wait WHERE wait_id = "${id}"`)[0];
export const eventsOf = id => sql(`SELECT * OMIT id FROM event WHERE payload.wait_id = "${id}"`).length;
export const shortOf = id => id.split('/').at(-1);
export const reaches = (name, state) => until(async () => (await rpc('terminal.get', { terminal: name })).status?.state === state, `${name} の ${state}`);
export const becomes = async (name, ...words) => {
  await report(name, ...words);
  await reaches(name, words[0]);
};
export const received = async name => (await rpc('terminal.read', { terminal: name, lines: 500 })).text.replaceAll('\n', '');
export const count = async (name, title) => (await received(name)).split('got:').filter(text => new RegExp(`^\\[hct [^\\]]+\\] 待ち review-\\w+（(?:review:)?${title}）`).test(text)).length;
export const review = (title, ...options) => register('review', title, '--slug', 'gate', '--then', `${title}を反映`, ...options);

const GATE = '受付の作業';
export const LIST = /Enter: 詳細と開き方/;
export const EDITING = /Enter: 内容を確かめる/;
export const CHECKING = /（送る前の確認）/;
export const choose = async (label, screenAfter) => {
  await moveTo('desk', new RegExp(`❯ .*${label}`));
  return press('desk', 'enter', screenAfter);
};
export const open = async (short, title = GATE) => {
  await shows('desk', LIST);
  await choose(title, /❯ 一覧へ戻る/);
  return shows('desk', new RegExp(`hct ok ${short}`));
};
export const paste = async (text, pattern) => {
  rpc('terminal.send', { terminal: 'desk', text, force: true }).catch(() => {});
  return shows('desk', pattern);
};
export const send = async pattern => {
  await new Promise(resolve => setTimeout(resolve, 800));
  return press('desk', 'enter', pattern);
};
export const leave = async () => {
  await press('desk', 'ctrl+c', /view exit 0/);
  await until(() => fs.existsSync(path.join(work, 'desk.after')) && fs.statSync(path.join(work, 'desk.after')).size > 0, 'stty');
  assert.equal(fs.readFileSync(path.join(work, 'desk.after'), 'utf8'), fs.readFileSync(path.join(work, 'desk.before'), 'utf8'));
};

before(async () => {
  await succeed('adopt', 'coord', '--as', 'coord');
  for (const name of ['gate', 'api', 'lead']) await succeed('adopt', name, '--as', name, '--parent', 'coord');
  await succeed('link', 'gate', '--title', GATE);
  await openBoard('desk', 100, 36, '');
  await shows('desk', LIST);
});
