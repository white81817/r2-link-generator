# 訂單配貨／出貨規劃

這是內部規劃功能。不會改任何平台的訂單狀態，也不會呼叫平台出貨或付款 API。

## 庫存來源

配貨使用共用商品庫品項索引 `product:items` 的 **`usaleStock`**。

- 這是每日 USALE／ERP 同步寫入的可用庫存：`POST /api/products/sync-stock` 只更新 `usaleStock` / `usaleSalesMode`。
- 可編輯的 `stock` 是上架要送出的數量，不是倉庫現況，配貨不採用。
- `/api/cache` 是通用暫存，不是庫存帳。
- 績效快照是月報用的庫存金額，不是即時可出貨量。
- 品項還沒同步過 `usaleStock` 時，配貨視為 0。

安全庫存存在 D1 `allocation_settings`，可設全部商品一個數字，或依品項條碼個別設定。有個別設定時以個別為準，否則用全部商品的數字。可用量 = max(0, usaleStock − 安全庫存)。

## 配貨規則

1. 只處理仍需出貨的訂單。狀態或出貨狀態含「取消／取消中／已出貨／完成」等字樣的不列入。
2. 先比平台優先級（數字越小越優先，允許並列），再比下單時間由早到晚。
3. 任一品項未對應商品庫 → **待比對**，整張略過，不扣庫存。
4. 已對應但可用量不足 → **缺貨**，列出不足的 SKU 與數量，整張不預留。
5. 全部品項都夠 → **可出貨**，依序扣庫存。
6. 同一批輸入重跑會得到相同結果。最近一次結果存在 D1。

商品比對沿用既有規則：有條碼先對條碼；條碼有填但對不到時，不改用商品編號。

## 權限

- 讀取結果與設定：內部通行碼或審核唯讀帳號（`X-Quote-Token`）。
- 重跑配貨、改設定：僅老闆通行碼。
- CORS 維持既有白名單，含 `https://didibox.cc`。

## D1

資料庫仍是 `didibox-orders`。新表見 `worker-api/migrations/0002_order_allocation.sql`。

`wrangler deploy` 不會自動套用 migration。合併後請手動：

```bash
cd worker-api
npx wrangler d1 migrations apply didibox-orders --remote
```

程式在第一次使用時也會 `CREATE TABLE IF NOT EXISTS`，避免漏套用時整頁不能用。

## 端點

| 方法 | 路徑 | 權限 |
|---|---|---|
| GET | `/api/allocation/settings` | 內部或審核 |
| PUT | `/api/allocation/settings` | 老闆 |
| GET | `/api/allocation/latest` | 內部或審核 |
| POST | `/api/allocation/run` | 老闆 |
| GET | `/api/allocation/picking.csv` | 內部或審核 |

前端分頁：`?tab=alloc`（配貨出貨）。
