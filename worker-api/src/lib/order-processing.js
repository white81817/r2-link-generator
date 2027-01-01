// 訂單內部處理狀態。不改平台 status，也不呼叫平台 API。

import { chunkIds, runD1Batch } from './d1-batch.js';
import { itemRowToJson, orderRowToJson } from './platform-orders.js';
import {
  LOCKED_PROCESS_STATUSES,
  PROCESS_CANCELLED,
  PROCESS_HOLD,
  PROCESS_PACKED,
  PROCESS_PENDING,
  PROCESS_PICKING,
  PROCESS_SHIPPABLE,
  PROCESS_SHIPPED,
  PROCESS_STATUSES,
  REALLOC_PROCESS_STATUSES,
  canTransitionProcess,
  platformLifecycle,
} from './allocation.js';

const PROCESSING_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS order_processing (
    order_id INTEGER PRIMARY KEY,
    platform TEXT NOT NULL,
    platform_order_no TEXT NOT NULL,
    process_status TEXT NOT NULL,
    held_from TEXT,
    sequence INTEGER,
    shortages_json TEXT,
    lines_json TEXT,
    updated_at TEXT,
    updated_by TEXT,
    UNIQUE (platform, platform_order_no)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_order_processing_status ON order_processing (process_status)`,
  `CREATE TABLE IF NOT EXISTS order_reservations (
    order_id INTEGER NOT NULL,
    sku_key TEXT NOT NULL,
    barcode TEXT,
    code TEXT,
    name TEXT,
    style TEXT,
    size TEXT,
    qty INTEGER NOT NULL,
    PRIMARY KEY (order_id, sku_key)
  )`,
  `CREATE TABLE IF NOT EXISTS order_processing_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER,
    platform TEXT,
    platform_order_no TEXT,
    from_status TEXT,
    to_status TEXT,
    actor TEXT,
    note TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_order_processing_log_order ON order_processing_log (order_id, id)`,
];

function parseJson(raw, fallback) {
  if (!raw) return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}

let processingSchemaReady = false;

export async function ensureProcessingSchema(db) {
  if (processingSchemaReady) return;
  await runD1Batch(db, PROCESSING_SCHEMA.map((sql) => db.prepare(sql)));
  processingSchemaReady = true;
}

function processingUpsert(db, row) {
  return db.prepare(`
    INSERT INTO order_processing (
      order_id, platform, platform_order_no, process_status, held_from, sequence,
      shortages_json, lines_json, updated_at, updated_by
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(order_id) DO UPDATE SET
      platform = excluded.platform,
      platform_order_no = excluded.platform_order_no,
      process_status = excluded.process_status,
      held_from = excluded.held_from,
      sequence = excluded.sequence,
      shortages_json = excluded.shortages_json,
      lines_json = excluded.lines_json,
      updated_at = excluded.updated_at,
      updated_by = excluded.updated_by
  `).bind(
    row.orderId, row.platform, row.platformOrderNo, row.processStatus, row.heldFrom || null,
    row.sequence == null ? null : row.sequence,
    JSON.stringify(row.shortages || []), JSON.stringify(row.lines || []),
    row.updatedAt, String(row.updatedBy || '').slice(0, 40),
  );
}

function logInsert(db, row) {
  return db.prepare(`
    INSERT INTO order_processing_log (
      order_id, platform, platform_order_no, from_status, to_status, actor, note, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    row.orderId, row.platform, row.platformOrderNo, row.fromStatus || '', row.toStatus,
    String(row.actor || '').slice(0, 40), String(row.note || '').slice(0, 200),
    row.createdAt || new Date().toISOString(),
  );
}

async function writeLog(db, row) {
  await logInsert(db, row).run();
}

async function releaseReservations(db, orderId) {
  await db.prepare('DELETE FROM order_reservations WHERE order_id = ?').bind(orderId).run();
}

async function releaseReservationsMany(db, orderIds) {
  const statements = [];
  for (const ids of chunkIds(orderIds)) {
    statements.push(
      db.prepare(`DELETE FROM order_reservations WHERE order_id IN (${ids.map(() => '?').join(',')})`).bind(...ids),
    );
  }
  await runD1Batch(db, statements);
}

async function saveProcessing(db, row) {
  await processingUpsert(db, row).run();
}

export async function loadProcessingMap(db) {
  await ensureProcessingSchema(db);
  const rows = await db.prepare('SELECT * FROM order_processing').all();
  const map = new Map();
  for (const row of rows.results || []) map.set(row.order_id, row);
  return map;
}

export async function syncProcessingFromPlatform(db, actor = 'system') {
  await ensureProcessingSchema(db);
  const orders = await db.prepare(
    'SELECT id, platform, platform_order_no, status, ship_status FROM platform_orders',
  ).all();
  const processing = await loadProcessingMap(db);
  const now = new Date().toISOString();
  const releaseIds = [];
  const writes = [];
  let changed = 0;

  for (const raw of orders.results || []) {
    const order = orderRowToJson(raw);
    const life = platformLifecycle(order);
    const current = processing.get(order.id);
    const from = current ? current.process_status : '';

    if (life === 'cancelled') {
      if (from !== PROCESS_CANCELLED) {
        releaseIds.push(order.id);
        writes.push({
          save: {
            orderId: order.id,
            platform: order.platform,
            platformOrderNo: order.platformOrderNo,
            processStatus: PROCESS_CANCELLED,
            heldFrom: null,
            sequence: null,
            shortages: [],
            lines: current ? parseJson(current.lines_json, []) : [],
            updatedAt: now,
            updatedBy: actor,
          },
          log: {
            orderId: order.id, platform: order.platform, platformOrderNo: order.platformOrderNo,
            fromStatus: from || PROCESS_PENDING, toStatus: PROCESS_CANCELLED, actor,
            note: '平台狀態為取消，已釋放預留庫存', createdAt: now,
          },
        });
        changed += 1;
      }
      continue;
    }

    if (life === 'shipped') {
      if (from !== PROCESS_SHIPPED && from !== PROCESS_CANCELLED) {
        releaseIds.push(order.id);
        writes.push({
          save: {
            orderId: order.id,
            platform: order.platform,
            platformOrderNo: order.platformOrderNo,
            processStatus: PROCESS_SHIPPED,
            heldFrom: null,
            sequence: current ? current.sequence : null,
            shortages: [],
            lines: current ? parseJson(current.lines_json, []) : [],
            updatedAt: now,
            updatedBy: actor,
          },
          log: {
            orderId: order.id, platform: order.platform, platformOrderNo: order.platformOrderNo,
            fromStatus: from || PROCESS_PENDING, toStatus: PROCESS_SHIPPED, actor,
            note: '平台狀態已出貨', createdAt: now,
          },
        });
        changed += 1;
      }
      continue;
    }

    if (!current) {
      writes.push({
        save: {
          orderId: order.id,
          platform: order.platform,
          platformOrderNo: order.platformOrderNo,
          processStatus: PROCESS_PENDING,
          heldFrom: null,
          sequence: null,
          shortages: [],
          lines: [],
          updatedAt: now,
          updatedBy: actor,
        },
        log: {
          orderId: order.id, platform: order.platform, platformOrderNo: order.platformOrderNo,
          fromStatus: '', toStatus: PROCESS_PENDING, actor, note: '新訂單', createdAt: now,
        },
      });
      changed += 1;
    }
  }

  if (releaseIds.length) await releaseReservationsMany(db, releaseIds);
  const statements = [];
  for (const row of writes) {
    statements.push(processingUpsert(db, row.save));
    statements.push(logInsert(db, row.log));
  }
  await runD1Batch(db, statements);
  return { changed };
}

export async function loadLockedOrders(db) {
  await ensureProcessingSchema(db);
  const rows = await db.prepare('SELECT * FROM order_processing').all();
  const reserved = await db.prepare('SELECT * FROM order_reservations').all();
  const linesByOrder = new Map();
  for (const row of reserved.results || []) {
    if (!linesByOrder.has(row.order_id)) linesByOrder.set(row.order_id, []);
    linesByOrder.get(row.order_id).push({
      skuKey: row.sku_key,
      barcode: row.barcode,
      code: row.code,
      name: row.name,
      style: row.style,
      size: row.size,
      qty: row.qty,
    });
  }
  const locked = [];
  for (const row of rows.results || []) {
    const lines = linesByOrder.get(row.order_id) || [];
    const holds = LOCKED_PROCESS_STATUSES.has(row.process_status)
      || (row.process_status === PROCESS_HOLD && lines.length > 0);
    if (!holds) continue;
    locked.push({
      orderId: row.order_id,
      sequence: row.sequence,
      processStatus: row.process_status,
      lines,
    });
  }
  return locked;
}

export async function applyAllocationResults(db, results, actor) {
  await ensureProcessingSchema(db);
  const now = new Date().toISOString();
  const processing = await loadProcessingMap(db);
  const releaseIds = [];
  const statements = [];

  // 只重寫這次有重新評估的訂單預留；已鎖定訂單的預留不動。
  for (const row of results || []) {
    const current = processing.get(row.orderId);
    const from = current ? current.process_status : PROCESS_PENDING;
    if (current && !REALLOC_PROCESS_STATUSES.has(from) && from !== PROCESS_PENDING) continue;

    releaseIds.push(row.orderId);
    if (row.result === PROCESS_SHIPPABLE) {
      for (const line of row.lines || []) {
        statements.push(db.prepare(`
          INSERT INTO order_reservations (order_id, sku_key, barcode, code, name, style, size, qty)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).bind(
          row.orderId, line.skuKey, line.barcode || '', line.code || '', line.name || '',
          line.style || '', line.size || '', line.qty || 0,
        ));
      }
    }

    statements.push(processingUpsert(db, {
      orderId: row.orderId,
      platform: row.platform,
      platformOrderNo: row.platformOrderNo,
      processStatus: row.result,
      heldFrom: null,
      sequence: row.sequence,
      shortages: row.shortages || [],
      lines: row.lines || [],
      updatedAt: now,
      updatedBy: actor,
    }));
    if (from !== row.result) {
      statements.push(logInsert(db, {
        orderId: row.orderId, platform: row.platform, platformOrderNo: row.platformOrderNo,
        fromStatus: from, toStatus: row.result, actor, note: '配貨', createdAt: now,
      }));
    }
  }

  if (releaseIds.length) await releaseReservationsMany(db, releaseIds);
  await runD1Batch(db, statements);
}

export async function changeProcessStatus(db, { orderIds, status, actor, note }) {
  await ensureProcessingSchema(db);
  if (!PROCESS_STATUSES.includes(status)) return { ok: false, error: '不支援的處理狀態' };
  const ids = [...new Set((orderIds || []).map((id) => Number(id)).filter((id) => Number.isFinite(id)))];
  if (!ids.length) return { ok: false, error: '沒有選取訂單' };

  const now = new Date().toISOString();
  const updated = [];
  const errors = [];
  for (const orderId of ids) {
    const order = await db.prepare('SELECT * FROM platform_orders WHERE id = ?').bind(orderId).first();
    if (!order) { errors.push(`找不到訂單 ${orderId}`); continue; }
    const current = await db.prepare('SELECT * FROM order_processing WHERE order_id = ?').bind(orderId).first();
    const from = current ? current.process_status : PROCESS_PENDING;
    let to = status;
    let heldFrom = current ? current.held_from : null;

    if (status === PROCESS_HOLD) {
      if (from === PROCESS_HOLD) { updated.push(orderId); continue; }
      if (!canTransitionProcess(from, PROCESS_HOLD) && from !== PROCESS_PENDING) {
        errors.push(`${order.platform_order_no} 目前是${from}，不能暫停`);
        continue;
      }
      heldFrom = from;
    } else if (from === PROCESS_HOLD && status === PROCESS_PENDING) {
      to = current.held_from || PROCESS_PENDING;
      heldFrom = null;
    } else if (!canTransitionProcess(from, status)) {
      errors.push(`${order.platform_order_no} 不能從${from}改成${status}`);
      continue;
    }

    if (to === PROCESS_SHIPPED || to === PROCESS_CANCELLED) {
      await releaseReservations(db, orderId);
    }

    await saveProcessing(db, {
      orderId,
      platform: order.platform,
      platformOrderNo: order.platform_order_no,
      processStatus: to,
      heldFrom,
      sequence: current ? current.sequence : null,
      shortages: current ? parseJson(current.shortages_json, []) : [],
      lines: current ? parseJson(current.lines_json, []) : [],
      updatedAt: now,
      updatedBy: actor,
    });
    await writeLog(db, {
      orderId, platform: order.platform, platformOrderNo: order.platform_order_no,
      fromStatus: from, toStatus: to, actor, note: note || '手動變更', createdAt: now,
    });
    updated.push(orderId);
  }
  return { ok: errors.length === 0, updated, errors };
}

export function attachProcessing(order, row) {
  const processStatus = row ? row.process_status : PROCESS_PENDING;
  return {
    ...order,
    processStatus,
    processSequence: row ? row.sequence : null,
    shortages: row ? parseJson(row.shortages_json, []) : [],
    processLines: row ? parseJson(row.lines_json, []) : [],
    processUpdatedAt: row ? row.updated_at : null,
    processUpdatedBy: row ? row.updated_by : '',
  };
}

export async function processCounts(db) {
  await ensureProcessingSchema(db);
  const rows = await db.prepare(
    'SELECT process_status AS status, COUNT(*) AS n FROM order_processing GROUP BY process_status',
  ).all();
  const counts = { 全部: 0 };
  for (const status of PROCESS_STATUSES) counts[status] = 0;
  for (const row of rows.results || []) {
    counts[row.status] = row.n;
    counts['全部'] += row.n;
  }
  const orderCount = await db.prepare('SELECT COUNT(*) AS n FROM platform_orders').first();
  counts['全部'] = orderCount ? orderCount.n : counts['全部'];
  return counts;
}

export async function pickingForOrders(db, orderIds) {
  await ensureProcessingSchema(db);
  let sql = 'SELECT * FROM order_reservations';
  const binds = [];
  if (orderIds && orderIds.length) {
    sql += ` WHERE order_id IN (${orderIds.map(() => '?').join(',')})`;
    binds.push(...orderIds);
  } else {
    sql = `SELECT r.* FROM order_reservations r
      JOIN order_processing p ON p.order_id = r.order_id
      WHERE p.process_status = ?`;
    binds.push(PROCESS_SHIPPABLE);
  }
  const rows = await db.prepare(sql).bind(...binds).all();
  const map = new Map();
  for (const row of rows.results || []) {
    const prev = map.get(row.sku_key) || {
      skuKey: row.sku_key, barcode: row.barcode, code: row.code, name: row.name,
      style: row.style, size: row.size, qty: 0,
    };
    prev.qty += Number(row.qty) || 0;
    map.set(row.sku_key, prev);
  }
  return [...map.values()].sort((a, b) => String(a.skuKey).localeCompare(String(b.skuKey)));
}

export async function loadOrderItemsMap(db, orderIds) {
  const itemsByOrderId = {};
  const ids = orderIds == null ? null : [...new Set((orderIds || []).map((id) => Number(id)).filter((id) => Number.isFinite(id)))];
  if (ids && !ids.length) return itemsByOrderId;

  const rows = [];
  if (!ids) {
    const itemRows = await db.prepare('SELECT * FROM platform_order_items').all();
    rows.push(...(itemRows.results || []));
  } else {
    for (const chunk of chunkIds(ids)) {
      const itemRows = await db.prepare(
        `SELECT * FROM platform_order_items WHERE order_id IN (${chunk.map(() => '?').join(',')})`,
      ).bind(...chunk).all();
      rows.push(...(itemRows.results || []));
    }
  }

  for (const row of rows) {
    if (!itemsByOrderId[row.order_id]) itemsByOrderId[row.order_id] = [];
    itemsByOrderId[row.order_id].push(itemRowToJson(row));
  }
  return itemsByOrderId;
}

export { PROCESS_PICKING, PROCESS_PACKED, PROCESS_SHIPPABLE };
