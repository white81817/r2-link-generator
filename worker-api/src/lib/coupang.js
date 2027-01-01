// 酷澎 Open API：HMAC 簽章 + 訂單列表。金鑰未設定時安全停用。
// 呼叫一律經固定 IP relay，避免 Cloudflare 動態出口 IP。

const RELAY_URL = 'https://relay.migee.io/agent/proxy';
const COUPANG_HOST = 'https://api-gateway.coupang.com';
const ORDERS_PATH_PREFIX = '/v2/providers/openapi/apis/api/v5/vendors/';

export function coupangConfigStatus(env) {
  const missing = [];
  if (!env.COUPANG_ACCESS_KEY) missing.push('COUPANG_ACCESS_KEY');
  if (!env.COUPANG_SECRET_KEY) missing.push('COUPANG_SECRET_KEY');
  if (!env.COUPANG_VENDOR_ID) missing.push('COUPANG_VENDOR_ID');
  if (!env.RELAY_TOKEN) missing.push('RELAY_TOKEN');
  return {
    enabled: missing.length === 0,
    missing,
  };
}

export function coupangDatetime(date = new Date()) {
  const yy = String(date.getUTCFullYear()).slice(-2);
  const MM = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  const HH = String(date.getUTCHours()).padStart(2, '0');
  const mm = String(date.getUTCMinutes()).padStart(2, '0');
  const ss = String(date.getUTCSeconds()).padStart(2, '0');
  return `${yy}${MM}${dd}T${HH}${mm}${ss}Z`;
}

function toHex(buffer) {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function hmacSha256Hex(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return toHex(sig);
}

export async function signCoupangRequest({ method, path, query, secretKey, accessKey, datetime }) {
  const signedDate = datetime || coupangDatetime();
  const message = `${signedDate}${String(method || 'GET').toUpperCase()}${path}${query || ''}`;
  const signature = await hmacSha256Hex(secretKey, message);
  return {
    datetime: signedDate,
    message,
    signature,
    authorization: `CEA algorithm=HmacSHA256, access-key=${accessKey}, signed-date=${signedDate}, signature=${signature}`,
  };
}

export function buildCoupangOrdersQuery({ createdAtFrom, createdAtTo, status, nextToken, maxPerPage }) {
  const params = new URLSearchParams();
  params.set('createdAtFrom', createdAtFrom);
  params.set('createdAtTo', createdAtTo);
  params.set('status', status || 'INSTRUCT');
  if (maxPerPage) params.set('maxPerPage', String(maxPerPage));
  if (nextToken) params.set('nextToken', nextToken);
  // Coupang 文件範例把 +08:00 寫成 %2B08:00；URLSearchParams 會把 + 編成 %2B。
  return params.toString();
}

export async function coupangRequest(env, { method = 'GET', path, query = '', fetchImpl } = {}) {
  const status = coupangConfigStatus(env);
  if (!status.enabled) {
    return { ok: false, disabled: true, status: 503, error: '酷澎 API 尚未設定金鑰或 relay，已停用', missing: status.missing };
  }
  const signed = await signCoupangRequest({
    method,
    path,
    query,
    secretKey: env.COUPANG_SECRET_KEY,
    accessKey: env.COUPANG_ACCESS_KEY,
  });
  const url = `${COUPANG_HOST}${path}${query ? `?${query}` : ''}`;
  const fetchFn = fetchImpl || fetch;
  const relayRes = await fetchFn(RELAY_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${env.RELAY_TOKEN}`,
    },
    body: JSON.stringify({
      url,
      method,
      headers: {
        'Content-Type': 'application/json;charset=UTF-8',
        Authorization: signed.authorization,
        'X-MARKET': 'TW',
      },
      body: '',
    }),
  });
  const text = await relayRes.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }

  // relay 可能直接回傳目標 JSON，或包成 { status, body }
  if (data && typeof data === 'object' && data.body !== undefined && data.status !== undefined && data.code === undefined) {
    const inner = typeof data.body === 'string'
      ? (() => { try { return JSON.parse(data.body); } catch { return { raw: data.body }; } })()
      : data.body;
    return { ok: relayRes.ok && Number(data.status) < 400, status: Number(data.status) || relayRes.status, data: inner };
  }
  return { ok: relayRes.ok, status: relayRes.status, data };
}

export async function listCoupangOrders(env, query, fetchImpl) {
  const vendorId = env.COUPANG_VENDOR_ID;
  const path = `${ORDERS_PATH_PREFIX}${vendorId}/ordersheets`;
  const qs = buildCoupangOrdersQuery(query || {});
  return coupangRequest(env, { method: 'GET', path, query: qs, fetchImpl });
}
