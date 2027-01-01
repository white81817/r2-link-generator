import { Hono } from 'hono';
import * as XLSX from 'xlsx';
import { zipSync } from 'fflate';
import { ProductIndex } from './product-index.js';
import { canonicalProductCode, validateProductCode, validateProductData } from './lib/product-code.js';
import { buildItemLookup, matchStockRow } from './lib/product-match.js';
import { resolveShortlink, parseVendorCode } from './lib/parse-1688.js';
import {
  DEV_DRAFT_PREFIX,
  DEV_DRAFT_STATUSES,
  extractDraftPayload,
  isDevDraftId,
  newDevDraftId,
  normalizeDevDraft,
  validateDevDraftInput,
} from './lib/dev-draft.js';
import {
  validateQuoteToken,
  validateProductToken,
  validateCatalogReadToken,
  validateOwnerToken,
  validatePerfToken,
} from './lib/auth.js';
import {
  validateImportPayload,
  normalizeOrder,
  matchOrderItems,
  buildLookupFromItems,
  loadProductItems,
  upsertPlatformOrder,
  buildOrderListQuery,
  orderRowToJson,
  itemRowToJson,
} from './lib/platform-orders.js';
import {
  coupangConfigStatus,
  getCoupangInventory,
  getCoupangProduct,
  listCoupangOrders,
  listCoupangProducts,
} from './lib/coupang.js';
import { runCoupangCron, syncCoupangOrders } from './lib/coupang-sync.js';
import { momoConfigStatus } from './lib/connectors.js';
import {
  bearerToken,
  findMoplusShop,
  moplusConfigStatus,
  verifyMoplusCallback,
} from './lib/moplus.js';
import { applyMoplusCallback, runMoplusCron, syncMoplusShops } from './lib/moplus-sync.js';
import {
  loadAllocationSettings,
  loadLatestAllocation,
  pickingCsv,
  runAllocation,
  saveAllocationSettings,
} from './lib/allocation-store.js';
import { STOCK_SOURCE } from './lib/allocation.js';
import {
  attachProcessing,
  changeProcessStatus,
  loadProcessingMap,
  pickingForOrders,
  processCounts,
  syncProcessingFromPlatform,
} from './lib/order-processing.js';

export { ProductIndex };

// ── CORS ──────────────────────────────────────────────────────────────────────
const ALLOWED_ORIGINS = [
  'https://didibox.cc',
  'https://white81817.github.io',        // GitHub Pages
  'https://r2-link-generator.pages.dev', // Cloudflare Pages
  'https://ec.mallbic.com',
  'https://admin.1shop.tw',
  'https://scm.mamilove.com.tw',
  'https://detail.1688.com',              // 1688 SKU 抓取腳本
  'https://www.1688.com',
];

function corsHeaders(origin) {
  // 允許 file:// 本機測試（瀏覽器送 Origin: null 或不送 Origin）
  // 也允許 Google Ads Script（送 Origin: https://ads.google.com 或 null）
  if (!origin || origin === 'null') {
    return {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Quote-Token, X-Perf-Token, X-Google-Ads-Token',
      'Access-Control-Max-Age': '86400',
    };
  }
  // Google Ads Script 會送 Origin: https://ads.google.com
  if (origin === 'https://ads.google.com') {
    return {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Quote-Token, X-Perf-Token, X-Google-Ads-Token',
      'Access-Control-Max-Age': '86400',
    };
  }
  const pagesPreview = /^https:\/\/[a-z0-9-]+\.r2-link-generator\.pages\.dev$/.test(origin);
  if (!ALLOWED_ORIGINS.includes(origin) && !pagesPreview) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Quote-Token, X-Perf-Token, X-Google-Ads-Token',
    'Access-Control-Max-Age': '86400',
  };
}

const app = new Hono();

// ── Health ────────────────────────────────────────────────────────────────────
// version 用來確認自動部署是否生效：改版時一併更新，開 /api/health 即可比對
app.get('/api/health', (c) => c.json({
  status: 'ok',
  version: '2027-01-02-orders-alloc-v2',
  features: ['erp', 'cache', 'quotes', 'products', '1688probe', '1688skudb', 'performance', '1688cartplan', 'ads', 'snapshot', 'combos', 'syncstock', '1688resolve', 'google-ads', 'dev-drafts', 'platform-orders', 'reviewer', 'coupang', 'momo', 'moplus', 'allocation'],
  timestamp: new Date().toISOString(),
}));

const CACHE_RESERVED_PREFIXES = ['product:', 'quote:', 'perf:', 'sku1688:', 'combo:', 'codeseq:', 'comboseq:', 'google-ads:', 'dev_draft:'];

function isReservedCacheKey(key) {
  const k = String(key || '');
  return CACHE_RESERVED_PREFIXES.some((p) => k.startsWith(p));
}

function productIndexStub(env) {
  if (!env.PRODUCT_INDEX) return null;
  return env.PRODUCT_INDEX.get(env.PRODUCT_INDEX.idFromName('singleton'));
}

async function indexFetch(env, path, body) {
  const stub = productIndexStub(env);
  if (!stub) throw new Error('PRODUCT_INDEX 尚未綁定');
  const res = await stub.fetch('https://product-index' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

async function listKvProductCodes(env) {
  const codes = [];
  let cursor;
  do {
    const page = await env.CACHE.list({ prefix: 'product:', cursor, limit: 1000 });
    for (const k of page.keys || []) {
      const name = k.name || '';
      if (name === 'product:list' || name === 'product:items' || name === 'product:index-gen') continue;
      if (!name.startsWith('product:')) continue;
      const code = name.slice('product:'.length);
      if (code) codes.push(code);
    }
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
  return codes;
}

// ── Cache ─────────────────────────────────────────────────────────────────────
// POST /api/cache  body: { key, value, ttl? }
// 僅管理員可寫；禁止覆寫商品庫／報價／績效等正式鍵，避免誤寫後被預設 TTL 清掉。
app.post('/api/cache', async (c) => {
  const role = validateQuoteToken(c.req.header('X-Quote-Token'), c.env);
  if (role !== 'admin') return c.json({ error: role ? '需要管理員權限' : '未授權' }, role ? 403 : 401);

  let body;
  try { body = await c.req.json(); }
  catch { return c.json({ error: '無法解析 JSON' }, 400); }

  const { key, value, ttl } = body;
  if (!key || value === undefined) return c.json({ error: '需要 key 與 value' }, 400);
  if (isReservedCacheKey(key)) return c.json({ error: '不可用 /api/cache 覆寫正式資料鍵' }, 400);

  const opts = {};
  if (ttl != null && ttl !== '') opts.expirationTtl = Number(ttl) || 300;
  else if (String(key).startsWith('mapping-')) opts.expirationTtl = 300;
  await c.env.CACHE.put(key, JSON.stringify(value), opts);
  return c.json({ ok: true });
});

// GET /api/cache?key=mapping-12345
app.get('/api/cache', async (c) => {
  if (!validateQuoteToken(c.req.header('X-Quote-Token'), c.env)
      && !validateProductToken(c.req.header('X-Quote-Token'), c.env)) {
    return c.json({ error: '未授權' }, 401);
  }
  const key = c.req.query('key');
  if (!key) return c.json({ error: '需要 key 參數' }, 400);

  const v = await c.env.CACHE.get(key);
  if (!v) return c.text('not found', 404);
  return c.body(v, 200, { 'content-type': 'application/json' });
});

// ── Parse ERP ─────────────────────────────────────────────────────────────────
// POST /api/parse-erp
// FormData: single (xlsx, optional), composite (xlsx, optional)
// Response: JSON mapping
app.post('/api/parse-erp', async (c) => {
  let formData;
  try { formData = await c.req.formData(); }
  catch { return c.json({ error: '無法解析 FormData' }, 400); }

  const singleFile    = formData.get('single');
  const compositeFile = formData.get('composite');
  if (!singleFile && !compositeFile) {
    return c.json({ error: '請提供 single 或 composite 檔案' }, 400);
  }

  // ── 解析單品 ──
  const erpSingleMap          = {};
  const erpSingleCanPreorder  = {};
  const erpBarcodeMap         = {};
  const erpBarcodeCanPreorder = {};
  const erpProductCodeMap     = {};
  const erpProductCodeCanPreorder = {};

  if (singleFile) {
    try {
      const buf  = await singleFile.arrayBuffer();
      const wb   = XLSX.read(buf, { type: 'array' });
      const sn   = wb.SheetNames.find(n => n.includes('商品資料')) || wb.SheetNames[0];
      const rows = XLSX.utils.sheet_to_json(wb.Sheets[sn], { header: 1, defval: '' });

      for (let i = 1; i < rows.length; i++) {
        const row         = rows[i];
        const productCode = String(row[0]  || '').trim();
        const barcode     = String(row[19] || '').trim();
        const stock       = Number(row[20]) || 0;
        const canPreorder = String(row[18] || '').trim() === '可追';
        if (!productCode) continue;

        const trueCode = barcode || productCode;
        if (!(trueCode in erpSingleMap) || stock > erpSingleMap[trueCode])
          erpSingleMap[trueCode] = stock;
        erpSingleCanPreorder[trueCode] = canPreorder || (erpSingleCanPreorder[trueCode] || false);

        if (barcode) {
          if (!(barcode in erpBarcodeMap) || stock > erpBarcodeMap[barcode])
            erpBarcodeMap[barcode] = stock;
          erpBarcodeCanPreorder[barcode] = canPreorder || (erpBarcodeCanPreorder[barcode] || false);
        }
        if (!(productCode in erpProductCodeMap) || stock > erpProductCodeMap[productCode])
          erpProductCodeMap[productCode] = stock;
        erpProductCodeCanPreorder[productCode] = canPreorder || (erpProductCodeCanPreorder[productCode] || false);
      }
    } catch (e) {
      return c.json({ error: '解析單品檔案失敗：' + e.message }, 400);
    }
  }

  // ── 解析複合商品（單品必須先跑完）──
  const erpCompositeMap = {};

  if (compositeFile) {
    try {
      const buf  = await compositeFile.arrayBuffer();
      const wb   = XLSX.read(buf, { type: 'array' });
      const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '' });

      const groups = {};
      for (let i = 1; i < rows.length; i++) {
        const row           = rows[i];
        const compositeCode = String(row[0]  || '').trim();
        const compCode      = String(row[9]  || '').trim();
        const compBarcode   = String(row[10] || '').trim();
        if (!compositeCode || !compCode) continue;
        const trueCode = compBarcode || compCode;
        if (!groups[compositeCode]) groups[compositeCode] = {};
        groups[compositeCode][trueCode] = (groups[compositeCode][trueCode] || 0) + 1;
      }

      for (const [compositeCode, components] of Object.entries(groups)) {
        let minSets = Infinity, bottleneckCode = '', bottleneckStock = 0;
        for (const [tc, qty] of Object.entries(components)) {
          const avail = erpSingleMap[tc] ?? 0;
          const sets  = Math.floor(avail / qty);
          if (sets < minSets) { minSets = sets; bottleneckCode = tc; bottleneckStock = avail; }
        }
        let canPreorder = Object.keys(components).length > 0;
        for (const tc of Object.keys(components)) {
          if (!erpSingleCanPreorder[tc]) { canPreorder = false; break; }
        }
        erpCompositeMap[compositeCode] = {
          sets: minSets === Infinity ? 0 : minSets,
          bottleneckCode,
          bottleneckStock,
          canPreorder,
        };
      }
    } catch (e) {
      return c.json({ error: '解析複合商品檔案失敗：' + e.message }, 400);
    }
  }

  return c.json({
    barcodeMap:             erpBarcodeMap,
    barcodeCanPreorder:     erpBarcodeCanPreorder,
    compositeMap:           erpCompositeMap,
    productCodeMap:         erpProductCodeMap,
    productCodeCanPreorder: erpProductCodeCanPreorder,
  });
});

// ── Lookup helper ─────────────────────────────────────────────────────────────
function lookup(code, mapping) {
  const { barcodeMap, barcodeCanPreorder, compositeMap, productCodeMap, productCodeCanPreorder } = mapping;
  if (barcodeMap[code]    !== undefined) return { stock: barcodeMap[code],    canPreorder: barcodeCanPreorder[code]    || false };
  if (compositeMap[code]  !== undefined) return { stock: compositeMap[code].sets, canPreorder: compositeMap[code].canPreorder || false };
  if (productCodeMap[code] !== undefined) return { stock: productCodeMap[code], canPreorder: productCodeCanPreorder[code] || false };
  return null;
}

// ── Date helper ───────────────────────────────────────────────────────────────
function dateStr() {
  const d = new Date();
  return `${d.getFullYear()}${String(d.getMonth()+1).padStart(2,'0')}${String(d.getDate()).padStart(2,'0')}`;
}

// ── Shared: parse 1shop productExport xlsx → rows ────────────────────────────
function parsePlatformXlsx(buf) {
  const wb        = XLSX.read(buf, { type: 'array' });
  const sheetName = wb.SheetNames[0];
  const rows      = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { header: 1, defval: '' });
  return { rows, sheetName };
}

// ── Shared: rows + mapping → parts xlsx Uint8Array[] ─────────────────────────
// 從 gen-1shop-update 抽出來，給 v1 (zip) 與 v2 (KV store) 共用。
// 回 {stats, unmatchedCodes, parts:[{filename, bytes, dataRows}]}
function buildOneshopParts(rows, sheetName, mapping) {
  let matched = 0, updated = 0, unmatched = 0;
  const unmatchedCodes = [];

  // col 1=類型, col 13=貨號, col 16=現貨數量, col 17=預購數量
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][1] || '').trim() !== '子項') continue;
    const code = String(rows[i][13] || '').trim();
    if (!code) continue;
    matched++;
    const result = lookup(code, mapping);
    if (result !== null) {
      rows[i][16] = result.stock;
      rows[i][17] = result.canPreorder ? 500 : 0;
      updated++;
    } else {
      rows[i][16] = 0;
      rows[i][17] = 0;
      unmatched++;
      unmatchedCodes.push(code);
    }
  }

  const CHUNK = 500;
  const header   = rows[0];
  const dataRows = rows.slice(1);
  const ds       = dateStr();
  const parts    = [];

  if (dataRows.length > CHUNK) {
    let num = 1;
    for (let offset = 0; offset < dataRows.length; offset += CHUNK) {
      const chunk    = [header, ...dataRows.slice(offset, offset + CHUNK)];
      const filename = `官網_庫存更新_${ds}_part${num}.xlsx`;
      const newWb    = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(newWb, XLSX.utils.aoa_to_sheet(chunk), sheetName);
      parts.push({
        filename,
        bytes:    new Uint8Array(XLSX.write(newWb, { type: 'array', bookType: 'xlsx' })),
        dataRows: chunk.length - 1,
      });
      num++;
    }
  } else {
    const filename = `官網_庫存更新_${ds}.xlsx`;
    const newWb    = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(newWb, XLSX.utils.aoa_to_sheet(rows), sheetName);
    parts.push({
      filename,
      bytes:    new Uint8Array(XLSX.write(newWb, { type: 'array', bookType: 'xlsx' })),
      dataRows: dataRows.length,
    });
  }

  return { stats: { matched, updated, unmatched }, unmatchedCodes, parts };
}

// ── Gen 1shop update ──────────────────────────────────────────────────────────
// POST /api/gen-1shop-update
// FormData: platform (xlsx), mapping (JSON string from parse-erp)
// Response: zip (N xlsx + manifest.json)
app.post('/api/gen-1shop-update', async (c) => {
  let formData;
  try { formData = await c.req.formData(); }
  catch { return c.json({ error: '無法解析 FormData' }, 400); }

  const platformFile = formData.get('platform');
  const mappingStr   = formData.get('mapping');
  if (!platformFile || !mappingStr) return c.json({ error: '需要 platform 檔案與 mapping JSON' }, 400);

  let mapping;
  try { mapping = JSON.parse(mappingStr); }
  catch { return c.json({ error: 'mapping JSON 格式錯誤' }, 400); }

  let rows, sheetName;
  try {
    const buf  = await platformFile.arrayBuffer();
    const wb   = XLSX.read(buf, { type: 'array' });
    sheetName  = wb.SheetNames[0];
    rows       = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { header: 1, defval: '' });
  } catch (e) {
    return c.json({ error: '解析平台檔案失敗：' + e.message }, 400);
  }

  let matched = 0, updated = 0, unmatched = 0;
  const unmatchedCodes = [];

  // col 1=類型, col 13=貨號, col 16=現貨數量, col 17=預購數量
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][1] || '').trim() !== '子項') continue;
    const code = String(rows[i][13] || '').trim();
    if (!code) continue;
    matched++;
    const result = lookup(code, mapping);
    if (result !== null) {
      rows[i][16] = result.stock;
      rows[i][17] = result.canPreorder ? 500 : 0;
      updated++;
    } else {
      rows[i][16] = 0;
      rows[i][17] = 0;
      unmatched++;
      unmatchedCodes.push(code);
    }
  }

  const CHUNK = 500;
  const header   = rows[0];
  const dataRows = rows.slice(1);
  const ds       = dateStr();
  const zipFiles = {};
  const parts    = [];

  if (dataRows.length > CHUNK) {
    let num = 1;
    for (let offset = 0; offset < dataRows.length; offset += CHUNK) {
      const chunk    = [header, ...dataRows.slice(offset, offset + CHUNK)];
      const filename = `官網_庫存更新_${ds}_part${num}.xlsx`;
      const newWb    = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(newWb, XLSX.utils.aoa_to_sheet(chunk), sheetName);
      zipFiles[filename] = new Uint8Array(XLSX.write(newWb, { type: 'array', bookType: 'xlsx' }));
      parts.push({ filename, dataRows: chunk.length - 1 });
      num++;
    }
  } else {
    const filename = `官網_庫存更新_${ds}.xlsx`;
    const newWb    = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(newWb, XLSX.utils.aoa_to_sheet(rows), sheetName);
    zipFiles[filename] = new Uint8Array(XLSX.write(newWb, { type: 'array', bookType: 'xlsx' }));
    parts.push({ filename, dataRows: dataRows.length });
  }

  const manifest = { generatedAt: new Date().toISOString(), platform: '1shop',
    stats: { matched, updated, unmatched }, unmatchedCodes, parts };
  zipFiles['manifest.json'] = new TextEncoder().encode(JSON.stringify(manifest, null, 2));

  const zipped = zipSync(zipFiles);
  return c.body(zipped, 200, {
    'Content-Type': 'application/zip',
    'Content-Disposition': `attachment; filename="1shop_update_${ds}.zip"`,
  });
});

// ── v2: Build 1shop parts and store in KV ────────────────────────────────────
// POST /api/build-1shop-parts
//   JSON body: { shopName, productExportUrl, mappingKey, cacheTTL? }
//   - server-side fetch productExportUrl (gateway URL 自帶 token, 不需 cookie)
//   - 從 KV 撈 mapping (mappingKey 來自 Step B 寫的 'mapping-today')
//   - 用共用 buildOneshopParts() 切 chunks
//   - 每個 part bytes 直接寫進 KV (ArrayBuffer)，key = `1shop-part-<safe>-<idx>-<ts>`
//   Response: { ok, stats, unmatchedCodes, parts: [{ filename, cacheKey, size }] }
//
// 配 /api/serve-part 一起用 — client 拿到 cacheKey 後 navigate 到 serve-part 觸發瀏覽器
// 原生下載 (Content-Disposition attachment)，落盤後再 file_upload 到 1shop。
// 詳細設計緣由見 2026-05-04 排程報告。
app.post('/api/build-1shop-parts', async (c) => {
  let body;
  try { body = await c.req.json(); }
  catch { return c.json({ error: '無法解析 JSON' }, 400); }

  const { shopName, productExportUrl, mappingKey, cacheTTL } = body;
  if (!shopName || !productExportUrl || !mappingKey) {
    return c.json({ error: '需要 shopName / productExportUrl / mappingKey' }, 400);
  }

  // 1. 從 KV 拿 mapping
  const mappingRaw = await c.env.CACHE.get(mappingKey);
  if (!mappingRaw) return c.json({ error: `mapping cache key "${mappingKey}" 不存在或已過期` }, 404);
  let mapping;
  try { mapping = JSON.parse(mappingRaw); }
  catch { return c.json({ error: 'mapping JSON 格式錯誤' }, 400); }

  // 2. server-side fetch productExport
  let buf;
  try {
    const resp = await fetch(productExportUrl);
    if (!resp.ok) return c.json({ error: `productExport fetch 失敗: HTTP ${resp.status}` }, 502);
    buf = await resp.arrayBuffer();
  } catch (e) {
    return c.json({ error: 'productExport fetch error: ' + e.message }, 502);
  }

  // 3. parse + build parts
  let parsed;
  try { parsed = parsePlatformXlsx(buf); }
  catch (e) { return c.json({ error: '解析 productExport 失敗：' + e.message }, 400); }

  const { stats, unmatchedCodes, parts } = buildOneshopParts(parsed.rows, parsed.sheetName, mapping);

  // 4. 寫進 KV (binary)，key 帶 ts 避免跨 run 衝突
  const ttl       = Number(cacheTTL) || 3600;
  const ts        = Date.now();
  const safe      = String(shopName).replace(/[^A-Za-z0-9_-]/g, '_');
  const outParts  = [];
  for (let i = 0; i < parts.length; i++) {
    const cacheKey = `1shop-part-${safe}-${i + 1}-${ts}`;
    await c.env.CACHE.put(cacheKey, parts[i].bytes, { expirationTtl: ttl });
    outParts.push({
      filename: parts[i].filename,
      cacheKey,
      size:     parts[i].bytes.byteLength,
    });
  }

  return c.json({ ok: true, stats, unmatchedCodes, parts: outParts });
});

// ── v2: Serve a single 1shop part from KV with attachment header ──────────────
// GET /api/serve-part?key=<cacheKey>&name=<download filename, optional>
//   - 從 KV 撈 binary
//   - 回傳時 Content-Disposition: attachment; filename*=UTF-8''<encoded>
//   - 必須用 new Response(buf, {...})，Hono c.body 第三 arg 在 binary 不生效
//     (Content-Disposition 會掉)
app.get('/api/serve-part', async (c) => {
  const key  = c.req.query('key');
  const name = c.req.query('name') || 'part.xlsx';
  if (!key) return c.json({ error: '需要 key 參數' }, 400);

  const buf = await c.env.CACHE.get(key, { type: 'arrayBuffer' });
  if (!buf) return c.text('part not found or expired', 404);

  return new Response(buf, {
    status: 200,
    headers: {
      'Content-Type':        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
      'Cache-Control':       'no-store',
    },
  });
});

// ── Gen 媽咪愛 update ──────────────────────────────────────────────────────────
// POST /api/gen-mamilove-update
// FormData: platform (xlsx), mapping (JSON string from parse-erp)
// Response: zip (1 xlsx + manifest.json)
app.post('/api/gen-mamilove-update', async (c) => {
  let formData;
  try { formData = await c.req.formData(); }
  catch { return c.json({ error: '無法解析 FormData' }, 400); }

  const platformFile = formData.get('platform');
  const mappingStr   = formData.get('mapping');
  if (!platformFile || !mappingStr) return c.json({ error: '需要 platform 檔案與 mapping JSON' }, 400);

  let mapping;
  try { mapping = JSON.parse(mappingStr); }
  catch { return c.json({ error: 'mapping JSON 格式錯誤' }, 400); }

  let rows, sheetName;
  try {
    const buf  = await platformFile.arrayBuffer();
    const wb   = XLSX.read(buf, { type: 'array' });
    sheetName  = wb.SheetNames[0];
    rows       = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { header: 1, defval: '' });
  } catch (e) {
    return c.json({ error: '解析平台檔案失敗：' + e.message }, 400);
  }

  let matched = 0, updated = 0, unmatched = 0;
  const unmatchedCodes = [];

  // col 2=商品貨號, col 4=客訂數, col 6=備貨量
  for (let i = 1; i < rows.length; i++) {
    const code = String(rows[i][2] || '').trim();
    if (!code) continue;
    matched++;
    const result = lookup(code, mapping);
    if (result !== null) {
      rows[i][6] = Math.max(0, result.stock - (Number(rows[i][4]) || 0));
      updated++;
    } else {
      unmatched++;
      unmatchedCodes.push(code);
    }
  }

  const ds       = dateStr();
  const filename = `媽咪愛_庫存更新_${ds}.xlsx`;
  const newWb    = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(newWb, XLSX.utils.aoa_to_sheet(rows), sheetName);
  const xlsxData = new Uint8Array(XLSX.write(newWb, { type: 'array', bookType: 'xlsx' }));

  const manifest = { generatedAt: new Date().toISOString(), platform: 'mamilove',
    stats: { matched, updated, unmatched }, unmatchedCodes,
    parts: [{ filename, dataRows: rows.length - 1 }] };

  const zipped = zipSync({
    [filename]: xlsxData,
    'manifest.json': new TextEncoder().encode(JSON.stringify(manifest, null, 2)),
  });

  return c.body(zipped, 200, {
    'Content-Type': 'application/zip',
    'Content-Disposition': `attachment; filename="mamilove_update_${ds}.zip"`,
  });
});

// ── Quote helpers ─────────────────────────────────────────────────────────────
// 需在 Cloudflare 設定 secret：QUOTE_PASSWORD（業務）、QUOTE_ADMIN_PASSWORD（主管）
// 審核唯讀帳號：REVIEWER_PASSWORD。驗證函式見 ./lib/auth.js

// POST /api/quotes/auth  body: { password }
app.post('/api/quotes/auth', async (c) => {
  let body;
  try { body = await c.req.json(); }
  catch { return c.json({ error: '無法解析 JSON' }, 400); }
  const role = validateQuoteToken(body.password, c.env);
  if (!role) return c.json({ error: '密碼錯誤' }, 401);
  return c.json({ role });
});

// POST /api/quotes  body: quote JSON
app.post('/api/quotes', async (c) => {
  const token = c.req.header('X-Quote-Token');
  const role = validateQuoteToken(token, c.env);
  if (!role) return c.json({ error: '未授權' }, 401);

  let body;
  try { body = await c.req.json(); }
  catch { return c.json({ error: '無法解析 JSON' }, 400); }

  const id = `q_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const now = new Date().toISOString();
  const taxType   = body.taxType === 'excluded' ? 'excluded' : 'included';
  const subtotal  = (body.items || []).reduce((s, it) => s + (Number(it.subtotal) || 0), 0);
  const taxAmount = taxType === 'excluded' ? Math.round(subtotal * 0.05) : 0;
  const total     = subtotal + taxAmount;
  const quote = {
    id,
    company:       ['dippin', 'miji'].includes(body.company) ? body.company : 'dippin',
    staffName:     String(body.staffName || '').trim(),
    customerName:  String(body.customerName || '').trim(),
    customerNote:  String(body.customerNote || '').trim(),
    customerTaxId: String(body.customerTaxId || '').trim(),
    quoteDate:     String(body.quoteDate || now.slice(0, 10)),
    validUntil:    String(body.validUntil || ''),
    items:         body.items || [],
    note:          String(body.note || '').trim(),
    taxType,
    taxAmount,
    total,
    createdAt: now,
  };

  await c.env.CACHE.put(`quote:${id}`, JSON.stringify(quote));

  const listRaw = await c.env.CACHE.get('quote:list');
  const list = listRaw ? JSON.parse(listRaw) : [];
  list.unshift({ id, company: quote.company, staffName: quote.staffName, customerName: quote.customerName, quoteDate: quote.quoteDate, validUntil: quote.validUntil, total, createdAt: now });
  await c.env.CACHE.put('quote:list', JSON.stringify(list));

  return c.json({ ok: true, id });
});

// GET /api/quotes
app.get('/api/quotes', async (c) => {
  const token = c.req.header('X-Quote-Token');
  const role = validateQuoteToken(token, c.env);
  if (!role) return c.json({ error: '未授權' }, 401);

  const listRaw = await c.env.CACHE.get('quote:list');
  const list = listRaw ? JSON.parse(listRaw) : [];
  return c.json({ list, role });
});

// GET /api/quotes/:id
app.get('/api/quotes/:id', async (c) => {
  const token = c.req.header('X-Quote-Token');
  const role = validateQuoteToken(token, c.env);
  if (!role) return c.json({ error: '未授權' }, 401);

  const id = c.req.param('id');
  const raw = await c.env.CACHE.get(`quote:${id}`);
  if (!raw) return c.json({ error: '找不到報價單' }, 404);
  return c.body(raw, 200, { 'content-type': 'application/json' });
});

// DELETE /api/quotes/:id  (需要主管通行碼)
app.delete('/api/quotes/:id', async (c) => {
  const token = c.req.header('X-Quote-Token');
  const role = validateQuoteToken(token, c.env);
  if (role !== 'admin') return c.json({ error: '需要管理員權限' }, 403);

  const id = c.req.param('id');
  await c.env.CACHE.delete(`quote:${id}`);

  const listRaw = await c.env.CACHE.get('quote:list');
  if (listRaw) {
    const list = JSON.parse(listRaw).filter(q => q.id !== id);
    await c.env.CACHE.put('quote:list', JSON.stringify(list));
  }

  return c.json({ ok: true });
});

// ── 共用商品庫（產品建立）────────────────────────────────────────────────
// 沿用報價單的通行碼，不另設密碼。
// 摘要清單要能用標籤篩選，就得把標籤一起存進去。
// tagsChecked 是勾選的固定標籤，tagsCustom 是自由輸入（以頓號／逗號／空白分隔）。
function productTags(data) {
  const checked = Array.isArray(data && data.tagsChecked) ? data.tagsChecked.map(String) : [];
  const custom = String((data && data.tagsCustom) || '')
    .split(/[、,，\s]+/).map(t => t.trim()).filter(Boolean);
  return [...new Set([...checked, ...custom])].slice(0, 30);
}

// 複合商品要靠「品項條碼 → 批價／重量」查成員，但摘要清單只有商品層級的欄位。
// 另外維護一份品項索引 product:items，寫入商品時一併更新（跟 product:list 同樣
// 只在每次請求結束前寫一次，避免對同一個 key 高頻寫入被 KV 節流）。
function productItemEntries(code, data) {
  const name = String((data && data.name) || '');
  return ((data && data.variants) || []).map((v, i) => ({
    barcode: String(v.barcode || '').trim(),
    code,
    name,
    style: String(v.style || ''),
    size: String(v.size || ''),
    wholesale: v.wholesale === '' || v.wholesale == null ? null : Number(v.wholesale),
    weight: v.weight === '' || v.weight == null ? null : Number(v.weight),
    // 1688 採購與複合商品都靠這份索引，料號與已比對的 SKU 也要帶著
    vendorCode: String(v.vendorCode || ''),
    sku1688: v.sku1688 || null,
    // 複合商品的成本要依「每個成員自己的廠商標籤」換匯，所以標籤也得跟著
    tags: productTags(data),
    // ERP 同步回來的實況，複合商品要靠它判斷成員有沒有斷貨
    usaleStock: v.usaleStock == null ? null : String(v.usaleStock),
    usaleSalesMode: String(v.usaleSalesMode || ''),
    idx: i + 1,
  }));
}

// items 以品項條碼為鍵；沒有條碼的品項改用「商品編號#序號」，
// 這樣至少商品編號那條比對路徑還在。
function mergeItems(map, code, data) {
  for (const k of Object.keys(map)) {
    if (map[k] && map[k].code === code) delete map[k];
  }
  productItemEntries(code, data).forEach(e => {
    map[e.barcode || `${code}#${e.idx}`] = e;
  });
}

// KV：product:<code> 存完整資料、product:list 存摘要清單。

// GET /api/products — 取得商品摘要清單
app.get('/api/products', async (c) => {
  const role = validateCatalogReadToken(c.req.header('X-Quote-Token'), c.env);
  if (!role) return c.json({ error: '未授權' }, 401);

  try {
    const got = await indexFetch(c.env, '/list');
    if (got.ok) return c.json({ role, list: got.data.list || [] });
  } catch { /* 尚未綁定 DO 時退回 KV */ }
  const raw = await c.env.CACHE.get('product:list');
  return c.json({ role, list: raw ? JSON.parse(raw) : [] });
});

// POST /api/products/batch-get — body: { codes: [...] }
// 全部走共用庫之後，像複合商品匯入這種要一次讀很多商品完整資料的流程，
// 逐筆 GET 會變成上百趟往返，這裡一次拿回來。
app.post('/api/products/batch-get', async (c) => {
  if (!validateCatalogReadToken(c.req.header('X-Quote-Token'), c.env)) return c.json({ error: '未授權' }, 401);
  let body;
  try { body = await c.req.json(); } catch { return c.json({ error: '無法解析 JSON' }, 400); }
  const codes = Array.isArray(body && body.codes) ? body.codes.slice(0, 100) : null;
  if (!codes) return c.json({ error: '缺少 codes' }, 400);

  const out = {};
  const CHUNK = 20;
  for (let i = 0; i < codes.length; i += CHUNK) {
    await Promise.all(codes.slice(i, i + CHUNK).map(async (code) => {
      const raw = await c.env.CACHE.get(`product:${code}`);
      if (raw) out[code] = JSON.parse(raw);
    }));
  }
  return c.json({ ok: true, products: out });
});

// GET /api/products/items — 品項索引（品項條碼 → 商品編號／批價／重量），複合商品比對成員用
app.get('/api/products/items', async (c) => {
  if (!validateCatalogReadToken(c.req.header('X-Quote-Token'), c.env)) return c.json({ error: '未授權' }, 401);
  try {
    const got = await indexFetch(c.env, '/items');
    if (got.ok) return c.json({ ok: true, count: got.data.count || 0, items: got.data.items || {} });
  } catch { /* 尚未綁定 DO 時退回 KV */ }
  const raw = await c.env.CACHE.get('product:items');
  const items = raw ? JSON.parse(raw) : {};
  return c.json({ ok: true, count: Object.keys(items).length, items });
});

// GET /api/products/:code — 取得單一商品完整資料
app.get('/api/products/:code', async (c) => {
  const role = validateCatalogReadToken(c.req.header('X-Quote-Token'), c.env);
  if (!role) return c.json({ error: '未授權' }, 401);

  const code = canonicalProductCode(c.req.param('code'));
  const raw = await c.env.CACHE.get(`product:${code}`)
    || (code !== c.req.param('code') ? await c.env.CACHE.get(`product:${c.req.param('code')}`) : null);
  if (!raw) return c.json({ error: '找不到此商品' }, 404);
  return c.body(raw, 200, { 'content-type': 'application/json' });
});

// PUT /api/products/:code — 儲存商品
// body: { data, baseUpdatedAt, updatedBy, force }
// baseUpdatedAt 為此次編輯所根據的版本時間；與伺服器現況不符即視為衝突，回 409。
app.put('/api/products/:code', async (c) => {
  const role = validateProductToken(c.req.header('X-Quote-Token'), c.env);
  if (!role) return c.json({ error: '未授權' }, 401);

  const code = canonicalProductCode(c.req.param('code'));
  let body;
  try { body = await c.req.json(); }
  catch { return c.json({ error: '無法解析 JSON' }, 400); }
  if (!body || typeof body.data !== 'object' || body.data === null) {
    return c.json({ error: '缺少 data' }, 400);
  }
  const dataErr = validateProductData(code, body.data);
  if (dataErr) return c.json({ error: dataErr }, 400);
  body.data.code = code;
  if (Array.isArray(body.data.variants)) {
    body.data.variants = body.data.variants.filter((v) => !(v && v.kind === 'combo'));
  }
  delete body.data.comboRows;

  const existingRaw = await c.env.CACHE.get(`product:${code}`);
  const existing = existingRaw ? JSON.parse(existingRaw) : null;

  if (existing && !body.force && (body.baseUpdatedAt || '') !== (existing.updatedAt || '')) {
    return c.json({
      error: 'conflict',
      serverUpdatedAt: existing.updatedAt || '',
      serverUpdatedBy: existing.updatedBy || '',
      serverData: existing.data,
    }, 409);
  }

  const now = new Date().toISOString();
  const updatedBy = String(body.updatedBy || '').trim().slice(0, 40);
  const record = { code, data: body.data, updatedAt: now, updatedBy };
  await c.env.CACHE.put(`product:${code}`, JSON.stringify(record));

  const summary = {
    code,
    name:   String(body.data.name || ''),
    vendor: String(body.data.vendor || ''),
    tags:   productTags(body.data),
    updatedAt: now,
    updatedBy,
  };
  const idx = await indexFetch(c.env, '/upsert', {
    code,
    summary,
    entries: productItemEntries(code, body.data),
  });
  if (!idx.ok) return c.json({ error: '商品已寫入，但清單索引更新失敗，請按〔重建索引〕' }, 500);

  return c.json({ ok: true, updatedAt: now, code });
});

// PUT /api/products — 批次儲存（上傳本機資料用）
// 逐筆打 /api/products/:code 有兩個問題：一是 N 趟往返很慢，
// 二是每筆都重寫 product:list —— KV 對「同一個 key」有寫入頻率限制，
// 連續快寫會被節流，而且讀到舊清單時會把前面剛寫進去的洗掉。
// 這裡把 product:<code> 平行寫（不同 key 沒有這個限制），product:list 最後只寫一次。
const BULK_MAX = 100;
app.put('/api/products', async (c) => {
  const role = validateProductToken(c.req.header('X-Quote-Token'), c.env);
  if (!role) return c.json({ error: '未授權' }, 401);

  let body;
  try { body = await c.req.json(); }
  catch { return c.json({ error: '無法解析 JSON' }, 400); }

  const items = Array.isArray(body && body.items) ? body.items : null;
  if (!items || !items.length) return c.json({ error: '缺少 items' }, 400);
  if (items.length > BULK_MAX) return c.json({ error: `一次最多 ${BULK_MAX} 筆，收到 ${items.length}` }, 400);

  const updatedBy = String(body.updatedBy || '').trim().slice(0, 40);
  const force = !!body.force;
  // skipExisting：共用庫已經有這個商品編號就整筆跳過，不覆蓋別人的資料
  const skipExisting = !!body.skipExisting;
  const now = new Date().toISOString();

  const saved = [];
  const items2 = [];
  const skipped = [];
  const conflicts = [];
  const invalid = [];
  const summaries = [];

  // 併發拉高會讓 KV 開始丟錯，20 是實務上穩定的數字
  const CHUNK = 20;
  for (let i = 0; i < items.length; i += CHUNK) {
    await Promise.all(items.slice(i, i + CHUNK).map(async (item) => {
      const code = canonicalProductCode((item && item.code) || '');
      if (!code || !item.data || typeof item.data !== 'object' || validateProductCode(code)) { invalid.push(code || '(無編號)'); return; }
      item.data.code = code;

      if (skipExisting || !force) {
        const existingRaw = await c.env.CACHE.get(`product:${code}`);
        const existing = existingRaw ? JSON.parse(existingRaw) : null;
        if (existing && skipExisting) { skipped.push(code); return; }
        if (existing && !force && (item.baseUpdatedAt || '') !== (existing.updatedAt || '')) {
          conflicts.push(code);
          return;
        }
      }

      await c.env.CACHE.put(`product:${code}`, JSON.stringify({ code, data: item.data, updatedAt: now, updatedBy }));
      saved.push(code);
      items2.push({ code, data: item.data });
      summaries.push({
        code,
        name:   String(item.data.name || ''),
        vendor: String(item.data.vendor || ''),
        tags:   productTags(item.data),
        updatedAt: now,
        updatedBy,
      });
    }));
  }

  if (summaries.length) {
    const summaryByCode = new Map(summaries.map((s) => [s.code, s]));
    await indexFetch(c.env, '/bulk', {
      records: items2.map(({ code, data }) => ({
        code,
        data,
        summary: summaryByCode.get(code),
        entries: productItemEntries(code, data),
      })),
    });
  }

  return c.json({ ok: true, saved, skipped, conflicts, invalid, updatedAt: now });
});

// POST /api/products/sync-stock — 每天從 USALE 同步「庫存數量」與「銷售模式」
// body: { items: [{ barcode, code, stock, salesMode }], updatedBy }
// 只動這兩個欄位，其餘（售價、標籤、圖片、複合商品…）一律不碰——
// ERP 沒有那些資料，全量覆蓋會把同仁在這裡調好的東西殺掉。
// 比對規則：有品項條碼就先對條碼；條碼空白才退回商品編號。
const SALES_MODES = ['可追', '售完', '下架'];

app.post('/api/products/sync-stock', async (c) => {
  if (!validateProductToken(c.req.header('X-Quote-Token'), c.env)) return c.json({ error: '未授權' }, 401);
  let body;
  try { body = await c.req.json(); } catch { return c.json({ error: '無法解析 JSON' }, 400); }
  const items = Array.isArray(body && body.items) ? body.items : null;
  if (!items) return c.json({ error: '缺少 items' }, 400);
  if (items.length > 5000) return c.json({ error: `一次最多 5000 筆，收到 ${items.length}` }, 400);

  let index = {};
  try {
    const got = await indexFetch(c.env, '/items');
    if (got.ok) index = got.data.items || {};
  } catch { /* fallback */ }
  if (!Object.keys(index).length) {
    const itemsRaw = await c.env.CACHE.get('product:items');
    index = itemsRaw ? JSON.parse(itemsRaw) : {};
  }
  if (!Object.keys(index).length) {
    return c.json({ error: '品項索引是空的，請先在共用商品庫按〔重建索引〕' }, 409);
  }
  const lookup = buildItemLookup(index);

  // 依商品分群，一個商品只讀寫一次，即使它有多個規格在這批裡
  const byCode = new Map();
  const notFound = [];
  const badMode = [];
  for (const it of items) {
    const matched = matchStockRow(it, lookup);
    if (matched.skip) continue;
    if (!matched.ok) { if (notFound.length < 200) notFound.push(matched.key || matched.reason); continue; }
    const e = matched.entry;
    const label = matched.key;
    const mode = it.salesMode == null ? null : String(it.salesMode).trim();
    if (mode && !SALES_MODES.includes(mode)) {
      if (badMode.length < 50) badMode.push(`${label}：${mode}`);
      continue;
    }
    if (!byCode.has(e.code)) byCode.set(e.code, []);
    byCode.get(e.code).push({
      barcode: String(e.barcode || it.barcode || '').trim().toUpperCase(),
      idx: e.idx,
      stock: it.stock,
      salesMode: mode,
      via: matched.via,
    });
  }

  const now = new Date().toISOString();
  const updatedBy = String(body.updatedBy || 'ERP 同步').trim().slice(0, 40);
  let changedVariants = 0;
  const changedCodes = [];
  const missingProducts = [];

  const codes = [...byCode.keys()];
  const CHUNK = 20;
  for (let i = 0; i < codes.length; i += CHUNK) {
    await Promise.all(codes.slice(i, i + CHUNK).map(async (code) => {
      const raw = await c.env.CACHE.get(`product:${code}`);
      if (!raw) { missingProducts.push(code); return; }
      const rec = JSON.parse(raw);
      const variants = (rec.data && rec.data.variants) || [];
      let touched = 0;

      for (const u of byCode.get(code)) {
        // 先用條碼對，對不到才退回索引記的位置——規格增刪過的話位置會跑掉
        let v = u.barcode
          ? variants.find(x => String(x.barcode || '').trim().toUpperCase() === u.barcode)
          : null;
        if (!v) v = variants[u.idx - 1];
        if (!v) continue;
        // 寫進 usale* 專屬欄位：這是「ERP 現在的實況」，只給人看。
        // 可編輯的 stock／salesMode 是上架時要送出去的值，同步不能蓋掉。
        const newStock = u.stock == null || u.stock === '' ? null : String(u.stock);
        if (newStock !== null && String(v.usaleStock ?? '') !== newStock) { v.usaleStock = newStock; touched++; }
        if (u.salesMode && v.usaleSalesMode !== u.salesMode) { v.usaleSalesMode = u.salesMode; touched++; }
        if (touched) v.usaleSyncedAt = now;
      }

      if (!touched) return;
      changedVariants += touched;
      changedCodes.push(code);
      await c.env.CACHE.put(`product:${code}`, JSON.stringify({
        ...rec, data: rec.data, updatedAt: now, updatedBy,
      }));
    }));
  }

  // 摘要清單的時間戳與品項索引都要跟著動，但整批各只寫一次
  if (changedCodes.length) {
    const records = [];
    for (const code of changedCodes) {
      const raw = await c.env.CACHE.get(`product:${code}`);
      if (raw) {
        const data = JSON.parse(raw).data;
        records.push({ code, entries: productItemEntries(code, data) });
      }
    }
    await indexFetch(c.env, '/touch', { codes: changedCodes, now, updatedBy, records });
  }

  return c.json({
    ok: true,
    received: items.length,
    matched: items.length - notFound.length - badMode.length,
    changedProducts: changedCodes.length,
    changedVariants,
    notFound,
    notFoundCount: notFound.length,
    badMode,
    missingProducts,
    updatedAt: now,
  });
});

// POST /api/products/rebuild-list — 依 KV 裡實際存在的 product:<code> 重建摘要清單
// 不能只從 product:list 出發：併發寫入若曾讓清單漏筆，漏掉的商品永遠補不回來。
app.post('/api/products/rebuild-list', async (c) => {
  const role = validateProductToken(c.req.header('X-Quote-Token'), c.env);
  if (!role) return c.json({ error: '未授權' }, 401);

  let list = [];
  try {
    const got = await indexFetch(c.env, '/list');
    if (got.ok) list = got.data.list || [];
  } catch { /* fallback */ }
  if (!list.length) {
    const listRaw = await c.env.CACHE.get('product:list');
    list = listRaw ? JSON.parse(listRaw) : [];
  }

  const kvCodes = await listKvProductCodes(c.env);
  const codes = [...new Set([...kvCodes, ...list.map((it) => it.code).filter(Boolean)])];
  const summaryByCode = new Map(list.map((it) => [it.code, it]));
  const rebuilt = [];
  const missing = [];
  const items = {};

  const CHUNK = 20;
  for (let i = 0; i < codes.length; i += CHUNK) {
    const part = await Promise.all(codes.slice(i, i + CHUNK).map(async (code) => {
      const raw = await c.env.CACHE.get(`product:${code}`);
      const prev = summaryByCode.get(code) || {};
      if (!raw) {
        if (prev.code) { missing.push(code); return { ...prev, tags: Array.isArray(prev.tags) ? prev.tags : [] }; }
        return null;
      }
      const rec = JSON.parse(raw);
      mergeItems(items, code, rec.data);
      return {
        code,
        name:   String((rec.data && rec.data.name) || prev.name || ''),
        vendor: String((rec.data && rec.data.vendor) || prev.vendor || ''),
        tags:   productTags(rec.data),
        updatedAt: rec.updatedAt || prev.updatedAt || '',
        updatedBy: rec.updatedBy || prev.updatedBy || '',
      };
    }));
    rebuilt.push(...part.filter(Boolean));
  }

  await indexFetch(c.env, '/rebuild', { list: rebuilt, items });
  return c.json({ ok: true, count: rebuilt.length, items: Object.keys(items).length, missing, scanned: kvCodes.length });
});

// ===== 複合商品（組合品）=====
// 複合商品自己是一份資料庫：combo:<id> 存完整內容、combo:list 存摘要。
// 產品建立分頁上的複合規格只是「引用」，在那裡移除不會動到這裡的資料。
// 編號規則：BD + 材積(0S/1S) + 六位流水號；材積只要成員裡有一個 1S 就是 1S。
const COMBO_CODE_RE = /^BD([01]S)(\d{6})$/;

function comboSummary(id, c) {
  const members = (c && c.members) || [];
  return {
    id,
    name: String((c && c.name) || ''),
    sell: (c && c.sell) || '',
    memberCount: members.length,
    qtyTotal: members.reduce((n, m) => n + (Number(m.qty) || 1), 0),
    // 成員的鍵值也放進摘要：產品建立要判斷「這個商品跟哪些複合有關」，
    // 沒有這個就得把每一筆複合商品的完整資料都抓下來（676 筆要跑好幾秒）。
    memberKeys: members.map(m => String(m.barcode || m.code || '').toUpperCase()).filter(Boolean),
    updatedAt: (c && c.updatedAt) || '',
    updatedBy: (c && c.updatedBy) || '',
  };
}

// POST /api/combos/rebuild-list — 依 combo:<id> 重算摘要（摘要後來才加 memberKeys）
app.post('/api/combos/rebuild-list', async (c) => {
  if (!validateProductToken(c.req.header('X-Quote-Token'), c.env)) return c.json({ error: '未授權' }, 401);
  const listRaw = await c.env.CACHE.get('combo:list');
  const list = listRaw ? JSON.parse(listRaw) : [];
  const rebuilt = [];
  const CHUNK = 20;
  for (let i = 0; i < list.length; i += CHUNK) {
    const part = await Promise.all(list.slice(i, i + CHUNK).map(async (it) => {
      const raw = await c.env.CACHE.get(`combo:${it.id}`);
      // 讀不到完整資料就保留原摘要，直接丟掉等於偷偷刪資料
      if (!raw) return { ...it, memberKeys: Array.isArray(it.memberKeys) ? it.memberKeys : [] };
      return comboSummary(it.id, JSON.parse(raw));
    }));
    rebuilt.push(...part);
  }
  await c.env.CACHE.put('combo:list', JSON.stringify(rebuilt));
  return c.json({ ok: true, count: rebuilt.length });
});

app.get('/api/combos', async (c) => {
  if (!validateProductToken(c.req.header('X-Quote-Token'), c.env)) return c.json({ error: '未授權' }, 401);
  const raw = await c.env.CACHE.get('combo:list');
  return c.json({ ok: true, list: raw ? JSON.parse(raw) : [] });
});

app.get('/api/combos/:id', async (c) => {
  if (!validateProductToken(c.req.header('X-Quote-Token'), c.env)) return c.json({ error: '未授權' }, 401);
  const raw = await c.env.CACHE.get(`combo:${c.req.param('id')}`);
  if (!raw) return c.json({ error: '找不到' }, 404);
  return c.json({ ok: true, combo: JSON.parse(raw) });
});

// POST /api/combos/next-code — body: { size: "0S" | "1S" }
app.post('/api/combos/next-code', async (c) => {
  if (!validateProductToken(c.req.header('X-Quote-Token'), c.env)) return c.json({ error: '未授權' }, 401);
  let body;
  try { body = await c.req.json(); } catch { return c.json({ error: '無法解析 JSON' }, 400); }
  const size = String((body && body.size) || '').toUpperCase();
  if (!['0S', '1S'].includes(size)) return c.json({ error: '材積只能是 0S 或 1S' }, 400);

  const raw = await c.env.CACHE.get('comboseq:all');
  const seq = raw ? JSON.parse(raw) : {};
  const prefix = 'BD' + size;

  // 已存在的編號也算進去，避免匯入資料後基準落後而重複發號
  const listRaw = await c.env.CACHE.get('combo:list');
  const list = listRaw ? JSON.parse(listRaw) : [];
  let maxInList = 0;
  for (const it of list) {
    const m = COMBO_CODE_RE.exec(String(it.id || '').toUpperCase());
    if (m && 'BD' + m[1] === prefix) maxInList = Math.max(maxInList, parseInt(m[2], 10));
  }

  let n = Math.max(seq[prefix] || 0, maxInList) + 1;
  if (n > 999999) return c.json({ error: `${prefix} 的六位流水號已用完` }, 409);
  seq[prefix] = n;
  await c.env.CACHE.put('comboseq:all', JSON.stringify(seq));
  return c.json({ ok: true, code: prefix + String(n).padStart(6, '0'), next: n });
});

app.put('/api/combos/:id', async (c) => {
  if (!validateProductToken(c.req.header('X-Quote-Token'), c.env)) return c.json({ error: '未授權' }, 401);
  const id = c.req.param('id');
  let body;
  try { body = await c.req.json(); } catch { return c.json({ error: '無法解析 JSON' }, 400); }
  if (!body || typeof body.data !== 'object' || body.data === null) return c.json({ error: '缺少 data' }, 400);

  const now = new Date().toISOString();
  const record = { ...body.data, id, updatedAt: now, updatedBy: String(body.updatedBy || '').trim().slice(0, 40) };
  await c.env.CACHE.put(`combo:${id}`, JSON.stringify(record));

  const listRaw = await c.env.CACHE.get('combo:list');
  const list = listRaw ? JSON.parse(listRaw) : [];
  const sm = comboSummary(id, record);
  const at = list.findIndex(x => x.id === id);
  if (at >= 0) list[at] = sm; else list.unshift(sm);
  await c.env.CACHE.put('combo:list', JSON.stringify(list));
  return c.json({ ok: true, updatedAt: now });
});

// PUT /api/combos — 批次（匯入用），combo:list 整批只寫一次
app.put('/api/combos', async (c) => {
  if (!validateProductToken(c.req.header('X-Quote-Token'), c.env)) return c.json({ error: '未授權' }, 401);
  let body;
  try { body = await c.req.json(); } catch { return c.json({ error: '無法解析 JSON' }, 400); }
  const items = Array.isArray(body && body.items) ? body.items : null;
  if (!items || !items.length) return c.json({ error: '缺少 items' }, 400);
  if (items.length > 100) return c.json({ error: `一次最多 100 筆，收到 ${items.length}` }, 400);

  const now = new Date().toISOString();
  const updatedBy = String(body.updatedBy || '').trim().slice(0, 40);
  const saved = [];
  const summaries = [];
  const CHUNK = 20;
  for (let i = 0; i < items.length; i += CHUNK) {
    await Promise.all(items.slice(i, i + CHUNK).map(async (it) => {
      const id = String((it && it.id) || '').trim();
      if (!id || !it.data) return;
      const record = { ...it.data, id, updatedAt: now, updatedBy };
      await c.env.CACHE.put(`combo:${id}`, JSON.stringify(record));
      saved.push(id);
      summaries.push(comboSummary(id, record));
    }));
  }

  if (summaries.length) {
    const listRaw = await c.env.CACHE.get('combo:list');
    const list = listRaw ? JSON.parse(listRaw) : [];
    summaries.forEach((sm) => {
      const at = list.findIndex(x => x.id === sm.id);
      if (at >= 0) list[at] = sm; else list.unshift(sm);
    });
    await c.env.CACHE.put('combo:list', JSON.stringify(list));
  }
  return c.json({ ok: true, saved, updatedAt: now });
});

app.delete('/api/combos/:id', async (c) => {
  if (!validateProductToken(c.req.header('X-Quote-Token'), c.env)) return c.json({ error: '未授權' }, 401);
  const id = c.req.param('id');
  await c.env.CACHE.delete(`combo:${id}`);
  const listRaw = await c.env.CACHE.get('combo:list');
  if (listRaw) {
    const list = JSON.parse(listRaw).filter(x => x.id !== id);
    await c.env.CACHE.put('combo:list', JSON.stringify(list));
  }
  return c.json({ ok: true });
});

// ===== 商品編號流水號 =====
//   SH 0S 0001 00 ── 倉庫(2) + 材積(2) + 四位流水號 + 兩位規格流水號
// 號碼用到哪，權威來源是 USALE 匯出的全商品清單（很多商品只存在 ERP，
// 共用庫看不到），所以先用 /api/codes/baseline 灌進來當底，
// 之後 /api/codes/next 每發一號就往上加，並比對共用庫避免撞號。
const CODE_RE = /^(SH|CF)([01]S)(\d{4})/;

app.get('/api/codes', async (c) => {
  if (!validateProductToken(c.req.header('X-Quote-Token'), c.env)) return c.json({ error: '未授權' }, 401);
  try {
    const got = await indexFetch(c.env, '/seq');
    if (got.ok) return c.json({ ok: true, seq: got.data.seq || {} });
  } catch { /* fallback */ }
  const raw = await c.env.CACHE.get('codeseq:all');
  return c.json({ ok: true, seq: raw ? JSON.parse(raw) : {} });
});

// POST /api/codes/baseline — body: { codes: ["SH0S000100", ...] }
// 只取每個「倉庫+材積」用到的最大流水號，取代不了就不動（只會往上調）
app.post('/api/codes/baseline', async (c) => {
  if (!validateProductToken(c.req.header('X-Quote-Token'), c.env)) return c.json({ error: '未授權' }, 401);
  let body;
  try { body = await c.req.json(); } catch { return c.json({ error: '無法解析 JSON' }, 400); }
  const codes = Array.isArray(body && body.codes) ? body.codes : null;
  if (!codes) return c.json({ error: '缺少 codes' }, 400);

  const got = await indexFetch(c.env, '/baseline', { codes });
  if (!got.ok) return c.json({ error: got.data.error || '無法更新編號基準' }, got.status || 500);
  return c.json(got.data);
});

// POST /api/codes/next — body: { warehouse: "SH", size: "0S", count: 1 }
app.post('/api/codes/next', async (c) => {
  if (!validateProductToken(c.req.header('X-Quote-Token'), c.env)) return c.json({ error: '未授權' }, 401);
  let body;
  try { body = await c.req.json(); } catch { return c.json({ error: '無法解析 JSON' }, 400); }
  const warehouse = String((body && body.warehouse) || '').toUpperCase();
  const size = String((body && body.size) || '').toUpperCase();
  if (!['SH', 'CF'].includes(warehouse)) return c.json({ error: '倉庫只能是 SH 或 CF' }, 400);
  if (!['0S', '1S'].includes(size)) return c.json({ error: '材積只能是 0S 或 1S' }, 400);
  const count = Math.min(Math.max(parseInt((body && body.count) || 1, 10) || 1, 1), 50);

  const got = await indexFetch(c.env, '/next-codes', { warehouse, size, count });
  if (!got.ok) return c.json({ error: got.data.error || '發號失敗' }, got.status || 500);
  return c.json(got.data);
});

// DELETE /api/products/:code  （僅管理員可刪，PM 個人通行碼不行）
app.delete('/api/products/:code', async (c) => {
  const role = validateProductToken(c.req.header('X-Quote-Token'), c.env);
  if (!role) return c.json({ error: '未授權' }, 401);
  if (role !== 'admin') return c.json({ error: '需要管理員權限才能刪除商品' }, 403);

  const code = canonicalProductCode(c.req.param('code'));
  await c.env.CACHE.delete(`product:${code}`);
  if (code !== c.req.param('code')) await c.env.CACHE.delete(`product:${c.req.param('code')}`);
  await indexFetch(c.env, '/delete', { code });
  return c.json({ ok: true });
});

// ── 1688 商品資料探測 ───────────────────────────────────────────────────────
// 用途：確認 Cloudflare 伺服器端能否讀到 1688 商品頁，並嘗試解析 SKU。
// 1688 有反爬機制，抓不到屬預期結果之一，回傳診斷資訊供判斷該走哪條路。
app.get('/api/1688/offer', async (c) => {
  const role = validateProductToken(c.req.header('X-Quote-Token'), c.env);
  if (!role) return c.json({ error: '未授權' }, 401);

  const id = (c.req.query('id') || '').trim();
  if (!/^\d+$/.test(id)) return c.json({ error: 'id 需為數字的 1688 offer id' }, 400);

  const url = `https://detail.1688.com/offer/${id}.html`;
  let res, html = '';
  try {
    res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml',
        'Accept-Language': 'zh-CN,zh;q=0.9',
      },
      redirect: 'follow',
    });
    html = await res.text();
  } catch (e) {
    return c.json({ ok: false, stage: 'fetch', error: e.message, url }, 502);
  }

  // 判斷是否被導去登入或風控頁
  const blocked =
    /login\.1688\.com|passport|滑动验证|安全验证|验证码|请输入验证码/i.test(html) ||
    /sec\.1688\.com|punish/i.test(res.url || '');

  // 1688 會把商品資料以 JSON 內嵌於 script，嘗試幾種常見鍵名
  const skus = [];
  let title = '';
  const t = html.match(/<title>([^<]*)<\/title>/i);
  if (t) title = t[1].trim();

  // skuInfoMap / skuProps 是常見的規格結構
  const grab = (re) => { const m = html.match(re); return m ? m[1] : null; };
  const skuInfoRaw = grab(/"skuInfoMap"\s*:\s*(\{.*?\})\s*,\s*"/s);
  const skuPropsRaw = grab(/"skuProps"\s*:\s*(\[.*?\])\s*,\s*"/s);

  if (skuInfoRaw) {
    try {
      const map = JSON.parse(skuInfoRaw);
      for (const [specText, v] of Object.entries(map)) {
        skus.push({
          specText,
          skuId: String(v.skuId || v.specId || ''),
          price: v.price ?? v.discountPrice ?? null,
          stock: v.canBookCount ?? v.saleCount ?? null,
        });
      }
    } catch (e) { /* 解析失敗時保留診斷資訊即可 */ }
  }

  return c.json({
    ok: !blocked && skus.length > 0,
    url,
    finalUrl: res.url || url,
    httpStatus: res.status,
    htmlLength: html.length,
    title,
    blocked,
    hasSkuInfoMap: !!skuInfoRaw,
    hasSkuProps: !!skuPropsRaw,
    skuCount: skus.length,
    skus: skus.slice(0, 50),
    // 抓不到時附上片段，用來判斷 1688 回了什麼
    sample: (skus.length || blocked) ? undefined : html.slice(0, 400),
  });
});

// ── 1688 SKU 資料庫 ────────────────────────────────────────────────────────
// 由瀏覽器端的使用者腳本在 1688 頁面抓取後上傳（帶登入 cookie，成功率最高）。
// KV 以單一鍵存放 offerId → SKU 清單的對照表。
const SKU1688_KEY = 'sku1688:all';
// 料號欄位有 87 筆記的是 lihi2 短網址，前端無法自行展開，
// 因此另存一份 短網址 → offerId 的對照表。
const SKU1688_SHORT_KEY = 'sku1688:shortlinks';

async function readSku1688(env) {
  const raw = await env.CACHE.get(SKU1688_KEY);
  return raw ? JSON.parse(raw) : {};
}

async function readSku1688Short(env) {
  const raw = await env.CACHE.get(SKU1688_SHORT_KEY);
  return raw ? JSON.parse(raw) : {};
}

// POST /api/1688/resolve-short  body: { urls: ["https://lihi2.com/xxx", ...] }
// 只跟隨允許清單內的短網址轉址，有逾時與 hop 上限，避免被當成開放代理。
app.post('/api/1688/resolve-short', async (c) => {
  if (!validateProductToken(c.req.header('X-Quote-Token'), c.env)) return c.json({ error: '未授權' }, 401);
  let body;
  try { body = await c.req.json(); } catch { return c.json({ error: '無法解析 JSON' }, 400); }
  const urls = Array.isArray(body && body.urls) ? body.urls.slice(0, 40) : null;
  if (!urls) return c.json({ error: '缺少 urls' }, 400);

  const shortAll = await readSku1688Short(c.env);
  const results = [];
  for (const raw of urls) {
    const parsed = parseVendorCode(String(raw || ''), shortAll);
    if (parsed.offerId) {
      results.push({ url: parsed.url || raw, offerId: parsed.offerId, cached: true, kind: parsed.kind });
      continue;
    }
    const resolved = await resolveShortlink(parsed.url || raw, { timeoutMs: 8000, maxHops: 6 });
    results.push(resolved);
    if (resolved.ok && resolved.offerId && parsed.url) {
      shortAll[parsed.url] = resolved.offerId;
      if (parsed.rawUrl) shortAll[parsed.rawUrl] = resolved.offerId;
    }
  }
  await c.env.CACHE.put(SKU1688_SHORT_KEY, JSON.stringify(shortAll));
  return c.json({ ok: true, results, shortLinks: shortAll });
});

// GET /api/1688/skus            取得全部
// GET /api/1688/skus?id=123456  取得單一 offer
app.get('/api/1688/skus', async (c) => {
  const role = validateProductToken(c.req.header('X-Quote-Token'), c.env);
  if (!role) return c.json({ error: '未授權' }, 401);

  const all = await readSku1688(c.env);
  const id = (c.req.query('id') || '').trim();
  if (id) {
    return all[id] ? c.json(all[id]) : c.json({ error: '尚未收錄此 offer' }, 404);
  }
  const shortLinks = await readSku1688Short(c.env);
  return c.json({
    count: Object.keys(all).length,
    offers: all,
    shortLinks,
  });
});

// POST /api/1688/skus  body: { offers: { "<offerId>": {title,url,skus:[...],fetchedAt} } }
// 以 offerId 為單位覆蓋更新，未包含的 offer 保持不變。
app.post('/api/1688/skus', async (c) => {
  const role = validateQuoteToken(c.req.header('X-Quote-Token'), c.env);
  if (!role) return c.json({ error: '未授權' }, 401);

  let body;
  try { body = await c.req.json(); }
  catch { return c.json({ error: '無法解析 JSON' }, 400); }
  const incoming = body && body.offers;
  if (!incoming || typeof incoming !== 'object') return c.json({ error: '缺少 offers' }, 400);

  const all = await readSku1688(c.env);
  const now = new Date().toISOString();
  const saved = [];
  for (const [offerId, data] of Object.entries(incoming)) {
    if (!/^\d+$/.test(offerId) || !data || !Array.isArray(data.skus)) continue;
    all[offerId] = {
      offerId,
      title: String(data.title || '').slice(0, 200),
      url:   String(data.url || ''),
      // specId 與 unitPrice 是下單階段要用的：specId 進採購車，
      // unitPrice 已統一為「買 1 件的單價」（階梯價商品取自 skuRangePrices）。
      skus:  data.skus.slice(0, 500).map(s => ({
        skuId:        String(s.skuId || ''),
        specId:       String(s.specId || ''),
        specText:     String(s.specText || '').slice(0, 200),
        price:        s.price ?? null,
        unitPrice:    s.unitPrice ?? s.price ?? null,
        priceSource:  s.priceSource || (s.price ? 'sku' : 'none'),
        canBookCount: s.canBookCount ?? null,
        stock:        s.stock ?? s.canBookCount ?? null,
      })),
      beginNum:   data.beginNum ?? null,
      priceScale: data.priceScale ?? null,
      fetchedAt: data.fetchedAt || now,
      uploadedBy: String(body.uploadedBy || '').slice(0, 40),
    };
    saved.push(offerId);
  }

  // 短網址對照表：{ "https://lihi2.com/xxxxx": "<offerId>" }，累加更新
  let shortSaved = 0;
  if (body.shortLinks && typeof body.shortLinks === 'object') {
    const shortAll = await readSku1688Short(c.env);
    for (const [url, offerId] of Object.entries(body.shortLinks)) {
      if (!/^https?:\/\//.test(url) || !/^\d+$/.test(String(offerId))) continue;
      shortAll[url] = String(offerId);
      shortSaved++;
    }
    if (shortSaved) await c.env.CACHE.put(SKU1688_SHORT_KEY, JSON.stringify(shortAll));
  }

  if (!saved.length && !shortSaved) return c.json({ error: '沒有有效的 offer 資料' }, 400);

  if (saved.length) await c.env.CACHE.put(SKU1688_KEY, JSON.stringify(all));
  return c.json({ ok: true, saved: saved.length, shortSaved, offerIds: saved, total: Object.keys(all).length });
});

// ── 1688 採購計畫 ──────────────────────────────────────────────────────────
// didibox 上傳採購單、對照出 skuId 之後把計畫放這裡；
// 使用者在 1688 頁面上的 Tampermonkey 腳本再讀走並呼叫 addCargo。
// 之所以要繞這一圈：didibox.cc 是跨網域，拿不到 1688 的登入 cookie，
// 最後那一步只能在 1688 自己的頁面上執行（CORS 白名單已含 detail.1688.com）。
const CART_PLAN_KEY = 'sku1688:cartplan';

// GET /api/1688/cart-plan   取出目前的採購計畫
app.get('/api/1688/cart-plan', async (c) => {
  const role = validateQuoteToken(c.req.header('X-Quote-Token'), c.env);
  if (!role) return c.json({ error: '未授權' }, 401);
  const raw = await c.env.CACHE.get(CART_PLAN_KEY);
  return c.json(raw ? JSON.parse(raw) : { items: [], empty: true });
});

// POST /api/1688/cart-plan  body: { items:[{offerId,specId,quantity,label}], createdBy }
app.post('/api/1688/cart-plan', async (c) => {
  const role = validateQuoteToken(c.req.header('X-Quote-Token'), c.env);
  if (!role) return c.json({ error: '未授權' }, 401);

  let body;
  try { body = await c.req.json(); } catch { return c.json({ error: '無法解析 JSON' }, 400); }
  const items = Array.isArray(body.items) ? body.items : null;
  if (!items || !items.length) return c.json({ error: '缺少 items' }, 400);

  const clean = items
    .filter((x) => /^\d+$/.test(String(x.offerId)) && x.specId && Number(x.quantity) > 0)
    .slice(0, 200)
    .map((x) => ({
      offerId:  String(x.offerId),
      specId:   String(x.specId),
      quantity: Math.max(1, Math.floor(Number(x.quantity))),
      label:    String(x.label || '').slice(0, 120),
    }));
  if (!clean.length) return c.json({ error: '沒有有效的項目' }, 400);

  const plan = {
    items: clean,
    createdAt: new Date().toISOString(),
    createdBy: String(body.createdBy || '').slice(0, 40),
    consumedAt: null,
  };
  await c.env.CACHE.put(CART_PLAN_KEY, JSON.stringify(plan));
  return c.json({ ok: true, count: clean.length });
});

// PUT /api/1688/cart-plan   標記已加入（腳本執行完回報，避免重複加入）
app.put('/api/1688/cart-plan', async (c) => {
  const role = validateQuoteToken(c.req.header('X-Quote-Token'), c.env);
  if (!role) return c.json({ error: '未授權' }, 401);
  const raw = await c.env.CACHE.get(CART_PLAN_KEY);
  if (!raw) return c.json({ error: '沒有採購計畫' }, 404);
  const plan = JSON.parse(raw);
  const body = await c.req.json().catch(() => ({}));
  plan.consumedAt = new Date().toISOString();
  plan.result = String(body.result || '').slice(0, 500);
  await c.env.CACHE.put(CART_PLAN_KEY, JSON.stringify(plan));
  return c.json({ ok: true });
});

// DELETE /api/1688/skus?id=123456   移除單一 offer（重抓前清資料用）
app.delete('/api/1688/skus', async (c) => {
  const role = validateQuoteToken(c.req.header('X-Quote-Token'), c.env);
  if (!role) return c.json({ error: '未授權' }, 401);
  const id = (c.req.query('id') || '').trim();
  if (!id) return c.json({ error: '需要 id' }, 400);

  const all = await readSku1688(c.env);
  if (!all[id]) return c.json({ error: '找不到此 offer' }, 404);
  delete all[id];
  await c.env.CACHE.put(SKU1688_KEY, JSON.stringify(all));
  return c.json({ ok: true, total: Object.keys(all).length });
});

// ── 績效儀表板 ────────────────────────────────────────────────────────────────
// 資料為機密（各 PM 業績/毛利/庫存），僅限老闆（QUOTE_ADMIN_PASSWORD）存取。
// PW_* 個人通行碼不再能存取績效儀表板，但仍可用於產品建立（validateProductToken）。
const PERF_KEY = 'perf:data';
const PERF_PMS = ['Peter', 'Yuki', 'Kai', 'Patty'];

async function readPerf(env) {
  const raw = await env.CACHE.get(PERF_KEY);
  if (!raw) return { months: {} };
  try { const v = JSON.parse(raw); return v && v.months ? v : { months: {} }; }
  catch { return { months: {} }; }
}

// POST /api/performance/auth  body: { password }
app.post('/api/performance/auth', async (c) => {
  let body;
  try { body = await c.req.json(); }
  catch { return c.json({ error: '無法解析 JSON' }, 400); }
  const auth = validatePerfToken(body.password, c.env);
  if (!auth) return c.json({ error: '通行碼錯誤' }, 401);
  return c.json(auth);
});

// GET /api/performance  → 僅老闆可存取，回傳全部資料
app.get('/api/performance', async (c) => {
  const auth = validatePerfToken(c.req.header('X-Perf-Token'), c.env);
  if (!auth) return c.json({ error: '未授權' }, 401);
  const all = await readPerf(c.env);
  return c.json({ ...auth, ...all });
});

// POST /api/performance  body: { generated?, age_th?, months:{ '2026-07': { Peter:{...}, ... } } }
// 以月份為單位合併：同月覆蓋、新月追加（保留歷史）。僅老闆通行碼可寫入。
app.post('/api/performance', async (c) => {
  const auth = validatePerfToken(c.req.header('X-Perf-Token'), c.env);
  if (!auth || auth.role !== 'owner') return c.json({ error: '未授權（需老闆通行碼）' }, 401);

  let body;
  try { body = await c.req.json(); }
  catch { return c.json({ error: '無法解析 JSON' }, 400); }
  const incoming = body && body.months;
  if (!incoming || typeof incoming !== 'object') return c.json({ error: '缺少 months' }, 400);

  const all = await readPerf(c.env);
  const saved = [];
  for (const [month, rows] of Object.entries(incoming)) {
    if (!/^\d{4}-\d{2}$/.test(month) || !rows || typeof rows !== 'object') continue;
    all.months[month] = rows;
    saved.push(month);
  }
  all.generated = String(body.generated || new Date().toISOString().slice(0, 16).replace('T', ' '));
  if (body.age_th) all.age_th = Number(body.age_th) || 60;
  await c.env.CACHE.put(PERF_KEY, JSON.stringify(all));
  return c.json({ ok: true, saved, total: Object.keys(all.months).length });
});

// DELETE /api/performance?month=2026-07  → 刪掉某月（僅老闆）
app.delete('/api/performance', async (c) => {
  const auth = validatePerfToken(c.req.header('X-Perf-Token'), c.env);
  if (!auth || auth.role !== 'owner') return c.json({ error: '未授權（需老闆通行碼）' }, 401);
  const month = c.req.query('month');
  if (!month) return c.json({ error: '缺少 month' }, 400);
  const all = await readPerf(c.env);
  if (!all.months[month]) return c.json({ error: '找不到該月份' }, 404);
  delete all.months[month];
  await c.env.CACHE.put(PERF_KEY, JSON.stringify(all));
  return c.json({ ok: true, total: Object.keys(all.months).length });
});

// ── 庫存快照（每月 10/20/30 號上傳，供平均庫存分母與呆貨走勢用）──────────────
// POST /api/performance/snapshot  body: { date:'2026-08-20', age_th, rows:{ Peter:{...}, ... } }
app.post('/api/performance/snapshot', async (c) => {
  const auth = validatePerfToken(c.req.header('X-Perf-Token'), c.env);
  if (!auth || auth.role !== 'owner') return c.json({ error: '未授權（需老闆通行碼）' }, 401);

  let body;
  try { body = await c.req.json(); }
  catch { return c.json({ error: '無法解析 JSON' }, 400); }
  const date = String(body.date || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return c.json({ error: 'date 需為 YYYY-MM-DD' }, 400);
  if (!body.rows || typeof body.rows !== 'object') return c.json({ error: '缺少 rows' }, 400);

  const all = await readPerf(c.env);
  if (!all.snapshots) all.snapshots = {};
  all.snapshots[date] = body.rows;
  if (body.age_th) all.age_th = Number(body.age_th) || 60;

  // 每日上傳時一年約 365 筆，保留 400 筆（約 13 個月）避免無限成長
  const keys = Object.keys(all.snapshots).sort();
  if (keys.length > 400) keys.slice(0, keys.length - 400).forEach(k => delete all.snapshots[k]);

  await c.env.CACHE.put(PERF_KEY, JSON.stringify(all));
  return c.json({ ok: true, date, total: Object.keys(all.snapshots).length });
});

// ── Meta 廣告即時抓取 ─────────────────────────────────────────────────────────
// GET /api/ads?month=2026-08  → 各 PM 當月廣告花費（共用獨立一筆，不分攤）
// 需要 Cloudflare secret：META_ADS_TOKEN（系統使用者權杖，權限 ads_read）
// 歸屬規則：活動名稱含 PM 名 → 該 PM；廣告編號在名單內 → 該 PM；其餘 → 共用。
const ADS_ACCOUNTS = [
  { id: '1121642359439067', name: '台灣迪品',        cur: 'TWD' },
  { id: '1214706415596456', name: 'ColorFan',        cur: 'TWD' },
  { id: '261679725511704',  name: 'jones-coloefan',  cur: 'TWD' },
  { id: '924958168262497',  name: 'SHANER',          cur: 'TWD' },
  { id: '341970654114966',  name: 'suddensleep',     cur: 'TWD' },
  { id: '999450340629571',  name: 'jones',           cur: 'TWD' },
  { id: '2098863870567244', name: '社群行銷',        cur: 'TWD' },
  { id: '2034121714024854', name: 'SHANER大爆賣',    cur: 'USD' },
  { id: '1101617182125267', name: '社畜ColorFan大爆賣', cur: 'USD' },
  { id: '911086531288099',  name: '宅人大爆賣二代',  cur: 'USD' },
];

// 指定歸屬的廣告編號（活動名稱沒有人名時，用這份名單認人）
const ADS_ID_OWNER = {};
{
  const m = {
    Kai: `120225904834940068 120225904834910068 120225904834890068 120225904834950068
          120225904835000068 120225904834960068 120225904834980068 120225904834900068`,
    Peter: `120216283531540068 120216283531630068 120225904835140068 120225904835020068
          120225904835120068 120225904834920068 120225904835060068 120225904835100068
          120225904834810068 120225904835070068 120225904835030068 120225904835110068
          120225904835230068 120225904835220068 120225904835050068 120225904835200068
          120225904835080068 120225904834830068 120225904834870068 120225904834820068
          120225904835090068 120225904835160068 120225904835180068 120225904835210068
          120225904835170068 120225904835190068 120225904834880068`,
    Yuki: `120225904835040068 120225904835010068 120225904834990068 120225904834840068
          120225904835150068 120225904835130068 120216283531520068 120216283531470068
          120216283531450068`,
    Patty: `120225904834970068 120216283531580068 120216283531550068 120216283531610068
          120216283531480068 120216283531370068 120216283531490068 120216283531500068
          120216283531380068 120216283531410068 120216283531330068 120216283531420068
          120216283531360068 120216283531560068 120216283531460068 120216283531400068
          120216283531430068 120216283531590068 120216283531390068 120216283531350068
          120216283531620068 120216283531570068 120216283531530068 120216283531510068`,
  };
  for (const [pm, s] of Object.entries(m)) {
    s.split(/\s+/).filter(Boolean).forEach(id => { ADS_ID_OWNER[id] = pm; });
  }
}

function adsOwnerOf(adId, campaignName) {
  const n = String(campaignName || '');
  for (const pm of PERF_PMS) {
    if (n.includes(pm)) return pm;          // 活動名稱含人名優先
  }
  return ADS_ID_OWNER[String(adId)] || null; // 再看廣告編號名單；都沒有就是共用
}

app.get('/api/ads', async (c) => {
  const auth = validatePerfToken(c.req.header('X-Perf-Token'), c.env);
  if (!auth) return c.json({ error: '未授權' }, 401);
  if (!c.env.META_ADS_TOKEN) return c.json({ error: '尚未設定 META_ADS_TOKEN' }, 500);

  const month = (c.req.query('month') || '').match(/^\d{4}-\d{2}$/)
    ? c.req.query('month')
    : new Date().toISOString().slice(0, 7);
  const since = `${month}-01`;
  const until = new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)
    .toISOString().slice(0, 10);

  const cacheKey = `ads:${month}`;
  const cached = await c.env.CACHE.get(cacheKey);
  if (cached && !c.req.query('refresh')) {
    const v = JSON.parse(cached);
    return c.json(auth.role === 'pm' ? adsForPm(v, auth.pm) : { ...v, cached: true });
  }

  const rate = Number(c.env.USD_TWD_RATE || 31.95);   // 可用 secret 覆寫匯率
  const rows = {}, conv = {};
  PERF_PMS.forEach(p => { rows[p] = 0; conv[p] = 0; });
  let shared = 0, sharedConv = 0;
  const errors = [];

  // 從 action_values 取購買轉換值；omni_purchase 已含跨裝置，優先用它，避免重複計算
  const PURCHASE_TYPES = ['omni_purchase', 'purchase', 'offsite_conversion.fb_pixel_purchase'];
  function purchaseValue(av) {
    if (!Array.isArray(av)) return 0;
    for (const t of PURCHASE_TYPES) {
      const hit = av.find(x => x.action_type === t);
      if (hit) return Number(hit.value || 0);
    }
    return 0;
  }

  // 十個帳號平行抓（原本是逐一 await，速度差約一個數量級）
  const results = await Promise.all(ADS_ACCOUNTS.map(async (acc) => {
    const url = `https://graph.facebook.com/v21.0/act_${acc.id}/insights`
      + `?level=ad&fields=ad_id,campaign_name,spend,action_values`
      + `&time_range=${encodeURIComponent(JSON.stringify({ since, until }))}`
      + `&limit=500&access_token=${encodeURIComponent(c.env.META_ADS_TOKEN)}`;
    try {
      const r = await fetch(url);
      const j = await r.json();
      if (j.error) return { acc, err: j.error.message };
      return { acc, data: j.data || [] };
    } catch (e) {
      return { acc, err: e.message };
    }
  }));

  for (const res of results) {
    if (res.err) { errors.push(`${res.acc.name}: ${res.err}`); continue; }
    const fx = res.acc.cur === 'USD' ? rate : 1;
    for (const row of res.data) {
      const spend = Number(row.spend || 0) * fx;
      const cv = purchaseValue(row.action_values) * fx;
      const pm = adsOwnerOf(row.ad_id, row.campaign_name);
      if (pm) { rows[pm] += spend; conv[pm] += cv; }
      else { shared += spend; sharedConv += cv; }
    }
  }

  const totalSpend = Object.values(rows).reduce((a, b) => a + b, 0) + shared;
  const totalConv = Object.values(conv).reduce((a, b) => a + b, 0) + sharedConv;
  const payload = {
    month, since, until, rate,
    personal: Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, Math.round(v)])),
    conv: Object.fromEntries(Object.entries(conv).map(([k, v]) => [k, Math.round(v)])),
    shared: Math.round(shared),
    sharedConv: Math.round(sharedConv),
    total: Math.round(totalSpend),
    totalConv: Math.round(totalConv),
    errors,
    fetched: new Date().toISOString().slice(0, 16).replace('T', ' '),
  };
  // 已結束的月份數字不會再變 → 快取 30 天；當月才用 1 小時
  const isPast = month < new Date().toISOString().slice(0, 7);
  await c.env.CACHE.put(cacheKey, JSON.stringify(payload),
    { expirationTtl: isPast ? 2592000 : 3600 });
  return c.json(auth.role === 'pm' ? adsForPm(payload, auth.pm) : payload);
});

// PM 只看自己的廣告花費與轉換值，加上共用總額；看不到別人的數字
function adsForPm(v, pm) {
  return {
    month: v.month, since: v.since, until: v.until, fetched: v.fetched,
    personal: { [pm]: v.personal[pm] || 0 },
    conv: { [pm]: (v.conv && v.conv[pm]) || 0 },
    shared: v.shared, sharedConv: v.sharedConv,
  };
}

// ── Google Ads 廣告資料 ───────────────────────────────────────────────────────
// 由 Google Ads Script 每日推送，存於 KV。
// POST：需 GOOGLE_ADS_INGEST_TOKEN 通行碼（獨立於老闆通行碼）
// GET ：需老闆通行碼（validatePerfToken owner-only）
const GOOGLE_ADS_KEY = 'google-ads:data';

// POST /api/google-ads — 接收 Google Ads Script 推送的資料
// body: { items: [{ date, accountId, accountName, campaignId, campaignName, cost, impressions, clicks, conversions, conversionValue }] }
// 以 date + accountId + campaignId 為 key 做 upsert（冪等）
app.post('/api/google-ads', async (c) => {
  const token = c.req.header('X-Google-Ads-Token');
  if (!token || !c.env.GOOGLE_ADS_INGEST_TOKEN || token !== c.env.GOOGLE_ADS_INGEST_TOKEN) {
    return c.json({ error: '未授權' }, 401);
  }

  let body;
  try { body = await c.req.json(); }
  catch { return c.json({ error: '無法解析 JSON' }, 400); }

  const items = Array.isArray(body && body.items) ? body.items : null;
  if (!items || !items.length) return c.json({ error: '缺少 items' }, 400);
  if (items.length > 10000) return c.json({ error: `一次最多 10000 筆，收到 ${items.length}` }, 400);

  // 讀取現有資料
  const raw = await c.env.CACHE.get(GOOGLE_ADS_KEY);
  const all = raw ? JSON.parse(raw) : { rows: {}, meta: {} };
  if (!all.rows) all.rows = {};

  const now = new Date().toISOString();
  let saved = 0;

  for (const it of items) {
    const date = String(it.date || '').trim();
    const accountId = String(it.accountId || '').trim();
    const campaignId = String(it.campaignId || '').trim();

    // 驗證必要欄位
    if (!date || !accountId || !campaignId) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;

    // 以 date|accountId|campaignId 為 key 做 upsert
    const key = `${date}|${accountId}|${campaignId}`;
    all.rows[key] = {
      date,
      accountId,
      accountName: String(it.accountName || '').slice(0, 100),
      campaignId,
      campaignName: String(it.campaignName || '').slice(0, 200),
      cost: Number(it.cost) || 0,
      impressions: Number(it.impressions) || 0,
      clicks: Number(it.clicks) || 0,
      conversions: Number(it.conversions) || 0,
      conversionValue: Number(it.conversionValue) || 0,
      updatedAt: now,
    };
    saved++;
  }

  // 保留最近 90 天的資料，避免無限成長
  const cutoff = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const keys = Object.keys(all.rows);
  keys.forEach(k => {
    if (all.rows[k].date < cutoff) delete all.rows[k];
  });

  all.meta.lastUpload = now;
  all.meta.uploadedBy = String(body.uploadedBy || '').slice(0, 100);
  all.meta.totalRows = Object.keys(all.rows).length;

  await c.env.CACHE.put(GOOGLE_ADS_KEY, JSON.stringify(all));
  return c.json({ ok: true, saved, total: all.meta.totalRows });
});

// GET /api/google-ads?month=2026-08 — 讀取 Google Ads 資料（僅老闆可看）
app.get('/api/google-ads', async (c) => {
  const auth = validatePerfToken(c.req.header('X-Perf-Token'), c.env);
  if (!auth || auth.role !== 'owner') {
    return c.json({ error: '未授權（需老闆通行碼）' }, 401);
  }

  const raw = await c.env.CACHE.get(GOOGLE_ADS_KEY);
  if (!raw) return c.json({ rows: [], accounts: [], campaigns: [], totals: {}, meta: {} });

  const all = JSON.parse(raw);
  const rows = Object.values(all.rows || {});

  // 篩選月份
  const month = (c.req.query('month') || '').match(/^\d{4}-\d{2}$/)
    ? c.req.query('month')
    : new Date().toISOString().slice(0, 7);
  const filtered = rows.filter(r => r.date && r.date.startsWith(month));

  // 彙總資料
  const totals = { cost: 0, impressions: 0, clicks: 0, conversions: 0, conversionValue: 0 };
  const byAccount = {};
  const byCampaign = {};

  for (const r of filtered) {
    totals.cost += r.cost;
    totals.impressions += r.impressions;
    totals.clicks += r.clicks;
    totals.conversions += r.conversions;
    totals.conversionValue += r.conversionValue;

    // 按帳號彙總
    if (!byAccount[r.accountId]) {
      byAccount[r.accountId] = { accountId: r.accountId, accountName: r.accountName, cost: 0, impressions: 0, clicks: 0, conversions: 0, conversionValue: 0 };
    }
    byAccount[r.accountId].cost += r.cost;
    byAccount[r.accountId].impressions += r.impressions;
    byAccount[r.accountId].clicks += r.clicks;
    byAccount[r.accountId].conversions += r.conversions;
    byAccount[r.accountId].conversionValue += r.conversionValue;

    // 按活動彙總
    const ck = `${r.accountId}|${r.campaignId}`;
    if (!byCampaign[ck]) {
      byCampaign[ck] = { accountId: r.accountId, accountName: r.accountName, campaignId: r.campaignId, campaignName: r.campaignName, cost: 0, impressions: 0, clicks: 0, conversions: 0, conversionValue: 0 };
    }
    byCampaign[ck].cost += r.cost;
    byCampaign[ck].impressions += r.impressions;
    byCampaign[ck].clicks += r.clicks;
    byCampaign[ck].conversions += r.conversions;
    byCampaign[ck].conversionValue += r.conversionValue;
  }

  // 四捨五入
  totals.cost = Math.round(totals.cost);
  totals.conversionValue = Math.round(totals.conversionValue);
  totals.conversions = Math.round(totals.conversions * 100) / 100;

  return c.json({
    month,
    totals,
    accounts: Object.values(byAccount).map(a => ({
      ...a,
      cost: Math.round(a.cost),
      conversionValue: Math.round(a.conversionValue),
      conversions: Math.round(a.conversions * 100) / 100,
    })).sort((a, b) => b.cost - a.cost),
    campaigns: Object.values(byCampaign).map(c => ({
      ...c,
      cost: Math.round(c.cost),
      conversionValue: Math.round(c.conversionValue),
      conversions: Math.round(c.conversions * 100) / 100,
    })).sort((a, b) => b.cost - a.cost),
    meta: all.meta || {},
  });
});

// ── 選品／開發中草稿（Dev Drafts）─────────────────────────────────────────────
// 與正式商品庫完全分開：不寫 product:*、不呼叫 /api/codes/next。
// 每筆草稿獨立 KV key `dev_draft:<id>`，清單用 prefix list，避免單一大鍵熱點。
// 驗證沿用共用商品庫的 validateProductToken（老闆／報價／PM 通行碼）。

async function readDevDraft(env, id) {
  if (!isDevDraftId(id)) return null;
  const raw = await env.CACHE.get(DEV_DRAFT_PREFIX + id);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

async function listDevDraftRecords(env) {
  const drafts = [];
  let cursor;
  do {
    const page = await env.CACHE.list({ prefix: DEV_DRAFT_PREFIX, cursor, limit: 1000 });
    const names = (page.keys || []).map((k) => k.name || '').filter((name) => {
      const id = name.slice(DEV_DRAFT_PREFIX.length);
      return isDevDraftId(id);
    });
    const CHUNK = 20;
    for (let i = 0; i < names.length; i += CHUNK) {
      const part = await Promise.all(names.slice(i, i + CHUNK).map(async (name) => {
        const raw = await env.CACHE.get(name);
        if (!raw) return null;
        try { return JSON.parse(raw); } catch { return null; }
      }));
      drafts.push(...part.filter(Boolean));
    }
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
  drafts.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  return drafts;
}

app.get('/api/dev-drafts', async (c) => {
  const role = validateProductToken(c.req.header('X-Quote-Token'), c.env);
  if (!role) return c.json({ error: '未授權' }, 401);

  let list = await listDevDraftRecords(c.env);
  const statusFilter = (c.req.query('status') || '').trim();
  if (statusFilter) {
    if (!DEV_DRAFT_STATUSES.includes(statusFilter)) return c.json({ error: '狀態篩選無效' }, 400);
    list = list.filter((it) => it.status === statusFilter);
  }
  return c.json({ ok: true, role, list, statuses: DEV_DRAFT_STATUSES });
});

app.get('/api/dev-drafts/:id', async (c) => {
  const role = validateProductToken(c.req.header('X-Quote-Token'), c.env);
  if (!role) return c.json({ error: '未授權' }, 401);

  const draft = await readDevDraft(c.env, c.req.param('id'));
  if (!draft) return c.json({ error: '找不到此草稿' }, 404);
  return c.json({ ok: true, draft });
});

app.post('/api/dev-drafts', async (c) => {
  const role = validateProductToken(c.req.header('X-Quote-Token'), c.env);
  if (!role) return c.json({ error: '未授權' }, 401);

  let body;
  try { body = await c.req.json(); }
  catch { return c.json({ error: '無法解析 JSON' }, 400); }

  const { data, actor } = extractDraftPayload(body);
  const err = validateDevDraftInput(data);
  if (err) return c.json({ error: err }, 400);

  const id = newDevDraftId();
  const now = new Date().toISOString();
  const draft = {
    id,
    ...normalizeDevDraft(data),
    createdAt: now,
    updatedAt: now,
    createdBy: actor,
    updatedBy: actor,
  };
  await c.env.CACHE.put(DEV_DRAFT_PREFIX + id, JSON.stringify(draft));
  return c.json({ ok: true, id, createdAt: now, draft });
});

app.put('/api/dev-drafts/:id', async (c) => {
  const role = validateProductToken(c.req.header('X-Quote-Token'), c.env);
  if (!role) return c.json({ error: '未授權' }, 401);

  const id = c.req.param('id');
  const existing = await readDevDraft(c.env, id);
  if (!existing) return c.json({ error: '找不到此草稿' }, 404);

  let body;
  try { body = await c.req.json(); }
  catch { return c.json({ error: '無法解析 JSON' }, 400); }

  const { data, actor } = extractDraftPayload(body);
  const merged = { ...existing, ...(data || {}) };
  const err = validateDevDraftInput(merged);
  if (err) return c.json({ error: err }, 400);

  const now = new Date().toISOString();
  const draft = {
    ...existing,
    ...normalizeDevDraft(data, existing),
    id,
    createdAt: existing.createdAt || now,
    createdBy: existing.createdBy || '',
    updatedAt: now,
    updatedBy: actor || existing.updatedBy || '',
  };
  await c.env.CACHE.put(DEV_DRAFT_PREFIX + id, JSON.stringify(draft));
  return c.json({ ok: true, updatedAt: now, draft });
});

app.delete('/api/dev-drafts/:id', async (c) => {
  const role = validateProductToken(c.req.header('X-Quote-Token'), c.env);
  if (!role) return c.json({ error: '未授權' }, 401);

  const id = c.req.param('id');
  const existing = await readDevDraft(c.env, id);
  if (!existing) return c.json({ error: '找不到此草稿' }, 404);

  await c.env.CACHE.delete(DEV_DRAFT_PREFIX + id);
  return c.json({ ok: true });
});

// ── 平台訂單 ──────────────────────────────────────────────────────────────────
function ordersDb(env) {
  return env.ORDERS_DB || null;
}

function dbMissing(c) {
  return c.json({ error: '平台訂單資料庫尚未綁定，請先建立 D1 並套用 migration' }, 503);
}

app.post('/api/auth/session', async (c) => {
  let body;
  try { body = await c.req.json(); }
  catch { return c.json({ error: '無法解析 JSON' }, 400); }
  const token = body && (body.password || body.token);
  const role = validateCatalogReadToken(token, c.env);
  if (!role) return c.json({ error: '密碼錯誤' }, 401);
  return c.json({ role, readonly: role === 'reviewer' });
});

app.post('/api/platform-orders/import', async (c) => {
  if (!validateOwnerToken(c.req.header('X-Quote-Token'), c.env)) {
    return c.json({ error: '未授權' }, 401);
  }
  const db = ordersDb(c.env);
  if (!db) return dbMissing(c);

  let body;
  try { body = await c.req.json(); }
  catch { return c.json({ error: '無法解析 JSON' }, 400); }
  const err = validateImportPayload(body);
  if (err) return c.json({ error: err }, 400);

  const startedAt = new Date().toISOString();
  const lookup = buildLookupFromItems(await loadProductItems(c.env));
  const fallbackPlatform = body.platform;
  const source = String(body.source || '').trim();
  const actor = String(body.importedBy || body.actor || '').trim().slice(0, 40);
  let upserted = 0;
  let failed = 0;
  let unmatchedItems = 0;
  const unmatched = [];
  const errors = [];

  for (const raw of body.orders) {
    try {
      const order = normalizeOrder(raw, fallbackPlatform);
      if (source && !order.source) order.source = source;
      const matched = matchOrderItems(order.items, lookup);
      const result = await upsertPlatformOrder(db, order, matched, startedAt);
      upserted += 1;
      unmatchedItems += result.unmatchedCount;
      matched.forEach((item, idx) => {
        if (item.matchStatus !== 'matched') {
          unmatched.push({
            platform: order.platform,
            platformOrderNo: order.platformOrderNo,
            lineNo: item.lineNo || idx + 1,
            productCode: item.productCode,
            barcode: item.barcode,
            name: item.name,
            reason: item.matchReason,
          });
        }
      });
    } catch (e) {
      failed += 1;
      errors.push(String(e && e.message ? e.message : e));
    }
  }

  const finishedAt = new Date().toISOString();
  await syncProcessingFromPlatform(db, actor || 'import');
  await db.prepare(`
    INSERT INTO platform_order_sync_log (
      platform, source, started_at, finished_at, order_count, upserted, failed, unmatched_items, error, actor
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    String(fallbackPlatform || ''),
    source,
    startedAt,
    finishedAt,
    body.orders.length,
    upserted,
    failed,
    unmatchedItems,
    errors.slice(0, 5).join('; '),
    actor,
  ).run();

  return c.json({
    ok: failed === 0,
    upserted,
    failed,
    unmatchedItems,
    unmatched,
    errors,
    syncedAt: finishedAt,
  });
});

app.get('/api/platform-orders', async (c) => {
  if (!validateCatalogReadToken(c.req.header('X-Quote-Token'), c.env)) {
    return c.json({ error: '未授權' }, 401);
  }
  const db = ordersDb(c.env);
  if (!db) return dbMissing(c);

  await syncProcessingFromPlatform(db, 'system');
  const q = buildOrderListQuery({
    platform: c.req.query('platform'),
    shop: c.req.query('shop'),
    status: c.req.query('status'),
    from: c.req.query('from'),
    to: c.req.query('to'),
    unmatched: c.req.query('unmatched'),
    q: c.req.query('q'),
    page: c.req.query('page'),
    pageSize: c.req.query('pageSize'),
  });
  const sortAsc = String(c.req.query('sort') || 'asc').toLowerCase() !== 'desc';
  const processStatus = String(c.req.query('processStatus') || '').trim();
  const processing = await loadProcessingMap(db);
  const allRows = await db.prepare(
    `SELECT * FROM platform_orders ${q.whereSql} ORDER BY order_time ${sortAsc ? 'ASC' : 'DESC'}, id ${sortAsc ? 'ASC' : 'DESC'}`,
  ).bind(...q.binds).all();
  let merged = (allRows.results || []).map((row) => attachProcessing(orderRowToJson(row), processing.get(row.id)));
  if (processStatus) merged = merged.filter((row) => row.processStatus === processStatus);
  const total = merged.length;
  const list = merged.slice(q.offset, q.offset + q.pageSize);

  return c.json({
    ok: true,
    total,
    page: q.page,
    pageSize: q.pageSize,
    counts: await processCounts(db),
    list,
  });
});

app.get('/api/platform-orders/unmatched', async (c) => {
  if (!validateCatalogReadToken(c.req.header('X-Quote-Token'), c.env)) {
    return c.json({ error: '未授權' }, 401);
  }
  const db = ordersDb(c.env);
  if (!db) return dbMissing(c);
  const platform = String(c.req.query('platform') || '').trim().toLowerCase();
  const binds = [];
  let sql = `SELECT * FROM platform_order_items WHERE match_status != 'matched'`;
  if (platform) { sql += ' AND platform = ?'; binds.push(platform); }
  sql += ' ORDER BY id DESC LIMIT 200';
  const rows = await db.prepare(sql).bind(...binds).all();
  return c.json({ ok: true, list: (rows.results || []).map((row) => ({
    ...itemRowToJson(row),
    platform: row.platform,
    platformOrderNo: row.platform_order_no,
  })) });
});

app.get('/api/platform-orders/sync-logs', async (c) => {
  if (!validateCatalogReadToken(c.req.header('X-Quote-Token'), c.env)) {
    return c.json({ error: '未授權' }, 401);
  }
  const db = ordersDb(c.env);
  if (!db) return dbMissing(c);
  const rows = await db.prepare(
    'SELECT * FROM platform_order_sync_log ORDER BY id DESC LIMIT 50',
  ).all();
  return c.json({ ok: true, list: rows.results || [] });
});

app.get('/api/platform-orders/detail', async (c) => {
  if (!validateCatalogReadToken(c.req.header('X-Quote-Token'), c.env)) {
    return c.json({ error: '未授權' }, 401);
  }
  const db = ordersDb(c.env);
  if (!db) return dbMissing(c);
  const platform = String(c.req.query('platform') || '').trim().toLowerCase();
  const orderNo = String(c.req.query('orderNo') || '').trim();
  if (!platform || !orderNo) return c.json({ error: '缺少 platform 或 orderNo' }, 400);
  const order = await db.prepare(
    'SELECT * FROM platform_orders WHERE platform = ? AND platform_order_no = ?',
  ).bind(platform, orderNo).first();
  if (!order) return c.json({ error: '找不到訂單' }, 404);
  const items = await db.prepare(
    'SELECT * FROM platform_order_items WHERE order_id = ? ORDER BY line_no ASC, id ASC',
  ).bind(order.id).all();
  return c.json({
    ok: true,
    order: orderRowToJson(order),
    items: (items.results || []).map(itemRowToJson),
  });
});

// ── 訂單配貨（內部規劃，不改平台狀態）────────────────────────────────────────
app.get('/api/allocation/settings', async (c) => {
  if (!validateCatalogReadToken(c.req.header('X-Quote-Token'), c.env)) {
    return c.json({ error: '未授權' }, 401);
  }
  const db = ordersDb(c.env);
  if (!db) return dbMissing(c);
  const settings = await loadAllocationSettings(db);
  return c.json({ ok: true, settings, stockSource: STOCK_SOURCE });
});

app.put('/api/allocation/settings', async (c) => {
  if (!validateOwnerToken(c.req.header('X-Quote-Token'), c.env)) {
    return c.json({ error: '未授權' }, 401);
  }
  const db = ordersDb(c.env);
  if (!db) return dbMissing(c);
  let body;
  try { body = await c.req.json(); }
  catch { return c.json({ error: '無法解析 JSON' }, 400); }
  const settings = await saveAllocationSettings(db, body || {}, body && (body.updatedBy || body.actor));
  return c.json({ ok: true, settings, stockSource: STOCK_SOURCE });
});

app.get('/api/allocation/latest', async (c) => {
  if (!validateCatalogReadToken(c.req.header('X-Quote-Token'), c.env)) {
    return c.json({ error: '未授權' }, 401);
  }
  const db = ordersDb(c.env);
  if (!db) return dbMissing(c);
  const latest = await loadLatestAllocation(db, {
    page: c.req.query('page'),
    pageSize: c.req.query('pageSize'),
    platform: c.req.query('platform'),
    shop: c.req.query('shop'),
  });
  return c.json(latest);
});

app.post('/api/allocation/run', async (c) => {
  if (!validateOwnerToken(c.req.header('X-Quote-Token'), c.env)) {
    return c.json({ error: '未授權' }, 401);
  }
  const db = ordersDb(c.env);
  if (!db) return dbMissing(c);
  let body = {};
  try { body = await c.req.json(); } catch { body = {}; }
  const result = await runAllocation(c.env, db, { actor: (body && (body.actor || body.updatedBy)) || 'owner' });
  return c.json(result);
});

app.get('/api/allocation/picking.csv', async (c) => {
  if (!validateCatalogReadToken(c.req.header('X-Quote-Token'), c.env)) {
    return c.json({ error: '未授權' }, 401);
  }
  const db = ordersDb(c.env);
  if (!db) return dbMissing(c);
  await syncProcessingFromPlatform(db, 'system');
  const ids = String(c.req.query('orderIds') || '').split(',').map((v) => Number(v.trim())).filter((n) => Number.isFinite(n) && n > 0);
  const picking = await pickingForOrders(db, ids);
  const csv = pickingCsv(picking);
  return new Response(csv, {
    status: 200,
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': 'attachment; filename="picking-list.csv"',
    },
  });
});

app.post('/api/orders/process-status', async (c) => {
  if (!validateOwnerToken(c.req.header('X-Quote-Token'), c.env)) {
    return c.json({ error: '未授權' }, 401);
  }
  const db = ordersDb(c.env);
  if (!db) return dbMissing(c);
  let body;
  try { body = await c.req.json(); }
  catch { return c.json({ error: '無法解析 JSON' }, 400); }
  const result = await changeProcessStatus(db, {
    orderIds: body && body.orderIds,
    status: body && body.status,
    actor: (body && (body.actor || body.updatedBy)) || 'owner',
    note: body && body.note,
  });
  if (result.error) return c.json(result, 400);
  return c.json(result, result.ok ? 200 : 409);
});

app.get('/api/orders/process-log', async (c) => {
  if (!validateCatalogReadToken(c.req.header('X-Quote-Token'), c.env)) {
    return c.json({ error: '未授權' }, 401);
  }
  const db = ordersDb(c.env);
  if (!db) return dbMissing(c);
  await syncProcessingFromPlatform(db, 'system');
  const orderId = Number(c.req.query('orderId') || 0);
  const rows = orderId
    ? await db.prepare('SELECT * FROM order_processing_log WHERE order_id = ? ORDER BY id DESC LIMIT 100').bind(orderId).all()
    : await db.prepare('SELECT * FROM order_processing_log ORDER BY id DESC LIMIT 100').all();
  return c.json({ ok: true, list: rows.results || [] });
});

// ── 酷澎 Open API（金鑰未設定時停用）────────────────────────────────────────
app.get('/api/coupang/status', async (c) => {
  if (!validateOwnerToken(c.req.header('X-Quote-Token'), c.env)) {
    return c.json({ error: '未授權' }, 401);
  }
  const status = coupangConfigStatus(c.env);
  return c.json({
    ok: true,
    enabled: status.enabled,
    missing: status.enabled ? [] : status.missing,
  });
});

app.get('/api/coupang/orders', async (c) => {
  if (!validateOwnerToken(c.req.header('X-Quote-Token'), c.env)) {
    return c.json({ error: '未授權' }, 401);
  }
  const createdAtFrom = String(c.req.query('createdAtFrom') || '').trim();
  const createdAtTo = String(c.req.query('createdAtTo') || '').trim();
  const status = String(c.req.query('status') || 'INSTRUCT').trim();
  if (!createdAtFrom || !createdAtTo) {
    return c.json({ error: '缺少 createdAtFrom 或 createdAtTo' }, 400);
  }
  const result = await listCoupangOrders(c.env, {
    createdAtFrom,
    createdAtTo,
    status,
    nextToken: c.req.query('nextToken') || '',
    maxPerPage: c.req.query('maxPerPage') || '',
  });
  if (result.disabled) return c.json({ error: result.error, enabled: false, missing: result.missing }, 503);
  if (!result.ok) return c.json({ error: '酷澎訂單查詢失敗', detail: result.data }, result.status || 502);
  return c.json({ ok: true, data: result.data });
});

app.post('/api/coupang/sync', async (c) => {
  if (!validateOwnerToken(c.req.header('X-Quote-Token'), c.env)) {
    return c.json({ error: '未授權' }, 401);
  }
  let body = {};
  try { body = await c.req.json(); } catch { body = {}; }
  const result = await syncCoupangOrders(c.env, ordersDb(c.env), {
    createdAtFrom: body.createdAtFrom || c.req.query('createdAtFrom'),
    createdAtTo: body.createdAtTo || c.req.query('createdAtTo'),
    status: body.status || c.req.query('status'),
    actor: body.actor || 'owner',
  });
  if (result.disabled) return c.json({ error: result.error, enabled: false, missing: result.missing }, 503);
  if (result.status === 400 || result.status === 503) return c.json({ error: result.error }, result.status);
  return c.json(result, result.ok ? 200 : 502);
});

app.get('/api/coupang/products', async (c) => {
  if (!validateOwnerToken(c.req.header('X-Quote-Token'), c.env)) {
    return c.json({ error: '未授權' }, 401);
  }
  const result = await listCoupangProducts(c.env, {
    nextToken: c.req.query('nextToken') || '',
    maxPerPage: c.req.query('maxPerPage') || '',
    sellerProductId: c.req.query('sellerProductId') || '',
    sellerProductName: c.req.query('sellerProductName') || '',
    status: c.req.query('status') || '',
  });
  if (result.disabled) return c.json({ error: result.error, enabled: false, missing: result.missing }, 503);
  if (!result.ok) return c.json({ error: '酷澎商品查詢失敗', detail: result.data }, result.status || 502);
  return c.json({ ok: true, data: result.data });
});

app.get('/api/coupang/products/:sellerProductId', async (c) => {
  if (!validateOwnerToken(c.req.header('X-Quote-Token'), c.env)) {
    return c.json({ error: '未授權' }, 401);
  }
  const result = await getCoupangProduct(c.env, c.req.param('sellerProductId'));
  if (result.disabled) return c.json({ error: result.error, enabled: false, missing: result.missing }, 503);
  if (result.status === 400) return c.json({ error: result.error }, 400);
  if (!result.ok) return c.json({ error: '酷澎商品查詢失敗', detail: result.data }, result.status || 502);
  return c.json({ ok: true, data: result.data });
});

app.get('/api/coupang/inventory/:vendorItemId', async (c) => {
  if (!validateOwnerToken(c.req.header('X-Quote-Token'), c.env)) {
    return c.json({ error: '未授權' }, 401);
  }
  const result = await getCoupangInventory(c.env, c.req.param('vendorItemId'));
  if (result.disabled) return c.json({ error: result.error, enabled: false, missing: result.missing }, 503);
  if (result.status === 400) return c.json({ error: result.error }, 400);
  if (!result.ok) return c.json({ error: '酷澎庫存查詢失敗', detail: result.data }, result.status || 502);
  return c.json({ ok: true, data: result.data });
});

// ── momo：規格未到，只回狀態。mo+：OrderQuery 同步 ─────────────────────────
app.get('/api/momo/status', async (c) => {
  if (!validateOwnerToken(c.req.header('X-Quote-Token'), c.env)) {
    return c.json({ error: '未授權' }, 401);
  }
  return c.json({ ok: true, ...momoConfigStatus(c.env) });
});

app.get('/api/moplus/status', async (c) => {
  if (!validateOwnerToken(c.req.header('X-Quote-Token'), c.env)) {
    return c.json({ error: '未授權' }, 401);
  }
  return c.json({ ok: true, ...moplusConfigStatus(c.env) });
});

app.post('/api/moplus/sync', async (c) => {
  if (!validateOwnerToken(c.req.header('X-Quote-Token'), c.env)) {
    return c.json({ error: '未授權' }, 401);
  }
  const body = await c.req.json().catch(() => ({}));
  const result = await syncMoplusShops(c.env, ordersDb(c.env), {
    shopId: body && body.shopId,
    fromDate: body && body.fromDate,
    toDate: body && body.toDate,
    orderStatus: body && body.orderStatus,
    queryDateType: body && body.queryDateType,
  });
  if (result.disabled) return c.json({ error: result.error, enabled: false, missing: result.missing, shops: result.shops }, 503);
  if (result.status === 404) return c.json({ error: result.error }, 404);
  return c.json(result, result.ok ? 200 : 502);
});

async function handleMoplusCallback(c, shopId) {
  const auth = verifyMoplusCallback(c.env, bearerToken(c.req.header('Authorization')), shopId);
  if (!auth.ok) return c.json({ error: auth.error }, auth.status);
  const shop = findMoplusShop(c.env, auth.shop.shopId);
  let payload = null;
  const raw = await c.req.text();
  try { payload = raw ? JSON.parse(raw) : null; } catch { payload = null; }
  const result = await applyMoplusCallback(c.env, ordersDb(c.env), shop, payload);
  return c.json({ ok: result.ok, accepted: true, ...result });
}

app.post('/api/moplus/notifications', (c) => handleMoplusCallback(c, ''));
app.post('/api/moplus/notifications/:shopId', (c) => handleMoplusCallback(c, c.req.param('shopId')));


// ── Fetch handler：外層 wrapper 確保 CORS 覆蓋所有 response ─────────────────
export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';
    const cors = corsHeaders(origin);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    const response = await app.fetch(request, env, ctx);

    const newHeaders = new Headers(response.headers);
    Object.entries(cors).forEach(([k, v]) => newHeaders.set(k, v));
    return new Response(response.body, { status: response.status, headers: newHeaders });
  },

  async scheduled(event, env, ctx) {
    // 每小時第 20 分（UTC）。金鑰未齊時直接略過，不打 relay、不寫入。
    ctx.waitUntil((async () => {
      await runCoupangCron(env, env.ORDERS_DB);
      await runMoplusCron(env, env.ORDERS_DB);
    })());
  },
};
