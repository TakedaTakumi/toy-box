// ノードビューでの編集。ソースの文字列を、範囲の置換だけで書き換える（DOM に依存しない）
import { MAX_SOURCE_LENGTH } from './analyze.js';

export const MAX_EDIT_TEXT = 2000;
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const NUMBER = /^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;
const RESERVED = new Set(['break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do', 'else', 'export', 'extends', 'finally', 'for', 'function', 'if', 'import', 'in', 'instanceof', 'new', 'return', 'super', 'switch', 'this', 'throw', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield', 'let', 'static', 'enum', 'await', 'null', 'true', 'false']);
const fail = (reason) => ({ ok: false, reason });
const replace = (start, end, text) => ({ ok: true, start, end, text });

const validRange = (source, range) => Array.isArray(range) && range.length === 2
  && Number.isInteger(range[0]) && Number.isInteger(range[1]) && range[0] >= 0 && range[0] <= range[1] && range[1] <= source.length;

// 文字列リテラルの文字列。元の引用符を保つ
function stringLiteral(value, quote) {
  const q = quote === "'" ? "'" : '"';
  let out = '';
  for (const ch of value) {
    if (ch === '\\') out += '\\\\';
    else if (ch === q) out += `\\${q}`;
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === ' ') out += '\\u2028';
    else if (ch === ' ') out += '\\u2029';
    else out += ch;
  }
  return q + out + q;
}

// 編集の内容から、置き換える範囲と、置き換える文字列を求める
function plan(source, edit) {
  if (!edit || typeof edit !== 'object') return fail('編集の内容が不正です');
  if (!validRange(source, edit.range)) return fail('編集する範囲が、ソースの外です');
  const [start, end] = edit.range;
  const value = edit.value;
  switch (edit.type) {
    case 'variable':
      if (typeof value !== 'string' || !IDENTIFIER.test(value) || RESERVED.has(value)) return fail('変数名として使えません');
      // 省略形のプロパティ（{ x }）は、キーを保って { x: y } に展開する
      if (edit.shorthandKey !== undefined) {
        if (typeof edit.shorthandKey !== 'string' || !IDENTIFIER.test(edit.shorthandKey)) return fail('省略形のキーが不正です');
        if (source.slice(start, end) !== edit.shorthandKey) return fail('省略形を書き換える位置が、不正です');
        if (value === edit.shorthandKey) return fail('変更がありません');
        return replace(start, end, `${edit.shorthandKey}: ${value}`);
      }
      return replace(start, end, value);
    case 'operator':
      if (typeof value !== 'string' || !Array.isArray(edit.options) || !edit.options.includes(value)) return fail('この演算子には差し替えられません');
      return replace(start, end, value);
    case 'declKind':
      if (value !== 'const' && value !== 'let') return fail('宣言の種類は、const か let です');
      if (source.slice(start, end) !== 'const' && source.slice(start, end) !== 'let') return fail('宣言の種類を書き換える位置が、不正です');
      return replace(start, end, value);
    case 'literal': {
      if (typeof value !== 'string' || value.length > MAX_EDIT_TEXT) return fail('値が不正です');
      if (edit.kind === 'number') {
        const t = value.trim();
        if (!NUMBER.test(t) || !Number.isFinite(Number(t))) return fail('数値は、0 以上の 10 進数で入力してください（例: 10、0.5、1e3）');
        return replace(start, end, t);
      }
      if (edit.kind === 'boolean') return value === 'true' || value === 'false' ? replace(start, end, value) : fail('真偽値は true か false です');
      if (edit.kind === 'string') return replace(start, end, stringLiteral(value, edit.quote));
      return fail('このリテラルは、編集できません');
    }
    case 'remove': {
      if (edit.mode !== undefined && !REMOVE_MODES.has(edit.mode)) return fail('未知の削除の種類です');
      // 本体の単文は、空のブロックにする。複数の宣言の一部は、範囲（カンマを含む）だけを消す
      if (edit.mode === 'body') return replace(start, end, '{}');
      if (edit.mode === 'part') return replace(start, end, '');
      // 文だけの行は、行ごと消す。ほかの文と同じ行なら、その文と後ろの空白だけを消す
      const lineStart = source.lastIndexOf('\n', start - 1) + 1;
      let k = end;
      while (source[k] === ' ' || source[k] === '\t') k++;
      const alone = source.slice(lineStart, start).trim() === '' && (k >= source.length || source[k] === '\n' || source[k] === '\r');
      if (!alone) return replace(start, k, '');
      const nl = source[k] === '\r' && source[k + 1] === '\n' ? 2 : source[k] === '\n' ? 1 : 0;
      return replace(lineStart, k + nl, '');
    }
    default:
      return fail('未知の編集の種類です');
  }
}

const REMOVE_MODES = new Set(['statement', 'body', 'part']);

const errorCount = (parse, text) => {
  try {
    const ast = parse(text);
    return ast && Array.isArray(ast.errors) ? ast.errors.length : 0;
  } catch {
    return Infinity;
  }
};

// source: 今のソース、analyzed: 図を作ったときのソース（食い違うなら、範囲がずれているので、書き換えない）
// 戻り値: { ok: true, source, start, end, text } | { ok: false, reason }
export function applyEdit(source, analyzed, edit, parse) {
  if (typeof source !== 'string' || typeof analyzed !== 'string' || typeof parse !== 'function') return fail('編集の前提が不正です');
  if (source !== analyzed) return fail('ソースを編集したため、「解析」で更新してから、編集してください');
  const p = plan(source, edit);
  if (!p.ok) return p;
  const next = source.slice(0, p.start) + p.text + source.slice(p.end);
  if (next.length > MAX_SOURCE_LENGTH) return fail('ソースが長すぎます');
  if (next === source) return fail('変更がありません');
  if (errorCount(parse, next) > errorCount(parse, source)) return fail('この変更では、ソースが解析できなくなるため、書き換えませんでした');
  return { ok: true, source: next, start: p.start, end: p.end, text: p.text };
}
