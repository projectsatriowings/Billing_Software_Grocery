/**
 * Strict URL parsing and navigation policy for Electron main & Razorpay payment popups.
 * Uses `new URL(...)` origin/hostname/protocol validation rather than substring matching.
 */

const KNOWN_RAZORPAY_HOSTS = new Set([
  'api.razorpay.com',
  'checkout.razorpay.com',
  'cdn.razorpay.com',
  'razorpay.com',
  'www.razorpay.com',
  'lumberjack.razorpay.com',
]);

const TRUSTED_PRODUCTION_ORIGINS = new Set([
  'https://rbs.atriowings.in',
  'https://billing.atriowings.in',
]);

function hasUrlCredentials(parsed) {
  return Boolean(parsed && (parsed.username || parsed.password));
}

function isKnownRazorpayHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return KNOWN_RAZORPAY_HOSTS.has(h) || h.endsWith('.razorpay.com');
}

/**
 * Validates whether a URL is a trusted application origin for mainWindow navigation/redirects.
 * - Rejects credentials (`user:pass@host`), `data:`, `javascript:`, `file:`, and unexpected ports.
 * - Production builds only allow exact trusted production origins or the explicitly configured server origin.
 * - Development mode additionally allows `http://localhost:*`, `http://127.0.0.1:*`, and local LAN HTTP.
 */
function isTrustedAppUrl(rawUrl, opts = {}) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;

  const configuredServerUrl =
    typeof opts === 'string' ? opts : opts?.configuredServerUrl;
  const isDev = typeof opts === 'object' && opts !== null ? Boolean(opts.isDev) : false;

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }

  if (hasUrlCredentials(parsed)) return false;

  const proto = parsed.protocol.toLowerCase();
  if (proto !== 'https:' && proto !== 'http:') {
    return false;
  }

  // Exact origin check (scheme + hostname + port) against trusted production origins
  if (TRUSTED_PRODUCTION_ORIGINS.has(parsed.origin)) {
    return true;
  }

  // Exact origin check against configured server URL
  if (configuredServerUrl) {
    try {
      const cfg = new URL(configuredServerUrl);
      if (!hasUrlCredentials(cfg) && (cfg.protocol === 'https:' || cfg.protocol === 'http:') && parsed.origin === cfg.origin) {
        return true;
      }
    } catch {
      /* ignore invalid configured URL */
    }
  }

  // Localhost / LAN HTTP permitted only in development mode
  if (isDev && proto === 'http:') {
    const host = parsed.hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host.startsWith('192.168.') || host.startsWith('10.')) {
      return true;
    }
  }

  return false;
}

/**
 * Classifies window.open() destinations from the main application window:
 * - 'allow_popup': ONLY `about:blank` or known Razorpay HTTPS hosts (`*.razorpay.com` on default port).
 *   Arbitrary HTTPS websites are REJECTED.
 * - 'open_external_upi': Strictly `upi://pay?...` with a valid `pa` parameter.
 * - 'deny': Everything else (`https://evil.com`, `javascript:`, `data:`, `file:`, `intent:`, `http:`, credentials).
 */
function classifyPopupUrl(rawUrl) {
  if (rawUrl === 'about:blank') {
    return { decision: 'allow_popup', reason: 'blank_checkout_window' };
  }
  if (!rawUrl || typeof rawUrl !== 'string') {
    return { decision: 'deny', reason: 'empty_url' };
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { decision: 'deny', reason: 'invalid_url' };
  }

  if (hasUrlCredentials(parsed)) {
    return { decision: 'deny', reason: 'credentials_rejected' };
  }

  const proto = parsed.protocol.toLowerCase();

  if (proto === 'upi:') {
    const host = parsed.hostname.toLowerCase();
    const pa = (parsed.searchParams.get('pa') || '').trim();
    if (host === 'pay' && pa.includes('@') && pa.length >= 3) {
      return { decision: 'open_external_upi', reason: 'upi_intent' };
    }
    return { decision: 'deny', reason: 'invalid_upi_intent' };
  }

  if (proto === 'https:') {
    if (parsed.port && parsed.port !== '443') {
      return { decision: 'deny', reason: 'unexpected_port' };
    }
    if (isKnownRazorpayHost(parsed.hostname)) {
      return { decision: 'allow_popup', reason: 'razorpay_https' };
    }
    return { decision: 'deny', reason: 'untrusted_https_popup' };
  }

  return { decision: 'deny', reason: `blocked_protocol:${proto}` };
}

/**
 * Validates navigations and redirects inside an already-opened Razorpay payment child window.
 * Allows `about:blank` and standard `https:` (needed for dynamic 3DS / Netbanking bank ACS redirects),
 * while rejecting credentials, `http:`, `file:`, `data:`, `javascript:`, `upi:`, and `intent:`.
 */
function isAllowedPaymentWindowUrl(rawUrl) {
  if (rawUrl === 'about:blank') return true;
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (hasUrlCredentials(parsed)) return false;
  return parsed.protocol.toLowerCase() === 'https:';
}

function sanitizeOfflineDisplayParams(rawUrl, rawError, fallbackUrl = 'https://rbs.atriowings.in/') {
  let safeUrl = fallbackUrl;
  if (typeof rawUrl === 'string' && rawUrl.trim()) {
    try {
      const parsed = new URL(rawUrl.trim());
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        safeUrl = (parsed.origin + (parsed.pathname || '/')).slice(0, 200);
      }
    } catch {
      /* keep fallbackUrl */
    }
  }
  const safeError =
    typeof rawError === 'string'
      ? rawError.replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, 200)
      : '';
  return { url: safeUrl, error: safeError, fallback: fallbackUrl };
}

function isAllowedDevCertificateUrl(rawUrl, isDev) {
  if (isDev !== true) return false;
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (hasUrlCredentials(parsed)) return false;
  const host = parsed.hostname.toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host.startsWith('192.168.') || host.startsWith('10.');
}

function validateSaveServerUrl(rawUrl, opts = {}) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return { valid: false, reason: 'empty_url' };
  }
  const isDev = Boolean(opts.isDev);
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { valid: false, reason: 'invalid_url' };
  }
  if (hasUrlCredentials(parsed)) {
    return { valid: false, reason: 'credentials_rejected' };
  }
  const proto = parsed.protocol.toLowerCase();
  if (proto !== 'https:' && proto !== 'http:') {
    return { valid: false, reason: `blocked_protocol:${proto}` };
  }
  if (TRUSTED_PRODUCTION_ORIGINS.has(parsed.origin)) {
    return { valid: true, normalizedUrl: `${parsed.origin}/` };
  }
  if (isDev && proto === 'http:') {
    const host = parsed.hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host.startsWith('192.168.') || host.startsWith('10.')) {
      return { valid: true, normalizedUrl: `${parsed.origin}/` };
    }
  }
  return { valid: false, reason: isDev ? 'untrusted_dev_origin' : 'untrusted_production_origin' };
}

function isAuthorizedOfflineOrAppSenderUrl(frameUrl, opts = {}) {
  if (!frameUrl || typeof frameUrl !== 'string') return false;
  if (isTrustedAppUrl(frameUrl, opts)) return true;
  try {
    const parsed = new URL(frameUrl);
    if (parsed.protocol === 'file:' && parsed.pathname.toLowerCase().endsWith('/offline.html')) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

module.exports = {
  KNOWN_RAZORPAY_HOSTS,
  TRUSTED_PRODUCTION_ORIGINS,
  hasUrlCredentials,
  isKnownRazorpayHost,
  isTrustedAppUrl,
  classifyPopupUrl,
  isAllowedPaymentWindowUrl,
  sanitizeOfflineDisplayParams,
  isAllowedDevCertificateUrl,
  validateSaveServerUrl,
  isAuthorizedOfflineOrAppSenderUrl,
};
