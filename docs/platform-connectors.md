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
| `MOMO_OTP_SERIAL` | momo OTP 完整序號。程式只取後三碼 | 若也沒有 `MOMO_OTP_LAST3`，momo 維持未設定 |
| `MOMO_OTP_LAST3` | 可選。若已知道後三碼，用這個覆蓋序號推導結果 | 沒設時改從 `MOMO_OTP_SERIAL` 取後三碼 |
| `MOPLUS_API_TOKEN_1` | 第一家 mo+ 店的 JWT | 這家店不同步 |
| `MOPLUS_SHOP_NAME_1` | 可選。第一家店名。正式環境用 `ColorFan`；未設時顯示「mo+ 店1」 | 使用預設店名 |
| `MOPLUS_API_TOKEN_2` | 第二家 mo+ 店的 JWT | 這家店不同步 |
| `MOPLUS_SHOP_NAME_2` | 可選。第二家店名。正式環境用 `SHANER`；未設時顯示「mo+ 店2」 | 使用預設店名 |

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

relay 實測回傳 `{ status, headers, body }`，`body` 是字串。酷澎這次經 relay 拿到的是 HTTP 200 的 HTML 頁（`Sorry! Access denied`，Akamai）。客戶端會把 HTML 或非 JSON 當成存取錯誤，不會拿去解析訂單。

### 尚未用正式回應驗證的部分

下列項目仍依公開文件實作，酷澎 JSON 訂單回來後要再對一次：

- 台灣賣場回傳的 `currencyCode` 是否為 `TWD`
- 同一 `orderId` 若拆成多個 `shipmentBoxId`，同步會先合併品項、金額與物流單號，再寫成一筆訂單
- 商品明細的 `barcode` 是否就是公司內部品項條碼

CGF 訂單依文件不會出現在 Open API，需在 Wing 查看。

## momo（僅骨架）

購物 SCM 基底網址是 `https://scmapi.momoshop.com.tw`，但 API 規格不公開。目前只提供：

- 連線器介面：`status` / `fetchOrders` / `mapToPlatformOrders` / `sync`
- `GET /api/momo/status`：固定 `enabled: false`，`specReady: false`
- 登入需要 OTP 序號的**後三碼**。把完整序號放進 `MOMO_OTP_SERIAL`，程式只取最後三個字元。若已經知道後三碼，可另設 `MOMO_OTP_LAST3`，它會覆蓋序號推導結果。狀態回應只說明 OTP 是否已設定，不回傳序號或後三碼。

**TODO：** 負責人從 momo 賣家後台下載規格後，再實作登入、拉單、對應與同步。不要猜測端點。對外呼叫仍須走 relay。

## mo+（已依規格 v0.12.0 實作訂單查詢）

規格：momo 店+後台管理系統 - 廠商 API v0.12.0。

- 主機：`https://api3p.momo.com.tw`
- 驗證：`Authorization: Bearer <該店 TOKEN>`
- 訂單查詢：`POST /VendorApi/OrderQuery`
- 每頁最少 100、最多 10000。同步固定每頁 100，`pageIndex` 從 1 開始
- 日期格式 `yyyy/MM/dd`，起迄最大區間 30 日
- 同步預設用 `queryDateType=OrderDate`、`orderStatus=All`、`deliveryType=All`、`storeDeliveryType=All`、`orderChangeAddrStatus=All`，區間為台灣今天往前共 30 日
- `deliveryType` 為 `All` 時，正式 API 仍要求 `storeDeliveryType`。漏送會回 `查詢所有配送類型時，storeDeliveryType不可為null`
- 回應的 `errorMessage` 只要不是空字串，這次同步就算失敗，並寫進該店 sync log

查詢條件 `orderStatus` 的完整清單：

| 代碼 | 規格文字 |
|---|---|
| `All` | 全部 |
| `Unpaid` | 未付款 |
| `NotShipped` | 未出貨(未印單) |
| `NotRecycled` | 未回收 |
| `Printed` | 已印單 |
| `Shipping` | 配送中 |
| `DoneDelivery` | 配送結束 |
| `AbnormalDelivery` | 配送異常 |
| `OrderCancelled` | 取消訂單 |
| `ReturnCancelled` | 取消退貨 |
| `RecycleConfirmed` | 回收確認 |

回應裡的 `itemStatus` / `shipStatus` 是中文。規格範例是「訂單接獲(未付款)」。正式查詢還看過：出貨通知(已付款)、配送結束、通知退貨、客戶取消、出貨確認。同步會把同一訂單各品項的狀態去重後寫入 `status` 與 `shipStatus`。

經 relay 實測，兩家店的 OrderQuery 都能查到訂單。最近 7 日店 1 回 15 筆、店 2 回 4 筆。

品項用 `entpGoodsNo`（商品原廠編號）當商品編號。規格的訂單查詢沒有條碼欄；若之後回應帶了條碼，仍先對條碼，條碼有填但對不到時不改用商品編號。`goodsType` 為「運費」的列不寫進品項。

訂購人姓名、收件人姓名、地址、客戶編號、IVR、更換地址不會寫入 D1。

同步路徑只呼叫 `OrderQuery`。不出貨確認、不改商品、價格或庫存。

兩家店用編號 secret，不要再設 `MOPLUS_SHOPS`：

- 店 1：`MOPLUS_API_TOKEN_1`，可選 `MOPLUS_SHOP_NAME_1`，`shopId` 為 `1`
- 店 2：`MOPLUS_API_TOKEN_2`，可選 `MOPLUS_SHOP_NAME_2`，`shopId` 為 `2`

只設其中一家時，只同步那一家。狀態 API 不回傳 token。

### 啟用

1. 在店+後台申請 API，並確認呼叫 IP 含 `201.79.109.43`。
2. 設定 `MOPLUS_API_TOKEN_1`、`MOPLUS_API_TOKEN_2`，店名設 `MOPLUS_SHOP_NAME_1=ColorFan`、`MOPLUS_SHOP_NAME_2=SHANER`。`RELAY_TOKEN` 已存在即可。
3. 用老闆通行碼呼叫 `GET /api/moplus/status`，確認已設定的店 `enabled: true`。
4. 手動同步：`POST /api/moplus/sync`。可選 JSON：`shopId`（`1` 或 `2`）、`fromDate`、`toDate`、`orderStatus`、`queryDateType`。
5. Cron 與酷澎共用 `20 * * * *`。token 或 relay 未設時，mo+ cron 直接略過。每家店各寫一筆 sync log。

### 回呼

規格寫明：若使用 CALL BACK URL，mo+ 會用同一把 TOKEN 回傳資料，驗證 TOKEN 相同即可。

- `POST /api/moplus/notifications`：用 Bearer token 對到是哪一家店
- `POST /api/moplus/notifications/1` 或 `/2`：路徑指定店家，並核對該店 token

規格沒有定義回呼 JSON 欄位。若內容含 `listOrder` 或單筆 `orderNo`，會依訂單查詢的形狀寫入；否則只接受通知、不寫入訂單。

通知網址（部署後）：

`https://didibox-api.adam-061.workers.dev/api/moplus/notifications/1`

若已綁自訂網域，也可用 `https://api.didibox.cc/api/moplus/notifications/1`。

## 負責人需要提供

1. 酷澎 Wing 的 Access Key、Secret Key、Vendor ID，以及 IP 白名單是否已含 `201.79.109.43`
2. momo SCM API 規格、供應商編號、帳號、密碼，以及 OTP 完整序號（`MOMO_OTP_SERIAL`）
3. 兩家 mo+ 的 API token，以及可選店名；IP 白名單需含 `201.79.109.43`
4. 合併與部署由負責人決定。推 `main` 會觸發 Workers Builds
