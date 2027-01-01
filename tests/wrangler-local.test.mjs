/**
 * 本機 wrangler 整合測試。執行前需已啟動：
 *   cd worker-api && npx wrangler dev --local --port 8799
 */
const API = process.env.TEST_API || 'http://127.0.0.1:8799';
const USER = process.env.QUOTE_PASSWORD || 'test-user-pass';
const ADMIN = process.env.QUOTE_ADMIN_PASSWORD || 'test-admin-pass';
const PM = process.env.PW_KAI || 'test-pm-pass';
const REVIEWER = process.env.REVIEWER_PASSWORD || 'test-reviewer-pass';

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
check('health drafts version', health.data.version === '2027-01-02-orders-alloc-v2', health.data.version);
check('health 含 dev-drafts', Array.isArray(health.data.features) && health.data.features.includes('dev-drafts'), JSON.stringify(health.data.features));
check('health 含 platform-orders', Array.isArray(health.data.features) && health.data.features.includes('platform-orders'), JSON.stringify(health.data.features));
check('health 含 allocation', Array.isArray(health.data.features) && health.data.features.includes('allocation'), JSON.stringify(health.data.features));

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

const draftNoAuth = await req('/api/dev-drafts');
check('草稿未授權 401', draftNoAuth.status === 401, String(draftNoAuth.status));
const draftBad = await req('/api/dev-drafts', { method: 'POST', token: ADMIN, body: { data: { name: '' } } });
check('草稿缺品名 400', draftBad.status === 400, draftBad.data.error);
const created = await req('/api/dev-drafts', {
  method: 'POST', token: ADMIN,
  body: {
    createdBy: 'tester',
    data: {
      name: '測試摺疊桌', brand: 'Didibox', category: '家具', status: '評估中',
      supplierName: '義烏廠', sourceUrl: 'https://detail.1688.com/offer/1.html',
      moq: 2, unitCostRmb: 20, shippingPerUnitTwd: 10, targetPriceTwd: 599,
      specs: [{ name: '原木色', costRmb: 20, moq: 2, skuNote: '含袋' }],
      notes: '<img src=x onerror=alert(1)>',
    },
  },
});
check('建立草稿成功', created.ok && /^draft_/.test(created.data.id || ''), JSON.stringify(created.data));
const draftId = created.data.id;
check('草稿落地成本有重算', created.data.draft && created.data.draft.landedCostTwd === 20 * 4.55 + 10, String(created.data.draft && created.data.draft.landedCostTwd));

const draftListed = await req('/api/dev-drafts', { token: USER });
check('一般通行碼可列草稿', draftListed.ok && (draftListed.data.list || []).some((d) => d.id === draftId), String((draftListed.data.list || []).length));
const draftListedPm = await req('/api/dev-drafts', { token: PM });
check('PM 通行碼可列草稿', draftListedPm.ok, String(draftListedPm.status));
const draftFiltered = await req('/api/dev-drafts?status=' + encodeURIComponent('評估中'), { token: ADMIN });
check('狀態篩選只回評估中', draftFiltered.ok && (draftFiltered.data.list || []).every((d) => d.status === '評估中') && (draftFiltered.data.list || []).some((d) => d.id === draftId));
const draftFilteredEmpty = await req('/api/dev-drafts?status=' + encodeURIComponent('淘汰'), { token: ADMIN });
check('狀態篩選淘汰不含新草稿', draftFilteredEmpty.ok && !(draftFilteredEmpty.data.list || []).some((d) => d.id === draftId));

const draftGot = await req('/api/dev-drafts/' + draftId, { token: ADMIN });
check('讀取單筆草稿', draftGot.ok && draftGot.data.draft && draftGot.data.draft.name === '測試摺疊桌', JSON.stringify(draftGot.data.draft && draftGot.data.draft.name));

const codesBefore = await req('/api/codes', { token: USER });
const productsBefore = await req('/api/products', { token: USER });
const updated = await req('/api/dev-drafts/' + draftId, {
  method: 'PUT', token: PM,
  body: { updatedBy: 'Kai', data: { status: '打樣中', notes: '已請廠商打樣' } },
});
check('更新草稿成功', updated.ok && updated.data.draft && updated.data.draft.status === '打樣中' && updated.data.draft.name === '測試摺疊桌', JSON.stringify(updated.data.draft && { status: updated.data.draft.status, name: updated.data.draft.name }));
const codesAfter = await req('/api/codes', { token: USER });
const productsAfter = await req('/api/products', { token: USER });
check('草稿寫入不改商品編號流水', JSON.stringify(codesBefore.data.seq || {}) === JSON.stringify(codesAfter.data.seq || {}));
check('草稿寫入不改正式商品清單筆數', (productsBefore.data.list || []).length === (productsAfter.data.list || []).length);

const draftMissing = await req('/api/dev-drafts/draft_missing_xxx', { token: ADMIN });
check('讀取不存在草稿 404', draftMissing.status === 404, String(draftMissing.status));
const draftDeleted = await req('/api/dev-drafts/' + draftId, { method: 'DELETE', token: ADMIN });
check('刪除草稿成功', draftDeleted.ok, String(draftDeleted.status));
const draftGone = await req('/api/dev-drafts/' + draftId, { token: ADMIN });
check('刪除後讀不到草稿', draftGone.status === 404, String(draftGone.status));

await req('/api/products/SH0S000400', {
  method: 'PUT', token: USER,
  body: { data: { code: 'SH0S000400', name: '條碼商品', variants: [{ style: 'F', size: 'F', barcode: 'POBC1', wholesale: 1 }] } },
});
await req('/api/products/SH0S000500', {
  method: 'PUT', token: USER,
  body: { data: { code: 'SH0S000500', name: '無條碼商品', variants: [{ style: 'F', size: 'F', barcode: '', wholesale: 1 }] } },
});

const importNoAuth = await req('/api/platform-orders/import', { method: 'POST', body: { orders: [] } });
check('平台訂單匯入未授權 401', importNoAuth.status === 401, String(importNoAuth.status));
const importUser = await req('/api/platform-orders/import', {
  method: 'POST', token: USER,
  body: { platform: 'shopee', orders: [{ platformOrderNo: 'NOPE', items: [] }] },
});
check('一般通行碼不能匯入平台訂單', importUser.status === 401, String(importUser.status));
const importReviewer = await req('/api/platform-orders/import', {
  method: 'POST', token: REVIEWER,
  body: { platform: 'shopee', orders: [{ platformOrderNo: 'NOPE', items: [] }] },
});
check('審核帳號不能匯入平台訂單', importReviewer.status === 401, String(importReviewer.status));

const imported = await req('/api/platform-orders/import', {
  method: 'POST', token: ADMIN,
  body: {
    platform: 'shopee',
    source: 'usale',
    importedBy: 'tester',
    orders: [{
      shopId: 'shop-1',
      shopName: 'SHANER',
      platformOrderNo: 'SPTEST001',
      status: '已出貨',
      orderTime: '2027-01-01T10:00:00+08:00',
      amount: 199,
      buyerName: '不該寫入',
      phone: '0911111111',
      items: [
        { barcode: 'POBC1', productCode: 'WRONG', name: '條碼品', qty: 1, price: 99 },
        { barcode: 'MISSING', productCode: 'SH0S000500', name: '條碼對不到', qty: 1, price: 50 },
        { barcode: '', productCode: 'SH0S000500', name: '貨號品', qty: 2, price: 25 },
      ],
    }],
  },
});
check('管理員可匯入平台訂單', imported.ok && imported.data.upserted === 1, JSON.stringify(imported.data));
check('匯入後未對應品項有列出', (imported.data.unmatched || []).some((x) => x.barcode === 'MISSING'), JSON.stringify(imported.data.unmatched));

const listedOrders = await req('/api/platform-orders?platform=shopee&shop=SHANER&status=' + encodeURIComponent('已出貨'), { token: USER });
check('可依平台／店／狀態查訂單', listedOrders.ok && (listedOrders.data.list || []).some((o) => o.platformOrderNo === 'SPTEST001'), JSON.stringify(listedOrders.data.list));
const listedReviewer = await req('/api/platform-orders?platform=shopee', { token: REVIEWER });
check('審核帳號可查平台訂單', listedReviewer.ok && (listedReviewer.data.list || []).some((o) => o.platformOrderNo === 'SPTEST001'), String(listedReviewer.status));

const detail = await req('/api/platform-orders/detail?platform=shopee&orderNo=SPTEST001', { token: REVIEWER });
const orderItems = (detail.data && detail.data.items) || [];
check('明細含對應結果', detail.ok && orderItems.length === 3, JSON.stringify(orderItems.map((i) => i.matchStatus)));
check('有條碼對到正確商品', orderItems[0] && orderItems[0].matchStatus === 'matched' && orderItems[0].matchedCode === 'SH0S000400', JSON.stringify(orderItems[0]));
check('條碼對不到不改用貨號', orderItems[1] && orderItems[1].matchStatus === 'unmatched', JSON.stringify(orderItems[1]));
check('沒有條碼才用貨號', orderItems[2] && orderItems[2].matchStatus === 'matched' && orderItems[2].matchedCode === 'SH0S000500', JSON.stringify(orderItems[2]));

const unmatched = await req('/api/platform-orders/unmatched?platform=shopee', { token: REVIEWER });
check('未對應清單含對不到的條碼', unmatched.ok && (unmatched.data.list || []).some((x) => x.barcode === 'MISSING'), JSON.stringify(unmatched.data.list));

const reviewerProducts = await req('/api/products', { token: REVIEWER });
check('審核帳號可讀商品清單', reviewerProducts.ok && reviewerProducts.data.role === 'reviewer', JSON.stringify({ status: reviewerProducts.status, role: reviewerProducts.data.role }));
const reviewerItems = await req('/api/products/items', { token: REVIEWER });
check('審核帳號可讀庫存品項', reviewerItems.ok, String(reviewerItems.status));
const reviewerWrite = await req('/api/products/SH0S000400', {
  method: 'PUT', token: REVIEWER,
  body: { data: { code: 'SH0S000400', name: '不該寫入', variants: [{ style: 'F', size: 'F' }] } },
});
check('審核帳號不能寫商品', reviewerWrite.status === 401, String(reviewerWrite.status));
const reviewerPerf = await req('/api/performance', { token: REVIEWER });
check('審核帳號不能看績效', reviewerPerf.status === 401, String(reviewerPerf.status));
const reviewerQuotes = await req('/api/quotes', { token: REVIEWER });
check('審核帳號不能看報價', reviewerQuotes.status === 401, String(reviewerQuotes.status));
const reviewerDrafts = await req('/api/dev-drafts', { token: REVIEWER });
check('審核帳號不能看選品草稿', reviewerDrafts.status === 401, String(reviewerDrafts.status));

const coupangStatus = await req('/api/coupang/status', { token: ADMIN });
check('未設金鑰時酷澎狀態為停用', coupangStatus.ok && coupangStatus.data.enabled === false, JSON.stringify(coupangStatus.data));
const coupangOrders = await req('/api/coupang/orders?createdAtFrom=2027-01-01%2B08:00&createdAtTo=2027-01-02%2B08:00&status=INSTRUCT', { token: ADMIN });
check('未設金鑰時酷澎訂單查詢停用', coupangOrders.status === 503, String(coupangOrders.status));
const coupangReviewer = await req('/api/coupang/orders?createdAtFrom=2027-01-01%2B08:00&createdAtTo=2027-01-02%2B08:00', { token: REVIEWER });
check('審核帳號不能查酷澎 API', coupangReviewer.status === 401, String(coupangReviewer.status));
const coupangSync = await req('/api/coupang/sync', { method: 'POST', token: ADMIN, body: {} });
check('未設金鑰時酷澎同步停用', coupangSync.status === 503 && coupangSync.data.enabled === false, JSON.stringify(coupangSync.data));
const coupangSyncReviewer = await req('/api/coupang/sync', { method: 'POST', token: REVIEWER, body: {} });
check('審核帳號不能同步酷澎', coupangSyncReviewer.status === 401, String(coupangSyncReviewer.status));
const momoStatus = await req('/api/momo/status', { token: ADMIN });
check('momo 狀態維持停用', momoStatus.ok && momoStatus.data.enabled === false && momoStatus.data.specReady === false, JSON.stringify(momoStatus.data));
const moplusStatus = await req('/api/moplus/status', { token: ADMIN });
check('未設 token 時 mo+ 狀態維持停用', moplusStatus.ok && moplusStatus.data.enabled === false && moplusStatus.data.specReady === true, JSON.stringify(moplusStatus.data));
const momoReviewer = await req('/api/momo/status', { token: REVIEWER });
check('審核帳號不能看 momo 狀態', momoReviewer.status === 401, String(momoReviewer.status));
const moplusSync = await req('/api/moplus/sync', { method: 'POST', token: ADMIN, body: {} });
check('未設店家時 mo+ 同步停用', moplusSync.status === 503 && moplusSync.data.enabled === false, JSON.stringify(moplusSync.data));
const moplusSyncReviewer = await req('/api/moplus/sync', { method: 'POST', token: REVIEWER, body: {} });
check('審核帳號不能同步 mo+', moplusSyncReviewer.status === 401, String(moplusSyncReviewer.status));
const moplusHook = await req('/api/moplus/notifications/1', { method: 'POST', body: { order: 'x' } });
check('未設 token 時 mo+ 通知停用', moplusHook.status === 503, String(moplusHook.status));

const upsertAgain = await req('/api/platform-orders/import', {
  method: 'POST', token: ADMIN,
  body: {
    platform: 'shopee',
    orders: [{
      shopName: 'SHANER',
      platformOrderNo: 'SPTEST001',
      status: '取消中',
      orderTime: '2027-01-01T10:00:00+08:00',
      items: [{ barcode: 'POBC1', productCode: 'SH0S000400', name: '條碼品', qty: 1 }],
    }],
  },
});
check('同一平台訂單號會更新', upsertAgain.ok && upsertAgain.data.upserted === 1, JSON.stringify(upsertAgain.data));
const afterUpdate = await req('/api/platform-orders/detail?platform=shopee&orderNo=SPTEST001', { token: ADMIN });
check('更新後狀態已改', afterUpdate.data.order && afterUpdate.data.order.status === '取消中', JSON.stringify(afterUpdate.data.order));
check('更新後明細被取代', (afterUpdate.data.items || []).length === 1, String((afterUpdate.data.items || []).length));

const allocNoAuth = await req('/api/allocation/latest');
check('配貨結果未授權 401', allocNoAuth.status === 401, String(allocNoAuth.status));
const allocReviewerRead = await req('/api/allocation/latest?page=1&pageSize=50', { token: REVIEWER });
check('審核帳號可讀配貨結果', allocReviewerRead.ok, String(allocReviewerRead.status));
check('配貨結果有分頁', allocReviewerRead.data.page === 1 && allocReviewerRead.data.pageSize === 50 && Array.isArray(allocReviewerRead.data.orders), JSON.stringify({ page: allocReviewerRead.data.page, pageSize: allocReviewerRead.data.pageSize, n: (allocReviewerRead.data.orders || []).length }));
const allocReviewerRun = await req('/api/allocation/run', { method: 'POST', token: REVIEWER, body: {} });
check('審核帳號不能重跑配貨', allocReviewerRun.status === 401, String(allocReviewerRun.status));
const allocUserRun = await req('/api/allocation/run', { method: 'POST', token: USER, body: {} });
check('一般通行碼不能重跑配貨', allocUserRun.status === 401, String(allocUserRun.status));
const allocUserSettings = await req('/api/allocation/settings', {
  method: 'PUT', token: USER, body: { globalSafetyStock: 1 },
});
check('一般通行碼不能改配貨設定', allocUserSettings.status === 401, String(allocUserSettings.status));

await req('/api/products/sync-stock', {
  method: 'POST', token: USER,
  body: { items: [{ barcode: 'POBC1', stock: 1 }], updatedBy: 'tester' },
});
await req('/api/platform-orders/import', {
  method: 'POST', token: ADMIN,
  body: {
    platform: 'shopee',
    orders: [
      {
        shopName: 'SHANER', platformOrderNo: 'ALLOC-OLD', status: '待出貨',
        orderTime: '2027-01-01T09:00:00+08:00',
        items: [{ barcode: 'POBC1', productCode: 'SH0S000400', name: '條碼品', qty: 1 }],
      },
      {
        shopName: 'SHANER', platformOrderNo: 'ALLOC-NEW', status: '新訂單',
        orderTime: '2027-01-01T11:00:00+08:00',
        items: [{ barcode: 'POBC1', productCode: 'SH0S000400', name: '條碼品', qty: 1 }],
      },
      {
        shopName: 'SHANER', platformOrderNo: 'ALLOC-CANCEL', status: '取消中',
        orderTime: '2027-01-01T08:00:00+08:00',
        items: [{ barcode: 'POBC1', productCode: 'SH0S000400', name: '條碼品', qty: 1 }],
      },
    ],
  },
});
const allocRun = await req('/api/allocation/run', { method: 'POST', token: ADMIN, body: { actor: 'tester' } });
check('老闆可重跑配貨', allocRun.ok && allocRun.data.runId, JSON.stringify({ status: allocRun.status, runId: allocRun.data.runId, summary: allocRun.data.summary }));
const listedAlloc = await req('/api/platform-orders?q=ALLOC&sort=asc&pageSize=50', { token: REVIEWER });
const allocOrders = (listedAlloc.data && listedAlloc.data.list) || [];
check('較早的待出貨單可出貨', allocOrders.some((o) => o.platformOrderNo === 'ALLOC-OLD' && o.processStatus === '可出貨'), JSON.stringify(allocOrders.map((o) => [o.platformOrderNo, o.processStatus])));
check('庫存不足的後單標缺貨', allocOrders.some((o) => o.platformOrderNo === 'ALLOC-NEW' && o.processStatus === '缺貨'), JSON.stringify(allocOrders.map((o) => [o.platformOrderNo, o.processStatus, o.shortages])));
check('取消中訂單變成已取消', allocOrders.some((o) => o.platformOrderNo === 'ALLOC-CANCEL' && o.processStatus === '已取消'), JSON.stringify(allocOrders.map((o) => [o.platformOrderNo, o.processStatus])));
check('訂單列表預設由早到晚', allocOrders.length >= 2 && String(allocOrders[0].orderTime) <= String(allocOrders[allocOrders.length - 1].orderTime), JSON.stringify(allocOrders.map((o) => o.orderTime)));
check('狀態分頁有計數', listedAlloc.data.counts && listedAlloc.data.counts['可出貨'] >= 1, JSON.stringify(listedAlloc.data.counts));

const oldRow = allocOrders.find((o) => o.platformOrderNo === 'ALLOC-OLD');
const pickMove = await req('/api/orders/process-status', {
  method: 'POST', token: ADMIN, body: { orderIds: [oldRow.id], status: '揀貨中', actor: 'tester' },
});
check('可出貨可改成揀貨中', pickMove.ok, JSON.stringify(pickMove.data));
const badMove = await req('/api/orders/process-status', {
  method: 'POST', token: ADMIN, body: { orderIds: [oldRow.id], status: '已出貨', actor: 'tester' },
});
check('揀貨中不能直接改成已出貨', badMove.status === 409, JSON.stringify(badMove.data));
const reviewerMove = await req('/api/orders/process-status', {
  method: 'POST', token: REVIEWER, body: { orderIds: [oldRow.id], status: '已包裝待出貨' },
});
check('審核帳號不能改處理狀態', reviewerMove.status === 401, String(reviewerMove.status));

await req('/api/platform-orders/import', {
  method: 'POST', token: ADMIN,
  body: {
    platform: 'momo',
    orders: [{
      shopName: 'MO店', platformOrderNo: 'ALLOC-EARLY', status: '待出貨',
      orderTime: '2027-01-01T08:00:00+08:00',
      items: [{ barcode: 'POBC1', productCode: 'SH0S000400', name: '條碼品', qty: 1 }],
    }],
  },
});
const rerun = await req('/api/allocation/run', { method: 'POST', token: ADMIN, body: { actor: 'tester' } });
check('重跑配貨成功', rerun.ok, JSON.stringify(rerun.data.summary));
const afterRerun = await req('/api/platform-orders?q=ALLOC&pageSize=50', { token: ADMIN });
const rerunRows = (afterRerun.data && afterRerun.data.list) || [];
check('重跑不會把已揀貨訂單改掉', rerunRows.some((o) => o.platformOrderNo === 'ALLOC-OLD' && o.processStatus === '揀貨中'), JSON.stringify(rerunRows.map((o) => [o.platformOrderNo, o.processStatus])));
check('已預留庫存不會被更早的新單搶走', rerunRows.some((o) => o.platformOrderNo === 'ALLOC-EARLY' && o.processStatus === '缺貨'), JSON.stringify(rerunRows.map((o) => [o.platformOrderNo, o.processStatus])));

await req('/api/platform-orders/import', {
  method: 'POST', token: ADMIN,
  body: {
    platform: 'shopee',
    orders: [{
      shopName: 'SHANER', platformOrderNo: 'ALLOC-OLD', status: '取消中',
      orderTime: '2027-01-01T09:00:00+08:00',
      items: [{ barcode: 'POBC1', productCode: 'SH0S000400', name: '條碼品', qty: 1 }],
    }],
  },
});
const afterCancel = await req('/api/platform-orders?q=ALLOC-OLD', { token: ADMIN });
check('平台取消後內部狀態變已取消', ((afterCancel.data.list || [])[0] || {}).processStatus === '已取消', JSON.stringify(afterCancel.data.list));
const rerunAfterCancel = await req('/api/allocation/run', { method: 'POST', token: ADMIN, body: { actor: 'tester' } });
check('取消後重跑配貨成功', rerunAfterCancel.ok, JSON.stringify(rerunAfterCancel.data.summary));
const afterRelease = await req('/api/platform-orders?q=ALLOC&pageSize=50', { token: ADMIN });
const released = (afterRelease.data && afterRelease.data.list) || [];
check('取消釋放庫存後較早的缺貨單可出貨', released.some((o) => o.platformOrderNo === 'ALLOC-EARLY' && o.processStatus === '可出貨'), JSON.stringify(released.map((o) => [o.platformOrderNo, o.processStatus])));
const logs = await req('/api/orders/process-log?orderId=' + oldRow.id, { token: REVIEWER });
check('狀態變更有留下紀錄', logs.ok && (logs.data.list || []).some((row) => row.to_status === '揀貨中' && row.actor === 'tester'), JSON.stringify(logs.data.list));
check('配貨使用 USALE 可用庫存', allocRun.data.stockSource && allocRun.data.stockSource.id === 'product-items-usaleStock', JSON.stringify(allocRun.data.stockSource));

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
