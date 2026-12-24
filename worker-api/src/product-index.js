// 共用商品庫的清單／品項索引／發號，全部經過這個 Durable Object 序列化，
// 避免 KV 讀改寫在併發時互相覆蓋。

const LIST_KEY = 'product:list';
const ITEMS_KEY = 'product:items';
const SEQ_KEY = 'codeseq:all';
const CODE_RE = /^(SH|CF)([01]S)(\d{4})/;
const CHUNK = 80_000;

async function storagePutJson(storage, key, value) {
  const s = JSON.stringify(value);
  const n = Math.max(1, Math.ceil(s.length / CHUNK));
  const payload = { [`${key}:n`]: n };
  for (let i = 0; i < n; i++) payload[`${key}:${i}`] = s.slice(i * CHUNK, (i + 1) * CHUNK);
  await storage.put(payload);
}

async function storageGetJson(storage, key, fallback) {
  const n = await storage.get(`${key}:n`);
  if (!n) return fallback;
  let s = '';
  for (let i = 0; i < n; i++) s += (await storage.get(`${key}:${i}`)) || '';
  try { return JSON.parse(s); } catch { return fallback; }
}

export class ProductIndex {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.list = [];
    this.items = {};
    this.seq = {};
    this.ready = ctx.blockConcurrencyWhile(() => this.load());
  }

  async load() {
    const storedList = await storageGetJson(this.ctx.storage, 'list', null);
    if (storedList) {
      this.list = storedList;
      this.items = await storageGetJson(this.ctx.storage, 'items', {});
      this.seq = await storageGetJson(this.ctx.storage, 'seq', {});
      return;
    }
    const [listRaw, itemsRaw, seqRaw] = await Promise.all([
      this.env.CACHE.get(LIST_KEY),
      this.env.CACHE.get(ITEMS_KEY),
      this.env.CACHE.get(SEQ_KEY),
    ]);
    this.list = listRaw ? JSON.parse(listRaw) : [];
    this.items = itemsRaw ? JSON.parse(itemsRaw) : {};
    this.seq = seqRaw ? JSON.parse(seqRaw) : {};
    await this.persist();
  }

  async persist() {
    await Promise.all([
      storagePutJson(this.ctx.storage, 'list', this.list),
      storagePutJson(this.ctx.storage, 'items', this.items),
      storagePutJson(this.ctx.storage, 'seq', this.seq),
      this.env.CACHE.put(LIST_KEY, JSON.stringify(this.list)),
      this.env.CACHE.put(ITEMS_KEY, JSON.stringify(this.items)),
      this.env.CACHE.put(SEQ_KEY, JSON.stringify(this.seq)),
    ]);
  }

  mergeItems(code, entries) {
    for (const k of Object.keys(this.items)) {
      if (this.items[k] && this.items[k].code === code) delete this.items[k];
    }
    (entries || []).forEach((e) => {
      this.items[e.barcode || `${code}#${e.idx}`] = e;
    });
  }

  upsertSummary(summary) {
    const at = this.list.findIndex((x) => x.code === summary.code);
    if (at >= 0) this.list[at] = summary;
    else this.list.unshift(summary);
  }

  async fetch(request) {
    await this.ready;
    const url = new URL(request.url);
    const path = url.pathname;
    const body = request.method === 'GET' ? {} : await request.json().catch(() => ({}));

    if (path === '/list') return Response.json({ list: this.list });
    if (path === '/items') return Response.json({ items: this.items, count: Object.keys(this.items).length });
    if (path === '/seq') return Response.json({ seq: this.seq });

    if (path === '/upsert') {
      const { code, summary, entries } = body;
      this.upsertSummary(summary);
      this.mergeItems(code, entries);
      await this.persist();
      return Response.json({ ok: true });
    }

    if (path === '/bulk') {
      for (const rec of body.records || []) {
        this.upsertSummary(rec.summary);
        this.mergeItems(rec.code, rec.entries);
      }
      await this.persist();
      return Response.json({ ok: true });
    }

    if (path === '/delete') {
      const code = body.code;
      this.list = this.list.filter((x) => x.code !== code);
      for (const k of Object.keys(this.items)) {
        if (this.items[k] && this.items[k].code === code) delete this.items[k];
      }
      await this.persist();
      return Response.json({ ok: true });
    }

    if (path === '/rebuild') {
      this.list = Array.isArray(body.list) ? body.list : [];
      this.items = body.items && typeof body.items === 'object' ? body.items : {};
      await this.persist();
      return Response.json({ ok: true, count: this.list.length, items: Object.keys(this.items).length });
    }

    if (path === '/touch') {
      const set = new Set(body.codes || []);
      this.list.forEach((x) => {
        if (set.has(x.code)) {
          x.updatedAt = body.now;
          x.updatedBy = body.updatedBy;
        }
      });
      for (const rec of body.records || []) {
        this.mergeItems(rec.code, rec.entries);
      }
      await this.persist();
      return Response.json({ ok: true });
    }

    if (path === '/baseline') {
      let matched = 0;
      const unmatched = [];
      for (const c0 of body.codes || []) {
        const m = CODE_RE.exec(String(c0 || '').trim().toUpperCase());
        if (!m) { if (unmatched.length < 50) unmatched.push(String(c0)); continue; }
        matched++;
        const prefix = m[1] + m[2];
        const n = parseInt(m[3], 10);
        if (!(prefix in this.seq) || n > this.seq[prefix]) this.seq[prefix] = n;
      }
      await this.persist();
      return Response.json({ ok: true, seq: this.seq, matched, unmatchedCount: (body.codes || []).length - matched, unmatched });
    }

    if (path === '/next-codes') {
      const warehouse = String(body.warehouse || '').toUpperCase();
      const size = String(body.size || '').toUpperCase();
      const count = Math.min(Math.max(parseInt(body.count || 1, 10) || 1, 1), 50);
      const prefix = warehouse + size;
      const used = new Set();
      let maxInList = 0;
      for (const it of this.list) {
        const m = CODE_RE.exec(String(it.code || '').toUpperCase());
        if (!m || m[1] + m[2] !== prefix) continue;
        used.add(parseInt(m[3], 10));
        maxInList = Math.max(maxInList, parseInt(m[3], 10));
      }
      let n = Math.max(this.seq[prefix] || 0, maxInList);
      const codes = [];
      while (codes.length < count) {
        n++;
        if (n > 9999) return Response.json({ error: `${prefix} 的四位流水號已用到 9999，無法再發號` }, { status: 409 });
        if (used.has(n)) continue;
        codes.push(prefix + String(n).padStart(4, '0') + '00');
      }
      this.seq[prefix] = n;
      await this.persist();
      return Response.json({ ok: true, codes, prefix, next: n });
    }

    return Response.json({ error: 'unknown path' }, { status: 404 });
  }
}
