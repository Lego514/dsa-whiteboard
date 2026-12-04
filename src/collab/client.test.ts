import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyBatch, parseClientMessage, rejectedBatch } from '../../worker/room';
import { EMPTY_DOC } from '../lib/model';
import type { BoardDoc, BoardElement } from '../schema';
import { CollabClient, type CollabStatus } from './client';
import type { Peer, RejectReason, ServerMessage } from './messages';
import { applyOps, diffDocs } from './ops';

// 用假的網路模擬伺服器和兩個人：訊息排在佇列裡，測試決定什麼時候送達，才能做出「同時改」的情況。

const v = (id: string, value: string): BoardElement => ({ type: 'var', id, x: 0, y: 0, name: id, value });
const valueOf = (doc: BoardDoc, id: string) => (doc.elements.find((el) => el.id === id) as { value: string } | undefined)?.value;

class Network {
  server = new FakeServer(this);
  queue: (() => void)[] = [];
  /** 依序送達所有排著的訊息（送達時可能又產生新的） */
  deliverAll() {
    for (let i = 0; i < 1000 && this.queue.length > 0; i += 1) this.queue.shift()!();
  }
}

class FakeServer {
  doc: BoardDoc = EMPTY_DOC;
  stored = false;
  sockets = new Map<FakeSocket, Peer>();
  /** 收到幾則看得出是修改的訊息（被退回的也算），用來看用戶端有沒有一直重送 */
  opsReceived = 0;
  /** false 是舊版伺服器：退回時不說是哪一批 */
  tellsBatch = true;
  private n = 0;
  constructor(private net: Network) {}

  connect(ws: FakeSocket, url: URL) {
    this.n += 1;
    const viewer = url.pathname.startsWith('/view/');
    const peer: Peer = { id: `p${this.n}`, name: url.searchParams.get('name') ?? '', color: 'blue', ...(viewer && { viewer: true }) };
    const peers = [...this.sockets.values()];
    this.sockets.set(ws, peer);
    this.to(ws, { t: 'init', you: peer, doc: this.doc, empty: !this.stored && this.doc.elements.length === 0, peers });
    for (const socket of this.sockets.keys()) if (socket !== ws) this.to(socket, { t: 'join', peer });
  }

  // 跟 worker/index.ts 的 webSocketMessage 一樣的流程：檢查格式、只能看的人不能改、白板不能太大，
  // 不接受就退回，再送一次房間現在的內容（resync）
  receive(ws: FakeSocket, raw: string) {
    const from = this.sockets.get(ws);
    if (!from) return;
    if (JSON.parse(raw).t === 'ops') this.opsReceived += 1;
    const message = parseClientMessage(raw);
    if (!message) return this.refuse(ws, 'invalid', rejectedBatch(raw));
    // 改名字送給所有人，包含自己
    if (message.t === 'rename') {
      const peer = { ...from, name: message.name };
      this.sockets.set(ws, peer);
      for (const socket of this.sockets.keys()) this.to(socket, { t: 'peer', peer });
      return;
    }
    if (message.t !== 'ops') return;
    if (from.viewer) return this.refuse(ws, 'read_only', message.batch);
    const result = applyBatch(this.doc, message.ops);
    if (!result.ok) return this.refuse(ws, result.reason, message.batch);
    this.doc = result.doc;
    this.stored = true;
    for (const socket of this.sockets.keys()) this.to(socket, { t: 'ops', from: from.id, batch: message.batch, ops: message.ops });
  }

  private refuse(ws: FakeSocket, reason: RejectReason, batch: number | undefined) {
    this.to(ws, { t: 'reject', reason, ...(this.tellsBatch && batch !== undefined && { batch }) });
    const you = this.sockets.get(ws)!;
    const peers = [...this.sockets.values()].filter((peer) => peer !== you);
    this.to(ws, { t: 'init', you, doc: this.doc, empty: false, peers });
  }

  drop(ws: FakeSocket) {
    this.sockets.delete(ws);
  }

  private to(ws: FakeSocket, message: ServerMessage) {
    const data = JSON.stringify(message);
    this.net.queue.push(() => ws.onmessage?.({ data } as MessageEvent));
  }
}

let net: Network;

class FakeSocket {
  static OPEN = 1;
  readyState = 1;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  constructor(url: URL) {
    net.server.connect(this, url);
  }
  send(data: string) {
    net.queue.push(() => net.server.receive(this, data));
  }
  close() {
    this.readyState = 3;
    net.server.drop(this);
    net.queue.push(() => this.onclose?.({ code: 1000 } as CloseEvent));
  }
}

/** 一個人的白板：本機的內容加上連線，修改時跟白板元件一樣算出差異再送出。path 是 /view/… 就是只能看的人 */
function person(name: string, start: BoardDoc = EMPTY_DOC, seed = false, path = '/room/abcdefgh') {
  const me = {
    doc: start,
    status: null as CollabStatus | null,
    client: null as unknown as CollabClient,
    edit(next: BoardDoc) {
      const ops = diffDocs(me.doc, next);
      me.doc = next;
      me.client.send(ops);
    },
  };
  me.client = new CollabClient(`ws://test${path}`, name, seed, {
    getDoc: () => me.doc,
    onInit: (doc) => (me.doc = doc),
    onRemote: (ops) => (me.doc = applyOps(me.doc, ops)),
    onCursor: () => {},
    onStatus: (status) => (me.status = status),
  });
  me.client.connect();
  return me;
}

/** 送出排著的修改，再讓網路把訊息都送完 */
function settle() {
  vi.advanceTimersByTime(60);
  net.deliverAll();
  vi.advanceTimersByTime(60);
  net.deliverAll();
}

beforeEach(() => {
  vi.useFakeTimers();
  net = new Network();
  vi.stubGlobal('WebSocket', FakeSocket);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** 這個人畫面上看到的房間裡的人（自己在第一個） */
const namesSeenBy = (who: ReturnType<typeof person>) => [who.status?.me?.name, ...(who.status?.peers ?? []).map((peer) => peer.name)];

describe('collab client', () => {
  it('takes another default name when the same one is already in the room, like a second tab', () => {
    const first = person('勇敢烏龜');
    settle();
    const second = person('勇敢烏龜');
    settle();
    const [mine, other] = namesSeenBy(second);
    expect(other).toBe('勇敢烏龜');
    expect(mine).not.toBe('勇敢烏龜');
    expect(namesSeenBy(first)).toEqual(['勇敢烏龜', mine]);
    // 名字是英文的人也算撞到
    const third = person('Brave Turtle');
    settle();
    expect(new Set(namesSeenBy(third)).size).toBe(3);
  });

  it('keeps a name the person chose, even if someone else has it', () => {
    person('Ray');
    settle();
    const other = person('Ray');
    settle();
    expect(namesSeenBy(other)).toEqual(['Ray', 'Ray']);
  });

  it('lists yourself once after a rename', () => {
    const alice = person('Alice');
    person('Bob');
    settle();
    alice.client.rename('Alicia');
    settle();
    expect(namesSeenBy(alice)).toEqual(['Alicia', 'Bob']);
  });

  it('puts the creator’s board into an empty room, and the next person sees it', () => {
    const alice = person('Alice', { elements: [v('a', '1'), v('b', '2')] }, true);
    settle();
    expect(net.server.doc.elements.map((el) => el.id)).toEqual(['a', 'b']);
    const bob = person('Bob');
    settle();
    expect(bob.doc).toEqual(net.server.doc);
    expect(alice.doc).toEqual(net.server.doc);
  });

  it('ends with the same result for everyone when two people change the same element at once', () => {
    const alice = person('Alice', { elements: [v('x', '0')] }, true);
    settle();
    const bob = person('Bob');
    settle();
    // 兩個人都改了 x，訊息還沒送到伺服器
    alice.edit({ elements: [v('x', 'A')] });
    bob.edit({ elements: [v('x', 'B')] });
    vi.advanceTimersByTime(60);
    net.deliverAll();
    // 伺服器先收到 Alice 的，再收到 Bob 的：Bob 的勝出，兩個人看到的都是 B
    expect(valueOf(net.server.doc, 'x')).toBe('B');
    expect(valueOf(alice.doc, 'x')).toBe('B');
    expect(valueOf(bob.doc, 'x')).toBe('B');
  });

  it('keeps both people’s changes when they edit different elements', () => {
    const alice = person('Alice', { elements: [v('x', '0'), v('y', '0')] }, true);
    settle();
    const bob = person('Bob');
    settle();
    alice.edit({ elements: [v('x', 'A'), v('y', '0')] });
    bob.edit({ elements: [v('x', '0'), v('y', 'B')] });
    settle();
    for (const doc of [net.server.doc, alice.doc, bob.doc]) {
      expect(valueOf(doc, 'x')).toBe('A');
      expect(valueOf(doc, 'y')).toBe('B');
    }
  });

  it('after reconnecting, sends what changed while offline and keeps what others did', () => {
    const alice = person('Alice', { elements: [v('x', '0')] }, true);
    settle();
    const bob = person('Bob');
    settle();
    // Bob 斷線
    const socket = (bob.client as unknown as { ws: FakeSocket }).ws;
    socket.close();
    net.deliverAll();
    alice.edit({ elements: [v('x', '0'), v('y', 'from Alice')] });
    settle();
    bob.edit({ elements: [v('x', 'offline edit')] });
    vi.advanceTimersByTime(60);
    // 自動重新連線
    vi.advanceTimersByTime(1000);
    settle();
    for (const doc of [net.server.doc, alice.doc, bob.doc]) {
      expect(valueOf(doc, 'x')).toBe('offline edit');
      expect(valueOf(doc, 'y')).toBe('from Alice');
    }
  });

  it('batches quick changes, like a drag, into one message', () => {
    const alice = person('Alice', { elements: [v('x', '0')] }, true);
    settle();
    let sent = 0;
    const socket = (alice.client as unknown as { ws: FakeSocket }).ws;
    const send = socket.send.bind(socket);
    socket.send = (data: string) => {
      sent += 1;
      send(data);
    };
    for (let i = 1; i <= 10; i += 1) alice.edit({ elements: [v('x', String(i))] });
    settle();
    expect(sent).toBe(1);
    expect(valueOf(net.server.doc, 'x')).toBe('10');
  });
});

/** 超過房間上限（800 個元件）的白板 */
const tooMany = (base: BoardDoc) => ({ elements: [...base.elements, ...Array.from({ length: 801 }, (_, i) => v(`big${i}`, '0'))] });

describe('collab client when the room refuses a change', () => {
  /** 送出排著的修改、送完網路上的訊息，回傳伺服器這段時間收到幾批修改 */
  const opsSentWhile = (act: () => void) => {
    const before = net.server.opsReceived;
    act();
    settle();
    return net.server.opsReceived - before;
  };

  it.each([
    ['a server that says which batch', true],
    ['an older server that does not', false],
  ])('sends a too-large change once and goes back to the room’s board, with %s', (_, tellsBatch) => {
    net.server.tellsBatch = tellsBatch;
    const alice = person('Alice', { elements: [v('x', '0')] }, true);
    settle();
    // 之前會在退回、重新同步、重送之間一直繞，直到測試的網路送滿 1000 則
    expect(opsSentWhile(() => alice.edit(tooMany(alice.doc)))).toBe(1);
    expect(net.queue).toHaveLength(0);
    // 房間沒變，自己的白板也換回房間的內容，並且知道為什麼
    expect(net.server.doc.elements.map((el) => el.id)).toEqual(['x']);
    expect(alice.doc).toEqual(net.server.doc);
    expect(alice.status?.rejected).toBe('too_large');
    expect(alice.status?.state).toBe('open');
  });

  it('clears the notice once a later change is accepted, and others see that change', () => {
    const alice = person('Alice', { elements: [v('x', '0')] }, true);
    settle();
    const bob = person('Bob');
    settle();
    alice.edit(tooMany(alice.doc));
    settle();
    alice.edit({ elements: [v('x', 'A')] });
    settle();
    expect(alice.status?.rejected).toBeUndefined();
    for (const doc of [net.server.doc, alice.doc, bob.doc]) expect(doc.elements.map((el) => `${el.id}=${valueOf(doc, el.id)}`)).toEqual(['x=A']);
  });

  it('keeps a change sent right after the refused one, since the room still accepts it', () => {
    const alice = person('Alice', { elements: [v('x', '0'), v('y', '0')] }, true);
    settle();
    const bob = person('Bob');
    settle();
    // 兩批都送出了，伺服器還沒回：先是太大的，再來是改 y
    alice.edit(tooMany(alice.doc));
    vi.advanceTimersByTime(60);
    alice.edit({ elements: alice.doc.elements.map((el) => (el.id === 'y' ? v('y', 'A') : el)) });
    vi.advanceTimersByTime(60);
    net.deliverAll();
    expect(net.queue).toHaveLength(0);
    for (const doc of [net.server.doc, alice.doc, bob.doc]) {
      expect(doc.elements.map((el) => el.id)).toEqual(['x', 'y']);
      expect(valueOf(doc, 'y')).toBe('A');
    }
  });

  it('lets someone else’s edit through to an element whose change was refused (last write still wins)', () => {
    const alice = person('Alice', { elements: [v('x', '0')] }, true);
    settle();
    const bob = person('Bob');
    settle();
    // Alice 改 x 的那批太大被退回；之後 Bob 改 x，Alice 要看得到
    alice.edit({ elements: [v('x', 'A'), ...tooMany(EMPTY_DOC).elements] });
    settle();
    expect(valueOf(alice.doc, 'x')).toBe('0');
    bob.edit({ elements: [v('x', 'B')] });
    settle();
    for (const doc of [net.server.doc, alice.doc, bob.doc]) expect(valueOf(doc, 'x')).toBe('B');
  });

  it('drops a change the room cannot read, such as an element type it does not know', () => {
    const alice = person('Alice', { elements: [v('x', '0')] }, true);
    settle();
    const unknown = { type: 'hologram', id: 'h1', x: 0, y: 0 } as unknown as BoardElement;
    expect(opsSentWhile(() => alice.edit({ elements: [v('x', '0'), unknown] }))).toBe(1);
    expect(net.queue).toHaveLength(0);
    expect(alice.doc).toEqual(net.server.doc);
    expect(alice.status?.rejected).toBe('invalid');
  });

  it('keeps unconfirmed changes when what the room could not read was not a change', () => {
    const alice = person('Alice', { elements: [v('x', '0')] }, true);
    settle();
    alice.edit({ elements: [v('x', 'A')] });
    vi.advanceTimersByTime(60);
    // 游標跑到範圍外，伺服器退回（沒有 batch）、重新同步；改 x 的那批還在路上，不能丟
    alice.client.cursor({ x: 5e6, y: 0 });
    vi.advanceTimersByTime(60);
    net.deliverAll();
    expect(valueOf(net.server.doc, 'x')).toBe('A');
    expect(valueOf(alice.doc, 'x')).toBe('A');
    expect(alice.status?.rejected).toBeUndefined();
    expect(net.queue).toHaveLength(0);
  });

  it('sends a too-large change made while offline once after reconnecting, then stops', () => {
    const alice = person('Alice', { elements: [v('x', '0')] }, true);
    settle();
    (alice.client as unknown as { ws: FakeSocket }).ws.close();
    net.deliverAll();
    alice.edit(tooMany(alice.doc));
    // 自動重新連線，把斷線時改的補上去：被退回一次就停
    expect(opsSentWhile(() => vi.advanceTimersByTime(1000))).toBe(1);
    expect(net.queue).toHaveLength(0);
    expect(alice.doc).toEqual(net.server.doc);
    expect(alice.status?.rejected).toBe('too_large');
  });

  it('a view-only person who somehow sends a change is refused once and still sees others’ edits', () => {
    const alice = person('Alice', { elements: [v('x', '0')] }, true);
    settle();
    const viewer = person('Viewer', EMPTY_DOC, false, '/view/abcdefghabcdefghabcdefgh');
    settle();
    expect(viewer.status?.me?.viewer).toBe(true);
    expect(opsSentWhile(() => viewer.edit({ elements: [v('x', 'V')] }))).toBe(1);
    expect(net.queue).toHaveLength(0);
    expect(viewer.status?.rejected).toBe('read_only');
    expect(valueOf(viewer.doc, 'x')).toBe('0');
    alice.edit({ elements: [v('x', 'A')] });
    settle();
    expect(valueOf(viewer.doc, 'x')).toBe('A');
    expect(valueOf(net.server.doc, 'x')).toBe('A');
  });
});
