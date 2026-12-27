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
const EVERY_EXAMPLES = '"daily"（毎日）・"weekdays"（平日）・"weekly"（毎週）・"30m"・"2h"・"2d" の形で指定する';
const NAMED_EVERY = { daily: 'daily', 毎日: 'daily', weekdays: 'weekdays', 平日: 'weekdays', weekly: 'weekly', 毎週: 'weekly' };
const WALL_KINDS = new Set(['daily', 'weekdays', 'weekly']);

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

function validTimeZone(zone) {
  if (typeof zone !== 'string' || !zone) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

function currentTimeZone() {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return validTimeZone(zone) ? zone : null;
  } catch {
    return null;
  }
}

function zonedParts(instant, zone) {
  if (!zone) {
    const date = new Date(instant);
    return {
      year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate(),
      hour: date.getHours(), minute: date.getMinutes(), second: date.getSeconds(), weekday: date.getDay(),
    };
  }
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(instant)).map(({ type, value }) => [type, value]));
  const [year, month, day, hour, minute, second] = [
    Number(parts.year), Number(parts.month), Number(parts.day),
    Number(parts.hour) % 24, Number(parts.minute), Number(parts.second),
  ];
  return { year, month, day, hour, minute, second, weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay() };
}

function zoneOffsetAt(instant, zone) {
  if (!zone) return offsetAt(instant);
  const { year, month, day, hour, minute, second } = zonedParts(instant, zone);
  return Date.UTC(year, month - 1, day, hour, minute, second) - Math.floor(instant / 1000) * 1000;
}

function resolveZoned([year, month, day, hour, minute, second = 0], zone) {
  const wall = Date.UTC(year, month - 1, day, hour, minute, second);
  const offsets = new Set([wall - DAY, wall, wall + DAY].map(instant => zoneOffsetAt(instant, zone)));
  const found = [...offsets].map(offset => wall - offset).filter(instant => wall - instant === zoneOffsetAt(instant, zone)).sort((a, b) => a - b);
  if (found.length > 0) return found[0];
  const before = zoneOffsetAt(wall - DAY, zone);
  const after = zoneOffsetAt(wall + DAY, zone);
  let low = wall - after;
  let high = wall - before;
  while (high - low > 1000) {
    const mid = low + Math.floor((high - low) / 2000) * 1000;
    if (zoneOffsetAt(mid, zone) === before) low = mid;
    else high = mid;
  }
  return zoneOffsetAt(low, zone) === before ? high : low;
}

export function parseEvery(value) {
  const text = String(value ?? '').normalize('NFKC').trim();
  const named = NAMED_EVERY[text.toLowerCase()] ?? NAMED_EVERY[text];
  if (named) return { kind: named };
  const relative = RELATIVE.exec(text);
  if (relative) {
    const unit = relative[2].toLowerCase();
    const length = Number(relative[1]) * UNITS[unit];
    if (length === 0) throw usageError(`1 分以上の周期を指定する: ${text}`);
    if (length > MAX_RELATIVE) throw usageError(`90 日以内の周期を指定する: ${text}`);
    return { kind: 'interval', every: `${Number(relative[1])}${unit}`, ms: length };
  }
  throw usageError(`周期を読み取れない: ${text}\n${EVERY_EXAMPLES}`);
}

export function isSchedule(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (value.kind === 'interval') {
    return typeof value.every === 'string' && Number.isSafeInteger(value.ms) && value.ms >= MINUTE && value.ms <= MAX_RELATIVE;
  }
  if (!WALL_KINDS.has(value.kind)) return false;
  const second = value.second ?? 0;
  if (!Number.isInteger(value.hour) || value.hour < 0 || value.hour > 23) return false;
  if (!Number.isInteger(value.minute) || value.minute < 0 || value.minute > 59) return false;
  if (!Number.isInteger(second) || second < 0 || second > 59) return false;
  if (value.kind === 'weekly' && (!Number.isInteger(value.weekday) || value.weekday < 0 || value.weekday > 6)) return false;
  if (value.offset_ms !== undefined && value.offset_ms !== null) return Number.isFinite(value.offset_ms);
  return value.tz === undefined || value.tz === null || validTimeZone(value.tz);
}

export function nextOccurrence(schedule, afterMs, prevDue = null) {
  const floor = Number.isFinite(prevDue) ? Math.max(afterMs, prevDue) : afterMs;
  if (schedule.kind === 'interval') {
    if (Number.isFinite(prevDue)) {
      return prevDue + (Math.floor((floor - prevDue) / schedule.ms) + 1) * schedule.ms;
    }
    return Math.ceil((afterMs + schedule.ms) / MINUTE) * MINUTE;
  }
  const hasOffset = Number.isFinite(schedule.offset_ms);
  const zone = hasOffset ? null : (schedule.tz && validTimeZone(schedule.tz) ? schedule.tz : null);
  const start = hasOffset
    ? (() => {
        const shifted = new Date(floor + schedule.offset_ms);
        return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate() };
      })()
    : zonedParts(floor, zone);
  for (let delta = 0; delta <= 8; delta += 1) {
    const day = new Date(Date.UTC(start.year, start.month - 1, start.day + delta));
    const weekday = day.getUTCDay();
    if (schedule.kind === 'weekdays' && (weekday === 0 || weekday === 6)) continue;
    if (schedule.kind === 'weekly' && weekday !== schedule.weekday) continue;
    const fields = [day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), schedule.hour, schedule.minute, schedule.second ?? 0];
    const instant = hasOffset ? Date.UTC(fields[0], fields[1] - 1, fields[2], fields[3], fields[4], fields[5]) - schedule.offset_ms : resolveZoned(fields, zone);
    if (instant > floor) return instant;
  }
  throw usageError('次回の予定時刻を計算できない');
}

export function parseSchedule(whenText, everyText, now = Date.now()) {
  const every = parseEvery(everyText);
  if (every.kind === 'interval') return { due: parseWhen(whenText, now), schedule: every };
  const text = whenText.normalize('NFKC').trim();
  const clock = CLOCK.exec(text);
  const dated = DATED.exec(text);
  const hasOffset = Boolean(dated?.[9]);
  if (clock && !clock[1]) {
    const [hour, minute] = [Number(clock[2]), Number(clock[3])];
    if (!isReal([2000, 1, 1, hour, minute])) throw usageError(`存在しない日時: ${text}`);
    const tz = currentTimeZone();
    const base = { hour, minute, second: 0, ...(tz ? { tz } : {}) };
    if (every.kind === 'weekly') {
      const due = nextOccurrence({ kind: 'daily', ...base }, now);
      return { due, schedule: { kind: 'weekly', ...base, weekday: zonedParts(due, tz).weekday } };
    }
    const schedule = { kind: every.kind, ...base };
    return { due: nextOccurrence(schedule, now), schedule };
  }
  const due = parseWhen(whenText, now);
  if (hasOffset) {
    const offset = parseOffset(dated[9]);
    const shifted = new Date(due + offset);
    const weekday = shifted.getUTCDay();
    if (every.kind === 'weekdays' && (weekday === 0 || weekday === 6)) {
      throw usageError(`平日の予定に土日の開始時刻は指定できない: ${formatWhen(due)}`);
    }
    return {
      due,
      schedule: {
        kind: every.kind,
        hour: shifted.getUTCHours(),
        minute: shifted.getUTCMinutes(),
        second: shifted.getUTCSeconds(),
        ...(every.kind === 'weekly' ? { weekday } : {}),
        offset_ms: offset,
      },
    };
  }
  const tz = currentTimeZone();
  const parts = zonedParts(due, tz);
  if (every.kind === 'weekdays' && (parts.weekday === 0 || parts.weekday === 6)) {
    throw usageError(`平日の予定に土日の開始時刻は指定できない: ${formatWhen(due)}`);
  }
  return {
    due,
    schedule: {
      kind: every.kind,
      hour: parts.hour,
      minute: parts.minute,
      second: parts.second,
      ...(every.kind === 'weekly' ? { weekday: parts.weekday } : {}),
      ...(tz ? { tz } : {}),
    },
  };
}

function formatOffset(ms) {
  const minutes = Math.round(ms / MINUTE);
  return `UTC${minutes < 0 ? '-' : '+'}${two(Math.floor(Math.abs(minutes) / 60))}:${two(Math.abs(minutes) % 60)}`;
}

export function describeSchedule(schedule, now = Date.now()) {
  if (!isSchedule(schedule)) return '';
  if (schedule.kind === 'interval') return `${formatLength(schedule.ms)}ごと`;
  const clock = `${schedule.hour}:${two(schedule.minute)}${schedule.second ? `:${two(schedule.second)}` : ''}`;
  let zone = '';
  if (Number.isFinite(schedule.offset_ms)) {
    if (schedule.offset_ms !== offsetAt(now)) zone = ` ${formatOffset(schedule.offset_ms)}`;
  } else if (schedule.tz && validTimeZone(schedule.tz)) {
    const local = currentTimeZone();
    if (local ? schedule.tz !== local : zoneOffsetAt(now, schedule.tz) !== offsetAt(now)) zone = ` ${schedule.tz}`;
  }
  const head = schedule.kind === 'daily' ? '毎日' : schedule.kind === 'weekdays' ? '平日' : `毎週${WEEKDAYS[schedule.weekday]}`;
  return `${head} ${clock}${zone}`;
}
