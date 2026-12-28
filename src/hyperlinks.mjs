import { stripVTControlCharacters } from 'node:util';
import { issueInRef } from './kinds.mjs';

const OPEN = '\u001b]8;;';
const END = '\u001b\\';
const MAX_URL = 2_000;
const TRUSTED = /^https:\/\/(?:github\.com|linear\.app|[a-z0-9-]+(?:\.enterprise)?\.slack\.com)\/[A-Za-z0-9._~:/?#@!$&'()*+,;=%-]*$/;
const LINKED = /\u001b\]8;;([!-~]+)\u001b\\([^\u0000-\u001f\u007f-\u009f]*)\u001b\]8;;\u001b\\/gu;
const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/gu;
const REFERENCE = /^(pr|run|commit|branch|release):([A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+)([#@])(.+)$/;
const NO_LINK_TERMINALS = ['', 'dumb', 'linux'];
const SECRET_WORDS = new Set([
  'token', 'secret', 'password', 'passwd', 'pwd', 'passphrase', 'key', 'apikey',
  'auth', 'authorization', 'sig', 'signature', 'credential', 'credentials',
  'session', 'sessionid', 'sid', 'cookie', 'jwt', 'bearer',
]);
const SECRET_JOINED = /^(?:api|access|secret|private|signing|client|app|consumer|webhook)?key$|^(?:client|app|consumer|webhook|shared|signing)?secret$|^(?:access|id|refresh|auth|oauth|csrf|xsrf|session|bearer|api)token$|^sessionid$|^passphrase$/i;
export const SECRET_TOKEN = /(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|(?:AKIA|ASIA)[A-Z0-9]{16}|xox[abeprs]-[A-Za-z0-9-]{10,}|(?<![A-Za-z0-9_])sk-[A-Za-z0-9_-]{20,}|AIza[A-Za-z0-9_-]{30,}|lin_(?:api|oauth)_[A-Za-z0-9]{20,}|tskey-[a-z]+-[A-Za-z0-9-]{10,})/;
const B64URL_CHAR = /[A-Za-z0-9_-]/;
const B64URL = /^[A-Za-z0-9_-]+$/;

const strip = text => stripVTControlCharacters(text).replace(CONTROLS, '');

export function decodePart(text) {
  const value = String(text ?? '');
  try {
    return decodeURIComponent(value);
  } catch {
    return value.replace(/(?:%[0-9A-Fa-f]{2})+/g, match => {
      try {
        return decodeURIComponent(match);
      } catch {
        return match.replace(/%[0-9A-Fa-f]{2}/g, byte => {
          const code = Number.parseInt(byte.slice(1), 16);
          return code >= 0x20 && code <= 0x7e ? String.fromCharCode(code) : byte;
        });
      }
    });
  }
}

function hasJwt(text) {
  for (let dot = text.indexOf('.eyJ'); dot >= 0; dot = text.indexOf('.eyJ', dot + 4)) {
    let start = dot;
    while (start > 0 && B64URL_CHAR.test(text[start - 1])) start -= 1;
    const header = text.slice(start, dot);
    const headerAt = header.indexOf('eyJ');
    if (headerAt < 0 || header.length - headerAt < 13) continue;
    const secondDot = text.indexOf('.', dot + 4);
    if (secondDot < 0 || secondDot - (dot + 1) < 13) continue;
    if (!B64URL.test(text.slice(dot + 1, secondDot))) continue;
    let end = secondDot + 1;
    while (end < text.length && B64URL_CHAR.test(text[end])) end += 1;
    if (end - (secondDot + 1) >= 10) return true;
  }
  return false;
}

export const hasSecretToken = text => SECRET_TOKEN.test(text) || hasJwt(text);

export function isSecretParam(name) {
  const text = decodePart(String(name ?? '')).trim();
  if (!text) return false;
  if (SECRET_JOINED.test(text)) return true;
  const words = text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return words.some(word => SECRET_WORDS.has(word));
}

function hasSecretPairs(text) {
  if (!text || !text.includes('=')) return false;
  for (const segment of text.split('?')) {
    for (const part of segment.split(/[&;]/)) {
      const eq = part.indexOf('=');
      if (eq <= 0) continue;
      const key = part.slice(0, eq);
      const rawValue = part.slice(eq + 1);
      const value = decodePart(rawValue);
      if (isSecretParam(key) || hasSecretToken(rawValue) || hasSecretToken(value)) return true;
    }
  }
  return false;
}

export function hasSecretUrl(parsed) {
  if (!parsed) return false;
  if (parsed.username || parsed.password) return true;
  for (const [key, value] of parsed.searchParams) {
    if (isSecretParam(key) || hasSecretToken(value) || hasSecretToken(decodePart(value))) return true;
  }
  const search = parsed.search.slice(1);
  const hash = parsed.hash.slice(1);
  if (hasSecretPairs(search) || hasSecretPairs(decodePart(search)) || hasSecretPairs(hash) || hasSecretPairs(decodePart(hash))) return true;
  return hasSecretToken(parsed.href) || hasSecretToken(decodePart(parsed.href));
}

export function trustedUrl(url) {
  if (typeof url !== 'string' || url.length > MAX_URL || !URL.canParse(url)) return null;
  const parsed = new URL(url);
  if (hasSecretUrl(parsed)) return null;
  return TRUSTED.test(parsed.href) ? parsed.href : null;
}

export function hyperlink(text, url) {
  const target = trustedUrl(url);
  const label = strip(text);
  return target && label ? `${OPEN}${target}${END}${label}${OPEN}${END}` : text;
}

export const plain = text => text;

export function seal(text) {
  let result = '';
  let start = 0;
  for (const match of text.matchAll(LINKED)) {
    result += strip(text.slice(start, match.index)) + hyperlink(match[2], match[1]);
    start = match.index + match[0].length;
  }
  return result + strip(text.slice(start));
}

export function supportsLinks(stream, env = process.env) {
  if (!stream.isTTY || /^(?:0|off|no|false)$/i.test(env.HCT_HYPERLINKS ?? '')) return false;
  if (/^(?:1|on|yes|true)$/i.test(env.HCT_HYPERLINKS ?? '')) return true;
  return !NO_LINK_TERMINALS.includes(env.TERM ?? '') && env.TERM_PROGRAM !== 'Apple_Terminal';
}

const PLACES = {
  'pr#': number => /^[1-9][0-9]*$/.test(number) && `pull/${number}`,
  'run#': id => /^[1-9][0-9]*$/.test(id) && `actions/runs/${id}`,
  'commit@': sha => /^[0-9a-f]{7,40}$/i.test(sha) && `commit/${sha}`,
  'branch@': name => !/(?:^|\/)\.{1,2}(?:\/|$)/.test(name) && `tree/${name.split('/').map(encodeURIComponent).join('/')}`,
  'release@': tag => (tag.endsWith('*') ? 'releases' : `releases/tag/${encodeURIComponent(tag)}`),
};

export const issueUrl = (key, workspace) => (workspace ? `https://linear.app/${workspace}/issue/${key}` : null);

export const onlyWorkspace = (workspaces, key) => {
  const known = workspaces?.get(key.slice(0, key.lastIndexOf('-')));
  return known?.size === 1 ? [...known][0] : null;
};

export function referenceUrl(ref, workspaces) {
  const issue = issueInRef(ref);
  if (issue) return issueUrl(issue.key, issue.workspace ?? onlyWorkspace(workspaces, issue.key));
  const [, scheme, repo, mark, name] = REFERENCE.exec(ref ?? '') ?? [];
  if (!scheme || /\/\.{1,2}$/.test(repo)) return null;
  const place = PLACES[scheme + mark]?.(name);
  return place ? `https://github.com/${repo}/${place}` : null;
}

const ANY_REFERENCE = /[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+[#@][A-Za-z0-9]|#[0-9]|(?<![A-Za-z0-9])[A-Za-z][A-Za-z0-9]{1,6}-[0-9]+(?![A-Za-z0-9])|https?:\/\//;
const JOINED_BEFORE = /[A-Za-z0-9._/-]$/;
const JOINED_AFTER = /^(?:[A-Za-z0-9_/*+-]|\.[A-Za-z0-9*])/;

export function markReference(text, ref, url, mark = hyperlink) {
  const name = String(ref ?? '').replace(/^[a-z]+:/, '');
  for (const wanted of [ref, name, issueInRef(ref)?.key].filter(Boolean)) {
    for (let at = text.indexOf(wanted); at >= 0; at = text.indexOf(wanted, at + 1)) {
      const [before, after] = [text.slice(0, at), text.slice(at + wanted.length)];
      if (!JOINED_BEFORE.test(before) && !JOINED_AFTER.test(after)) return before + mark(wanted, url) + after;
    }
  }
  return ANY_REFERENCE.test(text) ? text : mark(text, url);
}
