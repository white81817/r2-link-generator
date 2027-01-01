// 配貨設定與最近一次結果存在 D1。若 migration 尚未套用，第一次使用時建立資料表。

import { loadProductItems, orderRowToJson, itemRowToJson } from './platform-orders.js';
import {
  STOCK_SOURCE,
  allocateOrders,
  defaultSettings,
  normalizeSettings,
} from './allocation.js';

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
  const itemRows = await db.prepare('SELECT * FROM platform_order_items').all();
  const orders = (orderRows.results || []).map(orderRowToJson);
  const itemsByOrderId = {};
  for (const row of itemRows.results || []) {
    const id = row.order_id;
    if (!itemsByOrderId[id]) itemsByOrderId[id] = [];
    itemsByOrderId[id].push(itemRowToJson(row));
  }
  return { orders, itemsByOrderId };
}

function newRunId() {
  return `alloc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export async function runAllocation(env, db, { actor } = {}) {
  await ensureAllocationSchema(db);
  const settings = await loadAllocationSettings(db);
  const stockItems = await loadProductItems(env);
  const { orders, itemsByOrderId } = await loadOrdersWithItems(db);
  const computed = allocateOrders({ orders, itemsByOrderId, stockItems, settings });
  const runId = newRunId();
  const ranAt = new Date().toISOString();

  const oldRuns = await db.prepare('SELECT run_id FROM allocation_runs').all();
  for (const row of oldRuns.results || []) {
    await db.prepare('DELETE FROM allocation_order_results WHERE run_id = ?').bind(row.run_id).run();
    await db.prepare('DELETE FROM allocation_reserved WHERE run_id = ?').bind(row.run_id).run();
    await db.prepare('DELETE FROM allocation_runs WHERE run_id = ?').bind(row.run_id).run();
  }

  await db.prepare(`
    INSERT INTO allocation_runs (
      run_id, ran_at, actor, stock_source, settings_json, summary_json, stock_meta_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).bind(
    runId,
    ranAt,
    String(actor || '').slice(0, 40),
    STOCK_SOURCE.id,
    JSON.stringify(computed.settings),
    JSON.stringify(computed.summary),
    JSON.stringify(computed.stockMeta),
  ).run();

  for (const row of computed.orders) {
    await db.prepare(`
      INSERT INTO allocation_order_results (
        run_id, order_id, platform, shop_id, shop_name, platform_order_no, order_time,
        status, ship_status, result, sequence, skip_reason, shortages_json, lines_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      runId, row.orderId, row.platform, row.shopId, row.shopName, row.platformOrderNo, row.orderTime,
      row.status, row.shipStatus, row.result, row.sequence, row.skipReason || '',
      JSON.stringify(row.shortages || []), JSON.stringify(row.lines || []),
    ).run();
  }

  for (const row of computed.reserved) {
    await db.prepare(`
      INSERT INTO allocation_reserved (
        run_id, sku_key, barcode, code, name, style, size,
        stock_qty, safety_qty, available_qty, reserved_qty, remaining_qty
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      runId, row.skuKey, row.barcode, row.code, row.name, row.style, row.size,
      row.stockQty, row.safetyQty, row.availableQty, row.reservedQty, row.remainingQty,
    ).run();
  }

  return {
    ok: true,
    runId,
    ranAt,
    actor: String(actor || '').slice(0, 40),
    stockSource: STOCK_SOURCE,
    ...computed,
  };
}

export async function loadLatestAllocation(db) {
  await ensureAllocationSchema(db);
  const run = await db.prepare('SELECT * FROM allocation_runs ORDER BY id DESC LIMIT 1').first();
  const settings = await loadAllocationSettings(db);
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
      picking: [],
      stockMeta: { itemCount: 0, missingUsaleStock: 0 },
    };
  }

  const orderRows = await db.prepare(
    'SELECT * FROM allocation_order_results WHERE run_id = ? ORDER BY CASE WHEN sequence IS NULL THEN 1 ELSE 0 END, sequence ASC, id ASC',
  ).bind(run.run_id).all();
  const reservedRows = await db.prepare(
    'SELECT * FROM allocation_reserved WHERE run_id = ? ORDER BY sku_key ASC',
  ).bind(run.run_id).all();

  const orders = (orderRows.results || []).map((row) => ({
    orderId: row.order_id,
    platform: row.platform,
    shopId: row.shop_id,
    shopName: row.shop_name,
    platformOrderNo: row.platform_order_no,
    orderTime: row.order_time,
    status: row.status,
    shipStatus: row.ship_status,
    result: row.result,
    sequence: row.sequence,
    skipReason: row.skip_reason,
    shortages: parseJson(row.shortages_json, []),
    lines: parseJson(row.lines_json, []),
  }));
  const reserved = (reservedRows.results || []).map((row) => ({
    skuKey: row.sku_key,
    barcode: row.barcode,
    code: row.code,
    name: row.name,
    style: row.style,
    size: row.size,
    stockQty: row.stock_qty,
    safetyQty: row.safety_qty,
    availableQty: row.available_qty,
    reservedQty: row.reserved_qty,
    remainingQty: row.remaining_qty,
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
    reserved,
    picking: reserved.map((row) => ({
      skuKey: row.skuKey,
      barcode: row.barcode,
      code: row.code,
      name: row.name,
      style: row.style,
      size: row.size,
      qty: row.reservedQty,
    })),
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
