# AGENTS.md — 給後續 AI 代理的接手說明

本檔是 **r2-link-generator / didibox 工具箱** 的代理接手地圖，重點放在 1688 採購自動化。
細節教訓、踩坑紀錄與成本公式仍以根目錄 `CLAUDE.md` 為準；兩者衝突時，**以程式碼與正式環境現況為準**，並把落差記下來，不要默默改正式資料。

盤點基準：

- Git：`main` @ `e1257d3`（報價單印章修正）
- 正式 API：`GET https://didibox-api.adam-061.workers.dev/api/health` → `version: 2026-08-31-syncstock-v4`
- 正式前端：`https://didibox.cc`（Cloudflare Pages）
- 本檔撰寫日：2026-12-19。文中「正式 KV 現況」是當日唯讀盤點的彙總數字，之後會變。

---

## 1. 專案架構總覽

單一內部工具，使用者是台灣電商團隊。商品同時上架官網（1shop）、momo、蝦皮，並向大陸廠商採購（1688 為主，另有淘寶／天貓）。

| 位置 | 角色 | 部署 |
|---|---|---|
| `index.html` | 全部前端，約 8,200 行、9 個分頁、無建置流程 | Cloudflare Pages 接 GitHub；**推 `main` 會自動部署** |
| `worker-api/` | Worker `didibox-api`：ERP 解析、報價單、共用商品庫、1688 SKU 庫、採購計畫、績效 | Workers Builds 接 GitHub；**推 `main` 會自動部署** |
| `worker/` | Worker `label-sticker-worker`：PDF 分享、R2 圖片列表／轉檔／ZIP | 同上；未設定 Builds 時才需手動 `wrangler deploy` |
| `tools/` | 本機／Tampermonkey 工具：1688 抓取、上傳、採購、USALE 同步、月報備援 | 不部署；使用者本機執行 |
| Cloudflare KV | Worker binding 名稱為 `CACHE` | 商品、SKU、採購計畫、報價、績效都在這裡 |
| Cloudflare R2 | `label-sticker`、`shaner-assets` | 由 `worker/` 使用 |

前端分頁（`TAB_IDS`）：

`link` 連結產生器、`label` 標籤產生器、`product` 產品建立、`combo` 複合商品、`stock` 刷庫存、`order` 訂單編號整理、`quote` 報價單、`perf` 績效儀表板、`po1688` 1688 採購、`dev-drafts` 選品／開發中。

`CLAUDE.md` 仍寫「六個分頁、主要開發集中在產品建立」，那是舊描述。現況是十個分頁；商品主檔已改走共用商品庫，本機只留編輯草稿 `productDraft_v1`。標籤分頁另有自己的 `localStorage.productDatabase`，與共用商品庫不是同一份資料。選品草稿存在伺服器 `dev_draft:<id>`，與正式商品庫分開。

### 與 `CLAUDE.md` 的關係

- `CLAUDE.md`：給人類與舊代理的詳細操作手冊（Tailwind v2 補色、成本公式、1688 踩坑、月報契約、每日同步）。
- `AGENTS.md`：給後續代理的架構、資料契約、進度盤點、安全紅線。
- 開發時兩份都要讀。`CLAUDE.md` 的 1688 進度段落有多處已過時，見第 4 節。

### 正式網址

- 前端：`https://didibox.cc`，另有 `https://r2-link-generator.pages.dev`、`https://white81817.github.io/r2-link-generator/`
- API：`https://didibox-api.adam-061.workers.dev`
- 改 Worker 後用 `/api/health` 的 `version` 確認是否部署成功。本任務**禁止部署**。

---

## 2. 驗證／權限模型

通行碼只存在 Cloudflare Worker 的 **Settings → Variables and Secrets**（執行時期），以及使用者本機環境變數。**禁止寫進任何檔案、commit、PR、指令歷史。**

| Secret 名稱 | 用途 |
|---|---|
| `QUOTE_PASSWORD` | 報價單一般使用者；也是共用商品庫／1688 的常用通行碼 |
| `QUOTE_ADMIN_PASSWORD` | 報價單主管；績效寫入（老闆）；商品庫視為 admin |
| `PW_PETER` / `PW_YUKI` / `PW_KAI` / `PW_PATTY` | 績效儀表板；也可連共用商品庫（視為 user，Peter 在績效是 admin） |
| `META_ADS_TOKEN` | `/api/ads` 打 Meta |
| `USD_TWD_RATE` | 可選，廣告 USD 換匯 |

請求標頭：

- 報價單、商品庫、1688：`X-Quote-Token`
- 績效、廣告、庫存快照：`X-Perf-Token`

驗證函式在 `worker-api/src/index.js`：

- `validateQuoteToken`：只認 `QUOTE_PASSWORD` / `QUOTE_ADMIN_PASSWORD`
- `validateProductToken`：上述兩組 **加上** PM 個人通行碼
- `validatePerfToken`：老闆／Peter／各 PM，PM 只能看自己的績效

權限不一致（後續開發要注意）：

| 端點 | 驗證 |
|---|---|
| `GET /api/1688/skus`、`GET /api/1688/offer`、商品庫 CRUD、`/api/dev-drafts*` | `validateProductToken`（PM 通行碼可用） |
| `POST/DELETE /api/1688/skus`、`GET/POST/PUT /api/1688/cart-plan` | `validateQuoteToken`（PM 通行碼**不能**寫 SKU 庫、也不能送採購計畫） |
| 報價單 | `validateQuoteToken` |
| `POST /api/performance`、`POST /api/performance/snapshot` | 僅老闆 |

前端把通行碼存在 `localStorage.productShareToken`，Tampermonkey 則分別存在 `GM` 值。代理測試時用環境變數 `QUOTE_TOKEN`，用完即丟。

---

## 3. 商品庫與 SKU 資料結構、關鍵 API

KV 只有一個 namespace（binding `CACHE`），靠 key prefix 分庫。

### 3.1 共用商品庫

| KV key | 內容 |
|---|---|
| `product:list` | 摘要陣列：`{ code, name, vendor, tags, updatedAt, updatedBy }` |
| `product:<code>` | 完整紀錄：`{ code, data, updatedAt, updatedBy }` |
| `product:items` | 品項索引。鍵是品項條碼；沒有條碼時用 `<code>#<idx>` |

`data` 由前端 `collectFormData()` 產生，主要欄位：

- 商品層：`code`, `name`, `vendor`, `webStatus`, `sellingMode`, `tagsChecked`, `tagsCustom`, `images`, `momo`, `variants`, …
- 規格層 `variants[]`：`style`, `size`, `wholesale`, `vendorCode`, `weight`, `cost`, `sell`, `barcode`, `stock`, `salesMode`, `usaleStock`, `usaleSalesMode`, `sku1688`, `kind`（一般／複合）, `combo`, …

`vendorCode`（廠商料號）是人工填的，格式慣例：

```text
規格文字<br>網址
```

規格文字是同仁在 1688 頁面上看到的選項字，**不是 skuId**。採購比對必須靠文字對 `skuInfoMap` 的 key。

`sku1688` 是比對後寫回規格的物件，典型欄位：

```text
{ offerId, skuId, specId, specText, unitPrice, priceSource, matchedBy, offerTitle, beginNum }
```

加入進貨車真正需要的是 **`specId` + `offerId` + `quantity`**。`skuId` 用於畫面顯示。

品項索引 `product:items` 的每一筆含：`barcode`, `code`, `name`, `style`, `size`, `wholesale`, `weight`, `vendorCode`, `sku1688`, `tags`, `usaleStock`, `usaleSalesMode`, `idx`。1688 採購分頁用這份索引把「商品編號＋樣式＋尺寸」轉成料號。

樂觀鎖：`PUT /api/products/:code` 要比對 `baseUpdatedAt`，衝突回 409。每日同步 `POST /api/products/sync-stock` **只寫** `usaleStock` / `usaleSalesMode`，不可覆寫可編輯的 `stock` / `salesMode`。

### 3.2 商品庫 API

皆需 `X-Quote-Token`（`validateProductToken`）。

| 方法 | 路徑 | 說明 |
|---|---|---|
| GET | `/api/products` | 摘要清單 |
| GET | `/api/products/:code` | 完整商品 |
| POST | `/api/products/batch-get` | `{ codes: [...] }`，最多 100 |
| GET | `/api/products/items` | 品項索引 |
| PUT | `/api/products/:code` | 單筆儲存，含衝突偵測 |
| PUT | `/api/products` | 批次儲存，最多 100；`skipExisting` 可避免覆蓋 |
| POST | `/api/products/sync-stock` | USALE 每日同步庫存／銷售模式 |
| POST | `/api/products/rebuild-list` | 重建 `product:list` 與 `product:items` |
| DELETE | `/api/products/:code` | 一般通行碼即可刪 |

相關但非 1688 核心：`/api/combos*`、`/api/codes*`。

### 3.3 1688 SKU 庫

| KV key | 內容 |
|---|---|
| `sku1688:all` | `{ [offerId]: offerRecord }` |
| `sku1688:shortlinks` | `{ [短網址]: offerId }`，用來展開 `lihi2.com`、`qr.1688.com` |
| `sku1688:cartplan` | 目前待加入進貨車的計畫（全站一份，後寫覆蓋先寫） |

`offerRecord`：

```text
{
  offerId, title, url,
  skus: [{ skuId, specId, specText, price, unitPrice, priceSource, canBookCount, stock }],
  beginNum, priceScale, fetchedAt, uploadedBy
}
```

`unitPrice` 已統一成「買 1 件的單價」。`priceSource`：`sku`（逐 SKU 定價）或 `range`（階梯價，取自 `skuRangePrices`）。

`specText` 在多規格軸商品會用 HTML 逸出的 `&gt;` 串接，例如 `高2.6米【2根】管粗25mm+收纳袋&gt;黑色`。

### 3.4 1688 API

| 方法 | 路徑 | 驗證 | 說明 |
|---|---|---|---|
| GET | `/api/1688/offer?id=` | product token | 從 Worker 直接抓 1688 HTML 的探測端點；反爬下常失敗，正式抓取不走這條 |
| GET | `/api/1688/skus` | product token | 全部 offer + `shortLinks` |
| GET | `/api/1688/skus?id=` | product token | 單一 offer |
| POST | `/api/1688/skus` | quote token | `{ offers, shortLinks?, uploadedBy? }`，以 offerId 覆蓋，未出現的 offer 保留 |
| DELETE | `/api/1688/skus?id=` | quote token | 刪單一 offer |
| GET | `/api/1688/cart-plan` | quote token | 讀目前計畫 |
| POST | `/api/1688/cart-plan` | quote token | `{ items:[{offerId,specId,quantity,label}], createdBy }`，最多 200 筆，**整份覆蓋** |
| PUT | `/api/1688/cart-plan` | quote token | 標記 `consumedAt` / `result`，避免重複加入 |

CORS 白名單含 `https://didibox.cc`、`https://detail.1688.com`、`https://www.1688.com`。`Origin` 缺漏或 `null`（file://）時會回 `Access-Control-Allow-Origin: *`。

### 3.5 其他 KV（避免誤寫）

| KV key | 寫入者 |
|---|---|
| `quote:*` / `quote:list` | 報價單 API |
| `combo:*` / `combo:list` / `comboseq:all` | 複合商品 |
| `codeseq:all` | 商品編號流水號 |
| `perf:data` | 月報 `months`、每日快照 `snapshots` |
| `ads:<month>` | `/api/ads` 快取 |
| `dev_draft:<id>` | 選品／開發中草稿 |

`GET/POST /api/cache` 是早期除錯用的 KV 直通口，**原始碼沒有做通行碼驗證**。後續若修安全問題，先與 Adam 確認，且不可在未授權情況下寫入正式 KV。

### 3.7 選品／開發中草稿 API

給「開發產品工具」與 Adam 記錄尚未轉正式的選品。**不會**呼叫 `POST /api/codes/next`，也**不會**寫入 `product:*`。

皆需 `X-Quote-Token`（`validateProductToken`：老闆／報價／PM 通行碼）。前端分頁 `?tab=dev-drafts`。

| 方法 | 路徑 | 說明 |
|---|---|---|
| GET | `/api/dev-drafts` | 列出全部草稿，依 `updatedAt` 新到舊。可加 `?status=` 篩選 |
| POST | `/api/dev-drafts` | 建立草稿。body 可用 `{ data, createdBy }` 或直接送草稿欄位。伺服器產生 `draft_<timestamp>_<rand>` |
| GET | `/api/dev-drafts/:id` | 讀取單筆 |
| PUT | `/api/dev-drafts/:id` | 合併更新，並刷新 `updatedAt`。落地成本與毛利率由伺服器重算 |
| DELETE | `/api/dev-drafts/:id` | 刪除草稿 |

草稿欄位：

```text
id, name（必填）, brand, category,
status: 評估中 | 打樣中 | 待核准 | 已轉正式 | 暫緩 | 淘汰（預設 評估中）,
supplierName, sourceUrl, moq, leadTime,
unitCostRmb, shippingPerUnitTwd, landedCostTwd, targetPriceTwd, estMarginPct,
specs: [{ name, costRmb, moq, skuNote }],
notes, convertedCode, createdBy, createdAt, updatedAt, updatedBy
```

落地成本：`unitCostRmb * 4.55 + shippingPerUnitTwd`。毛利率沿用產品建立的官網／momo 公式（廣告 25%）。

前端「轉正式商品」只把草稿帶入產品建立表單，不自動取號、不自動儲存。Adam 自行確認並儲存成功後，才把該草稿標成 `已轉正式` 並寫入 `convertedCode`。

### 3.6 每日 USALE 同步（整合點）

同一份「商品列表.xlsx」餵兩個系統，見 `tools/daily_usale.sh`：

| 腳本 | 環境變數 | 端點 | 寫入 |
|---|---|---|---|
| `tools/sync_stock.py` | `QUOTE_TOKEN` | `/api/products/sync-stock` | 共用商品庫的 `usaleStock` / `usaleSalesMode` |
| 本機 `snapshot_stock.py`（不在本 repo） | `PERF_TOKEN` | `/api/performance/snapshot` | `perf:data.snapshots` |

兩支互不影響。檔案超過 24 小時會中止。Cloudflare 會擋 Python 預設 UA，腳本已帶瀏覽器 UA 與 `Origin: https://didibox.cc`。

1688 採購**目前沒有**從 USALE 建議叫貨量自動產生採購單；每週一叫貨仍是 USALE → 人工／半自動對 1688。這是後續流程要對齊的缺口。

---

## 4. 1688 採購自動化：進度、檔案、缺口

業務紅線（使用者已明確表示，必須遵守）：

- 工具最多做到 **加入 1688 進貨車**
- **實際送出訂單與付款一律人工**
- 不做全自動下單、不做自動付款

目標原本分三階段：① 抓 SKU ② 料號文字 → skuId／specId ③ 加入進貨車。程式碼裡三階段都有實作，但**正式資料與每週叫貨流程都還沒達到可日常使用**。

### 4.1 建議資料流（現況）

```text
1688 商品頁 skuModel
    → tools/1688-sku-fetch.mjs（或舊的 1688-sku-grabber.user.js）
    → tools/out/1688-sku.ndjson
    → tools/1688-sku-upload.mjs
    → KV sku1688:all / sku1688:shortlinks

產品建立分頁〔比對 1688 SKU〕
    → 寫入 variant.sku1688（需再按儲存才進共用庫）

兩條加入進貨車的路（都只動購物車）：

A. 本機 CLI
   採購單 xlsx/csv
     → tools/1688-cart-add.mjs          預設試算
     → 加 --add 才開本機 Chrome
     → 頁面 window.lib.mtop.request(addCargo)

B. 免終端機
   didibox「1688 採購」上傳採購單
     → 對照 skuId / specId
     → POST /api/1688/cart-plan
     → 使用者打開任一 1688 商品頁
     → tools/1688-cart-adder.user.js 讀計畫
     → unsafeWindow.lib.mtop addCargo
     → PUT cart-plan 標記已加入
```

`didibox.cc` 與 1688 不同源，瀏覽器不會把 1688 cookie 送給 `h5api.m.1688.com`，所以 **addCargo 不能從 didibox 前端直接打**。簽章交給 1688 頁面自己的 `lib.mtop`，不要自行實作 `_m_h5_tk` + md5。

MTOP（已側錄確認）：

```text
POST https://h5api.m.1688.com/h5/com.alibaba.china.buy.service.purchase.MtopPurchaseService.addCargo/1.0/
data.goodsParams = [{ specId, offerId, quantity, flow:'general', ext:{sceneCode:''} }]
```

`goodsParams` 是陣列，可跨店家一次加入。`CLAUDE.md` 記載 2026-08-22 曾成功加入 6 個規格。

### 4.2 相關檔案

| 檔案 | 用途 | 狀態 |
|---|---|---|
| `tools/1688-sku-fetch.mjs` | Playwright 抓 skuModel，獨立 profile `tools/.chrome-1688` | 主力抓取工具 |
| `tools/1688-sku-grabber.user.js` | 舊 Tampermonkey 抓取器；`TARGET_OFFERS`（51）與 `TARGET_SHORT_LINKS`（31）仍是清單來源 | 保留；跨網域坑見 `CLAUDE.md` |
| `tools/1688-sku-upload.mjs` | NDJSON → `POST /api/1688/skus` | 可用；通行碼走 `QUOTE_TOKEN` |
| `tools/1688-cart-capture.mjs` | 側錄真實 addCargo | 研究用，不自己點按鈕 |
| `tools/1688-cart-add.mjs` | 採購單 → 試算 → 可選 `--add` | 可用；預設不動購物車 |
| `tools/1688-cart-adder.user.js` | 在 1688 商品頁一鍵加入 | 可用；需人工安裝 Tampermonkey |
| `tools/採購單/範本.csv` | 採購單欄位範本 | `商品編號,樣式,尺寸,數量`；也可加 `廠商料號` |
| `index.html` 產品建立 | 〔🔍 比對 1688 SKU〕、規格欄 `sku1688` | 已接上 |
| `index.html` 分頁 `po1688` | 上傳採購單、對照、送到 cart-plan | 已接上 |
| `worker-api/src/index.js` | SKU 庫、短網址、cart-plan、offer 探測 | 已接上 |
| `tools/package.json` | playwright、xlsx | `cd tools && npm i` |

比對邏輯有兩份，**改一邊必須改另一邊**：

- `index.html`：`parseVendorCode` / `match1688Sku` / `norm1688` / `T2S`
- `tools/1688-cart-add.mjs`：同名邏輯（函式名去掉 1688 後綴）

分級由嚴到寬，每級都要唯一命中：第一軸完全相同 → 整串完全相同 → 某一軸完全相同 → 繁簡／符號 → 開頭相符 → 包含 → 相似度 ≥72% 且勝過第二名 ≥8%。只有前兩級視為可信（畫面黑字）；其餘標橘色要人工確認。多軸商品若料號只記第一軸，應回報「對到 N 筆，要補第二規格」，禁止猜。

CSV 必須先用 UTF-8 讀成字串再 `XLSX.read(..., {type:'string'})`，否則中文表頭會變亂碼。

### 4.3 已完成（程式面）

1. 從 1688 商品頁讀 `window.context.result.data.Root.fields.dataJson.skuModel`，不必登入即可取得 skuId／specId／價格（`isPricePrivate` 為 false 時）。
2. 短網址解析、NDJSON 續跑、滑塊驗證偵測與人工等待。
3. SKU 上傳 KV、前端比對、分級階梯、失敗逐列列出原因。
4. 採購單試算（CLI 與 didibox 分頁）。
5. 加入進貨車（CLI `--add`、Tampermonkey 一鍵）。
6. Worker CORS 已含 1688 來源；cart-plan 可標記已消耗。

### 4.4 正式 KV 現況（2026-12-19 唯讀盤點）

這些數字與 `CLAUDE.md`「78 個 offer、783 個 SKU、價格與 specId 100% 完整」**不一致**。後續開發請重新盤點，不要沿用舊數字。

| 項目 | 現況 |
|---|---|
| `sku1688:all` | **50** 個 offer、**398** 個 SKU；`specId` 與 `unitPrice` 皆有值 |
| `priceSource` | `sku` 387、`range` 11 |
| `beginNum` 為 null 的 offer | 12（早期抓取尚未帶此欄） |
| SKU `fetchedAt` | 2026-08-18 ～ 2026-08-19，之後未見更新 |
| `sku1688:shortlinks` | 29 筆（lihi2 27、qr.1688.com 2） |
| `sku1688:cartplan` | 目前沒有計畫 |
| 共用商品庫 | `product:list` 1,501；`product:items` 2,653 |
| 品項上已存的 `sku1688` | **0**（比對結果沒有留在共用庫，或從未批次寫回） |
| 料號可解析出的不重複 1688 offer | 約 **396** |
| 其中已在 SKU 庫 | 50；缺 **346** |
| 料號 offer 已在 SKU 庫的品項 | 約 100 筆 |
| 料號 offer 尚未進 SKU 庫的品項 | 約 1,417 筆 |
| userscript 清單 | `TARGET_OFFERS` 51 個，其中 `778281484398` 不在正式 SKU 庫 |

料號網域（品項數，含無網址）：`detail.1688.com` 為大宗，其次 `lihi2.com`；另有 `myppt.cc`、`pse.is`、`qr.1688.com`、`pr.1688.com`、淘寶／天貓／`e.tb.cn`。還有拼寫錯誤 `detial.1688.com`。短網址對照表遠小於實際 lihi2 用量（大量 lihi2 目前展不開）。

`CLAUDE.md` 提到的下架 offer `665866303228`、`580557461880` 已不在目前 51 筆清單內；商品庫料號仍可能指向失效連結，要以重抓結果為準。

### 4.5 尚未完成／做到一半

1. **SKU 庫覆蓋不足**：正式庫停在 2026-08 的 50 offer，商品庫已對到近 400 個 offer。第 1 階段對「現在的商品庫」而言沒有完成。
2. **抓取清單過期**：`TARGET_OFFERS` / `TARGET_SHORT_LINKS` 仍是舊的 51+31，沒有從共用商品庫的 `vendorCode` 自動產生。
3. **短網址覆蓋不足**：只收了部分 lihi2／qr.1688；`myppt.cc`、`pse.is` 等未處理。
4. **比對結果未沉澱**：正式品項 `sku1688` 全空。採購分頁雖能「沿用已存的比對結果」，目前沒有資料可沿用。
5. **多規格軸資料品質**：大量料號只記第一軸，本質上無法唯一決定 SKU。
6. **非 1688 通路**：淘寶／天貓被略過；每週叫貨實務是「1688 + 淘寶」，自動化沒涵蓋淘寶。
7. **採購單沒接 USALE 叫貨**：沒有從建議叫貨量／叫貨單自動產生 `tools/採購單/` 格式。
8. **cart-plan 是全站單例**：兩人同時送會互相覆蓋；沒有計畫列表、沒有操作者隔離。
9. **權限不一致**：PM 個人通行碼可連商品庫、可比對 SKU，但不能 POST cart-plan。
10. **前端文案過時**：採購分頁仍寫「從本機商品資料帶出」，程式已改查共用庫品項索引。
11. **`parseVendorCode` 對殘缺網址不寬容**：例如 `/offer/123.ht`、缺 `.html`、`/buyer/offerdetail/<id>.html` 會解不出 offer。
12. **完整叫貨流程沒有回歸測試**：沒有自動化測試鎖住比對階梯；`_tb.mjs` 是舊的共用庫手動測試草稿，不是 1688 測試。
13. **文件過時**：`CLAUDE.md` 仍寫第 2 階段進行中、第 3 階段尚未開始、商品多半只在 localStorage。
14. **下單後流程未做**：加入進貨車之後的核對、運費、拆單、1688 訂單狀態、回寫 USALE 叫貨單，全部仍是人工。這符合「不自動下單／不自動付款」，但完整採購作業還沒閉環。

### 4.6 已知風險

- **滑塊驗證**：一撞上後續請求會連續被擋，需有人在 Chrome 視窗拉滑塊。判斷只看網址特徵與真的滑塊元件。通過瞬間 `page.evaluate` 可能丟 `Execution context was destroyed`，那是成功訊號。
- **登入判斷**：要用 Playwright `context.cookies()`（`cookie2` / `unb` / `sgcookie` 為 HttpOnly），不要用 `document.cookie`。
- **雲端環境連 1688 不穩**：舊紀錄寫雲端出口被擋。2026-12-19 從本環境對商品頁做 HEAD 曾得到 HTTP 200，但完整抓取、登入、滑塊仍應假設要在**使用者本機**做。不要在雲端對 1688 做大量抓取。
- **比對猜錯會買錯貨**：放寬規則前要維持「唯一命中」與橘色人工確認。
- **`--add` 與 Tampermonkey 按鈕會改真實進貨車**：預設必須試算；執行前要人工確認。
- **cart-plan 覆蓋**：送出前應確認沒有別人未消耗的計畫。
- **`/api/cache` 無驗證**：知道 key 就能讀寫 KV。盤點時不要把商品、報價、績效內容寫進 repo 或聊天紀錄。
- **推 `main` 即部署**：Pages 與 Workers Builds 都接 GitHub `main`。

### 4.7 `CLAUDE.md` 與現況的主要落差

| `CLAUDE.md` 寫法 | 現況 |
|---|---|
| 六個分頁 | 九個分頁 |
| 第 2 階段進行中、第 3 階段尚未開始 | 程式已做到加入進貨車 |
| 商品多半只在 `localStorage.productDB_v2` | 已改共用商品庫；採購分頁查 `product:items` |
| 78 offer / 783 SKU 已抓完 | 正式 KV 為 50 / 398，且停在 2026-08 |
| 下一步才做免終端機流程 | 分頁 + cart-plan + Tampermonkey 已存在，但缺資料與實測 |
| 改完一律推 `main` | 那是舊的人類部署慣例。**代理預設禁止推 `main`、禁止部署** |

---

## 5. 開發規範與安全紅線

### 5.1 分支與部署

- 一律在獨立 Git 分支開發，**禁止直接改 `main`，禁止 force push `main`**。
- **禁止部署**（含 `wrangler deploy`、推 `main` 觸發 Pages／Workers Builds），除非使用者明確要求。
- 保留所有既有功能。1688 工作不可順便改成本公式、報價、績效、USALE 同步語意。
- PR 只送該次任務真正需要的變更。

### 5.2 採購紅線

- **嚴禁自動送出 1688／淘寶訂單。**
- **嚴禁自動付款、代填支付密碼、操作支付頁。**
- 允許的最遠一步是：在人工確認後，把已核對的規格加入進貨車。
- `1688-cart-add.mjs` 預設試算；`--add` 必須由知情的人在本機執行。
- Tampermonkey 加入按鈕必須維持人工點擊，不可改成頁面載入就自動 addCargo。
- 測試完整叫貨流程時，用最小數量、可刪除的規格，加完後到 `https://cart.1688.com` 人工核對並清掉測試品。

### 5.3 Secret

- 不把 `QUOTE_PASSWORD`、`QUOTE_ADMIN_PASSWORD`、`PW_*`、`QUOTE_TOKEN`、`PERF_TOKEN`、`META_ADS_TOKEN`、1688 帳密寫進檔案、範例、截圖、commit、PR。
- 本機用法：`read -s QUOTE_TOKEN && export QUOTE_TOKEN`
- 每日同步的通行碼在使用者本機 `~/.didibox_env`，不要複製進 repo。

### 5.4 前端

- 直接改 `index.html`。改完必須做 script 語法檢查，且**要把全部 inline script 串起來**檢查跨區塊重複宣告：

```bash
node --input-type=module -e "
import fs from 'fs';
const h=fs.readFileSync('index.html','utf8');
const s=[...h.matchAll(/<script(?![^>]*src=)[^>]*>([\\s\\S]*?)<\\/script>/g)].map(m=>m[1]);
let ok=true;
s.forEach((x,i)=>{try{new Function(x);}catch(e){ok=false;console.log('區塊#'+i,e.message);}});
try{ new Function(s.join('\\n;\\n')); }catch(e){ ok=false; console.log('跨區塊衝突:', e.message); }
console.log(ok?'語法 OK（含跨區塊）':'FAILED');"
```

- Tailwind 是 **2.2.19**。沒有內建 orange／amber／teal／sky／emerald 等，缺定義時白字按鈕會隱形。新顏色要連 `hover:` 一起補在檔頭 `<style>`。
- 規格表改欄位時，`<th>` 與 `addVariantRow` 的 `<td>` 數量要一致。
- `let` 頂層變數（如 `shareToken`）不在 `window` 上；Playwright `page.evaluate` 要用裸賦值。
- 「產品建立」以外的分頁預設隱藏，量測前先 `switchTab(...)`。
- `page.route` 後註冊優先。

### 5.5 Worker

- `worker-api` 有 npm 相依（hono／xlsx／fflate），不能用 Cloudflare 後台編輯器貼上。
- 改 API 時更新 `/api/health` 的 `version`。
- KV 對同一 key 有寫入頻率限制；批次寫入後 `product:list` / `product:items` 只在最後寫一次。並發寫入維持現有 CHUNK=20。
- 不要為了 1688 去改 `sync-stock` 只寫 `usale*` 的契約。

### 5.6 1688 工具

- 用獨立 Chrome profile `tools/.chrome-1688`，不碰使用者日常 Chrome。
- `out/`、`node_modules/`、`.chrome-1688/` 不進 Git。
- Tampermonkey 在 1688 頁上要用 `unsafeWindow` 讀頁面變數，跨域用 `GM_xmlhttpRequest`。
- Playwright `page.waitForFunction(fn, arg, options)` 的 `timeout` 放第三個參數。
- 比對邏輯改 `index.html` 時同步改 `tools/1688-cart-add.mjs`。
- 廠商批價是談定價，**不要**拿 1688 標價去對批價；使用者已明確表示不需要。

### 5.7 建議的後續開發順序（尚未開工，需先與 Adam 對齊）

1. 先補安全與資料：評估 `/api/cache` 驗證、重抓商品庫實際用到的 offer／短網址、修正殘缺網址解析。
2. 把比對結果批次寫回共用庫 `sku1688`，並產出「對不到／多軸／非 1688／下架」清單給人工補料號。
3. 用真實週一叫貨單做**試算**回歸：對得上的比例、橘色比例、起訂量不足。
4. 在本機、人工監督下，用最小單做「試算 → 加入進貨車 → 人工核對購物車 → 刪除測試品」。到此為止，不下單、不付款。
5. 再討論要不要接 USALE 叫貨單、淘寶通路、cart-plan 多人隔離。任何會碰到下單或付款的提案都應直接拒絕。

---

## 6. 常用指令（本機，需通行碼時走環境變數）

```bash
# 健康檢查（免通行碼）
curl -s https://didibox-api.adam-061.workers.dev/api/health

# 抓 SKU（需本機 Chrome；先 login，守著第一次滑塊）
cd tools && npm i
node 1688-sku-fetch.mjs --login
node 1688-sku-fetch.mjs --from-userscript --delay 4000
node 1688-sku-fetch.mjs --resolve-short

# 上傳 SKU
read -s QUOTE_TOKEN && export QUOTE_TOKEN
node tools/1688-sku-upload.mjs --dry
node tools/1688-sku-upload.mjs --by 你的名字

# 採購試算（不要加 --add，除非人工確認且只為加入進貨車）
node tools/1688-cart-add.mjs --file tools/採購單/範本.csv
```

雲端代理可以讀 repo、讀 health、做靜態盤點；**不要**在雲端對正式 KV 寫入，也不要把 1688 抓取或 `--add` 當成雲端任務。
