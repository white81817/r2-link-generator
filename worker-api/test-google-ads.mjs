/**
 * Google Ads 端點測試
 *
 * 執行方式：
 *   GOOGLE_ADS_INGEST_TOKEN=xxx QUOTE_ADMIN_PASSWORD=yyy node test-google-ads.mjs
 *
 * 測試項目：
 *   1. POST /api/google-ads — 資料寫入（需 GOOGLE_ADS_INGEST_TOKEN）
 *   2. POST /api/google-ads — 錯誤通行碼被擋
 *   3. GET /api/google-ads — 資料讀取（需老闆通行碼）
 *   4. GET /api/google-ads — 非老闆被擋
 */

const API_BASE = process.env.API_BASE || 'https://didibox-api.wuage-tw.workers.dev';
const GOOGLE_ADS_TOKEN = process.env.GOOGLE_ADS_INGEST_TOKEN;
const OWNER_TOKEN = process.env.QUOTE_ADMIN_PASSWORD;

const UA = 'Mozilla/5.0 (GoogleAdsScript/1.0)';

async function request(method, path, body, headers = {}) {
  const opts = {
    method,
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': UA,
      'Origin': 'https://ads.google.com',
      ...headers,
    },
  };
  if (body) opts.body = JSON.stringify(body);
  const res = await fetch(API_BASE + path, opts);
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, json, text };
}

function assert(cond, msg) {
  if (!cond) throw new Error('Assertion failed: ' + msg);
}

async function testIngestWithValidToken() {
  console.log('\n[Test 1] POST /api/google-ads with valid token');
  const payload = {
    items: [
      {
        date: '2026-12-23',
        accountId: '123-456-7890',
        accountName: 'Test Account',
        campaignId: '111222333',
        campaignName: 'Test Campaign',
        cost: 1234.56,
        impressions: 10000,
        clicks: 500,
        conversions: 25.5,
        conversionValue: 5000.00,
      },
      {
        date: '2026-12-24',
        accountId: '123-456-7890',
        accountName: 'Test Account',
        campaignId: '111222333',
        campaignName: 'Test Campaign',
        cost: 2000.00,
        impressions: 15000,
        clicks: 750,
        conversions: 30,
        conversionValue: 7000.00,
      },
    ],
    uploadedBy: 'test-script',
  };
  const { status, json } = await request('POST', '/api/google-ads', payload, {
    'X-Google-Ads-Token': GOOGLE_ADS_TOKEN,
  });
  console.log('  Status:', status, '| Response:', JSON.stringify(json));
  assert(status === 200, 'Expected 200');
  assert(json && json.ok === true, 'Expected ok: true');
  assert(json.saved === 2, 'Expected saved: 2');
  console.log('  ✅ PASS');
}

async function testIngestWithInvalidToken() {
  console.log('\n[Test 2] POST /api/google-ads with invalid token');
  const payload = { items: [{ date: '2026-12-23', accountId: 'x', campaignId: 'y', cost: 100 }] };
  const { status, json } = await request('POST', '/api/google-ads', payload, {
    'X-Google-Ads-Token': 'wrong-token',
  });
  console.log('  Status:', status, '| Response:', JSON.stringify(json));
  assert(status === 401, 'Expected 401');
  assert(json && json.error, 'Expected error message');
  console.log('  ✅ PASS');
}

async function testReadWithOwnerToken() {
  console.log('\n[Test 3] GET /api/google-ads with owner token');
  const { status, json } = await request('GET', '/api/google-ads?month=2026-12', null, {
    'X-Perf-Token': OWNER_TOKEN,
  });
  console.log('  Status:', status, '| Response (truncated):', JSON.stringify(json).slice(0, 300));
  assert(status === 200, 'Expected 200');
  assert(json && json.month === '2026-12', 'Expected month: 2026-12');
  assert(json.totals && typeof json.totals.cost === 'number', 'Expected totals.cost');
  // 驗證剛才寫入的資料
  if (json.totals.cost > 0) {
    assert(json.totals.cost >= 3234, 'Expected total cost >= 3234');
    assert(json.campaigns && json.campaigns.length > 0, 'Expected campaigns');
  }
  console.log('  ✅ PASS');
}

async function testReadWithNonOwnerToken() {
  console.log('\n[Test 4] GET /api/google-ads with non-owner token');
  // 用一個假的 PM token（如果有的話測真的，沒有就用假的）
  const { status, json } = await request('GET', '/api/google-ads?month=2026-12', null, {
    'X-Perf-Token': 'some-pm-token-that-is-not-owner',
  });
  console.log('  Status:', status, '| Response:', JSON.stringify(json));
  assert(status === 401, 'Expected 401');
  assert(json && json.error, 'Expected error message');
  console.log('  ✅ PASS');
}

async function testIdempotentUpsert() {
  console.log('\n[Test 5] POST /api/google-ads idempotent upsert');
  // 重複寫入相同的 key，應該覆蓋而不是新增
  const payload = {
    items: [
      {
        date: '2026-12-23',
        accountId: '123-456-7890',
        campaignId: '111222333',
        campaignName: 'Test Campaign Updated',
        cost: 9999.99,
        impressions: 99999,
        clicks: 9999,
        conversions: 999,
        conversionValue: 99999,
      },
    ],
  };
  const { status, json } = await request('POST', '/api/google-ads', payload, {
    'X-Google-Ads-Token': GOOGLE_ADS_TOKEN,
  });
  console.log('  Status:', status, '| Response:', JSON.stringify(json));
  assert(status === 200, 'Expected 200');
  assert(json && json.saved === 1, 'Expected saved: 1');

  // 讀取確認被覆蓋
  const { json: readJson } = await request('GET', '/api/google-ads?month=2026-12', null, {
    'X-Perf-Token': OWNER_TOKEN,
  });
  const camp = (readJson.campaigns || []).find(c => c.campaignId === '111222333');
  // 因為是覆蓋，12/23 的資料應該是 9999.99，加上 12/24 的 2000
  console.log('  Total cost:', readJson.totals?.cost, '| Campaign:', camp?.cost);
  assert(readJson.totals && readJson.totals.cost >= 11999, 'Expected total cost >= 11999 (upsert worked)');
  console.log('  ✅ PASS');
}

async function main() {
  if (!GOOGLE_ADS_TOKEN || !OWNER_TOKEN) {
    console.error('請設定環境變數：');
    console.error('  GOOGLE_ADS_INGEST_TOKEN=xxx');
    console.error('  QUOTE_ADMIN_PASSWORD=yyy');
    process.exit(1);
  }

  console.log('=== Google Ads 端點測試 ===');
  console.log('API:', API_BASE);

  try {
    await testIngestWithValidToken();
    await testIngestWithInvalidToken();
    await testReadWithOwnerToken();
    await testReadWithNonOwnerToken();
    await testIdempotentUpsert();
    console.log('\n=== 全部測試通過 ===\n');
  } catch (e) {
    console.error('\n❌ 測試失敗:', e.message);
    process.exit(1);
  }
}

main();
