const electron = require('electron');
if (!electron || typeof electron !== 'object' || !electron.app) {
  console.error('[A2Z Desktop] Electron main process APIs unavailable. Ensure the app is launched via Electron, not Node CLI.');
  process.exit(1);
}
const { app, BrowserWindow, ipcMain, dialog, Menu, shell } = electron;
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const {
  isTrustedAppUrl,
  classifyPopupUrl,
  isAllowedPaymentWindowUrl,
  sanitizeOfflineDisplayParams,
  isAllowedDevCertificateUrl,
  validateSaveServerUrl,
  isAuthorizedOfflineOrAppSenderUrl,
} = require('./urlPolicy.cjs');

try {
  if (typeof process.loadEnvFile === 'function') {
    process.loadEnvFile(path.join(__dirname, '..', '.env'));
  }
} catch {}

const LIVE_PRODUCTION_URL = 'https://rbs.atriowings.in/';

let mainWindow = null;

// Persistent log helper
function logToFile(message) {
  try {
    if (!app || typeof app.getPath !== 'function') return;
    const logDir = app.getPath('userData');
    fs.mkdirSync(logDir, { recursive: true });
    const logPath = path.join(logDir, 'desktop-app.log');
    const timestamp = new Date().toISOString();
    fs.appendFileSync(logPath, `[${timestamp}] ${message}\n`);
  } catch (err) {
    console.error('[A2Z Desktop] Log error:', err);
  }
}

// Global crash and rejection protection so app never silently disappears
process.on('uncaughtException', (error) => {
  console.error('[A2Z Desktop] Uncaught exception:', error);
  logToFile(`FATAL UNCAUGHT EXCEPTION: ${error ? (error.stack || error.message || error) : 'Unknown error'}`);
});

process.on('unhandledRejection', (reason) => {
  console.error('[A2Z Desktop] Unhandled rejection:', reason);
  logToFile(`UNHANDLED REJECTION: ${reason ? (reason.stack || reason.message || reason) : 'Unknown rejection'}`);
});

// Only allow local development certificate exceptions when explicitly in dev mode.
// Production HTTPS origins (rbs.atriowings.in, billing.atriowings.in) ALWAYS use strict TLS validation.
app.on('certificate-error', (event, webContents, url, error, certificate, callback) => {
  const isDevMode = process.env.ELECTRON_DEV === 'true' || !app.isPackaged;
  if (isAllowedDevCertificateUrl(url, isDevMode)) {
    event.preventDefault();
    callback(true);
    return;
  }
  callback(false);
});

// Config file path in user data directory
function getConfigPath() {
  return path.join(app.getPath('userData'), 'server-config.json');
}

function readDesktopConfig() {
  try {
    const cfgPath = getConfigPath();
    if (fs.existsSync(cfgPath)) {
      return JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) || {};
    }
  } catch (err) {
    console.error('[A2Z Desktop] Error reading desktop config:', err);
    logToFile(`Error reading desktop config: ${err.message}`);
  }
  return {};
}

function isFirstLaunchPending() {
  const cfg = readDesktopConfig();
  return cfg.firstLaunchDone !== true;
}

function markFirstLaunchDone() {
  try {
    const cfgPath = getConfigPath();
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    const existing = readDesktopConfig();
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({ ...existing, firstLaunchDone: true, firstLaunchCompletedAt: new Date().toISOString() }, null, 2)
    );
    logToFile('Marked desktop first-launch onboarding complete.');
    return true;
  } catch (err) {
    console.error('[A2Z Desktop] Error saving first-launch flag:', err);
    logToFile(`Error saving first-launch flag: ${err.message}`);
    return false;
  }
}

function getSavedServerUrl() {
  const isDevMode = process.env.ELECTRON_DEV === 'true' || !app.isPackaged;
  if (process.env.ELECTRON_DEV === 'true') {
    return process.env.APP_URL || `http://localhost:${process.env.PORT || 3001}`;
  }
  try {
    const data = readDesktopConfig();
    if (data && data.serverUrl) {
      const check = validateSaveServerUrl(data.serverUrl, { isDev: isDevMode });
      if (check.valid) return check.normalizedUrl;
    }
  } catch (err) {
    console.error('[A2Z Desktop] Error reading server config:', err);
    logToFile(`Error reading server config: ${err.message}`);
  }
  // In packaged desktop application, connect directly to the live production site
  if (app.isPackaged) {
    return process.env.APP_URL || LIVE_PRODUCTION_URL;
  }
  return process.env.APP_URL || LIVE_PRODUCTION_URL;
}

function saveServerUrl(url, opts = {}) {
  const isDevMode = opts.isDev !== undefined ? Boolean(opts.isDev) : process.env.ELECTRON_DEV === 'true' || !app.isPackaged;
  const check = validateSaveServerUrl(url, { isDev: isDevMode });
  if (!check.valid) {
    logToFile(`Rejected saveServerUrl (${check.reason})`);
    return false;
  }
  try {
    const cfgPath = getConfigPath();
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    const existing = readDesktopConfig();
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({ ...existing, serverUrl: check.normalizedUrl, updatedAt: new Date().toISOString() }, null, 2)
    );
    logToFile(`Saved validated server URL: ${check.normalizedUrl}`);
    return true;
  } catch (err) {
    console.error('[A2Z Desktop] Error saving server config:', err);
    logToFile(`Error saving server config: ${err.message}`);
    return false;
  }
}

// Determine icon path
function getIconPath() {
  const icoPath = path.join(__dirname, 'assets', 'icon.ico');
  if (fs.existsSync(icoPath)) return icoPath;
  const pngPath = path.join(__dirname, 'assets', 'icon.png');
  if (fs.existsSync(pngPath)) return pngPath;
  const defaultPng = path.join(__dirname, '..', 'client', 'public', 'icon.png');
  if (fs.existsSync(defaultPng)) return defaultPng;
  return undefined;
}

function pollServer(url, timeoutMs = 25000) {
  const start = Date.now();
  return new Promise((resolve) => {
    const check = () => {
      try {
        http.get(url, (res) => {
          if (res.statusCode && res.statusCode < 500) {
            resolve(true);
          } else {
            retry();
          }
        }).on('error', () => {
          retry();
        });
      } catch {
        retry();
      }
    };
    const retry = () => {
      if (Date.now() - start > timeoutMs) {
        resolve(false);
      } else {
        setTimeout(check, 500);
      }
    };
    check();
  });
}

function loadOfflineFallback(targetWin, failedUrl, errorDesc) {
  if (!targetWin || targetWin.isDestroyed()) return;
  if (typeof failedUrl === 'string' && failedUrl.startsWith('file:') && failedUrl.includes('offline.html')) {
    return;
  }
  const query = sanitizeOfflineDisplayParams(failedUrl, errorDesc, LIVE_PRODUCTION_URL);
  targetWin.loadFile(path.join(__dirname, 'offline.html'), { query }).catch((err) => {
    logToFile(`Error loading static offline.html: ${err?.message || err}`);
  });
}

async function createWindow() {
  const icon = getIconPath();

  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1024,
    minHeight: 700,
    title: 'Atriowings Billing Software',
    icon: icon,
    show: false, // Show once ready-to-show to prevent blank screen flicker
    autoHideMenuBar: true,
    backgroundColor: '#ffffff',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
    },
  });

  mainWindow.setMenuBarVisibility(false);

  const isDev = process.env.ELECTRON_DEV === 'true' || !app.isPackaged;
  const configuredOriginUrl = getSavedServerUrl();

  // Prevent main window from navigating away from trusted app origin (e.g. untrusted external redirects, data:, javascript:, file:)
  mainWindow.webContents.on('will-navigate', (event, navUrl) => {
    const policyOpts = { configuredServerUrl: getSavedServerUrl(), isDev };
    if (!isTrustedAppUrl(navUrl, policyOpts)) {
      event.preventDefault();
      logToFile(`Blocked untrusted mainWindow navigation: ${navUrl}`);
    }
  });

  mainWindow.webContents.on('will-redirect', (event, redirectUrl) => {
    const policyOpts = { configuredServerUrl: getSavedServerUrl(), isDev };
    if (!isTrustedAppUrl(redirectUrl, policyOpts)) {
      event.preventDefault();
      logToFile(`Blocked untrusted mainWindow redirect: ${redirectUrl}`);
    }
  });

  // Strict popup policy: only Razorpay / about:blank payment popups and validated upi://pay intents
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    const policy = classifyPopupUrl(url);
    if (policy.decision === 'allow_popup') {
      logToFile(`Allowing Razorpay payment popup (${policy.reason})`);
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 560,
          height: 720,
          parent: mainWindow || undefined,
          autoHideMenuBar: true,
          backgroundColor: '#ffffff',
          webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            webSecurity: true,
          },
        },
      };
    }

    if (policy.decision === 'open_external_upi') {
      logToFile('Opening external UPI intent via OS handler');
      shell.openExternal(url).catch((err) => {
        logToFile(`UPI intent openExternal failed: ${err?.message || err}`);
      });
      return { action: 'deny' };
    }

    logToFile(`Blocked untrusted popup (${policy.reason}): ${url}`);
    return { action: 'deny' };
  });

  // Harden every Razorpay payment child window: allow HTTPS 3DS/bank redirects, deny all nested popups, clean up on close
  mainWindow.webContents.on('did-create-window', (childWindow) => {
    childWindow.setMenuBarVisibility(false);

    const onWillNavigate = (event, navUrl) => {
      if (!isAllowedPaymentWindowUrl(navUrl)) {
        event.preventDefault();
        logToFile(`Blocked unsafe payment popup navigation: ${navUrl}`);
      }
    };
    const onWillRedirect = (event, redirectUrl) => {
      if (!isAllowedPaymentWindowUrl(redirectUrl)) {
        event.preventDefault();
        logToFile(`Blocked unsafe payment popup redirect: ${redirectUrl}`);
      }
    };

    childWindow.webContents.on('will-navigate', onWillNavigate);
    childWindow.webContents.on('will-redirect', onWillRedirect);
    childWindow.webContents.setWindowOpenHandler(({ url }) => {
      logToFile(`Blocked nested popup from payment child window: ${url}`);
      return { action: 'deny' };
    });

    childWindow.once('closed', () => {
      if (!childWindow.isDestroyed() && childWindow.webContents) {
        childWindow.webContents.removeListener('will-navigate', onWillNavigate);
        childWindow.webContents.removeListener('will-redirect', onWillRedirect);
      }
    });
  });

  mainWindow.once('ready-to-show', () => {
    if (mainWindow) {
      mainWindow.show();
      mainWindow.focus();
    }
  });

  setTimeout(() => {
    if (mainWindow && !mainWindow.isVisible()) {
      mainWindow.show();
      mainWindow.focus();
    }
  }, 1500);

  const baseUrl = configuredOriginUrl;
  const firstLaunch = isFirstLaunchPending();
  const targetUrl =
    firstLaunch && !String(baseUrl).includes('#')
      ? `${String(baseUrl).replace(/\/+$/, '')}/#register`
      : baseUrl;

  logToFile(`Target URL: ${targetUrl}, firstLaunch: ${firstLaunch}, isDev: ${isDev}, isPackaged: ${app.isPackaged}`);

  // Handle connection errors gracefully using packaged static offline.html
  mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    // Error code -3 is aborted (e.g. redirected or user cancelled); ignore subframe failures
    if (errorCode === -3 || isMainFrame === false) return;
    console.warn(`[A2Z Desktop] Failed to load ${validatedURL}: ${errorDescription} (${errorCode})`);
    logToFile(`Failed to load ${validatedURL}: ${errorDescription} (${errorCode})`);
    loadOfflineFallback(mainWindow, validatedURL || targetUrl, errorDescription);
  });

  if (isDev) {
    console.log(`[A2Z Desktop] Checking connection to dev server at ${targetUrl}...`);
    const ready = await pollServer(targetUrl, 25000);
    if (mainWindow) {
      console.log(`[A2Z Desktop] Loading ${targetUrl}`);
      mainWindow.loadURL(targetUrl).catch((err) => {
        logToFile(`Error loading dev URL: ${err.message}`);
        loadOfflineFallback(mainWindow, targetUrl, err.message);
      });
    }
  } else {
    console.log(`[A2Z Desktop] Loading target URL: ${targetUrl}`);
    mainWindow.loadURL(targetUrl).catch((err) => {
      logToFile(`Error loading target URL: ${err.message}`);
      loadOfflineFallback(mainWindow, targetUrl, err.message);
    });
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// Single instance lock
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  logToFile('Another instance is already running. Quitting duplicate process.');
  app.quit();
} else {
  app.on('second-instance', () => {
    logToFile('Second instance launch intercepted. Bringing window to focus.');
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    logToFile('App ready. Creating main window...');
    createWindow().catch((err) => {
      logToFile(`Fatal createWindow error: ${err.stack || err.message || err}`);
    });

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  }).catch((err) => {
    logToFile(`Fatal whenReady error: ${err.stack || err.message || err}`);
  });
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// IPC Handlers
ipcMain.handle('get-app-version', () => app.getVersion());

ipcMain.handle('get-server-url', () => getSavedServerUrl());

ipcMain.handle('save-server-url', (event, url) => {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  if (!event.senderFrame || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame) {
    logToFile('Rejected save-server-url IPC from non-main frame or external window.');
    return false;
  }
  const isDevMode = process.env.ELECTRON_DEV === 'true' || !app.isPackaged;
  if (!isAuthorizedOfflineOrAppSenderUrl(event.senderFrame.url, { configuredServerUrl: getSavedServerUrl(), isDev: isDevMode })) {
    logToFile('Rejected save-server-url IPC from untrusted senderFrame URL.');
    return false;
  }
  return saveServerUrl(url, { isDev: isDevMode });
});

ipcMain.handle('is-first-launch', () => isFirstLaunchPending());

ipcMain.handle('mark-first-launch-done', () => markFirstLaunchDone());

ipcMain.handle('get-printers', async () => {
  if (!mainWindow) return [];
  return mainWindow.webContents.getPrintersAsync();
});

ipcMain.handle('print-receipt', async (event, options = {}) => {
  if (!mainWindow) return { success: false, error: 'No active window' };
  return new Promise((resolve) => {
    mainWindow.webContents.print(
      {
        silent: options.silent !== false,
        printBackground: true,
        deviceName: options.deviceName || '',
        margins: { marginType: 'none' },
      },
      (success, failureReason) => {
        if (!success) {
          resolve({ success: false, error: failureReason });
        } else {
          resolve({ success: true });
        }
      }
    );
  });
});

ipcMain.on('window-minimize', () => {
  if (mainWindow) mainWindow.minimize();
});

ipcMain.on('window-maximize', () => {
  if (mainWindow) {
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  }
});

ipcMain.on('window-close', () => {
  if (mainWindow) mainWindow.close();
});
