// 配貨設定與最近一次結果存在 D1。若 migration 尚未套用，第一次使用時建立資料表。

import { runD1Batch } from './d1-batch.js';
import { loadProductItems, orderRowToJson } from './platform-orders.js';
import {
  STOCK_SOURCE,
  allocateOrders,
  defaultSettings,
  normalizeSettings,
  orderNeedsShipping,
} from './allocation.js';
import {
  applyAllocationResults,
  ensureProcessingSchema,
  loadLockedOrders,
  loadOrderItemsMap,
  pickingForOrders,
  syncProcessingFromPlatform,
} from './order-processing.js';

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS allocation_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    platform_priority_json TEXT NOT NULL,
    global_safety_stock INTEGER NOT NULL DEFAULT 0,
    sku_safety_json TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT,
    updated_by TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS allocation_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL UNIQUE,
    ran_at TEXT NOT NULL,
    actor TEXT,
    stock_source TEXT,
    settings_json TEXT,
    summary_json TEXT,
    stock_meta_json TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS allocation_order_results (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    order_id INTEGER,
    platform TEXT,
    shop_id TEXT,
    shop_name TEXT,
    platform_order_no TEXT,
    order_time TEXT,
    status TEXT,
    ship_status TEXT,
    result TEXT NOT NULL,
    sequence INTEGER,
    skip_reason TEXT,
    shortages_json TEXT,
    lines_json TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_allocation_order_results_run ON allocation_order_results (run_id)`,
  `CREATE INDEX IF NOT EXISTS idx_allocation_order_results_result ON allocation_order_results (run_id, result)`,
  `CREATE TABLE IF NOT EXISTS allocation_reserved (
    run_id TEXT NOT NULL,
    sku_key TEXT NOT NULL,
    barcode TEXT,
    code TEXT,
    name TEXT,
    style TEXT,
    size TEXT,
    stock_qty INTEGER,
    safety_qty INTEGER,
    available_qty INTEGER,
    reserved_qty INTEGER,
    remaining_qty INTEGER,
    PRIMARY KEY (run_id, sku_key)
  )`,
];

let allocationSchemaReady = false;

export async function ensureAllocationSchema(db) {
  if (allocationSchemaReady) return;
  await runD1Batch(db, SCHEMA_STATEMENTS.map((sql) => db.prepare(sql)));
  await ensureProcessingSchema(db);
  await runD1Batch(db, [
    db.prepare('CREATE INDEX IF NOT EXISTS idx_order_processing_sequence ON order_processing (sequence)'),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_order_processing_status_seq ON order_processing (process_status, sequence)'),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_platform_orders_platform_time ON platform_orders (platform, order_time)'),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_order_reservations_sku ON order_reservations (sku_key)'),
  ]);
  allocationSchemaReady = true;
}

function parseJson(raw, fallback) {
  if (!raw) return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}

export async function loadAllocationSettings(db) {
  await ensureAllocationSchema(db);
  const row = await db.prepare('SELECT * FROM allocation_settings WHERE id = 1').first();
  if (!row) return { ...defaultSettings(), updatedAt: null, updatedBy: '' };
  return {
    ...normalizeSettings({
      platformPriority: parseJson(row.platform_priority_json, []),
      globalSafetyStock: row.global_safety_stock,
      skuSafety: parseJson(row.sku_safety_json, {}),
    }),
    updatedAt: row.updated_at || null,
    updatedBy: row.updated_by || '',
  };
}

export async function saveAllocationSettings(db, raw, actor) {
  await ensureAllocationSchema(db);
  const settings = normalizeSettings(raw);
  const now = new Date().toISOString();
  await db.prepare(`
    INSERT INTO allocation_settings (
      id, platform_priority_json, global_safety_stock, sku_safety_json, updated_at, updated_by
    ) VALUES (1, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      platform_priority_json = excluded.platform_priority_json,
      global_safety_stock = excluded.global_safety_stock,
      sku_safety_json = excluded.sku_safety_json,
      updated_at = excluded.updated_at,
      updated_by = excluded.updated_by
  `).bind(
    JSON.stringify(settings.platformPriority),
    settings.globalSafetyStock,
    JSON.stringify(settings.skuSafety),
    now,
    String(actor || '').slice(0, 40),
  ).run();
  return { ...settings, updatedAt: now, updatedBy: String(actor || '').slice(0, 40) };
}

const COMBO_CODE_RE = /^BD[01]S\d{6}$/;
const COMBO_FETCH_CHUNK = 20;
let comboCache = { raw: null, byId: new Map() };

async function loadOrdersWithItems(db, lockedIds) {
  const orderRows = await db.prepare('SELECT * FROM platform_orders').all();
  const orders = (orderRows.results || []).map(orderRowToJson);
  const needed = [];
  for (const order of orders) {
    if (lockedIds.has(order.id) || orderNeedsShipping(order)) needed.push(order.id);
  }
  const itemsByOrderId = await loadOrderItemsMap(db, needed);
  return { orders, itemsByOrderId };
}

function comboIdsNeeded(itemsByOrderId) {
  const ids = new Set();
  for (const items of Object.values(itemsByOrderId || {})) {
    for (const item of items || []) {
      const barcode = String(item.matchedBarcode || item.barcode || '').trim().toUpperCase();
      const code = String(item.matchedCode || item.productCode || '').trim().toUpperCase();
      if (COMBO_CODE_RE.test(barcode)) ids.add(barcode);
      if (COMBO_CODE_RE.test(code)) ids.add(code);
    }
  }
  return ids;
}

async function loadCombos(env, neededIds) {
  const listRaw = await env.CACHE.get('combo:list');
  if (comboCache.raw !== listRaw) comboCache = { raw: listRaw, byId: new Map() };
  const list = listRaw ? JSON.parse(listRaw) : [];
  const known = new Map();
  for (const row of list) {
    const rawId = String(row && row.id || '').trim();
    if (rawId) known.set(rawId.toUpperCase(), rawId);
  }
  const want = [...(neededIds || [])].filter((id) => known.has(id) && !comboCache.byId.has(id));

  for (let i = 0; i < want.length; i += COMBO_FETCH_CHUNK) {
    const slice = want.slice(i, i + COMBO_FETCH_CHUNK);
    const part = await Promise.all(slice.map(async (id) => {
      const raw = await env.CACHE.get(`combo:${known.get(id)}`);
      if (!raw) return { id, members: [] };
      try { return JSON.parse(raw); } catch { return { id, members: [] }; }
    }));
    for (const combo of part) {
      const id = String(combo && (combo.id || combo.code) || '').toUpperCase();
      if (id) comboCache.byId.set(id, combo);
    }
  }

  const combos = [];
  for (const id of neededIds || []) {
    if (comboCache.byId.has(id)) combos.push(comboCache.byId.get(id));
    else combos.push({ id, members: [] });
  }
  return combos;
}

function newRunId() {
  return `alloc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export async function runAllocation(env, db, { actor } = {}) {
  await ensureAllocationSchema(db);
  const who = String(actor || 'owner').slice(0, 40);
  await syncProcessingFromPlatform(db, who);
  const settings = await loadAllocationSettings(db);
  const stockItems = await loadProductItems(env);
  const lockedOrders = await loadLockedOrders(db);
  const lockedIds = new Set(lockedOrders.map((row) => row.orderId));
  const { orders, itemsByOrderId } = await loadOrdersWithItems(db, lockedIds);
  const combos = await loadCombos(env, comboIdsNeeded(itemsByOrderId));
  const computed = allocateOrders({ orders, itemsByOrderId, stockItems, settings, lockedOrders, combos });
  await applyAllocationResults(db, computed.orders, who);
  const runId = newRunId();
  const ranAt = new Date().toISOString();

  await db.prepare(`
    INSERT INTO allocation_runs (
      run_id, ran_at, actor, stock_source, settings_json, summary_json, stock_meta_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).bind(
    runId,
    ranAt,
    who,
    STOCK_SOURCE.id,
    JSON.stringify(computed.settings),
    JSON.stringify(computed.summary),
    JSON.stringify(computed.stockMeta),
  ).run();

  return {
    ok: true,
    runId,
    ranAt,
    actor: who,
    stockSource: STOCK_SOURCE,
    lockedCount: lockedOrders.length,
    settings: computed.settings,
    stockMeta: computed.stockMeta,
    summary: computed.summary,
    orderCount: (computed.orders || []).length,
  };
}

function pageParams(query = {}) {
  const page = Math.max(1, Number(query.page) || 1);
  const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 50));
  return { page, pageSize, offset: (page - 1) * pageSize };
}

export async function loadLatestAllocation(db, query = {}) {
  await ensureAllocationSchema(db);
  await syncProcessingFromPlatform(db, 'system');
  const run = await db.prepare('SELECT * FROM allocation_runs ORDER BY id DESC LIMIT 1').first();
  const settings = await loadAllocationSettings(db);
  const picking = await pickingForOrders(db);
  const { page, pageSize, offset } = pageParams(query);
  const where = [];
  const binds = [];
  const platform = String(query.platform || '').trim().toLowerCase();
  const shop = String(query.shop || '').trim();
  if (platform) { where.push('o.platform = ?'); binds.push(platform); }
  if (shop) { where.push('(o.shop_id = ? OR o.shop_name = ?)'); binds.push(shop, shop); }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const totalRow = await db.prepare(`
    SELECT COUNT(*) AS n
    FROM platform_orders o
    LEFT JOIN order_processing p ON p.order_id = o.id
    ${whereSql}
  `).bind(...binds).first();
  const total = totalRow ? Number(totalRow.n) || 0 : 0;

  const orderRows = await db.prepare(`
    SELECT o.id, o.platform, o.shop_id, o.shop_name, o.platform_order_no, o.order_time,
           o.status, o.ship_status, p.process_status, p.sequence, p.shortages_json, p.lines_json
    FROM platform_orders o
    LEFT JOIN order_processing p ON p.order_id = o.id
    ${whereSql}
    ORDER BY CASE WHEN p.sequence IS NULL THEN 1 ELSE 0 END, p.sequence ASC, o.order_time ASC, o.id ASC
    LIMIT ? OFFSET ?
  `).bind(...binds, pageSize, offset).all();

  const orders = (orderRows.results || []).map((row) => ({
    orderId: row.id,
    platform: row.platform,
    shopId: row.shop_id,
    shopName: row.shop_name,
    platformOrderNo: row.platform_order_no,
    orderTime: row.order_time,
    status: row.status,
    shipStatus: row.ship_status,
    result: row.process_status,
    processStatus: row.process_status,
    sequence: row.sequence,
    skipReason: '',
    shortages: parseJson(row.shortages_json, []),
    lines: parseJson(row.lines_json, []),
  }));

  const emptySummary = { considered: 0, shippable: 0, shortage: 0, unmatched: 0, excluded: 0, reservedSkuCount: 0, reservedQty: 0 };
  return {
    ok: true,
    runId: run ? run.run_id : null,
    ranAt: run ? run.ran_at : null,
    actor: run ? run.actor : '',
    stockSource: STOCK_SOURCE,
    settings,
    summary: run ? parseJson(run.summary_json, emptySummary) : emptySummary,
    stockMeta: run ? parseJson(run.stock_meta_json, { itemCount: 0, missingUsaleStock: 0 }) : { itemCount: 0, missingUsaleStock: 0 },
    orders,
    reserved: picking,
    picking,
    page,
    pageSize,
    total,
  };
}

export function pickingCsv(picking) {
  const header = ['品項條碼', '商品編號', '品名', '樣式', '尺寸', '揀貨數量', 'SKU'];
  const lines = [header.join(',')];
  for (const row of picking || []) {
    const cells = [row.barcode, row.code, row.name, row.style, row.size, row.qty, row.skuKey]
      .map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`);
    lines.push(cells.join(','));
  }
  return `\uFEFF${lines.join('\n')}\n`;
}
