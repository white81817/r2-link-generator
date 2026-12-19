// 1688 規格比對：index.html 與 tools/1688-cart-add.mjs 必須維持同一套規則。
// 每一級都要求唯一命中；多規格軸不可只靠第一軸在多筆候選裡猜。

const T2S = (() => {
  const pairs = '銀银紅红藍蓝綠绿黑黑灰灰紫紫橙橙粉粉棕棕咖咖金金鋼钢鐵铁鋁铝銅铜膠胶纖纤維维棉棉麻麻皮皮龍龙長长寬宽高高厚厚徑径號号碼码粗粗細细輕轻重重裝装組组套套雙双單单個个隻只條条張张塊块包包袋袋盒盒箱箱款款型型色色版版帶带無无有有送送贈赠配配備备全全半半折折疊叠收收納纳儲储掛挂支支架架桿杆頭头腳脚邊边面面底底蓋盖門门窗窗車车電电動动機机器器線线燈灯風风冷冷熱热溫温濕湿乾干淨净洗洗護护養养專专業业用用戶户外外內内國国產产進进質质量量優优級级標标準准適适合合兒儿童童男男女女親亲側侧後后前前左左右右上上下下大大中中小小加加減减多多少少新新舊旧買买賣卖價价錢钱貨货運运費费開开關关寶宝護护墊垫罩罩套套殼壳膜膜貼贴繩绳鏈链環环圈圈釘钉螺螺絲丝彈弹簧簧鎖锁扣扣夾夹鉤钩籃篮筐筐櫃柜桌桌椅椅床床墊垫枕枕被被毯毯巾巾帽帽鞋鞋襪袜褲裤衣衣裙裙包包傘伞鏡镜錶表筆笔紙纸書书畫画燈灯泡泡管管線线插插頭头充充器器池池板板片片塊块條条卷卷捲卷噴喷壺壶瓶瓶杯杯碗碗盤盘勺勺叉叉刀刀鍋锅爐炉烤烤煮煮蒸蒸炸炸攪搅拌拌顯显擴扩腦脑觸触靜静聲声響响攝摄錄录視视頻频網网絡络傳传輸输資资訊讯檔档記记憶忆體体螢萤鍵键盤盘滑滑鼠鼠麥麦喇喇適适轉转埠埠槽槽讀读寫写貼贴殼壳座座托托臂臂夾夹調调節节升升降降旋旋摺折攜携實实鋼钢玻玻璃璃亞亚矽硅尼尼滌涤綸纶純纯織织繡绣縫缝拉拉鍊链釦扣磁磁吸吸壁壁孔孔繫系綁绑鬆松緊紧軟软硬硬厚厚薄薄寬宽窄窄圓圆層层格格抽抽屜屉櫃柜盒盒蓋盖鎖锁鑰钥匙匙鏈链繩绳網网袋袋箱箱籃篮簍篓棗枣軍军叢丛絲丝圍围氣气與与於于後后裡里臺台衛卫褲裤吋寸訂订註注價价錢钱廠厂標标注注聯联結结對对顏颜產产鏈链際际匯汇總总備备註注訊讯滿满連连沒没說说緣缘該该隨随樣样製制這这貴贵廳厅識识請请須须將将為为從从還还會会來来時时過过應应經经現现種种麼么舖铺'
    .match(/../g) || [];
  const m = {};
  for (const p of pairs) if (p[0] !== p[1]) m[p[0]] = p[1];
  return m;
})();

export function decodeHtml(text) {
  return String(text || '')
    .replace(/&gt;/gi, '>')
    .replace(/&lt;/gi, '<')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/gi, '&');
}

function toHalf(text) {
  return String(text || '').replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
}

export function toSimplified(text) {
  return String(text || '').split('').map((c) => T2S[c] || c).join('');
}

export function norm1688(text) {
  return toSimplified(toHalf(decodeHtml(text)))
    .replace(/[（）]/g, (m) => (m === '（' ? '(' : ')'))
    .replace(/\s+/g, '')
    .toLowerCase();
}

export function loose1688(text) {
  return norm1688(text).replace(/[^\w一-鿿>;.*x×]/g, '');
}

export function compact1688(text) {
  return loose1688(text).replace(/[>;*\-_\/×.]/g, '');
}

export function axes1688(text) {
  return decodeHtml(text).split(/[>;]/).map((x) => x.trim()).filter(Boolean);
}

export function firstAxis1688(text) {
  return axes1688(text)[0] || '';
}

function sim1688(a, b) {
  if (a === b) return 1;
  if (!a.length || !b.length) return 0;
  const m = a.length;
  const n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return 1 - prev[n] / Math.max(m, n);
}

const NOTE_ONLY = [
  /对照颜色/, /直接对照/, /颜色和连结/, /颜色和链接/,
  /下单备注/, /下单后备注/, /微信群/, /微信订制/, /微信下单/,
  /随款/, /告知订制/, /印制logo/, /制作专用纸箱/,
  /不可下单/, /随意商品下单/, /随意物品下单/,
  /印制logo/, /任意下单/, /随款/, /群组下单/, /告知需求/,
];

export function stripPurchaseNotes(raw) {
  let original = decodeHtml(raw).replace(/<br\s*\/?>/gi, ' ').replace(/\s+/g, ' ').trim();
  original = original.replace(/^<|>$/g, '').replace(/^["“”']+|["“”']+$/g, '').trim();
  let s = toSimplified(original);

  const marked = s.match(/标[注註]尺寸\s*[（(]([^）)]+)/);
  if (marked) {
    const inner = marked[1].replace(/注意.*$/, '').replace(/一次\d+.*$/, '').trim();
    if (inner) s = inner;
  }

  const prefixes = [
    /^(?:免运[，,]\s*)?(?:无moq|有moq)[，,]\s*/i,
    /^免运[，,]\s*/i,
    /^一箱\s*\d+\s*个\s*/i,
    /^\d+\s*个起[^，,]{0,40}[，,]\s*/i,
    /^\d+\s*个起订[，,]?\s*/i,
    /^\d+\s*个\s*\/\s*箱\s*\d+(?:\.\d+)?\s*元?[，,]?\s*/i,
    /^贴纸\s*\d+\s*元[，,]?\s*/i,
    /^混搭\s*\d+\s*个\s*\d+\s*元\s*/i,
    /^四款共\s*\d+\s*个\s*\d+\s*r?m?b?\s*/i,
    /^(?:总量)?\d+\s*起订[，,]\s*/i,
    /^\d+\s*\/\s*箱[，,]\s*/i,
    /^\d+\s*个\s*\/\s*箱\s*/i,
    /^单色\d+起订[，,]\s*/i,
    /^满百\s*[\d.]+[，,]\s*/i,
    /^总量\s*\d+\s*起订[，,]\s*/i,
    /^\d+\s*个\s*\d+(?:\.\d+)?\s*$/i,
    /^[,，、.\s]+/,
  ];
  let prev;
  do {
    prev = s;
    for (const re of prefixes) s = s.replace(re, '');
  } while (s !== prev);

  const suffixes = [
    /\s*混搭\s*\d+\s*个\s*\d+\s*元.*$/i,
    /\s*vx线下\s*\d+\s*元.*$/i,
    /\s*叫足一箱.*$/i,
    /\s*\d+\s*张\s*[\d.]+.*$/i,
    /\s*\d+\s*个\s*\/\s*箱.*$/i,
    /\s*绿色没有连结.*$/i,
    /\s*直接跟厂商说.*$/i,
    /\s*【adam】.*$/i,
    /\s*印制logo.*$/i,
    /\s*任意下单付款用.*$/i,
    /\s*随款.*$/i,
    /\s*贴纸\s*\d+\s*元.*$/i,
    /\s*[,，]?\s*订制.*$/i,
    /\s*下单备注.*$/i,
    /\s*下单后备注.*$/i,
    /\s*微信.*$/i,
    /\s*备注厂商.*$/i,
    /\s*新面料.*$/i,
    /\s*[.。]+$/,
    /[:：]+$/,
  ];
  for (const re of suffixes) s = s.replace(re, '');
  s = s.replace(/^[\s(（\[【]+|[)）\]】\s]+$/g, '').replace(/\s+/g, ' ').trim();
  const dimAt = s.search(/\d+(?:\.\d+)?\s*米\s*[x×*]\s*\d+/i);
  if (dimAt > 0 && /备货|集运|帐篷|备注|下单/.test(s.slice(0, dimAt))) s = s.slice(dimAt).trim();

  const compact = s.replace(/\s+/g, '');
  const keepDim = () => {
    const kept = decodeHtml(original).match(/\d+(?:\.\d+)?\s*[*x×]\s*\d+(?:\.\d+)?(?:\s*[*x×]\s*\d+(?:\.\d+)?)?\s*(?:cm|mm)?/i);
    return kept ? kept[0] : '';
  };
  if (!compact) return keepDim();
  if (NOTE_ONLY.some((re) => re.test(compact)) && !/\d+\s*[*x×]\s*\d+/.test(s) && !/(?:黑|白|灰|红|蓝|绿|黄|粉|棕|色|cm|寸|xl)/i.test(compact.replace(/颜色|尺寸|对照|同步|即可/g, ''))) {
    return keepDim();
  }
  if (/^(无moq|有moq|免运)/i.test(compact) && compact.length < 48 && !/\d{2,}\s*[*x×cm]/.test(s)) {
    if (!/(黑|白|灰|红|蓝|绿|黄|粉|棕|色|款|垫|灯|架|枕|杯)/.test(compact)) return keepDim();
  }
  if (/^(一箱\d+个|下单满|任意下单|高机率)/.test(compact) && !/\d+\s*[*x×米]/.test(s)) return keepDim();
  if (/^\d+个\d+(?:\.\d+)?$/.test(compact)) return keepDim();
  if (/^(下单满|印制logo|备注厂商)/.test(compact) && !/(黑|白|灰|红|蓝|绿|黄|粉|棕|色|cm|寸)/.test(compact)) return keepDim();
  if (/^[\d.]+元/.test(compact) && /贴纸/.test(compact) && !/(黑|白|灰|红|蓝|绿|黄|粉|棕|色|cm|寸)/.test(compact)) return keepDim();
  s = s.replace(/组/g, '套');
  if (!extractSizeTokens(s).length) {
    const kept = keepDim();
    if (kept) s = `${s} ${kept}`.trim();
  }
  return s;
}

export function stripSpecNotes(text) {
  const stripped = stripPurchaseNotes(text);
  if (stripped) return stripped;
  const raw = String(text || '').trim();
  if (!raw) return '';
  if (!stripPurchaseNotes(raw) && /moq|下单|备注|对照|微信|一箱|满百|订制/i.test(toSimplified(raw))) return '';
  return raw
    .replace(/\s*\d+\s*個\s*\/\s*箱.*$/u, '')
    .replace(/\s+\d+個\/箱.*$/u, '')
    .trim();
}

function refineByVendorTokens(cands, vendorText) {
  const vendor = compact1688(vendorText);
  if (!vendor || !cands || cands.length < 2) return null;
  const scored = cands.map((s) => {
    const sku = compact1688(s.specText);
    let score = 0;
    if (vendor.includes('内置电动抽气泵') && sku.includes('内置电动抽气泵')) score += 3;
    if (vendor.includes('可托运') && sku.includes('可托运')) score += 2;
    if (sku.includes(vendor) || vendor.includes(sku)) score += 1;
    const extra = ['电池款', '充电', '不含电池'].filter((t) => vendor.includes(t) === sku.includes(t));
    score += extra.length ? 0 : -1;
    return { s, score };
  }).sort((a, b) => b.score - a.score);
  if (scored[0].score > scored[1].score && scored[0].score >= 3) {
    return { ...scored[0].s, how: '規格關鍵字唯一' };
  }
  return null;
}

function canonSize(size) {
  const s = String(size || '').toUpperCase();
  if (s === '2XL') return 'XXL';
  if (s === '3XL') return '3XL';
  if (s === 'XXXXL') return '4XL';
  return s;
}

export function extractSizeTokens(text) {
  const s = toSimplified(toHalf(String(text || ''))).toUpperCase();
  const sizes = [];
  const re = /(?:^|[^A-Z0-9])((?:[2-9]XL|XXL|XXXL|XL|XXS|XS)|(?<![A-Z])([SML])(?![A-Z0-9]))(?:号|码)?(?=$|[^A-Z0-9])/g;
  let m;
  while ((m = re.exec(s))) sizes.push(canonSize(m[1] || m[2]));
  const dim = s.match(/(\d+(?:\.\d+)?)\s*[*X×]\s*(\d+(?:\.\d+)?)/);
  if (dim) sizes.push(`${dim[1]}*${dim[2]}`);
  const meter = s.match(/(\d+(?:\.\d+)?)\s*米\s*[X×*]\s*(\d+(?:\.\d+)?)\s*米/);
  if (meter) sizes.push(`${meter[1]}*${meter[2]}`);
  const inch = s.match(/(\d+)\s*(?:吋|寸)/);
  if (inch) sizes.push(`${inch[1]}寸`);
  return [...new Set(sizes)];
}

function skuHasSize(skuText, size) {
  const sku = toSimplified(toHalf(decodeHtml(skuText))).toUpperCase().replace(/2XL/g, 'XXL');
  const want = canonSize(size);
  if (/^\d+(?:\.\d+)?\*\d+(?:\.\d+)?$/.test(want)) {
    const [a, b] = want.split('*');
    const compact = sku.replace(/\s+/g, '');
    return compact.includes(`${a}*${b}`)
      || compact.includes(`${a}X${b}`)
      || compact.includes(`${a}×${b}`)
      || new RegExp(`边长${a}.*高${b}`).test(compact)
      || compact.includes(`${a}米X${b}米`)
      || compact.includes(`${a}米*${b}米`);
  }
  if (/^\d+寸$/.test(want)) return sku.includes(want) || sku.includes(want.replace('寸', '吋'));
  const token = want.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^A-Z0-9])${token}(?:码|号)?(?:$|[^A-Z0-9])`).test(sku);
}

function colorTokens(text) {
  const s = toSimplified(toHalf(decodeHtml(text)));
  const vocab = ['云朵白', '陨石灰', '曜石黑', '奶酪色', '牛仔蓝', '宝蓝', '天蓝', '蓝绿', '军绿', '丛林绿', '墨绿', '浅灰', '深灰', '卡其', '米色', '驼色', '香芋红', '枣红', '奶茶', '黑色', '白色', '灰色', '红色', '蓝色', '绿色', '黄色', '粉色', '棕色', '紫色', '橙色', '橘色', '桔色', '银色', '金色', '黑', '白', '灰', '红', '蓝', '绿', '橙', '银', '金', '黄', '粉', '棕', '紫'];
  const found = [];
  let rest = s;
  for (const word of vocab) {
    if (rest.includes(word)) {
      found.push(word);
      rest = rest.split(word).join(' ');
    }
  }
  return [...new Set(found)];
}

function skuHasColor(skuText, color) {
  const sku = toSimplified(decodeHtml(skuText));
  const c = toSimplified(color);
  if (!c) return false;
  if (c.length >= 2 && sku.includes(c)) return true;
  if (c.length === 1) {
    const axes = axes1688(skuText).map((a) => toSimplified(a));
    if (axes.some((a) => a === c || a === c + '色' || a.endsWith(c) || a.includes(c + '色'))) return true;
  }
  if ((c === '军绿' || c === '丛林绿' || c === '軍綠') && /绿色/.test(sku) && !/军绿|丛林绿/.test(sku)) return true;
  if ((c === '橘' || c === '桔' || c === '橙' || c === '橘色' || c === '桔色' || c === '橙色') && /[橘桔橙]/.test(sku)) return true;
  if (c === '云朵白' && (sku.includes('白色') || sku.includes('白'))) return true;
  if ((c === '陨石灰' || c === '陨石') && /深灰|灰色/.test(sku)) return true;
  if ((c === '曜石黑' || c === '曜石') && /黑色/.test(sku)) return true;
  if ((c === '奶茶' || c === '奶酪' || c === '奶酪色') && /奶酪/.test(sku)) return true;
  if (c.length === 1) {
    const withSe = c + '色';
    if (sku.includes(withSe)) return true;
  }
  return false;
}

function hintBlob(hints = {}) {
  const style = String(hints.style || '').trim();
  const size = String(hints.size || '').trim();
  const name = String(hints.name || '').trim();
  const usable = (v) => v && !/^f$/i.test(v);
  return [usable(style) ? style : '', usable(size) ? size : '', name].filter(Boolean).join(' ');
}

function pick(list, how) {
  if (list.length === 1) return { ...list[0], how };
  if (list.length > 1) return { ambiguous: list, how };
  return null;
}

function disambiguate(cands, hints, how) {
  if (!cands || !cands.length) return null;
  if (cands.length === 1) return { ...cands[0], how };
  const blob = hintBlob(hints);
  if (!blob) return { ambiguous: cands, how };
  let filtered = cands;
  const sizes = extractSizeTokens(blob);
  if (sizes.length) {
    const next = filtered.filter((s) => sizes.some((sz) => skuHasSize(s.specText, sz)));
    if (next.length) filtered = next;
  }
  const colors = colorTokens(blob);
  if (filtered.length > 1 && colors.length) {
    const next = filtered.filter((s) => colors.some((c) => skuHasColor(s.specText, c)));
    if (next.length === 1) filtered = next;
    else if (next.length > 1) {
      const exact = next.filter((s) => colors.some((c) => toSimplified(decodeHtml(s.specText)).includes(c) && c.length >= 2));
      if (exact.length === 1) filtered = exact;
      else filtered = next;
    }
  }
  if (filtered.length === 1) return { ...filtered[0], how: `${how}＋樣式尺寸` };
  return { ambiguous: filtered, how };
}

function matchByHints(offer, hints) {
  const blob = hintBlob(hints);
  if (!blob) return null;
  const sizes = extractSizeTokens(blob);
  const colors = colorTokens(blob);
  if (!sizes.length && !colors.length) return null;

  let cands = offer.skus.slice();
  if (colors.length) {
    const axisExact = cands.filter((s) => colors.some((c) => c.length >= 2 && axes1688(s.specText).some((a) => {
      const axis = toSimplified(a);
      return axis === c || axis === c.replace(/色$/, '') || axis + '色' === c;
    })));
    const exact = cands.filter((s) => colors.some((c) => c.length >= 2 && toSimplified(decodeHtml(s.specText)).includes(c)));
    const loose = cands.filter((s) => colors.some((c) => skuHasColor(s.specText, c)));
    if (axisExact.length) cands = axisExact;
    else if (exact.length) cands = exact;
    else if (loose.length) cands = loose;
    else return null;
  }
  const multi = offer.skus.some((s) => axes1688(s.specText).length > 1);
  if (sizes.length) {
    const next = cands.filter((s) => sizes.some((sz) => skuHasSize(s.specText, sz)));
    if (!next.length) return null;
    cands = next;
  } else if (multi) {
    if (cands.length === 1 && colors.length) return { ...cands[0], how: '樣式／尺寸／品名輔助' };
    return cands.length > 1 ? { ambiguous: cands, how: '樣式／尺寸／品名輔助' } : null;
  }
  if (cands.length === 1) return { ...cands[0], how: '樣式／尺寸／品名輔助' };
  if (cands.length > 1) return { ambiguous: cands, how: '樣式／尺寸／品名輔助' };
  return null;
}

function sameFirstAxis(offer, sku) {
  const first = compact1688(firstAxis1688(sku.specText) || sku.specText);
  return offer.skus.filter((s) => compact1688(firstAxis1688(s.specText) || s.specText) === first);
}

export function match1688Sku(specText, offer, hints = {}) {
  if (!offer || !Array.isArray(offer.skus) || !offer.skus.length) return null;
  const cleaned = stripPurchaseNotes(specText);
  if (offer.skus.length === 1 && !norm1688(cleaned)) {
    const only = offer.skus[0];
    const blob = hintBlob(hints);
    if (blob) {
      const sizes = extractSizeTokens(blob);
      const colors = colorTokens(blob);
      if (sizes.length && !sizes.some((sz) => skuHasSize(only.specText, sz))) return null;
      if (colors.length && !colors.some((c) => skuHasColor(only.specText, c))) return null;
    }
    return { ...only, how: '單一規格自動採用' };
  }

  const tryMatch = (text) => {
    const target = norm1688(text);
    if (!target) return null;
    const looseT = loose1688(text);
    const compactT = compact1688(text);
    const ambiguous = [];
    const take = (list, how) => {
      const hit = pick(list, how);
      if (hit && hit.ambiguous) {
        const d = disambiguate(hit.ambiguous, hints, how);
        if (d && !d.ambiguous) return d;
        if (d && d.ambiguous && !ambiguous.length) ambiguous.push(...d.ambiguous);
        return null;
      }
      if (hit && axes1688(hit.specText).length > 1) {
        const same = sameFirstAxis(offer, hit);
        if (same.length > 1 && (how === '第一軸完全相同' || how === '繁簡／符號差異' || how.startsWith('料號'))) {
          const d = disambiguate(same, hints, how);
          if (d && !d.ambiguous) return d;
          if (!ambiguous.length) ambiguous.push(...same);
          return null;
        }
      }
      return hit;
    };

    const hit =
      take(offer.skus.filter((s) => norm1688(firstAxis1688(s.specText) || s.specText) === target), '第一軸完全相同')
      || take(offer.skus.filter((s) => norm1688(decodeHtml(s.specText).replace(/[>;]/g, '')) === target || compact1688(s.specText) === compactT), '整串完全相同')
      || take(offer.skus.filter((s) => axes1688(s.specText).some((a) => norm1688(a) === target)), '某一軸完全相同')
      || take(offer.skus.filter((s) => loose1688(firstAxis1688(s.specText) || s.specText) === looseT), '繁簡／符號差異')
      || take(offer.skus.filter((s) => axes1688(s.specText).some((a) => loose1688(a) === looseT)), '繁簡／符號差異（非第一軸）')
      || take(offer.skus.filter((s) => compact1688(s.specText) === compactT), '多軸串接相同')
      || take(offer.skus.filter((s) => {
        const ax = axes1688(s.specText);
        return ax.length > 1 && ax.every((a) => compactT.includes(compact1688(a)) && compact1688(a).length >= 2);
      }), '多軸皆相符')
      || take(offer.skus.filter((s) => compactT.length >= 3 && compact1688(s.specText).includes(compactT)), '包含')
      || take(offer.skus.filter((s) => {
        const skuC = compact1688(s.specText);
        return skuC.length >= 4 && compactT.includes(skuC);
      }), '料號包含規格');
    if (hit) return hit;
    if (ambiguous.length > 1) {
      const refined = refineByVendorTokens(ambiguous, text);
      if (refined) return refined;
    }
    return ambiguous.length ? { ambiguous } : null;
  };

  let hit = tryMatch(cleaned || specText);
  if (hit && !hit.ambiguous) {
    if (cleaned && cleaned !== String(specText || '').trim() && !String(hit.how).includes('備註')) {
      hit = { ...hit, how: `${hit.how}（已略過採購備註）` };
    }
    return hit;
  }

  if (!norm1688(cleaned)) {
    const byHint = matchByHints(offer, hints);
    if (byHint) return byHint;
  } else if (hit && hit.ambiguous) {
    const d = disambiguate(hit.ambiguous, hints, hit.how || '規格');
    if (d && !d.ambiguous) return d;
    if (d && d.ambiguous) hit = d;
  }

  const dimHit = matchByDimension(cleaned || specText, offer);
  if (dimHit) return dimHit;

  const tokenHit = matchBySharedTokens(cleaned || specText, offer);
  if (tokenHit) return tokenHit;

  const looseT = loose1688(cleaned || specText);
  if (looseT) {
    const scored = offer.skus.map((s) => ({
      s,
      score: Math.max(
        sim1688(looseT, loose1688(firstAxis1688(s.specText) || s.specText)),
        sim1688(compact1688(cleaned || specText), compact1688(s.specText)),
      ),
    })).sort((a, b) => b.score - a.score);
    const [best, second] = scored;
    if (best && best.score >= 0.72 && (!second || best.score - second.score >= 0.08)) {
      const same = sameFirstAxis(offer, best.s);
      if (axes1688(best.s.specText).length > 1 && same.length > 1) {
        const d = disambiguate(same, hints, `相似度 ${(best.score * 100).toFixed(0)}%`);
        if (d && !d.ambiguous) return d;
        return { ambiguous: same };
      }
      return { ...best.s, how: `相似度 ${(best.score * 100).toFixed(0)}%`, score: best.score };
    }
  }
  return hit && hit.ambiguous ? hit : null;
}

function matchByDimension(text, offer) {
  const dims = extractSizeTokens(text);
  if (!dims.length) return null;
  let hits = offer.skus.filter((s) => dims.some((d) => skuHasSize(s.specText, d)));
  const colors = colorTokens(text);
  if (colors.length) {
    const colored = hits.filter((s) => colors.some((c) => skuHasColor(s.specText, c)));
    if (!colored.length) return null;
    hits = colored;
  }
  if (hits.length === 1) return { ...hits[0], how: '尺寸唯一相符' };
  if (hits.length > 1) return { ambiguous: hits, how: '尺寸相符多筆' };
  return null;
}

function matchBySharedTokens(text, offer) {
  const vendor = compact1688(text);
  if (!vendor || vendor.length < 4) return null;
  const colors = colorTokens(text);
  const caps = [...vendor.matchAll(/\d{3,5}毫安|\d+l|\d+cm/g)].map((m) => m[0]);
  if (!colors.length && !caps.length) return null;
  const hits = offer.skus.filter((s) => {
    const sku = compact1688(s.specText);
    const colorOk = !colors.length || colors.some((c) => skuHasColor(s.specText, c));
    const capOk = !caps.length || caps.every((c) => sku.includes(c));
    return colorOk && capOk;
  });
  if (hits.length === 1) return { ...hits[0], how: '顏色／容量唯一相符' };
  return null;
}

export const EXACT_1688 = ['第一軸完全相同', '整串完全相同', '多軸串接相同', '多軸皆相符'];
