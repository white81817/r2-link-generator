// 把酷澎 ordersheet 轉成既有 platform_orders 匯入形狀，再走同一套比對與 upsert。
// 不保存買家姓名、電話、地址、Email、通關碼。

import {
  COUPANG_ORDER_STATUSES,
  coupangConfigStatus,
  defaultCoupangSyncRange,
  getCoupangProduct,
  indexCoupangProductItems,
  listAllCoupangOrders,
} from './coupang.js';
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

export function coupangMoney(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'object') {
    const units = Number(value.units || 0);
    const nanos = Number(value.nanos || 0);
    if (!Number.isFinite(units) || !Number.isFinite(nanos)) return null;
    return units + nanos / 1e9;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function lineNoFromSequence(sequenceNo, idx) {
  const n = Number(String(sequenceNo || '').replace(/^0+/, '') || '');
  return Number.isFinite(n) && n > 0 ? n : idx + 1;
}

export function mapCoupangOrdersheet(sheet, { vendorId, catalogByVendorItemId } = {}) {
  const src = sheet && typeof sheet === 'object' ? sheet : {};
  const itemsIn = Array.isArray(src.orderItems) ? src.orderItems : [];
  const catalog = catalogByVendorItemId || new Map();
  const items = itemsIn.map((row, idx) => {
    const item = row && typeof row === 'object' ? row : {};
    const hit = catalog.get(String(item.vendorItemId || '')) || {};
    const barcode = str(hit.barcode);
    const productCode = str(item.externalVendorSkuCode || hit.externalVendorSku);
    return {
      lineNo: lineNoFromSequence(item.sequenceNo, idx),
      sourceLineNo: str(item.sequenceNo),
      productCode,
      barcode,
      name: str(item.vendorItemName || item.sellerProductName),
      style: str(item.sellerProductItemName || hit.itemName),
      size: '',
      qty: Number(item.shippingCount || 0) || 0,
      price: coupangMoney(item.salesPrice),
      platformItemId: str(item.sellerProductId || item.productId),
      platformModelId: str(item.vendorItemId),
    };
  });

  const firstCurrency = itemsIn[0] && itemsIn[0].salesPrice && itemsIn[0].salesPrice.currencyCode;
  const amount = itemsIn.reduce((sum, item) => sum + (coupangMoney(item && item.orderPrice) || 0), 0);
  const discount = itemsIn.reduce((sum, item) => sum + (coupangMoney(item && item.discountPrice) || 0), 0);
  const extra = stripPii({
    shipmentBoxId: src.shipmentBoxId,
    shipmentType: src.shipmentType,
    deliveryCompanyName: src.deliveryCompanyName,
    remoteArea: src.remoteArea,
    splitShipping: src.splitShipping,
    isCod: src.isCod,
    refer: src.refer,
  });

  const shipmentBoxIds = Array.isArray(src.shipmentBoxIds) && src.shipmentBoxIds.length
    ? src.shipmentBoxIds.map(str).filter(Boolean)
    : [str(src.shipmentBoxId)].filter(Boolean);
  extra.shipmentBoxIds = shipmentBoxIds;

  return normalizeOrder({
    platform: 'coupang',
    shopId: str(vendorId || (src.seller && src.seller.sellerId)),
    shopName: str(src.seller && src.seller.sellerName),
    platformOrderNo: str(src.orderId),
    source: 'coupang-api',
    sourceOrderNo: shipmentBoxIds.join(','),
    orderTime: str(src.orderedAt),
    payTime: str(src.paidAt),
    shipBy: str(itemsIn[0] && (itemsIn[0].plannedShippingDate || itemsIn[0].estimatedShippingDate)),
    status: str(src.status),
    freight: coupangMoney(src.shippingPrice),
    trackingNo: str(src.invoiceNumber),
    shipStatus: str(src.status),
    amount: amount || null,
    discount: discount || null,
    currency: str(firstCurrency) || 'TWD',
    buyerNote: str(src.parcelPrintMessage),
    extra,
    items,
  }, 'coupang');
}

export function mergeCoupangShipments(sheets) {
  const groups = new Map();
  for (const sheet of sheets || []) {
    const orderId = str(sheet && sheet.orderId);
    if (!orderId) continue;
    if (!groups.has(orderId)) groups.set(orderId, []);
    groups.get(orderId).push(sheet);
  }
  const merged = [];
  for (const group of groups.values()) {
    if (group.length === 1) {
      merged.push(group[0]);
      continue;
    }
    const first = group[0];
    const orderItems = [];
    const shipmentBoxIds = [];
    const tracking = [];
    let shipping = 0;
    for (const sheet of group) {
      const boxId = str(sheet.shipmentBoxId);
      if (boxId) shipmentBoxIds.push(boxId);
      if (str(sheet.invoiceNumber)) tracking.push(str(sheet.invoiceNumber));
      shipping += coupangMoney(sheet.shippingPrice) || 0;
      for (const item of sheet.orderItems || []) {
        orderItems.push({
          ...item,
          sequenceNo: `${boxId || 'box'}-${str(item && item.sequenceNo) || orderItems.length + 1}`,
        });
      }
    }
    merged.push({
      ...first,
      shipmentBoxId: shipmentBoxIds[0] || first.shipmentBoxId,
      shipmentBoxIds,
      invoiceNumber: [...new Set(tracking)].join(','),
      shippingPrice: shipping,
      splitShipping: true,
      orderItems,
    });
  }
  return merged;
}

async function loadCatalogForSheets(env, sheets, fetchImpl) {
  const ids = new Set();
  for (const sheet of sheets) {
    for (const item of (sheet && sheet.orderItems) || []) {
      if (item && item.sellerProductId) ids.add(String(item.sellerProductId));
    }
  }
  const catalog = new Map();
  const errors = [];
  for (const sellerProductId of ids) {
    const result = await getCoupangProduct(env, sellerProductId, fetchImpl);
    if (!result.ok) {
      errors.push(`商品 ${sellerProductId} 查詢失敗`);
      continue;
    }
    for (const [vendorItemId, info] of indexCoupangProductItems(result.data)) {
      catalog.set(vendorItemId, info);
    }
  }
  return { catalog, errors };
}

export async function syncCoupangOrders(env, db, options = {}) {
  const status = coupangConfigStatus(env);
  if (!status.enabled) {
    return { ok: false, disabled: true, enabled: false, missing: status.missing, error: '酷澎 API 尚未設定金鑰或 relay，已停用' };
  }
  if (!db) {
    return { ok: false, status: 503, error: '平台訂單資料庫尚未綁定，請先建立 D1 並套用 migration' };
  }

  const range = defaultCoupangSyncRange(options.now);
  const createdAtFrom = str(options.createdAtFrom) || range.createdAtFrom;
  const createdAtTo = str(options.createdAtTo) || range.createdAtTo;
  const statuses = options.status
    ? [str(options.status)]
    : COUPANG_ORDER_STATUSES.slice();
  for (const st of statuses) {
    if (!COUPANG_ORDER_STATUSES.includes(st)) {
      return { ok: false, status: 400, error: `不支援的酷澎訂單狀態：${st}` };
    }
  }

  const startedAt = new Date().toISOString();
  const fetchImpl = options.fetchImpl;
  const sheets = [];
  const fetchErrors = [];
  let pages = 0;
  for (const st of statuses) {
    const result = await listAllCoupangOrders(env, {
      createdAtFrom,
      createdAtTo,
      status: st,
      maxPerPage: options.maxPerPage || 50,
    }, fetchImpl);
    pages += result.pages || 0;
    if (!result.ok) {
      fetchErrors.push(`${st}: ${result.error || (result.data && result.data.message) || '查詢失敗'}`);
      continue;
    }
    sheets.push(...(result.sheets || []));
    if (result.truncated) fetchErrors.push(`${st}: ${result.error}`);
  }

  const mergedSheets = mergeCoupangShipments(sheets);
  const { catalog, errors: catalogErrors } = await loadCatalogForSheets(env, mergedSheets, fetchImpl);
  const lookup = buildLookupFromItems(await loadProductItems(env));
  let upserted = 0;
  let failed = 0;
  let unmatchedItems = 0;
  const unmatched = [];
  const errors = [...fetchErrors, ...catalogErrors];

  const seen = new Set();
  for (const sheet of mergedSheets) {
    try {
      const order = mapCoupangOrdersheet(sheet, {
        vendorId: env.COUPANG_VENDOR_ID,
        catalogByVendorItemId: catalog,
      });
      if (!order.platformOrderNo) throw new Error('酷澎訂單缺少 orderId');
      seen.add(order.platformOrderNo);
      const matched = matchOrderItems(order.items, lookup);
      const saved = await upsertPlatformOrder(db, order, matched, startedAt);
      upserted += 1;
      unmatchedItems += saved.unmatchedCount;
      matched.forEach((item, idx) => {
        if (item.matchStatus !== 'matched') {
          unmatched.push({
            platform: order.platform,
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
  await db.prepare(`
    INSERT INTO platform_order_sync_log (
      platform, source, started_at, finished_at, order_count, upserted, failed, unmatched_items, error, actor
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    'coupang',
    'coupang-api',
    startedAt,
    finishedAt,
    seen.size,
    upserted,
    failed,
    unmatchedItems,
    errors.slice(0, 5).join('; '),
    str(options.actor).slice(0, 40),
  ).run();

  return {
    ok: failed === 0 && fetchErrors.length === 0,
    enabled: true,
    createdAtFrom,
    createdAtTo,
    statuses,
    pages,
    fetched: sheets.length,
    orders: mergedSheets.length,
    upserted,
    failed,
    unmatchedItems,
    unmatched,
    errors,
    syncedAt: finishedAt,
  };
}

export async function runCoupangCron(env, db, fetchImpl) {
  const status = coupangConfigStatus(env);
  if (!status.enabled) {
    return { ok: true, skipped: true, reason: 'secrets-missing', missing: status.missing };
  }
  return syncCoupangOrders(env, db, { actor: 'cron', fetchImpl });
}
