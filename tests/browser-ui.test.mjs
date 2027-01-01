import { chromium } from 'playwright';

const results = [];
function check(name, cond, extra) {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
}

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage();
page.on('dialog', async (d) => { await d.accept(); });

await page.goto('http://127.0.0.1:8080/about.html', { waitUntil: 'domcontentloaded' });
const aboutZh = await page.locator('body').innerText();
check('系統介紹頁免登入可看中文', /台灣迪品有限公司/.test(aboutZh) && /內部/.test(aboutZh) && /adam@deepingtw\.com/.test(aboutZh) && /張維成/.test(aboutZh) && !/待填/.test(aboutZh), aboutZh.slice(0, 80));
await page.goto('http://127.0.0.1:8080/about.html?lang=en', { waitUntil: 'domcontentloaded' });
const aboutEn = await page.locator('body').innerText();
check('系統介紹頁有英文', /internal company use only/.test(aboutEn) && /adam@deepingtw\.com/.test(aboutEn) && /Adam Chang/.test(aboutEn) && !/TBD/.test(aboutEn));
await page.goto('http://127.0.0.1:8080/privacy.html', { waitUntil: 'domcontentloaded' });
const privacyZh = await page.locator('body').innerText();
check('隱私政策頁免登入可看', /隱私政策/.test(privacyZh) && /不蒐集、不儲存/.test(privacyZh) && /adam@deepingtw\.com/.test(privacyZh) && /張維成/.test(privacyZh) && !/待填/.test(privacyZh));
await page.goto('http://127.0.0.1:8080/privacy.html?lang=en', { waitUntil: 'domcontentloaded' });
const privacyEn = await page.locator('body').innerText();
check('隱私政策頁有英文', /Privacy Policy/.test(privacyEn) && /do not collect or store/.test(privacyEn) && /adam@deepingtw\.com/.test(privacyEn) && /Adam Chang/.test(privacyEn) && !/TBD/.test(privacyEn));

await page.goto('http://127.0.0.1:8080/index.html', { waitUntil: 'domcontentloaded' });
const footer = await page.locator('.site-footer').innerText();
check('首頁有系統介紹與隱私政策連結', /系統介紹/.test(footer) && /隱私政策/.test(footer), footer);
await page.evaluate(() => switchTab('porders'));
const porderVisible = await page.locator('#tab-porders').isVisible();
const porderTitle = await page.locator('#tab-porders h1').innerText();
check('訂單分頁可開啟', porderVisible && /訂單/.test(porderTitle), porderTitle);
await page.goto('http://127.0.0.1:8080/index.html?tab=alloc', { waitUntil: 'domcontentloaded' });
const redirected = await page.locator('#tab-porders').isVisible();
const allocGone = await page.locator('#tab-alloc').count();
check('舊的配貨分頁會轉到訂單頁', redirected && allocGone === 0, String(allocGone));

await page.goto('http://127.0.0.1:8080/index.html', { waitUntil: 'domcontentloaded' });
const areaLabels = await page.locator('.area-btn').allInnerTexts();
check('首頁看得到七大區', ['商品', '訂單與出貨', '庫存', '採購進貨', '開發與上架', '績效', '小工具'].every((name) => areaLabels.includes(name)), areaLabels.join(','));

const oldTabs = ['link', 'label', 'product', 'combo', 'stock', 'order', 'quote', 'perf', 'po1688', 'dev-drafts', 'porders'];
for (const tab of oldTabs) {
  await page.goto('http://127.0.0.1:8080/index.html?tab=' + tab, { waitUntil: 'domcontentloaded' });
  const visible = await page.locator('#tab-' + tab).isVisible();
  const urlTab = await page.evaluate(() => new URLSearchParams(location.search).get('tab'));
  check('舊網址 ?tab=' + tab + ' 仍可開啟', visible && urlTab === tab, urlTab);
}

await page.goto('http://127.0.0.1:8080/index.html?tab=porders', { waitUntil: 'domcontentloaded' });
const ordersAreaActive = await page.locator('.area-btn[data-area="orders"]').evaluate((el) => el.classList.contains('active'));
check('舊訂單網址會落在訂單與出貨', ordersAreaActive);

await page.evaluate(() => switchTab('listing'));
const listingShowsProduct = await page.locator('#tab-product').isVisible();
const exportBar = await page.locator('#productExportBar').count();
check('上架匯出仍使用產品建立頁', listingShowsProduct && exportBar === 1);

await page.evaluate(() => applyReviewerMode(true));
const reviewerAreas = await page.locator('.area-btn').evaluateAll((els) => els.filter((el) => el.style.display !== 'none').map((el) => el.dataset.area));
check('審核只看得到商品、訂單、庫存大區', reviewerAreas.join(',') === 'products,orders,stock', reviewerAreas.join(','));
await page.evaluate(() => switchTab('combo'));
const reviewerCombo = await page.locator('#tab-combo').isVisible();
const reviewerOrders = await page.locator('#tab-porders').isVisible();
check('審核不能開複合商品，會回到訂單', !reviewerCombo && reviewerOrders);
await page.evaluate(() => applyReviewerMode(false));

await page.setViewportSize({ width: 390, height: 844 });
await page.goto('http://127.0.0.1:8080/index.html?tab=product', { waitUntil: 'domcontentloaded' });
const menuVisible = await page.locator('#erpMenuBtn').isVisible();
await page.click('#erpMenuBtn');
const drawerOpen = await page.locator('#erpDrawer.open').count();
await page.locator('#erpDrawer button', { hasText: '訂單' }).first().click();
const mobileOrders = await page.locator('#tab-porders').isVisible();
check('手機可用選單切到訂單', menuVisible && drawerOpen === 1 && mobileOrders);
await page.setViewportSize({ width: 1280, height: 800 });

await page.evaluate(() => switchTab('product'));

await page.route('https://didibox-api.adam-061.workers.dev/**', async (route) => {
  const url = route.request().url();
  if (url.includes('/api/platform-orders/detail')) {
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        order: { id: 1, platform: 'shopee', platformOrderNo: 'SP1', shopName: 'S', status: '待出貨', orderTime: '2027-01-01' },
        items: [{ name: '摺疊桌', barcode: 'BC1', productCode: 'SH0S1', qty: 1, matchStatus: 'matched', matchedCode: 'SH0S01001', matchVia: '品項條碼' }],
      }),
    });
  }
  if (url.includes('/api/orders/process-log')) {
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ list: [] }) });
  }
  if (url.includes('/api/products/SH0S01001')) {
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ data: { code: 'SH0S01001', name: '摺疊桌', variants: [{ style: '黑', size: 'F', barcode: 'BC1' }] }, updatedAt: '2027-01-01T00:00:00.000Z' }),
    });
  }
  return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ list: [], items: {}, counts: {}, total: 0, role: 'user' }) });
});
await page.evaluate(async () => {
  shareToken = 'test-user-pass';
  switchTab('porders');
  await showPlatformOrder('shopee', 'SP1');
});
const productLink = page.locator('#porderDetail button', { hasText: 'SH0S01001' });
check('訂單明細已對到的品項可點商品編號', await productLink.count() === 1);
await productLink.click();
await page.waitForFunction(() => typeof pVal === 'function' && pVal('p_code') === 'SH0S01001');
const openedCode = await page.evaluate(() => pVal('p_code'));
const productTabOpen = await page.locator('#tab-product').isVisible();
check('點訂單品項會打開對應商品', productTabOpen && openedCode === 'SH0S01001', openedCode);
await page.unroute('https://didibox-api.adam-061.workers.dev/**');
await page.screenshot({ path: '/opt/cursor/artifacts/erp-nav/17-order-item-product-link.png' });

const parsed = await page.evaluate(() => parseVendorCode('規格\nhttps://detial.1688.com/offer/933370072634.html'));
check('前端 detial 拼字會解出 offer', parsed.offerId === '933370072634', parsed.url);

const glued = await page.evaluate(() => parseVendorCode('https://lihi2.com/STHq3，微信群天野'));
check('前端短網址不會把後面中文吃進去', glued.url === 'https://lihi2.com/STHq3', glued.url);

const unwrapped = await page.evaluate(() => parseVendorCode('<G03J可拆卸款>\nhttps://detail.1688.com/offer/1.html'));
check('前端會解開角括號規格', unwrapped.specText === 'G03J可拆卸款', unwrapped.specText);
const multi = await page.evaluate(() => {
  const offer = { skus: [
    { skuId: 'W-L', specText: '纯白色&gt;450*400*3.2MM（防护盒装' },
    { skuId: 'W-M', specText: '纯白色&gt;360*300*3.2MM（防护盒装' },
    { skuId: 'B-L', specText: '纯黑色&gt;450*400*3.2MM（防护盒装' },
  ]};
  return {
    hit: match1688Sku('纯白色 450*400*3.2MM（防护盒装', offer),
    firstOnly: match1688Sku('纯白色', offer),
    wrongSize: match1688Sku('纯白色 250*250*3.2MM（防护盒装', offer),
  };
});
check('前端多軸空白規格可對上正確尺寸', multi.hit && multi.hit.skuId === 'W-L', JSON.stringify(multi.hit));
check('前端只寫第一軸時標成多筆待確認', multi.firstOnly && multi.firstOnly.ambiguous && multi.firstOnly.ambiguous.length === 2, JSON.stringify(multi.firstOnly));
check('前端錯誤尺寸不會誤對', !multi.wrongSize, JSON.stringify(multi.wrongSize));

await page.evaluate(() => {
  applyProductData({
    code: 'SH0S00032-1',
    name: '引號測試',
    variants: [{ style: 'F', size: 'F', vendorCode: '尺寸"加大<br>https://detail.1688.com/offer/1.html', barcode: 'Q1' }],
  });
});
const vendorVal = await page.locator('.v-vendor-code').inputValue();
check('B7 料號含雙引號重新載入不會被截斷', vendorVal.includes('https://detail.1688.com/offer/1.html'), vendorVal);

await page.evaluate(() => {
  loadedBaseUpdatedAt = '2026-01-01T00:00:00.000Z';
  doClearProductForm();
});
const ts = await page.evaluate(() => loadedBaseUpdatedAt);
check('B5 新增／清空表單會重設版本時間', ts === null, String(ts));

await page.evaluate(() => {
  setVal('p_code', 'CF0S000100');
  setVal('p_name', '草稿商品');
  saveDraft();
});
await page.reload({ waitUntil: 'domcontentloaded' });
await page.evaluate(() => switchTab('product'));
const restored = await page.evaluate(() => ({ code: pVal('p_code'), name: pVal('p_name'), status: document.getElementById('saveStatus').textContent }));
check('B4 重新整理後會還原草稿', restored.code === 'CF0S000100' && restored.name === '草稿商品', JSON.stringify(restored));

await page.evaluate(() => {
  shareToken = 'test-user-pass';
  setVal('p_code', 'CF0S000100');
  setVal('p_name', '連結警告');
  const tr = document.querySelector('#variantRows tr');
  tr.querySelector('.v-style').value = 'F';
  tr.querySelector('.v-size').value = 'F';
  tr.querySelector('.v-wholesale').value = '10';
  tr.querySelector('.v-vendor-code').value = 'https://detial.1688.com/offer/123.html';
});
let sawWarn = false;
page.removeAllListeners('dialog');
page.on('dialog', async (d) => {
  if (/廠商料號的連結/.test(d.message())) sawWarn = true;
  await d.dismiss();
});
await page.evaluate(() => manualSave());
check('B10 儲存前會警告可疑 1688 連結', sawWarn);

await browser.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
