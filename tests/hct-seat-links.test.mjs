import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildBoard, filterBoard, serializeNode } from '../src/board.mjs';
import { detailParts } from '../src/detail.mjs';
import { hyperlink } from '../src/hyperlinks.mjs';
import { classifyUrl, compactLinks, describeLinks, editLinks, linkLines, parseFilters, parseLink, readLinks } from '../src/links.mjs';
import { keptLabels, newRecord, readRecord, writeRecord } from '../src/nodes.mjs';
import { findLost } from '../src/observe.mjs';
import { describeRole } from '../src/role.mjs';

const NOW = Date.parse('2026-12-27T00:00:00.000Z');
const HCT = path.resolve(import.meta.dirname, '../src/hct.mjs');

const terminal = (address, labels = {}, extra = {}) => ({
  address,
  name: labels['tree.slug'] ?? address,
  state: 'live',
  created_ms: NOW,
  labels,
  status: { state: 'idle', app: 'codex', since: '2026-12-26T23:00:00.000Z' },
  ...extra,
});

test('unified --url classifies known services, accepts generic https URLs and rejects unsafe inputs', () => {
  assert.deepEqual(classifyUrl('https://github.com/acme/shop/pull/41/files'), {
    kind: 'pr',
    link: { ref: 'acme/shop#41', url: 'https://github.com/acme/shop/pull/41' },
  });
  assert.deepEqual(classifyUrl('https://linear.app/acme/issue/tsk-711/title'), {
    kind: 'issue',
    link: { ref: 'TSK-711', url: 'https://linear.app/acme/issue/TSK-711' },
  });
  assert.deepEqual(classifyUrl('https://linear.app/acme/project/billing-revamp-0123456789ab/overview'), {
    kind: 'project',
    link: { ref: 'billing-revamp', url: 'https://linear.app/acme/project/billing-revamp-0123456789ab' },
  });
  assert.deepEqual(classifyUrl('https://example.slack.com/archives/C0123ABC/'), {
    kind: 'url',
    link: { ref: 'https://example.slack.com/archives/C0123ABC', url: 'https://example.slack.com/archives/C0123ABC' },
  });
  assert.deepEqual(classifyUrl('https://example.slack.com/archives/C0123ABC/p1700000000999999?thread_ts=1700000000.123456&cid=C0123ABC'), {
    kind: 'url',
    link: { ref: 'https://example.slack.com/archives/C0123ABC/p1700000000123456', url: 'https://example.slack.com/archives/C0123ABC/p1700000000123456' },
  });
  assert.deepEqual(classifyUrl('https://docs.example.com/specs/checkout?tab=overview'), {
    kind: 'url',
    link: { ref: 'https://docs.example.com/specs/checkout?tab=overview', url: 'https://docs.example.com/specs/checkout?tab=overview' },
  });

  const invalid = [
    'http://example.slack.com/archives/C0123ABC',
    'TSK-711',
    'acme/shop#41',
    'C0123ABC',
    Object.assign(new URL('https://example.slack.com/archives/C0123ABC'), { username: 'alice', password: 'secret' }).href,
    'https://docs.example.com/spec?token=abc',
    'https://docs.example.com/spec?api_key=abc',
    `https://docs.example.com/spec?x=${'ghp_'}${'a'.repeat(24)}`,
    `https://example.slack.com/archives/C0123ABC?x=${'xoxb-'}${'1'.repeat(12)}`,
    'https://example.slack.com/archives/C0123ABC\u001b[31m',
    'https://example.slack.com/archives/C0123ABC\u0007',
    `https://docs.example.com/${'a'.repeat(2000)}`,
  ];
  for (const value of invalid) {
    assert.throws(() => parseLink('url', value), error => error.exitCode === 2, value);
  }
});

test('removed registration flags are rejected on link, adopt and run CLI', () => {
  const cases = [
    ['link', 't1', '--pr', 'acme/shop#1'],
    ['link', 't1', '--issue', 'TSK-711'],
    ['link', 't1', '--project', 'Billing'],
    ['link', 't1', '--slack', 'https://example.slack.com/archives/C0123ABC'],
    ['adopt', 't1', '--as', 'shop-api', '--issue', 'TSK-711'],
    ['run', 'shop-api', '--cwd', '/tmp', '--brief', '/tmp/brief.md', '--pr', 'acme/shop#1'],
  ];
  for (const args of cases) {
    assert.throws(
      () => execFileSync(process.execPath, [HCT, ...args], { stdio: 'pipe' }),
      error => error.status === 2,
      args.join(' '),
    );
  }
});

test('multiple URLs deduplicate, remove individually and preserve legacy non-URL links without guessing URLs', () => {
  let labels = {
    'link.issue': 'TSK-711',
    'link.project': '決済基盤の刷新',
  };
  const edit = options => { labels = { ...labels, ...editLinks({ labels }, options) }; };

  edit({
    url: [
      'https://github.com/acme/shop/pull/41',
      'https://example.slack.com/archives/C0123ABC',
      'https://example.slack.com/archives/C0123ABC/',
      'https://example.slack.com/archives/C0123ABC/p1700000000123456',
      'https://example.slack.com/archives/C0123ABC/p1700000000999999?thread_ts=1700000000.123456&cid=C0123ABC',
      'https://docs.example.com/specs/a,b',
    ],
  });

  assert.deepEqual(readLinks({ labels }, 'issue'), [{ ref: 'TSK-711', url: null }]);
  assert.deepEqual(readLinks({ labels }, 'project'), [{ ref: '決済基盤の刷新', url: null }]);
  assert.deepEqual(readLinks({ labels }, 'pr'), [{ ref: 'acme/shop#41', url: 'https://github.com/acme/shop/pull/41' }]);
  assert.deepEqual(readLinks({ labels }, 'url').map(link => link.url), [
    'https://example.slack.com/archives/C0123ABC',
    'https://example.slack.com/archives/C0123ABC/p1700000000123456',
    'https://docs.example.com/specs/a%2Cb',
  ]);
  assert.ok(labels['link.url'].includes('https://docs.example.com/specs/a%2Cb'));

  edit({ remove: ['https://example.slack.com/archives/C0123ABC', 'https://docs.example.com/specs/a,b'] });
  assert.equal(readLinks({ labels }, 'url').length, 1);

  edit({ remove: ['TSK-711', '決済基盤の刷新'] });
  assert.deepEqual(readLinks({ labels }, 'issue'), []);
  assert.deepEqual(readLinks({ labels }, 'project'), []);

  edit({ remove: ['url'] });
  assert.equal(labels['link.url'], '');
  assert.equal(readLinks({ labels }, 'pr').length, 1);
});

test('explicit URLs stay distinct from inheritance and auto-detection, keep ls filters working and create no waits', () => {
  const parentLabels = {
    'link.issue': 'TSK-711',
    ...editLinks({ labels: { 'link.issue': 'TSK-711' } }, {
      url: [
        'https://example.slack.com/archives/C0123ABC',
        'https://docs.example.com/specs/checkout',
      ],
    }),
  };
  const childOverride = editLinks({ labels: {} }, {
    url: ['https://example.slack.com/archives/C0999XYZ'],
  });
  const terminals = [
    terminal('t1', { 'tree.slug': 'lead', ...parentLabels }),
    terminal('t2', { 'tree.slug': 'worker-a', 'tree.parent': 'lead' }),
    terminal('t3', { 'tree.slug': 'worker-b', 'tree.parent': 'lead', ...childOverride }),
  ];
  const facts = new Map([
    ['t1', { status: 'known', issue: null, teams: new Set(), prs: [{ ref: 'acme/shop#41', url: 'https://github.com/acme/shop/pull/41', state: 'OPEN', title: 'Checkout fix', issues: { supported: [], bare: [], teams: [] } }] }],
    ['t2', { status: 'unknown', issue: null, teams: new Set(), prs: [] }],
    ['t3', { status: 'unknown', issue: null, teams: new Set(), prs: [] }],
  ]);

  const board = buildBoard({ terminals, waits: [], facts, now: NOW });
  assert.equal(board.items.filter(item => item.wait).length, 0);

  const [lead] = board.roots;
  const [workerA, workerB] = lead.children;

  assert.deepEqual(lead.links.issue, [{ ref: 'TSK-711', url: null, source: 'manual' }]);
  assert.deepEqual(lead.links.url.map(({ url, source }) => [url, source]), [
    ['https://example.slack.com/archives/C0123ABC', 'manual'],
    ['https://docs.example.com/specs/checkout', 'manual'],
  ]);
  assert.deepEqual(workerA.links.url.map(({ url, source, from }) => [url, source, from]), [
    ['https://example.slack.com/archives/C0123ABC', 'inherited', 'lead'],
    ['https://docs.example.com/specs/checkout', 'inherited', 'lead'],
  ]);
  assert.deepEqual(workerB.links.url.map(({ url, source }) => [url, source]), [
    ['https://example.slack.com/archives/C0999XYZ', 'manual'],
  ]);

  assert.match(describeLinks(lead), /Issue TSK-711.*URL https:\/\/example\.slack\.com\/archives\/C0123ABC/);
  assert.match(describeLinks(workerA), /URL https:\/\/example\.slack\.com\/archives\/C0123ABC（↑lead）/);
  assert.ok(compactLinks(lead).some(part => part.includes('example.slack.com')));
  assert.ok(compactLinks(workerA).some(part => part.startsWith('↑example.slack.com')));

  const linked = linkLines(lead, hyperlink);
  const urlLine = linked.find(entry => entry.kind === 'url');
  assert.ok(urlLine.value.includes('\u001b]8;;https://example.slack.com/archives/C0123ABC\u001b\\https://example.slack.com/archives/C0123ABC\u001b]8;;\u001b\\'));
  assert.ok(!urlLine.value.includes('\u001b]8;;https://docs.example.com/specs/checkout'));
  assert.ok(urlLine.value.includes('https://docs.example.com/specs/checkout'));

  const detail = detailParts({ node: lead, name: lead.name, address: lead.address, items: [], label: lead.reason, tier: 4 }, { limit: 100, now: NOW, links: true });
  const detailText = detail.flatMap(part => part.draw(Infinity)).map(row => (row.props.label ? `${row.props.label}: ${row.props.value}` : row.props.text)).join('\n');
  assert.match(detailText, /URL: .*example\.slack\.com\/archives\/C0123ABC/);

  const json = serializeNode(lead);
  assert.deepEqual(json.links.url[0], {
    ref: 'https://example.slack.com/archives/C0123ABC',
    url: 'https://example.slack.com/archives/C0123ABC',
    source: 'manual',
    candidate: false,
  });

  const byUrl = filterBoard(board, parseFilters({ url: ['https://example.slack.com/archives/C0999XYZ'] }));
  assert.deepEqual(byUrl.unchecked, []);
  assert.deepEqual(byUrl.roots[0].children.map(node => [node.slug, node.matched]), [['worker-b', true]]);

  const byPrUrl = filterBoard(board, parseFilters({ url: ['https://github.com/acme/shop/pull/41'] }));
  assert.equal(byPrUrl.roots[0].matched, true);

  const byLegacyIssue = filterBoard(board, parseFilters({ issue: ['TSK-711'] }));
  assert.equal(byLegacyIssue.roots[0].matched, true);

  const roleText = describeRole(board, 't1', { now: new Date(NOW), isSeat: true });
  assert.match(roleText, /URL https:\/\/example\.slack\.com\/archives\/C0123ABC/);
});

test('seat records preserve link.url across swap and restore', () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'hct-seat-links-'));
  const previousState = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = work;
  try {
    const edited = editLinks({ labels: { 'link.issue': 'TSK-711' } }, {
      url: [
        'https://github.com/acme/shop/pull/41',
        'https://example.slack.com/archives/C0123ABC',
      ],
    });
    const labels = keptLabels({
      'tree.slug': 'shop-api',
      'tree.parent': 'coord',
      'tree.role': 'lead',
      'wait.subject': 'work:shop-api',
      'seat.launch': 'launch-1',
      'link.issue': 'TSK-711',
      ...edited,
    });
    assert.equal(labels['link.issue'], 'TSK-711');
    assert.equal(labels['link.pr'], 'acme/shop#41');
    assert.equal(labels['link.url'], 'https://example.slack.com/archives/C0123ABC');
    assert.equal(labels['seat.launch'], undefined);

    const record = newRecord('shop-api', {
      agent: 'codex',
      cwd: work,
      phase: 'running',
      terminal: { core: 'core-1', address: 't1', created_ms: NOW },
      labels,
    });
    writeRecord(record);
    const loaded = readRecord('shop-api');
    assert.deepEqual(readLinks({ labels: loaded.labels }, 'url'), [
      { ref: 'https://example.slack.com/archives/C0123ABC', url: 'https://example.slack.com/archives/C0123ABC' },
    ]);
    assert.deepEqual(readLinks({ labels: loaded.labels }, 'issue'), [
      { ref: 'TSK-711', url: null },
    ]);

    const lost = findLost({
      core: 'core-1',
      terminals: [{ address: 't1', state: 'exited', created_ms: NOW, finished_ms: NOW + 1000, reason: 'host_shutdown', labels: {} }],
    });
    assert.equal(lost.length, 1);
    assert.equal(lost[0].labels['link.url'], 'https://example.slack.com/archives/C0123ABC');
    assert.equal(lost[0].labels['link.issue'], 'TSK-711');
  } finally {
    if (previousState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previousState;
    fs.rmSync(work, { recursive: true, force: true });
  }
});
