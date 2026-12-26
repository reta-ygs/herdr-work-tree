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

const strip = text => stripVTControlCharacters(text).replace(CONTROLS, '');

export function trustedUrl(url) {
  if (typeof url !== 'string' || url.length > MAX_URL || !URL.canParse(url)) return null;
  const { href } = new URL(url);
  return TRUSTED.test(href) ? href : null;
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
