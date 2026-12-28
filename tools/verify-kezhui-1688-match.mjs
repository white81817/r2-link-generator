#!/usr/bin/env node
/**
 * 用可追稽核 CSV 與 1688 SKU 快照，重跑 match1688Sku。
 *
 *   node tools/verify-kezhui-1688-match.mjs \
 *     --csv uploads/kezhui-offer-sku-audit.csv \
 *     --skus uploads/sku1688-after-upload.json
 *
 * 衝突列 CF0S021401 / CF0S021402 / CF1S00006 / SH0S00032-2 依規定改用 usale_廠商料號。
 */
import fs from 'fs';
import path from 'path';
import { parseVendorCode } from '../worker-api/src/lib/parse-1688.js';
import { match1688Sku, stripPurchaseNotes } from '../worker-api/src/lib/match-1688.js';

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = argv.indexOf(name);
  return i === -1 ? fallback : argv[i + 1];
};

const csvPath = flag('--csv', '');
const skuPath = flag('--skus', '');
if (!csvPath || !skuPath) {
  console.error('需要 --csv 與 --skus');
  process.exit(1);
}

function parseCsv(text) {
  const rows = [];
  let i = 0;
  let field = '';
  let row = [];
  let inQ = false;
  const s = text.replace(/^\uFEFF/, '');
  while (i < s.length) {
    const c = s[i];
    if (inQ) {
      if (c === '"') {
        if (s[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQ = false; i++; continue;
      }
      field += c; i++; continue;
    }
    if (c === '"') { inQ = true; i++; continue; }
    if (c === ',') { row.push(field); field = ''; i++; continue; }
    if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((x) => x !== '')) rows.push(row);
      row = []; i++; continue;
    }
    field += c; i++;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  const header = rows[0];
  return rows.slice(1).map((r) => Object.fromEntries(header.map((h, idx) => [h, r[idx] ?? ''])));
}

const CONFLICT = new Set(['CF0S021401', 'CF0S021402', 'CF1S00006', 'SH0S00032-2']);
const rows = parseCsv(fs.readFileSync(path.resolve(csvPath), 'utf8'));
const db = JSON.parse(fs.readFileSync(path.resolve(skuPath), 'utf8'));

const hits = [];
const unmatchedOffer = [];
let noOffer = 0;

for (const r of rows) {
  const barcode = r['usale_品項條碼'] || '';
  const code = r['usale_商品編號'] || r.r2_code || '';
  const vendor = (CONFLICT.has(barcode) || CONFLICT.has(code))
    ? r['usale_廠商料號']
    : (r.r2_vendorCode || r['usale_廠商料號']);
  const parsed = parseVendorCode(vendor, db.shortLinks);
  const offer = parsed.offerId ? db.offers[parsed.offerId] : null;
  if (!offer || !offer.skus?.length) {
    noOffer++;
    continue;
  }
  const hints = {
    style: r['usale_樣式'] || r.r2_style || '',
    size: r['usale_尺寸'] || r.r2_size || '',
    name: r['usale_商品名稱'] || '',
  };
  const m = match1688Sku(parsed.specText, offer, hints);
  const rec = {
    barcode,
    code,
    name: hints.name,
    spec: parsed.specText,
    cleaned: stripPurchaseNotes(parsed.specText),
    style: hints.style,
    size: hints.size,
    offerId: parsed.offerId,
  };
  if (m && !m.ambiguous && m.skuId) {
    hits.push({ ...rec, skuId: m.skuId, got: m.specText, how: m.how });
  } else {
    unmatchedOffer.push({
      ...rec,
      reason: m && m.ambiguous ? `ambiguous:${m.ambiguous.length}` : 'none',
      candidates: m && m.ambiguous ? m.ambiguous.map((s) => s.specText) : [],
    });
  }
}

const uniqueMatched = new Set(hits.map((h) => h.barcode || h.code).filter(Boolean)).size;
console.log(JSON.stringify({
  total: rows.length,
  matched: hits.length,
  uniqueMatchedBarcodes: uniqueMatched,
  unmatchedOfferInDb: unmatchedOffer.length,
  noOffer,
  offers: Object.keys(db.offers || {}).length,
  skus: Object.values(db.offers || {}).reduce((n, o) => n + (o.skus || []).length, 0),
  shortLinks: Object.keys(db.shortLinks || {}).length,
}, null, 2));

console.log('\n未對到（offer 已收錄）：');
for (const row of unmatchedOffer) {
  console.log(`- ${row.barcode || '(無條碼)'} ${row.name} | ${row.reason} | spec=${row.spec} | style=${row.style} size=${row.size}`);
}

console.log('\n新規則樣本（非整串／第一軸完全相同）：');
const samples = hits.filter((h) => !/^(第一軸完全相同|整串完全相同)/.test(h.how)).slice(0, 20);
for (const h of samples) {
  console.log(`- ${h.barcode || '(無條碼)'} ${h.name} | ${h.spec} => ${h.got} | ${h.how}`);
}
