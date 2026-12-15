# AGENTS.md：給 AI 協作者的交接說明

這份給在這個 repo 工作的 AI（Codex、Claude Code 等）看。先讀完再動手；做了跟這裡衝突的改動，順便更新這份。

## 這是什麼

**DSA Whiteboard**：畫資料結構和演算法的白板，從頭用 React + TypeScript 寫的（沒有用繪圖套件）。同一份程式碼有三種用法：

- **套件**：`dsa-whiteboard`，發佈在 npm（https://www.npmjs.com/package/dsa-whiteboard）。主要使用者是刷題教練：https://github.com/Lego514/leetcode-coach（本機 `C:\dev\leetCode guide`），那邊也有一份 AGENTS.md。
- **獨立網站**：https://dsaboard.legoli.dev/ （`app/`，GitHub Pages；自己的網域 legoli.dev 在 Cloudflare，DNS 的 `dsaboard` CNAME 指到 `lego514.github.io`、不經過 Cloudflare 的代理，Pages 設定的 custom domain 是 `dsaboard.legoli.dev`。舊網址 https://lego514.github.io/dsa-whiteboard/ 會自動轉過來；`vite.config.ts` 的 `base: './'` 是相對路徑，在根目錄和子路徑都能用）
- **一起編輯的伺服器**：Cloudflare Worker + 每個房間一個 Durable Object（`worker/`），網址 https://dsa-whiteboard-collab.ray1998514.workers.dev

公開、MIT 授權。這個 repo 也是履歷上的作品。

## 跟使用者合作的方式

- **用繁體中文回覆**；程式碼註解也是繁中，說明「為什麼」。
- **流程**：開分支做 → 自己驗證（測試、改到畫面就截圖）→ 用繁中報告 → **等使用者說「commit 並開 PR」才 commit、push、開 PR**。開了 PR 之後（2026-10-18 起使用者同意）：CI 失敗自己修到綠燈，CI 通過就自己合併（Claude Code 用自動修正和 auto-merge），再更新本機 main、刪掉分支。不要直接 push 到 main。
- **commit 訊息**：英文，第一行寫使用者看得到的改變，內文寫為什麼。PR 描述分「What changes」和「Tests」。
- 不要 commit 或貼出秘密；不要代使用者註冊或登入任何服務；改 repo 設定（secrets、variables、Pages）之前先問。

## 指令

```bash
npm install
npm run dev          # 獨立網站 http://localhost:5180
npm test             # 單元測試（Vitest），含 worker/ 的測試
npm run test:e2e     # vite build --mode e2e，再跑 Playwright（Chromium + iPhone WebKit）；會自己用 wrangler dev 開共用伺服器
npm run lint
npm run typecheck    # tsc -b（含 worker 的 tsconfig）
npm run build        # 套件（dist/）和網站（dist-app/）
npm run check:types  # 用 dist 的型別編一個使用者的檔案（nodenext 和 bundler），要先 build:lib
npm run worker:dev   # 共用伺服器 http://localhost:8787，不用 Cloudflare 帳號
```

本機試一起編輯：`npm run worker:dev`，再在 `.env.local` 放 `VITE_COLLAB_URL=http://localhost:8787` 開網站。

## 架構地圖

```
src/
  lib/          不含 React 的純邏輯：model.ts（白板資料和所有編輯操作、復原紀錄）、版面、
                「從文字建立」的解析、模板、Python 上色、SVG 匯出。大部分單元測試在這。
                後來加的元件各自一個檔：bits.ts、unionFind.ts、trie.ts（共用 forest.ts 的多叉樹排版）
  components/   Whiteboard.tsx（編輯器本體）、BoardElements.tsx（各種元件）、BoardSteps.tsx（步驟播放）、
                ShareControls.tsx（共用的按鈕和房間選單）、StructureActions.tsx（位元、並查集、字典樹的選取列）
  collab/       一起編輯：ops.ts（修改的格式、套用、復原紀錄重算）、client.ts（WebSocket 連線、批次送出、
                重新連線）、useCollab.ts、context.ts、messages.ts（前後端的訊息型別）
  schema.ts     zod 定義的白板格式（dsa-whiteboard/schema）
  constants.ts  不靠 zod 的常數（顏色、大小上限），元件本體只用這個
  i18n/         介面文字，en.ts 和 zh-TW.ts
  styles/       board.css（白板本身）、base.css（沒有自己樣式的網站才需要）
app/            獨立網站（GitHub Pages）
worker/         Cloudflare Worker：index.ts（路由、Durable Object Room）、room.ts（訊息驗證、套用修改）
e2e/            Playwright；collab.spec.ts 用兩個瀏覽器測一起編輯
```

## 一定要守的規則

- **套件的元件本體不能帶進 zod**：`src/index.ts` 只匯出型別和 `constants.ts`，zod 的 schema 放在 `dsa-whiteboard/schema`。之前在入口匯出 schema，讓刷題教練的 bundle 多了 37KB。
- **發出去的 `.d.ts` 要有副檔名**：src 裡的 import 沒寫 `.js`，`tsc` 照抄到 `dist/types`，套件又是 `"type": "module"`，用 `moduleResolution: nodenext` 的人會找不到、型別變成 any（issue #34）。`build:lib` 最後由 `scripts/fix-dts-imports.mjs` 補上 `.js`（資料夾補 `/index.js`），找不到對應的 `.d.ts` 就讓建置失敗。`scripts/types-check/consumer.tsx` 從套件名稱 import（不是 src），CI 和發版前跑 `check:types`；新增公開的匯出時在那裡加一行。
- **介面文字只放在 `src/i18n/`**，兩個語言的 key 要一樣（有測試檢查）。
- **純邏輯放 `src/lib/`、寫成純函式並寫單元測試**；元件只負責畫面和事件。
- **`model.ts` 和 `bits.ts`、`unionFind.ts`、`trie.ts` 互相引用**：這些檔案的頂層（常數、`const x = ...`）不能用到 model 的值，只能在函式裡用，不然看誰先載入，會讀到還沒初始化的值。
- **一起編輯的同步規則**：每個元件為單位，伺服器收到的順序決定誰贏（last-write-wins）；自己還沒被確認的修改，不套用別人對同一個元件的修改；復原只退回自己的動作（別人的修改會套進復原紀錄的每個版本）。改這部分要跑 `src/collab/client.test.ts`（模擬網路的收斂測試）。伺服器退回一批修改（白板太大、格式不對、只能看）時，`reject` 帶著那批的 `batch`（格式不對的用 `rejectedBatch` 讀），接著送 `init` 重新同步；用戶端丟掉那批、換回房間的內容、不再重送（以前會一直退回、重送），`CollabStatus.rejected` 讓標題列說為什麼，之後有修改被接受就清掉。同一條連線上的第二個 `init` 是重新同步，不重送還在路上的修改；舊版伺服器沒帶 `batch` 時，太大、只能看的退回當作最早還沒回的那批。
- **共用伺服器只接受 `wrangler.jsonc` 裡 `ALLOWED_ORIGINS` 列的網址**；新的網站要用共用，就加在這裡。
- **只能看的連結**（v0.1.21）：`/room/<房間代碼>` 能改、`/view/<只能看的代碼>` 只能看。只能看的代碼是房間代碼的 SHA-256（`worker/room.ts` 的 `viewIdOf`），Durable Object 用 `room:<只能看的代碼>` 當名字，兩種連結找到同一個房間；能不能改由 worker 決定（轉給房間時自己設 `role`），只能看的人送修改會收到 `reject: read_only`。能改的人的 `init` 帶 `viewId`（`CollabStatus.viewId`），`ShareControls` 的 `viewLink(viewId)` 組出連結；白板的 `collab.viewOnly` 拿掉元件庫、工具列、記一步，畫布只能拖、快捷鍵只留縮放和說明，第一次有內容時放到畫面中間。Durable Object 的名字前面的 `room:` 是最早的房間用房間代碼當名字時留下的，改掉的話現有的房間會找不到，不要改。
- **共用伺服器的限制**（`worker/room.ts`，2026-12-06）：能改的人最多 8 個（`MAX_PEERS`），只能看的人另外最多 16 個（`MAX_VIEWERS`），看的人再多也不會擠掉能改的人；滿了關掉連線用 4001（`CLOSE_FULL`，白板顯示房間滿了）。顏色給房間裡用得最少的（`pickColor`）。每條連線有額度（`spend`，token bucket，只放在 Durable Object 的記憶體、照 `peer.id` 記）：訊息一口氣 100 則、每秒補 50（`MESSAGE_RATE`，白板自己最快一秒 40 則左右），被退回一口氣 5 次、每 10 秒補 1 次（`REJECT_RATE`，退回一次就要重送整張白板）；用完就用 4008 關掉連線（`CLOSE_SLOW_DOWN`），白板當成斷線，等一下重新連上、重新同步，不用改用戶端。伺服器自己關掉的連線先清掉座位（`serializeAttachment(null)`），之後的 close 事件才不會再說一次離開。房間代碼至少 16 個字（`ROOM_ID`；`newRoomId` 一直都產生 16 個字）。`e2e/room-limits.spec.ts` 直接連 wrangler dev 測這些。還沒做的：同一個 IP 開很多房間、很多連線（要 Cloudflare 後台的 rate limiting 規則，改之前先問使用者）。
- **`readOnlySteps`、`startAtStep`**（v0.1.18）：給做好的步驟用（刷題教練的參考板書）。`readOnlySteps` 讓播放列的說明變成會換行的文字、拿掉「從這步繼續編輯」「刪除這一步」，只留「停止播放」；`startAtStep` 一打開就從那一步播放。
- **`autoPlay`**（v0.1.22）：跟 `startAtStep` 一起用，一打開就自動播放一輪、停在最後一步。自動播放每一步停多久看說明的長短（`lib/playback.ts` 的 `stepDwellMs`：一秒大約讀 4 個字，1.4 到 9 秒），使用者自己錄的步驟也一樣。
- **網站的範例**（`app/examples.ts`，`app/examples/*.json`）：第一次來（`localStorage` 沒有 `dsa-whiteboard:doc`）自動播放 206；`#example=206|1143|200` 的連結不管來過幾次都打開那一題（放在履歷、README），共用房間的連結優先。範例不存，「拿這張來改」才存成自己的白板（自己有東西時先問），「開空白白板」存一張空的，之後就不再自動放範例。內容從刷題教練的參考板書匯出（esbuild 打包 `loadReferenceBoard` 寫成 JSON），兩邊的講解一致。e2e 裡測自己白板的測試先 `asReturningVisitor(page)`（`e2e/returning.ts`），`npm run media` 也是。標題列上換範例的按鈕寫題型（`Example.topic`：串列、動態規劃、圖），不寫題號；寬的畫面三個並排、中等寬度一個下拉選單、手機在「⋯」，自己的白板上也有「範例 ▾」（共用房間裡沒有）。範例播放時按左邊的元件會跳出提示卡（`ExampleDrawPrompt`，元件區播放時 `pointer-events: none`，所以看點的位置）。這些都在 `app/ExampleControls.tsx`。
- **網站的聚光燈導覽**（`app/SpotlightTour.tsx`，卡片放哪在 `app/tourPlacement.ts`）：第一次在自己的白板上（看完範例、按「開空白白板」或「拿這張來改」之後）放四步：元件區、工具列、記步驟、「?」。看完或跳過記在 `localStorage` 的 `dsa-whiteboard:tour`，「?」裡的「再看一次導覽」（白板的 `helpActions`）可以再看；共用房間裡不放。亮哪裡看白板的 class（`TOUR_TARGETS`，在 `app/App.tsx`），白板改了 class 要跟著改。導覽開著時白板設成 `inert`，白板自己的快捷鍵也攔下來。e2e 的 `asReturningVisitor` 也當作看過導覽；第一次來、離開範例的測試先 `skipTour(page)`。
- **記一步和播放**（`components/BoardSteps.tsx`）：記下一步時紅點閃一下，面板下面出現「已記下第 N 步」和這一步的說明輸入框（`RecordedNote`），不會自己跳進輸入框（連按 S 照樣一直記），6 秒後收起來，滑鼠移上去或在寫說明時不收；Enter 寫好收起來。按「▶ N 步」是從第 1 步自動播下去（`startPlayback(0, true)`）；講解、參考板書從某一步打開時停著。播放時點說明來寫會先暫停。e2e 要一步一步看的，按了播放先按「Pause」再「Go to step 1」。
- **手機上播放跟著步驟走**（`Whiteboard.tsx` 的 `followStep`、`model.ts` 的 `stepFocus`）：整張白板要縮到 60%（`FOLLOW_BELOW`）以下才放得下時（手機；參考板書是橫著排的），播放不停在「全部顯示」，每一步把內容放在播放列上面、最多 100%：這一步整個放得下就看整步，放不下才只看這一步改了或新加的東西；換步驟時畫面滑過去（`data-gliding`，0.35 秒，要求減少動態效果時直接跳）。放得下的畫面（桌機）跟以前一樣不動。手機上播放時元件庫整條收起來、步驟號碼變成一排小圓點跟按鈕同一行；元件庫收起來量出來是 (0, 0) 的空框，`isPaletteClickDuringPlayback` 要當成沒點到。
- **選了格子直接打字**（`Whiteboard.tsx` 的 `typingCell`、`typeIntoCell`，`model.ts` 的 `setCellValue`）：陣列類的格子、樹、圖、遞迴樹的節點選著時，打出一個字的按鍵（`isTypedChar`，不含空白鍵和 Ctrl、Alt 組合）先清空那一格、開始編輯，跟試算表一樣；這時字母是值不是快捷鍵，Esc 取消選格子後 S、V、P 這些才回來。做法是在 keydown 裡用 `flushSync` 畫出輸入框、拿到焦點，不 `preventDefault`，按下的字由瀏覽器自己打進去（Chromium、WebKit 都測過）。DP 表不算：它有自己填值的輸入框，填完跳下一格。
- **箭頭接在格子上、拉彎、虛線**（`model.ts` 的 `arrowShape`、`cellBox`、`autoBend`、`bendArrow`、`setDashed`）：箭頭的一端可以是 `{ id, cell }`，接在陣列類、鏈結串列的格子或樹、圖、遞迴樹的節點上（跟指標能吸附的一樣，`holdsPointers`）；那一格不在了就接整個元件。插入、刪除格子時 `mapPointers` 連箭頭的 `cell` 一起挪。`bend` 是曲線正中間離兩端連線中點多遠（往左為正），畫成二次曲線（控制點在 2 × bend）；選取一條箭頭時線中間有圓點（`data-bend-handle`），拖它改 `bend`，拖回 8 以內變直，選取列有「拉直」。同一個陣列兩格之間新畫的箭頭自動拱到名稱那一列上面（`autoBend`），直的會蓋住中間的格子、也點不到。`dash` 給箭頭、直線和框框（`shape`），畫面 `.board-dashed`、匯出 `stroke-dasharray="9 7"`。舊版不認得 `cell`、`bend`、`dash` 會丟掉：箭頭接整個元件、畫成直的實線，不會壞；刷題教練的同步要升級到含這些欄位的版本才不會在同步時被拿掉。點到箭頭、框選、全部顯示都用 `arrowPoints`（彎的拆成 16 段）。
- **`example` 屬性**（v0.1.17）：使用的一方給這一題的範例（LeetCode Input 的寫法），白板是空的時候，空白提示下面有「放上這題的範例」按鈕，跟「貼上範例」用同一個 `drawExample`。`insertExample`、`splitExample` 也從套件匯出，給使用的一方先檢查自己的範例畫不畫得出來（刷題教練的題庫測試）。畫法（v0.1.28）：`pos` 併進鏈結串列變成環、`prerequisites` 的 `[a,b]` 畫成 b → a、`lists` 一條一個串列；一串字裡有超過 4 個字元的（44px 的格子會截短）畫成表格、標題列是索引，超過 6 個的整串寫成變數，變數放不下（80 字）才留在陣列；數字陣列不換，因為要放指標。邊的清單沒有 0、而且沒寫 `n` 或 `n` 也是節點時，節點從 1 開始（`parseGraph`；並查集用 `fromZero`，第 i 格就是節點 i）。
- **複雜度區塊**（`complexity` 元件，v0.1.16）：標題、時間、空間各一個答案和一句理由，寬度固定（`COMPLEXITY_W`），高度至少 `COMPLEXITY_H`：三欄共用一個 grid，答案欄跟著比較長的答案，剩下的給理由，理由太長換行、整塊往下長（畫面量高度，`sizeOf` 收 `measured`；匯出的 `drawComplexity` 照 `board.css` 一樣的尺寸換行）。答案存使用者打的字，顯示和匯出經過 `formatBigO`（`lib/complexity.ts`：n^2 → n²、沒寫 O( 的包上）；編輯時輸入框用 `datalist` 建議 `COMMON_BIG_O`（所以它的 role 是 combobox）。答案預設空白，不先給答案。
- **標題列**：`actions` 是一直看得到的按鈕（共用）；`menu`（`HeaderMenuItem[]`，語言、深淺色、原始碼連結）在寬的畫面排成一排小圖示，560px 以下跟匯出圖片一起收進右上角的「⋯」選單（`components/HeaderMenu.tsx`），存檔狀態移到標題上面那行小字，標題才放得下。關閉只放一個 ×（名稱還是「關閉」）。e2e 用 `headerButton()` 找這些按鈕，手機上會先打開選單。
- **浮在畫布上的面板都加 `data-ui`**：點擊和滾輪不會傳到白板（滾輪捲面板自己，捲不動就什麼都不做）。會擋住元件的列也要列在 `Whiteboard.tsx` 的 `OVERLAYS`：點一下加進來的元件先放在畫面裡看得到的空位（`freeSpot` 的 `visible`），畫好之後用 `revealInside` 讓開這些列；比空著的範圍大（手機放不下 8 格的陣列、比較寬的樹）就先用 `revealScale` 縮小到放得下，最小到 `READABLE_ZOOM`（50%），再小字就看不清楚了。
- **新使用者試用（2026-11-06）找到、已修的**：模板放到畫面外、新文字不能直接打字、串列箭頭看不出能點、說明面板滾輪捲到白板、手機選取列看不出能滑。v0.1.13 再修：分享前先說明、複製不了時連結選好給人自己複製、`prev` 可以指著串列左邊的 null（`attach.none`）、串列節點寫「刪除這個節點」、樹和圖上的指標叫 node、字典固定兩欄。共用時的預設名字改成形容詞加動物（`guestName`，名單在 i18n 的 `collab.guest`，形容詞的第一個字不能重複，因為頭像只放第一個字；舊版自動取的「Guest 17」會換掉，自己取的不動；預設名字一律用看的人的語言顯示（`localGuestName`，畫面上顯示名字的地方都要經過它），進房間時已經有人用同一個預設名字（例如同一個瀏覽器開兩個分頁，名字存在同一份 localStorage）就換一個沒人用的、盡量換動物（`distinctGuestName`，在 `CollabClient` 第一次收到 `init` 時，不存起來，重新連上不再換）；伺服器把改名字送給所有人包含自己，用戶端收到自己的就更新 `me`，不放進其他人）；預設名字的頭像是那種動物的小插圖（`components/PeerAvatar.tsx`，白臉深色五官，八種游標顏色上都要看得清楚），自己取的名字放第一個字。v0.1.14 再修：文字可以換顏色（`text.color`，程式碼不行）、鉛筆線點得到也拖得動、Graph 預設的邊沿著外圈不交叉、字典上面寫 key、value（`tableHeadH`）、匯出圖片後提示存了什麼檔名、畫布窄於 1000px 時選取列移到逐步播放下面自己一列（`@container board-canvas`），不會疊成七排蓋住白板。同一版也修：打開時最多縮到 50%（`READABLE_ZOOM`，以前手機上會縮到 35%），清空後回到 100%，縮得比 50% 小時點一下加東西先放大回 100%；清空畫布時預設連步驟一起刪（可以取消勾選）；樹、圖、遞迴樹、字典樹、並查集沒選取時，點節點之間的空白不算點到（`SPARSE`），不會一拖就把整棵樹搬走；手機元件列的模板排在前面、色塊 30px、「從文字建立」打開時選取列換行；桌機下方工具列左右讓出縮放面板的寬度，中等寬度時按鈕不會躲在縮放面板底下。試用找到的問題到這裡都修完了；只剩猜測、沒確認過的：手機鍵盤可能蓋住「從文字建立」的輸入框、深色模式下「Black」色塊畫成白色。
- 新增的套件釘版本；Playwright 固定在 1.63.0（要跟裝好的瀏覽器版本一樣）。

## 測試

- 純邏輯寫單元測試；畫面流程寫 Playwright（`e2e/board.spec.ts`、`e2e/collab.spec.ts`）。
- `npm run test:e2e` 會先建置；只跑 `npx playwright test` 的話記得先 `npx vite build --mode e2e`，不然測到的是舊版。
- **本機的 iPhone 測試不可信**：這台 Windows 電腦的顯示縮放是 125%，模擬的 iPhone 寬度會變小，固定在畫面上的元素會擋住點擊。iPhone 看 CI（Linux）的結果。
- 截圖確認畫面：用 Playwright 寫個暫時的腳本截圖，用完刪掉。
- **README 和文件**：README 只放第一屏（一句話、試用連結、兩人共編的動畫、五個重點、參考板書的動畫）、在 React 裡用（最常用的參數）、怎麼做的、自己架共用伺服器、開發、授權，保持短。每個元件的說明在 `docs/elements.md`（加元件或改行為時改這裡），所有參數和匯出在 `docs/react.md`（加參數時改這裡）。`docs/images/co-editing.gif` 和截圖由 `npm run media` 產生；`reference-board-{light,dark}.gif` 是從刷題教練的 `docs/images/` 複製過來的（那邊 `npm run screenshots` 產生），那邊重拍了就再複製一次。

## CI、部署、發版

- CI（`.github/workflows/ci.yml`）：`check`（lint、typecheck、單元測試、建置、`wrangler deploy --dry-run`）和 `e2e`。
- **網站**：main 的 CI 通過後部署到 GitHub Pages（`pages.yml`，`workflow_run`，部署 CI 測過的那個 commit），建置時讀 repo variable `COLLAB_URL`（已設定）。
- **共用伺服器**：main 的 CI 通過、而且那次合併改到 `worker/`、`src/collab/`、`wrangler.jsonc` 等（清單在 `worker.yml` 的 `SERVER_PATHS`）時，`worker.yml` 用 repo secrets `CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`（使用者已設定）部署到 Cloudflare。免費方案。
- **發新版給刷題教練用**：
  1. 在這個 repo 開 PR：功能，加上 `package.json`（和 `package-lock.json`）的版本號。
  2. CI 通過、使用者說合併後：`git tag -a vX.Y.Z -m vX.Y.Z`、`git push origin vX.Y.Z`、`gh release create vX.Y.Z`（寫這版的改變）。
  3. 發 release 之後，`.github/workflows/publish.yml` 會自動發佈到 npm（信任發佈，不用 token，附來源證明）；它會先確認 tag 跟 `package.json` 的版本一樣。到 Actions 確認那次執行成功，`npm view dsa-whiteboard version` 是新版本。
  4. 到刷題教練開 PR，把依賴改成新版本：`npm install dsa-whiteboard@X.Y.Z --save-exact`。
- 目前最新版：v0.1.29（點一下加的元件、模板、貼上的範例比畫面大時，縮小到看得到全部；長的變數框放上去時照字數算寬度，不會偏到右邊）。v0.1.28（貼上範例畫得更像題目：環、修課順序、從 1 開始的節點、長的字不截短；端點都是整數的區間不標半格；網站的 1143 範例不再在邊界畫箭頭）。v0.1.27（房間退回修改時不再一直重送：太大、格式不對、只能看的修改退回一次就停，標題列說為什麼；`CollabStatus.rejected`、`RejectReason`。刷題教練要升到這版，舊版遇到退回還是會一直重送）。v0.1.26（共用房間的預設名字用看的人的語言顯示、同一個瀏覽器開兩個分頁不會同名、改名後自己不會在名單上出現兩次）。v0.1.25（`dist/types` 的 import 補上 `.js`，用 moduleResolution nodenext 的專案也拿得到型別，issue #34）。v0.1.24（手機上播放跟著每一步走、播放時元件庫收起來、步驟改成小圓點）。v0.1.23（網站第一次來的說明和導覽、逐步播放可以自己播、記下一步時確認、選一格直接打字、箭頭接到某一格、曲線和虛線；這版起箭頭的 `cell`、`bend`、`dash` 進了存檔格式，刷題教練要升到這版同步才不會丟掉）。v0.1.11（第一個由 GitHub Actions 自動發佈到 npm 的版本；v0.1.10 沒有上 npm）。v0.1.12 修新使用者試用找到的問題，v0.1.13 修反轉串列和分享，v0.1.14（還沒發佈）修試用找到的小問題。v0.1.9（使用說明改成鍵帽和小滑鼠的圖、各元件的用法收起來，手機只顯示觸控手勢；在 `src/components/HelpPanel.tsx`）。v0.1.8 加了按住 Shift 或 Ctrl 畫正圓、調整大小時維持形狀，v0.1.7 加了貼上整段範例。v0.1.6 加了並查集、字典樹、位元列。v0.1.5 修了桌機上選取列蓋住逐步播放，v0.1.4 加了一起編輯、ShareControls。v0.1.9 起發佈在 npm：0.1.9 是使用者手動發的第一版，之後都由 `publish.yml` 發佈（npm 的套件設定裡把這個 workflow 設成 trusted publisher，並且關掉 token 發佈）。
- **npm 信任發佈的坑**：
  - trusted publisher 預設只允許 `npm stage publish`（暫存，要人用 2FA 核准）；`publish.yml` 用的是 `npm publish`，所以那筆設定要允許 publish，不然會得到 403「OIDC permission denied for this action」，而且 log 裡來源證明還是會簽成功，容易誤以為是 workflow 的問題。網頁上的勾選曾經沒存進去，用指令確認最準：`npm trust list dsa-whiteboard` 的 `permissions` 要有 `publish`；不對就 `npm trust revoke dsa-whiteboard --id=<id>`，再 `npm trust github dsa-whiteboard --file publish.yml --repo Lego514/dsa-whiteboard --allow-publish --allow-stage-publish -y`（都要使用者自己登入、做 2FA）。
  - `setup-node` 不要設 `registry-url`：它會寫一行空的 `_authToken`，npm 就不走 OIDC。
  - 發佈失敗時不用發新版本：改好 npm 的設定後 `gh run rerun <run-id> --failed` 重跑那次 release 的發佈。

## 這台電腦的坑（Windows）

- Shell 是 Git Bash / PowerShell。檔案用 LF；Python 寫檔用 `write_bytes` 和 `python -X utf8`。很長的 Bash heredoc 容易壞掉，改用編輯工具寫檔。
- `wrangler dev` 會開好幾層程序（node、workerd），測完要把整串都關掉，不然 8787 會一直被占用。
- 用到的 port：5180（開發）、4180（e2e 的 preview）、8787（wrangler dev）。

## 多個 AI 一起工作

- 動手前先 `git pull` main、看 `gh pr list`，不要改到別人正在改的檔案。
- 一個改動一個分支、一個 PR。Codex 的分支用 `codex/<主題>`，Claude 用 `feature/`、`fix/`、`docs/`。
- 不要在別人的分支上 commit，除非使用者要你接手。

## 待辦（使用者提過、還沒做的）

- 先暫緩（使用者說「先不要」）：N 元樹（當成遞迴樹的變化）、元件庫重新分組。現在每組 6/7/5/4 個，一排 4 個；新元件放進還沒滿兩排的組不會多一排，筆記那組（4 個）再加就會多一排。
- 共用房間沒有密碼：拿到能編輯連結的人都能改（只能看的連結 v0.1.21 做好了）。
- 試用時提到、使用者說不急的（2026-11-06）：Queue 多一個兩頭都能進出的 deque 樣式；雙向鏈結串列、LRU 模板，要改存檔格式。
