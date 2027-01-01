import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateQuoteToken,
  validateProductToken,
  validateReviewerToken,
  validateCatalogReadToken,
  validateOwnerToken,
  validatePerfToken,
} from '../worker-api/src/lib/auth.js';
import {
  stripPii,
  normalizeOrder,
  validateImportPayload,
  matchOrderItems,
  buildLookupFromItems,
} from '../worker-api/src/lib/platform-orders.js';
import {
  coupangConfigStatus,
  coupangDatetime,
  signCoupangRequest,
  buildCoupangOrdersQuery,
  listCoupangOrders,
} from '../worker-api/src/lib/coupang.js';
import { createHmac } from 'node:crypto';

const env = {
  QUOTE_ADMIN_PASSWORD: 'owner-secret',
  QUOTE_PASSWORD: 'quote-secret',
  PW_KAI: 'kai-pw',
  REVIEWER_PASSWORD: 'reviewer-secret',
};

test('審核通行碼只能當 reviewer，不能當內部或績效角色', () => {
  assert.equal(validateReviewerToken('reviewer-secret', env), 'reviewer');
  assert.equal(validateCatalogReadToken('reviewer-secret', env), 'reviewer');
  assert.equal(validateProductToken('reviewer-secret', env), null);
  assert.equal(validateQuoteToken('reviewer-secret', env), null);
  assert.equal(validateOwnerToken('reviewer-secret', env), null);
  assert.equal(validatePerfToken('reviewer-secret', env), null);
  assert.equal(validateOwnerToken('owner-secret', env), 'admin');
  assert.equal(validateOwnerToken('quote-secret', env), null);
});

test('未設定 REVIEWER_PASSWORD 時審核登入停用', () => {
  assert.equal(validateReviewerToken('reviewer-secret', { QUOTE_PASSWORD: 'x' }), null);
});

test('匯入資料會去掉買家個資欄位', () => {
  const cleaned = stripPii({
    shopName: 'SHANER',
    buyerName: '王小明',
    recipient: '王小明',
    phone: '0912345678',
    address: '台北市',
    nested: { email: 'a@b.c', tracking: 'ABC' },
  });
  assert.equal(cleaned.shopName, 'SHANER');
  assert.equal(cleaned.buyerName, undefined);
  assert.equal(cleaned.phone, undefined);
  assert.equal(cleaned.nested.email, undefined);
  assert.equal(cleaned.nested.tracking, 'ABC');
});

test('匯入 payload 驗證平台與訂單號', () => {
  assert.equal(validateImportPayload({ orders: [{ platform: 'shopee', platformOrderNo: 'A1' }] }), '');
  assert.ok(validateImportPayload({}));
  assert.ok(validateImportPayload({ orders: [{ platform: 'unknown', platformOrderNo: 'A1' }] }));
  const order = normalizeOrder({
    platformOrderNo: 'A1',
    buyerName: '不該留下',
    items: [{ barcode: 'BC1', productCode: 'SH0S000100', qty: 2 }],
  }, 'shopee');
  assert.equal(order.platform, 'shopee');
  assert.equal(order.items[0].qty, 2);
});

test('商品對應：有條碼先對條碼，對不到不改用貨號', () => {
  const lookup = buildLookupFromItems({
    BC1: { barcode: 'BC1', code: 'SH0S000100', style: '紅', size: 'F' },
    'SH0S000200#1': { barcode: '', code: 'SH0S000200', style: 'F', size: 'F' },
  });
  const matched = matchOrderItems([
    { barcode: 'BC1', productCode: 'SH0S000999', name: '對到條碼' },
    { barcode: 'MISSING', productCode: 'SH0S000200', name: '條碼對不到' },
    { barcode: '', productCode: 'SH0S000200', name: '沒條碼用貨號' },
    { barcode: '', productCode: 'NOPE', name: '都對不到' },
  ], lookup);
  assert.equal(matched[0].matchStatus, 'matched');
  assert.equal(matched[0].matchVia, '品項條碼');
  assert.equal(matched[1].matchStatus, 'unmatched');
  assert.equal(matched[1].matchReason, '找不到品項條碼');
  assert.equal(matched[2].matchStatus, 'matched');
  assert.equal(matched[2].matchedCode, 'SH0S000200');
  assert.equal(matched[3].matchStatus, 'unmatched');
});

test('酷澎 HMAC 簽章符合 datetime+method+path+query', async () => {
  const datetime = '270101T010203Z';
  const path = '/v2/providers/openapi/apis/api/v5/vendors/A00012345/ordersheets';
  const query = 'createdAtFrom=2027-01-01%2B08%3A00&createdAtTo=2027-01-02%2B08%3A00&status=INSTRUCT';
  const signed = await signCoupangRequest({
    method: 'GET', path, query, secretKey: 'secret', accessKey: 'access', datetime,
  });
  const expected = createHmac('sha256', 'secret').update(datetime + 'GET' + path + query).digest('hex');
  assert.equal(signed.signature, expected);
  assert.match(signed.authorization, /CEA algorithm=HmacSHA256, access-key=access/);
  assert.equal(coupangDatetime(new Date('2027-01-01T01:02:03Z')), '270101T010203Z');
});

test('酷澎查詢字串使用台灣時區日期格式', () => {
  const q = buildCoupangOrdersQuery({
    createdAtFrom: '2027-01-01+08:00',
    createdAtTo: '2027-01-02+08:00',
    status: 'ACCEPT',
    maxPerPage: 20,
  });
  assert.match(q, /createdAtFrom=2027-01-01%2B08%3A00/);
  assert.match(q, /status=ACCEPT/);
});

test('沒有酷澎金鑰時安全停用，不會呼叫 relay', async () => {
  const status = coupangConfigStatus({});
  assert.equal(status.enabled, false);
  let called = false;
  const result = await listCoupangOrders({}, {
    createdAtFrom: '2027-01-01+08:00',
    createdAtTo: '2027-01-02+08:00',
    status: 'INSTRUCT',
  }, async () => { called = true; return new Response('{}'); });
  assert.equal(result.disabled, true);
  assert.equal(called, false);
});

test('有金鑰時經 relay 送出已簽章請求', async () => {
  let captured;
  const result = await listCoupangOrders({
    COUPANG_ACCESS_KEY: 'ak',
    COUPANG_SECRET_KEY: 'sk',
    COUPANG_VENDOR_ID: 'A00012345',
    RELAY_TOKEN: 'relay-secret',
  }, {
    createdAtFrom: '2027-01-01+08:00',
    createdAtTo: '2027-01-02+08:00',
    status: 'INSTRUCT',
  }, async (url, opt) => {
    captured = { url, opt, body: JSON.parse(opt.body) };
    return new Response(JSON.stringify({ code: 200, data: [] }), { status: 200 });
  });
  assert.equal(result.ok, true);
  assert.equal(captured.url, 'https://relay.migee.io/agent/proxy');
  assert.equal(captured.opt.headers.authorization, 'Bearer relay-secret');
  assert.match(captured.body.url, /api-gateway\.coupang\.com/);
  assert.match(captured.body.headers.Authorization, /signature=/);
  assert.equal(captured.body.headers['X-MARKET'], 'TW');
});
