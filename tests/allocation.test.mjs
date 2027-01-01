import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RESULT_SHIPPABLE,
  RESULT_SHORTAGE,
  RESULT_UNMATCHED,
  allocateOrders,
  comboSellableSets,
  defaultSettings,
  orderNeedsShipping,
} from '../worker-api/src/lib/allocation.js';

function stockItems(map) {
  const items = {};
  for (const [barcode, rec] of Object.entries(map)) {
    items[barcode] = {
      barcode,
      code: rec.code || barcode,
      name: rec.name || barcode,
      style: rec.style || 'F',
      size: rec.size || 'F',
      usaleStock: rec.stock,
    };
  }
  return items;
}

function order(partial) {
  return {
    id: partial.id,
    platform: partial.platform,
    shopId: partial.shopId || 's1',
    shopName: partial.shopName || '店',
    platformOrderNo: partial.no,
    orderTime: partial.time,
    status: partial.status || '待出貨',
    shipStatus: partial.shipStatus || '',
    items: partial.items,
  };
}

function matched(barcode, qty) {
  return {
    barcode,
    qty,
    matchStatus: 'matched',
    matchedBarcode: barcode,
    matchedCode: barcode,
    matchedStyle: 'F',
    matchedSize: 'F',
    name: barcode,
  };
}

test('平台優先級相同時，較早的訂單先配', () => {
  const result = allocateOrders({
    settings: defaultSettings(),
    stockItems: stockItems({ BC1: { stock: 1 } }),
    orders: [
      order({ id: 2, platform: 'momo', no: 'M2', time: '2027-01-02T10:00:00+08:00', items: [matched('BC1', 1)] }),
      order({ id: 1, platform: 'shopee', no: 'S1', time: '2027-01-01T10:00:00+08:00', items: [matched('BC1', 1)] }),
    ],
    itemsByOrderId: {
      1: [matched('BC1', 1)],
      2: [matched('BC1', 1)],
    },
  });
  const shippable = result.orders.filter((r) => r.result === RESULT_SHIPPABLE);
  const shortage = result.orders.filter((r) => r.result === RESULT_SHORTAGE);
  assert.equal(shippable.length, 1);
  assert.equal(shippable[0].platformOrderNo, 'S1');
  assert.equal(shortage[0].platformOrderNo, 'M2');
});

test('平台優先級較高者先配，即使下單較晚', () => {
  const settings = defaultSettings();
  settings.platformPriority = [
    { platform: 'momo', tier: 1 },
    { platform: 'shopee', tier: 2 },
  ];
  const result = allocateOrders({
    settings,
    stockItems: stockItems({ BC1: { stock: 1 } }),
    orders: [
      order({ id: 1, platform: 'shopee', no: 'S1', time: '2027-01-01T09:00:00+08:00', items: [matched('BC1', 1)] }),
      order({ id: 2, platform: 'momo', no: 'M2', time: '2027-01-01T12:00:00+08:00', items: [matched('BC1', 1)] }),
    ],
    itemsByOrderId: {
      1: [matched('BC1', 1)],
      2: [matched('BC1', 1)],
    },
  });
  assert.equal(result.orders.find((r) => r.platformOrderNo === 'M2').result, RESULT_SHIPPABLE);
  assert.equal(result.orders.find((r) => r.platformOrderNo === 'S1').result, RESULT_SHORTAGE);
});

test('同一優先級可並列，再依下單時間', () => {
  const settings = defaultSettings();
  settings.platformPriority = [
    { platform: 'shopee', tier: 1 },
    { platform: 'momo', tier: 1 },
    { platform: 'coupang', tier: 2 },
  ];
  const result = allocateOrders({
    settings,
    stockItems: stockItems({ BC1: { stock: 1 } }),
    orders: [
      order({ id: 3, platform: 'coupang', no: 'C3', time: '2027-01-01T08:00:00+08:00', items: [matched('BC1', 1)] }),
      order({ id: 2, platform: 'momo', no: 'M2', time: '2027-01-01T11:00:00+08:00', items: [matched('BC1', 1)] }),
      order({ id: 1, platform: 'shopee', no: 'S1', time: '2027-01-01T10:00:00+08:00', items: [matched('BC1', 1)] }),
    ],
    itemsByOrderId: {
      1: [matched('BC1', 1)],
      2: [matched('BC1', 1)],
      3: [matched('BC1', 1)],
    },
  });
  assert.equal(result.orders.find((r) => r.platformOrderNo === 'S1').result, RESULT_SHIPPABLE);
  assert.equal(result.orders.find((r) => r.platformOrderNo === 'M2').result, RESULT_SHORTAGE);
  assert.equal(result.orders.find((r) => r.platformOrderNo === 'C3').result, RESULT_SHORTAGE);
});

test('缺貨訂單不預留任何庫存，後面的小單仍可出貨', () => {
  const result = allocateOrders({
    settings: defaultSettings(),
    stockItems: stockItems({ BC1: { stock: 2 } }),
    orders: [
      order({ id: 1, platform: 'shopee', no: 'BIG', time: '2027-01-01T09:00:00+08:00', items: [matched('BC1', 3)] }),
      order({ id: 2, platform: 'shopee', no: 'SMALL', time: '2027-01-01T10:00:00+08:00', items: [matched('BC1', 2)] }),
    ],
    itemsByOrderId: {
      1: [matched('BC1', 3)],
      2: [matched('BC1', 2)],
    },
  });
  const big = result.orders.find((r) => r.platformOrderNo === 'BIG');
  const small = result.orders.find((r) => r.platformOrderNo === 'SMALL');
  assert.equal(big.result, RESULT_SHORTAGE);
  assert.equal(big.shortages[0].short, 1);
  assert.equal(small.result, RESULT_SHIPPABLE);
  assert.equal(result.reserved[0].reservedQty, 2);
});

test('有未對應品項的訂單標成待比對並略過，不扣庫存', () => {
  const unmatched = { barcode: 'NOPE', qty: 1, matchStatus: 'unmatched', matchReason: '找不到品項條碼' };
  const result = allocateOrders({
    settings: defaultSettings(),
    stockItems: stockItems({ BC1: { stock: 1 } }),
    orders: [
      order({ id: 1, platform: 'shopee', no: 'U1', time: '2027-01-01T09:00:00+08:00', items: [matched('BC1', 1), unmatched] }),
      order({ id: 2, platform: 'shopee', no: 'OK', time: '2027-01-01T10:00:00+08:00', items: [matched('BC1', 1)] }),
    ],
    itemsByOrderId: {
      1: [matched('BC1', 1), unmatched],
      2: [matched('BC1', 1)],
    },
  });
  assert.equal(result.orders.find((r) => r.platformOrderNo === 'U1').result, RESULT_UNMATCHED);
  assert.equal(result.orders.find((r) => r.platformOrderNo === 'OK').result, RESULT_SHIPPABLE);
});

test('取消、取消中、已出貨、完成的訂單不進入配貨', () => {
  assert.equal(orderNeedsShipping({ status: '取消中' }), false);
  assert.equal(orderNeedsShipping({ status: '已取消' }), false);
  assert.equal(orderNeedsShipping({ status: '已出貨' }), false);
  assert.equal(orderNeedsShipping({ status: 'completed' }), false);
  assert.equal(orderNeedsShipping({ status: '完成' }), false);
  assert.equal(orderNeedsShipping({ status: 'UNSHIPPED' }), true);
  assert.equal(orderNeedsShipping({ status: '待出貨' }), true);
  assert.equal(orderNeedsShipping({ status: '新訂單' }), true);

  const result = allocateOrders({
    settings: defaultSettings(),
    stockItems: stockItems({ BC1: { stock: 1 } }),
    orders: [
      order({ id: 1, platform: 'shopee', no: 'C1', time: '2027-01-01T08:00:00+08:00', status: '取消中', items: [matched('BC1', 1)] }),
      order({ id: 2, platform: 'shopee', no: 'D1', time: '2027-01-01T08:30:00+08:00', status: '已出貨', items: [matched('BC1', 1)] }),
      order({ id: 3, platform: 'shopee', no: 'N1', time: '2027-01-01T09:00:00+08:00', status: '新訂單', items: [matched('BC1', 1)] }),
    ],
    itemsByOrderId: {
      1: [matched('BC1', 1)],
      2: [matched('BC1', 1)],
      3: [matched('BC1', 1)],
    },
  });
  assert.equal(result.summary.excluded, 2);
  assert.equal(result.orders.length, 1);
  assert.equal(result.orders[0].platformOrderNo, 'N1');
  assert.equal(result.orders[0].result, RESULT_SHIPPABLE);
});

test('安全庫存會先從可用量扣除', () => {
  const settings = defaultSettings();
  settings.globalSafetyStock = 1;
  const result = allocateOrders({
    settings,
    stockItems: stockItems({ BC1: { stock: 2 } }),
    orders: [
      order({ id: 1, platform: 'shopee', no: 'S1', time: '2027-01-01T09:00:00+08:00', items: [matched('BC1', 2)] }),
    ],
    itemsByOrderId: { 1: [matched('BC1', 2)] },
  });
  assert.equal(result.orders[0].result, RESULT_SHORTAGE);
  assert.equal(result.orders[0].shortages[0].have, 1);
});

test('已預留的可出貨訂單重跑時不會被更早的新單搶走', () => {
  const locked = allocateOrders({
    settings: defaultSettings(),
    stockItems: stockItems({ BC1: { stock: 1 } }),
    orders: [
      order({ id: 1, platform: 'shopee', no: 'KEEP', time: '2027-01-01T10:00:00+08:00', items: [matched('BC1', 1)] }),
    ],
    itemsByOrderId: { 1: [matched('BC1', 1)] },
  });
  assert.equal(locked.orders[0].result, RESULT_SHIPPABLE);
  const rerun = allocateOrders({
    settings: defaultSettings(),
    stockItems: stockItems({ BC1: { stock: 1 } }),
    orders: [
      order({ id: 1, platform: 'shopee', no: 'KEEP', time: '2027-01-01T10:00:00+08:00', items: [matched('BC1', 1)] }),
      order({ id: 2, platform: 'shopee', no: 'EARLY', time: '2027-01-01T08:00:00+08:00', items: [matched('BC1', 1)] }),
    ],
    itemsByOrderId: {
      1: [matched('BC1', 1)],
      2: [matched('BC1', 1)],
    },
    lockedOrders: [{ orderId: 1, sequence: 1, lines: locked.orders[0].lines }],
  });
  assert.equal(rerun.orders.find((r) => r.platformOrderNo === 'EARLY').result, RESULT_SHORTAGE);
  assert.equal(rerun.orders.some((r) => r.platformOrderNo === 'KEEP'), false);
});

test('組合品可賣組數取成員庫存的最小值', () => {
  const items = stockItems({
    M1: { stock: 5, code: 'AA' },
    M2: { stock: 3, code: 'BB' },
  });
  const result = comboSellableSets({
    id: 'BD0S000001',
    members: [{ barcode: 'M1', qty: 2 }, { barcode: 'M2', qty: 1 }],
  }, items, defaultSettings());
  assert.equal(result.ok, true);
  assert.equal(result.sets, 2);
});

test('組合訂單預留成員單品，單品訂單不能重複使用同一件庫存', () => {
  const items = stockItems({
    M1: { stock: 5, code: 'AA' },
    M2: { stock: 3, code: 'BB' },
  });
  const comboLine = {
    barcode: 'BD0S000001',
    qty: 1,
    matchStatus: 'matched',
    matchedBarcode: 'BD0S000001',
    matchedCode: 'BD0S000001',
    matchedStyle: '組合',
    matchedSize: 'F',
    name: '組合',
  };
  const result = allocateOrders({
    settings: defaultSettings(),
    stockItems: items,
    combos: [{ id: 'BD0S000001', members: [{ barcode: 'M1', qty: 2 }, { barcode: 'M2', qty: 1 }] }],
    orders: [
      order({ id: 1, platform: 'shopee', no: 'COMBO', time: '2027-01-01T09:00:00+08:00', items: [comboLine] }),
      order({ id: 2, platform: 'shopee', no: 'SINGLE', time: '2027-01-01T10:00:00+08:00', items: [matched('M1', 4)] }),
    ],
    itemsByOrderId: {
      1: [comboLine],
      2: [matched('M1', 4)],
    },
  });
  assert.equal(result.orders.find((r) => r.platformOrderNo === 'COMBO').result, RESULT_SHIPPABLE);
  assert.equal(result.orders.find((r) => r.platformOrderNo === 'SINGLE').result, RESULT_SHORTAGE);
  const reserved = Object.fromEntries(result.reserved.map((row) => [row.skuKey, row.reservedQty]));
  assert.equal(reserved.M1, 2);
  assert.equal(reserved.M2, 1);
});

test('組合品找不到成員定義時標成待比對', () => {
  const comboLine = {
    barcode: 'BD0S000099',
    qty: 1,
    matchStatus: 'matched',
    matchedBarcode: 'BD0S000099',
    matchedCode: 'BD0S000099',
    name: '缺定義組合',
  };
  const result = allocateOrders({
    settings: defaultSettings(),
    stockItems: stockItems({ M1: { stock: 5 } }),
    combos: [],
    orders: [order({ id: 1, platform: 'shopee', no: 'NODEF', time: '2027-01-01T09:00:00+08:00', items: [comboLine] })],
    itemsByOrderId: { 1: [comboLine] },
  });
  assert.equal(result.orders[0].result, RESULT_UNMATCHED);
  assert.match(result.orders[0].skipReason, /成員定義/);
});

test('組合成員有條碼但對不到時不改用商品編號', () => {
  const comboLine = {
    barcode: 'BD0S000001',
    qty: 1,
    matchStatus: 'matched',
    matchedBarcode: 'BD0S000001',
    matchedCode: 'BD0S000001',
    name: '組合',
  };
  const result = allocateOrders({
    settings: defaultSettings(),
    stockItems: stockItems({ M1: { stock: 5, code: 'AA' } }),
    combos: [{ id: 'BD0S000001', members: [{ barcode: 'MISSING', code: 'AA', qty: 1 }] }],
    orders: [order({ id: 1, platform: 'shopee', no: 'BADMEM', time: '2027-01-01T09:00:00+08:00', items: [comboLine] })],
    itemsByOrderId: { 1: [comboLine] },
  });
  assert.equal(result.orders[0].result, RESULT_UNMATCHED);
});

test('四千筆訂單配貨在時限內完成且不超賣', () => {
  const orders = [];
  const itemsByOrderId = {};
  for (let i = 1; i <= 4000; i++) {
    const shipped = i % 5 === 0;
    const items = [matched('BC1', 1)];
    orders.push(order({
      id: i,
      platform: i % 2 ? 'shopee' : '1shop',
      no: `S${i}`,
      time: `2027-01-01T${String(Math.floor(i / 200) % 24).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00+08:00`,
      status: shipped ? '已出貨' : '待出貨',
      items,
    }));
    itemsByOrderId[i] = items;
  }
  const started = Date.now();
  const result = allocateOrders({
    settings: defaultSettings(),
    stockItems: stockItems({ BC1: { stock: 120 } }),
    orders,
    itemsByOrderId,
  });
  const elapsed = Date.now() - started;
  assert.equal(result.summary.considered, 3200);
  assert.equal(result.summary.shippable, 120);
  assert.equal(result.summary.shortage, 3080);
  assert.equal(result.reserved[0].reservedQty, 120);
  assert.ok(elapsed < 2000, `配貨計算花了 ${elapsed}ms`);
});

test('同一批輸入重跑結果相同', () => {
  const input = {
    settings: defaultSettings(),
    stockItems: stockItems({ BC1: { stock: 3 }, BC2: { stock: 1 } }),
    orders: [
      order({ id: 1, platform: 'shopee', no: 'A', time: '2027-01-01T09:00:00+08:00', items: [matched('BC1', 1)] }),
      order({ id: 2, platform: 'momo', no: 'B', time: '2027-01-01T09:00:00+08:00', items: [matched('BC2', 1), matched('BC1', 1)] }),
    ],
    itemsByOrderId: {
      1: [matched('BC1', 1)],
      2: [matched('BC2', 1), matched('BC1', 1)],
    },
  };
  const a = allocateOrders(input);
  const b = allocateOrders(input);
  assert.deepEqual(a.orders.map((r) => [r.platformOrderNo, r.result, r.sequence]), b.orders.map((r) => [r.platformOrderNo, r.result, r.sequence]));
  assert.deepEqual(a.reserved, b.reserved);
});
