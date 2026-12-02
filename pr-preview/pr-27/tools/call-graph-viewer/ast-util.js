// 解析（analyze.js）と制御フロー（flow.js）で共有する、AST の走査と呼び出し式の表示用の処理

export const MAX_CALLEE_TEXT = 60;
const MAX_CALLEE_KEY = 2000;

export const SKIP_KEYS = new Set(['loc', 'extra', 'leadingComments', 'trailingComments', 'innerComments', 'comments', 'tokens', 'errors']);

export function* childNodes(node) {
  for (const k of Object.keys(node)) {
    if (SKIP_KEYS.has(k)) continue;
    const v = node[k];
    if (Array.isArray(v)) {
      for (const x of v) if (x && typeof x.type === 'string') yield x;
    } else if (v && typeof v.type === 'string') {
      yield v;
    }
  }
}

// key は外部ノードの集約用（表示名と違い、切り詰めを最小限にする）、display は表示用
export function calleeText(source, call) {
  const c = call.callee;
  if (!c || typeof c.start !== 'number' || typeof c.end !== 'number') return { key: '(不明)', display: '(不明)' };
  const text = source.slice(c.start, Math.min(c.end, c.start + MAX_CALLEE_KEY)).replace(/\s+/g, ' ').trim();
  const label = call.type === 'NewExpression' ? 'new ' + text : text;
  return { key: label, display: label.length > MAX_CALLEE_TEXT ? label.slice(0, MAX_CALLEE_TEXT) + '…' : label };
}
