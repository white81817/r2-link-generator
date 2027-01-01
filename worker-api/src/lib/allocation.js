// 訂單配貨：只做內部規劃，不改平台狀態、不呼叫平台 API。
// 庫存來源：共用商品庫品項索引 product:items 的 usaleStock
// （每日 USALE／ERP 同步 POST /api/products/sync-stock 寫入）。
// 組合商品的可賣組數與預留都改扣成員單品，不使用組合品自己的庫存。

import { buildItemLookup, matchStockRow } from './product-match.js';

export const STOCK_SOURCE = {
  id: 'product-items-usaleStock',
  label: '共用商品庫的 USALE 可用庫存',
  detail: '每日同步 POST /api/products/sync-stock 寫入商品規格的 usaleStock，並出現在品項索引 product:items。尚未同步的品項視為 0。',
};

export const DEFAULT_PLATFORMS = ['shopee', 'momo', 'moplus', 'coupang', '1shop', 'mamilove', 'usale'];

export const RESULT_SHIPPABLE = '可出貨';
export const RESULT_SHORTAGE = '缺貨';
export const RESULT_UNMATCHED = '待比對';

export const PROCESS_PENDING = '待配貨';
export const PROCESS_SHIPPABLE = '可出貨';
export const PROCESS_SHORTAGE = '缺貨';
export const PROCESS_UNMATCHED = '待比對';
export const PROCESS_PICKING = '揀貨中';
export const PROCESS_PACKED = '已包裝待出貨';
export const PROCESS_SHIPPED = '已出貨';
export const PROCESS_HOLD = '暫停處理';
export const PROCESS_CANCELLED = '已取消';

export const PROCESS_STATUSES = [
  PROCESS_PENDING, PROCESS_SHIPPABLE, PROCESS_SHORTAGE, PROCESS_UNMATCHED,
  PROCESS_PICKING, PROCESS_PACKED, PROCESS_SHIPPED, PROCESS_HOLD, PROCESS_CANCELLED,
];

export const LOCKED_PROCESS_STATUSES = new Set([
  PROCESS_SHIPPABLE, PROCESS_PICKING, PROCESS_PACKED,
]);

export const REALLOC_PROCESS_STATUSES = new Set([
  PROCESS_PENDING, PROCESS_SHORTAGE, PROCESS_UNMATCHED,
]);

const MANUAL_TRANSITIONS = {
  [PROCESS_SHIPPABLE]: [PROCESS_PICKING, PROCESS_HOLD],
  [PROCESS_PICKING]: [PROCESS_PACKED, PROCESS_HOLD],
  [PROCESS_PACKED]: [PROCESS_SHIPPED, PROCESS_HOLD],
  [PROCESS_PENDING]: [PROCESS_HOLD],
  [PROCESS_SHORTAGE]: [PROCESS_HOLD],
  [PROCESS_UNMATCHED]: [PROCESS_HOLD],
  [PROCESS_HOLD]: [PROCESS_PENDING, PROCESS_SHIPPABLE, PROCESS_PICKING, PROCESS_PACKED, PROCESS_SHORTAGE, PROCESS_UNMATCHED],
};

function str(v) {
  if (v === undefined || v === null) return '';
  return String(v).trim();
}

function intQty(v) {
  if (v === undefined || v === null || v === '') return 0;
  const n = Number(String(v).replace(/,/g, ''));
  if (!Number.isFinite(n)) return 0;
  return Math.trunc(n);
}

export function defaultPlatformPriority() {
  return DEFAULT_PLATFORMS.map((platform) => ({ platform, tier: 1 }));
}

export function normalizePlatformPriority(input) {
  const rows = Array.isArray(input) ? input : [];
  const seen = new Set();
  const out = [];
  for (const row of rows) {
    const platform = str(row && (row.platform || row.id)).toLowerCase();
    if (!platform || seen.has(platform)) continue;
    seen.add(platform);
    const tier = Math.max(1, intQty(row && row.tier) || 1);
    out.push({ platform, tier });
  }
  for (const platform of DEFAULT_PLATFORMS) {
    if (!seen.has(platform)) out.push({ platform, tier: 1 });
  }
  return out;
}

export function normalizeSkuSafety(input) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const out = {};
  for (const [key, value] of Object.entries(src)) {
    const sku = str(key).toUpperCase();
    if (!sku) continue;
    const n = intQty(value);
    if (n < 0) continue;
    out[sku] = n;
  }
  return out;
}

export function defaultSettings() {
  return {
    platformPriority: defaultPlatformPriority(),
    globalSafetyStock: 0,
    skuSafety: {},
  };
}

export function normalizeSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    platformPriority: normalizePlatformPriority(src.platformPriority || src.platform_priority),
    globalSafetyStock: Math.max(0, intQty(src.globalSafetyStock ?? src.global_safety_stock)),
    skuSafety: normalizeSkuSafety(src.skuSafety || src.sku_safety),
  };
}

function statusText(order) {
  return `${str(order && order.status)} ${str(order && (order.shipStatus || order.ship_status))}`.trim();
}

function hasToken(text, token) {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^A-Za-z0-9_])${escaped}([^A-Za-z0-9_]|$)`, 'i').test(text);
}

export function platformLifecycle(order) {
  const text = statusText(order);
  if (!text) return 'open';
  if (/取消/.test(text) || hasToken(text, 'cancelled') || hasToken(text, 'canceled') || hasToken(text, 'in_cancel') || hasToken(text, 'cancel')) {
    return 'cancelled';
  }
  if (
    /已出貨|已完成|已送達|配送中|配送結束|運送中|出貨確認|通知退貨|退貨/.test(text)
    || /(^|[\s])完成([\s]|$)/.test(text)
    || hasToken(text, 'completed')
    || hasToken(text, 'delivered')
    || hasToken(text, 'delivering')
    || hasToken(text, 'shipped')
    || hasToken(text, 'to_confirm_receive')
    || hasToken(text, 'final_delivery')
    || hasToken(text, 'departure')
    || hasToken(text, 'none_tracking')
  ) {
    return 'shipped';
  }
  return 'open';
}

export function orderNeedsShipping(order) {
  return platformLifecycle(order) === 'open';
}

export function canTransitionProcess(from, to) {
  const allowed = MANUAL_TRANSITIONS[from] || [];
  return allowed.includes(to);
}

export function processStatusHoldsStock(status) {
  return LOCKED_PROCESS_STATUSES.has(status) || status === PROCESS_HOLD;
}

export function skuKeyFromMatched(item) {
  const barcode = str(item && (item.matchedBarcode || item.matched_barcode)).toUpperCase();
  if (barcode) return barcode;
  const code = str(item && (item.matchedCode || item.matched_code)).toUpperCase();
  const style = str(item && (item.matchedStyle || item.matched_style));
  const size = str(item && (item.matchedSize || item.matched_size));
  if (!code) return '';
  return `${code}#${style}#${size}`;
}

export function stockQtyFromItem(entry) {
  if (!entry) return 0;
  const raw = entry.usaleStock;
  if (raw === null || raw === undefined || raw === '') return 0;
  return Math.max(0, intQty(raw));
}

export function buildStockCatalog(items) {
  const bySku = new Map();
  let missingUsale = 0;
  let total = 0;
  for (const [key, entry] of Object.entries(items || {})) {
    if (!entry) continue;
    total += 1;
    if (entry.usaleStock === null || entry.usaleStock === undefined || entry.usaleStock === '') missingUsale += 1;
    const barcode = str(entry.barcode).toUpperCase();
    const skuKey = barcode || str(key).toUpperCase();
    const rec = {
      skuKey,
      barcode: str(entry.barcode),
      code: str(entry.code),
      name: str(entry.name),
      style: str(entry.style),
      size: str(entry.size),
      stock: stockQtyFromItem(entry),
    };
    bySku.set(skuKey, rec);
    const alt = `${str(entry.code).toUpperCase()}#${str(entry.style)}#${str(entry.size)}`;
    if (alt !== '#' && !bySku.has(alt)) bySku.set(alt, rec);
  }
  return { bySku, total, missingUsale };
}

function lookupStock(catalog, skuKey) {
  if (!skuKey) return null;
  return catalog.bySku.get(skuKey) || catalog.bySku.get(String(skuKey).toUpperCase()) || null;
}

function safetyForSku(skuKey, rec, settings) {
  const keys = [skuKey, rec && rec.barcode, rec && rec.skuKey].map((k) => str(k).toUpperCase()).filter(Boolean);
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(settings.skuSafety, key)) return settings.skuSafety[key];
  }
  return settings.globalSafetyStock;
}

function orderTimeValue(order) {
  const raw = str(order && order.orderTime);
  if (!raw) return Number.POSITIVE_INFINITY;
  const t = Date.parse(raw);
  return Number.isFinite(t) ? t : Number.POSITIVE_INFINITY;
}

export function platformTier(platform, settings) {
  const p = str(platform).toLowerCase();
  const rows = settings.platformPriority || [];
  const hit = rows.find((row) => row.platform === p);
  if (hit) return hit.tier;
  const maxTier = rows.reduce((m, row) => Math.max(m, row.tier || 1), 1);
  const allEqual = rows.every((row) => row.tier === rows[0].tier);
  return allEqual ? (rows[0] ? rows[0].tier : 1) : maxTier + 1;
}

export function compareOrdersForAllocation(a, b, settings) {
  const tierDiff = platformTier(a.platform, settings) - platformTier(b.platform, settings);
  if (tierDiff) return tierDiff;
  const timeDiff = orderTimeValue(a) - orderTimeValue(b);
  if (timeDiff) return timeDiff;
  const plat = str(a.platform).localeCompare(str(b.platform));
  if (plat) return plat;
  return str(a.platformOrderNo).localeCompare(str(b.platformOrderNo));
}

function lineMatched(item) {
  return str(item && (item.matchStatus || item.match_status)) === 'matched';
}

const COMBO_CODE_RE = /^BD[01]S\d{6}$/;

export function buildComboIndex(combos) {
  const byId = new Map();
  for (const combo of combos || []) {
    const id = str(combo && (combo.id || combo.code)).toUpperCase();
    if (!id) continue;
    byId.set(id, combo);
  }
  return byId;
}

function comboIdOfMatched(item) {
  const barcode = str(item && (item.matchedBarcode || item.matched_barcode)).toUpperCase();
  const code = str(item && (item.matchedCode || item.matched_code)).toUpperCase();
  if (COMBO_CODE_RE.test(barcode)) return barcode;
  if (COMBO_CODE_RE.test(code)) return code;
  return '';
}

function resolveComboMember(member, lookup) {
  return matchStockRow({
    barcode: member && member.barcode,
    code: member && member.code,
  }, lookup);
}

export function comboSellableSets(combo, stockItems, settings) {
  const catalog = buildStockCatalog(stockItems);
  const lookup = buildItemLookup(stockItems || {});
  const normalized = normalizeSettings(settings);
  const members = Array.isArray(combo && combo.members) ? combo.members : [];
  if (!members.length) return { ok: false, sets: 0, reason: '組合品找不到成員定義' };
  let sets = Infinity;
  for (const member of members) {
    const matched = resolveComboMember(member, lookup);
    if (!matched.ok) return { ok: false, sets: 0, reason: '組合品找不到成員定義' };
    const need = Math.max(1, intQty(member.qty) || 1);
    const rec = lookupStock(catalog, str(matched.entry && matched.entry.barcode).toUpperCase())
      || lookupStock(catalog, `${str(matched.entry && matched.entry.code).toUpperCase()}#${str(matched.entry && matched.entry.style)}#${str(matched.entry && matched.entry.size)}`);
    const stock = rec ? rec.stock : stockQtyFromItem(matched.entry);
    sets = Math.min(sets, Math.floor(stock / need));
  }
  return { ok: true, sets: Number.isFinite(sets) ? Math.max(0, sets) : 0, safety: normalized };
}

function addDemand(demand, catalog, skuKey, qty, fallback) {
  if (!skuKey || qty <= 0) return;
  const rec = lookupStock(catalog, skuKey);
  const key = rec ? rec.skuKey : skuKey;
  const prev = demand.get(key) || {
    skuKey: key,
    barcode: (rec && rec.barcode) || str(fallback && fallback.barcode),
    code: (rec && rec.code) || str(fallback && fallback.code),
    name: (rec && rec.name) || str(fallback && fallback.name),
    style: (rec && rec.style) || str(fallback && fallback.style),
    size: (rec && rec.size) || str(fallback && fallback.size),
    qty: 0,
  };
  prev.qty += qty;
  demand.set(key, prev);
}

function aggregateDemand(items, catalog, stockItems, comboIndex) {
  const demand = new Map();
  const lookup = buildItemLookup(stockItems || {});
  for (const item of items || []) {
    const qty = Math.max(0, intQty(item.qty));
    if (qty <= 0) continue;
    const comboId = comboIdOfMatched(item);
    if (comboId) {
      const combo = comboIndex.get(comboId);
      const members = combo && Array.isArray(combo.members) ? combo.members : [];
      if (!combo || !members.length) {
        return { ok: false, reason: '組合品找不到成員定義', demand };
      }
      for (const member of members) {
        const matched = resolveComboMember(member, lookup);
        if (!matched.ok) return { ok: false, reason: '組合品找不到成員定義', demand };
        const entry = matched.entry || {};
        const memberKey = str(entry.barcode).toUpperCase()
          || `${str(entry.code).toUpperCase()}#${str(entry.style)}#${str(entry.size)}`;
        const need = Math.max(1, intQty(member.qty) || 1);
        addDemand(demand, catalog, memberKey, qty * need, entry);
      }
      continue;
    }
    const skuKey = skuKeyFromMatched(item);
    if (!skuKey) continue;
    addDemand(demand, catalog, skuKey, qty, {
      barcode: item.matchedBarcode,
      code: item.matchedCode,
      name: item.name,
      style: item.matchedStyle,
      size: item.matchedSize,
    });
  }
  return { ok: true, demand };
}

export function allocateOrders({ orders, itemsByOrderId, stockItems, settings, lockedOrders, combos }) {
  const normalized = normalizeSettings(settings);
  const catalog = buildStockCatalog(stockItems);
  const available = new Map();
  const stockMeta = new Map();

  for (const rec of catalog.bySku.values()) {
    if (stockMeta.has(rec.skuKey)) continue;
    const safety = safetyForSku(rec.skuKey, rec, normalized);
    const avail = Math.max(0, rec.stock - safety);
    available.set(rec.skuKey, avail);
    stockMeta.set(rec.skuKey, {
      skuKey: rec.skuKey,
      barcode: rec.barcode,
      code: rec.code,
      name: rec.name,
      style: rec.style,
      size: rec.size,
      stockQty: rec.stock,
      safetyQty: safety,
      availableQty: avail,
      reservedQty: 0,
      remainingQty: avail,
    });
  }

  const lockedIds = new Set();
  let sequence = 0;
  for (const locked of lockedOrders || []) {
    lockedIds.add(locked.orderId || locked.id);
    sequence = Math.max(sequence, Number(locked.sequence) || 0);
    for (const line of locked.lines || []) {
      const skuKey = line.skuKey || skuKeyFromMatched(line);
      const qty = Math.max(0, intQty(line.qty));
      if (!skuKey || qty <= 0) continue;
      const rec = lookupStock(catalog, skuKey);
      const key = rec ? rec.skuKey : skuKey;
      const next = (available.has(key) ? available.get(key) : 0) - qty;
      available.set(key, next);
      const meta = stockMeta.get(key);
      if (meta) {
        meta.reservedQty += qty;
        meta.remainingQty = next;
      } else {
        stockMeta.set(key, {
          skuKey: key,
          barcode: line.barcode || '',
          code: line.code || '',
          name: line.name || '',
          style: line.style || '',
          size: line.size || '',
          stockQty: 0,
          safetyQty: safetyForSku(key, line, normalized),
          availableQty: 0,
          reservedQty: qty,
          remainingQty: next,
        });
      }
    }
  }

  const comboIndex = buildComboIndex(combos);
  const considered = (orders || []).filter((order) => orderNeedsShipping(order) && !lockedIds.has(order.id));
  considered.sort((a, b) => compareOrdersForAllocation(a, b, normalized));

  const results = [];

  for (const order of considered) {
    const items = (itemsByOrderId && (itemsByOrderId[order.id] || itemsByOrderId[String(order.id)])) || order.items || [];
    const unmatchedLines = items.filter((item) => !lineMatched(item));
    const base = {
      orderId: order.id,
      platform: order.platform,
      shopId: order.shopId || order.shop_id || '',
      shopName: order.shopName || order.shop_name || '',
      platformOrderNo: order.platformOrderNo || order.platform_order_no || '',
      orderTime: order.orderTime || order.order_time || '',
      status: order.status || '',
      shipStatus: order.shipStatus || order.ship_status || '',
    };

    if (!items.length || unmatchedLines.length) {
      results.push({
        ...base,
        result: RESULT_UNMATCHED,
        sequence: null,
        skipReason: !items.length ? '沒有品項' : '尚有未對應品項',
        shortages: [],
        lines: items.map((item) => ({
          lineNo: item.lineNo || item.line_no,
          name: item.name,
          barcode: item.barcode,
          productCode: item.productCode || item.product_code,
          qty: item.qty,
          matchStatus: item.matchStatus || item.match_status,
          matchReason: item.matchReason || item.match_reason,
        })),
      });
      continue;
    }

    const expanded = aggregateDemand(items, catalog, stockItems, comboIndex);
    if (!expanded.ok) {
      results.push({
        ...base,
        result: RESULT_UNMATCHED,
        sequence: null,
        skipReason: expanded.reason || '組合品找不到成員定義',
        shortages: [],
        lines: items,
      });
      continue;
    }
    const demand = expanded.demand;
    const shortages = [];
    for (const row of demand.values()) {
      const have = available.has(row.skuKey) ? available.get(row.skuKey) : 0;
      if (have < row.qty) {
        shortages.push({
          skuKey: row.skuKey,
          barcode: row.barcode,
          code: row.code,
          name: row.name,
          style: row.style,
          size: row.size,
          need: row.qty,
          have,
          short: row.qty - have,
        });
      }
    }

    if (shortages.length) {
      results.push({
        ...base,
        result: RESULT_SHORTAGE,
        sequence: null,
        skipReason: '',
        shortages,
        lines: [...demand.values()],
      });
      continue;
    }

    sequence += 1;
    for (const row of demand.values()) {
      const next = (available.get(row.skuKey) || 0) - row.qty;
      available.set(row.skuKey, next);
      const meta = stockMeta.get(row.skuKey);
      if (meta) {
        meta.reservedQty += row.qty;
        meta.remainingQty = next;
      } else {
        stockMeta.set(row.skuKey, {
          skuKey: row.skuKey,
          barcode: row.barcode,
          code: row.code,
          name: row.name,
          style: row.style,
          size: row.size,
          stockQty: 0,
          safetyQty: safetyForSku(row.skuKey, row, normalized),
          availableQty: 0,
          reservedQty: row.qty,
          remainingQty: next,
        });
      }
    }

    results.push({
      ...base,
      result: RESULT_SHIPPABLE,
      sequence,
      skipReason: '',
      shortages: [],
      lines: [...demand.values()],
    });
  }

  const reserved = [...stockMeta.values()]
    .filter((row) => row.reservedQty > 0)
    .sort((a, b) => str(a.skuKey).localeCompare(str(b.skuKey)));

  const picking = reserved.map((row) => ({
    skuKey: row.skuKey,
    barcode: row.barcode,
    code: row.code,
    name: row.name,
    style: row.style,
    size: row.size,
    qty: row.reservedQty,
  }));

  const summary = {
    considered: considered.length,
    shippable: results.filter((r) => r.result === RESULT_SHIPPABLE).length,
    shortage: results.filter((r) => r.result === RESULT_SHORTAGE).length,
    unmatched: results.filter((r) => r.result === RESULT_UNMATCHED).length,
    excluded: (orders || []).length - considered.length - lockedIds.size,
    locked: lockedIds.size,
    reservedSkuCount: reserved.length,
    reservedQty: reserved.reduce((sum, row) => sum + row.reservedQty, 0),
  };

  return {
    settings: normalized,
    stockSource: STOCK_SOURCE,
    stockMeta: {
      itemCount: catalog.total,
      missingUsaleStock: catalog.missingUsale,
    },
    summary,
    orders: results,
    reserved,
    picking,
  };
}

export function filterAllocationView(payload, { platform, shop } = {}) {
  const plat = str(platform).toLowerCase();
  const shopKey = str(shop).toLowerCase();
  const orders = ((payload && payload.orders) || []).filter((row) => {
    if (plat && str(row.platform).toLowerCase() !== plat) return false;
    if (shopKey) {
      const hay = `${row.shopId || ''} ${row.shopName || ''}`.toLowerCase();
      if (!hay.includes(shopKey)) return false;
    }
    return true;
  });
  return {
    ...payload,
    orders,
    summary: {
      ...(payload && payload.summary),
      filteredShippable: orders.filter((r) => r.result === RESULT_SHIPPABLE).length,
      filteredShortage: orders.filter((r) => r.result === RESULT_SHORTAGE).length,
      filteredUnmatched: orders.filter((r) => r.result === RESULT_UNMATCHED).length,
    },
  };
}
