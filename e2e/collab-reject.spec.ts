import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';
import { asReturningVisitor } from './returning';

// 房間退回修改（白板太大、格式不對、只能看的人改東西）的時候：
// 以前用戶端在退回、重新同步、重送之間一直繞，使用者什麼都看不到。
// 第一段用 page.routeWebSocket 當假的伺服器，決定要退回還是接受；第二段直接連本機 wrangler dev 跑的伺服器，看它退回時有沒有說是哪一批。

const ROOM = 'k3f9x2abcdefgh12';
const status = (page: Page) => page.locator('.board-save');

interface OpsMessage {
  t: 'ops';
  batch: number;
  ops: unknown[];
}

/** 假的共用伺服器：房間一開始是空的；收到修改時交給 respond 決定怎麼回。回傳收到的每一批修改 */
async function fakeRoom(page: Page, respond: (message: OpsMessage, ws: WebSocketRoute) => void): Promise<OpsMessage[]> {
  const received: OpsMessage[] = [];
  const you = { id: 'p1', name: 'Alice', color: 'blue' };
  await page.routeWebSocket(/\/room\//, (ws) => {
    ws.send(JSON.stringify({ t: 'init', you, doc: { elements: [] }, empty: false, peers: [] }));
    ws.onMessage((raw) => {
      const message = JSON.parse(String(raw)) as { t: string };
      if (message.t !== 'ops') return;
      received.push(message as OpsMessage);
      respond(message as OpsMessage, ws);
    });
  });
  return received;
}

test.beforeEach(async ({ page }) => {
  await asReturningVisitor(page);
  await page.addInitScript(() => window.localStorage.setItem('dsa-whiteboard:name', 'Alice'));
});

test('a change the room refuses as too large is undone once, with a message, and later changes still sync', async ({ page }) => {
  // 第一批（加陣列）當作太大退回，跟真的伺服器一樣接著重新同步；之後的照常接受
  const received = await fakeRoom(page, (message, ws) => {
    if (message.batch === 1) {
      ws.send(JSON.stringify({ t: 'reject', reason: 'too_large', batch: message.batch }));
      ws.send(JSON.stringify({ t: 'init', you: { id: 'p1', name: 'Alice', color: 'blue' }, doc: { elements: [] }, empty: false, peers: [] }));
    } else {
      ws.send(JSON.stringify({ t: 'ops', from: 'p1', batch: message.batch, ops: message.ops }));
    }
  });
  await page.goto(`./#room=${ROOM}`);
  await expect(status(page)).toHaveText('1 person here');

  await page.getByRole('button', { name: 'Array', exact: true }).click();
  // 陣列換回房間的內容（沒有），標題列說為什麼；手機上平常收起來的狀態也看得到
  await expect(status(page)).toHaveText('Board too big to share, so your last change was undone');
  await expect(status(page)).toBeVisible();
  await expect(page.getByRole('group', { name: /^Array / })).toHaveCount(0);

  // 再加一個變數：房間接受，提示消失。以前退回的那批會一直重送，第二次加的會排在幾百批後面
  await page.getByRole('button', { name: 'Variable', exact: true }).click();
  await expect(page.getByRole('group', { name: /^Variable / })).toBeVisible();
  await expect(status(page)).toHaveText('1 person here');
  expect(received.map((message) => message.batch)).toEqual([1, 2]);
});

test('the shared server says which batch it refused, for too large, unreadable, and view-only changes', async ({ page }) => {
  // 從網站的網址連（伺服器只接受列在 ALLOWED_ORIGINS 的）；兩個專案（Chromium、iPhone）同時跑，各用一個房間
  await page.goto('./');
  const room = `${ROOM}${test.info().project.name.slice(0, 4)}`;
  const replies = await page.evaluate(async (room) => {
    /** 連上房間，送一則訊息，收集回來的訊息直到下一個 init（重新同步） */
    const exchange = (path: string, message: unknown) =>
      new Promise<{ t: string; reason?: string; batch?: number; viewId?: string }[]>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:8787/${path}?name=Probe`);
        const got: { t: string; reason?: string; batch?: number; viewId?: string }[] = [];
        ws.onerror = () => reject(new Error(`cannot connect to ${path}`));
        ws.onmessage = (event) => {
          const data = JSON.parse(String(event.data));
          if (data.t === 'cursor' || data.t === 'join' || data.t === 'leave' || data.t === 'peer') return;
          got.push(data);
          if (got.length === 1) ws.send(JSON.stringify(message));
          else if (data.t === 'init') {
            ws.close();
            resolve(got);
          }
        };
      });
    const v = (id: string) => ({ type: 'var', id, x: 0, y: 0, name: id, value: '0' });
    const tooMany = Array.from({ length: 801 }, (_, i) => ({ k: 'put', el: v(`big${i}`) }));
    const tooLarge = await exchange(`room/${room}`, { t: 'ops', batch: 7, ops: tooMany });
    const invalid = await exchange(`room/${room}`, { t: 'ops', batch: 8, ops: [{ k: 'put', el: { type: 'hologram', id: 'h1' } }] });
    const viewId = tooLarge[0].viewId;
    const readOnly = await exchange(`view/${viewId}`, { t: 'ops', batch: 9, ops: [{ k: 'put', el: v('x') }] });
    return [tooLarge, invalid, readOnly].map((got) => got.slice(1));
  }, room);
  // 每次都是先退回（帶著那一批），再重新同步
  expect(replies).toEqual([
    [{ t: 'reject', reason: 'too_large', batch: 7 }, expect.objectContaining({ t: 'init' })],
    [{ t: 'reject', reason: 'invalid', batch: 8 }, expect.objectContaining({ t: 'init' })],
    [{ t: 'reject', reason: 'read_only', batch: 9 }, expect.objectContaining({ t: 'init' })],
  ]);
});
