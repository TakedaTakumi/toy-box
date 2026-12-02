// 画面の行（テキスト欄の \n 区切り）で、行数と各行の位置を求める。\r\n は 1 つの改行として数える
const LINE_BREAK = /\r?\n/g;

export function countLines(text) {
  if (typeof text !== 'string') return 1;
  return (text.match(LINE_BREAK) || []).length + 1;
}

// line は 1 始まり。範囲外・不正な値は null
export function lineRange(text, line) {
  if (typeof text !== 'string' || !Number.isInteger(line) || line < 1) return null;
  const re = new RegExp(LINE_BREAK.source, 'g');
  let start = 0;
  let current = 1;
  while (current < line) {
    const m = re.exec(text);
    if (!m) return null;
    start = m.index + m[0].length;
    current++;
  }
  re.lastIndex = start;
  const next = re.exec(text);
  return { start, end: next ? next.index : text.length };
}
