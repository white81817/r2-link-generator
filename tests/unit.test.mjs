import test from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from '../worker-api/node_modules/xlsx/xlsx.mjs';
import { parseVendorCode, extractOfferId, normalizeUrl, resolveShortlink, classifyUrl } from '../worker-api/src/lib/parse-1688.js';
import { buildItemLookup, matchStockRow } from '../worker-api/src/lib/product-match.js';
import { canonicalProductCode, validateProductCode, validateProductData } from '../worker-api/src/lib/product-code.js';

test('CSV raw:true 不會把 007329-1 轉成日期序號', () => {
  const csv = '商品編號,數量\n007329-1,1\n002393-3,2\n';
  const bad = XLSX.utils.sheet_to_json(XLSX.read(csv, { type: 'string' }).Sheets.Sheet1, { defval: '' });
  assert.equal(String(bad[0]['商品編號']), '1982904');
  const goodWb = XLSX.read(csv, { type: 'string', raw: true });
  const good = XLSX.utils.sheet_to_json(goodWb.Sheets[goodWb.SheetNames[0]], { defval: '', raw: true });
  assert.equal(String(good[0]['商品編號']), '007329-1');
  assert.equal(String(good[1]['商品編號']), '002393-3');
});

test('detial.1688.com 會被正規化並解出 offer', () => {
  const p = parseVendorCode('規格A\nhttps://detial.1688.com/offer/933370072634.html?spm=1');
  assert.equal(p.offerId, '933370072634');
  assert.match(p.url, /detail\.1688\.com/);
});

test('缺 .html、buyer/offerdetail、缺 https 都能解出 offer', () => {
  assert.equal(extractOfferId('https://detail.1688.com/offer/74485283172'), '74485283172');
  assert.equal(extractOfferId('https://detail.1688.com/offer/761715951998.ht'), '761715951998');
  assert.equal(extractOfferId('https://detail.1688.com/buyer/offerdetail/684138842768.html?'), '684138842768');
  assert.equal(parseVendorCode('x detail.1688.com/offer/1039885839300.htm').offerId, '1039885839300');
});

test('網址後面黏中文或全形逗號不會把短網址吃進去', () => {
  const p = parseVendorCode('備註 https://lihi2.com/STHq3，微信群天野');
  assert.equal(p.url, 'https://lihi2.com/STHq3');
  assert.equal(p.kind, 'short');
});

test('淘寶短網址 e.tb.cn 會被判成非 1688', () => {
  const p = parseVendorCode('https://e.tb.cn/h.7qPMhi8vS6KJWcq?tk=nPc5UhUY3cb');
  assert.equal(p.nonAli, true);
});

test('短網址對照表仍可用', () => {
  const p = parseVendorCode('黑色\nhttps://lihi2.com/mz9Rd', { 'https://lihi2.com/mz9Rd': '627458510924' });
  assert.equal(p.offerId, '627458510924');
});

test('短網址展開只跟隨允許的轉址，逾時會失敗', async () => {
  const fetchImpl = async (url) => {
    if (String(url).includes('lihi2.com/ok')) {
      return new Response(null, { status: 302, headers: { Location: 'https://detail.1688.com/offer/123456789012.html' } });
    }
    if (String(url).includes('evil')) {
      return new Response(null, { status: 302, headers: { Location: 'https://127.0.0.1/secret' } });
    }
    await new Promise((r) => setTimeout(r, 50));
    return new Response('no', { status: 200 });
  };
  const ok = await resolveShortlink('https://lihi2.com/ok', { fetchImpl, timeoutMs: 1000 });
  assert.equal(ok.offerId, '123456789012');
  const blocked = await resolveShortlink('https://lihi2.com/evil', { fetchImpl, timeoutMs: 1000 });
  assert.equal(blocked.ok, false);
  const slow = await resolveShortlink('https://myppt.cc/slow', {
    timeoutMs: 10,
    fetchImpl: (_url, opt) => new Promise((_, reject) => {
      opt.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    }),
  });
  assert.equal(slow.ok, false);
  assert.match(slow.error, /逾時/);
});

test('庫存比對：有條碼先對條碼，空白才退回商品編號', () => {
  const lookup = buildItemLookup({
    BC1: { barcode: 'BC1', code: 'SH0S000100', idx: 1 },
    BC2: { barcode: 'BC2', code: 'SH0S000100', idx: 2 },
    ONLY: { barcode: 'ONLY', code: 'SH0S000200', idx: 1 },
    'SH0S000300#1': { barcode: '', code: 'SH0S000300', idx: 1 },
  });
  assert.equal(matchStockRow({ barcode: 'bc1', code: 'SH0S000999' }, lookup).via, '品項條碼');
  assert.equal(matchStockRow({ barcode: 'bc1', code: 'SH0S000999' }, lookup).entry.code, 'SH0S000100');
  assert.equal(matchStockRow({ barcode: '', code: 'SH0S000200' }, lookup).via, '商品編號');
  assert.equal(matchStockRow({ barcode: '', code: 'SH0S000100' }, lookup).ok, false);
  assert.equal(matchStockRow({ barcode: 'MISSING', code: 'SH0S000200' }, lookup).ok, false);
  assert.equal(matchStockRow({ barcode: '', code: 'ONLY' }, lookup).via, '商品編號當條碼');
});

test('商品編號驗證：擋空白、斜線、內容不一致；標準編號轉大寫', () => {
  assert.equal(canonicalProductCode(' cf0s000200 '), 'CF0S000200');
  assert.equal(canonicalProductCode('shoes1'), 'shoes1');
  assert.ok(validateProductCode('CF0S0004/00'));
  assert.ok(validateProductCode('新 商品'));
  assert.equal(validateProductData('CF0S000100', { code: 'CF0S000100', name: '測試', variants: [{}] }), '');
  assert.ok(validateProductData('CF0S000100', { code: 'CF0S999900', name: '測試', variants: [{}] }));
  assert.ok(validateProductData('CF0S000100', { code: 'CF0S000100' }));
});

test('classifyUrl 認得 myppt / pse / qr.1688', () => {
  assert.equal(classifyUrl('https://myppt.cc/MgsXY3').kind, 'short');
  assert.equal(classifyUrl('https://pse.is/64zn3m').kind, 'short');
  assert.equal(classifyUrl('https://qr.1688.com/s/R6k13uGM').kind, 'short');
  assert.equal(normalizeUrl('https://detial.1688.com/offer/1.html').includes('detail.1688.com'), true);
});
