# 平台 API 連線器

didibox-api 會把平台訂單寫進既有 D1 `platform_orders` / `platform_order_items`，欄位形狀與 `POST /api/platform-orders/import` 相同。之後可用這條路逐步取代 USALE 匯入。

酷澎、momo、mo+ 的對外請求都必須走固定 IP relay：

```text
POST https://relay.migee.io/agent/proxy
Authorization: Bearer <RELAY_TOKEN>
JSON: { url, method, headers, body }
```

平台白名單 IP 是 `201.79.109.43`。`RELAY_TOKEN` 已在正式 Worker 設定，不要寫進程式碼或 Git。

金鑰放在 Cloudflare Worker 的 **Settings → Variables and Secrets**（執行時期），不要放 Build 變數。

## 密鑰一覽

| 名稱 | 用途 | 未設定時 |
|---|---|---|
| `RELAY_TOKEN` | 固定 IP relay | 所有平台對外呼叫停用 |
| `COUPANG_ACCESS_KEY` | 酷澎 Wing Open API | 酷澎停用 |
| `COUPANG_SECRET_KEY` | 酷澎 HMAC | 酷澎停用 |
| `COUPANG_VENDOR_ID` | 酷澎 vendorId，例如 `A00012345` | 酷澎停用 |
| `MOMO_SUPPLIER_NO` | momo 供應商編號 | momo 維持停用 |
| `MOMO_ACCOUNT` | momo SCM 帳號 | momo 維持停用 |
| `MOMO_PASSWORD` | momo SCM 密碼 | momo 維持停用 |
| `MOMO_OTP_LAST3` | momo OTP 後三碼 | momo 維持停用 |
| `MOPLUS_API_TOKEN` | mo+ API token | mo+ 維持停用 |
| `MOPLUS_WEBHOOK_SECRET` | mo+ 新單通知驗證 | 通知端點回 503 |

`REVIEWER_PASSWORD` 仍是審核唯讀帳號，不能呼叫同步或平台狀態以外的寫入。平台狀態與同步只接受老闆通行碼 `QUOTE_ADMIN_PASSWORD`。

## 酷澎（已實作）

公開文件：

- 主機：`https://api-gateway.coupang.com`
- 台灣請求標頭：`X-MARKET: TW`，並帶 `X-Requested-By: <vendorId>`
- 簽章：`HMAC-SHA256(secret, datetime + METHOD + path + query)`，datetime 為 UTC `yyMMddTHHmmssZ`
- 訂單：`GET /v2/providers/openapi/apis/api/v5/vendors/{vendorId}/ordersheets`
- 日期：台灣用 `yyyy-mm-dd+08:00`，按天查詢最長 31 天，`nextToken` 分頁，每頁最多 50
- 狀態：`ACCEPT`、`INSTRUCT`、`DEPARTURE`、`DELIVERING`、`FINAL_DELIVERY`、`NONE_TRACKING`
- 商品：`GET /v2/providers/seller_api/apis/api/v1/marketplace/seller-products` 與 `.../seller-products/{sellerProductId}`
- 庫存：`GET /v2/providers/seller_api/apis/api/v1/marketplace/vendor-items/{vendorItemId}/inventories`

訂單列表本身沒有條碼。同步時會再查商品明細，用 `vendorItemId` 帶出 `barcode` 與 `externalVendorSku`。比對規則不變：有條碼先對條碼，條碼有填但對不到時不改用商品編號。

買家姓名、電話、地址、Email、通關碼不會寫入 D1。

### 啟用

1. 在 Wing 申請 Open API，並確認呼叫 IP 含 `201.79.109.43`。
2. 在 Worker 設定 `COUPANG_ACCESS_KEY`、`COUPANG_SECRET_KEY`、`COUPANG_VENDOR_ID`。`RELAY_TOKEN` 已存在即可。
3. 用老闆通行碼呼叫 `GET /api/coupang/status`，確認 `enabled: true`。
4. 手動同步：`POST /api/coupang/sync`。可選 JSON：`createdAtFrom`、`createdAtTo`、`status`。未帶日期時，同步台灣昨天到今天。
5. Cron 已寫在 `worker-api/wrangler.toml`：`20 * * * *`（UTC 每小時第 20 分）。金鑰未齊時 cron 直接略過。

### 端點

| 方法 | 路徑 | 權限 |
|---|---|---|
| GET | `/api/coupang/status` | 老闆 |
| GET | `/api/coupang/orders` | 老闆，即時查一頁，不寫入 |
| POST | `/api/coupang/sync` | 老闆，寫入 D1 |
| GET | `/api/coupang/products` | 老闆，唯讀 |
| GET | `/api/coupang/products/:sellerProductId` | 老闆，唯讀 |
| GET | `/api/coupang/inventory/:vendorItemId` | 老闆，唯讀 |

### 尚未用正式金鑰驗證的部分

這次沒有正式酷澎金鑰，也沒有從白名單 IP 打過正式 API。下列項目依公開文件實作，上線後要用真實回應再對一次：

- 台灣賣場回傳的 `currencyCode` 是否為 `TWD`
- 同一 `orderId` 若拆成多個 `shipmentBoxId`，目前以 `orderId` 當 `platformOrderNo`，後寫入的出貨單會覆蓋前一筆
- 商品明細的 `barcode` 是否就是公司內部品項條碼
- relay 實際回傳是原始 JSON 還是 `{ status, body }` 包裝

CGF 訂單依文件不會出現在 Open API，需在 Wing 查看。

## momo（僅骨架）

購物 SCM 基底網址是 `https://scmapi.momoshop.com.tw`，但 API 規格不公開。目前只提供：

- 連線器介面：`status` / `fetchOrders` / `mapToPlatformOrders` / `sync`
- `GET /api/momo/status`：固定 `enabled: false`，`specReady: false`
- 密鑰名稱如上表

**TODO：** 負責人從 momo 賣家後台下載規格後，再實作登入、拉單、對應與同步。不要猜測端點。對外呼叫仍須走 relay。

## mo+（僅骨架）

規格同樣不公開。目前只提供：

- `GET /api/moplus/status`：固定 `enabled: false`
- `POST /api/moplus/notifications`：mo+ 可把新單通知 POST 到這個網址。需帶 `X-Moplus-Webhook-Secret` 或 `Authorization: Bearer <secret>`。通過後只記錄長度與 SHA-256，不保存原文、不寫入訂單。

**TODO：** 規格到位後再驗證通知內容並轉成 `platform_orders`。

通知網址（部署後）：`https://didibox-api.adam-061.workers.dev/api/moplus/notifications`  
若已綁自訂網域，也可用 `https://api.didibox.cc/api/moplus/notifications`。

## 負責人需要提供

1. 酷澎 Wing 的 Access Key、Secret Key、Vendor ID，以及 IP 白名單是否已含 `201.79.109.43`
2. momo SCM API 規格，以及之後要設定的四個 momo 密鑰
3. mo+ API 規格、`MOPLUS_API_TOKEN`，以及自行產生的 `MOPLUS_WEBHOOK_SECRET`
4. 合併與部署由負責人決定。推 `main` 會觸發 Workers Builds
