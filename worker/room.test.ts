import { describe, expect, it } from 'vitest';
import { MAX_PEERS, newRoomId, PEER_COLORS, ROOM_ID, VIEW_ID, type Peer } from '../src/collab/messages';
import {
  applyBatch,
  cleanName,
  hasSeat,
  loadDoc,
  MAX_VIEWERS,
  MESSAGE_RATE,
  parseClientMessage,
  pickColor,
  REJECT_RATE,
  rejectedBatch,
  spend,
  viewIdOf,
  type Allowance,
  type Rate,
} from './room';

const v = (id: string, value = '1') => ({ type: 'var', id, x: 0, y: 0, name: id, value });

describe('room rules', () => {
  it('accepts well-formed messages and rejects anything else', () => {
    expect(parseClientMessage(JSON.stringify({ t: 'ops', batch: 1, ops: [{ k: 'put', el: v('a') }] }))?.t).toBe('ops');
    expect(parseClientMessage(JSON.stringify({ t: 'cursor', at: { x: 3, y: 4 } }))?.t).toBe('cursor');
    expect(parseClientMessage(JSON.stringify({ t: 'cursor', at: null }))?.t).toBe('cursor');
    expect(parseClientMessage('not json')).toBeNull();
    expect(parseClientMessage(JSON.stringify({ t: 'ops', batch: 1, ops: [] }))).toBeNull();
    expect(parseClientMessage(JSON.stringify({ t: 'ops', batch: 1, ops: [{ k: 'put', el: { type: 'nope', id: 'x' } }] }))).toBeNull();
    expect(parseClientMessage(JSON.stringify({ t: 'ops', batch: 1, ops: [{ k: 'del', id: 'Bad Id!' }] }))).toBeNull();
    expect(parseClientMessage(JSON.stringify({ t: 'cursor', at: { x: Number.MAX_VALUE, y: 0 } }))).toBeNull();
    expect(parseClientMessage(JSON.stringify({ t: 'shout' }))).toBeNull();
  });

  it('tells which batch an unreadable message was, so the client can drop it instead of resending', () => {
    // 修改的內容不對（伺服器不認得的元件），但看得出是第 7 批
    expect(rejectedBatch(JSON.stringify({ t: 'ops', batch: 7, ops: [{ k: 'put', el: { type: 'nope', id: 'x' } }] }))).toBe(7);
    // 不是修改、或連第幾批都讀不出來：不說
    expect(rejectedBatch(JSON.stringify({ t: 'cursor', at: { x: Number.MAX_VALUE, y: 0 } }))).toBeUndefined();
    expect(rejectedBatch(JSON.stringify({ t: 'ops', batch: -1, ops: [] }))).toBeUndefined();
    expect(rejectedBatch(JSON.stringify({ t: 'ops', batch: '7' }))).toBeUndefined();
    expect(rejectedBatch('not json')).toBeUndefined();
  });

  it('cleans up names', () => {
    expect(cleanName('  Ada   Lovelace ', 'Guest')).toBe('Ada Lovelace');
    expect(cleanName('', 'Guest 2')).toBe('Guest 2');
    expect(cleanName(null, 'Guest 2')).toBe('Guest 2');
    expect(cleanName('x'.repeat(50), 'Guest')).toHaveLength(30);
  });

  it('refuses a batch that would make the board too large', () => {
    const points = Array.from({ length: 4000 }, (_, i) => 100000 + i);
    const stroke = (id: string) => ({ type: 'stroke' as const, id, color: 'ink' as const, points });
    const small = applyBatch({ elements: [] }, [{ k: 'put', el: stroke('s1') }]);
    expect(small.ok).toBe(true);
    const big = applyBatch({ elements: [] }, Array.from({ length: 120 }, (_, i) => ({ k: 'put' as const, el: stroke(`s${i}`) })));
    expect(big).toEqual({ ok: false, reason: 'too_large' });
  });

  it('derives a view-only code that stays the same for a room and does not reveal it', async () => {
    const view = await viewIdOf('k3f9x2abcdefgh12');
    expect(view).toMatch(VIEW_ID);
    expect(await viewIdOf('k3f9x2abcdefgh12')).toBe(view);
    expect(await viewIdOf('k3f9x2abcdefgh13')).not.toBe(view);
    expect(view).not.toContain('k3f9x2');
  });

  it('reads back a stored board, and treats a broken one as missing', () => {
    expect(loadDoc(undefined)).toBeNull();
    expect(loadDoc({ elements: [v('a')] })?.elements).toHaveLength(1);
    expect(loadDoc({ elements: 'oops' })).toBeNull();
  });

  it('only accepts room codes as long as the ones the board makes', () => {
    expect(ROOM_ID.test(newRoomId())).toBe(true);
    expect(ROOM_ID.test('k3f9x2abcdefgh12')).toBe(true);
    // 拿到代碼就能改，短的猜得到
    expect(ROOM_ID.test('abcdefgh')).toBe(false);
    expect(ROOM_ID.test('k3f9x2abcdefgh1')).toBe(false);
  });
});

describe('room seats', () => {
  const peer = (i: number, viewer = false): Peer => ({ id: `p${i}`, name: `P${i}`, color: PEER_COLORS[i % PEER_COLORS.length], ...(viewer && { viewer: true }) });
  const editors = (n: number) => Array.from({ length: n }, (_, i) => peer(i));
  const viewers = (n: number) => Array.from({ length: n }, (_, i) => peer(100 + i, true));

  it('keeps seats for people who can edit, however many people are watching', () => {
    expect(hasSeat([...editors(MAX_PEERS - 1), ...viewers(MAX_VIEWERS)], false)).toBe(true);
    expect(hasSeat(editors(MAX_PEERS), false)).toBe(false);
    // 能改的人坐滿了，只能看的人照樣進得來
    expect(hasSeat(editors(MAX_PEERS), true)).toBe(true);
    expect(hasSeat([...editors(2), ...viewers(MAX_VIEWERS)], true)).toBe(false);
  });

  it('gives each newcomer the least used color, so the first eight all differ', () => {
    const room: Peer[] = [];
    for (let i = 0; i < PEER_COLORS.length; i += 1) room.push({ ...peer(i), color: pickColor(room) });
    expect(new Set(room.map((p) => p.color)).size).toBe(PEER_COLORS.length);
    // 第九個人開始重複，從用得最少的開始
    expect(pickColor(room.filter((p) => p.color !== 'green'))).toBe('green');
    expect(pickColor(room)).toBe(PEER_COLORS[0]);
  });
});

describe('message allowance', () => {
  /** 從 0 毫秒開始，每隔 gapMs 送一則，送 count 則；回傳每一則有沒有過 */
  function send(rate: Rate, count: number, gapMs: number): boolean[] {
    let allowance: Allowance | undefined;
    return Array.from({ length: count }, (_, i) => {
      const result = spend(rate, allowance, i * gapMs);
      allowance = result.allowance;
      return result.ok;
    });
  }

  it('lets the board send changes and its cursor at full speed for as long as it likes', () => {
    // 白板最快每 50 毫秒一批修改加一次游標：一秒 40 則，送十分鐘
    expect(send(MESSAGE_RATE, 40 * 600, 25).every(Boolean)).toBe(true);
  });

  it('stops a connection that floods the room, and refills over time', () => {
    // 一秒內送 1000 則：只過得了一口氣的量加上這一秒補的
    const flood = send(MESSAGE_RATE, 1000, 1);
    expect(flood.filter(Boolean).length).toBeLessThanOrEqual(MESSAGE_RATE.burst + MESSAGE_RATE.perSecond);
    expect(flood.at(-1)).toBe(false);

    // 用完之後等一秒，又能送大約 perSecond 則
    let allowance: Allowance | undefined;
    for (let i = 0; i < MESSAGE_RATE.burst; i += 1) allowance = spend(MESSAGE_RATE, allowance, 0).allowance;
    expect(spend(MESSAGE_RATE, allowance, 0).ok).toBe(false);
    expect(spend(MESSAGE_RATE, allowance, 1000).ok).toBe(true);
  });

  it('allows a few refused changes in a row, then stops resending the whole board', () => {
    const rejects = send(REJECT_RATE, 10, 100);
    expect(rejects.slice(0, REJECT_RATE.burst).every(Boolean)).toBe(true);
    expect(rejects.slice(REJECT_RATE.burst).some(Boolean)).toBe(false);
    // 偶爾一次（例如白板滿了還想再加東西）不會被關掉
    expect(send(REJECT_RATE, 30, 10_000).every(Boolean)).toBe(true);
  });

  it('does not change the allowance it was given', () => {
    const before: Allowance = { tokens: 3, at: 0 };
    spend(MESSAGE_RATE, before, 500);
    expect(before).toEqual({ tokens: 3, at: 0 });
  });
});
