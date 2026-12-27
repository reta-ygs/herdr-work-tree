import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildBoard, filterBoard, serializeNode } from '../src/board.mjs';
import { responsibleFor } from '../src/dependencies.mjs';
import { detailParts } from '../src/detail.mjs';
import { hyperlink } from '../src/hyperlinks.mjs';
import { compactLinks, describeLinks, editLinks, linkLines, parseFilters, parseLink, readLinks } from '../src/links.mjs';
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

test('generic --url keeps exact destinations without service-specific rewriting and rejects unsafe URLs', () => {
  const urls = [
    'https://github.com/acme/shop/pull/41#discussion_r1',
    'https://github.com/acme/shop/pull/41#discussion_r2',
    'https://github.com/acme/shop/pull/41/files?w=1#diff-abc',
    'https://linear.app/acme/issue/TSK-711/title#comment-1',
    'https://example.slack.com/archives/C0123ABC/p1700000000111111?thread_ts=1700000000.000000&cid=C0123ABC',
    'https://example.slack.com/archives/C0123ABC/p1700000000222222?thread_ts=1700000000.000000&cid=C0123ABC',
    'https://docs.example.com/specs/a,b?x=1,2&q=%E6%B1%BA#s,1',
    'https://docs.example.com/specs/a%2Cb?x=1%2C2#s%2C1',
  ];
  for (const value of urls) {
    assert.deepEqual(parseLink('url', value), { ref: value, url: value });
  }
  assert.equal(
    parseLink('url', 'HTTPS://EXAMPLE.SLACK.COM/archives/C0123ABC').url,
    'https://example.slack.com/archives/C0123ABC',
  );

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

test('multiple URLs keep distinct replies, PR anchors, commas and queries, deduplicate exact matches and preserve legacy labels', () => {
  const prComment1 = 'https://github.com/acme/shop/pull/41#discussion_r1';
  const prComment2 = 'https://github.com/acme/shop/pull/41#discussion_r2';
  const prDiff = 'https://github.com/acme/shop/pull/41/files?w=1#diff-abc';
  const slackReply1 = 'https://example.slack.com/archives/C0123ABC/p1700000000111111?thread_ts=1700000000.000000&cid=C0123ABC';
  const slackReply2 = 'https://example.slack.com/archives/C0123ABC/p1700000000222222?thread_ts=1700000000.000000&cid=C0123ABC';
  const commaRaw = 'https://docs.example.com/specs/a,b?x=1,2&q=%E6%B1%BA#s,1';
  const commaEncoded = 'https://docs.example.com/specs/a%2Cb?x=1%2C2#s%2C1';

  let labels = {
    'link.pr': 'acme/shop#41',
    'link.issue': 'TSK-711',
    'link.project': '決済基盤の刷新',
  };
  const edit = options => { labels = { ...labels, ...editLinks({ labels }, options) }; };

  edit({
    url: [
      prComment1,
      prComment2,
      prDiff,
      slackReply1,
      slackReply2,
      commaRaw,
      commaEncoded,
      'HTTPS://DOCS.EXAMPLE.COM/specs/a,b?x=1,2&q=%E6%B1%BA#s,1',
    ],
  });

  assert.deepEqual(readLinks({ labels }, 'pr'), [{ ref: 'acme/shop#41', url: 'https://github.com/acme/shop/pull/41' }]);
  assert.deepEqual(readLinks({ labels }, 'issue'), [{ ref: 'TSK-711', url: null }]);
  assert.deepEqual(readLinks({ labels }, 'project'), [{ ref: '決済基盤の刷新', url: null }]);
  assert.deepEqual(readLinks({ labels }, 'url').map(link => link.url), [
    prComment1,
    prComment2,
    prDiff,
    slackReply1,
    slackReply2,
    commaRaw,
    commaEncoded,
  ]);

  edit({ remove: [prComment1, slackReply1, commaRaw] });
  assert.deepEqual(readLinks({ labels }, 'pr'), [{ ref: 'acme/shop#41', url: 'https://github.com/acme/shop/pull/41' }]);
  assert.deepEqual(readLinks({ labels }, 'url').map(link => link.url), [
    prComment2,
    prDiff,
    slackReply2,
    commaEncoded,
  ]);

  edit({ remove: ['TSK-711', '決済基盤の刷新'] });
  assert.deepEqual(readLinks({ labels }, 'issue'), []);
  assert.deepEqual(readLinks({ labels }, 'project'), []);

  edit({ remove: ['url'] });
  assert.equal(labels['link.url'], '');
  assert.equal(readLinks({ labels }, 'pr').length, 1);
});

test('explicit URLs support exact filtering, service-level ls filtering, dependencies, inheritance and create no waits', () => {
  const prComment1 = 'https://github.com/acme/shop/pull/41#discussion_r1';
  const prComment2 = 'https://github.com/acme/shop/pull/41#discussion_r2';
  const issueComment = 'https://linear.app/acme/issue/PAY-12/title#comment-1';
  const slackReply = 'https://example.slack.com/archives/C0123ABC/p1700000000111111?thread_ts=1700000000.000000';
  const docsUrl = 'https://docs.example.com/specs/checkout?tab=api#section-2';

  const parentLabels = {
    'link.issue': 'TSK-711',
    ...editLinks({ labels: { 'link.issue': 'TSK-711' } }, {
      url: [prComment1, issueComment, slackReply, docsUrl],
    }),
  };
  const childOverride = editLinks({ labels: {} }, {
    url: [prComment2],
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
    [prComment1, 'manual'],
    [issueComment, 'manual'],
    [slackReply, 'manual'],
    [docsUrl, 'manual'],
  ]);
  assert.deepEqual(workerA.links.url.map(({ url, source, from }) => [url, source, from]), [
    [prComment1, 'inherited', 'lead'],
    [issueComment, 'inherited', 'lead'],
    [slackReply, 'inherited', 'lead'],
    [docsUrl, 'inherited', 'lead'],
  ]);
  assert.deepEqual(workerB.links.url.map(({ url, source }) => [url, source]), [[prComment2, 'manual']]);

  assert.match(describeLinks(lead), /Issue TSK-711.*URL https:\/\/github\.com\/acme\/shop\/pull\/41#discussion_r1/);
  assert.match(describeLinks(workerA), /URL https:\/\/github\.com\/acme\/shop\/pull\/41#discussion_r1（↑lead）/);
  assert.ok(compactLinks(lead).some(part => part.includes('github.com/acme/shop')));
  assert.ok(compactLinks(workerA).some(part => part.startsWith('↑github.com/acme/shop')));

  const linked = linkLines(lead, hyperlink);
  const urlLine = linked.find(entry => entry.kind === 'url');
  assert.ok(urlLine.value.includes(`\u001b]8;;${slackReply}\u001b\\${slackReply}\u001b]8;;\u001b\\`));
  assert.ok(!urlLine.value.includes(`\u001b]8;;${docsUrl}`));
  assert.ok(urlLine.value.includes(docsUrl));

  const detail = detailParts({ node: lead, name: lead.name, address: lead.address, items: [], label: lead.reason, tier: 4 }, { limit: 120, now: NOW, links: true });
  const detailText = detail.flatMap(part => part.draw(Infinity)).map(row => (row.props.label ? `${row.props.label}: ${row.props.value}` : row.props.text)).join('\n');
  assert.match(detailText, /URL: .*pull\/41#discussion_r1/);

  const json = serializeNode(lead);
  assert.deepEqual(json.links.url[2], {
    ref: slackReply,
    url: slackReply,
    source: 'manual',
    candidate: false,
  });

  const byExactComment2 = filterBoard(board, parseFilters({ url: [prComment2] }));
  assert.deepEqual(byExactComment2.unchecked, []);
  assert.deepEqual(byExactComment2.roots[0].matched, false);
  assert.deepEqual(byExactComment2.roots[0].children.map(node => [node.slug, node.matched]), [['worker-b', true]]);

  const byExactReply = filterBoard(board, parseFilters({ url: [slackReply] }));
  assert.deepEqual(byExactReply.roots[0].matched, true);
  assert.deepEqual(byExactReply.roots[0].children.map(node => [node.slug, node.matched]), [['worker-a', true]]);

  const byPr = filterBoard(board, parseFilters({ pr: ['acme/shop#41'] }));
  assert.deepEqual(byPr.roots[0].matched, true);
  assert.deepEqual(byPr.roots[0].children.map(node => [node.slug, node.matched]), [['worker-a', true], ['worker-b', true]]);

  const byIssue = filterBoard(board, parseFilters({ issue: ['PAY-12'] }));
  assert.deepEqual(byIssue.roots[0].matched, true);

  const byLegacyIssue = filterBoard(board, parseFilters({ issue: ['TSK-711'] }));
  assert.deepEqual(byLegacyIssue.roots[0].matched, true);

  assert.deepEqual(responsibleFor('issue:PAY-12', [lead, workerA, workerB]).nodes.map(node => node.slug), ['lead']);

  const roleText = describeRole(board, 't1', { now: new Date(NOW), isSeat: true });
  assert.match(roleText, /URL https:\/\/github\.com\/acme\/shop\/pull\/41#discussion_r1/);
});

test('seat records preserve link.url with commas, queries and fragments across swap and restore', () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'hct-seat-links-'));
  const previousState = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = work;
  try {
    const complexUrl = 'https://docs.example.com/specs/a,b?x=1,2#s,1';
    const slackReply = 'https://example.slack.com/archives/C0123ABC/p1700000000111111?thread_ts=1700000000.000000';
    const edited = editLinks({ labels: { 'link.issue': 'TSK-711' } }, {
      url: [slackReply, complexUrl],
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
    assert.ok(labels['link.url']);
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
      { ref: slackReply, url: slackReply },
      { ref: complexUrl, url: complexUrl },
    ]);
    assert.deepEqual(readLinks({ labels: loaded.labels }, 'issue'), [
      { ref: 'TSK-711', url: null },
    ]);

    const lost = findLost({
      core: 'core-1',
      terminals: [{ address: 't1', state: 'exited', created_ms: NOW, finished_ms: NOW + 1000, reason: 'host_shutdown', labels: {} }],
    });
    assert.equal(lost.length, 1);
    assert.deepEqual(readLinks({ labels: lost[0].labels }, 'url').map(link => link.url), [slackReply, complexUrl]);
    assert.equal(lost[0].labels['link.issue'], 'TSK-711');
  } finally {
    if (previousState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previousState;
    fs.rmSync(work, { recursive: true, force: true });
  }
});
