import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { buildBoard, hideUnmanaged } from './board.mjs';
import { createInspector, judgeAll, known } from './closing.mjs';
import { describeEnding, describeRefusal, endSession, endingPrompt, endingText, prepareEnding } from './end.mjs';
import { HctError } from './errors.mjs';
import { attachCommand, currentFolders, follow, readAllSessions, readSession } from './hc.mjs';
import { supportsLinks } from './hyperlinks.mjs';
import { buildEntries } from './entries.mjs';
import { createLookup } from './lookup.mjs';
import { describeNodes } from './observe.mjs';
import { actionsFor, describeResult, isUnplanned, keepsDraft, perform, promptFor, waitOrder } from './reply.mjs';
import { describeShown, openInRex } from './rex.mjs';
import { readChecks } from './status.mjs';
import { buildPromptPayload, buildSnapshot } from './view-model.mjs';
import { changeFile, lastEnded, listActive, listReports } from './waits.mjs';

const DEBOUNCE_MS = 150;
const WAIT_REFRESH_MS = 15_000;
const LINK_DEBOUNCE_MS = 1_000;
const LINK_REFRESH_MS = 15_000;
const GRACEFUL_EXIT_MS = 400;
const CHILD_EXIT_MS = 1_000;
const LEAVE_SCREEN = '\u001b[?2004l\u001b[?25h\u001b[0m\u001b[?1049l';
const CLEAR_STATUS = '\u001b]7501;state=clear\u001b\\';
const HERE = path.dirname(fileURLToPath(import.meta.url));

function resolveViewBinary() {
  if (process.env.HCT_VIEW) return process.env.HCT_VIEW;
  const localDebug = path.resolve(HERE, '../hct-view/target/debug/hct-view');
  if (fs.existsSync(localDebug)) return localDebug;
  const localRelease = path.resolve(HERE, '../hct-view/target/release/hct-view');
  if (fs.existsSync(localRelease)) return localRelease;
  return 'hct-view';
}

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
  if (!item?.address) return { text: 'この行には開けるセッションがない', is_error: true };
  let terminal;
  try {
    ({ terminal } = await readSession(item.address));
  } catch (error) {
    return { text: `${item.name} を確認できない: ${error.message}`, is_error: true };
  }
  if (terminal.state !== 'live' || terminal.created_ms !== item.node?.created) return { text: `${item.name} は終了している`, is_error: true };
  try {
    return { text: describeShown(await openInRex(terminal)), is_error: false };
  } catch (error) {
    return { text: `${attachCommand(item.address)} を別のペインで実行する（${error.message}）`, is_error: false };
  }
}

export async function view({ all = false } = {}) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new HctError('hct view は端末で実行する');
  const runtime = process.env.XDG_RUNTIME_DIR || os.tmpdir();
  const directory = fs.mkdtempSync(path.join(runtime, 'hct-view-'));
  const stateFile = process.env.HCT_VIEW_STATE_FILE || path.join(directory, 'state.json');
  const saved = spawnSync('stty', ['-g'], { stdio: ['inherit', 'pipe', 'ignore'], encoding: 'utf8' }).stdout?.trim();
  const self = process.env.HC_TERMINAL_ID || null;
  const links = supportsLinks(process.stdout);
  const binary = resolveViewBinary();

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
  let selectedKey = '';
  let selectedAddress = null;
  let openDetail = null;
  let past = null;
  let revision = 0;
  let requestSeq = 0;
  let activePrompt = null;
  const drafts = new Map();
  const entryKeys = new Map();
  let child = null;
  let ipcIn = null;
  let closing = false;
  let userQuit = false;

  const send = message => {
    if (!ipcIn || ipcIn.destroyed || !ipcIn.writable) return;
    try {
      ipcIn.write(`${JSON.stringify(message)}\n`);
    } catch {}
  };

  const stopChild = () => {
    const current = child;
    if (!current) return;
    send({ type: 'shutdown' });
    const soft = setTimeout(() => {
      if (child === current) current.kill('SIGTERM');
    }, GRACEFUL_EXIT_MS);
    const hard = setTimeout(() => {
      if (child === current) current.kill('SIGKILL');
    }, GRACEFUL_EXIT_MS + CHILD_EXIT_MS);
    current.once('close', () => {
      clearTimeout(soft);
      clearTimeout(hard);
    });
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
  const live = () => ({ terminals, waits });

  const markClosable = (board, seats) => {
    const places = lookup.places();
    wanted = judgeAll(board, known({ waits, reports, terminals, seats, errors }), {
      read: node => inspector.read(node, places.get(node.address)),
      isShown: ({ address }) => address === selectedAddress,
      self,
    });
    if (wanted.some(node => inspector.isDue(node, places.get(node.address)))) workRefresh.soon();
  };

  const redraw = () => {
    if (closing || userQuit) return;
    const seats = sessions && describeNodes(sessions);
    const whole = buildBoard({ terminals, waits, checks, facts: terminals && factsOf(terminals), hide: self, seats });
    markClosable(whole, seats);
    const board = showUnmanaged ? whole : hideUnmanaged(whole);
    const entries = buildEntries(board, Date.now(), entryKeys);
    revision += 1;
    const built = buildSnapshot(board, { revision, now: Date.now(), errors, showUnmanaged, past, links, entries, openDetail });
    targets = built.targets;
    const selectedTarget = selectedKey ? targets.get(selectedKey) : null;
    if (selectedTarget?.node && isUnplanned(selectedTarget.node) && past?.address !== selectedTarget.address) {
      loadPast(selectedTarget.node);
    }
    send({ type: 'snapshot', snapshot: built.snapshot });
    if (activePrompt) {
      send({
        type: 'prompt_warning',
        request_id: activePrompt.requestId,
        warning: activePrompt.options.warning?.() ?? '',
        about: (activePrompt.options.about?.(false) ?? []).map(([label, value]) => [String(label), String(value)]),
        about_confirm: (activePrompt.options.about?.(true) ?? []).map(([label, value]) => [String(label), String(value)]),
      });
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
      const selectedTarget = selectedKey ? targets.get(selectedKey) : null;
      if (past && selectedTarget?.node && isUnplanned(selectedTarget.node)) loadPast(selectedTarget.node);
    } catch (error) {
      waits = null;
      reports = null;
      errors.waits = error.message;
    }
    checks = readChecks();
    redraw();
  });

  const verifyTarget = msg => {
    const target = targets.get(msg.key);
    if (!target) return null;
    if (msg.address !== undefined && msg.address !== null) {
      if (target.address !== msg.address) return null;
    } else if (target.address && msg.revision !== revision) {
      return null;
    }
    if (msg.created_ms !== null && msg.created_ms !== undefined && target.node?.created !== msg.created_ms) return null;
    return target;
  };

  const handleFrontend = async msg => {
    if (closing || userQuit) return;
    switch (msg.type) {
      case 'select': {
        selectedKey = msg.key || '';
        selectedAddress = msg.address || null;
        const target = selectedKey ? targets.get(selectedKey) : null;
        if (target?.node && isUnplanned(target.node) && past?.address !== target.address) {
          loadPast(target.node);
        } else if (!target?.node || !isUnplanned(target.node)) {
          past = null;
        }
        return;
      }
      case 'focus': {
        if (msg.focus === 'detail') {
          const target = msg.key ? targets.get(msg.key) : null;
          const order = target ? waitOrder(target) : [];
          openDetail = order.length > 1 ? { key: msg.key, order } : null;
        } else if (openDetail) {
          openDetail = null;
          redraw();
        }
        return;
      }
      case 'toggle_unmanaged': {
        showUnmanaged = !showUnmanaged;
        redraw();
        return;
      }
      case 'refresh': {
        await Promise.all([terminalRefresh.run(), waitRefresh.run()]);
        return;
      }
      case 'open': {
        const target = verifyTarget(msg);
        if (!target) {
          send({ type: 'notice', text: '選んだ行はもうない。一覧を確認してもう一度押す', is_error: true });
          return;
        }
        send({ type: 'busy', text: 'Rex で表示している…' });
        const notice = await openTab(target);
        send({ type: 'notice', ...notice });
        await terminalRefresh.run();
        return;
      }
      case 'action': {
        if (activePrompt) return;
        const target = verifyTarget(msg);
        if (!target) {
          send({ type: 'notice', text: '選んだ行はもうない。一覧を確認してもう一度選ぶ', is_error: true });
          return;
        }
        const action = actionsFor(target).find(({ value }) => value === msg.action_id);
        if (!action) {
          send({ type: 'notice', text: 'この操作はいま実行できない。状態が変わった', is_error: true });
          return;
        }
        if (msg.wait_id && action.item.wait?.id !== msg.wait_id) {
          send({ type: 'notice', text: '対象の待ちが変わったため中止した。一覧を確認する', is_error: true });
          return;
        }
        if (msg.revision !== revision && !msg.wait_id && !msg.address) {
          send({ type: 'notice', text: '一覧が更新されたため操作を中止した。対象を確認してもう一度選ぶ', is_error: true });
          return;
        }
        const requestId = `req-${++requestSeq}`;
        if (action.type === 'close') {
          send({ type: 'busy', text: '閉じてよいか確かめている…' });
          const plan = await prepareEnding(action.item, factsOf);
          if (plan.refusal) {
            send({ type: 'result', result: describeRefusal(action.item, plan.refusal, plan.isGone) });
            await Promise.all([terminalRefresh.run(), waitRefresh.run()]);
            return;
          }
          const options = endingPrompt(plan, live);
          activePrompt = { requestId, kind: 'close', plan, options };
          send({
            type: 'prompt',
            prompt: buildPromptPayload(requestId, options, { isClose: true, fixedBody: endingText(plan) }),
          });
          return;
        }
        const draftKey = `${action.value}:${action.item.wait?.id ?? action.item.address}`;
        const options = promptFor(action, action.item, live);
        activePrompt = { requestId, kind: 'reply', action, item: action.item, draftKey, options };
        send({
          type: 'prompt',
          prompt: buildPromptPayload(requestId, options, {
            draft: drafts.get(draftKey) || '',
            optionPrefix: action.option ?? null,
            fixedBody: options.fixed ? (options.text || '') : null,
          }),
        });
        return;
      }
      case 'prompt_cancel': {
        if (!activePrompt || activePrompt.requestId !== msg.request_id) return;
        const current = activePrompt;
        activePrompt = null;
        if (current.kind === 'reply' && keepsDraft(current.action, null)) {
          drafts.set(current.draftKey, msg.text ?? '');
        }
        return;
      }
      case 'prompt_submit': {
        if (!activePrompt || activePrompt.requestId !== msg.request_id) return;
        const current = activePrompt;
        activePrompt = null;
        if (current.kind === 'close') {
          const outcome = await endSession(current.plan, factsOf, lookup.recheck);
          send({ type: 'result', result: describeEnding(current.plan, outcome) });
          await Promise.all([terminalRefresh.run(), waitRefresh.run()]);
          return;
        }
        const outcome = await perform(current.action, current.item, msg.text ?? '', live);
        if (keepsDraft(current.action, outcome)) drafts.set(current.draftKey, msg.text ?? '');
        else drafts.delete(current.draftKey);
        send({ type: 'result', result: describeResult(current.action, current.item, outcome) });
        await Promise.all([terminalRefresh.run(), waitRefresh.run()]);
        return;
      }
      case 'quit': {
        userQuit = true;
        stopChild();
        return;
      }
    }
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
    try { ipcIn?.end(); } catch {}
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
    setTimeout(exit, GRACEFUL_EXIT_MS + CHILD_EXIT_MS * 2);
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

    child = spawn(binary, ['--ipc-in-fd', '3', '--ipc-out-fd', '4', '--state-out', stateFile], {
      stdio: ['inherit', 'inherit', 'inherit', 'pipe', 'pipe'],
    });
    ipcIn = child.stdio[3];
    const ipcOut = child.stdio[4];
    ipcIn.on('error', () => {});

    let queue = Promise.resolve();
    const rl = readline.createInterface({ input: ipcOut, crlfDelay: Infinity });
    rl.on('line', line => {
      if (!line.trim()) return;
      let parsed;
      try { parsed = JSON.parse(line); } catch { return; }
      queue = queue.then(() => handleFrontend(parsed)).catch(error => {
        send({ type: 'notice', text: `操作に失敗した: ${error.message}`, is_error: true });
      });
    });

    redraw();

    const { code, signal } = await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (exitCode, exitSignal) => {
        child = null;
        resolve({ code: exitCode, signal: exitSignal });
      });
    });
    rl.close();
    if (code !== 0 && !closing && !userQuit) {
      throw new HctError(`hct-view が終了した（${signal ?? code}）`);
    }
  } finally {
    close();
  }
}
