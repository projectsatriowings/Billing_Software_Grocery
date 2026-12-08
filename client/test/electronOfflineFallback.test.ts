import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { sanitizeOfflineDisplayParams, isTrustedAppUrl } = require('../../electron/urlPolicy.cjs');

function runOfflineScriptWithSearch(search: string) {
  const scriptSrc = fs.readFileSync(path.resolve('electron/offline.js'), 'utf8');
  let innerHtmlWrites = 0;

  const makeEl = (id: string) => {
    const listeners: Record<string, Array<(e?: any) => Promise<void> | void>> = {};
    const el: any = {
      id,
      textContent: '',
      value: '',
      style: {},
      addEventListener: (ev: string, fn: () => void) => {
        listeners[ev] = listeners[ev] || [];
        listeners[ev].push(fn);
      },
      trigger: async (ev: string) => {
        for (const fn of listeners[ev] || []) await fn();
      },
    };
    Object.defineProperty(el, 'innerHTML', {
      get: () => '',
      set: () => {
        innerHtmlWrites += 1;
      },
    });
    return el;
  };

  const elements: Record<string, any> = {
    failedUrlText: makeEl('failedUrlText'),
    errorDetail: makeEl('errorDetail'),
    serverUrl: makeEl('serverUrl'),
    saveConnectBtn: makeEl('saveConnectBtn'),
    retryBtn: makeEl('retryBtn'),
  };

  const savedUrls: string[] = [];
  const win: any = {
    location: { search, href: '' },
    electronAPI: {
      saveServerUrl: async (u: string) => {
        savedUrls.push(u);
        return true;
      },
    },
  };
  const doc: any = {
    getElementById: (id: string) => elements[id] || null,
  };

  vm.runInNewContext(scriptSrc, {
    window: win,
    document: doc,
    URL,
    URLSearchParams,
  });

  return { elements, win, savedUrls, innerHtmlWrites };
}

test('1, 2, 9, 10. Static offline.html is used, has restrictive CSP, no remote resources, and main.cjs has no data:text/html fallback', () => {
  const html = fs.readFileSync(path.resolve('electron/offline.html'), 'utf8');
  assert.ok(html.includes('Content-Security-Policy'));
  assert.ok(html.includes("default-src 'none'"));
  assert.ok(html.includes("script-src 'self'"));
  assert.ok(html.includes("connect-src 'none'"));
  assert.ok(html.includes("frame-src 'none'"));
  assert.equal(/<script[^>]+src=["']https?:/i.test(html), false, 'Must not load remote scripts');
  assert.equal(/<link[^>]+href=["']https?:/i.test(html), false, 'Must not load remote stylesheets');
  assert.equal(html.includes('onerror='), false);
  assert.equal(html.includes('onclick='), false);

  const mainSrc = fs.readFileSync(path.resolve('electron/main.cjs'), 'utf8');
  assert.equal(mainSrc.includes('getFallbackHtml'), false, 'Old getFallbackHtml must be removed');
  assert.equal(mainSrc.includes('data:text/html'), false, 'Dynamic data:text/html fallback must be removed');
  assert.ok(mainSrc.includes("loadFile(path.join(__dirname, 'offline.html')"), 'Must use static loadFile offline.html');
});

test('3, 4, 5, 6. HTML injection, script tags, and event-handler payloads render strictly as plain text without innerHTML', () => {
  const xssUrl = 'https://rbs.atriowings.in/"><script>alert(1)</script><img src=x onerror=alert(2)>';
  const xssErr = '<img src=x onerror="alert(document.cookie)"><script>eval(1)</script>';
  const search = `?url=${encodeURIComponent(xssUrl)}&error=${encodeURIComponent(xssErr)}&fallback=${encodeURIComponent('https://rbs.atriowings.in/')}`;

  const { elements, innerHtmlWrites } = runOfflineScriptWithSearch(search);
  assert.equal(innerHtmlWrites, 0, 'offline.js must NEVER write to innerHTML');
  // new URL() percent-encodes <script> in pathname AND textContent renders it as inert text
  assert.equal(elements.failedUrlText.textContent.includes('%3Cscript%3E'), true);
  assert.equal(elements.errorDetail.textContent.startsWith('Details: <img src=x onerror='), true);
  assert.equal(elements.errorDetail.style.display, 'block');
});

test('7 & 8. URL credentials and query tokens are stripped, and long error details are truncated safely', () => {
  const sensitiveUrl = 'https://admin:SuperSecret@rbs.atriowings.in/pos?token=jwt_secret_123#hash';
  const longErr = 'ERR_CONNECTION_TIMED_OUT ' + 'X'.repeat(300);

  const sanitized = sanitizeOfflineDisplayParams(sensitiveUrl, longErr, 'https://rbs.atriowings.in/');
  assert.equal(sanitized.url, 'https://rbs.atriowings.in/pos');
  assert.equal(sanitized.url.includes('SuperSecret'), false);
  assert.equal(sanitized.url.includes('jwt_secret_123'), false);
  assert.equal(sanitized.error.length, 200);

  const search = `?url=${encodeURIComponent(sensitiveUrl)}&error=${encodeURIComponent(longErr)}`;
  const { elements } = runOfflineScriptWithSearch(search);
  assert.equal(elements.failedUrlText.textContent, 'https://rbs.atriowings.in/pos');
  assert.equal(elements.serverUrl.value, 'https://rbs.atriowings.in/pos');
  assert.equal(elements.errorDetail.textContent.length, 'Details: '.length + 200);
});

test('11 & 12. Returning to main application URL works after fallback and electronAPI.saveServerUrl remains intact', async () => {
  const search = `?url=${encodeURIComponent('https://rbs.atriowings.in/')}`;
  const { elements, win, savedUrls } = runOfflineScriptWithSearch(search);

  // Retry navigates back to safe URL
  await elements.retryBtn.trigger('click');
  assert.equal(win.location.href, 'https://rbs.atriowings.in/');

  // Save & Connect validates URL, saves via electronAPI, and navigates
  elements.serverUrl.value = 'https://rbs.atriowings.in/';
  await elements.saveConnectBtn.trigger('click');
  assert.deepEqual(savedUrls, ['https://rbs.atriowings.in/']);
  assert.equal(isTrustedAppUrl(win.location.href, { configuredServerUrl: savedUrls[0], isDev: false }), true);
});
