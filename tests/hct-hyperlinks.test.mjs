import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildBoard, serializeNode } from '../src/board.mjs';
import { hyperlink, markReference, referenceUrl, seal, supportsLinks, trustedUrl } from '../src/hyperlinks.mjs';
import { plainText } from '../src/layout.mjs';
import { indexTargets } from '../src/sections.mjs';
import { editLinks, issuesInText, parseLink, readLinks } from '../src/links.mjs';
import { boardSpec, detailSpec, loadCatalog, validateSpec } from '../src/spec.mjs';
import { fit, pad, unlinked, width } from '../src/text.mjs';
import { buildWait } from '../src/waits.mjs';
import { layoutRows } from './hct-rows.mjs';

const NOW = new Date(2026, 11, 25, 12, 0).getTime();
const PULL = 'https://github.com/acme/shop/pull/41';
const ESC = '\u001b';
const OPEN = /\u001b\]8;;([^\u001b]*)\u001b\\/g;
const urlsOf = text => [...text.matchAll(OPEN)].map(([, url]) => url).filter(Boolean);

function assertClosed(text) {
  let open = false;
  for (const [, url] of text.matchAll(OPEN)) {
    assert.equal(Boolean(url), !open, JSON.stringify(text));
    open = Boolean(url);
  }
  assert.equal(open, false, JSON.stringify(text));
  assert.doesNotMatch(unlinked(text), /[\u0000-\u001f\u007f-\u009f]/);
}

test('only addresses of known services become links', () => {
  for (const url of [PULL, 'https://linear.app/acme/issue/TSK-1', 'https://acme.slack.com/archives/C1/p1700000000123456?thread_ts=1', 'https://acme.enterprise.slack.com/archives/C1/p1']) assert.equal(trustedUrl(url), url);
  for (const url of [
    null, '', 'http://github.com/a/b', 'https://example.com/', 'https://github.com.evil.test/', 'https://evil.test/github.com/', 'https://user@github.com/', 'https://github.com:8443/',
    'https://slack.com.evil.test/x', 'https://evil.test#.slack.com/', 'javascript:alert(1)', 'file:///etc/passwd', `https://github.com/${'a'.repeat(3_000)}`,
  ]) assert.equal(trustedUrl(url), null, String(url));
  assert.equal(trustedUrl('https://linear.app/acme/project/決済-0123456789ab'), 'https://linear.app/acme/project/%E6%B1%BA%E6%B8%88-0123456789ab');
  assert.doesNotMatch(hyperlink('x', `${PULL}${ESC}\\${ESC}]0;title\u0007`), /\u0007|\]0;/);
  assert.equal(hyperlink('x', 'https://example.com'), 'x');
  assert.equal(hyperlink('', PULL), '');
});

test('references become addresses without guessing', () => {
  const known = new Map([['TSK', new Set(['acme'])], ['OPS', new Set(['acme', 'beta'])]]);
  for (const [ref, url] of [
    ['pr:acme/shop#41', PULL], ['run:acme/shop#7', 'https://github.com/acme/shop/actions/runs/7'], ['commit:acme/shop@0123abc', 'https://github.com/acme/shop/commit/0123abc'],
    ['branch:acme/shop@fix/a b#1', 'https://github.com/acme/shop/tree/fix/a%20b%231'], ['release:acme/shop@v1/2', 'https://github.com/acme/shop/releases/tag/v1%2F2'], ['release:acme/shop@v1.*', 'https://github.com/acme/shop/releases'],
    ['issue:beta/TSK-1', 'https://linear.app/beta/issue/TSK-1'], ['issue:TSK-1', 'https://linear.app/acme/issue/TSK-1'], ['issue:OPS-1', null], ['issue:NEW-1', null],
    ['branch:acme/shop@../../evil/x', null], ['pr:acme/..#1', null], ['pr:acme/shop#x', null], ['slack:C1/1', null], ['work:api', null], ['', null],
  ]) assert.equal(referenceUrl(ref, known), url, ref);
});

test('a link covers a whole reference and never a part of a longer one', () => {
  const api = 'https://github.com/acme/api/pull/9';
  const issue = 'https://linear.app/acme/issue/TSK-71';
  const mark = (text, ref, url) => markReference(text, ref, url, (label, to) => `<${label}|${to}>`);
  for (const [text, ref, url, expected] of [
    ['acme/api#90 の後続', 'pr:acme/api#9', api, 'acme/api#90 の後続'],
    ['acme/api#90 と acme/api#9 の後続', 'pr:acme/api#9', api, `acme/api#90 と <acme/api#9|${api}> の後続`],
    ['my-acme/api#9', 'pr:acme/api#9', api, 'my-acme/api#9'], ['TSK-711 の後続', 'issue:TSK-71', issue, 'TSK-711 の後続'], ['XTSK-71', 'issue:TSK-71', issue, 'XTSK-71'],
    ['TSK-71の後続', 'issue:acme/TSK-71', issue, `<TSK-71|${issue}>の後続`], ['（acme/api#9）', 'pr:acme/api#9', api, `（<acme/api#9|${api}>）`],
    ['acme/api#9.', 'pr:acme/api#9', api, `<acme/api#9|${api}>.`], ['pr:acme/api#9', 'pr:acme/api#9', api, `<pr:acme/api#9|${api}>`],
    ['acme/lib@v2.0.1', 'release:acme/lib@v2.0', PULL, 'acme/lib@v2.0.1'], ['acme/lib@v2.*', 'release:acme/lib@v2', PULL, 'acme/lib@v2.*'], ['acme/lib@v2.*', 'release:acme/lib@v2.*', PULL, `<acme/lib@v2.*|${PULL}>`],
    ['acme/api#10 の後続', 'pr:acme/api#9', api, 'acme/api#10 の後続'], ['beta/api#9 の後続', 'pr:acme/api#9', api, 'beta/api#9 の後続'], ['#9 の後続', 'pr:acme/api#9', api, '#9 の後続'],
    ['acme/api#10 と acme/api#9', 'pr:acme/api#9', api, `acme/api#10 と <acme/api#9|${api}>`], ['OPS-2 の後続', 'pr:acme/api#9', api, 'OPS-2 の後続'], ['beta/TSK-71', 'issue:acme/TSK-71', issue, 'beta/TSK-71'],
    ['後続の作業', 'pr:acme/api#9', api, `<後続の作業|${api}>`],
  ]) assert.equal(mark(text, ref, url), expected, text);
});

test('cutting and padding keep links closed and measure only the text', () => {
  const text = `${hyperlink('購入画面', PULL)} と ${hyperlink('shop#41', PULL)}`;
  assert.equal(width(text), 19);
  for (let limit = 0; limit <= 20; limit += 1) {
    const cut = fit(text, limit);
    assertClosed(cut);
    assert.equal(unlinked(cut), fit(unlinked(text), limit));
    assert.equal(unlinked(pad(text, limit)), pad(unlinked(text), limit));
  }
  const hostile = `a${ESC}]8;;https://evil.test${ESC}\\b${ESC}]8;;${ESC}\\${ESC}[31m\u0007${hyperlink('c', PULL)}\u009b`;
  assert.deepEqual([unlinked(seal(hostile)), urlsOf(seal(hostile))], ['abc', [PULL]]);
  assertClosed(seal(`${ESC}]8;;${PULL}${ESC}\\never closed`));
});

test('terminals without links, pipes and the switch get plain text', () => {
  const tty = { isTTY: true };
  assert.equal(supportsLinks(tty, { TERM: 'xterm-256color' }), true);
  assert.equal(supportsLinks({}, { TERM: 'xterm', HCT_HYPERLINKS: '1' }), false);
  for (const env of [{ TERM: 'dumb' }, { TERM: 'linux' }, {}, { TERM: 'xterm', TERM_PROGRAM: 'Apple_Terminal' }, { TERM: 'xterm', HCT_HYPERLINKS: '0' }, { TERM: 'xterm', HCT_HYPERLINKS: 'off' }]) assert.equal(supportsLinks(tty, env), false);
  assert.equal(supportsLinks(tty, { TERM: 'dumb', HCT_HYPERLINKS: '1' }), true);
});

test('an issue linked by address keeps its workspace in a label older versions can read', () => {
  const labels = options => editLinks({ labels: options.before ?? {} }, options)['link.issue'];
  assert.equal(labels({ issue: ['https://linear.app/Acme/issue/tsk-711/title'] }), 'https://linear.app/acme/issue/TSK-711');
  assert.equal(labels({ before: { 'link.issue': 'TSK-711,OPS-1' }, issue: ['https://linear.app/acme/issue/TSK-711'] }), 'https://linear.app/acme/issue/TSK-711,OPS-1');
  assert.equal(labels({ before: { 'link.issue': 'https://linear.app/acme/issue/TSK-711' }, issue: ['TSK-711'] }), 'https://linear.app/acme/issue/TSK-711');
  assert.equal(labels({ before: { 'link.issue': 'https://linear.app/acme/issue/TSK-711,OPS-1' }, remove: ['TSK-711'] }), 'OPS-1');
  assert.deepEqual(readLinks({ labels: { 'link.issue': 'TSK-1' } }, 'issue'), [{ ref: 'TSK-1', url: null }]);
  assert.deepEqual(parseLink('issue', 'https://linear.app/acme/issue/TSK-1/x'), { ref: 'TSK-1', url: 'https://linear.app/acme/issue/TSK-1' });
  assert.deepEqual(issuesInText('https://linear.app/Acme/issue/TSK-1 linear.app/beta/issue/OPS-2/x').workspaces, ['acme/TSK', 'beta/OPS']);
});

test('issues with the same key in two workspaces are kept apart', () => {
  const [acme, beta] = ['acme', 'beta'].map(workspace => `https://linear.app/${workspace}/issue/TSK-7`);
  const labels = (before, options) => editLinks({ labels: { 'link.issue': before } }, options)['link.issue'];
  const urls = value => readLinks({ labels: { 'link.issue': value } }, 'issue').map(({ url }) => url);
  assert.equal(labels('', { issue: [acme, beta] }), `${acme},${beta}`);
  assert.equal(labels(beta, { issue: [acme] }), `${beta},${acme}`);
  assert.deepEqual(urls(`${acme},${beta}`), [acme, beta]);
  assert.deepEqual(urls(`TSK-7,${acme}`), [acme]);
  assert.deepEqual(urls(`TSK-7,${acme},${beta}`), [null, acme, beta]);
  assert.equal(labels(`${acme},${beta}`, { remove: [acme] }), beta);
  assert.equal(labels(`TSK-7,${acme},${beta}`, { remove: [acme] }), `TSK-7,${beta}`);
  assert.throws(() => labels(`${acme},${beta}`, { remove: ['TSK-7'] }), /URL で指定する/);
});

const session = (address, slug, labels = {}) => ({
  address, name: slug, parent: null, state: 'live', cwd: '/w', labels: { 'tree.slug': slug, ...labels }, status: { state: 'idle', app: 'codex' }, status_ms: NOW - 60_000, created_ms: NOW,
});
let serial = 0;
const wait = (kind, reference, slug, options = {}) => {
  serial += 1;
  return { ...buildWait({ kind, reference, instruction: '続き', slug, now: new Date(NOW - 1000), ...options }), wait_id: `me/${slug}/${kind}-w${serial}`, owner: 'me' };
};
const board = (terminals, waits = [], facts = null) => buildBoard({ terminals, waits, facts, now: NOW, me: 'me' });
const issueUrls = result => result.roots.map(node => node.links.issue[0].url);

test('the workspace of an issue comes from known addresses only', () => {
  const plain = session('t1', 'a', { 'link.issue': 'TSK-1' });
  const linked = url => session('t2', 'b', { 'link.issue': url });
  const body = (...workspaces) => new Map([['t1', { status: 'known', prs: [{ ref: 'acme/shop#1', url: PULL, state: 'OPEN', issues: { supported: [], bare: [], teams: [], workspaces } }] }]]);
  const acme = 'https://linear.app/acme/issue/TSK-1';
  assert.deepEqual(issueUrls(board([plain])), [null]);
  assert.deepEqual(issueUrls(board([plain], [wait('work', 'https://linear.app/acme/issue/TSK-9', 'a')])), [acme]);
  assert.deepEqual(issueUrls(board([plain], [], body('acme/TSK'))), [acme]);
  assert.deepEqual(issueUrls(board([plain], [], body('acme/OPS'))), [null]);
  assert.deepEqual(issueUrls(board([plain], [], body('acme/TSK', 'beta/TSK'))), [null]);
  assert.deepEqual(issueUrls(board([session('t1', 'a', { 'link.issue': 'TSK-1', 'link.project': 'https://linear.app/acme/project/x-0123456789ab' })])), [acme]);
  const beta = 'https://linear.app/beta/issue/TSK-7';
  assert.deepEqual(issueUrls(board([plain, linked(beta)])), ['https://linear.app/beta/issue/TSK-1', beta]);
  assert.deepEqual(issueUrls(board([plain, linked(beta)], [], body('acme/TSK'))), [null, beta]);
  assert.equal(serializeNode(board([plain], [], body('acme/TSK')).roots[0]).links.issue[0].url, acme);
});

test('a planned time stays with the session it was registered for', () => {
  const here = { core: 'c1', terminal: 't1', created_ms: NOW };
  const shown = destination => board([session('t1', 'a')], [wait('time', new Date(NOW + 3_600_000).toISOString(), 'a', { resume: true, destination })]);
  for (const destination of [here, undefined]) assert.equal(shown(destination).roots[0].waits.length, 1);
  for (const destination of [{ ...here, created_ms: NOW - 1 }, { ...here, terminal: 't9' }]) {
    const result = shown(destination);
    assert.equal(result.roots[0].waits.length, 0);
    const [item] = result.items.filter(entry => entry.wait);
    assert.deepEqual([item.wait.absent, item.address ?? null], [true, null]);
  }
});

const PROJECT = 'https://linear.app/acme/project/%E8%B3%BC%E5%85%A5%E7%94%BB%E9%9D%A2-0123456789ab';
const everything = () => board([
  session('t1', 'pay-api', { 'link.pr': 'acme/pay#41', 'link.issue': 'https://linear.app/acme/issue/PAY-12', 'link.project': PROJECT }), session('t2', 'web-checkout'), session('t3', 'help-docs'),
], [
  wait('pr', 'acme/pay#41', 'web-checkout'), wait('work', 'PAY-12', 'help-docs'), wait('release-tag', 'acme/lib@v2.0.0', 'help-docs'), wait('ci', 'https://github.com/acme/pay/actions/runs/7', 'help-docs'),
  wait('slack', 'https://acme.slack.com/archives/C0123ABC/p1700000000123456', 'web-checkout', { title: '返信待ち' }), wait('review', 'https://example.com/spec', 'help-docs'),
  wait('release-tag', 'acme/lib@v9', 'pay-api'), wait('release-tag', 'acme/lib@v9', 'web-checkout'),
]);

test('links change neither the text nor the width of any row', () => {
  const result = everything();
  for (const cols of [40, 80, 130]) {
    const plain = layoutRows(result, { cols, now: NOW });
    const linked = layoutRows(result, { cols, now: NOW, links: true });
    assert.deepEqual(linked.map(row => ({ ...row, label: unlinked(row.label) })), plain);
    for (const { label } of linked) {
      assertClosed(label);
      assert.ok(width(label) <= cols, label);
    }
    for (const { label } of plain) assert.doesNotMatch(label, /\u001b/);
  }
  const rows = layoutRows(result, { cols: 130, now: NOW, links: true }).map(row => row.label).join('\n');
  assert.deepEqual([...new Set(urlsOf(rows))].sort(), [
    'https://acme.slack.com/archives/C0123ABC/p1700000000123456', 'https://github.com/acme/lib/releases/tag/v2.0.0', 'https://github.com/acme/lib/releases/tag/v9', 'https://github.com/acme/pay/actions/runs/7',
    'https://github.com/acme/pay/pull/41', 'https://linear.app/acme/issue/PAY-12', PROJECT,
  ]);
  assert.doesNotMatch(plainText(result, { cols: 130, now: NOW, errors: {} }), /\u001b/);
  assert.equal(unlinked(plainText(result, { cols: 130, now: NOW, errors: {}, links: true })), plainText(result, { cols: 130, now: NOW, errors: {} }));
});

test('a title that names another reference is not linked to the awaited one', () => {
  const result = board([session('t1', 'web')], [wait('pr', 'acme/api#9', 'web', { title: 'acme/api#90 の後続' })]);
  const row = layoutRows(result, { cols: 100, now: NOW, links: true })[0].label;
  assert.match(row, /acme\/api#90 の後続/);
  assert.deepEqual(urlsOf(row), []);
  assert.deepEqual(new Set(urlsOf(Object.values(detailSpec(result.items[0], { cols: 100, now: NOW, links: true }).elements).map(({ props }) => props.value ?? '').join())), new Set(['https://github.com/acme/api/pull/9']));
});

test('the detail links its references and still shows the address', async () => {
  const catalog = await loadCatalog();
  const result = everything();
  validateSpec(boardSpec(result, { rows: 40, cols: 80, now: NOW, links: true }), catalog);
  for (const target of indexTargets(result).values()) {
    for (const cols of [40, 80]) {
      const { elements } = validateSpec(detailSpec(target, { cols, now: NOW, links: true }), catalog);
      const { elements: before } = detailSpec(target, { cols, now: NOW });
      for (const [id, { props }] of Object.entries(elements)) {
        for (const name of ['text', 'value'].filter(key => typeof props[key] === 'string')) {
          assertClosed(props[name]);
          assert.equal(unlinked(props[name]), before[id].props[name]);
        }
      }
    }
  }
  const item = result.items.find(({ wait: found }) => found?.kind === 'pr');
  const shown = JSON.stringify(detailSpec(item, { cols: 100, now: NOW }));
  assert.match(shown, /"URL","value":"https:\/\/github\.com\/acme\/pay\/pull\/41"/);
  assert.match(JSON.stringify(detailSpec(indexTargets(result).get('n:t1'), { cols: 100, now: NOW })), /"URL","value":"https:\/\/github\.com\/acme\/pay\/pull\/41"/);
});
