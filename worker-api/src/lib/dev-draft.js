export const DEV_DRAFT_PREFIX = 'dev_draft:';
export const DEV_DRAFT_STATUSES = ['評估中', '打樣中', '待核准', '已轉正式', '暫緩', '淘汰'];
export const DEV_DRAFT_CNY_RATE = 4.55;

const ID_RE = /^draft_[A-Za-z0-9_-]{4,80}$/;

export function isDevDraftId(id) {
  return ID_RE.test(String(id || ''));
}

export function newDevDraftId() {
  return `draft_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function clip(value, max) {
  return String(value ?? '').trim().slice(0, max);
}

function numOrNull(value) {
  if (value === '' || value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

export function calcLandedCostTwd(unitCostRmb, shippingPerUnitTwd) {
  const rmb = numOrNull(unitCostRmb);
  const ship = numOrNull(shippingPerUnitTwd) || 0;
  if (rmb == null) return null;
  return round2(rmb * DEV_DRAFT_CNY_RATE + ship);
}

export function calcEstMarginPct(targetPriceTwd, landedCostTwd) {
  const sell = numOrNull(targetPriceTwd);
  const cost = numOrNull(landedCostTwd);
  if (sell == null || sell <= 0 || cost == null) return null;
  const adCost = sell * 0.25;
  const misc = 100 + sell * 0.125 + (adCost * 0.11 + 12 * 0.08 + 80 * 0.03 + 100 * 0.11);
  const fee = sell < 1000 ? 80 : 0;
  const margin = (sell + fee - cost - misc) / (sell + fee);
  return round2(margin * 100);
}

function normalizeSpecs(specs) {
  if (!Array.isArray(specs)) return [];
  return specs.slice(0, 50).map((row) => ({
    name: clip(row && row.name, 80),
    costRmb: numOrNull(row && row.costRmb),
    moq: numOrNull(row && row.moq),
    skuNote: clip(row && row.skuNote, 200),
  })).filter((row) => row.name || row.costRmb != null || row.moq != null || row.skuNote);
}

export function validateDevDraftInput(data) {
  if (!data || typeof data !== 'object') return '缺少 data';
  if (!clip(data.name, 100)) return '需要填寫商品名稱';
  if (data.status && !DEV_DRAFT_STATUSES.includes(data.status)) {
    return `狀態只能是：${DEV_DRAFT_STATUSES.join('、')}`;
  }
  return '';
}

export function normalizeDevDraft(data, existing = null) {
  const src = data && typeof data === 'object' ? data : {};
  const prev = existing && typeof existing === 'object' ? existing : {};
  const pick = (key, fallback = '') => (src[key] !== undefined ? src[key] : (prev[key] !== undefined ? prev[key] : fallback));

  const unitCostRmb = numOrNull(pick('unitCostRmb', null));
  const shippingPerUnitTwd = numOrNull(pick('shippingPerUnitTwd', null));
  const targetPriceTwd = numOrNull(pick('targetPriceTwd', null));
  const landedCostTwd = calcLandedCostTwd(unitCostRmb, shippingPerUnitTwd);
  const estMarginPct = calcEstMarginPct(targetPriceTwd, landedCostTwd);
  const statusRaw = pick('status', '評估中');

  return {
    name: clip(pick('name'), 100),
    brand: clip(pick('brand'), 80),
    category: clip(pick('category'), 80),
    status: DEV_DRAFT_STATUSES.includes(statusRaw) ? statusRaw : '評估中',
    supplierName: clip(pick('supplierName'), 100),
    sourceUrl: clip(pick('sourceUrl'), 500),
    moq: numOrNull(pick('moq', null)),
    leadTime: clip(pick('leadTime'), 80),
    unitCostRmb,
    shippingPerUnitTwd,
    landedCostTwd,
    targetPriceTwd,
    estMarginPct,
    specs: src.specs !== undefined ? normalizeSpecs(src.specs) : normalizeSpecs(prev.specs),
    notes: clip(pick('notes'), 2000),
    convertedCode: clip(pick('convertedCode'), 40) || null,
  };
}

export function extractDraftPayload(body) {
  if (!body || typeof body !== 'object') return { data: null, actor: '' };
  if (body.data && typeof body.data === 'object') {
    return {
      data: body.data,
      actor: clip(body.createdBy || body.updatedBy || body.data.createdBy, 40),
    };
  }
  return {
    data: body,
    actor: clip(body.createdBy || body.updatedBy, 40),
  };
}
