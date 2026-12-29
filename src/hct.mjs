import { parseArgs } from 'node:util';
import { AGENTS, DEFAULT_AGENTS } from './agents.mjs';
import { autoCloseCompleted } from './auto-close.mjs';
import { buildBoard, filterBoard, serializeLimit, serializeLost, serializeNode, serializeWait, settleClosable } from './board.mjs';
import { check, inspectBeforeWait } from './check.mjs';
import { judgeNow, known as knownFacts, markOf } from './closing.mjs';
import { responsibleFor, serializeDependencies, slugInRef } from './dependencies.mjs';
import { closeClosableChild } from './seat-close.mjs';
import { HctError, notFound, usageError } from './errors.mjs';
import { coreIsRunning, listTerminals, readAllSessions, readSessions, setLabels } from './hc.mjs';
import { supportsLinks } from './hyperlinks.mjs';
import { KINDS, dueOf, parseOptions, workTarget } from './kinds.mjs';
import { plainText } from './layout.mjs';
import { limitName, limitText } from './limits.mjs';
import { KIND_NAMES, LINK_KINDS, editLinks, parseFilters, readLinks, serializeLinks } from './links.mjs';
import { withLock } from './lock.mjs';
import { linkFacts } from './lookup.mjs';
import { conversationOf, earlierPlaces, readRecord, samePlace, sharedDirectory } from './nodes.mjs';
import { describeNodes, observe } from './observe.mjs';
import { readConfig } from './policy.mjs';
import { weeklyRefusals } from './refusals.mjs';
import { describeResult, perform } from './reply.mjs';
import { markRead, next, ownSession, readResult, report, why } from './report.mjs';
import { identify, quote, resolveTarget } from './resume.mjs';
import { currentRole, hookRole } from './role.mjs';
import { close, howToCheck, howToFixResult, plan, run, swap } from './seats.mjs';
import { readChecks } from './status.mjs';
import { clean, isoTime, printable, startTime } from './text.mjs';
import { formatLength, formatWhen, formatZone } from './time.mjs';
import { TITLE_LABEL } from './titles.mjs';
import { assertSlug, checkPlacement, findSession, planAdoption, slugOf } from './tree.mjs';
import { restore, up } from './up.mjs';
import { view } from './view.mjs';
import { runWeb } from './web.mjs';
import { LOOKS_LIKE_ID, buildWait, cancel, closeQuestion, completeWork, confirm, finish, isWaitId, listActive, listReports, readWait, register, registerWork, shortId, targetOf, waitsFor, workRef } from './waits.mjs';

const DEFAULT_THEN = '回答に沿って作業を続ける';
const outcomes = Object.entries(KINDS)
  .filter(([kind]) => kind !== 'question')
  .map(([kind, { outcomes: names }]) => `  ${kind.padEnd(12)} ${Object.keys(names).join(' / ')}`)
  .join('\n');

const HELP = `hct - 作業がどこで止まっているかを表示し、そこから再開する

使い方:
  hct ls [--json] [--pr <PR>]... [--issue <Issue>]... [--project <プロジェクト>]... [--url <URL>]...
      止まっているもの、何が何を止めているか（依存）、ツリーを表示する
      端末では PR や Issue の表示がリンクになる。HCT_HYPERLINKS=0 で止める
      リンクを指定すると、該当するセッションとその祖先だけを表示する
      同じ種類を複数指定するとどれか、違う種類を指定するとすべてに該当するものを選ぶ
  hct up [--agent <${DEFAULT_AGENTS.join('|')}>] [--cwd <フォルダー>] [--new] [--no-attach] [--force]
      コーディネーター（coord）の席に接続する。いなければ起動し、席かエージェントが失われていれば同じ会話で作り直す。Ctrl+\\ かペインを閉じて離れる
      Rex のペインで実行し、Rex への自動表示が動いていれば、そのペインでは接続せずに coord のタブへ移動する
      既定は claude・codex・pi のうち最初に見つかったものと ~/workspace（なければ --cwd が必須）。hc のターミナル内では接続せず、ID だけを表示する
      --new は以前の会話を再開せずに始める。再起動などで失われた席とセッションがあれば、作り直すコマンドを表示する
      設定の coordinatorName で hc の端末名を変えられる（既定は coord）。新規起動と端末の作り直し・復元で反映し、hct のコマンドでは引き続き coord を使う
  hct up --restore [<slug>...] [--force]
      同じ slug・親・リンクで親から順に作り直し、会話を再開できないときは引き継ぎで新しく始める。基準を超える分は起動しない
      slug を省くと、再起動などで失われた席をすべて作り直す。hc kill や終了、完了後の解放で止まった席と、最後の起動の結果が分からない席は slug で指定する
  hct run <slug> [--agent <${AGENTS.join('|')}>] --cwd <フォルダー> --brief <ファイル>
          [--title <題名>] [--model <モデル>] [--parent <slug>] [--subject <参照>] [--force] [--url <URL>]...
      席を作り、指示（brief）を渡してエージェントを起動する。親の既定は実行したセッション
      個人用の自動選択が有効な個人リポジトリだけ --agent を省略でき、許可順に最初に見つかったものを使う
      稼働数か空きメモリが基準を外れていると起動しない。--force で承知のうえ起動する
      limitAgents を false にすると総席数の上限だけを外す
  hct memory-refusals [--weeks <週数>] [--json]
      recordMemoryRefusals で記録したメモリ不足による起動拒否を月曜始まりで集計する（今週を含む 8 週が既定）
  hct swap <slug> <${AGENTS.join('|')}> [--resume] [--model <モデル>] [--force]
      席の中のエージェントを差し替える。旧エージェントの停止を確かめてから起動し、子・待ち・ターミナルは残す
      既定では handoff.md を渡して新しい会話を始める。--resume は、その席で使った同じエージェントの会話を続ける
      交代先を監督プロセスの設定が拒否するときは、旧エージェントを止める前に中止する
      agy は子の席の新しい会話だけで使え、--resume は使えない
      途中で止まったときは、同じコマンドをもう一度実行する
  hct report <ファイル> [--slug <slug>]
      結果を保存してから、親のエージェントへ知らせる。席の子は共有フォルダーの result.md と report.json への書き込みでも報告・完了できる
  hct result <slug>
      報告された結果を表示し、読んだことを記録する
  hct next [--parent <slug>] [--timeout <秒>] [--json]
      子に動き（結果・停止・起動時を含む承認待ち・上限など）があるまで待つ。既定は自分の子を 100 秒まで
  hct why <slug> [--json]
      停止の理由、上限と解除時刻、閉じる前に残っているもの、次に使えるコマンドを表示する
  hct close <slug> [--force]
  hct close <slug> --if-closable --parent <親slug> --address <端末ID> --created <作成時刻ms> --turn <ターン>
      終わった席を閉じる。子・まだ読んでいない結果・待ちが残っているか、確認できなければ閉じない
      --if-closable は、利用者の明示依頼で指定した親直下の管理された子の席を安全に閉じる専用経路。依頼時に hct ls --json や hct why --json で得た端末 ID・作成時刻・ターンを固定し、ロック下で同一の席と最新の「閉じてよさそう」を確かめてから閉じる。--force とは同時に使えない
      席ではないセッションは終了しない。hct view の詳細で、確認してから閉じる
      --force は、上限やエラーで止まったもの、回答待ち、作業中のエージェントを打ち切って閉じる。子・結果・待ちの確認は省かない
  hct close --auto [--dry-run] [--json]
      設定 autoCloseCompletedChildren を有効化した後に新規作成した子席のうち、明示的な完了・最新結果の回収・引き継ぎと復元可能性・アイドル継続・残作業なしを確認できた席のプロセスだけを解放する
      会話履歴・作業場所・結果・引き継ぎは残し、必要時は hct up --restore <slug> で明示的に復元できる。--force は使えない
      --dry-run は何も終了せずに候補と除外理由を表示する
  hct role [--hook]
      このセッションの役割と、子と待ちの現在の状況を短く表示する。会話の圧縮後や再開時に、フックが自動で実行する
      コーディネーターの席では、handoff.md の場所と最後に書いた時刻も表示する
      ツリーに加えていないセッションと hc の外では何も表示しない。確認できなくても失敗にしない
      --hook はフック用。標準入力でフックの入力を読み、サブエージェントの中なら何も表示しない
  hct view [--all]
      作業を 1 件ずつ、あなたの番・再開できる・止まっている・待っている・動いている・閉じてよさそうに分けて常時表示する
      ← と → で作業・質問・依存・ツリーを切り替え、Enter で詳細と、セッションを開くコマンドを表示する
      幅が 110 桁以上なら、選んでいる作業の詳細を右に並べる。NO_COLOR を設定すると色を使わない
      o で、選んだセッションを Rex で表示して移動する。最小化したフロートは元に戻し、表示がなければ別のタブで開く。一覧は動き続ける
      Rex の外では、開くためのコマンドを表示するだけで何も開かない。フロートの最小化は Rex の操作（Mac は ⌥⌘M）で行う
      詳細から、質問と確認への回答と、待機中のセッションへのメッセージを送れる
      「閉じてよさそう」には、PR がすべて終わったか完了を報告済みで、残っているものがないと確認できたセッションを理由とともに表示する
      待機中のセッションは、詳細で「閉じる」を選び、残っているもの・終了するもの・再開のコマンドを確かめてから y を 1回だけ押すと終了できる。Enter では終了しない。自動では閉じない
      質問のタブには、作業中のものも含めて、答えていない質問と確認をすべて表示する
      未管理のセッションは隠す。一番下の行か --all で表示する
  hct web [--port <ポート>] [--sources <設定ファイル>] [--demo] [--allow-replies]
      ループバック（127.0.0.1）限定の Web GUI サーバーを明示起動する（既定ポートは 4380）
      起動時に認証トークンを発行し、未認証のリクエストには実データを返さない
      既定はローカル環境の読み取り専用。--sources に信頼済みの固定取得先 JSON を渡すと複数環境を同じ画面で見渡せる
      --demo は架空の 2 環境（同名席あり）と模擬回答だけで動かす。--allow-replies はローカル環境の質問・確認への回答を有効にする（遠隔コマンドは閲覧専用、端末操作や代理承認は不可）
  hct reply --json
      標準入力の JSON から質問・確認への回答を受け取り、hct view と同じ経路で記録・送信した結果を JSON で返す
  hct adopt <ターミナル> --as <slug> [--title <題名>] [--parent <slug>] [--subject <参照>] [--url <URL>]...
      既存のセッションをツリーに加える。ラベルだけを付け、動作には触れない
      --parent "" で親の指定を外す。関連先の登録は hct link と同じ
  hct link <slug|ターミナル> [--title <題名>] [--url <URL>]... [--remove <対象>]...
      セッションに PR・Issue・プロジェクト・Slack チャンネルやスレッドなどの関連 URL を結び付ける。指定なしなら手動のリンクを表示する
      --url で登録した URL はブランチの PR・Issue 自動検出とは別に保存し、同じ種類の親からの引き継ぎより優先する
      認証情報や秘密情報を含み得る URL は登録を拒否し、保存済みの値も一覧・引き継ぎ・復元時には出力しない
      以前の版で保存された PR・Issue・プロジェクトの手動リンクは、同じ種類の自動検出と親からの引き継ぎより優先する
      --remove には外す URL やまとめて外す url を指定する（旧形式で保存された参照や pr / issue / project、現行基準で拒否される保存済み URL も個別指定で外せる）
      同じラベルを編集すると安全なリンクは残したまま他の拒否対象 URL も除去し、エラーに生 URL や秘密値は出さない
      明示登録した Issue があるときは、ブランチ名や PR 本文の推測 Issue 候補で完了報告を打ち消さない（候補だけでは完了扱いしない）
      --title は、何の作業かを一覧に表示する短い 1 行。--title "" で消す
      ないときは、PR の題名・プロジェクト名・待ちの題名・端末の題名・slug の順に使う
  hct wait <種類> <対象> --then "<再開時にすること>" [--slug <slug>] [--title <題名>] [--url <URL>] [--resume] [--again] [--merged]
      外部待ちを登録する。--then は必須
      GitHub の対象は登録前に確認し、すでに終わっていれば登録せずに結果を表示する
      --resume を付けると、終わったときに宛先のエージェントへ再開の指示を 1 度だけ送る
      work の対象がすでに hct done で終わっていれば、登録せずに結果を表示する。これから行う別の作業を待つなら --again を付ける
      送るのは登録時に動いていたセッションと、hct が作り直したその席だけで、ほかの同名のものや別の hc のものには送らない
      time は、その時刻を過ぎた最初の自動確認で「再開できる」になる。端末が止まっていたときは、次に動いたときに進む
  hct ask "<質問>" [--option "<選択肢>"]... [--then "<回答を受けてすること>"] [--title "<短い題>"] [--url <URL>] [--slug <slug>]
      利用者への質問を 1 つ登録し、hct view の質問のタブに表示する。登録した後も作業を続けてよい
      原則 1 問につき判断は 1 つにし、できるだけ「はい」「いいえ」で答えられる肯定形で、対象・許可する操作・断った場合の扱いが会話を見なくても分かる文にする
      複数候補や値が必要なときはその 1 項目だけを聞く。選択肢は 8 個まで。--then の既定は「${DEFAULT_THEN}」
      hct view で答えると、登録したセッションが待機中のときに、回答を 1 度だけ送る
      同じ質問が残っていれば、新しく登録しない
  hct answered <ID> [--note "<回答の要点>"]
      チャットで答えをもらった質問を閉じる。何も送らない。不要になった質問は hct cancel で取り消す
  hct ok <ID> [--outcome <結果>] [--note "<メモ>"]
      待ちの終わりを記録し、「再開できる」に進める。何度実行しても結果は同じ
  hct ok <ID> --done
      「再開できる」待ちの後続作業が済んだことを記録し、一覧から消す
  hct done [<slug|Issue>] [--outcome <done|cancelled>] [--note "<メモ>"]
      担当した作業が終わったことを、hct wait work で待つセッションに伝える。省略時は自分の slug
      その作業を待つ自分の登録をすべて「再開できる」に進める。待つ登録がなくても終わったことは記録する
      自分の待ちの後続作業が済んだときは、こちらではなく hct ok <ID> --done を使う
  hct cancel <ID>
      不要になった待ちを取り消す
  hct check [--json]
      時刻の待ちと GitHub の待ちを 1 回確認し、終わったものを「再開できる」に進める。約 2 分ごとに自動でも実行する
      席の共有フォルダーに書かれた result.md と report.json も確認し、完了マーカー（"status":"done"）の作業完了を記録する
      --resume 付きで終わった待ちの指示も、宛先のエージェントが待機中なら送る
      宛先の席が再起動で失われていれば、起動の基準の範囲で、待ちを登録したときの会話のまま 1 席ずつ作り直してから送る
      設定 autoCloseCompletedChildren が有効なら、条件を満たした完了済みの子席のプロセスも解放する

リンクの指定:
  --url        関連先の https:// URL（PR・Linear Issue・プロジェクト・Slack チャンネルやスレッドなど。繰り返し指定可）

絞り込みの指定（hct ls）:
  --pr         org/repo#番号 か GitHub の URL
  --issue      TSK-711 の形か linear.app の URL
  --project    プロジェクト名か linear.app の URL
  --url        関連先の https:// URL

待ちの種類と対象:
  work         ほかのセッションか Issue の作業。slug（小文字）か TSK-711（大文字）か linear.app の URL
               同じ番号の Issue が複数の Linear ワークスペースにあるなら URL で指定する
               相手が hct done を実行すると終わる。PR ができているなら pr で待つ
  review       あなたの確認。文章、PR、URL。答えだけがほしい質問は hct ask で登録する
  pr           PR のレビューとマージ。org/repo#番号 か URL
               承認・変更依頼・マージ・クローズのうち最初のもので終わる。--merged ならマージかクローズまで待つ
  ci           CI。org/repo#番号、org/repo@コミットまたはブランチ、実行の URL
  release-pr   リリース PR のマージと、続く GitHub Actions。org/repo#番号 か URL
  release-tag  リリースタグの作成と、続く GitHub Actions。org/repo@タグ（末尾の * は前方一致）
  slack        Slack の返信。メッセージのリンク か チャンネルID/スレッドts
  time         日時。この端末の時刻で "2026-12-28 10:00"、"10:00"（次に来る 10 時）、"明日 9:00"、"90m"、"3h"、"2d"
               今日・明日・明後日・today・tomorrow と、時差付きの 2026-12-28T10:00+09:00 も使える

--outcome に指定できる結果（省略時は先頭）:
${outcomes}

ID は末尾の部分（例: ci-ab12cd34）だけでも指定できる。
slug の既定値は、実行したターミナル（HC_TERMINAL_ID）のラベル tree.slug。
未管理のターミナルから登録した待ちは、そのターミナルに結び付く。
再開の指示は通知であり、マージ・リリース・外部投稿の許可ではない。
終了コード: 0 成功 / 1 失敗 / 2 使い方の誤り / 3 対象が見つからない
`;

const string = { type: 'string' };
const flag = { type: 'boolean' };
const list = { type: 'string', multiple: true };
const filterOptions = { pr: list, issue: list, project: list, url: list };
const labelOptions = { title: string, url: list };

function parse(args, options, names, { optional = false } = {}) {
  let parsed;
  try {
    parsed = parseArgs({ args, options, allowPositionals: true, strict: true });
  } catch (error) {
    throw usageError(error.message);
  }
  if (parsed.positionals.length !== names.length && !(optional && parsed.positionals.length === 0)) {
    throw usageError(names.length > 0 ? `引数は ${names.map(name => `<${name}>`).join(' ')}` : '引数は不要');
  }
  return { options: parsed.values, positionals: parsed.positionals };
}

const onlyLive = terminals => terminals.filter(terminal => terminal.state === 'live');

async function ls(args) {
  const { options } = parse(args, { json: flag, ...filterOptions }, []);
  const filters = parseFilters(options);
  const [terminals, waits, reports] = await Promise.allSettled([
    readAllSessions().then(async all => {
      await observe(all);
      const found = onlyLive(all.terminals);
      return { found, seats: describeNodes(all), facts: await linkFacts(found) };
    }),
    listActive(),
    listReports(),
  ]);
  if (terminals.status === 'rejected') throw terminals.reason;
  const known = waits.status === 'fulfilled';
  const errors = { waits: known ? '' : waits.reason.message };
  const { found, facts, seats } = terminals.value;
  const drawn = buildBoard({ terminals: found, facts, seats, waits: known ? waits.value : null, checks: readChecks() });
  await judgeNow(drawn, knownFacts({ waits: known ? waits.value : null, reports: reports.value ?? null, terminals: found, seats }));
  const whole = settleClosable(drawn);
  const board = filters ? filterBoard(whole, filters) : whole;
  if (options.json) {
    process.stdout.write(`${JSON.stringify({
      summary: board.summary,
      errors: { waits: errors.waits || null, approvals: board.approvalsProblem || null, watcher: board.watcher || null },
      limits: board.limits.map(serializeLimit),
      lost: board.lost.map(serializeLost),
      ...(filters ? { unchecked: board.unchecked } : {}),
      items: board.items.map(({ held, holds, since, node, approval, ...item }) => ({
        ...item,
        category: approval?.id ?? item.category,
        wait: serializeWait(item.wait),
        title: node?.plainTitle ?? null,
        links: node ? serializeLinks(node) : null,
        held,
        since: isoTime(since),
      })),
      dependencies: serializeDependencies(board.dependencies),
      nodes: board.roots.map(serializeNode),
    }, null, 2)}\n`);
    return;
  }
  process.stdout.write(plainText(board, { cols: process.stdout.columns || 160, errors, links: supportsLinks(process.stdout) }));
}

const warn = message => process.stderr.write(`hct: 警告: ${message}\n`);

async function checkRename(terminal, slug) {
  const before = slugOf(terminal);
  if (!before || before === slug) return;
  let left;
  try {
    left = await waitsFor(before);
  } catch (error) {
    throw new HctError(`${clean(before)} を参照する待ちが残っていないか確認できないため、名前を変えられない: ${error.message}`);
  }
  if (left.length > 0) {
    throw new HctError(`${clean(before)} を参照する待ちが残っているため、名前を変えられない: ${
      left.map(wait => clean(shortId(wait.wait_id))).join(', ')}`);
  }
}

async function observeOne(address, options) {
  const all = await readAllSessions();
  await observe({ ...all, terminals: all.terminals.filter(terminal => terminal.address === address) }, options);
}

function checkSeat(terminal, slug) {
  const stored = readRecord(slug);
  const isOpen = stored?.kind === 'seat' && stored.phase !== 'closed';
  const isOwn = isOpen && stored.terminal?.address === terminal.address && stored.terminal.created_ms === terminal.created_ms;
  if (isOpen && !isOwn) throw new HctError(`${slug} は動いていない席の名前。続けるなら hct up --restore ${slug}、不要なら hct close ${slug} を実行する`);
  const before = slugOf(terminal);
  const held = before && before !== slug ? readRecord(before) : null;
  if (held?.kind === 'seat' && held.phase !== 'closed') throw new HctError(`${before} は席のため、名前を変えられない`);
}

async function adopt(args) {
  const { options, positionals: [target] } = parse(args, { as: string, parent: string, subject: string, ...labelOptions, remove: list }, ['ターミナル']);
  if (!options.as) throw usageError('--as <slug> は必須');
  const { terminal, labels, previous } = planAdoption(await listTerminals(), target, {
    slug: options.as,
    parent: options.parent,
    subject: options.subject,
  });
  checkSeat(terminal, options.as);
  await checkRename(terminal, options.as);
  editLinks(terminal, options);
  await setLabels(terminal.address, labels);
  try {
    checkPlacement(await listTerminals(), terminal.address, options.as);
  } catch (error) {
    await setLabels(terminal.address, previous);
    throw error;
  }
  if (hasLinkOptions(options)) await changeLinks(terminal.address, options);
  await observeOne(terminal.address, { limit: 2_000, onError: error => warn(`席の記録を更新できなかった（${clean(error.message)}）。操作終了後に hct ls などで再同期する`) });
  process.stdout.write(`${terminal.address} を ${options.as} としてツリーに加えた\n`);
}

const hasLinkOptions = options => options.title !== undefined || ['url', 'remove'].some(name => options[name]?.length > 0);

const changeLinks = (address, options) => withLock(`links-${address}`, async () => {
  const terminal = (await listTerminals()).find(other => other.address === address);
  if (!terminal) throw notFound(`動作中のターミナルが見つからない: ${address}`);
  const labels = editLinks(terminal, options);
  await setLabels(address, labels);
  return { ...terminal, labels: { ...terminal.labels, ...labels } };
});

async function link(args) {
  const { options, positionals: [target] } = parse(args, { ...labelOptions, remove: list }, ['slug かターミナル']);
  let terminal = findSession(await listTerminals(), target);
  if (hasLinkOptions(options)) {
    terminal = await changeLinks(terminal.address, options);
    await observeOne(terminal.address, { limit: 2_000, onError: error => warn(`席の記録を更新できなかった（${clean(error.message)}）。操作終了後に hct ls などで再同期する`) });
  }
  const lines = LINK_KINDS.flatMap(kind => {
    const found = readLinks(terminal, kind);
    const links = found.map(({ ref, url }) => (kind === 'issue' && url && found.filter(other => other.ref === ref).length > 1 ? url : ref));
    return links.length > 0 ? [`  ${KIND_NAMES[kind]}: ${links.join(', ')}`] : [];
  });
  const title = clean(terminal.labels?.[TITLE_LABEL]);
  if (title) lines.unshift(`  題名: ${title}`);
  process.stdout.write(`${terminal.address} の手動のリンク${lines.length > 0 ? '' : ': 指定なし'}\n${lines.map(line => `${line}\n`).join('')}`);
}

async function currentTerminal() {
  const address = process.env.HC_TERMINAL_ID;
  if (!address) return null;
  const unknown = { address, labels: {} };
  try {
    return (await listTerminals()).find(terminal => terminal.address === address) ?? unknown;
  } catch (error) {
    warn(`ターミナルの slug を確認できない: ${error.message}`);
    return unknown;
  }
}

async function findDestination(target) {
  try {
    return await coreIsRunning() ? identify(await readSessions(), target) : null;
  } catch {
    return null;
  }
}

async function rememberConversation(slug, { core, terminal, created_ms: created }) {
  try {
    await observeOne(terminal);
    const seat = readRecord(slug);
    if (seat?.kind !== 'seat' || seat.phase === 'closed' || !samePlace(seat.terminal, { core, address: terminal, created_ms: created })) return null;
    const conversation = conversationOf(seat);
    if (conversation) return conversation;
  } catch (error) {
    warn(`席の会話を確認できない: ${error.message}`);
    return null;
  }
  warn('席の会話を確認できないため、席が再起動で失われても自動では作り直さない。エージェントが動いているときに登録し直す');
  return null;
}

const flatten = nodes => nodes.flatMap(node => [node, ...flatten(node.children)]);

async function checkWork(ref, target) {
  if (target === `session:${slugInRef(ref)}`) throw new HctError('自分の作業は待てない');
  let terminals;
  try {
    if (!await coreIsRunning()) throw new HctError('hc が動いていない');
    terminals = await listTerminals();
  } catch (error) {
    warn(`担当のセッションを確認できない: ${error.message}`);
    return null;
  }
  const facts = slugInRef(ref) ? null : await linkFacts(terminals);
  const { nodes, linked, unverified } = responsibleFor(ref, flatten(buildBoard({ terminals, waits: [], facts }).roots));
  const own = linked.find(node => target === `terminal:${node.address}` || target === `session:${node.slug}`);
  if (own) throw new HctError(`${own.name} 自身が担当しているため待てない。ほかのセッションの作業は slug で指定する`);
  if (nodes.length === 0) {
    warn(unverified ? '担当のセッションを確認できない' : '担当のセッションが見つからない。すでに終わっていないか、slug や Issue が正しいか確認する');
  }
  return nodes;
}

function showEnded({ outcome, note, time }, instruction, now) {
  process.stdout.write(`すでに終わっているため登録していない: ${clean(outcome)}（${[clean(note), startTime(time, now).replace('〜', '')].filter(Boolean).join('、')}）\n`);
  process.stdout.write(`次にすること: ${clean(instruction)}\n`);
}

async function placeOf(slug) {
  if (slug !== undefined) assertSlug(slug);
  const terminal = await currentTerminal();
  const own = terminal && slugOf(terminal);
  const isOwn = slug === undefined || slug === own;
  const place = { slug: slug ?? own, terminal: isOwn ? terminal?.address : undefined };
  const origin = place.slug || place.terminal ? await findDestination(targetOf(place)) : null;
  return { place, origin, subject: isOwn ? terminal?.labels?.['wait.subject'] : undefined };
}

async function ask(args) {
  const { options, positionals: [question] } = parse(args, { option: list, then: string, title: string, url: string, slug: string }, ['質問']);
  const choices = parseOptions(options.option);
  const { place, origin, subject } = await placeOf(options.slug);
  const record = buildWait({
    kind: 'question',
    reference: question,
    instruction: options.then ?? DEFAULT_THEN,
    ...place,
    destination: origin,
    origin,
    title: options.title,
    url: options.url,
    subject,
    resume: true,
    options: choices,
  });
  if (!origin) warn('宛先のセッションを 1 つに決められないため、hct view での回答は記録だけになり、どのセッションにも送らない');
  const { id, created } = await register(record, { earlier: origin && place.slug ? earlierPlaces(place.slug, { ...origin, address: origin.terminal }) : [] });
  print(`${created ? '質問を登録した' : '同じ質問が登録済み'}: ${id}`);
  const known = created ? record : await readWait(id);
  const kept = [
    ['選択肢', JSON.stringify(known?.ext?.options ?? []) !== JSON.stringify(choices)],
    ['題名', options.title !== undefined && known?.title !== record.title],
    ['URL', options.url !== undefined && known?.ext?.url !== record.ext.url],
  ].filter(([, isDifferent]) => isDifferent).map(([name]) => name);
  if (kept.length > 0) {
    warn(`${kept.join('・')}は登録済みのもののまま。変えるなら hct cancel ${shortId(id)} で取り消して登録し直す`);
  }
  print(`チャットで答えをもらったら: hct answered ${shortId(id)} --note "<回答の要点>"`);
}

async function answered(args) {
  const { options, positionals: [id] } = parse(args, { note: string }, ['ID']);
  const { wait: result, changed } = await closeQuestion(id, { note: options.note, terminal: process.env.HC_TERMINAL_ID });
  const short = shortId(result.wait_id);
  if (changed) {
    print(`答えを記録して閉じた: ${result.wait_id}`);
    if (!await isOwnWait(result)) print('質問を登録したセッションには送っていない。必要なら自分で伝える');
    return;
  }
  if (result.state === 'resolved') {
    print(`すでに閉じている: ${result.wait_id}`);
    return;
  }
  print(`すでに回答がある: ${result.wait_id}`);
  print(`${result.ext?.reply ? '利用者が hct view で入力した' : '記録された'}回答: ${quote(result.ext?.note)}`);
  print(`済んだら: hct ok ${short} --done`);
}

async function wait(args) {
  const now = new Date();
  const { options, positionals: [kind, reference] } = parse(
    args,
    { then: string, slug: string, title: string, url: string, resume: flag, again: flag, merged: flag },
    ['種類', '対象'],
  );
  if (options.again && kind !== 'work') throw usageError('--again は work の待ちだけに使える');
  if (kind === 'question') throw usageError('質問は hct ask "<質問>" で登録する');
  const { place, origin, subject } = await placeOf(options.slug);
  const destination = options.resume ? origin : null;
  const record = buildWait({
    kind,
    reference,
    instruction: options.then,
    ...place,
    destination,
    origin,
    title: options.title,
    url: options.url,
    subject,
    resume: options.resume,
    merged: options.merged,
    now,
  });
  const work = kind === 'work' ? record.waiting_for.any[0].ref : null;
  const holders = work && await checkWork(work, record.then.target);
  const found = await inspectBeforeWait(record);
  if (found.status === 'ended') {
    showEnded(found.ending, options.then, now);
    return;
  }
  if (found.status === 'unknown') warn(`GitHub を確認できないまま登録する（${found.reason}）。すでに終わっていないか自分で確認する`);
  if (found.status === 'open') Object.assign(record.baseline, found.facts);
  if (options.resume && !destination) warn('宛先のセッションを 1 つに決められないため、再開の指示は自動では送らない。宛先が動いているときに登録し直す');
  const conversation = destination && place.slug ? await rememberConversation(place.slug, destination) : null;
  if (conversation) record.ext.conversation = conversation;
  const { id, created, report } = await (work ? registerWork(record, work, { again: options.again }) : register(record));
  if (report) {
    showEnded(report, options.then, now);
    process.stdout.write('この時刻の hct done は、待ちたい作業のものか確認する。これから行う別の作業を待つなら --again を付けて登録する\n');
    return;
  }
  process.stdout.write(`${created ? '待ちを登録した' : '同じ待ちが登録済み'}: ${id}\n`);
  if (found.notice) process.stdout.write(`現在: ${found.notice}\n`);
  if (found.existing) process.stdout.write(`既存のタグ ${clean(found.existing)} は対象外。そのタグを待つときは名前を指定して登録する\n`);
  const due = dueOf(record);
  if (due !== null) {
    process.stdout.write(`予定: ${formatWhen(due)}（${formatZone(due)}、いまから ${formatLength(due - now.getTime())}後）\n`);
    process.stdout.write(`終わったら: この時刻より後の最初の自動確認（約 2 分ごと）で「再開できる」になる。取り消すときは hct cancel ${shortId(id)}\n`);
    return;
  }
  if (work) {
    if (holders?.length > 0) process.stdout.write(`担当: ${holders.map(node => node.name).join(', ')}\n`);
    process.stdout.write(`終わったら: 担当が hct done ${work.replace(/^\w+:/, '')} を実行すると「再開できる」になる。手動で進めるときは hct ok ${shortId(id)}\n`);
    return;
  }
  process.stdout.write(`終わったら: ${found.status === 'unsupported' ? '' : '自動で「再開できる」になる。手動で進めるときは '}hct ok ${shortId(id)}\n`);
}

async function isOwnWait(wait) {
  const address = process.env.HC_TERMINAL_ID;
  if (!address) return false;
  try {
    return resolveTarget(await readSessions(), wait).terminal?.address === address;
  } catch (error) {
    warn(`待ちの宛先を確認できない: ${error.message}`);
    return false;
  }
}

async function ok(args) {
  const { options, positionals: [id] } = parse(args, { note: string, outcome: string, done: flag }, ['ID']);
  if (options.done) {
    if (options.note !== undefined || options.outcome !== undefined) {
      throw usageError('--done は --note・--outcome と同時に使えない');
    }
    const { wait: result, changed } = await finish(id);
    process.stdout.write(`${changed ? '完了にした' : 'すでに完了している'}: ${result.wait_id}\n`);
    return;
  }
  const { wait: result, changed } = await confirm(id, {
    outcome: options.outcome,
    note: options.note,
    terminal: process.env.HC_TERMINAL_ID,
    isOwn: isOwnWait,
  });
  if (result.state === 'resolved') {
    process.stdout.write(`すでに完了している: ${result.wait_id}\n`);
    return;
  }
  process.stdout.write(`${changed ? '再開できる' : 'すでに再開できる'}: ${result.wait_id}（${clean(result.ext?.outcome)}）\n`);
  if (result.ext?.reply) process.stdout.write(`利用者が hct view で入力した回答: ${quote(result.ext.note)}\n`);
  if (dueOf(result) !== null && result.ext?.note) process.stdout.write(`${clean(result.ext.note)}。先に現在の状況を確認する\n`);
  if (result.then?.instruction) process.stdout.write(`次にすること: ${clean(result.then.instruction)}\n`);
  process.stdout.write(`済んだら: hct ok ${shortId(result.wait_id)} --done\n`);
}

async function isMistakenId(text) {
  if (text.split('/').length === 3) return true;
  if (!LOOKS_LIKE_ID.test(text) || !await isWaitId(text)) return false;
  try {
    return !(await listTerminals()).some(terminal => slugOf(terminal) === text);
  } catch {
    return true;
  }
}

async function showWaitsOnOwnIssue(address) {
  const refs = (await listActive()).map(workRef).filter(ref => ref?.startsWith('issue:'));
  if (refs.length === 0) return;
  const terminals = await listTerminals();
  const nodes = flatten(buildBoard({ terminals, waits: [], facts: await linkFacts(terminals) }).roots);
  for (const ref of new Set(refs)) {
    if (!responsibleFor(ref, nodes).linked.some(node => node.address === address)) continue;
    const issue = ref.replace(/^issue:/, '');
    process.stdout.write(`${issue} を待つ登録が ${refs.filter(other => other === ref).length}件残っている。Issue の作業も終わったなら: hct done ${issue}\n`);
  }
}

async function markFor(ref, own) {
  const slug = slugInRef(ref);
  if (!slug || (own && slugOf(own) === slug)) return markOf(own);
  try {
    const found = await coreIsRunning() ? (await listTerminals()).filter(terminal => slugOf(terminal) === slug) : [];
    return found.length === 1 ? markOf(found[0]) : null;
  } catch {
    return null;
  }
}

async function done(args) {
  const { options, positionals: [given] } = parse(args, { outcome: string, note: string }, ['slug か Issue'], { optional: true });
  const { outcome = 'done', note } = options;
  if (!Object.hasOwn(KINDS.work.outcomes, outcome)) throw usageError(`--outcome は ${Object.keys(KINDS.work.outcomes).join(' / ')} のどれか: ${clean(outcome)}`);
  const terminal = given === undefined || process.env.HC_TERMINAL_ID ? await currentTerminal() : null;
  const slug = terminal && slugOf(terminal);
  if (given === undefined && !slug) throw usageError('自分の slug が分からない。hct done <slug か Issue> で指定する');
  const text = clean(given ?? slug);
  if (given !== undefined && await isMistakenId(text)) {
    throw usageError(`hct done は待ちの ID ではなく slug か Issue を取る。自分の待ちの後続作業が済んだときは hct ok ${shortId(text)} --done`);
  }
  const { ref } = workTarget(text);
  const name = ref.replace(/^\w+:/, '');
  const { moved, refused } = await completeWork(ref, { outcome, note, terminal: process.env.HC_TERMINAL_ID, session: await markFor(ref, terminal), isOwn: isOwnWait });
  const ending = outcome === 'done' ? '完了' : '取りやめ';
  process.stdout.write(moved.length > 0 ? `${name} の${ending}を伝えた: ${moved.length}件が再開できる\n` : `${name} の作業を待っている登録はない\n`);
  for (const wait of moved) process.stdout.write(`  ${clean(wait.then?.target).replace(/^\w+:/, '')}  [${clean(shortId(wait.wait_id))}]\n`);
  if (slugInRef(ref) && slugInRef(ref) === slug) {
    try {
      await showWaitsOnOwnIssue(terminal.address);
    } catch (error) {
      warn(`自分の Issue を待つ登録が残っていないか確認できない: ${error.message}`);
    }
  }
  if (refused.length > 0) {
    throw new HctError(`登録時点（baseline）より新しい出来事ではないため進められない: ${refused.map(wait => clean(wait.wait_id)).join(', ')}`);
  }
}

async function cancelWait(args) {
  const { positionals: [id] } = parse(args, {}, ['ID']);
  const { wait: result, changed } = await cancel(id);
  process.stdout.write(`${changed ? '取り消した' : 'すでに取り消している'}: ${result.wait_id}\n`);
}

const RESUMES = { sent: '指示を送った', pending: '指示は未送信', unknown: '指示が届いたか不明' };

function deliveryCategory(reason) {
  switch (reason) {
    case 'hc が動いていない': return 'hc が動いていない';
    case 'hc に接続できない': return 'hc 接続失敗';
    case '送信用の hc を起動できない': return 'hc 起動失敗';
    case '送信を待つ時間が足りない': return '送信前の時間不足';
    case '同じ宛先の順番待ち': return '順番待ち';
    case 'hc の送信応答が時間切れ': return '応答時間切れ';
    case '送信中に hc との接続が切れた': return '送信中の切断';
    case 'hc の送信応答を読み取れない': return '応答形式不明';
    case 'hc が送信エラーを返した': return '送信エラー';
    default: return '宛先の確認・席の復元など';
  }
}

async function rememberSessions() {
  try {
    if (await coreIsRunning()) await observe(await readAllSessions());
  } catch {
    warn('セッションの記録を更新できない');
  }
}

async function checkWaits(args) {
  const { options } = parse(args, { json: flag, scheduled: flag }, []);
  await rememberSessions();
  const report = await check({ scheduled: options.scheduled, startedAt: Date.now() - process.uptime() * 1_000 });
  if (options.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }
  const sent = report.resumed.filter(({ state }) => state === 'sent').length;
  const released = report.released ?? [];
  const reports = report.reports ?? [];
  const reportOnly = reports.filter(({ status }) => status === 'report').length;
  const reportDone = reports.filter(({ done }) => done === 'done').length;
  const reportPending = reports.filter(({ status, done }) => status === 'invalid' || done === 'pending').length;
  const counts = [
    `確認 ${report.checked}件`,
    `終了 ${report.triggered.length}件`,
    `確認できない ${report.unresolved.length}件`,
    `再開の指示 ${sent}件`,
    ...(report.restored.length > 0 ? [`席の作り直し ${report.restored.length}件`] : []),
    ...(released.length > 0 ? [`解放 ${released.length}件`] : []),
    ...(reportOnly > 0 ? [`結果の報告 ${reportOnly}件`] : []),
    ...(reportDone > 0 ? [`作業完了 ${reportDone}件`] : []),
    ...(reportPending > 0 ? [`結果処理の保留 ${reportPending}件`] : []),
  ].join(' ・ ');
  if (options.scheduled) {
    if (report.triggered.length + report.unresolved.length + report.resumed.length + report.restored.length + released.length + reports.length > 0 || report.error) {
      const failures = new Map();
      for (const { state, reason } of report.resumed) {
        if (state === 'sent') continue;
        const label = `${RESUMES[state]}（${deliveryCategory(reason)}）`;
        failures.set(label, (failures.get(label) ?? 0) + 1);
      }
      const details = Array.from(failures, ([label, count]) => `${label} ${count}件`);
      process.stdout.write(`${[counts, ...details, report.error && 'GitHub の確認に失敗'].filter(Boolean).join(' ・ ')}\n`);
    }
    return;
  }
  const reportLines = reports.flatMap(({ slug, status, done, reason, doneReason }) => {
    if (status === 'invalid') return [`  報告マーカーを使えない: ${clean(slug)}（${clean(reason)}）`];
    if (status === 'report') return [`  結果報告を確認した: ${clean(slug)}`];
    if (done === 'done') return [`  作業完了を記録した: ${clean(slug)}`];
    if (done === 'pending') return [`  作業完了は未記録: ${clean(slug)}${doneReason ? `（${clean(doneReason)}）` : ''}`];
    return [];
  });
  process.stdout.write([
    counts,
    ...(report.error ? [`GitHub を確認できない: ${report.error}`] : []),
    ...report.triggered.map(({ id, outcome, note }) => `  再開できる: ${clean(id)}（${note ?? outcome}）`),
    ...report.unresolved.map(({ id, reason }) => `  確認できない: ${clean(id)}（${reason}）`),
    ...report.restored.map(slug => `  席を作り直した: ${slug}`),
    ...released.map(slug => `  完了後に解放した: ${slug}（復元: hct up --restore ${slug}）`),
    ...report.resumed.map(({ id, state, reason }) => `  ${RESUMES[state]}: ${clean(id)}${reason ? `（${reason}）` : ''}`),
    ...reportLines,
    '',
  ].join('\n'));
}

const print = line => process.stdout.write(`${line}\n`);

async function startSeat(args) {
  const { options, positionals: [slug] } = parse(
    args,
    { agent: string, model: string, cwd: string, brief: string, subject: string, parent: string, force: flag, ...labelOptions },
    ['slug'],
  );
  const needsAgent = !options.agent && !readConfig().autoSelectPersonalAgent;
  for (const name of [...(needsAgent ? ['agent'] : []), 'cwd', 'brief']) if (!options[name]) throw usageError(`--${name} は必須`);
  const own = options.parent === undefined ? await ownSession() : null;
  const { record, started, reason, sharing } = await run(slug, {
    ...options,
    parent: options.parent ?? (own ? slugOf(own) ?? undefined : undefined),
    links: editLinks({ labels: {} }, options),
  });
  print(`${slug} を起動した: ${record.terminal.address}（${record.agent}）`);
  if (sharing.length > 0) warn(`同じフォルダーを使うセッションがある: ${sharing.join(', ')}。書き込むのは 1 つだけにする`);
  print(`引き継ぎと結果: ${sharedDirectory(slug)}`);
  if (!started) throw new HctError(`最初のターンを確認できない: ${reason}。${howToCheck(record, `hct why ${slug}`)}`);
}

async function swapSeat(args) {
  const { options, positionals: [slug, agent] } = parse(args, { resume: flag, model: string, force: flag }, ['slug', AGENTS.join('|')]);
  const { record, from, isRepeated } = await swap(slug, agent, options);
  if (isRepeated) {
    print(`${slug} は前回の実行で ${from.agent} から ${record.agent} に差し替わっている。エージェントには触れていない。さらに差し替えるなら、同じコマンドをもう一度実行する`);
    return;
  }
  print(`${slug} を ${from.agent} から ${record.agent} に差し替えた: ${record.terminal.address}${options.resume ? '（同じ会話を再開）' : ''}`);
}

async function reportResult(args) {
  const { options, positionals: [file] } = parse(args, { slug: string }, ['ファイル']);
  const { place, parent, problem } = await report(file, options);
  print(`結果を保存した: ${place}`);
  if (problem) warn(`親へ知らせていない（${problem}）。結果は hct ls と hct next に表示される`);
  else print(`${parent} へ知らせた`);
}

async function showResult(args) {
  const { positionals: [slug] } = parse(args, {}, ['slug']);
  const { id, text } = await readResult(slug);
  const shown = printable(text);
  process.stdout.write(shown.endsWith('\n') ? shown : `${shown}\n`);
  await markRead(slug, id);
}

async function waitForNext(args) {
  const { options } = parse(args, { parent: string, timeout: string, json: flag }, []);
  const seconds = Number(options.timeout ?? 100);
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > 86_400) throw usageError('--timeout は 0〜86400 の秒数にする');
  const own = options.parent === undefined ? await ownSession() : null;
  const parent = options.parent ?? (own && slugOf(own));
  if (!parent) throw usageError('自分の slug が分からない。--parent <slug> で指定する');
  const { news, children, timedOut } = await next(parent, { timeout: seconds * 1000 });
  if (options.json) print(JSON.stringify({ parent, children, timed_out: timedOut, news }, null, 2));
  else if (children === 0) print(`${parent} に子はいない`);
  else if (timedOut) print('時間内に子の動きはない。失敗ではないため、必要ならもう一度待つ');
  else for (const { slug, address, state, text } of news) print(`${slug}  ${text}${address ? `  ${address}` : ''}  ${state === 'result' ? `hct result ${slug}` : `hct why ${slug}`}`);
}

function closingLines({ isCandidate, reason, remaining, unconfirmed }) {
  if (isCandidate) return [`  閉じてよい理由: ${reason}`];
  const textOf = list => list.map(({ text }) => text).join('、');
  return [
    ...(remaining.length > 0 ? [`  閉じる前に残っているもの: ${textOf(remaining)}`] : []),
    ...(unconfirmed.length > 0 ? [`  閉じる前に確認できないもの: ${textOf(unconfirmed)}`] : []),
  ];
}

function whyLines({ slug, node, lost, seat, waitsKnown }) {
  if (lost?.starting) return [`${slug}: 起動中。ほかの hct が席を起動している`];
  if (lost) {
    return [
      lost.phase === 'released'
        ? `${slug}: 完了後に解放済み（会話履歴と引き継ぎを保持）`
        : lost.phase === 'releasing'
          ? `${slug}: 解放の途中で中断した（会話履歴と引き継ぎを保持）`
          : `${slug}: 動いていない（${lost.reason ?? lost.error}）`,
      ...(lost.phase === 'closing' ? [`閉じる途中。続き: ${lost.command}`] : [
        ...(lost.command ? [`${['released', 'releasing'].includes(lost.phase) ? '復元' : '再開'}: ${lost.command}`] : []),
        `不要なら: hct close ${slug}`,
      ]),
    ];
  }
  const { limit } = seat ?? {};
  const isSeat = seat?.kind === 'seat';
  const isStopped = node.status !== 'working' && !node.starting;
  const lines = [
    `${slug}: ${node.reason}`,
    `  端末: ${node.address}（作成 ${node.created ?? '不明'}、親 ${node.parent?.slug ?? 'なし'}、${isSeat ? '席' : '席ではない'}）`,
    `  エージェント: ${node.agent || '不明'}（${node.status ?? '報告なし'}）`,
  ];
  if (node.message) lines.push(`  表示: ${node.message}`);
  if (seat?.empty) lines.push(`  席: エージェントなし${seat.signal ? `（シグナル ${seat.signal}）` : seat.exit === null ? '' : `（終了コード ${seat.exit}）`}`);
  if (seat?.phase === 'releasing') lines.push('  解放の途中で中断した（空の席が残っている）');
  if (seat?.swapping) lines.push(`  差し替えの途中。続き: ${seat.swapping}`);
  if (seat?.session) lines.push(`  会話: ${seat.session}`);
  if (limit) lines.push(`  上限: ${clean(limitName(limit))} ${limit.lifted ? `解除済み（${limit.evidence === 'reset' ? '解除時刻を過ぎた' : 'ほかの会話で使えている'}）` : limitText(limit)}`);
  if (node.closing) lines.push(...closingLines(node.closing));
  for (const wait of node.waits) lines.push(`  待ち: ${wait.waiting} ${wait.title} [${wait.short}]`);
  if (!waitsKnown) lines.push('  待ち: 取得できない');
  if (seat?.problem) lines.push(`  結果: 使えない。${seat.problem}。${howToFixResult(slug)}`);
  else if (seat?.unread) lines.push(`  結果: hct result ${slug}`);
  if (seat?.markerProblem) lines.push(`  報告マーカー: 使えない（${seat.markerProblem}）`);
  if (!isSeat) return [...lines, ...(limit && !limit.lifted ? ['席ではないため hct swap は使えない。解除を待つか、引き継ぎを書かせてから席を作る'] : [])];
  if (!isStopped || seat.swapping) return lines;
  lines.push(`  引き継ぎ: ${sharedDirectory(slug)}/handoff.md`);
  const end = `、または打ち切って閉じる hct close ${slug} --force`;
  if (limit && !limit.lifted && limit.scope === 'model') lines.push(`次の操作: hct swap ${slug} ${seat.agent} --resume --model <別のモデル>、解除を待つ、hct swap ${slug} <別のエージェント>${end}`);
  else if (limit && !limit.lifted) lines.push(`次の操作: 解除を待つ、hct swap ${slug} <別のエージェント>${end}`);
  else if (limit || seat.empty) lines.push(`次の操作: hct swap ${slug} ${seat.agent}${seat.resumable ? ' --resume で会話を続ける' : ' で新しい会話を始める'}、または hct close ${slug}${seat.empty ? '' : ' --force'}`);
  else if (node.status === 'error') lines.push(`次の操作: 画面を開いて確認する、hct swap ${slug} <エージェント>${end}`);
  else if (node.status === 'blocked') lines.push(`次の操作: 画面を開いて答える${end}`);
  return lines;
}

async function explain(args) {
  const { options, positionals: [slug] } = parse(args, { json: flag }, ['slug']);
  const found = await why(slug);
  if (!options.json) {
    for (const line of whyLines(found)) print(line);
    return;
  }
  print(JSON.stringify({ slug, node: found.node && serializeNode(found.node), lost: found.lost && serializeLost(found.lost) }, null, 2));
}

const NON_NEGATIVE_INT = /^\d+$/;

function parseNonNegativeInt(value, flagName) {
  if (typeof value !== 'string' || !NON_NEGATIVE_INT.test(value)) throw usageError(`${flagName} は 0 以上の整数で指定する`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw usageError(`${flagName} の値が大きすぎる`);
  return parsed;
}

async function closeSeat(args) {
  const { values: options, positionals } = parseMany(args, {
    force: flag,
    auto: flag,
    'dry-run': flag,
    json: flag,
    'if-closable': flag,
    parent: string,
    address: string,
    created: string,
    turn: string,
  });
  const guarded = Boolean(options['if-closable']);
  const hasPin = options.parent !== undefined || options.address !== undefined || options.created !== undefined || options.turn !== undefined;
  if (options.auto) {
    if (positionals.length > 0) throw usageError('--auto は slug と同時に使えない');
    if (options.force) throw usageError('--auto は --force と同時に使えない');
    if (guarded || hasPin) throw usageError('--auto は --if-closable・--parent・--address・--created・--turn と同時に使えない');
    const result = await autoCloseCompleted({ dryRun: Boolean(options['dry-run']) });
    if (options.json) {
      print(JSON.stringify(result, null, 2));
      return;
    }
    if (!result.enabled) {
      print(result.error ? `自動解放を実行できない: ${result.error}` : '自動解放は無効（設定 autoCloseCompletedChildren が false）');
      return;
    }
    if (result.error) throw new HctError(result.error);
    if (result.busy) {
      print('ほかの自動解放が実行中のため見送った');
      return;
    }
    if (options['dry-run']) {
      print(`解放候補: ${result.candidates.length}件 ・ 見送り: ${result.skipped.length}件`);
      for (const { slug, agent, restoreMode, restoreCommand } of result.candidates) {
        print(`  候補: ${slug}（${agent}、復元方式: ${restoreMode === 'resume' ? '同じ会話を再開' : '引き継ぎから新しい会話'}、復元: ${restoreCommand}）`);
      }
      for (const { slug, reasons } of result.skipped) {
        print(`  見送り: ${slug}（${reasons.join('、')}）`);
      }
      return;
    }
    print(`解放: ${result.released.length}件 ・ 見送り: ${result.skipped.length}件`);
    for (const { slug, restoreCommand } of result.released) {
      print(`  解放した: ${slug}（復元: ${restoreCommand}）`);
    }
    for (const { slug, reasons } of result.skipped) {
      print(`  見送り: ${slug}（${reasons.join('、')}）`);
    }
    return;
  }
  if (options['dry-run'] || options.json) throw usageError('--dry-run と --json は --auto と一緒に使う');
  if (positionals.length !== 1) throw usageError('引数は <slug>');
  const [slug] = positionals;
  if (!guarded) {
    if (hasPin) throw usageError('--parent・--address・--created・--turn は --if-closable と一緒に指定する');
    const { forgotten } = await close(slug, { force: Boolean(options.force) });
    print(forgotten ? `${slug} の記録を閉じた` : `${slug} を閉じた。指示・引き継ぎ・結果は ${sharedDirectory(slug)} に残る`);
    return;
  }
  if (options.force) throw usageError('--if-closable と --force は同時に使えない');
  if (!options.parent || !options.address || options.created === undefined || options.turn === undefined) {
    throw usageError('--if-closable には --parent・--address・--created・--turn がすべて必要');
  }
  await closeClosableChild(slug, {
    parent: assertSlug(options.parent),
    address: options.address,
    created_ms: parseNonNegativeInt(options.created, '--created'),
    turn: parseNonNegativeInt(options.turn, '--turn'),
  });
  print(`${slug} を閉じた。指示・引き継ぎ・結果は ${sharedDirectory(slug)} に残る`);
}

function parseMany(args, options) {
  try {
    return parseArgs({ args, options, allowPositionals: true, strict: true });
  } catch (error) {
    throw usageError(error.message);
  }
}

async function open(args) {
  const { values: options, positionals } = parseMany(args, { agent: string, cwd: string, new: flag, restore: flag, force: flag, 'no-attach': flag });
  if (options.restore) {
    if (options.agent !== undefined || options.cwd !== undefined || options.new) throw usageError('--restore は --agent・--cwd・--new と同時に使えない');
    await restore(positionals, { force: options.force });
    return;
  }
  if (positionals.length > 0) throw usageError('slug は --restore と一緒に指定する');
  await up({ agent: options.agent, cwd: options.cwd, fresh: options.new, force: options.force, attach: !options['no-attach'] });
}

async function replyFromStdin(args) {
  const { options } = parse(args, { json: flag }, []);
  if (!options.json) throw usageError('hct reply は --json と標準入力 JSON で実行する');
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    total += chunk.length;
    if (total > 32 * 1024) throw usageError('標準入力が大きすぎる');
    chunks.push(chunk);
  }
  let input;
  try {
    input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw usageError('標準入力は JSON オブジェクトで指定する');
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw usageError('標準入力は JSON オブジェクトで指定する');
  const waitId = typeof input.waitId === 'string' ? input.waitId : '';
  const waitKind = typeof input.waitKind === 'string' ? input.waitKind : '';
  const action = typeof input.action === 'string' ? input.action : '';
  const hasAddress = Object.hasOwn(input, 'address') && (input.address === null || typeof input.address === 'string');
  const address = hasAddress ? input.address : undefined;
  const hasCreatedMs = Object.hasOwn(input, 'createdMs') && (input.createdMs === null || Number.isInteger(input.createdMs));
  const createdMs = hasCreatedMs ? input.createdMs : undefined;
  const note = typeof input.note === 'string' ? input.note.trim() : '';
  if (!waitId || !['question', 'review'].includes(waitKind)) throw usageError('waitId と waitKind（question / review）が必要');

  const [all, waits] = await Promise.all([readAllSessions(), listActive()]);
  await observe(all);
  const found = onlyLive(all.terminals);
  const seats = describeNodes(all);
  const facts = await linkFacts(found);
  const board = buildBoard({ terminals: found, facts, seats, waits, checks: readChecks() });
  const item = board.items.find(entry => entry.wait?.id === waitId);
  if (!item || !item.wait || item.wait.owner || item.wait.category !== 'human' || item.wait.kind !== waitKind) {
    process.stdout.write(`${JSON.stringify({
      state: 'elsewhere',
      ok: false,
      delivered: false,
      recorded: false,
      automatic: false,
      command: 'reply',
      outcome: action,
      title: 'この待ちはすでに終了しているか回答対象ではない',
      lines: [['結果', '何も記録・送信していない']],
    })}\n`);
    return;
  }
  if (address !== undefined && (item.address ?? null) !== address) {
    throw new HctError('対象の席が最新状態と一致しないため中止した');
  }
  if (item.address !== null) {
    if (!Number.isInteger(createdMs) || !Number.isInteger(item.node?.created)) {
      throw new HctError('対象のセッション識別情報（created_ms）を確認できないため中止した');
    }
    if (item.node.created !== createdMs) {
      throw new HctError('対象のセッションが差し替わったため中止した');
    }
  }

  let option;
  if (waitKind === 'question') {
    if (action !== 'answered') throw usageError('質問への操作は answered のみ');
    if (input.optionIndex !== undefined && input.optionIndex !== null) {
      if (!Number.isInteger(input.optionIndex) || input.optionIndex < 0 || input.optionIndex >= item.wait.options.length) {
        throw usageError('選択肢の指定が正しくない');
      }
      option = item.wait.options[input.optionIndex];
    } else if (!note) {
      throw usageError('回答内容または選択肢が必要');
    }
  } else {
    if (!['approved', 'changes'].includes(action)) throw usageError('確認への操作は approved か changes のみ');
    if (action === 'changes' && !note) throw usageError('変更依頼では理由の文章が必要');
  }

  const replyAction = { type: 'reply', outcome: action, ...(option !== undefined ? { option } : {}) };
  const result = await perform(replyAction, item, note, () => ({ terminals: found, waits }));
  const described = describeResult(replyAction, item, result);
  process.stdout.write(`${JSON.stringify({
    state: result.state,
    ok: Boolean(described.ok),
    delivered: result.state === 'sent',
    recorded: ['sent', 'pending', 'unknown'].includes(result.state) || Boolean(result.isRecorded),
    automatic: Boolean(result.isAutomatic),
    command: 'reply',
    outcome: action,
    title: described.title,
    lines: described.lines ?? [],
  })}\n`);
}

const commands = {
  'memory-refusals': args => {
    const { options } = parse(args, { weeks: string, json: flag }, []);
    const weeks = options.weeks ?? '8';
    if (!/^[1-9]\d{0,2}$/.test(weeks)) throw usageError('--weeks は 1 から 999 の整数で指定する');
    const recording = readConfig().recordMemoryRefusals;
    const rows = weeklyRefusals(Number(weeks));
    if (options.json) return print(JSON.stringify({ recording, weeks: rows }, null, 2));
    if (!recording) print('現在は記録を停止中');
    if (!rows) return print('メモリ不足による起動拒否の記録なし');
    print('週の初日    拒否件数  内訳（重複あり）');
    for (const row of rows) print(`${row.start}  ${row.total} 件  空き不足 ${row.available} 件、上限までの残り不足 ${row.slice} 件`);
  },
  check: checkWaits,
  ls,
  up: open,
  role: async args => {
    const { options } = parse(args, { hook: flag }, []);
    process.stdout.write(await (options.hook ? hookRole() : currentRole()).catch(() => ''));
    process.exit(0);
  },
  run: startSeat,
  swap: swapSeat,
  report: reportResult,
  result: showResult,
  next: waitForNext,
  why: explain,
  close: closeSeat,
  'seat-plan': async ([directory]) => { process.stdout.write(await plan(directory ?? '')); },
  adopt,
  link,
  wait,
  ask,
  answered,
  ok,
  reply: replyFromStdin,
  done,
  cancel: cancelWait,
  view: async args => {
    const { options } = parse(args, { all: flag }, []);
    await view({ all: options.all });
  },
  web: async args => {
    const { options } = parse(args, { port: string, sources: string, demo: flag, 'allow-replies': flag }, []);
    const port = options.port === undefined ? 4380 : Number(options.port);
    if (!Number.isInteger(port) || port < 0 || port > 65_535) throw usageError('--port は 0〜65535 の整数で指定する');
    await runWeb({
      port,
      sourcesFile: options.sources ?? null,
      demo: Boolean(options.demo),
      allowReplies: Boolean(options['allow-replies']),
    });
  },
};

async function main([name, ...args]) {
  const separator = args.indexOf('--');
  const flags = separator === -1 ? args : args.slice(0, separator);
  if (!name || ['help', '--help', '-h'].includes(name) || flags.includes('--help')) {
    process.stdout.write(HELP);
    return;
  }
  if (!Object.hasOwn(commands, name)) throw usageError(`未知のコマンド: ${clean(name)}`);
  await commands[name](args);
}

const isScheduled = ([name, ...args]) => name === 'check' && args.includes('--scheduled');

function describe(error) {
  if (error.exitCode === 2 || !isScheduled(process.argv.slice(2))) return error instanceof HctError ? error.message : error.stack;
  return `${error.brief ?? '想定外のエラー'}。詳しくは hct check で確認する`;
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`hct: ${describe(error)}\n`);
  if (error.exitCode === 2) process.stderr.write('使い方: hct --help\n');
  process.exitCode = error.exitCode ?? 1;
}
