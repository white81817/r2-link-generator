// momo 購物 SCM 連線器骨架。規格尚未公開，這裡不猜測任何平台端點。
// mo+ 已改走 worker-api/src/lib/moplus.js 與 moplus-sync.js。

import { relayConfigured } from './relay.js';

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

export function createConnector(def) {
  return {
    platform: def.platform,
    status: def.status,
    async fetchOrders() {
      return { ok: false, disabled: true, error: `${def.platform} API 規格尚未接入` };
    },
    mapToPlatformOrders() {
      return [];
    },
    async sync() {
      return { ok: false, disabled: true, error: `${def.platform} API 規格尚未接入` };
    },
  };
}

export const momoConnector = createConnector({
  platform: 'momo',
  status: momoConfigStatus,
});

export async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text || '')));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
