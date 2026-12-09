(function () {
  const DEFAULT_URL = 'https://rbs.atriowings.in/';
  const MAX_LEN = 200;

  function sanitizeDisplayUrl(raw, fallback) {
    const fb = typeof fallback === 'string' && fallback ? fallback : DEFAULT_URL;
    if (!raw || typeof raw !== 'string') return fb;
    try {
      const parsed = new URL(raw.trim());
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return fb;
      // Strip credentials, query tokens, and hash fragments before display
      const clean = parsed.origin + (parsed.pathname || '/');
      return clean.slice(0, MAX_LEN);
    } catch {
      return fb;
    }
  }

  function sanitizeErrorText(raw) {
    if (!raw || typeof raw !== 'string') return '';
    const cleaned = raw.replace(/[\u0000-\u001F\u007F]/g, ' ').trim();
    return cleaned.slice(0, MAX_LEN);
  }

  const params = new URLSearchParams(window.location.search);
  const safeFallback = sanitizeDisplayUrl(params.get('fallback'), DEFAULT_URL);
  const safeUrl = sanitizeDisplayUrl(params.get('url'), safeFallback);
  const safeErr = sanitizeErrorText(params.get('error'));

  const failedUrlEl = document.getElementById('failedUrlText');
  const errorDetailEl = document.getElementById('errorDetail');
  const serverUrlInput = document.getElementById('serverUrl');
  const saveConnectBtn = document.getElementById('saveConnectBtn');
  const retryBtn = document.getElementById('retryBtn');

  if (failedUrlEl) failedUrlEl.textContent = safeUrl;
  if (serverUrlInput) serverUrlInput.value = safeUrl;
  if (errorDetailEl && safeErr) {
    errorDetailEl.textContent = 'Details: ' + safeErr;
    errorDetailEl.style.display = 'block';
  }

  if (saveConnectBtn) {
    saveConnectBtn.addEventListener('click', async () => {
      const rawInput = serverUrlInput ? String(serverUrlInput.value || '').trim() : '';
      let target;
      try {
        const parsed = new URL(rawInput);
        if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) {
          throw new Error('Invalid URL');
        }
        target = parsed.origin + (parsed.pathname || '/');
      } catch {
        if (errorDetailEl) {
          errorDetailEl.textContent = 'Please enter a valid http:// or https:// server URL.';
          errorDetailEl.style.display = 'block';
        }
        return;
      }

      if (window.electronAPI && typeof window.electronAPI.saveServerUrl === 'function') {
        const ok = await window.electronAPI.saveServerUrl(target);
        if (!ok) {
          if (errorDetailEl) {
            errorDetailEl.textContent = 'Server URL is not an approved application origin.';
            errorDetailEl.style.display = 'block';
          }
          return;
        }
      }
      window.location.href = target;
    });
  }

  if (retryBtn) {
    retryBtn.addEventListener('click', () => {
      window.location.href = safeUrl;
    });
  }
})();
