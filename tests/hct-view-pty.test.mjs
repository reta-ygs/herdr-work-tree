import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import { fileURLToPath } from 'node:url';
import { buildBoard, hideUnmanaged } from '../src/board.mjs';
import { editLinks } from '../src/links.mjs';
import { buildSnapshot } from '../src/view-model.mjs';
import { NOW, sampleBoard } from './hct-view-sample.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function findViewBin() {
  if (process.env.HCT_VIEW && fs.existsSync(process.env.HCT_VIEW)) return process.env.HCT_VIEW;
  const debugBin = path.resolve(HERE, '../hct-view/target/debug/hct-view');
  if (fs.existsSync(debugBin)) return debugBin;
  const releaseBin = path.resolve(HERE, '../hct-view/target/release/hct-view');
  if (fs.existsSync(releaseBin)) return releaseBin;
  return null;
}

const PTY_RUNNER = `
import fcntl, json, os, pty, select, struct, subprocess, sys, termios, time

cfg = json.loads(sys.stdin.read())
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", cfg["rows"], cfg["cols"], 0, 0))
in_r, in_w = os.pipe()
out_r, out_w = os.pipe()
os.set_inheritable(in_r, True)
os.set_inheritable(out_w, True)

env = os.environ.copy()
if cfg.get("no_color"):
    env["NO_COLOR"] = "1"
else:
    env.pop("NO_COLOR", None)

cmd = [cfg["bin"], "--ipc-in-fd", str(in_r), "--ipc-out-fd", str(out_w)]
if cfg.get("state_out"):
    cmd += ["--state-out", cfg["state_out"]]

def make_ctty():
    os.setsid()
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)

proc = subprocess.Popen(
    cmd,
    stdin=slave,
    stdout=slave,
    stderr=slave,
    pass_fds=(in_r, out_w),
    env=env,
    close_fds=True,
    preexec_fn=make_ctty,
)
os.close(slave)
os.close(in_r)
os.close(out_w)

pty_chunks = []
ipc_lines = []
ipc_buf = b""

def drain(duration):
    global ipc_buf
    end = time.monotonic() + duration
    while True:
        rem = end - time.monotonic()
        if rem <= 0:
            break
        rlist, _, _ = select.select([master, out_r], [], [], min(0.05, rem))
        if master in rlist:
            try:
                data = os.read(master, 65536)
                if data:
                    pty_chunks.append(data)
                    if b"\\x1b[6n" in data:
                        os.write(master, b"\\x1b[1;1R")
            except OSError:
                pass
        if out_r in rlist:
            try:
                data = os.read(out_r, 65536)
                if data:
                    ipc_buf += data
                    while b"\\n" in ipc_buf:
                        line, ipc_buf = ipc_buf.split(b"\\n", 1)
                        if line.strip():
                            ipc_lines.append(json.loads(line.decode("utf-8")))
            except OSError:
                pass

for step in cfg["steps"]:
    kind = step["op"]
    if kind == "send_backend":
        os.write(in_w, (json.dumps(step["msg"]) + "\\n").encode("utf-8"))
    elif kind == "send_key":
        os.write(master, step["bytes"].encode("utf-8"))
    elif kind == "wait":
        drain(step["ms"] / 1000.0)

drain(0.15)
try:
    os.close(in_w)
except OSError:
    pass
try:
    code = proc.wait(timeout=3)
except subprocess.TimeoutExpired:
    proc.kill()
    code = proc.wait()
drain(0.05)
os.close(master)
os.close(out_r)

raw_pty = b"".join(pty_chunks).decode("utf-8", errors="replace")
print(json.dumps({"code": code, "ipc": ipc_lines, "pty": raw_pty}))
`;

function findPython() {
  for (const candidate of [process.env.AGENT_WAIT_GRAPH_TEST_PYTHON, '/run/current-system/sw/bin/python3', '/usr/bin/python3', 'python3']) {
    if (!candidate) continue;
    if (candidate.startsWith('/') && !fs.existsSync(candidate)) continue;
    try {
      execFileSync(candidate, ['--version'], { stdio: 'ignore' });
      return candidate;
    } catch {
      continue;
    }
  }
  return 'python3';
}

function runPty(bin, { cols = 130, rows = 30, no_color = true, steps }) {
  const out = execFileSync(findPython(), ['-c', PTY_RUNNER], {
    input: JSON.stringify({ bin, cols, rows, no_color, steps }),
    encoding: 'utf8',
    timeout: 20_000,
  });
  return JSON.parse(out);
}

function multiWaitSnapshot(links = false) {
  const board = buildBoard({
    terminals: [
      { address: 't1', created_ms: 1000, state: 'live', cwd: '/w/shop', status: { app: 'codex', state: 'idle' }, labels: { 'tree.slug': 'pay-api', 'tree.title': '決済サービスの修正', 'link.pr': 'acme/shop#41' }, status_ms: NOW - 600_000 },
      { address: 't2', created_ms: 2000, state: 'live', cwd: '/w/shop', status: { app: 'claude', state: 'idle' }, labels: { 'tree.slug': 'return-rules', 'tree.title': '返品ルールの確認' }, status_ms: NOW - 300_000 },
    ],
    waits: [
      {
        wait_id: 'me/pay-api/question-11112222',
        owner: 'me',
        state: 'waiting',
        title: '自動再試行しますか？',
        waiting_for: { event: 'question.answered', ref: 'question:自動再試行しますか？', actor: 'human' },
        then: { target: 'session:pay-api', mode: 'propose', instruction: '実装する' },
        ext: { tool: 'hct', kind: 'question', options: ['再試行する', '手動にする'], destination: { terminal: 't1', created_ms: 1000 } },
        created_at: new Date(NOW - 600_000).toISOString(),
      },
      {
        wait_id: 'me/pay-api/review-33334444',
        owner: 'me',
        state: 'waiting',
        title: '仕様書レビュー',
        waiting_for: { event: 'review.approved', ref: 'review:仕様書レビュー', actor: 'human' },
        then: { target: 'session:pay-api', mode: 'propose', instruction: '反映する' },
        ext: { tool: 'hct', kind: 'review' },
        created_at: new Date(NOW - 500_000).toISOString(),
      },
      {
        wait_id: 'me/return-rules/review-55556666',
        owner: 'me',
        state: 'waiting',
        title: '返品期限の確認',
        waiting_for: { event: 'review.approved', ref: 'review:返品期限の確認', actor: 'human' },
        then: { target: 'session:return-rules', mode: 'propose', instruction: 'テストする' },
        ext: { tool: 'hct', kind: 'review' },
        created_at: new Date(NOW - 300_000).toISOString(),
      },
    ],
    now: NOW,
    me: 'me',
  });
  return buildSnapshot(board, { revision: 1, now: NOW, links }).snapshot;
}

test('isolated PTY: immediate typing has no spurious newlines and paste in confirm returns to edit', () => {
  const bin = findViewBin();
  assert.ok(bin);
  const res = runPty(bin, {
    steps: [
      { op: 'send_backend', msg: { type: 'snapshot', snapshot: multiWaitSnapshot() } },
      { op: 'wait', ms: 120 },
      {
        op: 'send_backend',
        msg: {
          type: 'prompt',
          prompt: {
            request_id: 'req-fast',
            mode: 'input',
            title: '文章で答える',
            confirm_title: '送る前の確認',
            submit_label: '送る',
            sending_label: '送信中…',
            waiting_hint: '',
            empty_label: '（文章なし）',
            locked_hint: '',
            armed_hint: '',
            about: [['宛先', 'pay-api（t1）']],
            about_confirm: [['宛先', 'pay-api（t1）']],
            warning: '',
            initial_text: '',
            whole_preview_prefix: null,
            fixed_body: null,
            required: true,
            max_chars: 200,
            count_chars: true,
          },
        },
      },
      { op: 'wait', ms: 40 },
      { op: 'send_key', bytes: 'a' },
      { op: 'wait', ms: 20 },
      { op: 'send_key', bytes: 'b' },
      { op: 'wait', ms: 20 },
      { op: 'send_key', bytes: 'c' },
      { op: 'wait', ms: 80 },
      { op: 'send_key', bytes: '\r' },
      { op: 'wait', ms: 150 },
      { op: 'send_key', bytes: '\x1b[200~def\x1b[201~' },
      { op: 'wait', ms: 150 },
      { op: 'send_key', bytes: '\x1b' },
      { op: 'wait', ms: 100 },
      { op: 'send_key', bytes: 'q' },
    ],
  });
  assert.equal(res.code, 0);
  const cancel = res.ipc.find(m => m.type === 'prompt_cancel');
  assert.ok(cancel);
  assert.equal(cancel.text, 'abcdef');
  assert.match(res.pty, /\x1b\[\?1049l/);
});

test('isolated PTY: rapid consecutive answers, multi-wait selection, and cursor jump guard', () => {
  const bin = findViewBin();
  assert.ok(bin);
  const snap1 = multiWaitSnapshot();
  const snap2 = structuredClone(snap1);
  snap2.revision = 2;
  snap2.tabs[0].sections[0].items.shift();

  const res = runPty(bin, {
    steps: [
      { op: 'send_backend', msg: { type: 'snapshot', snapshot: snap1 } },
      { op: 'wait', ms: 150 },
      { op: 'send_key', bytes: '1' },
      { op: 'wait', ms: 120 },
      { op: 'send_backend', msg: { type: 'result', result: { ok: true, title: '送った', lines: [], attach: null } } },
      { op: 'wait', ms: 120 },
      { op: 'send_key', bytes: '\t' },
      { op: 'wait', ms: 80 },
      { op: 'send_key', bytes: '\x1b[B\x1b[B\x1b[B\x1b[B' },
      { op: 'wait', ms: 80 },
      { op: 'send_key', bytes: '\r' },
      { op: 'wait', ms: 120 },
      { op: 'send_backend', msg: { type: 'result', result: { ok: true, title: '承認した', lines: [], attach: null } } },
      { op: 'wait', ms: 120 },
      { op: 'send_backend', msg: { type: 'snapshot', snapshot: snap2 } },
      { op: 'wait', ms: 30 },
      { op: 'send_key', bytes: 'a' },
      { op: 'wait', ms: 20 },
      { op: 'send_key', bytes: 'a' },
      { op: 'wait', ms: 20 },
      { op: 'send_key', bytes: 'o' },
      { op: 'wait', ms: 120 },
      { op: 'send_key', bytes: 'q' },
    ],
  });
  assert.equal(res.code, 0);
  const actions = res.ipc.filter(m => m.type === 'action');
  assert.equal(actions.length, 2);
  assert.match(actions[0].action_id, /^x:option:1:/);
  assert.match(actions[1].action_id, /^x:approve:/);
  assert.equal(res.ipc.filter(m => m.type === 'open').length, 0);
});

test('isolated PTY: close confirm ignores Enter and pasted y, disarms on warning change, and accepts single y', () => {
  const bin = findViewBin();
  assert.ok(bin);
  const res = runPty(bin, {
    steps: [
      { op: 'send_backend', msg: { type: 'snapshot', snapshot: multiWaitSnapshot() } },
      { op: 'wait', ms: 100 },
      {
        op: 'send_backend',
        msg: {
          type: 'prompt',
          prompt: {
            request_id: 'close-pty',
            mode: 'close_confirm',
            title: 'セッションを閉じる',
            confirm_title: '閉じる前の確認',
            submit_label: '閉じる',
            sending_label: '閉じている…',
            waiting_hint: '',
            empty_label: '',
            locked_hint: '少し待ってから y を 1回だけ押す',
            armed_hint: 'y を受け付けた',
            about: [['対象', 'pay-api（t1）']],
            about_confirm: [['対象', 'pay-api（t1）']],
            warning: '初期',
            initial_text: '',
            whole_preview_prefix: null,
            fixed_body: '残っているものはない',
            required: false,
            max_chars: 0,
            count_chars: false,
          },
        },
      },
      { op: 'wait', ms: 800 },
      { op: 'send_key', bytes: '\r' },
      { op: 'wait', ms: 100 },
      { op: 'send_key', bytes: '\x1b[200~y\x1b[201~' },
      { op: 'wait', ms: 800 },
      { op: 'send_key', bytes: 'y' },
      { op: 'wait', ms: 150 },
      { op: 'send_backend', msg: { type: 'prompt_warning', request_id: 'close-pty', warning: '作業中に変化' } },
      { op: 'wait', ms: 800 },
      { op: 'send_key', bytes: 'y' },
      { op: 'wait', ms: 900 },
      { op: 'send_key', bytes: '\x03' },
    ],
  });
  const submits = res.ipc.filter(m => m.type === 'prompt_submit');
  assert.equal(submits.length, 1);
  assert.equal(submits[0].request_id, 'close-pty');
});

test('isolated PTY: narrow 60x15 expands detail on Enter and OSC 8 respects links_enabled', () => {
  const bin = findViewBin();
  assert.ok(bin);
  const narrow = runPty(bin, {
    cols: 60,
    rows: 15,
    steps: [
      { op: 'send_backend', msg: { type: 'snapshot', snapshot: multiWaitSnapshot(false) } },
      { op: 'wait', ms: 120 },
      { op: 'send_key', bytes: '\r' },
      { op: 'wait', ms: 120 },
      { op: 'send_key', bytes: 'q' },
    ],
  });
  assert.equal(narrow.code, 0);
  const narrowPlain = stripVTControlCharacters(narrow.pty);
  assert.ok(narrowPlain.includes('再試行する'));
  assert.ok(narrowPlain.includes('o: Rex で表示'));
  assert.ok(!narrow.pty.includes('\x1b[6n'));
  assert.ok(!narrow.pty.includes('\x1b]8;;'));

  const desk100 = runPty(bin, {
    cols: 100,
    rows: 36,
    steps: [
      { op: 'send_backend', msg: { type: 'snapshot', snapshot: multiWaitSnapshot(false) } },
      { op: 'wait', ms: 150 },
      { op: 'send_key', bytes: 'q' },
    ],
  });
  assert.equal(desk100.code, 0);
  assert.ok(!desk100.pty.includes('\x1b[6n'));
  assert.ok(stripVTControlCharacters(desk100.pty).includes('Enter/Tab: 操作'));

  const linked = runPty(bin, {
    cols: 120,
    rows: 30,
    steps: [
      { op: 'send_backend', msg: { type: 'snapshot', snapshot: multiWaitSnapshot(true) } },
      { op: 'wait', ms: 150 },
      { op: 'send_key', bytes: '\x04' },
      { op: 'wait', ms: 150 },
      { op: 'send_key', bytes: '\x04' },
      { op: 'wait', ms: 150 },
      { op: 'send_key', bytes: 'q' },
    ],
  });
  assert.equal(linked.code, 0);
  const osc8Matches = linked.pty.match(/\x1b\]8;;https:\/\/github\.com\/acme\/shop\/pull\/41\x07/g) ?? [];
  assert.ok(osc8Matches.length >= 2);
  const firstOsc8 = linked.pty.indexOf('\x1b]8;;https://github.com/acme/shop/pull/41\x07');
  const secondOsc8 = linked.pty.indexOf('\x1b]8;;https://github.com/acme/shop/pull/41\x07', firstOsc8 + 1);
  assert.ok(!linked.pty.slice(firstOsc8, secondOsc8).includes('\x1b[?25h'));

  const multiUrlBoard = buildBoard({
    terminals: [{
      address: 't1',
      created_ms: 1000,
      state: 'live',
      cwd: '/w/shop',
      status: { app: 'codex', state: 'idle' },
      labels: {
        'tree.slug': 'lead',
        ...editLinks({}, { url: ['https://linear.app/acme/issue/OPS-7', 'https://github.com/acme/shop/pull/41'] }),
      },
      status_ms: NOW - 60_000,
    }],
    waits: [],
    now: NOW,
    me: 'me',
  });
  const multiUrlRes = runPty(bin, {
    cols: 110,
    rows: 30,
    steps: [
      { op: 'send_backend', msg: { type: 'snapshot', snapshot: buildSnapshot(multiUrlBoard, { revision: 1, now: NOW, links: true }).snapshot } },
      { op: 'wait', ms: 150 },
      { op: 'send_key', bytes: 'q' },
    ],
  });
  assert.equal(multiUrlRes.code, 0);
  for (const url of ['https://linear.app/acme/issue/OPS-7', 'https://github.com/acme/shop/pull/41']) {
    assert.ok(multiUrlRes.pty.includes(`\x1b]8;;${url}\x07${url}\x1b]8;;\x07`), url);
  }
});

test('isolated PTY: idle board and input modal emit zero bytes and bracketed paste submits to confirm', () => {
  const bin = findViewBin();
  assert.ok(bin);
  const statePath = path.join(os.tmpdir(), `hct-view-idle-${process.pid}-${Date.now()}.json`);
  const script = `
import fcntl, json, os, pty, select, struct, subprocess, sys, termios, time
cfg = json.loads(sys.stdin.read())
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 36, 100, 0, 0))
in_r, in_w = os.pipe()
out_r, out_w = os.pipe()
os.set_inheritable(in_r, True)
os.set_inheritable(out_w, True)
proc = subprocess.Popen(
    [cfg["bin"], "--ipc-in-fd", str(in_r), "--ipc-out-fd", str(out_w), "--state-out", cfg["state"]],
    stdin=slave, stdout=slave, stderr=slave, pass_fds=(in_r, out_w), close_fds=True,
)
os.close(slave); os.close(in_r); os.close(out_w)
def drain(dur):
    end = time.monotonic() + dur
    out = b""
    while time.monotonic() < end:
        r, _, _ = select.select([master], [], [], 0.02)
        if r:
            try:
                out += os.read(master, 65536)
            except OSError:
                break
    return out
os.write(in_w, (json.dumps({"type": "snapshot", "snapshot": cfg["snap"]}) + "\\n").encode())
drain(0.2)
idle_list = len(drain(0.45))
os.write(in_w, (json.dumps({"type": "prompt", "prompt": cfg["prompt"]}) + "\\n").encode())
drain(0.2)
idle_prompt = len(drain(0.45))
os.write(master, cfg["paste"].encode())
after_paste = drain(0.3).decode("utf-8", errors="replace")
state = json.loads(open(cfg["state"]).read())
os.close(in_w)
proc.wait(timeout=3)
os.close(master); os.close(out_r)
print(json.dumps({"idle_list": idle_list, "idle_prompt": idle_prompt, "modal": state["modal"], "after_paste": after_paste}))
`;
  try {
    const prompt = {
      request_id: 'paste-1',
      mode: 'input',
      title: '回答: 承認',
      confirm_title: '回答: 承認（送る前の確認）',
      submit_label: '送る',
      sending_label: '送信中…',
      waiting_hint: '',
      empty_label: '（文章なし）',
      locked_hint: '',
      armed_hint: '',
      about: [['宛先', 'gate（t1）  待機中']],
      about_confirm: null,
      warning: '',
      initial_text: '',
      whole_preview_prefix: null,
      fixed_body: null,
      required: false,
      max_chars: 4000,
      count_chars: true,
    };
    const out = JSON.parse(execFileSync(findPython(), ['-c', script], {
      input: JSON.stringify({
        bin,
        snap: multiWaitSnapshot(false),
        prompt,
        state: statePath,
        paste: '\x1b[200~月末締めで進めてください。$(touch pwned) `x`\x1b[201~\r',
      }),
      encoding: 'utf8',
    }));
    assert.equal(out.idle_list, 0);
    assert.equal(out.idle_prompt, 0);
    assert.equal(out.modal, 'confirm');
    assert.ok(stripVTControlCharacters(out.after_paste).includes('送る前の確認'));
  } finally {
    fs.rmSync(statePath, { force: true });
  }
});
