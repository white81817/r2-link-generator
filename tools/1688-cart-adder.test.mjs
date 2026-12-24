/**
 * 測試 1688-cart-adder.user.js 的核心邏輯
 * 
 * 執行方式：
 *   cd tools && node 1688-cart-adder.test.mjs
 *
 * 這些測試不需要瀏覽器環境，只驗證純函式邏輯。
 * 實際的 lib.mtop 呼叫必須在 1688 頁面上測試。
 */

function isOk(res) {
  const r0 = (res && res.ret && res.ret[0]) || '';
  return /SUCCESS/i.test(r0);
}

function errText(res, err) {
  if (res && res.ret && res.ret.length) return res.ret.join(' | ');
  if (err && err.ret && err.ret.length) return err.ret.join(' | ');
  return (err && (err.message || String(err))) || JSON.stringify(res || 'unknown');
}

function chunk(arr, size) {
  const result = [];
  for (let i = 0; i < arr.length; i += size) {
    result.push(arr.slice(i, i + size));
  }
  return result;
}

let passed = 0;
let failed = 0;

function assert(name, condition) {
  if (condition) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(`  ✗ ${name}`);
  }
}

console.log('\n=== isOk() 測試 ===');
assert('SUCCESS 回傳 true', isOk({ ret: ['SUCCESS::调用成功'] }) === true);
assert('success 回傳 true (大小寫)', isOk({ ret: ['success'] }) === true);
assert('FAIL_BIZ_ERROR 回傳 false', isOk({ ret: ['FAIL_BIZ_ERROR::库存不足'] }) === false);
assert('null 回傳 false', isOk(null) === false);
assert('空物件回傳 false', isOk({}) === false);
assert('ret 空陣列回傳 false', isOk({ ret: [] }) === false);

console.log('\n=== errText() 測試 ===');
assert('ret 陣列合併', errText({ ret: ['FAIL', 'details'] }) === 'FAIL | details');
assert('err 有 ret 優先', errText(null, { ret: ['ERROR'] }) === 'ERROR');
assert('err.message 次之', errText(null, { message: 'timeout' }) === 'timeout');
assert('err 字串直接輸出', errText(null, 'raw error') === 'raw error');
assert('res 轉 JSON 兜底', errText({ foo: 'bar' }, null) === '{"foo":"bar"}');
assert('全空回傳 unknown', errText(null, null) === '"unknown"');

console.log('\n=== chunk() 分批邏輯 ===');
const items10 = Array.from({ length: 10 }, (_, i) => ({ id: i }));
const items7 = Array.from({ length: 7 }, (_, i) => ({ id: i }));
const items3 = Array.from({ length: 3 }, (_, i) => ({ id: i }));

assert('10 筆分成 2 批 (每批 5)', chunk(items10, 5).length === 2);
assert('每批都是 5 筆', chunk(items10, 5).every((c) => c.length === 5));
assert('7 筆分成 2 批', chunk(items7, 5).length === 2);
assert('最後一批是剩餘的 2 筆', chunk(items7, 5)[1].length === 2);
assert('3 筆只有 1 批', chunk(items3, 5).length === 1);
assert('空陣列回傳空', chunk([], 5).length === 0);

console.log('\n=== 分批隔離流程模擬 ===');
const mockItems = [
  { offerId: '1', specId: 'a', quantity: 1 },
  { offerId: '2', specId: 'b', quantity: 2 },
  { offerId: '3', specId: 'c', quantity: 1 },
  { offerId: '4', specId: 'd', quantity: 3 },
  { offerId: '5', specId: 'e', quantity: 1 },
  { offerId: '6', specId: 'f', quantity: 2 },
  { offerId: '7', specId: 'g', quantity: 1 },
];

const results = [];
let okCount = 0;
let failCount = 0;
const CHUNK_SIZE = 5;

const batches = chunk(mockItems, CHUNK_SIZE);
assert('7 筆分成 2 批', batches.length === 2);
assert('第一批 5 筆', batches[0].length === 5);
assert('第二批 2 筆', batches[1].length === 2);

const mockBatchCall = (items) => {
  if (items.length === 5) {
    return { ret: ['SUCCESS'] };
  }
  throw new Error('API error');
};

const mockSingleCall = (item) => {
  if (item.offerId === '6') {
    return { ret: ['FAIL_BIZ_ERROR::下架商品'] };
  }
  return { ret: ['SUCCESS'] };
};

for (const batch of batches) {
  let chunkOk = false;
  try {
    const res = mockBatchCall(batch);
    if (isOk(res)) {
      chunkOk = true;
      for (const item of batch) {
        okCount++;
        results.push({ ...item, ok: true, mode: 'batch' });
      }
    }
  } catch {}

  if (!chunkOk) {
    for (const item of batch) {
      try {
        const res = mockSingleCall(item);
        if (isOk(res)) {
          okCount++;
          results.push({ ...item, ok: true, mode: 'single' });
        } else {
          failCount++;
          results.push({ ...item, ok: false, mode: 'single', error: errText(res) });
        }
      } catch (e) {
        failCount++;
        results.push({ ...item, ok: false, mode: 'single', error: errText(null, e) });
      }
    }
  }
}

assert('總結果數正確', results.length === 7);
assert('成功 6 筆', okCount === 6);
assert('失敗 1 筆', failCount === 1);
assert('第一批 5 筆都是 batch 模式', results.slice(0, 5).every((r) => r.mode === 'batch'));
assert('第二批 2 筆都是 single 模式 (fallback)', results.slice(5).every((r) => r.mode === 'single'));
assert('offerId 6 是失敗的', results.find((r) => r.offerId === '6').ok === false);
assert('失敗項有錯誤訊息', results.find((r) => r.offerId === '6').error.includes('FAIL_BIZ_ERROR'));

console.log(`\n=== 測試結果：${passed} 通過、${failed} 失敗 ===\n`);
process.exit(failed > 0 ? 1 : 0);
