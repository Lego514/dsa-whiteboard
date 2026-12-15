import type { BoardColor, CellColor } from '../constants';
import type { BoardDoc, BoardElement } from '../schema';
import { trieLayout } from './trie';
import { ufLayout } from './unionFind';

// 白板的資料模型與純函式：建立元件、排版尺寸、指標吸附、移動、刪除、箭頭端點、橡皮擦、復原紀錄。
// 畫面只負責把這裡算好的結果畫出來，所以這些邏輯都能單獨測試。
// 座標都是「白板座標」：縮放 100% 時等於 CSS 像素。

export type { BoardColor, BoardDoc, BoardElement, CellColor };
export type ElementOf<T extends BoardElement['type']> = Extract<BoardElement, { type: T }>;
/** 有位置、可以拖曳的元件（箭頭、範圍框和筆跡以外的） */
export type Placed = Exclude<BoardElement, { type: 'arrow' } | { type: 'stroke' } | { type: 'range' }>;

export interface Point {
  x: number;
  y: number;
}

export interface Rect extends Point {
  w: number;
  h: number;
}

// ---------- 排版尺寸 ----------

/** 陣列、堆疊、二維陣列的一格 */
export const CELL = 44;
/** 字典和表格的一格比較寬，放得下 key */
export const WIDE_CELL = 64;
/** 元件上方的名稱 */
export const LABEL_H = 22;
/** 陣列下方的索引、二維陣列的欄號 */
export const INDEX_H = 18;
/** 二維陣列左邊的列號 */
export const ROW_INDEX_W = 22;
export const POINTER_W = 40;
export const POINTER_H = 34;
export const NODE_D = 48;
export const LIST_NODE_W = 76;
export const LIST_NODE_H = 44;
/** 鏈結串列兩個節點之間留給連線箭頭的空間 */
export const LINK_GAP = 28;
/** 複雜度區塊：寬度固定，理由太長時換行、整塊往下長；COMPLEXITY_H 是兩列理由都只有一行時的高度 */
export const COMPLEXITY_W = 360;
export const COMPLEXITY_H = 104;
/** 鏈結串列尾端的「→ null」 */
export const NULL_W = 36;
/** 鏈結串列有環時，節點下方畫回頭箭頭的空間 */
export const CYCLE_H = 24;
/** 二元樹的節點 */
export const TREE_D = 40;
/** 二元樹依中序排開，相鄰兩個節點的水平距離 */
export const TREE_GAP = 50;
/** 二元樹一層的高度；指標放在節點上方，兩層之間要放得下 */
export const TREE_LEVEL = 76;
/** 根節點上方留一點空間給名稱 */
export const TREE_TOP = LABEL_H + 12;
/** 最多 6 層：第 0 到 62 個位置 */
export const TREE_MAX_NODES = 63;
/** 圖的節點和樹的一樣大 */
export const GRAPH_D = TREE_D;
export const GRAPH_MAX_NODES = 20;
export const GRAPH_MAX_EDGES = 60;
/** 指標放開時離格子多近才吸附 */
export const SNAP_DISTANCE = 48;

export const EMPTY_DOC: BoardDoc = { elements: [] };

export function isPlaced(el: BoardElement): el is Placed {
  return el.type !== 'arrow' && el.type !== 'stroke' && el.type !== 'range';
}

/** 陣列、佇列、堆積和位元列有索引，格子下面標 0、1、2…（位元列標第幾位） */
export function isIndexed(el: BoardElement): el is ElementOf<'list'> {
  return el.type === 'list' && (el.variant === 'array' || el.variant === 'queue' || el.variant === 'heap' || el.variant === 'bits');
}

export function isHeap(el: BoardElement | undefined): el is ElementOf<'list'> {
  return el?.type === 'list' && el.variant === 'heap';
}

/** 堆積只畫樹時，指標改放在樹的節點上 */
function heapTreeOnly(el: BoardElement | undefined): boolean {
  return isHeap(el) && el.view === 'tree';
}

export function isLinked(el: BoardElement): el is ElementOf<'list'> {
  return el.type === 'list' && el.variant === 'linked';
}

/** 有節點、可以吸附指標的樹和圖 */
export type NodeHolder = ElementOf<'tree'> | ElementOf<'graph'> | ElementOf<'recursion'>;

/** 指標可以吸附的元件：陣列、佇列、鏈結串列的格子，和二元樹、圖、遞迴樹的節點 */
export function holdsPointers(el: BoardElement | undefined): el is ElementOf<'list'> | NodeHolder {
  return !!el && (isIndexed(el) || isLinked(el) || el.type === 'tree' || el.type === 'graph' || el.type === 'recursion');
}

/** 二元樹、圖、遞迴樹和堆積的樹：每個節點的中心（相對於元件左上角） */
export function nodeCenters(el: NodeHolder | ElementOf<'list'>): Map<number, Point> {
  if (el.type === 'tree') return treeLayout(el).centers;
  if (el.type === 'recursion') return recursionLayout(el).centers;
  if (el.type === 'list') return heapLayout(el).centers;
  return new Map(graphLayout(el).centers.map((c, i) => [i, c]));
}

function tableCellWidth(el: ElementOf<'table'>): number {
  return el.variant === 'grid' ? CELL : WIDE_CELL;
}

function columns(el: ElementOf<'table'>): number {
  return Math.max(1, ...el.rows.map((r) => r.length));
}

/** 表格上方的小字列：二維陣列是欄的索引，字典是 key、value；其他表格沒有 */
export function tableHeadH(el: ElementOf<'table'>): number {
  return el.variant === 'grid' || el.variant === 'dict' ? INDEX_H : 0;
}

/** 變數框還沒畫出來、量不到時的寬度：照字數算（15px 的等寬字一個字 9），短的當 110 */
const VAR_MIN_W = 110;
const VAR_PAD = 12;
const VAR_CHAR_W = 9;

/**
 * 結構化元件的大小由內容決定，畫面照這個尺寸畫；
 * 文字、變數和複雜度區塊的高度會隨內容變，畫面量到的大小傳進 measured。
 */
export function sizeOf(el: Placed, measured?: { w: number; h: number }): { w: number; h: number } {
  switch (el.type) {
    case 'list': {
      const n = Math.max(1, el.items.length);
      if (el.variant === 'stack') return { w: CELL, h: LABEL_H + n * CELL };
      if (el.variant === 'heap') {
        const { w, h } = heapLayout(el);
        return { w, h };
      }
      if (el.variant === 'linked') {
        // 有環時尾巴的回頭箭頭畫在下面；沒有環時尾巴接一個 null
        const tail = el.cycle === undefined ? LINK_GAP + NULL_W : 0;
        return { w: n * CELL + (n - 1) * LINK_GAP + tail, h: LABEL_H + CELL + (el.cycle === undefined ? 0 : CYCLE_H) };
      }
      return { w: n * CELL, h: LABEL_H + CELL + (isIndexed(el) ? INDEX_H : 0) };
    }
    case 'tree': {
      const { w, h } = treeLayout(el);
      return { w, h };
    }
    case 'graph': {
      const { w, h } = graphLayout(el);
      return { w, h };
    }
    case 'recursion': {
      const { w, h } = recursionLayout(el);
      return { w, h };
    }
    case 'dp': {
      const { w, h } = dpLayout(el);
      return { w, h };
    }
    case 'intervals': {
      const { w, h } = intervalsLayout(el);
      return { w, h };
    }
    case 'unionFind': {
      const { w, h } = ufLayout(el);
      return { w, h };
    }
    case 'trie': {
      const { w, h } = trieLayout(el);
      return { w, h };
    }
    case 'table': {
      const cols = columns(el);
      const cellW = tableCellWidth(el);
      const h = LABEL_H + tableHeadH(el) + el.rows.length * CELL;
      return { w: (el.variant === 'grid' ? ROW_INDEX_W : 0) + cols * cellW, h };
    }
    case 'node':
      return el.variant === 'list' ? { w: LIST_NODE_W, h: LIST_NODE_H } : { w: NODE_D, h: NODE_D };
    case 'pointer':
      return { w: POINTER_W, h: POINTER_H };
    case 'text':
      if (el.variant === 'code') return codeSize(el);
      return measured ?? { w: el.w, h: el.variant === 'heading' ? 36 : 44 };
    case 'var':
      return measured ?? { w: Math.max(VAR_MIN_W, VAR_PAD * 2 + `${el.name} = ${el.value}`.length * VAR_CHAR_W), h: 36 };
    case 'complexity':
      return { w: COMPLEXITY_W, h: Math.max(COMPLEXITY_H, measured?.h ?? 0) };
    case 'shape':
      return { w: el.w, h: el.h };
  }
}

export type Sizes = ReadonlyMap<string, { w: number; h: number }>;

/** 元件在白板上的範圍；指標吸附時位置由陣列決定 */
export function rectOf(doc: BoardDoc, el: Placed, sizes?: Sizes): Rect {
  const { x, y } = el.type === 'pointer' ? pointerPosition(doc, el) : el;
  return { x, y, ...sizeOf(el, sizes?.get(el.id)) };
}

export function findElement(doc: BoardDoc, id: string): BoardElement | undefined {
  return doc.elements.find((el) => el.id === id);
}

// ---------- 指標 ----------

/** 陣列或鏈結串列第 index 格的位置；堆積的陣列畫在樹下面 */
export function cellRect(list: ElementOf<'list'>, index: number): Rect {
  const step = list.variant === 'linked' ? CELL + LINK_GAP : CELL;
  const top = list.variant === 'heap' ? heapLayout(list).arrayTop : LABEL_H;
  return { x: list.x + index * step, y: list.y + top, w: CELL, h: CELL };
}

/** 格子下方從哪裡開始放指標：陣列空出索引那一列，有環的鏈結串列空出回頭箭頭 */
function belowCells(list: ElementOf<'list'>): number {
  if (list.variant === 'linked') return (list.cycle === undefined ? 0 : CYCLE_H) + 4;
  return INDEX_H + 2;
}

/** 指標吸附在二元樹或圖上時放在節點上方、箭頭朝下，免得蓋住連線 */
export function pointsDown(doc: BoardDoc, pointer: ElementOf<'pointer'>): boolean {
  const target = pointer.attach && findElement(doc, pointer.attach.id);
  if (heapTreeOnly(target)) return true;
  if (target?.type === 'tree') return hasTreeNode(target, pointer.attach!.index);
  return (target?.type === 'graph' || target?.type === 'recursion') && pointer.attach!.index < target.nodes.length;
}

/** 指標吸附的那一格；陣列被刪短時落在最後一格 */
function slotOf(target: ElementOf<'list'> | NodeHolder, index: number): number {
  return target.type === 'list' ? Math.min(index, Math.max(0, target.items.length - 1)) : index;
}

/** 吸附的指標放在格子下面（二元樹是節點上面）；同一格有好幾個指標時往外疊 */
/** 鏈結串列第一個節點左邊的 null：指標可以指著它（prev = None） */
export function noneSlot(list: ElementOf<'list'>): Rect {
  const first = cellRect(list, 0);
  return { ...first, x: first.x - LINK_GAP - CELL };
}

/** 指標是不是指著鏈結串列左邊的 null */
export function atNone(doc: BoardDoc, pointer: ElementOf<'pointer'>): boolean {
  if (!pointer.attach?.none) return false;
  const target = findElement(doc, pointer.attach.id);
  return !!target && isLinked(target);
}

/** 指著同一格（或同一個 null）的指標：-1 代表左邊的 null */
function pointerSlot(doc: BoardDoc, target: ElementOf<'list'> | NodeHolder, pointer: ElementOf<'pointer'>): number {
  return atNone(doc, pointer) ? -1 : slotOf(target, pointer.attach!.index);
}

/** 指著同一格的指標往下疊；第幾個 */
function pointerStack(doc: BoardDoc, target: ElementOf<'list'> | NodeHolder, pointer: ElementOf<'pointer'>): number {
  const slot = pointerSlot(doc, target, pointer);
  const sameCell = doc.elements.filter(
    (el): el is ElementOf<'pointer'> => el.type === 'pointer' && el.attach?.id === target.id && pointerSlot(doc, target, el) === slot,
  );
  return Math.max(0, sameCell.findIndex((el) => el.id === pointer.id));
}

/**
 * 指著鏈結串列左邊 null 的指標，那個「null」由疊在最上面的指標畫出來（串列本身不知道有沒有指標指著它）。
 * 回傳那一格的位置；不是這個指標畫就是 undefined
 */
export function noneLabel(doc: BoardDoc, pointer: ElementOf<'pointer'>): Rect | undefined {
  if (!atNone(doc, pointer)) return undefined;
  const target = findElement(doc, pointer.attach!.id) as ElementOf<'list'>;
  return pointerStack(doc, target, pointer) === 0 ? noneSlot(target) : undefined;
}

export function pointerPosition(doc: BoardDoc, pointer: ElementOf<'pointer'>): Point {
  const target = pointer.attach && findElement(doc, pointer.attach.id);
  if (!pointer.attach || !holdsPointers(target)) return { x: pointer.x, y: pointer.y };
  const stack = pointerStack(doc, target, pointer);
  if (target.type !== 'list' || heapTreeOnly(target)) {
    const center = nodeCenters(target).get(slotOf(target, pointer.attach.index));
    if (!center) return { x: pointer.x, y: pointer.y };
    const half = target.type === 'recursion' ? REC_H / 2 : TREE_D / 2;
    return { x: target.x + center.x - POINTER_W / 2, y: target.y + center.y - half - POINTER_H - 2 - stack * POINTER_H };
  }
  const cell = atNone(doc, pointer) ? noneSlot(target) : cellRect(target, slotOf(target, pointer.attach.index));
  return { x: cell.x + CELL / 2 - POINTER_W / 2, y: cell.y + CELL + belowCells(target) + stack * POINTER_H };
}

/** 指標放在 at 時，最近的格子或樹節點；太遠就不吸附 */
export function snapTarget(doc: BoardDoc, at: Point): PointerAttach | undefined {
  // 還沒吸附的指標箭頭朝上，尖端在最上面
  const tip = { x: at.x + POINTER_W / 2, y: at.y };
  // index -1 是鏈結串列左邊的 null
  let best: { id: string; index: number; distance: number } | undefined;
  const consider = (id: string, index: number, x: number, y: number) => {
    const distance = Math.hypot(x - tip.x, y - tip.y);
    if (distance <= SNAP_DISTANCE && (!best || distance < best.distance)) best = { id, index, distance };
  };
  for (const el of doc.elements) {
    if (el.type === 'tree' || el.type === 'graph' || el.type === 'recursion' || (el.type === 'list' && el.variant === 'heap' && el.view === 'tree')) {
      for (const [index, c] of nodeCenters(el)) consider(el.id, index, el.x + c.x, el.y + c.y);
    } else if (isIndexed(el) || isLinked(el)) {
      for (let index = 0; index < el.items.length; index += 1) {
        const cell = cellRect(el, index);
        consider(el.id, index, cell.x + CELL / 2, cell.y + CELL + belowCells(el) - 2);
      }
      if (isLinked(el)) {
        const none = noneSlot(el);
        consider(el.id, -1, none.x + CELL / 2, none.y + CELL + belowCells(el) - 2);
      }
    }
  }
  if (!best) return undefined;
  return best.index === -1 ? { id: best.id, index: 0, none: true } : { id: best.id, index: best.index };
}

export type PointerAttach = NonNullable<ElementOf<'pointer'>['attach']>;

/** 用方向鍵把吸附在陣列或串列上的指標往左右移一格 */
export function shiftPointer(doc: BoardDoc, id: string, delta: number): BoardDoc {
  return mapElement(doc, id, (el) => {
    if (el.type !== 'pointer' || !el.attach) return el;
    const target = findElement(doc, el.attach.id);
    // 圖的節點排成一圈：往前往後繞著走
    if (target?.type === 'graph') {
      const n = target.nodes.length;
      return { ...el, attach: { ...el.attach, index: (((el.attach.index + delta) % n) + n) % n } };
    }
    if (!target || !(isIndexed(target) || isLinked(target))) return el;
    // 鏈結串列：第一個節點再往左是 null，從 null 往右回到第一個節點
    const from = el.attach.none && isLinked(target) ? -1 : el.attach.index;
    const lowest = isLinked(target) ? -1 : 0;
    const index = Math.min(Math.max(lowest, from + delta), target.items.length - 1);
    return { ...el, attach: index === -1 ? { id: el.attach.id, index: 0, none: true } : { id: el.attach.id, index } };
  });
}

export type TreeDirection = 'left' | 'right' | 'up' | 'down';

/** 二元樹上往左子節點、右子節點、父節點走一步，down 是往下（先左後右）；走不過去就是 null */
export function treeStep(tree: ElementOf<'tree'>, index: number, dir: TreeDirection): number | null {
  if (dir === 'down') return treeStep(tree, index, 'left') ?? treeStep(tree, index, 'right');
  const next = dir === 'up' ? treeParent(index) : 2 * index + (dir === 'left' ? 1 : 2);
  return hasTreeNode(tree, next) ? next : null;
}

/** 用方向鍵把吸附在二元樹上的指標移到子節點或父節點 */
export function stepTreePointer(doc: BoardDoc, id: string, dir: TreeDirection): BoardDoc {
  return mapElement(doc, id, (el) => {
    if (el.type !== 'pointer' || !el.attach) return el;
    const target = findElement(doc, el.attach.id);
    if (target?.type !== 'tree') return el;
    const index = treeStep(target, el.attach.index, dir);
    return index === null ? el : { ...el, attach: { ...el.attach, index } };
  });
}

// ---------- 建立元件 ----------

export type PaletteKind =
  | 'heading'
  | 'text'
  | 'code'
  | 'sticky'
  | 'array'
  | 'pointer'
  | 'stack'
  | 'queue'
  | 'dict'
  | 'set'
  | 'grid'
  | 'var'
  | 'complexity'
  | 'binaryTree'
  | 'linkedList'
  | 'graph'
  | 'heap'
  | 'recursionTree'
  | 'dpTable'
  | 'intervals'
  | 'treeNode'
  | 'listNode'
  | 'graphNode'
  | 'table'
  | 'bits'
  | 'unionFind'
  | 'trie';

export type PaletteGroup = 'linear' | 'nodes' | 'lookup' | 'notes';

/**
 * 元件庫依刷題時用到的頻率排，一列四個；有五個以上的組，第二列還有空位，後來加的元件放在那裡不會多一列。
 * 標題併進文字（選取後可以切換），單一的樹節點和串列節點換成整棵樹、整條串列；舊白板上的照樣顯示。
 */
export const PALETTE: { group: PaletteGroup; kinds: PaletteKind[] }[] = [
  { group: 'linear', kinds: ['array', 'pointer', 'stack', 'queue', 'intervals', 'bits'] },
  { group: 'nodes', kinds: ['binaryTree', 'linkedList', 'graph', 'heap', 'recursionTree', 'unionFind', 'trie'] },
  { group: 'lookup', kinds: ['dict', 'set', 'grid', 'dpTable', 'table'] },
  { group: 'notes', kinds: ['text', 'code', 'sticky', 'var', 'complexity'] },
];

/** 文字類元件的預設內容依介面語言 */
export type DefaultTexts = Record<'heading' | 'text' | 'sticky' | 'complexity', string>;

export function newId(doc: BoardDoc): string {
  const taken = new Set(doc.elements.map((el) => el.id));
  for (;;) {
    const id = Math.random().toString(36).slice(2, 10);
    if (id && !taken.has(id)) return id;
  }
}

/** 新元件，左上角放在 at；名稱和內容先放常見的例子，雙擊就能改 */
export function createElement(kind: PaletteKind, at: Point, id: string, texts: DefaultTexts): Placed {
  const placed = { id, x: Math.round(at.x), y: Math.round(at.y) };
  switch (kind) {
    case 'heading':
    case 'text':
    case 'sticky':
      return { type: 'text', ...placed, variant: kind, text: texts[kind], w: kind === 'heading' ? 240 : 200 };
    case 'code':
      // 跟 LeetCode 的範本一樣從 class Solution 開始
      return {
        type: 'text',
        ...placed,
        variant: 'code',
        text: 'class Solution:\n    def solve(self, nums: List[int]) -> int:\n        ans = 0\n        for i in range(len(nums)):\n            pass\n        return ans',
        w: 400,
      };
    case 'array':
      return { type: 'list', ...placed, variant: 'array', label: 'nums', items: ['1', '2', '3', '4'] };
    case 'stack':
      return { type: 'list', ...placed, variant: 'stack', label: 'stack', items: ['1', '2'] };
    case 'queue':
      return { type: 'list', ...placed, variant: 'queue', label: 'queue', items: ['1', '2'] };
    case 'set':
      return { type: 'list', ...placed, variant: 'set', label: 'seen', items: ['a', 'b'] };
    case 'pointer':
      return { type: 'pointer', ...placed, name: 'i' };
    case 'dict':
      return { type: 'table', ...placed, variant: 'dict', label: 'count', rows: [['a', '1'], ['b', '2']] };
    case 'grid':
      return { type: 'table', ...placed, variant: 'grid', label: 'grid', rows: [['0', '0', '0'], ['0', '0', '0'], ['0', '0', '0']] };
    case 'table':
      return { type: 'table', ...placed, variant: 'table', label: '', rows: [['i', 'j', 'ans'], ['', '', '']] };
    case 'var':
      return { type: 'var', ...placed, name: 'ans', value: '0' };
    case 'complexity':
      // 答案留空：自己想，不先給答案
      return { type: 'complexity', ...placed, title: texts.complexity, time: '', timeWhy: '', space: '', spaceWhy: '' };
    case 'linkedList':
      return { type: 'list', ...placed, variant: 'linked', label: 'head', items: ['1', '2', '3'] };
    case 'heap':
      return { type: 'list', ...placed, variant: 'heap', label: 'heap', items: ['1', '3', '2', '7', '4'] };
    case 'graph':
      return {
        type: 'graph',
        ...placed,
        label: 'graph',
        nodes: ['0', '1', '2', '3'],
        // 四個節點排成一圈（0 上、1 右、2 下、3 左）：邊都沿著外圈，中間不交叉，看起來不會像四條邊接在同一點
        edges: [
          { a: 0, b: 1 },
          { a: 1, b: 2 },
          { a: 0, b: 3 },
        ],
      };
    case 'binaryTree':
      return { type: 'tree', ...placed, label: 'root', nodes: ['1', '2', '3'] };
    case 'recursionTree':
      // fib(4)：一眼看出 f(2)、f(1)、f(0) 被算了好幾次
      return {
        type: 'recursion',
        ...placed,
        label: 'fib',
        repeats: true,
        nodes: [
          { text: 'f(4)', parent: -1 },
          { text: 'f(3)', parent: 0 },
          { text: 'f(2)', parent: 1 },
          { text: 'f(1)', parent: 2 },
          { text: 'f(0)', parent: 2 },
          { text: 'f(1)', parent: 1 },
          { text: 'f(2)', parent: 0 },
          { text: 'f(1)', parent: 6 },
          { text: 'f(0)', parent: 6 },
        ],
      };
    case 'intervals':
      // Merge Intervals 的範例：[1,3] 和 [2,6] 重疊
      return {
        type: 'intervals',
        ...placed,
        label: 'intervals',
        items: [
          { a: 1, b: 3 },
          { a: 2, b: 6 },
          { a: 8, b: 10 },
          { a: 15, b: 18 },
        ],
      };
    case 'dpTable':
      // LCS("abcde", "ace")：邊界先填好 0，從 dp[1][1] 開始填
      return {
        type: 'dp',
        ...placed,
        label: 'dp',
        cells: Array.from({ length: 6 }, (_, r) => Array.from({ length: 4 }, (_, c) => (r === 0 || c === 0 ? '0' : ''))),
        rowHead: ['', 'a', 'b', 'c', 'd', 'e'],
        colHead: ['', 'a', 'c', 'e'],
        deps: 'upLeftDiag',
        at: { r: 1, c: 1 },
      };
    case 'treeNode':
      return { type: 'node', ...placed, variant: 'tree', value: '1' };
    case 'listNode':
      return { type: 'node', ...placed, variant: 'list', value: '1' };
    case 'graphNode':
      return { type: 'node', ...placed, variant: 'graph', value: 'A' };
    case 'bits':
      // Number of 1 Bits 的範例：11 = 0b1011
      return { type: 'list', ...placed, variant: 'bits', label: 'n', items: ['0', '0', '0', '0', '1', '0', '1', '1'] };
    case 'unionFind':
      // Number of Connected Components 的範例做到一半：0-1-2 已經連起來，3、4 還沒
      return { type: 'unionFind', ...placed, label: 'uf', parent: [0, 0, 1, 3, 4] };
    case 'trie':
      return { type: 'trie', ...placed, label: 'trie', words: ['app', 'apple', 'apt', 'bat'] };
  }
}

function overlaps(a: Rect, b: Rect, margin: number): boolean {
  return a.x < b.x + b.w + margin && b.x < a.x + a.w + margin && a.y < b.y + b.h + margin && b.y < a.y + a.h + margin;
}

/**
 * 放在 center 附近：中間有東西時，一圈一圈往外找第一個空位，免得蓋住原本的元件。
 * 找不到就放在正中間。
 */
export function placeAtCenter(doc: BoardDoc, el: Placed, center: Point, sizes?: Sizes, visible?: Rect): Placed {
  const { w, h } = sizeOf(el);
  return { ...el, ...freeSpot(doc, w, h, center, sizes, visible) };
}

const SPOT_STEP = 32;
const SPOT_RINGS = 12;

/**
 * 找空位時試的位移（以格為單位），近的先試。一樣近時左右先於上下、下面先於上面：
 * 桌機的選取列在畫面上方，新東西往上放容易被擋住
 */
const SPOT_OFFSETS: readonly Point[] = (() => {
  const offsets: Point[] = [];
  for (let dy = -SPOT_RINGS; dy <= SPOT_RINGS; dy += 1) {
    for (let dx = -SPOT_RINGS; dx <= SPOT_RINGS; dx += 1) offsets.push({ x: dx, y: dy });
  }
  return offsets.sort((a, b) => a.x * a.x + a.y * a.y - (b.x * b.x + b.y * b.y) || Math.abs(a.y) - Math.abs(b.y) || b.y - a.y || a.x - b.x);
})();

function contains(outer: Rect, inner: Rect): boolean {
  return inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h;
}

/**
 * w × h 的東西放在 center 附近、不會蓋到別人的左上角，近的位置先試，都被占了就放正中間。
 * 給了 visible（現在畫面上看得到的範圍）就先在畫面裡找：畫面裡塞滿了才往畫面外放，
 * 不然新加的東西會跑到畫面外，看起來像什麼都沒發生
 */
export function freeSpot(doc: BoardDoc, w: number, h: number, center: Point, sizes?: Sizes, visible?: Rect): Point {
  const taken = doc.elements.filter(isPlaced).map((other) => rectOf(doc, other, sizes));
  const spots = SPOT_OFFSETS.map((d) => ({ x: Math.round(center.x - w / 2 + d.x * SPOT_STEP), y: Math.round(center.y - h / 2 + d.y * SPOT_STEP), w, h }));
  const free = (spot: Rect) => !taken.some((r) => overlaps(spot, r, 12));
  const spot = (visible && spots.find((s) => contains(visible, s) && free(s))) || spots.find(free);
  return spot ? { x: spot.x, y: spot.y } : { x: Math.round(center.x - w / 2), y: Math.round(center.y - h / 2) };
}

/**
 * 元件變大後（例如用文字建立一整棵樹）蓋到別的東西時，挪到附近最近的空位；
 * 沒蓋到就不動。吸附在它上面的指標跟著走，不算在擋路的東西裡。
 */
export function settleElement(doc: BoardDoc, id: string, sizes?: Sizes): BoardDoc {
  const el = findElement(doc, id);
  if (!el || !isPlaced(el)) return doc;
  const others = {
    ...doc,
    elements: doc.elements.filter((other) => other.id !== id && !(other.type === 'pointer' && other.attach?.id === id)),
  };
  const { w, h } = sizeOf(el);
  const moved = placeAtCenter(others, el, { x: el.x + w / 2, y: el.y + h / 2 }, sizes);
  return moved.x === el.x && moved.y === el.y ? doc : updateElement(doc, id, { x: moved.x, y: moved.y });
}

/** 常用的指標名稱，新指標用第一個還沒用過的 */
const POINTER_NAMES = ['i', 'j', 'k', 'l', 'r', 'lo', 'hi', 'mid', 'slow', 'fast'];

export const POINTER_TONES = ['blue', 'orange', 'green', 'purple'] as const;
export type PointerTone = (typeof POINTER_TONES)[number];

/** 指標的顏色由名字決定：i 藍、j 橘、k 綠、l 紫，其他名字依字元算出固定的顏色 */
export function pointerTone(name: string): PointerTone {
  const known = POINTER_NAMES.indexOf(name);
  const index = known >= 0 ? known : [...name].reduce((sum, ch) => sum + ch.charCodeAt(0), 0);
  return POINTER_TONES[index % POINTER_TONES.length];
}

/** 樹和圖上習慣叫 node，不是陣列的 i、j */
const NODE_POINTER_NAMES = ['node', 'cur', 'parent', 'child', 'p', 'q'];

/** 新指標用第一個還沒用過的常見名稱；要放在樹、圖或遞迴樹上時用節點的名稱 */
export function nextPointerName(doc: BoardDoc, target?: BoardElement): string {
  const used = new Set(doc.elements.flatMap((el) => (el.type === 'pointer' ? [el.name] : [])));
  const onNodes = target?.type === 'tree' || target?.type === 'graph' || target?.type === 'recursion';
  return (onNodes ? NODE_POINTER_NAMES : POINTER_NAMES).find((name) => !used.has(name)) ?? `p${used.size + 1}`;
}

// ---------- 修改 ----------

function mapElement(doc: BoardDoc, id: string, fn: (el: BoardElement) => BoardElement): BoardDoc {
  return { ...doc, elements: doc.elements.map((el) => (el.id === id ? fn(el) : el)) };
}

export function addElement(doc: BoardDoc, el: BoardElement): BoardDoc {
  return { ...doc, elements: [...doc.elements, el] };
}

export function updateElement<T extends BoardElement>(doc: BoardDoc, id: string, patch: Partial<T>): BoardDoc {
  return mapElement(doc, id, (el) => ({ ...el, ...patch }) as BoardElement);
}

/**
 * 移動選取的東西。單獨拖動的指標會脫離陣列，從畫面上的位置開始移動；
 * 指標和它的陣列一起移動時維持吸附。筆跡整條平移，箭頭連在元件上的那端跟著元件走。
 */
export function moveElements(doc: BoardDoc, ids: ReadonlySet<string>, dx: number, dy: number): BoardDoc {
  const shift = (end: ArrowEnd): ArrowEnd => ('id' in end ? end : { x: Math.round(end.x + dx), y: Math.round(end.y + dy) });
  return {
    ...doc,
    elements: doc.elements.map((el) => {
      if (!ids.has(el.id)) return el;
      switch (el.type) {
        case 'stroke':
          return { ...el, points: el.points.map((v, i) => Math.round(v + (i % 2 === 0 ? dx : dy))) };
        case 'arrow':
          return { ...el, from: shift(el.from), to: shift(el.to) };
        case 'range':
          return el;
        case 'pointer': {
          if (el.attach && ids.has(el.attach.id)) return el;
          const at = pointerPosition(doc, el);
          return { ...el, x: Math.round(at.x + dx), y: Math.round(at.y + dy), attach: undefined };
        }
        default:
          return { ...el, x: Math.round(el.x + dx), y: Math.round(el.y + dy) };
      }
    }),
  };
}

/** 拖完指標放開時，靠近陣列格子就吸附上去 */
export function dropPointer(doc: BoardDoc, id: string): BoardDoc {
  const el = findElement(doc, id);
  if (!el || el.type !== 'pointer' || el.attach) return doc;
  const target = snapTarget(doc, el);
  return target ? updateElement<ElementOf<'pointer'>>(doc, id, { attach: target }) : doc;
}

/** 刪除元件，連在上面的箭頭、範圍框一起刪；吸附在被刪陣列上的指標留在原地 */
export function removeElements(doc: BoardDoc, ids: ReadonlySet<string>): BoardDoc {
  const touches = (end: ElementOf<'arrow'>['from']) => 'id' in end && ids.has(end.id);
  return {
    ...doc,
    elements: doc.elements
      .filter(
        (el) =>
          !ids.has(el.id) &&
          !(el.type === 'arrow' && (touches(el.from) || touches(el.to))) &&
          !(el.type === 'range' && (ids.has(el.from) || ids.has(el.to))),
      )
      .map((el) => {
        if (el.type !== 'pointer' || !el.attach || !ids.has(el.attach.id)) return el;
        const at = pointerPosition(doc, el);
        return { ...el, x: Math.round(at.x), y: Math.round(at.y), attach: undefined };
      }),
  };
}

const COPY_OFFSET = 24;

/**
 * 複製選取的東西，往右下錯開；回傳新文件和新東西的 id。
 * 陣列和它的指標一起複製時，新指標吸附在新陣列上；
 * 箭頭只有兩端連著的元件都有複製（或那端沒連元件）才複製，並接到新元件上。
 */
export function duplicateElements(doc: BoardDoc, ids: ReadonlySet<string>): { doc: BoardDoc; ids: string[] } {
  let next = doc;
  const created: string[] = [];
  const copies = new Map<string, string>();
  for (const el of doc.elements) {
    if (!ids.has(el.id) || !isPlaced(el)) continue;
    const id = newId(next);
    copies.set(el.id, id);
    let copy: Placed;
    if (el.type === 'pointer' && el.attach && ids.has(el.attach.id)) {
      copy = { ...el, id };
    } else if (el.type === 'pointer') {
      const at = pointerPosition(doc, el);
      copy = { ...el, id, x: at.x + COPY_OFFSET, y: at.y + COPY_OFFSET, attach: undefined };
    } else {
      copy = { ...el, id, x: el.x + COPY_OFFSET, y: el.y + COPY_OFFSET };
    }
    next = addElement(next, copy);
    created.push(id);
  }
  next = {
    ...next,
    elements: next.elements.map((el) =>
      el.type === 'pointer' && el.attach && created.includes(el.id) && copies.has(el.attach.id)
        ? { ...el, attach: { ...el.attach, id: copies.get(el.attach.id)! } }
        : el,
    ),
  };
  const copyEnd = (end: ArrowEnd): ArrowEnd | null => {
    if (!('id' in end)) return { x: end.x + COPY_OFFSET, y: end.y + COPY_OFFSET };
    const id = copies.get(end.id);
    return id ? { ...end, id } : null;
  };
  for (const el of doc.elements) {
    if (!ids.has(el.id)) continue;
    if (el.type === 'stroke') {
      const id = newId(next);
      next = addElement(next, { ...el, id, points: el.points.map((v) => v + COPY_OFFSET) });
      created.push(id);
    } else if (el.type === 'arrow') {
      const from = copyEnd(el.from);
      const to = copyEnd(el.to);
      if (!from || !to) continue;
      const id = newId(next);
      next = addElement(next, { ...el, id, from, to });
      created.push(id);
    } else if (el.type === 'range') {
      const from = copies.get(el.from);
      const to = copies.get(el.to);
      if (!from || !to) continue;
      const id = newId(next);
      next = addElement(next, { ...el, id, from, to });
      created.push(id);
    }
  }
  return { doc: next, ids: created };
}

// ---------- 範圍框 ----------

/** 範圍框框住的格子外面留一點空間 */
const RANGE_PAD = 5;

/** 兩個指標吸附在同一個陣列或串列上時，它們之間的格子；不是的話是 null */
function rangeCells(doc: BoardDoc, fromId: string, toId: string): { list: ElementOf<'list'>; lo: number; hi: number } | null {
  const a = findElement(doc, fromId);
  const b = findElement(doc, toId);
  if (a?.type !== 'pointer' || b?.type !== 'pointer' || !a.attach || !b.attach || a.attach.id !== b.attach.id) return null;
  const list = findElement(doc, a.attach.id);
  if (!list || !(isIndexed(list) || isLinked(list)) || heapTreeOnly(list)) return null;
  const last = list.items.length - 1;
  const i = Math.min(a.attach.index, last);
  const j = Math.min(b.attach.index, last);
  return { list, lo: Math.min(i, j), hi: Math.max(i, j) };
}

/** 範圍框畫在哪裡；指標脫離陣列或不在同一個陣列上時不畫 */
export function rangeRect(doc: BoardDoc, range: ElementOf<'range'>): Rect | null {
  const cells = rangeCells(doc, range.from, range.to);
  if (!cells) return null;
  const a = cellRect(cells.list, cells.lo);
  const b = cellRect(cells.list, cells.hi);
  return { x: a.x - RANGE_PAD, y: a.y - RANGE_PAD, w: b.x + CELL - a.x + RANGE_PAD * 2, h: CELL + RANGE_PAD * 2 };
}

/** 選取的剛好是同一個陣列上的兩個指標時，回傳這兩個指標，可以幫它們加範圍框 */
export function rangePair(doc: BoardDoc, ids: ReadonlySet<string>): [string, string] | null {
  if (ids.size !== 2) return null;
  const [a, b] = [...ids];
  const already = doc.elements.some((el) => el.type === 'range' && ((el.from === a && el.to === b) || (el.from === b && el.to === a)));
  return !already && rangeCells(doc, a, b) ? [a, b] : null;
}

function distanceToRectEdge(rect: Rect, p: Point): number {
  return distanceToShapeEdge({ type: 'shape', id: 'r', variant: 'rect', color: 'ink', ...rect }, p);
}

export const MAX_CELLS = 64;

/** 吸附在這個陣列上的指標，依新的位置移動 */
/** 插入、刪除格子後，吸附的指標和接在格子上的箭頭跟著它們的格子走 */
function mapPointers(doc: BoardDoc, listId: string, fn: (index: number) => number): BoardDoc {
  const mapEnd = (end: ArrowEnd): ArrowEnd => ('id' in end && end.id === listId && end.cell !== undefined ? { ...end, cell: fn(end.cell) } : end);
  return {
    ...doc,
    elements: doc.elements.map((p) => {
      if (p.type === 'pointer' && p.attach?.id === listId) return { ...p, attach: { ...p.attach, index: fn(p.attach.index) } };
      if (p.type === 'arrow') {
        const from = mapEnd(p.from);
        const to = mapEnd(p.to);
        return from === p.from && to === p.to ? p : { ...p, from, to };
      }
      return p;
    }),
  };
}

/** 底色跟格子對齊；沒有任何一格上色時就不存 */
function normalizeColors(colors: (CellColor | null)[] | undefined, length: number): (CellColor | null)[] | undefined {
  if (!colors) return undefined;
  const aligned = Array.from({ length }, (_, i) => colors[i] ?? null);
  return aligned.some(Boolean) ? aligned : undefined;
}

export type Link = 'next' | 'prev' | 'none';

/** 鏈結串列每一段連線的方向；沒存的都是往後 */
export function linksOf(list: ElementOf<'list'>): Link[] {
  return Array.from({ length: Math.max(0, list.items.length - 1) }, (_, g) => list.links?.[g] ?? 'next');
}

/** 全部都往後時不存 */
function normalizeLinks(links: Link[]): Link[] | undefined {
  return links.some((link) => link !== 'next') ? links : undefined;
}

/** 在 index 插入一個空格；原本在這格之後的指標跟著值往後一格 */
export function insertCell(doc: BoardDoc, id: string, index: number): BoardDoc {
  const el = findElement(doc, id);
  if (!el || el.type !== 'list' || el.items.length >= (el.variant === 'heap' ? HEAP_MAX : MAX_CELLS)) return doc;
  const at = Math.min(Math.max(0, index), el.items.length);
  const items = [...el.items.slice(0, at), '', ...el.items.slice(at)];
  const colors = el.colors && normalizeColors([...el.colors.slice(0, at), null, ...el.colors.slice(at)], items.length);
  const patch: Partial<ElementOf<'list'>> = { items, colors };
  if (el.variant === 'linked') {
    // 新節點和後面那個之間是一段新的往後連線；環接到的節點在後面時跟著往後
    const links = linksOf(el);
    patch.links = normalizeLinks([...links.slice(0, at), 'next' as Link, ...links.slice(at)].slice(0, items.length - 1));
    if (el.cycle !== undefined && el.cycle >= at) patch.cycle = el.cycle + 1;
  }
  const next = updateElement<ElementOf<'list'>>(doc, id, patch);
  return mapPointers(next, id, (i) => (i >= at ? i + 1 : i));
}

/** 刪掉第 index 格，至少留一格；後面的指標往前一格，指著被刪那格的留在原位 */
export function deleteCell(doc: BoardDoc, id: string, index: number): BoardDoc {
  const el = findElement(doc, id);
  if (!el || el.type !== 'list' || el.items.length <= 1 || index < 0 || index >= el.items.length) return doc;
  const items = el.items.filter((_, i) => i !== index);
  const colors = el.colors && normalizeColors(el.colors.filter((_, i) => i !== index), items.length);
  const patch: Partial<ElementOf<'list'>> = { items, colors };
  if (el.variant === 'linked') {
    // 拿掉這個節點往後的那段連線（最後一個節點就拿掉往前的那段）
    const gone = Math.min(index, el.items.length - 2);
    patch.links = normalizeLinks(linksOf(el).filter((_, g) => g !== gone));
    if (el.cycle !== undefined) patch.cycle = Math.min(el.cycle > index ? el.cycle - 1 : el.cycle, items.length - 1);
  }
  const next = updateElement<ElementOf<'list'>>(doc, id, patch);
  return mapPointers(next, id, (i) => Math.min(i > index ? i - 1 : i, items.length - 1));
}

/** 點兩個節點之間的連線：往後 → 反過來 → 斷開 → 往後 */
export function toggleLink(doc: BoardDoc, id: string, gap: number): BoardDoc {
  const el = findElement(doc, id);
  if (!el || !isLinked(el) || gap < 0 || gap >= el.items.length - 1) return doc;
  const order: Link[] = ['next', 'prev', 'none'];
  const links = linksOf(el);
  links[gap] = order[(order.indexOf(links[gap]) + 1) % order.length];
  return updateElement<ElementOf<'list'>>(doc, id, { links: normalizeLinks(links) });
}

/** 尾巴接回第 index 個節點，變成有環的串列；undefined 是拿掉環 */
export function setCycle(doc: BoardDoc, id: string, index: number | undefined): BoardDoc {
  const el = findElement(doc, id);
  if (!el || !isLinked(el)) return doc;
  const cycle = index === undefined ? undefined : Math.min(Math.max(0, index), el.items.length - 1);
  return updateElement<ElementOf<'list'>>(doc, id, { cycle });
}

/** 幫一格上底色；color 是 null 時拿掉 */
export function setCellColor(doc: BoardDoc, id: string, index: number, color: CellColor | null): BoardDoc {
  const el = findElement(doc, id);
  if (!el || el.type !== 'list' || index < 0 || index >= el.items.length) return doc;
  const colors = Array.from({ length: el.items.length }, (_, i) => (i === index ? color : (el.colors?.[i] ?? null)));
  return updateElement<ElementOf<'list'>>(doc, id, { colors: normalizeColors(colors, el.items.length) });
}

/** 陣列、堆疊、佇列、集合在最後加一格或減一格 */
export function resizeList(doc: BoardDoc, id: string, delta: 1 | -1): BoardDoc {
  const el = findElement(doc, id);
  if (!el || el.type !== 'list') return doc;
  return delta > 0 ? insertCell(doc, id, el.items.length) : deleteCell(doc, id, el.items.length - 1);
}

/** 在陣列的某一格加一個指標，名字用下一個還沒用過的 */
export function addPointerAt(doc: BoardDoc, listId: string, index: number, id: string): BoardDoc {
  return addElement(doc, { type: 'pointer', id, x: 0, y: 0, name: nextPointerName(doc, findElement(doc, listId)), attach: { id: listId, index } });
}

// ---------- 二元樹 ----------

export function treeParent(index: number): number {
  return index <= 0 ? -1 : Math.floor((index - 1) / 2);
}

export function treeDepth(index: number): number {
  return Math.floor(Math.log2(index + 1));
}

export function hasTreeNode(tree: ElementOf<'tree'>, index: number): boolean {
  return index >= 0 && index < tree.nodes.length && tree.nodes[index] !== null && tree.nodes[index] !== undefined;
}

export interface TreeLayout {
  /** 每個節點的中心，相對於元件左上角 */
  centers: Map<number, Point>;
  w: number;
  h: number;
}

/**
 * 依中序排開：每個節點的 x 是它在中序走訪的順序，y 是它在第幾層。
 * 左子樹一定在左邊、右子樹在右邊，不會重疊，偏一邊的樹也不會留一大片空白；
 * 二元搜尋樹的值由左到右剛好是排好序的。
 */
export function treeLayout(tree: ElementOf<'tree'>): TreeLayout {
  return inOrderLayout((index) => hasTreeNode(tree, index));
}

/** 依中序排開 exists 為真的位置（第 i 個的子節點是 2i+1、2i+2） */
function inOrderLayout(exists: (index: number) => boolean): TreeLayout {
  const centers = new Map<number, Point>();
  let rank = 0;
  let deepest = 0;
  const visit = (index: number) => {
    if (!exists(index)) return;
    visit(2 * index + 1);
    const depth = treeDepth(index);
    deepest = Math.max(deepest, depth);
    centers.set(index, { x: rank * TREE_GAP + TREE_GAP / 2, y: TREE_TOP + depth * TREE_LEVEL + TREE_D / 2 });
    rank += 1;
    visit(2 * index + 2);
  };
  visit(0);
  return { centers, w: Math.max(1, rank) * TREE_GAP, h: TREE_TOP + deepest * TREE_LEVEL + TREE_D };
}

/** 去掉尾端空的位置 */
function trimTree(nodes: (string | null)[]): (string | null)[] {
  let end = nodes.length;
  while (end > 1 && nodes[end - 1] === null) end -= 1;
  return nodes.slice(0, end);
}

function treeColors(colors: (CellColor | null)[] | undefined, nodes: (string | null)[]): (CellColor | null)[] | undefined {
  return normalizeColors(colors?.map((c, i) => (nodes[i] === null ? null : c)), nodes.length);
}

/** 在 parent 加左或右子節點（空的，等著輸入）；已經有了、超過 6 層就不加。回傳新節點的位置 */
export function addTreeChild(doc: BoardDoc, id: string, parent: number, side: 'left' | 'right'): { doc: BoardDoc; index: number } | null {
  const el = findElement(doc, id);
  if (el?.type !== 'tree' || !hasTreeNode(el, parent)) return null;
  const index = 2 * parent + (side === 'left' ? 1 : 2);
  if (index >= TREE_MAX_NODES || hasTreeNode(el, index)) return null;
  const nodes = Array.from({ length: Math.max(el.nodes.length, index + 1) }, (_, i) => (i === index ? '' : (el.nodes[i] ?? null)));
  return { doc: updateElement<ElementOf<'tree'>>(doc, id, { nodes, colors: treeColors(el.colors, nodes) }), index };
}

/** 這個節點和它底下的所有節點 */
export function subtreeOf(tree: ElementOf<'tree'>, index: number): number[] {
  const out: number[] = [];
  const queue = [index];
  while (queue.length > 0) {
    const i = queue.shift()!;
    if (!hasTreeNode(tree, i)) continue;
    out.push(i);
    queue.push(2 * i + 1, 2 * i + 2);
  }
  return out;
}

/** 刪掉這個節點連同它的子樹；根節點不能刪（要刪整棵樹就刪元件）。指著被刪節點的指標留在原地 */
export function deleteTreeNode(doc: BoardDoc, id: string, index: number): BoardDoc {
  const el = findElement(doc, id);
  if (el?.type !== 'tree' || index <= 0 || !hasTreeNode(el, index)) return doc;
  const gone = new Set(subtreeOf(el, index));
  const nodes = trimTree(el.nodes.map((v, i) => (gone.has(i) ? null : v)));
  const next = updateElement<ElementOf<'tree'>>(doc, id, { nodes, colors: treeColors(el.colors, nodes) });
  return {
    ...next,
    elements: next.elements.map((p) => {
      if (p.type !== 'pointer' || p.attach?.id !== id || !gone.has(p.attach.index)) return p;
      const at = pointerPosition(doc, p);
      return { ...p, x: Math.round(at.x), y: Math.round(at.y), attach: undefined };
    }),
  };
}

/** 幫樹的一個節點上底色；color 是 null 時拿掉 */
export function setNodeColor(doc: BoardDoc, id: string, index: number, color: CellColor | null): BoardDoc {
  const el = findElement(doc, id);
  if (el?.type !== 'tree' || !hasTreeNode(el, index)) return doc;
  const colors = el.nodes.map((_, i) => (i === index ? color : (el.colors?.[i] ?? null)));
  return updateElement<ElementOf<'tree'>>(doc, id, { colors: treeColors(colors, el.nodes) });
}

// ---------- 堆積 ----------

/** 堆積最多 5 層（31 個），樹還放得下 */
export const HEAP_MAX = 31;

export interface HeapLayout {
  /** 樹的節點中心；只畫陣列時是空的 */
  centers: Map<number, Point>;
  /** 陣列那一列的上緣，相對於元件左上角 */
  arrayTop: number;
  showTree: boolean;
  showArray: boolean;
  w: number;
  h: number;
}

/** 堆積的兩種畫法：上面是完全二元樹，下面是同一份資料的陣列（帶索引） */
export function heapLayout(heap: ElementOf<'list'>): HeapLayout {
  const n = heap.items.length;
  const showTree = heap.view !== 'array' && n > 0;
  const showArray = heap.view !== 'tree' || n === 0;
  const tree = showTree ? inOrderLayout((i) => i < n) : { centers: new Map<number, Point>(), w: 0, h: LABEL_H };
  const arrayTop = showTree ? tree.h + 14 : LABEL_H;
  const arrayW = Math.max(1, n) * CELL;
  return {
    centers: tree.centers,
    arrayTop,
    showTree,
    showArray,
    w: Math.max(tree.w, showArray ? arrayW : 0),
    h: showArray ? arrayTop + CELL + INDEX_H : tree.h,
  };
}

/** 比較兩個值：都是數字就比大小，不然比字串 */
function compareValues(a: string, b: string): number {
  const x = Number(a);
  const y = Number(b);
  if (a.trim() !== '' && b.trim() !== '' && !Number.isNaN(x) && !Number.isNaN(y)) return x - y;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** child 應該在 parent 下面嗎（最小堆：child 不小於 parent） */
function inOrder(heap: ElementOf<'list'>, parent: string, child: string): boolean {
  const c = compareValues(parent, child);
  return heap.order === 'max' ? c >= 0 : c <= 0;
}

/** 違反堆積性質的節點（比父節點更該在上面）；樹上畫成紅色 */
export function heapViolations(heap: ElementOf<'list'>): Set<number> {
  const bad = new Set<number>();
  for (let i = 1; i < heap.items.length; i += 1) {
    if (!inOrder(heap, heap.items[treeParent(i)], heap.items[i])) bad.add(i);
  }
  return bad;
}

export interface HeapStep {
  doc: BoardDoc;
  /** 逐步播放時這一步的說明 */
  caption: string;
}

/** 交換兩格；底色跟著值走，指標留在原本的位置 */
function swapCells(doc: BoardDoc, id: string, i: number, j: number): BoardDoc {
  const el = findElement(doc, id) as ElementOf<'list'>;
  const items = [...el.items];
  [items[i], items[j]] = [items[j], items[i]];
  const colors = el.colors && [...el.colors];
  if (colors) [colors[i], colors[j]] = [colors[j] ?? null, colors[i] ?? null];
  return updateElement<ElementOf<'list'>>(doc, id, { items, colors });
}

function siftUp(doc: BoardDoc, id: string, start: number, steps: HeapStep[]): BoardDoc {
  let next = doc;
  let i = start;
  for (;;) {
    const heap = findElement(next, id) as ElementOf<'list'>;
    const p = treeParent(i);
    if (i <= 0 || inOrder(heap, heap.items[p], heap.items[i])) return next;
    next = swapCells(next, id, i, p);
    steps.push({ doc: next, caption: `swap ${heap.items[i]} ↔ ${heap.items[p]}` });
    i = p;
  }
}

function siftDown(doc: BoardDoc, id: string, start: number, steps: HeapStep[]): BoardDoc {
  let next = doc;
  let i = start;
  for (;;) {
    const heap = findElement(next, id) as ElementOf<'list'>;
    const n = heap.items.length;
    let best = i;
    for (const child of [2 * i + 1, 2 * i + 2]) {
      if (child < n && !inOrder(heap, heap.items[best], heap.items[child])) best = child;
    }
    if (best === i) return next;
    next = swapCells(next, id, i, best);
    steps.push({ doc: next, caption: `swap ${heap.items[i]} ↔ ${heap.items[best]}` });
    i = best;
  }
}

/** push：放在最後，再往上換到對的位置。回傳每一步（第一步是放進去） */
export function heapPush(doc: BoardDoc, id: string, value: string): HeapStep[] {
  const el = findElement(doc, id);
  if (!isHeap(el) || el.items.length >= HEAP_MAX) return [];
  const items = [...el.items, value.slice(0, 40)];
  const colors = el.colors && [...el.colors, null];
  const added = updateElement<ElementOf<'list'>>(doc, id, { items, colors });
  const steps: HeapStep[] = [{ doc: added, caption: `push ${value}` }];
  siftUp(added, id, items.length - 1, steps);
  return steps;
}

/** pop：拿掉頂端，最後一個補上來再往下換。回傳取出的值和每一步 */
export function heapPop(doc: BoardDoc, id: string): { value: string; steps: HeapStep[] } | null {
  const el = findElement(doc, id);
  if (!isHeap(el) || el.items.length === 0) return null;
  const value = el.items[0];
  const last = el.items.length - 1;
  const items = last === 0 ? [] : [el.items[last], ...el.items.slice(1, last)];
  const colors = el.colors && (last === 0 ? undefined : normalizeColors([el.colors[last] ?? null, ...el.colors.slice(1, last)], items.length));
  // 指標指著被拿掉的最後一格時，往前一格
  let moved = updateElement<ElementOf<'list'>>(doc, id, { items, colors });
  moved = mapPointers(moved, id, (i) => Math.max(0, Math.min(i, items.length - 1)));
  const steps: HeapStep[] = [{ doc: moved, caption: `pop ${value}` }];
  siftDown(moved, id, 0, steps);
  return { value, steps };
}

/** 把目前的內容整理成合法的堆積：從最後一個有子節點的位置往前 sift down */
export function heapify(doc: BoardDoc, id: string): HeapStep[] {
  const el = findElement(doc, id);
  if (!isHeap(el)) return [];
  const steps: HeapStep[] = [];
  let next = doc;
  for (let i = Math.floor(el.items.length / 2) - 1; i >= 0; i -= 1) next = siftDown(next, id, i, steps);
  return steps;
}

/** 把堆積的每一步記成逐步播放的步驟，畫面停在最後一步；超過 50 步的不記 */
export function recordHeapSteps(base: BoardDoc, steps: HeapStep[]): BoardDoc {
  const last = steps[steps.length - 1];
  if (!last) return base;
  let recorded: BoardDoc = { ...base };
  for (const step of steps) recorded = captureStep({ ...step.doc, steps: recorded.steps }, newStepId(recorded), step.caption);
  return { ...last.doc, steps: recorded.steps };
}

export function setHeapOrder(doc: BoardDoc, id: string, order: 'min' | 'max'): BoardDoc {
  return updateElement<ElementOf<'list'>>(doc, id, { order: order === 'max' ? 'max' : undefined });
}

/** 兩個都畫 → 只畫陣列 → 只畫樹 → 兩個都畫 */
export function cycleHeapView(doc: BoardDoc, id: string): BoardDoc {
  const el = findElement(doc, id);
  if (!isHeap(el)) return doc;
  const view = el.view === undefined ? 'array' : el.view === 'array' ? 'tree' : undefined;
  return updateElement<ElementOf<'list'>>(doc, id, { view });
}

// ---------- 圖 ----------

export type GraphEdge = ElementOf<'graph'>['edges'][number];

export interface GraphLayout {
  /** 第 i 個節點的中心，相對於元件左上角 */
  centers: Point[];
  w: number;
  h: number;
}

/**
 * 節點平均排在一個圓上，從正上方開始順時針；節點越多圓越大。
 * 相鄰兩個節點之間留得下箭頭和權重，邊才不會擠成一團。
 */
export function graphLayout(graph: ElementOf<'graph'>): GraphLayout {
  const n = graph.nodes.length;
  const radius = n <= 1 ? 0 : Math.max(72, (n * (GRAPH_D + 64)) / (2 * Math.PI));
  const size = 2 * radius + GRAPH_D;
  const centers = graph.nodes.map((_, i) => {
    const angle = (2 * Math.PI * i) / n;
    return { x: Math.round(size / 2 + radius * Math.sin(angle)), y: Math.round(TREE_TOP + size / 2 - radius * Math.cos(angle)) };
  });
  return { centers, w: size, h: TREE_TOP + size };
}

export interface EdgeShape {
  /** SVG 路徑，相對於元件左上角 */
  path: string;
  /** 權重標在哪裡 */
  label: Point;
}

/**
 * 一條邊怎麼畫：兩端停在節點邊緣；有向圖兩個方向都有邊時各自往旁邊彎，
 * 才不會疊成一條；指向自己的邊畫成節點上方的小圈。
 */
export function edgeShape(graph: ElementOf<'graph'>, centers: Point[], edge: GraphEdge): EdgeShape | null {
  const a = centers[edge.a];
  const b = centers[edge.b];
  if (!a || !b) return null;
  const r = GRAPH_D / 2;
  if (edge.a === edge.b) {
    const top = a.y - r;
    return { path: `M${a.x - 8} ${top + 2}C${a.x - 28} ${top - 36} ${a.x + 28} ${top - 36} ${a.x + 8} ${top + 2}`, label: { x: a.x, y: top - 34 } };
  }
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const d = Math.hypot(dx, dy) || 1;
  const ux = dx / d;
  const uy = dy / d;
  const curved = !!graph.directed && graph.edges.some((e) => e.a === edge.b && e.b === edge.a);
  if (!curved) {
    const s = { x: a.x + ux * r, y: a.y + uy * r };
    const e = { x: b.x - ux * r, y: b.y - uy * r };
    return { path: `M${s.x} ${s.y}L${e.x} ${e.y}`, label: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
  }
  // 往方向的左手邊彎；反方向的那條自然彎到另一邊
  const bend = 32;
  const c = { x: (a.x + b.x) / 2 + uy * bend, y: (a.y + b.y) / 2 - ux * bend };
  const toward = (from: Point, to: Point) => {
    const len = Math.hypot(to.x - from.x, to.y - from.y) || 1;
    return { x: from.x + ((to.x - from.x) / len) * r, y: from.y + ((to.y - from.y) / len) * r };
  };
  const s = toward(a, c);
  const e = toward(b, c);
  return { path: `M${s.x} ${s.y}Q${c.x} ${c.y} ${e.x} ${e.y}`, label: { x: (s.x + 2 * c.x + e.x) / 4, y: (s.y + 2 * c.y + e.y) / 4 } };
}

function graphColors(colors: (CellColor | null)[] | undefined, length: number): (CellColor | null)[] | undefined {
  return normalizeColors(colors, length);
}

/** 加一個節點，名稱接著現有的數字（不是數字就用下一個字母）；回傳新節點的位置 */
export function addGraphNode(doc: BoardDoc, id: string): { doc: BoardDoc; index: number } | null {
  const el = findElement(doc, id);
  if (el?.type !== 'graph' || el.nodes.length >= GRAPH_MAX_NODES) return null;
  const numeric = el.nodes.every((v) => /^\d+$/.test(v));
  const label = numeric
    ? String(Math.max(-1, ...el.nodes.map(Number)) + 1)
    : String.fromCharCode(Math.max(96, ...el.nodes.map((v) => (v.length === 1 ? v.charCodeAt(0) : 96))) + 1);
  const nodes = [...el.nodes, label];
  return { doc: updateElement<ElementOf<'graph'>>(doc, id, { nodes, colors: graphColors(el.colors, nodes.length) }), index: nodes.length - 1 };
}

/** 刪掉一個節點和連著它的邊；後面的節點往前遞補，指著它們的指標跟著，指著被刪節點的留在原地 */
export function deleteGraphNode(doc: BoardDoc, id: string, index: number): BoardDoc {
  const el = findElement(doc, id);
  if (el?.type !== 'graph' || el.nodes.length <= 1 || index < 0 || index >= el.nodes.length) return doc;
  const shift = (i: number) => (i > index ? i - 1 : i);
  const nodes = el.nodes.filter((_, i) => i !== index);
  const edges = el.edges.filter((e) => e.a !== index && e.b !== index).map((e) => ({ ...e, a: shift(e.a), b: shift(e.b) }));
  const colors = el.colors && graphColors(el.colors.filter((_, i) => i !== index), nodes.length);
  const next = updateElement<ElementOf<'graph'>>(doc, id, { nodes, edges, colors });
  return {
    ...next,
    elements: next.elements.map((p) => {
      if (p.type !== 'pointer' || p.attach?.id !== id) return p;
      if (p.attach.index !== index) return { ...p, attach: { ...p.attach, index: shift(p.attach.index) } };
      const at = pointerPosition(doc, p);
      return { ...p, x: Math.round(at.x), y: Math.round(at.y), attach: undefined };
    }),
  };
}

/** 從 a 連一條邊到 b；同樣的邊已經有了就不加（無向圖不分方向） */
export function addGraphEdge(doc: BoardDoc, id: string, a: number, b: number): BoardDoc {
  const el = findElement(doc, id);
  if (el?.type !== 'graph' || el.edges.length >= GRAPH_MAX_EDGES) return doc;
  if (a < 0 || b < 0 || a >= el.nodes.length || b >= el.nodes.length) return doc;
  const same = (e: GraphEdge) => (e.a === a && e.b === b) || (!el.directed && e.a === b && e.b === a);
  if (el.edges.some(same)) return doc;
  return updateElement<ElementOf<'graph'>>(doc, id, { edges: [...el.edges, { a, b }] });
}

export function removeGraphEdge(doc: BoardDoc, id: string, edge: number): BoardDoc {
  const el = findElement(doc, id);
  if (el?.type !== 'graph' || edge < 0 || edge >= el.edges.length) return doc;
  return updateElement<ElementOf<'graph'>>(doc, id, { edges: el.edges.filter((_, i) => i !== edge) });
}

/** 改一條邊：權重（空字串就拿掉）、標記成走過 */
export function updateGraphEdge(doc: BoardDoc, id: string, edge: number, patch: { w?: string; mark?: boolean }): BoardDoc {
  const el = findElement(doc, id);
  if (el?.type !== 'graph' || edge < 0 || edge >= el.edges.length) return doc;
  const edges = el.edges.map((e, i) => {
    if (i !== edge) return e;
    const next = { ...e, ...patch };
    if (!next.w) delete next.w;
    if (!next.mark) delete next.mark;
    return next;
  });
  return updateElement<ElementOf<'graph'>>(doc, id, { edges });
}

export function setGraphColor(doc: BoardDoc, id: string, index: number, color: CellColor | null): BoardDoc {
  const el = findElement(doc, id);
  if (el?.type !== 'graph' || index < 0 || index >= el.nodes.length) return doc;
  const colors = el.nodes.map((_, i) => (i === index ? color : (el.colors?.[i] ?? null)));
  return updateElement<ElementOf<'graph'>>(doc, id, { colors: graphColors(colors, el.nodes.length) });
}

/** 有向、無向互換；改成無向時，兩個方向都有的邊只留一條 */
export function setDirected(doc: BoardDoc, id: string, directed: boolean): BoardDoc {
  const el = findElement(doc, id);
  if (el?.type !== 'graph') return doc;
  if (directed) return updateElement<ElementOf<'graph'>>(doc, id, { directed: true });
  const seen = new Set<string>();
  const edges = el.edges.filter((e) => {
    const key = e.a < e.b ? `${e.a}-${e.b}` : `${e.b}-${e.a}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return updateElement<ElementOf<'graph'>>(doc, id, { directed: undefined, edges });
}

// ---------- 遞迴樹 ----------

/** 遞迴樹的節點是圓角長方形，寬度跟著字變；左右的留白要放得下 CSS 的 padding 和框線 */
export const REC_H = 32;
export const REC_FONT = 14;
const REC_MIN_W = 40;
const REC_PAD = 24;
/** 節點上的字和回傳值之間隔一條線，兩邊各留一點 */
const REC_RET_GAP = 14;
/** 兄弟子樹之間至少隔多遠 */
const REC_GAP = 14;
/** 上下兩層節點中心的距離；中間寫得下邊上的字 */
export const REC_LEVEL = 72;
export const REC_MAX_NODES = 63;
export const REC_MAX_DEPTH = 8;

export type RecursionNode = ElementOf<'recursion'>['nodes'][number];

/** 估計等寬字的寬度：中日韓字元算一個字高，其他算 0.6 個 */
export function monoWidth(value: string, size: number): number {
  let width = 0;
  for (const ch of value) width += ch.charCodeAt(0) > 0x2e80 ? size : size * 0.6;
  return width;
}

/** 節點的寬度：字，有回傳值時再加上回傳值 */
export function recNodeWidth(node: RecursionNode): number {
  const ret = node.ret ? monoWidth(node.ret, REC_FONT) + REC_RET_GAP : 0;
  return Math.max(REC_MIN_W, Math.ceil(monoWidth(node.text, REC_FONT) + ret + REC_PAD));
}

/** 每個節點的子節點，由左到右 */
export function recursionChildren(el: ElementOf<'recursion'>): number[][] {
  const children = el.nodes.map((): number[] => []);
  el.nodes.forEach((node, i) => {
    if (i > 0 && node.parent >= 0 && node.parent < i) children[node.parent].push(i);
  });
  return children;
}

/** 這個節點和它底下的所有呼叫，依呼叫的順序 */
export function recursionSubtree(el: ElementOf<'recursion'>, index: number): number[] {
  const children = recursionChildren(el);
  const out: number[] = [];
  const visit = (i: number) => {
    out.push(i);
    children[i].forEach(visit);
  };
  if (index >= 0 && index < el.nodes.length) visit(index);
  return out;
}

/** 呼叫的順序（前序走訪）：DFS 一路走下去的順序 */
export function recursionPreorder(el: ElementOf<'recursion'>): number[] {
  return recursionSubtree(el, 0);
}

function recursionDepth(el: ElementOf<'recursion'>, index: number): number {
  let depth = 0;
  for (let i = index; i > 0; i = el.nodes[i].parent) depth += 1;
  return depth;
}

export interface RecursionLayout {
  /** 每個節點的中心，相對於元件左上角 */
  centers: Map<number, Point>;
  widths: number[];
  w: number;
  h: number;
}

/**
 * 由上往下排：每個子樹佔一段寬度，子樹之間留一點空，父節點放在第一個和最後一個子節點的正中間。
 * 字比較長的節點會把它那一段撐寬，不會跟旁邊的疊在一起。
 */
export function recursionLayout(el: ElementOf<'recursion'>): RecursionLayout {
  const children = recursionChildren(el);
  const widths = el.nodes.map(recNodeWidth);
  const span = el.nodes.map(() => 0);
  const gaps = (kids: number[]) => REC_GAP * Math.max(0, kids.length - 1);
  const measure = (i: number): number => {
    const kids = children[i];
    span[i] = Math.max(widths[i], kids.reduce((sum, k) => sum + measure(k), 0) + gaps(kids));
    return span[i];
  };
  measure(0);
  const centers = new Map<number, Point>();
  let deepest = 0;
  const place = (i: number, left: number, depth: number) => {
    deepest = Math.max(deepest, depth);
    const kids = children[i];
    let x = left + span[i] / 2;
    if (kids.length > 0) {
      let start = left + (span[i] - kids.reduce((sum, k) => sum + span[k], 0) - gaps(kids)) / 2;
      for (const k of kids) {
        place(k, start, depth + 1);
        start += span[k] + REC_GAP;
      }
      const middle = (centers.get(kids[0])!.x + centers.get(kids[kids.length - 1])!.x) / 2;
      x = Math.min(Math.max(middle, left + widths[i] / 2), left + span[i] - widths[i] / 2);
    }
    centers.set(i, { x: Math.round(x), y: TREE_TOP + depth * REC_LEVEL + REC_H / 2 });
  };
  place(0, 0, 0);
  return { centers, widths, w: Math.max(REC_MIN_W, span[0]), h: TREE_TOP + deepest * REC_LEVEL + REC_H };
}

/** 被剪掉的節點和它底下的呼叫（畫成淡的） */
export function prunedNodes(el: ElementOf<'recursion'>): Set<number> {
  const out = new Set<number>();
  el.nodes.forEach((node, i) => {
    if (node.cut || (i > 0 && out.has(node.parent))) out.add(i);
  });
  return out;
}

/** 重複的呼叫依第一次出現的順序輪流用這些顏色；灰色不用，免得跟剪掉的枝搞混 */
const REPEAT_COLORS: CellColor[] = ['yellow', 'blue', 'green', 'purple', 'red'];

/** 字一樣、出現兩次以上的呼叫標同一個顏色；沒開「標出重複」時全部是 null */
export function repeatColors(el: ElementOf<'recursion'>): (CellColor | null)[] {
  const out = el.nodes.map((): CellColor | null => null);
  if (!el.repeats) return out;
  const counts = new Map<string, number>();
  for (const node of el.nodes) {
    const key = node.text.trim();
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const assigned = new Map<string, CellColor>();
  for (const i of recursionPreorder(el)) {
    const key = el.nodes[i].text.trim();
    if ((counts.get(key) ?? 0) < 2) continue;
    if (!assigned.has(key)) assigned.set(key, REPEAT_COLORS[assigned.size % REPEAT_COLORS.length]);
    out[i] = assigned.get(key)!;
  }
  return out;
}

export type RecursionDirection = 'up' | 'down' | 'prev' | 'next';

/** 回到呼叫者、走到第一個子呼叫，或依呼叫的順序往前往後走一步；走不過去是 null */
export function recursionStep(el: ElementOf<'recursion'>, index: number, dir: RecursionDirection): number | null {
  if (index < 0 || index >= el.nodes.length) return null;
  if (dir === 'up') return index === 0 ? null : el.nodes[index].parent;
  if (dir === 'down') return recursionChildren(el)[index][0] ?? null;
  const order = recursionPreorder(el);
  return order[order.indexOf(index) + (dir === 'next' ? 1 : -1)] ?? null;
}

/** 吸附在遞迴樹上的指標：用方向鍵沿著呼叫的順序走 */
export function stepRecursionPointer(doc: BoardDoc, id: string, dir: RecursionDirection): BoardDoc {
  return mapElement(doc, id, (el) => {
    if (el.type !== 'pointer' || !el.attach) return el;
    const target = findElement(doc, el.attach.id);
    if (target?.type !== 'recursion') return el;
    const index = recursionStep(target, el.attach.index, dir);
    return index === null ? el : { ...el, attach: { ...el.attach, index } };
  });
}

/** 吸附在這棵遞迴樹上的指標，依新的位置移動；fn 回傳 null 的指標留在原本畫面上的位置 */
function remapRecursionPointers(before: BoardDoc, after: BoardDoc, id: string, fn: (index: number) => number | null): BoardDoc {
  return {
    ...after,
    elements: after.elements.map((p) => {
      if (p.type !== 'pointer' || p.attach?.id !== id) return p;
      const index = fn(p.attach.index);
      if (index !== null) return { ...p, attach: { ...p.attach, index } };
      const at = pointerPosition(before, p);
      return { ...p, x: Math.round(at.x), y: Math.round(at.y), attach: undefined };
    }),
  };
}

/**
 * 在 parent 底下最右邊加一個呼叫（字是空的，等著輸入）；滿了或超過 8 層就不加。
 * 新節點排在 parent 整個子樹的後面，存的順序維持呼叫的順序。回傳新節點的位置
 */
export function addRecursionChild(doc: BoardDoc, id: string, parent: number): { doc: BoardDoc; index: number } | null {
  const el = findElement(doc, id);
  if (el?.type !== 'recursion' || parent < 0 || parent >= el.nodes.length || el.nodes.length >= REC_MAX_NODES) return null;
  if (recursionDepth(el, parent) + 1 >= REC_MAX_DEPTH) return null;
  const at = Math.max(...recursionSubtree(el, parent)) + 1;
  const shift = (i: number) => (i >= at ? i + 1 : i);
  const nodes = [
    ...el.nodes.slice(0, at),
    { text: '', parent },
    ...el.nodes.slice(at).map((node) => ({ ...node, parent: shift(node.parent) })),
  ];
  const next = updateElement<ElementOf<'recursion'>>(doc, id, { nodes });
  return { doc: remapRecursionPointers(doc, next, id, shift), index: at };
}

/** 刪掉這個呼叫連同底下的呼叫；根節點不刪。後面的往前遞補，指標跟著；指著被刪節點的留在原地 */
export function deleteRecursionNode(doc: BoardDoc, id: string, index: number): BoardDoc {
  const el = findElement(doc, id);
  if (el?.type !== 'recursion' || index <= 0 || index >= el.nodes.length) return doc;
  const gone = new Set(recursionSubtree(el, index));
  const kept = new Map<number, number>();
  el.nodes.forEach((_, i) => {
    if (!gone.has(i)) kept.set(i, kept.size);
  });
  const nodes = el.nodes.filter((_, i) => !gone.has(i)).map((node) => (node.parent < 0 ? node : { ...node, parent: kept.get(node.parent)! }));
  const next = updateElement<ElementOf<'recursion'>>(doc, id, { nodes });
  return remapRecursionPointers(doc, next, id, (i) => kept.get(i) ?? null);
}

export interface RecursionPatch {
  text?: string;
  edge?: string;
  ret?: string;
  cut?: boolean;
  color?: CellColor | null;
}

/** 改一個呼叫：字、邊上的字、回傳值、剪枝、底色；空字串、false 和 null 就拿掉那一項 */
export function updateRecursionNode(doc: BoardDoc, id: string, index: number, patch: RecursionPatch): BoardDoc {
  const el = findElement(doc, id);
  if (el?.type !== 'recursion' || index < 0 || index >= el.nodes.length) return doc;
  const nodes = el.nodes.map((node, i) => {
    if (i !== index) return node;
    const next: Record<string, unknown> = { ...node, ...patch };
    for (const key of ['edge', 'ret', 'cut', 'color']) if (!next[key]) delete next[key];
    return next as RecursionNode;
  });
  return updateElement<ElementOf<'recursion'>>(doc, id, { nodes });
}

/** 開關「標出重複的呼叫」 */
export function setRepeats(doc: BoardDoc, id: string, on: boolean): BoardDoc {
  const el = findElement(doc, id);
  if (el?.type !== 'recursion') return doc;
  return updateElement<ElementOf<'recursion'>>(doc, id, { repeats: on || undefined });
}

// ---------- 程式碼框 ----------

/** 程式碼框的排版（跟 CSS 一樣）：上面一條標題列，左邊行號，每行固定高度、不換行 */
export const CODE_FONT = 13;
export const CODE_LINE_H = 20;
export const CODE_HEAD_H = 28;
export const CODE_GUTTER_W = 40;
export const CODE_PAD_Y = 8;
const CODE_PAD_R = 14;
const CODE_MIN_W = 220;
const CODE_MAX_W = 880;

/** 程式碼框的大小跟著內容：寬度放得下最長的一行（tab 算 4 格），高度是行數 */
export function codeSize(el: ElementOf<'text'>): { w: number; h: number } {
  const lines = codeLines(el);
  const longest = Math.round(Math.max(0, ...lines.map((line) => monoWidth(line.replace(/\t/g, '    '), CODE_FONT))));
  return {
    w: Math.min(CODE_MAX_W, Math.max(CODE_MIN_W, longest + CODE_GUTTER_W + CODE_PAD_R + 2)),
    h: CODE_HEAD_H + CODE_PAD_Y * 2 + lines.length * CODE_LINE_H + 2,
  };
}

export function codeLines(el: ElementOf<'text'>): string[] {
  return el.text.split('\n');
}

function isBlank(line: string | undefined): boolean {
  return !line || !line.trim();
}

/** 第一個不是空白的行；整段都是空白就是第 0 行 */
export function firstCodeLine(el: ElementOf<'text'>): number {
  return Math.max(0, codeLines(el).findIndex((line) => !isBlank(line)));
}

/** 往下或往上一行，跳過空白行；走不過去就停在原地 */
export function nextCodeLine(el: ElementOf<'text'>, dir: 'next' | 'prev'): number {
  const lines = codeLines(el);
  const from = Math.min(el.line ?? 0, lines.length - 1);
  const step = dir === 'next' ? 1 : -1;
  for (let i = from + step; i >= 0 && i < lines.length; i += step) if (!isBlank(lines[i])) return i;
  return from;
}

/** 開始逐行追蹤（停在第一行有程式的地方）或結束追蹤 */
export function setCodeTracing(doc: BoardDoc, id: string, on: boolean): BoardDoc {
  const el = findElement(doc, id);
  if (el?.type !== 'text' || el.variant !== 'code') return doc;
  return updateElement<ElementOf<'text'>>(doc, id, { line: on ? firstCodeLine(el) : undefined });
}

/**
 * 走到第 line 行。要記錄的話先把目前的畫面存成一步：標著剛執行完的那一行，
 * 變數、陣列也是執行完的樣子，這樣播放時每一步都是「這一行做了什麼」。
 */
export function traceCodeTo(doc: BoardDoc, id: string, line: number, record: boolean): BoardDoc {
  const el = findElement(doc, id);
  if (el?.type !== 'text' || el.line === undefined) return doc;
  const to = Math.min(Math.max(0, line), codeLines(el).length - 1, 399);
  if (to === el.line) return doc;
  const saved = record ? captureStep(doc, newStepId(doc)) : doc;
  return updateElement<ElementOf<'text'>>(saved, id, { line: to });
}

// ---------- 區間 ----------

export const INTERVALS_MAX = 30;
/** 數線左右留的空間，最左邊的刻度數字才不會被切掉 */
const IV_PAD = 14;
/** 數線那一列（刻度數字和線）的高度 */
export const IV_AXIS_H = 30;
/** 每個區間一列 */
export const IV_ROW_H = 26;
export const IV_BAR_H = 14;
/** 區間右邊寫 [1,3] 的空間 */
const IV_LABEL_W = 72;
/** 掃描線下面寫「進行中幾個」的空間 */
export const IV_SWEEP_H = 26;
/** 一個單位畫多寬；整條數線限制在這個範圍內 */
const IV_UNIT = 32;
const IV_MIN_W = 240;
const IV_MAX_W = 560;

export type Interval = ElementOf<'intervals'>['items'][number];

/** 刻度的間隔：1、2、5 乘上 10 的次方，整條數線大約八、九個刻度 */
export function niceStep(span: number): number {
  const rough = Math.max(span, 1e-9) / 8;
  const power = 10 ** Math.floor(Math.log10(rough));
  const k = rough / power;
  return (k < 1.5 ? 1 : k < 3.5 ? 2 : k < 7.5 ? 5 : 10) * power;
}

/** 數字寫短一點：整數照寫，小數最多兩位 */
export function formatValue(v: number): string {
  return Number.isInteger(v) ? String(v) : String(Math.round(v * 100) / 100);
}

export function intervalText(item: Interval): string {
  return `[${formatValue(item.a)},${formatValue(item.b)}]`;
}

export interface IntervalsLayout {
  lo: number;
  hi: number;
  step: number;
  ticks: number[];
  /** 數線上的值在元件裡的 x */
  x: (v: number) => number;
  /** 第一列區間的上緣 */
  rowsTop: number;
  w: number;
  h: number;
}

/** 數線的範圍對齊刻度，剛好包住所有區間（和掃描線）；沒有區間時是 0 到 10 */
export function intervalsLayout(el: ElementOf<'intervals'>): IntervalsLayout {
  const values = el.items.flatMap((item) => [item.a, item.b]).concat(el.sweep === undefined ? [] : [el.sweep]);
  const min = values.length > 0 ? Math.min(...values) : 0;
  const max = values.length > 0 ? Math.max(...values) : 10;
  // 端點都是整數時不標半格（1.5、2.5）：題目裡沒有這些值，只會多出一排用不到的刻度
  const whole = values.every(Number.isInteger);
  const step = whole ? Math.max(1, niceStep(max - min)) : niceStep(max - min);
  const lo = Math.floor(min / step) * step;
  const hi = Math.max(lo + step, Math.ceil(max / step) * step);
  const width = Math.min(IV_MAX_W, Math.max(IV_MIN_W, (hi - lo) * IV_UNIT));
  const scale = width / (hi - lo);
  const ticks: number[] = [];
  for (let v = lo; v <= hi + step / 2; v += step) ticks.push(Math.round(v / step) * step);
  const rowsTop = LABEL_H + IV_AXIS_H;
  return {
    lo,
    hi,
    step,
    ticks,
    x: (v) => IV_PAD + (v - lo) * scale,
    rowsTop,
    w: IV_PAD + width + IV_LABEL_W,
    h: rowsTop + Math.max(1, el.items.length) * IV_ROW_H + (el.sweep === undefined ? 0 : IV_SWEEP_H) + 4,
  };
}

/** 掃描線會停的地方：所有（沒被移除的）區間的起點和終點，由小到大 */
export function intervalEvents(el: ElementOf<'intervals'>): number[] {
  const points = el.items.filter((item) => !item.removed).flatMap((item) => [item.a, item.b]);
  return [...new Set(points)].sort((p, q) => p - q);
}

/** 掃描線在 t 時有幾個區間正在進行：起點算、終點不算，[1,5] 和 [5,8] 不會同時進行（會議室） */
export function activeAt(el: ElementOf<'intervals'>, t: number): number {
  return el.items.filter((item) => !item.removed && item.a <= t && t < item.b).length;
}

/** 兩個區間重疊（端點碰到也算，[1,4] 和 [4,5] 可以合併） */
export function intervalsOverlap(p: Interval, q: Interval): boolean {
  return p.a <= q.b && q.a <= p.b;
}

/** 依起點排序（起點一樣看終點）：合併區間、移除最少區間的第一步 */
export function sortIntervals(doc: BoardDoc, id: string): BoardDoc {
  const el = findElement(doc, id);
  if (el?.type !== 'intervals') return doc;
  const items = [...el.items].sort((p, q) => p.a - q.a || p.b - q.b);
  return updateElement<ElementOf<'intervals'>>(doc, id, { items });
}

/** 這個區間和下一列的重疊時，可以合併成一個 */
export function canMergeNext(el: ElementOf<'intervals'>, index: number): boolean {
  const p = el.items[index];
  const q = el.items[index + 1];
  return !!p && !!q && intervalsOverlap(p, q);
}

/** 把下一列併進這一列：[min 起點, max 終點]，顏色留這一列的 */
export function mergeWithNext(doc: BoardDoc, id: string, index: number): BoardDoc {
  const el = findElement(doc, id);
  if (el?.type !== 'intervals' || !canMergeNext(el, index)) return doc;
  const p = el.items[index];
  const q = el.items[index + 1];
  const merged: Interval = { ...p, a: Math.min(p.a, q.a), b: Math.max(p.b, q.b) };
  delete merged.removed;
  const items = [...el.items.slice(0, index), merged, ...el.items.slice(index + 2)];
  return updateElement<ElementOf<'intervals'>>(doc, id, { items });
}

export interface IntervalPatch {
  a?: number;
  b?: number;
  color?: CellColor | null;
  removed?: boolean;
}

/** 改一個區間：起點、終點（反了就對調）、底色、標成移除；null 和 false 就拿掉 */
export function updateInterval(doc: BoardDoc, id: string, index: number, patch: IntervalPatch): BoardDoc {
  const el = findElement(doc, id);
  if (el?.type !== 'intervals' || !el.items[index]) return doc;
  const items = el.items.map((item, i) => {
    if (i !== index) return item;
    const next: Record<string, unknown> = { ...item, ...patch };
    for (const key of ['color', 'removed']) if (!next[key]) delete next[key];
    const a = Math.min(next.a as number, next.b as number);
    const b = Math.max(next.a as number, next.b as number);
    return { ...next, a, b } as Interval;
  });
  return updateElement<ElementOf<'intervals'>>(doc, id, { items });
}

/** 在最後加一個區間，接在目前最右邊的後面；回傳新區間的位置 */
export function addInterval(doc: BoardDoc, id: string): { doc: BoardDoc; index: number } | null {
  const el = findElement(doc, id);
  if (el?.type !== 'intervals' || el.items.length >= INTERVALS_MAX) return null;
  const end = el.items.length > 0 ? Math.max(...el.items.map((item) => item.b)) : 0;
  const items = [...el.items, { a: end + 1, b: end + 3 }];
  return { doc: updateElement<ElementOf<'intervals'>>(doc, id, { items }), index: items.length - 1 };
}

export function deleteInterval(doc: BoardDoc, id: string, index: number): BoardDoc {
  const el = findElement(doc, id);
  if (el?.type !== 'intervals' || !el.items[index]) return doc;
  return updateElement<ElementOf<'intervals'>>(doc, id, { items: el.items.filter((_, i) => i !== index) });
}

/** 打開或關掉掃描線；打開時放在第一個起點 */
export function toggleSweep(doc: BoardDoc, id: string): BoardDoc {
  const el = findElement(doc, id);
  if (el?.type !== 'intervals') return doc;
  return updateElement<ElementOf<'intervals'>>(doc, id, { sweep: el.sweep === undefined ? (intervalEvents(el)[0] ?? 0) : undefined });
}

/** 掃描線移到下一個或上一個起點、終點 */
export function stepSweep(doc: BoardDoc, id: string, dir: 'next' | 'prev'): BoardDoc {
  const el = findElement(doc, id);
  if (el?.type !== 'intervals' || el.sweep === undefined) return doc;
  const events = intervalEvents(el);
  const t = el.sweep;
  const to = dir === 'next' ? events.find((v) => v > t) : [...events].reverse().find((v) => v < t);
  return to === undefined ? doc : updateElement<ElementOf<'intervals'>>(doc, id, { sweep: to });
}

// ---------- DP 表 ----------

/** 欄旁邊標字的那一列有多高、列旁邊標字的那一欄有多寬 */
export const DP_HEAD_H = 22;
export const DP_HEAD_W = 26;
/** 一維的 DP 表在格子下面畫弧線箭頭 */
export const DP_ARC_H = 32;
export const DP_MAX_ROWS = 26;
export const DP_MAX_COLS = 30;

export type DpDeps = NonNullable<ElementOf<'dp'>['deps']>;
export interface DpCell {
  r: number;
  c: number;
}

/** 一維、二維各自可以選的相依關係（下拉選單的順序） */
export const DP_DEPS_1D: DpDeps[] = ['prev1', 'prev2', 'before', 'steps'];
export const DP_DEPS_2D: DpDeps[] = ['upLeft', 'upLeftDiag', 'diag', 'upDiag', 'downLeft'];

/** 相依關係寫成算式，兩種語言都一樣 */
export const DP_DEP_FORMULAS: Record<DpDeps, string> = {
  prev1: 'dp[i-1]',
  prev2: 'dp[i-1], dp[i-2]',
  before: 'dp[j], j < i',
  steps: 'dp[i-k]',
  upLeft: 'dp[i-1][j], dp[i][j-1]',
  upLeftDiag: 'dp[i-1][j], dp[i][j-1], dp[i-1][j-1]',
  diag: 'dp[i-1][j-1]',
  upDiag: 'dp[i-1][j], dp[i-1][j-1]',
  downLeft: 'dp[i+1][j-1]',
};

export function isDp1d(el: ElementOf<'dp'>): boolean {
  return el.cells.length === 1;
}

export interface DpLayout {
  rows: number;
  cols: number;
  /** 格子從哪裡開始（相對於元件左上角）：左邊是列的索引和字，上面是欄的索引和字 */
  left: number;
  top: number;
  w: number;
  h: number;
}

export function dpLayout(el: ElementOf<'dp'>): DpLayout {
  const rows = el.cells.length;
  const cols = el.cells[0]?.length ?? 1;
  const oneD = rows === 1;
  const left = oneD ? 0 : ROW_INDEX_W + (el.rowHead ? DP_HEAD_W : 0);
  const top = LABEL_H + INDEX_H + (el.colHead ? DP_HEAD_H : 0);
  return { rows, cols, left, top, w: left + cols * CELL, h: top + rows * CELL + (oneD ? DP_ARC_H : 0) };
}

/** 第 r 列第 c 欄的格子（相對於元件左上角） */
export function dpCellRect(el: ElementOf<'dp'>, cell: DpCell): Rect {
  const { left, top } = dpLayout(el);
  return { x: left + cell.c * CELL, y: top + cell.r * CELL, w: CELL, h: CELL };
}

/** 畫面上每一格的編號（data-cell）：一列一列往下數 */
export function dpIndex(el: ElementOf<'dp'>, cell: DpCell): number {
  return cell.r * (el.cells[0]?.length ?? 1) + cell.c;
}

export function dpCellAt(el: ElementOf<'dp'>, index: number): DpCell {
  const cols = el.cells[0]?.length ?? 1;
  return { r: Math.floor(index / cols), c: index % cols };
}

/** 一維寫成 dp[i]，二維寫成 dp[i][j] */
export function dpName(el: ElementOf<'dp'>, cell: DpCell): string {
  return isDp1d(el) ? `dp[${cell.c}]` : `dp[${cell.r}][${cell.c}]`;
}

/** 這一格從哪幾格算來；超出表格的不算 */
export function dpDependencies(el: ElementOf<'dp'>, cell: DpCell): DpCell[] {
  const { rows, cols } = dpLayout(el);
  const { r, c } = cell;
  let out: DpCell[];
  switch (el.deps) {
    case 'prev1':
      out = [{ r, c: c - 1 }];
      break;
    case 'prev2':
      out = [{ r, c: c - 1 }, { r, c: c - 2 }];
      break;
    case 'before':
      out = Array.from({ length: c }, (_, k) => ({ r, c: k }));
      break;
    case 'steps':
      out = (el.steps ?? []).map((k) => ({ r, c: c - k }));
      break;
    case 'upLeft':
      out = [{ r: r - 1, c }, { r, c: c - 1 }];
      break;
    case 'upLeftDiag':
      out = [{ r: r - 1, c }, { r, c: c - 1 }, { r: r - 1, c: c - 1 }];
      break;
    case 'diag':
      out = [{ r: r - 1, c: c - 1 }];
      break;
    case 'upDiag':
      out = [{ r: r - 1, c }, { r: r - 1, c: c - 1 }];
      break;
    case 'downLeft':
      out = [{ r: r + 1, c: c - 1 }];
      break;
    default:
      out = [];
  }
  return out.filter((d) => d.r >= 0 && d.r < rows && d.c >= 0 && d.c < cols);
}

/** 填表的順序：一列一列由左到右，order 是 up 時從最下面一列往上 */
export function dpOrder(el: ElementOf<'dp'>): DpCell[] {
  const { rows, cols } = dpLayout(el);
  const out: DpCell[] = [];
  for (let k = 0; k < rows; k += 1) {
    const r = el.order === 'up' ? rows - 1 - k : k;
    for (let c = 0; c < cols; c += 1) out.push({ r, c });
  }
  return out;
}

function sameCell(a: DpCell | undefined, b: DpCell): boolean {
  return !!a && a.r === b.r && a.c === b.c;
}

/**
 * 從 from 那一格指到正在填的那一格的箭頭（SVG 路徑，相對於元件左上角）。
 * 一維的畫成格子下面的弧線；二維的是直線，從那一格裡面出發、停在正在填的格子邊上。
 */
export function dpArrowPath(el: ElementOf<'dp'>, from: DpCell, to: DpCell): string {
  const a = dpCellRect(el, from);
  const b = dpCellRect(el, to);
  if (isDp1d(el)) {
    const y = a.y + CELL + 2;
    const x1 = a.x + CELL / 2;
    const x2 = b.x + CELL / 2;
    const dip = Math.min(DP_ARC_H - 6, 8 + Math.abs(to.c - from.c) * 5);
    return `M${x1} ${y}Q${(x1 + x2) / 2} ${y + dip * 2} ${x2 + (x1 < x2 ? -4 : 4)} ${y + 1}`;
  }
  const ax = a.x + CELL / 2;
  const ay = a.y + CELL / 2;
  const bx = b.x + CELL / 2;
  const by = b.y + CELL / 2;
  const d = Math.hypot(bx - ax, by - ay) || 1;
  const ux = (bx - ax) / d;
  const uy = (by - ay) / d;
  // 中心到格子邊緣的距離（斜的比較遠）
  const edge = CELL / 2 / Math.max(Math.abs(ux), Math.abs(uy));
  return `M${ax + ux * edge * 0.35} ${ay + uy * edge * 0.35}L${bx - ux * (edge + 1)} ${by - uy * (edge + 1)}`;
}

/** 依填表的順序往前或往後一格；還沒選格子時從第一格開始 */
export function dpStep(el: ElementOf<'dp'>, dir: 'next' | 'prev'): DpCell | null {
  const order = dpOrder(el);
  const at = order.findIndex((cell) => sameCell(el.at, cell));
  if (at < 0) return order[0] ?? null;
  return order[at + (dir === 'next' ? 1 : -1)] ?? null;
}

/** 照填表的順序，目前這格之後第一個還沒填的格子；都填好了是 null */
export function dpNextEmpty(el: ElementOf<'dp'>): DpCell | null {
  const order = dpOrder(el);
  const at = order.findIndex((cell) => sameCell(el.at, cell));
  return order.slice(at + 1).find((cell) => !el.cells[cell.r][cell.c]) ?? null;
}

/** 把正在填的格子移到 cell；超出表格就停在邊上 */
export function setDpCursor(doc: BoardDoc, id: string, cell: DpCell | undefined): BoardDoc {
  const el = findElement(doc, id);
  if (el?.type !== 'dp') return doc;
  if (!cell) return updateElement<ElementOf<'dp'>>(doc, id, { at: undefined });
  const { rows, cols } = dpLayout(el);
  const at = { r: Math.min(Math.max(0, cell.r), rows - 1), c: Math.min(Math.max(0, cell.c), cols - 1) };
  return sameCell(el.at, at) ? doc : updateElement<ElementOf<'dp'>>(doc, id, { at });
}

/** 用方向鍵上下左右移動正在填的格子 */
export function moveDpCursor(doc: BoardDoc, id: string, dr: number, dc: number): BoardDoc {
  const el = findElement(doc, id);
  if (el?.type !== 'dp') return doc;
  const from = el.at ?? { r: 0, c: 0 };
  return setDpCursor(doc, id, el.at ? { r: from.r + dr, c: from.c + dc } : from);
}

export function stepDpCursor(doc: BoardDoc, id: string, dir: 'next' | 'prev'): BoardDoc {
  const el = findElement(doc, id);
  if (el?.type !== 'dp') return doc;
  const next = dpStep(el, dir);
  return next ? setDpCursor(doc, id, next) : doc;
}

export function setDpValue(doc: BoardDoc, id: string, cell: DpCell, value: string): BoardDoc {
  const el = findElement(doc, id);
  if (el?.type !== 'dp' || !el.cells[cell.r] || el.cells[cell.r][cell.c] === undefined) return doc;
  const cells = el.cells.map((row, r) => (r === cell.r ? row.map((v, c) => (c === cell.c ? value : v)) : row));
  return updateElement<ElementOf<'dp'>>(doc, id, { cells });
}

/**
 * 改一格的值（陣列、堆疊、佇列、堆積、鏈結串列的格子，樹、圖、遞迴樹的節點；index 跟選取時一樣）。
 * 選了一格直接打字時先清空這一格，跟試算表一樣。不是這些元件或沒有這一格就不動
 */
export function setCellValue(doc: BoardDoc, id: string, index: number, value: string): BoardDoc {
  const el = findElement(doc, id);
  if (!el) return doc;
  const replace = <T,>(list: readonly T[], next: (old: T) => T) => list.map((v, i) => (i === index ? next(v) : v));
  switch (el.type) {
    case 'list':
    case 'graph':
      if (index < 0 || index >= (el.type === 'list' ? el.items : el.nodes).length) return doc;
      return el.type === 'list'
        ? updateElement<ElementOf<'list'>>(doc, id, { items: replace(el.items, () => value) })
        : updateElement<ElementOf<'graph'>>(doc, id, { nodes: replace(el.nodes, () => value) });
    case 'tree':
      if (el.nodes[index] == null) return doc;
      return updateElement<ElementOf<'tree'>>(doc, id, { nodes: replace(el.nodes, () => value) });
    case 'recursion':
      if (!el.nodes[index]) return doc;
      return updateElement<ElementOf<'recursion'>>(doc, id, { nodes: replace(el.nodes, (node) => ({ ...node, text: value })) });
    default:
      return doc;
  }
}

/**
 * 填正在填的那一格：寫進值；要記錄的話把這一刻存成一步（說明寫 dp[i][j] = 值，箭頭也一起存），
 * 再移到下一個還沒填的格子。
 */
export function fillDpCell(doc: BoardDoc, id: string, value: string, record: boolean): BoardDoc {
  const el = findElement(doc, id);
  if (el?.type !== 'dp' || !el.at) return doc;
  let next = setDpValue(doc, id, el.at, value);
  if (record) next = captureStep(next, newStepId(next), `${dpName(el, el.at)} = ${value}`);
  const filled = findElement(next, id) as ElementOf<'dp'>;
  const to = dpNextEmpty(filled);
  return to ? setDpCursor(next, id, to) : next;
}

/** 清掉所有的值，從第一格重新填；表格大小、旁邊的字和相依關係都留著 */
export function clearDpValues(doc: BoardDoc, id: string): BoardDoc {
  const el = findElement(doc, id);
  if (el?.type !== 'dp') return doc;
  const cells = el.cells.map((row) => row.map(() => ''));
  return updateElement<ElementOf<'dp'>>(doc, id, { cells, at: dpOrder({ ...el, cells })[0] });
}

/** 換相依關係；steps 是往回看幾格（只有 deps 是 steps 時用到） */
export function setDpDeps(doc: BoardDoc, id: string, deps: DpDeps | undefined, steps?: number[]): BoardDoc {
  const el = findElement(doc, id);
  if (el?.type !== 'dp') return doc;
  const clean = [...new Set((steps ?? el.steps ?? []).filter((k) => Number.isInteger(k) && k >= 1 && k <= 29))].sort((a, b) => a - b).slice(0, 6);
  return updateElement<ElementOf<'dp'>>(doc, id, { deps, steps: clean.length > 0 ? clean : undefined });
}

export function setDpOrder(doc: BoardDoc, id: string, order: 'down' | 'up'): BoardDoc {
  const el = findElement(doc, id);
  if (el?.type !== 'dp') return doc;
  return updateElement<ElementOf<'dp'>>(doc, id, { order: order === 'up' ? 'up' : undefined });
}

/** 加減一列或一欄（至少留一列一欄）；旁邊的字跟著加減，正在填的格子不會跑到表格外 */
export function resizeDp(doc: BoardDoc, id: string, axis: 'row' | 'col', delta: 1 | -1): BoardDoc {
  const el = findElement(doc, id);
  if (el?.type !== 'dp') return doc;
  const { rows, cols } = dpLayout(el);
  const nextRows = axis === 'row' ? Math.min(DP_MAX_ROWS, Math.max(1, rows + delta)) : rows;
  const nextCols = axis === 'col' ? Math.min(DP_MAX_COLS, Math.max(1, cols + delta)) : cols;
  if (nextRows === rows && nextCols === cols) return doc;
  const fit = (list: string[], length: number) => Array.from({ length }, (_, i) => list[i] ?? '');
  const cells = Array.from({ length: nextRows }, (_, r) => fit(el.cells[r] ?? [], nextCols));
  const at = el.at && { r: Math.min(el.at.r, nextRows - 1), c: Math.min(el.at.c, nextCols - 1) };
  return updateElement<ElementOf<'dp'>>(doc, id, {
    cells,
    rowHead: el.rowHead && fit(el.rowHead, nextRows),
    colHead: el.colHead && fit(el.colHead, nextCols),
    at,
  });
}

/** 表格加減一列或一欄，至少留一列一欄 */
export function resizeTable(doc: BoardDoc, id: string, axis: 'row' | 'col', delta: 1 | -1): BoardDoc {
  const el = findElement(doc, id);
  if (!el || el.type !== 'table') return doc;
  const cols = columns(el);
  let rows = el.rows.map((r) => [...r, ...Array<string>(cols - r.length).fill('')]);
  if (axis === 'row') {
    rows = delta > 0 ? [...rows, Array<string>(cols).fill('')].slice(0, 26) : rows.slice(0, Math.max(1, rows.length - 1));
  } else {
    rows = rows.map((r) => (delta > 0 ? [...r, ''].slice(0, 26) : r.slice(0, Math.max(1, r.length - 1))));
  }
  return updateElement<ElementOf<'table'>>(doc, id, { rows });
}

// ---------- 箭頭與筆跡 ----------

export type ArrowEnd = ElementOf<'arrow'>['from'];

/** 從中心往目標的方向，找出碰到元件邊緣的點；樹和圖的節點是圓形 */
function edgePoint(rect: Rect, round: boolean, toward: Point): Point {
  const cx = rect.x + rect.w / 2;
  const cy = rect.y + rect.h / 2;
  const dx = toward.x - cx;
  const dy = toward.y - cy;
  if (dx === 0 && dy === 0) return { x: cx, y: cy };
  if (round) {
    const t = 1 / Math.hypot(dx / (rect.w / 2), dy / (rect.h / 2));
    return { x: cx + dx * t, y: cy + dy * t };
  }
  const scale = Math.min(dx === 0 ? Infinity : rect.w / 2 / Math.abs(dx), dy === 0 ? Infinity : rect.h / 2 / Math.abs(dy));
  return { x: cx + dx * scale, y: cy + dy * scale };
}

/** 箭頭可以接的格子：跟指標一樣，陣列類和鏈結串列的格子、二元樹、圖、遞迴樹的節點（堆積只畫樹時是樹的節點） */
export function cellBox(el: BoardElement, index: number): { rect: Rect; round: boolean } | null {
  if (!holdsPointers(el)) return null;
  if (el.type === 'list' && !heapTreeOnly(el)) {
    return index < el.items.length ? { rect: cellRect(el, index), round: false } : null;
  }
  const center = nodeCenters(el).get(index);
  if (!center) return null;
  if (el.type === 'recursion') {
    const w = recursionLayout(el).widths[index] ?? REC_H;
    return { rect: { x: el.x + center.x - w / 2, y: el.y + center.y - REC_H / 2, w, h: REC_H }, round: false };
  }
  return { rect: { x: el.x + center.x - TREE_D / 2, y: el.y + center.y - TREE_D / 2, w: TREE_D, h: TREE_D }, round: true };
}

/** 箭頭一端對著的東西：一個點，或元件（某一格）的方框 */
function arrowTarget(doc: BoardDoc, end: ArrowEnd, sizes?: Sizes): { point: Point; rect: Rect | null; round: boolean } | null {
  if (!('id' in end)) return { point: end, rect: null, round: false };
  const el = findElement(doc, end.id);
  if (!el || !isPlaced(el)) return null;
  // 接的那一格被刪掉了：改接整個元件
  const cell = end.cell === undefined ? null : cellBox(el, end.cell);
  const rect = cell?.rect ?? rectOf(doc, el, sizes);
  const round = cell ? cell.round : (el.type === 'node' && el.variant !== 'list') || (el.type === 'shape' && el.variant === 'ellipse');
  return { point: { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 }, rect, round };
}

/** 兩端連線的中點，和往左邊的單位法向量（拉彎的方向）；兩端重疊時法向量是 0 */
function arrowChord(from: Point, to: Point): { mid: Point; normal: Point } {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const length = Math.hypot(dx, dy);
  return { mid: { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 }, normal: length === 0 ? { x: 0, y: 0 } : { x: dy / length, y: -dx / length } };
}

export interface ArrowShape {
  start: Point;
  end: Point;
  /** 彎的時候是二次曲線的控制點；直的是 null */
  control: Point | null;
  /** 曲線正中間：拉彎的把手放這裡 */
  apex: Point;
}

/**
 * 箭頭的形狀：連在元件上的那一端停在元件（那一格）的邊緣。彎的箭頭是二次曲線，
 * 控制點在連線中點往法向量 2 × bend 的地方，曲線正中間就離中點 bend。元件不見了就回傳 null
 */
export function arrowShape(doc: BoardDoc, arrow: ElementOf<'arrow'>, sizes?: Sizes): ArrowShape | null {
  const from = arrowTarget(doc, arrow.from, sizes);
  const to = arrowTarget(doc, arrow.to, sizes);
  if (!from || !to) return null;
  const { mid, normal } = arrowChord(from.point, to.point);
  const bend = arrow.bend ?? 0;
  const control = bend === 0 ? null : { x: mid.x + normal.x * 2 * bend, y: mid.y + normal.y * 2 * bend };
  // 彎的箭頭從元件邊緣朝控制點出去，才不會先穿過元件
  const start = from.rect ? edgePoint(from.rect, from.round, control ?? to.point) : from.point;
  const end = to.rect ? edgePoint(to.rect, to.round, control ?? from.point) : to.point;
  const apex = control
    ? { x: (start.x + 2 * control.x + end.x) / 4, y: (start.y + 2 * control.y + end.y) / 4 }
    : { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
  return { start, end, control, apex };
}

/** 畫箭頭的 SVG path：直的是一條線，彎的是二次曲線 */
export function arrowPath(shape: ArrowShape): string {
  const { start, end, control } = shape;
  return control ? `M${start.x} ${start.y}Q${control.x} ${control.y} ${end.x} ${end.y}` : `M${start.x} ${start.y}L${end.x} ${end.y}`;
}

/** 彎的箭頭拆成幾段直線來算點到了沒有、佔多大 */
const CURVE_SEGMENTS = 16;

/** 箭頭沿線的點（直的是兩端，彎的是曲線上的一串點）；元件不見了就回傳 null */
export function arrowPoints(doc: BoardDoc, arrow: ElementOf<'arrow'>, sizes?: Sizes): Point[] | null {
  const shape = arrowShape(doc, arrow, sizes);
  if (!shape) return null;
  const { start, end, control } = shape;
  if (!control) return [start, end];
  return Array.from({ length: CURVE_SEGMENTS + 1 }, (_, i) => {
    const t = i / CURVE_SEGMENTS;
    const u = 1 - t;
    return { x: u * u * start.x + 2 * u * t * control.x + t * t * end.x, y: u * u * start.y + 2 * u * t * control.y + t * t * end.y };
  });
}

/** 小於這麼多就拉回直線，拉直不用對得很準 */
const STRAIGHT_SNAP = 8;

/**
 * 拖曲線中間的把手：從開始拖時的 bend 加上沿法向量拖了多遠。拖回接近直線時變回直的
 */
export function bendArrow(doc: BoardDoc, id: string, startBend: number, from: Point, to: Point, sizes?: Sizes): BoardDoc {
  const arrow = findElement(doc, id);
  if (arrow?.type !== 'arrow') return doc;
  const a = arrowTarget(doc, arrow.from, sizes);
  const b = arrowTarget(doc, arrow.to, sizes);
  if (!a || !b) return doc;
  const { normal } = arrowChord(a.point, b.point);
  const raw = Math.round(startBend + (to.x - from.x) * normal.x + (to.y - from.y) * normal.y);
  const bend = Math.abs(raw) < STRAIGHT_SNAP ? 0 : Math.max(-4000, Math.min(4000, raw));
  return updateElement<ElementOf<'arrow'>>(doc, id, { bend: bend === 0 ? undefined : bend });
}

/** 同一排格子之間的箭頭往上拱多高：至少越過名稱那一列（才點得到），太遠的不要拱太高 */
const ARC_MIN = 56;
const ARC_MAX = 160;
const ARC_RATIO = 0.35;

/**
 * 新畫的箭頭一開始彎不彎：同一個陣列（鏈結串列）的兩格之間拱在格子上面，
 * 直的會蓋住中間的格子、也點不到。其他的畫成直的
 */
export function autoBend(doc: BoardDoc, from: ArrowEnd, to: ArrowEnd, sizes?: Sizes): number | undefined {
  if (!('id' in from) || !('id' in to) || from.id !== to.id || from.cell === undefined || to.cell === undefined) return undefined;
  const el = findElement(doc, from.id);
  if (el?.type !== 'list' || heapTreeOnly(el)) return undefined;
  const a = arrowTarget(doc, from, sizes);
  const b = arrowTarget(doc, to, sizes);
  if (!a || !b) return undefined;
  const { normal } = arrowChord(a.point, b.point);
  if (normal.y === 0) return undefined;
  const height = Math.round(Math.min(ARC_MAX, Math.max(ARC_MIN, Math.hypot(b.point.x - a.point.x, b.point.y - a.point.y) * ARC_RATIO)));
  // 往上（y 變小）的那一邊
  return normal.y < 0 ? height : -height;
}

/** 箭頭、直線和框框換成虛線或實線；其他元件不受影響 */
export function setDashed(doc: BoardDoc, ids: ReadonlySet<string>, dashed: boolean): BoardDoc {
  return {
    ...doc,
    elements: doc.elements.map((el) =>
      ids.has(el.id) && (el.type === 'arrow' || el.type === 'shape') ? ({ ...el, dash: dashed ? true : undefined } as BoardElement) : el,
    ),
  };
}

/** 點到 at 的時候，箭頭可以接在哪：元件的某一格（陣列的格子、樹或圖的節點），或整個元件 */
export function arrowEndAt(doc: BoardDoc, id: string, cell: number | undefined): ArrowEnd {
  const el = findElement(doc, id);
  return el && cell !== undefined && cellBox(el, cell) ? { id, cell } : { id };
}

/** 折線上離 p 最近的距離 */
function distanceToPolyline(p: Point, points: Point[]): number {
  let best = Infinity;
  for (let i = 0; i + 1 < points.length; i += 1) best = Math.min(best, distanceToSegment(p, points[i], points[i + 1]));
  return best;
}

/** 筆跡加一個點；離上一個點太近就略過，存成整數讓資料小一點 */
export function appendPoint(points: number[], p: Point, minGap = 2): number[] {
  const x = Math.round(p.x);
  const y = Math.round(p.y);
  const n = points.length;
  if (n >= 2 && Math.hypot(points[n - 2] - x, points[n - 1] - y) < minGap) return points;
  return [...points, x, y];
}

function distanceToSegment(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lengthSq = dx * dx + dy * dy;
  const t = lengthSq === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lengthSq));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/** 橡皮擦碰到的筆跡和箭頭 */
/** 筆跡的哪一段離 at 在 radius 以內 */
function hitStroke(el: ElementOf<'stroke'>, at: Point, radius: number): boolean {
  const pts = el.points;
  for (let i = 0; i + 1 < pts.length; i += 2) {
    const a = { x: pts[i], y: pts[i + 1] };
    const b = i + 3 < pts.length ? { x: pts[i + 2], y: pts[i + 3] } : a;
    if (distanceToSegment(at, a, b) <= radius) return true;
  }
  return false;
}

export function hitInk(doc: BoardDoc, at: Point, radius: number, sizes?: Sizes): string[] {
  const hits: string[] = [];
  for (const el of doc.elements) {
    if (el.type === 'stroke') {
      if (hitStroke(el, at, radius)) hits.push(el.id);
    } else if (el.type === 'arrow') {
      const points = arrowPoints(doc, el, sizes);
      if (points && distanceToPolyline(at, points) <= radius) hits.push(el.id);
    } else if (el.type === 'shape' && distanceToShapeEdge(el, at) <= radius) {
      hits.push(el.id);
    } else if (el.type === 'range') {
      const rect = rangeRect(doc, el);
      if (rect && distanceToRectEdge(rect, at) <= radius) hits.push(el.id);
    }
  }
  return hits;
}

/** 點到框線的距離；框裡面是空的，只算框線 */
export function distanceToShapeEdge(shape: ElementOf<'shape'>, p: Point): number {
  const a = shape.w / 2;
  const b = shape.h / 2;
  const dx = p.x - (shape.x + a);
  const dy = p.y - (shape.y + b);
  if (shape.variant === 'ellipse') {
    // 換算成單位圓上的距離，再乘回短軸，橢圓不太扁時夠準
    return Math.abs(Math.hypot(dx / a, dy / b) - 1) * Math.min(a, b);
  }
  const outX = Math.abs(dx) - a;
  const outY = Math.abs(dy) - b;
  if (outX > 0 || outY > 0) return Math.hypot(Math.max(outX, 0), Math.max(outY, 0));
  return Math.min(-outX, -outY);
}

export type ShapeVariant = ElementOf<'shape'>['variant'];

/** 從 from 拖到 to 畫出來的框；square 時畫成正方形或正圓 */
export function shapeFromDrag(id: string, variant: ShapeVariant, from: Point, to: Point, color: BoardColor, square = false): ElementOf<'shape'> {
  let w = Math.abs(to.x - from.x);
  let h = Math.abs(to.y - from.y);
  if (square) w = h = Math.max(w, h);
  const x = to.x < from.x ? from.x - w : from.x;
  const y = to.y < from.y ? from.y - h : from.y;
  return { type: 'shape', id, variant, x: Math.round(x), y: Math.round(y), w: Math.round(Math.max(8, w)), h: Math.round(Math.max(8, h)), color };
}

/**
 * 維持原本的長寬比調整大小（正圓還是正圓）：把拖到的大小投影到原本的對角線上，
 * 往右、往下或斜著拖都能放大縮小；最短的邊至少 8
 */
export function keepRatio(base: { w: number; h: number }, size: { w: number; h: number }): { w: number; h: number } {
  const projected = (size.w * base.w + size.h * base.h) / (base.w * base.w + base.h * base.h);
  const scale = Math.max(projected, 8 / Math.min(base.w, base.h));
  return { w: base.w * scale, h: base.h * scale };
}

/** 拖右下角調整框的大小 */
export function resizeShape(doc: BoardDoc, id: string, w: number, h: number): BoardDoc {
  return updateElement<ElementOf<'shape'>>(doc, id, { w: Math.round(Math.max(8, w)), h: Math.round(Math.max(8, h)) });
}

/** 幫選取的框、箭頭、直線和筆跡換顏色；其他元件沒有顏色，不受影響 */
export function recolorElements(doc: BoardDoc, ids: ReadonlySet<string>, color: BoardColor): BoardDoc {
  return {
    ...doc,
    elements: doc.elements.map((el) => {
      if (!hasColor(el) || !ids.has(el.id)) return el;
      // 文字換回墨色就不存顏色，跟沒換過一樣
      if (el.type === 'text' && color === 'ink') return { ...el, color: undefined };
      return { ...el, color } as BoardElement;
    }),
  };
}

/** 有沒有可以換顏色的東西：框、範圍框、箭頭、直線、筆跡、文字（程式碼有自己的上色，不算） */
export function hasColor(el: BoardElement | undefined): boolean {
  if (el?.type === 'text') return el.variant !== 'code';
  return el?.type === 'shape' || el?.type === 'range' || el?.type === 'arrow' || el?.type === 'stroke';
}

/** 箭頭和直線互換 */
export function setArrowHead(doc: BoardDoc, id: string, head: 'end' | 'none'): BoardDoc {
  return updateElement<ElementOf<'arrow'>>(doc, id, { head: head === 'end' ? undefined : head });
}

/** 點到的箭頭、直線、筆跡或範圍框的框線（上面的優先），讓它們也能選取 */
export function hitConnector(doc: BoardDoc, at: Point, radius: number, sizes?: Sizes): string | undefined {
  for (let i = doc.elements.length - 1; i >= 0; i -= 1) {
    const el = doc.elements[i];
    if (el.type === 'stroke') {
      if (hitStroke(el, at, radius)) return el.id;
      continue;
    }
    if (el.type === 'range') {
      const rect = rangeRect(doc, el);
      if (rect && distanceToRectEdge(rect, at) <= radius) return el.id;
      continue;
    }
    if (el.type !== 'arrow') continue;
    const points = arrowPoints(doc, el, sizes);
    if (points && distanceToPolyline(at, points) <= radius) return el.id;
  }
  return undefined;
}

/** 一個東西佔的範圍；箭頭連的元件不見了就是 null */
export function elementBounds(doc: BoardDoc, el: BoardElement, sizes?: Sizes): Rect | null {
  if (isPlaced(el)) return rectOf(doc, el, sizes);
  if (el.type === 'range') return rangeRect(doc, el);
  let xs: number[];
  let ys: number[];
  if (el.type === 'stroke') {
    xs = el.points.filter((_, i) => i % 2 === 0);
    ys = el.points.filter((_, i) => i % 2 === 1);
  } else {
    const ends = arrowPoints(doc, el, sizes);
    if (!ends) return null;
    xs = ends.map((p) => p.x);
    ys = ends.map((p) => p.y);
  }
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}

/** 兩個角拉出的框 */
export function rectFromCorners(a: Point, b: Point): Rect {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) };
}

/** 框選：完全落在框裡的東西 */
export function elementsInRect(doc: BoardDoc, rect: Rect, sizes?: Sizes): string[] {
  return doc.elements
    .filter((el) => {
      const b = elementBounds(doc, el, sizes);
      return b !== null && b.x >= rect.x && b.y >= rect.y && b.x + b.w <= rect.x + rect.w && b.y + b.h <= rect.y + rect.h;
    })
    .map((el) => el.id);
}

/** 所有內容的範圍，「全部顯示」用；白板是空的時回傳 null */
export function contentBounds(doc: BoardDoc, sizes?: Sizes): Rect | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const include = (x: number, y: number) => {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  };
  for (const el of doc.elements) {
    if (isPlaced(el)) {
      const r = rectOf(doc, el, sizes);
      include(r.x, r.y);
      include(r.x + r.w, r.y + r.h);
    } else if (el.type === 'stroke') {
      for (let i = 0; i + 1 < el.points.length; i += 2) include(el.points[i], el.points[i + 1]);
    } else if (el.type === 'range') {
      const r = rangeRect(doc, el);
      if (r) {
        include(r.x, r.y);
        include(r.x + r.w, r.y + r.h);
      }
    } else {
      const ends = arrowPoints(doc, el, sizes);
      if (ends) for (const p of ends) include(p.x, p.y);
    }
  }
  return minX === Infinity ? null : { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

// ---------- 畫面 ----------

/**
 * 選取列擋住選到的東西時，畫面要上下挪多少（螢幕像素）才露出來；沒擋到是 0。
 * 選取列在下半部（手機）就往上挪，在上面（桌機）就往下挪；東西太高、整個放不下時對齊上緣。
 */
/** 剛好包住兩個方框的方框 */
export function unionRect(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
}

/** 左右超出畫面時，左右挪多少才放得進來；比畫面還寬就對齊左邊 */
export function revealShiftX(target: Rect, viewport: Rect, margin = 12): number {
  const left = viewport.x + margin;
  const right = viewport.x + viewport.w - margin;
  if (target.x >= left && target.x + target.w <= right) return 0;
  if (target.w > right - left || target.x < left) return left - target.x;
  return right - (target.x + target.w);
}

/** 浮在畫布上的列之間，上下還空著的範圍；只算左右跟這一段重疊的列，在畫面上半的擋上面，下半的擋下面 */
function clearBand(x: number, w: number, viewport: Rect, overlays: readonly Rect[], margin: number): { top: number; bottom: number } {
  const middle = viewport.y + viewport.h / 2;
  let top = viewport.y + margin;
  let bottom = viewport.y + viewport.h - margin;
  for (const o of overlays) {
    if (o.x >= x + w || x >= o.x + o.w) continue;
    if (o.y + o.h / 2 < middle) top = Math.max(top, o.y + o.h + margin);
    else bottom = Math.min(bottom, o.y - margin);
  }
  return { top, bottom };
}

/**
 * 剛加進來的東西要整個看得到：先左右挪進畫面，再上下挪到浮在畫布上的列（逐步播放、選取列、工具列、縮放）之間。
 * 比空間還大時對齊左邊、上面
 */
export function revealInside(target: Rect, viewport: Rect, overlays: readonly Rect[], margin = 12): Point {
  const dx = revealShiftX(target, viewport, margin);
  const { top, bottom } = clearBand(target.x + dx, target.w, viewport, overlays, margin);
  if (target.y >= top && target.y + target.h <= bottom) return { x: dx, y: 0 };
  if (target.h > bottom - top || target.y < top) return { x: dx, y: top - target.y };
  return { x: dx, y: bottom - (target.y + target.h) };
}

/**
 * 剛加進來的東西要縮成幾倍，才放得進畫面上空著的範圍（手機比較窄，八格的陣列就放不下）；放得下就是 1。
 * 上下的列之間根本沒有空位時（手機橫著拿）縮小也沒用，只看寬度
 */
export function revealScale(target: Rect, viewport: Rect, overlays: readonly Rect[], margin = 12): number {
  const free = viewport.w - margin * 2;
  const x = target.x + revealShiftX(target, viewport, margin);
  const { top, bottom } = clearBand(x, Math.min(target.w, free), viewport, overlays, margin);
  return Math.min(1, free / target.w, bottom > top ? (bottom - top) / target.h : 1);
}

export function revealShift(target: Rect, bar: Rect, viewport: Rect, margin = 12): number {
  const covered = target.x < bar.x + bar.w && bar.x < target.x + target.w && target.y < bar.y + bar.h && bar.y < target.y + target.h;
  if (!covered) return 0;
  if (bar.y + bar.h / 2 > viewport.y + viewport.h / 2) {
    const shift = bar.y - margin - (target.y + target.h);
    const top = viewport.y + margin;
    return target.y + shift >= top ? shift : Math.min(0, top - target.y);
  }
  return bar.y + bar.h + margin - target.y;
}

// ---------- 逐步播放 ----------

export type BoardStep = NonNullable<BoardDoc['steps']>[number];
export const MAX_STEPS = 50;

export function newStepId(doc: BoardDoc): string {
  const taken = new Set((doc.steps ?? []).map((step) => step.id));
  for (;;) {
    const id = Math.random().toString(36).slice(2, 10);
    if (id && !taken.has(id)) return id;
  }
}

/** 把目前的畫面記成最後一步；已經 50 步就不再記 */
export function captureStep(doc: BoardDoc, id: string, caption = ''): BoardDoc {
  const steps = doc.steps ?? [];
  if (steps.length >= MAX_STEPS) return doc;
  return { ...doc, steps: [...steps, { id, caption, elements: doc.elements }] };
}

export function deleteStep(doc: BoardDoc, index: number): BoardDoc {
  const steps = (doc.steps ?? []).filter((_, i) => i !== index);
  return steps.length > 0 ? { ...doc, steps } : { elements: doc.elements };
}

export function setStepCaption(doc: BoardDoc, index: number, caption: string): BoardDoc {
  return { ...doc, steps: (doc.steps ?? []).map((step, i) => (i === index ? { ...step, caption } : step)) };
}

/** 從某一步繼續編輯：畫面換成那一步，步驟本身不動 */
export function restoreStep(doc: BoardDoc, index: number): BoardDoc {
  const step = doc.steps?.[index];
  return step ? { ...doc, elements: step.elements } : doc;
}

/** 播放某一步時要畫的內容 */
export function stepDoc(doc: BoardDoc, index: number): BoardDoc {
  return { elements: doc.steps?.[index]?.elements ?? [] };
}

/**
 * 這一步改了或新加的東西的範圍：畫面小到放不下整張白板時（手機），播放跟著這一塊走。
 * 第一步、或只刪了東西沒有新的，就是整步的範圍；沒有步驟或那一步是空的回傳 null
 */
export function stepFocus(doc: BoardDoc, index: number, sizes?: Sizes): Rect | null {
  const step = stepDoc(doc, index);
  const before = index > 0 ? new Map(stepDoc(doc, index - 1).elements.map((el) => [el.id, JSON.stringify(el)])) : null;
  const changed = before ? step.elements.filter((el) => before.get(el.id) !== JSON.stringify(el)) : [];
  const boxes = changed.flatMap((el) => elementBounds(step, el, sizes) ?? []);
  return boxes.length > 0 ? boxes.reduce(unionRect) : contentBounds(step, sizes);
}

/** 清空畫面；記下來的步驟保留 */
/** 清空畫面；withSteps 時記下的步驟也一起清掉（不然播放出來是已經不在的白板） */
export function clearElements(doc: BoardDoc, withSteps = false): BoardDoc {
  return withSteps ? { ...doc, elements: [], steps: undefined } : { ...doc, elements: [] };
}

// ---------- 復原紀錄 ----------

export interface History {
  past: BoardDoc[];
  present: BoardDoc;
  future: BoardDoc[];
}

const HISTORY_LIMIT = 100;

export function initHistory(doc: BoardDoc): History {
  return { past: [], present: doc, future: [] };
}

/** 一次完整的修改：可以復原 */
export function commit(history: History, doc: BoardDoc): History {
  if (doc === history.present) return history;
  return { past: [...history.past, history.present].slice(-HISTORY_LIMIT), present: doc, future: [] };
}

/** 拖曳中的即時更新：不進復原紀錄，拖曳開始時先 checkpoint 一次 */
export function replace(history: History, doc: BoardDoc): History {
  return { ...history, present: doc };
}

export function checkpoint(history: History): History {
  return { past: [...history.past, history.present].slice(-HISTORY_LIMIT), present: history.present, future: [] };
}

export function undo(history: History): History {
  const prev = history.past[history.past.length - 1];
  if (!prev) return history;
  return { past: history.past.slice(0, -1), present: prev, future: [history.present, ...history.future] };
}

export function redo(history: History): History {
  const next = history.future[0];
  if (!next) return history;
  return { past: [...history.past, history.present], present: next, future: history.future.slice(1) };
}

/** 拖曳開始時 checkpoint，結果卻沒有改變（只是點一下）時，把多出來的紀錄拿掉 */
export function dropEmptyCheckpoint(history: History): History {
  const last = history.past[history.past.length - 1];
  return last === history.present ? { ...history, past: history.past.slice(0, -1) } : history;
}

export function colorVar(color: BoardColor): string {
  return color === 'ink' ? 'var(--ink)' : `var(--board-${color})`;
}
