import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import selfsigned from 'selfsigned';
import { env } from './env.ts'; // must be first: it loads .env before anything reads process.env
import { closeAllDatabasePools, initDatabaseManager } from './db/tenantManager.ts';
import { createApp } from './app.ts';
import { verifyMailer } from './services/mailer.ts';
import { ensureDeveloperPlatformAccount } from './services/subscriptionService.ts';

// Guard process against unhandled socket resets (e.g. ECONNRESET on idle postgres connection drops)
process.on('uncaughtException', (err: any) => {
  if (err?.code === 'ECONNRESET' || err?.message?.includes('ECONNRESET')) {
    console.warn(JSON.stringify({ level: 'warn', msg: 'Handled transient socket ECONNRESET', error: err.message }));
    return;
  }
  console.error(JSON.stringify({ level: 'error', msg: 'Uncaught exception', error: err?.stack || err?.message || String(err) }));
  if (err?.code === 'EADDRINUSE') {
    process.exit(1);
  }
});

process.on('unhandledRejection', (reason: any) => {
  console.warn(JSON.stringify({ level: 'warn', msg: 'Handled unhandled promise rejection', error: reason?.message || String(reason) }));
});

async function main() {
  const { masterDb, applied } = await initDatabaseManager();
  if (applied.length) console.log(JSON.stringify({ level: 'info', msg: 'master migrations applied', versions: applied }));
  await ensureDeveloperPlatformAccount(masterDb).catch((err) => console.warn('[DeveloperSeed] Error:', err?.message));

  const staticDir = fs.existsSync(env.staticDir) ? env.staticDir : undefined;
  const app = createApp(masterDb, { secret: env.jwtSecret, ttlSeconds: env.jwtTtlSeconds, staticDir, masterDb });
  const server = http.createServer(app);
  server.keepAliveTimeout = 65_000;
  server.on('error', (err: any) => {
    console.error(JSON.stringify({ level: 'error', msg: 'http server error', port: env.port, error: err?.message ?? String(err) }));
    process.exit(1);
  });
  server.listen(env.port, () => {
    console.log(JSON.stringify({ level: 'info', msg: 'billing server started', port: env.port, driver: masterDb.driver, serving: staticDir ? 'api + web app' : 'api only' }));
    verifyMailer().catch((err) => console.error('[Mailer] Startup check error:', err));
    // Signal PM2 that the server is ready to accept incoming requests (zero-downtime)
    if (typeof process.send === 'function') {
      process.send('ready');
    }
  });

  let httpsServer: https.Server | undefined;
  try {
    const certData = await selfsigned.generate();
    httpsServer = https.createServer({ key: certData.private, cert: certData.cert }, app);
    httpsServer.keepAliveTimeout = 65_000;
    const httpsPort = env.port + 443;
    httpsServer.on('error', (err: any) => {
      console.warn(JSON.stringify({ level: 'warn', msg: 'https server could not start, continuing with http only', port: httpsPort, error: String(err?.message ?? err) }));
      httpsServer = undefined;
    });
    httpsServer.listen(httpsPort, () => {
      console.log(JSON.stringify({ level: 'info', msg: 'secure mobile scanner https server started', port: httpsPort }));
    });
  } catch (err: any) {
    console.warn(JSON.stringify({ level: 'warn', msg: 'https server could not start, continuing with http only', error: String(err?.message ?? err) }));
  }

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    const forceTimer = setTimeout(() => {
      closeAllDatabasePools().finally(() => process.exit(0));
    }, 1000);
    forceTimer.unref?.();

    try {
      httpsServer?.closeAllConnections?.();
      httpsServer?.close();
    } catch {}
    try {
      server.closeAllConnections?.();
      server.close(() => {
        clearTimeout(forceTimer);
        closeAllDatabasePools().finally(() => process.exit(0));
      });
    } catch {
      clearTimeout(forceTimer);
      closeAllDatabasePools().finally(() => process.exit(0));
    }
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main().catch((e) => {
  console.error(JSON.stringify({ level: 'fatal', msg: String(e?.message ?? e) }));
  process.exit(1);
});

