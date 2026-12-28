import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { processStart, sessionOf } from './agents.mjs';
import { HctError } from './errors.mjs';
import { encodeUrlList, readLinks, sanitizeLinkLabel } from './links.mjs';
import { isLocked, withLock } from './lock.mjs';
import { sliceRoot, nodeSlice } from './slices.mjs';
import { clean, plainJson } from './text.mjs';
import { isSlug, slugOf } from './tree.mjs';
import { changeFile } from './waits.mjs';

const VERSION = 1;
const MAX_TEXT_BYTES = 1024 * 1024;
const MAX_LINKS = 40;
const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_APPEND, O_NOFOLLOW, O_NONBLOCK } = fs.constants;

export const stateDirectory = (env = process.env) => path.dirname(changeFile(env));
export const nodesDirectory = () => path.join(stateDirectory(), 'nodes');
export const nodeDirectory = slug => path.join(nodesDirectory(), slug);
export const sliceOf = slug => nodeSlice(stateDirectory(), slug);
export const rootSlice = () => `${sliceRoot(stateDirectory())}.slice`;
export const UNWRITTEN = new Date(1_000);
export const newId = () => randomBytes(8).toString('hex');

export function sharedDirectory(slug) {
  return path.join(nodeDirectory(slug), 'shared');
}
export const sharedFile = (slug, name) => path.join(sharedDirectory(slug), name);
const controlFile = (slug, name) => path.join(nodeDirectory(slug), 'control', name);

function realPlace(place) {
  const rest = [];
  for (let current = path.resolve(place); ; current = path.dirname(current)) {
    try {
      return path.join(fs.realpathSync(current), ...rest);
    } catch (error) {
      if (current === path.dirname(current)) throw error;
      rest.unshift(path.basename(current));
    }
  }
}

export function contains(outer, inner) {
  const [folder, place] = [realPlace(outer), realPlace(inner)];
  return place === folder || place.startsWith(folder.endsWith('/') ? folder : `${folder}/`);
}

export function passesThrough(outer, place) {
  const folder = realPlace(outer);
  const rest = place.split('/');
  let current = '/';
  for (let links = 0; rest.length > 0;) {
    const name = rest.shift();
    if (name === '' || name === '.') continue;
    current = name === '..' ? path.dirname(current) : path.join(current, name);
    if (contains(folder, path.dirname(current))) return true;
    if (!fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) continue;
    links += 1;
    if (links > MAX_LINKS) return true;
    const target = fs.readlinkSync(current);
    rest.unshift(...target.split('/'));
    current = path.isAbsolute(target) ? '/' : path.dirname(current);
  }
  return false;
}

export function requireOutsideState(folder) {
  const state = stateDirectory();
  if (contains(folder, state) || contains(state, folder)) {
    throw new HctError(`${clean(folder)} では起動しない。hct の記録（${state}）を含むため、エージェントが起動指定を書き換えられる。作業用のフォルダーを --cwd で指定する`);
  }
}

const unsafe = place => new HctError(`${place} の所有者・権限・種類が正しくないため使わない。原因を確認し、フォルダーは 700、ファイルは 600 に直す`);

function requirePrivate(place, kind) {
  let found = fs.lstatSync(place, { throwIfNoEntry: false });
  while (found?.nlink === 0) found = fs.lstatSync(place, { throwIfNoEntry: false });
  if (!found) return false;
  const isKind = kind === 'directory' ? found.isDirectory() : found.isFile() && found.nlink === 1;
  if (!isKind || found.uid !== process.getuid() || (found.mode & 0o077) !== 0) throw unsafe(place);
  return true;
}

function requireControl(slug) {
  return [nodesDirectory(), nodeDirectory(slug), path.join(nodeDirectory(slug), 'control')].every(place => requirePrivate(place, 'directory'));
}

function openControl(slug, name) {
  if (!requireControl(slug)) return null;
  const file = controlFile(slug, name);
  if (!requirePrivate(file, 'file')) return null;
  let descriptor;
  try {
    descriptor = fs.openSync(file, O_RDONLY | O_NOFOLLOW);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    return { text: fs.readFileSync(descriptor, 'utf8'), at: fs.fstatSync(descriptor).mtimeMs };
  } finally {
    fs.closeSync(descriptor);
  }
}

const readControl = (slug, name) => openControl(slug, name)?.text ?? null;

function replace(file, content, time) {
  const temporary = `${file}.${newId()}.tmp`;
  try {
    const descriptor = fs.openSync(temporary, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
    try {
      fs.writeFileSync(descriptor, content);
      if (time) fs.futimesSync(descriptor, time, time);
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export function createNode(slug) {
  fs.mkdirSync(stateDirectory(), { recursive: true, mode: 0o700 });
  for (const place of [nodesDirectory(), nodeDirectory(slug), path.join(nodeDirectory(slug), 'control'), sharedDirectory(slug)]) {
    try {
      fs.mkdirSync(place, { mode: 0o700 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    requirePrivate(place, 'directory');
  }
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isPlace = value => value === null || (isObject(value) && typeof value.core === 'string' && typeof value.address === 'string' && Number.isFinite(value.created_ms));

function parseRecord(text, slug) {
  let found;
  try { found = JSON.parse(text); } catch { found = null; }
  const valid = isObject(found) && found.version === VERSION && found.slug === slug && ['seat', 'adopted'].includes(found.kind)
    && typeof found.cwd === 'string' && path.isAbsolute(found.cwd) && isObject(found.labels) && isObject(found.sessions)
    && (found.origins === undefined || (Array.isArray(found.origins) && found.origins.every(place => typeof place === 'string')))
    && (found.link_urls === undefined || (Array.isArray(found.link_urls) && found.link_urls.every(value => typeof value === 'string')))
    && (found.auto_close === undefined || typeof found.auto_close === 'boolean')
    && (found.released_at === undefined || typeof found.released_at === 'string')
    && isPlace(found.terminal) && Array.isArray(found.previous) && found.previous.every(place => place !== null && isPlace(place));
  if (!valid) throw new HctError(`${controlFile(slug, 'node.json')} の内容を読み取れない`);
  return found;
}

export function readRecord(slug) {
  const text = readControl(slug, 'node.json');
  return text === null ? null : parseRecord(text, slug);
}

export function newRecord(slug, details) {
  return { version: VERSION, slug, kind: 'seat', phase: 'starting', terminal: null, previous: [], sessions: {}, labels: {}, model: null, created_at: new Date().toISOString(), ...details };
}

export function writeRecord(record) {
  createNode(record.slug);
  replace(controlFile(record.slug, 'node.json'), `${JSON.stringify(record, null, 2)}\n`);
  return record;
}

export const isBusy = slug => isLocked(`node-${slug}`);

export const withNode = (slug, action, options) => withLock(`node-${slug}`, action, { busy: `${slug} はほかの hct が操作中。終わってからやり直す`, limit: 0, ...options });

export function listRecords() {
  const place = nodesDirectory();
  if (!requirePrivate(place, 'directory')) return [];
  return fs.readdirSync(place).filter(isSlug).sort().flatMap(slug => {
    try {
      const record = readRecord(slug);
      return record ? [{ slug, record }] : [];
    } catch (error) {
      return [{ slug, record: null, error: clean(error.message) }];
    }
  });
}

export function archiveNode(slug) {
  const place = path.join(stateDirectory(), 'closed');
  fs.mkdirSync(place, { recursive: true, mode: 0o700 });
  requirePrivate(place, 'directory');
  const kept = path.join(place, `${slug}-${Date.now()}`);
  fs.renameSync(nodeDirectory(slug), kept);
  return kept;
}

export function recoverNode(slug) {
  const place = path.join(stateDirectory(), 'closed');
  if (readRecord(slug) || !requirePrivate(place, 'directory')) return;
  const [last] = fs.readdirSync(place)
    .filter(name => name.startsWith(`${slug}-`) && /^\d+$/.test(name.slice(slug.length + 1)) && fs.existsSync(path.join(place, name, 'control', 'node.json')))
    .sort((one, other) => Number(other.slice(slug.length + 1)) - Number(one.slice(slug.length + 1)));
  if (!last) return;
  fs.mkdirSync(nodesDirectory(), { recursive: true, mode: 0o700 });
  if (fs.existsSync(nodeDirectory(slug))) archiveNode(slug);
  fs.renameSync(path.join(place, last), nodeDirectory(slug));
}

export function writeRequest(slug, request) {
  requireControl(slug);
  replace(controlFile(slug, 'next.json'), `${JSON.stringify({ version: VERSION, ...request })}\n`);
}

export const hasRequest = slug => fs.existsSync(controlFile(slug, 'next.json'));

export function dropRequest(slug) {
  fs.rmSync(controlFile(slug, 'next.json'), { force: true });
}

export function takeRequest(slug) {
  const text = readControl(slug, 'next.json');
  if (text === null) throw new HctError('起動の指示がない');
  const request = JSON.parse(text);
  if (!isObject(request) || request.version !== VERSION) throw new HctError('起動指定の版が違う。席を作り直す');
  fs.renameSync(controlFile(slug, 'next.json'), controlFile(slug, 'current.json'));
  return request;
}

export function appendHistory(slug, entry) {
  requireControl(slug);
  const file = controlFile(slug, 'history.jsonl');
  requirePrivate(file, 'file');
  const descriptor = fs.openSync(file, O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW, 0o600);
  try {
    fs.writeFileSync(descriptor, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
  } finally {
    fs.closeSync(descriptor);
  }
}

export function writeSupervisorConfig({ slug, launch }, file) {
  replace(controlFile(slug, 'supervisor.json'), JSON.stringify({ launch, file: file ? path.resolve(file) : null }));
}

export function readSupervisorConfig({ slug, launch }) {
  let saved;
  try { saved = JSON.parse(readControl(slug, 'supervisor.json')); } catch { saved = null; }
  if (!launch || saved?.launch !== launch || (saved.file !== null && (typeof saved.file !== 'string' || !path.isAbsolute(saved.file)))) {
    throw new HctError('監督プロセスの設定を確認できないため差し替えない');
  }
  return saved.file;
}

export function readSeat(slug) {
  const state = openControl(slug, 'seat');
  if (state === null) return null;
  const { text, at } = state;
  const found = Object.fromEntries(text.split('\n').filter(line => line.includes('=')).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  const number = name => (/^-?[0-9]+$/.test(found[name] ?? '') ? Number(found[name]) : null);
  const pid = number('pid');
  if (!pid) return null;
  return {
    pid,
    alive: processStart(pid) === found.start,
    phase: found.phase,
    checksPolicy: found.policy === '1' || found.agy === '1',
    request: found.request || null,
    agent: number('agent') || null,
    exit: number('exit'),
    signal: number('signal'),
    failed: found.failed === '1',
    at,
  };
}

export function conversationOf(record) {
  const seat = readSeat(record.slug);
  const isRunning = seat?.agent && seat.phase === 'running' && seat.request === record.request;
  const session = isRunning ? sessionOf(record.agent, [seat.agent]) : null;
  return session ? { agent: record.agent, session } : null;
}

function openShared(slug, name, flags) {
  requirePrivate(nodeDirectory(slug), 'directory');
  requirePrivate(sharedDirectory(slug), 'directory');
  const descriptor = fs.openSync(sharedFile(slug, name), flags | O_NOFOLLOW | O_NONBLOCK, 0o600);
  const found = fs.fstatSync(descriptor);
  if (found.isFile() && found.nlink === 1 && found.uid === process.getuid()) return descriptor;
  fs.closeSync(descriptor);
  throw unsafe(sharedFile(slug, name));
}

export function readSharedFile(slug, name, { maxBytes = MAX_TEXT_BYTES } = {}) {
  let descriptor;
  try {
    descriptor = openShared(slug, name, O_RDONLY);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error.code === 'ELOOP') throw unsafe(sharedFile(slug, name));
    throw error;
  }
  try {
    const stat = fs.fstatSync(descriptor);
    if (stat.size > maxBytes) {
      throw new HctError(`${sharedFile(slug, name)} が大きすぎる（上限 ${maxBytes === MAX_TEXT_BYTES ? '1 MiB' : `${maxBytes} バイト`}）`);
    }
    const text = fs.readFileSync(descriptor, 'utf8');
    return { text, mtimeMs: stat.mtimeMs, size: stat.size, id: `${stat.mtimeMs}-${digest(text)}` };
  } finally {
    fs.closeSync(descriptor);
  }
}

export function readShared(slug, name, options) {
  return readSharedFile(slug, name, options)?.text ?? null;
}

export const writeShared = (slug, name, content, { time } = {}) => {
  createNode(slug);
  replace(sharedFile(slug, name), content, time);
};

export function appendShared(slug, name, content, { keepTime = false } = {}) {
  const descriptor = openShared(slug, name, O_WRONLY | O_CREAT | O_APPEND);
  try {
    const { atime, mtime } = fs.fstatSync(descriptor);
    fs.writeFileSync(descriptor, content);
    if (keepTime) fs.futimesSync(descriptor, atime, mtime);
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

export const fitsShared = (...texts) => texts.reduce((sum, text) => sum + Buffer.byteLength(text), 0) <= MAX_TEXT_BYTES;

export function requireShared(slug, name) {
  if (readShared(slug, name) !== null) fs.closeSync(openShared(slug, name, O_WRONLY | O_APPEND));
}

export function setAside(slug, name, other) {
  createNode(slug);
  fs.renameSync(sharedFile(slug, name), sharedFile(slug, other));
  return sharedFile(slug, other);
}

export function readText(file, name) {
  const found = fs.statSync(file, { throwIfNoEntry: false });
  if (!found?.isFile()) throw new HctError(`${name}のファイルがない: ${clean(file)}`, 2);
  if (found.size > MAX_TEXT_BYTES) throw new HctError(`${name}は 1 MiB 以内にする: ${clean(file)}`, 2);
  const text = fs.readFileSync(file, 'utf8');
  if (!text.trim()) throw new HctError(`${name}が空: ${clean(file)}`, 2);
  return text;
}

const digest = text => createHash('sha256').update(text).digest('hex');

export function unreadResult(slug, record) {
  const found = readSharedFile(slug, 'result.md');
  if (found === null) return null;
  return record?.read === found.id ? null : { id: found.id, text: found.text };
}

export function currentResultId(slug) {
  try {
    return readSharedFile(slug, 'result.md')?.id ?? null;
  } catch {
    return null;
  }
}

export function resultState(slug, record) {
  try {
    return { id: unreadResult(slug, record)?.id ?? null, problem: null };
  } catch (error) {
    let changed = 0;
    try { changed = fs.lstatSync(sharedFile(slug, 'result.md')).mtimeMs; } catch { changed = 0; }
    return { id: `unusable-${changed}`, problem: clean(error.message) };
  }
}

export function reportOf(slug, record = null) {
  try {
    const found = readSharedFile(slug, 'result.md');
    if (!found) return null;
    const time = found.mtimeMs;
    let mark = null;
    try { mark = JSON.parse(readShared(slug, 'reported.json')); } catch { mark = null; }
    if (isObject(mark) && mark.id === found.id && isObject(mark.session)) {
      return { id: found.id, time, session: mark.session };
    }
    const fileReport = record?.fileReport;
    if (isObject(fileReport) && fileReport.resultId === found.id && isObject(fileReport.session)
      && fileReport.status === 'done' && fileReport.done === 'done'
      && (record?.generation === undefined || fileReport.generation === record.generation)) {
      return { id: found.id, time, session: fileReport.session };
    }
    return { id: found.id, time, session: null };
  } catch {
    return null;
  }
}

export const endingsFile = () => path.join(stateDirectory(), 'ended.jsonl');

export function recordEnding(entry) {
  const file = endingsFile();
  fs.mkdirSync(stateDirectory(), { recursive: true, mode: 0o700 });
  requirePrivate(file, 'file');
  const descriptor = fs.openSync(file, O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW, 0o600);
  try {
    fs.writeFileSync(descriptor, `${plainJson({ at: new Date().toISOString(), ...entry })}\n`);
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
  return file;
}

export const samePlace = (a, b) => Boolean(a && b) && a.core === b.core && a.address === b.address && a.created_ms === b.created_ms;

export const placeOf = (core, terminal) => ({ core, address: terminal.address, created_ms: terminal.created_ms });

export const ownerOf = record => record.terminal?.core ?? record.core ?? null;

export function successorOf(slug) {
  let record;
  try { record = readRecord(slug); } catch { return null; }
  return record?.kind === 'seat' && record.phase !== 'closed' && record.terminal ? { current: record.terminal, previous: record.previous } : null;
}

export function hadPlace(record, { core, terminal, created_ms: created } = {}) {
  return [record.terminal, ...record.previous].some(place => place && place.core === core && place.address === terminal && place.created_ms === created);
}

export function earlierPlaces(slug, place) {
  const found = slug && isSlug(slug) ? successorOf(slug) : null;
  return found && samePlace(found.current, place) ? found.previous : [];
}

const KEPT_LABEL = /^(?:tree\.(?:slug|parent|role|title)|wait\.subject|link\.(?:pr|issue|project|url))$/;
export function keptLabels(labels) {
  const kept = {};
  for (const [name, value] of Object.entries(labels ?? {})) {
    if (!KEPT_LABEL.test(name) || !value) continue;
    if (name.startsWith('link.')) {
      const safe = sanitizeLinkLabel(name.slice(5), value);
      if (safe) kept[name] = safe;
    } else {
      kept[name] = value;
    }
  }
  return kept;
}

export function storedLinkUrls(labels) {
  const urls = readLinks({ labels: labels ?? {} }, 'url').map(link => link.url);
  return urls.length > 0 ? urls : undefined;
}

export function recordLabels(record) {
  const labels = keptLabels(record?.labels);
  if (!Object.hasOwn(record?.labels ?? {}, 'link.url') && Array.isArray(record?.link_urls) && record.link_urls.length > 0) {
    const safe = encodeUrlList(record.link_urls);
    if (safe) labels['link.url'] = safe;
  }
  return labels;
}

export const isLive = (record, core, terminals) => terminals.some(terminal => terminal.state === 'live'
  && (samePlace(record.terminal, placeOf(core, terminal)) || slugOf(terminal) === record.slug));
