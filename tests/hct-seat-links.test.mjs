import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildBoard, filterBoard, serializeNode } from '../src/board.mjs';
import { judge } from '../src/closing.mjs';
import { responsibleFor } from '../src/dependencies.mjs';
import { detailParts } from '../src/detail.mjs';
import { hyperlink } from '../src/hyperlinks.mjs';
import { requirePullRequest } from '../src/kinds.mjs';
import { compactLinks, describeLinks, editLinks, linkLines, parseFilters, parseLink, readLinks } from '../src/links.mjs';
import { keptLabels, newRecord, readRecord, recordLabels, storedLinkUrls, withNode, writeRecord } from '../src/nodes.mjs';
import { findLost, observe } from '../src/observe.mjs';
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
    'https://docs.example.com/guide#auth',
    'https://docs.example.com/guide#key',
    'https://docs.example.com/app#/callback?tab=overview&page=2',
  ];
  for (const value of urls) {
    assert.deepEqual(parseLink('url', value), { ref: value, url: value });
  }
  const nonAsciiSpace = 'https://docs.example.com/a\u3000b?q=x\u00a0y';
  assert.equal(parseLink('url', nonAsciiSpace).url, 'https://docs.example.com/a%E3%80%80b?q=x%C2%A0y');
  const savedNonAscii = editLinks({ labels: {} }, { url: [nonAsciiSpace] });
  assert.deepEqual(readLinks({ labels: savedNonAscii }, 'url').map(link => link.url), ['https://docs.example.com/a%E3%80%80b?q=x%C2%A0y']);
  assert.equal(editLinks({ labels: savedNonAscii }, { remove: [nonAsciiSpace] })['link.url'], '');
  const japaneseWithinLimit = `https://docs.example.com/${'あ'.repeat(100)}`;
  const encodedJapanese = parseLink('url', japaneseWithinLimit).url;
  assert.ok(encodedJapanese.length <= 2000);
  const kept = editLinks({ labels: {} }, { url: [japaneseWithinLimit] });
  assert.deepEqual(readLinks({ labels: kept }, 'url').map(link => link.url), [encodedJapanese]);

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
    'https://docs.example.com/spec?client_secret=dummy_secret_value',
    'https://docs.example.com/spec?client-secret=dummy_secret_value',
    'https://docs.example.com/spec?clientSecret=dummy_secret_value',
    'https://docs.example.com/spec?x-api-key=dummy_key_value',
    'https://docs.example.com/spec?a=1;client_secret=dummy_secret_value',
    'https://docs.example.com/app#access_token=dummy_value_12345',
    'https://docs.example.com/app#client_secret=dummy_secret_value',
    'https://docs.example.com/app#state=ok&token=dummy_value_12345',
    'https://docs.example.com/app#/callback?access_token=dummy_value_12345',
    'https://docs.example.com/app#/callback?tab=overview&client_secret=dummy_secret_value',
    'https://docs.example.com/app#/callback?tab=overview&token=dummy_value_12345',
    `https://docs.example.com/spec?v=${['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJhbGljZSJ9', 'dummySignature12345'].join('.')}`,
    `https://docs.example.com/spec?x=${'ghp_'}${'a'.repeat(24)}`,
    `https://example.slack.com/archives/C0123ABC?x=${'xoxb-'}${'1'.repeat(12)}`,
    'https://example.slack.com/archives/C0123ABC\u001b[31m',
    'https://example.slack.com/archives/C0123ABC\u0007',
    'https://example.slack.com/archives/C0123ABC\u200b',
    `https://docs.example.com/${'a'.repeat(2000)}`,
    `https://docs.example.com/${'あ'.repeat(250)}`,
  ];
  for (const value of invalid) {
    assert.throws(() => parseLink('url', value), error => error.exitCode === 2, value);
  }

  const existing = { 'link.url': 'https://example.slack.com/archives/C0123ABC' };
  assert.throws(() => editLinks({ labels: existing }, { url: [`https://docs.example.com/${'あ'.repeat(250)}`] }), error => error.exitCode === 2);
  assert.deepEqual(readLinks({ labels: existing }, 'url').map(link => link.url), ['https://example.slack.com/archives/C0123ABC']);

  const secretValue = 'dummy_client_secret_value_999';
  const secretQueries = [
    `https://docs.example.com/oauth?client_secret=${secretValue}`,
    `http://docs.example.com/oauth?client_secret=${secretValue}`,
    `https://docs.example.com/oauth#client_secret=${secretValue}`,
    `not a url client_secret=${secretValue}`,
  ];
  for (const raw of secretQueries) {
    assert.throws(
      () => parseLink('url', raw),
      error => error.exitCode === 2 && !error.message.includes(secretValue) && !error.message.includes('docs.example.com'),
      raw,
    );
    assert.throws(
      () => editLinks({ labels: existing }, { remove: [raw] }),
      error => error.exitCode === 3 && !error.message.includes(secretValue) && !error.message.includes('docs.example.com'),
      `remove ${raw}`,
    );
  }
  assert.throws(
    () => editLinks({ labels: existing }, { remove: ['https://docs.example.com/not-saved?tab=1'] }),
    error => error.exitCode === 3 && !error.message.includes('docs.example.com'),
  );

  const savedSecret = `https://docs.example.com/oauth?client_secret=${secretValue}`;
  const savedSafe = 'https://docs.example.com/specs/ok';
  const legacyDirty = { 'link.url': `${savedSecret},${savedSafe}` };
  assert.deepEqual(readLinks({ labels: legacyDirty }, 'url').map(link => link.url), [savedSafe]);
  assert.equal(keptLabels(legacyDirty)['link.url'], savedSafe);
  assert.equal(keptLabels({ 'link.url': savedSecret })['link.url'], undefined);
  assert.equal(hyperlink('oauth', `https://github.com/acme/shop/pull/41?client_secret=${secretValue}`), 'oauth');

  const dirtyBoard = buildBoard({
    terminals: [
      terminal('t1', { 'tree.slug': 'lead', 'link.url': `${savedSecret},${savedSafe}` }),
      terminal('t2', { 'tree.slug': 'worker', 'tree.parent': 'lead' }),
    ],
    waits: [],
    facts: new Map([['t1', { status: 'known', issue: null, teams: new Set(), prs: [] }], ['t2', { status: 'known', issue: null, teams: new Set(), prs: [] }]]),
    now: NOW,
  });
  const [dirtyLead] = dirtyBoard.roots;
  const [dirtyWorker] = dirtyLead.children;
  for (const text of [
    describeLinks(dirtyLead),
    describeLinks(dirtyWorker),
    compactLinks(dirtyLead).join(' '),
    compactLinks(dirtyWorker).join(' '),
    JSON.stringify(serializeNode(dirtyLead)),
    JSON.stringify(serializeNode(dirtyWorker)),
    describeRole(dirtyBoard, 't1', { now: new Date(NOW), isSeat: true }),
    describeRole(dirtyBoard, 't2', { now: new Date(NOW), isSeat: true }),
  ]) {
    assert.ok(!text.includes(secretValue), text);
  }
  assert.deepEqual(dirtyWorker.links.url.map(link => link.url), [savedSafe]);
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

  edit({ remove: ['pr'] });
  assert.equal(labels['link.pr'], '');
  assert.equal(readLinks({ labels }, 'url').length, 4);

  edit({ remove: ['url'] });
  assert.equal(labels['link.url'], '');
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
      link_urls: storedLinkUrls(labels),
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

    const { 'link.url': droppedUrl, ...olderLabels } = loaded.labels;
    assert.ok(droppedUrl);
    writeRecord({ ...loaded, labels: olderLabels });
    const afterOlderObserve = readRecord('shop-api');
    assert.equal(afterOlderObserve.labels['link.url'], undefined);
    assert.deepEqual(readLinks({ labels: recordLabels(afterOlderObserve) }, 'url').map(link => link.url), [slackReply, complexUrl]);

    const lost = findLost({
      core: 'core-1',
      terminals: [{ address: 't1', state: 'exited', created_ms: NOW, finished_ms: NOW + 1000, reason: 'host_shutdown', labels: {} }],
    });
    assert.equal(lost.length, 1);
    assert.deepEqual(readLinks({ labels: lost[0].labels }, 'url').map(link => link.url), [slackReply, complexUrl]);
    assert.equal(lost[0].labels['link.issue'], 'TSK-711');

    assert.equal(recordLabels({
      labels: olderLabels,
      link_urls: ['https://docs.example.com/oauth?client_secret=dummy_secret_value'],
    })['link.url'], undefined);

    writeRecord({ ...loaded, labels: olderLabels, link_urls: undefined });
    assert.equal(recordLabels(readRecord('shop-api'))['link.url'], undefined);
  } finally {
    if (previousState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previousState;
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('dependencies confirm --url PRs when lookup is unconfirmed and closing matches own --url issues without false positives from inherited or reference PRs', () => {
  const prUrl = 'https://github.com/acme/shop/pull/41#discussion_r1';
  const issueUrl = 'https://linear.app/acme/issue/TSK-711';
  const refMergedPr = 'https://github.com/acme/shop/pull/99#discussion_r2';

  const terminals = [
    terminal('t1', { 'tree.slug': 'lead', ...editLinks({ labels: {} }, { url: [prUrl, issueUrl] }) }, { turn: 2 }),
    terminal('t2', { 'tree.slug': 'worker', 'tree.parent': 'lead' }, { turn: 2 }),
    terminal('t3', { 'tree.slug': 'ref-pr', ...editLinks({ labels: {} }, { url: [refMergedPr] }) }, { turn: 2 }),
  ];
  const facts = new Map([
    ['t1', { status: 'known', failed: true, issue: null, teams: new Set(), prs: [] }],
    ['t2', { status: 'known', issue: null, teams: new Set(), prs: [] }],
    ['t3', { status: 'known', issue: null, teams: new Set(), prs: [{ ref: 'acme/shop#99', url: 'https://github.com/acme/shop/pull/99', state: 'MERGED', ended: NOW + 1000, issues: { supported: [], bare: [], teams: [] } }] }],
  ]);

  const board = buildBoard({ terminals, waits: [], facts, now: NOW });
  const lead = board.roots.find(node => node.slug === 'lead');
  const [worker] = lead.children;

  const prOwner = responsibleFor('pr:acme/shop#41', [lead, worker]);
  assert.deepEqual(prOwner.linked.map(node => node.slug), ['lead']);
  assert.deepEqual(prOwner.nodes.map(node => node.slug), ['lead']);

  const cleanFolder = { status: 'known', changes: 0, hasFilters: false, stashes: 0, unclaimed: 0, unpushed: 0, leftBehind: { count: 0, names: [] }, isInterrupted: false, hasSubmodules: false, isIncluded: true };
  const cleanJobs = [];
  const doneLead = [{ ref: 'issue:TSK-711', outcome: 'done', time: NOW + 500, session: { address: 't1', created_ms: NOW, turn: 2 } }];
  const leadJudge = judge(lead, { waits: [], reports: doneLead, terminals, folder: cleanFolder, jobs: cleanJobs });
  assert.equal(leadJudge.isReported, true);

  const workerJudge = judge(worker, { waits: [], reports: doneLead, terminals, folder: cleanFolder, jobs: cleanJobs });
  assert.equal(workerJudge.isReported, false);
  assert.equal(workerJudge.isCandidate, false);

  const refFacts = new Map([
    ['t3', { status: 'known', issue: null, teams: new Set(), prs: [] }],
  ]);
  const refOnlyBoard = buildBoard({ terminals: [terminals[2]], waits: [], facts: refFacts, now: NOW });
  const refOnly = refOnlyBoard.roots[0];
  const refJudge = judge(refOnly, { waits: [], reports: [], terminals: [terminals[2]], folder: cleanFolder, jobs: cleanJobs });
  assert.equal(refJudge.isCandidate, false);
  assert.equal(refJudge.isReported, false);

  const inheritedPrBoard = buildBoard({
    terminals: [
      terminal('t10', { 'tree.slug': 'parent' }, { turn: 2 }),
      terminal('t11', { 'tree.slug': 'child', 'tree.parent': 'parent' }, { turn: 2 }),
    ],
    waits: [],
    facts: new Map([
      ['t10', { status: 'known', issue: null, teams: new Set(), prs: [{ ref: 'acme/shop#99', url: 'https://github.com/acme/shop/pull/99', state: 'MERGED', ended: NOW + 1000, issues: { supported: [], bare: [], teams: [] } }] }],
      ['t11', { status: 'known', issue: null, teams: new Set(), prs: [] }],
    ]),
    now: NOW,
  });
  const childOfMerged = inheritedPrBoard.roots[0].children[0];
  const childJudge = judge(childOfMerged, { waits: [], reports: [], terminals: [], folder: cleanFolder, jobs: cleanJobs });
  assert.equal(childJudge.isCandidate, false);

  const candidateAndManualBoard = buildBoard({
    terminals: [
      terminal('t20', { 'tree.slug': 'body-candidate', ...editLinks({ labels: {} }, { url: [issueUrl] }) }, { turn: 2 }),
      terminal('t21', { 'tree.slug': 'unchecked-pr' }, { turn: 2 }),
    ],
    waits: [],
    facts: new Map([
      ['t20', { status: 'known', issue: null, teams: new Set(), prs: [{ ref: 'acme/shop#50', url: 'https://github.com/acme/shop/pull/50', state: 'OPEN', issues: { supported: ['TSK-711'], bare: [], teams: [] } }] }],
      ['t21', { status: 'unknown', issue: null, teams: new Set(), prs: [] }],
    ]),
    now: NOW,
  });
  const bodyCandidate = candidateAndManualBoard.roots.find(node => node.slug === 'body-candidate');
  const bodyDone = [{ ref: 'issue:TSK-711', outcome: 'done', time: NOW + 500, session: { address: 't20', created_ms: NOW, turn: 2 } }];
  assert.equal(judge(bodyCandidate, { waits: [], reports: bodyDone, terminals: [], folder: cleanFolder, jobs: cleanJobs }).isReported, true);

  assert.deepEqual(filterBoard(candidateAndManualBoard, parseFilters({ url: ['https://github.com/acme/shop/pull/77'] })).unchecked, ['t21']);
  assert.deepEqual(filterBoard(candidateAndManualBoard, parseFilters({ url: ['https://github.com/acme/shop/pull/77#discussion_r1'] })).unchecked, []);
  assert.deepEqual(filterBoard(candidateAndManualBoard, parseFilters({ url: ['https://example.slack.com/archives/C0123ABC'] })).unchecked, []);
});

test('mixed explicit issue links and guessed issues still allow legitimate close candidates without relaxing candidate-only guards', () => {
  const issue711 = 'https://linear.app/acme/issue/TSK-711';
  const issue712 = 'https://linear.app/acme/issue/TSK-712';
  const docsUrl = 'https://docs.example.com/specs/checkout';
  const cleanFolder = { status: 'known', changes: 0, hasFilters: false, stashes: 0, unclaimed: 0, unpushed: 0, leftBehind: { count: 0, names: [] }, isInterrupted: false, hasSubmodules: false, isIncluded: true };
  const cleanJobs = [];
  const doneAt = (address, ref) => ({ ref, outcome: 'done', time: NOW + 500, session: { address, created_ms: NOW, turn: 2 } });

  const terminals = [
    terminal('t30', { 'tree.slug': 'explicit-plus-guessed-branch', ...editLinks({ labels: {} }, { url: [issue711] }) }, { turn: 2 }),
    terminal('t31', { 'tree.slug': 'explicit-plus-guessed-body', ...editLinks({ labels: {} }, { url: [issue711] }) }, { turn: 2 }),
    terminal('t32', { 'tree.slug': 'explicit-plus-confirmed-branch', ...editLinks({ labels: {} }, { url: [issue711] }) }, { turn: 2 }),
    terminal('t33', { 'tree.slug': 'two-explicit-plus-guessed', ...editLinks({ labels: {} }, { url: [issue711, issue712] }) }, { turn: 2 }),
    terminal('t34', { 'tree.slug': 'guessed-only' }, { turn: 2 }),
    terminal('t35', { 'tree.slug': 'non-issue-url-plus-guessed', ...editLinks({ labels: {} }, { url: [docsUrl] }) }, { turn: 2 }),
    terminal('t36', { 'tree.slug': 'confirmed-branch-plus-guessed-body' }, { turn: 2 }),
  ];
  const facts = new Map([
    ['t30', { status: 'known', issue: 'FOO-123', teams: new Set(), prs: [] }],
    ['t31', { status: 'known', issue: null, teams: new Set(), prs: [{ ref: 'acme/shop#60', url: 'https://github.com/acme/shop/pull/60', state: 'OPEN', issues: { supported: ['OTH-999'], bare: [], teams: [] } }] }],
    ['t32', { status: 'known', issue: 'TSK-712', teams: new Set(['TSK']), prs: [] }],
    ['t33', { status: 'known', issue: 'FOO-123', teams: new Set(), prs: [] }],
    ['t34', { status: 'known', issue: 'FOO-123', teams: new Set(), prs: [] }],
    ['t35', { status: 'known', issue: 'FOO-123', teams: new Set(), prs: [] }],
    ['t36', { status: 'known', issue: 'TSK-711', teams: new Set(['TSK']), prs: [{ ref: 'acme/shop#61', url: 'https://github.com/acme/shop/pull/61', state: 'OPEN', issues: { supported: ['OTH-999'], bare: [], teams: [] } }] }],
  ]);

  const seatState = { kind: 'seat', phase: 'running', unread: false, problem: null, limit: null, reported: null };
  const board = buildBoard({
    terminals,
    waits: [],
    facts,
    seats: { nodes: new Map(terminals.map(entry => [entry.address, seatState])) },
    approvals: { labels: [], problem: '' },
    now: NOW,
  });
  const nodeOf = slug => board.roots.find(node => node.slug === slug);
  const check = (slug, reports) => judge(nodeOf(slug), { waits: [], reports, terminals: [], folder: cleanFolder, jobs: cleanJobs });

  const branchMixed = check('explicit-plus-guessed-branch', [doneAt('t30', 'issue:TSK-711')]);
  assert.equal(branchMixed.isReported, true);
  assert.equal(branchMixed.isCandidate, true);

  const bodyMixed = check('explicit-plus-guessed-body', [doneAt('t31', 'issue:TSK-711')]);
  assert.equal(bodyMixed.isReported, true);
  assert.equal(bodyMixed.isCandidate, true);

  const confirmedSecond = check('explicit-plus-confirmed-branch', [doneAt('t32', 'issue:TSK-711')]);
  assert.equal(confirmedSecond.isReported, false);
  assert.equal(confirmedSecond.isCandidate, false);
  const confirmedBoth = check('explicit-plus-confirmed-branch', [doneAt('t32', 'issue:TSK-711'), doneAt('t32', 'issue:TSK-712')]);
  assert.equal(confirmedBoth.isReported, true);
  assert.equal(confirmedBoth.isCandidate, true);

  const partialExplicit = check('two-explicit-plus-guessed', [doneAt('t33', 'issue:TSK-711')]);
  assert.equal(partialExplicit.isReported, false);
  assert.equal(partialExplicit.isCandidate, false);
  const bothExplicit = check('two-explicit-plus-guessed', [doneAt('t33', 'issue:TSK-711'), doneAt('t33', 'issue:TSK-712')]);
  assert.equal(bothExplicit.isReported, true);
  assert.equal(bothExplicit.isCandidate, true);

  const guessedOnly = check('guessed-only', [doneAt('t34', 'issue:FOO-123')]);
  assert.equal(guessedOnly.isReported, false);
  assert.equal(guessedOnly.isCandidate, false);

  const nonIssueUrl = check('non-issue-url-plus-guessed', [doneAt('t35', 'issue:FOO-123')]);
  assert.equal(nonIssueUrl.isReported, false);
  assert.equal(nonIssueUrl.isCandidate, false);

  const autoOnlyMixed = check('confirmed-branch-plus-guessed-body', [doneAt('t36', 'issue:TSK-711')]);
  assert.equal(autoOnlyMixed.isReported, false);
  assert.equal(autoOnlyMixed.isCandidate, false);
});

test('invalid PR specs never echo raw URLs or secrets and legacy link labels are sanitized before saving, inheriting or restoring', () => {
  const secretValue = 'dummy_legacy_secret_789';
  const badPrInputs = [
    `https://github.com/acme/shop/pull/41?client_secret=${secretValue}`,
    `github.com/acme/shop/pull/41?client_secret=${secretValue}`,
    `not a url client_secret=${secretValue}`,
    'https://docs.example.com/not-a-pr?tab=1',
  ];
  for (const raw of badPrInputs) {
    assert.throws(
      () => parseLink('pr', raw),
      error => error.exitCode === 2 && !error.message.includes(secretValue) && !error.message.includes('docs.example.com') && !error.message.includes('github.com/acme'),
      raw,
    );
  }
  assert.throws(
    () => requirePullRequest(`https://docs.example.com/not-a-pr?client_secret=${secretValue}`),
    error => error.exitCode === 2 && !error.message.includes(secretValue) && !error.message.includes('docs.example.com'),
  );
  for (const [kind, raw] of [
    ['issue', `linear.app/acme/issue/TSK-711?client_secret=${secretValue}`],
    ['project', `linear.app/acme/project/billing-0123456789ab?client_secret=${secretValue}`],
  ]) {
    assert.throws(
      () => parseLink(kind, raw),
      error => error.exitCode === 2 && !error.message.includes(secretValue) && !error.message.includes('linear.app/acme'),
      `${kind} ${raw}`,
    );
  }

  const dirtyLegacy = {
    'tree.slug': 'shop-api',
    'link.pr': `https://github.com/acme/shop/pull/41?client_secret=${secretValue},acme/shop#42`,
    'link.issue': `https://linear.app/acme/issue/TSK-711?client_secret=${secretValue},https://linear.app/acme/issue/TSK-712,TSK-713`,
    'link.project': `https://linear.app/acme/project/billing-0123456789ab?client_secret=${secretValue},決済基盤の刷新`,
  };
  const cleaned = keptLabels(dirtyLegacy);
  assert.equal(cleaned['link.pr'], 'acme/shop#42');
  assert.equal(cleaned['link.issue'], 'https://linear.app/acme/issue/TSK-712,TSK-713');
  assert.equal(cleaned['link.project'], '決済基盤の刷新');
  assert.ok(!JSON.stringify(cleaned).includes(secretValue));

  const allDirtyLegacy = {
    'link.pr': `https://github.com/acme/shop/pull/41?client_secret=${secretValue}`,
    'link.issue': `linear.app/acme/issue/TSK-711?client_secret=${secretValue}`,
    'link.project': `linear.app/acme/project/billing-0123456789ab?client_secret=${secretValue}`,
  };
  assert.deepEqual(keptLabels(allDirtyLegacy), {});
  assert.deepEqual(recordLabels({ labels: allDirtyLegacy }), {});

  const board = buildBoard({
    terminals: [
      terminal('t40', dirtyLegacy),
      terminal('t41', { 'tree.slug': 'child-api', 'tree.parent': 'shop-api' }),
    ],
    waits: [],
    facts: new Map([
      ['t40', { status: 'known', issue: null, teams: new Set(), prs: [] }],
      ['t41', { status: 'known', issue: null, teams: new Set(), prs: [] }],
    ]),
    now: NOW,
  });
  const [parent] = board.roots;
  const [child] = parent.children;
  assert.deepEqual(parent.links.pr.map(link => link.ref), ['acme/shop#42']);
  assert.deepEqual(parent.links.issue.map(link => link.ref), ['TSK-712', 'TSK-713']);
  assert.deepEqual(parent.links.project.map(link => link.ref), ['決済基盤の刷新']);
  assert.deepEqual(child.links.issue.map(link => link.ref), ['TSK-712', 'TSK-713']);
  for (const text of [
    describeLinks(parent),
    describeLinks(child),
    describeRole(board, 't40', { now: new Date(NOW), isSeat: true }),
    describeRole(board, 't41', { now: new Date(NOW), isSeat: true }),
  ]) {
    assert.ok(!text.includes(secretValue), text);
  }
});

test('previously saved rejected URLs can be removed individually without deleting valid links or leaking secrets', () => {
  const safeDoc = 'https://docs.example.com/specs/checkout';
  const safeComma = 'https://docs.example.com/specs/a,b?x=1,2';
  const secretValue = 'dummy_saved_secret_456';
  const savedSecret = `https://docs.example.com/oauth?client_secret=${secretValue}`;
  const wrongSecret = 'https://docs.example.com/oauth?client_secret=different_value';
  const wrongFragment = `${savedSecret}#other`;
  const commaSecretRaw = `https://docs.example.com/a,b?client_secret=x,y_${secretValue}`;
  const commaSecretEncoded = `https://docs.example.com/a%2Cb?client_secret=x%2Cy_${secretValue}`;

  const mixedLabels = {
    'link.issue': 'TSK-711',
    'link.url': [
      safeDoc,
      savedSecret,
      safeComma.replace(/[%,]/g, encodeURIComponent),
    ].join(','),
  };

  for (const mismatch of [wrongSecret, wrongFragment]) {
    assert.throws(
      () => editLinks({ labels: mixedLabels }, { remove: [mismatch] }),
      error => error.exitCode === 3 && !error.message.includes(secretValue) && !error.message.includes('docs.example.com'),
      mismatch,
    );
  }

  const afterRemove = editLinks({ labels: mixedLabels }, { remove: [savedSecret] });
  assert.equal(afterRemove['link.issue'], undefined);
  assert.deepEqual(readLinks({ labels: { ...mixedLabels, ...afterRemove } }, 'url').map(link => link.url), [safeDoc, safeComma]);
  assert.ok(!afterRemove['link.url'].includes(secretValue));

  assert.throws(
    () => editLinks({ labels: { ...mixedLabels, ...afterRemove } }, { remove: [savedSecret] }),
    error => error.exitCode === 3 && !error.message.includes(secretValue) && !error.message.includes('docs.example.com'),
  );

  const encodedMixed = {
    'link.url': [safeDoc, commaSecretRaw.replace(/[%,]/g, encodeURIComponent)].join(','),
  };
  assert.throws(
    () => editLinks({ labels: encodedMixed }, { remove: [commaSecretEncoded] }),
    error => error.exitCode === 3 && !error.message.includes(secretValue) && !error.message.includes('docs.example.com'),
  );
  const removedEncoded = editLinks({ labels: encodedMixed }, { remove: [commaSecretRaw.replace('https://docs.example.com', 'HTTPS://DOCS.EXAMPLE.COM')] });
  assert.deepEqual(readLinks({ labels: removedEncoded }, 'url').map(link => link.url), [safeDoc]);

  const onlyRejected = { 'link.url': savedSecret };
  const cleared = editLinks({ labels: onlyRejected }, { remove: [savedSecret] });
  assert.equal(cleared['link.url'], '');
  assert.equal(keptLabels(cleared)['link.url'], undefined);
  assert.equal(storedLinkUrls(cleared), undefined);
  assert.equal(recordLabels({ labels: cleared, link_urls: [safeDoc] })['link.url'], undefined);

  const legacyMixed = {
    'link.issue': `https://linear.app/acme/issue/TSK-711?client_secret=${secretValue},TSK-712`,
  };
  const removedLegacy = editLinks({ labels: legacyMixed }, { remove: [`https://linear.app/acme/issue/TSK-711?client_secret=${secretValue}`] });
  assert.equal(removedLegacy['link.issue'], 'TSK-712');

  const skillText = fs.readFileSync(path.resolve(import.meta.dirname, '../skills/work-tree/SKILL.md'), 'utf8');
  assert.ok(!skillText.includes('node.json'));
  assert.ok(!skillText.includes('control/'));
});

test('JWT scan stays linear on repeated prefixes, removal hides scheme-less URLs, help documents policy, and observe waits on node lock', async () => {
  const repeatedProject = `https://linear.app/acme/project/${'eyJ'.repeat(6000)}-0123456789ab`;
  assert.equal(parseLink('project', repeatedProject).url, repeatedProject);
  assert.equal(readLinks({ labels: { 'link.project': repeatedProject } }, 'project')[0].url, repeatedProject);

  const syntheticJwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJhbGljZSJ9', 'dummySignature12345'].join('.');
  assert.throws(() => parseLink('project', `https://linear.app/acme/project/${syntheticJwt}-0123456789ab`), error => error.exitCode === 2);
  assert.throws(() => parseLink('url', `https://docs.example.com/app#${syntheticJwt}`), error => error.exitCode === 2);
  assert.equal(parseLink('url', 'https://docs.example.com/spec?v=eyJshort.eyJshort.short').url, 'https://docs.example.com/spec?v=eyJshort.eyJshort.short');

  const existing = { 'link.pr': 'acme/shop#41', 'link.issue': 'TSK-711' };
  const secretToken = 'dummy_opaque_val_321';
  for (const raw of [
    `example.com/path?code=${secretToken}`,
    `example.com#section=${secretToken}`,
    `code=${secretToken}`,
    'acme/shop#999',
  ]) {
    assert.throws(
      () => editLinks({ labels: existing }, { remove: [raw] }),
      error => error.exitCode === 3 && !error.message.includes(secretToken) && !error.message.includes('example.com') && !error.message.includes('acme/shop#999'),
      raw,
    );
  }
  assert.equal(editLinks({ labels: existing }, { remove: ['acme/shop#41'] })['link.pr'], '');
  assert.throws(() => editLinks({ labels: existing }, { remove: ['TSK-999'] }), error => error.exitCode === 3 && error.message.includes('TSK-999'));

  const helpText = execFileSync(process.execPath, [HCT, '--help'], { encoding: 'utf8' });
  assert.match(helpText, /認証情報や秘密情報を含み得る URL は登録を拒否/);
  assert.match(helpText, /保存済みの値も一覧・引き継ぎ・復元時には出力しない/);
  assert.match(helpText, /明示登録した Issue があるときは/);

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'hct-observe-lock-'));
  const previousState = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = work;
  try {
    const safeDoc = 'https://docs.example.com/specs/checkout';
    const liveTerminal = terminal('t50', { 'tree.slug': 'shop-api' }, { cwd: work, status: { state: 'idle', app: 'codex', since: '2026-12-26T23:00:00.000Z' } });
    const seed = () => writeRecord(newRecord('shop-api', {
      agent: 'codex',
      cwd: work,
      phase: 'running',
      terminal: { core: 'core-1', address: 't50', created_ms: NOW },
      labels: { 'tree.slug': 'shop-api' },
      link_urls: [safeDoc],
    }));
    const readLive = async () => ({ core: 'core-1', terminal: liveTerminal });

    seed();
    await observe({ core: 'core-1', terminals: [liveTerminal] }, { limit: 2_000, read: readLive });
    assert.equal(readRecord('shop-api').link_urls, undefined);
    assert.equal(recordLabels(readRecord('shop-api'))['link.url'], undefined);

    seed();
    let releaseBrief;
    const heldBrief = new Promise(resolve => { releaseBrief = resolve; });
    const holder = withNode('shop-api', async () => {
      setTimeout(releaseBrief, 80);
      await heldBrief;
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    await observe({ core: 'core-1', terminals: [liveTerminal] }, { limit: 2_000, read: readLive });
    await holder;
    assert.equal(readRecord('shop-api').link_urls, undefined);
    assert.equal(recordLabels(readRecord('shop-api'))['link.url'], undefined);

    seed();
    let releaseLong;
    const heldLong = new Promise(resolve => { releaseLong = resolve; });
    const longHolder = withNode('shop-api', async () => { await heldLong; });
    await new Promise(resolve => setTimeout(resolve, 20));
    const errors = [];
    await observe({ core: 'core-1', terminals: [liveTerminal] }, { limit: 50, onError: error => errors.push(error), read: readLive });
    releaseLong();
    await longHolder;
    assert.equal(errors.length, 1);
    assert.equal(errors[0].busy, true);
  } finally {
    if (previousState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previousState;
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('token boundary preserves ordinary task-management references while rejecting standalone sk- secrets and encoded secret pairs', () => {
  const projectUrl = 'https://linear.app/acme/project/task-management-0123456789ab';
  const prRef = 'acme/task-management-implementation#41';
  const docsUrl = 'https://docs.example.com/task-management-implementation';
  assert.equal(parseLink('project', projectUrl).url, projectUrl);
  assert.equal(parseLink('pr', prRef).ref, prRef);
  assert.equal(parseLink('url', docsUrl).url, docsUrl);

  const savedOrdinary = { 'link.project': projectUrl, 'link.pr': prRef, 'link.url': docsUrl };
  assert.equal(readLinks({ labels: savedOrdinary }, 'project')[0].url, projectUrl);
  assert.equal(readLinks({ labels: savedOrdinary }, 'pr')[0].ref, prRef);
  assert.equal(readLinks({ labels: savedOrdinary }, 'url')[0].url, docsUrl);
  assert.deepEqual(keptLabels(savedOrdinary), savedOrdinary);

  const standaloneSecret = `${'sk-'}${'a'.repeat(24)}`;
  for (const bad of [
    `https://docs.example.com/spec?x=${standaloneSecret}`,
    `https://docs.example.com/${standaloneSecret}`,
    `https://linear.app/acme/project/${standaloneSecret}-0123456789ab`,
  ]) {
    assert.throws(
      () => parseLink('url', bad),
      error => error.exitCode === 2 && !error.message.includes(standaloneSecret),
      bad,
    );
  }

  const secretValue = 'dummy_encoded_secret_987';
  const encodedCases = [
    `https://docs.example.com/app#access_token%3D${secretValue}`,
    `https://docs.example.com/app?x=1%26access_token%3D${secretValue}`,
    `https://docs.example.com/app?x=1%26client_secret%3D${secretValue}`,
    `https://docs.example.com/app#client_secret%3D${secretValue}`,
  ];
  for (const raw of encodedCases) {
    assert.throws(
      () => parseLink('url', raw),
      error => error.exitCode === 2 && !error.message.includes(secretValue) && !error.message.includes('docs.example.com'),
      raw,
    );
    assert.equal(readLinks({ labels: { 'link.url': raw } }, 'url').length, 0, raw);
    assert.equal(keptLabels({ 'link.url': raw })['link.url'], undefined, raw);
    assert.equal(hyperlink('doc', raw.replace('docs.example.com', 'github.com/acme/shop/pull/41')), 'doc', raw);
    assert.throws(
      () => editLinks({ labels: { 'link.url': docsUrl } }, { remove: [raw] }),
      error => error.exitCode === 3 && !error.message.includes(secretValue) && !error.message.includes('docs.example.com'),
      raw,
    );
  }
  assert.throws(
    () => editLinks({ labels: { 'link.url': docsUrl } }, { remove: [`access_token%3D${secretValue}`] }),
    error => error.exitCode === 3 && !error.message.includes(secretValue),
  );

  const malformedSecretCases = [
    `https://github.com/acme/shop#access_token%3D${secretValue}%`,
    `https://github.com/acme/shop#access_token%3D%FF${secretValue}`,
    `https://github.com/acme/shop?x=1%26access_token%3D${secretValue}%`,
    `https://github.com/acme/shop?x=1%26client_secret%3D${secretValue}%FF`,
  ];
  for (const raw of malformedSecretCases) {
    assert.throws(
      () => parseLink('url', raw),
      error => error.exitCode === 2 && !error.message.includes(secretValue) && !error.message.includes('github.com/acme'),
      raw,
    );
    assert.equal(readLinks({ labels: { 'link.url': raw } }, 'url').length, 0, raw);
    assert.equal(keptLabels({ 'link.url': raw })['link.url'], undefined, raw);
    assert.equal(hyperlink('repo', raw), 'repo', raw);
  }
  for (const raw of [`access_token%3D${secretValue}%`, `access_token%3D%FF${secretValue}`]) {
    assert.throws(
      () => editLinks({ labels: { 'link.url': docsUrl } }, { remove: [raw] }),
      error => error.exitCode === 3 && !error.message.includes(secretValue),
      raw,
    );
  }

  const embeddedGhp = `foo_${'ghp_'}${'a'.repeat(36)}`;
  const embeddedGhpUrl = `https://github.com/acme/shop?t=${embeddedGhp}`;
  assert.throws(
    () => parseLink('url', embeddedGhpUrl),
    error => error.exitCode === 2 && !error.message.includes(embeddedGhp),
  );
  assert.equal(hyperlink('repo', embeddedGhpUrl), 'repo');
  assert.equal(keptLabels({ 'link.url': embeddedGhpUrl })['link.url'], undefined);
  assert.equal(parseLink('url', 'https://docs.example.com/risk-management-implementation').url, 'https://docs.example.com/risk-management-implementation');
});
