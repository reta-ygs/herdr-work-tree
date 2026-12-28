import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildBoard, hideUnmanaged } from './board.mjs';
import { createInspector, judgeAll, known } from './closing.mjs';
import { describeEnding, describeRefusal, endSession, endingPrompt, prepareEnding } from './end.mjs';
import { HctError } from './errors.mjs';
import { attachCommand, currentFolders, follow, readAllSessions, readSession } from './hc.mjs';
import { supportsLinks } from './hyperlinks.mjs';
import { buildEntries, questionGroups } from './entries.mjs';
import { TOGGLE_UNMANAGED } from './layout.mjs';
import { followTarget, indexTargets, isOnTab, neighbour } from './sections.mjs';
import { createLookup } from './lookup.mjs';
import { describeNodes } from './observe.mjs';
import { openPrompt } from './prompt.mjs';
import { LOOK, READ, actionsFor, describeResult, isUnplanned, keepsDraft, perform, promptFor, readerFor } from './reply.mjs';
import { describeShown, openInRex } from './rex.mjs';
import { BACK, ENTER_CODE, OPEN_CODE, START, boardSpec, detailSpec, loadCatalog, resultSpec, validateSpec } from './spec.mjs';
import { readChecks } from './status.mjs';
import { changeFile, lastEnded, listActive, listReports } from './waits.mjs';

const DEBOUNCE_MS = 150;
const WAIT_REFRESH_MS = 15_000;
const LINK_DEBOUNCE_MS = 1_000;
const LINK_REFRESH_MS = 15_000;
const CHILD_EXIT_MS = 1_000;
const ENTER_SCREEN = '\u001b[?1049h\u001b[2J\u001b[H';
const LEAVE_SCREEN = '\u001b[?2004l\u001b[?25h\u001b[0m\u001b[?1049l';
const CLEAR_STATUS = '\u001b]7501;state=clear\u001b\\';

function refresher(load, debounce = DEBOUNCE_MS) {
  let running = null;
  let again = false;
  let timer = null;
  const run = async () => {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        await load();
      } while (again);
    })().finally(() => { running = null; });
    return running;
  };
  return {
    run,
    soon() {
      timer ??= setTimeout(() => {
        timer = null;
        run();
      }, debounce);
    },
    stop() { clearTimeout(timer); },
  };
}

async function openTab(item) {
  if (!item?.address) return 'この行には開けるセッションがない';
  let terminal;
  try {
    ({ terminal } = await readSession(item.address));
  } catch (error) {
    return `${item.name} を確認できない: ${error.message}`;
  }
  if (terminal.state !== 'live' || terminal.created_ms !== item.node?.created) return `${item.name} は終了している`;
  try {
    return describeShown(await openInRex(terminal));
  } catch (error) {
    return `${attachCommand(item.address)} を別のペインで実行する（${error.message}）`;
  }
}

export async function view({ all = false } = {}) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new HctError('hct view は端末で実行する');
  const catalog = await loadCatalog();
  const runtime = process.env.XDG_RUNTIME_DIR || os.tmpdir();
  const directory = fs.mkdtempSync(path.join(runtime, 'hct-view-'));
  const specFile = path.join(directory, 'view.json');
  const stateFile = path.join(directory, 'state.json');
  const saved = spawnSync('stty', ['-g'], { stdio: ['inherit', 'pipe', 'ignore'], encoding: 'utf8' }).stdout?.trim();
  const self = process.env.HC_TERMINAL_ID || null;

  let terminals = null;
  let sessions = null;
  let waits = null;
  let reports = null;
  let wanted = [];
  let checks = readChecks();
  const lookup = createLookup();
  const inspector = createInspector();
  const errors = { hc: '', waits: '' };
  let targets = new Map();
  let showUnmanaged = all;
  const links = supportsLinks(process.stdout);
  let { tab, cursors } = START;
  let asked = [];
  let notice = '';
  let detail = null;
  let past = null;
  let result = null;
  let editor = null;
  const drafts = new Map();
  const entryKeys = new Map();
  let written = '';
  let child = null;
  let rendering = false;
  let failure = null;
  let closing = false;

  const stopChild = () => {
    const current = child;
    if (!current) return;
    current.kill('SIGTERM');
    const timer = setTimeout(() => current.kill('SIGKILL'), CHILD_EXIT_MS);
    current.once('close', () => clearTimeout(timer));
  };

  const loadPast = async node => {
    const loading = { address: node.address, status: past?.address === node.address ? past.status : 'loading', wait: past?.address === node.address ? past.wait : null };
    past = loading;
    const found = await lastEnded(node).then(wait => ({ status: 'ready', wait }), () => ({ status: 'failed', wait: null }));
    if (past !== loading) return;
    past = { address: node.address, ...found };
    redraw();
  };

  const factsOf = found => lookup.facts(found);
  const markClosable = (board, seats) => {
    const places = lookup.places();
    wanted = judgeAll(board, known({ waits, reports, terminals, seats, errors }), {
      read: node => inspector.read(node, places.get(node.address), terminals, places), isShown: ({ address }) => address === detail?.address, self,
    });
    if (wanted.some(node => inspector.isDue(node, places.get(node.address)))) workRefresh.soon();
  };

  const draw = () => {
    const size = { rows: process.stdout.rows || 24, cols: process.stdout.columns || 80 };
    const seats = sessions && describeNodes(sessions);
    const whole = buildBoard({ terminals, waits, checks, facts: terminals && factsOf(terminals), hide: self, seats });
    markClosable(whole, seats);
    const board = showUnmanaged ? whole : hideUnmanaged(whole);
    const entries = buildEntries(board, Date.now(), entryKeys);
    targets = indexTargets(board, entries);
    if (detail) {
      const { key } = detail;
      detail = followTarget(targets, cursors[tab], detail, Date.now(), board);
      if (tab === 'work' && detail.key !== key) cursors = { ...cursors, work: detail.key };
    }
    const open = questionGroups(entries).flat().map(({ key }) => key);
    if (open.includes(cursors.questions)) asked = open;
    else if (!detail && !result && !rendering) cursors = { ...cursors, questions: neighbour(asked, cursors.questions, open) || cursors.questions };
    if (!detail) past = null;
    else if (isUnplanned(detail.node) && past?.address !== detail.address) loadPast(detail.node);
    const spec = result ? resultSpec(result) : detail ? detailSpec(detail, { ...size, links, past, board, entries, tab, cursor: cursors[tab], notice }) : boardSpec(board, { ...size, links, tab, cursors, notice, errors, entries });
    const content = JSON.stringify(validateSpec(spec, catalog));
    if (content === written) return;
    const temporary = `${specFile}.tmp`;
    fs.writeFileSync(temporary, content, { mode: 0o600 });
    fs.renameSync(temporary, specFile);
    written = content;
  };
  const redraw = () => {
    if (closing) return;
    editor?.paint();
    try {
      draw();
      failure = null;
    } catch (error) {
      if (!failure && rendering) stopChild();
      failure = error;
    }
  };

  const linkRefresh = refresher(async () => {
    if (terminals) await lookup.refresh(terminals, currentFolders, redraw).catch(() => {});
  }, LINK_DEBOUNCE_MS);
  const workRefresh = refresher(async () => {
    await inspector.refresh(wanted, terminals ?? [], lookup.places()).catch(() => {});
    redraw();
  });
  const terminalRefresh = refresher(async () => {
    try {
      sessions = await readAllSessions();
      terminals = sessions.terminals.filter(terminal => terminal.state === 'live');
      errors.hc = '';
      if (!closing) linkRefresh.soon();
    } catch (error) {
      errors.hc = error.message;
    }
    redraw();
  });
  const waitRefresh = refresher(async () => {
    try {
      [waits, reports] = await Promise.all([listActive(), listReports().catch(() => null)]);
      errors.waits = '';
      if (past && isUnplanned(detail?.node)) loadPast(detail.node);
    } catch (error) {
      waits = null;
      reports = null;
      errors.waits = error.message;
    }
    checks = readChecks();
    redraw();
  });

  const run = (command, args) => new Promise((resolve, reject) => {
    child = spawn(command, args, { stdio: 'inherit' });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      child = null;
      resolve({ code, signal });
    });
  });
  const live = () => ({ terminals, waits });
  const ask = async (options, submit) => {
    editor = openPrompt(options, submit);
    try {
      return await editor.done;
    } finally {
      editor = null;
      restore();
    }
  };
  const act = async (action, item) => {
    const key = `${action.value}:${item.wait?.id ?? item.address}`;
    const options = promptFor(action, item, live);
    const { text, result: outcome } = await ask({ ...options, text: drafts.get(key) || options.text }, typed => perform(action, item, typed, live));
    if (keepsDraft(action, outcome)) drafts.set(key, text);
    else drafts.delete(key);
    if (outcome) result = describeResult(action, item, outcome);
    if (result) await Promise.all([terminalRefresh.run(), waitRefresh.run()]);
  };
  const endByUser = async item => {
    process.stdout.write(`${ENTER_SCREEN}閉じてよいか確かめている…`);
    const plan = await prepareEnding(item, factsOf);
    restore();
    if (plan.refusal) result = describeRefusal(item, plan.refusal, plan.isGone);
    else {
      const { result: outcome } = await ask(endingPrompt(plan, live), () => endSession(plan, factsOf, lookup.recheck));
      if (outcome) result = describeEnding(plan, outcome);
    }
    await Promise.all([terminalRefresh.run(), waitRefresh.run()]);
  };
  const restore = () => {
    process.stdout.write(LEAVE_SCREEN + CLEAR_STATUS);
    if (saved) spawnSync('stty', [saved], { stdio: ['inherit', 'ignore', 'ignore'] });
  };

  let stopFollowing = () => {};
  let watcher = null;
  let interval = null;
  let linkInterval = null;
  const close = () => {
    if (closing) return;
    closing = true;
    stopFollowing();
    watcher?.close();
    clearInterval(interval);
    clearInterval(linkInterval);
    lookup.stop();
    inspector.stop();
    linkRefresh.stop();
    workRefresh.stop();
    terminalRefresh.stop();
    waitRefresh.stop();
    fs.rmSync(directory, { recursive: true, force: true });
    restore();
  };
  const terminate = (code, message = '') => {
    const exit = () => {
      close();
      if (message) process.stderr.write(message);
      process.exit(code);
    };
    if (!child) exit();
    child.once('close', exit);
    stopChild();
    setTimeout(exit, CHILD_EXIT_MS * 2);
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => terminate(128 + os.constants.signals[signal]));
  }
  process.on('uncaughtException', error => terminate(1, `hct: ${error.stack}\n`));

  try {
    await Promise.all([terminalRefresh.run(), waitRefresh.run()]);
    stopFollowing = follow({
      onChange: terminalRefresh.soon,
      onDown: () => {
        errors.hc = 'disconnected';
        redraw();
      },
    });
    const signalFile = changeFile();
    try {
      fs.mkdirSync(path.dirname(signalFile), { recursive: true, mode: 0o700 });
      watcher = fs.watch(path.dirname(signalFile), waitRefresh.soon);
    } catch {
      watcher = null;
    }
    interval = setInterval(waitRefresh.soon, WAIT_REFRESH_MS);
    linkInterval = setInterval(linkRefresh.soon, LINK_REFRESH_MS);
    process.stdout.on('resize', redraw);

    for (;;) {
      redraw();
      if (failure) throw new HctError(`一覧を表示できない: ${failure.message}`);
      process.stdout.write(ENTER_SCREEN);
      rendering = true;
      const openKey = result ? [] : ['--key', `o=${OPEN_CODE}`];
      const { code, signal } = await run('rex-json-render', ['--no-chrome', '--watch', specFile, '--state-out', stateFile, ...openKey]);
      rendering = false;
      restore();
      if (failure) throw new HctError(`一覧を更新できない: ${failure.message}`);
      if (code !== ENTER_CODE && code !== OPEN_CODE) {
        if (code !== 0) throw new HctError(`rex-json-render が終了した（${signal ?? code}）`);
        return;
      }
      notice = '';
      const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      const chosen = state.selected;
      if (!detail && !result) {
        ({ tab, cursors } = state);
        if (!isOnTab(tab, chosen)) {
          notice = 'タブを切り替えている間のキーは使わなかった。もう一度押す';
          continue;
        }
      }
      if (code === OPEN_CODE) {
        process.stdout.write(`${ENTER_SCREEN}Rex で表示している…`);
        notice = await openTab(detail ?? targets.get(chosen));
        restore();
        await terminalRefresh.run();
        continue;
      }
      if (result || (detail && chosen === BACK)) {
        result = null;
        detail = null;
        continue;
      }
      if (detail) {
        if (chosen.startsWith(LOOK)) {
          detail = { ...detail, focus: chosen.slice(LOOK.length) };
          continue;
        }
        if (chosen.startsWith(READ)) {
          const read = (detail.items ?? [detail]).find(({ wait }) => wait?.id === chosen.slice(READ.length));
          if (read) await ask(readerFor(read));
          continue;
        }
        const action = actionsFor(detail).find(({ value }) => value === chosen);
        if (action?.type === 'close') await endByUser(action.item);
        else if (action) await act(action, action.item);
        continue;
      }
      if (chosen === TOGGLE_UNMANAGED) {
        showUnmanaged = !showUnmanaged;
        continue;
      }
      const target = targets.get(chosen);
      if (target) detail = target;
      else notice = '選んだ行はもうない';
      await terminalRefresh.run();
    }
  } finally {
    close();
  }
}
