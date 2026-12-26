import { hyperlink, plain, seal } from '../src/hyperlinks.mjs';
import { dependencyRows, itemRows, treeRows } from '../src/layout.mjs';
import { indexTargets } from '../src/sections.mjs';

export function layoutRows(board, { cols, now, links = false }) {
  const options = { cols, now, mark: links ? hyperlink : plain };
  return [
    ...itemRows(board.items, options), ...dependencyRows(board, options), { value: 'x:tree', label: '── ツリー ──' }, ...treeRows(board.roots, options),
  ].map(({ value, label }) => ({ value, label: seal(label) }));
}

export const targetOf = (board, item) => [...indexTargets(board).values()].find(({ items }) => items?.includes(item));
export const visible = ({ elements, root }) => {
  const texts = id => {
    const { type, props, children } = elements[id];
    const own = type === 'EntryList' ? props.sections.flatMap(({ title, entries }) => [...(title ? [title] : []), ...entries.flatMap(({ lines }) => lines)]).map(spans => spans.map(({ text }) => text).join(''))
      : type === 'KeyValue' ? [`${props.label}: ${props.value}`] : type === 'Text' ? [props.text] : [];
    return [...own, ...children.flatMap(texts)];
  };
  return texts(root).join('\n');
};
