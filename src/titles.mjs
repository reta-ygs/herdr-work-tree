import { usageError } from './errors.mjs';
import { clean, fit, width } from './text.mjs';

export const TITLE_LABEL = 'tree.title';
export const TITLE_SOURCES = { registered: '登録した題名', pr: 'PR の題名', project: 'プロジェクト名', wait: '待ちの題名', terminal: '端末の題名', name: '名前（題名の登録なし）' };
const MAX_TITLE = 200;
const NAMES = /^(?:claude code|codex cli|pi coding agent|new session|untitled)$/i;
const DECORATION = /^[^\p{L}\p{N}「『（(【[]+/u;

export function parseTitle(value) {
  const title = clean(value);
  if (width(title) > MAX_TITLE) throw usageError(`--title は全角 ${MAX_TITLE / 2} 文字以内の 1 行にする`);
  return title;
}

function terminalTitle(node) {
  const title = clean(node.screen).replace(DECORATION, '');
  const isWord = /^[\x21-\x7e]+$/.test(title);
  const isPlace = /^\S+@\S+(?::|\s|$)/.test(title) || /^[~/]/.test(clean(node.screen));
  const known = [node.agent, node.slug, node.name, node.place].filter(Boolean).map(name => name.toLowerCase());
  return isWord || isPlace || NAMES.test(title) || known.includes(title.toLowerCase()) ? '' : title;
}

const tailOf = name => `（${name}）`;
export const showsName = (title, name) => title === name || title.endsWith(tailOf(name));

export function fitTitle(title, name, limit) {
  const tail = tailOf(name);
  if (!title.endsWith(tail) || width(title) <= limit) return fit(title, limit);
  return fit(`${fit(title.slice(0, -tail.length), Math.max(4, limit - width(tail)))}${tail}`, limit);
}

export function nameTwins(list) {
  const counts = new Map();
  for (const { title } of list) counts.set(title, (counts.get(title) ?? 0) + 1);
  return list.map(({ title, titleSource, name }) => (counts.get(title) > 1 && titleSource !== 'registered' && !showsName(title, name) ? `${title}${tailOf(name)}` : title));
}

export function titleOf(node) {
  const own = kind => node.links[kind].filter(link => link.source !== 'inherited' && !link.candidate);
  const found = {
    registered: node.registered,
    pr: own('pr').find(({ title }) => clean(title))?.title,
    project: own('project')[0]?.ref,
    wait: [...node.waits].sort((a, b) => a.tier - b.tier).find(({ isTitled }) => isTitled)?.title,
    terminal: terminalTitle(node),
    name: node.name,
  };
  const titleSource = Object.keys(TITLE_SOURCES).find(name => clean(found[name]));
  const title = clean(found[titleSource]);
  return { title, plainTitle: title, titleSource };
}
