import { stripVTControlCharacters } from 'node:util';

const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]+/gu;
const WIDE = /^(?:[\u1100-\u115f\u2329\u232a\u2e80-\u303e\u3041-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|[\u{16fe0}-\u{18dff}\u{1aff0}-\u{1b2ff}\u{1f200}-\u{1f2ff}\u{20000}-\u{3fffd}]|\p{Emoji_Presentation}|\p{Emoji}\ufe0f)/u;
const ZERO = /^[\p{Mn}\p{Me}\p{Cf}]+$/u;
const UNWANTED = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufeff]/gu;
const LINK = /\u001b\]8;;([^\u001b]*)\u001b\\/gu;
let segmenter;

export function clean(value) {
  if (value === null || value === undefined) return '';
  return stripVTControlCharacters(String(value)).replace(INVISIBLE, ' ').replace(/\s+/gu, ' ').trim();
}

export function sanitize(value) {
  return stripVTControlCharacters(String(value ?? '')).replace(/\r\n?|[\u2028\u2029]/gu, '\n').replaceAll('\t', '  ').replace(UNWANTED, '');
}

export const printable = text => stripVTControlCharacters(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, '');

export const plainJson = value => JSON.stringify(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, found => Array.from({ length: found.length }, (_, index) => `\\u${found.charCodeAt(index).toString(16).padStart(4, '0')}`).join(''));

export function graphemes(text) {
  segmenter ??= new Intl.Segmenter('ja', { granularity: 'grapheme' });
  return Array.from(segmenter.segment(text), part => part.segment);
}

function graphemeWidth(grapheme) {
  if (ZERO.test(grapheme)) return 0;
  return WIDE.test(grapheme) ? 2 : 1;
}

export function cells(text) {
  const found = [];
  let url = '';
  let start = 0;
  const add = part => { for (const grapheme of graphemes(part)) found.push({ grapheme, url, size: graphemeWidth(grapheme) }); };
  for (const match of text.matchAll(LINK)) {
    add(text.slice(start, match.index));
    url = match[1];
    start = match.index + match[0].length;
  }
  add(text.slice(start));
  return found;
}

export function joinCells(list) {
  let url = '';
  let result = '';
  const change = next => {
    if (next !== url) result += `${url ? '\u001b]8;;\u001b\\' : ''}${next ? `\u001b]8;;${next}\u001b\\` : ''}`;
    url = next;
  };
  for (const cell of list) {
    change(cell.url);
    result += cell.grapheme;
  }
  change('');
  return result;
}

export const unlinked = text => text.replace(LINK, '');

export function width(text) {
  return graphemes(unlinked(text)).reduce((total, grapheme) => total + graphemeWidth(grapheme), 0);
}

export function fit(text, limit) {
  if (limit <= 0) return '';
  if (width(text) <= limit) return text;
  let used = 0;
  const found = cells(text);
  const end = found.findIndex(({ size }) => (used += size) > limit - 1);
  return `${joinCells(found.slice(0, end))}…`;
}

export function splitRows(content, limit, first = limit) {
  const rows = [];
  let rest = cells(content);
  while (rest.length > 0) {
    const room = rows.length === 0 ? first : limit;
    let used = 0;
    let end = rest.findIndex(({ size }) => (used += size) > room);
    if (end === -1) end = rest.length;
    else {
      const isWord = [rest[end - 1], rest[end]].every(cell => cell?.size === 1 && cell.grapheme !== ' ');
      const space = isWord ? rest.slice(0, end).findLastIndex(({ grapheme, size }) => grapheme === ' ' || size === 2) : -1;
      if (space > end / 2) end = space + Number(rest[space].size === 2);
    }
    rows.push(joinCells(rest.slice(0, Math.max(1, end))));
    rest = rest.slice(Math.max(1, end));
    if (rest[0]?.grapheme === ' ') rest = rest.slice(1);
  }
  return rows;
}

export function pad(text, size) {
  const fitted = fit(text, size);
  return fitted + ' '.repeat(Math.max(0, size - width(fitted)));
}

export function isoTime(value) {
  const date = new Date(value ?? NaN);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

const two = number => String(number).padStart(2, '0');

export function startTime(value, now) {
  const date = new Date(value ?? NaN);
  if (Number.isNaN(date.getTime())) return '';
  const today = new Date(now);
  const clock = `${two(date.getHours())}:${two(date.getMinutes())}`;
  if (date.toDateString() === today.toDateString()) return `${clock}〜`;
  const day = `${date.getMonth() + 1}/${date.getDate()}`;
  return date.getFullYear() === today.getFullYear()
    ? `${day} ${clock}〜`
    : `${date.getFullYear()}/${day}〜`;
}
