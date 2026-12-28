// 1688 料號／網址解析：前端 index.html 與 tools/1688-cart-add.mjs 必須維持同一套規則。

export const SHORTLINK_HOSTS = new Set([
  'lihi1.com', 'lihi2.com', 'lihi2.cc', 'lihi3.com', 'lihi.cc', 'lihi.io',
  'qr.1688.com',
  'myppt.cc',
  'pse.is',
  'reurl.cc', 'ppt.cc', 'bit.ly', 'tinyurl.com', 'picsee.io', 'pse.is',
]);

export const DEST_HOSTS = [
  '1688.com', 'taobao.com', 'tmall.com', 'tb.cn', 'shopee.tw', 'shopee.com',
];

const TYPO_HOSTS = {
  'detial.1688.com': 'detail.1688.com',
  'detai.1688.com': 'detail.1688.com',
  'detall.1688.com': 'detail.1688.com',
  'detail.1688.com.cn': 'detail.1688.com',
};

const URL_STOP = /[^\s"'<>，。、；：！？）》」』】\u4e00-\u9fff]+/;

export function stripUrlTail(url) {
  return String(url || '')
    .replace(/[，。、；：！？）》」』】]+$/g, '')
    .replace(/[)\].,;:]+$/g, '')
    .trim();
}

export function ensureHttp(url) {
  const s = String(url || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s;
  if (/^(?:detail|detial|detai|m|qr)\.1688\.com\//i.test(s)) return 'https://' + s;
  if (/^(?:item\.taobao\.com|detail\.tmall\.com|e\.tb\.cn)\//i.test(s)) return 'https://' + s;
  if (/^(?:lihi\d?\.com|lihi2\.cc|myppt\.cc|pse\.is)\//i.test(s)) return 'https://' + s;
  return s;
}

export function normalizeUrl(raw) {
  let s = stripUrlTail(ensureHttp(raw));
  if (!s) return '';
  try {
    const u = new URL(s);
    const host = u.hostname.toLowerCase();
    if (TYPO_HOSTS[host]) u.hostname = TYPO_HOSTS[host];
    return u.toString();
  } catch {
    return s;
  }
}

export function hostOf(url) {
  try { return new URL(normalizeUrl(url)).hostname.toLowerCase(); }
  catch { return ''; }
}

export function isShortlinkHost(host) {
  const h = String(host || '').toLowerCase();
  if (SHORTLINK_HOSTS.has(h)) return true;
  return /^lihi\d*\.(com|cc|io)$/.test(h);
}

export function isAllowedRedirectHost(host) {
  const h = String(host || '').toLowerCase();
  if (!h || h === 'localhost' || h.endsWith('.local')) return false;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) return false;
  if (isShortlinkHost(h)) return true;
  return DEST_HOSTS.some((d) => h === d || h.endsWith('.' + d));
}

export function extractOfferId(url) {
  const u = normalizeUrl(url);
  if (!u) return '';
  const patterns = [
    /(?:detail\.)?1688\.com\/offer\/(\d+)/i,
    /1688\.com\/buyer\/offerdetail\/(\d+)/i,
    /[?&]offerId=(\d+)/i,
    /1688\.com\/[^?\s]*?(\d{9,14})(?:\.html?)?/i,
  ];
  for (const re of patterns) {
    const m = u.match(re);
    if (m) return m[1];
  }
  return '';
}

export function extractUrlFromText(raw) {
  const text = String(raw || '').replace(/<br\s*\/?>/gi, '\n');
  const withProto = text.match(new RegExp('https?:\\/\\/' + URL_STOP.source, 'i'));
  if (withProto) return stripUrlTail(withProto[0]);
  const bare = text.match(/(?:detail|detial|detai)\.1688\.com\/[^\s"'<>，。、；：！？\u4e00-\u9fff]+/i)
    || text.match(/(?:item\.taobao\.com|detail\.tmall\.com)\/[^\s"'<>，。、；：！？\u4e00-\u9fff]+/i)
    || text.match(/(?:lihi\d?\.com|lihi2\.cc|qr\.1688\.com|myppt\.cc|pse\.is)\/[^\s"'<>，。、；：！？\u4e00-\u9fff]+/i);
  return bare ? stripUrlTail(bare[0]) : '';
}

export function classifyUrl(url) {
  const normalized = normalizeUrl(url);
  if (!normalized) return { kind: 'none', url: '' };
  let host = '';
  try { host = new URL(normalized).hostname.toLowerCase(); }
  catch { return { kind: 'invalid', url: normalized }; }

  if (host === 'e.tb.cn' || /(^|\.)taobao\.com$/.test(host) || /(^|\.)tmall\.com$/.test(host) || host === 'tb.cn') {
    return { kind: 'taobao', url: normalized, host };
  }
  if (isShortlinkHost(host)) {
    return { kind: 'short', url: normalized, host };
  }
  if (host === 'detail.1688.com' || host.endsWith('.1688.com')) {
    const offerId = extractOfferId(normalized);
    if (offerId) return { kind: '1688', url: normalized, host, offerId };
    return { kind: '1688-incomplete', url: normalized, host };
  }
  return { kind: 'other', url: normalized, host };
}

function lookupShort(shortLinks, url, original) {
  if (!shortLinks || !url) return '';
  const keys = [
    url, original,
    url.split('?')[0],
    String(original || '').split('?')[0],
    url.replace(/\/$/, ''),
  ].filter(Boolean);
  for (const k of keys) {
    if (shortLinks[k]) return String(shortLinks[k]);
  }
  return '';
}

export function parseVendorCode(raw, shortLinks) {
  const text = String(raw || '').replace(/<br\s*\/?>/gi, '\n');
  const extracted = extractUrlFromText(text);
  const url = extracted ? normalizeUrl(extracted) : '';
  const specText = (extracted
    ? text.replace(extracted, '').replace(/\n/g, ' ').trim()
    : text.replace(/\n/g, ' ').trim())
    .replace(/&gt;/gi, '>')
    .replace(/&lt;/gi, '<')
    .replace(/&amp;/gi, '&')
    .replace(/^<([^>]+)>$/, '$1')
    .replace(/\s+/g, ' ')
    .trim();

  const info = url ? classifyUrl(url) : { kind: 'none', url: '' };
  let offerId = info.offerId || extractOfferId(url);
  if (!offerId) offerId = lookupShort(shortLinks, url, extracted);

  const warnings = [];
  if (extracted && /detial\.1688\.com/i.test(extracted)) warnings.push('網址網域拼成 detial.1688.com，已更正為 detail.1688.com');
  if (info.kind === '1688-incomplete') warnings.push('1688 網址不完整，解不出 offer');
  if (info.kind === 'short' && !offerId) warnings.push('短網址尚未展開或未收錄對照表');
  if (info.kind === 'taobao') warnings.push('這是淘寶／天貓連結，不是 1688');
  if (extracted && extracted !== url && info.kind === '1688') warnings.push('網址已正規化');

  return {
    specText,
    url,
    rawUrl: extracted,
    offerId,
    nonAli: info.kind === 'taobao',
    kind: info.kind,
    warnings,
  };
}

export function vendorCodeWarnings(raw, shortLinks) {
  const parsed = parseVendorCode(raw, shortLinks);
  const warnings = [...parsed.warnings];
  if (!parsed.specText && !parsed.url) return warnings;
  if (parsed.url && parsed.kind === 'other') warnings.push('料號網址不是可辨識的 1688／短網址');
  if (parsed.url && /lihi2\.c$/i.test(parsed.rawUrl || '')) warnings.push('短網址被截斷');
  return [...new Set(warnings)];
}

export function offerIdFromHtml(html) {
  const text = String(html || '');
  const m = text.match(/offer\/(\d{8,14})/)
    || text.match(/offerId["'\s:=]+(\d{8,14})/i)
    || text.match(/[?&]offerId=(\d{8,14})/);
  return m ? m[1] : '';
}

export async function resolveShortlink(inputUrl, opts = {}) {
  const timeoutMs = opts.timeoutMs || 8000;
  const maxHops = opts.maxHops || 6;
  const fetchImpl = opts.fetchImpl || fetch;
  let current = normalizeUrl(inputUrl);
  const hops = [];

  const startHost = hostOf(current);
  if (!isShortlinkHost(startHost) && classifyUrl(current).kind !== 'short') {
    const direct = extractOfferId(current);
    return { ok: !!direct, url: current, finalUrl: current, offerId: direct, hops, kind: classifyUrl(current).kind };
  }

  for (let i = 0; i < maxHops; i++) {
    const host = hostOf(current);
    if (!isAllowedRedirectHost(host)) {
      return { ok: false, url: inputUrl, finalUrl: current, offerId: '', hops, error: '轉址目標不在允許清單', kind: 'blocked' };
    }
    hops.push(current);

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      let res;
      try {
        res = await fetchImpl(current, {
          method: 'GET',
          redirect: 'manual',
          signal: ctrl.signal,
          headers: {
            'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
            Accept: 'text/html,application/xhtml+xml',
          },
        });
      } catch (e) {
        const aborted = e && (e.name === 'AbortError' || /abort/i.test(String(e.message || e)));
        return { ok: false, url: inputUrl, finalUrl: current, offerId: '', hops, error: aborted ? '短網址展開逾時' : String(e.message || e), kind: 'error' };
      }

      const loc = res.headers.get('location');
      if (loc && res.status >= 300 && res.status < 400) {
        current = normalizeUrl(new URL(loc, current).toString());
        const offerId = extractOfferId(current);
        if (offerId) {
          return { ok: true, url: inputUrl, finalUrl: current, offerId, hops, kind: '1688' };
        }
        continue;
      }

      const finalUrl = normalizeUrl(res.url || current);
      let offerId = extractOfferId(finalUrl);
      let body = '';
      if (!offerId) {
        try { body = await res.text(); }
        catch (e) {
          const aborted = e && (e.name === 'AbortError' || /abort/i.test(String(e.message || e)));
          if (aborted) return { ok: false, url: inputUrl, finalUrl, offerId: '', hops, error: '短網址展開逾時', kind: 'error' };
          body = '';
        }
        offerId = extractOfferId(body) || offerIdFromHtml(body);
      }
      const kind = classifyUrl(finalUrl).kind;
      if (offerId) return { ok: true, url: inputUrl, finalUrl, offerId, hops, kind: '1688' };
      if (kind === 'taobao') return { ok: false, url: inputUrl, finalUrl, offerId: '', hops, kind: 'taobao', error: '短網址轉到淘寶／天貓' };
      if (/shopee\./i.test(finalUrl)) return { ok: false, url: inputUrl, finalUrl, offerId: '', hops, kind: 'shopee', error: '短網址轉到蝦皮' };
      return { ok: false, url: inputUrl, finalUrl, offerId: '', hops, kind: kind || 'unresolved', error: '展開後找不到 1688 offer' };
    } finally {
      clearTimeout(timer);
    }
  }

  return { ok: false, url: inputUrl, finalUrl: current, offerId: '', hops, error: '轉址次數過多', kind: 'too-many-redirects' };
}

export { stripSpecNotes, stripPurchaseNotes } from './match-1688.js';
