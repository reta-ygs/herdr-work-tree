import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { buildBoard } from '../src/board.mjs';
import { inspectBeforeWait } from '../src/check.mjs';
import {
  chooseEnding, judgeCommit, judgeOwnReview, judgePullRequest, judgeRelease, judgeReleasePullRequest, judgeRun, newTags, tagCommit,
} from '../src/endings.mjs';
import { createGitHub, explain } from '../src/github.mjs';
import { githubTarget } from '../src/kinds.mjs';
import { plainText } from '../src/layout.mjs';
import { identify, readiness, resolveTarget, resumeText, runsAgent } from '../src/resume.mjs';
import { detailSpec } from '../src/spec.mjs';
import { checkStatus, readChecks, resumeStatus, watcherNotice, writeChecks } from '../src/status.mjs';
import { buildWait } from '../src/waits.mjs';

const START = Date.parse('2026-12-25T03:00:00.400Z');
const NOW = START + 60 * 60_000;
const at = minutes => new Date(Math.floor(START / 1000) * 1000 + minutes * 60_000).toISOString();
const baseline = (extra = {}) => ({ observed_at: new Date(START).toISOString(), ...extra });
const outcomeOf = (result, base = baseline()) => chooseEnding(result.endings, base).chosen?.outcome ?? null;
const SHA = 'a'.repeat(40);

let reviewId = 100;
const review = (state, minutes, extra = {}) => ({
  databaseId: reviewId += 1, url: 'https://github.com/o/r/pull/1#r', state, submittedAt: at(minutes),
  authorAssociation: 'MEMBER', authorCanPushToRepository: true, author: { __typename: 'User', login: 'bob' }, ...extra,
});
const pr = (extra = {}, reviews = []) => ({
  state: 'OPEN', createdAt: at(-600), mergedAt: null, closedAt: null, headRefOid: SHA, author: { login: 'alice' }, mergeCommit: null, reviews: { nodes: reviews }, ...extra,
});
const merged = minutes => ({ state: 'MERGED', mergedAt: at(minutes), closedAt: at(minutes), mergeCommit: { oid: SHA } });

test('only a new decision of a person with rights ends a pull request wait', () => {
  const judge = (...reviews) => outcomeOf(judgePullRequest(pr({}, reviews)));
  assert.equal(judge(review('APPROVED', 5)), 'approved');
  assert.equal(judge(review('CHANGES_REQUESTED', 5)), 'changes');
  assert.equal(judge(review('APPROVED', -5)), null);
  assert.equal(judge(review('DISMISSED', 5)), null);
  assert.equal(judge(review('COMMENTED', 5)), null);
  assert.equal(judge(review('APPROVED', 5, { author: { __typename: 'Bot', login: 'renovate' } })), null);
  assert.equal(judge(review('APPROVED', 5, { author: { __typename: 'User', login: 'Alice' } })), null);
  assert.equal(judge(review('APPROVED', 5, { author: null })), null);
  assert.equal(judge(review('APPROVED', 5, { authorAssociation: 'NONE', authorCanPushToRepository: false })), null);
  assert.equal(judge(review('APPROVED', 5, { authorAssociation: 'CONTRIBUTOR' })), 'approved');
  assert.equal(judge(review('CHANGES_REQUESTED', 9), review('APPROVED', 7)), 'approved');
  const mine = review('APPROVED', 5, { author: { __typename: 'User', login: 'Me' } });
  assert.equal(outcomeOf(judgePullRequest(pr({}, [mine]), 'me')), null);
  assert.equal(outcomeOf(judgePullRequest(pr({}, [mine, review('CHANGES_REQUESTED', 7)]), 'me')), 'changes');
});

test('merging and closing end a pull request wait, the earliest fact wins', () => {
  assert.equal(outcomeOf(judgePullRequest(pr(merged(5)))), 'merged');
  assert.equal(outcomeOf(judgePullRequest(pr({ state: 'CLOSED', closedAt: at(5) }))), 'closed');
  assert.equal(outcomeOf(judgePullRequest(pr())), null);
  assert.equal(outcomeOf(judgePullRequest(pr(merged(9), [review('APPROVED', 7)]))), 'approved');
  assert.equal(outcomeOf(judgePullRequest(pr(merged(9), [review('APPROVED', -7)]))), 'merged');
});

test('an old fact is surfaced, and an equal second is decided by the recorded state', () => {
  const old = chooseEnding(judgePullRequest(pr(merged(-5))).endings, baseline());
  assert.deepEqual([old.chosen, old.before.outcome], [null, 'merged']);
  assert.equal(chooseEnding(judgePullRequest(pr({}, [review('APPROVED', -5)])).endings, baseline()).before, null);
  const choose = (value, base) => outcomeOf(judgePullRequest(value, 'me', base), base);
  assert.equal(choose(pr(merged(0)), baseline()), null);
  assert.equal(choose(pr(merged(0)), baseline({ pr_state: 'open' })), 'merged');
  const same = review('APPROVED', 0);
  assert.equal(choose(pr({}, [same]), baseline()), null);
  assert.equal(choose(pr({}, [same]), baseline({ review_id: same.databaseId })), null);
  assert.equal(choose(pr({}, [same]), baseline({ review_id: same.databaseId - 1 })), 'approved');
  assert.equal(chooseEnding(judgePullRequest(pr(merged(5))).endings, {}).chosen, null);
  assert.equal(chooseEnding(judgePullRequest(pr(merged(5))).endings, baseline(), ({ outcome }) => outcome === 'closed').chosen, null);
});

test('a review wait accepts only a formal review of the user', () => {
  const mine = (state, minutes) => review(state, minutes, { author: { __typename: 'User', login: 'Me' } });
  const judge = (...reviews) => outcomeOf(judgeOwnReview(pr({}, reviews), 'me'));
  assert.equal(judge(mine('APPROVED', 5)), 'approved');
  assert.equal(judge(mine('CHANGES_REQUESTED', 5)), 'changes');
  assert.equal(judge(mine('COMMENTED', 5)), null);
  assert.equal(judge(mine('DISMISSED', 5)), null);
  assert.equal(judge(mine('APPROVED', -5)), null);
  assert.equal(judge(review('APPROVED', 5)), null);
  assert.match(judgeOwnReview(pr({ author: { login: 'ME' } }), 'me').notice, /hct ok/);
  assert.match(judgeOwnReview(pr(merged(5)), 'me').notice, /マージ済み/);
  assert.deepEqual(judgeOwnReview(pr(merged(5)), 'me').endings, []);
  assert.ok(judgeOwnReview(pr(), undefined).error);
});

let id = 1000;
const suite = (minutes, extra = {}) => ({
  databaseId: id += 1, status: 'COMPLETED', conclusion: 'SUCCESS', createdAt: at(minutes), updatedAt: at(minutes + 3),
  branch: { name: 'feat' }, workflowRun: { event: 'push', workflow: { databaseId: 1 } }, ...extra,
});
const runIn = (owner, extra = {}) => ({
  __typename: 'CheckRun', databaseId: id += 1, name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: owner.createdAt, completedAt: owner.updatedAt,
  checkSuite: { databaseId: owner.databaseId, createdAt: owner.createdAt, app: { slug: 'x' } }, ...extra,
});
const status = (state, minutes) => ({ __typename: 'StatusContext', id: `s${id += 1}`, context: 'ci/x', state, createdAt: at(minutes) });
const commit = (contexts, suites = []) => ({ oid: SHA, contexts, suites });
const ci = (contexts, suites, options = {}) => judgeCommit(commit(contexts, suites), { now: NOW, baseline: baseline(), ...options });

test('CI ends only when every check run, status and workflow is finished', () => {
  const a = suite(5);
  const b = suite(5, { workflowRun: { event: 'push', workflow: { databaseId: 2 } } });
  assert.equal(outcomeOf(ci([runIn(a), runIn(b)], [a, b])), 'passed');
  assert.equal(outcomeOf(ci([runIn(a), runIn(b, { conclusion: 'SKIPPED' }), runIn(b, { conclusion: 'NEUTRAL' })], [a, b])), 'passed');
  for (const conclusion of ['FAILURE', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE']) assert.equal(outcomeOf(ci([runIn(a, { conclusion })], [a])), 'failed', conclusion);
  assert.equal(outcomeOf(ci([runIn(a, { conclusion: 'CANCELLED' })], [a])), 'cancelled');
  assert.equal(outcomeOf(ci([runIn(a, { conclusion: 'CANCELLED' }), runIn(a, { conclusion: 'FAILURE' })], [a])), 'failed');
  assert.equal(outcomeOf(ci([runIn(a), status('PENDING', 5)], [a])), null);
  assert.equal(outcomeOf(ci([runIn(a), status('ERROR', 5)], [a])), 'failed');
  assert.equal(outcomeOf(ci([status('SUCCESS', 5)])), 'passed');
  assert.equal(outcomeOf(ci([runIn(a, { status: 'IN_PROGRESS', conclusion: null, completedAt: null })], [a])), null);
  assert.ok(ci([runIn(a, { conclusion: 'NEW_WORD' })], [a]).error);
});

test('CI without checks, between jobs or just started is not finished', () => {
  assert.match(ci([], []).notice, /チェックがまだない/);
  const idleApp = suite(5, { status: 'QUEUED', conclusion: null, workflowRun: null });
  assert.match(ci([], [idleApp]).notice, /チェックがまだない/);
  const done = suite(5);
  assert.equal(outcomeOf(ci([runIn(done)], [done, idleApp])), 'passed');
  const running = suite(5, { status: 'IN_PROGRESS', conclusion: null });
  assert.equal(outcomeOf(ci([runIn(running)], [running])), null);
  for (const event of ['schedule', 'issues', 'issue_comment']) {
    const unrelated = suite(50, { status: 'IN_PROGRESS', conclusion: null, workflowRun: { event, workflow: { databaseId: 9 } } });
    assert.equal(outcomeOf(ci([runIn(done)], [done, unrelated])), 'passed', event);
    assert.match(ci([], [unrelated]).notice, /チェックがまだない/, event);
  }
  const broken = suite(5, { conclusion: 'STARTUP_FAILURE' });
  assert.equal(outcomeOf(ci([], [broken])), 'failed');
  const app = suite(5, { workflowRun: null, updatedAt: at(5) });
  const quick = [[runIn(app)], [app]];
  assert.equal(outcomeOf(ci(...quick, { now: Date.parse(at(5)) + 59_000 })), null);
  assert.equal(outcomeOf(ci(...quick, { now: Date.parse(at(5)) + 60_000 })), 'passed');
  assert.equal(outcomeOf(ci(...quick, { now: Date.parse(at(9)) + 59_000, since: Date.parse(at(9)) })), null);
  assert.equal(ci(...quick).endings[0].time, Date.parse(at(6)));
});

test('jobs of workflows that do not belong to the commit never decide CI', () => {
  const done = suite(5);
  for (const event of ['schedule', 'issues', 'workflow_run', 'workflow_dispatch', 'repository_dispatch']) {
    const unrelated = suite(50, { conclusion: 'FAILURE', workflowRun: { event, workflow: { databaseId: 9 } } });
    const failed = runIn(unrelated, { conclusion: 'FAILURE' });
    const running = runIn(unrelated, { name: 'late', status: 'IN_PROGRESS', conclusion: null, completedAt: null });
    assert.equal(outcomeOf(ci([runIn(done), failed], [done, unrelated])), 'passed', event);
    assert.equal(outcomeOf(ci([runIn(done), running], [done, unrelated])), 'passed', event);
    assert.match(ci([failed], [unrelated]).notice, /チェックがまだない/, event);
  }
  for (const workflowRun of [null, { event: 'dynamic', workflow: { databaseId: 9 } }]) {
    const other = suite(6, { conclusion: 'FAILURE', workflowRun });
    assert.equal(outcomeOf(ci([runIn(done), runIn(other, { conclusion: 'FAILURE' })], [done, other])), 'failed', workflowRun?.event);
  }
});

test('a check run that finishes again is a new completion', () => {
  const external = suite(2, { workflowRun: null });
  const failed = runIn(external, { conclusion: 'FAILURE' });
  const keyOf = check => ci([check], [external]).endings[0].key;
  assert.deepEqual(keyOf(failed), keyOf({ ...failed }));
  assert.notDeepEqual(keyOf(failed), keyOf({ ...failed, startedAt: at(20), completedAt: at(21) }));
});

test('a skipped check never replaces a real result', () => {
  const external = suite(2, { workflowRun: null });
  const later = { startedAt: at(9), completedAt: at(9) };
  const skipped = runIn(external, { ...later, conclusion: 'SKIPPED' });
  assert.equal(outcomeOf(ci([runIn(external, { conclusion: 'FAILURE' }), skipped], [external])), 'failed');
  assert.equal(outcomeOf(ci([skipped, runIn(external, { status: 'IN_PROGRESS', conclusion: null, completedAt: null })], [external])), null);
  assert.equal(outcomeOf(ci([skipped], [external])), 'passed');
  assert.equal(outcomeOf(ci([runIn(external, { conclusion: 'FAILURE' }), skipped, runIn(external, later)], [external])), 'passed');

  const cancelled = suite(5, { conclusion: 'CANCELLED' });
  const hollow = suite(8);
  const nothing = [runIn(hollow, { conclusion: 'SKIPPED' }), runIn(hollow, { name: 'lint', conclusion: 'SKIPPED' })];
  assert.equal(outcomeOf(ci([runIn(cancelled, { conclusion: 'CANCELLED' }), ...nothing], [cancelled, hollow])), 'cancelled');
  assert.equal(outcomeOf(ci(nothing, [cancelled, hollow])), 'cancelled');
  const partial = [runIn(hollow, { conclusion: 'SKIPPED' }), runIn(hollow, { name: 'lint' })];
  assert.equal(outcomeOf(ci([runIn(cancelled, { conclusion: 'FAILURE' }), ...partial], [cancelled, hollow])), 'failed');
  assert.equal(outcomeOf(ci([runIn(cancelled, { conclusion: 'CANCELLED' }), ...partial], [cancelled, hollow])), 'cancelled');
  assert.equal(outcomeOf(ci([runIn(cancelled, { name: 'gone', conclusion: 'CANCELLED' }), ...partial], [cancelled, hollow])), 'passed');
  const tested = suite(11);
  assert.equal(outcomeOf(ci([runIn(cancelled, { conclusion: 'CANCELLED' }), ...partial, runIn(tested)], [cancelled, hollow, tested])), 'passed');
});

test('a rerun and a newer run of the same workflow replace the old result', () => {
  const old = suite(5, { conclusion: 'CANCELLED' });
  const fresh = suite(8);
  const lost = runIn(old, { name: 'only-in-old', conclusion: 'CANCELLED' });
  assert.equal(outcomeOf(ci([lost, runIn(fresh)], [old, fresh])), 'passed');
  const other = suite(4, { workflowRun: { event: 'pull_request', workflow: { databaseId: 1 } }, conclusion: 'FAILURE' });
  assert.equal(outcomeOf(ci([runIn(other, { conclusion: 'FAILURE' }), runIn(fresh)], [other, fresh])), 'failed');
  const first = ci([runIn(fresh)], [fresh]).endings[0];
  const second = ci([runIn(fresh)], [fresh]).endings[0];
  assert.notDeepEqual(first.key, second.key);
  const external = suite(2, { workflowRun: null });
  const [failed, passed] = [runIn(external, { conclusion: 'FAILURE' }), runIn(external, { startedAt: at(9), completedAt: at(10) })];
  assert.equal(outcomeOf(ci([passed, failed], [external])), 'passed');
});

test('a newer run that skipped its jobs does not hide the run that tested the commit', () => {
  const skippedSuite = suite(8, { conclusion: 'SKIPPED' });
  const skipped = runIn(skippedSuite, { conclusion: 'SKIPPED' });
  const running = suite(5, { status: 'IN_PROGRESS', conclusion: null });
  assert.equal(outcomeOf(ci([runIn(running, { status: 'IN_PROGRESS', conclusion: null, completedAt: null }), skipped], [running, skippedSuite])), null);
  assert.equal(outcomeOf(ci([skipped], [running, skippedSuite])), null);
  for (const [conclusion, expected] of [['FAILURE', 'failed'], ['CANCELLED', 'cancelled'], ['SUCCESS', 'passed']]) {
    const old = suite(5, { conclusion });
    assert.equal(outcomeOf(ci([runIn(old, { conclusion }), skipped], [old, skippedSuite])), expected, conclusion);
    assert.equal(outcomeOf(ci([skipped], [old, skippedSuite])), expected, conclusion);
  }
  const failed = suite(5, { conclusion: 'FAILURE' });
  const partial = suite(8);
  const [lost, broken] = [runIn(failed, { conclusion: 'FAILURE' }), runIn(failed, { name: 'lint', conclusion: 'FAILURE' })];
  assert.equal(outcomeOf(ci([lost, runIn(partial)], [failed, partial])), 'passed');
  assert.equal(outcomeOf(ci([lost, broken, runIn(partial), runIn(partial, { name: 'lint', conclusion: 'SKIPPED' })], [failed, partial])), 'failed');
});

test('a single run ends with its own conclusion', () => {
  const run = extra => ({ id: 5, run_attempt: 1, status: 'completed', conclusion: 'success', created_at: at(1), updated_at: at(5), head_sha: SHA, ...extra });
  assert.equal(outcomeOf(judgeRun(run())), 'passed');
  assert.equal(outcomeOf(judgeRun(run({ conclusion: 'cancelled' }))), 'cancelled');
  assert.equal(outcomeOf(judgeRun(run({ conclusion: 'timed_out' }))), 'failed');
  assert.equal(outcomeOf(judgeRun(run({ status: 'in_progress', conclusion: null }))), null);
  assert.ok(judgeRun({}).error);
  assert.ok(judgeRun(run({ conclusion: null })).error);
});

let runId = 9000;
const action = (minutes, extra = {}) => ({
  id: runId += 1, run_attempt: 1, workflow_id: 1, event: 'push', head_branch: 'main', status: 'completed', conclusion: 'success', created_at: at(minutes), updated_at: at(minutes + 3), ...extra,
});

test('a release pull request ends with the Actions of its merge commit', () => {
  const judge = (value, runs, now = NOW) => judgeReleasePullRequest(value, runs, { now, baseline: baseline() });
  const outcome = (...args) => outcomeOf(judge(...args));
  assert.equal(outcome(pr(), []), null);
  assert.equal(outcome(pr({ state: 'CLOSED', closedAt: at(5) }), []), 'closed');
  assert.equal(outcome(pr(merged(5)), [action(5)]), 'published');
  assert.equal(outcome(pr(merged(5)), [action(5), action(5, { workflow_id: 2, conclusion: 'failure' })]), 'failed');
  assert.equal(outcome(pr(merged(5)), [action(5, { conclusion: 'cancelled' })]), 'cancelled');
  assert.equal(outcome(pr(merged(5)), [action(5), action(5, { workflow_id: 2, status: 'waiting', conclusion: null })]), null);
  assert.equal(outcome(pr(merged(5)), [action(5), action(20, { event: 'schedule', status: 'in_progress', conclusion: null })]), 'published');
  for (const event of ['workflow_run', 'workflow_dispatch']) {
    assert.equal(outcome(pr(merged(5)), [action(5), action(6, { workflow_id: 2, event, conclusion: 'failure' })]), 'published', event);
    assert.equal(outcome(pr(merged(5)), [action(5), action(6, { workflow_id: 2, event, status: 'in_progress', conclusion: null })]), 'published', event);
  }
  assert.match(judge(pr(merged(5)), [action(5)]).endings[0].note, /後続は未確認/);
  assert.equal(outcome(pr(merged(5)), [action(5, { status: 'in_progress', conclusion: null }), action(9)]), null);
  assert.equal(outcome(pr(merged(5)), [action(5, { conclusion: 'failure' }), action(9, { conclusion: 'skipped' })]), 'failed');
  assert.equal(outcome(pr(merged(5)), [action(5, { conclusion: 'failure' }), action(9)]), 'published');
  assert.equal(outcome(pr(merged(5)), [action(5)], Date.parse(at(8)) + 59_000), null);
  assert.ok(judge(pr(merged(5)), [{ id: 1 }]).error);
});

test('a release without any workflow ends after a grace period', () => {
  const judge = now => judgeReleasePullRequest(pr(merged(5)), [action(6, { event: 'schedule' })], { now, baseline: baseline() });
  assert.match(judge(Date.parse(at(14))).notice, /開始待ち/);
  assert.equal(outcomeOf(judge(Date.parse(at(14)))), null);
  const [ending] = judge(Date.parse(at(15))).endings;
  assert.deepEqual([ending.outcome, ending.note], ['published', 'Actions の実行なし']);
});

test('a release tag prefers its own runs over those of the commit', () => {
  const judge = (runs, now = NOW, since = Date.parse(at(5))) => judgeRelease(runs, { sha: SHA, tag: 'v1.2.0', since, now, after: START });
  const tagged = extra => action(6, { head_branch: 'v1.2.0', ...extra });
  assert.equal(outcomeOf(judge([tagged(), action(6, { conclusion: 'failure' })])), 'published');
  assert.equal(outcomeOf(judge([tagged({ status: 'queued', conclusion: null }), action(6)])), null);
  assert.equal(outcomeOf(judge([tagged({ event: 'release', conclusion: 'failure' })])), 'failed');
  assert.equal(outcomeOf(judge([action(4, { status: 'in_progress', conclusion: null })])), null);
  assert.equal(outcomeOf(judge([action(4, { conclusion: 'failure' })])), 'failed');
  assert.equal(outcomeOf(judge([action(-60, { conclusion: 'failure' })])), 'published');
  assert.equal(outcomeOf(judge([action(-60)], Date.parse(at(14)))), null);
  assert.equal(outcomeOf(judge([action(1)], Date.parse(at(9)), Date.parse(at(8.5)))), null);
});

test('a release without runs keeps the completion that was recorded first', () => {
  const recorded = { event_id: 'me/evt-1', time: at(-30), outcome: 'failed' };
  const judge = (runs, extra) => judgeRelease(runs, { sha: SHA, tag: 'v1.2.0', since: NOW, now: NOW, after: START, ...extra });
  assert.equal(judge([], {}).idle, true);
  const { endings: [ending] } = judge([], { recorded });
  assert.deepEqual([ending.outcome, ending.time, ending.recorded], ['failed', Date.parse(at(-30)), 'me/evt-1']);
  const { chosen, before } = chooseEnding([ending], baseline());
  assert.deepEqual([chosen, before.outcome], [null, 'failed']);
  assert.equal(outcomeOf(judge([action(5, { head_branch: 'v1.2.0' })], { recorded })), 'published');
});

test('a recorded release gives way to runs that finished after it', () => {
  const judge = (recorded, ...runs) => judgeRelease(runs, { sha: SHA, tag: 'v1.2.0', since: NOW, now: NOW, after: START, recorded });
  const record = (outcome, minutes) => ({ event_id: 'me/evt-1', time: at(minutes), outcome });
  const outcomes = result => result.endings.map(({ outcome, time }) => [outcome, time]);
  const rerun = action(-60, { run_attempt: 2, updated_at: at(-20) });
  assert.deepEqual(outcomes(judge(record('failed', -50), rerun)), [['published', Date.parse(at(-19))]]);
  assert.deepEqual(outcomes(judge(record('failed', -50), rerun, action(-60, { workflow_id: 2, conclusion: 'failure' }))), [['failed', Date.parse(at(-19))]]);
  assert.deepEqual(outcomes(judge(record('published', -10), action(-60, { conclusion: 'failure' }))), [['published', Date.parse(at(-10))]]);
});

test('a tag created after the baseline has its own completion', () => {
  const [plain, first, second] = [{}, { isNew: true }, { isNew: true, since: START + 60_000 }]
    .map(extra => judgeRelease([], { sha: SHA, tag: 'v1.2.0', since: START, now: NOW, after: START, ...extra }).endings[0].key);
  assert.notDeepEqual(plain, first);
  assert.notDeepEqual(first, second);
});

test('only tags that are new since the baseline match a wildcard', () => {
  const tag = (name, minutes = -900) => ({ name, target: { __typename: 'Commit', oid: SHA, committedDate: at(minutes) } });
  const names = (tags, base) => newTags(tags, 'v1.*', base).map(({ name }) => name);
  assert.deepEqual(names([tag('v1.2'), tag('v1.1'), tag('v2.0'), tag('old-v1.9')], baseline({ tags: ['v1.1'] })), ['v1.2']);
  assert.deepEqual(names([tag('v1.2'), tag('v1.1')], baseline({ tags: [] })), ['v1.2', 'v1.1']);
  assert.deepEqual(names([tag('v1.3', 5), tag('v1.2')], baseline()), ['v1.3']);
  const annotated = { name: 'v1.4', target: { __typename: 'Tag', oid: 'b', tagger: { date: at(5) }, target: { oid: SHA } } };
  assert.deepEqual(names([annotated], baseline()), ['v1.4']);
  assert.equal(tagCommit(annotated), SHA);
  const full = Array.from({ length: 100 }, (_, index) => `v1.${200 - index}`);
  assert.deepEqual(names([tag('v1.201'), ...full.slice(0, 98).map(name => tag(name)), tag('v1.5')], baseline({ tags: full })), ['v1.201']);
});

const register = (kind, reference, extra = {}) => buildWait({ kind, reference, instruction: 'next', slug: 'a', now: new Date(START), ...extra });

test('only one-shot GitHub waits registered by hct are checked', () => {
  const part = wait => githubTarget(wait)?.part ?? null;
  assert.deepEqual(['o/r#1', 'o/r@abcdef1', 'o/r@main', 'https://github.com/o/r/actions/runs/9'].map(ref => part(register('ci', ref))), ['head', 'commit', 'branch', 'run']);
  assert.deepEqual([part(register('release-tag', 'o/r@v1')), part(register('release-tag', 'o/r@v1*'))], ['tag', 'tags']);
  assert.deepEqual([part(register('review', 'o/r#1')), part(register('review', '仕様')), part(register('slack', 'C1/1700000000.123456'))], ['pr', null, null]);
  const base = register('ci', 'o/r#1');
  assert.equal(part({ ...base, recurring: true }), null);
  assert.equal(part({ ...base, ext: { ...base.ext, tool: 'other' } }), null);
  assert.equal(part({ ...base, waiting_for: { all: base.waiting_for.any } }), null);
  assert.equal(part({ ...base, waiting_for: { any: [{ event: 'ci.passed', match: { a: 1 } }] } }), null);
  for (const repo of ['o/..', 'o/r/x', '../r', 7, null]) assert.equal(part({ ...base, ext: { ...base.ext, github: { repo, pr: 1 } } }), null, `${repo}`);
});

const reply = (body, code = 0, stderr = '') => ({ code, stdout: typeof body === 'string' ? body : JSON.stringify(body), stderr });

test('failures are named and never read as an answer', () => {
  const reason = (...args) => explain(reply(...args)).error;
  assert.deepEqual([reason('', 'ENOENT').everyone, reason('', 'ETIMEDOUT').everyone], [true, false]);
  assert.ok(reason('', 1, 'gh: API rate limit exceeded (HTTP 403)').limited);
  assert.ok(reason('', 1, 'error connecting to api.github.com').everyone);
  assert.ok(reason('', 1, 'To get started with GitHub CLI, please run:  gh auth login').everyone);
  assert.deepEqual([reason('{}', 1, 'gh: Not Found (HTTP 404)').everyone, reason('{}', 1, 'gh: Not Found (HTTP 404)').limited], [false, false]);
});

test('requests are batched, run one at a time and stop after a general failure', async () => {
  let running = 0;
  let most = 0;
  let mode = 'ok';
  const calls = [];
  const run = async (command, args, { input, timeout }) => {
    assert.equal(command, 'gh');
    assert.ok(timeout <= 15_000);
    running += 1;
    most = Math.max(most, running);
    await new Promise(resolve => setImmediate(resolve));
    running -= 1;
    const { query, variables } = JSON.parse(input);
    assert.match(query, /^query\(/);
    const count = Object.keys(variables).filter(name => name.startsWith('o')).length;
    calls.push(count);
    if (mode === 'offline') return reply('', 1, 'error connecting to api.github.com');
    if (mode === 'slow') return reply('', 'ETIMEDOUT');
    const data = { viewer: { login: 'me' }, rateLimit: { remaining: mode === 'low' ? 50 : 4000, resetAt: at(70) } };
    for (let index = 0; index < count; index += 1) data[`r${index}`] = { pullRequest: index === 1 ? null : { state: 'OPEN' } };
    return reply({ data, errors: [{ type: 'NOT_FOUND', path: ['r1', 'pullRequest'], message: 'x' }] }, 1, 'gh: x');
  };
  const targets = Array.from({ length: 25 }, (_, index) => ({ part: 'pr', owner: 'o', name: 'r', pr: index + 1 }));
  const ask = async () => {
    calls.length = 0;
    const github = createGitHub({ run, now: () => NOW });
    return { github, answers: await github.ask(targets) };
  };
  const { answers, github } = await ask();
  assert.deepEqual([calls, most, github.halted], [[10, 10, 5], 1, null]);
  assert.deepEqual(answers.map(answer => Boolean(answer.error)).filter(Boolean).length, 3);
  assert.equal(answers[1].error.reason, '見つからないか、権限がない');
  for (const [name, expected] of [['offline', 1], ['slow', 2], ['low', 1]]) {
    mode = name;
    const result = await ask();
    assert.equal(calls.length, expected, name);
    assert.ok(result.github.halted, name);
    assert.ok(result.answers.at(-1).error, name);
  }
  const late = createGitHub({ run, now: () => NOW, deadline: NOW });
  assert.ok((await late.ask(targets.slice(0, 1)))[0].error.skipped);
});

test('a batch that is too heavy is split until its healthy waits are answered', async () => {
  const targets = Array.from({ length: 10 }, (_, index) => ({ part: 'pr', owner: 'o', name: 'r', pr: index + 1 }));
  const answerTo = failing => async (_, __, { input }) => {
    const { variables } = JSON.parse(input);
    const numbers = Object.keys(variables).filter(name => name.startsWith('p')).map(name => variables[name]);
    if (numbers.length > 5 || numbers.includes(7)) return failing;
    return reply({ data: { viewer: { login: 'me' }, ...Object.fromEntries(numbers.map((_, index) => [`r${index}`, { pullRequest: {} }])) } });
  };
  const failures = [
    reply('', 1, 'gh: HTTP 502'),
    reply({ data: { viewer: { login: 'me' } }, errors: [{ message: 'Something went wrong' }] }, 1, 'gh: Something went wrong'),
  ];
  for (const failing of failures) {
    const github = createGitHub({ run: answerTo(failing), now: () => NOW });
    const answers = await github.ask(targets);
    assert.deepEqual(answers.flatMap(({ error }, index) => (error ? [index + 1] : [])), [7]);
    assert.equal(github.halted, null);
  }
  const once = answerTo(reply('', 'ETIMEDOUT'));
  const github = createGitHub({ run: once, now: () => NOW });
  assert.ok((await github.ask(targets)).slice(0, 5).every(({ value }) => value));
});

test('a commit with more than 100 Actions runs is read by event', async () => {
  const pushes = Array.from({ length: 101 }, () => action(5));
  const paths = [];
  let total = 0;
  const run = async (_, args) => {
    const [event, page = '1'] = ['event=', 'page='].map(name => args.find(word => word.startsWith(name))?.slice(name.length));
    paths.push([event, page].join(':'));
    const found = event === 'push' ? pushes : event ? [] : Array.from({ length: 166 }, () => action(5, { event: 'schedule' }));
    return reply({ total_count: found.length + total, workflow_runs: found.slice((page - 1) * 100, page * 100) });
  };
  const target = { owner: 'o', name: 'r' };
  const { value } = await createGitHub({ run }).runs(target, SHA);
  assert.deepEqual(value.map(({ id: found }) => found), pushes.map(({ id: found }) => found));
  assert.deepEqual(paths, [':1', 'push:1', 'push:2', 'create:1', 'release:1']);
  total = 900;
  assert.match((await createGitHub({ run }).runs(target, SHA)).error.reason, /多すぎる/);
});

test('every page of checks is read before CI is judged', async () => {
  const page = (nodes, next) => ({ nodes, pageInfo: { hasNextPage: Boolean(next), endCursor: next ?? null } });
  const owner = suite(5);
  let broken = false;
  const run = async (_, __, { input }) => {
    const { variables, query } = JSON.parse(input);
    assert.equal(variables.c, 'c1');
    assert.doesNotMatch(query, /checkSuites/);
    return reply({ data: { r0: { object: broken ? null : { statusCheckRollup: { contexts: page([runIn(owner, { conclusion: 'FAILURE' })]) } } } } });
  };
  const github = createGitHub({ run });
  const first = { oid: SHA, statusCheckRollup: { contexts: page([runIn(owner)], 'c1') }, checkSuites: page([owner]) };
  const { value } = await github.complete({ owner: 'o', name: 'r' }, first);
  assert.equal(outcomeOf(judgeCommit(value, { now: NOW, baseline: baseline() })), 'failed');
  broken = true;
  assert.ok((await github.complete({ owner: 'o', name: 'r' }, first)).error);
});

test('a merge-only wait accepts nothing but the end of the pull request', () => {
  const outcomes = (kind, extra) => register(kind, 'o/r#1', extra).waiting_for.any.map(leaf => leaf.event);
  assert.deepEqual(outcomes('pr', { merged: true }), ['pr.merged', 'pr.closed']);
  assert.equal(outcomes('pr').length, 4);
  assert.equal(githubTarget(register('pr', 'o/r#1', { merged: true })).part, 'pr');
  assert.throws(() => outcomes('ci', { merged: true }), /--merged/);
});

test('registration reports what is already over and records the baseline', async () => {
  const inspect = (wait, answer) => inspectBeforeWait(wait, {
    now: () => NOW, run: async (_, args) => (args.includes('graphql') ? reply({ data: { viewer: { login: 'me' }, r0: answer } }) : reply({ total_count: 0, workflow_runs: [] })),
  });
  const approved = review('APPROVED', -5);
  const open = await inspect(register('pr', 'o/r#1'), { pullRequest: pr({}, [approved]) });
  assert.deepEqual([open.status, open.facts], ['open', { pr_state: 'open', review_id: approved.databaseId, head_sha: SHA }]);
  assert.equal((await inspect(register('pr', 'o/r#1'), { pullRequest: pr(merged(-5)) })).ending.outcome, 'merged');
  const done = suite(-50);
  const page = nodes => ({ nodes, pageInfo: { hasNextPage: false } });
  const head = oid => ({ pullRequest: { createdAt: at(-90), headRefOid: SHA, commits: { nodes: [{ commit: { oid, statusCheckRollup: { contexts: page([runIn(done)]) }, checkSuites: page([done]) } }] } } });
  assert.equal((await inspect(register('ci', 'o/r#1'), head(SHA))).ending.outcome, 'passed');
  assert.equal((await inspect(register('ci', 'o/r#1'), head('b'.repeat(40)))).status, 'open');
  const tags = await inspect(register('release-tag', 'o/r@v1*'), { refs: { nodes: [{ name: 'v1.1', target: { __typename: 'Commit', oid: SHA, committedDate: at(-5) } }] } });
  assert.deepEqual([tags.status, tags.facts, tags.existing], ['open', { tags: ['v1.1'] }, 'v1.1']);
  assert.equal((await inspect(register('pr', 'o/r#1'), null)).status, 'unknown');
  assert.equal((await inspectBeforeWait(register('review', '仕様'), { run: () => assert.fail('gh') })).status, 'unsupported');
});

const live = (address, extra = {}) => ({ address, state: 'live', labels: {}, created_ms: START - 1000, ...extra });

test('a resume instruction has exactly one safe destination', () => {
  const created_ms = START - 1000;
  const to = (target, terminals, destination = { core: 'c1', terminal: target.split(':')[1] === 't2' ? 't2' : 't1', created_ms }, core = 'c1') => {
    const found = resolveTarget({ core, terminals }, { then: { target }, ext: { destination } });
    return found.terminal?.address ?? found.reason;
  };
  const named = address => live(address, { labels: { 'tree.slug': 'api' } });
  assert.equal(to('session:api', [named('t1'), live('t2')]), 't1');
  assert.match(to('session:api', [named('t1'), named('t2')]), /絞れない/);
  assert.match(to('session:api', [live('t1')]), /ない/);
  assert.equal(to('terminal:t2', [live('t2')]), 't2');
  assert.match(to('terminal:t2', [live('t2', { created_ms: START + 5000 })]), /別のセッション/);
  assert.match(to('mailto:x', [live('t2')]), /読み取れない/);
  assert.match(to('session:api', [named('t9')]), /別のセッション/);
  assert.match(to('session:api', [{ ...named('t1'), created_ms: START + 5000 }]), /別のセッション/);
  assert.match(to('session:api', [named('t1')], undefined, 'c2'), /別の hc/);
  assert.match(to('session:api', [named('t1')], undefined, null), /別の hc/);
  for (const destination of [null, {}, { core: 'c1' }]) assert.match(to('session:api', [named('t1')], destination), /登録時/);

  const terminals = [named('t1'), live('t2')];
  assert.deepEqual(identify({ core: 'c1', terminals }, 'session:api'), { core: 'c1', terminal: 't1', created_ms });
  assert.deepEqual(identify({ core: 'c1', terminals }, 'terminal:t2'), { core: 'c1', terminal: 't2', created_ms });
  assert.equal(identify({ core: null, terminals }, 'session:api'), null);
  assert.equal(identify({ core: 'c1', terminals }, 'session:other'), null);
  assert.equal(identify({ core: 'c1', terminals: [named('t1'), named('t3')] }, 'session:api'), null);

  const ready = (programs, extra = {}) => readiness({ state: 'live', status: { app: 'claude', state: 'idle' }, pid: 1, ...extra }, () => programs);
  const claude = [['claude']];
  assert.equal(ready(claude), '');
  assert.equal(ready(claude, { status: { app: 'claude', state: 'done' } }), '');
  for (const state of ['working', 'blocked', 'error']) assert.ok(ready(claude, { status: { app: 'claude', state } }), state);
  assert.ok(ready(claude, { status: null }));
  assert.ok(ready(claude, { status: { state: 'idle' } }));
  assert.ok(ready(claude, { state: 'finished' }));
  assert.match(ready([]), /確認できない/);
  assert.match(ready([['-zsh']]), /報告元のエージェントではない/);
});

test('only the agent that reported the status counts as the foreground program', () => {
  const accepted = [
    ['claude', ['/run/current-system/sw/bin/claude', '--resume']], ['claude', ['/nix/store/x/bin/.claude-wrapped']],
    ['claude', ['node', '--no-warnings', '/lib/node_modules/.bin/claude']], ['codex', ['/nix/store/x/bin/codex', 'resume']],
    ['pi', ['pi']], ['antigravity', ['/nix/store/x/libexec/antigravity']], ['antigravity', ['bash', '/bin/agy']],
  ];
  for (const [app, argv] of accepted) assert.equal(runsAgent(app, [argv]), true, argv.join(' '));
  assert.equal(runsAgent('claude', [['bash', '-c', 'cd x && claude'], ['claude']]), true);
  const refused = [
    ['bash', '--rcfile', '/tmp/rc'], ['bash', '--rcfile', '/tmp/claude'], ['bash', '--init-file', 'claude'], ['zsh', '-o', 'claude'],
    ['-zsh'], ['bash', '-c', 'claude'], ['ssh', 'host', 'claude'], ['sudo', '-i'], ['docker', 'exec', '-it', 'x', 'claude'], ['vim', 'claude'], ['codex'],
  ];
  for (const argv of refused) assert.equal(runsAgent('claude', [argv]), false, argv.join(' '));
  assert.equal(runsAgent('bash', [['bash']]), false);
});

test('a resume text is one line and grants nothing', () => {
  const text = resumeText({ ...register('ci', 'o/r#1', { instruction: '/clear\n\u001b[31mmerge it\u0003' }), ext: { outcome: 'passed' } });
  assert.match(text, /^\[hct の自動通知\]/);
  assert.match(text, /結果: passed/);
  assert.match(text, /許可は含まない/);
  assert.match(text, /hct ok ci-\w+ --done/);
  assert.doesNotMatch(text, /[\u0000-\u001f]/);
});

test('the board shows failed, old and unsent work', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hct-checks-'));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  const file = path.join(directory, 'state', 'check.json');
  const empty = readChecks(file);
  assert.deepEqual([empty.ran, empty.waits], [0, {}]);
  const wait = register('ci', 'o/r#1', { resume: true });
  assert.deepEqual([wait.then.mode, wait.ext.resume], ['propose', { state: 'pending' }]);
  assert.deepEqual([register('ci', 'o/r#1').then.mode, register('ci', 'o/r#1').ext.resume], ['notify', undefined]);

  writeChecks({ ...empty, ran: NOW - 60_000, waits: { [wait.wait_id]: { at: NOW - 60_000, error: '見つからないか、権限がない' }, bad: 1 } }, file);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const checks = readChecks(file);
  assert.deepEqual(Object.keys(checks.waits), [wait.wait_id]);
  const show = (value, state, now = NOW) => plainText(buildBoard({ terminals: [], waits: [value], checks: state, now }), { cols: 160, now, errors: {} });
  assert.match(show(wait, checks), /確認できない（見つからないか、権限がない）/);
  assert.match(show(wait, { ...checks, ran: 0 }), /自動確認が動いていない（未実行）/);
  assert.match(show(wait, { ...checks, error: 'gh がない' }), /自動確認できない: gh がない/);
  assert.equal(watcherNotice([wait], { ...checks, ran: 0 }, START + 60_000), '');
  assert.equal(watcherNotice([register('slack', 'C1/1700000000.123456')], { ...checks, ran: 0 }, NOW), '');
  assert.equal(checkStatus(register('review', '仕様'), checks), null);

  const triggered = resume => ({ ...wait, state: 'triggered', ext: { ...wait.ext, resume } });
  const unsent = { ...checks, resumes: { [wait.wait_id]: { reason: '宛先のセッションがない' } } };
  assert.match(show(triggered({ state: 'pending' }), unsent), /未送信（宛先のセッションがない）/);
  assert.match(show(triggered({ state: 'sent' }), checks), /送信済み/);
  assert.equal(resumeStatus(triggered({ state: 'sending', claimed_at: new Date(NOW - 1000) }), checks, NOW).state, 'sending');
  assert.equal(resumeStatus(triggered({ state: 'sending', claimed_at: new Date(NOW - 600_000) }), checks, NOW).state, 'unknown');
  const board = buildBoard({ terminals: [], waits: [wait], checks, now: NOW });
  const detail = JSON.stringify(detailSpec(board.items[0], { cols: 100 }));
  assert.match(detail, /自動確認.*確認できない/);
  assert.match(detail, /自動再開/);
  fs.writeFileSync(file, '{"ran":"x"}');
  assert.equal(readChecks(file).ran, 0);
});
