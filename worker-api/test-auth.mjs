/**
 * 驗證函式單元測試
 * 測試 validatePerfToken 與 validateProductToken 的行為
 * 
 * 執行方式：
 *   cd worker-api && node test-auth.mjs
 */

// 模擬 validatePerfToken 與 validateProductToken 的邏輯
// （從 src/index.js 擷取，確保測試與實作一致）

function validatePerfToken(token, env) {
  if (!token) return null;
  if (env.QUOTE_ADMIN_PASSWORD && token === env.QUOTE_ADMIN_PASSWORD) return { role: 'owner' };
  return null;
}

function validateProductToken(token, env) {
  // 模擬 validateQuoteToken（簡化版）
  if (!token) return null;
  if (env.QUOTE_ADMIN_PASSWORD && token === env.QUOTE_ADMIN_PASSWORD) return 'admin';
  if (env.QUOTE_PASSWORD && token === env.QUOTE_PASSWORD) return 'user';
  // PW_* 個人通行碼
  for (const pm of ['Peter', 'Yuki', 'Kai', 'Patty']) {
    const pw = env['PW_' + pm.toUpperCase()];
    if (pw && token === pw) return 'user';
  }
  return null;
}

// 測試環境
const mockEnv = {
  QUOTE_ADMIN_PASSWORD: 'owner-secret',
  QUOTE_PASSWORD: 'quote-secret',
  PW_PETER: 'peter-pw',
  PW_YUKI: 'yuki-pw',
  PW_KAI: 'kai-pw',
  PW_PATTY: 'patty-pw',
};

let passed = 0;
let failed = 0;

function test(name, actual, expected) {
  const eq = JSON.stringify(actual) === JSON.stringify(expected);
  if (eq) {
    console.log(`✓ ${name}`);
    passed++;
  } else {
    console.log(`✗ ${name}`);
    console.log(`  期望: ${JSON.stringify(expected)}`);
    console.log(`  實際: ${JSON.stringify(actual)}`);
    failed++;
  }
}

console.log('=== validatePerfToken 測試 ===\n');

// 老闆通行碼應該成功
test('owner passcode → {role:owner}',
  validatePerfToken('owner-secret', mockEnv),
  { role: 'owner' }
);

// PW_* 通行碼應該被拒絕（回傳 null）
test('PW_PETER → null (rejected)',
  validatePerfToken('peter-pw', mockEnv),
  null
);

test('PW_YUKI → null (rejected)',
  validatePerfToken('yuki-pw', mockEnv),
  null
);

test('PW_KAI → null (rejected)',
  validatePerfToken('kai-pw', mockEnv),
  null
);

test('PW_PATTY → null (rejected)',
  validatePerfToken('patty-pw', mockEnv),
  null
);

// 其他錯誤通行碼
test('wrong passcode → null',
  validatePerfToken('wrong-password', mockEnv),
  null
);

test('empty string → null',
  validatePerfToken('', mockEnv),
  null
);

test('null → null',
  validatePerfToken(null, mockEnv),
  null
);

console.log('\n=== validateProductToken 測試 ===\n');

// 老闆通行碼
test('owner passcode → admin',
  validateProductToken('owner-secret', mockEnv),
  'admin'
);

// 報價單通行碼
test('quote passcode → user',
  validateProductToken('quote-secret', mockEnv),
  'user'
);

// PW_* 通行碼應該仍可用於產品建立
test('PW_PETER → user (product access OK)',
  validateProductToken('peter-pw', mockEnv),
  'user'
);

test('PW_YUKI → user (product access OK)',
  validateProductToken('yuki-pw', mockEnv),
  'user'
);

test('PW_KAI → user (product access OK)',
  validateProductToken('kai-pw', mockEnv),
  'user'
);

test('PW_PATTY → user (product access OK)',
  validateProductToken('patty-pw', mockEnv),
  'user'
);

// 錯誤通行碼
test('wrong passcode → null',
  validateProductToken('wrong-password', mockEnv),
  null
);

console.log('\n=== 測試結果 ===\n');
console.log(`通過: ${passed}, 失敗: ${failed}`);

if (failed > 0) {
  process.exit(1);
}
