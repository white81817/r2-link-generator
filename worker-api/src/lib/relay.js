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

  // relay 可能直接回傳目標 JSON，或包成 { status, body }
  if (data && typeof data === 'object' && data.body !== undefined && data.status !== undefined && data.code === undefined) {
    const inner = typeof data.body === 'string'
      ? (() => { try { return JSON.parse(data.body); } catch { return { raw: data.body }; } })()
      : data.body;
    const status = Number(data.status) || relayRes.status;
    return { ok: relayRes.ok && status < 400, status, data: inner };
  }
  return { ok: relayRes.ok, status: relayRes.status, data };
}
