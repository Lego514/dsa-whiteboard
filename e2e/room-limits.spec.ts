import { expect, test, type Page } from '@playwright/test';

// 共用伺服器的限制，直接連本機 wrangler dev 跑的伺服器（從網站的網址連，伺服器只接受 ALLOWED_ORIGINS 列的）：
// 送太快、被退回太多次的連線會被關掉（4008），只能看的人不佔能改的人的位子，短的房間代碼不收。

const SERVER = '127.0.0.1:8787';

/** 每次一個新房間：wrangler dev 的房間會留著，Chromium 和 iPhone 也同時在跑 */
function freshRoom(): string {
  return Array.from({ length: 16 }, () => 'abcdefghijklmnopqrstuvwxyz0123456789'[Math.floor(Math.random() * 36)]).join('');
}

interface Received {
  t: string;
  reason?: string;
  viewId?: string;
  id?: string;
  you?: { id: string };
}

test.beforeEach(async ({ page }) => {
  await page.goto('./');
});

/** 連上之後一口氣送 messages 裡的訊息，收集回來的訊息直到伺服器關掉連線 */
function burst(page: Page, path: string, messages: string[]) {
  return page.evaluate(
    ({ url, messages }) =>
      new Promise<{ code: number; got: Received[] }>((resolve, reject) => {
        const ws = new WebSocket(url);
        const got: Received[] = [];
        const timer = setTimeout(() => reject(new Error('the server never closed the connection')), 10_000);
        ws.onmessage = (event) => {
          const data = JSON.parse(String(event.data)) as Received;
          got.push(data);
          if (got.length === 1) for (const message of messages) ws.send(message);
        };
        ws.onclose = (event) => {
          clearTimeout(timer);
          resolve({ code: event.code, got });
        };
      }),
    { url: `ws://${SERVER}/${path}?name=Probe`, messages },
  );
}

test('closes a connection that floods the room, and tells the others it left', async ({ page }) => {
  const room = freshRoom();
  // 另一個人先在房間裡，看得到送太快的人進來又離開
  await page.evaluate((url) => {
    const seen: string[] = [];
    (window as unknown as { seen: string[] }).seen = seen;
    new WebSocket(url).onmessage = (event) => seen.push((JSON.parse(String(event.data)) as Received).t);
  }, `ws://${SERVER}/room/${room}?name=Watcher`);
  await expect.poll(() => page.evaluate(() => (window as unknown as { seen: string[] }).seen)).toEqual(['init']);

  const cursors = Array.from({ length: 1000 }, (_, i) => JSON.stringify({ t: 'cursor', at: { x: i, y: 0 } }));
  const { code } = await burst(page, `room/${room}`, cursors);
  expect(code).toBe(4008);
  await expect.poll(() => page.evaluate(() => (window as unknown as { seen: string[] }).seen.filter((t) => t !== 'cursor'))).toEqual(['init', 'join', 'leave']);
});

test('stops resending the whole board after a few refused messages', async ({ page }) => {
  const { code, got } = await burst(page, `room/${freshRoom()}`, Array.from({ length: 20 }, () => 'not json'));
  expect(code).toBe(4008);
  // 第一個 init 是剛連上；之後五次退回、五次重新同步，就關掉，不再送整張白板
  expect(got.map((message) => message.t)).toEqual(['init', ...Array.from({ length: 5 }, () => ['reject', 'init']).flat()]);
});

test('keeps seats for people who can edit, however many are watching', async ({ page }) => {
  const room = freshRoom();
  const result = await page.evaluate(
    async ({ server, room }) => {
      /** 連上房間：拿到 init 是進來了，被關掉（房間滿了）是關掉的代碼 */
      const join = (path: string) =>
        new Promise<Received | number>((resolve) => {
          const ws = new WebSocket(`ws://${server}/${path}?name=Seat`);
          ws.onmessage = (event) => {
            const data = JSON.parse(String(event.data)) as Received;
            if (data.t === 'init') resolve(data);
          };
          ws.onclose = (event) => resolve(event.code);
        });
      const first = (await join(`room/${room}`)) as Received;
      const viewers = [];
      for (let i = 0; i < 16; i += 1) viewers.push(await join(`view/${first.viewId}`));
      const extraViewer = await join(`view/${first.viewId}`);
      // 看的人坐滿了，能改的人照樣進得來，最多八個
      const editors = [];
      for (let i = 0; i < 7; i += 1) editors.push(await join(`room/${room}`));
      const extraEditor = await join(`room/${room}`);
      return {
        viewers: viewers.filter((v) => typeof v !== 'number').length,
        extraViewer,
        editors: editors.filter((v) => typeof v !== 'number').length,
        extraEditor,
      };
    },
    { server: SERVER, room },
  );
  expect(result).toEqual({ viewers: 16, extraViewer: 4001, editors: 7, extraEditor: 4001 });
});

test('only opens rooms with codes as long as the ones the board makes', async ({ request }) => {
  // 房間代碼不對是 404；對的話因為不是 WebSocket 是 426
  expect((await request.get(`http://${SERVER}/room/abcdefgh`)).status()).toBe(404);
  expect((await request.get(`http://${SERVER}/room/abcdefghijklmno`)).status()).toBe(404);
  expect((await request.get(`http://${SERVER}/room/${freshRoom()}`)).status()).toBe(426);
});
