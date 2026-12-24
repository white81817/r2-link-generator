# Google Ads 腳本：推送廣告資料到 didibox 績效儀表板

這份腳本會從你的 Google Ads 帳號抓取廣告活動資料，推送到 didibox 的績效儀表板，讓你可以在同一個畫面看到 Meta 和 Google 的廣告成效。

## 設定步驟

### 步驟一：設定 Cloudflare Secret

請在 Cloudflare Workers 設定一組新的 **加密 Secret**：

1. 登入 [Cloudflare Dashboard](https://dash.cloudflare.com/)
2. 進入 Workers & Pages → `didibox-api`
3. 點選 Settings → Variables and Secrets
4. 在 **Secrets** 區塊（不是 Variables）點選「Add」，類型選 **Secret**（加密）：
   - **Type**: 選擇 **Secret**（加密，不是 Text）
   - **Variable name**: `GOOGLE_ADS_INGEST_TOKEN`
   - **Value**: 自己設定一組難猜的通行碼（例如用密碼產生器產生 32 位字串）
5. 按 Deploy 部署

> ⚠️ **必須選 Secret（加密）類型**，不要選 Text（純文字）。純文字變數會在下次部署時被清除。
> 
> ⚠️ 這組通行碼只用於 Google Ads 腳本上傳資料，跟老闆通行碼（QUOTE_ADMIN_PASSWORD）是分開的。

### 步驟二：在 Google Ads 建立腳本

1. 登入 [Google Ads](https://ads.google.com/)
2. 點選右上角的「工具與設定」（扳手圖示）
3. 在「大量操作」區塊點選「指令碼」
4. 點選「+」建立新腳本
5. 給腳本一個名稱（例如「didibox 績效同步」）
6. 把 `push-to-didibox.js` 的內容全部貼進去
7. **重要**：找到 `CONFIG` 區塊裡的 `TOKEN` 那一行，把 `'請換成你的通行碼'` 換成你在步驟一設定的 `GOOGLE_ADS_INGEST_TOKEN`

```javascript
var CONFIG = {
  TOKEN: '你的通行碼',  // ← 改這裡
  API_URL: 'https://api.didibox.cc/api/google-ads',
  ...
};
```

### 步驟三：授權腳本

1. 點選「預覽」按鈕
2. Google 會要求授權，請點選「允許」
3. 看 Log 有沒有錯誤訊息
4. 如果看到「推送成功！」就表示設定正確

### 步驟四：設定排程

1. 在腳本編輯器點選「排程」
2. 設定執行頻率為「每日」
3. 建議執行時間選「凌晨 2:00 ~ 4:00」（避開尖峰時段）
4. 儲存排程

## 腳本說明

- **資料範圍**：預設抓過去 30 天的資料
- **更新方式**：每次執行都會覆寫同日期的資料，所以重複執行是安全的
- **MCC 支援**：如果在 MCC（經理帳戶）執行，會自動迭代所有子帳號
- **幣別**：假設帳號設定為 TWD，資料會以台幣計算

## 在儀表板查看

設定完成後，到 [didibox 績效儀表板](https://didibox.cc/?tab=perf)：

1. 用老闆通行碼登入
2. 在「即時狀態」區塊會看到「Google Ads 廣告」區塊
3. 可以選擇月份查看不同時期的資料

## 疑難排解

### 錯誤：HTTP 401
通行碼不正確，請確認 `CONFIG.TOKEN` 和 Cloudflare 設定的 `GOOGLE_ADS_INGEST_TOKEN` 是否一致。

### 錯誤：HTTP 403 或 1010
Cloudflare 擋住了請求。這份腳本已經有加 User-Agent，如果還是被擋，請確認 Cloudflare 的安全規則沒有特別嚴格。

### 沒有資料
1. 確認帳號在過去 30 天有廣告活動
2. 確認廣告活動狀態不是「已移除」
3. 設定 `CONFIG.DEBUG = true` 查看詳細 log

### 在 MCC 執行時看不到某些帳號
確認 MCC 有該帳號的存取權限，且該帳號已連結到這個 MCC。

## 進階設定

如果需要調整行為，可以修改 `CONFIG` 區塊：

```javascript
var CONFIG = {
  TOKEN: '你的通行碼',
  API_URL: 'https://api.didibox.cc/api/google-ads',
  DAYS_BACK: 30,  // 改成 7 只抓一週、改成 60 抓兩個月
  DEBUG: false,   // 改成 true 會印出更多 log
};
```
