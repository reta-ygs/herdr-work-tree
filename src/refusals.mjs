import fs from 'node:fs';
import path from 'node:path';
import { HctError } from './errors.mjs';
import { stateDirectory } from './nodes.mjs';

const { O_RDONLY, O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
const valid = reasons => Array.isArray(reasons) && reasons.length > 0 && new Set(reasons).size === reasons.length
  && reasons.every(reason => reason === 'available' || reason === 'slice');

function withFile(flags, action) {
  const file = path.join(stateDirectory(), 'memory-refusals.jsonl');
  const fd = fs.openSync(file, flags | O_NOFOLLOW | O_NONBLOCK, 0o600);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || (stat.mode & 0o077)) throw new HctError('記録の種類か権限が正しくない');
    return action(fd, stat.size);
  } finally {
    fs.closeSync(fd);
  }
}

export function recordRefusal(reasons, now = new Date()) {
  if (!valid(reasons)) throw new HctError('記録する理由が正しくない');
  fs.mkdirSync(stateDirectory(), { recursive: true, mode: 0o700 });
  withFile(O_WRONLY | O_CREAT | O_APPEND, (fd, size) => {
    try {
      fs.writeFileSync(fd, `${JSON.stringify({ at: now.toISOString(), reasons })}\n`);
    } catch (error) {
      fs.ftruncateSync(fd, size);
      throw error;
    }
  });
}

function monday(date, ago = 0) {
  const day = new Date(date);
  day.setDate(day.getDate() - (day.getDay() + 6) % 7 - ago * 7);
  return day.toLocaleDateString('sv-SE');
}

export function weeklyRefusals(weeks, now = new Date()) {
  try {
    const text = withFile(O_RDONLY, fd => fs.readFileSync(fd, 'utf8'));
    if (!text) return null;
    if (!text.endsWith('\n')) throw new HctError('記録が途中で切れている');
    const rows = new Map();
    for (let index = weeks - 1; index >= 0; index -= 1) {
      const start = monday(now, index);
      rows.set(start, { start, total: 0, available: 0, slice: 0 });
    }
    for (const line of text.slice(0, -1).split('\n')) {
      const { at, reasons } = JSON.parse(line);
      const date = new Date(at);
      if (date.toISOString() !== at || !valid(reasons)) throw new HctError('記録の形式が正しくない');
      const row = rows.get(monday(date));
      if (!row) continue;
      row.total += 1;
      for (const reason of reasons) row[reason] += 1;
    }
    return [...rows.values()];
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new HctError('メモリ不足による起動拒否の記録を読み取れない');
  }
}
