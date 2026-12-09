import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  isKnownRazorpayHost,
  isTrustedAppUrl,
  classifyPopupUrl,
  isAllowedPaymentWindowUrl,
  isAllowedDevCertificateUrl,
  validateSaveServerUrl,
  isAuthorizedOfflineOrAppSenderUrl,
} = require('../../electron/urlPolicy.cjs');

test('1-4. Popup policy accepts Razorpay/about:blank and rejects arbitrary HTTPS, lookalikes, ports, and credentials', () => {
  // 2. Approved Razorpay popups & about:blank accepted
  assert.equal(classifyPopupUrl('about:blank').decision, 'allow_popup');
  assert.equal(classifyPopupUrl('https://api.razorpay.com/v1/checkout/embedded').decision, 'allow_popup');
  assert.equal(classifyPopupUrl('https://checkout.razorpay.com/v1/checkout.js').decision, 'allow_popup');

  // 1. Arbitrary HTTPS popup rejected
  assert.equal(classifyPopupUrl('https://evil.example.com/phish').decision, 'deny');
  assert.equal(classifyPopupUrl('https://acs.icicibank.com/3ds').decision, 'deny');

  // 3. Lookalike Razorpay domains rejected
  assert.equal(isKnownRazorpayHost('razorpay.com.evil.net'), false);
  assert.equal(isKnownRazorpayHost('evil-razorpay.com'), false);
  assert.equal(classifyPopupUrl('https://razorpay.co/pay').decision, 'deny');
  assert.equal(classifyPopupUrl('https://myrazorpay.com/checkout').decision, 'deny');
  assert.equal(classifyPopupUrl('https://razorpay.com.attacker.net/').decision, 'deny');

  // 4. URL credentials & 5. unexpected ports rejected
  assert.equal(classifyPopupUrl('https://api.razorpay.com@evil.com/').decision, 'deny');
  assert.equal(classifyPopupUrl('https://user:pass@api.razorpay.com/').decision, 'deny');
  assert.equal(classifyPopupUrl('https://api.razorpay.com:8443/').decision, 'deny');
});

test('8-13. Popup policy rejects dangerous schemes and validates upi://pay strictly', () => {
  // 8. Arbitrary data URLs rejected
  assert.equal(classifyPopupUrl('data:text/html,<script>alert(1)</script>').decision, 'deny');
  assert.equal(classifyPopupUrl('data:text/html;charset=utf-8,<script>alert(1)</script>').decision, 'deny');
  // 9. javascript: rejected
  assert.equal(classifyPopupUrl('javascript:alert(1)').decision, 'deny');
  assert.equal(classifyPopupUrl('%6aavascript:alert(1)').decision, 'deny');
  // 10. file: rejected
  assert.equal(classifyPopupUrl('file:///C:/Windows/System32/calc.exe').decision, 'deny');
  // 11. intent:// rejected
  assert.equal(classifyPopupUrl('intent://pay#Intent;scheme=upi;end').decision, 'deny');
  // 12. Valid upi://pay handled
  assert.equal(classifyPopupUrl('upi://pay?pa=atriowings@icici&pn=Atriowings').decision, 'open_external_upi');
  // 13. upi://evil/pay & malformed UPI rejected
  assert.equal(classifyPopupUrl('upi://evil/pay?pa=attacker@upi').decision, 'deny');
  assert.equal(classifyPopupUrl('upi://pay').decision, 'deny');
  assert.equal(classifyPopupUrl('upi://steal?x=1').decision, 'deny');
});

test('4-8, 17-18. Main-window origin policy rejects credentials, ports, LAN HTTP in prod, data:, and untrusted origins', () => {
  const prodOpts = { configuredServerUrl: 'https://rbs.atriowings.in/', isDev: false };
  const devOpts = { configuredServerUrl: 'http://localhost:3001', isDev: true };

  // Trusted production origin
  assert.equal(isTrustedAppUrl('https://rbs.atriowings.in/', prodOpts), true);
  assert.equal(isTrustedAppUrl('https://rbs.atriowings.in/#register', prodOpts), true);
  assert.equal(isTrustedAppUrl('https://billing.atriowings.in/dashboard', prodOpts), true);

  // 7. Configured dev origin & dev LAN accepted in dev mode
  assert.equal(isTrustedAppUrl('http://localhost:3001/#register', devOpts), true);
  assert.equal(isTrustedAppUrl('http://192.168.1.50:3001/', devOpts), true);

  // 6. Production LAN HTTP rejected
  assert.equal(isTrustedAppUrl('http://192.168.1.50/', prodOpts), false);
  assert.equal(isTrustedAppUrl('http://10.0.0.5/', prodOpts), false);
  assert.equal(isTrustedAppUrl('http://localhost:9999/', prodOpts), false);

  // 4. URL credentials rejected
  assert.equal(isTrustedAppUrl('https://rbs.atriowings.in@evil.com/', prodOpts), false);
  assert.equal(isTrustedAppUrl('https://user:pass@rbs.atriowings.in/', prodOpts), false);

  // 5. Unexpected production ports rejected
  assert.equal(isTrustedAppUrl('https://rbs.atriowings.in:8443/', prodOpts), false);

  // 8, 9, 10, 17, 18. data:, javascript:, file:, unrelated HTTPS, and lookalikes rejected
  assert.equal(isTrustedAppUrl('data:text/html;charset=utf-8,<script>alert(1)</script>', prodOpts), false);
  assert.equal(isTrustedAppUrl('javascript:alert(1)', prodOpts), false);
  assert.equal(isTrustedAppUrl('file:///C:/secret.txt', prodOpts), false);
  assert.equal(isTrustedAppUrl('https://evil.example.com/', prodOpts), false);
  assert.equal(isTrustedAppUrl('https://rbs.atriowings.in.attacker.com/', prodOpts), false);
});

test('15-16. Payment child-window navigation allows HTTPS 3DS/bank redirects and rejects file:, data:, http:, credentials', () => {
  assert.equal(isAllowedPaymentWindowUrl('about:blank'), true);
  assert.equal(isAllowedPaymentWindowUrl('https://api.razorpay.com/v1/payments/123'), true);
  assert.equal(isAllowedPaymentWindowUrl('https://netbanking.hdfcbank.com/auth'), true);

  assert.equal(isAllowedPaymentWindowUrl('file:///C:/test.html'), false);
  assert.equal(isAllowedPaymentWindowUrl('data:text/html,<script>1</script>'), false);
  assert.equal(isAllowedPaymentWindowUrl('javascript:void(0)'), false);
  assert.equal(isAllowedPaymentWindowUrl('http://insecure.bank.example.com'), false);
  assert.equal(isAllowedPaymentWindowUrl('https://user:pass@bank.example.com'), false);
});

test('14, 19, 20. main.cjs denies nested popups, isolates child windows without preload, and preload exposes electronAPI cleanly', () => {
  const preloadSrc = fs.readFileSync(path.resolve('electron/preload.cjs'), 'utf8');
  assert.equal((preloadSrc.match(/isFirstLaunch\s*:/g) || []).length, 1);
  assert.equal((preloadSrc.match(/markFirstLaunchDone\s*:/g) || []).length, 1);
  for (const apiName of [
    'isElectron',
    'getAppVersion',
    'getServerUrl',
    'saveServerUrl',
    'isFirstLaunch',
    'markFirstLaunchDone',
    'getPrinters',
    'printReceipt',
    'minimizeWindow',
    'maximizeWindow',
    'closeWindow',
  ]) {
    assert.ok(preloadSrc.includes(apiName), `preload.cjs must expose ${apiName}`);
  }

  const mainSrc = fs.readFileSync(path.resolve('electron/main.cjs'), 'utf8');
  // 14. Nested popup handler inside did-create-window denies unconditionally
  const didCreateIdx = mainSrc.indexOf("mainWindow.webContents.on('did-create-window'");
  assert.ok(didCreateIdx > -1);
  const didCreateBlock = mainSrc.slice(didCreateIdx, didCreateIdx + 1200);
  assert.ok(didCreateBlock.includes("return { action: 'deny' };"), 'Child window must deny nested popups');
  assert.ok(didCreateBlock.includes("childWindow.once('closed'"), 'Child window must clean up listeners on close');

  // 19. overrideBrowserWindowOptions for payment popups has no preload and enforces sandbox/contextIsolation
  const openHandlerIdx = mainSrc.indexOf('mainWindow.webContents.setWindowOpenHandler');
  const openHandlerBlock = mainSrc.slice(openHandlerIdx, openHandlerIdx + 900);
  assert.equal(openHandlerBlock.includes('preload'), false, 'Payment child window must never receive preload');
  assert.ok(openHandlerBlock.includes('nodeIntegration: false'));
  assert.ok(openHandlerBlock.includes('contextIsolation: true'));
  assert.ok(openHandlerBlock.includes('sandbox: true'));
  assert.ok(openHandlerBlock.includes('webSecurity: true'));
});

test('Phase 6.1: TLS certificate-error rejects production domains and only allows local dev hosts in dev mode', () => {
  assert.equal(isAllowedDevCertificateUrl('https://rbs.atriowings.in/', false), false);
  assert.equal(isAllowedDevCertificateUrl('https://billing.atriowings.in/', false), false);
  assert.equal(isAllowedDevCertificateUrl('https://rbs.atriowings.in/', true), false);
  assert.equal(isAllowedDevCertificateUrl('https://billing.atriowings.in/', true), false);
  assert.equal(isAllowedDevCertificateUrl('https://evil.example.com/', true), false);
  assert.equal(isAllowedDevCertificateUrl('http://localhost:3001/', false), false);
  assert.equal(isAllowedDevCertificateUrl('http://localhost:3001/', true), true);
  assert.equal(isAllowedDevCertificateUrl('https://127.0.0.1:3443/', true), true);

  const mainSrc = fs.readFileSync(path.resolve('electron/main.cjs'), 'utf8');
  const certIdx = mainSrc.indexOf("app.on('certificate-error'");
  const certBlock = mainSrc.slice(certIdx, certIdx + 450);
  assert.equal(certBlock.includes("parsed.hostname === 'rbs.atriowings.in'"), false);
  assert.ok(certBlock.includes('isAllowedDevCertificateUrl'));
});

test('Phase 6.1: validateSaveServerUrl and IPC sender validation protect save-server-url', () => {
  assert.equal(validateSaveServerUrl('https://rbs.atriowings.in/', { isDev: false }).valid, true);
  assert.equal(validateSaveServerUrl('https://billing.atriowings.in/', { isDev: false }).valid, true);
  assert.equal(validateSaveServerUrl('https://rbs.atriowings.in:8443/', { isDev: false }).valid, false);
  assert.equal(validateSaveServerUrl('https://evil.example.com/', { isDev: false }).valid, false);
  assert.equal(validateSaveServerUrl('http://192.168.1.50:3001/', { isDev: false }).valid, false);
  assert.equal(validateSaveServerUrl('javascript:alert(1)', { isDev: true }).valid, false);
  assert.equal(validateSaveServerUrl('file:///C:/test.html', { isDev: true }).valid, false);
  assert.equal(validateSaveServerUrl('https://user:pass@rbs.atriowings.in/', { isDev: false }).valid, false);
  assert.equal(validateSaveServerUrl('http://localhost:3001/', { isDev: true }).valid, true);

  assert.equal(isAuthorizedOfflineOrAppSenderUrl('https://rbs.atriowings.in/', { isDev: false }), true);
  assert.equal(isAuthorizedOfflineOrAppSenderUrl('file:///C:/app/electron/offline.html?url=x', { isDev: false }), true);
  assert.equal(isAuthorizedOfflineOrAppSenderUrl('https://api.razorpay.com/v1/checkout', { isDev: false }), false);
  assert.equal(isAuthorizedOfflineOrAppSenderUrl('https://evil.example.com/', { isDev: false }), false);
  assert.equal(isAuthorizedOfflineOrAppSenderUrl('file:///C:/other.html', { isDev: false }), false);

  const mainSrc = fs.readFileSync(path.resolve('electron/main.cjs'), 'utf8');
  const ipcIdx = mainSrc.indexOf("ipcMain.handle('save-server-url'");
  const ipcBlock = mainSrc.slice(ipcIdx, ipcIdx + 650);
  assert.ok(ipcBlock.includes('event.senderFrame !== mainWindow.webContents.mainFrame'));
  assert.ok(ipcBlock.includes('isAuthorizedOfflineOrAppSenderUrl'));
});
