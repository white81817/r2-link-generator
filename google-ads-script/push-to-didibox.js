/**
 * Google Ads Script：將廣告資料推送到 didibox 績效儀表板
 * 
 * 設定方式：
 * 1. 將這份腳本貼到 Google Ads → 工具與設定 → 大量操作 → 指令碼
 * 2. 把下方 CONFIG.TOKEN 換成你的通行碼（在 Cloudflare 設定的 GOOGLE_ADS_INGEST_TOKEN）
 * 3. 設定每日自動執行（建議凌晨 2~4 點）
 * 
 * 這份腳本會自動偵測執行環境：
 * - 在單一帳號執行：只抓該帳號的資料
 * - 在 MCC 執行：迭代所有子帳號
 */

// ═══════════════════════════════════════════════════════════════════════════
// ★★★ 請在下方填入你的通行碼 ★★★
// ═══════════════════════════════════════════════════════════════════════════
var CONFIG = {
  TOKEN: '請換成你的通行碼',  // ← 在 Cloudflare 設定的 GOOGLE_ADS_INGEST_TOKEN
  API_URL: 'https://didibox-api.wuage-tw.workers.dev/api/google-ads',
  DAYS_BACK: 30,  // 抓過去幾天的資料（會覆寫同日期資料，所以重跑是安全的）
  DEBUG: false,   // 設成 true 會印出更多 log（排查問題用）
};
// ═══════════════════════════════════════════════════════════════════════════

function main() {
  if (CONFIG.TOKEN === '請換成你的通行碼') {
    Logger.log('錯誤：請先設定 CONFIG.TOKEN 為你的通行碼');
    return;
  }

  // 偵測執行環境：MCC 或單一帳號
  if (typeof AdsManagerApp !== 'undefined') {
    runAsMcc();
  } else {
    runAsSingleAccount();
  }
}

function runAsSingleAccount() {
  Logger.log('以單一帳號模式執行');
  var data = collectAccountData();
  if (data.length > 0) {
    pushToApi(data);
  } else {
    Logger.log('此帳號沒有廣告活動資料');
  }
}

function runAsMcc() {
  Logger.log('以 MCC 模式執行，將迭代所有子帳號');
  var allData = [];
  
  var accountIterator = AdsManagerApp.accounts().get();
  var accountCount = 0;
  
  while (accountIterator.hasNext()) {
    var account = accountIterator.next();
    AdsManagerApp.select(account);
    accountCount++;
    
    Logger.log('處理帳號: ' + account.getName() + ' (' + account.getCustomerId() + ')');
    
    try {
      var data = collectAccountData();
      if (data.length > 0) {
        allData = allData.concat(data);
      }
    } catch (e) {
      Logger.log('帳號 ' + account.getCustomerId() + ' 發生錯誤: ' + e.message);
    }
  }
  
  Logger.log('共處理 ' + accountCount + ' 個帳號，收集 ' + allData.length + ' 筆資料');
  
  if (allData.length > 0) {
    pushToApi(allData);
  }
}

function collectAccountData() {
  var customerId = AdsApp.currentAccount().getCustomerId();
  var accountName = AdsApp.currentAccount().getName();
  
  // 計算日期範圍
  var today = new Date();
  var startDate = new Date(today.getTime() - CONFIG.DAYS_BACK * 24 * 60 * 60 * 1000);
  
  var dateFrom = Utilities.formatDate(startDate, AdsApp.currentAccount().getTimeZone(), 'yyyyMMdd');
  var dateTo = Utilities.formatDate(today, AdsApp.currentAccount().getTimeZone(), 'yyyyMMdd');
  
  // 使用 GAQL 查詢（效能比 Report API 好）
  var query = 'SELECT ' +
    'segments.date, ' +
    'campaign.id, ' +
    'campaign.name, ' +
    'metrics.cost_micros, ' +
    'metrics.impressions, ' +
    'metrics.clicks, ' +
    'metrics.conversions, ' +
    'metrics.conversions_value ' +
    'FROM campaign ' +
    'WHERE segments.date BETWEEN "' + formatDateForGaql(startDate) + '" AND "' + formatDateForGaql(today) + '" ' +
    'AND campaign.status != "REMOVED"';
  
  if (CONFIG.DEBUG) {
    Logger.log('GAQL: ' + query);
  }
  
  var rows = AdsApp.search(query);
  var data = [];
  
  while (rows.hasNext()) {
    var row = rows.next();
    
    // cost_micros 是微元（1/1,000,000），轉成 TWD
    // Google Ads 帳號通常已設為 TWD，若是美金帳號會需要另外處理
    var costTwd = row.metrics.costMicros / 1000000;
    
    data.push({
      date: row.segments.date.replace(/-/g, '-'),  // YYYY-MM-DD 格式
      accountId: customerId,
      accountName: accountName,
      campaignId: row.campaign.id.toString(),
      campaignName: row.campaign.name,
      cost: Math.round(costTwd * 100) / 100,  // 保留兩位小數
      impressions: parseInt(row.metrics.impressions, 10) || 0,
      clicks: parseInt(row.metrics.clicks, 10) || 0,
      conversions: parseFloat(row.metrics.conversions) || 0,
      conversionValue: Math.round((parseFloat(row.metrics.conversionsValue) || 0) * 100) / 100,
    });
  }
  
  Logger.log('帳號 ' + customerId + ' 收集到 ' + data.length + ' 筆資料');
  return data;
}

function formatDateForGaql(date) {
  return Utilities.formatDate(date, AdsApp.currentAccount().getTimeZone(), 'yyyy-MM-dd');
}

function pushToApi(data) {
  Logger.log('準備推送 ' + data.length + ' 筆資料到 didibox API');
  
  var payload = {
    items: data,
    uploadedBy: 'Google Ads Script',
    uploadedAt: new Date().toISOString(),
  };
  
  var options = {
    method: 'POST',
    contentType: 'application/json',
    payload: JSON.stringify(payload),
    headers: {
      'X-Google-Ads-Token': CONFIG.TOKEN,
      // Cloudflare 會擋沒有 User-Agent 的請求（error 1010）
      'User-Agent': 'Mozilla/5.0 (GoogleAdsScript/1.0)',
      'Origin': 'https://ads.google.com',
    },
    muteHttpExceptions: true,
  };
  
  if (CONFIG.DEBUG) {
    Logger.log('Request payload: ' + JSON.stringify(payload).substring(0, 500) + '...');
  }
  
  try {
    var response = UrlFetchApp.fetch(CONFIG.API_URL, options);
    var code = response.getResponseCode();
    var body = response.getContentText();
    
    if (code === 200) {
      var result = JSON.parse(body);
      Logger.log('推送成功！儲存 ' + (result.saved || data.length) + ' 筆資料');
      if (result.message) Logger.log('API 回應: ' + result.message);
    } else {
      Logger.log('推送失敗！HTTP ' + code + ': ' + body);
    }
  } catch (e) {
    Logger.log('推送發生錯誤: ' + e.message);
  }
}
