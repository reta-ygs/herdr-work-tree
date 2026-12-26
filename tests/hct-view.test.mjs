import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildBoard, hideUnmanaged, serializeNode, serializeWait } from '../src/board.mjs';
import { GROUPS, buildEntries } from '../src/entries.mjs';
import { editLinks } from '../src/links.mjs';
import { plainText } from '../src/layout.mjs';
import { buildQuery, choosePullRequests } from '../src/lookup.mjs';
import { keptLabels } from '../src/nodes.mjs';
import { createPrompt } from '../src/prompt.mjs';
import { actionsFor, askedIn, perform, promptFor } from '../src/reply.mjs';
import { entryLines, followTarget, indexTargets, isOnTab } from '../src/sections.mjs';
import { boardSpec, detailSpec, loadCatalog, validateSpec } from '../src/spec.mjs';
import { width } from '../src/text.mjs';
import { buildWait } from '../src/waits.mjs';
import { describeCursor, moveCursor } from './hct-cursor.mjs';
import { visible } from './hct-rows.mjs';
import { APPROVALS, NOW, UNREADABLE, reviewBoard, reviewWaits, sampleBoard } from './hct-view-sample.mjs';

const catalog = await loadCatalog();
const board = hideUnmanaged(sampleBoard());
const entries = buildEntries(board, NOW);
const entry = address => entries.find(found => found.address === address);
const textOf = lines => lines.map(spans => spans.map(({ text }) => text).join(''));
const listOf = (spec, name = 'work') => spec.elements[`list-${name}`].props.sections;
const draw = (options, source = board) => validateSpec(boardSpec(source, { rows: 45, cols: 160, now: NOW, ...options }), catalog);

test('one entry stands for each session, grouped by what the user has to do', () => {
  const groups = Object.fromEntries(Object.keys(GROUPS).map(group => [group, entries.filter(found => found.group === group).map(({ name }) => name).sort()]));
  assert.deepEqual(groups, {
    user: ['infra-logs', 'invoice-close', 'pay-api', 'return-rules'], resumable: ['mail-template'], stopped: ['report-batch', 'search-index'],
    waiting: ['coord', 'help-docs', 'stock-sync', 'web-checkout'], running: ['mobile'], closable: [], rest: [],
  });
  assert.equal(new Set(entries.map(({ key }) => key)).size, entries.length);
  assert.deepEqual(entry('t4').items.map(({ wait }) => wait.kind), ['review', 'review']);
  assert.match(entry('t4').reason, /^確認が 2件: 日をまたいだ返品.* ／ 返品理由/);
  const all = buildEntries(sampleBoard(), NOW);
  assert.deepEqual(all.filter(({ group }) => group === 'rest').map(({ address }) => address), ['t13', 't14']);
});

test('a session that works again is not asked about, and says what else it waits for', () => {
  const terminals = [{ address: 't1', state: 'live', labels: { 'tree.slug': 'api' }, status: { state: 'working', app: 'codex', msg: '直している' }, status_ms: NOW }];
  const waits = [{ wait_id: 'me/x/1', owner: 'me', state: 'waiting', title: '返信', waiting_for: { event: 'x', ref: 'x:y' }, then: { target: 'session:api' } }];
  const [found] = buildEntries(buildBoard({ terminals, waits, now: NOW, me: 'me' }), NOW);
  assert.deepEqual([found.group, found.reason, found.more], ['running', '作業中: 直している', 1]);
});

test('the title comes from the best source that exists and names it', () => {
  assert.deepEqual(['t3', 't2', 't6', 't5', 't10'].map(address => [entry(address).title, entry(address).titleSource]), [
    ['請求書の締め日を取引先ごとに変えられるようにする', 'registered'], ['決済サービスの応答が遅いときに二重請求になる問題を直す', 'pr'], ['購入画面の改善', 'project'],
    ['監査ログの保存期間を 1 年に延ばす', 'terminal'], ['report-batch', 'name'],
  ]);
  const titled = (screen, extra = {}) => buildBoard({ terminals: [{ address: 't1', state: 'live', title: screen, cwd: '/w/shop', status: { app: 'claude', state: 'idle' }, labels: { 'tree.slug': 'api' }, ...extra }], waits: [], now: NOW }).roots[0];
  for (const useless of ['✳ Claude Code', 'claude', 'shop', 'api', 'me@host: ~/w', '~/w/shop の中', '/w/shop', 'zsh', '⠋ shop', '']) assert.equal(titled(useless).titleSource, 'name', useless);
  assert.equal(titled('✳ Fix the parser').title, 'Fix the parser');
  const json = serializeNode(titled('✳ 締め日を直す'));
  assert.deepEqual([json.title, json.title_source], ['締め日を直す', 'terminal']);
  assert.ok(!('isTitled' in serializeWait(board.items.find(({ wait }) => wait).wait)));
  assert.match(plainText(board, { cols: 120, now: NOW, errors: {} }), /pay-api[^\n]*\n {6}決済サービスの応答が遅い/);
});

test('a wait title names the work only when somebody wrote it', () => {
  const wait = title => ({
    wait_id: 'me/api/ci-1', owner: 'me', state: 'waiting', title, waiting_for: { event: 'ci.passed', ref: 'pr:acme/shop#1', actor: 'external' }, then: { target: 'session:api' }, ext: { tool: 'hct', kind: 'ci' },
  });
  const titled = title => buildEntries(buildBoard({ terminals: [], waits: [wait(title)], now: NOW, me: 'me' }), NOW)[0];
  assert.deepEqual([titled('配布の確認').title, titled('配布の確認').titleSource], ['配布の確認', 'wait']);
  assert.deepEqual([titled('pr:acme/shop#1').title, titled('pr:acme/shop#1').titleSource], ['api', 'name']);
});

test('a title is kept as a label, survives a rebuilt seat and can be cleared', () => {
  const terminal = { labels: { 'link.pr': 'acme/shop#1' } };
  assert.deepEqual(editLinks(terminal, { title: ' 締め日を\n直す ' }), { 'tree.title': '締め日を 直す' });
  assert.deepEqual(editLinks(terminal, { title: '' }), { 'tree.title': '' });
  assert.throws(() => editLinks(terminal, { title: 'あ'.repeat(101) }), /--title/);
  assert.deepEqual(keptLabels({ 'tree.title': '題名', 'seat.launch': 'x' }), { 'tree.title': '題名' });
});

test('the pull request title comes with the lookup that is made anyway', () => {
  const target = { owner: 'acme', name: 'shop', head: 'acme', branch: 'x' };
  assert.match(buildQuery([target]).query, /nodes \{ url title state/);
  const node = { url: 'https://github.com/acme/shop/pull/1', title: '直す\u001b[31m', state: 'OPEN', body: '', isCrossRepository: false };
  assert.equal(choosePullRequests(target, { pullRequests: { nodes: [node] } })[0].title, '直す');
});

test('the list says what, why and since when, without wait IDs or raw references', () => {
  const spec = draw({ cols: 80, rows: 24 });
  const sections = listOf(spec);
  assert.deepEqual(sections.filter(({ title }) => title).map(({ title }) => title[0].text), ['あなたの番 4', '再開できる 1', '止まっている 2', '待っている 4', '動いている 1']);
  const lines = sections.flatMap(section => section.entries.flatMap(found => textOf(found.lines))).join('\n');
  assert.doesNotMatch(lines, /aaaa2222|cccc4444|pr:|release:|work:|\u001b/);
  assert.match(lines, /! 決済サービスの応答が遅い.*ほか2件を止めている {2}2時間前\n {2}pay-api · codex · pay {2}質問: 二重請求/);
  assert.match(lines, /report-batch +4日前\n {2}codex · report {2}次の予定が未登録/);
  assert.match(lines, /◔ 夜間の在庫同期.* あと21時間\n.*明日 9:00 まで待つ: 夜間処理/);
  assert.match(lines, /PR pay#41 を待っている: 決済サービス/);
  assert.match(lines, /リリースが済んだ。次: 検証環境/);
});

test('every row fits every size and the screen leaves the last row free', () => {
  for (const cols of [40, 60, 80, 109, 110, 160, 220]) {
    for (const rows of [12, 15, 24, 45]) {
      const spec = draw({ cols, rows, links: true });
      const { left, body, right } = spec.elements;
      const limit = left ? left.props.width : cols;
      for (const name of ['work', 'questions', 'dependencies', 'tree']) {
        for (const { title, entries: list } of listOf(spec, name)) {
          if (title) assert.ok(width(textOf([title])[0]) <= limit, textOf([title])[0]);
          for (const line of list.flatMap(({ lines }) => textOf(lines))) assert.ok(width(line) + 2 < limit + 1, `${cols}: ${line}`);
        }
      }
      const others = spec.elements.root.children.length - 1;
      assert.ok(others + (body.props.height ?? spec.elements['list-work'].props.height) <= rows - 1, `${cols}x${rows}`);
      assert.equal(Boolean(right), cols >= 110);
      assert.match(visible(spec), /←→: .*Ctrl\+C: 終了/);
      for (const id of right?.children ?? []) {
        assert.ok(spec.elements[id].children.length <= body.props.height);
        for (const child of spec.elements[id].children) {
          const { text, label, value } = spec.elements[child].props;
          assert.ok(width(label ? `${label}: ${value}` : text) <= right.props.width - 2, `${cols}: ${text ?? value}`);
        }
      }
    }
  }
});

test('a wide screen shows the details of the entry under the cursor on every tab', () => {
  const spec = draw({});
  const shown = [['work', 'e:session:pay-api'], ['tree', 'n:t2'], ['dependencies', 'd:s:t2']].map(([tab, key]) => spec.elements.right.children
    .filter(id => spec.elements[id].visible.$or.some(({ $and: [first, second] }) => first.eq === tab && second.$state === `/cursors/${tab}` && second.eq === key)));
  assert.deepEqual(new Set(shown.flat()).size, 1);
  const text = visible({ elements: spec.elements, root: shown[0][0] });
  for (const part of [
    /^決済サービスの応答が遅い/, /! あなたの番 {2}質問に回答待ち {2}2時間前/, /質問: 二重請求を防ぐために/, /次にすること: セッションを開いて答える/, /PR: acme\/pay#41 は開いている/, /Issue: PAY-12/,
    /プロジェクト: 決済基盤の刷新/, /止めている作業: 購入画面の改善（web-checkout）/, /親: 今週の開発のとりまとめ（coord）/, /開く: .*hc attach t2/, /題名の出所: PR の題名/,
  ]) assert.match(text, part);
  assert.ok(!Object.keys(draw({ cols: 109 }).elements).some(id => id.startsWith('preview')));
});

test('an approval outside the session is shown with the words from the settings', () => {
  const wide = source => visible(draw({ cursors: { work: 'e:session:infra-logs' } }, source));
  assert.equal(entry('t5').reason, '配布 の承認待ち: リリース係の画面で内容を確認');
  assert.deepEqual([entry('t5').node.reason, entry('t5').items[0].label], ['配布承認待ち', '配布承認']);
  assert.match(wide(board), /次にすること: リリース係の画面で内容を確認する/);
  const ship = { id: 'ship', label: 'deploy.request', value: 'pending', name: '出荷', action: '倉庫で確かめる' };
  const several = sampleBoard({ approvals: { labels: [...APPROVALS.labels, ship], problem: '' } });
  assert.deepEqual(several.items.filter(({ category }) => category === 'requested').map(({ key, label }) => [key, label]), [['i:deploy:t5', '配布承認'], ['i:ship:t5', '出荷承認']]);
  assert.equal(several.items.find(({ address }) => address === 't5').node.reason, '配布・出荷承認待ち');
  assert.match(wide(several), /次にすること: 配布 の承認: リリース係の画面で内容を確認する[^]*次にすること: 出荷 の承認: 倉庫で確かめる/);
});

test('settings that cannot be read leave the board usable and the approvals unconfirmed', () => {
  const blind = sampleBoard({ approvals: UNREADABLE });
  assert.match(visible(draw({}, blind)), /あなたの番 3\+\?[^]*承認待ちを確認できない: hct の設定を読めない/);
  assert.match(plainText(blind, { cols: 160, now: NOW, errors: {} }), /^あなたの番 \d+\+\? [^\n]*\n[^]*承認待ちを確認できない: hct の設定を読めない/);
  const empty = buildBoard({ terminals: [], waits: [], now: NOW, approvals: UNREADABLE });
  assert.doesNotMatch(visible(draw({ cols: 100 }, empty)), /止まっているものはない/);
  assert.doesNotMatch(plainText(empty, { cols: 100, now: NOW, errors: {} }), /止まっているものはない/);
});

test('interactive parts and their state stay the same while the data changes', () => {
  const bound = spec => Object.entries(spec.elements).filter(([, { props }]) => JSON.stringify(props).includes('$bindState')).map(([id, { type, props }]) => [id, type, props.value, props.cursor]);
  const empty = buildBoard({ terminals: [], waits: [], now: NOW });
  for (const cols of [80, 160]) {
    assert.deepEqual(bound(draw({ cols })), bound(draw({ cols }, empty)));
    assert.deepEqual(draw({ cols }).state, draw({ cols }, empty).state);
  }
});

test('the dependency and tree tabs name the work and say when nothing is there', () => {
  const spec = draw({ cols: 100 });
  const rows = name => listOf(spec, name).flatMap(section => section.entries.flatMap(({ lines }) => textOf(lines)));
  assert.match(rows('dependencies').join('\n'), /^! 決済サービス.*2件が待つ\n└ ◔ 購入画面の改善 {2}web-checkout {2}PR pay#41 を待つ\n {2}└ ◔ 購入画面の使い方.*作業の完了を待つ$/);
  assert.match(rows('tree').join('\n'), /◔ 今週の開発[^]*├ ! 決済サービス[^]*│ └ ◔ 購入画面の使い方/);
  assert.match(visible(draw({ cols: 100 }, buildBoard({ terminals: [], waits: [], now: NOW }))), /止まっているものはない[^]*止めているものはない[^]*ツリーに加えたセッションはない/);
  assert.match(visible(draw({ cols: 100, errors: { waits: 'x' } }, buildBoard({ terminals: [], waits: null, now: NOW }))), /待っている \?[^]*依存 不明/);
});

test('several waits of one session are answered one by one, and an answer never moves to another wait', () => {
  const target = entry('t4');
  const actions = actionsFor(target);
  assert.deepEqual(actions.map(({ value }) => value), ['x:approve:review-aaaa2222', 'x:changes:review-aaaa2222', 'x:approve:review-bbbb3333', 'x:changes:review-bbbb3333', 'x:message', 'x:close']);
  assert.deepEqual(actions.map(({ item }) => item.wait?.short), [...['aaaa2222', 'aaaa2222', 'bbbb3333', 'bbbb3333'].map(id => `review-${id}`), undefined, undefined]);
  assert.match(actions[2].label, /^承認する 2\/2: 返品理由/);
  const shown = visible(validateSpec(detailSpec(target, { cols: 80, now: NOW }), catalog));
  assert.match(shown, /確認してほしいこと 1\/2: 日をまたいだ[^]*確認してほしいこと 2\/2: 返品理由[^]*承認する 1\/2/);
  const left = buildEntries({ ...board, items: board.items.filter(({ wait }) => wait?.short !== 'review-aaaa2222') }, NOW).find(({ address }) => address === 't4');
  assert.deepEqual(actionsFor(left).map(({ value }) => value), ['x:approve:review-bbbb3333', 'x:changes:review-bbbb3333', 'x:message', 'x:close']);
  const followed = followTarget(indexTargets(board, [left]), target.key, target);
  assert.deepEqual([followed.key, followed.items], [left.key, left.items]);
  assert.deepEqual(actionsFor(followed).map(({ label }) => label), ['承認する 2/2: 返品理由の入力欄の案', '変更を依頼する 2/2: 返品理由の入力欄の案', 'メッセージを送る', '閉じる（残っているものを確かめる）']);
  assert.match(visible(detailSpec(followed, { cols: 80, now: NOW })), /確認してほしいこと 2\/2: 返品理由/);
  assert.deepEqual(actionsFor(entry('t8')).map(({ value }) => value), ['x:message:release-tag-eeee6666', 'x:message', 'x:close']);
  assert.deepEqual(actionsFor(entry('t10')).map(({ value }) => value), ['x:message', 'x:register', 'x:close']);
  assert.deepEqual(actionsFor(entry('t11')), []);
});

test('the open detail keeps the list beside it on a wide screen and fits a small one', () => {
  const target = entry('t4');
  const wide = validateSpec(detailSpec(target, { rows: 45, cols: 160, now: NOW, board, entries, tab: 'tree', cursor: 'n:t4' }), catalog);
  assert.deepEqual([wide.elements.list.props.active, wide.elements.list.props.cursor], [false, 'n:t4']);
  for (const [rows, cols] of [[15, 60], [24, 80]]) {
    const { elements } = detailSpec(target, { rows, cols, now: NOW, board, entries });
    assert.ok(!elements.list);
    assert.match(visible({ elements, root: 'root' }), /^返品ルールの仕様[^]*1\/2: 日をまたいだ[^]*2\/2: 返品理由/);
  }
});

test('colour never carries a meaning alone', () => {
  const spec = draw({ errors: { hc: 'x' }, notice: 'n' });
  const allowed = new Set(['magenta', 'green', 'red', null, undefined]);
  for (const { props } of Object.values(spec.elements)) {
    assert.ok(allowed.has(props.color), props.color);
    for (const { title, entries: list } of props.sections ?? []) {
      for (const span of [...(title ?? []), ...list.flatMap(({ lines }) => lines.flat())]) {
        assert.ok(allowed.has(span.color), span.color);
        if (span.color) assert.match(span.text, /\S/);
      }
    }
  }
});

test('the text and the actions of any number of waits stay inside the screen', () => {
  for (const [cols, rows] of [[60, 15], [80, 24], [120, 15], [120, 24]]) {
    for (let count = 1; count <= 10; count += 1) {
      const source = reviewBoard(count);
      const [target] = buildEntries(source, NOW);
      const { elements } = validateSpec(detailSpec(target, { cols, rows, now: NOW, board: source, entries: [target], cursor: target.key }), catalog);
      const heightOf = id => {
        const { type, props, children } = elements[id];
        if (type === 'EntryList') return props.height ?? props.sections[0].entries.length;
        if (type !== 'Box') return 1;
        const inner = children.map(heightOf);
        const natural = id === 'about' ? Math.max(...inner) : props.flexDirection === 'row' ? 0 : inner.reduce((total, height) => total + height, 0);
        assert.ok(natural <= (props.height ?? Infinity), `${cols}x${rows} ${count}: ${id}`);
        return props.height ?? natural;
      };
      if (cols >= 110) heightOf('right');
      assert.ok(heightOf('root') <= rows - 1, `${cols}x${rows} ${count}`);
      assert.ok(heightOf('rows') >= 3);
    }
  }
});

test('a small detail explains the wait whose action is selected and says that lines were left out', () => {
  const [target] = buildEntries(reviewBoard(3), NOW);
  const { elements } = detailSpec(target, { cols: 60, rows: 15, now: NOW });
  const shownAt = cursor => elements.about.children.filter(id => {
    const { $and: every, $or: some } = elements[id].visible;
    return every ? every.every(({ neq }) => neq !== cursor) : some.some(({ eq }) => eq === cursor);
  }).map(id => visible({ elements, root: id }));
  const [first, second, third] = ['屋根の色', 'ドアの色', '床の材料'];
  for (const [cursor, number, topic, ...others] of [
    ['x:back', 1, first, second, third], ['x:approve:review-0', 1, first, second, third], ['x:approve:review-1', 2, second, first, third], ['x:changes:review-2', 3, third, first, second],
  ]) {
    const texts = shownAt(cursor);
    assert.equal(texts.length, 1, cursor);
    assert.match(texts[0], new RegExp(`確認してほしいこと ${number}/3: ${topic}\n終わったら: ${topic}を反映して発注する\nURL: https://example.com/item-${number - 1}\n解消する: hct ok review-${number - 1}\nほか 2件: ${others.join('、')}\n[^]*開く: hc attach t1\n… ほか \\d+項目$`));
  }
  assert.deepEqual([elements.rows.props.cursor, elements.rows.props.fallback], [{ $bindState: '/cursor' }, 'x:back']);
  assert.ok(!detailSpec(target, { cols: 80, rows: 60, now: NOW }).elements.about);
});

test('an entry keeps its identity and its actions when its session ends before its waits', () => {
  const [before] = buildEntries(reviewBoard(2), NOW);
  const later = reviewBoard(2, { gone: true });
  const left = buildEntries(later, NOW);
  assert.deepEqual(left.map(({ key }) => key), [before.key]);
  const target = followTarget(indexTargets(later, left), before.key, before);
  assert.deepEqual([target.gone, target.address, actionsFor(target).length], [undefined, null, 4]);
  assert.match(visible(boardSpec(later, { cols: 80, rows: 24, now: NOW })), /セッションなし · keeper/);
  const twins = ['t1', 't2'].map(address => ({ address, name: address, state: 'live', labels: { 'tree.slug': 'same' }, status: { state: 'idle', app: 'pi' } }));
  assert.deepEqual(buildEntries(buildBoard({ terminals: twins, waits: [], now: NOW }), NOW).map(({ key }) => key).sort(), ['e:t1', 'e:t2']);
});

test('works that share a title from the same project are told apart', () => {
  const project = '飼育員アプリの作り直し';
  const session = (address, slug, title) => ({ address, name: slug, state: 'live', labels: { 'tree.slug': slug, 'link.project': project, ...(title ? { 'tree.title': title } : {}) }, status: { state: 'idle', app: 'pi' } });
  const result = buildBoard({ terminals: [session('t1', 'keeper-app'), session('t2', 'keeper-db'), session('t3', 'chosen', project), session('t4', 'chosen-too', project)], waits: [], now: NOW });
  assert.deepEqual(buildEntries(result, NOW).map(({ title }) => title).sort(), [project, project, `${project}（keeper-app）`, `${project}（keeper-db）`]);
  assert.deepEqual(result.roots.map(node => serializeNode(node).title), Array(4).fill(project));
  assert.match(visible(boardSpec(result, { cols: 40, rows: 24, now: NOW })), /飼育員.*…（keeper-db）/);
});

test('the detail names every work that the list counts as blocked', () => {
  const counted = entries.filter(({ holds }) => holds.length > 0);
  assert.ok(counted.length > 0);
  for (const target of counted) {
    const line = visible(detailSpec(target, { cols: 200, now: NOW, board })).split('\n').find(row => row.startsWith('止めている作業: '));
    for (const { name } of target.holds.slice(0, 3)) assert.ok(line.includes(name), `${target.name}: ${line}`);
  }
});

test('the counts keep their numbers on a narrow screen', () => {
  const countsAt = cols => { const spec = draw({ cols, rows: 12 }); return spec.elements.counts.children.map(id => spec.elements[id].props.text).join(''); };
  assert.equal(countsAt(40), '! 4   ▸ 1   ✕ 2   ◔ 4   ⟳ 1');
  assert.ok(width(countsAt(20)) <= 19);
  assert.match(countsAt(20), /^! 4 ▸ 1 ✕ 2/);
});

test('an entry without a session says so at every width', () => {
  const lost = buildBoard({ terminals: [], waits: [{ wait_id: 'me/x/w1', owner: 'me', state: 'waiting', title: '確かめる', waiting_for: { event: 'work.done', ref: 'work:keeper-db' }, then: { target: 'session:a-rather-long-session-name' }, ext: { tool: 'hct', kind: 'work' } }], now: NOW, me: 'me' });
  for (const cols of [40, 60, 80, 110, 130, 220]) assert.match(visible(boardSpec(lost, { cols, rows: 24, now: NOW })), /セッションなし · a-/, `${cols}`);
});

test('the reason of an uncertain delivery is whole in the details and visible in the list', () => {
  for (const reason of ['hc の送信応答が時間切れ', '送信中に hc との接続が切れた', 'hc の送信応答を読み取れない', 'hc が送信エラーを返した']) {
    const [review] = reviewWaits(1);
    const wait = { ...review, state: 'triggered', updated_at: new Date(NOW), ext: { ...review.ext, outcome: 'approved', note: '赤で', resume: { state: 'unknown', reason } } };
    const lost = reviewBoard(1, { waits: [wait] });
    const [target] = buildEntries(lost, NOW);
    assert.ok(target.problem.includes(`届いたか不明（${reason}）`), target.problem);
    assert.ok(visible(boardSpec(lost, { cols: 80, rows: 24, now: NOW })).includes('届いたか不明'));
    for (const [cols, rows] of [[60, 15], [80, 24], [120, 15], [160, 45]]) {
      const shown = visible(detailSpec(target, { cols, rows, now: NOW, board: lost, entries: [target], notice: '開けない' }));
      assert.ok(shown.replaceAll(/[\n ]/g, '').includes(`届いたか不明（${reason}）`.replaceAll(' ', '')), `${cols}x${rows}\n${shown}`);
    }
  }
});

const UNSURE = ['hc の送信応答が時間切れ', '送信中に hc との接続が切れた', 'hc の送信応答を読み取れない', 'hc が送信エラーを返した'];
const delivered = resumes => {
  const reviews = reviewWaits(resumes.length);
  const waits = resumes.map((resume, index) => (resume ? {
    ...reviews[index], state: 'triggered', updated_at: new Date(NOW), ext: { ...reviews[index].ext, outcome: 'approved', note: '赤で', resume },
  } : reviews[index]));
  const source = reviewBoard(waits.length, { waits });
  return { source, target: buildEntries(source, NOW)[0] };
};
const joined = text => text.replaceAll(/[\n ]/g, '');

test('a delivery notice never makes an entry with several waits wider than the list', () => {
  const unsent = ['宛先のセッションがない', '許可か質問への回答を待っている', ''];
  const resumes = [...UNSURE.map(reason => ({ state: 'unknown', reason })), ...['pending', 'unsent'].flatMap(state => unsent.map(reason => ({ state, reason })))];
  const limits = [40, 60, 80, 110, 160].map(cols => {
    const { elements } = draw({ cols, rows: 24 });
    return [cols, (elements.left?.props.width ?? cols - 1) - 3];
  });
  for (const resume of resumes) {
    for (const others of [[{ state: 'sent' }], [{ state: 'sent' }, resume], Array(9).fill({ state: 'sent' })]) {
      const { source, target } = delivered([resume, ...others]);
      const [lost] = buildEntries({ ...source, items: source.items.map(item => ({ ...item, node: null, address: null })) }, NOW);
      for (const [cols, limit] of limits) {
        for (const found of [target, lost]) {
          const lines = textOf(entryLines(found, limit, NOW));
          for (const line of lines) assert.ok(width(line) <= limit, `${cols}: ${width(line)} > ${limit}: ${line}`);
          assert.ok(lines[1].endsWith(`（ほか ${others.length}件）`), `${cols}: ${lines[1]}`);
          assert.ok(!lines[1].includes('……'), lines[1]);
        }
      }
    }
  }
});

test('the detail keeps the delivery notice of every wait it collapses', () => {
  const [first, second, third, fourth] = UNSURE.map(reason => ({ state: 'unknown', reason }));
  const sent = { state: 'sent' };
  const unsent = { state: 'pending', reason: '宛先のセッションがない' };
  for (const resumes of [[sent, first], [sent, first, first], [sent, first, second], [first, second, third], [sent, sent, first], [sent, first, unsent], [first, second, third, fourth], [null, null, first, first]]) {
    const { source, target } = delivered(resumes);
    for (const [cols, rows] of [[60, 15], [80, 24], [110, 30], [160, 45]]) {
      const at = `${cols}x${rows} ${JSON.stringify(resumes)}`;
      const { elements } = validateSpec(detailSpec(target, { cols, rows, now: NOW, board: source, entries: [target], cursor: target.key }), catalog);
      const shown = elements.about?.children.map(id => visible({ elements, root: id })) ?? [visible({ elements, root: 'root' })];
      const views = cols >= 110 ? [...shown, visible({ elements: boardSpec(source, { cols, rows, now: NOW }).elements, root: 'preview0' })] : shown;
      for (const text of views) {
        for (const { state, reason } of resumes.filter(resume => resume && resume !== sent)) {
          assert.ok(joined(text).includes(state === 'unknown' ? '届いたか不明' : '未送信') && joined(text).includes(joined(reason)), `${at}\n${text}`);
        }
        assert.match(text, /セッション: keeper/, at);
      }
    }
  }
  const { target } = delivered([sent, first, first]);
  assert.match(visible(detailSpec(target, { cols: 60, rows: 15, now: NOW })), /完了にする: hct ok review-0 --done\n自動再開 2・3\/3: 届いたか不明（hc の送信応答が時間切れ）/);
  const { target: mixed } = delivered([sent, first, second, unsent]);
  assert.match(joined(visible(detailSpec(mixed, { cols: 60, rows: 15, now: NOW }))), /自動再開2・3\/4:届いたか不明（2:hcの送信応答が時間切れ、3:送信中にhcとの接続が切れた）自動再開4\/4:未送信（宛先のセッションがない）/);
});

test('the test helper follows the selected entry, whatever its age or title, and never sends a key too many', async () => {
  const spec = draw({});
  for (const [tab, key, shown] of [['work', 'e:session:pay-api', /^❯ ! 決済サービス.*2時間前$/m], ['tree', 'n:t2', /^❯ ├ ! 決済サービス/m]]) {
    const found = describeCursor(spec, { tab, cursors: { [tab]: key } });
    assert.equal(found.tab, tab);
    assert.equal(found.key, key);
    assert.match(found.text, shown);
  }
  assert.equal(describeCursor(spec, { tab: 'work', cursors: { work: '' } }), null);
  assert.match(describeCursor(detailSpec(entry('t4'), { cols: 80, now: NOW }), { cursor: 'x:back' }).text, /^❯ 一覧へ戻る\n {2}承認する 1/);

  const names = ['api', 'loose', 'lead', 'coord'];
  for (let flip = 0; flip < 40; flip += 1) {
    for (const delay of [1, 3, 7]) {
      let tick = 0;
      let cursor = 0;
      const queue = [];
      const advance = () => {
        tick += 1;
        if (queue[0] <= tick) {
          queue.shift();
          cursor = (cursor + 1) % names.length;
        }
      };
      const look = async () => {
        advance();
        const title = name => (tick < flip ? `${name}   たった今` : `${name}の作業   1分前`);
        return { key: names[cursor], text: names.map((name, index) => `${index === cursor ? '❯' : ' '} ◔ ${title(name)}`).join('\n') };
      };
      const until = async check => {
        for (;;) {
          const found = await check();
          if (found) return found;
        }
      };
      assert.ok(await moveCursor(/❯ [^│\n]*lead/, { look, down: async () => queue.push(tick + delay), until }));
      while (queue.length > 0) advance();
      assert.equal(names[cursor], 'lead', `flip ${flip}, delay ${delay}`);
    }
  }
});

test('a key that arrives while the tab changes never acts on the entry of the other tab', () => {
  for (const [tab, list] of Object.entries({ work: 'e:session:pay-api', questions: 'q:me/return-rules/review-aaaa2222', dependencies: 'd:s:t2', tree: 'n:t2' })) {
    for (const other of ['work', 'questions', 'dependencies', 'tree']) assert.equal(isOnTab(other, list), other === tab);
    for (const value of listOf(draw({}), tab).flatMap(section => section.entries.map(found => found.value))) assert.ok(isOnTab(tab, value), value);
  }
});

const asked = (id, question, options = {}) => ({
  ...buildWait({ kind: 'review', reference: question, instruction: '進める', slug: 'keeper', title: '公開してよいか', now: new Date(NOW), ...options }), wait_id: `me/keeper/${id}`, owner: 'me',
});

test('a titled review shows the question that is approved, in the details and before sending', () => {
  const questions = ['検証環境の設定を本番に写してよいか', '古い利用者の記録を消してよいか'];
  const waits = questions.map((question, index) => asked(`review-${index}`, question));
  const source = reviewBoard(2, { waits });
  const [target] = buildEntries(source, NOW);
  for (const [cols, rows] of [[60, 15], [80, 24], [120, 15], [160, 45]]) {
    const { elements } = validateSpec(detailSpec(target, { cols, rows, now: NOW, board: source, entries: [target] }), catalog);
    questions.forEach((question, index) => {
      const cursor = `x:approve:review-${index}`;
      const isShown = id => { const { $and: every, $or: some } = elements[id].visible; return every ? every.every(({ neq }) => neq !== cursor) : some.some(({ eq }) => eq === cursor); };
      const text = elements.about ? elements.about.children.filter(isShown).map(id => visible({ elements, root: id })).join('') : visible({ elements, root: 'root' });
      assert.match(text, new RegExp(`確認してほしいこと ${index + 1}/2: 公開してよいか\n質問: ${question}`), `${cols}x${rows}`);
    });
  }
  const live = () => ({ terminals: [], waits });
  for (const action of actionsFor(target).filter(({ type }) => type === 'reply')) {
    const index = Number(action.item.wait.short.at(-1));
    for (const size of [{ rows: 45, cols: 160 }, { rows: 15, cols: 60 }, { rows: 11, cols: 40 }]) {
      const prompt = createPrompt({ ...promptFor(action, action.item, live), text: 'はい', now: () => 0 });
      prompt.press('enter');
      const { lines } = prompt.frame(size);
      assert.ok(lines.length <= size.rows);
      assert.ok(lines.join('').includes(questions[index]), `${size.cols}x${size.rows}\n${lines.join('\n')}`);
      assert.match(lines.join('\n'), /はい/);
    }
  }
  const plain = reviewBoard(1);
  assert.doesNotMatch(visible(detailSpec(buildEntries(plain, NOW)[0], { cols: 80, now: NOW })), /質問: /);
  const linked = asked('review-0', questions[0], { title: 'https://example.com/plan' });
  const [page] = buildEntries(reviewBoard(1, { waits: [linked] }), NOW);
  for (const [cols, rows] of [[60, 15], [80, 24], [160, 45]]) assert.match(visible(detailSpec(page, { cols, rows, now: NOW })), new RegExp(`確認してほしいこと: https://example.com/plan\n質問: ${questions[0]}`));
  assert.ok(promptFor(actionsFor(page)[0], actionsFor(page)[0].item, () => ({ terminals: [], waits: [linked] })).about().some(([label, value]) => label === '質問' && value === questions[0]));
  for (const reference of ['https://example.com/plan', 'acme/shop#41']) {
    const [bare] = buildEntries(reviewBoard(1, { waits: [asked('review-0', reference, { title: undefined })] }), NOW);
    assert.equal(askedIn(bare.items[0].wait), null, reference);
  }
  const pull = reviewBoard(1, { waits: [asked('review-0', 'acme/shop#41')] });
  assert.match(visible(detailSpec(buildEntries(pull, NOW)[0], { cols: 60, rows: 15, now: NOW })), /公開してよいか\n対象: pr:acme\/shop#41/);
});

test('an open detail stays with its wait when another session takes the slug', () => {
  const terminal = (address, created) => ({ address, name: 'pin', state: 'live', created_ms: created, labels: { 'tree.slug': 'keeper' }, status: { state: 'idle', app: 'claude' }, status_ms: NOW });
  const destination = { core: 'c', terminal: 't1', created_ms: 1 };
  const time = { ...buildWait({ kind: 'time', reference: '明日 9:00', instruction: '見直す', slug: 'keeper', resume: true, destination, now: new Date(NOW) }), wait_id: 'me/keeper/time-1', owner: 'me' };
  for (const wait of [time, asked('review-0', '色', { resume: true, destination }), asked('review-0', '色')]) {
    const at = (terminals, seats = null) => {
      const now = buildBoard({ terminals, waits: [wait], seats, now: NOW, me: 'me' });
      return indexTargets(now, buildEntries(now, NOW));
    };
    const key = 'e:session:keeper';
    const opened = at([terminal('t1', 1)]).get(key);
    const ended = followTarget(at([]), key, opened, NOW);
    for (const last of [opened, ended, { ...at([]).get(key) }]) {
      const now = at([terminal('t2', 2)]);
      let left = followTarget(now, key, last, NOW);
      left = followTarget(now, left.key, left, NOW);
      assert.deepEqual([left.address, left.node, left.gone, left.items.map(({ address, node, wait: { id } }) => [address, node, id])], [null, null, undefined, [[null, null, wait.wait_id]]]);
      assert.match(visible(detailSpec(left, { cols: 80, now: NOW })), /動作中のセッションなし/);
      assert.doesNotMatch(visible(detailSpec(left, { cols: 80, now: NOW })), /hc attach|メッセージを送る/);
    }
    const seats = { nodes: new Map([['t2', { slug: 'keeper', kind: 'seat', previous: [{ core: 'c', address: 't1', created_ms: 1 }], limit: null }]]), limits: [], lost: [] };
    assert.equal(followTarget(at([terminal('t2', 2)], seats), key, opened, NOW).address, 't2');
  }
  const kept = new Map();
  const keysAt = (terminals, waits) => buildEntries(buildBoard({ terminals, waits, now: NOW, me: 'me' }), NOW, kept).map(({ key, address, items }) => [key, address, items.length]);
  assert.deepEqual(keysAt([terminal('t1', 1)], [time]), [['e:session:keeper', 't1', 1]]);
  assert.deepEqual(keysAt([], [time]), [['e:session:keeper', null, 1]]);
  assert.deepEqual(keysAt([terminal('t2', 2)], [time]).sort(), [['e:session:keeper', null, 1], ['e:t2', 't2', 1]]);
  assert.deepEqual(keysAt([terminal('t2', 2)], []), [['e:t2', 't2', 1]]);
  const empty = created => { const now = buildBoard({ terminals: [terminal(`t${created}`, created)], waits: [], now: NOW, me: 'me' }); return indexTargets(now, buildEntries(now, NOW)); };
  const gone = followTarget(empty(2), 'e:session:keeper', empty(1).get('e:session:keeper'), NOW);
  assert.deepEqual([gone.gone, gone.address], [true, null]);
});

test('one message goes to the session and each finished wait has its own', async () => {
  const ended = index => ({ ...asked(`review-${index}`, `質問${index}`, { title: `件${index}` }), state: 'triggered', updated_at: new Date(NOW) });
  const messagesOf = waits => actionsFor(buildEntries(reviewBoard(1, { waits }), NOW)[0]).filter(({ type }) => type === 'message');
  assert.deepEqual(messagesOf([asked('review-0', '色')]).map(({ value, label, item }) => [value, label, item.wait]), [['x:message', 'メッセージを送る', null]]);
  const waits = [ended(0), ended(1)];
  const messages = messagesOf(waits);
  assert.deepEqual(messages.map(({ value }) => value), ['x:message:review-0', 'x:message:review-1', 'x:message']);
  assert.match(messages[1].label, /^この待ちについてメッセージを送る 2\/2: 件1$/);
  const live = () => ({ terminals: [], waits });
  const about = messages.map(({ item, ...action }) => promptFor(action, item, live).about().flat().join(' '));
  assert.deepEqual(about.map(text => /\[(review-\d)\]/.exec(text)?.[1]), ['review-0', 'review-1', undefined]);
  assert.equal((await perform(messages[1], messages[1].item, 'x', () => ({ waits: [waits[0]] }))).state, 'failed');
  const blocked = reviewBoard(1, { waits });
  blocked.roots[0].status = 'blocked';
  assert.deepEqual(actionsFor(buildEntries(blocked, NOW)[0]).filter(({ type }) => type === 'message'), []);
});

test('every wait can be read in a small pane, and a dependency row opens on its own wait', () => {
  const works = ['web', 'docs', 'mail'];
  const waits = works.map((slug, index) => ({
    ...buildWait({ kind: 'work', reference: slug, instruction: `${slug}の後の手順`, slug: 'keeper', title: `${slug}を待つ`, now: new Date(NOW - (9 - index) * 60_000) }), wait_id: `me/keeper/work-${index}`, owner: 'me',
  }));
  const terminals = ['keeper', ...works].map((slug, index) => ({ address: `t${index}`, name: slug, state: 'live', created_ms: index, labels: { 'tree.slug': slug }, status: { state: 'working', app: 'claude' }, status_ms: NOW }));
  const source = buildBoard({ terminals, waits, now: NOW, me: 'me' });
  const targets = indexTargets(source, buildEntries(source, NOW));
  const opened = [['e:session:keeper', 0], ...source.dependencies.edges.map(({ key, wait }) => [`d:${key}`, Number(wait.id.at(-1))])];
  assert.equal(opened.length, 4);
  for (const [key, first] of opened) {
    for (const cols of [60, 120]) {
      const { elements } = validateSpec(detailSpec(targets.get(key), { cols, rows: 15, now: NOW, board: source, entries: buildEntries(source, NOW) }), catalog);
      const textAt = cursor => elements.about.children.filter(id => {
        const { $and: every, $or: some } = elements[id].visible;
        return every ? every.every(({ neq }) => neq !== cursor) : some.some(({ eq }) => eq === cursor);
      }).map(id => visible({ elements, root: id })).join('');
      works.forEach((slug, index) => {
        const cursor = index === first ? 'x:back' : `x:wait:me/keeper/work-${index}`;
        assert.ok(elements.rows.props.sections[0].entries.some(({ value }) => value === cursor), cursor);
        for (const part of [`待っているもの ${index + 1}/3: `, `終わったら: ${slug}の後の手順`, `解消する: hct ok work-${index}`]) assert.ok(textAt(cursor).includes(part), `${key} ${cols} ${cursor} ${part}\n${textAt(cursor)}`);
      });
    }
  }
  const [last] = opened.filter(([key, first]) => key.startsWith('d:') && first === 2);
  assert.equal(followTarget(targets, last[0], { ...targets.get(last[0]), focus: 'me/keeper/work-1' }, NOW).focus, 'me/keeper/work-1');
  assert.ok(!visible(detailSpec(targets.get('e:session:keeper'), { cols: 80, rows: 60, now: NOW })).includes('待ちを見る'));
});

test('the command that ends a wait can be read in a small pane although the wait has its own action', () => {
  const ended = { ...asked('w3', '扉を決める', { title: '扉の件' }), state: 'triggered', updated_at: new Date(NOW) };
  const work = { ...buildWait({ kind: 'work', reference: 'web', instruction: '続ける', slug: 'keeper', now: new Date(NOW) }), wait_id: 'me/keeper/w1', owner: 'me' };
  const url = 'https://example.com/plan';
  for (const waits of [[work, asked('w2', '床を決める', { url })], [asked('w1', '壁を決める', { url }), asked('w2', '床を決める', { url }), ended]]) {
    const source = reviewBoard(1, { waits });
    const list = buildEntries(source, NOW);
    for (const cols of [60, 120]) {
      const { elements } = validateSpec(detailSpec(list[0], { cols, rows: 15, now: NOW, board: source, entries: list }), catalog);
      for (const { value } of elements.rows.props.sections[0].entries.filter(({ value: action }) => /w\d$/.test(action))) {
        const text = elements.about.children.filter(id => {
          const { $and: every, $or: some } = elements[id].visible;
          return every ? every.every(({ neq }) => neq !== value) : some.some(({ eq }) => eq === value);
        }).map(id => visible({ elements, root: id })).join('');
        const id = value.slice(-2);
        assert.ok(text.includes(`hct ok ${id}${waits.find(({ wait_id: found }) => found.endsWith(id)) === ended ? ' --done' : ''}\n`), `${cols} ${value}\n${text}`);
        assert.match(text, /終わったら: |次にすること: /);
        assert.match(text, /開く: hc attach t1/);
      }
    }
  }
});

test('an entry first drawn without a slug keeps its identity when its session ends before its waits', () => {
  const terminal = (address, created, slug) => ({ address, name: 'pane', state: 'live', created_ms: created, labels: slug ? { 'tree.slug': slug } : {}, status: { state: 'idle', app: 'claude' }, status_ms: NOW });
  const kept = new Map();
  const keysAt = (terminals, waits) => buildEntries(buildBoard({ terminals, waits, now: NOW, me: 'me' }), NOW, kept).map(({ key, address, items }) => [key, address, items.length]);
  const [first, second] = [asked('review-0', '色'), asked('review-1', '床')];
  assert.deepEqual(keysAt([terminal('t1', 1)], []), [['e:t1', 't1', 0]]);
  assert.deepEqual(keysAt([terminal('t1', 1, 'keeper')], [first]), [['e:t1', 't1', 1]]);
  assert.deepEqual(keysAt([], [first]), [['e:t1', null, 1]]);
  assert.deepEqual(keysAt([], [first, second]), [['e:t1', null, 2]]);
  assert.deepEqual(keysAt([], [second]), [['e:t1', null, 1]]);
  assert.deepEqual(keysAt([terminal('t1', 9)], [second]).sort(), [['e:t1', null, 1], ['e:t1:9', 't1', 0]]);
});

test('the list takes only whole numbers for its height and a few rows of spacing', () => {
  const spec = draw({});
  for (const [name, values] of Object.entries({ height: [3.5, 0, -1, 1e999], spacing: [0.5, -1, 11, 1e9] })) {
    for (const value of values) {
      const list = { ...spec.elements['list-work'], props: { ...spec.elements['list-work'].props, [name]: value } };
      assert.throws(() => validateSpec({ ...spec, elements: { ...spec.elements, 'list-work': list } }, catalog), new RegExp(`list-work.${name}`), `${name} ${value}`);
    }
  }
});
