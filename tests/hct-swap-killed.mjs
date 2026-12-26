import { readAllSessions, rpc } from '../src/hc.mjs';
import { readRecord, writeRecord } from '../src/nodes.mjs';
import { swap } from '../src/seats.mjs';

const [step, slug, agent] = process.argv.slice(2);
if (step === 'close') {
  writeRecord({ ...readRecord(slug), phase: 'closing' });
  const { terminals } = await readAllSessions();
  await rpc('terminal.kill', { terminal: terminals.find(found => found.state === 'live' && found.labels['tree.slug'] === slug).address });
  process.kill(process.pid, 'SIGKILL');
}
await swap(slug, agent, {
  onStep: async name => {
    if (name === step) process.kill(process.pid, 'SIGKILL');
  },
});
