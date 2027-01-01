// 把 mo+ OrderQuery 結果轉成既有 platform_orders，再走同一套比對與 upsert。
// 不保存訂購人、收件人、電話、地址、客戶編號、更換地址。

import {
  defaultMoplusSyncRange,
  listAllMoplusOrders,
  moplusConfigStatus,
  normalizeMoplusDate,
  parseMoplusShops,
} from './moplus.js';
import {
  buildLookupFromItems,
  loadProductItems,
  matchOrderItems,
  normalizeOrder,
  stripPii,
  upsertPlatformOrder,
} from './platform-orders.js';

function str(v) {
  if (v === undefined || v === null) return '';
  return String(v).trim();
}

function money(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function lineNo(orderSeq, idx) {
  const n = Number(String(orderSeq || '').replace(/^0+/, '') || '');
  return Number.isFinite(n) && n > 0 ? n : idx + 1;
}

function uniqueJoin(values) {
  return [...new Set(values.map(str).filter(Boolean))].join('、');
}

export function mapMoplusOrder(raw, shop) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rows = Array.isArray(src.listItem) ? src.listItem : [];
  const productRows = [];
  let freight = 0;
  let amount = 0;
  for (const row of rows) {
    const item = row && typeof row === 'object' ? row : {};
    const lineAmount = money(item.orderAmount) || 0;
    if (str(item.goodsType) === '運費' || str(item.goodsName) === '運費') {
      freight += lineAmount;
      continue;
    }
    amount += lineAmount;
    productRows.push(item);
  }
  const items = productRows.map((item, idx) => {
    const qty = Number(item.quantity || 0) || 0;
    const lineAmount = money(item.orderAmount);
    return {
      lineNo: lineNo(item.orderSeq, idx),
      sourceLineNo: str(item.orderSeq),
      productCode: str(item.entpGoodsNo),
      barcode: str(item.barcode),
      name: str(item.goodsName),
      style: str(item.goodsInfo1),
      size: str(item.goodsInfo2),
      qty,
      price: lineAmount != null && qty ? lineAmount / qty : lineAmount,
      platformItemId: str(item.goodsNo),
      platformModelId: str(item.goodsdtCode),
    };
  });
  const first = productRows[0] || rows[0] || {};
  const extra = stripPii({
    deliveryType: str(first.deliveryType),
    customerDeliveryType: str(first.customerDeliveryType),
    deliveryCompany: str(first.deliveryCompany),
    goodsType: str(first.goodsType),
    itemStatuses: productRows.map((item) => str(item.itemStatus)).filter(Boolean),
    shipStatuses: productRows.map((item) => str(item.shipStatus)).filter(Boolean),
    planShipDate: str(first.planShipDate),
    shipDate: str(first.shipDate),
    lastProcDate: str(first.lastProcDate),
  });
  return normalizeOrder({
    platform: 'moplus',
    shopId: shop.shopId,
    shopName: shop.shopName,
    platformOrderNo: str(src.orderNo),
    source: 'moplus-api',
    sourceOrderNo: str(src.orderNo),
    orderTime: str(first.lastProcDate),
    shipBy: str(first.planShipDate),
    status: uniqueJoin(productRows.map((item) => item.itemStatus)),
    freight: freight || null,
    trackingNo: uniqueJoin(rows.map((item) => item && item.deliveryNo)),
    shipStatus: uniqueJoin(productRows.map((item) => item.shipStatus)),
    amount: amount || null,
    currency: 'TWD',
    extra,
    items,
  }, 'moplus');
}

async function writeShopLog(db, row) {
  if (!db) return;
  await db.prepare(`
    INSERT INTO platform_order_sync_log (
      platform, source, started_at, finished_at, order_count, upserted, failed, unmatched_items, error, actor
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    'moplus',
    row.source || 'moplus-api',
    row.startedAt,
    row.finishedAt,
    row.orderCount || 0,
    row.upserted || 0,
    row.failed || 0,
    row.unmatchedItems || 0,
    str(row.error).slice(0, 500),
    str(row.actor).slice(0, 40),
  ).run();
}

export async function syncMoplusShop(env, db, shop, options = {}) {
  const startedAt = new Date().toISOString();
  const range = defaultMoplusSyncRange(options.now);
  const fromDate = normalizeMoplusDate(options.fromDate) || range.fromDate;
  const toDate = normalizeMoplusDate(options.toDate) || range.toDate;
  const listed = await listAllMoplusOrders(env, shop, {
    fromDate,
    toDate,
    queryDateType: options.queryDateType || 'OrderDate',
    orderStatus: options.orderStatus || 'All',
  }, options.fetchImpl);

  const lookup = buildLookupFromItems(await loadProductItems(env));
  let upserted = 0;
  let failed = 0;
  let unmatchedItems = 0;
  const unmatched = [];
  const errors = [];
  if (!listed.ok) errors.push(listed.error || 'mo+ 訂單查詢失敗');

  for (const raw of listed.orders || []) {
    try {
      const order = mapMoplusOrder(raw, shop);
      if (!order.platformOrderNo) throw new Error('mo+ 訂單缺少 orderNo');
      const matched = matchOrderItems(order.items, lookup);
      const saved = await upsertPlatformOrder(db, order, matched, startedAt);
      upserted += 1;
      unmatchedItems += saved.unmatchedCount;
      matched.forEach((item, idx) => {
        if (item.matchStatus !== 'matched') {
          unmatched.push({
            platform: order.platform,
            shopId: shop.shopId,
            platformOrderNo: order.platformOrderNo,
            lineNo: item.lineNo || idx + 1,
            productCode: item.productCode,
            barcode: item.barcode,
            name: item.name,
            reason: item.matchReason,
          });
        }
      });
    } catch (e) {
      failed += 1;
      errors.push(String(e && e.message ? e.message : e));
    }
  }

  const finishedAt = new Date().toISOString();
  await writeShopLog(db, {
    startedAt,
    finishedAt,
    orderCount: (listed.orders || []).length,
    upserted,
    failed: failed + (listed.ok ? 0 : 1),
    unmatchedItems,
    error: errors.slice(0, 5).join('; '),
    actor: shop.shopId,
  });

  return {
    ok: listed.ok && failed === 0,
    enabled: true,
    shopId: shop.shopId,
    shopName: shop.shopName,
    fromDate,
    toDate,
    pages: listed.pages || 0,
    fetched: (listed.orders || []).length,
    upserted,
    failed,
    unmatchedItems,
    unmatched,
    errors,
    syncedAt: finishedAt,
  };
}

export async function syncMoplusShops(env, db, options = {}) {
  const status = moplusConfigStatus(env);
  if (!status.enabled) {
    return {
      ok: false,
      disabled: true,
      enabled: false,
      status: 503,
      error: 'mo+ 尚未設定 API token 或 relay',
      missing: status.missing,
      shops: status.shops,
    };
  }
  const wanted = str(options.shopId);
  const shops = parseMoplusShops(env).filter((shop) => !wanted || shop.shopId === wanted);
  if (wanted && !shops.length) return { ok: false, status: 404, error: '找不到這家 mo+ 店' };
  const results = [];
  for (const shop of shops) {
    results.push(await syncMoplusShop(env, db, shop, options));
  }
  return {
    ok: results.every((row) => row.ok),
    enabled: true,
    results,
  };
}

export async function runMoplusCron(env, db, fetchImpl) {
  const status = moplusConfigStatus(env);
  if (!status.enabled) {
    return { ok: true, skipped: true, reason: 'secrets-missing', missing: status.missing };
  }
  return syncMoplusShops(env, db, { actor: 'cron', fetchImpl });
}

export async function applyMoplusCallback(env, db, shop, payload, options = {}) {
  const orders = Array.isArray(payload && payload.listOrder)
    ? payload.listOrder
    : (payload && payload.orderNo ? [payload] : []);
  if (!orders.length) {
    return { ok: true, stored: false, reason: '通知內容不是訂單查詢結果，未寫入' };
  }
  const startedAt = new Date().toISOString();
  const lookup = buildLookupFromItems(await loadProductItems(env));
  let upserted = 0;
  let failed = 0;
  const errors = [];
  for (const raw of orders) {
    try {
      const order = mapMoplusOrder(raw, shop);
      if (!order.platformOrderNo) throw new Error('mo+ 通知缺少 orderNo');
      const matched = matchOrderItems(order.items, lookup);
      await upsertPlatformOrder(db, order, matched, startedAt);
      upserted += 1;
    } catch (e) {
      failed += 1;
      errors.push(String(e && e.message ? e.message : e));
    }
  }
  const finishedAt = new Date().toISOString();
  await writeShopLog(db, {
    source: 'moplus-callback',
    startedAt,
    finishedAt,
    orderCount: orders.length,
    upserted,
    failed,
    error: errors.slice(0, 5).join('; '),
    actor: shop.shopId,
  });
  return { ok: failed === 0, stored: upserted > 0, upserted, failed, shopId: shop.shopId, shopName: shop.shopName };
}
