import { chromium } from 'playwright';

const results = [];
function check(name, cond, extra) {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
}

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage();
page.on('dialog', async (d) => { await d.accept(); });

await page.goto('http://127.0.0.1:8080/index.html', { waitUntil: 'domcontentloaded' });
await page.evaluate(() => switchTab('product'));

const parsed = await page.evaluate(() => parseVendorCode('規格\nhttps://detial.1688.com/offer/933370072634.html'));
check('前端 detial 拼字會解出 offer', parsed.offerId === '933370072634', parsed.url);

const glued = await page.evaluate(() => parseVendorCode('https://lihi2.com/STHq3，微信群天野'));
check('前端短網址不會把後面中文吃進去', glued.url === 'https://lihi2.com/STHq3', glued.url);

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
