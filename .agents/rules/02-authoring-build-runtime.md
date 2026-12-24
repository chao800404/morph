# Morph Authoring、Build 與 Runtime 規則

## 本檔鐵則

這幾條每一條都對應過真實事故，先讀這裡。

1. **`contentFields` 是可寫欄位 allowlist，不是完整 runtime props schema。**
   Partial edit 不得刪除 Document 中既有的非 editable props —— 曾經改一個字就刪掉整個
   header 的導覽列與購物車連結。（§5.3.2）
2. **未知 `componentRef`、未宣告欄位必須 fail closed。**
   但「拒絕」針對的是**傳入的值**，不是既有的值：已存的內容在寫入當下驗證過了，不重驗、
   更不清空。也不得把認不得的 ref 悄悄解析成別的元件。（§5.3.2）
3. **Inspector 不得為特定欄位名稱寫死控制項而蓋過元件的宣告。**
   欄位之間的關係問 AST，不比對名字。（§5.3.2）
4. **共用區塊（Header／Footer）的內容走 layout slot**，不得寫死在 layout 的 TSX 裡，
   layout 也不得轉送 props 蓋掉 Document 的值。（§6.4）
5. **解釋器遇到不支援的語法必須明確拒絕**，不得回傳 `undefined` 當作答案。（§8.1）
6. **AST patch 只在 transformer 能證明安全時進行**，禁止用 regex 當通用 TSX parser。（§5.4）

---

## 5. Visual Editor = Source Code 的 GUI

Visual Editor 是獨立 authoring surface，正式 route 目前使用：

```text
/store/$storefrontId/themes/$themeId/editor
```

它不是 Dashboard collection page。

### 5.1 Editor shell

Editor 應維持：

```text
Left: structure / template / section navigation
Center: isolated storefront preview
Right: selected element inspector
Code Mode: Monaco / source workspace
```

Editor 不複製 Dashboard sidebar / breadcrumb framework。

Dashboard 的 `Customize theme` 應以新分頁開啟，並使用 `noopener noreferrer`。

### 5.2 Visual editing 的基本資料流

可視化 style 修改應遵循：

```text
Select preview node
      ↓
Resolve data-morph-node / source location
      ↓
Parse source AST
      ↓
Safe source patch
      ↓
Update local workspace
      ↓
Save with OCC
      ↓
Preview refresh
```

Canvas 不得只更新 React local state 或 Page Document 來假裝 source 已改。

### 5.3 `data-morph-*` metadata

Theme component 可以使用：

- `data-morph-section`
- `data-morph-node`
- `data-morph-element`

其中 `data-morph-node` 應在同一 source file 內保持唯一，作為 Visual Editor 定位穩定節點的主要方式。

AI 產生的新 component 若希望完整支援 Visual Editor，應盡可能輸出穩定的 Morph metadata。

沒有 Morph metadata 的合法 React component仍可以 build / runtime 執行，只是 visual editability 降低；不得因此阻止 Code Mode 的自由度。

### 5.3.1 Code-authored component round-trip

React / TSX / CSS / Tailwind Theme Source 是 Code Mode、Live Preview、Visual Editor 與正式 build 共用的 presentation SSOT。

- 使用者可以在既有 Theme Workspace 中新增合法 component、JSX structure 與 interaction；只要通過 path、dependency、compiler 與 sandbox policy，就必須由既有 source → preview → revision → build pipeline 處理，不得要求先建立另一份 presentation schema。
- Live Preview 必須反映實際 Theme Source 或由它直接推導的 compiled output。Compatibility／專用 renderer 不得靜默遺失 source 中帶有 `data-morph-*` 的 element、nesting、`className` 或 metadata；暫時仍需 renderer adapter 時，必須透過共用 source mapping 與 contract test 證明 round-trip，不得逐元件硬編碼第二份 UI。
- Design Mode 可透過解釋器產生的唯一 source position 定位未標記 JSX node，不要求手寫 `data-*`。作者也可提供靜態、同檔唯一的 `data-morph-node` 作為穩定識別；`data-morph-element` 只描述語意，不可取代 node identity。重複 instance 仍須符合下方的 identity 規則。
- 無法由 AST 證明可安全改寫的 dynamic expression、computed structure 或 runtime-only node 可以正常 build / preview，但 Inspector 必須明確顯示 code-only／unsupported，或回報 bounded diagnostic；不得猜測後覆寫 source。
- Repeater 的 Design identity 必須同時包含 source node identity、持久 item／instance identity 與完整 field path；不得用 array index 或單一 `data-morph-node` 假裝能唯一識別所有 runtime instance。
- Code Save 只能更新 mutable draft workspace 與 Live Preview；Immutable Build Preview 必須來自 frozen source revision，Production 只能由明確授權的 Publish／release activation 更新。

### 5.3.2 Theme content field capability

Customer Theme 若要讓 code-authored component props 可由 Design Mode 編輯，必須提供 bounded
`contentFields` capability。新的元件應在自己的 source file，或旁邊同名的 `<Name>.fields.ts`，
宣告 `export const contentFields`；`morph.theme.json` 內的 `contentFields` 只作為尚未遷移元件的
compatibility fallback，不得成為新的唯一宣告來源。

- 兩處宣告的合併規則只有一份：`readComponentContentFields`
  （`src/lib/storefront/ast/theme-content-fields-declaration.ts`）。Capability resolver（編輯器與
  server 兩條路徑）、預覽的欄位標記與 Code 模式診斷都經由它，不得各自讀其中一個檔案。
- `.fields.ts` 只被解析，不被 import 或執行。Live Preview 同步時，元件與它的 `.fields.ts` 一起送出，
  否則預覽只依其中一份標記欄位。

**框架與檔案語言的邊界（`docs/multi-runtime-theme-plan.md`）。** 預覽工作區、建置工作區、預覽的框架路徑、
產物完整性檢查與產物描述，一律經 `src/lib/storefront/theme-framework/` 的 adapter 取得，不得在傳輸
或建置程式中另寫一份。對原始碼檔的處理（身分標記、`contentFields` 提升、標記移除）經
`src/lib/storefront/source-language/`。權限、OCC、內容文件、發布、回滾與預覽寫入 fence 留在共用核心，
不得放進 adapter。

- `contentFields` 只描述 content authoring capability：欄位 key、控制型別、label、長度／數值限制與有限選項；不得包含 callback、任意 validator、JS expression、HTML renderer 或 presentation implementation。
- Theme component 的程式碼 default prop 仍是 source fallback。儲存 Theme source 不得自動把 default 寫入 D1；只有使用者首次確認 Design content 修改時，才透過既有 versioned Page／Template Document draft 與 OCC/CAS 建立 override。
- Client 解析只負責呈現 Inspector。Server mutation 必須從該 storefront／theme 的已保存 Theme Workspace 或對應 immutable source revision 重新讀取，使用與 client 相同的 resolver 驗證 source-colocated capability；若沒有 source declaration 才可使用 manifest fallback，不得相信 client 傳入的 field definition。
- `contentFields` 是可寫欄位 allowlist，不是完整 runtime props schema。Content mutation 只能新增或修改已宣告欄位，但不得因 partial edit 刪除 Document 中既有的非 editable reference／assembly props。
- 未知 `componentRef`、未宣告欄位、錯誤型別、超過限制或不安全 URL 必須 fail closed；presentation class、任意 object 或 executable value 不得藉由 content mutation 寫入 Document。
- Capability 變更與 content mutation 的競態必須由 server-side source generation guard 處理；不可只靠 Inspector 當下看到的 manifest。
- 支援的 bounded control type 以 workspace 的 `src/morph/content-fields.ts`（`ThemeContentFields`
  型別）為準，不在本文件重列。**這裡曾經抄過一份清單，然後就過期了** —— 規則寫著只支援六種
  control type，實際上早已多出 `link`、`image`、`video` 與 `array`。可被型別檢查的事實不用
  markdown 維護；規則只負責說明邊界，清單交給型別。
- 需要 asset／commerce reference picker 時應擴充正式 reference field contract，不得先用任意
  字串假裝完成關聯能力。
- 連結欄位一律宣告為 `type: "link"`；Starter 建議用共用的 `ThemeLink` 渲染，純 `<a href target rel>`
  與 router `<Link>`（由該連結欄位綁定）編輯器也認得（見 `theme-link-binding.ts`）。連結有 href、target 與 rel
  三個一起被編輯的部分，拆成 `actionHref` 這類平坦字串鍵，會讓重複列無法各自帶一個完整連結，
  也逼每個元件自己決定該用 `<a>` 還是 router `<Link>`。該判斷屬於值而不是 markup，只寫一次。
- Inspector 不得為特定欄位名稱寫死控制項而蓋過元件的宣告。硬編碼的 `actionHref` 卡片曾經攔截
  宣告的 `action`，讓作者在一個沒有任何程式碼會讀的 prop 上打字。欄位之間的關係要問 AST
  （哪些欄位畫在同一個 JSX 元素上），不是比對欄位名字。

### 5.4 AST 安全邊界

Visual Editor 只能在 transformer 能證明安全時自動 patch source。

例如：

- 靜態字串 `className="..."` 可以修改。
- 可定位的 literal/default prop 可以修改。
- `className={complexExpression(...)}` 不應被 regex 粗暴覆寫。
- 無法安全修改時，Inspector 應顯示 unsupported / code-only，或導向 Code Workspace。

禁止用 regex 當作通用 TSX parser。

`map()`／repeater 產生的 runtime instance 必須區分「共用 component
presentation」與「單一 content instance presentation」：

- `data-morph-node` 只定位 source JSX node；同一 source node 經 `map()` render
  多次時，不得只靠它識別 runtime instance。
- 陣列 item 必須有持久且唯一的 `id`。完整
  `data-storefront-field-path`（例如 `items.2.title`）仍負責 content binding、選取與
  Preview selection rebind；單一 instance presentation 則必須以 item id 綁定，不能以
  會因排序改變的 array index 當 style identity。
- 舊資料缺少 item id 時，只能在使用者確認第一筆 instance style 修改時補上一個 id，
  並透過既有 versioned Document draft / CAS 流程保存；拖曳 preview、pointer move 或
  React 暫存 state 不得反覆產生 id。
- 沒有數字 index 的 style 修改仍 patch 共用 TSX `className`。帶數字 index 的單一
  instance override 必須留在同一 component source，以靜態
  `morphInstanceClasses: Record<string, string>` object 保存完整 Tailwind utility
  字串，key 使用 `<item-id>:<data-morph-node>`。
- repeater JSX 只可用受支援的簡短查找，例如
  `cn("shared classes", morphInstanceClasses[\`\${item.id}:principle-title\`])`。
  object value 必須是 source scanner 可直接看到的完整靜態字串；動態 key 只負責選擇
  已宣告的靜態 value，不得在 runtime 組合 Tailwind utility。
- Visual Editor 產生的 instance override 不得寫入 `src/styles/global.css`，不得建立
  `<Component>.morph.css`，也不得把巨大 arbitrary selector 重複塞入每個 JSX
  `className`。global stylesheet 只保留真正的 global import、token 與 reset。
- 例外：網站沒有 Tailwind 時（`tailwindStylesReach` 為 false），utility class 沒有作用，
  style 修改改寫成網站自己樣式檔的規則，選擇器是只有該 element 使用的 class
  （`sheet-element-style.ts`）；仍不寫 inline `style`、不加 `!important`、不建立新的樣式檔。
- 只有在 AST 能證明目標位於可識別的 `.map()` callback，且 `className` 是靜態
  字串、缺省 attribute，或只含靜態字串與受支援 instance lookup 的 `cn(...)` 時，
  才能自動寫入。其他動態 expression 必須保留 component logic 並導向 Code Mode。
- 舊的 global / adjacent CSS marker 與舊 arbitrary-variant selector 只可作為遷移輸入；
  對該 target 再次修改時，應移入 component-local map 並移除舊規則、import 或舊
  `cn()` argument。
- Instance override 是 Theme Source presentation；item `id` 只是 content identity。
  utility 不得存入 Page / Template Document props，也不得只留在 React state 或 iframe
  inline style。
- Reorder 必須搬動完整 item（包含 `id`），不得依新 index 重寫 style map key。因此
  排序後樣式會跟著 item 移動，而不是留在舊位置。
- 如果 Theme 沒有可安全寫入的 TSX、field path 不完整、item identity 無法持久化，或
  scope 無法證明唯一，Inspector 必須導向 Code Mode，不得退化成修改全部 item。

Live Preview 的 DOM 排序必須依修改來源分流：

- Section 順序沿用 versioned page/template document 的既有 reorder/CAS 流程。
- 一般 source DOM 只允許交換同一 source file、同一直接 JSX parent 下，且 `data-morph-node` 可證明唯一的靜態 sibling。
- `map()` 產生的重複節點、跨 parent、跨檔案、動態 identity 或無法唯一定位的節點不得直接搬移 DOM 後寫回 source；這類排序必須修改對應資料陣列或導向 Code Mode。
- Repeater item 只有在拖曳節點與落點都提供「陣列 item 根路徑」（例如 `items.0`、`items.2`）、兩者屬於同一 Section 與同一陣列、index 均有效時，才能在 drop 後交換 versioned Section props 中的兩筆資料；`items.0.title` 這類子欄位不得被當作可排序 item root。
- 陣列 item drop 必須只送出一筆 typed reorder intent，Editor 以目前 Section props 合併尚未提交的 pending props 後做 immutable swap，透過既有 template draft generation CAS 寫入；不得修改共用 JSX source、不得直接發布，也不得讓 Preview DOM 成為資料真相。
- 可排序節點只能從 selection overlay 標籤內的明確 drag handle 啟動拖放；被選取 DOM 的內容區仍只負責選取與編輯，不得把整張 component surface 設為 draggable，以避免誤觸排序。
- 拖曳開始後必須顯示可辨識的被拖元件 preview，並一次標示所有通過相同 parent、Section、source 與 array scope 驗證的合法交換目標；目前指向的落點要有更強的獨立狀態，不合法節點不得顯示成可交換。
- 拖動期間只允許本地 Live Preview 與落點提示；pointer/drop 完成時最多提交一次 draft source 更新，失敗必須以 workspace source 回復 Preview。
- 重新編譯或 DOM 替換後必須依穩定 identity 維持原選取節點，不得因 drop 後的 click 事件改選目標節點。

### 5.5 Visual → Code / Code → Visual 必須雙向收斂

目標行為：

```text
Canvas 修改
→ source 改變
→ Monaco 看到相同 source

Monaco 修改
→ source save
→ parser 重新解析
→ Canvas / Inspector 反映可解析的新結果
```

不得建立 Editor 專屬的第二份 component state 作為長期 persisted source。

### 5.6 Preview selection 與 Inspector 效能

Preview node selection 是高頻、延遲敏感的 editor interaction，必須保持在
client-side editor selection state；只有可分享、可還原的語意狀態（例如實際切換
section / template）才同步到 route search params。

- 點選同一 section 內的不同 node 不得重複觸發相同的 route navigation。
- 進入 Styles tab 時應啟用 canvas Select Mode；若此模式是由 tab 自動啟用，離開
  Styles 時才恢復進入前狀態。使用者在 Styles 期間手動切換 toolbar mode 後，必須
  尊重該選擇，不得由 effect 強制重新啟用或覆寫。
- Canvas selection outline / overlay 必須先提供即時回饋，不得等待 AST parse、
  Inspector module render、source save 或 route commit。
- Inspector 不得因 node 或 section selection 改變而透過 React `key` 整棵
  unmount / remount；應保留穩定 instance，讓 module 依自身輸入局部更新。
- 收合或不適用的 Inspector module 不得建立完整 field control tree；內容應在
  展開且 capability 適用時才 render。

### 5.6.1 Visual tree identity 與正規化 DOM 結構

Visual Editor 左側樹必須是一棵正規化樹：同一個實際 Live Preview root 只出現一次，
不得把 Document section row 再包一個相同 DOM root 當成第二個純視覺節點。Section、page、
layout、shared Header/Footer 的 CMS metadata 可以附著在該節點，但不得為了顯示而另造
一層會與預覽 DOM 重複的假 row。

- 預覽回報的 section root 直接作為該 section tree node；其 DOM descendants 掛在 root node
  之下，不得把 root node 同時渲染成 section row 的 child。元件回傳多個 top-level roots 時，
  必須保留每一個 root，不得為了扁平化而遺失內容。
- 元素顯示名稱的優先序固定為：作者在 HTML tag 上設定的非空 `id`，否則使用實際 tag name。
  `data-morph-*`、`data-storefront-*` 與平台產生的 stable identity 只能作選取、樣式與內容
  binding，不得拿來冒充作者名稱，也不得為了命名自動寫回 `id`。
- Section root 若是平台透明 wrapper，CMS 操作仍附著於該 section row；wrapper 沒有 HTML
  `id` 時，顯示其實際 component root 的 `id` 或 tag，而不是把透明 wrapper 顯示成額外的
  `Div`／`Section` 子層。
- 點擊任何 tree row 都是明確的 Live Preview selection request：必須進入 selection mode，並以
  該 row 代表的實際 DOM root target 同步 canvas、tree 與 Inspector。不得只更新 route／section
  search state，也不得讓透明 Document wrapper 取代 component root 成為高亮目標。
- 顯示 label 與 selection/storage identity 必須分離。選取、還原、樣式寫入與內容寫入仍使用
  `sectionId`、`fieldPath`、`sourceLocation`、`nodeId` 或 item identity；HTML `id` 可變且可能
  重複，不得成為唯一 persistence key。
- Page route 與 shared Header/Footer 仍保留為語意根節點；shared scope 顯示 `All pages`，
  owner、reorder、hide、delete 等能力必須來自 CMS metadata，不得靠 DOM hierarchy 猜測。

Source AST 是由 Theme Source 推導的資料，不是 selection state：

- AST parse 結果必須以穩定的 source identity（至少包含 file path 與 content / source
  revision）快取。
- 同一份 source 內切換 node 必須重用 parse 結果；只有 source identity 改變才失效。
- 不得為了避免 React render 而建立另一份可漂移的 AST/source truth；cache 只能是
  可丟棄、可由目前 source 重建的 derived data。

Preview DOM measurement 必須避免 layout thrashing：

- 在同一 interaction frame 內先批次讀取 rect / computed style，再批次更新 overlay DOM。
- 不得在迴圈或同一熱路徑中交錯 layout-affecting write 與 layout read。
- computed-style snapshot 只收集目前 selection / Inspector capability 所需資料；不得把
  source mutation、save 或 preview rebuild 塞進 selection click 的同步熱路徑。
- wheel、pointermove 等每秒可觸發多次的 Canvas gesture 必須先合併到每個 animation frame；
  拖動、捲動與縮放中的暫時 x / y / scale 必須以 ref 保存並透過同一組 Canvas CSS variables
  直接更新 DOM，不得在任何 gesture 的逐幀路徑呼叫 React state setter 或重 render Editor shell。
- React state 只在 gesture 結束或短暫 idle 後同步一次最後 transform；cursor、active gesture 等
  純命令式視覺狀態優先使用 DOM attribute / ref，普通垂直捲動不得每次都讀取
  iframe / viewport 的 bounding rect，只有依游標定位的 zoom 才能在該 frame 量測必要 geometry。
- selection overlay 的 scroll / resize 重新定位必須用 animation frame 合併，避免同一 frame 重複
  `getBoundingClientRect()` 與 overlay style write。

新增或調整 selection / Inspector 熱路徑時，必須用 React Profiler 或 browser
Performance trace 比較修改前後，並至少覆蓋：同 section node 切換、跨 section 切換、
source revision 變更後 cache 失效，以及快速連續 selection 的最新值正確性。

Code Mode 的 Monaco 輸入同樣是高頻熱路徑：

- Monaco 必須將同一 Theme 的全部來源檔註冊到同一個隔離的 file URI tree，
  不得只建立目前開啟分頁的 model；否則 TypeScript worker 無法解析合法的相對 import。
- Browser 內無法直接讀取伺服器 node_modules。Theme 允許清單內的 package 必須由平台提供
  精確且受管理的 declaration；不得以關閉 semantic diagnostics 或 wildcard module declaration
  隱藏真正錯誤，正式 build 仍是最終驗證來源。
- 切換 Theme 或卸載 Code Workspace 時，只能清理該 Theme URI scope 的 Monaco models，
  並保留目前 Theme 各檔案尚未儲存的 draft 語意。
- 打字期間由 Monaco model 保存尚未確認的文字，不得把每個 keystroke 的完整檔案內容
  寫入會讓 Editor shell、檔案樹、Preview 或 Inspector 訂閱的 React state / store slice。
- dirty 狀態只在 clean → dirty 等語意狀態改變時通知 React；不得因內容每個字元不同而
  重 render 整個 Code Workspace。
- 切換檔案時必須保留各 Monaco model 的未儲存內容；關閉並 discard 時則還原該檔案的
  server/source baseline。
- Ctrl+S 或明確 Save 才把完整 model content 送入 Theme Source workspace、OCC save 與
  Live Preview/source-derived UI 收斂流程。隱藏中的 Design Inspector 不得在打字期間重 parse AST。
- Code Mode 輸入效能回歸至少要覆蓋：連續輸入不逐字通知外層、dirty 只通知一次、切檔保留
  draft、Save 使用最新 model content，以及 discard 不保留舊 draft。

---

## 6. Page / Template Content Authoring

Content 修改與 source 修改是兩種不同 mutation。

### 6.0 TanStack Start route authoring

Code Mode 、AI Authoring 與 Theme import 可以在 Customer Theme 的 `src/routes/` 新增、修改或移除 TanStack Start route source，但必須共用既有 Theme Workspace 與 publish boundary：

```text
Theme route source save
        → workspace OCC
        → bounded route scan / diagnostics
        → isolated incremental Live Preview build
        → freeze immutable source revision
        → full Theme build
        → explicit authorized release activation
```

- 新增 `src/routes/about.tsx` 後，`/about` 只能在該 Theme 的 route generation / Preview build 成功後顯示；不可用只修改 Editor React state 的假 route 冒充完成。
- Code Save 不得重啟或接管使用者的 Morph dev server。Live Preview 必須使用 Theme-scoped incremental compiler / sandbox lifecycle，並且只有該 Theme source generation 變更時失效。
- Route discovery 必須遵守 TanStack file-route convention，並對 duplicate path、invalid route path、缺少 root route、越界 import 與不允許 server capability fail closed。
- Visual Editor 必須可從 Page Registry 開啟 code-authored route；route 內具有穩定 `data-morph-*` 與可安全 AST 定位的 node 可進行 Design round-trip，其他 node 必須標示 code-only / unsupported。
- Design Canvas 必須執行所選 pathname 對應的 `src/routes/**` component tree，且 route source 必須以一般相對 import 明確組合 `src/components/**`。Route component tree 是頁面結構與組件順序的 SSOT；不得以 `StorefrontPage`、隱藏 outlet 或 route 外的通用 section renderer 產生另一棵頁面。
- Versioned D1 Page／Template Document 只能把內容 props、enabled state 與 instance metadata 配對至 route 中實際存在的 component instance，不得自行新增、刪除、重新排序 route component。Design 的安全 renderer、Preview 與正式 runtime 必須遵守同一個 route-first pairing contract。
- AI 新增 route 必須走與人類 Code Mode 相同的 workspace mutation、OCC、diagnostics、Preview、revision、build 與 Publish 流程；不得直接修改 generated route tree 或 active release。
- 由 Visual Editor 建立的一般內容頁應建立 versioned D1 Page Document，並由已存在的 dynamic route 解析；不得為了新增文案頁而無條件產生 route source 或要求 Theme rebuild。

### 6.0.1 Code Mode generated route tree

- `src/routes/**` 是作者可編輯的 route source，也是 route path、parent 與頁面結構的 SSOT。
- Code Mode 可以在 Explorer 顯示唯讀虛擬 `src/routeTree.gen.ts`，讓 Monaco 取得 TanStack
  Router 的 literal path/type 補全；這個 model 是 editor projection，不是 persisted Theme
  Workspace，使用者與 AI 不得直接儲存、修改或刪除它。
- 虛擬 route tree 與正式 build 必須共用同一份 bounded route registry。正式的
  `routeTree.gen.ts` 只能由固定版本的 Theme build toolchain 在暫存 build workspace 產生，
  不得手動編輯或寫回 Morph Core 的 generated route tree。
- editor projection 可以使用受管理的 declaration 與明確標註的 type-only fallback 來提供
  補全，但不得以 `any`、空 route tree 或關閉 semantic diagnostics 掩蓋真正的 route/build
  錯誤；Build Preview 才是正式 route tree 的最終驗證。
- 新增 route 後，只有在 route scan、diagnostics、Preview 與 immutable build 均成功時，才可
  視為可執行 route；只更新 editor React state 不算完成。

### 6.1 Content-only mutation

例如：

- Hero heading
- description
- image
- CTA
- SEO
- product / collection reference
- section ordering

應更新 versioned Page / Template Document。

Content-only change **不需要重新 build Theme**。

### 6.2 Presentation mutation

例如：

- font size class
- grid layout
- responsive breakpoint
- new component
- animation
- custom Canvas/WebGL logic

應更新 Theme Source，並在 production release 前建立新的 successful build。

### 6.3 Runtime composition

Production storefront 必須能組合：

```text
Theme Build Artifact
        +
Published Page / Template Document
        +
Current Commerce DTO
        ↓
Rendered Storefront
```

不得把所有 page content bake 進 theme build，否則改一句文案都會要求重新 build。

### 6.4 Layout slot：每頁共用的內容

Header、Footer 這類每頁共用的區塊，其**內容**與一般 section 走完全相同的一條路，差別只在
存在哪一份 Document：

- 頁面自己的 section 存在該頁的 template document（`index`、`product` …）。
- 每頁共用的區塊存在 `layout` template document，由 layout 以 `content("<slot-id>")` 宣告 slot。

`componentRef` 使用與其他 section 相同的命名規則（section type + `.default`，例如
`header.default`），不另立 `layout.*` 這種平行命名。

**不得把共用區塊的內容寫死在 layout 的 TSX 裡。** 這樣做的內容從未進入 Document，Inspector
因此永遠讀不到欄位，作者只能改程式碼；而 layout 若同時又轉送 props 給元件，還會蓋掉 Document
的值 —— 資料存進去了，畫面卻永遠是預設值，兩邊都看不出哪裡錯。

---

## 7. Theme Build Plane

Build 是 engineering pipeline，不是普通 CMS content save。

### 7.1 Build identity

Theme Build 必須永久綁定：

- `storefrontId`
- `themeId`
- `sourceRevisionId`
- `inputHash`
- `compilerId`
- `compilerVersion`

Build state：

```text
queued → building → succeeded
       ↘          ↘ failed
        ↘ cancelled ↙
```

不可把 failed 或 cancelled build 標記成 publishable。

`succeeded`、`failed`、`cancelled` 都是 terminal。

### 7.1.1 Cancel

Cloudflare Queues 無法撤回已投遞的訊息，因此 cancel 是協作式的，順序不可顛倒：

1. 先以 CAS 佔住該 row（條件：目前仍是 `queued` 或 `building`）。
2. 再銷毀該 build 的 Sandbox session（以 buildId 定址，等同 runner 取得 session 的方式）。

先銷毀會讓 runner 在任何原因被記錄前就失敗，cancel 會被誤呈現成 build 失敗。

由此衍生的不變條件：

- runner 的完成寫入必須輸給已佔住的 cancel；**不得**把 `cancelled` 覆寫成 `failed` 或 `succeeded`。
- build 先結束時 cancel 失敗屬正常結果，不是錯誤；回報「已無法取消」而非丟出例外。
- Queue consumer 取得訊息後必須先確認狀態；已是 terminal 就 `ack` 並跳過，不得建置。
- 銷毀 session 失敗不得使已完成的 cancel 變成錯誤；row 已經決定結果，且 runner 本身有時間上限。

### 7.2 Build source

Materializer 只能從 immutable revision 重建 virtual filesystem。

禁止：

```text
build → current mutable theme files
```

必須：

```text
build → immutable sourceRevisionId → snapshot
```

### 7.3 Sandbox

不可信 Theme / AI source 必須在隔離 build environment 執行。

Cloudflare Sandbox / Container build 至少要維持：

- CPU / duration bound
- source file count limit
- source bytes limit
- output file count limit
- output bytes limit
- workspace path containment
- dependency allowlist
- pinned build toolchain
- no production D1 credential
- no Better Auth secret
- no R2 credential passed into user code
- no unrestricted environment access

Theme source 不可在 Morph request Worker 中 `eval`。

**寫進 Sandbox 的位元組一律經過 `writeSandboxWorkspaceFile`（base64）。** Cloudflare Sandbox SDK 的 `writeFile` 會把內容 `JSON.stringify`，`Uint8Array` 因此變成一個以數字為鍵的物件、檔案靜默損毀——Theme Worker deployer 曾經這樣寫壞 artifact。Session 型別刻意宣告為只收字串，讓直接傳 bytes 在型別上就過不了。二進位檔在 workspace plan 裡只帶引用，寫入時才從 blob store 讀取並驗證 digest，同時持有的 bytes 有上限。

### 7.4 Dependencies

Theme package dependencies 必須經平台 dependency policy。

AI 不得自行加入任意 npm dependency 並直接 production build。

新增 dependency capability 時要：

1. 加入 allowlist。
2. 固定 / 管理版本。
3. 評估 bundle size、license、安全與 Cloudflare runtime compatibility。
4. 加 negative test。

#### 7.4.1 Customer dependency request

- `cms.config.ts` 是平台擁有的核准套件目錄與精確版本來源；client 不得提交任意 npm 名稱或
  版本，Theme workspace 也不得藉由 package manifest 繞過 allowlist。
- 已登入且具備 CMS 管理權限的請求，才能啟用核准目錄中的套件；server 必須重新從
  `cms.config.ts` 驗證名稱與版本，不能信任前端傳入的 catalog 或 field。
- 請求必須建立可追蹤的 dependency state，並與 immutable source revision 的 build 綁定：
  `requested → building → ready` 或 `requested/building → failed`。在 build 成功前不得宣稱
  套件可用，失敗不得取代上一個成功 build。
- Cloudflare Queue 與 local runner 都必須使用相同的 build service、OCC、ownership、resource
  limit 與 artifact boundary。Queue enqueue 失敗要明確標記 failed，不得留在假成功狀態。
- 目前平台核准模型是 `cms.config.ts` allowlist 加上 CMS admin server capability；若未來要
  由另一個平台人員逐案允許，必須增加獨立 review role、approval state、audit 與 UI，不得把
  `building` 誤當成 approval。

### 7.5 Artifact

Build 成功後輸出 immutable artifacts，保存到 R2 或正式 artifact backend。

Artifact manifest 必須是 serve allowlist，Preview / Runtime 不得接受任意 path 讀取 R2 prefix。

Artifact 寫入成功後才可 finalize build succeeded。

---

## 8. Preview

Morph 可以同時存在兩種 Preview，但用途必須清楚。

### 8.1 Live Authoring Preview

目的：快速回饋 workspace / document 編輯。

可以使用 browser compiler、dev runtime 或其他低延遲方式。

它不是 production proof。

**預覽工作區只有一個寫入順序。** 同一個 preview 的即時同步與 start 都在容器內的同一把鎖下判定版本並寫入（`applyFencedRequest`）：start 先把檔案暫存在 `/tmp`（不持鎖），再以 `op: "start"` 在鎖內比對版本帳本——任何檔案帳本已有較新版本就整批拒絕（`preview-start-stale`），工作區不動；通過才刪除計畫外檔案、搬入暫存檔、抬高帳本、最後提交 manifest 與 marker。鎖在容器裡，所以跨 Worker instance 也成立；不得改回「寫完再合併帳本」或只靠單一程序內的佇列。本機 sidecar 用同一條規則（`planFencedStart`）。

**帳本同時記 Theme 的 `sourceGeneration` 水位。** 逐檔版本只看得到 start 帶來的路徑；較新的存檔新增的檔案不在舊 start 的計畫裡，沒有任何版本指得到它，舊 start 會把它當成計畫外檔案刪掉。所以 start 帶著讀取當下的 generation，比水位舊就整批拒絕；同步帶著驗證它的已存檔案的 generation。兩者都必須與資料是同一個一致快照（`readAtSourceGeneration`：前後各讀一次、不同就重取），**不得在驗證之後再讀 generation 貼上去**——舊內容冒領新水位會讓真正最新的 start 被拒、讓較舊的通過。水位只在鎖內、操作成功後才推高；被拒或中途失敗不推高。逐檔版本仍保留，負責同一路徑的先後；同版本的兩份未存檔草稿互相覆蓋是另一個刻意留下的決策。

**解釋器遇到不支援的語法必須明確拒絕，不得回傳 `undefined` 當作答案。** 沉默是最危險的
回答：`typeof` 曾經回傳 `undefined`，於是 `typeof v === "string"` 對字串為假，它守著的分支
靜靜換成了另一邊 —— 預覽渲染出沒有 href 的連結，真實建置卻是對的，而且沒有任何地方報錯。
解釋器與真實 React 的差異要靠 parity 測試守住，不是靠肉眼看預覽。

### 8.2 Immutable Build Preview

目的：驗證真正的 source revision + compiler + artifact。

必須：

- 只 serve `succeeded` build。
- 綁定 immutable `buildId`。
- 使用 capability token 或正式 session authorization。
- iframe 與 Dashboard 隔離。
- 防 path traversal。
- 只 serve manifest allowlist file。
- 正確 CSP / MIME / `nosniff`。
- preview token 不得等同 production deploy credential。

Human publish 應以 successful immutable build 為基礎，而不是只看 live preview。

### 8.3 Untrusted Live Preview isolation

一旦 Live Preview 執行使用者可修改的 JavaScript／React component，就必須視為不可信執行環境。

- Production Editor 必須使用明確設定、與 Editor／Dashboard 不同 origin 的 Preview host；缺少或解析失敗時必須 fail closed，不得靜默退回同源可執行 Preview。
- iframe sandbox 採最小權限。`allow-scripts` 與 `allow-same-origin` 只有在 Preview 確實位於隔離 cross-origin host、功能必需且有 contract test 時才能同時使用；同源 Editor／Preview 禁止此組合。
- Parent 與 Preview 只能透過既有 bounded protocol 溝通，並驗證精確 origin、`event.source`、message schema、session nonce／preview capability、storefront／theme scope 與單調 source revision；Preview 不得要求 save、build、publish 或權限提升。
- Preview 不得取得 Better Auth／admin cookie、production secret、D1／R2 credential 或 general admin token。Preview capability 必須 short-lived、purpose-scoped、resource-scoped，且不得被當成 release／deploy credential。
- 自訂 source 的編譯、dependency resolution 與 artifact creation 必須沿用既有 Sandbox／Container runner、dependency allowlist、path containment 與 resource／network limits；Node `vm` 或 request Worker 內 `eval` 不得被當成 untrusted-code sandbox。

### 8.4 Build Preview 是唯讀的

Build Preview 呈現的是 immutable artifact，其 iframe 不得攜帶任何編輯通道。

- Build Preview 期間，兩側面板不得取得可操作的 selection。看著不可變 build 卻改著
  已經往前走的 workspace 原始碼，是使用者無法理解的狀態。
- **Build 產物不得含任何編輯器標記**（例如 source position 屬性）。它們在 build 端沒有
  消費者，只會讓 bundle 變大，並把 Theme 原始碼路徑寫進儲存的 artifact。
- 編輯器所需的識別資訊由 Live Preview 的解釋器在渲染時產生，那是唯一的來源與唯一的消費者。

### 8.5 元素識別

Visual Editor 必須能識別 customer 自己撰寫的元件，**且不得要求對方手寫識別標記**。

識別優先序，任何一層都不得單獨實作：

1. `data-storefront-section-id`：Document 綁定的 section
2. `data-morph-section`／`data-morph-node`：作者手寫的語意標記（穩定，不隨編輯位移）
3. 解釋器產生的 source position 與元件根部標記：零撰寫成本的備援

規則：

- **section 判定、點擊解析、選取還原必須共用同一份實作。** 這三段曾各自複製一份判斷，
  導致同一個元件在左側樹出現、卻點不到、也回不去，而且完全沒有錯誤訊息。新增識別
  來源時必須同時通過這三段的測試，不得只改其中一段。
- **元素目標解析同樣只能有一份**：`@/lib/storefront/ast/element-target`。AST patch、
  Inspector 的鎖定判斷與即時樣式預覽都必須經過它。這三處曾各自實作，結果是「選得到
  但控制項被禁用」「能寫回原始碼但拖曳沒有回饋」這類無訊息的半殘狀態。
- 樣式套用會重繪 Theme，選取指向的 DOM 節點會被替換。預覽必須在節點離開文件時
  重新附著選取，否則覆蓋層會追蹤一個已卸離的節點，選取框無聲消失。
- 元件會巢狀，元件根部就是 section 邊界；每個元素歸屬**最近**的 section 根部，不得由
  最外層吸收全部內容。只有 Document section 之間才需要扁平化。
- source position 只在該位置唯一時可用；重複（例如 `.map()` 產生的列表）必須跳過，
  不得任選一個。
- **列由元件渲染時（`items.map((item) => <Card {...item} />)`），列身分靠編譯器傳遞，
  不靠 DOM 猜測組合。** `injectPreviewBindings` 在列表呼叫端確認某個 prop 最後生效的值就是
  該列欄位時（`{...item}`，或 `heading={item.title}`），透過 `__morphRow` 把列路徑交給該元件
  自己的參數，元件元素因而直接帶 `items.N.title`。`previewFieldBinding` 拒絕元件列內所有路徑
  不在該列之下的欄位，不得退回頂層的同名欄位 —— 那是 List 從未宣告的欄位。
- **辨識不到綁定，只暫停那個欄位的視覺寫入，不限制作者。** 合法程式一律照常儲存、預覽、
  建置。內容來源無法確認時，Inspector 不提供該欄位、不猜測，並以 `contentUnavailable`
  說明原因（`selection-taxonomy.ts`）。目前尚未支援的寫法（整包取 `props`、`memo()`／
  `forwardRef()`、值經轉換、列內的巢狀列表等）是解析器現階段的範圍，不是作者必須遵守的
  規則；不得要求作者改寫程式來配合 Morph。支援清單與逐項的辨識方式見
  `docs/row-component-binding-support.md`。
- **列的索引不是身分。** 選取帶著列的 `id`（`data-storefront-item-id`）；寫入前與選取還原
  都以 id 重新確認目前的索引（`rebaseSelectedRowPath`、`followRestoredRow`）。id 缺少、
  重複或已找不到時一律拒絕寫入並說明原因，不得寫到佔了同一個索引的另一列。id 只在同一
  section、同一欄位的列表內比對。id 持久化後不再改變；持久化前重新推導出不同 id 時，
  舊選取失效、要求重新選取。這是編輯器端的防線，不取代伺服器的 OCC。缺 id 時不得鎖死：
  Inspector 仍提供整個列表編輯並提示先儲存列表；整個列表的儲存同樣帶 OCC，同一個列表兩邊
  都改過時不自動送出，不得把舊面板的列表覆蓋到新版（見
  `docs/row-component-binding-support.md`）。`__morphRow` 只是定位提示，不是授權：
  伺服器仍以自己解析的 capability、OCC 與 ownership 檢查決定能寫什麼，正式 build 不跑
  這個注入，產物不含它。
- 右側 Inspector 不得要求存在 Document section 才能運作。樣式編輯寫回 Theme Source，
  與 Document 無關；沒有 Document section 時仍應可檢視與改樣式，只是內容欄位為空，
  且不得對不存在的 section 寫入內容值。

---

## 9. Storefront Release 與 Production Runtime

這是 Morph 最重要的 production boundary。

### 9.1 Release model

長期正式模型應是 immutable Storefront Release，例如：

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

`ContentPublication` is the immutable set of published content references for
that release:

```text
ContentPublication
└─ template / page / navigation revision references
```

Storefront 再持有：

```text
activeReleaseId
```

Content-only publish 可以建立一個新 Release，但重用相同 successful `themeBuildId`。

Presentation/source publish 必須引用對應 source revision 的 successful build。

### 9.2 Atomic activation

Production 切版的核心應是：

```text
activeReleaseId: old → new
```

必須是經 authorization 與 OCC 保護的原子操作。

不得先切 published source，再晚一點才產生 artifact。

### 9.3 現行 publish path 的遷移規則

在 `StorefrontRelease` 尚未完整落地前：

- 既有 `publishedSourceRevisionId`、template `publishedRevisionId`、`releaseGeneration` 可以作 compatibility path。
- 不可基於 compatibility path 再建立第二套 production router。
- 新 production runtime 工作必須朝 immutable release 收斂。
- migration 必須保留 rollback 與既有 published state。

### 9.3.1 啟用與部署的順序

service binding 指向固定 script 名稱，替換 script 才是真正的切換（見核心規則 2.5）。因此：

```text
驗證 build / plan  →  CAS 佔位 active_release_id  →  部署  →  失敗則還原佔位
```

- 佔位失敗者**永遠不得進入部署**，這是防止兩個並行啟用同時替換同一 script 的唯一保證。
- 部署失敗且還原也失敗時，必須回報 drift，不得讓 D1 指向未部署的 release。
- Publish 與 rollback 必須共用同一個部署核心；只改 D1 不部署的啟用路徑一律禁止。
- Publish 的 build 解析必須以**目前 source generation 對應的最新成功 build** 為準，
  不得退回 active release 的舊 build，也不得依賴 client 端傳來的 build id 才能運作。

### 9.3.2 Serving 邊界

- preview 與 production 必須共用同一個 artifact serving 實作；差異只能用 serving policy
  （cache 可見度、document CSP、CORS）表達，不得複製出第二套 serving path。
- 任何被服務的檔案都必須存在於 canonical manifest；R2 中未被 manifest 宣告的物件不得端出。
- entry 位於子目錄時，其相對子資源必須相對 entry 目錄解析，且重試仍受 manifest 邊界約束。
- storefront hostname 與平台 hostname 的分流**只看 hostname，不得有路徑豁免**。任何路徑
  白名單都會在路由搬移的當下把 dashboard／editor／server function 曝露到公開站上。
- 平台 hostname 判定必須用精確比對，不得用後綴比對；後綴規則會讓
  `evil-morph.example.com` 被當成平台介面。
- 已被判定為平台介面的 hostname 不得被建立成 storefront domain：路由是平台優先，
  那會產生一個顯示為 active 卻永遠不可達的網域。

### 9.4 Production Edge Router

目標請求流程：

```text
Request hostname
      ↓
Resolve Storefront
      ↓
Resolve activeRelease
      ↓
Resolve immutable Theme Build Artifact
      ↓
Resolve published Page / Template content
      ↓
Resolve public Commerce DTO
      ↓
Serve / render Storefront
```

Control Plane failure 不應讓已發布 storefront 下線。

Build Plane failure 不應影響上一個 active release。

---

## 10. AI Authoring / AI Code Agent

AI 是 author，不是 production operator。

### 10.1 AI 可以做什麼

AI 可以在受控 authoring workflow：

- 讀取 Theme source snapshot / workspace
- 新增 React component
- 修改 TSX / Tailwind / CSS
- 建立 GSAP / Canvas / WebGL / Three/R3F implementation
- 更新 `morph.theme.json`
- 修改 safe Page / Template content
- 產生 code patch
- 執行 bounded repair loop
- 建立 AI source revision
- request sandbox build
- 顯示 preview / diff / diagnostics

### 10.2 AI 不可以做什麼

AI 不可：

- 直接改 production artifact
- 直接切 active release
- 直接 deploy production
- 直接執行 production migration
- 讀 production secrets
- 直接取得 raw Better Auth session secret
- 繞過 dependency policy
- 關閉 build resource limits
- 關閉 authorization / OCC
- 把 failed build publish
- 自行提升權限

### 10.3 AI Code workflow

正式目標：

```text
User Prompt
   ↓
AI reads scoped source/context
   ↓
Proposed file operations / patch
   ↓
Validate paths + dependency policy
   ↓
Apply to authoring workspace with OCC
   ↓
Create immutable source revision
   ↓
Sandbox build
   ↓
Immutable preview
   ↓
Human approval
   ↓
Release activation
```

AI repair loop 每次都必須 bounded，不可無限 retry。

### 10.4 AI 與 Page Document

AI 不需要被限制成只能輸出 section schema。

但若任務只是改文案、asset、SEO、commerce reference 或 ordering，優先修改 Page / Template Document，不必修改 code。

判斷原則：

```text
Content/assembly change → Document
Presentation/runtime change → Source
```

---

## 11. Interactive Experience

Canvas、WebGL、Three.js、R3F、GSAP、Mapbox、scroll story 等不是特殊旁路。

它們是正常 Theme Source capability。

AI / developer 可以建立真正的 React implementation，但仍必須遵守：

- sandbox build
- dependency policy
- runtime performance budget
- lazy loading
- asset budget
- reduced motion
- mobile fallback
- WebGL unavailable fallback
- error state
- cleanup / dispose
- no unbounded render loop
- no production secret access

可以建立 reusable preset / component library，但 preset 是**加速 authoring 的 product layer**，不是限制所有頁面只能使用 preset。
