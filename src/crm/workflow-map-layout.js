// Workflow Maps (D-A3-023): a bounded, read-only, one-hop diagram from an
// already permission-filtered map. Deterministic layout, never an editor.
export const MAP_NEIGHBOR_LIMIT = 12;
export const MAP_FOCUS_LIMIT = 150;

const validId = id => Number.isSafeInteger(id) && id > 0;

export function namedWorkflowTargets(type, config, currentId, removal = { mode: 'one' }) {
  const requested = Number(config?.workflow_id);
  if (type === 'add_to_workflow') return validId(requested) && requested !== currentId ? [requested] : [];
  if (type !== 'remove_from_workflow') return [];
  if (removal.mode === 'several') return (removal.ids || []).filter(validId);
  if (removal.mode !== 'one') return []; // A dynamic broad rule is not a named edge.
  const target = requested || currentId;
  return validId(target) ? [target] : [];
}

const WIDTH = 832;
const BOX_W = 225;
const BOX_H = 56;
const ROW = 69;
const START = 54;
const X = [18, (WIDTH - BOX_W) / 2, WIDTH - BOX_W - 18];
const short = (s, limit = 18) => {
  const chars = Array.from(String(s ?? ''));
  return chars.length > limit ? chars.slice(0, limit - 1).join('') + '…' : chars.join('');
};
const cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0;

export function layoutWorkflowMap(map = {}, requestedFocus) {
  const nodes = map.nodes || [];
  const visible = new Map(nodes.map(n => [n.id, n]));
  const linked = new Map((map.linked || []).filter(n => !visible.has(n.id)).map(n => [n.id, n]));
  const id = typeof requestedFocus === 'string' && /^\d{1,16}$/.test(requestedFocus) ? Number(requestedFocus) : null;
  const selected = visible.get(id) || nodes.find(n => n.in + n.out > 0) || nodes[0];
  const empty = { focus: null, options: [], incoming: [], outgoing: [], width: WIDTH, height: 0, boxWidth: BOX_W, boxHeight: BOX_H };
  if (!selected) return empty;

  let options = nodes.slice(0, MAP_FOCUS_LIMIT);
  if (!options.some(n => n.id === selected.id)) options = [...options.slice(0, -1), selected];
  options = options.map(({ id, name, folder }) => ({ id, name, folder }));

  const ins = new Map(), outs = new Map();
  const remember = (side, key, record, e) => {
    const old = side.get(key) || { ...record, adds: 0, removes: 0, disabled: 0 };
    if (e.kind === 'add') old.adds++;
    else old.removes++;
    if (e.disabled) old.disabled++;
    side.set(key, old);
  };
  const endpoint = (key) => {
    const n = visible.get(key) || linked.get(key);
    return n && { name: n.name, linked: !visible.has(key) };
  };
  for (const e of map.edges || []) {
    if (e.kind !== 'add' && e.kind !== 'remove') continue;
    if (e.from === selected.id) {
      if (e.to_missing) remember(outs, 'unavailable', { name: 'Unavailable workflow', unavailable: true }, e);
      else if (e.to === selected.id) remember(outs, 'self', { name: 'This workflow (self-link)', self: true }, e);
      else {
        const to = endpoint(e.to);
        if (to) remember(outs, e.to, to, e);
      }
    } else if (e.to === selected.id && !e.to_missing) {
      const from = endpoint(e.from);
      if (from) remember(ins, e.from, from, e);
    }
  }

  const arrange = (side) => [...side.values()].sort((a, b) =>
    Number(!!a.unavailable) - Number(!!b.unavailable) || cmp(a.name, b.name)).slice(0, MAP_NEIGHBOR_LIMIT);
  const inRows = arrange(ins), outRows = arrange(outs);
  const rows = Math.max(1, inRows.length, outRows.length);
  const height = START + (rows - 1) * ROW + BOX_H + 22;
  const centerY = START + (rows - 1) * ROW / 2;
  const position = (items, column) => items.map((n, i) => {
    const isLeft = column === 0;
    const x = X[column];
    const y = START + ((rows - items.length) * ROW / 2) + i * ROW;
    const center = y + BOX_H / 2;
    // Draw arrows gutter-to-gutter, with ordered ports on the focal card.
    const port = centerY + 9 + (i + 1) * (BOX_H - 18) / (items.length + 1);
    const [a, ay, b, by] = isLeft ? [x + BOX_W, center, X[1] - 5, port] : [X[1] + BOX_W, port, x - 5, center];
    const mid = (a + b) / 2;
    const parts = [];
    if (n.adds) parts.push(`${n.adds} add`);
    if (n.removes) parts.push(`${n.removes} remove`);
    if (n.disabled) parts.push(`${n.disabled} off`);
    return {
      ...n, x, y, label: short(n.name), detail: parts.join(' · '),
      allOff: n.disabled === n.adds + n.removes,
      path: `M${a} ${ay} C${mid} ${ay}, ${mid} ${by}, ${b} ${by}`,
    };
  });
  const { name, folder, status } = selected;
  return {
    ...empty, height, options,
    focus: { id: selected.id, name, folder, status, label: short(name), detail: short([folder, status].filter(Boolean).join(' · '), 23), x: X[1], y: centerY },
    incoming: position(inRows, 0), outgoing: position(outRows, 2),
    omittedOptions: nodes.length - options.length,
    omittedIncoming: ins.size - inRows.length,
    omittedOutgoing: outs.size - outRows.length,
  };
}
