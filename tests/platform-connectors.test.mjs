import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  buildCoupangOrdersQuery,
  coupangConfigStatus,
  defaultCoupangSyncRange,
  listAllCoupangOrders,
} from '../worker-api/src/lib/coupang.js';
import { mapCoupangOrdersheet, mergeCoupangShipments, runCoupangCron, syncCoupangOrders } from '../worker-api/src/lib/coupang-sync.js';
import {
  momoConfigStatus,
  momoOtpLast3,
} from '../worker-api/src/lib/connectors.js';
import {
  buildMoplusOrderQuery,
  listAllMoplusOrders,
  moplusConfigStatus,
  verifyMoplusCallback,
} from '../worker-api/src/lib/moplus.js';
import { mapMoplusOrder, runMoplusCron, syncMoplusShops } from '../worker-api/src/lib/moplus-sync.js';
import { buildLookupFromItems, matchOrderItems } from '../worker-api/src/lib/platform-orders.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/coupang-ordersheets.json', import.meta.url), 'utf8'));
const moplusFixture = JSON.parse(readFileSync(new URL('./fixtures/moplus-order-query.json', import.meta.url), 'utf8'));

const coupangEnv = {
  COUPANG_ACCESS_KEY: 'ak',
  COUPANG_SECRET_KEY: 'sk',
  COUPANG_VENDOR_ID: 'A00012345',
  RELAY_TOKEN: 'relay-secret',
};

function fakeDb() {
  const orders = new Map();
  const items = [];
  const logs = [];
  let nextId = 1;
  return {
    orders,
    items,
    logs,
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async run() {
              if (sql.includes('INSERT INTO platform_orders')) {
                const key = `${args[0]}:${args[3]}`;
                const prev = orders.get(key);
                orders.set(key, { id: prev ? prev.id : nextId++, platform: args[0], shopId: args[1], shopName: args[2], platformOrderNo: args[3], status: args[10] });
              } else if (sql.includes('DELETE FROM platform_order_items')) {
                for (let i = items.length - 1; i >= 0; i--) {
                  if (items[i].orderId === args[0]) items.splice(i, 1);
                }
              } else if (sql.includes('INSERT INTO platform_order_items')) {
                items.push({
                  orderId: args[0],
                  barcode: args[6],
                  productCode: args[5],
                  matchStatus: args[19],
                  matchedCode: args[14],
                });
              } else if (sql.includes('INSERT INTO platform_order_sync_log')) {
                logs.push({ platform: args[0], source: args[1], upserted: args[5], error: args[8], actor: args[9] });
              }
              return { success: true };
            },
            async first() {
              if (sql.includes('SELECT id FROM platform_orders')) {
                const hit = [...orders.values()].find((row) => row.platform === args[0] && row.platformOrderNo === args[1]);
                return hit ? { id: hit.id } : null;
              }
              return null;
            },
          };
        },
      };
    },
  };
}

test('酷澎預設同步區間使用台灣日期與 +08:00', () => {
  const range = defaultCoupangSyncRange(new Date('2027-01-01T16:00:00Z'));
  assert.equal(range.createdAtFrom, '2027-01-01+08:00');
  assert.equal(range.createdAtTo, '2027-01-02+08:00');
  const q = buildCoupangOrdersQuery({ ...range, status: 'ACCEPT', nextToken: '4485' });
  assert.match(q, /createdAtFrom=2027-01-01%2B08%3A00/);
  assert.match(q, /nextToken=4485/);
});

test('酷澎 ordersheet 對成 platform_orders，且不留下買家個資', () => {
  const catalog = new Map([
    ['3242596358', { barcode: 'BC-BLACK', externalVendorSku: 'SH0S000400', itemName: '黑色' }],
  ]);
  const order = mapCoupangOrdersheet(fixture.data[0], { vendorId: 'A00012345', catalogByVendorItemId: catalog });
  assert.equal(order.platform, 'coupang');
  assert.equal(order.platformOrderNo, '22000009546234');
  assert.equal(order.source, 'coupang-api');
  assert.equal(order.shopName, '迪品酷澎店');
  assert.equal(order.trackingNo, '340010913442');
  assert.equal(order.amount, 597);
  assert.equal(order.items[0].barcode, 'BC-BLACK');
  assert.equal(order.items[0].productCode, 'SH0S000400');
  assert.equal(order.items[0].qty, 2);
  assert.equal(order.items[1].barcode, '');
  assert.equal(order.extra.shipmentBoxId, '642538970000000001');
  assert.equal(order.extra.receiver, undefined);
  assert.equal(JSON.stringify(order).includes('測試買家'), false);
  assert.equal(JSON.stringify(order).includes('不該保存的地址'), false);
});

test('酷澎品項比對維持有條碼先對條碼', () => {
  const catalog = new Map([
    ['3242596358', { barcode: 'BC-BLACK', externalVendorSku: 'SH0S000400' }],
    ['3242596359', { barcode: 'MISSING', externalVendorSku: 'SH0S000500' }],
  ]);
  const order = mapCoupangOrdersheet(fixture.data[0], { vendorId: 'A00012345', catalogByVendorItemId: catalog });
  const lookup = buildLookupFromItems({
    'BC-BLACK': { barcode: 'BC-BLACK', code: 'SH0S000400', style: '黑', size: 'F' },
    'SH0S000500#1': { barcode: '', code: 'SH0S000500', style: '白', size: 'F' },
  });
  const matched = matchOrderItems(order.items, lookup);
  assert.equal(matched[0].matchStatus, 'matched');
  assert.equal(matched[0].matchVia, '品項條碼');
  assert.equal(matched[1].matchStatus, 'unmatched');
  assert.equal(matched[1].matchReason, '找不到品項條碼');
});

test('酷澎訂單分頁會跟著 nextToken 抓完', async () => {
  const pages = [];
  const result = await listAllCoupangOrders(coupangEnv, {
    createdAtFrom: '2027-01-01+08:00',
    createdAtTo: '2027-01-02+08:00',
    status: 'INSTRUCT',
  }, async (_url, opt) => {
    const body = JSON.parse(opt.body);
    pages.push(body.url);
    if (body.url.includes('nextToken=page2')) {
      return new Response(JSON.stringify({ code: 200, data: [{ orderId: 2 }], nextToken: '' }), { status: 200 });
    }
    return new Response(JSON.stringify({ code: 200, data: [{ orderId: 1 }], nextToken: 'page2' }), { status: 200 });
  });
  assert.equal(result.ok, true);
  assert.equal(result.pages, 2);
  assert.deepEqual(result.sheets.map((row) => row.orderId), [1, 2]);
  assert.equal(pages.length, 2);
  assert.match(pages[0], /api-gateway\.coupang\.com/);
});

test('酷澎同步會 upsert 並寫入 sync log', async () => {
  const db = fakeDb();
  const env = {
    ...coupangEnv,
    CACHE: {
      async get() {
        return JSON.stringify({
          'BC-BLACK': { barcode: 'BC-BLACK', code: 'SH0S000400', style: '黑', size: 'F' },
        });
      },
    },
  };
  const result = await syncCoupangOrders(env, db, {
    createdAtFrom: '2027-01-01+08:00',
    createdAtTo: '2027-01-02+08:00',
    status: 'INSTRUCT',
    actor: 'tester',
    fetchImpl: async (_url, opt) => {
      const target = JSON.parse(opt.body).url;
      if (target.includes('/ordersheets')) {
        return new Response(JSON.stringify(fixture), { status: 200 });
      }
      if (target.includes('/seller-products/80240831')) {
        return new Response(JSON.stringify({
          code: 'SUCCESS',
          data: { items: [{ vendorItemId: 3242596358, barcode: 'BC-BLACK', externalVendorSku: 'SH0S000400' }] },
        }), { status: 200 });
      }
      if (target.includes('/seller-products/80240832')) {
        return new Response(JSON.stringify({
          code: 'SUCCESS',
          data: { items: [{ vendorItemId: 3242596359, barcode: '', externalVendorSku: 'SH0S000500' }] },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: target }), { status: 404 });
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.upserted, 1);
  assert.equal(db.orders.size, 1);
  assert.equal(db.items.length, 2);
  assert.equal(db.items[0].matchStatus, 'matched');
  assert.equal(db.logs.length, 1);
  assert.equal(db.logs[0].platform, 'coupang');
  assert.equal(db.logs[0].actor, 'tester');
});

test('酷澎金鑰未齊時 cron 直接略過', async () => {
  assert.equal(coupangConfigStatus({}).enabled, false);
  let called = false;
  const result = await runCoupangCron({}, null, async () => { called = true; return new Response('{}'); });
  assert.equal(result.skipped, true);
  assert.equal(called, false);
});

test('同一 orderId 的多張出貨單會合併，不會互相覆蓋', () => {
  const first = fixture.data[0];
  const second = {
    ...first,
    shipmentBoxId: '642538970000000002',
    invoiceNumber: 'TRACK-2',
    orderItems: [{
      ...first.orderItems[0],
      sequenceNo: '001',
      vendorItemId: 3242596359,
      vendorItemName: '收納箱, 白色',
      shippingCount: 1,
      orderPrice: { currencyCode: 'TWD', units: 199, nanos: 0 },
    }],
  };
  const merged = mergeCoupangShipments([first, second]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].orderItems.length, first.orderItems.length + 1);
  const order = mapCoupangOrdersheet(merged[0], { vendorId: 'A00012345' });
  assert.equal(order.platformOrderNo, String(first.orderId));
  assert.equal(order.items.length, first.orderItems.length + 1);
  assert.match(order.sourceOrderNo, /642538970000000001/);
  assert.match(order.sourceOrderNo, /642538970000000002/);
  assert.deepEqual(order.extra.shipmentBoxIds, ['642538970000000001', '642538970000000002']);
});

test('酷澎分頁超過上限時同步不算成功', async () => {
  let calls = 0;
  const result = await listAllCoupangOrders(coupangEnv, {
    createdAtFrom: '2027-01-01+08:00',
    createdAtTo: '2027-01-02+08:00',
    status: 'INSTRUCT',
  }, async () => {
    calls += 1;
    return new Response(JSON.stringify({ code: 200, data: [{ orderId: calls }], nextToken: 'more' }), { status: 200 });
  });
  assert.equal(result.ok, false);
  assert.equal(result.truncated, true);
  assert.equal(result.pages, 40);
  assert.equal(calls, 40);
  assert.match(result.error, /未完成/);
});

test('momo 可用完整 OTP 序號，後三碼只在程式內取出', () => {
  assert.equal(momoOtpLast3({ MOMO_OTP_SERIAL: 'AB12 345678' }), '678');
  assert.equal(momoOtpLast3({ MOMO_OTP_SERIAL: '999111', MOMO_OTP_LAST3: '222' }), '222');
  const fromSerial = momoConfigStatus({
    MOMO_SUPPLIER_NO: '1',
    MOMO_ACCOUNT: 'a',
    MOMO_PASSWORD: 'p',
    MOMO_OTP_SERIAL: 'SERIAL-678',
    RELAY_TOKEN: 'r',
  });
  assert.equal(fromSerial.configured, true);
  assert.equal(fromSerial.otpSource, 'MOMO_OTP_SERIAL');
  assert.equal(fromSerial.enabled, false);
  assert.equal(JSON.stringify(fromSerial).includes('678'), false);
  const missing = momoConfigStatus({
    MOMO_SUPPLIER_NO: '1',
    MOMO_ACCOUNT: 'a',
    MOMO_PASSWORD: 'p',
    RELAY_TOKEN: 'r',
  });
  assert.equal(missing.configured, false);
  assert.ok(missing.missing.includes('MOMO_OTP_SERIAL'));
});

const moplusEnv = {
  RELAY_TOKEN: 'relay-secret',
  MOPLUS_API_TOKEN_1: 'token-shop-1',
  MOPLUS_API_TOKEN_2: 'token-shop-2',
  MOPLUS_SHOP_NAME_1: '店A',
  MOPLUS_SHOP_NAME_2: '店B',
  CACHE: {
    async get() {
      return JSON.stringify({
        '發-v 領蕾絲洋裝上衣-白#1': { barcode: '', code: '發-v 領蕾絲洋裝上衣-白', style: '白色', size: 'FREE' },
      });
    },
  },
};

test('mo+ 兩家店各自有狀態，且狀態不回傳 token', () => {
  const status = moplusConfigStatus(moplusEnv);
  assert.equal(status.enabled, true);
  assert.equal(status.shopCount, 2);
  assert.equal(status.shops[0].shopName, '店A');
  assert.equal(status.shops[1].shopId, '2');
  const dumped = JSON.stringify(status);
  assert.equal(dumped.includes('token-shop-1'), false);
  assert.equal(dumped.includes('token-shop-2'), false);
  const empty = moplusConfigStatus({});
  assert.equal(empty.enabled, false);
  assert.ok(empty.missing.includes('MOPLUS_API_TOKEN_1'));
});

test('mo+ 查詢區間不可超過 30 日，且請求只打 OrderQuery', () => {
  const bad = buildMoplusOrderQuery({ fromDate: '2027/01/01', toDate: '2027/02/01' });
  assert.match(bad.error, /30/);
  const ok = buildMoplusOrderQuery({ fromDate: '2027-01-01', toDate: '2027/01/30' });
  assert.equal(ok.body.maxPerPage, 100);
  assert.equal(ok.body.queryDateType, 'OrderDate');
  assert.equal(ok.body.orderStatus, 'All');
  assert.equal(ok.body.deliveryType, 'All');
  assert.equal(ok.body.storeDeliveryType, 'All');
  assert.equal(ok.body.orderChangeAddrStatus, 'All');
});

test('mo+ 規格範例會對成訂單，且不留下買家個資', () => {
  const order = mapMoplusOrder(moplusFixture.listOrder[0], { shopId: '1', shopName: '店A' });
  assert.equal(order.platform, 'moplus');
  assert.equal(order.shopId, '1');
  assert.equal(order.shopName, '店A');
  assert.equal(order.platformOrderNo, 'xx0210005295xx');
  assert.equal(order.status, '訂單接獲(未付款)');
  assert.equal(order.shipStatus, '訂單接獲(未付款)');
  assert.equal(order.items.length, 2);
  assert.equal(order.items[0].productCode, '發-v 領蕾絲洋裝上衣-白');
  assert.equal(order.items[0].barcode, '');
  const dumped = JSON.stringify(order);
  assert.equal(dumped.includes('柯 MOMO'), false);
  assert.equal(dumped.includes('洲子街'), false);
  assert.equal(dumped.includes('健康九十八路'), false);
  assert.equal(dumped.includes('2022xxxxxxxx'), false);
});

test('mo+ 有條碼但對不到時不改用原廠編號', () => {
  const raw = structuredClone(moplusFixture.listOrder[0]);
  raw.listItem[0].barcode = 'MISSING';
  const order = mapMoplusOrder(raw, { shopId: '1', shopName: '店A' });
  const lookup = buildLookupFromItems({
    '發-v 領蕾絲洋裝上衣-白#1': { barcode: '', code: '發-v 領蕾絲洋裝上衣-白', style: '白色', size: 'FREE' },
  });
  const matched = matchOrderItems(order.items, lookup);
  assert.equal(matched[0].matchStatus, 'unmatched');
  assert.equal(matched[0].matchReason, '找不到品項條碼');
  assert.equal(matched[1].matchStatus, 'matched');
});

test('mo+ 分頁會抓到 totalOrders，且只呼叫 OrderQuery', async () => {
  const urls = [];
  const result = await listAllMoplusOrders(moplusEnv, { shopId: '1', shopName: '店A', token: 'token-shop-1' }, {
    fromDate: '2027/01/01',
    toDate: '2027/01/02',
  }, async (_url, opt) => {
    const relay = JSON.parse(opt.body);
    urls.push(relay.url);
    assert.equal(relay.headers.Authorization, 'Bearer token-shop-1');
    const body = JSON.parse(relay.body);
    assert.equal(body.deliveryType, 'All');
    assert.equal(body.storeDeliveryType, 'All');
    if (body.pageIndex === 1) {
      return new Response(JSON.stringify({
        errorMessage: '',
        pageIndex: 1,
        maxPerPage: 100,
        totalOrders: 101,
        listOrder: Array.from({ length: 100 }, (_, i) => ({ orderNo: `A${i}`, listItem: [] })),
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      errorMessage: '',
      pageIndex: 2,
      maxPerPage: 100,
      totalOrders: 101,
      listOrder: [{ orderNo: 'A100', listItem: [] }],
    }), { status: 200 });
  });
  assert.equal(result.ok, true);
  assert.equal(result.pages, 2);
  assert.equal(result.orders.length, 101);
  assert.deepEqual(urls, [
    'https://api3p.momo.com.tw/VendorApi/OrderQuery',
    'https://api3p.momo.com.tw/VendorApi/OrderQuery',
  ]);
});

test('mo+ 兩家店同步會各自寫入訂單與 sync log', async () => {
  const db = fakeDb();
  const tokens = [];
  const result = await syncMoplusShops(moplusEnv, db, {
    fromDate: '2027/01/01',
    toDate: '2027/01/02',
    fetchImpl: async (_url, opt) => {
      const relay = JSON.parse(opt.body);
      assert.match(relay.url, /\/VendorApi\/OrderQuery$/);
      tokens.push(relay.headers.Authorization);
      const orderNo = relay.headers.Authorization.includes('token-shop-2') ? 'SHOP2-ORDER' : 'SHOP1-ORDER';
      const payload = structuredClone(moplusFixture);
      payload.listOrder[0].orderNo = orderNo;
      return new Response(JSON.stringify(payload), { status: 200 });
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.results.length, 2);
  assert.equal(db.orders.size, 2);
  assert.equal([...db.orders.values()].some((row) => row.shopId === '1' && row.shopName === '店A'), true);
  assert.equal([...db.orders.values()].some((row) => row.shopId === '2' && row.shopName === '店B'), true);
  assert.equal(db.logs.length, 2);
  assert.equal(db.logs[0].actor, '1');
  assert.equal(db.logs[1].actor, '2');
  assert.deepEqual(tokens, ['Bearer token-shop-1', 'Bearer token-shop-2']);
});

test('mo+ token 未設時 cron 直接略過', async () => {
  let called = false;
  const result = await runMoplusCron({}, null, async () => { called = true; return new Response('{}'); });
  assert.equal(result.skipped, true);
  assert.equal(called, false);
});

test('mo+ 實測狀態會原樣寫入，relay 的 JSON 字串 body 也能解開', async () => {
  const observed = ['出貨通知(已付款)', '配送結束', '通知退貨', '客戶取消', '出貨確認'];
  for (const status of observed) {
    const raw = structuredClone(moplusFixture.listOrder[0]);
    raw.listItem.forEach((item) => { item.itemStatus = status; item.shipStatus = status; });
    const order = mapMoplusOrder(raw, { shopId: '1', shopName: 'ColorFan' });
    assert.equal(order.status, status);
    assert.equal(order.shipStatus, status);
  }

  const result = await listAllMoplusOrders(moplusEnv, { shopId: '1', shopName: 'ColorFan', token: 'token-shop-1' }, {
    fromDate: '2027/01/01',
    toDate: '2027/01/02',
  }, async (_url, opt) => {
    const body = JSON.parse(JSON.parse(opt.body).body);
    assert.equal(body.storeDeliveryType, 'All');
    const payload = structuredClone(moplusFixture);
    payload.listOrder[0].listItem[0].itemStatus = '出貨通知(已付款)';
    return new Response(JSON.stringify({
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }), { status: 200 });
  });
  assert.equal(result.ok, true);
  assert.equal(result.orders.length, 1);
  assert.equal(result.orders[0].listItem[0].itemStatus, '出貨通知(已付款)');
});

test('mo+ 非空 errorMessage 會讓同步失敗並寫入 sync log', async () => {
  const db = fakeDb();
  const message = '查詢所有配送類型時，storeDeliveryType不可為null';
  const result = await syncMoplusShops(moplusEnv, db, {
    fromDate: '2027/01/01',
    toDate: '2027/01/02',
    fetchImpl: async () => new Response(JSON.stringify({
      status: 200,
      headers: {},
      body: JSON.stringify({ errorMessage: message, totalOrders: 0, listOrder: [] }),
    }), { status: 200 }),
  });
  assert.equal(result.ok, false);
  assert.equal(db.orders.size, 0);
  assert.equal(db.logs.length, 2);
  assert.match(db.logs[0].error, /storeDeliveryType不可為null/);
  assert.match(db.logs[1].error, /storeDeliveryType不可為null/);
});

test('酷澎遇到 relay 包回來的 HTML 拒絕頁時回報存取錯誤', async () => {
  const db = fakeDb();
  const html = '<html><body>Sorry! Access denied</body></html>';
  const listed = await listAllCoupangOrders(coupangEnv, {
    createdAtFrom: '2027-01-01+08:00',
    createdAtTo: '2027-01-02+08:00',
    status: 'INSTRUCT',
  }, async () => new Response(JSON.stringify({
    status: 200,
    headers: { 'content-type': 'text/html' },
    body: html,
  }), { status: 200 }));
  assert.equal(listed.ok, false);
  assert.match(listed.error, /不是 JSON|拒絕存取/);
  assert.equal(listed.sheets.length, 0);

  const synced = await syncCoupangOrders({
    ...coupangEnv,
    CACHE: { async get() { return '{}'; } },
  }, db, {
    createdAtFrom: '2027-01-01+08:00',
    createdAtTo: '2027-01-02+08:00',
    status: 'INSTRUCT',
    fetchImpl: async () => new Response(JSON.stringify({
      status: 200,
      headers: {},
      body: html,
    }), { status: 200 }),
  });
  assert.equal(synced.ok, false);
  assert.equal(db.orders.size, 0);
  assert.match(db.logs[0].error, /不是 JSON|拒絕存取/);
});

test('mo+ 回呼用該店 token 驗證', () => {
  assert.equal(verifyMoplusCallback({}, 'token-shop-1').status, 503);
  assert.equal(verifyMoplusCallback(moplusEnv, 'token-shop-2', '1').status, 401);
  assert.equal(verifyMoplusCallback(moplusEnv, 'nope').status, 401);
  const byToken = verifyMoplusCallback(moplusEnv, 'token-shop-2');
  assert.equal(byToken.ok, true);
  assert.equal(byToken.shop.shopId, '2');
  assert.equal(byToken.shop.shopName, '店B');
});
