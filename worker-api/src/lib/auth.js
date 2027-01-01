// 通行碼驗證。密碼只從 Worker secret / 環境變數讀取，不寫進程式碼。

export function validateQuoteToken(token, env) {
  if (!token) return null;
  if (env.QUOTE_ADMIN_PASSWORD && token === env.QUOTE_ADMIN_PASSWORD) return 'admin';
  if (env.QUOTE_PASSWORD && token === env.QUOTE_PASSWORD) return 'user';
  return null;
}

export function validateProductToken(token, env) {
  const quoteRole = validateQuoteToken(token, env);
  if (quoteRole) return quoteRole;
  for (const pm of ['Peter', 'Yuki', 'Kai', 'Patty']) {
    const pw = env['PW_' + pm.toUpperCase()];
    if (pw && token === pw) return 'user';
  }
  return null;
}

export function validateReviewerToken(token, env) {
  if (!token || !env.REVIEWER_PASSWORD) return null;
  if (token === env.REVIEWER_PASSWORD) return 'reviewer';
  return null;
}

// 商品／庫存／平台訂單的讀取：內部通行碼或審核唯讀帳號
export function validateCatalogReadToken(token, env) {
  return validateProductToken(token, env) || validateReviewerToken(token, env);
}

export function validateOwnerToken(token, env) {
  return validateQuoteToken(token, env) === 'admin' ? 'admin' : null;
}

export function validatePerfToken(token, env) {
  if (!token) return null;
  if (env.QUOTE_ADMIN_PASSWORD && token === env.QUOTE_ADMIN_PASSWORD) return { role: 'owner' };
  return null;
}
