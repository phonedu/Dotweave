// Pure helpers over the flat layer list (parent id + sibling order). Shared by
// the layer panel and the timeline matrix so neither imports the other.

/** Depth of `layer` in the group tree (0 = top level). */
export function groupDepth(layers, layer) {
  let depth = 0;
  let current = layer;
  const seen = new Set();
  while (current && current.group && depth < 8) {
    if (seen.has(current.id)) break;
    seen.add(current.id);
    const parent = layers.find((l) => l.id === current.group);
    if (!parent) break;
    depth += 1;
    current = parent;
  }
  return depth;
}

/** True when `id` sits somewhere below `ancestor` in the group tree. */
export function isDescendant(layers, id, ancestor) {
  let current = layers.find((l) => l.id === id);
  const seen = new Set();
  while (current && current.group) {
    if (current.group === ancestor) return true;
    if (seen.has(current.group)) return false;
    seen.add(current.group);
    current = layers.find((l) => l.id === current.group);
  }
  return false;
}

/** Longest group chain below `id` (0 when it has no child groups). */
export function nestingBelow(layers, id) {
  let max = 0;
  for (const layer of layers) {
    if (layer.group === id) max = Math.max(max, 1 + nestingBelow(layers, layer.id));
  }
  return max;
}
