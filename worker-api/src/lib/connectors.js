// momo／mo+ 連線器骨架。規格尚未公開，這裡不猜測任何平台端點。
// 之後把賣家後台下載的規格接到 fetchOrders / mapToPlatformOrders。

import { relayConfigured } from './relay.js';

export const MOMO_SECRET_NAMES = [
  'MOMO_SUPPLIER_NO',
  'MOMO_ACCOUNT',
  'MOMO_PASSWORD',
  'MOMO_OTP_LAST3',
  'RELAY_TOKEN',
];

export const MOPLUS_SECRET_NAMES = [
  'MOPLUS_API_TOKEN',
  'RELAY_TOKEN',
];

function missingOf(env, names) {
  return names.filter((name) => !env[name]);
}

function pendingSpecStatus(platform, env, secretNames) {
  const missing = missingOf(env, secretNames);
  return {
    platform,
    // 規格還沒接入，即使密鑰齊了也維持停用，避免誤打未知端點。
    enabled: false,
    configured: missing.length === 0,
    specReady: false,
    missing,
    relay: relayConfigured(env),
    todo: 'TODO: 等負責人從賣家後台下載 API 規格後，再實作 fetchOrders / mapToPlatformOrders / sync。不要自行猜測端點。',
  };
}

export function momoConfigStatus(env) {
  return pendingSpecStatus('momo', env, MOMO_SECRET_NAMES);
}

export function moplusConfigStatus(env) {
  const status = pendingSpecStatus('moplus', env, MOPLUS_SECRET_NAMES);
  status.webhookConfigured = Boolean(env.MOPLUS_WEBHOOK_SECRET);
  if (!env.MOPLUS_WEBHOOK_SECRET) status.missing = [...status.missing, 'MOPLUS_WEBHOOK_SECRET'];
  return status;
}

export function createConnector(def) {
  return {
    platform: def.platform,
    status: def.status,
    async fetchOrders() {
      // TODO: 規格到位後改為經 relay 呼叫平台訂單 API。
      return { ok: false, disabled: true, error: `${def.platform} API 規格尚未接入` };
    },
    mapToPlatformOrders() {
      // TODO: 規格到位後把平台訂單轉成 platform_orders / items 匯入形狀。
      return [];
    },
    async sync() {
      // TODO: 規格到位後寫入 D1，並留下 sync log。
      return { ok: false, disabled: true, error: `${def.platform} API 規格尚未接入` };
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

export function verifyMoplusWebhook(env, provided) {
  if (!env.MOPLUS_WEBHOOK_SECRET) {
    return { ok: false, status: 503, error: 'MOPLUS_WEBHOOK_SECRET 尚未設定' };
  }
  const got = String(provided || '');
  const expected = String(env.MOPLUS_WEBHOOK_SECRET);
  if (!got || got.length !== expected.length) return { ok: false, status: 401, error: '未授權' };
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= got.charCodeAt(i) ^ expected.charCodeAt(i);
  if (diff !== 0) return { ok: false, status: 401, error: '未授權' };
  return { ok: true };
}

export async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text || '')));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
