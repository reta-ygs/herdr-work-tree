import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { claudeFolder, processStart } from '../src/agents.mjs';
import { readAllSessions, rpc } from '../src/hc.mjs';
import { endingsFile } from '../src/nodes.mjs';
import { foregroundPids } from '../src/resume.mjs';
import { gh, keys, moveTo, press, shows, work } from './hct-live-support.mjs';

assert.ok(process.env.HC_SOCKET?.startsWith(`${work}/`), '隔離した hc だけで試す');

export const CLOSE = '閉じる（残っているもの';
export const CONFIRM = /セッションを閉じる（閉じる前の確認）/;
export const endings = () => (fs.existsSync(endingsFile()) ? fs.readFileSync(endingsFile(), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []);
export const find = async address => (await readAllSessions()).terminals.find(terminal => terminal.address === address);
export const isRunning = async address => (await find(address))?.state === 'live';

const hook = path.join(work, 'inspecting.sh');
const realGit = execFileSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
fs.writeFileSync(path.join(gh, 'git'), `#!/usr/bin/env bash
case " $* " in
  *" stash list "*) if mv "${hook}" "${hook}.taken" 2>/dev/null; then HC_SOCKET="${process.env.HC_SOCKET}" bash "${hook}.taken" >"${hook}.log" 2>&1; fi ;;
esac
exec "${realGit}" "$@"
`, { mode: 0o755 });
export const duringInspection = script => {
  fs.rmSync(`${hook}.taken`, { force: true });
  fs.writeFileSync(hook, script);
};
export const wasInspected = () => fs.existsSync(`${hook}.taken`);

export async function converse(name, session) {
  const { pid } = await rpc('terminal.get', { terminal: name });
  const folders = ['sessions', 'projects/p'].map(folder => path.join(claudeFolder(), folder));
  for (const folder of folders) fs.mkdirSync(folder, { recursive: true });
  for (const found of foregroundPids(pid)) fs.writeFileSync(path.join(folders[0], `${found}.json`), JSON.stringify({ sessionId: session, procStart: processStart(found) }));
  fs.writeFileSync(path.join(folders[1], `${session}.jsonl`), '{"type":"user"}\n');
}

export async function choose(name, label, after) {
  await moveTo(name, new RegExp(`❯ .*${label}`));
  return press(name, 'enter', after);
}
export const confirm = async (name, pattern) => {
  await new Promise(resolve => setTimeout(resolve, 900));
  await keys(name, 'y');
  const shown = await shows(name, /Enter: 一覧へ戻る/, 60_000);
  assert.match(shown, pattern);
  return shown;
};
export const back = name => press(name, 'enter', /Enter: (詳細と開き方|操作を選ぶ)/);
