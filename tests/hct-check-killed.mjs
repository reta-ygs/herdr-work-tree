import fs from 'node:fs';
import { check } from '../src/check.mjs';
import { readRecord } from '../src/nodes.mjs';
import { revive } from '../src/revive.mjs';

const [step, slug] = process.argv.slice(2);
const die = () => process.kill(process.pid, 'SIGKILL');
if (step === 'unrecorded') {
  const { launch: known } = readRecord(slug);
  const { renameSync } = fs;
  fs.renameSync = (from, to) => {
    const next = to.endsWith('/node.json') ? JSON.parse(fs.readFileSync(from, 'utf8')) : null;
    if (next?.slug === slug && next.launch !== known && next.terminal) die();
    renameSync(from, to);
  };
}
await check({
  restore: async (...args) => {
    const before = readRecord(slug).launch;
    const timer = step === 'launched' && setInterval(() => {
      const { launch, terminal } = readRecord(slug);
      if (launch !== before && terminal) die();
    }, 5);
    const result = await revive(...args);
    clearInterval(timer);
    if (step === 'restored') die();
    return result;
  },
});
