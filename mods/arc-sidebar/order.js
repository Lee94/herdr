// Drag-to-reorder in the sidebar: the list moves and the saved order of the
// machines. Doesn't import herdr, so node can test it (test/order.mjs).

// Moves one item of a list to where another is: after it when moving down,
// before it when moving up. Answers whether anything moved.
export function moveTo(list, from, to) {
  if (from < 0 || to < 0 || from >= list.length || to >= list.length || from === to) return false;
  const [item] = list.splice(from, 1);
  list.splice(to, 0, item);
  return true;
}

// `names` sorted by a saved order of keys (`keyOf(name)`). Names the order
// doesn't have keep their own order, after those it has.
export function orderBy(names, order, keyOf = (name) => name) {
  const saved = Array.isArray(order) ? order.map(String) : [];
  const rank = (name) => {
    const at = saved.indexOf(String(keyOf(name)));
    return at < 0 ? saved.length : at;
  };
  return names.map((name, i) => ({ name, i })).sort((a, b) => rank(a.name) - rank(b.name) || a.i - b.i).map((x) => x.name);
}
