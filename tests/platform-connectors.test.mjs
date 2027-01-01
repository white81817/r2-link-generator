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
  moplusConfigStatus,
  momoConnector,
  moplusConnector,
  syncMoplusShops,
  tagMoplusOrder,
  verifyMoplusWebhook,
} from '../worker-api/src/lib/connectors.js';
import { buildLookupFromItems, matchOrderItems } from '../worker-api/src/lib/platform-orders.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/coupang-ordersheets.json', import.meta.url), 'utf8'));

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
                orders.set(key, { id: prev ? prev.id : nextId++, platform: args[0], platformOrderNo: args[3], status: args[10] });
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
                logs.push({ platform: args[0], source: args[1], upserted: args[5], actor: args[9] });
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

test('mo+ 兩家店各自有狀態，且狀態不回傳密鑰', async () => {
  const env = {
    RELAY_TOKEN: 'r',
    MOPLUS_SHOPS: JSON.stringify([
      { shopId: 'shop-a', shopName: '店A', token: 'token-a', webhookSecret: 'hook-a' },
      { shopId: 'shop-b', shopName: '店B', token: 'token-b', webhookSecret: 'hook-b' },
    ]),
  };
  const status = moplusConfigStatus(env);
  assert.equal(status.enabled, false);
  assert.equal(status.configured, true);
  assert.equal(status.shopCount, 2);
  assert.equal(status.shops[0].shopId, 'shop-a');
  assert.equal(status.shops[1].shopName, '店B');
  const dumped = JSON.stringify(status);
  assert.equal(dumped.includes('token-a'), false);
  assert.equal(dumped.includes('hook-b'), false);
  const empty = moplusConfigStatus({});
  assert.equal(empty.configured, false);
  assert.ok(empty.missing.includes('MOPLUS_SHOPS'));
  const fetched = await moplusConnector.fetchOrders();
  assert.equal(fetched.disabled, true);
});

test('mo+ 訂單會標上 shopId 與 shopName', () => {
  const order = tagMoplusOrder({ platformOrderNo: 'MP1', items: [] }, { shopId: 'shop-a', shopName: '店A' });
  assert.equal(order.platform, 'moplus');
  assert.equal(order.shopId, 'shop-a');
  assert.equal(order.shopName, '店A');
});

test('mo+ 同步會依店家各寫一筆 sync log', async () => {
  const logs = [];
  const db = {
    prepare() {
      return {
        bind(...args) {
          return { async run() { logs.push(args); } };
        },
      };
    },
  };
  const env = {
    RELAY_TOKEN: 'r',
    MOPLUS_SHOPS: JSON.stringify([
      { shopId: 'shop-a', shopName: '店A', token: 'token-a', webhookSecret: 'hook-a' },
      { shopId: 'shop-b', shopName: '店B', token: 'token-b', webhookSecret: 'hook-b' },
    ]),
  };
  const result = await syncMoplusShops(env, db, {});
  assert.equal(result.disabled, true);
  assert.equal(result.results.length, 2);
  assert.equal(logs.length, 2);
  assert.equal(logs[0][9], 'shop-a');
  assert.equal(logs[1][9], 'shop-b');
  assert.match(logs[0][8], /shopId=shop-a/);
});

test('mo+ 通知靠路徑與各店密鑰分辨店家', () => {
  const env = {
    MOPLUS_SHOPS: JSON.stringify([
      { shopId: 'shop-a', shopName: '店A', token: 'token-a', webhookSecret: 'hook-a' },
      { shopId: 'shop-b', shopName: '店B', token: 'token-b', webhookSecret: 'hook-b' },
    ]),
  };
  assert.equal(verifyMoplusWebhook({}, 'shop-a', 'hook-a').status, 503);
  assert.equal(verifyMoplusWebhook(env, 'shop-a', 'hook-b').status, 401);
  assert.equal(verifyMoplusWebhook(env, 'missing', 'hook-a').status, 404);
  const ok = verifyMoplusWebhook(env, 'shop-b', 'hook-b');
  assert.equal(ok.ok, true);
  assert.equal(ok.shop.shopId, 'shop-b');
  assert.equal(ok.shop.shopName, '店B');
});
