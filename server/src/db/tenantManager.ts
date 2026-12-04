import crypto from 'node:crypto';
import { connectDb, connectPg, migrate, type DB } from './index.ts';
import { env } from '../env.ts';
import { decryptSecret, encryptSecret } from '../security.ts';

export interface TenantDbMetadata {
  tenantId: string;
  databaseName: string | null;
  databaseHost: string | null;
  encryptedDatabaseUrl: string | null;
  provisioningStatus: string;
  subscriptionStatus: string;
  paymentStatus: string;
}

interface CachedTenantPool {
  db: DB;
  urlHash: string;
  databaseName: string | null;
  databaseHost: string | null;
  lastUsedAt: number;
}

interface CachedTenantMeta {
  meta: TenantDbMetadata | null;
  fetchedAt: number;
}

export const DEVELOPER_PLATFORM_TENANT_ID = 't_developer_platform';

const tenantPools = new Map<string, CachedTenantPool>();
const tenantMetaCache = new Map<string, CachedTenantMeta>();
const inFlightPoolConnects = new Map<string, Promise<DB>>();
const migratedTenantKeys = new Set<string>();

const META_CACHE_TTL_MS = 30_000;

let masterDbInstance: DB | null = null;
let legacySharedDbInstance: DB | null = null;
let idleSweepTimer: NodeJS.Timeout | null = null;

/** Strip credentials from any database URL or error message before logging. */
export function sanitizeDbErrorMessage(input: unknown): string {
  const raw = input instanceof Error ? input.message : String(input ?? 'Unknown error');
  return raw
    .replace(/postgres(?:ql)?:\/\/[^@\s]+@/gi, 'postgresql://***:***@')
    .replace(/(password|secret|token|key)=[^\s&]+/gi, '$1=***')
    .slice(0, 500);
}

/** Parse safe host + database name from a PostgreSQL URL without storing credentials. */
export function extractDbHostAndName(dbUrl: string): { host: string | null; databaseName: string | null } {
  try {
    const u = new URL(dbUrl);
    const databaseName = u.pathname.replace(/^\//, '') || null;
    return { host: u.hostname || null, databaseName };
  } catch {
    return { host: null, databaseName: null };
  }
}

export function encryptTenantDbUrl(plainUrl: string): string {
  return encryptSecret(plainUrl, env.dbEncryptionKey);
}

export function decryptTenantDbUrl(encryptedUrl: string | null | undefined): string | null {
  if (!encryptedUrl) return null;
  // Support encrypted value (enc$...) using dedicated encryption key, with fallback to jwtSecret for key rotation compatibility
  const decrypted = decryptSecret(encryptedUrl, env.dbEncryptionKey);
  if (decrypted) return decrypted;
  if (env.jwtSecret && env.jwtSecret !== env.dbEncryptionKey) {
    return decryptSecret(encryptedUrl, env.jwtSecret);
  }
  return null;
}

function startIdleSweep() {
  if (idleSweepTimer) return;
  idleSweepTimer = setInterval(() => {
    const now = Date.now();
    for (const [tenantId, entry] of tenantPools.entries()) {
      if (now - entry.lastUsedAt > env.tenantPoolIdleEvictMs) {
        tenantPools.delete(tenantId);
        entry.db.close().catch(() => {});
      }
    }
  }, 60_000);
  idleSweepTimer.unref?.();
}

/**
 * Initializes the Master Database (and optional legacy shared fallback pool if DATABASE_URL differs),
 * and runs pending Master DB migrations.
 */
export async function initDatabaseManager(existingMasterDb?: DB): Promise<{ masterDb: DB; applied: number[] }> {
  if (existingMasterDb) {
    masterDbInstance = existingMasterDb;
    legacySharedDbInstance = existingMasterDb;
    startIdleSweep();
    return { masterDb: existingMasterDb, applied: [] };
  }

  const masterUrl = env.masterDatabaseUrl || env.databaseUrl;
  if (!masterUrl) {
    throw new Error('MASTER_DATABASE_URL or DATABASE_URL must be configured.');
  }

  const masterDb = await connectDb(masterUrl);
  const applied = await migrate(masterDb);
  masterDbInstance = masterDb;

  if (env.databaseUrl && env.databaseUrl !== masterUrl) {
    legacySharedDbInstance = await connectPg(env.databaseUrl, {
      max: env.tenantPoolMax,
      idleTimeoutMillis: env.tenantPoolIdleTimeoutMs,
    });
  } else {
    legacySharedDbInstance = masterDb;
  }

  startIdleSweep();
  return { masterDb, applied };
}

export function setDatabaseManagerForRuntime(masterDb: DB, legacyDb?: DB) {
  masterDbInstance = masterDb;
  legacySharedDbInstance = legacyDb ?? masterDb;
}

export function getMasterDb(): DB {
  if (!masterDbInstance) {
    throw new Error('Database manager is not initialized yet.');
  }
  return masterDbInstance;
}

export function getLegacySharedDb(): DB {
  if (legacySharedDbInstance) return legacySharedDbInstance;
  return getMasterDb();
}

export function invalidateTenantPoolCache(tenantId?: string) {
  if (tenantId) {
    tenantMetaCache.delete(tenantId);
    const existing = tenantPools.get(tenantId);
    if (existing) {
      tenantPools.delete(tenantId);
      existing.db.close().catch(() => {});
    }
  } else {
    tenantMetaCache.clear();
    for (const [tid, entry] of tenantPools.entries()) {
      tenantPools.delete(tid);
      entry.db.close().catch(() => {});
    }
  }
}

export async function getTenantDbMetadata(tenantId: string, masterDbOverride?: DB): Promise<TenantDbMetadata | null> {
  if (!tenantId || tenantId === DEVELOPER_PLATFORM_TENANT_ID) return null;
  const cached = tenantMetaCache.get(tenantId);
  if (cached && Date.now() - cached.fetchedAt < META_CACHE_TTL_MS) {
    return cached.meta;
  }
  const mdb = masterDbOverride ?? masterDbInstance;
  if (!mdb) return null;

  const row = await mdb.one<any>(
    `SELECT id, database_name, database_host, encrypted_database_url,
            provisioning_status, subscription_status, payment_status
     FROM tenants
     WHERE id = ?
     LIMIT 1`,
    [tenantId]
  );

  const meta: TenantDbMetadata | null = row
    ? {
        tenantId: row.id,
        databaseName: row.databaseName ?? row.database_name ?? null,
        databaseHost: row.databaseHost ?? row.database_host ?? null,
        encryptedDatabaseUrl: row.encryptedDatabaseUrl ?? row.encrypted_database_url ?? null,
        provisioningStatus: String(row.provisioningStatus ?? row.provisioning_status ?? 'legacy_shared'),
        subscriptionStatus: String(row.subscriptionStatus ?? row.subscription_status ?? 'active'),
        paymentStatus: String(row.paymentStatus ?? row.payment_status ?? 'pending'),
      }
    : null;

  tenantMetaCache.set(tenantId, { meta, fetchedAt: Date.now() });
  return meta;
}

function evictLeastRecentlyUsedPoolIfNeeded() {
  if (tenantPools.size < env.tenantPoolMaxActive) return;
  let oldestKey: string | null = null;
  let oldestTs = Infinity;
  for (const [key, entry] of tenantPools.entries()) {
    if (entry.lastUsedAt < oldestTs) {
      oldestTs = entry.lastUsedAt;
      oldestKey = key;
    }
  }
  if (oldestKey) {
    const entry = tenantPools.get(oldestKey);
    tenantPools.delete(oldestKey);
    entry?.db.close().catch(() => {});
  }
}

/**
 * Resolves the isolated PostgreSQL connection pool for the given tenantId.
 * - Platform developer tenant -> Master DB
 * - Tenant with encrypted_database_url -> Decrypts URL & reuses/creates dedicated pg.Pool
 * - Legacy/demo/unprovisioned tenant -> Falls back cleanly to legacySharedDb/masterDb
 */
export async function getTenantDb(tenantId: string, masterDbOverride?: DB): Promise<DB> {
  if (!tenantId || tenantId === DEVELOPER_PLATFORM_TENANT_ID) {
    return masterDbOverride ?? getMasterDb();
  }

  const meta = await getTenantDbMetadata(tenantId, masterDbOverride);
  if (!meta || !meta.encryptedDatabaseUrl) {
    return masterDbOverride && masterDbOverride !== masterDbInstance
      ? masterDbOverride
      : getLegacySharedDb();
  }

  const plainUrl = decryptTenantDbUrl(meta.encryptedDatabaseUrl);
  if (!plainUrl) {
    throw new Error(`Unable to decrypt database connection credentials for tenant ${tenantId}. Check DB_ENCRYPTION_KEY.`);
  }

  const urlHash = crypto.createHash('sha256').update(plainUrl).digest('hex');
  const existing = tenantPools.get(tenantId);
  if (existing && existing.urlHash === urlHash) {
    existing.lastUsedAt = Date.now();
    return existing.db;
  }

  if (existing && existing.urlHash !== urlHash) {
    tenantPools.delete(tenantId);
    existing.db.close().catch(() => {});
  }

  const inFlightKey = `${tenantId}:${urlHash}`;
  const pendingConnect = inFlightPoolConnects.get(inFlightKey);
  if (pendingConnect) {
    return pendingConnect;
  }

  const connectPromise = (async () => {
    evictLeastRecentlyUsedPoolIfNeeded();
    const db = await connectPg(plainUrl, {
      max: env.tenantPoolMax,
      idleTimeoutMillis: env.tenantPoolIdleTimeoutMs,
      connectionTimeoutMillis: 20_000,
      warmPing: false,
    });
    if (!migratedTenantKeys.has(inFlightKey)) {
      await migrate(db, { tenantId });
      migratedTenantKeys.add(inFlightKey);
    }
    tenantPools.set(tenantId, {
      db,
      urlHash,
      databaseName: meta.databaseName,
      databaseHost: meta.databaseHost,
      lastUsedAt: Date.now(),
    });
    return db;
  })();

  inFlightPoolConnects.set(inFlightKey, connectPromise);
  try {
    return await connectPromise;
  } finally {
    inFlightPoolConnects.delete(inFlightKey);
  }
}

export async function closeAllDatabasePools(): Promise<void> {
  if (idleSweepTimer) {
    clearInterval(idleSweepTimer);
    idleSweepTimer = null;
  }
  const closes: Promise<unknown>[] = [];
  for (const [tid, entry] of tenantPools.entries()) {
    tenantPools.delete(tid);
    closes.push(entry.db.close().catch(() => {}));
  }
  if (legacySharedDbInstance && legacySharedDbInstance !== masterDbInstance) {
    closes.push(legacySharedDbInstance.close().catch(() => {}));
    legacySharedDbInstance = null;
  }
  if (masterDbInstance) {
    closes.push(masterDbInstance.close().catch(() => {}));
    masterDbInstance = null;
  }
  tenantMetaCache.clear();
  await Promise.allSettled(closes);
}

export function getActiveTenantPoolStats(): Array<{
  tenantId: string;
  databaseName: string | null;
  databaseHost: string | null;
  lastUsedAt: string;
}> {
  const out: Array<{ tenantId: string; databaseName: string | null; databaseHost: string | null; lastUsedAt: string }> = [];
  for (const [tenantId, entry] of tenantPools.entries()) {
    out.push({
      tenantId,
      databaseName: entry.databaseName,
      databaseHost: entry.databaseHost,
      lastUsedAt: new Date(entry.lastUsedAt).toISOString(),
    });
  }
  return out;
}

// -----------------------------------------------------------------------------
// Master User Directory Helpers (maps login identifiers to tenant databases)
// -----------------------------------------------------------------------------

export interface UserDirectorySyncInput {
  tenantId: string;
  userId: string;
  email?: string | null;
  username?: string | null;
  employeeCode?: string | null;
  role: string;
  active?: boolean;
}

export async function syncUserToDirectory(masterDb: DB, entry: UserDirectorySyncInput): Promise<void> {
  if (!entry.tenantId || !entry.userId) return;
  const id = `mud_${crypto.createHash('md5').update(`${entry.tenantId}:${entry.userId}`).digest('hex')}`;
  const email = entry.email ? String(entry.email).trim().toLowerCase() : null;
  const username = entry.username ? String(entry.username).trim().toLowerCase() : null;
  const employeeCode = (entry.employeeCode || entry.userId).trim().toUpperCase();
  const active = entry.active !== false;

  await masterDb.exec(
    `INSERT INTO master_user_directory (id, tenant_id, user_id, email, username, employee_code, role, active, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, now())
     ON CONFLICT (tenant_id, user_id)
     DO UPDATE SET
       email = COALESCE(EXCLUDED.email, master_user_directory.email),
       username = COALESCE(EXCLUDED.username, master_user_directory.username),
       employee_code = COALESCE(EXCLUDED.employee_code, master_user_directory.employee_code),
       role = EXCLUDED.role,
       active = EXCLUDED.active,
       updated_at = now()`,
    [id, entry.tenantId, entry.userId, email, username, employeeCode, entry.role, active]
  ).catch((err) => {
    console.warn('[MasterUserDirectory] Sync warning:', sanitizeDbErrorMessage(err));
  });
}

export async function removeUserFromDirectory(masterDb: DB, tenantId: string, userId: string): Promise<void> {
  if (!tenantId || !userId) return;
  await masterDb.exec(
    'DELETE FROM master_user_directory WHERE tenant_id = ? AND user_id = ?',
    [tenantId, userId]
  ).catch(() => {});
}

export async function resolveCandidateTenantsFromDirectory(
  masterDb: DB,
  rawLogin: string,
  explicitTenantId?: string | null
): Promise<Array<{ tenantId: string; userId: string; role: string }>> {
  const trimmed = rawLogin.trim();
  const lower = trimmed.toLowerCase();
  const upper = trimmed.toUpperCase();
  const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed);
  const cleanUsername = lower.startsWith('@') ? lower.slice(1) : lower;

  const whereScope = explicitTenantId ? ' AND d.tenant_id = ?' : '';
  const scopeParams = explicitTenantId ? [explicitTenantId] : [];

  if (isEmail) {
    return masterDb.query<{ tenantId: string; userId: string; role: string }>(
      `SELECT d.tenant_id, d.user_id, d.role
       FROM master_user_directory d
       WHERE lower(d.email) = ?${whereScope}
       ORDER BY d.updated_at DESC`,
      [lower, ...scopeParams]
    ).catch(() => []);
  }

  return masterDb.query<{ tenantId: string; userId: string; role: string }>(
    `SELECT d.tenant_id, d.user_id, d.role
     FROM master_user_directory d
     WHERE (lower(d.username) = ? OR upper(d.employee_code) = ? OR lower(d.user_id) = ? OR lower(d.email) = ?)${whereScope}
     ORDER BY d.updated_at DESC`,
    [cleanUsername, upper, lower, `${cleanUsername}@billing.local`, ...scopeParams]
  ).catch(() => []);
}
