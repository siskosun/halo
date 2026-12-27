import { values, type State } from "../../packages/domain/model.ts";

// Compute the longest path, not a boolean tied to the depth of the first
// caller. Infinity propagates broken references just like excessive depth.
export function brokenClaims(s: State) {
  const roots = values(s.claims).filter((x) => x.state === "active");
  const reachable = new Set(roots.map((x) => x.id));
  type Node = { remaining: number; depth: number; children: Node[] };
  const nodes = new Map<string, Node>();
  function node(id: string) {
    let n = nodes.get(id);
    if (!n) {
      n = { remaining: 0, depth: 0, children: [] };
      nodes.set(id, n);
    }
    return n;
  }

  const ready: Node[] = [];
  // Set iteration also visits newly discovered (including inactive) parents.
  for (const id of reachable) {
    const claim = s.claims[id];
    const n = node(id);
    if (!claim || claim.refs.some((r: string) => !s.evidence[r]))
      n.depth = Infinity;
    if (claim)
      for (const parent of claim.parents) {
        reachable.add(parent);
        node(parent).children.push(n);
        n.remaining++;
      }
    if (!n.remaining) ready.push(n);
  }
  for (const parent of ready)
    for (const child of parent.children) {
      child.depth = Math.max(child.depth, parent.depth + 1);
      if (--child.remaining === 0) ready.push(child);
    }

  // Unresolved edges are in or downstream of a cycle. Keep notice order.
  return roots.filter(({ id }) => {
    const n = node(id);
    return n.remaining > 0 || n.depth > 128;
  });
}
