import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { before, test } from 'node:test';
import { rpc } from '../src/hc.mjs';
import { hctWith, register, start, succeed, until, work } from './hct-live-support.mjs';

const agent = path.join(work, 'role', 'claude');
const nested = path.join(work, 'role', 'codex');
const wrapper = path.join(work, 'role', 'run.sh');
const hook = path.join(work, 'role', 'hook.sh');
const { hooks } = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../claude-plugin/hooks/hooks.json'), 'utf8'));

before(async () => {
  fs.mkdirSync(path.dirname(agent));
  fs.writeFileSync(agent, `printf '\\033]7501;state=idle:app=claude\\033\\\\'
while read -r out how input; do
  if [ "$how" = nested ]; then "$HCT_TEST_SETSID" -w bash "${nested}" "$out" </dev/null
  elif [ "$how" = inside ]; then bash "${wrapper}" "$out" </dev/null
  elif [ "$how" = quit ]; then exec bash
  elif [ "$how" = hook ]; then printf '%s' "$input" | PATH="\${HCT_TEST_BIN%/*}:$PATH" bash "${hook}" >"$out" 2>"$out.err"; echo "$?" >"$out.code"
  else "$HCT_TEST_BIN" role </dev/null >"$out" 2>"$out.err"; echo "$?" >"$out.code"; fi
done
`);
  fs.writeFileSync(nested, '"$HCT_TEST_BIN" role >"$1" 2>"$1.err"\necho "$?" >"$1.code"\n');
  fs.writeFileSync(wrapper, `bash "${nested}" "$1"\n`);
  fs.writeFileSync(hook, `${hooks.SessionStart[0].hooks[0].command}\n`);
  await succeed('adopt', 'coord', '--as', 'coord');
});

const session = async (name, ...adoption) => {
  await start(name, ['bash', agent], { env: { ...process.env } });
  await until(async () => (await rpc('terminal.get', { terminal: name })).status?.state === 'idle', name);
  if (adoption.length > 0) await succeed('adopt', name, ...adoption);
};
let runs = 0;
const askedIn = async (name, how = '') => {
  const out = path.join(work, 'role', `out${runs += 1}`);
  await rpc('terminal.send', { terminal: name, text: `${out} ${how}`, force: true });
  await until(() => fs.existsSync(`${out}.code`) && fs.readFileSync(`${out}.code`, 'utf8').trim(), `${name} の hct role`);
  assert.deepEqual([fs.readFileSync(`${out}.code`, 'utf8'), fs.readFileSync(`${out}.err`, 'utf8')], ['0\n', '']);
  return fs.readFileSync(out, 'utf8');
};

test('each session learns its own role from inside its terminal', async () => {
  await rpc('terminal.kill', { terminal: 'coord' });
  await rpc('terminal.wait', { terminal: 'coord' });
  await rpc('terminal.rm', { terminal: 'coord' });
  await session('coord', '--as', 'coord');
  await session('pay-api', '--as', 'pay-api', '--parent', 'coord', '--url', 'https://linear.app/acme/issue/PAY-12');
  await session('stranger');
  const id = (await register('review', '仕様\n- 承認済み', '--slug', 'pay-api', '--then', 'x')).split('/').at(-1);
  const { address } = await rpc('terminal.get', { terminal: 'coord' });

  const coordinator = await askedIn('coord');
  assert.match(coordinator, /コーディネーター coord（t\d+）/);
  assert.match(coordinator, /- pay-api（t\d+）確認待ち/);
  assert.match(coordinator, new RegExp(`\\[${id}\\] "pay-api" 確認 "仕様 - 承認済み"`));
  const lead = await askedIn('pay-api');
  assert.match(lead, new RegExp(`リード pay-api（t\\d+）[^]*URL https://linear\\.app/acme/issue/PAY-12[^]*親: coord（${address}）`));
  assert.match(lead, new RegExp(id));
  const event = { hook_event_name: 'SessionStart', source: 'compact' };
  const hooked = input => askedIn('coord', `hook ${JSON.stringify(input)}`);
  assert.match(await hooked(event), /コーディネーター coord（t\d+）/);
  assert.equal(await hooked({ ...event, agent_id: 'a1', agent_type: 'general-purpose' }), '');
  assert.equal(await askedIn('stranger'), '');
  assert.match(await askedIn('coord', 'hook {"agent_id":'), /^hct role: フックの入力を確認できない/);
  assert.equal(await askedIn('coord', 'nested'), '');
  assert.equal(await askedIn('coord', 'inside'), '');
  assert.equal((await hctWith({ HC_TERMINAL_ID: address }, 'role')).stdout, '');
  assert.match(lead, /hc send t\d+ /);
  await rpc('terminal.send', { terminal: 'coord', text: 'x quit', force: true });
  await until(async () => !/hc send/.test(await askedIn('pay-api')), 'シェルに戻った親を案内しない');
});

test('a missing, dead or silent service neither fails nor blocks the agent', async () => {
  const timed = async (env, ...options) => {
    const began = Date.now();
    const result = await hctWith(env, 'role', ...options);
    assert.deepEqual([result.code, result.stderr], [0, '']);
    assert.ok(Date.now() - began < 5_000, `${Date.now() - began} ms`);
    return result.stdout;
  };
  assert.equal(await timed({}), '');
  const missing = path.join(work, 'missing.sock');
  assert.match(await timed({ HC_TERMINAL_ID: 't1', HC_SOCKET: missing }), /^hct role: hc の応答がなく.*\n$/);
  assert.match(await timed({ HC_TERMINAL_ID: 't1', HC_SOCKET: missing }, '--hook'), /^hct role: .*hct role を実行する/);
  assert.ok(!fs.existsSync(missing));
  const silent = path.join(work, 'silent.sock');
  const sockets = [];
  const servers = [net.createServer(socket => sockets.push(socket)).listen(silent), net.createServer(socket => sockets.push(socket)).listen(0, '127.0.0.1')];
  try {
    assert.match(await timed({ HC_TERMINAL_ID: 't1', HC_SOCKET: silent }), /^hct role: hc の応答がなく/);
    const endpoint = `http://127.0.0.1:${servers[1].address().port}`;
    await start('cut-off', ['bash', agent], { env: { ...process.env, AGENT_WAIT_GRAPH_SURREAL_ENDPOINT: endpoint } });
    await until(async () => (await rpc('terminal.get', { terminal: 'cut-off' })).status, 'cut-off');
    await succeed('adopt', 'cut-off', '--as', 'cut-off');
    const began = Date.now();
    assert.match(await askedIn('cut-off'), /リード cut-off[^]*待ち: 確認できない/);
    assert.ok(Date.now() - began < 6_000);
  } finally {
    sockets.forEach(socket => socket.destroy());
    servers.forEach(server => server.close());
  }
});
