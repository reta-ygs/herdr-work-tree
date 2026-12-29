import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildBoard, hideUnmanaged } from '../src/board.mjs';
import { endingPrompt, endingText } from '../src/end.mjs';
import { editLinks } from '../src/links.mjs';
import { actionsFor, promptFor } from '../src/reply.mjs';
import { buildPromptPayload, buildSnapshot } from '../src/view-model.mjs';
import { NOW, reviewBoard, sampleBoard } from './hct-view-sample.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function findViewBin() {
  if (process.env.HCT_VIEW && fs.existsSync(process.env.HCT_VIEW)) return process.env.HCT_VIEW;
  const debugBin = path.resolve(HERE, '../hct-view/target/debug/hct-view');
  if (fs.existsSync(debugBin)) return debugBin;
  const releaseBin = path.resolve(HERE, '../hct-view/target/release/hct-view');
  if (fs.existsSync(releaseBin)) return releaseBin;
  return null;
}

function questionBoard() {
  return buildBoard({
    terminals: [
      { address: 't1', created_ms: 1000, state: 'live', cwd: '/w/shop', status: { app: 'codex', state: 'idle' }, labels: { 'tree.slug': 'pay-api', 'tree.title': '決済サービスの二重請求を直す' }, status_ms: NOW - 3_600_000 },
    ],
    waits: [
      {
        wait_id: 'me/pay-api/question-11112222',
        owner: 'me',
        state: 'waiting',
        title: 'タイムアウト時に自動再試行しますか？',
        waiting_for: { event: 'question.answered', ref: 'question:タイムアウト時に自動で再試行するか、手動再送にするか選んでください。', actor: 'human' },
        then: { target: 'session:pay-api', mode: 'propose', instruction: '回答に沿って実装する' },
        ext: { tool: 'hct', kind: 'question', options: ['自動再試行する', '手動再送にする'], destination: { terminal: 't1', created_ms: 1000 } },
        created_at: new Date(NOW - 3_600_000).toISOString(),
      },
    ],
    now: NOW,
    me: 'me',
  });
}

test('buildSnapshot prioritizes actionable work and includes details, dependencies and unique shortcuts', () => {
  const board = hideUnmanaged(sampleBoard());
  const { snapshot, targets } = buildSnapshot(board, { revision: 3, now: NOW });
  assert.equal(snapshot.revision, 3);
  assert.deepEqual(snapshot.tabs.map(t => t.id), ['work', 'questions', 'dependencies', 'tree']);

  const work = snapshot.tabs[0];
  assert.deepEqual(
    work.sections.filter(s => s.title).map(s => s.title),
    ['あなたの番 4', '再開できる 1', '止まっている 2', '待っている 4', '動いている 1'],
  );

  const userItems = work.sections[0].items;
  const pay = userItems.find(item => item.address === 't2');
  assert.ok(pay);
  assert.equal(pay.is_actionable, true);
  assert.ok(pay.detail);
  assert.ok(pay.detail.lines.some(line => line.label === '止めている作業'));
  assert.ok(pay.detail.lines.some(line => line.label === '開く' && line.value === 'hc attach t2'));

  const reviewEntry = userItems.find(item => item.address === 't4');
  assert.ok(reviewEntry);
  assert.ok(reviewEntry.detail.actions.some(a => a.kind === 'approve' && a.shortcut === 'a'));
  assert.ok(reviewEntry.detail.actions.some(a => a.kind === 'changes' && a.shortcut === 'c'));
  const reviewShortcuts = reviewEntry.detail.actions.map(a => a.shortcut).filter(Boolean);
  assert.equal(new Set(reviewShortcuts).size, reviewShortcuts.length);

  const qSnap = buildSnapshot(questionBoard(), { now: NOW }).snapshot;
  const qItem = qSnap.tabs[0].sections[0].items[0];
  const qShortcuts = qItem.detail.actions.map(a => a.shortcut).filter(Boolean);
  assert.equal(new Set(qShortcuts).size, qShortcuts.length);
  assert.ok(qShortcuts.includes('1'));
  assert.ok(qShortcuts.includes('2'));
  assert.ok(qShortcuts.includes('r'));
  assert.ok(qShortcuts.includes('d'));

  assert.ok(targets.has(pay.key));
  assert.ok(snapshot.tabs[1].sections.length > 0);
  assert.ok(snapshot.tabs[2].sections.length > 0);
  assert.ok(snapshot.tabs[3].sections.length > 0);
});

test('buildPromptPayload maps reply, dismiss, and close confirmation modes cleanly', () => {
  const board = reviewBoard();
  const { targets } = buildSnapshot(board, { now: NOW });
  const target = [...targets.values()].find(t => t.node?.address);
  assert.ok(target);
  const actions = actionsFor(target);
  const approve = actions.find(a => a.outcome === 'approved');
  const changes = actions.find(a => a.outcome === 'changes');
  const live = () => ({ terminals: [{ address: target.address, created_ms: target.node.created, status: { state: 'idle' } }], waits: [] });

  const approvePayload = buildPromptPayload('req-1', promptFor(approve, approve.item, live));
  assert.equal(approvePayload.mode, 'input');
  assert.equal(approvePayload.required, false);

  const changesPayload = buildPromptPayload('req-2', promptFor(changes, changes.item, live), { draft: '確認事項' });
  assert.equal(changesPayload.mode, 'input');
  assert.equal(changesPayload.required, true);
  assert.equal(changesPayload.initial_text, '確認事項');

  const fakePlan = {
    name: 'pay-api',
    title: '決済修正',
    identity: { address: 't2', created_ms: 1000, app: 'codex', isSeat: true, slug: 'pay-api' },
    closing: { isCandidate: true, reason: 'PR はすべてマージ済み', remaining: [], unconfirmed: [] },
    jobs: [],
    resume: { command: 'codex resume abc', reason: '', caution: '' },
  };
  const closeOptions = endingPrompt(fakePlan, () => ({ terminals: [{ address: 't2', created_ms: 1000, status: { state: 'idle' } }] }));
  const closePayload = buildPromptPayload('req-3', closeOptions, { isClose: true, fixedBody: endingText(fakePlan) });
  assert.equal(closePayload.mode, 'close_confirm');
  assert.match(closePayload.fixed_body, /閉じてよい理由: PR はすべてマージ済み/);
  assert.match(closePayload.fixed_body, /続けるとき: codex resume abc/);
});

test('hct-view binary renders sample and question boards cleanly in wide, narrow and NO_COLOR modes', () => {
  const bin = findViewBin();
  assert.ok(bin, 'hct-view binary should exist');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hct-view-test-'));
  const sampleFile = path.join(dir, 'sample.json');
  const questionFile = path.join(dir, 'question.json');
  fs.writeFileSync(sampleFile, JSON.stringify(buildSnapshot(hideUnmanaged(sampleBoard()), { revision: 1, now: NOW }).snapshot));
  fs.writeFileSync(questionFile, JSON.stringify(buildSnapshot(questionBoard(), { revision: 1, now: NOW }).snapshot));
  try {
    const wide = execFileSync(bin, ['--snapshot', sampleFile, '--dump', '130x32'], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
    assert.match(wide, /あなたの番 4/);
    assert.match(wide, /\[作業 12\]/);
    assert.match(wide, /詳細・次の操作/);
    assert.match(wide, /止めている作業/);
    assert.match(wide, /hc attach t2/);

    const qWide = execFileSync(bin, ['--snapshot', questionFile, '--dump', '130x32'], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
    assert.match(qWide, /操作（キーで即実行/);
    assert.match(qWide, /\[1\] 自動再試行する/);
    assert.match(qWide, /\[2\] 手動再送にする/);
    assert.match(qWide, /\[r\] 文章で答える/);

    const narrow = execFileSync(bin, ['--snapshot', questionFile, '--dump', '76x24'], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
    assert.match(narrow, /一覧 \(1\)/);
    assert.match(narrow, /詳細・次の操作/);
    assert.match(narrow, /\[1\] 自動再試行する/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildSnapshot deduplicates link.url entries and scopes links per detail line', () => {
  const board = buildBoard({
    terminals: [
      {
        address: 't1',
        created_ms: 1000,
        state: 'live',
        cwd: '/w/shop',
        status: { app: 'codex', state: 'idle' },
        labels: {
          'tree.slug': 'pay-api',
          'tree.title': 'URL重複検証',
          ...editLinks({}, {
            url: [
              'https://linear.app/acme/issue/OPS-7',
              'https://github.com/acme/shop/pull/41',
              'https://example.com/docs/spec',
            ],
          }),
        },
        status_ms: NOW - 60_000,
      },
    ],
    waits: [],
    now: NOW,
    me: 'me',
  });
  const { snapshot } = buildSnapshot(board, { revision: 1, now: NOW, links: true });
  const item = snapshot.tabs[0].sections[0].items[0];
  const urlLines = item.detail.lines.filter(line => line.label === 'URL');
  assert.equal(urlLines.length, 1);
  assert.match(urlLines[0].value, /https:\/\/linear\.app\/acme\/issue\/OPS-7/);
  assert.match(urlLines[0].value, /https:\/\/github\.com\/acme\/shop\/pull\/41/);
  assert.match(urlLines[0].value, /https:\/\/example\.com\/docs\/spec/);
  assert.deepEqual(
    urlLines[0].links.map(l => l.url),
    ['https://linear.app/acme/issue/OPS-7', 'https://github.com/acme/shop/pull/41'],
  );
  const nonUrlLinks = item.detail.lines.filter(line => line.label !== 'URL').flatMap(line => line.links);
  assert.equal(nonUrlLinks.length, 0);
});

test('buildSnapshot shows wait details before non-candidate closing warnings', () => {
  const board = buildBoard({
    terminals: [
      {
        address: 't1',
        created_ms: 1000,
        state: 'live',
        cwd: '/w/shop',
        status: { app: 'claude', state: 'idle' },
        labels: { 'tree.slug': 'gate', 'tree.title': '門の作業' },
        status_ms: NOW - 60_000,
      },
    ],
    waits: [
      {
        wait_id: 'a/work-11111111',
        state: 'waiting',
        created_at: new Date(NOW - 30_000).toISOString(),
        waiting_for: { any: [{ event: 'work.done', ref: 'work:lead' }] },
        then: { target: 'session:gate', instruction: 'leadの後の手順' },
        ext: { tool: 'hct', kind: 'work', title: 'leadの作業', destination: { terminal: 't1', created_ms: 1000 } },
      },
    ],
    now: NOW,
    me: 'me',
  });
  board.roots[0].closing = {
    isCandidate: false,
    basis: '',
    remaining: [{ text: '終わっていない待ちが 1件: leadの作業' }],
    unconfirmed: [{ text: '作業が終わったか' }],
  };
  const { snapshot } = buildSnapshot(board, { revision: 1, now: NOW });
  const lines = snapshot.tabs[0].sections[0].items[0].detail.lines;
  const waitIdx = lines.findIndex(line => line.label === '終わったら' && line.value === 'leadの後の手順');
  const closingIdx = lines.findIndex(line => line.label === '閉じる前に残っているもの');
  assert.ok(waitIdx >= 0);
  assert.ok(closingIdx >= 0);
  assert.ok(waitIdx < closingIdx);
});

test('buildSnapshot preserves pinned wait numbering when an earlier wait finishes while detail is open', () => {
  const board = buildBoard({
    terminals: [
      {
        address: 't1',
        created_ms: 1000,
        state: 'live',
        cwd: '/w/shop',
        status: { app: 'claude', state: 'idle' },
        labels: { 'tree.slug': 'spare', 'tree.title': '予備の作業' },
        status_ms: NOW - 60_000,
      },
    ],
    waits: [
      {
        wait_id: 'me/review-22222222',
        owner: 'me',
        state: 'waiting',
        title: '扉の色',
        created_at: new Date(NOW - 20_000).toISOString(),
        waiting_for: { event: 'review.approved', ref: 'review:扉の色', actor: 'human' },
        then: { target: 'session:spare', instruction: '扉の色を反映' },
        ext: { tool: 'hct', kind: 'review', destination: { terminal: 't1', created_ms: 1000 } },
      },
    ],
    now: NOW,
    me: 'me',
  });
  const openDetail = { key: 'e:session:spare', order: ['me/review-11111111', 'me/review-22222222'] };
  const { snapshot } = buildSnapshot(board, { revision: 1, now: NOW, openDetail });
  const item = snapshot.tabs[0].sections[0].items[0];
  assert.ok(item.detail.lines.some(line => line.label === '確認してほしいこと 2/2' && line.value === '扉の色'));
  assert.ok(item.detail.actions.some(action => action.label === '承認する 2/2: 扉の色'));
});
