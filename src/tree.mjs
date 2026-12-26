import { usageError, notFound, HctError } from './errors.mjs';
import { clean } from './text.mjs';

const SLUG = /^[a-z0-9][a-z0-9._-]{0,47}$/;
export const NO_PARENT = '-';
const TERMINAL_ID = /^t[0-9]+[a-z]*$/;

export const slugOf = terminal => terminal.labels?.['tree.slug'] || null;

export const isSlug = text => SLUG.test(text);

export function assertSlug(slug) {
  if (!SLUG.test(slug)) throw usageError(`slug は英小文字・数字・ . _ - で 48 文字以内にする: ${clean(slug)}`);
  if (TERMINAL_ID.test(slug)) throw usageError(`ターミナル ID と同じ形の slug は使えない: ${slug}`);
  return slug;
}

export function findTerminal(terminals, target) {
  const byAddress = terminals.find(terminal => terminal.address === target);
  if (byAddress) return byAddress;
  const named = terminals.filter(terminal => terminal.name === target);
  if (named.length === 1) return named[0];
  if (named.length > 1) throw usageError(`同じ名前のターミナルが複数ある。ID で指定する: ${clean(target)}`);
  throw notFound(`動作中のターミナルが見つからない: ${clean(target)}`);
}

export function findSession(terminals, target) {
  const byAddress = terminals.find(terminal => terminal.address === target);
  if (byAddress) return byAddress;
  const named = terminals.filter(terminal => slugOf(terminal) === target);
  if (named.length > 1) throw usageError(`同じ slug のターミナルが複数ある。ID で指定する: ${clean(target)}`);
  return named[0] ?? findTerminal(terminals, target);
}

export function parentResolver(terminals) {
  const byAddress = new Map(terminals.map(terminal => [terminal.address, terminal]));
  const bySlug = new Map();
  for (const terminal of terminals) {
    const slug = slugOf(terminal);
    if (slug && !bySlug.has(slug)) bySlug.set(slug, terminal);
  }
  return terminal => {
    const label = terminal.labels?.['tree.parent'];
    if (label === NO_PARENT) return null;
    return (label ? bySlug.get(label) : byAddress.get(terminal.parent)) ?? null;
  };
}

export function ancestors(terminal, parentOf) {
  const seen = new Set([terminal.address]);
  const chain = [];
  for (let current = parentOf(terminal); current; current = parentOf(current)) {
    if (seen.has(current.address)) return { chain, cyclic: true };
    seen.add(current.address);
    chain.push(current);
  }
  return { chain, cyclic: false };
}

export function roleFor(slug, parent) {
  if (slug === 'coord') return 'coordinator';
  return !parent || parent === 'coord' ? 'lead' : 'worker';
}

export function checkPlacement(terminals, address, slug) {
  const holder = terminals.find(terminal => terminal.address !== address && slugOf(terminal) === slug);
  if (holder) throw new HctError(`slug ${slug} は ${holder.address} が使用中`);
  const target = terminals.find(terminal => terminal.address === address);
  if (!target) throw notFound(`動作中のターミナルが見つからない: ${address}`);
  if (ancestors(target, parentResolver(terminals)).cyclic) throw new HctError('親子関係が循環する');
}

export function planAdoption(terminals, target, { slug, parent, subject }) {
  assertSlug(slug);
  const terminal = findTerminal(terminals, target);
  const before = slugOf(terminal);
  if (before && before !== slug) {
    const child = terminals.find(other => other.labels?.['tree.parent'] === before);
    if (child) throw new HctError(`${slugOf(child) ?? child.address} が ${before} を親にしているため、名前を変えられない`);
  }
  if (parent) {
    if (parent === slug) throw new HctError('自分自身を親にできない');
    if (!terminals.some(other => slugOf(other) === parent)) throw notFound(`親が見つからない: ${clean(parent)}`);
  }
  const current = terminal.labels?.['tree.parent'] ?? '';
  const effective = parent === '' && terminal.parent ? NO_PARENT : parent ?? current;
  const above = effective || slugOf(parentResolver(terminals)({ ...terminal, labels: {} }) ?? {});
  const labels = {
    'tree.slug': slug,
    'tree.parent': effective,
    'tree.role': roleFor(slug, above === NO_PARENT ? null : above),
  };
  if (subject !== undefined) {
    labels['wait.subject'] = clean(subject);
  } else if (!terminal.labels?.['wait.subject']) {
    labels['wait.subject'] = `work:${slug}`;
  }
  const after = terminals.map(other => (other === terminal ? { ...other, labels: { ...other.labels, ...labels } } : other));
  checkPlacement(after, terminal.address, slug);
  const previous = Object.fromEntries(Object.keys(labels).map(key => [key, terminal.labels?.[key] ?? '']));
  return { terminal, labels, previous };
}
