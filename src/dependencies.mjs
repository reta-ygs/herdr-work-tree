import { clean } from './text.mjs';
import { issueUrl } from './hyperlinks.mjs';
import { issueInRef } from './kinds.mjs';
import { matchesKind, readLink, sameLink } from './links.mjs';

const UNSETTLED = ['unchecked', 'pending', 'unknown'];

const isActive = wait => ['waiting', 'triggered'].includes(wait.state);
const isBlocked = wait => wait.state === 'waiting' && wait.recurring !== true;
const isDirect = link => link.source !== 'inherited' && !link.candidate;

export const slugInRef = ref => /^work:(.+)$/.exec(ref)?.[1] ?? null;

function linkInRef(ref) {
  const issue = issueInRef(ref);
  const kind = issue ? 'issue' : 'pr';
  const link = readLink(kind, issue ? issueUrl(issue.key, issue.workspace) ?? issue.key : ref);
  return link && { kind, link };
}

const holdsLink = (node, { kind, link }) => node.links[kind].some(other => isDirect(other) && sameLink(kind, other, link))
  || node.links.url.some(other => isDirect(other) && matchesKind(kind, other, link));

const isConfirmed = (node, { kind, link }) => kind !== 'pr'
  || !node.unconfirmed
  || node.manual.pr.some(other => sameLink('pr', other, link))
  || node.manual.url.some(other => matchesKind('pr', other, link));

export function responsibleFor(ref, nodes) {
  const slug = slugInRef(ref);
  if (slug) {
    const named = nodes.filter(node => node.slug === slug);
    return { via: 'slug', nodes: named, linked: named, unverified: false };
  }
  const wanted = linkInRef(ref);
  if (!wanted) return { via: null, nodes: [], linked: [], unverified: false };
  const linked = nodes.filter(node => holdsLink(node, wanted));
  return {
    via: wanted.kind,
    nodes: linked.filter(node => isConfirmed(node, wanted)),
    linked,
    unverified: nodes.some(node => node.manual[wanted.kind].length === 0 && (UNSETTLED.includes(node.lookup.status) || node.unconfirmed)),
  };
}

function resourcesOf(condition) {
  const resources = [];
  const walk = (current, alternatives) => {
    if (!current || typeof current !== 'object') return;
    const children = [current.any, current.all].find(Array.isArray);
    if (children) {
      const shared = children === current.any ? new Map() : null;
      children.forEach(child => walk(child, shared));
      return;
    }
    const [event, ref, actor] = [current.event, current.ref, current.actor].map(clean);
    const key = JSON.stringify([ref, actor]);
    let resource = alternatives?.get(key);
    if (!resource) {
      resource = { ref, actor, events: [] };
      resources.push(resource);
      alternatives?.set(key, resource);
    }
    if (!resource.events.includes(event)) resource.events.push(event);
  };
  walk(condition, null);
  return resources;
}

function sameRef(a, b) {
  if (a.endsWith('*')) return b.startsWith(a.slice(0, -1)) || (b.endsWith('*') && a.startsWith(b.slice(0, -1)));
  return b.endsWith('*') ? a.startsWith(b.slice(0, -1)) : a === b;
}

const produces = (record, { ref, events }) => Array.isArray(record.produces) && record.produces.some(entry => (
  entry && typeof entry === 'object' && events.includes(clean(entry.event)) && (!ref || sameRef(ref, clean(entry.ref)))));

const sessionParty = node => ({ type: 'session', key: `s:${node.address}`, name: node.name, node, owner: null });

function waitingParty(wait) {
  if (wait.node) return sessionParty(wait.node);
  return {
    type: 'wait', key: `w:${JSON.stringify([wait.owner, wait.target || null, wait.target ? null : wait.id])}`, name: wait.name, node: null, owner: wait.owner, waitId: wait.id,
  };
}

function externalParty({ ref, actor, events }, wait, { unverified, self }) {
  const scope = wait.owner && slugInRef(ref) ? wait.owner : '';
  const link = linkInRef(ref);
  const isQuestion = /^(?:review|question):/.test(ref);
  const name = ref || events.join();
  const resource = link?.kind === 'pr' ? link.link.ref.toLowerCase() : ref && !isQuestion ? ref : `${name}:${wait.id}`;
  return { type: 'external', key: `x:${JSON.stringify([scope, resource, actor])}`, node: null, owner: scope || null, ref, actor, unverified, self, wait };
}

function reachFrom(edges) {
  const next = new Map();
  for (const { from, to } of edges) next.set(from.key, [...(next.get(from.key) ?? []), to]);
  const known = new Map();
  return key => {
    if (known.has(key)) return known.get(key);
    const found = new Map();
    const queue = [key];
    while (queue.length > 0) {
      for (const party of next.get(queue.pop()) ?? []) {
        if (found.has(party.key)) continue;
        found.set(party.key, party);
        queue.push(party.key);
      }
    }
    known.set(key, found);
    return found;
  };
}

export function deriveDependencies({ nodes, records, waits, terminalsKnown }) {
  if (!Array.isArray(records)) return { unknown: 'waits', edges: [], reach: reachFrom([]) };
  const active = waits.map((wait, index) => ({ wait, record: records[index], party: waitingParty(wait) })).filter(({ record }) => isActive(record));
  const blocked = active.filter(({ record }) => isBlocked(record));
  if (!terminalsKnown) return { unknown: blocked.length > 0 ? 'sessions' : null, edges: [], reach: reachFrom([]) };

  const parties = new Map();
  const edges = new Map();
  const share = party => {
    if (!parties.has(party.key)) parties.set(party.key, party);
    const known = parties.get(party.key);
    if (party.unverified) known.unverified = true;
    if (party.self) known.self = true;
    return known;
  };
  const connect = (blocker, waiter, wait, resource, via) => {
    const [from, to] = [share(blocker), share(waiter)];
    const key = JSON.stringify([from.key, wait.id, resource.ref, resource.events]);
    if (!edges.has(key)) edges.set(key, { key, from, to, wait, via, ref: resource.ref, events: resource.events, cycle: false });
  };

  for (const { wait, record, party } of blocked) {
    for (const resource of resourcesOf(record.waiting_for)) {
      const isOurs = other => !slugInRef(resource.ref) || (other.wait.owner ?? null) === (wait.owner ?? null);
      const producers = active.filter(other => other.record !== record && isOurs(other) && produces(other.record, resource)).map(other => other.party);
      const usesLinks = resource.actor !== 'human' && !(wait.owner && slugInRef(resource.ref));
      const { via, nodes: holders, linked: possible, unverified } = usesLinks ? responsibleFor(resource.ref, nodes) : { nodes: [], linked: [], unverified: false };
      const ownsIt = possible.includes(wait.node);
      const slug = usesLinks && slugInRef(resource.ref);
      const absent = slug && holders.length === 0
        ? active.filter(other => !other.wait.owner && other.party.type === 'wait' && other.wait.target === `session:${slug}`).map(other => other.party) : [];
      const linked = ownsIt ? [] : [...holders.map(sessionParty), ...absent];
      for (const blocker of producers) if (blocker.key !== party.key) connect(blocker, party, wait, resource, 'produces');
      for (const blocker of linked) if (blocker.key !== party.key) connect(blocker, party, wait, resource, via);
      if (producers.length + linked.length === 0) connect(externalParty(resource, wait, { unverified: unverified && !ownsIt, self: ownsIt }), party, wait, resource, null);
    }
  }

  const found = [...edges.values()];
  const reach = reachFrom(found);
  for (const edge of found) edge.cycle = reach(edge.to.key).has(edge.from.key);
  return { unknown: null, edges: found, reach };
}

export function holderNotice({ edges }, wait) {
  const blockers = edges.filter(edge => edge.wait.id === wait.id);
  const isAbsent = ({ from, via }) => (from.type === 'external' ? !from.self : from.type === 'wait' && via === 'slug');
  if (wait.kind !== 'work' || wait.owner || blockers.length === 0 || !blockers.every(isAbsent)) return '';
  if (slugInRef(wait.ref)) return `${slugInRef(wait.ref)} のセッションがない`;
  return blockers.some(({ from }) => from.unverified) ? '担当は未確認' : '担当なし';
}

export function waitingOn(dependencies, node, wait) {
  const keys = [node ? sessionParty(node).key : wait && waitingParty(wait).key];
  if (wait) keys.push(...dependencies.edges.filter(edge => edge.wait.id === wait.id && edge.from.type === 'external').map(edge => edge.from.key));
  return new Set(keys.flatMap(key => [...dependencies.reach(key).values()]));
}

export function restrictDependencies(dependencies, addresses, waitIds) {
  const { edges, reach } = dependencies;
  const wanted = new Set(edges.flatMap(({ from, to, wait }) => [
    ...[from, to].filter(({ node }) => node && addresses.has(node.address)),
    ...(waitIds.has(wait.id) ? [to] : []),
  ]).map(party => party.key));
  const touches = (start, end) => start === end || reach(start).has(end);
  return {
    ...dependencies,
    edges: edges.filter(({ from, to }) => [...wanted].some(key => touches(key, from.key) || touches(to.key, key))),
  };
}

export function chainLines({ edges, reach }) {
  const weight = party => [...reach(party.key).keys()].filter(key => key !== party.key).length;
  const shown = edges.filter(({ from }) => from.type !== 'external' || weight(from) > 1);
  const parties = new Map(shown.flatMap(({ from, to }) => [[from.key, from], [to.key, to]]));
  const outgoing = key => shown.filter(edge => edge.from.key === key);
  const began = party => Math.min(...outgoing(party.key).map(({ wait }) => new Date(wait.since ?? NaN).getTime() || Infinity));
  const loops = [];
  for (const edge of shown.filter(({ cycle }) => cycle)) {
    if (loops.some(loop => loop.has(edge.from.key))) continue;
    loops.push(new Set([...parties.keys()].filter(key => reach(edge.from.key).has(key) && reach(key).has(edge.from.key))));
  }
  const loopOf = key => loops.find(loop => loop.has(key));
  const older = (a, b) => (began(a) < began(b) ? -1 : began(a) > began(b) ? 1 : 0);
  const rank = (a, b) => weight(b) - weight(a) || Boolean(loopOf(b.key)) - Boolean(loopOf(a.key)) || older(a, b) || a.key.localeCompare(b.key);

  const entered = group => shown.some(({ from, to }) => group.has(to.key) && !group.has(from.key));
  const roots = [
    ...[...parties.values()].filter(party => !loopOf(party.key) && !entered(new Set([party.key]))),
    ...loops.filter(loop => !entered(loop)).map(loop => [...loop].map(key => parties.get(key)).sort(rank)[0]),
  ].sort(rank);

  const visible = reachFrom(shown);
  const hidden = party => weight(party) - [...visible(party.key).keys()].filter(key => key !== party.key).length;
  const lines = [];
  const expanded = new Set();
  const flagged = new Set();
  for (const root of roots) {
    const chain = [{ type: 'root', key: `d:${root.key}`, party: root, count: weight(root), hidden: hidden(root) }];
    const expand = (party, indent) => {
      expanded.add(party.key);
      const next = outgoing(party.key).sort((a, b) => rank(a.to, b.to) || a.key.localeCompare(b.key));
      next.forEach((edge, index) => {
        const last = index === next.length - 1;
        const again = expanded.has(edge.to.key);
        chain.push({
          type: 'edge', key: `d:${edge.key}`, edge, party: edge.to, lead: `${indent}${last ? '└ ' : '├ '}`, again: again && outgoing(edge.to.key).length > 0,
        });
        if (!again) expand(edge.to, `${indent}${last ? '  ' : '│ '}`);
      });
    };
    expand(root, '');
    for (const loop of new Set(chain.map(({ party }) => loopOf(party.key)).filter(Boolean))) {
      if (flagged.has(loop)) continue;
      flagged.add(loop);
      const members = [...loop].map(key => parties.get(key)).sort(rank);
      lines.push({ type: 'cycle', key: `d:cycle:${members[0].key}`, party: members[0], members });
    }
    lines.push(...chain);
  }
  return lines;
}

const plainParty = party => ({
  type: party.type,
  address: party.node?.address ?? null,
  slug: party.node?.slug ?? null,
  name: party.type === 'external' ? party.ref || party.wait.title : party.name,
  owner: party.owner,
  ...(party.type === 'external' ? { actor: party.actor || null, unverified: Boolean(party.unverified) } : {}),
});

export const serializeDependencies = ({ unknown, edges }) => (unknown ? null : edges.map(edge => ({
  from: plainParty(edge.from),
  to: plainParty(edge.to),
  via: edge.via,
  resource: edge.ref || null,
  events: edge.events,
  wait: edge.wait.id,
  cycle: edge.cycle,
})));
