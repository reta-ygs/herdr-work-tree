import { usageError } from './errors.mjs';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const MAX_RELATIVE = 90 * DAY;
const MAX_AHEAD = 366 * DAY;
const UNITS = { m: MINUTE, h: HOUR, d: DAY };
const DAYS = { 今日: 0, 明日: 1, 明後日: 2, today: 0, tomorrow: 1 };
const DAY_NAMES = ['今日', '明日', '明後日'];
const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土'];
const EXAMPLES = '"2026-12-28 10:00"、"10:00"、"明日 9:00"、"90m"、"3h"、"2d"、"2026-12-28T10:00+09:00" の形で指定する';

const RELATIVE = /^([0-9]+)([mhd])$/i;
const CLOCK = /^(?:(今日|明日|明後日|today|tomorrow)\s*)?([0-9]{1,2}):([0-9]{2})$/i;
const DATED = /^([0-9]{4})([-/])([0-9]{1,2})\2([0-9]{1,2})(?:\s+|T)([0-9]{1,2}):([0-9]{2})(?::([0-9]{2})(?:\.([0-9]{1,3})[0-9]*)?)?(Z|[+-][0-9]{2}:?[0-9]{2})?$/i;

const two = number => String(number).padStart(2, '0');

function isReal([year, month, day, hour, minute, second = 0]) {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day && hour < 24 && minute < 60 && second < 60;
}

const offsetAt = instant => -new Date(instant).getTimezoneOffset() * MINUTE;

function localInstant(fields, text) {
  const [year, month, day, hour, minute, second = 0, fraction = 0] = fields;
  if (!isReal(fields)) throw usageError(`存在しない日時: ${text}`);
  const wall = Date.UTC(year, month - 1, day, hour, minute, second, fraction);
  const offsets = new Set([wall - DAY, wall + DAY].map(offsetAt));
  const found = [...offsets].map(offset => wall - offset).filter(instant => wall - instant === offsetAt(instant));
  if (found.length === 0) throw usageError(`時計の切り替えで存在しない時刻: ${text}`);
  if (found.length > 1) throw usageError(`時計の切り替えで 2 回ある時刻のため、1 つに決められない。"2026-12-28T10:00+09:00" のように時差を付けて指定する: ${text}`);
  return found[0];
}

function parseOffset(text) {
  if (/^z$/i.test(text)) return 0;
  const [, sign, hours, minutes] = /^([+-])([0-9]{2}):?([0-9]{2})$/.exec(text);
  if (Number(hours) > 14 || Number(minutes) > 59) throw usageError(`時差を読み取れない: ${text}`);
  return (sign === '-' ? -1 : 1) * (Number(hours) * HOUR + Number(minutes) * MINUTE);
}

function parseDated(match, text) {
  const [, year, , month, day, hour, minute, second = '0', fraction = '0', offset] = match;
  const fields = [year, month, day, hour, minute, second].map(Number);
  const milliseconds = Number(fraction.padEnd(3, '0'));
  if (!offset) return localInstant([...fields, milliseconds], text);
  if (!isReal(fields)) throw usageError(`存在しない日時: ${text}`);
  return Date.UTC(year, month - 1, day, hour, minute, second, milliseconds) - parseOffset(offset);
}

function parseClock([, name, hour, minute], text, now) {
  const today = new Date(now);
  const on = days => {
    const date = new Date(Date.UTC(today.getFullYear(), today.getMonth(), today.getDate() + days));
    return localInstant([date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), Number(hour), Number(minute)], text);
  };
  if (name) return on(DAYS[name.toLowerCase()]);
  if (!isReal([2000, 1, 1, Number(hour), Number(minute)])) throw usageError(`存在しない日時: ${text}`);
  const isPast = today.getHours() * 60 + today.getMinutes() >= Number(hour) * 60 + Number(minute);
  return on(isPast ? 1 : 0);
}

export function parseWhen(value, now = Date.now()) {
  const text = value.normalize('NFKC').trim();
  const relative = RELATIVE.exec(text);
  const clock = CLOCK.exec(text);
  const dated = DATED.exec(text);
  let due;
  if (relative) {
    const length = Number(relative[1]) * UNITS[relative[2].toLowerCase()];
    if (length === 0) throw usageError(`いまより後の時刻を指定する: ${text}`);
    if (length > MAX_RELATIVE) throw usageError(`90 日より先は、"2026-12-28 10:00" のように年月日で指定する: ${text}`);
    due = Math.ceil((now + length) / MINUTE) * MINUTE;
  } else if (clock) due = parseClock(clock, text, now);
  else if (dated) due = parseDated(dated, text);
  else throw usageError(`日時を読み取れない: ${text}\n${EXAMPLES}`);
  if (due <= now) {
    throw usageError(`すでに過ぎている時刻: ${formatWhen(due)}（いまは ${formatWhen(now)}）。明日以降なら「明日 9:00」のように日を付ける`);
  }
  if (due - now > MAX_AHEAD) throw usageError(`1 年より先の時刻は登録できない: ${formatWhen(due)}。年の間違いがないか確かめる`);
  return due;
}

const clockOf = date => `${date.getHours()}:${two(date.getMinutes())}${date.getSeconds() ? `:${two(date.getSeconds())}` : ''}`;

export function formatWhen(instant) {
  const date = new Date(instant);
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}(${WEEKDAYS[date.getDay()]}) ${clockOf(date)}`;
}

export function formatZone(instant) {
  const minutes = offsetAt(instant) / MINUTE;
  return `UTC${minutes < 0 ? '-' : '+'}${two(Math.floor(Math.abs(minutes) / 60))}:${two(Math.abs(minutes) % 60)}`;
}

export function formatDue(instant, now = Date.now()) {
  const [date, today] = [new Date(instant), new Date(now)];
  const days = (Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) - Date.UTC(today.getFullYear(), today.getMonth(), today.getDate())) / DAY;
  const year = date.getFullYear() === today.getFullYear() ? '' : `${date.getFullYear()}/`;
  return `${DAY_NAMES[days] ?? `${year}${date.getMonth() + 1}/${date.getDate()}(${WEEKDAYS[date.getDay()]})`} ${clockOf(date)}`;
}

export function formatLength(milliseconds) {
  const minutes = Math.floor(milliseconds / MINUTE);
  if (minutes < 1) return '1分未満';
  const [days, hours, rest] = [Math.floor(minutes / 1440), Math.floor((minutes % 1440) / 60), minutes % 60];
  if (days > 0) return `${days}日${hours > 0 ? `${hours}時間` : ''}`;
  return `${hours > 0 ? `${hours}時間` : ''}${rest > 0 ? `${rest}分` : ''}`;
}

export const describeArrival = (due, now) => `予定 ${formatWhen(due)}、実際 ${formatWhen(Math.floor(now / 1000) * 1000)}（遅れ ${formatLength(now - due)}）`;
