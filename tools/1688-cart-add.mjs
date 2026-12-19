#!/usr/bin/env node
/**
 * 採購單（Excel/CSV）→ 1688 進貨車。
 *
 * 資料鏈路：
 *   採購單的「商品編號＋樣式＋尺寸＋數量」
 *     → 共用商品庫查出該規格的廠商料號
 *     → 料號的規格文字比對 1688 SKU 庫，得到 offerId + specId
 *     → 呼叫 MtopPurchaseService.addCargo 加入進貨車
 *
 * addCargo 的 goodsParams 是陣列，整張單一次請求就能加完。簽章交給頁面自己的
 * window.lib.mtop.request 處理，不必自行實作 mtop sign。
 *
 * **實際送出訂單與付款一律人工**：本工具只把東西放進進貨車。
 *
 * 用法：
 *   read -s QUOTE_TOKEN && export QUOTE_TOKEN
 *   node tools/1688-cart-add.mjs --file 採購單.xlsx           # 預設只試算，不動購物車
 *   node tools/1688-cart-add.mjs --file 採購單.xlsx --add     # 確認後真的加入
 *
 * 採購單欄位（有表頭，名稱可用中文或英文）：
 *   商品編號 code ／ 樣式 style ／ 尺寸 size ／ 數量 qty
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import * as XLSX from 'xlsx';
import { chromium } from 'playwright';
import { parseVendorCode, isShortlinkHost, hostOf } from './lib/parse-1688.mjs';
import { match1688Sku as matchSku, EXACT_1688 as EXACT } from '../worker-api/src/lib/match-1688.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const flag = (n, d) => { const i = argv.indexOf(n); return i === -1 ? d : argv[i + 1]; };
const has = (n) => argv.includes(n);

const API   = flag('--api', 'https://didibox-api.adam-061.workers.dev');
const FILE  = flag('--file', '');
const DO_ADD = has('--add');
const TOKEN = process.env.QUOTE_TOKEN || '';
const PROFILE = path.join(HERE, '.chrome-1688');

const SUGGEST = has('--suggest');
if (!FILE && !SUGGEST) { console.error('需要 --file <採購單.xlsx 或 .csv>，或用 --suggest 列出可測試的品項'); process.exit(1); }
if (!TOKEN) { console.error('缺少通行碼。請先執行：read -s QUOTE_TOKEN && export QUOTE_TOKEN'); process.exit(1); }

// ── 讀採購單 ────────────────────────────────────────────────────────────────
const pick = (row, names) => {
  for (const n of names) {
    for (const k of Object.keys(row)) {
      if (String(k).trim().toLowerCase() === n.toLowerCase()) return row[k];
    }
  }
  return undefined;
};

// ESM 版的 xlsx 沒有綁 fs，XLSX.readFile 不存在，要自己讀檔再 parse。
// CSV 若丟 buffer 進去會被當成 latin1，中文表頭會變亂碼，所以要先用 UTF-8 讀成字串。
function readWorkbook(file) {
  const buf = fs.readFileSync(file);
  if (/\.(csv|txt)$/i.test(file)) {
    // raw:true 避免 SheetJS 把 007329-1 這種編號當成日期
    return XLSX.read(buf.toString('utf8').replace(/^\uFEFF/, ''), { type: 'string', raw: true });
  }
  return XLSX.read(buf, { type: 'buffer' });
}
const wb = SUGGEST ? null : readWorkbook(path.resolve(FILE));
const rawRows = wb ? XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '' }) : [];
const orders = rawRows.map((r, i) => ({
  line:  i + 2,
  code:  String(pick(r, ['商品編號', '商品编号', 'code']) ?? '').trim(),
  style: String(pick(r, ['樣式', '样式', 'style']) ?? '').trim(),
  size:  String(pick(r, ['尺寸', 'size']) ?? '').trim(),
  // 料號可直接寫在採購單裡，這樣不必先把商品放進共用商品庫
  vendorCode: String(pick(r, ['廠商料號', '料號', 'vendorCode']) ?? '').trim(),
  qty:   Number(pick(r, ['數量', '数量', 'qty', 'quantity']) ?? 0),
})).filter((o) => (o.code || o.vendorCode) && o.qty > 0);

if (!SUGGEST && !orders.length) { console.error('採購單裡沒有有效資料（需要 商品編號 與 數量）'); process.exit(1); }
if (!SUGGEST) console.log(`採購單讀入 ${orders.length} 列`);

// ── 取共用商品庫與 1688 SKU 庫 ──────────────────────────────────────────────
const api = async (p) => {
  const res = await fetch(API + p, { headers: { 'X-Quote-Token': TOKEN } });
  if (!res.ok) throw new Error(`${p} → ${res.status}`);
  return res.json();
};

const skuDb = await api('/api/1688/skus');
skuDb.shortLinks = skuDb.shortLinks || {};
console.log(`1688 SKU 庫：${skuDb.count} 個 offer、${Object.keys(skuDb.shortLinks).length} 筆短網址`);

async function resolveVendor(raw) {
  let parsed = parseVendorCode(raw, skuDb.shortLinks);
  if (parsed.offerId || parsed.nonAli || !parsed.url) return parsed;
  if (!isShortlinkHost(hostOf(parsed.url))) return parsed;
  try {
    const res = await fetch(API + '/api/1688/resolve-short', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Quote-Token': TOKEN },
      body: JSON.stringify({ urls: [parsed.url] }),
    });
    const data = await res.json().catch(() => ({}));
    if (data.shortLinks) skuDb.shortLinks = data.shortLinks;
    parsed = parseVendorCode(raw, skuDb.shortLinks);
    if (!parsed.offerId && data.results && data.results[0] && data.results[0].offerId) {
      parsed.offerId = data.results[0].offerId;
    }
  } catch { /* 展開失敗時維持原本的「解不出 offer」 */ }
  return parsed;
}

const productCache = new Map();
async function getProduct(code) {
  if (!productCache.has(code)) {
    productCache.set(code, await api(`/api/products/${encodeURIComponent(code)}`).catch(() => null));
  }
  return productCache.get(code);
}

// 比對規則與 index.html / worker-api/src/lib/match-1688.js 同一套。
const showSpec = (t) => String(t || '').replace(/&gt;/g, ' > ').replace(/&amp;/g, '&');


if (SUGGEST) {
  const { list } = await api('/api/products');
  console.log(`共用商品庫有 ${list.length} 個商品，掃描哪些規格的料號能對到 1688 SKU…\n`);
  console.log('商品編號,樣式,尺寸,數量        ← 可直接貼進採購單（數量自己改）');
  let found = 0;
  for (const item of list) {
    const code = item.code || item;
    const prod = await api(`/api/products/${encodeURIComponent(code)}`).catch(() => null);
    const variants = prod?.variants || prod?.data?.variants || [];
    for (const v of variants) {
      const rec = v.sku1688?.specId ? v.sku1688 : null;
      let ok = !!rec, price = rec?.unitPrice;
      if (!ok) {
        const { specText, offerId, nonAli } = await resolveVendor(v.vendorCode);
        if (nonAli || !offerId || !skuDb.offers[offerId]) continue;
        const m = matchSku(specText, skuDb.offers[offerId], { style: v.style, size: v.size, name: prod?.name || prod?.data?.name || '' });
        if (!m || !m.specId) continue;
        ok = true; price = m.unitPrice;
      }
      if (!ok) continue;
      found++;
      console.log(`${code},${v.style || ''},${v.size || ''},1        # ¥${price ?? '—'} ${(prod?.name || prod?.data?.name || '').slice(0, 20)}`);
      if (found >= Number(flag('--suggest-limit', 20))) break;
    }
    if (found >= Number(flag('--suggest-limit', 20))) break;
  }
  console.log(found ? `\n共列出 ${found} 筆可用的規格。` : '\n沒有找到任何能對到 1688 SKU 的規格——可能商品的料號還沒填 1688 網址，或那些 offer 還沒抓。');
  process.exit(0);
}

// ── 逐列解析成 offerId + specId ─────────────────────────────────────────────
const plan = [];
const problems = [];
for (const o of orders) {
  let v = null;

  if (o.vendorCode) {
    // 採購單自帶料號：不必查共用商品庫
    v = { vendorCode: o.vendorCode, style: o.style, size: o.size };
  } else {
    const prod = await getProduct(o.code);
    if (!prod) { problems.push(`第${o.line}列：共用商品庫沒有商品 ${o.code}（或改在採購單直接填「廠商料號」欄）`); continue; }

    const variants = prod.variants || (prod.data && prod.data.variants) || [];
    v = variants.find((x) =>
      (!o.style || String(x.style).trim() === o.style) &&
      (!o.size  || String(x.size).trim()  === o.size));
    if (!v) { problems.push(`第${o.line}列：${o.code} 找不到規格「${o.style} / ${o.size}」`); continue; }
  }

  // 商品存檔時若已比對過就直接用，否則現場用料號比對一次
  let rec = v.sku1688 && v.sku1688.specId ? v.sku1688 : null;
  let how = rec ? '沿用商品存檔的比對結果' : '';
  if (!rec) {
    const { specText, offerId, nonAli } = await resolveVendor(v.vendorCode);
    if (nonAli)   { problems.push(`第${o.line}列：${o.code} 的料號指向淘寶／天貓`); continue; }
    if (!offerId) { problems.push(`第${o.line}列：${o.code} 的料號解不出 offer`); continue; }
    const offer = skuDb.offers[offerId];
    if (!offer)   { problems.push(`第${o.line}列：offer ${offerId} 尚未收錄進 SKU 庫`); continue; }
    const m = matchSku(specText, offer, { style: v.style || o.style, size: v.size || o.size, name: o.code || '' });
    if (m && m.ambiguous) {
      const opts = m.ambiguous.slice(0, 4).map((x) => showSpec(x.specText)).join('、');
      problems.push(`第${o.line}列：規格「${specText}」在 offer ${offerId} 對到 ${m.ambiguous.length} 筆（${opts}${m.ambiguous.length > 4 ? '…' : ''}），料號要補上第二個規格`);
      continue;
    }
    if (!m)       { problems.push(`第${o.line}列：offer ${offerId} 找不到規格「${specText}」`); continue; }
    rec = { offerId, skuId: m.skuId, specId: m.specId, specText: m.specText, unitPrice: m.unitPrice };
    how = m.how;
  }
  if (!rec.specId) { problems.push(`第${o.line}列：${o.code} 的比對結果沒有 specId，請重跑上傳與比對`); continue; }

  const offer = skuDb.offers[rec.offerId] || {};
  plan.push({
    ...o, ...rec, how,
    offerTitle: offer.title || '',
    beginNum: offer.beginNum ?? null,
    subtotal: rec.unitPrice ? Number(rec.unitPrice) * o.qty : null,
  });
}

// ── 顯示計畫 ────────────────────────────────────────────────────────────────
console.log('\n=== 採購計畫 ===');
for (const p of plan) {
  const warn = p.beginNum && p.qty < p.beginNum ? `  ⚠ 起訂量 ${p.beginNum}` : '';
  const label = p.code ? `${p.code} ${p.style}/${p.size}` : (p.offerTitle || '料號').slice(0, 24);
  console.log(`  ${label} ×${p.qty}  →  offer ${p.offerId} sku ${p.skuId}`);
  console.log(`      ${p.specText.replace(/&gt;/g, ' > ')} ｜ ¥${p.unitPrice ?? '—'} ｜ 小計 ¥${p.subtotal?.toFixed(2) ?? '—'} ｜ ${p.how}${warn}`);
}
const total = plan.reduce((a, p) => a + (p.subtotal || 0), 0);
console.log(`\n合計 ${plan.length} 個規格、¥${total.toFixed(2)}（約 NT$${Math.round(total * 4.55).toLocaleString()}，匯率 4.55）`);
if (problems.length) {
  console.log(`\n=== 無法處理的 ${problems.length} 列 ===`);
  problems.forEach((p) => console.log('  • ' + p));
}
if (!plan.length) process.exit(1);

if (!DO_ADD) {
  console.log('\n這是試算，沒有動你的進貨車。確認無誤後加上 --add 實際加入。');
  process.exit(0);
}

// ── 實際加入進貨車 ──────────────────────────────────────────────────────────
// 用頁面自己的 window.lib.mtop.request，簽章與 cookie 都交給網站處理。
const goodsParams = plan.map((p) => ({
  specId: p.specId,
  offerId: Number(p.offerId),
  quantity: p.qty,
  flow: 'general',
  ext: { sceneCode: '' },
}));

const ctx = await chromium.launchPersistentContext(PROFILE, {
  channel: 'chrome', headless: false, viewport: null, locale: 'zh-CN',
  args: ['--disable-blink-features=AutomationControlled'],
});
const page = ctx.pages()[0] || await ctx.newPage();
await page.goto(`https://detail.1688.com/offer/${plan[0].offerId}.html`, { waitUntil: 'domcontentloaded', timeout: 60000 });
await page.waitForFunction(() => !!window.lib?.mtop?.request, undefined, { timeout: 30000 })
  .catch(() => { throw new Error('頁面上找不到 lib.mtop，可能被驗證頁擋住，請先在視窗內通過驗證'); });

const result = await page.evaluate(async (goods) => {
  try {
    const res = await window.lib.mtop.request({
      api: 'com.alibaba.china.buy.service.purchase.MtopPurchaseService.addCargo',
      v: '1.0',
      type: 'POST',
      dataType: 'originaljson',
      data: { client: 'pc', goodsParams: JSON.stringify(goods), purchaseType: '' },
    });
    return { ok: true, res };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e), raw: e };
  }
}, goodsParams);

console.log('\n=== addCargo 回應 ===');
console.log(JSON.stringify(result, null, 2).slice(0, 1500));
const ret = result?.res?.ret?.[0] || '';
if (/SUCCESS/i.test(ret)) {
  console.log(`\n✓ 已加入進貨車：${plan.length} 個規格。請到 https://cart.1688.com 核對後自行下單付款。`);
} else {
  console.log('\n✗ 加入失敗，請看上面的回應內容。');
}
await ctx.close();
