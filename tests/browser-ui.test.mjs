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
await page.evaluate(() => switchTab('product'));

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
