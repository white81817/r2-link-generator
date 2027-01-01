/**
 * 本機 wrangler 規模測試。執行前需已啟動：
 *   cd worker-api && npx wrangler dev --local --port 8799
 */
const API = process.env.TEST_API || 'http://127.0.0.1:8799';
const ADMIN = process.env.QUOTE_ADMIN_PASSWORD || 'test-admin-pass';
const REVIEWER = process.env.REVIEWER_PASSWORD || 'test-reviewer-pass';
const ORDER_COUNT = Number(process.env.ALLOC_SCALE_COUNT || 2500);

async function req(path, { method = 'GET', token, body } = {}) {
  const started = Date.now();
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
  return { ok: res.ok, status: res.status, data, ms: Date.now() - started, bytes: text.length };
}

function check(name, cond, extra) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
  if (!cond) process.exitCode = 1;
}

const health = await req('/api/health');
if (!health.ok) {
  console.error('本機 wrangler 未啟動');
  process.exit(1);
}

const existing = await req('/api/products/SH0S009900', { token: ADMIN });
if (!existing.ok) {
  const saved = await req('/api/products/SH0S009900', {
    method: 'PUT', token: ADMIN,
    body: {
      data: {
        code: 'SH0S009900',
        name: '規模測試商品',
        variants: [{ style: 'F', size: 'F', wholesale: 10, vendorCode: '料號', barcode: 'SCALEBC' }],
      },
      updatedBy: 'scale',
    },
  });
  if (!saved.ok) {
    console.error('建立規模測試商品失敗', saved.status, saved.data);
    process.exit(1);
  }
}
await req('/api/products/sync-stock', {
  method: 'POST', token: ADMIN,
  body: { items: [{ barcode: 'SCALEBC', stock: 80 }], updatedBy: 'scale' },
});

let imported = 0;
for (let start = 1; start <= ORDER_COUNT; start += 200) {
  const orders = [];
  const end = Math.min(ORDER_COUNT, start + 199);
  for (let i = start; i <= end; i++) {
    const shipped = i % 4 === 0;
    orders.push({
      shopName: 'SCALE',
      platformOrderNo: `SCALE-${String(i).padStart(5, '0')}`,
      status: shipped ? '已出貨' : '待出貨',
      orderTime: `2027-01-02T${String(i % 24).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00+08:00`,
      items: [{ barcode: 'SCALEBC', productCode: 'SCALE', name: '規模品', qty: 1 }],
    });
  }
  const importedBatch = await req('/api/platform-orders/import', {
    method: 'POST', token: ADMIN,
    body: { platform: '1shop', orders },
  });
  if (!importedBatch.ok) {
    console.error('匯入失敗', importedBatch.status, importedBatch.data);
    process.exit(1);
  }
  imported += importedBatch.data.upserted || 0;
}
check('匯入數千筆訂單', imported === ORDER_COUNT, String(imported));

const run = await req('/api/allocation/run', { method: 'POST', token: ADMIN, body: { actor: 'scale' } });
check('數千筆配貨在 20 秒內完成', run.ok && run.ms < 20000, JSON.stringify({ status: run.status, ms: run.ms, summary: run.data.summary, bytes: run.bytes }));
check('配貨回應不含全部訂單明細', !Array.isArray(run.data.orders), String(run.bytes));
check('已出貨舊單不進入配貨', run.data.summary && run.data.summary.considered <= Math.ceil(ORDER_COUNT * 0.75) + 20, JSON.stringify(run.data.summary));
check('對得到商品的訂單會實際配貨', run.data.summary && run.data.summary.unmatched === 0 && run.data.summary.reservedQty > 0, JSON.stringify(run.data.summary));
check('可出貨不超過庫存', run.data.summary && run.data.summary.shippable <= 80, JSON.stringify(run.data.summary));
check('缺貨單不會超賣', run.data.summary && run.data.summary.shortage > 0 && run.data.summary.shippable <= 80, JSON.stringify(run.data.summary));

const latest = await req('/api/allocation/latest?page=1&pageSize=50', { token: REVIEWER });
check('latest 分頁在 5 秒內回來', latest.ok && latest.ms < 5000, JSON.stringify({ status: latest.status, ms: latest.ms, total: latest.data.total, n: (latest.data.orders || []).length }));
check('latest 每頁最多 50 筆', (latest.data.orders || []).length <= 50 && latest.data.pageSize === 50, JSON.stringify({ n: (latest.data.orders || []).length, pageSize: latest.data.pageSize }));
check('latest 回傳總筆數', latest.data.total >= ORDER_COUNT, String(latest.data.total));

const page2 = await req('/api/allocation/latest?page=2&pageSize=50', { token: REVIEWER });
check('latest 第二頁可讀', page2.ok && (page2.data.orders || []).length > 0, JSON.stringify({ ms: page2.ms, n: (page2.data.orders || []).length }));

if (process.exitCode) process.exit(process.exitCode);
console.log('scale tests passed');
