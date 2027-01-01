import { buildItemLookup, matchStockRow } from './product-match.js';

const PII_KEYS = new Set([
  'buyerName', 'buyer_name', 'buyerPhone', 'buyer_phone', 'buyerEmail', 'buyer_email',
  'buyerAccount', 'buyer_account', 'recipient', 'recipientName', 'recipient_name',
  'receiver', 'receiverName', 'phone', 'mobile', 'email', 'address', 'fullAddress',
  'shippingAddress', 'zipcode', 'zipCode',
  'customerName', 'customerNo', 'receiverAddress', 'changedAddress', 'ivr',
]);

export const ALLOWED_PLATFORMS = new Set([
  'shopee', 'coupang', 'momo', '1shop', 'mamilove', 'moplus', 'usale',
]);

export function stripPii(value) {
  if (Array.isArray(value)) return value.map(stripPii);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (PII_KEYS.has(k)) continue;
    out[k] = stripPii(v);
  }
  return out;
}

function str(v) {
  if (v === undefined || v === null) return '';
  return String(v).trim();
}

function num(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function int(v) {
  const n = num(v);
  return n === null ? null : Math.trunc(n);
}

export function normalizePlatform(v) {
  return str(v).toLowerCase();
}

export function normalizeOrder(raw, fallbackPlatform) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const platform = normalizePlatform(src.platform || fallbackPlatform);
  const platformOrderNo = str(src.platformOrderNo || src.platform_order_no || src.orderNo || src.order_sn);
  const itemsIn = Array.isArray(src.items) ? src.items : [];
  const items = itemsIn.map((it, idx) => {
    const row = it && typeof it === 'object' ? it : {};
    return {
      lineNo: int(row.lineNo ?? row.line_no) ?? (idx + 1),
      sourceLineNo: str(row.sourceLineNo || row.usaleOrderNo || row.usale_order_no),
      productCode: str(row.productCode || row.product_code || row.code || row['商品編號']),
      barcode: str(row.barcode || row['品項條碼']),
      name: str(row.name || row.productName || row['商品名稱']),
      style: str(row.style || row['樣式']),
      size: str(row.size || row['尺寸']),
      qty: int(row.qty ?? row.quantity ?? row['數量']) ?? 0,
      price: num(row.price ?? row.unitPrice ?? row['單價']),
      platformItemId: str(row.platformItemId || row.itemId || row.item_id),
      platformModelId: str(row.platformModelId || row.modelId || row.model_id || row.skuId),
    };
  });
  return {
    platform,
    shopId: str(src.shopId || src.shop_id),
    shopName: str(src.shopName || src.shop_name),
    platformOrderNo,
    source: str(src.source),
    sourceOrderNo: str(src.sourceOrderNo || src.usaleTxnNo || src.usale_txn_no),
    orderTime: str(src.orderTime || src.order_time),
    importTime: str(src.importTime || src.import_time),
    payTime: str(src.payTime || src.pay_time),
    shipBy: str(src.shipBy || src.ship_by),
    status: str(src.status),
    payType: str(src.payType || src.pay_type),
    freight: num(src.freight),
    trackingNo: str(src.trackingNo || src.tracking_no),
    shipStatus: str(src.shipStatus || src.ship_status),
    amount: num(src.amount),
    discount: num(src.discount),
    currency: str(src.currency) || 'TWD',
    buyerNote: str(src.buyerNote || src.buyer_note),
    extra: stripPii(src.extra && typeof src.extra === 'object' ? src.extra : {}),
    items,
  };
}

export function validateImportPayload(body) {
  if (!body || typeof body !== 'object') return '缺少 JSON';
  const orders = Array.isArray(body.orders) ? body.orders : null;
  if (!orders || !orders.length) return '缺少 orders';
  if (orders.length > 200) return '一次最多匯入 200 筆訂單';
  const fallback = normalizePlatform(body.platform);
  for (let i = 0; i < orders.length; i++) {
    const o = normalizeOrder(orders[i], fallback);
    if (!o.platform) return `第 ${i + 1} 筆缺少 platform`;
    if (!ALLOWED_PLATFORMS.has(o.platform)) return `第 ${i + 1} 筆 platform 不支援：${o.platform}`;
    if (!o.platformOrderNo) return `第 ${i + 1} 筆缺少 platformOrderNo`;
  }
  return '';
}

export function matchOrderItems(items, lookup) {
  return (items || []).map((item) => {
    const result = matchStockRow({
      barcode: item.barcode,
      code: item.productCode,
      productCode: item.productCode,
    }, lookup);
    if (result.ok) {
      const entry = result.entry || {};
      return {
        ...item,
        matchedCode: entry.code || '',
        matchedBarcode: entry.barcode || '',
        matchedStyle: entry.style || '',
        matchedSize: entry.size || '',
        matchVia: result.via || '',
        matchStatus: 'matched',
        matchReason: '',
      };
    }
    return {
      ...item,
      matchedCode: '',
      matchedBarcode: '',
      matchedStyle: '',
      matchedSize: '',
      matchVia: '',
      matchStatus: result.skip ? 'skipped' : 'unmatched',
      matchReason: result.reason || '對不到商品庫',
    };
  });
}

export function buildLookupFromItems(items) {
  return buildItemLookup(items || {});
}

export function orderRowToJson(row) {
  if (!row) return null;
  return {
    id: row.id,
    platform: row.platform,
    shopId: row.shop_id,
    shopName: row.shop_name,
    platformOrderNo: row.platform_order_no,
    source: row.source,
    sourceOrderNo: row.source_order_no,
    orderTime: row.order_time,
    importTime: row.import_time,
    payTime: row.pay_time,
    shipBy: row.ship_by,
    status: row.status,
    payType: row.pay_type,
    freight: row.freight,
    trackingNo: row.tracking_no,
    shipStatus: row.ship_status,
    amount: row.amount,
    discount: row.discount,
    currency: row.currency,
    buyerNote: row.buyer_note,
    unmatchedCount: row.unmatched_count,
    itemCount: row.item_count,
    syncedAt: row.synced_at,
  };
}

export function itemRowToJson(row) {
  if (!row) return null;
  return {
    id: row.id,
    lineNo: row.line_no,
    sourceLineNo: row.source_line_no,
    productCode: row.product_code,
    barcode: row.barcode,
    name: row.name,
    style: row.style,
    size: row.size,
    qty: row.qty,
    price: row.price,
    platformItemId: row.platform_item_id,
    platformModelId: row.platform_model_id,
    matchedCode: row.matched_code,
    matchedBarcode: row.matched_barcode,
    matchedStyle: row.matched_style,
    matchedSize: row.matched_size,
    matchVia: row.match_via,
    matchStatus: row.match_status,
    matchReason: row.match_reason,
  };
}

export async function loadProductItems(env) {
  try {
    if (env.PRODUCT_INDEX) {
      const stub = env.PRODUCT_INDEX.get(env.PRODUCT_INDEX.idFromName('singleton'));
      const res = await stub.fetch('https://product-index/items');
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.items) return data.items;
    }
  } catch { /* 退回 KV */ }
  const raw = await env.CACHE.get('product:items');
  return raw ? JSON.parse(raw) : {};
}

export async function upsertPlatformOrder(db, order, matchedItems, syncedAt) {
  const unmatchedCount = matchedItems.filter((it) => it.matchStatus !== 'matched').length;
  await db.prepare(`
    INSERT INTO platform_orders (
      platform, shop_id, shop_name, platform_order_no, source, source_order_no,
      order_time, import_time, pay_time, ship_by, status, pay_type, freight,
      tracking_no, ship_status, amount, discount, currency, buyer_note,
      unmatched_count, item_count, synced_at, extra_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(platform, platform_order_no) DO UPDATE SET
      shop_id = excluded.shop_id,
      shop_name = excluded.shop_name,
      source = excluded.source,
      source_order_no = excluded.source_order_no,
      order_time = excluded.order_time,
      import_time = excluded.import_time,
      pay_time = excluded.pay_time,
      ship_by = excluded.ship_by,
      status = excluded.status,
      pay_type = excluded.pay_type,
      freight = excluded.freight,
      tracking_no = excluded.tracking_no,
      ship_status = excluded.ship_status,
      amount = excluded.amount,
      discount = excluded.discount,
      currency = excluded.currency,
      buyer_note = excluded.buyer_note,
      unmatched_count = excluded.unmatched_count,
      item_count = excluded.item_count,
      synced_at = excluded.synced_at,
      extra_json = excluded.extra_json
  `).bind(
    order.platform, order.shopId, order.shopName, order.platformOrderNo, order.source, order.sourceOrderNo,
    order.orderTime, order.importTime, order.payTime, order.shipBy, order.status, order.payType, order.freight,
    order.trackingNo, order.shipStatus, order.amount, order.discount, order.currency, order.buyerNote,
    unmatchedCount, matchedItems.length, syncedAt, JSON.stringify(order.extra || {}),
  ).run();

  const saved = await db.prepare(
    'SELECT id FROM platform_orders WHERE platform = ? AND platform_order_no = ?',
  ).bind(order.platform, order.platformOrderNo).first();
  const orderId = saved && saved.id;
  await db.prepare('DELETE FROM platform_order_items WHERE order_id = ?').bind(orderId).run();

  for (const item of matchedItems) {
    await db.prepare(`
      INSERT INTO platform_order_items (
        order_id, platform, platform_order_no, line_no, source_line_no, product_code, barcode,
        name, style, size, qty, price, platform_item_id, platform_model_id,
        matched_code, matched_barcode, matched_style, matched_size, match_via, match_status, match_reason
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      orderId, order.platform, order.platformOrderNo, item.lineNo, item.sourceLineNo, item.productCode, item.barcode,
      item.name, item.style, item.size, item.qty, item.price, item.platformItemId, item.platformModelId,
      item.matchedCode, item.matchedBarcode, item.matchedStyle, item.matchedSize, item.matchVia, item.matchStatus, item.matchReason,
    ).run();
  }

  return { orderId, unmatchedCount };
}

export function buildOrderListQuery(params) {
  const where = [];
  const binds = [];
  const platform = normalizePlatform(params.platform);
  const shop = str(params.shop || params.shopId);
  const status = str(params.status);
  const from = str(params.from);
  const to = str(params.to);
  const unmatched = str(params.unmatched);
  const q = str(params.q);

  if (platform) { where.push('platform = ?'); binds.push(platform); }
  if (shop) { where.push('(shop_id = ? OR shop_name = ?)'); binds.push(shop, shop); }
  if (status) { where.push('status = ?'); binds.push(status); }
  if (from) { where.push('order_time >= ?'); binds.push(from); }
  if (to) { where.push('order_time <= ?'); binds.push(to); }
  if (unmatched === '1' || unmatched === 'true') { where.push('unmatched_count > 0'); }
  if (q) {
    where.push('(platform_order_no LIKE ? OR shop_name LIKE ? OR tracking_no LIKE ?)');
    const like = `%${q}%`;
    binds.push(like, like, like);
  }

  const page = Math.max(1, int(params.page) || 1);
  const pageSize = Math.min(100, Math.max(1, int(params.pageSize) || 25));
  const offset = (page - 1) * pageSize;
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  return { whereSql, binds, page, pageSize, offset };
}
