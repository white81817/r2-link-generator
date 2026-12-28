const RESERVED = new Set(['list', 'items', 'index-gen']);

export function canonicalProductCode(code) {
  const t = String(code || '').trim();
  if (!t) return '';
  // 只處理真正的倉儲編號（SH/CF/BD 後面是數字、材積或連字號），避免把 shoes1 改成 SHOES1
  if (/^(SH|CF|BD)[-0-9]/i.test(t)) return t.toUpperCase();
  return t;
}

export function validateProductCode(code) {
  const raw = String(code || '');
  const t = raw.trim();
  if (!t) return '缺少商品編號';
  if (t.length > 40) return '商品編號過長';
  if (RESERVED.has(t.toLowerCase())) return '商品編號不可使用保留字';
  if (/[\/\\?#\s]/.test(t)) return '商品編號含有空白或 / \\ ? # 等字元';
  if (/[\u0000-\u001f]/.test(t)) return '商品編號含有控制字元';
  return '';
}

function isComboRow(row) {
  return !!(row && typeof row === 'object' && row.kind === 'combo');
}

function comboIdOf(row) {
  return String((row && row.combo && (row.combo.comboId || row.combo.id)) || (row && row.comboId) || '').trim();
}

function isValidComboRow(row, { requireKind = true } = {}) {
  if (!row || typeof row !== 'object') return false;
  if (requireKind && !isComboRow(row)) return false;
  if (!requireKind && row.kind && row.kind !== 'combo') return false;
  const style = String(row.style || '').trim();
  const size = String(row.size || '').trim();
  return !!(style && size) || !!comboIdOf(row);
}

function isValidSpecRow(row) {
  if (!row || typeof row !== 'object' || isComboRow(row)) return false;
  return true;
}

export function validateProductData(urlCode, data, { requireContent = true } = {}) {
  const codeErr = validateProductCode(urlCode);
  if (codeErr) return codeErr;
  if (!data || typeof data !== 'object') return '缺少 data';
  const bodyCode = String(data.code || '').trim();
  const canonUrl = canonicalProductCode(urlCode);
  if (bodyCode && canonicalProductCode(bodyCode) !== canonUrl && bodyCode !== String(urlCode || '').trim()) {
    return '網址上的商品編號與內容不一致';
  }
  if (!requireContent) return '';
  if (!String(data.name || '').trim()) return '缺少商品名稱';
  const variants = Array.isArray(data.variants) ? data.variants : [];
  const comboRows = Array.isArray(data.comboRows) ? data.comboRows : [];
  const hasSpec = variants.some(isValidSpecRow);
  const hasCombo = variants.some((row) => isValidComboRow(row))
    || comboRows.some((row) => isValidComboRow(row, { requireKind: false }));
  if (!hasSpec && !hasCombo) return '至少需要一筆規格';
  return '';
}
