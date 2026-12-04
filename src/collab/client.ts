import type { BoardDoc } from '../schema';
import type { ClientMessage, Peer, RejectReason, ServerMessage } from './messages';
import { distinctGuestName } from './names';
import { applyOps, opKey, STEPS_KEY, type Op } from './ops';

// 共用房間的連線。伺服器依收到的順序決定誰的修改最後算數，再送給所有人（包含自己）。
//
// 自己改過、伺服器還沒確認的東西（inflight），別人對同一個東西的修改先不套用：
// 自己的那筆會排在後面，最後大家都會停在自己的版本。這樣每個人看到的結果都一樣。
//
// 伺服器退回的那批（白板太大、格式不對）就不算自己改過的了：重新同步時換回房間的內容，也不再重送，
// 不然會一直送、一直被退回。

export interface CollabStatus {
  state: 'connecting' | 'open' | 'offline' | 'full';
  me?: Peer;
  peers: Peer[];
  /** 只能看的連結用的代碼；只有能改的人拿得到 */
  viewId?: string;
  /**
   * 自己最近一次被房間退回的修改是為什麼（例如白板太大）：那次的修改已經換回房間的內容。
   * 之後有修改被接受就清掉
   */
  rejected?: RejectReason;
}

/** 送出了、伺服器還沒回的一批修改：第幾批、改了哪些東西 */
interface Sent {
  batch: number;
  keys: string[];
}

export interface CollabCallbacks {
  /** 白板現在的內容 */
  getDoc: () => BoardDoc;
  /** 連上（或重新連上）時，整份換成這個內容 */
  onInit: (doc: BoardDoc) => void;
  /** 別人的修改 */
  onRemote: (ops: Op[]) => void;
  onCursor: (from: string, at: { x: number; y: number } | null) => void;
  onStatus: (status: CollabStatus) => void;
}

/** 合併一小段時間內的修改再送，拖曳時不用每一格畫面都送 */
const FLUSH_MS = 50;
/** 游標最多每 50 毫秒送一次 */
const CURSOR_MS = 50;
const MAX_BACKOFF_MS = 10_000;
/** 伺服器關掉連線的原因：房間滿了 */
export const CLOSE_FULL = 4001;

export class CollabClient {
  private ws: WebSocket | null = null;
  private closed = false;
  private seed: boolean;
  /** 第一次進房間時檢查過名字有沒有撞到；重新連上不再換，免得斷線一次名字就變 */
  private named = false;
  private backoff = 500;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private batch = 0;
  /** 還沒送出的修改（同一個東西只留最後一次） */
  private queue = new Map<string, Op>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  /** 送出了但伺服器還沒確認或退回的，依送出的順序；伺服器也照這個順序回 */
  private inflight: Sent[] = [];
  /** 這條連線收過 init 了：再來的 init 是修改被退回後的重新同步，不是剛連上 */
  private joined = false;
  private rejected: RejectReason | undefined;
  private me: Peer | undefined;
  private viewId: string | undefined;
  private peers = new Map<string, Peer>();
  private state: CollabStatus['state'] = 'connecting';
  private cursorAt: { x: number; y: number } | null = null;
  private cursorTimer: ReturnType<typeof setTimeout> | null = null;
  private cursorSentAt = 0;

  constructor(
    private readonly url: string,
    private name: string,
    seed: boolean,
    private readonly cb: CollabCallbacks,
  ) {
    this.seed = seed;
  }

  connect(): void {
    this.closed = false;
    this.joined = false;
    this.setState('connecting');
    const url = new URL(this.url);
    url.searchParams.set('name', this.name);
    const ws = new WebSocket(url);
    this.ws = ws;
    ws.onmessage = (event) => {
      if (this.ws !== ws || typeof event.data !== 'string') return;
      let message: ServerMessage;
      try {
        message = JSON.parse(event.data) as ServerMessage;
      } catch {
        return;
      }
      this.receive(message);
    };
    ws.onclose = (event) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.peers.clear();
      if (this.closed) return;
      if (event.code === CLOSE_FULL) {
        this.setState('full');
        return;
      }
      this.setState('offline');
      this.retry = setTimeout(() => this.connect(), this.backoff);
      this.backoff = Math.min(MAX_BACKOFF_MS, this.backoff * 2);
    };
  }

  close(): void {
    this.closed = true;
    if (this.retry) clearTimeout(this.retry);
    if (this.flushTimer) clearTimeout(this.flushTimer);
    if (this.cursorTimer) clearTimeout(this.cursorTimer);
    const ws = this.ws;
    this.ws = null;
    ws?.close();
  }

  /** 自己的修改；過一下才一起送出 */
  send(ops: readonly Op[]): void {
    for (const op of ops) {
      const key = opKey(op);
      this.queue.delete(key);
      this.queue.set(key, op);
    }
    if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), FLUSH_MS);
  }

  cursor(at: { x: number; y: number } | null): void {
    this.cursorAt = at && { x: Math.round(at.x), y: Math.round(at.y) };
    if (this.cursorTimer) return;
    const wait = Math.max(0, this.cursorSentAt + CURSOR_MS - Date.now());
    this.cursorTimer = setTimeout(() => {
      this.cursorTimer = null;
      this.cursorSentAt = Date.now();
      this.post({ t: 'cursor', at: this.cursorAt });
    }, wait);
  }

  rename(name: string): void {
    this.name = name;
    this.post({ t: 'rename', name });
  }

  private flush(): void {
    this.flushTimer = null;
    if (this.queue.size === 0 || this.ws?.readyState !== WebSocket.OPEN || this.state !== 'open') return;
    const ops = [...this.queue.values()];
    this.queue.clear();
    this.batch += 1;
    this.inflight.push({ batch: this.batch, keys: ops.map(opKey) });
    this.post({ t: 'ops', batch: this.batch, ops });
  }

  private post(message: ClientMessage): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(message));
  }

  /** 自己改過、還沒被確認的東西 */
  private dirtyKeys(): Set<string> {
    return new Set([...this.queue.keys(), ...this.inflight.flatMap((sent) => sent.keys)]);
  }

  private receive(message: ServerMessage): void {
    switch (message.t) {
      case 'init':
        this.init(message);
        return;
      case 'ops': {
        if (message.from === this.me?.id) {
          this.inflight = this.inflight.filter((sent) => sent.batch !== message.batch);
          // 有修改被接受了，「剛才的修改被退回」的提示就不用再留著
          if (this.rejected) {
            this.rejected = undefined;
            this.emit();
          }
          return;
        }
        const busy = this.dirtyKeys();
        const ops = message.ops.filter((op) => !busy.has(opKey(op)));
        if (ops.length > 0) this.cb.onRemote(ops);
        return;
      }
      case 'cursor':
        this.cb.onCursor(message.from, message.at);
        return;
      case 'join':
      case 'peer':
        // 伺服器把改名字送給所有人，包含自己；自己的不放進「其他人」裡
        if (message.peer.id === this.me?.id) this.me = message.peer;
        else this.peers.set(message.peer.id, message.peer);
        this.emit();
        return;
      case 'leave':
        this.peers.delete(message.id);
        this.cb.onCursor(message.id, null);
        this.emit();
        return;
      case 'reject':
        this.reject(message.reason, message.batch);
        return;
    }
  }

  private init(message: Extract<ServerMessage, { t: 'init' }>): void {
    this.backoff = 500;
    this.me = message.you;
    this.viewId = message.viewId;
    this.peers = new Map(message.peers.map((peer) => [peer.id, peer]));
    const local = this.cb.getDoc();
    if (this.joined) {
      // 同一條連線上的重新同步（有修改被退回）：被退回的那批已經不算自己改過的，換回房間的內容。
      // 之後送出的還在路上，伺服器照樣會處理，所以留著、不重送；重送的話被退回的會跟著一直重送
      this.cb.onInit(applyOps(message.doc, opsFor(local, this.dirtyKeys())));
      this.emit();
      return;
    }
    this.joined = true;
    // 建立房間的人把自己的白板放上去；重新連上時，把斷線期間自己改的東西補上去
    const keys = message.empty && this.seed ? keysOf(local) : this.dirtyKeys();
    this.seed = false;
    const mine = opsFor(local, keys);
    this.inflight = [];
    this.queue.clear();
    this.cb.onInit(applyOps(message.doc, mine));
    this.setState('open');
    this.takeDistinctName(message.peers);
    if (mine.length > 0) {
      this.send(mine);
      this.flush();
    }
  }

  /** 伺服器退回一批修改：丟掉那批，接著來的 init 會把那些東西換回房間的內容 */
  private reject(reason: RejectReason, batch: number | undefined): void {
    // 舊版伺服器不說是哪一批。白板太大、只能看這兩種一定是修改被退回，伺服器又照收到的順序回，
    // 所以是最早送出、還沒回的那批；格式不對的也可能是游標，猜不出來就什麼都不丟
    const which = batch ?? (reason === 'invalid' ? undefined : this.inflight[0]?.batch);
    const dropped = this.inflight.find((sent) => sent.batch === which);
    if (!dropped) return;
    this.inflight = this.inflight.filter((sent) => sent !== dropped);
    this.rejected = reason;
    this.emit();
  }

  /** 房間裡已經有人用同一個預設名字（例如同一個瀏覽器開了兩個分頁），這次就換一個；不存起來，下次照舊 */
  private takeDistinctName(peers: readonly Peer[]): void {
    if (this.named) return;
    this.named = true;
    const next = distinctGuestName(this.name, peers.map((peer) => peer.name));
    if (next !== this.name) this.rename(next);
  }

  private setState(state: CollabStatus['state']): void {
    this.state = state;
    this.emit();
  }

  private emit(): void {
    this.cb.onStatus({ state: this.state, me: this.me, peers: [...this.peers.values()], viewId: this.viewId, rejected: this.rejected });
  }
}

function keysOf(doc: BoardDoc): Set<string> {
  const keys = new Set(doc.elements.map((el) => el.id));
  if (doc.steps?.length) keys.add(STEPS_KEY);
  return keys;
}

/** 把本機這些東西現在的樣子寫成修改：還在的是 put，不見的是 del */
export function opsFor(doc: BoardDoc, keys: ReadonlySet<string>): Op[] {
  const ops: Op[] = [];
  for (const key of keys) {
    if (key === STEPS_KEY) {
      ops.push({ k: 'steps', steps: doc.steps ?? [] });
      continue;
    }
    const el = doc.elements.find((e) => e.id === key);
    ops.push(el ? { k: 'put', el } : { k: 'del', id: key });
  }
  // 依白板上的順序放，新加的元件在房間裡也排在一樣的前後
  const order = new Map(doc.elements.map((el, i) => [el.id, i]));
  return ops.sort((a, b) => (order.get(opKey(a)) ?? Infinity) - (order.get(opKey(b)) ?? Infinity));
}
