import type { PreviewEditableNode } from "./preview-protocol";

// Page offsets and open/closed state are view state, never source addresses.
export function layerWindow(
  nodes: readonly PreviewEditableNode[],
  overrides: ReadonlyMap<string, boolean>,
  selected?: string,
  focus?: string,
): PreviewEditableNode[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const parents = new Set(nodes.map((n) => n.parentId));
  const ancestors = new Set<string>();
  const keep = new Set<string>();
  const open = new Set<string>();
  const depth = new Map<string, number>();
  const eligible: PreviewEditableNode[] = [];
  for (const id of [selected, focus]) {
    let current = id && byId.get(id);
    while (current && !keep.has(current.id)) {
      keep.add(current.id);
      current = current.parentId ? byId.get(current.parentId) : undefined;
      if (current) ancestors.add(current.id);
    }
  }
  for (const n of nodes) {
    if (n.parentId && !open.has(n.parentId)) continue;
    const level = n.parentId ? (depth.get(n.parentId) ?? 0) + 1 : 0;
    depth.set(n.id, level);
    if (
      parents.has(n.id) &&
      (ancestors.has(n.id) || (overrides.get(n.id) ?? level === 0))
    )
      open.add(n.id);
    eligible.push(n);
  }
  const focusAt = focus ? eligible.findIndex((n) => n.id === focus) : -1;
  const visible = new Set<string>();
  function include(n: PreviewEditableNode) {
    const missing: string[] = [];
    let current: PreviewEditableNode | undefined = n;
    while (current && !visible.has(current.id)) {
      missing.push(current.id);
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
    if (missing.length + visible.size > 500) return false;
    for (const id of missing) visible.add(id);
    return true;
  }
  const target = selected ? byId.get(selected) : undefined;
  if (target && !include(target)) {
    let current: PreviewEditableNode | undefined = target;
    while (current && visible.size < 500) {
      visible.add(current.id);
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
  }
  const start = Math.max(0, focusAt);
  for (let i = start; i < eligible.length && visible.size < 500; i++)
    include(eligible[i]!);
  for (let i = start - 1; i >= 0 && visible.size < 500; i--)
    include(eligible[i]!);
  const last = new Map<string | null, number>();
  const gaps = new Map<string | null, { more: number; next: string }>();
  const result: PreviewEditableNode[] = [];
  // Advance past the current page before wrapping to earlier siblings.
  const forward = new Set<string | null>();
  for (const [index, n] of eligible.entries()) {
    if (!visible.has(n.id)) {
      if (!n.parentId || visible.has(n.parentId)) {
        const gap = gaps.get(n.parentId);
        if (gap) {
          gap.more++;
          if (index >= start && !forward.has(n.parentId)) gap.next = n.id;
        } else gaps.set(n.parentId, { more: 1, next: n.id });
        if (index >= start) forward.add(n.parentId);
      }
      continue;
    }
    const omitted =
      n.parentId && !visible.has(n.parentId) ? depth.get(n.id) : undefined;
    const trail: string[] = [];
    if (omitted) {
      let parent = n.parentId ? byId.get(n.parentId) : undefined;
      while (parent && trail.length < 1024) {
        trail.push(parent.label);
        parent = parent.parentId ? byId.get(parent.parentId) : undefined;
      }
      trail.reverse();
    }
    last.set(n.parentId, result.length);
    result.push({
      ...n,
      parentId: omitted ? null : n.parentId,
      branch: {
        children: parents.has(n.id),
        open: open.has(n.id),
        ...(omitted ? { omitted, trail } : {}),
      },
    });
  }
  for (const [parent, gap] of gaps) {
    const at =
      last.get(parent) ??
      (parent ? result.findIndex((n) => n.id === parent) : -1);
    if (at < 0) continue;
    const row = result[at]!;
    result[at] = { ...row, branch: { ...row.branch!, ...gap } };
  }
  return result;
}
