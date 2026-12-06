import { z } from 'zod';
import { MAX_PEERS, PEER_COLORS, type Peer, type PeerColor } from '../src/collab/messages';
import { applyOps, type Op } from '../src/collab/ops';
import { BOARD_MAX_BYTES, boardDocSchema, boardElementSchema, boardStepSchema, type BoardDoc } from '../src/schema';

// 共用房間的規則，不碰 Cloudflare 的 API，可以直接單元測試：
// 檢查用戶端送來的訊息、套用修改、白板不能超過大小上限、房間有沒有位子、每條連線送多快。

/**
 * 用只能看的連結進來的人最多幾個。跟能改的人分開算：只能看的連結比較常傳出去，
 * 看的人再多也不能把房間擠滿、讓能改的人進不來
 */
export const MAX_VIEWERS = 16;

/** 房間還有沒有位子給這個人：能改的人最多 MAX_PEERS 個，只能看的人另外最多 MAX_VIEWERS 個 */
export function hasSeat(peers: readonly Peer[], viewer: boolean): boolean {
  const same = peers.filter((peer) => (peer.viewer ?? false) === viewer).length;
  return same < (viewer ? MAX_VIEWERS : MAX_PEERS);
}

/** 新來的人的顏色：房間裡用得最少的那個（一樣少就照順序），八個人以內每人都不一樣 */
export function pickColor(peers: readonly Peer[]): PeerColor {
  const used = (color: PeerColor) => peers.filter((peer) => peer.color === color).length;
  return PEER_COLORS.reduce((best, color) => (used(color) < used(best) ? color : best));
}

/** 一條連線還剩多少額度（token bucket）：tokens 是還能送幾則，at 是上次算的時間 */
export interface Allowance {
  tokens: number;
  at: number;
}

/** 最多一口氣幾則，之後每秒補幾則 */
export interface Rate {
  burst: number;
  perSecond: number;
}

/**
 * 每條連線送訊息的速度。白板自己最多每 50 毫秒送一批修改、每 50 毫秒送一次游標，加起來一秒 40 則左右；
 * 超過很多的是腳本，不是有人在畫
 */
export const MESSAGE_RATE: Rate = { burst: 100, perSecond: 50 };

/**
 * 每條連線被退回的次數。退回一次伺服器就重送整張白板（最大 400KB），不限制的話一直送壞掉的訊息，
 * 就能讓伺服器一直送大量資料。正常的白板被退回後會丟掉那批、不再重送，不會連續退回
 */
export const REJECT_RATE: Rate = { burst: 5, perSecond: 0.1 };

/** 用掉一則額度；用完了 ok 是 false。回傳新的額度，不改原本的 */
export function spend(rate: Rate, allowance: Allowance | undefined, now: number): { ok: boolean; allowance: Allowance } {
  const before = allowance ?? { tokens: rate.burst, at: now };
  const tokens = Math.min(rate.burst, before.tokens + (Math.max(0, now - before.at) / 1000) * rate.perSecond);
  if (tokens < 1) return { ok: false, allowance: { tokens, at: now } };
  return { ok: true, allowance: { tokens: tokens - 1, at: now } };
}

const elementId = z.string().regex(/^[a-z0-9]{1,12}$/);
const point = z.object({ x: z.number().finite().min(-1e6).max(1e6), y: z.number().finite().min(-1e6).max(1e6) });

const opSchema = z.discriminatedUnion('k', [
  z.object({ k: z.literal('put'), el: boardElementSchema }),
  z.object({ k: z.literal('del'), id: elementId }),
  z.object({ k: z.literal('steps'), steps: z.array(boardStepSchema).max(50) }),
]);

const batchNumber = z.number().int().min(0);

export const clientMessageSchema = z.discriminatedUnion('t', [
  z.object({ t: z.literal('ops'), batch: batchNumber, ops: z.array(opSchema).min(1).max(1000) }),
  z.object({ t: z.literal('cursor'), at: point.nullable() }),
  z.object({ t: z.literal('rename'), name: z.string() }),
]);
export type ParsedClientMessage = z.infer<typeof clientMessageSchema>;

/** 只看是不是一批修改、第幾批，裡面的修改對不對不管 */
const opsHeaderSchema = z.object({ t: z.literal('ops'), batch: batchNumber });

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/** 解析一則用戶端訊息；格式不對就是 null */
export function parseClientMessage(raw: string): ParsedClientMessage | null {
  const parsed = clientMessageSchema.safeParse(parseJson(raw));
  return parsed.success ? parsed.data : null;
}

/**
 * 格式不對的訊息如果是一批修改，是第幾批。退回時帶著它，用戶端才知道丟掉哪一批：
 * 例如新版用戶端有伺服器還不認得的元件，不丟掉的話重新同步後會一直重送、一直被退回
 */
export function rejectedBatch(raw: string): number | undefined {
  const parsed = opsHeaderSchema.safeParse(parseJson(raw));
  return parsed.success ? parsed.data.batch : undefined;
}

/** 名字去頭尾空白、最多 30 個字，空的就用預設 */
export function cleanName(name: string | null | undefined, fallback: string): string {
  const cleaned = (name ?? '').replace(/\s+/g, ' ').trim().slice(0, 30);
  return cleaned || fallback;
}

/** 套用一批修改；超過大小或元件數上限就不接受 */
export function applyBatch(doc: BoardDoc, ops: readonly Op[]): { ok: true; doc: BoardDoc } | { ok: false; reason: 'too_large' } {
  const next = applyOps(doc, ops);
  if (next.elements.length > 800 || JSON.stringify(next).length > BOARD_MAX_BYTES) return { ok: false, reason: 'too_large' };
  return { ok: true, doc: next };
}

/** 從儲存空間讀回來的內容；壞掉的就當成空白 */
export function loadDoc(raw: unknown): BoardDoc | null {
  if (raw === undefined || raw === null) return null;
  const parsed = boardDocSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/**
 * 只能看的代碼：房間代碼的 SHA-256 換成 24 個小寫英數。同一個房間每次算都一樣，
 * 所以不用另外存；伺服器用它當房間的名字，只能看的連結直接找得到房間，房間代碼卻推不回來
 */
export async function viewIdOf(roomId: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`dsa-whiteboard view:${roomId}`));
  return Array.from(new Uint8Array(digest).slice(0, 24), (b) => '0123456789abcdefghijklmnopqrstuvwxyz'[b % 36]).join('');
}
