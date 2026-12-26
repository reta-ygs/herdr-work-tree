import { buildBoard } from '../src/board.mjs';
import { buildWait } from '../src/waits.mjs';

export const NOW = new Date(2026, 11, 25, 12, 0).getTime();
export const APPROVALS = { labels: [{ id: 'deploy', label: 'deploy.request', value: 'pending', name: '配布', action: 'リリース係の画面で内容を確認する' }], problem: '' };
export const UNREADABLE = { labels: null, problem: 'hct の設定を読めない: ENOENT' };
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function session(number, slug, { state = 'idle', kind, app = 'claude', msg, cwd = 'shop', labels = {}, ago = HOUR, parent = 'coord', title } = {}) {
  return {
    address: `t${number}`, name: slug, title: title ?? null, parent: null, state: 'live', cwd: `/w/${cwd}`, created_ms: NOW - 30 * HOUR, status_ms: NOW - ago,
    status: { state, app, kind, msg },
    labels: { ...(slug ? { 'tree.slug': slug } : {}), ...(parent && slug !== 'coord' ? { 'tree.parent': parent } : {}), ...(slug === 'coord' ? { 'tree.role': 'coordinator' } : {}), ...labels },
  };
}

function wait(id, kind, reference, slug, { ago = HOUR, ended, outcome, ...options } = {}) {
  const record = buildWait({ kind, reference, instruction: 'x', slug, now: new Date(NOW - ago), ...options });
  const change = ended === undefined ? {} : { state: 'triggered', updated_at: new Date(NOW - ended), ext: { ...record.ext, outcome } };
  return { ...record, wait_id: `me/${slug}/${id}`, owner: 'me', ...change };
}

const terminals = () => [
  session(1, 'coord', { labels: { 'tree.title': '今週の開発のとりまとめ' }, cwd: 'home', ago: 20 * MINUTE }),
  session(2, 'pay-api', {
    state: 'blocked', kind: 'question', app: 'codex', cwd: 'pay', ago: 2 * HOUR, labels: { 'link.issue': 'https://linear.app/acme/issue/PAY-12', 'link.project': '決済基盤の刷新' },
    msg: '二重請求を防ぐために、決済サービスの応答を待つ時間を 10 秒から 30 秒へ延ばしてよいですか。延ばすと、混雑時に購入画面の表示が遅くなる可能性があります',
  }),
  session(3, 'invoice-close', { state: 'blocked', kind: 'permission', cwd: 'billing', ago: 25 * MINUTE, msg: 'npm run migrate:staging を実行する', labels: { 'tree.title': '請求書の締め日を取引先ごとに変えられるようにする' } }),
  session(4, 'return-rules', { ago: 5 * HOUR, labels: { 'tree.title': '返品ルールの仕様を決めて、返品画面に反映する' } }),
  session(5, 'infra-logs', { app: 'codex', cwd: 'infra', ago: 9 * MINUTE, title: '⠋ 監査ログの保存期間を 1 年に延ばす', labels: { 'deploy.request': 'pending' } }),
  session(6, 'web-checkout', { ago: 3 * HOUR, labels: { 'link.issue': 'WEB-7', 'link.project': '購入画面の改善' } }),
  session(7, 'help-docs', { app: 'codex', cwd: 'docs', ago: 26 * HOUR, parent: 'web-checkout' }),
  session(8, 'mail-template', { cwd: 'mail', ago: 40 * MINUTE }),
  session(9, 'search-index', { cwd: 'search', state: 'error', ago: 70 * MINUTE, labels: { 'tree.title': '商品検索で全角と半角の違いを無視する' } }),
  session(10, 'report-batch', { app: 'codex', cwd: 'report', ago: 4 * 24 * HOUR }),
  session(11, 'mobile', { app: 'codex', cwd: 'mobile', state: 'working', ago: 6 * MINUTE, msg: '画面のテストを実行している', labels: { 'tree.title': 'アプリの購入履歴に領収書のダウンロードを付ける' } }),
  session(12, 'stock-sync', { cwd: 'stock', ago: 90 * MINUTE, labels: { 'tree.title': '夜間の在庫同期が失敗する原因を調べる' } }),
  session(13, '', { app: 'codex', cwd: 'memo', parent: '' }),
  { ...session(14, '', { cwd: 'memo', parent: '' }), status: null },
];

const waits = () => [
  wait('review-aaaa2222', 'review', '日をまたいだ返品の手数料を無料にしてよいか', 'return-rules', { ago: 5 * HOUR, instruction: '答えを仕様に反映して、返品画面の実装に進む' }),
  wait('review-bbbb3333', 'review', '返品理由の入力欄の案', 'return-rules', { ago: 4 * HOUR, url: 'https://example.com/mock', instruction: '選ばれた案で返品画面を作る' }),
  wait('pr-cccc4444', 'pr', 'acme/pay#41', 'web-checkout', { ago: 3 * HOUR, merged: true, resume: true, instruction: '新しい決済 API を購入画面から呼ぶ' }),
  wait('work-dddd5555', 'work', 'web-checkout', 'help-docs', { ago: 26 * HOUR, instruction: '新しい購入画面の画像で、使い方のページを差し替える' }),
  wait('release-tag-eeee6666', 'release-tag', 'acme/mail@v2.3.0', 'mail-template', {
    ago: 8 * HOUR, instruction: '検証環境に配布された文面を確かめ、問題がなければ本番への配布を依頼する',
    ended: 40 * MINUTE, outcome: 'published',
  }),
  wait('time-ffff7777', 'time', '明日 9:00', 'stock-sync', { ago: 90 * MINUTE, resume: true, instruction: '夜間処理の結果を見て、失敗していれば原因を報告する' }),
];

const none = { supported: [], bare: [], teams: [] };
const known = (...prs) => ({ status: 'known', issue: null, teams: new Set(), prs, checked: null, stale: false });
const pull = (repo, number, title, state = 'OPEN') => ({ ref: `acme/${repo}#${number}`, url: `https://github.com/acme/${repo}/pull/${number}`, title, state, issues: none });

function facts(live) {
  const found = {
    t2: known(pull('pay', 41, '決済サービスの応答が遅いときに二重請求になる問題を直す')),
    t7: known(pull('docs', 8, '購入画面の使い方ページを新しい画面に合わせる')),
    t8: known(pull('mail', 19, '注文確認メールの文面を読みやすくする', 'MERGED')),
  };
  return new Map(live.map(({ address }) => [address, found[address] ?? known()]));
}

const limit = { agent: 'claude', scope: 'account', model: null, type: 'five_hour', resetsAt: NOW + 3 * HOUR, estimated: false, lifted: false, evidence: null };
const seat = (slug, extra = {}) => ({
  slug, kind: 'seat', agent: 'claude', model: null, session: null, phase: 'running', previous: [], swapping: null, empty: false, exit: null, signal: null, unread: false, limit: null, ...extra,
});

export function sampleBoard(change = {}) {
  const live = terminals();
  return buildBoard({
    terminals: live, waits: waits(), facts: facts(live), now: NOW, me: 'me', approvals: APPROVALS,
    seats: { nodes: new Map([['t9', seat('search-index', { limit })]]), limits: [limit], lost: [] }, ...change,
  });
}

export function reviewWaits(count) {
  const topics = ['屋根の色', 'ドアの色', '床の材料', '窓の大きさ', '看板の文', '照明の数', '柵の高さ', '水場の位置', '餌の時間', '掃除の順番'];
  return topics.slice(0, count).map((topic, index) => wait(`review-${index}`, 'review', topic, 'keeper', {
    ago: (12 - index) * HOUR, url: `https://example.com/item-${index}`, instruction: `${topic}を反映して発注する`,
  }));
}

export function reviewBoard(count, { gone = false, waits: reviews = reviewWaits(count) } = {}) {
  return buildBoard({ terminals: gone ? [] : [session(1, 'keeper', { parent: '', labels: { 'tree.title': '類人猿舎の改修' } })], waits: reviews, now: NOW, me: 'me' });
}
