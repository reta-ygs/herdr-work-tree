import fs from 'node:fs';

const plainText = spans => spans.map(({ text }) => text).join('').replaceAll(/\u001b\]8;[^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '');

export function describeCursor(spec, state) {
  const isDetail = Object.hasOwn(spec.elements, 'rows');
  const key = isDetail ? state.cursor : state.cursors?.[state.tab];
  const list = spec.elements[isDetail ? 'rows' : `list-${state.tab}`];
  if (!key || !list?.props.sections.some(({ entries }) => entries.some(({ value }) => value === key))) return null;
  const rows = list.props.sections.flatMap(({ title, entries }) => [
    ...(title ? [plainText(title)] : []),
    ...entries.flatMap(({ value, lines }) => lines.map((line, index) => `${value === key && index === 0 ? '❯' : ' '} ${plainText(line)}`)),
  ]);
  return { tab: state.tab, key, text: rows.join('\n') };
}

function descendsFrom(pid, root) {
  for (let current = pid; current > 1;) {
    if (current === root) return true;
    const stat = fs.readFileSync(`/proc/${current}/stat`, 'utf8');
    current = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
  }
  return false;
}

function* candidates(root) {
  if (!fs.existsSync('/proc/thread-self/children')) {
    yield* fs.readdirSync('/proc').filter(name => /^\d+$/.test(name)).map(Number);
    return;
  }
  const pending = new Set([root]);
  for (const pid of pending) {
    yield pid;
    try {
      const children = fs.readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8');
      for (const child of children.split(' ').filter(Boolean)) pending.add(Number(child));
    } catch {
      continue;
    }
  }
}

function readView(root, choose) {
  for (const pid of candidates(root)) {
    try {
      const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
      if (!argv.includes('--state-out') || !descendsFrom(pid, root)) continue;
      if (argv.some(word => word.includes('hct-view'))) {
        const state = JSON.parse(fs.readFileSync(argv[argv.indexOf('--state-out') + 1], 'utf8'));
        return choose(null, state, pid);
      }
      if (!argv.some(word => word.includes('rex-json-render'))) continue;
      const [spec, state] = ['--watch', '--state-out'].map(option => JSON.parse(fs.readFileSync(argv[argv.indexOf(option) + 1], 'utf8')));
      return choose(spec, state, pid);
    } catch {
      continue;
    }
  }
  return null;
}

export const readCursor = root => readView(root, (spec, state, renderer) => {
  if (!spec) {
    if (!state?.key) return null;
    return { tab: state.tab, key: state.key, focus: state.focus, modal: state.modal, revision: state.revision, text: state.text ?? '', renderer, isRatatui: true };
  }
  const cursor = describeCursor(spec, state);
  return cursor && { ...cursor, renderer, isRatatui: false };
});
export const readTab = root => readView(root, (spec, { tab }) => tab);

export async function moveCursor(pattern, { look, down, until }) {
  let current = await until(look);
  for (let step = 0; step < 60; step += 1) {
    const { key, text } = current;
    if (pattern.test(text)) return true;
    await down();
    current = await until(async () => {
      const next = await look();
      return next && next.key !== key && next;
    });
  }
  return false;
}
