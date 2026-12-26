import { setTimeout as sleep } from 'node:timers/promises';
import { isClosable } from './closing.mjs';
import { isQuestionTarget } from './entries.mjs';
import { attachCommand } from './hc.mjs';
import { kindOf } from './kinds.mjs';
import { WORDS } from './prompt.mjs';
import { NO_DESTINATION, REPLIES, mayReturn, replyText, typeAsUser, userText } from './resume.mjs';
import { StoreError } from './surreal.mjs';
import { clean } from './text.mjs';
import { MAX_TEXT, UNSENT, answer, claimDelivery, closeQuestion, readWait, settleDelivery, token } from './waits.mjs';

const LOOKS = 3;
const LOOK_AGAIN_MS = 1_000;
const FINISHED_TURN = ['idle', 'done'];
const STATES = { idle: '待機中', done: '待機中', working: '作業中', blocked: '許可か質問への回答待ち', error: 'エラーで停止中' };

const REPLY = [
  { value: 'x:approve', label: '承認する（文章は任意）', type: 'reply', outcome: 'approved' },
  { value: 'x:changes', label: '変更を依頼する（文章が必要）', type: 'reply', outcome: 'changes', required: true },
];
const ANSWER = { value: 'x:answer', label: '文章で答える', type: 'reply', outcome: 'answered', required: true };
const ALREADY_ANSWERED = { value: 'x:answered', label: 'もう答えた（送らずに一覧から消す）', type: 'dismiss' };
const answersTo = ({ options }) => [
  ...options.map((option, index) => ({ value: `x:option:${index + 1}`, label: option, type: 'reply', outcome: 'answered', option, place: index })),
  ANSWER,
  ALREADY_ANSWERED,
];
const RESEND = { value: 'x:resend', label: '回答をもう一度送る', type: 'resend' };
const REGISTER_REQUEST = [
  'いま何かの終わりを待っているなら、止まる前に hct wait で登録してください。',
  '対象は、PR・CI・リリース・私の確認・ほかの作業・Slack の返信・日時です。',
  '私の答えを待っている質問があれば、1 つずつ hct ask で登録してください。',
  '--then には、再開したときにすることを書いてください。',
  '待っているものがなければ、残っている作業と次にすることを短く教えてください。',
].join('\n');
const CONTINUE = { value: 'x:message', label: '続きを頼む（メッセージを送る）', type: 'message', required: true };
const ASK_TO_REGISTER = { value: 'x:register', label: '何かを待っている（待ちの登録を頼む）', type: 'message', required: true, title: '待ちの登録を頼む', text: REGISTER_REQUEST };
const CLOSE = { value: 'x:close', label: '閉じる（残っているものを確かめる）', type: 'close' };
const MESSAGE = { value: 'x:message', label: 'メッセージを送る', type: 'message', required: true };
const WAIT_MESSAGE = { ...MESSAGE, label: 'この待ちについてメッセージを送る' };
export const MAX_QUESTION_ROWS = 12;
const MAX_OPTION_ROWS = 3;
const ADDED = '\n補足: ';
export const LOOK = 'x:wait:';
export const READ = 'x:read:';
const READ_ON = '質問の続きは、やめて詳細に戻ると読める';

export const isUnplanned = node => Boolean(node?.unexplained) && !node.unknown;

const canReceive = ({ node, address, gone, unknown }) => Boolean(!gone && !unknown && address && node?.managed && FINISHED_TURN.includes(node.status));

export function askedIn(wait) {
  if (wait?.question) return wait.question === wait.title ? null : { label: '内容', value: wait.question };
  if (wait?.kind !== 'review') return null;
  const [label, value] = wait.ref.startsWith('review:') ? ['質問', wait.ref.slice('review:'.length)] : ['対象', wait.ref];
  return value && value !== wait.title ? { label, value } : null;
}

export function actionsOf(item) {
  const { wait, node, gone } = item;
  if (gone || wait?.owner) return [];
  if (!wait) return isUnplanned(node) && canReceive(item) ? [CONTINUE, ASK_TO_REGISTER] : [];
  if (wait.category === 'human') return wait.kind === 'question' ? answersTo(wait) : wait.kind === 'review' ? REPLY : [];
  if (wait.category !== 'resumable') return [];
  return [...(wait.reply && wait.away !== 'unpinned' && UNSENT.includes(wait.resume?.state) ? [RESEND] : []), ...(canReceive(item) ? [WAIT_MESSAGE] : [])];
}

export const waitOrder = target => target.order ?? (target.items ?? [target]).filter(({ wait }) => wait).map(({ wait }) => wait.id);

function numbered(target, label, { id, title, question, category }) {
  const waits = waitOrder(target);
  if (question && category === 'human') return waits.length > 1 ? `質問 ${waits.indexOf(id) + 1}/${waits.length}: ${label}` : label;
  return waits.length > 1 ? `${label.replace(/（.*）$/, '')} ${waits.indexOf(id) + 1}/${waits.length}: ${title}` : label;
}

export function actionsFor(target) {
  const session = { ...target, wait: null };
  const items = target.items ?? [target];
  const found = target.unknown ? [] : (items.length > 0 ? items : [session]).flatMap(item => actionsOf(item).map(action => ({ ...action, item })));
  const isAnswering = items.length === 1 && isQuestionTarget(target) && Boolean(items[0].wait?.question);
  if (canReceive(target) && !isAnswering && !found.some(({ item, value }) => !item.wait && value === MESSAGE.value)) found.push({ ...MESSAGE, item: session });
  if (!target.unknown && !target.gone && target.address && !isQuestionTarget(target) && isClosable(target.node)) found.push({ ...CLOSE, item: session });
  return found.map(action => ({
    ...action,
    value: action.item.wait ? `${action.value}:${action.item.wait.short}` : action.value,
    label: action.item.wait ? numbered(target, action.label, action.item.wait) : action.label,
  }));
}

export function withLooks(target, actions, first) {
  const items = (target.items ?? [target]).filter(({ wait }) => wait);
  const place = ({ item }) => (item.wait ? items.findIndex(({ wait }) => wait.id === item.wait.id) : items.length);
  const looks = items.filter(({ wait }) => wait.id !== first && !actions.some(({ item }) => item.wait?.id === wait.id))
    .map(item => ({ value: `${LOOK}${item.wait.id}`, label: numbered(target, '待ちを見る', item.wait), item }));
  return [...actions, ...looks].sort((a, b) => place(a) - place(b));
}

export function withReaders(target, actions, ids) {
  return [...ids].reduce((list, id) => {
    const found = list.findIndex(({ item }) => item.wait?.id === id);
    const item = (target.items ?? [target]).find(({ wait }) => wait?.id === id);
    if (!item) return list;
    return list.toSpliced(found < 0 ? list.length : found, 0, { value: `${READ}${id}`, label: numbered(target, '質問の全文を読む', item.wait), item });
  }, actions);
}

export const readerFor = ({ wait }) => ({
  title: '質問の全文', text: wait.question, fixed: true, isReading: true, about: () => [],
  words: { ...WORDS, submit: '詳細へ戻る', locked: 'ここでは書けない。Enter で詳細へ戻る' },
});

export const seenIn = ({ address, node }) => (address ? { address, created_ms: node.created, name: node.name } : null);

function stateNow(seen, terminals) {
  const terminal = seen && terminals?.find(({ address, created_ms: created }) => address === seen.address && created === seen.created_ms);
  if (!terminal) return { text: '動作中のセッションがない', ready: false };
  const state = terminal.status?.state;
  return { text: STATES[state] ?? 'エージェントが動いていない', ready: FINISHED_TURN.includes(state), isThere: true };
}

const DISMISSAL = { confirm: '確認', submit: '一覧から消す', sending: '記録中…', waiting: '', count: false, empty: '質問を閉じる。セッションには何も送らない', locked: 'ここでは文章を書けない。Esc でやめて「文章で答える」を選ぶ' };
const RECORDING = { ...WORDS, confirm: '記録する前の確認', submit: '記録する', sending: '記録中…', waiting: '' };
const isAutomatic = record => record?.then?.mode === 'propose' && Boolean(record.ext?.destination);
const because = text => `${text}${text.endsWith('ない') ? '' : 'の'}ため`;
const seatOf = wait => wait.then.target.replace(/^session:/, '');
export const restoreHint = slug => `hct up --restore ${slug} で席を作り直すと、待機中のときに自動で届く`;
const wholeAnswer = ({ option }, text) => (option ? `${option}${text ? `${ADDED}${text}` : ''}` : text);
const TITLES = { dismiss: 'もう答えた質問を一覧から消す', resend: '回答をもう一度送る', message: 'メッセージを送る' };

export function promptFor(action, item, live) {
  const { wait } = item;
  const seen = seenIn(item);
  const isReply = action.type === 'reply';
  const isDismissal = action.type === 'dismiss';
  const isEnding = isReply || isDismissal;
  const asked = askedIn(wait);
  const isUnpinned = wait?.away === 'unpinned';
  const about = wait?.question ? [['質問', wait.question, MAX_QUESTION_ROWS, READ_ON]] : wait ? [['待ち', `${wait.title}  [${wait.short}]`], ...(asked ? [[asked.label, asked.value, MAX_QUESTION_ROWS]] : [])] : [];
  const record = live().waits?.find(({ wait_id: id }) => id === wait?.id);
  return {
    title: action.option ? '選択肢で答える（補足は任意）' : action.outcome === 'answered' ? '文章で答える' : isReply ? `回答: ${REPLIES[action.outcome]}` : action.title ?? TITLES[action.type],
    required: action.required,
    limit: MAX_TEXT - (action.option ? action.option.length + ADDED.length : 0),
    fixed: action.type === 'resend' || isDismissal,
    ...(isDismissal ? { words: DISMISSAL } : isUnpinned ? { words: RECORDING } : {}),
    text: action.type === 'resend' ? record?.ext?.note : action.text ?? '',
    ...(action.option ? { whole: text => wholeAnswer(action, text) } : {}),
    about: (isChecking = false) => [
      ['宛先', isUnpinned ? 'なし' : `${item.name}${seen ? `（${seen.address}）` : ''}  ${stateNow(seen, live().terminals).text}`],
      ...(isEnding || wait?.category === 'resumable' ? about : []),
      ...(action.option && !isChecking ? [['答え', action.option, MAX_OPTION_ROWS]] : []),
      ...(action.type === 'resend' && !wait.question ? [['回答', REPLIES[wait.outcome] ?? wait.outcome]] : []),
    ],
    warning: () => {
      const { terminals, waits } = live();
      if (isEnding && waits && !waits.some(({ wait_id: id, state }) => id === wait.id && state === 'waiting')) {
        return wait.question ? 'この質問は、ほかで先に閉じられたか答えられた。ここで答えても記録も送信もされない' : 'この待ちは、ほかで先に終わった。この回答は記録も送信もされない';
      }
      if (isUnpinned) return isDismissal ? '' : `${NO_DESTINATION}ため、回答は記録だけになり、どのセッションにも送らない`;
      const { text, ready, isThere } = stateNow(seen, terminals);
      if (ready || isDismissal) return '';
      if (isReply && isThere && isAutomatic(record)) return `${because(text)}、回答を記録し、待機中になったら自動で届ける`;
      if (isReply && wait.question && !isThere && isAutomatic(record) && mayReturn(record)) return `${because(text)}、回答だけを記録する。${restoreHint(seatOf(record))}`;
      return isReply ? `${because(text)}、いま送ると回答の記録だけになる` : `${because(text)}、いまは送れない`;
    },
  };
}

async function deliver(wait, claim, seen) {
  const isUnpinned = kindOf(wait) === 'question' && !wait.ext?.destination;
  const { state, ...rest } = isUnpinned ? { state: 'pending', reason: NO_DESTINATION } : await typeAsUser(replyText(wait), seen, wait);
  const isAway = !rest.found && kindOf(wait) === 'question' && mayReturn(wait);
  const willRetry = isAutomatic(wait) && (rest.found === true || isAway);
  const settled = state === 'pending' && !willRetry ? 'unsent' : state;
  try {
    await settleDelivery(wait.wait_id, claim, settled, { reason: rest.reason || undefined });
  } catch {
    return { ...rest, state, isAutomatic: false, isUnsettled: true };
  }
  return { ...rest, state, isAutomatic: willRetry, ...(willRetry && isAway ? { slug: seatOf(wait) } : {}) };
}

async function findClaimed(id, claim, isOpen, error) {
  if (!(error instanceof StoreError)) throw error;
  for (let look = 1; ; look += 1) {
    const found = await readWait(id).catch(() => null);
    if (found?.ext?.resume?.token === claim) {
      const isHeld = found.state === 'triggered' && found.ext.resume.state === 'sending';
      return isHeld ? { wait: found } : { result: { state: 'elsewhere', isRecorded: true } };
    }
    if (found && !isOpen(found)) return { result: { state: 'elsewhere' } };
    if (look === LOOKS) return { result: { state: found ? 'failed' : 'unconfirmed', reason: clean(error.message) } };
    await sleep(LOOK_AGAIN_MS);
  }
}

async function claimAnswer(id, claim, { outcome, note }) {
  try {
    const answered = await answer(id, { outcome, note, claim });
    return answered.claim ? { wait: answered.wait } : { result: { state: 'elsewhere' } };
  } catch (error) {
    return findClaimed(id, claim, found => found.state === 'waiting', error);
  }
}

async function claimResend(record, claim) {
  const { state } = record.ext.resume;
  const isOpen = found => found.state === 'triggered' && UNSENT.includes(found.ext?.resume?.state);
  try {
    return isOpen(record) && await claimDelivery(record.wait_id, { from: state, claim }) ? { wait: record } : { result: { state: 'elsewhere' } };
  } catch (error) {
    return findClaimed(record.wait_id, claim, isOpen, error);
  }
}

async function dismiss(id) {
  try {
    const { changed } = await closeQuestion(id);
    return { state: changed ? 'closed' : 'elsewhere' };
  } catch (error) {
    if (!(error instanceof StoreError)) throw error;
    return { state: 'unconfirmed', reason: clean(error.message) };
  }
}

export async function perform(action, item, text, live) {
  const { wait } = item;
  const seen = seenIn(item);
  const record = live().waits?.find(({ wait_id: id }) => id === wait?.id);
  try {
    if (action.type === 'message') {
      if (wait && !record) return { state: 'failed', reason: '待ち情報を取得できない' };
      return await typeAsUser(userText(text, wait?.category === 'resumable' ? record : null), seen, record);
    }
    if (action.type === 'dismiss') return await dismiss(wait.id);
    if (action.type === 'resend' && !record) return { state: 'failed', reason: '待ち情報を取得できない' };
    const claim = token();
    const claimed = await (action.type === 'resend' ? claimResend(record, claim) : claimAnswer(wait.id, claim, { outcome: action.outcome, note: wholeAnswer(action, text) }));
    return claimed.result ?? await deliver(claimed.wait, claim, seen);
  } catch (error) {
    return { state: 'failed', reason: clean(error.message) };
  }
}

export function keepsDraft(action, outcome) {
  if (['resend', 'dismiss'].includes(action.type)) return false;
  if (!outcome || ['failed', 'elsewhere', 'unconfirmed'].includes(outcome.state)) return true;
  return action.type === 'message' && ['pending', 'unknown'].includes(outcome.state);
}

function nextStep({ status, found, isAutomatic, isUnsettled, slug }, isMessage, wait) {
  if (isUnsettled) return '送信の状態を保存できなかった。一覧に「届いたか不明」と出ても、届いていない';
  if (slug) return restoreHint(slug);
  if (!found && wait?.away === 'ended') return '質問したセッションは終了している。必要なら、引き継いだセッションの行を開き、「メッセージを送る」で伝える';
  const again = isMessage ? 'もう一度同じ操作を選ぶ。書いた文章は残っている' : 'この待ちの詳細から「回答をもう一度送る」を選ぶ';
  if (found && isAutomatic) return `${status === 'blocked' ? '下のコマンドで開いて、許可や質問に答える。' : ''}待機中になると、約 2 分ごとの確認で自動で届く`;
  if (status === 'blocked') return `下のコマンドで開いて、許可や質問に答える。その後、${again}`;
  if (found) return `待機中になったら、${again}`;
  return isMessage ? '一覧でセッションの状態を確認する。待ちの宛先と別のセッションに送るなら、ツリーのそのセッションの行を開く' : `一覧で宛先を確認する。直ったら、${again}`;
}

function describeDismissal({ state, reason }) {
  switch (state) {
    case 'closed': return { ok: true, title: '質問を一覧から消した', lines: [['結果', 'セッションには何も送っていない']] };
    case 'elsewhere': return { title: 'この質問は、ほかで先に閉じられたか答えられた', lines: [['結果', '何も変えていない']] };
    default: return { title: '質問を閉じられたか確認できない', lines: [['理由', reason], ['結果', 'セッションには何も送っていない'], ['次にすること', '一覧に残っていれば、もう一度選ぶ']] };
  }
}

export function describeResult(action, item, result) {
  const isMessage = action.type === 'message';
  if (action.type === 'dismiss') return describeDismissal(result);
  const what = isMessage ? 'メッセージ' : '回答';
  const place = `${item.name}（${item.address}）`;
  const attach = item.address ? attachCommand(item.address) : '';
  const recorded = action.type === 'reply' ? '回答を記録し、' : '';
  switch (result.state) {
    case 'sent':
      return { ok: true, title: `${recorded}${place}に送った`, lines: [] };
    case 'pending':
      if (item.wait?.away === 'unpinned') {
        return {
          ok: true,
          title: '回答を記録した',
          lines: [['結果', `${NO_DESTINATION}ため、どのセッションにも送っていない`], ['次にすること', '必要なら、続きを任せるセッションの行を開き、「メッセージを送る」で伝える']],
        };
      }
      if (item.wait?.question && result.isAutomatic && result.status === 'working') {
        return { ok: true, title: '回答を記録した', lines: [['届くとき', `${place}は作業中。${nextStep(result, isMessage)}`]] };
      }
      return {
        title: isMessage ? 'メッセージは届いていない' : '回答は記録したが、セッションには届いていない',
        lines: [['理由', result.reason], ['次にすること', nextStep(result, isMessage, item.wait)]],
        attach,
      };
    case 'unknown':
      return {
        title: `${isMessage ? '' : '回答は記録した。'}${what}が届いたか確認できない`,
        lines: [...(result.reason ? [['理由', result.reason]] : []), ['次にすること', isMessage
          ? '下のコマンドで開いて確かめる。書いた文章は残っている。届いていないことを確かめてから、もう一度送る'
          : '下のコマンドで開いて確かめる。二重に届くのを防ぐため、自動では送り直さない']],
        attach,
      };
    case 'unconfirmed':
      return {
        title: action.type === 'reply' ? '回答を記録できたか確認できない' : '送信を始められたか確認できないため、送っていない',
        lines: [
          ['理由', result.reason],
          ['結果', 'セッションには何も送っていない'],
          ['次にすること', action.type === 'reply'
            ? `一覧で確かめる。「${item.wait.question ? '質問' : '確認'}」に残っていれば、もう一度答える（書いた文章は残っている）。「再開できる」に進んでいれば、記録した回答を「メッセージを送る」で伝える`
            : '一覧で確かめる。「未送信」なら、もう一度送る。「届いたか不明」と出ても、届いていない'],
        ],
      };
    case 'elsewhere':
      return {
        title: result.isRecorded ? '回答を送る前に、待ちが取り消されたか完了した'
          : action.type === 'reply' ? 'この待ちは、ほかで先に終わっていた' : 'この回答は、ほかで先に送られたか、待ちが完了している',
        lines: [['結果', `${result.isRecorded ? '回答は記録したが、' : action.type === 'reply' ? 'この回答は記録していない。' : ''}何も送っていない`]],
      };
    default:
      return {
        title: action.type === 'reply' ? '回答を記録できなかった' : '送れなかった',
        lines: [['理由', result.reason], ['結果', '何も送っていない。書いた文章は残っている']],
      };
  }
}
