# Morph Product Roadmap

本文件描述 Morph 從目前 repository foundation 演進成 **AI-native Code-backed Commerce Platform** 的產品路線。

它是方向與交付順序，不是日期承諾。

工程 invariants 以 [`AGENTS.md`](./AGENTS.md) 與 [`.agents/rules/`](./.agents/rules/) 為準。

---

## 進度總表（2026-12-30）

先看這裡。下方各節保留仍然有效的設計決定；與本表不同時，以本表為準。逐日的進度、驗收與 CI 紀錄不放在這份文件，請看 git 歷史與各 PR。

「已完成」指已合併到主線。除非另外註明，實測都在 staging；**正式環境尚未啟用**。

| 階段 | 進度 | 已完成 | 還缺什麼 |
|---|---|---|---|
| 0 架構統一 | 已完成 | 規則、原始碼與內容的分工 | — |
| 1 編輯功能 | 大部分完成 | 畫布選取與直接編輯、Inspector、樣式面板（寫成 class 或 CSS 規則）、Code 模式、版本歷史與還原、ZIP 匯入、Pages 列表與內容表單 | 動態網址的頁面沒有各自的內容；套件提供的元件與改寫過的文字還不能在畫布編輯；Astro 共用版面自己的區塊還不能編輯 |
| 2 建置與預覽 | 大部分完成 | 容器建置、固定版本的建置預覽、套件與網站快照、依網站的 lockfile 用 npm、pnpm、Yarn 或 Bun 安裝套件 | 新版上線後第一次開啟較慢；冷啟動時間不穩定，調查中 |
| 3 發布與回滾 | 核心完成 | 不可變版本、一次切換、版本紀錄、回滾；頁面回伺服器錯誤時不讓版本上線（#732）；發布後自動拍首頁截圖（#731） | 顯示誰發布、改了什麼；清理舊的發布欄位 |
| 4 正式網站運行 | 進行中 | 自訂網域、網站自帶資料庫／儲存／寄信／金鑰、商品與購物車 API、頁面快取、Astro 登入狀態、圖片依顯示寬度送出（#680）、用量與費用（#733）、連接 Google 看流量與搜尋（#734） | 正式環境上線；真實金流；網域憑證的完整生命週期 |
| 5 AI 寫程式助理 | 尚未開始 | 只有程式修改與建置的底層流程可沿用 | 對話介面、助理後端、修正流程、人工核准 |
| 6 AI 內容助理 | 尚未開始 | — | 全部 |
| 7 進階互動效果 | 尚未開始 | 網站可自行安裝 3D 與動畫套件 | 3D 素材流程、效能限制、手機替代畫面 |
| 8 多商家 SaaS | 不在主線 | — | 使用者決定主線只做一對一 |
| 9 商務應用產生器 | 尚未開始 | — | 全部 |

#731 至 #734 的實機驗收還沒做：staging 目前跑的是它們之前的版本。

### 速度（守拙，staging，2026-12-23）

| 項目 | 目標 | 實測 |
|---|---:|---:|
| 重複發布 | 10–20 秒 | 11.3 秒 |
| 換單一圖檔 | 15–30 秒 | 23.9 秒 |
| 改一行程式碼 | 1–2 分鐘 | 88.9 秒 |
| 整站重新編譯，套件沒變 | 3 分鐘內 | 84.1 秒 |
| 更換套件，存檔後馬上發布 | 3 分鐘內 | 小套件 116 秒，大套件 139 秒 |
| 冷啟動 | 20 秒內 | 16.7、15.7 秒 |
| Build Preview：靜態頁面與圖片 | 未訂 | 0.3–0.65 秒，不用開容器 |
| Build Preview：第一次用到網站程式的請求 | 未訂 | 31.3 秒；之後 0.4–0.6 秒 |

冷啟動量兩次，其餘各一次。2026-12-30 再量，同樣條件下有快有慢，原因未定，仍在調查；上表的冷啟動數字不能當成穩定達標。

### 框架支援

支援 Astro 7 與 TanStack Start 的官方寫法，以及已經能部署到 Cloudflare 的現成網站（#727 至 #729）。為別的主機寫的網站，經作者確認後，在 Morph 的副本中補上 Cloudflare 設定（#730）。不支援 Astro 5。

仍有的缺口，依處理順序：

1. 預覽與建置只能連到管理員核准的外部網站。核准畫面、三條連線與密鑰的佔位做法見 [`docs/approved-external-hosts.md`](docs/approved-external-hosts.md)，尚未在真實 Cloudflare 驗證。
2. Wrangler 的 `env` 區塊：Pages 專案使用 `env.production`，Workers 專案使用自己的 `build` 或 `deploy` 指令選的環境。兩者都沒說明、設定又不同時仍會拒絕，不替作者猜。Astro 的 `build.format` 三種設定都已支援。尚未在真實 Cloudflare 驗證。
3. 編輯器可以選取套件提供的元件（選到的是使用它的那一行），也能修改只有一個來源的文字：常數、清單的一列、資料檔，或元件使用處給的值。由多個值算出來的文字維持唯讀並標出行號。`.astro` 元件經 `Astro.props` 收到的文字、文字以外的計算屬性（例如圖片位址），以及 Vue、Svelte、Solid 島嶼內部的元素還不能這樣修改。尚未在真實 Cloudflare 驗證。
4. 排程（cron）、佇列、log 目的地與 CPU 上限：會增加費用，先估價再決定。
5. Durable Objects：有真實網站需要時才做。
6. Start 網站直接從 `@morph/sdk` 讀取內容、或使用自己的 root 時，隱藏區塊仍會拒絕。

### 接下來的順序

1. 上面的缺口 1 至 3，各一個 PR。
2. staging 實測 #731 至 #734 與缺口 1。
3. Google 整合第二、三階段：網站追蹤與同意設定、商品資料與廣告。會產生費用的部分先問。
4. 正式上線的準備：`TODO.md` 的「正式部署前必須完成」。正式部署本身另外核准。
5. 通用頁面與區塊模板，第一個是表單（先設計，見第 4 節）。
6. 繁體中文語言版本。

真實金流與 AI 都排在最後（使用者決定，金流商未定）。

### 未來計畫（已加入，尚未排程）

- **定時上線。** 活動頁面先做好，到指定時間自動公開。由 Morph 負責，不靠網站自己的排程。
- **Astro 編譯器自動檢查。** 每週檢查新版，自動開 PR，由 CI 比對原始碼位置，再由人合併與部署。

---

## 1. Product Vision

Morph 的目標不是只做另一個 Shopify section builder，也不是做完全無限制的 Base44 / Lovable clone。

Morph 的定位是：

> **一個以 commerce correctness 為底座、以 React code 為 storefront presentation source、同時提供 Visual Editor 與 AI Code Agent 的 Cloudflare-native commerce platform。**

Morph 希望同時具備：

- Medusa-style modular commerce backend
- Shopify-style Online Store management
- React / Tailwind Code-backed Themes
- Visual AST editing
- AI source generation and modification
- real Canvas / WebGL / Three / GSAP capability
- immutable builds and previews
- atomic releases and rollback
- Cloudflare edge storefront runtime
- eventually commerce-focused app generation

### 1.1 產品形態（2026-09 確認）

每個商店是**一個網站工作區**，不是「從多個主題中挑一個」：

- 不提供主題選擇器或主題市集；程式碼中的 Theme 指的是這個網站的 presentation source workspace。
- 客戶以平台與自己做好的 sections 組合頁面（Design 模式），或在 Code 模式新增元件、修改樣式。
- 開發者可以在本地以標準 TanStack Start 專案撰寫，之後匯入同一個工作區（匯入流程列在後續項目最後）。

### 1.2 Morph 配合框架的寫法，不是作者配合 Morph（2026-10-09 確認）

**產品目標。** 作者用框架原本的寫法撰寫 Theme；Design 逐步接上這些寫法，而不是要求作者為了 Design 改寫。只能執行、Design 卻認不出內容綁定，不算達成這個目標。這是產品要完成的方向，不是拒絕程式的規則：Morph 不因為認不出綁定而拒絕、改寫或限制作者的程式。

**不約制的是資料載入與傳遞方式。**

- 內容經 Morph 的讀取呼叫取得（例如 `morph.pages.get()`），與任何 headless CMS 相同。
- 讀到之後怎麼傳由作者決定：解構、別名、Astro frontmatter、TanStack Start 的 server function → loader → `useLoaderData()`。
- 不要求固定寫成 `home.hero`、不要求手寫標記或特定 wrapper 元件。

**仍要遵守的是欄位契約。** 可以在 Design 視覺寫入的欄位，必須由既有的 `contentFields`／`.fields.ts` 宣告欄位與型別、限制。這規定的是「哪些欄位可寫、怎麼驗證」，不是程式怎麼寫。元件的預設值仍寫在元件程式裡，不要求在宣告中再寫一份，避免兩份真相。

**正式驗收條件（不是未來目標）。** 以下兩例必須通過才能宣稱支援，每例都要確認四件事：畫布點選選到正確的欄位、Inspector 修改後畫布更新、Document 寫入的是原始值（不是 Theme 轉換後的文字）、重新載入後三者一致。

- Astro：首頁 `/` 的 frontmatter 中 `const home = await morph.pages.get("/"); const { hero } = home;`，再 `<Hero {...hero} />`。
- TanStack Start：首頁 `/` 的 `createServerFn` handler 回傳 `morph.pages.get("/")`，route `loader` 呼叫它，元件以 `Route.useLoaderData()` 解構出 `hero`，再 `<Hero {...hero} />`。

**做法分兩層，共用一份契約。**

- 常見的原生寫法逐步完成自動辨識：直接取值、解構、別名、標準 loader／server function 回傳，每種框架以真實案例驗收。
- 複雜寫法可以使用**可選的**明確綁定出口：作者標明「這個元件實例對應 `/home` 的 `hero`」，不必改原本的資料載入方式，也不靠猜變數名稱。不強迫作者重構成可辨識的形狀。
- 契約要說明如何確認：頁面身分、section／列（重複項目）的實例身分、欄位路徑、欄位宣告，以及畫面所依據的來源版本。任一項不明確就停止寫入。

**Core 的授權與 OCC 不等於綁定正確。** 它們防止越權與過時寫入，但不能證明點到的元素就是那個欄位。綁定的正確性要由上面的契約確認，不能只信任畫布傳來的標記，也不能由「寫入被接受」反推。

**認不出時。** 程式照常執行，Code 照常可編輯；該處在 Design 中顯示為由程式碼控制，不猜測、不寫回。不承諾自動理解任意資料轉換；不為每種語法加零散特例，先定契約與案例清單再實作。

**綁定驗收規範（2026-10-21 使用者確認方向，草稿待核准）。**

核心：作者不必為 Design 改寫合法程式。內容的讀取、渲染與保存不得依賴可視化綁定。Morph 應自動追蹤 CMS 資料來源：

- 已證明來源唯一、而且可以安全寫回時，提供直接編輯。
- 已定位來源、但無法唯一反推時，提供原始欄位編輯，不猜測寫回。例如標題由「姓＋名」組成，改整段文字時，不擅自決定怎麼拆回兩個欄位，而是定位到兩個原始欄位讓作者編輯。
- 來源追蹤不足時，明確標示能力缺口，不猜測、不誤寫，也不宣稱已完成支援。

編輯等級（A／A-code／B／C／G，以欄位與操作為單位）、各等級的驗收、語料覆蓋率與擴充順序，見 [`docs/design-editing-levels.md`](docs/design-editing-levels.md)（2026-10-30 同意作為本節補充）。分類完整不等於支援；G 與 B-partial 仍是能力缺口。

1. **讀取不依賴綁定（硬規則）。** 在支援的框架與執行環境內，Design 認不出資料流時，不得導致內容被過濾、刪除或改變：存著的 Document 必須照常讀取、渲染、保留與發布。這條規則不保證任何程式都能執行成功；作者程式本身的錯誤、外部 API 的失敗另當別論。
2. **相同資料流，得到相同綁定。** 逐欄傳值、解構、別名、spread、多層轉傳，只要最後用的是同一個 CMS 欄位，就應自動對應到它。不要求作者改成 `{...hero}`，也不要求手動加標記。
3. **辨認實際來源與實例。** 不能只看變數名稱、欄位同名或文字相同。覆蓋順序、條件分支、列表中的哪一筆、同一個元件的多個實例，都必須正確處理；證明不了就不宣稱。
4. **驗收案例集，不是語法白名單。** 自動綁定的進度，用一份驗收案例集逐案驗收，並持續擴充。案例集以外的合法程式，仍然必須正常執行、保留內容。尚未能自動綁定的寫法列為能力缺口，不能反過來要求作者換寫法。
5. **共用規則與資料模型，不寫元件特例。** 解構、覆蓋、函式呼叫、跨檔案等，各自需要明確的分析規則。這些規則共用同一套資料流模型，而不是替每個元件或每種寫法加特例。跨函式分析有精確度、時間與記憶體成本，涵蓋範圍隨驗收案例集逐步擴大，不預先承諾全部涵蓋。
6. **Design 與 Inspector 明確區分狀態與寫入路徑，不混成一句「由程式碼控制」：**
   - **CMS 欄位寫入**：已證明為唯一 CMS 欄位來源且可安全反推時，在 Design／Inspector 提供直接編輯，寫入目標 CMS 欄位（Page／Document）；若來源已知但不能反推（如「姓＋名」），提供原始欄位編輯，不猜測寫回。
   - **#290 的 code-default 原始碼預設值編輯**：可證明的元件預設值，且呼叫處未傳入該 prop／spread；若允許修改原始碼，透過專屬的原始碼編輯路徑安全寫入元件檔案預設值，而不是寫入 CMS Document。
   - **無法證明時的拒寫（安全拒絕）**：覆蓋與跨區塊引用只有在實際來源無法證明時才安全拒寫，能證明時應對應實際來源；來源尚未能證明或追蹤不足時，明確安全拒絕寫入並在 Inspector 標示由程式碼控制／能力缺口，不猜測、不誤寫、不損壞內容。追蹤能力不足的直接傳值列為待辦缺口，不能永久當成不支援。
7. **研究項目，不列保證。** 執行時的來源紀錄（「影子紀錄」：不修改字串，只記錄屬性值的來源）列為研究。它必須證明不影響執行順序、React 渲染、SSR 與 hydration，並且能正確區分文件、欄位與重複實例；看到一次執行結果，不代表所有情境都成立。隱藏字元（stega）只作為測試裡的輔助探測，不作為產品機制。
8. **交付順序不是寫法限制。** 第一輪案例是 1.5 的 B1（2026-10-21 核准，提前自 M4，並納入 M1 的完成條件）：
   - `<Hero title={title} desc={desc} />`；
   - 別名；
   - spread 與字面值的覆蓋順序；
   - 兩個實例。

   B1「#295 第一輪 Start 案例已合併」：已完成上述第一輪 Start 案例在完整預覽下的分片驗收，兩個實例不串寫，以及 spread 與字面值的先後覆蓋順序（字面值在 spread 前由展開值覆蓋並綁定，字面值在 spread 後覆蓋展開值且不宣稱）。這只代表已驗收的第一輪能力，不宣稱所有合法寫法或其他框架均已支援；C4b 提案（以其他區塊欄位覆蓋 spread）、多層傳遞、複雜表達式與其他框架留待 M4、M6。M1 其餘固定版本與發布驗收仍按實際證據標示，尚未完成；未解決的寫法列為能力缺口，不能以「安全拒絕」代替通過。

**目前進度（2026-11-09 更新）。**

標示：

- 【已完成】已合併，且有驗證；
- 【已確認缺口】有測試或證據；
- 【進行中】尚未合併；
- 【待決】需使用者決定。

未跑到的驗收不寫成通過。**各 PR 分別通過，不等於正式案例通過。**正式案例必須在同一個固定版本上完成四項驗收，見 1.5。

- **距離產品目標的狀態（TanStack Start；M1 正式案例已於 2026-11-25 在固定版本 `166c058` 上驗收通過，見 1.5「里程碑進度」）。** 目標是：作者照習慣寫元件 → 正常讀取內容 → Design 正確定位與修改 → 發布、重新載入後一致。依五個面向記錄，不用百分比：

  | 面向 | 現況 |
  |---|---|
  | 內容讀取與保留 | 【安全修復已完成，非全量已完成】讀取與寫入一律以存著的 Document 為基準，路由分析認不出的已存區塊照常保留，編輯同頁其他區塊不再將其自 Document 刪除（#291）。已經被刪除的內容不會自動恢復；認不出的區塊在 Design 仍不可編輯，含未綁定區塊時排序安全拒絕；任意資料載入或轉換寫法的讀取保留尚未在固定版本上完成整體驗收。 |
  | 自動綁定 | B1 第一輪已合併（#295）：支援逐欄傳值（`<Hero title={title} desc={desc} />`）、別名，以及 spread 與字面值的先後覆蓋順序（字面值在 spread 前由展開值覆蓋並綁定，字面值在 spread 後覆蓋展開值且不宣稱），以及兩個實例不串寫，經 3 個完整 Start 分片驗收。C4b 提案（以其他區塊欄位覆蓋 spread）、多層傳遞、複雜表達式與其他框架均留在 M4、M6，尚未支援。 |
  | 正確寫入（只改目標欄位） | 已驗收的案例中，兩個實例不串寫（#228）；追蹤不到來源的特定寫法不再宣稱欄位（#283）；在 spread 之後覆蓋的屬性安全拒絕宣稱與寫入，不再誤寫入該展開區塊（#289，如 `<Hero {...content("hero")} title={other.title} />` 不再誤寫入 `hero.title`；但 C4b 提案之自動綁定至 `other.title` 仍屬未實作缺口）。未逐一驗收的寫法，不代表已安全涵蓋。 |
  | 發布閉環 | 【M1 已驗收】第 4 輪正式驗收在固定版本 `166c058` 上一次通過：B1 路由的發布、重新載入與回滾（`b1-route-publish-rollback-acceptance.spec.ts`，22 項）。只涵蓋驗收列出的案例。 |
  | 跨框架 | 只有 TanStack Start 有上述證據；Astro 已開始（M2），尚未通過，見下方「Astro 案例」。 |

- **已合併的修正，安全成果與可編輯能力分開記錄。** 安全成果是「不再寫錯、不再弄丟」；可編輯能力是「作者的寫法能在 Design 正確編輯」。前者不能抵銷後者的缺口。
  - 【已完成】綁定：server function → loader → `useLoaderData()` 解構後展開，可以被辨識（#211 測試基線、#212）。
  - 【已完成】畫布即時更新：預覽從伺服器讀內容，存檔後同步並確認才刷新（A6b-2，#216）。
  - 【已完成】選取之後原始碼被改：伺服器拒絕舊選取的寫入；編輯器以欄位為單位保留輸入，並要求重新選取（#217、#225）。
  - 【已完成】完整 Start 預覽的 E2E 已進 CI（#219）。
  - 【已完成】隱藏區塊不能選取：畫布、Sections 列、網址都無法開啟它的內容編輯（#224）。
  - 【已完成】兩個實例完整儲存時不串寫；手寫標記衝突時不寫入（#228）。
  - 【已完成】預覽換 frame 後，重播要等新 frame 確認路由（#252）。
  - 【已完成】作者在預覽裡切頁時，編輯器跟著切到同一頁；屬於其他頁的寫入被拒絕（#270）。
  - 【已完成】欄位選取的更新訊息帶上區塊 id，不會套到別的區塊（#274）。
  - 【已完成】預覽頁面身分：iframe 每次載入的頁面都有自己的身分，編輯器只接受目前這次載入的回報；直接在畫布改字期間，暫緩送往畫布的更新（#278）。這是預覽頁面的身分，不是 CMS 儲存的 Document 版本。
  - #283：
    - 安全成果【已完成】：已驗收的案例（三元運算、巢狀元件內的同名欄位）不再宣稱屬於該區塊，也不寫入。其他寫法未逐一驗收。
    - 能力缺口【已確認缺口】：區塊內同名轉傳（`<Heading title={title} />`）因此也被拒絕，目前無法自動綁定，待來源追蹤補回。
  - #281、#286：
    - 【已完成】Code 模式：收到回應的存檔只確認它自己那一次寫入，不再覆蓋送出之後的輸入、undo 與 redo（#281）；延遲確認的存檔不再覆蓋其後的編輯與歷史紀錄（#286）。
  - #289：
    - 安全成果【已完成】：在 spread 之後被覆蓋的屬性（如字面值、另一區塊欄位 `<Hero {...content("hero")} title={other.title} />`、後續 spread）不再宣稱屬於該展開區塊，防止寫錯欄位；Inspector 顯示由程式碼控制並拒絕寫入。
    - 能力缺口【已確認缺口】：**保留 C4b 提案與安全拒絕的區別**。C4b 提案（覆蓋屬性若來自另一區塊欄位時，自動綁定至真正的來源 `other.title` 並允許在 Design 編輯）尚未實作；#289 僅做到安全拒絕（不寫入 `hero.title`），不能視為已完成 C4b 提案。
  - #291：
    - 安全成果【已完成】：讀取與寫入一律以存著的 Document 為基準，路由分析認不出的已存區塊照常保留，同頁其他區塊的編輯不再將其自 Document 刪除。已經被刪除的內容不會自動恢復。
    - 能力缺口【已確認缺口】：認不出的區塊在 Design 仍不可編輯；若頁面含有未綁定區塊，排序操作會被安全拒絕（不寫入）。此修正為「不再弄丟」的安全成果，非全量支援任意寫法讀取保留的【已完成】。
  - B1 原生屬性來源追蹤與自動綁定（#295）：
    - 能力成果【已完成第一輪】：支援逐欄傳值（`<Hero title={title} desc={desc} />`）、別名（如解構改名 `const { desc: heading } = hero; title={heading}`）、spread 與字面值的先後覆蓋順序（字面值在 spread 前由展開值覆蓋並綁定，字面值在 spread 後覆蓋展開值且不宣稱），以及兩個實例不串寫，經 3 個完整 Start 分片驗收。
    - 能力缺口【已確認缺口】：C4b 提案（以其他區塊欄位覆蓋 spread）、多層傳遞、複雜表達式轉換與其他框架均留在 M4、M6，尚未支援。
  - 【已完成】首頁 stand-in 與逐欄程式預設值寫入（#290）：首頁由程式碼控制時顯示 stand-in，伺服器驗證來源後安全寫入。
  - 【已完成】SDK README 內部文件連結修正（#280）。
  - 【已完成】ROADMAP #224 歷史狀態修正（#282）。
  - 【已完成】CI Start 分片與驗收測試重平衡、防止 D1 SQLITE_BUSY 鎖衝突（#293、#296、#297）。
  - 【已完成】E2E 延遲依賴重新最佳化記錄器（#292）。
  - 【已完成】純前端預覽遇到 server function 時提示作者，並列出檔案位置（#262）；每個 Theme 可記錄自己的預覽模式，作者可在編輯器切換，未記錄時沿用部署預設（#271，見 1.5 D1）。既有 Theme 都未記錄，部署預設仍是純前端模式，不執行 server function；目前的 Starter 版本也還不會替新 Theme 記錄完整 Start。
  - 2026-10-27～10-31 合併（各 PR 分別通過，不等於正式案例通過）：
    - 【已完成】結構編輯的安全：loader 路由的結構鎖改由 B1 逐區塊證明（#312）；綁定拒絕本身就展開 props 的區塊（#309）；重送 Design 結構編輯前重新詢問結構鎖（#315）；新區塊不會拿到 Document 仍保留的 id（#316）；generation 衝突後的「Save my changes」先重新讀一次 Theme，以最新來源判斷結構鎖，讀取失敗就保留草稿、不送出（#335，2B）。
    - 【已完成】Design 元素操作守衛，決定 E（#338）：一般元素的圖層刪除與 sibling reorder，在首次送出時已有 client 與伺服器守衛。依實際影響分類，刪除或移動 section 呼叫點（含包住它的元素）即拒絕；伺服器以單一 D1 batch 快照重算，並以同一 generation 做 CAS。只拒絕帶 design-element 標記的操作，明確的 Code 存檔不受影響。
    - 【已完成】Design 寫入的 origin 保留，決定 A（#339 第一階段、#340 第二階段）：
      - 待處理的 Design 寫入保留它的 origin，經 Save my changes、check-unconfirmed、auth 恢復重送時，仍以原操作送出。
      - 恢復時讀取失敗不送，只有 NOT_FOUND 才算檔案不存在。伺服器明確拒絕時結束「未確認」狀態，草稿保留，不撤回也不自動再送。
      - 其他人寫在待處理 Design 寫入之上的文字一律暫停；只有作者在 Code 自己改寫（或 Keep Mine）才算接手。
      - undo 由伺服器重新驗證：還原後的內容只能動到一般元素，重新出現的 section 呼叫點會被拒絕。redo 以原操作送出。
    - 【已完成】Design 結構能力守衛，決定 B～D（#341）：
      - 所有 section 結構寫入都帶 `design-structure` 標記，包括重排、新增、分離、刪除（含頁面複本）、Bind（含 layout），以及它們的 undo、redo 和重送。
      - 伺服器在單一 D1 快照上判斷：先看儲存版本（同一次寫入不能替自己解鎖），再看寫入後的候選版本，每個變更的原始碼檔都判斷，無法分析就拒絕；判斷完以同一個 generation 做 CAS。
      - 批次成功後作廢過時的歷史紀錄；拒絕時什麼都不前進。
      - 這是能力守衛，伺服器不重算改寫內容。
    - 【已確認限制】檔案有未存修改時，不接受元素刪除與重排（草稿保留、說明原因）；D3（刪除路由自身包住 section 的元素）只在 shell 層重現，瀏覽器 UI 可達性沒有完成驗收。
    - 【已完成】Starter 升級：套用前先審閱升級與商品目錄變更（#318、#319）；不放回作者刪除的 Starter 檔案（#321）；認得 v11～v24 出貨的檔案組（#326）；審閱刻意不動的項目有測試（#325）；升級案例在完整 Start 預覽下跑，並核對各 runtime 實際送出的內容（#332）。
    - 【已完成】舊 bridge 相容：編輯器對三個凍結的歷史 preview bridge 逐一驗證，結束後換回目前的 bridge（#327，client-only）。
    - 【已完成】預覽存取 P1：Live Preview 存取授權的儲存與驗證（#310）。只是 P1：每次請求授權與撤銷尚未完成，不代表撤權已完成。
    - 【已完成】容器傳輸：M1 容器 lifecycle 驗收進 CI（#302）；Start bridge 匯入中斷後重新連線（#305）；容器 job 記錄 Docker 事件與容器端請求（#334，觀測能力，不是修正）；Live Preview 的模組 GET 不再轉送 `If-None-Match`／`If-Modified-Since`、健康檢查 GET 回 200 有本體，緩解已觀察到的觸發條件（#336，與 cloudflare/workerd#7597 特徵一致的強力候選，未證實；HEAD、Theme 自己的空回應、Build Preview 未涵蓋）。
    - 【已完成】E2E 與 CI 可靠性：#303、#304、#306、#307、#311、#313、#314、#317、#322、#323、#324、#328、#331、#333。
  - 2026-11-04～11-09 合併的編輯正確性修正（各 PR 分別通過，不等於正式案例通過）：
    - 【已完成】layout 區塊的寫入以 layout 原始碼證明；舊 shell 從不顯示的內容一律拒絕（#356）。
    - 【已完成】新 route 文件第一次存檔還沒回應時繼續輸入，輸入不會遺失（#386）。
    - 【已完成】尚未存進 Document 的列表，第一次在某一列輸入時保留輸入（#387）。
    - 【已完成】列表新增或刪除項目時保留預設列；內容的 undo／redo 改為「每次執行各自確認」，未確認的寫入不移動 history（#388）。
    - 【已完成】畫布排序：尚未存進 Document 的列表依畫面上的列排序（#389）；已存的列表排序存成對整個列表的一次修改，undo／redo 也走同一套 history 執行（#390）。
    - 【已完成】區塊 Show／Hide 的 undo／redo 走同一套 history 執行（#391）。這是編輯歷史的正確性，不是 M3 的隱藏功能。
    - 【已完成】沒有版本依據的內容寫入一律拒絕，第 1 階段（#392，合併於 `798d363`；main CI #1295，run `42606885669` 通過）：依據在作者操作當下取得，缺少時保留輸入、不送出。這只證明「沒有依據就不寫」，不證明依據就是作者畫面上看到的版本；後者是第 2 階段（每個區塊的 presentation token 與 iframe 套用確認，預覽協定變更，方向已核准）。
    - 【已確認缺口】（唯讀審查，未實際重現）一般內容的未確認寫入，讀回沒看到修改時，會先刪除追蹤再比對內容，可能失去「未確認」保護；要先以獨立 PR 修正，再做列表的「只丟指定列表」。實際的晚到時序要另跑診斷。
    - 【已確認缺口】（唯讀審查）側欄 section 沒有唯一 root 時，Inspector 仍顯示列內欄位輸入，可能取用較舊的 baseline；未找到能繞過伺服器來源檢查、欄位白名單與 CAS 的路徑。在 section 入口的 PR 中移除。
    - 【已確認缺口】client 預覽重新載入後，已隱藏的區塊仍以元件預設值顯示；修正方向已決定（不執行元件的隱藏佔位，只能從 Sections 側欄選取與 Show），屬 M3，未實作；2026-11-26 唯讀審查認為 #377／#456 對支援的形狀很可能已處理，但沒有瀏覽器證據。
  - 【已確認缺口】Design 還沒有「不是 CMS 資料／來源尚未追蹤／來源已知但不能反推」三種狀態。
  - 【已確認缺口】隱藏之後仍顯示元件預設值。隱藏是獨立的里程碑（1.5 M3），不屬於本案例的驗收範圍。
  - M1 正式案例已通過（2026-11-25，見 1.5「里程碑進度」）。以上標為【已確認缺口】的項目仍是缺口，不因 M1 通過而算完成。
- **Astro 案例：已開始（M2 第 1 步），尚未通過。**
  - 【已完成】`@morph/sdk/astro`（#342）：Astro 頁面在 frontmatter 以 1.2 的寫法 `morph.pages.get(...)` 讀內容，和 Start 共用同一份讀取核心。
    - 接線由平台的 middleware 負責（`addMiddleware`，排在作者的 middleware 之前），作者什麼都不用寫。
    - 來源只看平台的 `x-morph-content-origin`；缺少時以 `no_content_source` 失敗，不退回預設內容。
    - 以真實的 `astro build`（封存內容）和 `astro dev`（草稿）驗證。
  - 【已完成】Core 拒絕非 Start Theme 的 Design 寫入（#346）。區塊內容、重排、改名和路由文件一律拒絕。之前純 Astro Theme 會走 legacy 路徑，不經來源證明就接受區塊內容。
  - 【已完成】Core 依記錄的 framework 讀路由（#348）。上傳和複本的路由衝突檢查、catalog、新增／刪除頁面都改用同一張分派表：Astro 讀 `src/pages/`，未知的 framework 一律拒絕。編輯器還不會列出 Astro 的頁面，Astro 頁面怎麼切換還等使用者決定。
  - 【已完成】編輯器在非 Start Theme 上關閉 Start 專用的介面（#349）：
    - Code 模式不再顯示錯誤的「缺少 `src/routes/__root.tsx`」，也不產生路由樹。
    - 區塊面板改為說明不可用，並隱藏新增／刪除頁面、新增／綁定區塊等控制項。
  - 【已完成】編輯器列出 Astro 頁面，預覽內的文件導航會跟著切頁（#353，D3）。從頁面列表開頁保留目前的模式；切頁會清掉前一頁的選取，晚到的回應不會再打開已關閉的選取模式（#368）。兩者都沒有在該 head 上跑 Astro 容器 E2E。
  - 【已完成】L1.5a 點選定位（#344）：在 Astro Theme 上點畫布元素，會在 Code 打開它在 `.astro` 裡的行與欄。只做定位，不是 Design 選取，也不寫入。
    - 位置由預覽容器中的官方 Astro compiler 算出，並帶版本。
    - 版本不符、超出範圍，或標籤對不上時，什麼都不開，並說明原因。
    - 建置不會跑這一步。
    - 尚未以 E2E 點擊真實的 Astro 畫布：Astro 的 E2E 只在本機容器跑，CI 的分片不收它們。
  - 【已完成】Astro 解析／分析／身分前置鏈（D101：#354 → PR-A → PR-B → PR-I），一次一個，各自在 main push CI 通過後才開始下一個。這是 M2 的前置，不等於 M2 完成：
    - `.astro` 解析 Worker（#354）：已合併，未部署。
    - 解析契約 v2（#370，PR-A）：`mode=template`；binding 錯誤分為 binding-missing、binding-failed、invalid-response。E2E 以 `MORPH_E2E_ASTRO_PARSER=1` 選用解析 Worker，預設不變。
    - 每個 `@astrojs/compiler-rs` 版本一個解析 Worker（`morph-astro-parser-0-5-1`、`morph-astro-parser-0-6-0`，Core binding `ASTRO_PARSER_0_5_1`、`ASTRO_PARSER_0_6_0`），依 Theme 的 Astro 工具鏈選用，不再有全站固定的 compiler 版本；沒有對應解析器的工具鏈不提供 Design，不退回其他版本。部署順序：解析 Worker 先於 Core（DEPLOY.md）。
    - B1 分析用的 `.astro` 模板投影（#373，PR-B）。文字掃描是分析完整性守衛，不是第二套 Astro 語法判斷；被擋下的合法寫法是能力限制。
    - Astro Design 選取的實例身分（#375，PR-I）：
      - 完整驗證通過。容器 smoke 與 native／Wasm 比對只在 d12be72、指定樣本上通過，沒有在最終 head 重跑。
      - 限制：CompilerError 的位置不經 source map；沒有對應的 frame 另外分類；同檔巢狀拒絕選取，是能力限制。不開放 Design 寫入。
      - 它的 main push CI 因 20 分鐘的 job 上限被取消（不算通過），由 #378 之後的 main push CI（41573401277）通過結案。
  - PR-D／E1 已合併（#408、#409，見 M2 進度）。#355（Code 與樣式 Inspector 的 Astro 後續）是 M2 的 Draft，不擋 Start M1。
  - 【未完成】欄位編輯（L1.5b；解析 Worker 已合併但未部署，等部署核准）、同一個固定版本上的四項驗收與發布閉環，以及正式環境的 Astro 發布（`MORPH_ASTRO_THEMES` 在正式環境關閉）。
  - 前置準備：草稿 #221 的讀取核心原型與 fixture；L1.5 設計草稿 #191 未合併。
- 契約文件：綁定契約草稿 #210、讀取契約草稿 #187，設計原則已認可，細節未定，未授權整套實作。
- 2026-10-12 之前的探測實驗（#187 草稿附錄）只是有限證據，不是正式支援。
- 渲染模式與部署同樣依各框架官方寫法，見 1.6（2026-11-27 確認）。

### 1.3 所有框架用同一套內容 API；程式碼管呈現、Document 管內容（2026-10-13 確認方向）

**方向。** Morph 以前後端分離 CMS 的方式提供內容：作者照原生 Astro、React、Vue 等框架的寫法撰寫網站，所有框架都用同一套 Morph API 讀內容。Design 是編輯這些內容的工具，不要求作者把網站改成 Morph 指定的寫法。不推翻 1.2 與既有的分工。

**分工。**

- 程式碼：元件實作、排版、樣式、互動，以及路由頁面上有哪些區塊、區塊的排列順序。已依程式碼核對：Design 移動區塊時改寫路由的 JSX（`reorderThemeRouteSections`），執行期以區塊 id 對應值（`resolveStorefrontContent`），不讀 Document 裡的排列順序。
- Document：區塊的值（文字、圖片選擇）與隱藏狀態（已核對）。導覽項目、商品列這類「內容陣列」的項目與順序可能也屬於 Document，尚未逐一核對，不一概而論。
- 視覺編輯器依操作種類修改對應的權威來源；同一件事不在兩邊各存一份。
- Code 模式編輯的是原始碼，不是把原始碼搬進內容 API。

**讀取共用，寫入權限分開。**

- 公開網站：只讀指定 release 的已發布快照，不讀最新草稿。
- 預覽：讀草稿，權限受控且可撤銷（規格草稿 #214）。
- Design 存檔：走授權過的寫入 API，保留版本檢查與 OCC。
- 畫面上的任何標記只是定位線索，不是寫入許可（同 1.2）。

**統一 API 不等於各框架完全不需要接線。** 讀取呼叫（例如 `morph.pages.get("/")`）跨框架一致，讀取核心不依賴 React 或 Astro。預覽憑證、每次請求的上下文、存檔後怎麼刷新畫面，仍可能需要少量框架接線；這些由平台或 integration 處理，不變成作者每個頁面都要配合的寫法。

**轉換過的值。** 例如 `hero.title.toUpperCase()`：只要能確認來源是 `hero.title`，Inspector 可以顯示並編輯原始值，再由網站重新計算；不從轉換後的文字反推。來源不明或涉及多個欄位時不猜，改列出來源欄位，或標示由程式碼控制，不要求作者改寫。

**待驗證，不是已完成，也不是承諾。**

1. **共用讀取核心**（#221，草稿）：原型已證明一份核心能在純 Astro 與純 Start 執行，Astro integration 能自動掛上 middleware，作者不必手寫。並行隔離（2026-10-15，#221 測試原型）：在本機 workerd 執行建置後的純 Astro 與純 Start Worker，兩個並行請求各帶不同的內容來源，各自只讀到自己的資料，沒有來源的請求被拒絕（6/6，含反向檢查）；這只涵蓋建置後的 Worker 在本機 workerd，預覽 dev server、正式 Cloudflare 與正式 SDK 仍未驗證。尚未證明：不改作者設定檔就完成接線。【待決，原則已認可】接線放在 Morph 產生的 wrapper（`.morph/`）。SDK 交付（2026-10-16 更新）：同一份核心，由平台薄入口與可安裝的外部套件共用，見 1.4；取代原先「不發 npm 套件」的建議。具體方案仍需審閱，正式 SDK 實作未授權。平台維護核心不禁止作者自己寫 API 包裝；網站照常執行，只有無法確認來源時 Design 才拒絕寫入。作者在自己的電腦執行網站（localhost）仍是產品目標，具體方案與實作延後；設計須保留用同一套 SDK 讀已發布內容，以及經授權、可撤銷地讀草稿（#214）。原有要求：Astro 與 Start 的 fixture 引用同一份讀取核心、讀同一個 API，不能各寫一份再比對結果。涵蓋讀取成功、隱藏內容、API 拒絕、網路錯誤，以及兩個並行請求使用不同預覽上下文時不串資料；失敗不回預設內容。驗證層級分開記錄：測試用核心通過只證明共用設計可行；真實 Astro／Start 執行通過才證明各自的接線可行；兩者都不等於正式 Cloudflare、預覽撤銷或完整 Design 已驗收。這一輪的核心是標明未接入產品的測試原型；正式 SDK 的交付另行授權。
2. **資料來源標記**（受控實驗，未排定）：在預覽回傳的內容中附上欄位來源，讓畫面上的文字能對回欄位。必須比較有無標記時，作者程式的字串比較、長度、條件分支、網址與序列化結果，不能只看畫面是否正常；如果作者必須到處清除標記，就等於換一種方式限制寫法。圖片、數字等非文字內容不能靠文字標記解決。實驗前不定為正式方案，也不取代現有的原始碼辨識。

**順序。** 依 1.5 的交付里程碑（2026-10-17 起取代原本的順序）：

1. M0 收尾可靠性修正；
2. M1 SDK＋Start 完整交付線，含 B1 常見傳值的自動綁定（2026-10-21 調整）；
3. M2 Astro 最小正式案例；
4. M3 隱藏功能（獨立里程碑，不擋 M1、M2）；
5. M4 擴充原生寫法的支援範圍（B1 之後）；
6. M5 外部網站把 Morph 當成 CMS；
7. M6 其他框架。

資料來源標記的受控實驗放在 M4。

### 1.4 統一 Morph SDK 與跨網域讀取（2026-10-16 確認方向，未授權實作）

**目標。** 一套不依賴框架、可安裝的正式 SDK。網站不論由 Morph 託管或部署在其他網域，都用同一個介面讀已發布的 CMS 內容與公開商品資料；作者只設定 CMS 來源與適用的憑證，不自行組 API 網址，也不為 Start、Astro 各維護一份讀取邏輯。介面示意（命名待契約設計確認）：`createMorph({ baseUrl, … })` → `morph.pages.get("/")`、`morph.products.list({ q, page, limit })`、`morph.products.get(handle)`。

**原則。**

- 延伸 1.3 的共用讀取核心（#221），沿用既有內容與商品服務，不建立第二套資料管線，也不預設另建端點。
- 同一份核心，由平台薄入口（Morph 託管的 Theme）與可安裝的外部套件共用；核心不依賴 React、Start 或 Astro，每次請求的上下文由平台或 integration 接線。
- 統一的是 SDK 用法，不混淆資料權威：頁面讀 Document／publication；商品的價格、庫存與銷售通路仍由商務服務決定。
- 單頁讀取與頁面列表分開，不把任意查詢塞進 `pages.get()`。
- 不自動公開整個資料庫或後台管理 API；後台管理與寫入不在首版公開讀取 SDK 內。
- `createMorph` 只保存不變的設定；每次請求的商店、預覽或草稿上下文不得放進可變的全域狀態。

**既有能力（2026-10-16 依程式碼核對）。**

- 已發布頁面：商家網域上的 `GET /_morph/content?path=`。Core 依網域解析出目前的 release 與 content publication，只讀該 publication（`resolveStorefrontContent`），不讀草稿；不需要 key，以 release id 作版本（ETag），回應不帶 CORS 標頭。Starter 與 Build Preview 都讀這個端點；託管的 Theme 由 Core 以 `x-morph-content-origin` 等標頭告知來源，標頭由 Core 設定，外部不能偽造。
- 公開商品：Store API `GET /api/store/products`，已支援 `q`、`page`、`limit`。以 `x-publishable-api-key` 驗證公開 key，並依 key 連結的銷售通路與 `x-storefront-host` 決定商店範圍；允許跨網域（CORS `*`），公開快取 30 秒並依 key 與 host 區分。
- 公開 key 目前只用於商品等 Store API；頁面讀取以網域決定範圍，不用 key。首版是否、以及如何讓兩者使用一致的來源設定，由契約設計決定，不預設要為頁面加上 key。
- 草稿：預覽讀草稿的授權規格在 #214（草稿，尚未實作撤銷）。

**部署現況。** Morph 尚未完成首次正式部署；部分雲端閘門已用測試資源驗證，但「獨立網域的真實網站」驗收需要一個部署好、外部可達的 Morph，屬於另行授權的部署事項。

**分階段。**

1. 盤點與契約設計：核對既有內容服務、商品 API、Starter 讀取模組與 #221 原型的權限鏈，列出可重用能力與缺口；定義型別、錯誤、分頁、排序、來源設定、查無資料的行為、相對網址（如圖片）的處理與快取規則。只包裝現有能力，不把尚未實作的過濾寫成已支援。詳細契約另提設計審閱，不寫在 ROADMAP。排在共用核心正式接線之前。
2. 正式讀取核心與統一入口：`pages.get`（已發布）、`products.list`、`products.get`，保留既有搜尋與分頁；統一來源設定、錯誤與型別，保留既有版本與授權規則；並行請求不串資料。
3. 套件與外部網站接入：同一份核心交付為可安裝套件；先驗收 Morph 內的 Start Theme 與獨立網域的外部 Start 專案，再接 Astro。驗證伺服器首次載入、瀏覽器切頁、跨網域政策與相對網址。不要求外部網站由 Morph 託管。
4. 查詢擴充（延後）：依真實網站需求補 `pages.list`、商品分類／系列等進階過濾、排序與欄位選取；共用查詢慣例，但各資源保留自己的欄位、運算子與查詢上限。
5. 受控草稿讀取（延後，依賴 #214）：公開讀取只取得授權範圍內的已發布內容與公開商品；草稿使用獨立、可撤銷、有範圍與期限的授權，私密憑證不得進入瀏覽器程式包、網址或日誌，也不進公開快取。

GraphQL 保留為未來可選的讀取入口，不是統一 SDK 的前置條件。

**依賴。** #221 的正式接線（不改作者設定檔）；#214（草稿授權與撤銷）；#187（隱藏區塊在 `pages.get` 中的形狀）；首次正式部署（外部網域驗收）。

**驗收。**

- Morph 內部與外部網站使用同一份讀取核心。
- 已發布內容依適用的 release／publication 讀取；商品依既有商務上下文查詢。
- 不同商店、不同預覽授權的並行請求不串資料。
- 草稿不會被匿名讀取，也不混入公開快取。
- 憑證無效、撤銷、網路失敗與 API 拒絕都明確回報，不靜默退回預設內容。
- 至少一個獨立網域的真實網站完成整體驗收；不能只以 mock 或原型測試宣稱交付。

**未授權。** 實作、部署、npm 發布。本節只記目標、階段、依賴與驗收。

**進度（2026-10-21）。**

- 第 1 階段的契約設計是 #245 草稿。
- 第 2 階段的讀取核心 v0 已合併（#246）：`packages/morph-sdk/`。
- 工作區化與獨立建置檢查已合併（#254）：不包含 npm 發布與部署。
- 託管 Start Theme 已接入（#267）：`@morph/sdk/start` 以產生的副本交付到每個 Start 工作區；每次請求從 Core 設定的標頭讀內容來源，不放在模組層級；Start 建置的版本身分帶上 SDK 的雜湊。未涵蓋：#214 的每次請求預覽授權與撤銷尚未實作；容器 transport、瀏覽器內 `/_serverFn` 切頁、真實 Cloudflare 未在該 PR 驗證；平台注入的 `.morph/` wrapper 尚未納入建置身分（已記錄的缺口）。
- 外部網站尚未接入。

### 1.5 交付原則與里程碑（2026-10-17 規劃）

**原則。**

- **原生寫法的支援範圍。** 作者照框架原本的方式寫，程式照常執行。能證明來源（頁面、區塊實例、已宣告的欄位、來源版本）的地方才可以編輯。證明不了時，標示由程式碼控制，不猜測、不寫回。
- **三種能力分開標示。** 內容綁定、欄位編輯（Inspector 改原始值，與直接在畫布改字，兩者分開）、隱藏能力。一種寫法在三者可以有不同結果。
- **正式案例要在固定版本上驗收。** 必須在同一個固定版本上，從作者程式一路驗收到發布結果，並記錄受測版本的身分：
  - head 與 main 的 SHA；
  - Theme 的 source revision、build 與 release；
  - Starter 版本，以及 `content.ts` 是否被作者改過；
  - SDK 與 preview bridge 的版本；
  - 預覽模式與 transport；
  - 執行環境。

  單一 PR 通過不等於案例通過。各層證據分開記錄：單元／元件、shell、本機鎖定 E2E、CI、真實 Cloudflare。真實 Cloudflare 需要另外授權，目前尚未部署。

- **三條線不能互相代替完成證據。** 框架案例、SDK 接入、隱藏功能各自驗收。

**D1 預覽模式（已決定）。**

- 作者選擇預覽模式。
- 純前端模式遇到 server function 或伺服器讀取時，平台必須偵測並明確提示限制與切換方式，不得靜默顯示近似結果。
- 每種模式各自寫明支援範圍。SDK＋Start 的正式案例在完整 Start 預覽下驗收。
- 先不做自動切換。
- 目前預覽模式是部署層級的環境變數。M1 不新增設定，只負責偵測與提示（2026-10-17 決定）；每個 Theme 各自的模式設定另外提方案。
- **調整（2026-10-18）：** 上一條「M1 不新增設定」已由核准的 #271 調整。每個 Theme 可以記錄自己的預覽模式（純前端或完整 Start），作者在編輯器選擇；未記錄時沿用部署預設；不自動切換。上一條保留作為歷史紀錄，有效規則以本條為準。

**里程碑。**

- **M0 收尾可靠性修正。** restore 重新連線、交付保護機制、隱藏值資料最小化階段 1、SDK 工作區化。不擴大範圍。M1 只需要先合併會影響它的修正。
- **M1 SDK＋Start 完整交付線。**
  - 作者依 1.2 的 Start 寫法、經由 SDK 薄入口讀取內容，在 Design 完成四項驗收，接著發布、重新載入、回滾都要一致，公開端不讀草稿。
  - 範圍包含首頁、非首頁、layout 共用區塊與重複實例。
  - 必須涵蓋：
    - 預覽模式界線；
    - 每次請求由平台決定讀草稿還是已發布來源；並行請求不串用；公開請求不得拿到草稿；草稿授權沿用 #214，撤銷尚未做時要明寫；
    - 瀏覽器導航：在預覽與公開網站兩邊，首次載入、`<Link>` 切頁、上一頁／下一頁、重新整理、直接開網址；
    - Starter 升級與相容性：作者改過的 `content.ts`、舊 Theme、舊 bridge。
    - B1「#295 第一輪 Start 案例已合併」（2026-10-21 納入，見下）。M1 的固定版本整體驗收已於 2026-11-25 通過，見「里程碑進度」。
- **B1 常見傳值的自動綁定（TanStack Start；#295 第一輪 Start 案例已合併，提前自 M4）。**
  - **是交付關卡，不是另一套架構。** 沿用既有的 Document、權限、OCC、來源版本與預覽流程。第一輪只處理下列 Start 案例，不擴大到任意轉換或所有框架，也不要求作者改成指定寫法。
  - **範圍：** 逐欄傳值（`<Hero title={title} desc={desc} />`）、別名、spread 與字面值的覆蓋順序、兩個實例。C4b 提案、多層傳遞、複雜轉換與其他框架留在 M4、M6。
  - **分兩步，原型通過不等於 M1 已支援：**
    1. 隔離原型：證明定位正確、寫回正確、作者程式行為不變，三者分開證明。不接正式寫入流程。
    2. 正式整合與驗收：整合方案先經審閱，接回既有流程；涉及協定變更時另外請示。最後在 M1 的同一個固定版本上驗收。
  - 原型沒有解決的問題留下為能力缺口，不能改成「安全拒絕」就算 B1 通過。
  - **驗收至少包含：**
    - 逐欄傳值、別名、spread 與字面值的覆蓋順序、兩個實例；
    - 不同欄位故意使用相同文字，仍能正確定位；
    - 修改後直接讀回 Document，確認沒有串寫，也沒有刪除其他內容；
    - 在同一版本完成重新載入、發布與回滾驗收；
    - 需要 server loader 的案例實際跑完整 Start，不能用 client-only harness 代替。
- **M2 Astro 最小正式案例。** 只做 1.2 的 Astro frontmatter 寫法，加一個非首頁路由。在同一個固定版本上完成四項驗收與發布閉環。不做通用的 Astro 編輯器。沿用 M1 的同一份核心。
- **M3 隱藏功能。**
  - 三部分各自驗收：資料最小化、真正不渲染、寫入端的能力檢查與 S2 身分。
  - 是否進首版另外決定。
  - 未完成期間：Design 照實說明「已隱藏，但預覽與正式網站仍以元件預設值顯示」；正式案例不包含隱藏。
- **M4 資料流能力擴充（原生寫法支援範圍擴充）。**
  - 完成條件：依 1.2「綁定驗收規範」，以驗收案例集逐案驗收。第一輪已由 B1（#295 第一輪 Start 案例已合併）交付，M4 寫資料流能力擴充：包括多層傳遞、跨元件傳遞、複雜表達式轉換、C4b 提案（跨區塊欄位覆蓋 spread 的自動綁定）與可選的明確綁定出口（#210）；尚未通過的案例列為能力缺口。Astro／其他框架分別對齊 M2（Astro 最小正式案例）／M6（其他框架）。
  - 轉換過的值：Inspector 改原始值，與直接在畫布改字，分開驗收。
  - 可選的明確綁定出口（#210）。
  - 資料來源標記的受控實驗。
- **M5 外部網站把 Morph 當成 CMS。** 網站可以在不同網域、不同平台、任何框架；Morph 只提供 CMS 資料，不要求託管前端。分兩層：
  - **M5a 外部網站讀取既有的已發布內容。**
    - 由外部網站的伺服器呼叫現有 API，不需要瀏覽器 CORS，也不需要 Design。
    - 限制：內容來源仍依賴 Morph 已發布的商家網域、release 與 build。
    - 公開內容不需要 token；不提供草稿。
    - 使用可安裝的 SDK；npm 發布另外授權。
    - 驗收：至少一個部署在獨立網域的真實網站。
  - **M5b 不依賴 Theme 與 build 的獨立內容發布 API（完整 headless CMS）。**
    - 內容發布後，取得內容 API 網址，不必先發布 Theme。
    - 需要另外設計：發布模型、內容歸屬、內容網域（1.4 依賴）。
    - 私人或草稿內容要有範圍、可撤銷、有期限的授權。私密 token 只能放在伺服器端。
    - 若要讓瀏覽器直接讀取，要另外設計 CORS 與可公開的憑證。
    - 驗收：用一個從未發布過 Theme 的商店，以真實的外部網站驗收。
- **M6 其他框架。** 在 `.morph/` wrapper 接線，每個框架完成一個最小正式案例。在 M1、M2 完成後才開始。
- **R 渲染模式交付線（TanStack Start；2026-11-25 規劃，原則已接受，各步實作另行核准）。** 目標：商家可逐頁選擇 SSR、SSG、ISR 或 CSR，正式網站照選定模式運作，發布、重新載入、回滾後公開端一律讀到生效 release 的內容。產品契約與實作關卡見 [`docs/storefront-render-policy.md`](docs/storefront-render-policy.md)「Confirmed product contract」與「Implementation gates」，本條只排交付順序。
  - **【已取代】2026-11-27：下方「現況」與「交付順序」（Morph 端的 `renderPolicy` Document 寫入、產生的預先渲染選取、規劃中的 csr／isr 政策對應，以及 3 個 PR 的 SSG 計畫）已由 1.6 的框架原生方向取代；原文保留為歷史紀錄，歷史 release 仍可讀取。** SSG PR1（頁面資格）與 PR2（Core 送出與 release ETag）已合併；PR3～PR5 重新規劃。舊計畫保留的部分：封存內容檢查、release ETag、缺少產物時失敗、回滾驗收。新的順序見本條「交付順序」之後的「新的交付順序」。
  - **現況（以 `c5fc256` 為準，只記有證據的事）：**

    | 渲染方式 | 現況 |
    |---|---|
    | SSR | 【已驗收（本機）】完整 Start 預覽與本機容器的公開店面跑過首頁、站內切頁、發布讀回與回滾（M1）。Cloudflare 實際環境未驗。 |
    | 選擇性 SSR（路由 `ssr: false`／`'data-only'`） | 【有實測】初次回應與瀏覽器接手後的行為已驗。尚未接到頁面設定與發布。 |
    | SSG | 【部分】原生建置能用封存的 CMS 內容產出指定頁面的 HTML（本機）。Theme 自帶建置設定的建置路徑在正式環境關閉（`MORPH_NATIVE_START_BUILD`，發布驗收通過前不開），所以商家把頁面設成 SSG 後的正式發布仍被擋。 |
    | ISR | 【已完成，staging 已驗】2026-12-23（#673）：作者照 Cloudflare 官方設定開啟，Core 以 release 與內容為鍵（`service/theme-worker-page-cache.ts`）。 |
    | CSR／全站 SPA | 【未驗收】個別路由的 `ssr: false` 有證據；全站 SPA 是另一條發布流程，未驗收。 |

  - **交付順序：**
    1. Starter v32 完成（見 M1 後的順序）。新 Theme 預設完整 Start，逐頁設定建立在這之上；v32 的 Sandbox 發布驗收也證明封存快照的 SSG 建置在真實容器上走得通。**【已合併】#461（2026-11-26，含平台預先渲染連 `127.0.0.1` 的修正與 Lane B 在發布守衛之下的驗收）。** 封存快照的 SSG 建置在真實 Sandbox 上的成功，已隨 #461 的 CI 與合併進入 main；固定網址的發布與公開 HTML 仍未驗收（見下一項）。另有【進行中】#469（開啟中）：平台預先渲染遇到被拒的內容讀取時，讓建置失敗而不是靜默略過。
    2. 固定網址的 SSG 正式發布：以一個非首頁（如 `/about`）跑「發布 A → 修改並發布 B → 回滾 A」，每一步直接核對公開站送出的 HTML。缺頁或讀不到內容時建置失敗，不沿用範例的 `failOnError: false`。**交付方式（2026-11-26 使用者提案，已接受）：** v32 合併後，先做一頁（`/about`）一條流程的 spike，在真實容器上驗證「建置 HTML → Core 選對 release → 發布 A、發布 B、回滾 A」，並短檢查 SSG 改回 SSR 後舊 HTML 不會再被送出；之後才拆成 3 個正式 PR：（1）頁面資格（伺服器端允許清單）與 Core 路由、測試，發布守衛保留；（2）開放 Starter 單頁 SSG，同一個 PR 跑發布／回滾／改回 SSR 驗收，**只有在證明公開網址送出的是生效 release 的 HTML 之後才解除發布守衛**；（3）編輯器模式選擇，與 (2) 的 CI 並行撰寫。spike 尚未開始；SSG PR1（頁面資格核心）進行中，交付計畫在 handoff `2026-11-25/ssg-publish-plan.md`（不在 repo）。在證明 Core 送出的是生效 release 的 HTML 之前，發布守衛（`assertRenderingModeReady`）保留並照舊拒絕 SSG 發布，#461 的 CI 上也實際看到發布以 `PUBLISH_RENDER_POLICY_NOT_READY` 拒絕。交付要記錄兩個數字：第一個可定位結果的時間，以及從開始到可合併的時間。另要加一個短而可獨立執行的測試：真實 Sandbox 映像內的 Start 建置，經真實內容來源讀取指定的內容快照（對應 11-26 遇到的 IPv4 `ECONNREFUSED` 類問題），讓退化可在數分鐘內定位。
    3. 逐頁 CSR：把已實測的選擇性 SSR 接到頁面設定、發布與模式切換。
    4. Cloudflare staging 驗收：SSR 與 SSG 一起驗冷啟動、Sleep→Wake、發布讀回與回滾。需另外核准，token 由使用者發放。
    5. ISR：最後做。背景更新、更新失敗，以及發布或回滾後的快取隔離；背景更新不得把回滾前的頁面放回線上。
    6. 之後再排：動態路由 SSG（如每個商品網址）與全站 SPA 發布。
  - **新的交付順序（2026-11-27，計畫 v2，handoff `2026-11-27/native-render-plan.md`，不在 repo；各步實作另行核准）：**
    0. spike：在真實 Sandbox 加 Cloudflare staging 上驗證：發布 A／B／回滾 A；SSG 改回 SSR 時跨網址別名；隱藏標記不出現在輸出；內容讀取失敗時建置失敗；Worker 版本綁定；開啟中頁面所需的 chunk；streaming 與 selective SSR 經 Core 送出。
    1. 原生建置與部署契約，只做 SSR，一次一個框架：正式環境採用 Theme 自己的設定；以證明取代 Hide 對 `custom-build` 的一律拒絕。
       - 設計已核准（handoff `2026-11-27/native-build-contract-design.md`，含 Codex 審查），分 7 個 PR：
         - 0：staging 實測（與 6 一起，等 Workers Paid）；
         - 1：Wrangler 設定規則（【已合併】#490，`f1a2a6c`）；
         - 2：SSR 准入與 SDK 解析證明（【進行中】）；
         - 3：release／Worker 版本不一致回 503（先以關閉狀態合併，舊 Worker 遷移定好後才啟用；【已合併】#496，`11ce585` 起，正式環境仍關閉）；
         - 4：預覽與發佈一致；
         - 5：原生建置支援 Hide；
         - 6：正式環境開啟，並改寫 `.agents/rules/01` 允許清單文字。
       - Codex 修正：開啟前 Morph 要能控制 log 取樣或花費上限。
    2. 【已合併】Core 預設 `private, no-store`（#487，`d82e197`）。
    3. 原生 SSG，加 `crawlLinks` 選項 B 的驗證；通過認證的產出才解除發布守衛。
    4. release 綁定 Worker 版本。
    5. selective SSR 與 streaming 認證：編輯器 binding、寫入與 Hide 在 `ssr: false`、`'data-only'`、延遲路由上的行為；bridge 等待 30 秒。
    6. ISR：先做 release 範圍的快取，再做需要 Cache Purge 權限的隨選清除。
    7. 編輯器開關。
    8. SPA 稍後。
  - **2026-11-27 的發現：** 在 Code 模式下，官方的 Start 設定目前不會產生 SSG。原因：Theme 自帶設定的建置在正式環境被拒（`NATIVE_START_BUILD_UNAVAILABLE`）、Hide 拒絕 `custom-build`、平台產生的預先渲染使用 `crawlLinks: false`，且 `assertRenderingModeReady` 拒絕 SSG 發布。
  - **開源參考：** TanStack 官方範例（Cloudflare 的 TanStack Start 範例、static prerendering、selective SSR、SPA mode）可原樣固定為驗收素材，MIT 授權，保留授權聲明。ISR 參考 OpenNext Cloudflare 的 R2 增量快取與 Durable Object 更新佇列的設計（MIT），不直接複製：它綁 Next.js 的快取語意，Morph 的快取與更新工作必須綁在商店、網址與 release 上。
  - **時程：** 只估開發工作量，SSR 雲端驗收加固定網址 SSG 約 1～2 週，逐頁四種模式含發布與回滾驗證約 3～5 週，加上動態路由 SSG 與全站 SPA 約 4～7 週。實際日曆時間預期更長：每個 PR 要完整驗證與 CI，容器驗收一次只能跑一組，staging 要另外核准。
  - **畫布中的 Theme cookie（2026-11-25 決定）：** 編輯器的預覽是跨站 iframe，Theme 以 `SameSite=Lax`／`Strict` 設定的 cookie 在畫布中不會保留，省略 SameSite 時依瀏覽器與隱私設定而定（原生相容 spec 以測試記錄；新分頁開啟的預覽與正式網站一致）。保留編輯器與預覽跨站的設計，不改成同站。
    1. 提示加「在新分頁開啟預覽」：排在 Starter v32 與固定網址 SSG 之後。沿用現有的新分頁授權流程；代理看到 Theme 的 `Set-Cookie` 明寫 `Lax` 或 `Strict` 時提示畫布限制，省略 SameSite 時改用「可能無法在畫布中保留」；只傳提示需要的狀態，不把 cookie 值送進編輯器或日誌。驗收：新分頁能設定 cookie、後續請求讀得回，並與公開站的回應對照。
    2. （2026-11-29 修訂：目前是一對一部署，本項只適用於未來的多商家 SaaS，見 1.7「部署型態」。）跨商家預覽的 cookie 隔離是正式開放前的必要條件：現在選定正式預覽網域；若沿用共用父網域，把專用的預覽父網域加入 Public Suffix List 的 PRIVATE 區段（各瀏覽器更新時間不同，要預留時間）。正式開放前以兩個商家的測試預覽驗證：任何一方都無法把 Theme cookie 寫到另一方會收到的範圍，原有的預覽授權仍可用。
    3. 平台在預覽中改寫 Theme 的 `Set-Cookie`（`SameSite=None; Secure; Partitioned`）：只作為有明確需求的 Theme 的選用功能。先在真實 HTTPS 預覽測 Chrome、Firefox、Safari，再單獨確認本機 HTTP，驗證設定、更新與刪除；`Partitioned` 依頂層網站分區，同一個編輯器嵌入兩個 Theme 時，跨商家隔離仍由預覽網域提供。

各項目前的狀態以最上方的進度總表為準。

### 1.6 渲染模式與部署依照各框架官方寫法（2026-11-27 確認）

**方向（使用者 2026-11-27 確認）。** Theme 是標準的 TanStack Start 或 Astro 專案，設定方式照該框架官方的「部署到 Cloudflare」指南：

- Start：`vite.config` 使用 `@cloudflare/vite-plugin` 與 `tanstackStart({ prerender })`，路由的 `ssr` 與 `headers()`，以及 `wrangler.jsonc`。
- Astro：`@astrojs/cloudflare`、`output`、`export const prerender`。

渲染模式（SSR、streaming、selective SSR、SPA、SSG、ISR）就是那份官方設定所寫的。Morph 不發明語法，也不另存一個渲染政策欄位當作來源真相。

**編輯器的開關。** 只為不寫程式的作者服務：它們寫入或修改同一份官方設定，經由既有的安全來源寫入路徑（OCC）寫進 Theme 原始碼。Code 模式與開關顯示的是同一件事。

**保留的平台層（作者看不見）：**

- 內容來自封存的 release 快照，靜態 HTML 與 hydration 資料都不得漏出隱藏區塊；
- 編譯器插入的 Hide 守衛；
- 每個 release 綁定自己的 Worker 版本，回滾或切換模式時不會送出過期的 HTML；
- 快取安全；
- 編輯器預覽 bridge。

**作者設定的處理，三種結果：**

1. 照寫的用；
2. 部署時合併（Morph 只設定 Worker 名稱、`workers_dev: false`、`preview_urls: false`，以及核准的 bindings 與 secrets）；
3. 拒絕，並說明檔案、設定項目與改法：宣告 routes／網域、沒有對應的 binding、binding 名稱衝突、遠端建置 binding、會破壞內容 SDK／Hide／Core 路由的外掛。

**使用者 2026-11-27 的決定：**

- `crawlLinks: true` 照寫的用（選項 B）：平台驗證每一個產出的 HTML 頁面，若個人化路由（購物車、帳號、即時價格或庫存、session）被預先渲染，建置失敗，並指出頁面與改法。
- Core 送給訪客的 Theme 回應一律是 `private, no-store`，並移除 CDN 快取標頭；作者設定的頁面快取在 Theme Worker 前面生效（2026-12-23）。
- SPA 模式暫緩；React Server Components 暫緩。

**目標（使用者 2026-11-27）。** 在預覽、發布與編輯器中完整支援 TanStack Start 的所有渲染模式（SSR、streaming、selective SSR、SPA、SSG、ISR）；SPA 與 RSC 依上面暫緩。

交付順序見 1.5「R 渲染模式交付線」。

**2026-11-27 後續決定。**

- **【已決定】SDK 讀取方式（使用者確認）。** 所有框架都用同一個入口 `import { morph } from "@morph/sdk"`，建置時由平台接到各框架的實作；`@morph/sdk/start`、`@morph/sdk/astro` 保留為相容別名；Start 現有的 `src/morph/content.ts` 保留為舊 Theme 的相容錨點。編輯器只在建置證明該匯入確實解析到 Morph 注入的 SDK 時才信任它。
- **【已決定】工具鏈版本（使用者確認放寬）。** 由「必須完全同一版本」改為平台認證的版本範圍（以成組認證：react＋react-dom、start＋router、vite＋Cloudflare plugin）；套件允許清單保留。超出範圍以 `UNSUPPORTED_THEME_TOOLCHAIN` 在安裝前拒絕。細節（lockfile 是否必要等）仍待設計。
- **【已決定】執行順序（使用者確認）。** 原生建置（R 新順序第 1 步，含 SDK 解析與 Hide 證明）→ 統一 SDK 匯入 → 版本範圍。
- **2026-11-27 唯讀審查找到、作者目前被迫寫框架以外東西的項目（依影響）：**
  1. 正式環境拒絕作者自己的 `vite.config`／`wrangler.jsonc`；
  2. 套件版本必須完全一致；
  3. Astro 預設設定（session、images、cache）被拒，且 Astro 在正式環境關閉；
  4. Start 編輯只認 `src/morph/content.ts`；
  5. Hide 需要 Starter 原樣檔案與固定寫法；
  6. `.fields.ts` 宣告（可接受，類似 headless CMS 的欄位結構）。
  - 另：預覽悄悄改用平台設定、發佈卻拒絕作者設定，兩邊不一致（由原生建置第 4 步修正）。

### 1.7 最終目標與做法（使用者核准，2026-11-26 至 11-29）

**目標。**

- 程式碼是網站的主體。Code 模式不限制作者使用框架原生寫法。
- Design 協助不寫程式的人修改程式與內容，不決定網站可以包含什麼。它能安全定位時，可以修改原始碼中的文字與樣式。
- Astro 與 TanStack Start 的所有渲染模式都要在預覽、發布與編輯器中支援。
- 每個框架使用自己官方的 Cloudflare 設定，Morph 不發明自己的寫法。

**證據規則。** 本機、CI 與 staging 的證據分開寫，不互相代替；沒有證據的寫「未驗證」。

**部署型態。**

- 主線只做一對一：每個客戶一個部署，放在客戶自己的 Cloudflare 帳號。設計、驗收與安全取捨以此為準，不為 SaaS 預先加限制、網域或隔離層。只在 SaaS 才需要的項目標註「SaaS 方向」並移出主線。
- 一個客戶只需要一個網域：後台是子網域，店面是 Custom Domain，預覽用同一網域的第一層（`pv-*`、`bp-*`），由免費的 Universal SSL 涵蓋。不使用 workers.dev，不為預覽另買網域，不需要 Public Suffix List。
- 預覽、店面與後台同屬一個網站，後台靠同網站防線：server function 的 CSRF 檢查（`Sec-Fetch-Site` 必須是 `same-origin`）、`same-origin-write.ts`，以及 `__Host-` 登入 cookie。
- 之後評估：固定單一 `preview.<客戶網域>`，免掉萬用 DNS；需要重新設計預覽路由。

**畫布與渲染模式。**

- Design 只有一套。畫布是 Live Preview：網站自己的開發伺服器，請求時渲染，照實執行各路由的設定；負責「改」。
- Build Preview 是編譯後的正式建置，唯讀；負責「確認發布後的樣子」。
- 某個模式「Design 能編輯」，指能點選、即時更新、隱藏。對 SSG 與 ISR 還要證明畫布上的修改與發布結果一致。

**渲染設定只有一個來源。** 網站原始碼是唯一來源。Design 切換模式時，只修改能安全辨識的官方設定，且只經既有的原始碼寫入路徑（OCC）。發布時依實際建置結果凍結唯讀的 `Render Plan`。

**安全邊界。** 容器是執行網站程式的邊界，建置內的套件檢查只是縱深防禦。容器不持有 Core 的寫入憑證，也不能提交會被信任的證據；Core 儲存時仍檢查元件身分、欄位資格與版本。

**Design 的三層做法。** 原始碼中的字面值寫入 Source；已宣告的 CMS 欄位寫入 Document；畫布上無法判定的元素提供表單編輯，並可跳到程式碼。頁面含 Server Island 時，來源能獨立確認的區塊仍然可以編輯。

**延後的項目。** Astro 預設 slot 經 spread 傳入的 number、boolean、enum 欄位延後（Q4，選項 B）：在 Design 標示「由程式碼控制」並可跳到程式碼，絕不能看起來可編輯。

---

## 2. Architecture Direction

Morph 不採用「所有 storefront presentation 都由固定 section schema 決定」的架構。

正式方向分成三個 authority layer。

### 2.1 Commerce Data

```text
Products
Prices
Inventory
Variants
Orders
Customers
Promotions
Tax
Sales Channels
```

由 Commerce modules 擁有。

Page / Theme 只能 reference，不建立第二份可編輯 commerce truth。

### 2.2 Presentation Source

```text
React / TSX
Tailwind / CSS
Component Composition
Responsive Layout
Motion
GSAP
Canvas
WebGL
Three / R3F
Map Runtime
```

由 Theme Source 擁有。

它是 storefront presentation 的主要 SSOT。

Theme 的 `public/` 靜態檔（logo、背景圖、字型）也屬於這一層：與程式碼同一份 revision、同一次 build、同一個 release，程式碼以固定路徑（`/images/logo.png`）引用，發布後任何訪客都能取得。

### 2.3 Content / Assembly

```text
Copy
Assets
SEO
Product / Collection References
Section Instances
Ordering
Visibility
Locale Content
```

由 versioned Page / Template Document 擁有。

Document 是 data，不是 React implementation。

這裡的 Assets 是 **CMS 媒體庫**（商品圖、文章圖等內容），與 Theme `public/` 是兩件事：

|          | Theme `public/`      | 媒體庫 Assets                            |
| -------- | -------------------- | ---------------------------------------- |
| 屬於     | presentation source  | content                                  |
| 引用方式 | 程式碼寫死路徑       | content field 選取                       |
| 版本     | 隨 revision／release | 不隨 Theme 版本                          |
| 可見性   | 發布後全部公開       | 預設私有，只提供已發布內容實際引用的媒體 |

兩者可以在同一個 Assets 畫面管理，但不得合併成同一份資料，也不以逐檔「公開／私有」開關取代這條邊界：已發布的 `public/` 檔無法靠事後切換收回。媒體檔要給程式碼用，是明確的「複製到 `public/`」並提示會公開。

---

## 3. Authoring Model

Morph 的 Human / AI authoring 最終都收斂到相同底層。

```text
                    ┌─ Visual AST Editor ─┐
                    │                     │
Theme Source ───────┼─ Monaco Code Editor ├─→ Theme Workspace
                    │                     │
                    └─ AI Code Agent ─────┘
                                              ↓
                                     Immutable Source Revision
                                              ↓
                                         Sandbox Build
                                              ↓
                                      Immutable Artifact
```

Content authoring：

```text
Human Content Editor ─┐
                      ├─→ Page / Template Draft
AI Content Assistant ─┘
                               ↓
                       Immutable Content Revision
```

Production：

```text
Theme Build Artifact
        +
Published Content Revisions
        +
Current Commerce DTO
        ↓
Storefront Release
        ↓
Edge Runtime
```

---

## 4. 仍有效的契約與未完成事項

### Authoring Contract（2026-08 確立）

已具備：

- **內容契約以元件原始碼為優先**：元件可在同一檔案以 `export const contentFields`
  宣告可編輯欄位，不需要先登記在 `morph.theme.json`。掃描涵蓋所有 `src/**/*.tsx`，以來源
  路徑為身分；manifest 的 `contentFields` 只保留給尚未遷移的既有元件作相容 fallback，
  不得成為新的唯一宣告來源。
- 未宣告時，欄位由 JSX 自動推導，依據是元件簽章宣告的 prop 而非執行期收到的值——
  否則從未編輯過的元件永遠無法編輯。
- 欄位型別：text／textarea／url／number／boolean／select／array。`array` 支援
  `minRows`／`maxRows`、逐列欄位與新增／刪除；row 可抽成獨立元件並以 `of: "./Card"` 參照。
  array 不可巢狀 array（與 Sanity 相同的取捨）。
- **section 由路由的 `content("slot")` 推導**：路由決定頁面有哪些 section 與順序，
  Document 只存值。同一元件可在同頁出現多次，各自由 slot id 區分。
- 左側樹的排序與新增 section 直接改寫路由 JSX；路由尚未宣告 slot 時沿用既存 Document，
  所以採用 slot 是每個路由各自的選擇。
- 選取、樣式、結構樹與內容編輯都不再需要 `data-morph-*` 標記。instance 樣式需要跨編輯
  穩定的身分，平台會在首次寫入時自動補上，作者不必手寫。

Code Mode 的 generated route tree 契約：

- `src/routes/**` 是作者可編輯的 route source，也是頁面結構與 route path 的 SSOT。
- `src/routeTree.gen.ts` 在 Code Mode 只以唯讀虛擬檔案呈現，供 Monaco 提供與 TanStack
  Router 相同的 path/type 推導；它不屬於 persisted Theme Workspace，不能由使用者或 AI
  直接儲存、修改或刪除。
- 真正的 `routeTree.gen.ts` 只能由固定版本的 Theme build toolchain 在暫存 build workspace
  產生。虛擬模型與正式 build 必須共用 bounded route registry；不合法路由要顯示診斷，
  不得以 `any` 或空 route tree 掩蓋 build 錯誤。

Code Mode 與 TanStack Start 的編譯邊界：

- `.server.*`／`.client.*`、`server-only`／`client-only` marker 與 Start server/client
  specifier 會在 Monaco Problems、Local Vite 與 Cloudflare Sandbox 三條路徑共用同一份
  reachable-graph 檢查；只有 `createServerFn().handler`、`createMiddleware().server`、
  `createIsomorphicFn().server/.client` 等 compiler boundary 可安全跨環境。
- `tsconfig.json`／`jsconfig.json` 的 `baseUrl`、`paths` 會被同一份受限解析器提供給
  Monaco、import protection 與 Vite；不安全或越界 alias 會 fail closed。這對齊 TanStack
  Start 的路徑別名契約，但不執行客戶自訂的 Vite／Router plugin。

Starter bootstrap 與 workspace upgrade 契約：

- 新建或升級 Theme 前先產生檔案差異；只對未被作者修改的已知 starter bytes 套用安全升級。
- 使用者確認後才透過 Theme Workspace、ownership、source generation 與 OCC 寫入；既有
  authored files、customer dependencies 與不安全刪除一律保留並顯示衝突。
- 套用後必須重新跑 route diagnostics、Live Preview 與 immutable build；bootstrap 成功不
  代表已 Publish。

寫入目標的分界：

| 使用者動作                                      | 寫進哪裡       |
| ----------------------------------------------- | -------------- |
| 樣式、Tailwind classes、同層排序                | 元件 TSX       |
| section 排序、新增 section                      | 路由 TSX       |
| Content & Fields 的值、陣列列增刪、section 啟用 | Document（D1） |

---

### 完成的定義

從已退役的舊 Visual Editor 進度表保留下來、仍然有效的規則與目標（不含歷史紀錄）：

- 規則：未完成前不得把 build artifact 說成已上線的 runtime。真實 Cloudflare Theme Worker、custom domain 與遠端 Publish 未閉環前，「已建置」不等於「已上線」。
- 規則：什麼都沒接上時不得回報成功。一個在沒有任何設定時仍然全綠的守衛，會把「未完成」編碼成「已驗證」；因此這類檢查要有第三種狀態（`PENDING`），且 `PENDING` 與 `FAIL` 一樣以非零結束。
- 規則：Publish 是唯一可以更新公開內容的路徑，編輯一律先寫草稿。
- 目標【未完成】：Inspector 對接目前的 capability registry 與所有基本樣式控制（每個可修補的 Tailwind 屬性家族，都要有明確結果：有控制，或刻意沒有控制），並涵蓋選取、重新載入、切換 section 與過期回應的回歸。

### 尚未完成的小項

- 自訂網域的憑證與 DNS 生命週期。
- 平台層級的人工核准流程、稽核與用量限制。
- 清理沒有被引用的 R2 檔案（保護 manifest、revision、release 與保留期）。
- 把 `public/` 的圖片批次關聯為商品圖片，由使用者確認對應。

### 本機程式碼同步後續（2026-10-09 排定，依序）

第 1 階段原型已合併（#177、#182）。以下依使用者排定的順序進行；安全還原排在即時更新之前，避免使用者在還原能力缺席時依賴即時同步。

| 順序 | 項目                                                                                                                                                                                                                                                                                                                                                                                                                                             | 類別   |
| ---: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------ |
|    1 | 安全的 pull／restore 指令：本機誤刪或改壞後，可從 Morph 取回，不必刪掉 `.morph/sync-state.json` 重新 `link`                                                                                                                                                                                                                                                                                                                                      | 正確性 |
|    2 | 專案綁定與防誤連：確認本機資料夾與 Morph 工作區的對應，避免把一個專案的檔案同步進另一個                                                                                                                                                                                                                                                                                                                                                          | 安全   |
|    3 | 編輯器即時顯示本機修改，以及 Code 模式內的衝突標示                                                                                                                                                                                                                                                                                                                                                                                               | 介面   |
|    4 | 內容綁定契約設計文件：讓 Design 接上框架原生的資料流寫法，不要求作者改寫（見 1.2）。內容包括契約（頁面身分、section／列實例身分、欄位路徑、欄位宣告、來源版本，任一不明確即停止寫入）、自動辨識的範圍、可選的明確綁定出口，以及每種框架的驗收案例清單；Astro frontmatter 解構與 Start server function → loader → `useLoaderData()` 是正式驗收條件。2026-10-12 起為草稿 #210（讀取契約草稿 #187），設計原則已認可、細節未定；跨框架讀取方向見 1.3 | 設計   |

### 通用頁面與區塊模板（2026-12-23 規劃，尚未實作）

分工（使用者確認）：Morph 不必支援某一個網站的所有功能。網站特有的功能由網站自己的程式和自己的 Cloudflare 資源完成；Morph 提供任何網站都能用的能力。守拙是第一個驗證這些能力的真實網站，不是 Morph 的功能清單。

常用功能之後以通用模板提供：

- 不會寫程式的客戶新增頁面或區塊，選用模板，再改文字與樣式。模板加入時已經接好 API。
- 會寫程式的人直接修改模板的程式碼，或完全自己寫。

設計建議（動工前先寫一頁設計，經使用者同意）：

1. 模板只放畫面，沿用既有的新增頁面／區塊與 Theme 原始碼寫入流程；欄位檢查、防濫用、儲存與寄信放在 Morph API。模板加入後就是客戶的程式碼，之後無法代為更新，修正必須能只在 API 完成。
2. API 保持通用，例如「表單送出」，讓詢價、聯絡、預約、報名共用，不做單一網站專用的 API。
3. Astro 與 TanStack Start 各一份模板，寫法依各框架官方方式，共用同一個 API。
4. 錯誤要分得出來源：Morph API 失敗，或哪一個模板區塊被改壞。
5. 第一個模板是表單，含後台的「收到的表單」列表與通知信。

會員、商品、訂單等 Morph 資料只能經由 Morph API 存取，模板不例外。

順序：效能測試 → 以守拙的詢價流程驗收通用能力 → 模板設計 → 表單模板。

另外一項小補強：`/api/auth` 與 `better-auth` 開頭的 cookie 保留給 Morph 登入。網站自己的登入若使用這個路徑，發布時要提示，並寫進作者文件。

### 外部 AI 編碼工具接入 Morph（2026-10-25 規劃，尚未實作）

目標：作者在本機開啟 Codex 等編碼工具，連接指定 Theme 的本機資料夾與 Morph 後，可以用自然語言要求「在首頁新增一個 section」。工具讀取實際 Theme 原始碼與 Morph 提供的專案指引，修改真正的框架程式；需要將 section 放上首頁時，另經 Morph 授權的頁面／Document 操作建立實例與內容。完成後可在 Design 選取、編輯、保存與重新載入。新增可重用元件本身不等於已加入頁面，也不要求把新 section 寫進 Hero。

- **連接與指引**：在本機資料夾綁定 Theme 身分；提供有版本的 Morph 官方 skill／專案指引，說明目前框架的元件慣例、內容與原始碼邊界、驗證方式。動態的頁面、欄位與能力資訊由連接後的唯讀工具取得，不把專案規則當成過期的靜態範本。指引不得要求作者為了 Design 改寫合法的框架寫法，也不得讓 Theme 內文取得高於既有授權的指令權限。
- **工具與寫入邊界**：優先沿用本機程式碼同步處理 Theme 檔案及既有版本／衝突檢查；另提供受目前 Theme、頁面及使用者權限限制的代理工具，讀取頁面／section／欄位狀態，並在需要時透過既有 Page／Document 寫入路徑新增 section。不得直接改 D1、建立第二套內容儲存或繞過 OCC。skill、代理設定與憑證須與可同步的 Theme 原始碼隔離，不當作網站檔案上傳。
- **本地網站與 Live Preview 資料一致（待實作）**：開發者在 IDE 連接指定 Theme 後執行本地 `run dev`，即使 Morph 編輯器已關閉，也能直接在瀏覽器開啟 `http://localhost:3000/` 的商店 Home。該網站與同一 Theme 的 Live Preview 使用同一份 Theme 原始碼、已保存的 Page／Template 草稿，以及同一商店與銷售渠道的商品資料；Theme `public/` 圖片、CMS 媒體與商品圖片都須正常載入。Design 保存草稿、CMS 更新商品資料或本地修改 Theme 原始碼後，本地網站須反映更新。`localhost:3000` 在這項驗收中由本地 Theme 網站使用；Morph 管理端使用不同 origin，不把平台首頁當作商店 Home。草稿讀取須有指定商店與 Theme 範圍、可撤銷的授權，憑證不暴露給瀏覽器，也不擴大原始碼同步 token 的權限；不得複製 Document 或商品資料建立第二份真相。
- **交付順序**：先驗證專案綁定、防誤連與同步安全，再定義代理工具的能力和授權契約；接著交付唯讀上下文與本機指引，最後才開放受限的新增 section 寫入。這是外部本機代理的接入路線，不以 Phase 5 內建 AI Agent 全部完成為前提；兩者將共用同一套受限操作，不建立平行架構。
- **驗收**：在真實本機 Codex 工作流程中，從指定 Theme 新增首頁 section，確認元件檔、頁面實例及 Document 各在正確位置；在 client-only 與完整 Start 的適用環境驗證「點畫布 → 找到正確 CMS 欄位 → 修改並保存 → 讀回原始 Document → 重新載入」。同時驗證錯誤 Theme、撤銷權限、版本衝突及來源無法證明時安全拒絕且不遺失內容。Astro、Vue 等框架依各自的真實案例逐步驗收；不因工具能改檔就宣稱所有合法寫法都已能在 Design 自動綁定。發布與部署仍須獨立操作。
- **本地網站驗收**：關閉 Morph 編輯器，直接打開並重新載入 `http://localhost:3000/`；在相同路由與視窗大小下，逐項對照重新開啟的 Live Preview：section 與順序、文字、商品與價格、Theme `public/` 圖片、CMS 媒體和商品圖片均一致，圖片請求實際成功。分別保存 Design 草稿、更新商品及從 IDE 修改原始碼後確認本地畫面更新；錯誤商店／Theme、預覽授權撤銷及資料來源不可用時須明確拒絕，不顯示另一商店或過期草稿。輸入中尚未保存的文字不列入同步承諾；各框架只有完成自身真實瀏覽器驗收才列為支援。

---

# Phase 0 — Architecture Alignment

## Status

✅ 已完成。規則 authority 已收斂到 `AGENTS.md` 與 `.agents/rules/*.md`；本文件只保留產品階段、交付順序與未來缺口。

## Goal

讓 repository 文件、AI coding rules 與實際 Code-backed implementation 完全一致。

## Deliverables

- 對齊 `AGENTS.md` 與 `.agents/rules/*.md` 的規則 authority
- 重寫 `ROADMAP.md`
- 把 Presentation SSOT 明確改為 Theme React Source
- 把 Page Document 明確降回 Content / Assembly responsibility
- 移除「AI 只能 Schema Authoring」的限制
- 移除「Code Mode 最後才做」的舊演進規則
- 定義 Visual Editor = AST/source editor
- 定義 AI Code Agent 與 Sandbox / Release safety boundary
- 定義 target Storefront Release model

## Completion criteria

- 開發者與 AI agent 不會再依文件建立第二套 schema-first storefront framework。
- 新功能有明確 authority：Commerce、Source 或 Content。
- Build / Preview / Publish 名詞在文件與程式中意思一致。

---

# Phase 1 — Authoring Convergence

## User value

使用者可以在 Canvas 或 Code Editor 編輯同一個真正的 React Theme，不會出現「Canvas 一份、程式碼另一份」。

## Core flow

```text
Theme Source
   ↕
Visual AST Editor
   ↕
Monaco
```

## Deliverables

### Theme Workspace

目前狀態：核心 file lifecycle、tree UX、multi-file OCC、source-generation conflict 與 revision history／restore 已完成；dirty／saving／conflict 的回歸持續進行。

- 完成 file create / rename / delete lifecycle
- 完成 file tree UX
- 強化 workspace dirty / saving / conflict state
- 完成 multi-file OCC
- 完成 source generation conflict UX
- revision history / restore UI

### Visual AST Editor

- 選取 preview DOM → resolve `data-morph-node`
- node → source file / AST position
- Inspector read static Tailwind values
- Inspector safe source patch
- source save → preview refresh
- Monaco edit → Inspector reparse
- unsupported dynamic expression 顯示 Code-only state

### Code Mode route authoring

- `src/routes/**` 由作者直接編輯，新增 `about.tsx` 等 route source 後由同一份 bounded route registry
  解析 path、parent 與 diagnostics。
- Explorer 顯示唯讀虛擬 `src/routeTree.gen.ts`，用來提供 TanStack Router 的 path/type 補全；
  它不是 workspace source，也不會被保存或由 AI 直接修改。
- 真正的 route tree 只在固定版本 Theme build toolchain 的暫存 workspace 產生；新增 route
  只有在 route generation、Preview 與 build 成功後才算可執行。

### Starter bootstrap / upgrade

- 新建或升級 Starter Theme 前先產生可審閱的 create／update／delete plan。
- 套用時沿用 ownership、source generation 與 OCC；作者修改過的檔案、客戶依賴與非安全刪除不會
  被靜默覆蓋。
- 套用後重新執行 route diagnostics、Live Preview 與 immutable build；bootstrap 不等同 Publish。

### Morph component metadata

維持 `morph.theme.json` 作為 routing、component mapping 與舊元件相容 metadata；新的 code-authored
內容 capability 以元件同檔案的 `export const contentFields` 為優先來源，manifest `contentFields`
只作為尚未遷移元件的 fallback。

- component id
- source path
- entry
- display name
- visual-editor capability
- optional inspector metadata
- bounded `contentFields` capability parser 與 server-side allowlist，讓 customer code-authored props 可安全接入 versioned Page／Template content draft

Manifest 是 mapping / metadata，不是 styling SSOT。

### Editing capability

先把最重要的 CSS / Tailwind 能力打通：

- typography
- spacing
- sizing
- color
- background
- border / radius
- flex
- grid
- alignment
- responsive tokens

## Completion criteria

至少一個完整 vertical slice：

```text
Canvas 改 Hero heading font size
→ Hero.tsx class 改變
→ Monaco 立即看到
→ Save
→ reload 後保持
→ create source revision
→ build
→ immutable preview 正確
```

反向：

```text
Monaco 改 Hero.tsx
→ Save
→ Visual Editor reparse
→ Inspector 顯示新值
```

---

# Phase 2 — Build & Preview Productionization

## User value

任何 source revision 都能以可重現方式 build，且 preview 真正對應 immutable artifact。

目前 repository 已有大部分技術 foundation，本階段重點是 production hardening。

## Deliverables

### 大型網站的預覽與發布效能（2026-12-22）

**已在守拙 staging 驗證。** Direct Upload 已支援增量上傳與回滾（#645–#648）。#650、#655 改善來源讀取、封存傳輸與模組驗證。只改一行 `.gitignore` 註解仍觸發完整建置，按下發布到完成約 668 → 493 秒。這次部署階段只花 8.6 秒，沒有上傳新素材，但 R2 封存仍寫入 996 檔，耗時 157 秒。冷預覽首次顯示首頁文字從 130 秒增至 167 秒，需另查。以上為單次對照，正式環境尚未驗收。

**下一階段依序處理以下項目。** 沿用既有建置比對、封存與發布流程，維持 Astro 和 TanStack Start 的渲染模式。

**盤點結果。** 守拙前後兩版的 996 個寫入檔中，995 個的路徑、摘要、大小與類型完全相同，只有 `runtime/server/entry.mjs` 不同。「準備版本」79 秒會下載並雜湊每個二進位來源檔，但沒有呼叫者使用這些內容，寫入工作區時又會重新讀取與驗證。

1. **補齊量測。** 建置、依賴與發布各自輸出分段耗時和依賴來源。冷預覽的工作區、依賴與等候連接埠耗時仍需在 staging 重複量測。
2. **擴大封存重用。** `storedBuildId` 引用延伸至所有相同編譯產物，版本快照只以摘要攜帶二進位檔。待 staging 驗證效益。限同店、同 Theme，核對實際摘要、大小、類型與儲存物件。驗證舊版本清理不會刪掉仍被引用的檔案。
3. **減少依賴還原與重編譯。** 依量測改善依賴快取。只有能證明建置輸入完整且一致時才重用，包括原始碼、內容、工具鏈、依賴、設定與環境。外掛可能讀取任意檔案，無法證明時完整建置。
4. **最後評估背景預建置。** 先驗證前三項效益，再評估防抖、取消過期工作、閒置休眠及費用上限。預建置不得自動發布。

**驗收方式。** 分別重測冷啟動、相同版本、單一素材變更、程式碼或依賴變更、回滾。記錄多次端到端耗時、命中來源、R2 寫入、上傳量與容器運行時間。比對完整建置結果與公開路由行為，確認權限撤銷仍生效、失敗不影響線上版本、測試後容器可休眠。

### Build Runner

- Cloudflare Sandbox production configuration
- deterministic toolchain
- approved dependency registry
- dependency version policy
- build timeout
- file / source / output budgets
- structured build logs
- diagnostics mapping 到 Monaco / Inspector
- customer dependency request 的 platform allowlist、精確版本與 queued → building → ready／failed 狀態

### Theme dependency workflow

- `cms.config.ts` 是平台擁有的核准套件目錄與精確版本來源；客戶端不可提交任意 npm 名稱或版本。
- 已登入且具備 CMS 管理權限的請求只能啟用核准目錄中的套件，建立 dependency request 並綁定
  immutable source revision。
- Cloudflare Queue／local runner 執行 `queued → building → succeeded／failed`；只有 build 成功
  後套件才進入 `ready`，失敗不得影響上一個可用 build。
- 目前「平台核准」等同 `cms.config.ts` allowlist 加上 CMS admin server capability；若未來要
  由平台人員逐案審核，必須另建 review role、approval state、audit 與 UI，不得把 `building`
  當成審核完成。

### Artifact

- immutable R2 artifact prefix
- canonical manifest
- hash / metadata
- retention policy
- orphan artifact cleanup policy

### Preview

- stable immutable preview URL
- preview token lifecycle
- iframe isolation
- build diagnostics UI
- failed build UX
- retry behavior
- build history UI

### Build verification

Publish 前能確認：

- source revision
- compiler identity
- build success
- artifact availability
- manifest integrity

## Completion criteria

- Build 永遠只讀 immutable revision。
- 同一 revision + compiler identity 可以 deterministic rebuild / verify。
- Failed build 不影響前一個 preview / production artifact。
- Build Plane 無 production database / auth secrets。
- Preview asset 只能從 manifest allowlist 讀取。

---

# Phase 3 — Storefront Release Model

## User value

Morph 可以安全地把一個已驗證版本切到 production，且瞬間 rollback。

這是下一個最高優先級 backend milestone。

## Target model

```text
StorefrontRelease
├─ id
├─ storefrontId
├─ themeId
├─ themeBuildId
├─ sourceRevisionId
├─ contentPublicationId
├─ createdBy
├─ createdAt
└─ metadata
```

```text
Storefront
└─ activeReleaseId
```

## Rules

### Presentation release

Theme Source 改變：

```text
Source Revision
→ Successful Build
→ New Release
→ Atomic activate
```

### Content-only release

只有 copy / assets / SEO / section ordering 改變：

```text
Existing Successful Theme Build
+
New Published Content Revisions
→ New Release
→ Atomic activate
```

不需要重新 build theme。

## Deliverables

已完成：

- `storefront_releases` / `activeReleaseId` SSOT
- `ContentPublication` immutable template/page revision snapshot foundation
- content-only build reuse
- publication + release atomic activation
- legacy `sourceGeneration` fail-closed
- source/build identity validation
- rollback activation service with history query and OCC
- release activation fail-closed ContentPublication/revision/document validation
- revision retention guard for ContentPublication references
- 0045 → 0049 migration regression coverage, including trustworthy active legacy backfill

已具備（續）：

- release history UI 與回滾切換（編輯器工具列 History）

待完成：

- ~~release history 分頁~~：已完成（`useInfiniteQuery`，25 筆一頁，收到不足一頁即停止）
- audit/history presentation：誰在何時發布、變更了什麼；目前只有 `created_by` 與時間
- compatibility cleanup from current `publishedSourceRevisionId` / `publishedRevisionId`

## Completion criteria

- Production 永遠指向完整 immutable release。
- 不可能出現 source 已 published 但 artifact 不存在。
- Content-only publish 不觸發 Vite build。
- Rollback 只需切回 previous release。
- Concurrent publish 不 silent overwrite。

---

# Phase 4 — Production Edge Storefront Runtime

## User value

真正的顧客可以透過 storefront domain 使用 Morph 發布的網站。

## 部署拓撲（2026-08 確立）

Morph 目前是**單租戶交付**：每個客戶取得一份自己的 Morph 部署，跑在客戶自己的
Cloudflare 帳號。這決定了 production runtime 的形狀：

```text
merchant hostname
      ↓
Morph Core Worker（分流：平台 hostname vs storefront hostname）
      ↓ hostname → active release → immutable build
      ↓
service binding → Theme Worker（同帳號內的一般 Worker）
```

- Theme Worker 是**同一個 Cloudflare 帳號裡的普通 Worker**，用 service binding 呼叫。
- **Workers for Platforms／dispatch namespace 屬於 Phase 8**，不是現在的方案。它是為
  「一個帳號承載大量互不信任的客戶 Worker」而存在的，單租戶交付不需要，也不該為此付費。
- `ThemeRuntime` 介面已保留 dispatch 實作，Phase 8 只需換傳輸層，解析與授權邏輯不變。

### service binding 的取捨

service binding 指向**固定的 script 名稱**，所以「哪個 build 在線上」由部署決定，
指標翻轉做不到。因此：

- `storefronts.active_release_id` 仍是「哪個 release 應該在線上」的唯一 SSOT。
- 啟用必須**先以 CAS 佔位、再部署**；佔位失敗者永遠不得碰部署腳本，兩個並行啟用
  就不可能同時替換同一個 script。
- 部署失敗必須把 `active_release_id` 還原；還原也失敗時必須明確回報 drift，不得靜默。

## Request path

```text
Hostname
   ↓
Storefront Resolver
   ↓
Active Release
   ↓
Theme Build Artifact
   ↓
Published Page / Template Context
   ↓
Commerce DTO
   ↓
Storefront
```

## Deliverables

### Domain / routing

- hostname resolver
- primary domain
- preview domain
- home route
- pages
- products
- collections
- cart / checkout handoff
- 404
- canonical URL
- sitemap
- robots

### Runtime bridge

建立正式 `StorefrontRuntimeContext` contract。

Theme build 不應 bake mutable content 與 commerce values。

Theme runtime 可以透過：

- initial serialized boot context
- same-origin Store API
- Morph runtime adapter

取得：

- page/template content
- public product data
- collection data
- cart context
- navigation
- locale
- currency / sales channel

### Artifact serving

- immutable cache
- proper MIME
- ETag / cache headers
- route fallback
- asset manifest
- versioned URLs

### Isolation

- Control Plane downtime 不影響已發布 storefront。
- Build Plane downtime 不影響 active release。
- draft content 不可透過 public runtime 取得。

## Completion criteria

- custom domain 可以載入 active release。
- `/`, `/products/:handle`, `/collections/:handle`, `/pages/:handle` 正常運作。
- 同一 theme build 可以搭配更新後的 content release。
- product price / inventory 更新不需要 theme rebuild。
- previous release 可以立即 rollback。

---

# Phase 5 — AI Code Agent

本階段的內建代理與上方「外部 AI 編碼工具接入 Morph」共用 Theme、Page／Document 與授權邊界；本機 Codex 接入可先獨立交付。

## User value

使用者可以描述想要的頁面、元件或互動效果，AI 直接修改真正的 React Theme，而不是只能排列固定 sections。

## AI scope

AI 可以：

- inspect source tree
- read selected component
- create component
- modify React / TSX
- modify Tailwind / CSS
- create responsive layout
- create GSAP animation
- create Canvas / WebGL / Three / R3F experience
- update `morph.theme.json`
- add Morph visual-edit metadata
- modify Page / Template content when appropriate

## Architecture

```text
Prompt
   ↓
Context Builder
   ↓
Agent Workspace
   ↓
File Operations / Patch
   ↓
Validation
   ↓
Theme Workspace OCC
   ↓
AI Source Revision
   ↓
Sandbox Build
   ↓
Diagnostics
   ↓
Bounded Repair Loop
   ↓
Preview
   ↓
Human Approval
```

## Context Builder

只提供必要資訊：

- relevant source files
- component manifest
- current selected node
- theme design language
- dependency allowlist
- public commerce DTO schema
- Page / Template context
- asset references
- project rules

不可提供：

- production secrets
- raw session secret
- unrestricted D1
- unrelated PII

## Agent operations

Agent 不應取得 unrestricted filesystem。

提供 scoped tools：

- list theme files
- read file
- create/update/delete allowed file
- apply patch
- query diagnostics
- request source revision
- request build
- inspect build result

## Repair loop

- bounded attempts
- every attempt recorded
- build error fed back with scoped diagnostics
- no infinite loop
- failed repair leaves previous workspace / release recoverable

## Human approval

AI 不可：

- publish
- deploy
- activate release
- migrate production
- expand dependency policy
- expand its own permissions

## Completion criteria

使用者可以輸入：

> 做一個跟著滾輪移動的 IoT Canvas hero，手機版改成靜態圖片。

AI 能：

1. 建立真正 React / Canvas code。
2. 通過 dependency / path / security policy。
3. Build。
4. 顯示 preview。
5. 失敗時有限次 repair。
6. 使用者批准後才建立 / activate release。

---

# Phase 6 — AI Content & Commerce Authoring

## User value

對不需要寫 code 的工作，AI 可以用更快、更安全的資料層直接完成。

## Use cases

- landing page copy
- SEO
- image selection
- product / collection binding
- translation
- navigation
- reorder sections
- campaign page content
- product merchandising

## Decision rule

```text
Content / assembly
→ Page Document

Presentation / behavior
→ Theme Source
```

## Deliverables

- content assistant
- asset suggestion
- localization
- SEO generation
- commerce reference search
- structured content diff
- draft revision
- publish review

## Completion criteria

Content-only AI change 不需要 build Theme，也不會取得 code execution capability。

---

# Phase 7 — Advanced Interactive Runtime

## User value

Morph 可以穩定承載高品質品牌官網與互動式商品體驗。

## Capabilities

- Canvas
- WebGL
- Three.js / R3F
- GSAP
- image sequence
- scroll story
- Mapbox / maps
- 3D product viewer
- immersive landing page
- IoT / data visualization

## Platform work

- dependency capability packs
- asset preload budgets
- GLB / texture / sequence pipeline
- lazy activation
- visibility lifecycle
- render-loop controls
- memory / FPS instrumentation
- mobile strategy
- no-WebGL fallback
- reduced-motion fallback
- error boundaries

Reusable presets 可以存在，但它們是 authoring acceleration，而不是唯一可用 presentation vocabulary。

## Completion criteria

AI 能建立超出預設 component library 的新互動實作，同時 production 仍受到 build sandbox、resource budget 與 release policy 保護。

---

# Phase 8 — Multi-tenant SaaS Platform

## User value

Morph 可以安全地服務多個商家、網站與不同方案。

## Target topology

```text
Morph Control Plane
├─ users / orgs
├─ projects / storefronts
├─ billing / entitlement
├─ AI jobs
├─ builds
├─ releases
├─ domains
└─ observability

Morph Authoring Plane
├─ theme workspace
├─ visual editor
├─ Monaco
└─ AI agent

Morph Build Plane
├─ queue / workflow
├─ sandbox / container
├─ artifact store
└─ immutable previews

Morph Runtime Plane
├─ hostname router
├─ active releases
├─ Store API
├─ commerce runtime
└─ CDN / cache
```

## Deliverables

- explicit tenant identity
- **Workers for Platforms dispatch namespace**：多租戶才需要的傳輸層。`ThemeRuntime`
  已有 `DispatchNamespaceThemeRuntime` 實作與 script 命名（以 buildId 為鍵，讓啟用
  變成指標切換），Phase 8 需補的是部署平面、script GC 與 outbound worker 隔離
- tenant-aware D1 / storage strategy
- per-tenant quotas
- AI cost attribution
- build metering
- release audit
- backups
- retention
- domain lifecycle
- incident tooling
- logs / traces
- enterprise isolation option
- migration between shared / dedicated runtime

## Completion criteria

沒有任何 request 能取得其他 tenant 的：

- commerce data
- theme source
- artifact
- preview
- release
- secret
- domain
- AI job

---

# Phase 9 — Commerce Application Generator

## User value

Morph 不只產生 storefront，也能建立 commerce-adjacent application。

例如：

- B2B quotation portal
- dealer portal
- service booking
- product configurator
- marketplace operations
- subscription management
- wholesale customer portal

## Architecture principle

優先重用既有 commerce source of truth。

對通用業務 entity 可建立 controlled application schema，但它不是 storefront presentation schema。

```text
Commerce Core
     +
Application-owned Extension Data
     +
Generated UI / Workflow
```

Code Agent 可處理超出 controlled runtime schema 的需求，但仍走 Sandbox → Preview → Approval → Release。

## Completion criteria

- commerce records 不被複製成第二套 truth。
- generated server behavior 有 permission boundary。
- migration 可 preview / rollback。
- tenant isolation 完整。
- production schema mutation 必須人工批准。

---

# Deferred by decision

以下不是缺口，是明確決定「先不做」的項目。記在這裡是為了不用再討論第二次。

## 把一致性檢查搬進建置容器

**決定：現階段不做。** 目前的組合已經把風險蓋住：本機的 `pnpm test:parity` 修的是
會跟著出貨的解釋器本身，而部署後的安全網是 Build Preview——發布流程強制要有一次成功
的建置，所以「沒看過真實產物就上線」在設計上發生不了。

問題在於 Build Preview 只給你「實際長什麼樣」，要自己用眼睛比對兩個預覽；而
`pnpm test:parity` 能指出**哪一行不一致**，但只跑在有 repo 與 Node 的機器上，部署到
Cloudflare 之後在瀏覽器裡編輯的人碰不到它。

想做的話路徑是清楚的：同一套比對搬進建置容器（Vite 已經在那裡跑），把差異當成 build
diagnostic 回報——按下 Build Preview 就直接說「第 12 行的寫法在編輯器裡會顯示不同」。

代價是解釋器也要送進容器，也就是容器裡多一份必須與編輯器同版本的程式碼；版本一旦
分岔，這個檢查本身就會開始說謊。真要做，解釋器得先有明確的版本邊界。

值得重新考慮的時機：**客戶或 AI agent 開始在部署後的編輯器裡寫主題程式碼**。在那之前
能引入新分歧的只有寫主題的人，而那個人在本機。

## 主題可用的第三方 runtime 套件（例如 Rive）

**決定：系統收完之前不加。** 每加一個有副作用的套件，就是在半成品上再開一個戰場。

技術路徑已經確認，之後照這個做即可：

- 建置端：加進 `DEFAULT_APPROVED_DEPENDENCIES` 即可，容器內的 Vite 會打包它；
  建置本來就保留二進位產物完整，`.riv` 這類資產不會被破壞。
- Live Preview：走既有的 `builtinComponents` 機制——主題 import 該套件時，解釋器
  直接換成平台提供的真實 React 元件（`@tanstack/react-router` 的 `Outlet` 就是這樣
  處理的）。解釋器不需要理解那個套件在做什麼。
- 前提：主題必須用**元件寫法**（`<Rive src="..." />`），不能用 hook 寫法
  （`useRive()` 需要解釋器能執行 hook 並解構結果，那是另一個層級的工作）。
- 兩個待決定：WASM 自行託管或走外部 CDN；以及編輯器 iframe 裡要不要真的執行
  第三方 WASM（跑＝所見即所得，不跑＝Live Preview 顯示佔位框、真實效果看
  Build Preview）。後者是安全決定，不是技術決定。

# Product Ceiling

完成主要階段後，Morph 可以成為：

> **一個 Cloudflare-native AI commerce platform：以 modular commerce backend 為資料核心，以 React code-backed theme 為 presentation 核心，提供 Visual AST Editor、AI Code Agent、immutable build/release、Edge Runtime 與 commerce-focused application generation。**

Morph 的競爭點不是「限制越少越好」，而是：

- AI 可以真的寫 code
- storefront 自由度高
- commerce data correctness 不犧牲
- production 不直接執行 AI 草稿
- 每個版本可以 build、preview、audit、publish、rollback
- content update 不必因為 code-backed theme 而每次 rebuild

---

# Cross-phase Invariants

所有 Phase 都必須維持：

- Commerce modules 是 commerce SSOT。
- React / TSX / Tailwind Theme Source 是 presentation SSOT。
- Page / Template Document 是 content / assembly SSOT。
- Visual Editor 不建立平行 presentation model。
- AI code 只能先進 authoring workspace。
- Build 只讀 immutable source revision。
- Untrusted code 只在 isolated build environment 執行。
- Failed build 不影響 active production release。
- AI 不可自行 publish / deploy / migrate / elevate permission。
- Content-only publish 不要求重新 build Theme。
- Production 永遠可 rollback 到已知 good release。
- Draft、Revision、Build、Preview、Release、Production 是不同 state。
- 新功能不得繞過 authorization、OCC、validation、audit、bounded work 與 rollback。
