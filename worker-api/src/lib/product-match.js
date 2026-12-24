// 商品／庫存比對：有品項條碼就先對條碼；條碼空白才退回商品編號。
// 條碼有填但對不到時，不改用商品編號，避免對到別的規格。

export function normKey(v) {
  return String(v || '').trim().toUpperCase();
}

export function buildItemLookup(items) {
  const byBarcode = new Map();
  const byCode = new Map();
  for (const entry of Object.values(items || {})) {
    if (!entry) continue;
    const barcode = normKey(entry.barcode);
    if (barcode && !byBarcode.has(barcode)) byBarcode.set(barcode, entry);
    const code = normKey(entry.code);
    if (!code) continue;
    if (!byCode.has(code)) byCode.set(code, []);
    byCode.get(code).push(entry);
  }
  // 沒有條碼的品項在索引裡用「商品編號#序號」當鍵，上面用 entry.code 已涵蓋。
  for (const [key, entry] of Object.entries(items || {})) {
    const k = normKey(key);
    if (k && entry && !byBarcode.has(k) && !/#\d+$/.test(k)) byBarcode.set(k, entry);
  }
  return { byBarcode, byCode };
}

export function matchStockRow(row, lookup) {
  const barcode = normKey(row && (row.barcode || row['品項條碼']));
  const code = normKey(row && (row.code || row.productCode || row['商品編號']));

  if (barcode) {
    const hit = lookup.byBarcode.get(barcode);
    if (hit) return { ok: true, entry: hit, via: '品項條碼', key: barcode };
    return { ok: false, key: barcode, reason: '找不到品項條碼' };
  }

  if (!code) return { ok: false, skip: true, reason: '沒有品項條碼也沒有商品編號' };

  const asBarcode = lookup.byBarcode.get(code);
  if (asBarcode) return { ok: true, entry: asBarcode, via: '商品編號當條碼', key: code };

  const variants = lookup.byCode.get(code) || [];
  if (variants.length === 1) return { ok: true, entry: variants[0], via: '商品編號', key: code };
  if (variants.length > 1) {
    return { ok: false, key: code, reason: `商品編號對到 ${variants.length} 個規格，條碼空白時無法決定是哪一個` };
  }
  return { ok: false, key: code, reason: '找不到商品編號' };
}
