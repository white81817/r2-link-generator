import test from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from '../worker-api/node_modules/xlsx/xlsx.mjs';
import { parseVendorCode, extractOfferId, normalizeUrl, resolveShortlink, classifyUrl } from '../worker-api/src/lib/parse-1688.js';
import { match1688Sku, stripPurchaseNotes } from '../worker-api/src/lib/match-1688.js';
import { buildItemLookup, matchStockRow } from '../worker-api/src/lib/product-match.js';
import { canonicalProductCode, validateProductCode, validateProductData } from '../worker-api/src/lib/product-code.js';
import {
  calcEstMarginPct,
  calcLandedCostTwd,
  extractDraftPayload,
  isDevDraftId,
  newDevDraftId,
  normalizeDevDraft,
  validateDevDraftInput,
} from '../worker-api/src/lib/dev-draft.js';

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

test('短網址展開在讀 body 卡住時仍會逾時', { timeout: 2000 }, async () => {
  const started = Date.now();
  const stalled = await resolveShortlink('https://lihi2.com/stall-body', {
    timeoutMs: 40,
    fetchImpl: async (_url, opt) => ({
      status: 200,
      url: 'https://lihi2.com/stall-body',
      headers: { get: () => null },
      text: () => new Promise((_, reject) => {
        const fail = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        if (opt.signal.aborted) fail();
        else opt.signal.addEventListener('abort', fail);
      }),
    }),
  });
  assert.equal(stalled.ok, false);
  assert.match(stalled.error, /逾時/);
  assert.ok(Date.now() - started < 1500);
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
  assert.equal(validateProductData('CF0S000100', {
    code: 'CF0S000100', name: '只有複合', variants: [],
    comboRows: [{ kind: 'combo', style: '組合', size: 'F', combo: { comboId: 'BD0S000001' } }],
  }), '');
  assert.equal(validateProductData('CF0S000100', {
    code: 'CF0S000100', name: '只有複合',
    variants: [{ kind: 'combo', style: '組合', size: 'F' }],
  }), '');
  assert.ok(validateProductData('CF0S000100', { code: 'CF0S000100', name: '空白', variants: [] }));
  assert.ok(validateProductData('CF0S000100', {
    code: 'CF0S000100', name: '空白複合', variants: [], comboRows: [{ kind: 'combo' }],
  }));
});

const mousePadOffer = {
  skus: [
    { skuId: 'W-L', specText: '纯白色&gt;450*400*3.2MM（防护盒装' },
    { skuId: 'W-M', specText: '纯白色&gt;360*300*3.2MM（防护盒装' },
    { skuId: 'B-L', specText: '纯黑色&gt;450*400*3.2MM（防护盒装' },
  ],
};

const gloveOffer = {
  skus: [
    { skuId: 'G-M', specText: '20款DB03 黑色&gt;M' },
    { skuId: 'G-L', specText: '20款DB03 黑色&gt;L' },
    { skuId: 'G-XL', specText: '20款DB03 黑色&gt;XL' },
    { skuId: 'G-XXL', specText: '20款DB03 黑色&gt;XXL' },
  ],
};

const underwearOffer = {
  skus: [
    { skuId: 'BL-L', specText: '蓝色&gt;L' },
    { skuId: 'BL-XL', specText: '蓝色&gt;XL' },
    { skuId: 'BL-XXL', specText: '蓝色&gt;XXL' },
    { skuId: 'JZ-XXL', specText: '牛仔蓝&gt;XXL' },
    { skuId: 'GY-L', specText: '灰色&gt;L' },
    { skuId: 'LG-L', specText: '白灰&gt;L' },
    { skuId: 'DG-L', specText: '深灰&gt;L' },
  ],
};

test('parseVendorCode 會解開角括號規格並還原 &gt;', () => {
  const p = parseVendorCode('<G03J可拆卸款（金属+手拧螺丝）>\nhttps://detail.1688.com/offer/1.html');
  assert.equal(p.specText, 'G03J可拆卸款（金属+手拧螺丝）');
  const q = parseVendorCode('纯白色&gt;450*400*3.2MM（防护盒装\nhttps://detail.1688.com/offer/2.html');
  assert.equal(q.specText, '纯白色>450*400*3.2MM（防护盒装');
});

test('採購備註會被拿掉，真正規格文字會留下', () => {
  assert.equal(stripPurchaseNotes('無MOQ，纯白色 450*400*3.2MM（防护盒装）'), '纯白色 450*400*3.2MM（防护盒装');
  assert.equal(stripPurchaseNotes('有MOQ，混搭100個73元 黑色'), '黑色');
  assert.equal(stripPurchaseNotes('提醒廠商 要標註尺寸(200*200cm大四角防潮垫 注意這個運費貴 一次100可稍微省運'), '200*200cm大四角防潮垫');
  assert.equal(stripPurchaseNotes('無MOQ，'), '');
});

test('多軸規格可用空白對上 &gt; 串接，且兩軸都要相符', () => {
  const hit = match1688Sku('纯白色 450*400*3.2MM（防护盒装', mousePadOffer);
  assert.equal(hit.skuId, 'W-L');
  const trad = match1688Sku('純白色 450*400*3.2MM（防護盒裝', mousePadOffer);
  assert.equal(trad.skuId, 'W-L');
});

test('只寫第一軸時，多軸商品不可猜第二軸', () => {
  const hit = match1688Sku('纯白色', mousePadOffer);
  assert.ok(hit && hit.ambiguous);
  assert.equal(hit.ambiguous.length, 2);
  assert.deepEqual(hit.ambiguous.map((s) => s.skuId).sort(), ['W-L', 'W-M']);
});

test('錯誤尺寸或顏色不可誤對到其他 SKU', () => {
  assert.equal(match1688Sku('纯白色 250*250*3.2MM（防护盒装', mousePadOffer), null);
  const wrongColor = match1688Sku('纯红色 450*400*3.2MM（防护盒装', mousePadOffer);
  assert.ok(!wrongColor || wrongColor.ambiguous || wrongColor.skuId !== 'W-L');
  assert.ok(!wrongColor || wrongColor.ambiguous || !['W-L', 'B-L'].includes(wrongColor.skuId));
  const wrongSize = match1688Sku('20款DB03 黑色', gloveOffer, { name: '手套-XL' });
  assert.equal(wrongSize.skuId, 'G-XL');
  const noHint = match1688Sku('20款DB03 黑色', gloveOffer);
  assert.ok(noHint && noHint.ambiguous);
  assert.equal(match1688Sku('20款DB03 黑色', gloveOffer, { name: '手套-XXL' }).skuId, 'G-XXL');
  assert.notEqual(match1688Sku('20款DB03 黑色', gloveOffer, { name: '手套-L' }).skuId, 'G-XL');
});

test('料號沒寫規格時，可用品名顏色與尺寸輔助，對不到就不要猜', () => {
  const hit = match1688Sku('', underwearOffer, { name: '莫代爾內褲-藍色-2XL' });
  assert.equal(hit.skuId, 'BL-XXL');
  const gray = match1688Sku('', underwearOffer, { name: '冰絲內褲-淺灰-L' });
  assert.ok(gray && gray.ambiguous);
  assert.ok(gray.ambiguous.length >= 2);
  assert.equal(match1688Sku('', underwearOffer, { name: '莫代爾內褲-藍色-S' }), null);
});

test('24吋不可對到只有 20寸 的行李箱 SKU', () => {
  const luggage = {
    skus: [
      { skuId: 'GY20', specText: '深灰色&gt;20寸' },
      { skuId: 'WH20', specText: '白色&gt;20寸' },
    ],
  };
  assert.equal(match1688Sku('微信訂製MOQ單規格100', luggage, { style: '隕石灰', size: '24吋' }), null);
  assert.equal(match1688Sku('微信訂製MOQ單規格100', luggage, { style: '雲朵白', size: '20吋' }).skuId, 'WH20');
});

test('單一規格若與品名顏色尺寸矛盾，不可自動採用', () => {
  const tent = { skus: [{ skuId: 'T1', specText: '云雾白-2*2m&gt;3到4人' }] };
  assert.equal(match1688Sku('免運，有MOQ，印製LOGO', tent, { name: '速開帳篷-墨硯黑-240*240' }), null);
  const bottle = { skus: [{ skuId: 'B1', specText: '蓝色&gt;450ML' }] };
  assert.equal(match1688Sku('', bottle, { style: '藍', name: '軟水壺450ml' }).skuId, 'B1');
});

test('草稿驗證：品名必填、狀態只能是既定值', () => {
  assert.equal(validateDevDraftInput({ name: '摺疊桌' }), '');
  assert.ok(validateDevDraftInput({}));
  assert.ok(validateDevDraftInput({ name: '   ' }));
  assert.ok(validateDevDraftInput({ name: '摺疊桌', status: '亂寫' }));
  assert.equal(validateDevDraftInput({ name: '摺疊桌', status: '打樣中' }), '');
});

test('草稿正規化會重算落地成本與毛利率，並清掉未知規格欄', () => {
  const d = normalizeDevDraft({
    name: ' 露營燈 ',
    unitCostRmb: 20,
    shippingPerUnitTwd: 15,
    targetPriceTwd: 499,
    specs: [{ name: '黑', costRmb: 20, moq: 2, skuNote: '含袋', extra: 'drop-me' }, { name: '' }],
    status: '評估中',
  });
  assert.equal(d.name, '露營燈');
  assert.equal(d.landedCostTwd, calcLandedCostTwd(20, 15));
  assert.equal(d.estMarginPct, calcEstMarginPct(499, d.landedCostTwd));
  assert.equal(d.specs.length, 1);
  assert.equal(d.specs[0].name, '黑');
  assert.equal(d.specs[0].extra, undefined);
});

test('草稿 ID 格式與 payload 解析', () => {
  const id = newDevDraftId();
  assert.equal(isDevDraftId(id), true);
  assert.equal(isDevDraftId('product:SH0S000100'), false);
  assert.equal(isDevDraftId('draft_'), false);
  const wrapped = extractDraftPayload({ data: { name: 'A' }, createdBy: 'Adam' });
  assert.equal(wrapped.data.name, 'A');
  assert.equal(wrapped.actor, 'Adam');
  const flat = extractDraftPayload({ name: 'B', createdBy: '開發產品工具' });
  assert.equal(flat.data.name, 'B');
  assert.equal(flat.actor, '開發產品工具');
});

test('classifyUrl 認得 myppt / pse / qr.1688', () => {
  assert.equal(classifyUrl('https://myppt.cc/MgsXY3').kind, 'short');
  assert.equal(classifyUrl('https://pse.is/64zn3m').kind, 'short');
  assert.equal(classifyUrl('https://qr.1688.com/s/R6k13uGM').kind, 'short');
  assert.equal(normalizeUrl('https://detial.1688.com/offer/1.html').includes('detail.1688.com'), true);
});
