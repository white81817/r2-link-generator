// momo 店+ 廠商 API v0.12.0。
// 同步路徑只呼叫唯讀的 OrderQuery。出貨確認、商品、價格、庫存異動都不在這裡。
// 呼叫一律經固定 IP relay。每家店一把 JWT，放在 Authorization: Bearer。

import { relayConfigured, relayProxy } from './relay.js';

export const MOPLUS_HOST = 'https://api3p.momo.com.tw';
export const MOPLUS_ORDER_QUERY_PATH = '/VendorApi/OrderQuery';
export const MOPLUS_MAX_PER_PAGE = 100;
export const MOPLUS_MAX_RANGE_DAYS = 30;

// 規格「訂單查詢」orderStatus 的完整清單。回應裡的 itemStatus / shipStatus
// 範例是中文，例如「訂單接獲(未付款)」。查詢條件則用左側代碼。
export const MOPLUS_ORDER_STATUSES = [
  { code: 'All', label: '全部' },
  { code: 'Unpaid', label: '未付款' },
  { code: 'NotShipped', label: '未出貨(未印單)' },
  { code: 'NotRecycled', label: '未回收' },
  { code: 'Printed', label: '已印單' },
  { code: 'Shipping', label: '配送中' },
  { code: 'DoneDelivery', label: '配送結束' },
  { code: 'AbnormalDelivery', label: '配送異常' },
  { code: 'OrderCancelled', label: '取消訂單' },
  { code: 'ReturnCancelled', label: '取消退貨' },
  { code: 'RecycleConfirmed', label: '回收確認' },
];

export const MOPLUS_QUERY_DATE_TYPES = [
  'OrderDate',
  'ShipDate',
  'RecycleDate',
  'LastShipDate',
  'EntpReturnDate',
];

function str(v) {
  if (v === undefined || v === null) return '';
  return String(v).trim();
}

export function parseMoplusShops(env) {
  const shops = [];
  for (const n of [1, 2]) {
    const token = str(env && env[`MOPLUS_API_TOKEN_${n}`]);
    if (!token) continue;
    const shopName = str(env && env[`MOPLUS_SHOP_NAME_${n}`]) || `mo+ 店${n}`;
    shops.push({ shopId: String(n), shopName, token });
  }
  return shops;
}

export function findMoplusShop(env, shopId) {
  const id = str(shopId);
  return parseMoplusShops(env).find((shop) => shop.shopId === id) || null;
}

export function moplusConfigStatus(env) {
  const relay = relayConfigured(env);
  const shops = [1, 2].map((n) => {
    const tokenName = `MOPLUS_API_TOKEN_${n}`;
    const configured = Boolean(str(env && env[tokenName]));
    const missing = [];
    if (!configured) missing.push(tokenName);
    if (!relay) missing.push('RELAY_TOKEN');
    return {
      shopId: String(n),
      shopName: str(env && env[`MOPLUS_SHOP_NAME_${n}`]) || `mo+ 店${n}`,
      enabled: configured && relay,
      configured,
      specReady: true,
      missing,
    };
  });
  const ready = shops.filter((shop) => shop.enabled);
  const missing = [];
  if (!shops.some((shop) => shop.configured)) {
    missing.push('MOPLUS_API_TOKEN_1', 'MOPLUS_API_TOKEN_2');
  }
  if (!relay) missing.push('RELAY_TOKEN');
  return {
    platform: 'moplus',
    enabled: ready.length > 0,
    configured: ready.length > 0,
    specReady: true,
    missing,
    relay,
    shopCount: shops.filter((shop) => shop.configured).length,
    shops,
  };
}

export function taipeiYmd(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const get = (type) => parts.find((part) => part.type === type).value;
  return `${get('year')}/${get('month')}/${get('day')}`;
}

export function normalizeMoplusDate(value) {
  const raw = str(value).replace(/-/g, '/');
  const compact = raw.replace(/\//g, '');
  if (!/^\d{8}$/.test(compact)) return '';
  return `${compact.slice(0, 4)}/${compact.slice(4, 6)}/${compact.slice(6, 8)}`;
}

function ymdToUtc(ymd) {
  const [y, m, d] = ymd.split('/').map(Number);
  return Date.UTC(y, m - 1, d);
}

export function moplusRangeDays(fromDate, toDate) {
  return Math.round((ymdToUtc(toDate) - ymdToUtc(fromDate)) / 86400000) + 1;
}

export function defaultMoplusSyncRange(now = new Date()) {
  const toDate = taipeiYmd(now);
  const from = new Date(ymdToUtc(toDate) - 29 * 86400000);
  const y = from.getUTCFullYear();
  const m = String(from.getUTCMonth() + 1).padStart(2, '0');
  const d = String(from.getUTCDate()).padStart(2, '0');
  return { fromDate: `${y}/${m}/${d}`, toDate };
}

export function buildMoplusOrderQuery(query = {}) {
  const fromDate = normalizeMoplusDate(query.fromDate);
  const toDate = normalizeMoplusDate(query.toDate);
  if (!fromDate || !toDate) return { error: 'fromDate / toDate 需為 yyyy/MM/dd' };
  if (moplusRangeDays(fromDate, toDate) < 1) return { error: '查詢起日不可晚於迄日' };
  if (moplusRangeDays(fromDate, toDate) > MOPLUS_MAX_RANGE_DAYS) {
    return { error: 'mo+ 訂單查詢起迄最大區間 30 日' };
  }
  const orderStatus = str(query.orderStatus) || 'All';
  if (!MOPLUS_ORDER_STATUSES.some((row) => row.code === orderStatus)) {
    return { error: `不支援的 mo+ 訂單狀態：${orderStatus}` };
  }
  const queryDateType = str(query.queryDateType) || 'OrderDate';
  if (!MOPLUS_QUERY_DATE_TYPES.includes(queryDateType)) {
    return { error: `不支援的查詢日期類別：${queryDateType}` };
  }
  const pageIndex = Math.max(1, Number(query.pageIndex) || 1);
  const maxPerPage = Math.min(10000, Math.max(100, Number(query.maxPerPage) || MOPLUS_MAX_PER_PAGE));
  return {
    body: {
      pageIndex,
      maxPerPage,
      queryDateType,
      fromDate,
      toDate,
      deliveryType: 'All',
      storeDeliveryType: 'All',
      orderStatus,
      orderChangeAddrStatus: 'All',
    },
  };
}

function firstMoplusError(data) {
  if (str(data && data.errorMessage)) return str(data.errorMessage);
  for (const order of (data && data.listOrder) || []) {
    if (str(order && order.errorMessage)) return str(order.errorMessage);
    for (const item of (order && order.listItem) || []) {
      if (str(item && item.errorMessage)) return str(item.errorMessage);
    }
  }
  return '';
}

export async function queryMoplusOrders(env, shop, query, fetchImpl) {
  if (!shop || !shop.token) {
    return { ok: false, disabled: true, status: 503, error: '這家 mo+ 店尚未設定 token' };
  }
  if (!relayConfigured(env)) {
    return { ok: false, disabled: true, status: 503, error: 'RELAY_TOKEN 尚未設定' };
  }
  const built = buildMoplusOrderQuery(query);
  if (built.error) return { ok: false, status: 400, error: built.error };
  const result = await relayProxy(env, {
    url: `${MOPLUS_HOST}${MOPLUS_ORDER_QUERY_PATH}`,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${shop.token}`,
    },
    body: JSON.stringify(built.body),
  }, fetchImpl);
  const data = result.data && typeof result.data === 'object' ? result.data : {};
  if (data.raw) {
    return { ok: false, status: result.status || 502, error: result.error || 'mo+ 回應不是 JSON', data };
  }
  const nestedError = firstMoplusError(data);
  if (!result.ok || nestedError) {
    return {
      ok: false,
      status: result.status && result.status >= 400 ? result.status : 502,
      error: nestedError || data.errorMessage || result.error || 'mo+ 訂單查詢失敗',
      data,
    };
  }
  return {
    ok: true,
    status: 200,
    data,
    orders: Array.isArray(data.listOrder) ? data.listOrder : [],
    totalOrders: Number(data.totalOrders) || 0,
    pageIndex: Number(data.pageIndex) || built.body.pageIndex,
    maxPerPage: Number(data.maxPerPage) || built.body.maxPerPage,
  };
}

export async function listAllMoplusOrders(env, shop, query, fetchImpl) {
  const orders = [];
  let pageIndex = 1;
  let pages = 0;
  let totalOrders = 0;
  const maxPages = 50;
  const maxPerPage = MOPLUS_MAX_PER_PAGE;
  while (pages < maxPages) {
    const result = await queryMoplusOrders(env, shop, { ...query, pageIndex, maxPerPage }, fetchImpl);
    if (!result.ok) return { ...result, orders, pages, totalOrders };
    pages += 1;
    totalOrders = result.totalOrders;
    orders.push(...result.orders);
    if (!result.orders.length || orders.length >= totalOrders || result.orders.length < maxPerPage) {
      return { ok: true, orders, pages, totalOrders, truncated: false };
    }
    pageIndex += 1;
  }
  return {
    ok: false,
    status: 502,
    orders,
    pages,
    totalOrders,
    truncated: true,
    error: `mo+ 訂單超過 ${maxPages} 頁，同步未完成，請縮小日期範圍後重試`,
  };
}

function secretsMatch(got, expected) {
  const a = String(got || '');
  const b = String(expected || '');
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < b.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function bearerToken(header) {
  return String(header || '').replace(/^Bearer\s+/i, '').trim();
}

export function verifyMoplusCallback(env, provided, shopId) {
  const shops = parseMoplusShops(env);
  if (!shops.length) return { ok: false, status: 503, error: 'mo+ 尚未設定 API token' };
  const token = str(provided);
  if (shopId) {
    const shop = shops.find((row) => row.shopId === str(shopId));
    if (!shop) return { ok: false, status: 404, error: '找不到這家 mo+ 店' };
    if (!secretsMatch(token, shop.token)) return { ok: false, status: 401, error: '未授權' };
    return { ok: true, shop: { shopId: shop.shopId, shopName: shop.shopName } };
  }
  const hits = shops.filter((shop) => secretsMatch(token, shop.token));
  if (hits.length === 1) return { ok: true, shop: { shopId: hits[0].shopId, shopName: hits[0].shopName } };
  if (hits.length > 1) return { ok: false, status: 400, error: '兩家店 token 相同，請改用 /api/moplus/notifications/:shopId' };
  return { ok: false, status: 401, error: '未授權' };
}
