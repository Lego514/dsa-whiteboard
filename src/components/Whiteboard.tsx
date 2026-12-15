import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ComponentType,
  type ReactNode,
  type RefObject,
} from 'react';
import { flushSync } from 'react-dom';
import { applyOps, diffDocs, rebaseHistory } from '../collab/ops';
import { rejectionLabel, RoomContext, roomLabel } from '../collab/context';
import { localGuestName } from '../collab/names';
import { useCollab, type CollabOptions } from '../collab/useCollab';
import { BOARD_COLORS, BOARD_MAX_BYTES, CELL_COLORS, type BoardColor, type CellColor } from '../constants';
import type { BoardDoc } from '../schema';
import { I18nProvider, MESSAGES, useI18n, type Locale } from '../i18n';
import { insertExample } from '../lib/example';
import { boardToSvg, estimateWidth, type Measure } from '../lib/exportSvg';
import { flipBit, isBits } from '../lib/bits';
import * as m from '../lib/model';
import { stepDwellMs } from '../lib/playback';
import { acceptsText, applyStructureText, structureText, type TextElement } from '../lib/structures';
import { insertTemplate, TEMPLATES, type TemplateKind } from '../lib/templates';
import { trieNodes } from '../lib/trie';
import { ElementView } from './BoardElements';
import { PlaybackBar, StepsWidget } from './BoardSteps';
import { Dialog } from './Dialog';
import { HelpPanel, type HelpAction } from './HelpPanel';
import { InlineMenuItems, MoreMenu, useNarrowHeader, type HeaderMenuItem } from './HeaderMenu';
import { NoticeProvider, useNotice } from './Notice';
import { PasteExampleDialog } from './PasteExample';
import { BitsActions, TrieActions, TrieNodeActions, UnionFindActions, UnionFindNodeActions } from './StructureActions';

// 自己寫的數位白板：左邊拖元件、中間是可以平移縮放的畫布、下面是工具列。
// 元件是一般的 HTML（文字清楚、可以直接編輯），箭頭和筆跡畫在同一層的 SVG 上。

type Tool = 'select' | 'hand' | 'arrow' | 'line' | 'rect' | 'ellipse' | 'pen' | 'eraser';

interface View {
  x: number;
  y: number;
  zoom: number;
}

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 3;

/**
 * 點一下加進來的元件先放在這個範圍裡（螢幕像素，從畫面四邊往內扣）：上面是逐步播放和桌機的選取列，
 * 下面是工具列和手機的選取列。只是先挑位置，放好之後真的被擋到會再挪畫面（revealInside）
 */
const OPEN_INSET = { top: 72, bottom: 120, side: 16 };

/** 浮在畫布上、會擋住元件的列；剛加進來的東西要讓開它們 */
const OVERLAYS = '.board-steps-widget, .board-selbar, .board-tools, .board-zoom';
const TOOLS: Tool[] = ['select', 'hand', 'arrow', 'line', 'rect', 'ellipse', 'pen', 'eraser'];
/** 只能看的時候還有作用的按鍵：縮放、放到畫面中間、說明、關掉說明 */
const VIEW_ONLY_KEYS: ReadonlySet<string> = new Set(['+', '=', '-', '0', '?', 'Escape']);
const TOOL_KEYS: Record<string, Tool> = { v: 'select', h: 'hand', a: 'arrow', l: 'line', r: 'rect', o: 'ellipse', p: 'pen', e: 'eraser' };

/** 會打出一個字的按鍵（數字、字母、符號）；空白鍵是拖曳畫面，輸入法組字中的不算 */
const isTypedChar = (e: KeyboardEvent) => e.key.length === 1 && e.key !== ' ' && !e.altKey && !e.metaKey && !e.ctrlKey && !e.isComposing;

type Gesture =
  | { kind: 'pan'; pointerId: number; start: m.Point; view: View }
  | {
      kind: 'move';
      pointerId: number;
      start: m.Point;
      ids: ReadonlySet<string>;
      base: m.BoardDoc;
      moved: boolean;
      clicked: string;
      cell?: number;
    }
  | { kind: 'pen'; pointerId: number; points: number[] }
  | { kind: 'erase'; pointerId: number; erased: boolean }
  | { kind: 'arrow'; pointerId: number; from: m.ArrowEnd; fromPoint: m.Point; head: 'end' | 'none' }
  | { kind: 'shape'; pointerId: number; variant: m.ShapeVariant; from: m.Point; to: m.Point }
  | { kind: 'marquee'; pointerId: number; start: m.Point; base: ReadonlySet<string> }
  | { kind: 'resize'; pointerId: number; id: string; start: m.Point; to: m.Point; base: m.BoardDoc; w: number; h: number; moved: boolean }
  | { kind: 'bend'; pointerId: number; id: string; start: m.Point; startBend: number; base: m.BoardDoc; moved: boolean }
  | { kind: 'pinch'; startDistance: number; startMid: m.Point; view: View };

type Draft =
  | { kind: 'pen'; points: number[] }
  | { kind: 'arrow'; from: m.Point; to: m.Point; head: 'end' | 'none' }
  | { kind: 'shape'; shape: m.ElementOf<'shape'> }
  | { kind: 'marquee'; rect: m.Rect };

/** 拉彎把手畫多大、點多近算點到（螢幕像素） */
const BEND_HANDLE_R = 6;
const BEND_HANDLE_HIT = 12;

const clampZoom = (zoom: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));

/**
 * 字還看得清楚的最小縮放。打開白板時不會為了塞下全部縮得比這更小（手機上會縮到 35%，什麼都看不清楚）；
 * 縮得比這小時點一下加新東西，先放大回 100%，新加的才不會小到看不見
 */
const READABLE_ZOOM = 0.5;

/** 「全部顯示」最多放大到多少：只有一兩個小元件時不會大得嚇人 */
const FIT_MAX_ZOOM = 1.25;
/** 內容和畫面邊緣至少留多少（螢幕像素） */
const FIT_PAD = 60;
/**
 * 整張白板要縮到比這小才放得下（手機）時，播放不再停在全部的畫面，而是跟著每一步改的地方走：
 * 在 50% 以下字小到讀不了，而且兩邊會被切掉
 */
const FOLLOW_BELOW = 0.6;
/** 跟著步驟走時最多放大到 100%：只改了一個小指標時不會突然很大 */
const FOLLOW_MAX_ZOOM = 1;
/** 跟著步驟走時邊緣留少一點：手機只有 390 寬，兩邊各留 60 就少了三分之一 */
const FOLLOW_PAD = 24;
/** 畫面滑到下一步的時間，跟元件滑到新位置（board.css 的 0.35s）差不多 */
const GLIDE_MS = 350;

/** 擺內容的空間（畫布的螢幕座標）：播放列蓋在下面時排在它上面，不然高的白板最下面會被蓋住（至少留一半的高度） */
function fitArea(node: HTMLElement): { w: number; h: number } {
  const r = node.getBoundingClientRect();
  const bar = node.querySelector<HTMLElement>('.board-playback')?.getBoundingClientRect();
  return { w: r.width, h: bar ? Math.max(bar.top - r.top, r.height / 2) : r.height };
}

/** 剛好放下 bounds 要縮放多少（還沒限制範圍） */
const fitZoom = (bounds: m.Rect, area: { w: number; h: number }, pad = FIT_PAD) =>
  Math.min((area.w - pad * 2) / Math.max(bounds.w, 1), (area.h - pad * 2) / Math.max(bounds.h, 1));

/** 把 bounds 放在 area 中間的畫面；塞不下時不縮到看不清楚，寧可只看到中間的一部分 */
function viewOver(bounds: m.Rect, area: { w: number; h: number }, maxZoom: number, pad = FIT_PAD): View {
  const zoom = clampZoom(Math.max(READABLE_ZOOM, Math.min(fitZoom(bounds, area, pad), maxZoom)));
  return { zoom, x: area.w / 2 - (bounds.x + bounds.w / 2) * zoom, y: area.h / 2 - (bounds.y + bounds.h / 2) * zoom };
}

/** 節點散開、中間大多是空白的元件：沒選取時只有點到節點、邊、名稱才算點到 */
const SPARSE: ReadonlySet<string> = new Set(['tree', 'graph', 'recursion', 'trie', 'unionFind']);

/** 按住 Shift 或 Ctrl（Mac 也可以用 ⌘）：畫正方形、正圓，拖右下角調整大小時維持原本的形狀 */
const keepShape = (e: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }) => e.shiftKey || e.ctrlKey || e.metaKey;

/**
 * 講解模式由使用白板的一方提供：照著記好的步驟講解時，播放列下方放什麼（計時、錄音），
 * 講完之後蓋在白板上的回顧畫面。沒有提供就不會出現「講解」按鈕。
 */
export interface ExplainSessionProps<R> {
  index: number;
  stepCount: number;
  /** 講解元件把「講完了」的動作放進來，白板的 Esc 也能結束講解 */
  finishRef: RefObject<(() => void) | null>;
  onFinish: (result: R) => void;
}

export interface ExplainReviewProps<R> {
  result: R;
  steps: readonly m.BoardStep[];
  onAgain: () => void;
  onClose: () => void;
}

export interface ExplainHooks<R> {
  /** 講解時放在播放列下方 */
  Session: ComponentType<ExplainSessionProps<R>>;
  /** 講完之後蓋在白板上 */
  Review: ComponentType<ExplainReviewProps<R>>;
}

export interface WhiteboardProps<R = unknown> {
  /** 一開始的內容；換成另一份內容時請換 key 重新掛載 */
  initial?: BoardDoc;
  /** 內容改變、停下來 0.6 秒後呼叫，關掉白板時也會把還沒存的存起來 */
  onSave: (doc: BoardDoc) => Promise<void> | void;
  /** 每次內容改變就馬上呼叫（一開始也會呼叫一次），不用等存檔 */
  onChange?: (doc: BoardDoc) => void;
  title: string;
  /** 標題上面的小字 */
  caption?: string;
  /** 標題旁邊的小標籤，例如題目難度 */
  badge?: ReactNode;
  /** 標題列右邊一直看得到的按鈕；共用的按鈕用 ShareControls */
  actions?: ReactNode;
  /**
   * 標題列上可以收起來的按鈕（語言、深淺色、原始碼連結…）：寬的畫面排成一排小圖示，
   * 手機上跟匯出圖片一起收進右上角的「⋯」選單
   */
  menu?: readonly HeaderMenuItem[];
  /**
   * 這一題的範例，用 LeetCode Input 的寫法（例如 nums = [2,7,11,15], target = 9）：
   * 白板是空的時候，空白提示下面有一個按鈕把它畫出來，跟「貼上範例」一樣
   */
  example?: string;
  /** 步驟是做好的（例如參考板書）：播放時說明只能看、會換行，不能從某一步繼續編輯或刪掉步驟 */
  readOnlySteps?: boolean;
  /** 一打開就從這一步開始播放（從 0 數）；沒給就是一般的編輯畫面 */
  startAtStep?: number;
  /** 跟 startAtStep 一起用：一打開就自動播放一輪，停在最後一步（例如網站第一次打開時的範例） */
  autoPlay?: boolean;
  /** 存好之後顯示的文字；沒給就是「已存在這台裝置」。共用時改成顯示連線狀態 */
  savedLabel?: string;
  locale?: Locale;
  /** 沒給就不顯示「關閉」按鈕 */
  onClose?: () => void;
  /** 匯出圖片的檔名（不含副檔名） */
  exportName?: string;
  /** 顯示提示訊息（例如匯出失敗）；沒給就用白板自己的提示 */
  onNotice?: (message: string) => void;
  explain?: ExplainHooks<R>;
  /** 一起編輯：連到共用房間，內容以房間的為準 */
  collab?: CollabOptions;
  /** 操作說明最上面多放的按鈕（例如網站的「再看一次導覽」）；按了會先收起說明 */
  helpActions?: readonly HelpAction[];
}

/** 全螢幕的白板；內容由使用的一方存檔 */
export function Whiteboard<R = unknown>({ locale = 'en', onNotice, ...props }: WhiteboardProps<R>) {
  return (
    <I18nProvider value={{ t: MESSAGES[locale], locale }}>
      <NoticeProvider onNotice={onNotice}>
        <Editor {...props} />
      </NoticeProvider>
    </I18nProvider>
  );
}

function Editor<R>({
  initial = m.EMPTY_DOC,
  onSave,
  onChange,
  title,
  caption,
  badge,
  actions,
  menu = [],
  example,
  readOnlySteps = false,
  startAtStep,
  autoPlay: autoPlayOnOpen = false,
  savedLabel,
  onClose,
  exportName = 'whiteboard',
  explain,
  collab,
  helpActions,
}: Omit<WhiteboardProps<R>, 'locale' | 'onNotice'>) {
  const { t, locale } = useI18n();
  const toast = useNotice();
  /** 只能看的共用連結：沒有元件庫和工具列，畫布只能拖著移動，步驟只能播放 */
  const viewOnly = !!collab?.viewOnly;
  /** 手機的標題列放不下：語言、深淺色、匯出收進選單 */
  const narrowHeader = useNarrowHeader();
  const Session = explain?.Session;
  const Review = explain?.Review;
  const [history, setHistory] = useState(() => m.initHistory(initial));
  const doc = history.present;
  const [view, setView] = useState<View>({ x: 0, y: 0, zoom: 1 });
  const [tool, setTool] = useState<Tool>('select');
  const [color, setColor] = useState<BoardColor>('ink');
  const [selection, setSelection] = useState<ReadonlySet<string>>(() => new Set());
  const [editingId, setEditingId] = useState<string | null>(null);
  /** 進入編輯時游標放在哪一格 */
  const [editFocus, setEditFocus] = useState<number | undefined>(undefined);
  /** 剛加進來的文字：直接開始編輯，預設的字全選，一打字就換掉 */
  const [freshText, setFreshText] = useState<string | null>(null);
  /** 選取的陣列格子；選了一格時，操作列換成這一格的操作 */
  const [cellSel, setCellSel] = useState<{ id: string; index: number } | null>(null);
  /** 圖選了一條邊 */
  const [edgeSel, setEdgeSel] = useState<{ id: string; index: number } | null>(null);
  const [sizes, setSizes] = useState<ReadonlyMap<string, { w: number; h: number }>>(() => new Map());
  const [draft, setDraft] = useState<Draft | null>(null);
  /** 拖著指標時會吸附到哪裡；none 是鏈結串列左邊的 null，沒有格子可以標 */
  const [snap, setSnap] = useState<m.PointerAttach | null>(null);
  const [ghost, setGhost] = useState<{ kind: m.PaletteKind; x: number; y: number } | null>(null);
  const [showHelp, setShowHelp] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  /** 清空時要不要連步驟一起清；預設要，清完的白板播放出來才不會是舊的畫面 */
  const [clearSteps, setClearSteps] = useState(true);
  const [pasting, setPasting] = useState(false);
  /** 手機上顏色收成一顆，點了才展開 */
  const [colorsOpen, setColorsOpen] = useState(false);
  /** 正在播放第幾步；null 是一般編輯 */
  const [playing, setPlaying] = useState<number | null>(startAtStep ?? null);
  const [autoPlay, setAutoPlay] = useState(autoPlayOnOpen && startAtStep !== undefined);
  /** 講解模式：播放時一邊講一邊錄音；講完是那次的結果 */
  const [explaining, setExplaining] = useState(false);
  /** 剛記下的那一步（從 0 算）：記步驟的面板下面說一聲，可以順手寫說明。serial 每記一次就換，提示重新計時 */
  const [recorded, setRecorded] = useState<{ index: number; serial: number } | null>(null);
  const [explained, setExplained] = useState<{ result: R } | null>(null);
  const finishExplain = useRef<(() => void) | null>(null);
  const [savedDoc, setSavedDoc] = useState(initial);
  const [tooLarge, setTooLarge] = useState(false);

  const viewportRef = useRef<HTMLDivElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const pointers = useRef(new Map<number, m.Point>());
  const spaceDown = useRef(false);
  const lastTap = useRef<{ id: string; cell?: number; time: number } | null>(null);
  const paletteDrag = useRef<{ kind: m.PaletteKind; start: m.Point; dragging: boolean } | null>(null);
  const suppressClick = useRef(false);

  // ---------- 一起編輯 ----------

  /** 最後一次跟房間對齊時的內容：跟現在的內容比，就知道自己改了什麼要送出去 */
  const synced = useRef(doc);
  const latestDoc = useRef(doc);
  useEffect(() => {
    latestDoc.current = doc;
  }, [doc]);
  const room = useCollab(collab, {
    getDoc: () => latestDoc.current,
    onInit: (next) => {
      synced.current = next;
      latestDoc.current = next;
      setHistory(m.initHistory(next));
    },
    onRemote: (ops) => {
      synced.current = applyOps(synced.current, ops);
      // 拖曳中是從開始時的內容算位置，別人的修改也要套上去，才不會被拖曳蓋掉
      const g = gesture.current;
      if (g && (g.kind === 'move' || g.kind === 'resize' || g.kind === 'bend')) g.base = applyOps(g.base, ops);
      // 復原紀錄的每個版本也套上，復原只會退回自己的動作
      setHistory((h) => rebaseHistory(h, ops));
    },
  });
  const sendOps = room.send;
  // 畫面更新完、別的事件進來之前就送出：自己的修改不會跟別人的混在一起
  useLayoutEffect(() => {
    if (!collab || viewOnly) return;
    const ops = diffDocs(synced.current, doc);
    synced.current = doc;
    if (ops.length > 0) sendOps(ops);
  });

  // ---------- 存檔 ----------

  // 停下來 0.6 秒後存檔；關掉白板時把還沒存的存起來
  const save = useRef(onSave);
  const change = useRef(onChange);
  useEffect(() => {
    save.current = onSave;
    change.current = onChange;
  });
  useEffect(() => {
    change.current?.(doc);
  }, [doc]);
  useEffect(() => {
    if (doc === savedDoc) return;
    const timer = window.setTimeout(() => {
      setTooLarge(JSON.stringify(doc).length > BOARD_MAX_BYTES);
      void Promise.resolve(save.current(doc)).then(() => setSavedDoc(doc));
    }, 600);
    return () => window.clearTimeout(timer);
  }, [doc, savedDoc]);

  const pending = useRef<{ doc: m.BoardDoc; saved: m.BoardDoc }>({ doc: initial, saved: initial });
  useEffect(() => {
    pending.current = { doc, saved: savedDoc };
  }, [doc, savedDoc]);
  useEffect(
    () => () => {
      const { doc: last, saved } = pending.current;
      if (last !== saved) void save.current(last);
    },
    [],
  );

  // ---------- 量元件大小（文字和變數的高度會變，箭頭要停在邊緣） ----------

  const observer = useRef<ResizeObserver | null>(null);
  const nodes = useRef(new Map<string, HTMLElement>());
  useEffect(() => {
    const ro = new ResizeObserver((entries) => {
      setSizes((prev) => {
        let next = prev;
        for (const entry of entries) {
          const node = entry.target as HTMLElement;
          const id = node.dataset.el;
          if (!id) continue;
          const w = node.offsetWidth;
          const h = node.offsetHeight;
          const old = prev.get(id);
          if (old && Math.abs(old.w - w) < 0.5 && Math.abs(old.h - h) < 0.5) continue;
          if (next === prev) next = new Map(prev);
          (next as Map<string, { w: number; h: number }>).set(id, { w, h });
        }
        return next;
      });
    });
    observer.current = ro;
    for (const node of nodes.current.values()) ro.observe(node);
    return () => ro.disconnect();
  }, []);
  const register = useCallback((id: string, node: HTMLElement | null) => {
    const prev = nodes.current.get(id);
    if (prev && prev !== node) observer.current?.unobserve(prev);
    if (node) {
      nodes.current.set(id, node);
      observer.current?.observe(node);
    } else {
      nodes.current.delete(id);
    }
  }, []);

  // ---------- 座標與縮放 ----------

  const viewportRect = () => viewportRef.current!.getBoundingClientRect();
  const toWorld = (clientX: number, clientY: number): m.Point => {
    const r = viewportRect();
    return { x: (clientX - r.left - view.x) / view.zoom, y: (clientY - r.top - view.y) / view.zoom };
  };
  /**
   * 新元件要放的地方：畫面上沒被上下兩排擋住的範圍（世界座標）和它的中心。
   * 縮得太小時先以畫面中心放大回 100%，照放大後的畫面找位置
   */
  const openArea = (): { center: m.Point; visible: m.Rect } => {
    const r = viewportRect();
    let v = view;
    if (v.zoom < READABLE_ZOOM) {
      const k = 1 / v.zoom;
      v = { zoom: 1, x: r.width / 2 - (r.width / 2 - v.x) * k, y: r.height / 2 - (r.height / 2 - v.y) * k };
      setView(v);
    }
    const world = (sx: number, sy: number): m.Point => ({ x: (sx - v.x) / v.zoom, y: (sy - v.y) / v.zoom });
    const a = world(OPEN_INSET.side, OPEN_INSET.top);
    const b = world(r.width - OPEN_INSET.side, r.height - OPEN_INSET.bottom);
    const visible = { x: a.x, y: a.y, w: Math.max(0, b.x - a.x), h: Math.max(0, b.y - a.y) };
    return { center: { x: visible.x + visible.w / 2, y: visible.y + visible.h / 2 }, visible };
  };

  const zoomAt = useCallback((factor: number, sx: number, sy: number) => {
    setView((v) => {
      const zoom = clampZoom(v.zoom * factor);
      const k = zoom / v.zoom;
      return { zoom, x: sx - (sx - v.x) * k, y: sy - (sy - v.y) * k };
    });
  }, []);

  const zoomCenter = (factor: number) => {
    const r = viewportRect();
    zoomAt(factor, r.width / 2, r.height / 2);
  };

  const fitTo = useCallback((target: m.BoardDoc, measured: m.Sizes) => {
    const node = viewportRef.current;
    if (!node) return;
    const bounds = m.contentBounds(target, measured);
    if (!bounds) {
      const r = node.getBoundingClientRect();
      setView({ x: r.width / 2, y: r.height / 2, zoom: 1 });
      return;
    }
    setView(viewOver(bounds, fitArea(node), FIT_MAX_ZOOM));
  }, []);

  // 打開時把內容放在畫面中間，只做這一次。
  // 存檔後資料庫的內容會更新、initial 跟著變，不能因此又把畫面拉回中間。
  const [openedWith] = useState(initial);
  useEffect(() => {
    const frame = requestAnimationFrame(() => fitTo(openedWith, new Map()));
    return () => cancelAnimationFrame(frame);
  }, [fitTo, openedWith]);

  // 只能看的人一開始是空白，內容從房間來：第一次有東西時把它放在畫面中間（之後由看的人自己移動）
  const fitOnContent = useRef(viewOnly);
  useEffect(() => {
    if (!fitOnContent.current || doc.elements.length === 0) return;
    fitOnContent.current = false;
    const frame = requestAnimationFrame(() => fitTo(doc, new Map()));
    return () => cancelAnimationFrame(frame);
  }, [doc, fitTo]);

  // 滾輪平移；按著 Ctrl 或觸控板捏合時縮放
  useEffect(() => {
    const node = viewportRef.current;
    if (!node) return;
    const onWheel = (e: WheelEvent) => {
      // 換成像素：滑鼠滾輪一格大約 100，Firefox 有時以「行」為單位
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? node.clientHeight : 1;
      const dx = e.deltaX * unit;
      const dy = e.deltaY * unit;
      // 浮在畫布上的面板（說明、選取列、工具列）上捲的是面板自己，不是後面的白板
      const panel = e.target instanceof Element ? e.target.closest<HTMLElement>('[data-ui]') : null;
      if (panel) {
        if (!(e.ctrlKey || e.metaKey) && panel.scrollHeight > panel.clientHeight) return;
        e.preventDefault();
        // 手機的選取列只能左右捲：滾輪往下就往右
        if (!(e.ctrlKey || e.metaKey) && panel.scrollWidth > panel.clientWidth) panel.scrollLeft += dx || dy;
        return;
      }
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        // 每次最多縮放約 12%：滑鼠一格不會一下跳太多，觸控板捏合也一樣平順
        const r = node.getBoundingClientRect();
        const step = Math.max(-60, Math.min(60, dy));
        zoomAt(Math.exp(-step * 0.002), e.clientX - r.left, e.clientY - r.top);
      } else {
        setView((v) => ({ ...v, x: v.x - dx, y: v.y - dy }));
      }
    };
    node.addEventListener('wheel', onWheel, { passive: false });
    return () => node.removeEventListener('wheel', onWheel);
  }, [zoomAt]);

  // ---------- 修改 ----------

  const apply = (next: m.BoardDoc) => setHistory((h) => m.commit(h, next));
  const selected = new Set([...selection].filter((id) => doc.elements.some((el) => el.id === id)));
  const single = selected.size === 1 ? m.findElement(doc, [...selected][0]) : undefined;
  // 選取的格子要還在：陣列被刪、格子被刪或改選別的元件時就不算
  const pickedList =
    cellSel && single?.type === 'list' && single.id === cellSel.id && cellSel.index < single.items.length ? single : undefined;
  const pickedIndex = pickedList ? cellSel!.index : undefined;
  // 二元樹選了一個節點
  const pickedTree =
    cellSel && single?.type === 'tree' && single.id === cellSel.id && m.hasTreeNode(single, cellSel.index) ? single : undefined;
  const pickedNode = pickedTree ? cellSel!.index : undefined;
  // 圖選了一個節點，或選了一條邊
  const pickedGraph =
    single?.type === 'graph' &&
    ((cellSel?.id === single.id && cellSel.index < single.nodes.length) || (edgeSel?.id === single.id && edgeSel.index < single.edges.length))
      ? single
      : undefined;
  const graphNode = pickedGraph && cellSel?.id === pickedGraph.id ? cellSel.index : undefined;
  const graphEdge = pickedGraph && graphNode === undefined && edgeSel?.id === pickedGraph.id ? edgeSel.index : undefined;
  // 遞迴樹選了一個呼叫
  const pickedRec =
    cellSel && single?.type === 'recursion' && single.id === cellSel.id && cellSel.index < single.nodes.length ? single : undefined;
  const recNode = pickedRec ? cellSel!.index : undefined;
  // 區間選了一列
  const pickedIv =
    cellSel && single?.type === 'intervals' && single.id === cellSel.id && cellSel.index < single.items.length ? single : undefined;
  const ivIndex = pickedIv ? cellSel!.index : undefined;
  // 並查集、字典樹選了一個節點
  const pickedUf =
    cellSel && single?.type === 'unionFind' && single.id === cellSel.id && cellSel.index < single.parent.length ? single : undefined;
  const ufNode = pickedUf ? cellSel!.index : undefined;
  const pickedTrie =
    cellSel && single?.type === 'trie' && single.id === cellSel.id && cellSel.index < trieNodes(single.words).nodes.length ? single : undefined;
  const trieNode = pickedTrie ? cellSel!.index : undefined;

  /**
   * 指著的地方是哪個元件的哪一格：箭頭接在那一格（陣列的格子、樹或圖的節點），
   * 不是格子就接整個元件，不在元件上是 null
   */
  const arrowEndUnder = (node: Element | null): m.ArrowEnd | null => {
    const host = node?.closest<HTMLElement>('[data-el]');
    const id = host?.dataset.el;
    if (!id) return null;
    const cell = node!.closest<HTMLElement>('[data-cell]');
    const index = cell && host.contains(cell) ? Number(cell.dataset.cell) : NaN;
    return m.arrowEndAt(doc, id, Number.isInteger(index) ? index : undefined);
  };

  const startEditing = (id: string, focus?: number) => {
    setHistory((h) => m.checkpoint(h));
    setEditingId(id);
    setEditFocus(focus);
    setSelection(new Set([id]));
  };
  /**
   * 選了一格直接打字：跟試算表一樣，清空這一格、開始編輯。在 keydown 裡同步畫出輸入框並拿到焦點，
   * 按下的那個字就會打進輸入框（輸入法、大小寫都照瀏覽器自己的）
   */
  const typeIntoCell = (cell: { id: string; index: number }) => {
    flushSync(() => {
      startEditing(cell.id, cell.index);
      setHistory((h) => m.replace(h, m.setCellValue(h.present, cell.id, cell.index, '')));
    });
  };
  const stopEditing = () => {
    setFreshText(null);
    if (!editingId) return;
    setHistory((h) => m.dropEmptyCheckpoint(h));
    setEditingId(null);
  };
  const editElement = (id: string, patch: Partial<m.Placed>) =>
    setHistory((h) => m.replace(h, m.updateElement(h.present, id, patch)));

  const addKind = (kind: m.PaletteKind, at?: m.Point) => {
    stopEditing();
    const id = m.newId(doc);
    const fresh = m.createElement(kind, { x: 0, y: 0 }, id, t.board.defaults);
    if (fresh.type === 'pointer') fresh.name = m.nextPointerName(doc, !at && m.holdsPointers(single) ? single : undefined);
    // 拖進來的放在放開的位置；點一下的放在畫面中間附近、看得到的空位
    const area = openArea();
    let el = at ? { ...fresh, ...centered(fresh, at) } : m.placeAtCenter(doc, fresh, area.center, sizes, area.visible);
    // 先選了陣列、串列或樹再加指標，指標直接放在第一格（樹是根節點）；要放在別格，先點那格再按「＋指標」
    if (el.type === 'pointer' && !at && m.holdsPointers(single)) el = { ...el, attach: { id: single.id, index: 0 } };
    let next = m.addElement(doc, el);
    if (el.type === 'pointer' && !el.attach) next = m.dropPointer(next, id);
    apply(next);
    setSelection(new Set([id]));
    setTool('select');
    if (!at) revealAdded.current = [id];
    // 文字、標題、便利貼、程式碼：加進來就能直接打字（不然打的字會不見）
    if (el.type === 'text') {
      startEditing(id);
      setFreshText(id);
    }
    // 複雜度區塊：答案是空的，直接從時間開始填
    if (el.type === 'complexity') startEditing(id);
  };

  /** 幫兩個指標加範圍框，選取新的框（可以直接換色） */
  const frameBetween = ([from, to]: [string, string]) => {
    const id = m.newId(doc);
    apply(m.addElement(doc, { type: 'range', id, from, to, color: 'orange' }));
    setSelection(new Set([id]));
  };

  /** 模板整組放在畫面中間附近的空位，全部選取，可以直接一起拖走 */
  const addTemplate = (kind: TemplateKind) => {
    stopEditing();
    setCellSel(null);
    const area = openArea();
    const { doc: next, ids } = insertTemplate(doc, kind, area.center, sizes, area.visible);
    apply(next);
    setSelection(new Set(ids));
    setTool('select');
    revealAdded.current = ids;
  };

  /** 貼上整段範例：畫成一組元件放在畫面中間附近，全部選取；看不懂時回傳原因 */
  const drawExample = (text: string): string | null => {
    const area = openArea();
    const result = insertExample(doc, text, area.center, sizes, area.visible);
    if ('error' in result) return t.board.structureText.errors[result.error];
    stopEditing();
    setCellSel(null);
    apply(result.doc);
    setSelection(new Set(result.ids));
    revealAdded.current = result.ids;
    setTool('select');
    setPasting(false);
    return null;
  };

  // ---------- 陣列的單一格 ----------

  /** 在 index 插入一格，選取它並直接開始輸入 */
  const insertCellAt = (list: m.ElementOf<'list'>, index: number) => {
    if (list.items.length >= m.MAX_CELLS) return;
    apply(m.insertCell(doc, list.id, index));
    setCellSel({ id: list.id, index });
    startEditing(list.id, index);
  };

  const deleteCellAt = (list: m.ElementOf<'list'>, index: number) => {
    apply(m.deleteCell(doc, list.id, index));
    setCellSel({ id: list.id, index: Math.max(0, Math.min(index, list.items.length - 2)) });
  };

  const addPointerOn = (target: m.ElementOf<'list'> | m.NodeHolder, index: number) => {
    const id = m.newId(doc);
    apply(m.addPointerAt(doc, target.id, index, id));
    setSelection(new Set([id]));
    setCellSel(null);
  };

  // ---------- 鏈結串列與二元樹 ----------

  const toggleLinkAt = (list: m.ElementOf<'list'>, gap: number) => apply(m.toggleLink(doc, list.id, gap));

  /** 在空的子節點位置長出一個節點，選取它並直接開始輸入 */
  const addChildAt = (tree: m.ElementOf<'tree'>, index: number) => {
    const result = m.addTreeChild(doc, tree.id, m.treeParent(index), index % 2 === 1 ? 'left' : 'right');
    if (!result) return;
    apply(result.doc);
    setCellSel({ id: tree.id, index: result.index });
    startEditing(tree.id, result.index);
  };

  const addGraphNodeTo = (graph: m.ElementOf<'graph'>) => {
    const result = m.addGraphNode(doc, graph.id);
    if (!result) return;
    apply(result.doc);
    setEdgeSel(null);
    setCellSel({ id: graph.id, index: result.index });
  };

  const pickEdge = (graph: m.ElementOf<'graph'>, index: number) => {
    setSelection(new Set([graph.id]));
    setCellSel(null);
    setEdgeSel({ id: graph.id, index });
  };

  const deleteGraphNodeAt = (graph: m.ElementOf<'graph'>, index: number) => {
    apply(m.deleteGraphNode(doc, graph.id, index));
    setCellSel(null);
  };

  const deleteEdgeAt = (graph: m.ElementOf<'graph'>, index: number) => {
    apply(m.removeGraphEdge(doc, graph.id, index));
    setEdgeSel(null);
  };

  const deleteNodeAt = (tree: m.ElementOf<'tree'>, index: number) => {
    if (index <= 0) return;
    apply(m.deleteTreeNode(doc, tree.id, index));
    setCellSel({ id: tree.id, index: m.treeParent(index) });
  };

  /** 在最後加一個區間並選取它，可以直接改起點和終點 */
  const addIntervalTo = (el: m.ElementOf<'intervals'>) => {
    const result = m.addInterval(doc, el.id);
    if (!result) return;
    apply(result.doc);
    setCellSel({ id: el.id, index: result.index });
  };

  const deleteIntervalAt = (el: m.ElementOf<'intervals'>, index: number) => {
    apply(m.deleteInterval(doc, el.id, index));
    setCellSel(el.items.length > 1 ? { id: el.id, index: Math.min(index, el.items.length - 2) } : null);
  };

  /** 在遞迴樹的一個呼叫底下加子呼叫，選取它並直接開始輸入 */
  const addCallAt = (tree: m.ElementOf<'recursion'>, parent: number) => {
    const result = m.addRecursionChild(doc, tree.id, parent);
    if (!result) return;
    apply(result.doc);
    setCellSel({ id: tree.id, index: result.index });
    startEditing(tree.id, result.index);
  };

  /** 刪掉這個呼叫和底下的呼叫，改選呼叫它的那個（位置在前面，不會變） */
  const deleteCallAt = (tree: m.ElementOf<'recursion'>, index: number) => {
    if (index <= 0) return;
    apply(m.deleteRecursionNode(doc, tree.id, index));
    setCellSel({ id: tree.id, index: tree.nodes[index].parent });
  };

  const removeSelected = () => {
    if (selected.size === 0) return;
    apply(m.removeElements(doc, selected));
    setSelection(new Set());
    setEditingId(null);
  };

  const duplicateSelected = () => {
    if (selected.size === 0) return;
    const { doc: next, ids } = m.duplicateElements(doc, selected);
    apply(next);
    setSelection(new Set(ids));
  };

  const pickColor = (c: BoardColor) => {
    // 手機上顏色只顯示一顆：點目前的顏色展開或收起，點別的顏色就選它
    if (c === color) {
      setColorsOpen((open) => !open);
      return;
    }
    setColor(c);
    setColorsOpen(false);
    if ([...selected].some((id) => m.hasColor(m.findElement(doc, id)))) apply(m.recolorElements(doc, selected, c));
  };

  /** 清空整張白板；跟其他修改一樣可以復原 */
  // ---------- 逐步播放 ----------

  const steps = doc.steps ?? [];
  // 步驟被刪掉或復原時，播放的位置可能已經不存在
  const playIndex = playing !== null && playing < steps.length ? playing : null;
  /** 畫面上顯示的內容：播放時是那一步的快照，平常是目前的白板 */
  const shownDoc = playIndex === null ? doc : m.stepDoc(doc, playIndex);

  /** 畫面正在滑到下一步（.board-world 加上 transform 的轉場） */
  const [gliding, setGliding] = useState(false);
  /** 上一次跟著走的是第幾步；剛開始播放時直接跳過去，之後每一步才用滑的 */
  const followedStep = useRef<number | null>(null);
  /**
   * 放不下整張白板的畫面（手機）：每一步把那一步改的地方放在播放列上面、字看得清楚的大小。
   * 放得下時不動，跟以前一樣停在「全部顯示」的畫面。讀最新的 doc、sizes，但只在換步驟時才動
   */
  const followStep = useEffectEvent((index: number) => {
    const node = viewportRef.current;
    const whole = m.contentBounds(doc, sizes);
    const step = m.contentBounds(m.stepDoc(doc, index), sizes);
    if (!node || !whole || !step) return;
    const area = fitArea(node);
    if (fitZoom(whole, area) >= FOLLOW_BELOW) return;
    // 這一步整個放得下就看整步（指標移動時串列的另一頭不會被切掉）；放不下才只看這一步改的地方
    const focus = fitZoom(step, area, FOLLOW_PAD) >= FOLLOW_BELOW ? step : (m.stepFocus(doc, index, sizes) ?? step);
    if (followedStep.current !== null && followedStep.current !== index) setGliding(true);
    followedStep.current = index;
    setView(viewOver(focus, area, FOLLOW_MAX_ZOOM, FOLLOW_PAD));
  });
  useEffect(() => {
    if (playIndex === null) {
      followedStep.current = null;
      return;
    }
    // 等播放列畫出來、量得到它的高度
    const frame = requestAnimationFrame(() => followStep(playIndex));
    return () => cancelAnimationFrame(frame);
  }, [playIndex]);
  useEffect(() => {
    if (!gliding) return;
    const timer = setTimeout(() => setGliding(false), GLIDE_MS);
    return () => clearTimeout(timer);
  }, [gliding]);

  /** 選了一條箭頭（選取工具、不在播放）：線中間畫拉彎的把手 */
  const bendable =
    tool === 'select' && single?.type === 'arrow' && playIndex === null && !viewOnly
      ? (() => {
          const shape = m.arrowShape(doc, single, sizes);
          return shape ? { arrow: single, shape } : null;
        })()
      : null;

  const captureCurrentStep = () => {
    if (steps.length >= m.MAX_STEPS) return;
    stopEditing();
    apply(m.captureStep(doc, m.newStepId(doc)));
    setRecorded((prev) => ({ index: steps.length, serial: (prev?.serial ?? 0) + 1 }));
  };
  // 復原、刪掉步驟之後那一步可能已經不在了
  const recordedStep = recorded && recorded.index < steps.length ? recorded : null;
  const dismissRecorded = useCallback(() => setRecorded(null), []);

  /** auto：按「▶ N 步」是直接播下去；講解、參考板書從某一步打開時停著 */
  const startPlayback = (index: number, auto = false) => {
    stopEditing();
    setSelection(new Set());
    setCellSel(null);
    setShowHelp(false);
    setRecorded(null);
    setAutoPlay(auto);
    setPlaying(index);
  };

  const exitPlayback = () => {
    setAutoPlay(false);
    setPlaying(null);
    setExplaining(false);
  };

  /** 從第一步開始講解 */
  const startExplain = () => {
    setExplained(null);
    startPlayback(0);
    setExplaining(true);
  };

  const endExplain = (result: R) => {
    exitPlayback();
    setExplained({ result });
  };

  const goToStep = (index: number) => setPlaying(Math.max(0, Math.min(index, steps.length - 1)));

  const toggleAutoPlay = () => {
    if (playIndex === null) return;
    // 在最後一步按播放就從頭開始
    if (!autoPlay && playIndex === steps.length - 1) setPlaying(0);
    setAutoPlay((on) => !on);
  };

  const restoreFromStep = () => {
    if (playIndex === null) return;
    apply(m.restoreStep(doc, playIndex));
    exitPlayback();
  };

  const deleteCurrentStep = () => {
    if (playIndex === null) return;
    apply(m.deleteStep(doc, playIndex));
    if (steps.length <= 1) exitPlayback();
    else setPlaying(Math.min(playIndex, steps.length - 2));
  };

  // 自動播放：每一步照說明的長短停一下（讀得完才換），播到最後一步就停
  const dwell = playIndex === null ? 0 : stepDwellMs(steps[playIndex]?.caption);
  useEffect(() => {
    if (!autoPlay || playIndex === null) return;
    const timer = window.setTimeout(() => {
      if (playIndex >= steps.length - 1) setAutoPlay(false);
      else setPlaying(playIndex + 1);
    }, dwell);
    return () => window.clearTimeout(timer);
  }, [autoPlay, playIndex, steps.length, dwell]);

  /** 匯出目前畫面上的內容（播放時是那一步）成 PNG */
  const exportImage = async () => {
    const out = boardToSvg(shownDoc, sizes, {
      measure: canvasMeasure(),
      front: t.board.front,
      back: t.board.back,
      active: t.board.intervals.active,
      bitsValue: t.board.bits.value,
      sets: t.board.unionFind.sets,
      trieResult: t.board.trie.result,
      dictHead: t.board.dictHead,
      complexity: t.board.complexity,
    });
    if (!out) return;
    try {
      const blob = await svgToPng(out.svg, out.width, out.height);
      const name = `${exportName}${playIndex === null ? '' : `-step-${playIndex + 1}`}.png`;
      download(blob, name);
      // 下載列不一定看得到（有些瀏覽器直接存進下載資料夾），說一聲存了什麼
      toast(t.board.exported(name));
    } catch {
      toast(t.board.exportFailed);
    }
  };

  const clearBoard = (withSteps: boolean) => {
    setConfirmClear(false);
    setEditingId(null);
    setCellSel(null);
    setSelection(new Set());
    apply(m.clearElements(doc, withSteps));
    // 空白的白板回到 100%，從頭開始畫
    const node = viewportRef.current;
    if (node) setView({ x: node.clientWidth / 2, y: node.clientHeight / 2, zoom: 1 });
  };

  const undo = () => {
    setEditingId(null);
    setHistory((h) => m.undo(h));
  };
  const redo = () => {
    setEditingId(null);
    setHistory((h) => m.redo(h));
  };

  const chooseTool = (next: Tool) => {
    stopEditing();
    setTool(next);
    if (next !== 'select') setSelection(new Set());
  };

  // ---------- 選取列不要擋住選到的東西 ----------

  /** 程式碼逐行追蹤：每走一行先把畫面記成一步 */
  const [traceRecord, setTraceRecord] = useState(false);

  /** 選取時手指或滑鼠還按著（可能接著拖），等放開再挪 */
  const revealLater = useRef(false);

  /** 點一下加進來的元件：選取列畫出來之後，整組要看得到、不被浮在畫布上的列擋住 */
  const revealAdded = useRef<string[] | null>(null);

  const boxOf = (node: Element): m.Rect => {
    const r = node.getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  };

  /** 把剛加進來的那一組挪進畫面，讓開上下的列；放不下（多半是手機）就縮小到放得下，但不小到字看不清楚 */
  const revealGroup = (viewport: HTMLElement, ids: readonly string[]) => {
    const boxes = ids.flatMap((id) => [...viewport.querySelectorAll(`[data-el="${id}"]`)]).map(boxOf);
    if (boxes.length === 0) return;
    const overlays = [...viewport.querySelectorAll(OVERLAYS)].map(boxOf);
    const group = boxes.reduce(m.unionRect);
    const frame = boxOf(viewport);
    const zoom = Math.max(Math.min(view.zoom, READABLE_ZOOM), view.zoom * m.revealScale(group, frame, overlays));
    const k = zoom / view.zoom;
    // 以那一組的中心縮小，再照縮小後的大小挪位置
    const center = { x: group.x + group.w / 2, y: group.y + group.h / 2 };
    const shrunk = { x: center.x - (group.w * k) / 2, y: center.y - (group.h * k) / 2, w: group.w * k, h: group.h * k };
    const shift = m.revealInside(shrunk, frame, overlays);
    if (k === 1 && shift.x === 0 && shift.y === 0) return;
    const at = { x: center.x - frame.x, y: center.y - frame.y };
    setView((v) => ({ zoom, x: at.x - (at.x - v.x) * k + shift.x, y: at.y - (at.y - v.y) * k + shift.y }));
  };

  /** 選到的東西（或選到的那一格、那條邊）被選取列擋住時，把畫面上下挪開 */
  const revealSelection = () => {
    const viewport = viewportRef.current;
    const added = revealAdded.current;
    revealAdded.current = null;
    if (viewport && added) {
      revealGroup(viewport, added);
      return;
    }
    const bar = viewport?.querySelector<HTMLElement>('.board-selbar');
    if (!viewport || !bar || selected.size !== 1) return;
    const id = [...selected][0];
    const host = viewport.querySelector<HTMLElement>(`[data-el="${id}"]`);
    if (!host) return;
    // DP 表看的是正在填的那一格、追蹤中的程式碼看的是現在那一行：一路往下時，畫面跟著走
    const el = m.findElement(doc, id);
    const part =
      el?.type === 'dp' && el.at
        ? host.querySelector(`[data-cell="${m.dpIndex(el, el.at)}"]`)
        : el?.type === 'text' && el.line !== undefined
          ? host.querySelector('[data-current]')
          : cellSel?.id === id
          ? host.querySelector(`[data-cell="${cellSel.index}"]`)
          : edgeSel?.id === id
            ? host.querySelector(`[data-edge="${edgeSel.index}"]`)
            : null;
    const box = boxOf;
    // 二元樹選了一個節點：連它的子節點和加子節點的「+」一起露出來，才點得到下一層
    const below =
      el?.type === 'tree' && cellSel?.id === id
        ? [
            ...[2 * cellSel.index + 1, 2 * cellSel.index + 2].flatMap((child) => host.querySelector(`[data-cell="${child}"]`) ?? []),
            ...host.querySelectorAll('.board-tree-slot'),
          ]
        : [];
    const target = [part ?? host, ...below].map(box).reduce(m.unionRect);
    const dy = m.revealShift(target, box(bar), box(viewport));
    // 樹的節點和「+」在手機上可能超出左右兩邊；其他元件只管上下
    const dx = below.length > 0 ? m.revealShiftX(target, box(viewport)) : 0;
    if (dx !== 0 || dy !== 0) setView((v) => ({ ...v, x: v.x + dx, y: v.y + dy }));
  };

  const dpAt = single?.type === 'dp' && single.at ? `${single.at.r}:${single.at.c}` : single?.type === 'text' ? String(single.line ?? '') : '';
  const selectionKey =
    playIndex === null && tool === 'select'
      ? `${[...selected].join(',')}|${cellSel ? `${cellSel.id}:${cellSel.index}` : ''}|${edgeSel ? `${edgeSel.id}:${edgeSel.index}` : ''}|${dpAt}`
      : '';
  const revealOnChange = useEffectEvent(() => {
    if (gesture.current) revealLater.current = true;
    else revealSelection();
  });
  // 選取列畫出來之後、畫面顯示之前就挪好，不會先閃一下被擋住的樣子
  useLayoutEffect(() => {
    if (selectionKey) revealOnChange();
  }, [selectionKey]);

  // ---------- 畫布上的指標事件 ----------

  const eraseAt = (world: m.Point, g: Extract<Gesture, { kind: 'erase' }>) => {
    const hits = m.hitInk(doc, world, 10 / view.zoom, sizes);
    if (hits.length === 0) return;
    const next = m.removeElements(doc, new Set(hits));
    if (!g.erased) {
      g.erased = true;
      setHistory((h) => m.commit(h, next));
    } else {
      setHistory((h) => m.replace(h, next));
    }
  };

  const startPinch = () => {
    const [a, b] = [...pointers.current.values()];
    setDraft(null);
    setSnap(null);
    const r = viewportRect();
    gesture.current = {
      kind: 'pinch',
      startDistance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
      startMid: { x: (a.x + b.x) / 2 - r.left, y: (a.y + b.y) / 2 - r.top },
      view,
    };
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    // 樹、圖、遞迴樹正在輸入數值時（例如剛加完子節點），點另一個節點是要選它：
    // 結束輸入、改選那個節點。點正在輸入的那一格才是繼續打字
    const nodeInput = target.closest<HTMLInputElement>('input.board-tree-node, input.board-graph-node, input.board-rec-node');
    if (editingId && nodeInput && nodeInput !== document.activeElement) {
      const nodeOf = nodeInput.closest<HTMLElement>('[data-el]')?.dataset.el;
      const index = Number(nodeInput.dataset.cell);
      if (nodeOf && Number.isInteger(index) && !(nodeOf === editingId && index === editFocus)) {
        // 不要讓游標跑到那一格
        e.preventDefault();
        lastTap.current = null;
        stopEditing();
        setSelection(new Set([nodeOf]));
        setCellSel({ id: nodeOf, index });
        setEdgeSel(null);
        return;
      }
    }
    // 輸入框和畫布上的按鈕自己處理；中間按過別的東西，就不算連點兩下
    if (target.closest('input, textarea, button, [data-ui]')) {
      lastTap.current = null;
      return;
    }
    viewportRef.current!.setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 2) {
      startPinch();
      return;
    }
    if (pointers.current.size > 2) return;
    if (playIndex !== null || viewOnly) {
      gesture.current = { kind: 'pan', pointerId: e.pointerId, start: { x: e.clientX, y: e.clientY }, view };
      return;
    }

    const world = toWorld(e.clientX, e.clientY);
    const hitId = target.closest<HTMLElement>('[data-el]')?.dataset.el;
    // 樹、圖、遞迴樹這些散開的結構，外框比節點大很多又看不到：還沒選取時，點在節點之間的空白不算點到它，
    // 不然以為是在空白處拖（框選），整棵樹卻被搬走。點節點、邊、名稱照樣選得到，選取後外框出現，空白處也能拖
    const sparse = hitId !== undefined && SPARSE.has(m.findElement(doc, hitId)?.type ?? '');
    const onPart = target.closest('[data-cell], [data-edge], .board-label, .board-label-row');
    const elId = sparse && !selected.has(hitId) && !onPart ? undefined : hitId;
    if (editingId && elId !== editingId) stopEditing();
    if (editingId && elId === editingId) return;

    // 拖框框右下角的把手調整大小
    const handleOf = target.closest<HTMLElement>('[data-handle]') ? elId : undefined;
    const handled = handleOf ? m.findElement(doc, handleOf) : undefined;
    if (tool === 'select' && handled?.type === 'shape') {
      gesture.current = { kind: 'resize', pointerId: e.pointerId, id: handled.id, start: world, to: world, base: doc, w: handled.w, h: handled.h, moved: false };
      return;
    }

    // 選了一條箭頭：拖線中間的把手把它拉彎
    if (bendable && Math.hypot(world.x - bendable.shape.apex.x, world.y - bendable.shape.apex.y) <= BEND_HANDLE_HIT / view.zoom) {
      const bend = bendable.arrow.bend ?? 0;
      gesture.current = { kind: 'bend', pointerId: e.pointerId, id: bendable.arrow.id, start: world, startBend: bend, base: doc, moved: false };
      return;
    }

    const connector = tool === 'select' && !elId && !spaceDown.current ? m.hitConnector(doc, world, 8 / view.zoom, sizes) : undefined;
    if (connector) {
      setCellSel(null);
      if (e.shiftKey) {
        const next = new Set(selected);
        if (next.has(connector)) next.delete(connector);
        else next.add(connector);
        setSelection(next);
        return;
      }
      const ids = selected.has(connector) ? selected : new Set([connector]);
      setSelection(ids);
      // 筆跡點到就能拖著走（箭頭的兩端連在元件上，維持只選取）
      if (m.findElement(doc, connector)?.type === 'stroke') {
        gesture.current = { kind: 'move', pointerId: e.pointerId, start: world, ids, base: doc, moved: false, clicked: connector, cell: undefined };
      }
      return;
    }

    const pan = tool === 'hand' || spaceDown.current || e.button === 1;
    if (pan) {
      gesture.current = { kind: 'pan', pointerId: e.pointerId, start: { x: e.clientX, y: e.clientY }, view };
      return;
    }

    // 選取工具在空白處拖曳：框選；按住 Shift 是加選
    if (tool === 'select' && !elId) {
      setCellSel(null);
      setEdgeSel(null);
      if (!e.shiftKey) setSelection(new Set());
      gesture.current = { kind: 'marquee', pointerId: e.pointerId, start: world, base: e.shiftKey ? selected : new Set() };
      return;
    }

    switch (tool) {
      case 'select': {
        if (!elId) return;
        const cellAttr = target.closest<HTMLElement>('[data-cell]')?.dataset.cell;
        const cell = cellAttr === undefined ? undefined : Number(cellAttr);
        // 連點兩下（滑鼠或手指）進入編輯，游標放在點的那一格
        const now = e.timeStamp;
        const tap = lastTap.current;
        if (tap?.id === elId && tap.cell === cell && now - tap.time < 350) {
          lastTap.current = null;
          const tapped = m.findElement(doc, elId);
          if (tapped?.type !== 'shape') {
            // 不讓瀏覽器把焦點移到剛被換成輸入框的地方（變數、樹的節點…），輸入框自己拿游標，雙擊完就能打字
            e.preventDefault();
            startEditing(elId, cell);
          }
          return;
        }
        if (e.shiftKey) {
          const next = new Set(selected);
          if (next.has(elId)) next.delete(elId);
          else next.add(elId);
          setSelection(next);
          setCellSel(null);
          return;
        }
        const ids = selected.has(elId) ? selected : new Set([elId]);
        if (!selected.has(elId)) setSelection(ids);
        setCellSel(cell === undefined ? null : { id: elId, index: cell });
        setEdgeSel(null);
        gesture.current = { kind: 'move', pointerId: e.pointerId, start: world, ids, base: doc, moved: false, clicked: elId, cell };
        return;
      }
      case 'pen': {
        const points = m.appendPoint([], world);
        gesture.current = { kind: 'pen', pointerId: e.pointerId, points };
        setDraft({ kind: 'pen', points });
        return;
      }
      case 'eraser': {
        const g = { kind: 'erase' as const, pointerId: e.pointerId, erased: false };
        gesture.current = g;
        eraseAt(world, g);
        return;
      }
      case 'rect':
      case 'ellipse': {
        gesture.current = { kind: 'shape', pointerId: e.pointerId, variant: tool, from: world, to: world };
        setDraft({ kind: 'shape', shape: m.shapeFromDrag('draft', tool, world, world, color) });
        return;
      }
      case 'arrow':
      case 'line': {
        const from: m.ArrowEnd = elId ? (arrowEndUnder(target) ?? { id: elId }) : { x: Math.round(world.x), y: Math.round(world.y) };
        const head = tool === 'line' ? 'none' : 'end';
        gesture.current = { kind: 'arrow', pointerId: e.pointerId, from, fromPoint: world, head };
        setDraft({ kind: 'arrow', from: world, to: world, head });
        return;
      }
      default:
        return;
    }
  };

  /** 畫框框的預覽；keep 是按住 Shift 或 Ctrl：正方形、正圓 */
  const drawShape = useCallback(
    (g: Extract<Gesture, { kind: 'shape' }>, keep: boolean) =>
      setDraft({ kind: 'shape', shape: m.shapeFromDrag('draft', g.variant, g.from, g.to, color, keep) }),
    [color],
  );
  /** 拖右下角調整大小；keep 是按住 Shift 或 Ctrl：維持原本的形狀，正圓拉大縮小還是正圓 */
  const resizeTo = useCallback((g: Extract<Gesture, { kind: 'resize' }>, keep: boolean) => {
    const size = { w: g.w + g.to.x - g.start.x, h: g.h + g.to.y - g.start.y };
    const next = keep ? m.keepRatio(g, size) : size;
    setHistory((h) => m.replace(h, m.resizeShape(g.base, g.id, next.w, next.h)));
  }, []);

  // 拖曳到一半才按下或放開 Shift、Ctrl：不用等滑鼠再動，馬上換成正圓（或換回來）
  useEffect(() => {
    const onModifier = (e: KeyboardEvent) => {
      if (e.key !== 'Shift' && e.key !== 'Control' && e.key !== 'Meta') return;
      const g = gesture.current;
      if (g?.kind === 'shape') drawShape(g, keepShape(e));
      else if (g?.kind === 'resize' && g.moved) resizeTo(g, keepShape(e));
    };
    window.addEventListener('keydown', onModifier);
    window.addEventListener('keyup', onModifier);
    return () => {
      window.removeEventListener('keydown', onModifier);
      window.removeEventListener('keyup', onModifier);
    };
  }, [drawShape, resizeTo]);

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (collab) room.cursor(toWorld(e.clientX, e.clientY));
    if (!pointers.current.has(e.pointerId)) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const g = gesture.current;
    if (!g) return;
    if (g.kind === 'pinch') {
      const [a, b] = [...pointers.current.values()];
      if (!b) return;
      const r = viewportRect();
      const zoom = clampZoom((g.view.zoom * Math.hypot(a.x - b.x, a.y - b.y)) / g.startDistance);
      const mid = { x: (a.x + b.x) / 2 - r.left, y: (a.y + b.y) / 2 - r.top };
      const anchor = { x: (g.startMid.x - g.view.x) / g.view.zoom, y: (g.startMid.y - g.view.y) / g.view.zoom };
      setView({ zoom, x: mid.x - anchor.x * zoom, y: mid.y - anchor.y * zoom });
      return;
    }
    if (g.pointerId !== e.pointerId) return;
    const world = toWorld(e.clientX, e.clientY);
    switch (g.kind) {
      case 'pan':
        setView({ ...g.view, x: g.view.x + e.clientX - g.start.x, y: g.view.y + e.clientY - g.start.y });
        return;
      case 'move': {
        const dx = world.x - g.start.x;
        const dy = world.y - g.start.y;
        if (!g.moved && Math.hypot(dx, dy) * view.zoom < 3) return;
        if (!g.moved) {
          g.moved = true;
          setHistory((h) => m.checkpoint(h));
        }
        const next = m.moveElements(g.base, g.ids, dx, dy);
        setHistory((h) => m.replace(h, next));
        // 拖一個指標時，標出放開後會吸附的格子
        const only = g.ids.size === 1 ? m.findElement(next, [...g.ids][0]) : undefined;
        setSnap(only?.type === 'pointer' ? (m.snapTarget(next, only) ?? null) : null);
        return;
      }
      case 'pen':
        g.points = m.appendPoint(g.points, world);
        setDraft({ kind: 'pen', points: g.points });
        return;
      case 'erase':
        eraseAt(world, g);
        return;
      case 'arrow': {
        setDraft({ kind: 'arrow', from: g.fromPoint, to: world, head: g.head });
        // 標出放開後會接在哪一格
        const over = arrowEndUnder(document.elementFromPoint(e.clientX, e.clientY));
        setSnap(over && 'cell' in over && over.cell !== undefined ? { id: over.id, index: over.cell } : null);
        return;
      }
      case 'shape':
        g.to = world;
        drawShape(g, keepShape(e));
        return;
      case 'marquee': {
        const rect = m.rectFromCorners(g.start, world);
        setDraft({ kind: 'marquee', rect });
        setSelection(new Set([...g.base, ...m.elementsInRect(doc, rect, sizes)]));
        return;
      }
      case 'resize': {
        if (!g.moved) {
          g.moved = true;
          setHistory((h) => m.checkpoint(h));
        }
        g.to = world;
        resizeTo(g, keepShape(e));
        return;
      }
      case 'bend': {
        if (!g.moved) {
          g.moved = true;
          setHistory((h) => m.checkpoint(h));
        }
        setHistory((h) => m.replace(h, m.bendArrow(g.base, g.id, g.startBend, g.start, world, sizes)));
        return;
      }
    }
  };

  const finishGesture = (e: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
    pointers.current.delete(e.pointerId);
    const g = gesture.current;
    if (!g) return;
    if (g.kind === 'pinch') {
      if (pointers.current.size === 0) gesture.current = null;
      return;
    }
    if (g.pointerId !== e.pointerId) return;
    gesture.current = null;
    setDraft(null);
    setSnap(null);
    const reveal = revealLater.current;
    revealLater.current = false;
    if (cancelled) return;

    switch (g.kind) {
      case 'move':
        if (g.moved) {
          setHistory((h) => {
            let next = h.present;
            for (const id of g.ids) next = m.dropPointer(next, id);
            return m.replace(h, next);
          });
        } else {
          lastTap.current = { id: g.clicked, cell: g.cell, time: e.timeStamp };
          // 選了一群東西時，點其中一個（沒拖動）就只選它；要一起拖就直接拖
          if (g.ids.size > 1) setSelection(new Set([g.clicked]));
          else if (reveal) revealSelection();
          // 點 DP 表的一格：改成正在填這一格，箭頭跟著換
          const clicked = m.findElement(doc, g.clicked);
          if (clicked?.type === 'dp' && g.cell !== undefined) apply(m.setDpCursor(doc, clicked.id, m.dpCellAt(clicked, g.cell)));
          // 追蹤中的程式碼：點一行就走到那一行
          if (clicked?.type === 'text' && clicked.line !== undefined && g.cell !== undefined) apply(m.traceCodeTo(doc, clicked.id, g.cell, traceRecord));
        }
        return;
      case 'pen': {
        // 只點一下也留一個點
        const points = g.points.length === 2 ? [...g.points, ...g.points] : g.points;
        apply(m.addElement(doc, { type: 'stroke', id: m.newId(doc), color, points }));
        return;
      }
      case 'shape': {
        const world = toWorld(e.clientX, e.clientY);
        // 只是點一下（沒拖出大小）就不畫
        if (Math.hypot(world.x - g.from.x, world.y - g.from.y) * view.zoom < 6) return;
        const shape = m.shapeFromDrag(m.newId(doc), g.variant, g.from, world, color, keepShape(e));
        apply(m.addElement(doc, shape));
        setSelection(new Set([shape.id]));
        setTool('select');
        return;
      }
      case 'arrow': {
        const world = toWorld(e.clientX, e.clientY);
        const to: m.ArrowEnd = arrowEndUnder(document.elementFromPoint(e.clientX, e.clientY)) ?? { x: Math.round(world.x), y: Math.round(world.y) };
        // 同一個元件的兩格可以連（例如陣列的這格指向那格），同一格或整個元件連自己不行
        const same = 'id' in g.from && 'id' in to && g.from.id === to.id && g.from.cell === to.cell;
        const tiny = !('id' in g.from) && !('id' in to) && Math.hypot(world.x - g.fromPoint.x, world.y - g.fromPoint.y) < 8;
        if (!same && !tiny) {
          const bend = m.autoBend(doc, g.from, to, sizes);
          apply(
            m.addElement(doc, {
              type: 'arrow',
              id: m.newId(doc),
              from: g.from,
              to,
              color,
              ...(g.head === 'none' ? { head: 'none' as const } : {}),
              ...(bend ? { bend } : {}),
            }),
          );
        }
        return;
      }
      default:
        return;
    }
  };

  // ---------- 左側元件庫：點一下加到中間，拖曳就放到放開的位置 ----------

  const paletteHandlers = (kind: m.PaletteKind) => ({
    onPointerDown: (e: ReactPointerEvent<HTMLButtonElement>) => {
      if (e.button !== 0 || playIndex !== null) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      paletteDrag.current = { kind, start: { x: e.clientX, y: e.clientY }, dragging: false };
    },
    onPointerMove: (e: ReactPointerEvent<HTMLButtonElement>) => {
      const d = paletteDrag.current;
      if (!d) return;
      if (!d.dragging && Math.hypot(e.clientX - d.start.x, e.clientY - d.start.y) > 6) d.dragging = true;
      if (d.dragging) setGhost({ kind: d.kind, x: e.clientX, y: e.clientY });
    },
    onPointerUp: (e: ReactPointerEvent<HTMLButtonElement>) => {
      const d = paletteDrag.current;
      paletteDrag.current = null;
      setGhost(null);
      if (!d?.dragging) return;
      // 接下來的 click 是拖曳造成的，不要再加一次
      suppressClick.current = true;
      window.setTimeout(() => (suppressClick.current = false), 0);
      const r = viewportRect();
      if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) {
        addKind(kind, toWorld(e.clientX, e.clientY));
      }
    },
    onPointerCancel: () => {
      paletteDrag.current = null;
      setGhost(null);
    },
    onClick: () => {
      if (suppressClick.current || playIndex !== null) return;
      addKind(kind);
    },
  });

  // ---------- 鍵盤 ----------

  /** 選著的那一格（直接打字會改它）：陣列類的格子、樹、圖、遞迴樹的節點。DP 表有自己填值的輸入框（填完跳下一格），不算 */
  const typingCell =
    pickedList && pickedIndex !== undefined
      ? { id: pickedList.id, index: pickedIndex }
      : pickedTree && pickedNode !== undefined
        ? { id: pickedTree.id, index: pickedNode }
        : pickedGraph && graphNode !== undefined
          ? { id: pickedGraph.id, index: graphNode }
          : pickedRec && recNode !== undefined
            ? { id: pickedRec.id, index: recNode }
            : null;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      // 打字的地方自己處理按鍵；勾選框（例如「每一步記下來」）只用空白鍵和 Enter，其他快捷鍵照常
      const checkbox = target instanceof HTMLInputElement && target.type === 'checkbox';
      if (checkbox ? e.key === ' ' || e.key === 'Enter' : target.closest('input, textarea, select')) return;
      // 講解完的回顧蓋在白板上面，白板的快捷鍵先停用
      if (explained) {
        if (e.type === 'keydown' && e.key === 'Escape') setExplained(null);
        return;
      }
      if (playIndex !== null) {
        if (e.type !== 'keydown' || e.metaKey || e.ctrlKey) return;
        // 焦點在按鈕上時，Enter 和空白鍵交給按鈕
        if (target.closest('button') && (e.key === ' ' || e.key === 'Enter')) return;
        if (e.key === 'ArrowRight') goToStep(playIndex + 1);
        else if (e.key === 'ArrowLeft') goToStep(playIndex - 1);
        else if (e.key === ' ' && !explaining) toggleAutoPlay();
        else if (e.key === 'Escape') {
          if (explaining) finishExplain.current?.();
          else exitPlayback();
        }
        else return;
        e.preventDefault();
        return;
      }
      if (e.key === ' ' && !target.closest('button')) {
        spaceDown.current = e.type === 'keydown';
        e.preventDefault();
        return;
      }
      if (e.type !== 'keydown') return;
      const mod = e.metaKey || e.ctrlKey;
      // 只能看：只留移動、縮放和說明的快捷鍵
      if (viewOnly && (mod || !VIEW_ONLY_KEYS.has(e.key))) return;
      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
      } else if (mod && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        redo();
      } else if (mod && e.key.toLowerCase() === 'd') {
        e.preventDefault();
        duplicateSelected();
      } else if (mod && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        stopEditing();
        setCellSel(null);
        setTool('select');
        setSelection(new Set(doc.elements.map((el) => el.id)));
      } else if (mod) {
        return;
      } else if (typingCell && !editingId && isTypedChar(e)) {
        // 不 preventDefault：這個字要打進剛拿到焦點的輸入框
        typeIntoCell(typingCell);
      } else if (pickedGraph && graphEdge !== undefined && (e.key === 'Delete' || e.key === 'Backspace')) {
        e.preventDefault();
        deleteEdgeAt(pickedGraph, graphEdge);
      } else if (pickedGraph && graphNode !== undefined && (e.key === 'Delete' || e.key === 'Backspace')) {
        e.preventDefault();
        deleteGraphNodeAt(pickedGraph, graphNode);
      } else if (pickedGraph && graphNode !== undefined && e.key === 'Enter') {
        e.preventDefault();
        startEditing(pickedGraph.id, graphNode);
      } else if (pickedGraph && graphNode !== undefined && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        // 節點排成一圈：← → 換到前一個、下一個
        e.preventDefault();
        const n = pickedGraph.nodes.length;
        setCellSel({ id: pickedGraph.id, index: (graphNode + (e.key === 'ArrowRight' ? 1 : -1) + n) % n });
      } else if (pickedIv && ivIndex !== undefined && (e.key === 'Delete' || e.key === 'Backspace')) {
        // 選了一個區間：刪的是這一個
        e.preventDefault();
        deleteIntervalAt(pickedIv, ivIndex);
      } else if (pickedIv && ivIndex !== undefined && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        e.preventDefault();
        const index = Math.min(Math.max(0, ivIndex + (e.key === 'ArrowDown' ? 1 : -1)), pickedIv.items.length - 1);
        setCellSel({ id: pickedIv.id, index });
      } else if (single?.type === 'intervals' && single.sweep !== undefined && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        // 掃描線移到上一個、下一個端點
        e.preventDefault();
        apply(m.stepSweep(doc, single.id, e.key === 'ArrowRight' ? 'next' : 'prev'));
      } else if (pickedRec && recNode !== undefined && (e.key === 'Delete' || e.key === 'Backspace')) {
        // 選了遞迴樹的一個呼叫：刪的是這一枝（根節點不刪）
        e.preventDefault();
        deleteCallAt(pickedRec, recNode);
      } else if (pickedRec && recNode !== undefined && e.key === 'Enter') {
        e.preventDefault();
        startEditing(pickedRec.id, recNode);
      } else if (pickedRec && recNode !== undefined && e.key.startsWith('Arrow')) {
        // ← → 照呼叫的順序走，↑ 回到呼叫者，↓ 到第一個子呼叫
        e.preventDefault();
        const next = m.recursionStep(pickedRec, recNode, recursionDirection(e.key));
        if (next !== null) setCellSel({ id: pickedRec.id, index: next });
      } else if (pickedTree && pickedNode !== undefined && (e.key === 'Delete' || e.key === 'Backspace')) {
        // 選了樹的一個節點：刪的是這個子樹，不是整棵樹（根節點不刪）
        e.preventDefault();
        deleteNodeAt(pickedTree, pickedNode);
      } else if (pickedTree && pickedNode !== undefined && e.key === 'Enter') {
        e.preventDefault();
        startEditing(pickedTree.id, pickedNode);
      } else if (pickedTree && pickedNode !== undefined && e.key.startsWith('Arrow')) {
        // ← → 到左右子節點，↑ 回到父節點，↓ 往下走（先左後右）
        e.preventDefault();
        const next = m.treeStep(pickedTree, pickedNode, arrowDirection(e.key));
        if (next !== null) setCellSel({ id: pickedTree.id, index: next });
      } else if (pickedList && pickedIndex !== undefined && (e.key === 'Delete' || e.key === 'Backspace')) {
        // 選了一格：刪的是這一格，不是整個陣列
        e.preventDefault();
        deleteCellAt(pickedList, pickedIndex);
      } else if (pickedList && pickedIndex !== undefined && e.key === 'Enter') {
        e.preventDefault();
        startEditing(pickedList.id, pickedIndex);
      } else if (pickedList && pickedIndex !== undefined && e.key.startsWith('Arrow')) {
        // 方向鍵換格；堆疊是直的，上下換格
        e.preventDefault();
        const forward = pickedList.variant === 'stack' ? 'ArrowUp' : 'ArrowRight';
        const backward = pickedList.variant === 'stack' ? 'ArrowDown' : 'ArrowLeft';
        const step = e.key === forward ? 1 : e.key === backward ? -1 : 0;
        const index = Math.min(Math.max(0, pickedIndex + step), pickedList.items.length - 1);
        setCellSel({ id: pickedList.id, index });
      } else if (single?.type === 'text' && single.line !== undefined && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        // 程式碼逐行追蹤：上下鍵走到上一行、下一行（跳過空白行）
        e.preventDefault();
        apply(m.traceCodeTo(doc, single.id, m.nextCodeLine(single, e.key === 'ArrowDown' ? 'next' : 'prev'), traceRecord));
      } else if (single?.type === 'dp' && single.at && e.key.startsWith('Arrow')) {
        // DP 表：方向鍵移動正在填的格子
        e.preventDefault();
        const dr = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0;
        const dc = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
        const next = m.moveDpCursor(doc, single.id, dr, dc);
        const moved = m.findElement(next, single.id) as m.ElementOf<'dp'>;
        apply(next);
        if (moved.at) setCellSel({ id: single.id, index: m.dpIndex(moved, moved.at) });
      } else if (single?.type === 'dp' && single.at && e.key === 'Enter') {
        e.preventDefault();
        startEditing(single.id, m.dpIndex(single, single.at));
      } else if (single?.type === 'dp' && single.at && single.cells[single.at.r][single.at.c] && (e.key === 'Delete' || e.key === 'Backspace')) {
        // 正在填的格子有值時，Delete 清掉這一格（沒有值才刪整張表）
        e.preventDefault();
        apply(m.setDpValue(doc, single.id, single.at, ''));
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        removeSelected();
      } else if (e.key === 'Escape') {
        setShowHelp(false);
        setCellSel(null);
        setEdgeSel(null);
        setSelection(new Set());
        setTool('select');
      } else if (e.key === 'Enter' && single && m.isPlaced(single) && single.type !== 'shape') {
        e.preventDefault();
        startEditing(single.id);
      } else if (e.key.startsWith('Arrow') && selected.size > 0) {
        e.preventDefault();
        const dx = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
        const dy = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0;
        // 吸附在陣列上的指標左右移一格；吸附在樹上的走到子節點或父節點；其他元件移 10
        const target = single?.type === 'pointer' && single.attach ? m.findElement(doc, single.attach.id) : undefined;
        if (target?.type === 'tree') apply(m.stepTreePointer(doc, single!.id, arrowDirection(e.key)));
        else if (target?.type === 'recursion') apply(m.stepRecursionPointer(doc, single!.id, recursionDirection(e.key)));
        // 吸附著的指標用上下鍵不會被拖離
        else if (m.holdsPointers(target)) {
          if (dx !== 0) apply(m.shiftPointer(doc, single!.id, dx));
        } else apply(m.moveElements(doc, selected, dx * 10, dy * 10));
      } else if (e.key === 's') {
        captureCurrentStep();
      } else if (TOOL_KEYS[e.key]) {
        chooseTool(TOOL_KEYS[e.key]);
      } else if (e.key === '+' || e.key === '=') {
        zoomCenter(1.2);
      } else if (e.key === '-') {
        zoomCenter(1 / 1.2);
      } else if (e.key === '0') {
        fitTo(doc, sizes);
      } else if (e.key === '?') {
        setShowHelp((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onKey);
    };
  });

  // ---------- 畫面 ----------

  // 只有單獨選取時才顯示「＋」格，平常畫面保持乾淨
  const canAdd = (el: m.Placed) => tool === 'select' && selected.size === 1 && selected.has(el.id);
  // 框框畫在最上層，框線才不會被格子的底色蓋住；框裡面點得穿，不會擋到框住的東西
  const shown = shownDoc.elements;
  const placed = [...shown.filter((el) => m.isPlaced(el) && el.type !== 'shape'), ...shown.filter((el) => el.type === 'shape')] as m.Placed[];
  const ink = shown.filter((el): el is m.ElementOf<'arrow'> | m.ElementOf<'stroke'> | m.ElementOf<'range'> => !m.isPlaced(el));
  // 選了同一個陣列上的兩個指標：可以幫它們加範圍框
  const pair = m.rangePair(doc, selected);
  const saving = doc !== savedDoc;
  const grid = 24 * view.zoom;

  /** 說清楚存在哪裡，例如只在這台裝置，或會同步到雲端；共用時是連線狀態 */
  const saveLabel = tooLarge ? t.board.tooLarge : collab ? roomLabel(room.status, t) : saving ? t.board.saving : (savedLabel ?? t.board.savedLocal);
  // 房間退回了剛才的修改：用警告的顏色，手機上平常收起來的狀態也要顯示，不然修改像是自己不見
  const rejected = !tooLarge && !!collab && rejectionLabel(room.status, t) !== undefined;
  const saveStatus = (
    <span className="board-save" aria-live="polite" title={saveLabel} data-alert={rejected || undefined}>
      {saveLabel}
    </span>
  );

  return (
    <div
      className="board"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      data-playing={playIndex !== null || undefined}
      data-view-only={viewOnly || undefined}
    >
      <header className="board-head">
        {onClose && (
          // 只放 ×：比「關閉」「Close」省一點寬度，手機上標題列放得下題目名稱；名稱和提示還是「關閉」
          <button type="button" className="btn btn-quiet btn-small board-close" aria-label={t.board.close} title={t.board.close} onClick={onClose}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
              <path d="M6 6l12 12M18 6 6 18" />
            </svg>
          </button>
        )}
        <div className="board-heading">
          {/* 手機上存檔狀態放在標題上面那行小字（取代說明），標題自己一整行，放得下題目名稱 */}
          {narrowHeader ? saveStatus : caption && <span className="board-caption">{caption}</span>}
          <h1 className="board-title">
            <span>{title}</span>
            {badge}
          </h1>
        </div>
        {!narrowHeader && saveStatus}
        <RoomContext.Provider value={collab ? { status: room.status } : null}>{actions}</RoomContext.Provider>
        {narrowHeader ? (
          // 手機：語言、深淺色這些和匯出圖片收進「⋯」選單，標題列才放得下題目名稱和存檔狀態
          <MoreMenu
            items={[
              ...menu,
              { label: t.board.export, icon: ICON_EXPORT, disabled: shownDoc.elements.length === 0, onSelect: () => void exportImage() },
            ]}
          />
        ) : (
          <>
            <InlineMenuItems items={menu} />
            <button
              type="button"
              className="btn btn-small board-export"
              disabled={shownDoc.elements.length === 0}
              aria-label={t.board.export}
              title={t.board.export}
              onClick={() => void exportImage()}
            >
              {ICON_EXPORT}
              <span className="board-export-text">{t.board.export}</span>
            </button>
          </>
        )}
      </header>

      <div className="board-body">
        <aside className="board-palette" aria-label={t.board.palette}>
          <p className="board-palette-hint">{t.board.paletteHint}</p>
          {/* 最常用的起點：直接貼題目的範例 */}
          <button type="button" className="board-template board-paste" title={t.board.pasteExample.hint} onClick={() => setPasting(true)}>
            <span className="board-palette-icon" aria-hidden>
              <Icon>{ICON_PASTE}</Icon>
            </span>
            <span className="board-template-text">
              <span className="board-template-name">{t.board.pasteExample.button}</span>
              <span className="board-template-hint">{t.board.pasteExample.short}</span>
            </span>
          </button>
          <section className="board-palette-group board-templates" aria-label={t.board.groups.templates}>
            <h2>{t.board.groups.templates}</h2>
            <div className="board-template-items">
              {TEMPLATES.map((kind) => (
                <button key={kind} type="button" className="board-template" title={t.board.templates[kind].hint} onClick={() => addTemplate(kind)}>
                  <span className="board-palette-icon" aria-hidden>
                    <Icon>{TEMPLATE_ICONS[kind]}</Icon>
                  </span>
                  <span className="board-template-text">
                    <span className="board-template-name">{t.board.templates[kind].name}</span>
                    <span className="board-template-hint">{t.board.templates[kind].hint}</span>
                  </span>
                </button>
              ))}
            </div>
          </section>
          {m.PALETTE.map(({ group, kinds }) => (
            <section key={group} className="board-palette-group" aria-label={t.board.groups[group]}>
              <h2>{t.board.groups[group]}</h2>
              <div className="board-palette-items">
                {kinds.map((kind) => (
                  <button key={kind} type="button" className="board-palette-item" {...paletteHandlers(kind)}>
                    <span className="board-palette-icon" aria-hidden data-kind={kind}>
                      <Icon>{PALETTE_ICONS[kind]}</Icon>
                    </span>
                    {t.board.kinds[kind]}
                  </button>
                ))}
              </div>
            </section>
          ))}
        </aside>

        <div
          ref={viewportRef}
          className="board-viewport"
          data-tool={tool}
          role="region"
          aria-label={t.board.canvasLabel}
          style={{ backgroundSize: `${grid}px ${grid}px`, backgroundPosition: `${view.x}px ${view.y}px` }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerLeave={() => collab && room.cursor(null)}
          onPointerUp={(e) => finishGesture(e, false)}
          onPointerCancel={(e) => finishGesture(e, true)}
        >
          <div className="board-world" data-gliding={gliding || undefined} style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})` }}>
            {placed.map((el) => (
              <ElementView
                key={el.id}
                el={el}
                doc={shownDoc}
                selected={selected.has(el.id)}
                editing={editingId === el.id}
                snapIndex={snap?.id === el.id && !snap.none ? snap.index : undefined}
                cellIndex={
                  pickedList?.id === el.id
                    ? pickedIndex
                    : pickedTree?.id === el.id
                      ? pickedNode
                      : pickedGraph?.id === el.id
                        ? graphNode
                        : pickedRec?.id === el.id
                          ? recNode
                          : pickedIv?.id === el.id
                            ? ivIndex
                            : pickedUf?.id === el.id
                              ? ufNode
                              : pickedTrie?.id === el.id
                                ? trieNode
                                : undefined
                }
                edgeIndex={pickedGraph?.id === el.id ? graphEdge : undefined}
                onAddNode={canAdd(el) && el.type === 'graph' ? () => addGraphNodeTo(el) : undefined}
                onPickEdge={canAdd(el) && el.type === 'graph' ? (index) => pickEdge(el, index) : undefined}
                focusIndex={editingId === el.id ? editFocus : undefined}
                selectAll={editingId === el.id && freshText === el.id}
                onAddCell={
                  canAdd(el) && el.type === 'list' && !isBits(el)
                    ? () => insertCellAt(el, el.items.length)
                    : canAdd(el) && el.type === 'intervals' && el.items.length < m.INTERVALS_MAX
                      ? () => addIntervalTo(el)
                      : undefined
                }
                onToggleLink={canAdd(el) && m.isLinked(el) ? (gap) => toggleLinkAt(el, gap) : undefined}
                onAddChild={canAdd(el) && el.type === 'tree' ? (index) => addChildAt(el, index) : undefined}
                onAddCall={canAdd(el) && el.type === 'recursion' ? (parent) => addCallAt(el, parent) : undefined}
                onAddRow={
                  canAdd(el) && el.type === 'table'
                    ? () => apply(m.resizeTable(doc, el.id, 'row', 1))
                    : canAdd(el) && el.type === 'dp'
                      ? () => apply(m.resizeDp(doc, el.id, 'row', 1))
                      : undefined
                }
                onAddCol={
                  canAdd(el) && el.type === 'table' && el.variant !== 'dict'
                    ? () => apply(m.resizeTable(doc, el.id, 'col', 1))
                    : canAdd(el) && el.type === 'dp'
                      ? () => apply(m.resizeDp(doc, el.id, 'col', 1))
                      : undefined
                }
                register={register}
                onChange={(patch) => editElement(el.id, patch)}
                onDoneEditing={stopEditing}
              />
            ))}
            <svg className="board-ink" aria-hidden>
              <defs>
                {BOARD_COLORS.map((c) => (
                  <marker key={c} id={`board-head-${c}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                    <path d="M0 0L10 5L0 10z" fill={m.colorVar(c)} />
                  </marker>
                ))}
              </defs>
              {ink.map((el) => {
                if (el.type === 'range') {
                  const r = m.rangeRect(shownDoc, el);
                  if (!r) return null;
                  return (
                    <g key={el.id}>
                      {selected.has(el.id) && <rect x={r.x} y={r.y} width={r.w} height={r.h} rx={8} className="board-range-selected" />}
                      <rect x={r.x} y={r.y} width={r.w} height={r.h} rx={8} stroke={m.colorVar(el.color)} className="board-range" data-range={el.id} />
                    </g>
                  );
                }
                if (el.type === 'stroke') {
                  return (
                    <g key={el.id}>
                      {selected.has(el.id) && <path d={strokePath(el.points)} className="board-stroke-selected" />}
                      <path d={strokePath(el.points)} stroke={m.colorVar(el.color)} className="board-stroke" />
                    </g>
                  );
                }
                const shape = m.arrowShape(shownDoc, el, sizes);
                if (!shape) return null;
                const d = m.arrowPath(shape);
                return (
                  <g key={el.id}>
                    {selected.has(el.id) && <path d={d} fill="none" className="board-arrow-selected" />}
                    <path
                      d={d}
                      fill="none"
                      stroke={m.colorVar(el.color)}
                      className={el.dash ? 'board-arrow board-dashed' : 'board-arrow'}
                      markerEnd={el.head === 'none' ? undefined : `url(#board-head-${el.color})`}
                    />
                  </g>
                );
              })}
              {/* 選了一條箭頭：中間的圓點拖了會拉彎 */}
              {bendable && (
                <circle
                  className="board-bend-handle"
                  data-bend-handle
                  cx={bendable.shape.apex.x}
                  cy={bendable.shape.apex.y}
                  r={BEND_HANDLE_R / view.zoom}
                />
              )}
              {draft?.kind === 'pen' && <path d={strokePath(draft.points)} stroke={m.colorVar(color)} className="board-stroke" />}
              {draft?.kind === 'marquee' && (
                <rect className="board-marquee" x={draft.rect.x} y={draft.rect.y} width={draft.rect.w} height={draft.rect.h} />
              )}
              {draft?.kind === 'shape' &&
                (draft.shape.variant === 'rect' ? (
                  <rect
                    className="board-shape-draft"
                    x={draft.shape.x}
                    y={draft.shape.y}
                    width={draft.shape.w}
                    height={draft.shape.h}
                    rx={8}
                    stroke={m.colorVar(color)}
                  />
                ) : (
                  <ellipse
                    className="board-shape-draft"
                    cx={draft.shape.x + draft.shape.w / 2}
                    cy={draft.shape.y + draft.shape.h / 2}
                    rx={draft.shape.w / 2}
                    ry={draft.shape.h / 2}
                    stroke={m.colorVar(color)}
                  />
                ))}
              {draft?.kind === 'arrow' && (
                <line
                  x1={draft.from.x}
                  y1={draft.from.y}
                  x2={draft.to.x}
                  y2={draft.to.y}
                  stroke={m.colorVar(color)}
                  className="board-arrow board-arrow-draft"
                  markerEnd={draft.head === 'none' ? undefined : `url(#board-head-${color})`}
                />
              )}
            </svg>
            {/* 一起編輯的人的游標；縮放時大小不變 */}
            {room.status?.peers.map((peer) => {
              const at = room.cursors.get(peer.id);
              if (!at) return null;
              return (
                <div
                  key={peer.id}
                  className="board-peer-cursor"
                  data-peer={peer.color}
                  style={{ left: at.x, top: at.y, transform: `scale(${1 / view.zoom})` }}
                  aria-hidden
                >
                  <svg width="16" height="20" viewBox="0 0 16 20">
                    <path d="M1 1l13 9.5-6 .8-3.4 5.7z" />
                  </svg>
                  <span>{localGuestName(peer.name, locale)}</span>
                </div>
              );
            })}
          </div>

          {playIndex === null && doc.elements.length === 0 && (
            <div className="board-empty">
              <p>{viewOnly ? t.collab.viewEmpty : t.board.empty}</p>
              {/* 使用的一方給了這一題的範例：一鍵畫出來，不用自己去題目複製 */}
              {example && !viewOnly && (
                <button
                  type="button"
                  className="btn board-example"
                  data-ui
                  onClick={() => {
                    const error = drawExample(example);
                    if (error) toast(error);
                  }}
                >
                  {t.board.pasteExample.useProblem}
                  <code className="board-example-input">{example}</code>
                </button>
              )}
            </div>
          )}

          {playIndex !== null && (
            <PlaybackBar
              steps={steps}
              index={playIndex}
              autoPlay={autoPlay}
              onGo={goToStep}
              onToggleAuto={toggleAutoPlay}
              onExit={exitPlayback}
              onRestore={restoreFromStep}
              onDelete={deleteCurrentStep}
              onCaptionStart={() => {
                // 寫說明時停下來，不然打到一半就換到下一步
                setAutoPlay(false);
                setHistory((h) => m.checkpoint(h));
              }}
              onCaption={(caption) => setHistory((h) => m.replace(h, m.setStepCaption(h.present, playIndex, caption)))}
              onCaptionEnd={() => setHistory((h) => m.dropEmptyCheckpoint(h))}
              explain={explaining && Session && <Session index={playIndex} stepCount={steps.length} finishRef={finishExplain} onFinish={endExplain} />}
              readOnly={readOnlySteps || viewOnly}
            />
          )}

          {/* 上方一排：左邊是逐步播放，選取列放在中間，空間不夠時讓開，不會蓋住左邊 */}
          {playIndex === null && (
            <div className="board-top">
              <StepsWidget
                count={steps.length}
                full={steps.length >= m.MAX_STEPS}
                onCapture={viewOnly ? undefined : captureCurrentStep}
                onPlay={() => startPlayback(0, true)}
                recorded={
                  recordedStep && {
                    ...recordedStep,
                    caption: steps[recordedStep.index].caption,
                    onCaptionStart: () => setHistory((h) => m.checkpoint(h)),
                    onCaption: (caption) => setHistory((h) => m.replace(h, m.setStepCaption(h.present, recordedStep.index, caption))),
                    onCaptionEnd: () => setHistory((h) => m.dropEmptyCheckpoint(h)),
                    onDismiss: dismissRecorded,
                  }
                }
                onExplain={explain && !viewOnly ? startExplain : undefined}
              />
              {tool === 'select' && selected.size > 0 && (
                <div ref={watchOverflow} className="board-selbar" role="toolbar" aria-label={t.board.selectionLabel} data-ui>
                  {pickedGraph && graphEdge !== undefined ? (
                    <EdgeActions
                      key={`${pickedGraph.id}:${graphEdge}`}
                      graph={pickedGraph}
                      index={graphEdge}
                      onChange={(patch) => apply(m.updateGraphEdge(doc, pickedGraph.id, graphEdge, patch))}
                      onDelete={() => deleteEdgeAt(pickedGraph, graphEdge)}
                    />
                  ) : pickedGraph && graphNode !== undefined ? (
                    <GraphNodeActions
                      graph={pickedGraph}
                      index={graphNode}
                      onColor={(color) => apply(m.setGraphColor(doc, pickedGraph.id, graphNode, color))}
                      onAddPointer={() => addPointerOn(pickedGraph, graphNode)}
                      onConnect={(to) => apply(m.addGraphEdge(doc, pickedGraph.id, graphNode, to))}
                      onDelete={() => deleteGraphNodeAt(pickedGraph, graphNode)}
                    />
                  ) : pickedIv && ivIndex !== undefined ? (
                    <IntervalActions
                      key={`${pickedIv.id}:${ivIndex}`}
                      el={pickedIv}
                      index={ivIndex}
                      onChange={(patch) => apply(m.updateInterval(doc, pickedIv.id, ivIndex, patch))}
                      onMerge={() => apply(m.mergeWithNext(doc, pickedIv.id, ivIndex))}
                      onDelete={() => deleteIntervalAt(pickedIv, ivIndex)}
                    />
                  ) : pickedRec && recNode !== undefined ? (
                    <RecursionNodeActions
                      key={`${pickedRec.id}:${recNode}`}
                      tree={pickedRec}
                      index={recNode}
                      onChange={(patch) => apply(m.updateRecursionNode(doc, pickedRec.id, recNode, patch))}
                      onAddChild={() => addCallAt(pickedRec, recNode)}
                      onAddPointer={() => addPointerOn(pickedRec, recNode)}
                      onDelete={() => deleteCallAt(pickedRec, recNode)}
                    />
                  ) : pickedUf && ufNode !== undefined ? (
                    <UnionFindNodeActions el={pickedUf} index={ufNode} doc={doc} apply={apply} />
                  ) : pickedTrie && trieNode !== undefined ? (
                    <TrieNodeActions el={pickedTrie} index={trieNode} doc={doc} apply={apply} />
                  ) : pickedTree && pickedNode !== undefined ? (
                    <NodeActions
                      tree={pickedTree}
                      index={pickedNode}
                      onColor={(color) => apply(m.setNodeColor(doc, pickedTree.id, pickedNode, color))}
                      onAddPointer={() => addPointerOn(pickedTree, pickedNode)}
                      onAddChild={(index) => addChildAt(pickedTree, index)}
                      onDelete={() => deleteNodeAt(pickedTree, pickedNode)}
                    />
                  ) : pickedList && pickedIndex !== undefined ? (
                    <CellActions
                      list={pickedList}
                      index={pickedIndex}
                      onColor={(color) => apply(m.setCellColor(doc, pickedList.id, pickedIndex, color))}
                      onAddPointer={() => addPointerOn(pickedList, pickedIndex)}
                      onInsert={(index) => insertCellAt(pickedList, index)}
                      onDelete={() => deleteCellAt(pickedList, pickedIndex)}
                      onCycle={(index) => apply(m.setCycle(doc, pickedList.id, index))}
                      onFlip={() => apply(flipBit(doc, pickedList.id, pickedIndex))}
                    />
                  ) : (
                    <>
                      {selected.size > 1 && <span className="board-selbar-title">{t.board.selectedCount(selected.size)}</span>}
                      {/* 串列的箭頭要選取後才點得動，不說的話很難發現（反轉串列就靠它） */}
                      {[...selected].some((id) => {
                        const el = m.findElement(doc, id);
                        return el !== undefined && m.isLinked(el) && el.items.length > 1;
                      }) && <span className="board-selbar-hint">{t.board.linkHint}</span>}
                      {pair && (
                        <button type="button" className="btn btn-small" onClick={() => frameBetween(pair)}>
                          {t.board.actions.frameBetween}
                        </button>
                      )}
                      {single?.type === 'text' && single.variant === 'code' && single.line !== undefined && (
                        <CodeTraceActions el={single} doc={doc} apply={apply} record={traceRecord} onRecord={setTraceRecord} />
                      )}
                      {single && <SelectionActions key={single.id} el={single} doc={doc} sizes={sizes} apply={apply} onEdit={() => startEditing(single.id)} />}
                      {/* 箭頭和範圍框要連著的東西一起選才複製得出來 */}
                      {[...selected].some((id) => !['arrow', 'range'].includes(m.findElement(doc, id)?.type ?? '')) && (
                        <button type="button" className="btn btn-small" onClick={duplicateSelected}>
                          {t.board.actions.duplicate}
                        </button>
                      )}
                      <button type="button" className="btn btn-small btn-danger" onClick={removeSelected}>
                        {t.board.actions.delete}
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>
          )}

          {/* 播放時下方換成播放列；只能看的人沒有工具 */}
          {playIndex === null && !viewOnly && (
            <div className="board-tools" role="toolbar" aria-label={t.board.toolbarLabel} data-ui>
              {TOOLS.map((id) => (
                <button
                  key={id}
                  type="button"
                  className="board-tool"
                  aria-pressed={tool === id}
                  aria-label={t.board.tools[id]}
                  title={t.board.tools[id]}
                  onClick={() => chooseTool(id)}
                >
                  {TOOL_ICONS[id]}
                </button>
              ))}
              <span className="board-tools-sep" aria-hidden />
              <span className="board-colors" data-open={colorsOpen || undefined}>
                {BOARD_COLORS.map((c) => (
                  <button
                    key={c}
                    type="button"
                    className="board-swatch"
                    aria-pressed={color === c}
                    aria-label={t.board.colors[c]}
                    title={t.board.colors[c]}
                    style={{ color: m.colorVar(c) }}
                    onClick={() => pickColor(c)}
                  />
                ))}
              </span>
              <span className="board-tools-sep" aria-hidden />
              <button type="button" className="board-tool" aria-label={t.board.undo} title={t.board.undo} disabled={history.past.length === 0} onClick={undo}>
                {ICON_UNDO}
              </button>
              <button type="button" className="board-tool" aria-label={t.board.redo} title={t.board.redo} disabled={history.future.length === 0} onClick={redo}>
                {ICON_REDO}
              </button>
              <span className="board-tools-sep" aria-hidden />
              <button
                type="button"
                className="board-tool board-tool-danger"
                aria-label={t.board.clear}
                title={t.board.clear}
                disabled={doc.elements.length === 0}
                onClick={() => {
                  setClearSteps(true);
                  setConfirmClear(true);
                }}
              >
                {ICON_CLEAR}
              </button>
            </div>
          )}

          <div className="board-zoom" data-ui>
            <button type="button" className="board-tool board-zoom-in" aria-label={t.board.zoomIn} title={t.board.zoomIn} onClick={() => zoomCenter(1.2)}>
              +
            </button>
            <button
              type="button"
              className="board-zoom-value"
              aria-label={t.board.zoomReset}
              title={t.board.zoomReset}
              onClick={() => zoomCenter(1 / view.zoom)}
            >
              {Math.round(view.zoom * 100)}%
            </button>
            <button type="button" className="board-tool board-zoom-out" aria-label={t.board.zoomOut} title={t.board.zoomOut} onClick={() => zoomCenter(1 / 1.2)}>
              −
            </button>
            <button type="button" className="board-tool" aria-label={t.board.fit} title={t.board.fit} onClick={() => fitTo(doc, sizes)}>
              {ICON_FIT}
            </button>
            <button type="button" className="board-tool" aria-label={t.board.help} title={t.board.help} aria-expanded={showHelp} onClick={() => setShowHelp((v) => !v)}>
              ?
            </button>
          </div>

          {showHelp && <HelpPanel actions={helpActions} onAction={() => setShowHelp(false)} />}
        </div>
      </div>

      <PasteExampleDialog open={pasting} onClose={() => setPasting(false)} onDraw={drawExample} />

      <Dialog
        open={confirmClear}
        onClose={() => setConfirmClear(false)}
        title={t.board.clearTitle}
        footer={
          <div className="btn-row" style={{ justifyContent: 'flex-end' }}>
            <button type="button" className="btn" onClick={() => setConfirmClear(false)}>
              {t.common.cancel}
            </button>
            <button type="button" className="btn btn-danger" onClick={() => clearBoard(steps.length > 0 && clearSteps)}>
              {t.board.clearConfirm}
            </button>
          </div>
        }
      >
        <p>{t.board.clearBody}</p>
        {steps.length > 0 && (
          <label className="board-clear-steps">
            <input type="checkbox" checked={clearSteps} onChange={(e) => setClearSteps(e.target.checked)} />
            {t.board.clearSteps(steps.length)}
          </label>
        )}
      </Dialog>

      {explained && Review && <Review result={explained.result} steps={steps} onAgain={startExplain} onClose={() => setExplained(null)} />}

      {ghost && (
        <div className="board-ghost" style={{ left: ghost.x, top: ghost.y }} aria-hidden>
          {t.board.kinds[ghost.kind]}
        </div>
      )}
    </div>
  );
}

interface CellActionsProps {
  list: m.ElementOf<'list'>;
  index: number;
  onColor: (color: CellColor | null) => void;
  onAddPointer: () => void;
  onInsert: (index: number) => void;
  onDelete: () => void;
  /** 鏈結串列：尾巴接回這一格；undefined 是拿掉環 */
  onCycle: (index: number | undefined) => void;
  /** 位元列：翻轉這一位 */
  onFlip: () => void;
}

/** 底色選擇：不上色和六種顏色 */
function CellColors({ current, onColor }: { current: CellColor | null; onColor: (color: CellColor | null) => void }) {
  const { t } = useI18n();
  return (
    <span className="board-cell-colors" role="group" aria-label={t.board.cellColor}>
      <button
        type="button"
        className="board-cell-swatch"
        data-color="none"
        aria-label={t.board.cellColors.none}
        title={t.board.cellColors.none}
        aria-pressed={current === null}
        onClick={() => onColor(null)}
      />
      {CELL_COLORS.map((color) => (
        <button
          key={color}
          type="button"
          className="board-cell-swatch"
          data-color={color}
          aria-label={t.board.cellColors[color]}
          title={t.board.cellColors[color]}
          aria-pressed={current === color}
          onClick={() => onColor(color)}
        />
      ))}
    </span>
  );
}

/** 選了陣列的一格：上底色、在這格加指標、在旁邊插入、刪掉這格；鏈結串列還可以讓尾巴接回這裡 */
function CellActions({ list, index, onColor, onAddPointer, onInsert, onDelete, onCycle, onFlip }: CellActionsProps) {
  const { t } = useI18n();
  const a = t.board.actions;
  // 堆疊是直的：index 越大越上面
  const vertical = list.variant === 'stack';
  // 位元列的寬度用「改成數字」或「用文字建立」改，這裡只翻轉、上色、加指標
  if (isBits(list)) {
    return (
      <>
        <span className="board-selbar-title">{t.board.bits.bit(list.items.length - 1 - index)}</span>
        <button type="button" className="btn btn-small" onClick={onFlip}>
          {t.board.bits.flip}
        </button>
        <CellColors current={list.colors?.[index] ?? null} onColor={onColor} />
        <button type="button" className="btn btn-small" onClick={onAddPointer}>
          {a.addPointer}
        </button>
      </>
    );
  }
  return (
    <>
      <span className="board-selbar-title">{list.variant === 'linked' ? t.board.nodeLabel(list.items[index]) : t.board.cellLabel(index)}</span>
      <CellColors current={list.colors?.[index] ?? null} onColor={onColor} />
      {list.variant === 'linked' && (
        <button type="button" className="btn btn-small" onClick={() => onCycle(list.cycle === index ? undefined : index)}>
          {list.cycle === index ? a.removeCycle : a.cycleHere}
        </button>
      )}
      {m.holdsPointers(list) && (
        <button type="button" className="btn btn-small" onClick={onAddPointer}>
          {a.addPointer}
        </button>
      )}
      <button type="button" className="btn btn-small" onClick={() => onInsert(vertical ? index + 1 : index)}>
        {vertical ? a.insertAbove : a.insertLeft}
      </button>
      <button type="button" className="btn btn-small" onClick={() => onInsert(vertical ? index : index + 1)}>
        {vertical ? a.insertBelow : a.insertRight}
      </button>
      <button type="button" className="btn btn-small btn-danger" disabled={list.items.length <= 1} onClick={onDelete}>
        {m.isLinked(list) ? a.deleteNode : a.deleteCell}
      </button>
    </>
  );
}

interface NodeActionsProps {
  tree: m.ElementOf<'tree'>;
  index: number;
  onColor: (color: CellColor | null) => void;
  onAddPointer: () => void;
  /** 參數是新子節點的位置 */
  onAddChild: (index: number) => void;
  onDelete: () => void;
}

/** 選了二元樹的一個節點：上底色、加指標、加左右子節點、刪掉這個子樹 */
function NodeActions({ tree, index, onColor, onAddPointer, onAddChild, onDelete }: NodeActionsProps) {
  const { t } = useI18n();
  const a = t.board.actions;
  const left = 2 * index + 1;
  const right = 2 * index + 2;
  const canAdd = (child: number) => child < m.TREE_MAX_NODES && !m.hasTreeNode(tree, child);
  return (
    <>
      <span className="board-selbar-title">{t.board.nodeLabel(tree.nodes[index] ?? '')}</span>
      {/* 最常用的放前面：手機上選取列只有一列，後面的要往右滑 */}
      <button type="button" className="btn btn-small" disabled={!canAdd(left)} onClick={() => onAddChild(left)}>
        {a.addLeftChild}
      </button>
      <button type="button" className="btn btn-small" disabled={!canAdd(right)} onClick={() => onAddChild(right)}>
        {a.addRightChild}
      </button>
      <CellColors current={tree.colors?.[index] ?? null} onColor={onColor} />
      <button type="button" className="btn btn-small" onClick={onAddPointer}>
        {a.addPointer}
      </button>
      <button type="button" className="btn btn-small btn-danger" disabled={index === 0} onClick={onDelete}>
        {a.deleteSubtree}
      </button>
    </>
  );
}

interface IntervalActionsProps {
  el: m.ElementOf<'intervals'>;
  index: number;
  onChange: (patch: m.IntervalPatch) => void;
  onMerge: () => void;
  onDelete: () => void;
}

/** 選了一個區間：上底色、改起點終點、和下一列合併、標成移除、刪掉 */
function IntervalActions({ el, index, onChange, onMerge, onDelete }: IntervalActionsProps) {
  const { t } = useI18n();
  const v = t.board.intervals;
  const item = el.items[index];
  const number = (field: 'a' | 'b') => (text: string) => {
    const value = Number(text);
    if (text.trim() && Number.isFinite(value)) onChange(field === 'a' ? { a: value } : { b: value });
  };
  return (
    <>
      <span className="board-selbar-title">{m.intervalText(item)}</span>
      <CellColors current={item.color ?? null} onColor={(color) => onChange({ color })} />
      <SelbarField key={`a:${item.a}`} label={v.start} value={m.formatValue(item.a)} onCommit={number('a')} />
      <SelbarField key={`b:${item.b}`} label={v.end} value={m.formatValue(item.b)} onCommit={number('b')} />
      <button type="button" className="btn btn-small" disabled={!m.canMergeNext(el, index)} onClick={onMerge}>
        {v.mergeNext}
      </button>
      <button type="button" className="btn btn-small" aria-pressed={!!item.removed} onClick={() => onChange({ removed: !item.removed })}>
        {item.removed ? v.restore : v.remove}
      </button>
      <button type="button" className="btn btn-small btn-danger" onClick={onDelete}>
        {v.delete}
      </button>
    </>
  );
}

interface RecursionNodeActionsProps {
  tree: m.ElementOf<'recursion'>;
  index: number;
  onChange: (patch: m.RecursionPatch) => void;
  onAddChild: () => void;
  onAddPointer: () => void;
  onDelete: () => void;
}

/** 選了遞迴樹的一個呼叫：上底色、加子呼叫、寫回傳值和上面那條邊的字、剪掉這枝、加指標、刪除 */
function RecursionNodeActions({ tree, index, onChange, onAddChild, onAddPointer, onDelete }: RecursionNodeActionsProps) {
  const { t } = useI18n();
  const a = t.board.actions;
  const r = t.board.recursion;
  const node = tree.nodes[index];
  const canAdd = m.addRecursionChild({ elements: [tree] }, tree.id, index) !== null;
  return (
    <>
      <span className="board-selbar-title">{t.board.nodeLabel(node.text)}</span>
      <CellColors current={node.color ?? null} onColor={(color) => onChange({ color })} />
      <button type="button" className="btn btn-small" disabled={!canAdd} title={canAdd ? undefined : r.full} onClick={onAddChild}>
        {r.addCall}
      </button>
      <SelbarField key={`ret:${node.ret ?? ''}`} label={r.ret} value={node.ret ?? ''} onCommit={(ret) => onChange({ ret })} />
      {index > 0 && <SelbarField key={`edge:${node.edge ?? ''}`} label={r.edge} value={node.edge ?? ''} onCommit={(edge) => onChange({ edge })} />}
      {index > 0 && (
        <button type="button" className="btn btn-small" aria-pressed={!!node.cut} onClick={() => onChange({ cut: !node.cut })}>
          {node.cut ? r.uncut : r.cut}
        </button>
      )}
      <button type="button" className="btn btn-small" onClick={onAddPointer}>
        {a.addPointer}
      </button>
      <button type="button" className="btn btn-small btn-danger" disabled={index === 0} onClick={onDelete}>
        {a.deleteSubtree}
      </button>
    </>
  );
}

/** 選取列上的小輸入框：按 Enter 或離開時才寫進白板，一次一筆復原紀錄 */
function SelbarField({ label, value, onCommit }: { label: string; value: string; onCommit: (value: string) => void }) {
  const [draft, setDraft] = useState(value);
  const commit = () => {
    if (draft.trim() !== value) onCommit(draft.trim());
  };
  return (
    <input
      className="input board-weight board-rec-field"
      value={draft}
      aria-label={label}
      placeholder={label}
      maxLength={12}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter') commit();
      }}
    />
  );
}

interface GraphNodeActionsProps {
  graph: m.ElementOf<'graph'>;
  index: number;
  onColor: (color: CellColor | null) => void;
  onAddPointer: () => void;
  onConnect: (to: number) => void;
  onDelete: () => void;
}

/** 選了圖的一個節點：上底色、加指標、連到別的節點、刪掉它 */
function GraphNodeActions({ graph, index, onColor, onAddPointer, onConnect, onDelete }: GraphNodeActionsProps) {
  const { t } = useI18n();
  const a = t.board.actions;
  const connected = (to: number) => graph.edges.some((e) => (e.a === index && e.b === to) || (!graph.directed && e.a === to && e.b === index));
  const targets = graph.nodes.map((_, i) => i).filter((i) => i !== index && !connected(i));
  return (
    <>
      <span className="board-selbar-title">{t.board.nodeLabel(graph.nodes[index])}</span>
      <CellColors current={graph.colors?.[index] ?? null} onColor={onColor} />
      <button type="button" className="btn btn-small" onClick={onAddPointer}>
        {a.addPointer}
      </button>
      {targets.length > 0 && graph.edges.length < m.GRAPH_MAX_EDGES && (
        <select
          className="select board-connect"
          aria-label={a.connectTo}
          value=""
          onChange={(e) => {
            if (e.target.value !== '') onConnect(Number(e.target.value));
          }}
        >
          <option value="">{a.connectTo}</option>
          {targets.map((i) => (
            <option key={i} value={i}>
              {graph.nodes[i]}
            </option>
          ))}
        </select>
      )}
      <button type="button" className="btn btn-small btn-danger" disabled={graph.nodes.length <= 1} onClick={onDelete}>
        {a.deleteNode}
      </button>
    </>
  );
}

interface EdgeActionsProps {
  graph: m.ElementOf<'graph'>;
  index: number;
  onChange: (patch: { w?: string; mark?: boolean }) => void;
  onDelete: () => void;
}

/** 選了圖的一條邊：標記走過、寫權重、刪掉它 */
function EdgeActions({ graph, index, onChange, onDelete }: EdgeActionsProps) {
  const { t } = useI18n();
  const a = t.board.actions;
  const edge = graph.edges[index];
  const [weight, setWeight] = useState(edge.w ?? '');
  const commitWeight = () => {
    if (weight.trim() !== (edge.w ?? '')) onChange({ w: weight.trim() });
  };
  return (
    <>
      <span className="board-selbar-title">{t.board.edgeLabel(graph.nodes[edge.a], graph.nodes[edge.b], !!graph.directed)}</span>
      <button type="button" className="btn btn-small" aria-pressed={!!edge.mark} onClick={() => onChange({ mark: !edge.mark })}>
        {edge.mark ? a.unmarkEdge : a.markEdge}
      </button>
      <input
        className="input board-weight"
        value={weight}
        aria-label={t.board.edgeWeight}
        placeholder={t.board.edgeWeight}
        maxLength={12}
        onChange={(e) => setWeight(e.target.value)}
        onBlur={commitWeight}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Enter') commitWeight();
        }}
      />
      <button type="button" className="btn btn-small btn-danger" onClick={onDelete}>
        {a.deleteEdge}
      </button>
    </>
  );
}

/** 鏈結串列和二元樹：貼題目的範例直接建立 */
interface StructureTextFormProps {
  el: TextElement;
  doc: m.BoardDoc;
  sizes: m.Sizes;
  apply: (doc: m.BoardDoc) => void;
  onClose: () => void;
}

function StructureTextForm({ el, doc, sizes, apply, onClose }: StructureTextFormProps) {
  const { t } = useI18n();
  const s = t.board.structureText;
  const [text, setText] = useState(() => structureText(el));
  const [error, setError] = useState('');
  // 遞迴樹一行一個呼叫：Enter 換行，Ctrl+Enter 套用
  const outline = el.type === 'recursion';
  const field = {
    value: text,
    'aria-label': s.label,
    placeholder: textPlaceholder(el, s),
    autoFocus: true,
    spellCheck: false,
  };
  const onTextChange = (value: string) => {
    setText(value);
    setError('');
  };
  return (
    <form
      className="board-text-form"
      onSubmit={(e) => {
        e.preventDefault();
        const result = applyStructureText(doc, el.id, text);
        if ('error' in result) {
          setError(s.errors[result.error]);
          return;
        }
        apply(m.settleElement(result.doc, el.id, sizes));
        onClose();
      }}
    >
      {outline ? (
        <textarea
          {...field}
          className="input board-text-outline"
          rows={Math.min(12, Math.max(5, text.split('\n').length + 1))}
          maxLength={6000}
          onChange={(e) => onTextChange(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Escape') onClose();
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              e.currentTarget.form?.requestSubmit();
            }
          }}
        />
      ) : (
        <input
          {...field}
          className="input"
          maxLength={2000}
          onChange={(e) => onTextChange(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Escape') onClose();
          }}
        />
      )}
      <button type="submit" className="btn btn-small btn-primary">
        {t.board.actions.applyText}
      </button>
      <button type="button" className="btn btn-small btn-quiet" onClick={onClose}>
        {t.common.cancel}
      </button>
      {error && (
        <span className="board-text-error" role="alert">
          {error}
        </span>
      )}
    </form>
  );
}

/** 「用文字建立」的輸入框提示：依元件種類舉例 */
function textPlaceholder(el: TextElement, s: ReturnType<typeof useI18n>['t']['board']['structureText']): string {
  switch (el.type) {
    case 'tree':
      return s.tree;
    case 'graph':
      return s.graph;
    case 'recursion':
      return s.recursion;
    case 'dp':
      return s.dp;
    case 'intervals':
      return s.intervals;
    case 'unionFind':
      return s.unionFind;
    case 'trie':
      return s.trie;
    case 'table':
      return el.variant === 'dict' ? s.dict : s.grid;
    case 'list':
      if (isBits(el)) return s.bits;
      return el.variant === 'linked' ? s.linked : s.list;
  }
}

/** 選了一個元件時，依種類多出來的操作 */
interface SelectionActionsProps {
  el: m.BoardElement;
  doc: m.BoardDoc;
  sizes: m.Sizes;
  apply: (doc: m.BoardDoc) => void;
  onEdit: () => void;
}

function SelectionActions({ el, doc, sizes, apply, onEdit }: SelectionActionsProps) {
  const { t } = useI18n();
  const a = t.board.actions;
  const r = t.board.recursion;
  const [writing, setWriting] = useState(false);
  const buttons: [string, () => void][] = [];
  const structure = acceptsText(el) ? el : undefined;
  const heapControls = m.isHeap(el) && !writing ? <HeapActions key={el.id} el={el} doc={doc} apply={apply} /> : null;
  const dpControls = el.type === 'dp' && !writing ? <DpActions key={el.id} el={el} doc={doc} apply={apply} /> : null;
  const structureControls = writing ? null : isBits(el) ? (
    <BitsActions key={el.id} el={el} doc={doc} apply={apply} />
  ) : el.type === 'unionFind' ? (
    <UnionFindActions key={el.id} el={el} doc={doc} apply={apply} />
  ) : el.type === 'trie' ? (
    <TrieActions key={el.id} el={el} doc={doc} apply={apply} />
  ) : null;
  if (structure && writing) return <StructureTextForm el={structure} doc={doc} sizes={sizes} apply={apply} onClose={() => setWriting(false)} />;
  if (structure) buttons.push([a.fromText, () => setWriting(true)]);
  if (el.type === 'graph') {
    buttons.push([el.directed ? a.makeUndirected : a.makeDirected, () => apply(m.setDirected(doc, el.id, !el.directed))]);
  }
  if (el.type === 'recursion') {
    buttons.push([el.repeats ? r.repeatsOff : r.repeatsOn, () => apply(m.setRepeats(doc, el.id, !el.repeats))]);
  }
  if (el.type === 'intervals') {
    const v = t.board.intervals;
    buttons.push([v.sort, () => apply(m.sortIntervals(doc, el.id))], [el.sweep === undefined ? v.sweepOn : v.sweepOff, () => apply(m.toggleSweep(doc, el.id))]);
    if (el.sweep !== undefined) {
      buttons.push([v.prevPoint, () => apply(m.stepSweep(doc, el.id, 'prev'))], [v.nextPoint, () => apply(m.stepSweep(doc, el.id, 'next'))]);
    }
  }
  if (el.type === 'dp') {
    buttons.push(
      [t.board.dp.clear, () => apply(m.clearDpValues(doc, el.id))],
      [a.removeRow, () => apply(m.resizeDp(doc, el.id, 'row', -1))],
      [a.removeCol, () => apply(m.resizeDp(doc, el.id, 'col', -1))],
    );
  }
  if (m.isPlaced(el) && el.type !== 'shape') buttons.push([a.edit, onEdit]);
  // 程式碼可以逐行追蹤（追蹤中的操作在 CodeTraceActions）
  if (el.type === 'text' && el.variant === 'code') {
    const tracing = el.line !== undefined;
    buttons.push([tracing ? t.board.code.stop : t.board.code.trace, () => apply(m.setCodeTracing(doc, el.id, !tracing))]);
  }
  // 元件庫只有「文字」，選取後可以切換成標題
  if (el.type === 'text' && (el.variant === 'text' || el.variant === 'heading')) {
    const heading = el.variant === 'heading';
    buttons.push([
      heading ? a.makeBody : a.makeHeading,
      () => apply(m.updateElement<m.ElementOf<'text'>>(doc, el.id, { variant: heading ? 'text' : 'heading' })),
    ]);
  }
  // 加格子、加列、加欄用元件旁邊的「＋」；陣列刪格子先點那一格
  if (el.type === 'table') {
    buttons.push([a.removeRow, () => apply(m.resizeTable(doc, el.id, 'row', -1))]);
    // 字典固定是 key、value 兩欄
    if (el.variant !== 'dict') buttons.push([a.removeCol, () => apply(m.resizeTable(doc, el.id, 'col', -1))]);
  }
  if (el.type === 'arrow') {
    const plain = el.head === 'none';
    buttons.push([plain ? a.makeArrow : a.makeLine, () => apply(m.setArrowHead(doc, el.id, plain ? 'end' : 'none'))]);
    // 拉彎用線中間的把手；拉直一鍵回來
    if (el.bend) buttons.push([a.straighten, () => apply(m.updateElement<m.ElementOf<'arrow'>>(doc, el.id, { bend: undefined }))]);
  }
  if (el.type === 'arrow' || el.type === 'shape') {
    buttons.push([el.dash ? a.makeSolid : a.makeDashed, () => apply(m.setDashed(doc, new Set([el.id]), !el.dash))]);
  }
  const attachedTo = el.type === 'pointer' && el.attach ? m.findElement(doc, el.attach.id)?.type : undefined;
  if (el.type === 'pointer' && attachedTo === 'tree') {
    buttons.push(
      [a.pointerToParent, () => apply(m.stepTreePointer(doc, el.id, 'up'))],
      [a.pointerToLeft, () => apply(m.stepTreePointer(doc, el.id, 'left'))],
      [a.pointerToRight, () => apply(m.stepTreePointer(doc, el.id, 'right'))],
    );
  } else if (el.type === 'pointer' && attachedTo === 'recursion') {
    // 照呼叫的順序走，追蹤 DFS 跑到哪裡
    buttons.push(
      [r.prevCall, () => apply(m.stepRecursionPointer(doc, el.id, 'prev'))],
      [r.nextCall, () => apply(m.stepRecursionPointer(doc, el.id, 'next'))],
      [r.toCaller, () => apply(m.stepRecursionPointer(doc, el.id, 'up'))],
    );
  } else if (el.type === 'pointer' && el.attach) {
    buttons.push([a.pointerLeft, () => apply(m.shiftPointer(doc, el.id, -1))], [a.pointerRight, () => apply(m.shiftPointer(doc, el.id, 1))]);
  }
  return (
    <>
      {heapControls}
      {dpControls}
      {structureControls}
      {buttons.map(([label, onClick]) => (
        <button key={label} type="button" className="btn btn-small" onClick={onClick}>
          {label}
        </button>
      ))}
    </>
  );
}

/**
 * DP 表：正在填的那一格寫值，按 Enter 填進去並跳到下一個還沒填的格子；可以把每一格記成逐步播放。
 * 也在這裡選相依關係（箭頭）、往回看幾格和填表的順序
 */
function DpActions({ el, doc, apply }: { el: m.ElementOf<'dp'>; doc: m.BoardDoc; apply: (doc: m.BoardDoc) => void }) {
  const { t } = useI18n();
  const d = t.board.dp;
  const [record, setRecord] = useState(false);
  const oneD = m.isDp1d(el);
  const at = el.at;
  const key = at ? `${at.r}:${at.c}` : '';
  const current = at ? (el.cells[at.r]?.[at.c] ?? '') : '';
  // 打到一半的值跟著它屬於的格子；換格子時改顯示那一格的值，輸入框不重建，游標留在裡面
  const [draft, setDraft] = useState({ key, value: current });
  const shown = draft.key === key ? draft.value : current;
  const presets = oneD ? m.DP_DEPS_1D : m.DP_DEPS_2D;
  const options = el.deps && !presets.includes(el.deps) ? [...presets, el.deps] : presets;
  return (
    <>
      {at && <span className="board-selbar-title">{m.dpName(el, at)}</span>}
      {at && (
        <input
          className="input board-weight board-dp-value"
          value={shown}
          aria-label={d.value}
          placeholder={d.value}
          title={d.valueHint}
          maxLength={40}
          onChange={(e) => setDraft({ key, value: e.target.value })}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Escape') e.currentTarget.blur();
            if (e.key !== 'Enter') return;
            e.preventDefault();
            apply(m.fillDpCell(doc, el.id, shown.trim(), record));
            setDraft({ key: '', value: '' });
          }}
        />
      )}
      <button type="button" className="btn btn-small" aria-label={d.prev} title={d.prev} onClick={() => apply(m.stepDpCursor(doc, el.id, 'prev'))}>
        ←
      </button>
      <button type="button" className="btn btn-small" aria-label={d.next} title={d.next} onClick={() => apply(m.stepDpCursor(doc, el.id, 'next'))}>
        →
      </button>
      <select
        className="input board-dp-deps"
        value={el.deps ?? ''}
        aria-label={d.dependsOn}
        title={d.dependsOn}
        onChange={(e) => apply(m.setDpDeps(doc, el.id, (e.target.value || undefined) as m.DpDeps | undefined))}
      >
        <option value="">{d.noArrows}</option>
        {options.map((deps) => (
          <option key={deps} value={deps}>
            {m.DP_DEP_FORMULAS[deps]}
          </option>
        ))}
      </select>
      {el.deps === 'steps' && (
        <SelbarField
          key={`steps:${(el.steps ?? []).join(',')}`}
          label={d.steps}
          value={(el.steps ?? []).join(', ')}
          onCommit={(value) => apply(m.setDpDeps(doc, el.id, 'steps', value.split(/[^0-9]+/).filter(Boolean).map(Number)))}
        />
      )}
      {!oneD && (
        <button type="button" className="btn btn-small" onClick={() => apply(m.setDpOrder(doc, el.id, el.order === 'up' ? 'down' : 'up'))}>
          {el.order === 'up' ? d.orderUp : d.orderDown}
        </button>
      )}
      <label className="board-heap-record">
        <input type="checkbox" checked={record} onChange={(e) => setRecord(e.target.checked)} />
        {d.record}
      </label>
    </>
  );
}

interface CodeTraceActionsProps {
  el: m.ElementOf<'text'>;
  doc: m.BoardDoc;
  apply: (doc: m.BoardDoc) => void;
  record: boolean;
  onRecord: (on: boolean) => void;
}

/** 程式碼逐行追蹤中：現在第幾行、上一行、下一行，和「每走一行記成一步」 */
function CodeTraceActions({ el, doc, apply, record, onRecord }: CodeTraceActionsProps) {
  const { t } = useI18n();
  const c = t.board.code;
  const lines = m.codeLines(el);
  const current = Math.min(el.line ?? 0, lines.length - 1);
  const go = (dir: 'next' | 'prev') => apply(m.traceCodeTo(doc, el.id, m.nextCodeLine(el, dir), record));
  return (
    <>
      <span className="board-selbar-title">{c.line(current + 1)}</span>
      <button type="button" className="btn btn-small" aria-label={c.prev} title={c.prev} disabled={m.nextCodeLine(el, 'prev') === current} onClick={() => go('prev')}>
        ↑
      </button>
      <button type="button" className="btn btn-small" aria-label={c.next} title={c.next} disabled={m.nextCodeLine(el, 'next') === current} onClick={() => go('next')}>
        ↓
      </button>
      <label className="board-heap-record" title={c.recordHint}>
        <input type="checkbox" checked={record} onChange={(e) => onRecord(e.target.checked)} />
        {c.record}
      </label>
    </>
  );
}

/** 堆積：push、pop、heapify，切換最小堆／最大堆和畫法；可以把每一次交換記成逐步播放 */
function HeapActions({ el, doc, apply }: { el: m.ElementOf<'list'>; doc: m.BoardDoc; apply: (doc: m.BoardDoc) => void }) {
  const { t } = useI18n();
  const h = t.board.heap;
  const toast = useNotice();
  const [value, setValue] = useState('');
  const [record, setRecord] = useState(false);
  const run = (steps: m.HeapStep[]) => {
    if (steps.length === 0) return;
    apply(record ? m.recordHeapSteps(doc, steps) : steps[steps.length - 1].doc);
  };
  const full = el.items.length >= m.HEAP_MAX;
  const view = el.view ?? 'both';
  return (
    <>
      <form
        className="board-heap-push"
        onSubmit={(e) => {
          e.preventDefault();
          if (!value.trim() || full) return;
          run(m.heapPush(doc, el.id, value.trim()));
          setValue('');
        }}
      >
        <input
          className="input board-weight"
          value={value}
          aria-label={h.value}
          placeholder={h.value}
          maxLength={40}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => e.stopPropagation()}
        />
        <button type="submit" className="btn btn-small" disabled={!value.trim() || full} title={full ? h.full : undefined}>
          {h.push}
        </button>
      </form>
      <button
        type="button"
        className="btn btn-small"
        disabled={el.items.length === 0}
        onClick={() => {
          const popped = m.heapPop(doc, el.id);
          if (!popped) return;
          run(popped.steps);
          toast(h.popped(popped.value));
        }}
      >
        {h.pop}
      </button>
      <button type="button" className="btn btn-small" disabled={m.heapViolations(el).size === 0} onClick={() => run(m.heapify(doc, el.id))}>
        {h.heapify}
      </button>
      <button type="button" className="btn btn-small" onClick={() => apply(m.setHeapOrder(doc, el.id, el.order === 'max' ? 'min' : 'max'))}>
        {el.order === 'max' ? h.makeMin : h.makeMax}
      </button>
      <button type="button" className="btn btn-small" title={h.viewHint} onClick={() => apply(m.cycleHeapView(doc, el.id))}>
        {h.views[view]}
      </button>
      <label className="board-heap-record">
        <input type="checkbox" checked={record} onChange={(e) => setRecord(e.target.checked)} />
        {h.record}
      </label>
    </>
  );
}

/** 在二元樹上，方向鍵對應的走法 */
function arrowDirection(key: string): m.TreeDirection {
  return key === 'ArrowLeft' ? 'left' : key === 'ArrowRight' ? 'right' : key === 'ArrowUp' ? 'up' : 'down';
}

/** 在遞迴樹上：← → 照呼叫的順序走，↑ 回到呼叫者，↓ 到第一個子呼叫 */
function recursionDirection(key: string): m.RecursionDirection {
  return key === 'ArrowLeft' ? 'prev' : key === 'ArrowRight' ? 'next' : key === 'ArrowUp' ? 'up' : 'down';
}

/** 用 canvas 量文字寬度，匯出時換行和截斷才跟畫面一致 */
/**
 * 手機上選取列一行放不下時可以左右滑，但捲軸藏起來了：兩邊還有東西就標上 data-more，CSS 在那一邊淡出，看得出還能滑。
 * 當 callback ref 用；捲動、大小或內容改變時重算
 */
function watchOverflow(node: HTMLElement | null): (() => void) | undefined {
  if (!node) return;
  const update = () => {
    const more = [node.scrollLeft > 1 && 'start', node.scrollLeft + node.clientWidth < node.scrollWidth - 1 && 'end'].filter(Boolean).join(' ');
    if (more) node.dataset.more = more;
    else delete node.dataset.more;
  };
  update();
  node.addEventListener('scroll', update, { passive: true });
  const resize = new ResizeObserver(update);
  resize.observe(node);
  const content = new MutationObserver(update);
  content.observe(node, { childList: true, subtree: true, characterData: true });
  return () => {
    node.removeEventListener('scroll', update);
    resize.disconnect();
    content.disconnect();
  };
}

function canvasMeasure(): Measure {
  const context = document.createElement('canvas').getContext('2d');
  return (value, font) => {
    if (!context) return estimateWidth(value, font);
    context.font = font;
    return context.measureText(value).width;
  };
}

/** SVG 畫到 canvas 上轉成 PNG；兩倍解析度，但邊長不超過瀏覽器 canvas 的上限 */
async function svgToPng(svg: string, width: number, height: number): Promise<Blob> {
  const scale = Math.min(2, 8000 / Math.max(width, height));
  const image = new Image();
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Canvas is not available');
  context.scale(scale, scale);
  context.drawImage(image, 0, 0, width, height);
  return new Promise((resolve, reject) => canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('PNG encoding failed'))), 'image/png'));
}

function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** 讓元件的中心落在 at */
function centered(el: m.Placed, at: m.Point): m.Point {
  const { w, h } = m.sizeOf(el);
  return { x: Math.round(at.x - w / 2), y: Math.round(at.y - h / 2) };
}

function strokePath(points: number[]): string {
  if (points.length < 2) return '';
  let d = `M${points[0]} ${points[1]}`;
  for (let i = 2; i + 1 < points.length; i += 2) d += `L${points[i]} ${points[i + 1]}`;
  return d;
}

function Icon({ children }: { children: ReactNode }) {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      {children}
    </svg>
  );
}

const TOOL_ICONS: Record<Tool, ReactNode> = {
  select: (
    <Icon>
      <path d="M5 3l14 8-6 2-2 6z" />
    </Icon>
  ),
  hand: (
    <Icon>
      <path d="M8 13V5.5a1.5 1.5 0 0 1 3 0V12m0-1V4.5a1.5 1.5 0 0 1 3 0V12m0-6.5a1.5 1.5 0 0 1 3 0V14a7 7 0 0 1-7 7h-.5a6 6 0 0 1-4.6-2.2L3 16.5a1.6 1.6 0 0 1 2.4-2l2.6 2.4" />
    </Icon>
  ),
  arrow: (
    <Icon>
      <path d="M5 19L19 5M11 5h8v8" />
    </Icon>
  ),
  line: (
    <Icon>
      <path d="M5 19L19 5" />
    </Icon>
  ),
  rect: (
    <Icon>
      <rect x="4" y="6" width="16" height="12" rx="2" />
    </Icon>
  ),
  ellipse: (
    <Icon>
      <ellipse cx="12" cy="12" rx="8.5" ry="6.5" />
    </Icon>
  ),
  pen: (
    <Icon>
      <path d="M4 20l4-1 11-11-3-3L5 16zM14 6l3 3" />
    </Icon>
  ),
  eraser: (
    <Icon>
      <path d="M9 20h11M5.5 15.5l9-9a2 2 0 0 1 2.8 0l1.2 1.2a2 2 0 0 1 0 2.8L11 18H8z" />
    </Icon>
  ),
};

const ICON_UNDO = (
  <Icon>
    <path d="M9 14L4 9l5-5M4 9h10a6 6 0 0 1 0 12h-3" />
  </Icon>
);

const ICON_REDO = (
  <Icon>
    <path d="M15 14l5-5-5-5M20 9H10a6 6 0 0 0 0 12h3" />
  </Icon>
);

const ICON_EXPORT = (
  <Icon>
    <path d="M12 4v11M7.5 10.5 12 15l4.5-4.5M5 19h14" />
  </Icon>
);

// 剪貼簿：貼上範例
const ICON_PASTE = <path d="M9 4h6v3H9zM9 5.5H6.5A1.5 1.5 0 0 0 5 7v12.5A1.5 1.5 0 0 0 6.5 21h11a1.5 1.5 0 0 0 1.5-1.5V7a1.5 1.5 0 0 0-1.5-1.5H15M8.5 12h7M8.5 16h5" />;

const ICON_CLEAR = (
  <Icon>
    <path d="M4 7h16M10 11v6M14 11v6M5 7l1 12a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2l1-12M9 7V4h6v3" />
  </Icon>
);

const ICON_FIT = (
  <Icon>
    <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
  </Icon>
);

/** 元件庫的線條圖示：同樣大小、同樣粗細，24×24 的座標 */
const PALETTE_ICONS: Record<m.PaletteKind, ReactNode> = {
  heading: <path d="M6 5v14M18 5v14M6 12h12" />,
  text: <path d="M5 7h14M5 12h14M5 17h9" />,
  code: <path d="M9 8l-4 4 4 4M15 8l4 4-4 4" />,
  sticky: (
    <>
      <path className="board-icon-sticky" d="M5 5h14v9l-5 5H5z" />
      <path d="M14 19v-5h5" />
    </>
  ),
  array: <path d="M2.5 8.5h19v7h-19zM8.8 8.5v7M15.2 8.5v7" />,
  pointer: <path d="M12 3.5V14M8 7.5l4-4 4 4M8.5 17.5h7a2 2 0 0 1 0 4h-7a2 2 0 0 1 0-4z" />,
  stack: <path d="M5 4v15.5h14V4M5 10.5h14M5 15h14" />,
  queue: <path d="M2.5 8.5h13v7h-13zM7 8.5v7M11.3 8.5v7M18 12h4M20 10l2 2-2 2" />,
  dict: (
    <>
      <circle cx="7.5" cy="12" r="3.5" />
      <path d="M11 12h10M17 12v3M20 12v2.5" />
    </>
  ),
  set: (
    <>
      <circle cx="7" cy="9" r="2.6" />
      <circle cx="16.5" cy="8" r="2.6" />
      <circle cx="11.5" cy="16" r="2.6" />
    </>
  ),
  grid: <path d="M4 4h16v16H4zM4 9.3h16M4 14.7h16M9.3 4v16M14.7 4v16" />,
  var: <path d="M3.5 8.5c0-1.4 1.1-2.5 2.5-2.5h12c1.4 0 2.5 1.1 2.5 2.5v7c0 1.4-1.1 2.5-2.5 2.5H6c-1.4 0-2.5-1.1-2.5-2.5zM7 10l3 4M10 10l-3 4M13.5 10.8h4M13.5 13.2h4" />,
  // 一個大 O 加括號
  complexity: <path d="M3.5 12a3.5 4.5 0 1 0 7 0a3.5 4.5 0 1 0-7 0M15 6.5q-2.2 5.5 0 11M19 6.5q2.2 5.5 0 11" />,
  binaryTree: (
    <>
      <circle cx="12" cy="5" r="2.4" />
      <circle cx="6" cy="18.5" r="2.4" />
      <circle cx="18" cy="18.5" r="2.4" />
      <path d="M10.7 7.1 7.2 16.4M13.3 7.1l3.5 9.3" />
    </>
  ),
  linkedList: <path d="M2 9h6.5v6H2zM15.5 9H22v6h-6.5zM8.5 12h6M12.5 10l2 2-2 2" />,
  treeNode: <circle cx="12" cy="12" r="6" />,
  listNode: <path d="M3 9h12v6H3zM11 9v6M15 12h6M19 10l2 2-2 2" />,
  heap: (
    <>
      <circle cx="12" cy="4.5" r="2.2" />
      <circle cx="7" cy="10.5" r="2.2" />
      <circle cx="17" cy="10.5" r="2.2" />
      <path d="M10.7 6.2 8.3 8.8M13.3 6.2l2.4 2.6M2.5 15.5h19v5h-19zM8.8 15.5v5M15.2 15.5v5" />
    </>
  ),
  graph: (
    <>
      <circle cx="6" cy="7" r="2.4" />
      <circle cx="18" cy="9" r="2.4" />
      <circle cx="10" cy="18" r="2.4" />
      <path d="M8.3 7.5 15.6 8.6M7.1 9.2l1.9 6.6M16.4 10.9l-4.7 5.5" />
    </>
  ),
  graphNode: (
    <>
      <circle cx="6" cy="7" r="2.4" />
      <circle cx="18" cy="9" r="2.4" />
      <circle cx="10" cy="18" r="2.4" />
      <path d="M8.3 7.5 15.6 8.6M7.1 9.2l1.9 6.6M16.4 10.9l-4.7 5.5" />
    </>
  ),
  table: <path d="M4 5h16v14H4zM4 10h16M4 14.5h16M10 5v14" />,
  intervals: (
    <>
      <rect x="2.5" y="4" width="10" height="3.5" rx="1" />
      <rect x="8.5" y="10.5" width="13" height="3.5" rx="1" />
      <path d="M2 19.5h20M4 17.5v4M12 17.5v4M20 17.5v4" />
    </>
  ),
  dpTable: <path d="M3.5 3.5h17v17h-17zM3.5 9.2h17M3.5 14.8h17M9.2 3.5v17M14.8 3.5v17M6.4 6.4l11 11M17.4 13.4v4h-4" />,
  recursionTree: (
    <>
      <rect x="8.5" y="2.5" width="7" height="4.5" rx="1.2" />
      <rect x="1.5" y="17" width="6" height="4.5" rx="1.2" />
      <rect x="9" y="17" width="6" height="4.5" rx="1.2" />
      <rect x="16.5" y="17" width="6" height="4.5" rx="1.2" />
      <path d="M12 7v10M10.5 7 4.5 17M13.5 7l6 10" />
    </>
  ),
  // 一排格子寫著 1 0 1
  bits: (
    <>
      <path d="M2.5 7.5h19v9h-19zM8.8 7.5v9M15.2 7.5v9M5.6 10v4M18.4 10v4" />
      <ellipse cx="12" cy="12" rx="1.4" ry="2" />
    </>
  ),
  // 兩個子節點的箭頭往上指向根，根上面一個指回自己的小圈
  unionFind: (
    <>
      <circle cx="12" cy="8" r="2.4" />
      <circle cx="5" cy="19" r="2.4" />
      <circle cx="19" cy="19" r="2.4" />
      <path d="M6.3 16.9 10.6 10.1M7.9 10.6l2.7-.5.4 2.7M17.7 16.9l-4.3-6.8M16.1 10.6l-2.7-.5-.4 2.7M10.4 6.2c-.8-3.5 4-3.5 3.2 0" />
    </>
  ),
  // 根是小點，底下一個字母一個節點，最下面的是字的結尾（雙圈）
  trie: (
    <>
      <circle cx="12" cy="3.5" r="1.5" />
      <circle cx="6" cy="11.5" r="2.4" />
      <circle cx="18" cy="11.5" r="2.4" />
      <circle cx="6" cy="19.5" r="2.4" />
      <circle cx="6" cy="19.5" r="0.8" />
      <path d="M10.8 4.6 7.5 9.6M13.2 4.6l3.3 5M6 13.9v3.2" />
    </>
  ),
};

const TEMPLATE_ICONS: Record<TemplateKind, ReactNode> = {
  twoPointers: <path d="M2.5 5.5h19v6h-19zM8.8 5.5v6M15.2 5.5v6M5.7 20v-5.5M3.7 16.5l2-2 2 2M18.3 20v-5.5M16.3 16.5l2-2 2 2" />,
  slidingWindow: <path d="M2.5 9h19v6h-19zM8.8 9v6M15.2 9v6M1.5 6.5h14v11h-14z" />,
  reverseList: <path d="M2 9h6v6H2zM16 9h6v6h-6zM14.5 12h-5M11.5 10l-2 2 2 2" />,
  treeDfs: (
    <>
      <circle cx="12" cy="5" r="2.4" />
      <circle cx="6" cy="18.5" r="2.4" />
      <circle cx="18" cy="18.5" r="2.4" />
      <path d="M10.7 7.1 7.2 16.4M13.3 7.1l3.5 9.3M3.5 9.5 5 13l3.5-1" />
    </>
  ),
  gridBfs: <path d="M3 3h12v12H3zM3 9h12M9 3v12M18 18l3 3M20.5 15.5a4 4 0 1 1-5 5" />,
  backtracking: (
    <>
      <rect x="8.5" y="2.5" width="7" height="4.5" rx="1.2" />
      <rect x="2" y="17" width="6.5" height="4.5" rx="1.2" />
      <path d="M10.5 7 5.5 17M13.5 7l3 5.5M15 15l4 4M19 15l-4 4" />
    </>
  ),
};
