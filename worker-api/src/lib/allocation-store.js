// 配貨設定與最近一次結果存在 D1。若 migration 尚未套用，第一次使用時建立資料表。

import { loadProductItems, orderRowToJson } from './platform-orders.js';
import {
  STOCK_SOURCE,
  allocateOrders,
  defaultSettings,
  normalizeSettings,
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

export async function ensureAllocationSchema(db) {
  for (const sql of SCHEMA_STATEMENTS) {
    await db.prepare(sql).run();
  }
  await ensureProcessingSchema(db);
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

async function loadOrdersWithItems(db) {
  const orderRows = await db.prepare('SELECT * FROM platform_orders').all();
  const orders = (orderRows.results || []).map(orderRowToJson);
  const itemsByOrderId = await loadOrderItemsMap(db);
  return { orders, itemsByOrderId };
}

async function loadCombos(env) {
  const listRaw = await env.CACHE.get('combo:list');
  const list = listRaw ? JSON.parse(listRaw) : [];
  const combos = [];
  for (const row of list) {
    const id = row && row.id;
    if (!id) continue;
    const raw = await env.CACHE.get(`combo:${id}`);
    if (!raw) {
      combos.push({ id, members: [] });
      continue;
    }
    try { combos.push(JSON.parse(raw)); } catch { combos.push({ id, members: [] }); }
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
  const combos = await loadCombos(env);
  const { orders, itemsByOrderId } = await loadOrdersWithItems(db);
  const lockedOrders = await loadLockedOrders(db);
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
    ...computed,
  };
}

export async function loadLatestAllocation(db) {
  await ensureAllocationSchema(db);
  await syncProcessingFromPlatform(db, 'system');
  const run = await db.prepare('SELECT * FROM allocation_runs ORDER BY id DESC LIMIT 1').first();
  const settings = await loadAllocationSettings(db);
  const picking = await pickingForOrders(db);
  if (!run) {
    return {
      ok: true,
      runId: null,
      ranAt: null,
      stockSource: STOCK_SOURCE,
      settings,
      summary: { considered: 0, shippable: 0, shortage: 0, unmatched: 0, excluded: 0, reservedSkuCount: 0, reservedQty: 0 },
      orders: [],
      reserved: [],
      picking,
      stockMeta: { itemCount: 0, missingUsaleStock: 0 },
    };
  }

  const orderRows = await db.prepare(`
    SELECT o.*, p.process_status, p.sequence, p.shortages_json, p.lines_json
    FROM platform_orders o
    LEFT JOIN order_processing p ON p.order_id = o.id
    ORDER BY CASE WHEN p.sequence IS NULL THEN 1 ELSE 0 END, p.sequence ASC, o.order_time ASC, o.id ASC
  `).all();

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

  return {
    ok: true,
    runId: run.run_id,
    ranAt: run.ran_at,
    actor: run.actor,
    stockSource: STOCK_SOURCE,
    settings,
    summary: parseJson(run.summary_json, {}),
    stockMeta: parseJson(run.stock_meta_json, {}),
    orders,
    reserved: picking,
    picking,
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
