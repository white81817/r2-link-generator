// momo／mo+ 連線器骨架。規格尚未公開，這裡不猜測任何平台端點。
// 之後把賣家後台下載的規格接到 fetchOrders / mapToPlatformOrders。
//
// mo+ 兩家店共用一個 secret：MOPLUS_SHOPS，JSON 陣列
// [{ shopId, shopName, token, webhookSecret }]
// 狀態回應不會帶出 token 或 webhookSecret。

import { relayConfigured } from './relay.js';
import { normalizeOrder } from './platform-orders.js';

export const MOMO_SECRET_NAMES = [
  'MOMO_SUPPLIER_NO',
  'MOMO_ACCOUNT',
  'MOMO_PASSWORD',
  'RELAY_TOKEN',
];

function str(v) {
  if (v === undefined || v === null) return '';
  return String(v).trim();
}

function missingOf(env, names) {
  return names.filter((name) => !env[name]);
}

export function momoOtpLast3(env) {
  const override = str(env && env.MOMO_OTP_LAST3);
  if (override) return override.slice(-3);
  const serial = str(env && env.MOMO_OTP_SERIAL).replace(/\s+/g, '');
  if (serial.length >= 3) return serial.slice(-3);
  return '';
}

export function momoConfigStatus(env) {
  const missing = missingOf(env, MOMO_SECRET_NAMES);
  const otpLast3 = momoOtpLast3(env);
  if (!otpLast3) missing.push('MOMO_OTP_SERIAL');
  return {
    platform: 'momo',
    enabled: false,
    configured: missing.length === 0,
    specReady: false,
    missing,
    relay: relayConfigured(env),
    otpConfigured: Boolean(otpLast3),
    otpSource: str(env && env.MOMO_OTP_LAST3) ? 'MOMO_OTP_LAST3' : (otpLast3 ? 'MOMO_OTP_SERIAL' : ''),
    todo: 'TODO: 等負責人從賣家後台下載 API 規格後，再實作 fetchOrders / mapToPlatformOrders / sync。不要自行猜測端點。',
  };
}

export function parseMoplusShops(env) {
  const raw = env && env.MOPLUS_SHOPS;
  if (!raw) return { shops: [], error: '' };
  let parsed;
  try {
    parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return { shops: [], error: 'MOPLUS_SHOPS 不是合法 JSON' };
  }
  if (!Array.isArray(parsed)) return { shops: [], error: 'MOPLUS_SHOPS 必須是陣列' };
  const shops = [];
  const seen = new Set();
  for (const row of parsed) {
    const shopId = str(row && row.shopId);
    const shopName = str(row && row.shopName);
    const token = str(row && row.token);
    const webhookSecret = str(row && row.webhookSecret);
    if (!shopId || seen.has(shopId)) continue;
    seen.add(shopId);
    shops.push({ shopId, shopName, token, webhookSecret });
  }
  return { shops, error: '' };
}

function publicShopStatus(shop, relay) {
  const missing = [];
  if (!shop.shopName) missing.push('shopName');
  if (!shop.token) missing.push('token');
  if (!shop.webhookSecret) missing.push('webhookSecret');
  if (!relay) missing.push('RELAY_TOKEN');
  return {
    shopId: shop.shopId,
    shopName: shop.shopName,
    enabled: false,
    configured: missing.length === 0,
    specReady: false,
    webhookConfigured: Boolean(shop.webhookSecret),
    missing,
  };
}

export function moplusConfigStatus(env) {
  const parsed = parseMoplusShops(env);
  const relay = relayConfigured(env);
  const shops = parsed.shops.map((shop) => publicShopStatus(shop, relay));
  const missing = [];
  if (!env.MOPLUS_SHOPS) missing.push('MOPLUS_SHOPS');
  if (parsed.error) missing.push('MOPLUS_SHOPS');
  if (!relay) missing.push('RELAY_TOKEN');
  return {
    platform: 'moplus',
    enabled: false,
    configured: shops.length > 0 && shops.every((shop) => shop.configured) && !parsed.error,
    specReady: false,
    missing,
    relay,
    shopCount: shops.length,
    shops,
    error: parsed.error,
    todo: 'TODO: 等負責人從賣家後台下載 API 規格後，再實作 fetchOrders / mapToPlatformOrders / sync。不要自行猜測端點。',
  };
}

export function findMoplusShop(env, shopId) {
  const id = str(shopId);
  return parseMoplusShops(env).shops.find((shop) => shop.shopId === id) || null;
}

export function tagMoplusOrder(raw, shop) {
  const order = normalizeOrder({
    ...(raw && typeof raw === 'object' ? raw : {}),
    platform: 'moplus',
    shopId: shop.shopId,
    shopName: shop.shopName,
    source: (raw && raw.source) || 'moplus-api',
  }, 'moplus');
  return order;
}

function secretsMatch(got, expected) {
  const a = String(got || '');
  const b = String(expected || '');
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < b.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function verifyMoplusWebhook(env, shopId, provided) {
  const parsed = parseMoplusShops(env);
  if (!env.MOPLUS_SHOPS || parsed.error || !parsed.shops.length) {
    return { ok: false, status: 503, error: parsed.error || 'MOPLUS_SHOPS 尚未設定' };
  }
  const shop = parsed.shops.find((row) => row.shopId === str(shopId));
  if (!shop) return { ok: false, status: 404, error: '找不到這家 mo+ 店' };
  if (!shop.webhookSecret) return { ok: false, status: 503, error: '這家店尚未設定 webhookSecret' };
  if (!secretsMatch(provided, shop.webhookSecret)) return { ok: false, status: 401, error: '未授權' };
  return { ok: true, shop: { shopId: shop.shopId, shopName: shop.shopName } };
}

export async function writeConnectorSyncLog(db, row) {
  if (!db) return;
  const now = new Date().toISOString();
  await db.prepare(`
    INSERT INTO platform_order_sync_log (
      platform, source, started_at, finished_at, order_count, upserted, failed, unmatched_items, error, actor
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    row.platform,
    row.source,
    row.startedAt || now,
    row.finishedAt || now,
    row.orderCount || 0,
    row.upserted || 0,
    row.failed || 0,
    row.unmatchedItems || 0,
    str(row.error).slice(0, 500),
    str(row.actor).slice(0, 40),
  ).run();
}

export function createConnector(def) {
  return {
    platform: def.platform,
    status: def.status,
    async fetchOrders() {
      // TODO: 規格到位後改為經 relay 呼叫平台訂單 API。
      return { ok: false, disabled: true, error: `${def.platform} API 規格尚未接入` };
    },
    mapToPlatformOrders(rawOrders, shop) {
      // TODO: 規格到位後把平台訂單轉成 platform_orders / items 匯入形狀。
      if (def.platform === 'moplus' && shop) {
        return (rawOrders || []).map((row) => tagMoplusOrder(row, shop));
      }
      return [];
    },
    async sync(env, db, options = {}) {
      // TODO: 規格到位後寫入 D1。規格未到前仍依店家留下 sync log，方便之後對帳。
      const shopId = str(options.shopId);
      await writeConnectorSyncLog(db, {
        platform: def.platform,
        source: `${def.platform}-api`,
        failed: 1,
        error: `${def.platform} API 規格尚未接入${shopId ? `；shopId=${shopId}` : ''}`,
        actor: str(options.actor || shopId || def.platform).slice(0, 40),
      });
      return { ok: false, disabled: true, enabled: false, shopId, error: `${def.platform} API 規格尚未接入` };
    },
  };
}

export const momoConnector = createConnector({
  platform: 'momo',
  status: momoConfigStatus,
});

export const moplusConnector = createConnector({
  platform: 'moplus',
  status: moplusConfigStatus,
});

export async function syncMoplusShops(env, db, options = {}) {
  const status = moplusConfigStatus(env);
  if (!status.configured) {
    return { ok: false, disabled: true, enabled: false, status: 503, error: 'mo+ 尚未設定完成', missing: status.missing, shops: status.shops };
  }
  const wanted = str(options.shopId);
  const targets = wanted ? status.shops.filter((shop) => shop.shopId === wanted) : status.shops;
  if (wanted && !targets.length) {
    return { ok: false, status: 404, error: '找不到這家 mo+ 店' };
  }
  const results = [];
  for (const shop of targets) {
    const result = await moplusConnector.sync(env, db, { shopId: shop.shopId, actor: shop.shopId });
    results.push({ shopId: shop.shopId, shopName: shop.shopName, ...result });
  }
  return { ok: false, disabled: true, enabled: false, specReady: false, results };
}

export async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text || '')));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
