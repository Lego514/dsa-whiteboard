import { CELL, MAX_CELLS, sizeOf, type BoardDoc, type BoardElement, type Placed, type Point, type Rect, type Sizes } from './model';
import { parseGraph, parseIntervals, parseTree, readValue, type ParseError } from './structures';
import { idMaker, placeGroup } from './templates';

// 貼上整段範例：把 LeetCode 的 Input（例如 nums = [2,7,11,15], target = 9）一次畫成好幾個元件。
// 每個參數依名稱和值判斷畫成什麼：陣列、字串拆成字元、樹、鏈結串列、圖、區間、二維陣列、字典，數字和布林是變數。

export interface ExampleArg {
  name: string;
  /** 原本的文字，例如 [2,7,11,15] */
  raw: string;
}

/** 名稱和值之間、參數之間的分隔：最外層的逗號或換行，後面接著「名稱 =」 */
export function splitExample(text: string): ExampleArg[] {
  // 去掉 Input:，以及 Output:、Explanation: 之後的東西（整段從題目複製時會帶到）
  const body = text
    .replace(/^\s*(Input|輸入)\s*[:：]/i, '')
    .split(/\n\s*(Output|Explanation|輸出|解釋)\s*[:：]/i)[0]
    .trim();
  const pieces: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if ('[{('.includes(ch)) depth += 1;
    else if (']})'.includes(ch)) depth -= 1;
    else if ((ch === ',' || ch === '\n') && depth === 0 && /^\s*[A-Za-z_]\w*\s*=/.test(body.slice(i + 1))) {
      pieces.push(body.slice(start, i));
      start = i + 1;
    }
  }
  pieces.push(body.slice(start));
  return pieces
    .map((piece) => {
      const match = /^\s*([A-Za-z_]\w*)\s*=\s*([\s\S]*?)\s*$/.exec(piece);
      return match ? { name: match[1].slice(0, 40), raw: match[2] } : { name: '', raw: piece.trim() };
    })
    .filter((arg) => arg.raw !== '');
}

const isPrimitive = (v: unknown) => v === null || ['string', 'number', 'boolean'].includes(typeof v);
const text = (v: unknown) => (v === null ? 'null' : typeof v === 'object' ? JSON.stringify(v) : String(v)).slice(0, 40);

const TREE_NAMES = /^(root\d*|subRoot|tree\d*|original|cloned)$/i;
const LIST_NAMES = /^(head\d*|headA|headB|l\d+|list\d*)$/i;
const EDGE_NAMES = /edges|prerequisites|connections|roads|flights|tickets|times|pairs|equations/i;
const DIRECTED_NAMES = /prerequisites|flights|tickets|times/i;
const ADJ_NAMES = /^(adj\w*|graph|adjList)$/i;
const INTERVAL_NAMES = /interval|meeting|schedule/i;
const COUNT_NAMES = /^(n|numCourses|numNodes|V)$/;
/** [a, b] 是「a 之前要先 b」：箭頭要從 b 指到 a，照拓撲排序走的方向 */
const AFTER_FIRST_NAMES = /^prerequisites$/i;
/** 每一項都是一條鏈結串列（Merge k Sorted Lists） */
const LISTS_NAMES = /^lists$/i;

/** 一般的格子（44px）放得下 4 個字，表格的寬格（64px）放得下 6 個；再長就會被截成 … */
const CELL_CHARS = 4;
const WIDE_CELL_CHARS = 6;

/** 一個參數通常畫成一個元件；一串鏈結串列是每條一個 */
type Built = { els: BoardElement[] } | { error: ParseError };

function asVar(id: string, name: string, raw: string): Built {
  return { els: [{ type: 'var', id, x: 0, y: 0, name: name || 'x', value: raw.slice(0, VAR_CHARS) }] };
}

/** 變數的值最多這麼長（schema 的上限） */
const VAR_CHARS = 80;

/**
 * 一串字裡有放不進一般格子的，換一種看得到完整的字的畫法：放得進寬格就畫成表格，標題列是索引；
 * 再長就整串寫成變數。連變數也放不下就回傳 null，照樣畫成陣列（格子裡的字會截短，但資料都在）
 */
function asWords(id: string, arg: ExampleArg, items: string[]): Built | null {
  if (items.every((item) => item.length <= WIDE_CELL_CHARS)) {
    return { els: [{ type: 'table', id, x: 0, y: 0, variant: 'table', label: arg.name, rows: [items.map((_, i) => String(i)), items] }] };
  }
  return arg.raw.length <= VAR_CHARS ? asVar(id, arg.name, arg.raw) : null;
}

/** 一個參數畫成元件；n、pos 這種併進別的元件的數字由呼叫的地方處理 */
function buildArg(arg: ExampleArg, nextId: () => string, all: ExampleArg[]): Built {
  const { name, raw } = arg;
  const id = nextId();
  const value = readValue(raw);
  const label = name;
  if (value === undefined) {
    // 讀不懂的就當成變數，至少畫得出來
    return /^[\w.\-+]+$/.test(raw) ? asVar(id, name, raw) : { error: 'badFormat' };
  }
  if (typeof value === 'string') {
    // 字串題常要一個字元一個字元看（滑動視窗），太長的就當成變數
    if (value.length === 0 || value.length > MAX_CELLS) return asVar(id, name, raw);
    return { els: [{ type: 'list', id, x: 0, y: 0, variant: 'array', label, items: [...value] }] };
  }
  if (isPrimitive(value)) return asVar(id, name, raw);
  if (!Array.isArray(value)) {
    const rows = Object.entries(value as Record<string, unknown>).map(([k, v]) => [k.slice(0, 40), text(v)]);
    if (rows.length === 0) return asVar(id, name, raw);
    if (rows.length > 26) return { error: 'tooMany' };
    return { els: [{ type: 'table', id, x: 0, y: 0, variant: 'dict', label, rows }] };
  }
  if (value.length === 0) return asVar(id, name, raw);
  if (value.every(isPrimitive)) {
    if (TREE_NAMES.test(name) || (/^[pq]$/.test(name) && value.includes(null))) {
      const tree = parseTree(raw);
      if ('error' in tree) return tree;
      return { els: [{ type: 'tree', id, x: 0, y: 0, label, nodes: tree.nodes }] };
    }
    if (value.length > MAX_CELLS) return { error: 'tooMany' };
    const items = value.map(text);
    if (LIST_NAMES.test(name)) return { els: [{ type: 'list', id, x: 0, y: 0, variant: 'linked', label, items }] };
    // 只有字才換：數字陣列常要放指標，表格不能放
    const words = value.length <= 26 && value.some((v) => typeof v === 'string' && v.length > CELL_CHARS) ? asWords(id, arg, items) : null;
    if (words) return words;
    return { els: [{ type: 'list', id, x: 0, y: 0, variant: 'array', label, items }] };
  }
  if (!value.every((row) => Array.isArray(row))) return asVar(id, name, raw);
  const rows = value as unknown[][];
  if (LISTS_NAMES.test(name) && rows.every((row) => row.every(isPrimitive))) {
    if (rows.length > 26 || rows.some((row) => row.length > MAX_CELLS)) return { error: 'tooMany' };
    return { els: rows.map((row, i) => ({ type: 'list', id: i === 0 ? id : nextId(), x: 0, y: 0, variant: 'linked', label: `${label}[${i}]`, items: row.map(text) })) };
  }
  if (INTERVAL_NAMES.test(name)) {
    const extra = all.find((a) => /^(newInterval|toBeRemoved)$/.test(a.name));
    const parsed = parseIntervals(extra ? `${raw}, ${extra.raw}` : raw);
    if ('error' in parsed) return parsed;
    return { els: [{ type: 'intervals', id, x: 0, y: 0, label, items: parsed.items }] };
  }
  if (EDGE_NAMES.test(name) || ADJ_NAMES.test(name)) {
    const count = all.find((a) => COUNT_NAMES.test(a.name));
    const parsed = parseGraph(`${count ? `n = ${count.raw}, ` : ''}${ADJ_NAMES.test(name) ? 'adj' : 'edges'} = ${raw}`);
    if ('error' in parsed) return parsed;
    const directed = parsed.directed ?? DIRECTED_NAMES.test(name);
    const edges = AFTER_FIRST_NAMES.test(name) ? parsed.edges.map((edge) => ({ ...edge, a: edge.b, b: edge.a })) : parsed.edges;
    return { els: [{ type: 'graph', id, x: 0, y: 0, label, nodes: parsed.nodes, edges, ...(directed ? { directed: true } : {}) }] };
  }
  if (!rows.every((row) => row.every(isPrimitive))) return asVar(id, name, raw);
  if (rows.length > 26 || rows.some((row) => row.length > 26)) return { error: 'tooMany' };
  return { els: [{ type: 'table', id, x: 0, y: 0, variant: 'grid', label, rows: rows.map((row) => row.map(text)) }] };
}

/** pos 是鏈結串列的尾巴接回第幾個節點（Linked List Cycle，-1 是沒有環）：併進串列，回傳用掉的參數 */
function foldCycle(built: [ExampleArg, Built][]): ExampleArg | undefined {
  const pos = built.find(([arg]) => arg.name === 'pos' && /^-?\d+$/.test(arg.raw))?.[0];
  if (!pos) return undefined;
  const at = Number(pos.raw);
  for (const [, result] of built) {
    const el = 'els' in result ? result.els[0] : undefined;
    if (el?.type !== 'list' || el.variant !== 'linked' || at < -1 || at >= el.items.length) continue;
    if (at >= 0) el.cycle = at;
    return pos;
  }
  return undefined;
}

/** 兩個元件之間留的空間 */
const GAP = 40;

/**
 * 把一段範例畫成一組元件：資料結構由上往下排，變數排在右邊一欄；整組放在 center 附近的空位。
 * 圖用到的節點數（n、numCourses）、區間的 newInterval、鏈結串列的 pos 併進那個元件，不另外畫變數
 */
export function insertExample(
  doc: BoardDoc,
  input: string,
  center: Point,
  sizes?: Sizes,
  visible?: Rect,
): { doc: BoardDoc; ids: string[] } | { error: ParseError } {
  const args = splitExample(input);
  if (args.length === 0) return { error: 'empty' };
  const nextId = idMaker(doc);
  const structures: Placed[] = [];
  const vars: Placed[] = [];
  const consumed = new Set<ExampleArg>();
  const built: [ExampleArg, Built][] = args.map((arg) => [arg, buildArg(arg, nextId, args)]);
  for (const [, result] of built) {
    if ('error' in result) return result;
    const { type } = result.els[0];
    if (type === 'graph') args.filter((a) => COUNT_NAMES.test(a.name)).forEach((a) => consumed.add(a));
    if (type === 'intervals') args.filter((a) => /^(newInterval|toBeRemoved)$/.test(a.name)).forEach((a) => consumed.add(a));
  }
  const pos = foldCycle(built);
  if (pos) consumed.add(pos);
  for (const [arg, result] of built) {
    if (consumed.has(arg) || 'error' in result) continue;
    for (const el of result.els as Placed[]) (el.type === 'var' ? vars : structures).push(el);
  }
  // 由上往下排資料結構，變數放在右邊一欄
  let y = 0;
  let width = 0;
  for (const el of structures) {
    const size = sizeOf(el);
    el.x = 0;
    el.y = y;
    y += size.h + GAP;
    width = Math.max(width, size.w);
  }
  let vy = structures.length > 0 ? CELL / 2 : 0;
  for (const el of vars) {
    el.x = structures.length > 0 ? width + GAP : 0;
    el.y = vy;
    vy += sizeOf(el).h + 12;
  }
  return placeGroup(doc, [...structures, ...vars], center, sizes, visible);
}
