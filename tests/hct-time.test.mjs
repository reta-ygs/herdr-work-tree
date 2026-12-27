import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { buildBoard } from '../src/board.mjs';
import { dueOf, scheduleOf } from '../src/kinds.mjs';
import { headline, plainText } from '../src/layout.mjs';
import { actionsFor, promptFor } from '../src/reply.mjs';
import { resumeText } from '../src/resume.mjs';
import { countStarts, revivalKey } from '../src/revive.mjs';
import { detailSpec, loadCatalog, validateSpec } from '../src/spec.mjs';
import { watcherNotice } from '../src/status.mjs';
import { width } from '../src/text.mjs';
import { describeSchedule, formatDue, formatLength, formatWhen, formatZone, nextOccurrence, parseEvery, parseSchedule, parseWhen } from '../src/time.mjs';
import { buildWait } from '../src/waits.mjs';
import { layoutRows } from './hct-rows.mjs';

beforeEach(() => { process.env.TZ = 'Asia/Tokyo'; });

const at = text => new Date(text).getTime();
const NOW = at('2026-12-25T12:00:30+09:00');
const HOUR = 3_600_000;
const when = (text, now = NOW) => new Date(parseWhen(text, now)).toISOString();
const refused = (text, pattern, now = NOW) => assert.throws(() => parseWhen(text, now), error => error.exitCode === 2 && pattern.test(error.message), text);

test('a time is read in the zone of the host', () => {
  for (const [text, expected] of [
    ['2026-12-28 10:00', '2026-12-28T01:00:00.000Z'], ['2026/12/28 9:05', '2026-12-28T00:05:00.000Z'], ['2026-12-28T10:00:15', '2026-12-28T01:00:15.000Z'],
    ['2026-12-28T10:00+01:00', '2026-12-28T09:00:00.000Z'], ['2026-12-28T10:00:00.250Z', '2026-12-28T10:00:00.250Z'], ['2026-12-28T10:00-0330', '2026-12-28T13:30:00.000Z'],
    ['13:00', '2026-12-25T04:00:00.000Z'], ['10:00', '2026-12-26T01:00:00.000Z'], ['12:00', '2026-12-26T03:00:00.000Z'], ['１３：００', '2026-12-25T04:00:00.000Z'],
    ['今日 18:00', '2026-12-25T09:00:00.000Z'], ['明日9:00', '2026-12-26T00:00:00.000Z'], ['明後日 9:00', '2026-12-27T00:00:00.000Z'],
    ['today 18:00', '2026-12-25T09:00:00.000Z'], ['Tomorrow 0:00', '2026-12-25T15:00:00.000Z'],
    ['90m', '2026-12-25T04:31:00.000Z'], ['3h', '2026-12-25T06:01:00.000Z'], ['2d', '2026-12-27T03:01:00.000Z'],
  ]) assert.equal(when(text), expected, text);
});

test('days roll over at midnight, at the end of a month and on a leap day', () => {
  assert.equal(when('00:00', at('2026-12-31T23:59:59+09:00')), '2026-12-31T15:00:00.000Z');
  assert.equal(when('明日 9:00', at('2026-12-31T23:59:00+09:00')), '2027-01-01T00:00:00.000Z');
  assert.equal(when('明日 9:00', at('2026-12-26T00:00:00+09:00')), '2026-12-27T00:00:00.000Z');
  assert.equal(when('明日 9:00', at('2028-02-28T12:00:00+09:00')), '2028-02-29T00:00:00.000Z');
  assert.equal(when('明後日 9:00', at('2027-02-27T12:00:00+09:00')), '2027-03-01T00:00:00.000Z');
  assert.equal(when('2028-02-29 9:00', at('2028-01-01T00:00:00Z')), '2028-02-29T00:00:00.000Z');
  refused('2027-02-29 9:00', /存在しない日時/);
});

test('times that are over, impossible, unclear or too far are refused', () => {
  refused('今日 9:00', /過ぎている.*2026-12-25\(金\) 9:00.*明日/);
  refused('2026-12-25 12:00', /過ぎている/);
  refused('2026-12-25T03:00:30Z', /過ぎている/);
  for (const text of ['24:00', '12:60', '明日 25:00', '2026-13-01 10:00', '2026-12-32 10:00', '2026-12-28T24:00Z', '0000-00-00 0:00']) refused(text, /存在しない日時/);
  for (const text of ['12/28 10:00', '2026-12-28', '9', '9時', '来週 9:00', '午後 3:00', '1.5h', '-3h', '2026-12/28 10:00', '10:0', 'x', '3w']) refused(text, /読み取れない/);
  refused('2026-12-28T10:00+15:00', /時差/);
  refused('0m', /いまより後/);
  refused('91d', /90 日より先/);
  refused('99999999999999999999d', /90 日より先/);
  refused('2036-12-28 10:00', /1 年より先.*2036-12-28/);
});

test('a clock change neither invents nor guesses a time', () => {
  process.env.TZ = 'America/New_York';
  const spring = at('2027-03-13T12:00:00-05:00');
  refused('明日 2:30', /存在しない時刻/, spring);
  assert.equal(when('明日 3:30', spring), '2027-03-14T07:30:00.000Z');
  assert.equal(when('明日 1:30', spring), '2027-03-14T06:30:00.000Z');
  const autumn = at('2026-10-31T12:00:00-04:00');
  refused('2026-11-01 1:30', /2 回ある/, autumn);
  assert.equal(when('2026-11-01T01:30-05:00', autumn), '2026-11-01T06:30:00.000Z');
  assert.equal(when('明日 9:00', autumn), '2026-11-01T14:00:00.000Z');
  assert.equal(when('24h', autumn), '2026-11-01T16:00:00.000Z');
  assert.deepEqual([formatZone(autumn), formatZone(at('2026-11-02T00:00:00Z'))], ['UTC-04:00', 'UTC-05:00']);
});

test('times are written with their day, weekday and distance', () => {
  assert.equal(formatWhen(at('2026-12-28T10:05:00+09:00')), '2026-12-28(月) 10:05');
  assert.deepEqual(['2026-12-25T18:00', '2026-12-26T09:00', '2026-12-27T09:00', '2026-12-28T09:00', '2027-01-05T09:00', '2026-12-24T09:00'].map(text => formatDue(at(`${text}:00+09:00`), NOW)),
    ['今日 18:00', '明日 9:00', '明後日 9:00', '12/28(月) 9:00', '2027/1/5(火) 9:00', '12/24(木) 9:00']);
  assert.deepEqual([0, 60_000, 90 * 60_000, 2 * HOUR, 26 * HOUR, 48 * HOUR].map(formatLength), ['1分未満', '1分', '1時間30分', '2時間', '1日2時間', '2日']);
});

const session = (address, slug, extra = {}) => ({
  address, name: slug, parent: null, state: 'live', cwd: '/w', labels: { 'tree.slug': slug, ...extra.labels }, status: { state: 'idle', app: 'codex', ...extra.status }, status_ms: NOW - 200 * 60_000, created_ms: NOW - 9 * HOUR,
});
let serial = 0;
const wait = (kind, reference, slug, extra = {}) => {
  serial += 1;
  return { ...buildWait({ kind, reference, instruction: `${slug}の続き`, slug, now: new Date(NOW - 1000), ...extra.options }), wait_id: `me/${slug}/${kind}-w${serial}`, owner: 'me', ...extra.record };
};
const board = (terminals, waits, extra = {}) => buildBoard({ terminals, waits, now: NOW, me: 'me', ...extra });
const catalog = await loadCatalog();
const detail = (item, options = {}) => JSON.stringify(validateSpec(detailSpec(item, { cols: 100, now: NOW, ...options }), catalog));

test('a planned time is listed last, soonest first, and is not a problem', () => {
  const terminals = ['late', 'soon', 'mail', 'idle'].map((slug, index) => session(`t${index + 1}`, slug));
  const old = { created_at: new Date(NOW - 200 * HOUR) };
  const result = board(terminals, [
    wait('time', '2026-12-28 9:00', 'late', { record: old }), wait('time', '明日 9:00', 'soon', { options: { title: '本番の確認' } }), wait('slack', 'C1/1700000000.123456', 'mail', { record: old }),
  ]);
  assert.deepEqual(result.items.map(item => [item.category, item.name]), [['stopped', 'idle'], ['other', 'mail'], ['planned', 'soon'], ['planned', 'late']]);
  assert.deepEqual(result.items.slice(2).map(item => item.text), ['明日 9:00  本番の確認', '12/28(月) 9:00  lateの続き']);
  assert.match(result.items[1].text, /要確認/);
  assert.deepEqual([result.summary.stopped, result.summary.others, result.summary.planned], [1, 1, 2]);
  assert.match(headline(result), /停止 1 ・ 他者待ち 1 ・ 予定 2 ・ 稼働/);
  assert.equal(result.roots.find(node => node.slug === 'soon').reason, '予定待ち');
  assert.equal(result.roots.find(node => node.slug === 'soon').healthy, true);
  for (const cols of [40, 80]) {
    const row = layoutRows(result, { cols, now: NOW }).find(({ value }) => value === result.items[2].key).label;
    assert.ok(width(row) <= cols && /^予定 .*明日 9:00.*\[time-w\d+\]$/.test(row) && /soon/.test(row), row);
  }
  const shown = detail(result.items[2]);
  assert.match(shown, /2026-12-26\(土\) 9:00（UTC\+09:00、あと 20時間59分）/);
  assert.match(shown, /hct cancel time-w/);
  assert.doesNotMatch(shown, /hct ok|time:2026/);
});

test('a session that waits for a time does not count as held up by its children', () => {
  const parent = session('t1', 'lead');
  const child = { ...session('t2', 'api', { status: { state: 'blocked', kind: 'permission' } }), parent: 't1' };
  assert.equal(board([parent, child], []).items[0].held, 2);
  assert.equal(board([parent, child], [wait('time', '明日 9:00', 'lead')]).items[0].held, 1);
});

test('a time blocks others in the dependency view only when two sessions wait for it', () => {
  const terminals = [session('t1', 'a'), session('t2', 'b')];
  const labels = waits => layoutRows(board(terminals, waits), { cols: 80, now: NOW }).map(row => row.label).join('\n');
  assert.doesNotMatch(labels([wait('time', '明日 9:00', 'a'), wait('time', '明日 9:01', 'b')]), /依存/);
  assert.match(labels([wait('time', '明日 9:00', 'a'), wait('time', '明日 9:00', 'b')]), /── 依存 ──\n予定 明日 9:00 {2}2件が待つ/);
});

test('a reached time tells the plan, the delay and to look first', () => {
  const record = wait('time', '明日 9:00', 'gone');
  const due = dueOf(record);
  const note = '予定 2026-12-26(土) 9:00、実際 2026-12-26(土) 11:03（遅れ 2時間3分）';
  const text = resumeText({ ...record, state: 'triggered', ext: { ...record.ext, outcome: 'reached' } }, due + 123 * 60_000);
  assert.match(text, /^\[hct の自動通知\] 待ち time-w\d+（予定した時刻）の時刻になった。/);
  assert.ok(text.includes(note), text);
  assert.match(text, /利用者の発言ではない.*許可は含まない.*先に、.*現在の状況を確認し.*goneの続き/);
  const result = board([], [{ ...record, state: 'triggered', updated_at: new Date(NOW), ext: { ...record.ext, outcome: 'reached', note } }]);
  const [item] = result.items;
  assert.deepEqual([item.category, item.label, item.text], ['resumable', '再開できる', 'セッションなし goneの続き']);
  assert.ok(detail(item).includes(note));
  assert.match(detail(item), /先に現在の状況を確認する/);
});

test('only a single plain instant counts as due, and a check that never comes is reported', () => {
  const record = wait('time', '明日 9:00', 'a');
  const [leaf] = record.waiting_for.any;
  const broken = change => dueOf({ ...record, ...change });
  assert.equal(dueOf(record), at('2026-12-26T09:00:00+09:00'));
  for (const change of [
    { recurring: true }, { waiting_for: { any: [leaf, leaf] } }, { waiting_for: { any: [{ ...leaf, match: { x: 1 } }] } }, { waiting_for: { any: [{ ...leaf, ref: 'time:tomorrow' }] } }, { ext: { kind: 'time' } },
  ]) assert.equal(broken(change), null);
  const checks = { ran: 0, error: '', waits: {}, resumes: {} };
  assert.equal(watcherNotice([record], checks, dueOf(record) + 60_000), '');
  assert.match(watcherNotice([record], checks, dueOf(record) + 11 * 60_000), /動いていない/);
  assert.match(plainText(board([], [{ ...record, waiting_for: { any: [{ ...leaf, ref: 'time:x' }] } }]), { cols: 100, now: NOW, errors: {} }), /予定 .*時刻不明/);
});

const STOPPED = NOW - 200 * 60_000;
const pullRequest = (state, number = 1, ended = state === 'OPEN' ? undefined : STOPPED + 60_000) => ({ ref: `acme/shop#${number}`, url: `https://github.com/acme/shop/pull/${number}`, state, ended, issues: { supported: [], bare: [], teams: [] } });
const fact = (prs, extra = {}) => ({ status: 'known', issue: null, teams: new Set(), prs, checked: null, stale: false, ...extra });

test('a stopped session whose own pull request ended can be continued', () => {
  const show = (found, labels = {}, waits = []) => {
    const { items, summary } = board([session('t1', 'web', { labels })], waits, { facts: new Map([['t1', found]]) });
    return [items[0].label, items[0].text, summary.resumable, summary.stopped];
  };
  const stopped = ['次の予定が未登録', '', 0, 1];
  assert.deepEqual(show(fact([pullRequest('MERGED')])), ['再開できる', 'PR がマージ済み。続きを確認', 1, 0]);
  assert.deepEqual(show(fact([pullRequest('CLOSED')])), ['再開できる', 'PR がクローズ済み。続きを確認', 1, 0]);
  assert.deepEqual(show(fact([pullRequest('MERGED')]), { 'link.pr': 'acme/shop#1' }), ['再開できる', 'PR がマージ済み。続きを確認', 1, 0]);
  for (const found of [
    fact([pullRequest('OPEN')]), fact([pullRequest('MERGED'), pullRequest('OPEN', 2)]), fact([pullRequest('CLOSED')], { stale: true, failed: true }),
    fact([pullRequest('MERGED'), pullRequest('CLOSED', 2)], { stale: true, failed: true }), fact([pullRequest('MERGED')], { stale: true, outdated: true }), fact([]), { status: 'unknown' },
  ]) assert.deepEqual(show(found), stopped);
  assert.deepEqual(show(fact([pullRequest('MERGED')]), { 'link.pr': 'acme/shop#1,acme/api#9' }), stopped);
  assert.deepEqual(show(fact([pullRequest('MERGED')]), { 'link.pr': 'acme/shop#9' }), stopped);
  assert.equal(show(fact([pullRequest('MERGED')]), {}, [wait('time', '明日 9:00', 'web')])[0], '予定');

  const child = { ...session('t2', 'child'), parent: 't1' };
  const family = board([session('t1', 'web'), child], [], { facts: new Map([['t1', fact([pullRequest('MERGED')])], ['t2', { status: 'skipped' }]]) });
  assert.deepEqual(family.items.map(item => [item.name, item.label]), [['web', '再開できる'], ['child', '次の予定が未登録']]);
});

test('a pull request that ended before the last stop is not offered again', () => {
  const show = (prs, change = {}, extra = {}) => {
    const { items } = board([{ ...session('t1', 'web'), ...change }], [], { facts: new Map([['t1', fact(prs, extra)]]) });
    return [items[0].label, items[0].text];
  };
  const stopped = ['次の予定が未登録', ''];
  const merged = ['再開できる', 'PR がマージ済み。続きを確認'];
  assert.deepEqual(show([pullRequest('MERGED', 1, STOPPED + 1000)]), merged);
  for (const ended of [STOPPED - 1000, STOPPED, null]) assert.deepEqual(show([pullRequest('MERGED', 1, ended)]), stopped, String(ended));
  assert.deepEqual(show([pullRequest('MERGED')], { status_ms: NOW - 1000 }), stopped);
  assert.deepEqual(show([pullRequest('MERGED')], { status_ms: undefined }), stopped);
  assert.deepEqual(show([pullRequest('MERGED', 1, STOPPED - 1000), pullRequest('CLOSED', 2)]), ['再開できる', 'PR がクローズ済み。続きを確認']);
  const { items } = board([session('t1', 'web')], [], { facts: new Map([['t1', fact([pullRequest('MERGED', 1, STOPPED - 1000)])]]) });
  assert.match(detail(items[0]), /acme\/shop#1 はマージ済み/);
});

test('a merge stays known while its next check is due or has failed', () => {
  for (const extra of [{ stale: true }, { stale: true, failed: true }]) {
    const { items } = board([session('t1', 'web')], [], { facts: new Map([['t1', fact([pullRequest('MERGED')], extra)]]) });
    assert.deepEqual([items[0].label, items[0].text], ['再開できる', 'PR がマージ済み。続きを確認']);
    assert.doesNotMatch(detail(items[0]), /再確認できていない/);
  }
  const { items } = board([session('t1', 'web')], [], { facts: new Map([['t1', fact([pullRequest('CLOSED')], { stale: true, failed: true })]]) });
  assert.match(detail(items[0]), /クローズ済み（再確認できていない）/);
});

test('a planned row in a narrow pane keeps its whole time and its session', () => {
  const terminals = [session('t1', 'web-checkout'), session('t2', 'api')];
  const cases = [['2026-12-28 10:00', '12/28(月) 10:00'], ['2027-12-20 10:00', '2027/12/20(月) 10:00'], ['明日 9:00', '明日 9:00']];
  for (const [when, shown] of cases) {
    for (const others of [[], [session('t3', 'idle')]]) {
      const result = board([...terminals, ...others], [wait('time', when, 'web-checkout'), wait('time', when, 'api', { options: { title: '本番の確認' } })]);
      for (let cols = 36; cols <= 100; cols += 1) {
        const rows = layoutRows(result, { cols, now: NOW }).map(row => row.label).filter(label => label.startsWith('予定 '));
        const [first, second] = ['web-che', 'api'].map(name => rows.find(row => row.includes(name)));
        for (const row of [first, second]) assert.ok(row && width(row) <= cols && row.split(shown).length === 2, `${cols} ${rows.join('|')}`);
      }
    }
  }
  const result = board(terminals, [wait('time', '2026-12-28 10:00', 'api')]);
  const [item] = result.items.filter(({ wait: found }) => found);
  assert.ok(plainText(result, { cols: 36, now: NOW, errors: {} }).includes(`[${item.wait.short}]`));
  assert.match(JSON.stringify(detailSpec(item, { rows: 14, cols: 40, now: NOW })), new RegExp(item.wait.short));
});

test('the screen of a stopped session says what is known and offers three ways on', () => {
  const item = board([session('t1', 'web')], [], { facts: new Map([['t1', fact([pullRequest('MERGED')])]]) }).items[0];
  const last = { ...wait('review', '仕様: 締め日', 'web'), state: 'resolved', ext: { tool: 'hct', kind: 'review', outcome: 'approved', note: '月末締め' } };
  const shown = detail(item, { past: { status: 'ready', wait: last } });
  for (const part of [/3時間20分（08:40〜）/, /acme\/shop#1 はマージ済み/, /確認 仕様: 締め日 → approved 月末締め/, /webの続き/, /https:\/\/github\.com\/acme\/shop\/pull\/1/]) assert.match(shown, part);
  assert.match(detail(item, { past: { status: 'ready', wait: null } }), /なし（登録された待ちがない）/);
  assert.match(detail(item, { past: { status: 'failed' } }), /確認できない/);
  assert.match(detail(item), /確認中/);
  const [more, register, close] = actionsFor(item);
  assert.deepEqual([more.type, register.type, close.type], ['message', 'message', 'close']);
  const live = () => ({ terminals: [session('t1', 'web')], waits: [] });
  assert.equal(promptFor(more, item, live).text, '');
  assert.match(promptFor(register, item, live).text, /hct wait/);
  for (const rows of [14, 18, 24]) {
    const { elements } = detailSpec(item, { rows, cols: 40, now: NOW, past: { status: 'ready', wait: last } });
    const { rows: menu, root, ...lines } = elements;
    assert.ok(Object.keys(lines).length + menu.props.sections[0].entries.length <= rows - 1, `${rows}`);
    assert.equal(menu.props.sections[0].entries.length, 4);
  }
});

test('recurring schedules parse, compute next occurrences across DST and coalesce missed runs', () => {
  assert.deepEqual(parseEvery('毎日'), { kind: 'daily' });
  assert.deepEqual(parseEvery('weekdays'), { kind: 'weekdays' });
  assert.deepEqual(parseEvery('毎週'), { kind: 'weekly' });
  assert.deepEqual(parseEvery('30m'), { kind: 'interval', every: '30m', ms: 30 * 60_000 });
  for (const bad of ['0m', '91d', 'monthly', '1.5h', '']) {
    assert.throws(() => parseEvery(bad), error => error.exitCode === 2, bad);
  }

  const fridayNoon = at('2026-12-25T12:00:00+09:00');
  const weekday = parseSchedule('9:00', 'weekdays', fridayNoon);
  assert.equal(new Date(weekday.due).toISOString(), '2026-12-28T00:00:00.000Z');
  assert.equal(describeSchedule(weekday.schedule, fridayNoon), '平日 9:00');
  assert.throws(() => parseSchedule('2026-12-26 9:00', 'weekdays', fridayNoon), error => error.exitCode === 2 && /土日/.test(error.message));

  const fixed = parseSchedule('2026-12-28T09:00+09:00', 'daily', fridayNoon);
  const tokyoLocal = parseSchedule('9:00', 'daily', fridayNoon);
  process.env.TZ = 'America/New_York';
  assert.equal(new Date(nextOccurrence(fixed.schedule, fixed.due)).toISOString(), '2026-12-29T00:00:00.000Z');
  assert.equal(describeSchedule(fixed.schedule, fixed.due), '毎日 9:00 UTC+09:00');
  assert.equal(describeSchedule(tokyoLocal.schedule, fridayNoon), '毎日 9:00 Asia/Tokyo');

  const spring = parseSchedule('2027-03-13 2:30', 'daily', at('2027-03-12T12:00:00-05:00'));
  const springGap = nextOccurrence(spring.schedule, spring.due);
  assert.equal(new Date(springGap).toISOString(), '2027-03-14T07:00:00.000Z');
  assert.equal(new Date(nextOccurrence(spring.schedule, springGap)).toISOString(), '2027-03-15T06:30:00.000Z');

  const bareSpringDaily = parseSchedule('2:30', 'daily', at('2027-03-13T12:00:00-05:00'));
  assert.equal(new Date(bareSpringDaily.due).toISOString(), '2027-03-14T07:00:00.000Z');
  const bareSpringWeekly = parseSchedule('2:30', 'weekly', at('2027-03-13T12:00:00-05:00'));
  assert.equal(new Date(bareSpringWeekly.due).toISOString(), '2027-03-14T07:00:00.000Z');
  assert.equal(bareSpringWeekly.schedule.weekday, 0);

  const autumn = parseSchedule('2026-10-31 1:30', 'daily', at('2026-10-30T12:00:00-04:00'));
  const autumnFirst = nextOccurrence(autumn.schedule, autumn.due);
  assert.equal(new Date(autumnFirst).toISOString(), '2026-11-01T05:30:00.000Z');
  assert.equal(new Date(nextOccurrence(autumn.schedule, autumnFirst)).toISOString(), '2026-11-02T06:30:00.000Z');

  const bareAutumnDaily = parseSchedule('1:30', 'daily', at('2026-10-31T12:00:00-04:00'));
  assert.equal(new Date(bareAutumnDaily.due).toISOString(), '2026-11-01T05:30:00.000Z');

  const backwardDaily = nextOccurrence(fixed.schedule, fixed.due - 10 * 60_000, fixed.due);
  assert.equal(new Date(backwardDaily).toISOString(), '2026-12-29T00:00:00.000Z');

  const interval = parseSchedule('30m', '30m', fridayNoon);
  assert.equal(describeSchedule(interval.schedule, fridayNoon), '30分ごと');
  assert.equal(nextOccurrence(interval.schedule, interval.due + 100 * 60_000, interval.due), interval.due + 120 * 60_000);
  assert.equal(nextOccurrence(interval.schedule, interval.due - 10 * 60_000, interval.due), interval.due + 30 * 60_000);
});

test('a recurring time wait shows its schedule, joins dependency view, keeps non-approval wording and scopes revivals per run even with @ in owner', () => {
  const record = wait('time', '明日 9:00', 'batch', { options: { every: 'daily', title: '夜間バッチの確認' } });
  const peer = wait('time', '明日 9:00', 'other', { options: { every: 'daily', title: '夜間バッチの確認' } });
  assert.equal(record.recurring, true);
  assert.equal(scheduleOf(record).kind, 'daily');
  assert.equal(dueOf(record), at('2026-12-26T09:00:00+09:00'));
  assert.throws(() => buildWait({ kind: 'pr', reference: 'acme/shop#1', instruction: 'x', slug: 'batch', every: 'daily' }), error => error.exitCode === 2 && /--every/.test(error.message));

  const shared = layoutRows(board([session('t1', 'batch'), session('t2', 'other')], [record, peer]), { cols: 80, now: NOW }).map(row => row.label).join('\n');
  assert.match(shared, /── 依存 ──\n定期 明日 9:00（毎日 9:00） {2}2件が待つ/);
  const externalWatch = { ...record, ext: { tool: 'hct', kind: 'time' } };
  const externalPeer = { ...peer, ext: { tool: 'hct', kind: 'time' } };
  const watchLabels = layoutRows(board([session('t1', 'batch'), session('t2', 'other')], [externalWatch, externalPeer]), { cols: 80, now: NOW }).map(row => row.label).join('\n');
  assert.doesNotMatch(watchLabels, /── 依存 ──/);

  const waiting = board([session('t1', 'batch')], [record]);
  assert.deepEqual([waiting.items[0].category, waiting.items[0].label], ['planned', '定期']);
  assert.match(waiting.items[0].text, /明日 9:00（毎日 9:00） {2}夜間バッチの確認/);
  const waitingDetail = detail(waiting.items[0]);
  assert.match(waitingDetail, /定期予定/);
  assert.match(waitingDetail, /毎日 9:00/);
  assert.match(waitingDetail, /定期予定を止める/);
  assert.doesNotMatch(waitingDetail, /hct ok/);

  const triggered = { ...record, state: 'triggered', updated_at: new Date(NOW), ext: { ...record.ext, outcome: 'reached', note: '予定 2026-12-26(土) 9:00、実際 2026-12-26(土) 9:01（遅れ 1分）' } };
  const text = resumeText(triggered, dueOf(record) + 60_000);
  assert.match(text, /^\[hct の自動通知\] 定期予定 time-w\d+（夜間バッチの確認、毎日 9:00）の時刻になった。/);
  assert.match(text, /利用者の発言ではない.*許可は含まない.*hct ok time-w\d+ --done を実行して次回の予定へ進む/);
  const ready = board([session('t1', 'batch')], [triggered]);
  assert.equal(ready.items[0].category, 'resumable');
  assert.match(detail(ready.items[0]), /次回へ進める/);

  const atOwnerRecurring = { ...triggered, wait_id: 'alice@example.com/batch/time-w99' };
  const atOwnerWaiting = { ...record, wait_id: 'alice@example.com/batch/time-w99' };
  const atOwnerOneShot = { ...wait('time', '明日 9:00', 'batch'), wait_id: 'alice@example.com/batch/time-w98', state: 'triggered', updated_at: new Date(NOW) };
  const firstKey = revivalKey(atOwnerRecurring);
  assert.equal(firstKey, 'alice@example.com/batch/time-w99@2026-12-26T00:00:00.000Z');
  const counted = countStarts(
    { revivals: { [firstKey]: 2, [atOwnerOneShot.wait_id]: 1 } },
    [],
    [atOwnerWaiting, atOwnerOneShot],
    NOW,
  );
  assert.deepEqual(counted, { [atOwnerOneShot.wait_id]: 1 });
});
