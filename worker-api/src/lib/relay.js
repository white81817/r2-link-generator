// 固定 IP 轉發。酷澎／momo／mo+ 會把來源 IP 列入白名單（201.79.109.43），
// Worker 動態出口不能直接打這些平台。

export const RELAY_URL = 'https://relay.migee.io/agent/proxy';

export function relayConfigured(env) {
  return Boolean(env && env.RELAY_TOKEN);
}

export async function relayProxy(env, { url, method = 'GET', headers = {}, body = '' }, fetchImpl) {
  if (!relayConfigured(env)) {
    return { ok: false, disabled: true, status: 503, error: 'RELAY_TOKEN 尚未設定', data: null };
  }
  const fetchFn = fetchImpl || fetch;
  const relayRes = await fetchFn(RELAY_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${env.RELAY_TOKEN}`,
    },
    body: JSON.stringify({
      url,
      method,
      headers,
      body: body == null ? '' : body,
    }),
  });
  const text = await relayRes.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }

  // 實測 relay 回傳 { status, headers, body }，body 是 JSON 字串。
  if (data && typeof data === 'object' && data.body !== undefined && data.status !== undefined && data.code === undefined) {
    const status = Number(data.status) || relayRes.status;
    if (typeof data.body === 'string') {
      const text = data.body;
      try {
        const inner = JSON.parse(text);
        return { ok: relayRes.ok && status < 400, status, data: inner };
      } catch {
        return {
          ok: false,
          status: status || 502,
          error: looksLikeHtml(text) ? '平台回應是 HTML，不是 JSON' : '平台回應不是 JSON',
          data: { raw: text },
          html: looksLikeHtml(text),
        };
      }
    }
    return { ok: relayRes.ok && status < 400, status, data: data.body };
  }
  if (typeof data === 'string' && looksLikeHtml(data)) {
    return { ok: false, status: relayRes.status || 502, error: '平台回應是 HTML，不是 JSON', data: { raw: data }, html: true };
  }
  return { ok: relayRes.ok, status: relayRes.status, data };
}

export function looksLikeHtml(text) {
  const value = String(text || '');
  return /^\s*</.test(value) || /access denied/i.test(value) || /<html[\s>]/i.test(value);
}
