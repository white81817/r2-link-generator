// 酷澎台灣 Wing Open API。
// 已對過公開文件（2027-01-01）：
// - Host：https://api-gateway.coupang.com
// - HMAC：datetime + METHOD + path + query（query 不含 ?）
// - Authorization：CEA algorithm=HmacSHA256, access-key=..., signed-date=yyMMddTHHmmssZ, signature=hex
// - 台灣請求需 X-MARKET: TW；日期用 +08:00
// - 訂單：GET /v2/providers/openapi/apis/api/v5/vendors/{vendorId}/ordersheets
// 呼叫一律經固定 IP relay。金鑰未齊時安全停用。

import { looksLikeHtml, relayProxy } from './relay.js';

export const COUPANG_HOST = 'https://api-gateway.coupang.com';
export const COUPANG_ORDERS_PATH_PREFIX = '/v2/providers/openapi/apis/api/v5/vendors/';
export const COUPANG_PRODUCTS_PATH = '/v2/providers/seller_api/apis/api/v1/marketplace/seller-products';
export const COUPANG_ORDER_STATUSES = [
  'ACCEPT', 'INSTRUCT', 'DEPARTURE', 'DELIVERING', 'FINAL_DELIVERY', 'NONE_TRACKING',
];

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

export function taiwanDate(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

export function coupangDayBound(ymd) {
  return `${ymd}+08:00`;
}

export function defaultCoupangSyncRange(now = new Date()) {
  const today = taiwanDate(now);
  const yesterday = taiwanDate(new Date(now.getTime() - 24 * 60 * 60 * 1000));
  return {
    createdAtFrom: coupangDayBound(yesterday),
    createdAtTo: coupangDayBound(today),
  };
}

export function buildCoupangOrdersQuery({ createdAtFrom, createdAtTo, status, nextToken, maxPerPage, searchType }) {
  const params = new URLSearchParams();
  params.set('createdAtFrom', createdAtFrom);
  params.set('createdAtTo', createdAtTo);
  params.set('status', status || 'INSTRUCT');
  if (maxPerPage) params.set('maxPerPage', String(maxPerPage));
  if (nextToken) params.set('nextToken', String(nextToken));
  if (searchType) params.set('searchType', String(searchType));
  // 文件範例把 +08:00 寫成 %2B08:00；URLSearchParams 會把 + 編成 %2B。
  return params.toString();
}

export function buildCoupangProductsQuery({ vendorId, nextToken, maxPerPage, sellerProductId, sellerProductName, status }) {
  const params = new URLSearchParams();
  params.set('vendorId', vendorId);
  if (nextToken) params.set('nextToken', String(nextToken));
  if (maxPerPage) params.set('maxPerPage', String(maxPerPage));
  if (sellerProductId) params.set('sellerProductId', String(sellerProductId));
  if (sellerProductName) params.set('sellerProductName', String(sellerProductName));
  if (status) params.set('status', String(status));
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
  const result = await relayProxy(env, {
    url,
    method,
    headers: {
      'Content-Type': 'application/json;charset=UTF-8',
      Authorization: signed.authorization,
      'X-MARKET': 'TW',
      'X-Requested-By': env.COUPANG_VENDOR_ID,
    },
    body: '',
  }, fetchImpl);
  const raw = result && result.data && typeof result.data.raw === 'string' ? result.data.raw : '';
  if (result.html || looksLikeHtml(raw) || (result.data && result.data.raw && result.data.code === undefined && !result.data.data)) {
    return {
      ok: false,
      status: result.status || 502,
      error: '酷澎回應不是 JSON，可能被拒絕存取',
      data: result.data,
    };
  }
  if (!result.ok && result.error) return result;
  return result;
}

export async function listCoupangOrders(env, query, fetchImpl) {
  const vendorId = env.COUPANG_VENDOR_ID;
  const path = `${COUPANG_ORDERS_PATH_PREFIX}${vendorId}/ordersheets`;
  const qs = buildCoupangOrdersQuery(query || {});
  return coupangRequest(env, { method: 'GET', path, query: qs, fetchImpl });
}

export async function listAllCoupangOrders(env, query, fetchImpl) {
  const sheets = [];
  let nextToken = query && query.nextToken ? String(query.nextToken) : '';
  let pages = 0;
  const maxPages = 40;
  do {
    const result = await listCoupangOrders(env, { ...query, nextToken }, fetchImpl);
    if (!result.ok) return { ...result, sheets, pages };
    const payload = result.data || {};
    const rows = Array.isArray(payload.data) ? payload.data : [];
    sheets.push(...rows);
    nextToken = payload.nextToken ? String(payload.nextToken) : '';
    pages += 1;
  } while (nextToken && pages < maxPages);
  if (nextToken) {
    return {
      ok: false,
      status: 502,
      sheets,
      pages,
      truncated: true,
      nextToken,
      error: `酷澎訂單超過 ${maxPages} 頁，同步未完成，請縮小日期範圍後重試`,
    };
  }
  return { ok: true, status: 200, sheets, pages, truncated: false };
}

export async function listCoupangProducts(env, query, fetchImpl) {
  const qs = buildCoupangProductsQuery({ vendorId: env.COUPANG_VENDOR_ID, ...(query || {}) });
  return coupangRequest(env, { method: 'GET', path: COUPANG_PRODUCTS_PATH, query: qs, fetchImpl });
}

export async function getCoupangProduct(env, sellerProductId, fetchImpl) {
  const id = String(sellerProductId || '').trim();
  if (!/^\d+$/.test(id)) {
    return { ok: false, status: 400, error: 'sellerProductId 必須是數字' };
  }
  return coupangRequest(env, {
    method: 'GET',
    path: `${COUPANG_PRODUCTS_PATH}/${id}`,
    query: '',
    fetchImpl,
  });
}

export async function getCoupangInventory(env, vendorItemId, fetchImpl) {
  const id = String(vendorItemId || '').trim();
  if (!/^\d+$/.test(id)) {
    return { ok: false, status: 400, error: 'vendorItemId 必須是數字' };
  }
  return coupangRequest(env, {
    method: 'GET',
    path: `/v2/providers/seller_api/apis/api/v1/marketplace/vendor-items/${id}/inventories`,
    query: '',
    fetchImpl,
  });
}

export function indexCoupangProductItems(productPayload) {
  const data = productPayload && productPayload.data ? productPayload.data : productPayload;
  const items = data && Array.isArray(data.items) ? data.items : [];
  const byVendorItemId = new Map();
  for (const item of items) {
    if (!item || item.vendorItemId == null) continue;
    byVendorItemId.set(String(item.vendorItemId), {
      barcode: item.barcode ? String(item.barcode).trim() : '',
      externalVendorSku: item.externalVendorSku ? String(item.externalVendorSku).trim() : '',
      itemName: item.itemName ? String(item.itemName).trim() : '',
    });
  }
  return byVendorItemId;
}
