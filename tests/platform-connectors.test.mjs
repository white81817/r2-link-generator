import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  buildCoupangOrdersQuery,
  coupangConfigStatus,
  defaultCoupangSyncRange,
  listAllCoupangOrders,
} from '../worker-api/src/lib/coupang.js';
import { mapCoupangOrdersheet, runCoupangCron, syncCoupangOrders } from '../worker-api/src/lib/coupang-sync.js';
import {
  momoConfigStatus,
  moplusConfigStatus,
  momoConnector,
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

test('momo 與 mo+ 在規格接入前維持停用', async () => {
  const momo = momoConfigStatus({
    MOMO_SUPPLIER_NO: '1',
    MOMO_ACCOUNT: 'a',
    MOMO_PASSWORD: 'p',
    MOMO_OTP_LAST3: '123',
    RELAY_TOKEN: 'r',
  });
  assert.equal(momo.enabled, false);
  assert.equal(momo.configured, true);
  assert.equal(momo.specReady, false);
  const fetched = await momoConnector.fetchOrders();
  assert.equal(fetched.disabled, true);
  const moplus = moplusConfigStatus({ MOPLUS_API_TOKEN: 't', RELAY_TOKEN: 'r' });
  assert.equal(moplus.enabled, false);
  assert.equal(moplus.webhookConfigured, false);
});

test('mo+ 通知必須帶正確 webhook 密鑰', () => {
  assert.equal(verifyMoplusWebhook({}, 'x').status, 503);
  assert.equal(verifyMoplusWebhook({ MOPLUS_WEBHOOK_SECRET: 'secret-1' }, 'nope').status, 401);
  assert.equal(verifyMoplusWebhook({ MOPLUS_WEBHOOK_SECRET: 'secret-1' }, 'secret-1').ok, true);
});
