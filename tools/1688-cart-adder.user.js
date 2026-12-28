// ==UserScript==
// @name         didibox → 1688 批次加入進貨車（分批+自動隔離失敗）
// @namespace    didibox
// @version      2.1
// @description  分批呼叫 1688 addCargo，單批失敗自動逐筆重試隔離，不中斷整張採購單。下單與付款仍為人工。
// @match        https://detail.1688.com/offer/*
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @connect      didibox-api.adam-061.workers.dev
// ==/UserScript==

/* 為什麼需要這支腳本：
 * didibox.cc 是跨網域，拿不到 1688 的登入 cookie，所以 addCargo 不能從那邊打。
 * 這支腳本跑在 1688 自己的頁面上，直接用頁面的 lib.mtop 送出，簽章與 cookie 都由網站處理。
 *
 * 踩過的坑（見 CLAUDE.md）：
 *  - Tampermonkey 在隔離沙箱裡，要用 unsafeWindow 才看得到 1688 掛的 lib.mtop
 *  - 跨網域請求要用 GM_xmlhttpRequest，不能用 fetch
 *
 * v2.0 改進（2026-12）：
 *  - 分批呼叫（預設每批 5 筆，間隔 600ms）避免觸發限流
 *  - 單批失敗自動逐筆重試，隔離錯誤的 SKU 不影響其他
 *  - 即時進度顯示（成功/失敗計數）
 *  - 完成後列出失敗明細與錯誤訊息
 */
(function () {
  'use strict';

  const API = 'https://didibox-api.adam-061.workers.dev';
  const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

  const CHUNK_SIZE = 5;
  const CHUNK_DELAY_MS = 600;
  const SINGLE_DELAY_MS = 400;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function escapeHtml(str) {
    if (str == null) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  const req = (method, path, body) => new Promise((resolve, reject) => {
    const token = GM_getValue('quoteToken', '');
    GM_xmlhttpRequest({
      method, url: API + path,
      headers: { 'Content-Type': 'application/json', 'X-Quote-Token': token },
      data: body ? JSON.stringify(body) : undefined,
      onload: (r) => {
        let data = {};
        try { data = JSON.parse(r.responseText); } catch {}
        r.status >= 200 && r.status < 300 ? resolve(data) : reject(new Error(data.error || `HTTP ${r.status}`));
      },
      onerror: () => reject(new Error('連線失敗')),
    });
  });

  function callAddCargo(items) {
    const goods = items.map((x) => ({
      specId: String(x.specId),
      offerId: Number(x.offerId),
      quantity: Number(x.quantity || 1),
      flow: 'general',
      ext: { sceneCode: '' },
    }));
    return W.lib.mtop.request({
      api: 'com.alibaba.china.buy.service.purchase.MtopPurchaseService.addCargo',
      v: '1.0',
      type: 'POST',
      dataType: 'originaljson',
      data: { client: 'pc', goodsParams: JSON.stringify(goods), purchaseType: '' },
    });
  }

  function isOk(res) {
    const r0 = (res && res.ret && res.ret[0]) || '';
    return /SUCCESS/i.test(r0);
  }

  function errText(res, err) {
    if (res && res.ret && res.ret.length) return res.ret.join(' | ');
    if (err && err.ret && err.ret.length) return err.ret.join(' | ');
    return (err && (err.message || String(err))) || JSON.stringify(res || 'unknown');
  }

  function createPanel() {
    const el = document.createElement('div');
    el.id = 'dbx-cart-panel';
    el.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;background:#fff;border:2px solid #f97316;'
      + 'border-radius:10px;padding:14px 16px;box-shadow:0 6px 24px rgba(0,0,0,.2);font-size:13px;width:360px;'
      + 'font-family:-apple-system,BlinkMacSystemFont,"PingFang TC",sans-serif;color:#111';
    document.body.appendChild(el);
    return el;
  }

  async function main() {
    if (!GM_getValue('quoteToken', '')) {
      const pw = prompt('第一次使用：請輸入 didibox 共用商品庫的通行碼');
      if (!pw) return;
      GM_setValue('quoteToken', pw.trim());
    }

    let plan;
    try {
      plan = await req('GET', '/api/1688/cart-plan');
    } catch (e) {
      if (/未授權/.test(e.message)) GM_setValue('quoteToken', '');
      return;
    }
    if (!plan || !plan.items || !plan.items.length) return;

    const items = plan.items;
    const totalQty = items.reduce((a, x) => a + Number(x.quantity || 1), 0);
    const done = plan.consumedAt;

    const el = createPanel();
    el.innerHTML = `
      <div style="font-weight:700;font-size:14px;margin-bottom:6px">didibox 批次加入進貨車 v2</div>
      <div style="color:#555;margin-bottom:10px">
        ${items.length} 個規格、共 ${totalQty} 件（每批 ${CHUNK_SIZE} 筆，失敗自動逐筆隔離）
        ${done ? '<br><span style="color:#ea580c">⚠ 這份計畫已加入過一次</span>' : ''}
      </div>
      <button id="dbx-run" style="background:#f97316;color:#fff;border:0;border-radius:6px;padding:8px 14px;cursor:pointer;font-weight:600">
        開始批次加入（${items.length}）</button>
      <button id="dbx-close" style="background:none;border:0;color:#999;cursor:pointer;margin-left:6px">關閉</button>
      <div id="dbx-status" style="margin-top:10px;color:#333;line-height:1.5;max-height:200px;overflow:auto"></div>`;

    el.querySelector('#dbx-close').onclick = () => el.remove();

    const btn = el.querySelector('#dbx-run');
    const status = el.querySelector('#dbx-status');

    btn.onclick = async () => {
      btn.disabled = true;
      btn.textContent = '加入中…';

      if (!W.lib || !W.lib.mtop) {
        status.innerHTML = '<span style="color:#dc2626">頁面還沒載入 lib.mtop，請重整後再試</span>';
        btn.disabled = false;
        btn.textContent = `開始批次加入（${items.length}）`;
        return;
      }

      const results = [];
      let okCount = 0;
      let failCount = 0;
      const startedAt = new Date().toISOString();

      for (let i = 0; i < items.length; i += CHUNK_SIZE) {
        const chunk = items.slice(i, i + CHUNK_SIZE);
        const processed = Math.min(i + chunk.length, items.length);
        status.textContent = `進度 ${processed} / ${items.length}（成功 ${okCount}、失敗 ${failCount}）…`;

        let chunkOk = false;
        try {
          const res = await callAddCargo(chunk);
          if (isOk(res)) {
            chunkOk = true;
            for (const item of chunk) {
              okCount++;
              results.push({
                offerId: item.offerId,
                specId: item.specId,
                quantity: item.quantity,
                label: item.label,
                ok: true,
                mode: 'batch',
                ret: res.ret,
              });
            }
          }
        } catch (e) {
          // fall through to 1-by-1 retry
        }

        if (!chunkOk) {
          for (const item of chunk) {
            await sleep(SINGLE_DELAY_MS);
            status.textContent = `進度 ${processed} / ${items.length}（成功 ${okCount}、失敗 ${failCount}）…[逐筆重試]`;
            try {
              const res = await callAddCargo([item]);
              if (isOk(res)) {
                okCount++;
                results.push({
                  offerId: item.offerId,
                  specId: item.specId,
                  quantity: item.quantity,
                  label: item.label,
                  ok: true,
                  mode: 'single',
                  ret: res.ret,
                });
              } else {
                failCount++;
                results.push({
                  offerId: item.offerId,
                  specId: item.specId,
                  quantity: item.quantity,
                  label: item.label,
                  ok: false,
                  mode: 'single',
                  error: errText(res),
                });
              }
            } catch (e) {
              failCount++;
              results.push({
                offerId: item.offerId,
                specId: item.specId,
                quantity: item.quantity,
                label: item.label,
                ok: false,
                mode: 'single',
                error: errText(null, e),
              });
            }
          }
        }

        if (i + CHUNK_SIZE < items.length) {
          await sleep(CHUNK_DELAY_MS);
        }
      }

      const finishedAt = new Date().toISOString();
      const failedItems = results.filter((r) => !r.ok);

      try {
        await req('PUT', '/api/1688/cart-plan', {
          result: failCount === 0 ? 'success' : `ok:${okCount},fail:${failCount}`,
          startedAt,
          finishedAt,
          okCount,
          failCount,
          results,
        });
      } catch {}

      btn.textContent = '執行完成';
      let html = `<div style="color:${failCount === 0 ? '#16a34a' : '#ea580c'};font-weight:700">
        ✓ 完成：成功 ${okCount} / ${items.length}，失敗 ${failCount}</div>
        <div style="margin-top:6px"><a href="https://cart.1688.com/cart.htm" target="_blank" style="color:#2563eb;text-decoration:underline">開啟進貨車確認</a></div>`;

      if (failedItems.length) {
        html += `<div style="margin-top:10px;padding-top:8px;border-top:1px solid #ddd">
          <div style="font-weight:600;color:#dc2626;margin-bottom:4px">失敗明細：</div>`;
        for (const f of failedItems) {
          const safeOfferId = escapeHtml(f.offerId);
          const safeLabel = f.label ? ` (${escapeHtml(f.label)})` : '';
          const safeError = escapeHtml(f.error || '未知錯誤');
          html += `<div style="font-size:12px;color:#666;margin-bottom:2px">
            offer ${safeOfferId}${safeLabel}: ${safeError}</div>`;
        }
        html += '</div>';
      }

      status.innerHTML = html;
    };
  }

  setTimeout(main, 3000);
})();
