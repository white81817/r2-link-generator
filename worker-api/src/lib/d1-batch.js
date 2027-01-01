// D1 batch 一次算一個 subrequest。逐筆 prepare().run() 在數千筆訂單時會把 Worker 拖過時限。

const DEFAULT_CHUNK = 40;

export async function runD1Batch(db, statements, chunkSize = DEFAULT_CHUNK) {
  const list = (statements || []).filter(Boolean);
  if (!list.length) return [];
  const size = Math.max(1, chunkSize);
  const out = [];
  for (let i = 0; i < list.length; i += size) {
    const part = await db.batch(list.slice(i, i + size));
    if (Array.isArray(part)) out.push(...part);
  }
  return out;
}

export function chunkIds(ids, size = 80) {
  const list = [...new Set((ids || []).map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0))];
  const chunks = [];
  for (let i = 0; i < list.length; i += size) chunks.push(list.slice(i, i + size));
  return chunks;
}
