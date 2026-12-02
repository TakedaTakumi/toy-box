// 解析結果を画面に出すときの、DOM に依存しない処理

// 外部の呼び出しを隠すときは、残った呼び出しを持たない (top-level) も隠す
export function visibleGraph(result, showExternal) {
  if (!result || !Array.isArray(result.nodes) || !Array.isArray(result.edges)) {
    return { nodes: [], edges: [], warnings: [] };
  }
  if (showExternal) return result;
  const nodes = result.nodes.filter((n) => n.kind !== 'external');
  const ids = new Set(nodes.map((n) => n.id));
  const edges = result.edges.filter((e) => ids.has(e.from) && ids.has(e.to));
  const used = new Set(edges.flatMap((e) => [e.from, e.to]));
  return { ...result, nodes: nodes.filter((n) => n.kind !== 'module' || used.has(n.id)), edges };
}

export const initialJump = Object.freeze({ id: null, index: -1 });

// 同じ矢印を続けてクリックすると、次の呼び出し行へ進む。lines が空なら line は null
export function nextEdgeLine(state, edgeId, lines) {
  if (!Array.isArray(lines) || lines.length === 0) return { state: initialJump, line: null };
  const index = state && state.id === edgeId ? (state.index + 1) % lines.length : 0;
  return { state: { id: edgeId, index }, line: lines[index] };
}
