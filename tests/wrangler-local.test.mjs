/**
 * 本機 wrangler 整合測試。執行前需已啟動：
 *   cd worker-api && npx wrangler dev --local --port 8799
 */
const API = process.env.TEST_API || 'http://127.0.0.1:8799';
const USER = process.env.QUOTE_PASSWORD || 'test-user-pass';
const ADMIN = process.env.QUOTE_ADMIN_PASSWORD || 'test-admin-pass';
const PM = process.env.PW_KAI || 'test-pm-pass';

async function req(path, { method = 'GET', token, body } = {}) {
  const res = await fetch(API + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { 'X-Quote-Token': token } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = {};
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { ok: res.ok, status: res.status, data };
}

function product(code, name, barcode) {
  return {
    data: {
      code, name,
      variants: [{ style: 'F', size: 'F', wholesale: 10, vendorCode: '料號', barcode }],
    },
    updatedBy: 'tester',
  };
}

const results = [];
function check(name, cond, extra) {
  results.push({ name, ok: !!cond, extra });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
}

const health = await req('/api/health');
check('health v8', health.data.version === '2026-12-28-sku-match-v8', health.data.version);

const cacheNoAuth = await req('/api/cache?key=product:list');
check('B3 GET /api/cache 未授權', cacheNoAuth.status === 401, String(cacheNoAuth.status));
const cachePostNoAuth = await req('/api/cache', { method: 'POST', body: { key: 'product:list', value: [] } });
check('B3 POST /api/cache 未授權', cachePostNoAuth.status === 401, String(cachePostNoAuth.status));
const cachePostUser = await req('/api/cache', { method: 'POST', token: USER, body: { key: 'mapping-x', value: { a: 1 } } });
check('B3 一般通行碼不能寫 cache', cachePostUser.status === 403, String(cachePostUser.status));
const cachePostAdmin = await req('/api/cache', { method: 'POST', token: ADMIN, body: { key: 'mapping-x', value: { a: 1 } } });
check('B3 管理員可寫 mapping cache', cachePostAdmin.ok, JSON.stringify(cachePostAdmin.data));
const cacheReserved = await req('/api/cache', { method: 'POST', token: ADMIN, body: { key: 'product:list', value: [] } });
check('B3 即使管理員也不能用 cache 覆寫 product:list', cacheReserved.status === 400, String(cacheReserved.status));
const cacheGoogleAds = await req('/api/cache', { method: 'POST', token: ADMIN, body: { key: 'google-ads:data', value: {} } });
check('B3 即使管理員也不能用 cache 覆寫 google-ads:data', cacheGoogleAds.status === 400, String(cacheGoogleAds.status));

const badCode = await req('/api/products/' + encodeURIComponent('CF0S0004/00'), {
  method: 'PUT', token: USER, body: product('CF0S0004/00', '壞編號', 'X1'),
});
check('B6 斜線編號被拒', badCode.status === 400, badCode.data.error);
const mismatch = await req('/api/products/CF0S000100', {
  method: 'PUT', token: USER, body: { data: { code: 'CF0S999900', name: '不一致', variants: [{ style: 'F', size: 'F' }] } },
});
check('B6 網址與內容編號不一致被拒', mismatch.status === 400, mismatch.data.error);
const noName = await req('/api/products/CF0S000100', {
  method: 'PUT', token: USER, body: { data: { code: 'CF0S000100' } },
});
check('B6 缺品名規格被拒', noName.status === 400, noName.data.error);
const emptySpecs = await req('/api/products/CF0S000100', {
  method: 'PUT', token: USER, body: { data: { code: 'CF0S000100', name: '沒規格', variants: [] } },
});
check('沒有規格也沒有複合列被拒', emptySpecs.status === 400, emptySpecs.data.error);
const comboOnly = await req('/api/products/CF0S000188', {
  method: 'PUT', token: USER,
  body: {
    data: {
      code: 'CF0S000188', name: '只有複合規格', variants: [],
      comboRows: [{ kind: 'combo', style: '組合', size: 'F', combo: { comboId: 'BD0S000001' } }],
    },
    updatedBy: 'tester',
  },
});
check('只有複合規格可以存', comboOnly.ok, JSON.stringify(comboOnly.data));
const comboGot = await req('/api/products/CF0S000188', { token: USER });
check('複合列不會寫進商品 variants', comboGot.ok && Array.isArray(comboGot.data.data.variants) && comboGot.data.data.variants.length === 0 && !comboGot.data.data.comboRows, JSON.stringify(comboGot.data.data && comboGot.data.data.variants));

const codes = await Promise.all(Array.from({ length: 8 }, () =>
  req('/api/codes/next', { method: 'POST', token: USER, body: { warehouse: 'CF', size: '0S' } })));
const issued = codes.map((c) => c.data.codes && c.data.codes[0]).filter(Boolean);
check('B2 併發取號全部成功', codes.every((c) => c.ok), issued.join(','));
check('B2 併發取號不重複', new Set(issued).size === issued.length, issued.join(','));
const rapidCode = issued[0];
const rapidSave = rapidCode
  ? await req('/api/products/' + rapidCode, { method: 'PUT', token: USER, body: product(rapidCode, '取號後立刻存', 'RAPID1') })
  : { ok: false, status: 0, data: {} };
check('取號後立刻存商品不會因 KV 限速失敗', rapidSave.ok, String(rapidSave.status) + ' ' + (rapidSave.data.error || ''));

const stamp = String(Date.now()).slice(-4);
const concurrentCodes = Array.from({ length: 10 }, (_, i) => `CF0S8${stamp}${i}00`);
const saves = await Promise.all(concurrentCodes.map((code, i) =>
  req('/api/products/' + code, { method: 'PUT', token: USER, body: product(code, '併發' + i, 'BCF' + stamp + i) })));
check('B1 併發儲存都 200', saves.every((s) => s.ok), saves.map((s) => s.status).join(','));
const list = await req('/api/products', { token: USER });
const listed = new Set((list.data.list || []).map((x) => x.code));
const missing = concurrentCodes.filter((c) => !listed.has(c));
check('B1 併發後清單沒掉資料', missing.length === 0, missing.join(','));
const items = await req('/api/products/items', { token: USER });
const itemCodes = new Set(Object.values(items.data.items || {}).map((e) => e.code));
const missingItems = concurrentCodes.filter((c) => !itemCodes.has(c));
check('B1 併發後品項索引沒掉資料', missingItems.length === 0, missingItems.join(','));

// 模擬清單漏筆後 rebuild 能從 KV 的 product:<code> 救回
await req('/api/products/CF0S880000', { method: 'PUT', token: USER, body: product('CF0S880000', '重建測試', 'RB1') });
const rebuilt = await req('/api/products/rebuild-list', { method: 'POST', token: USER });
check('rebuild-list 成功', rebuilt.ok, JSON.stringify({ count: rebuilt.data.count, scanned: rebuilt.data.scanned }));
const after = await req('/api/products', { token: USER });
check('rebuild 後仍看得到商品', (after.data.list || []).some((x) => x.code === 'CF0S880000'));

await req('/api/products/SH0S000200', {
  method: 'PUT', token: USER,
  body: { data: { code: 'SH0S000200', name: '單規格', variants: [{ style: 'F', size: 'F', barcode: '', wholesale: 1 }] } },
});
await req('/api/products/SH0S000300', {
  method: 'PUT', token: USER,
  body: { data: { code: 'SH0S000300', name: '有條碼', variants: [{ style: 'F', size: 'F', barcode: 'KEEPME', wholesale: 1 }] } },
});
const sync = await req('/api/products/sync-stock', {
  method: 'POST', token: USER,
  body: { items: [
    { barcode: 'KEEPME', code: 'SH0S000999', stock: 7, salesMode: '可追' },
    { barcode: '', code: 'SH0S000200', stock: 3, salesMode: '售完' },
    { barcode: 'NOSUCH', code: 'SH0S000200', stock: 9, salesMode: '可追' },
  ] },
});
check('sync-stock 成功', sync.ok, JSON.stringify(sync.data));
const pKeep = await req('/api/products/SH0S000300', { token: USER });
const pCode = await req('/api/products/SH0S000200', { token: USER });
check('有條碼時對到正確商品', pKeep.data.data.variants[0].usaleStock === '7', JSON.stringify(pKeep.data.data.variants[0]));
check('條碼空白時退回商品編號', pCode.data.data.variants[0].usaleStock === '3', JSON.stringify(pCode.data.data.variants[0]));
check('條碼有填但對不到時不改用商品編號', pCode.data.data.variants[0].usaleStock === '3');
check('對不到的條碼列入 notFound', (sync.data.notFound || []).includes('NOSUCH'), JSON.stringify(sync.data.notFound));

const delPm = await req('/api/products/SH0S000200', { method: 'DELETE', token: PM });
check('B8 PM 不能刪商品', delPm.status === 403, String(delPm.status));
const delUser = await req('/api/products/SH0S000200', { method: 'DELETE', token: USER });
check('B8 一般通行碼不能刪商品', delUser.status === 403, String(delUser.status));
const delAdmin = await req('/api/products/SH0S000200', { method: 'DELETE', token: ADMIN });
check('B8 管理員可以刪商品', delAdmin.ok, String(delAdmin.status));

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
