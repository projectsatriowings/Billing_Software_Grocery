import fs from 'node:fs';
import path from 'node:path';
import { connectPg, j, migrate, type DB } from '../db/index.ts';
import {
  decryptTenantDbUrl,
  encryptTenantDbUrl,
  invalidateTenantPoolCache,
  sanitizeDbErrorMessage,
  syncUserToDirectory,
} from '../db/tenantManager.ts';
import { createNeonDatabaseForTenant, deleteNeonDatabaseForTenant, isNeonProvisioningConfigured } from './neonService.ts';
import { hashPassword, newId } from '../security.ts';
import { DEVELOPER_PLATFORM_TENANT_ID } from '../db/tenantManager.ts';
import { invalidateSubscriptionCache } from './subscriptionService.ts';

export interface ProvisionTenantResult {
  tenantId: string;
  databaseName: string;
  databaseHost: string | null;
  provisioningStatus: 'active' | 'legacy_shared' | 'provisioning_failed';
  alreadyProvisioned?: boolean;
  error?: string;
}

const inFlightProvisions = new Map<string, Promise<ProvisionTenantResult>>();

async function logProvisionStep(
  masterDb: DB,
  tenantId: string,
  status: string,
  step: string,
  opts?: { databaseName?: string | null; databaseHost?: string | null; errorMessage?: string | null }
) {
  await masterDb.exec(
    `INSERT INTO tenant_provisioning_logs (id, tenant_id, status, database_name, database_host, step, error_message)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      newId('tpl'),
      tenantId,
      status,
      opts?.databaseName ?? null,
      opts?.databaseHost ?? null,
      step,
      opts?.errorMessage ? sanitizeDbErrorMessage(opts.errorMessage) : null,
    ]
  ).catch(() => {});
}

/**
 * Idempotently provisions a dedicated Neon PostgreSQL database for a verified customer tenant:
 * 1. Serializes concurrent requests for the same tenantId.
 * 2. Skips creation if database + migrations + active status are already complete.
 * 3. Creates (or reuses) the Neon PostgreSQL database & stores AES-256-GCM encrypted connection URL in Master DB.
 * 4. Runs all schema migrations inside the customer's dedicated database.
 * 5. Creates the tenant shop profile and initial Admin (owner) user inside the customer's database.
 * 6. Preserves verified payment_status even if database provisioning fails so safe retries succeed.
 */
export async function provisionTenantDatabase(
  masterDb: DB,
  tenantId: string,
  opts?: { adminPassword?: string; actorId?: string; actorName?: string; forceRetry?: boolean }
): Promise<ProvisionTenantResult> {
  const existingLock = inFlightProvisions.get(tenantId);
  if (existingLock) {
    return existingLock;
  }

  const runPromise = executeProvision(masterDb, tenantId, opts);
  inFlightProvisions.set(tenantId, runPromise);
  try {
    return await runPromise;
  } finally {
    inFlightProvisions.delete(tenantId);
  }
}

async function executeProvision(
  masterDb: DB,
  tenantId: string,
  opts?: { adminPassword?: string; actorId?: string; actorName?: string; forceRetry?: boolean }
): Promise<ProvisionTenantResult> {
  const tenant = await masterDb.one<any>('SELECT * FROM tenants WHERE id = ?', [tenantId]);
  if (!tenant) {
    throw new Error(`Tenant "${tenantId}" not found in Master Database.`);
  }

  const currentProvStatus = String(tenant.provisioningStatus ?? tenant.provisioning_status ?? 'pending_payment');
  const existingEncUrl = tenant.encryptedDatabaseUrl ?? tenant.encrypted_database_url ?? null;
  const existingDbName = tenant.databaseName ?? tenant.database_name ?? null;
  const existingDbHost = tenant.databaseHost ?? tenant.database_host ?? null;

  // Idempotency: Already provisioned and active with encrypted URL stored
  if (currentProvStatus === 'active' && existingEncUrl && !opts?.forceRetry) {
    return {
      tenantId,
      databaseName: existingDbName || 'neondb',
      databaseHost: existingDbHost,
      provisioningStatus: 'active',
      alreadyProvisioned: true,
    };
  }

  let dbName = existingDbName;
  let dbHost = existingDbHost;
  let plainUrl = decryptTenantDbUrl(existingEncUrl);

  // Pre-flight check: if Neon API is not configured, verify shared/master DB readiness instead of locking out paid customers
  if (!plainUrl && !isNeonProvisioningConfigured()) {
    const ownerRow = await masterDb.one<any>(
      "SELECT id FROM users WHERE tenant_id = ? AND role = 'owner' AND active = TRUE LIMIT 1",
      [tenantId]
    );
    const migrationRow = await masterDb.one<any>(
      'SELECT max(version) AS max_ver FROM schema_migrations'
    ).catch(() => null);

    const payStatus = String(tenant.paymentStatus ?? tenant.payment_status ?? 'pending');
    const sharedReady = Boolean(ownerRow && migrationRow && (payStatus === 'paid' || payStatus === 'waived' || payStatus === 'trial'));

    if (!sharedReady) {
      const safeErr = 'Neon provisioning credentials (NEON_API_KEY) are not configured in .env and shared workspace is not ready.';
      await logProvisionStep(masterDb, tenantId, 'provisioning_failed', 'missing_neon_credentials', {
        databaseName: dbName,
        databaseHost: dbHost,
        errorMessage: safeErr,
      });
      return {
        tenantId,
        databaseName: dbName || '',
        databaseHost: dbHost,
        provisioningStatus: 'provisioning_failed',
        error: safeErr,
      };
    }

    const targetSubStatus = payStatus === 'trial' ? 'trial' : 'active';
    await masterDb.tx(async (q) => {
      await q.exec(
        `UPDATE tenants
         SET provisioning_status = 'legacy_shared',
             provisioning_error = NULL,
             subscription_status = ?,
             pending_admin_password_hash = NULL,
             updated_at = now()
         WHERE id = ?`,
        [targetSubStatus, tenantId]
      );
      await q.exec(
        `UPDATE customer_subscriptions
         SET status = ?,
             activated_by = COALESCE(activated_by, ?),
             activated_by_name = COALESCE(activated_by_name, ?),
             activated_at = COALESCE(activated_at, now()),
             updated_at = now()
         WHERE tenant_id = ?`,
        [targetSubStatus, opts?.actorId || null, opts?.actorName || 'Shared Workspace Verifier', tenantId]
      );
    });

    await logProvisionStep(masterDb, tenantId, 'legacy_shared', 'shared_db_verified', {
      databaseName: dbName,
      databaseHost: dbHost,
    });
    invalidateTenantPoolCache(tenantId);
    invalidateSubscriptionCache(tenantId);

    return {
      tenantId,
      databaseName: dbName || 'shared',
      databaseHost: dbHost,
      provisioningStatus: 'legacy_shared',
    };
  }

  await masterDb.exec(
    `UPDATE tenants
     SET provisioning_status = 'provisioning',
         subscription_status = CASE WHEN subscription_status IN ('pending_payment','payment_verified','provisioning_failed','new') THEN 'provisioning' ELSE subscription_status END,
         provisioning_error = NULL,
         updated_at = now()
     WHERE id = ?`,
    [tenantId]
  );
  await masterDb.exec(
    `UPDATE customer_subscriptions
     SET status = CASE WHEN status IN ('new','pending_payment','payment_verified','provisioning_failed') THEN 'provisioning' ELSE status END,
         updated_at = now()
     WHERE tenant_id = ?`,
    [tenantId]
  ).catch(() => {});

  await logProvisionStep(masterDb, tenantId, 'provisioning', 'started', { databaseName: dbName, databaseHost: dbHost });

  let tempDb: DB | null = null;
  try {
    // Step 1: Create Neon PostgreSQL database if encrypted URL is not stored yet
    if (!plainUrl) {
      if (!isNeonProvisioningConfigured()) {
        throw new Error('Neon provisioning credentials (NEON_API_KEY) are not configured.');
      }
      const neonRes = await createNeonDatabaseForTenant({
        tenantId,
        shopName: tenant.shopName || tenant.shop_name || tenant.name || 'shop',
        existingDatabaseName: dbName,
        existingRoleName: tenant.neonRoleName ?? tenant.neon_role_name ?? null,
        existingProjectId: tenant.neonProjectId ?? tenant.neon_project_id ?? null,
        existingBranchId: tenant.neonBranchId ?? tenant.neon_branch_id ?? null,
      });

      plainUrl = neonRes.connectionUrl;
      dbName = neonRes.databaseName;
      dbHost = neonRes.databaseHost;
      const encUrl = encryptTenantDbUrl(plainUrl);

      // Persist encrypted connection details immediately so retries remain 100% idempotent
      await masterDb.exec(
        `UPDATE tenants
         SET database_name = ?,
             database_host = ?,
             encrypted_database_url = ?,
             neon_project_id = ?,
             neon_branch_id = ?,
             neon_role_name = ?,
             updated_at = now()
         WHERE id = ?`,
        [dbName, dbHost, encUrl, neonRes.projectId, neonRes.branchId, neonRes.roleName, tenantId]
      );
      await logProvisionStep(masterDb, tenantId, 'provisioning', 'neon_database_created', {
        databaseName: dbName,
        databaseHost: dbHost,
      });
    }

    // Step 2: Connect to the dedicated customer database & run all application + tenant-specific migrations
    tempDb = await connectPg(plainUrl, { max: 3, idleTimeoutMillis: 30_000, warmPing: false });
    const applied = await migrate(tempDb, { tenantId });
    await logProvisionStep(masterDb, tenantId, 'provisioning', `migrations_applied:${applied.length}`, {
      databaseName: dbName,
      databaseHost: dbHost,
    });

    // Step 3: Seed shop tenant record and initial Admin (owner) account inside customer's database
    const shopName = tenant.shopName || tenant.shop_name || tenant.name;
    const ownerEmail = (tenant.email || tenant.ownerEmail || tenant.owner_email || '').trim().toLowerCase();
    const ownerName = tenant.ownerName || tenant.owner_name || 'Shop Owner';
    const locationsJson = typeof tenant.locations === 'string' ? tenant.locations : JSON.stringify(tenant.locations || ['MAIN']);
    const planLower = String(tenant.subscriptionPlan || tenant.subscription_plan || tenant.plan || 'standard').toLowerCase();

    await tempDb.tx(async (q) => {
      await q.exec(
        `INSERT INTO tenants
          (id, name, shop_name, owner_name, email, owner_email, phone, mobile_number, business_type, gstin, state_code, address, upi_id, invoice_prefix, language, locations, plan, subscription_plan, subscription_status, payment_status, provisioning_status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?, ?, 'active', 'paid', 'active')
         ON CONFLICT (id) DO UPDATE SET
           name = EXCLUDED.name,
           shop_name = EXCLUDED.shop_name,
           owner_name = COALESCE(EXCLUDED.owner_name, tenants.owner_name),
           email = COALESCE(EXCLUDED.email, tenants.email),
           owner_email = COALESCE(EXCLUDED.owner_email, tenants.owner_email),
           phone = COALESCE(EXCLUDED.phone, tenants.phone),
           mobile_number = COALESCE(EXCLUDED.mobile_number, tenants.mobile_number),
           updated_at = now()`,
        [
          tenantId,
          shopName,
          shopName,
          ownerName,
          ownerEmail || null,
          ownerEmail || null,
          tenant.phone || tenant.mobileNumber || tenant.mobile_number || null,
          tenant.mobileNumber || tenant.mobile_number || tenant.phone || null,
          tenant.businessType || tenant.business_type || 'general',
          tenant.gstin || null,
          tenant.stateCode || tenant.state_code || '33',
          tenant.address || null,
          tenant.upiId || tenant.upi_id || null,
          tenant.invoicePrefix || tenant.invoice_prefix || 'INV',
          tenant.language || 'en',
          locationsJson,
          planLower,
          planLower.toUpperCase(),
        ]
      );

      // Find pending owner account from Master DB users or pending hash
      const masterOwner = await masterDb.one<any>(
        "SELECT id, name, email, username, password_hash, branch_id, assigned_location, assigned_counter, allowed_locations FROM users WHERE tenant_id = ? AND role = 'owner' ORDER BY created_at ASC LIMIT 1",
        [tenantId]
      );

      const pendingHash =
        (opts?.adminPassword ? hashPassword(opts.adminPassword) : null) ||
        tenant.pendingAdminPasswordHash ||
        tenant.pending_admin_password_hash ||
        masterOwner?.passwordHash ||
        masterOwner?.password_hash;

      if (ownerEmail && pendingHash) {
        const existingOwnerInTenant = await q.one<any>(
          "SELECT id FROM users WHERE tenant_id = ? AND (role = 'owner' OR lower(email) = ?) LIMIT 1",
          [tenantId, ownerEmail]
        );

        const adminUserId = existingOwnerInTenant?.id || masterOwner?.id || newId('u');
        if (!existingOwnerInTenant) {
          await q.exec(
            `INSERT INTO users (id, tenant_id, name, email, username, password_hash, role, active, status, assigned_location, assigned_counter, allowed_locations)
             VALUES (?, ?, ?, ?, ?, ?, 'owner', TRUE, 'ACTIVE', ?, ?, ?::jsonb)
             ON CONFLICT (id) DO NOTHING`,
            [
              adminUserId,
              tenantId,
              masterOwner?.name || ownerName,
              ownerEmail,
              masterOwner?.username || null,
              pendingHash,
              masterOwner?.assignedLocation || masterOwner?.assigned_location || 'MAIN',
              masterOwner?.assignedCounter || masterOwner?.assigned_counter || 'COUNTER-1',
              typeof (masterOwner?.allowedLocations || masterOwner?.allowed_locations) === 'string'
                ? (masterOwner?.allowedLocations || masterOwner?.allowed_locations)
                : JSON.stringify(masterOwner?.allowedLocations || masterOwner?.allowed_locations || ['MAIN']),
            ]
          );
        }

        await syncUserToDirectory(masterDb, {
          tenantId,
          userId: adminUserId,
          email: ownerEmail,
          username: masterOwner?.username || null,
          employeeCode: adminUserId,
          role: 'owner',
          active: true,
        });
      }
    });

    // Step 4: Activate Master DB tenant & subscription statuses, clear temporary password hash
    await masterDb.tx(async (q) => {
      await q.exec(
        `UPDATE tenants
         SET provisioning_status = 'active',
             provisioning_error = NULL,
             provisioned_at = COALESCE(provisioned_at, now()),
             subscription_status = 'active',
             payment_status = CASE WHEN payment_status = 'trial' THEN 'trial' ELSE 'paid' END,
             pending_admin_password_hash = NULL,
             updated_at = now()
         WHERE id = ?`,
        [tenantId]
      );
      await q.exec(
        `UPDATE customer_subscriptions
         SET status = CASE WHEN payment_status = 'trial' THEN 'trial' ELSE 'active' END,
             activated_by = COALESCE(activated_by, ?),
             activated_by_name = COALESCE(activated_by_name, ?),
             activated_at = COALESCE(activated_at, now()),
             updated_at = now()
         WHERE tenant_id = ?`,
        [opts?.actorId || null, opts?.actorName || 'Neon Provisioner', tenantId]
      );
    });

    await logProvisionStep(masterDb, tenantId, 'active', 'completed', {
      databaseName: dbName,
      databaseHost: dbHost,
    });

    invalidateTenantPoolCache(tenantId);
    invalidateSubscriptionCache(tenantId);

    return {
      tenantId,
      databaseName: dbName || 'neondb',
      databaseHost: dbHost,
      provisioningStatus: 'active',
    };
  } catch (err: any) {
    const safeErr = sanitizeDbErrorMessage(err);
    // Preserve verified payment_status (and existing active/trial access) on failure so retries never lose payment confirmation
    await masterDb.exec(
      `UPDATE tenants
       SET provisioning_status = 'provisioning_failed',
           provisioning_error = ?,
           subscription_status = CASE WHEN subscription_status IN ('active', 'trial') THEN subscription_status ELSE 'provisioning_failed' END,
           updated_at = now()
       WHERE id = ?`,
      [safeErr, tenantId]
    ).catch(() => {});
    await masterDb.exec(
      `UPDATE customer_subscriptions
       SET status = CASE WHEN status IN ('active', 'trial') THEN status ELSE 'provisioning_failed' END,
           updated_at = now()
       WHERE tenant_id = ?`,
      [tenantId]
    ).catch(() => {});

    await logProvisionStep(masterDb, tenantId, 'provisioning_failed', 'failed', {
      databaseName: dbName,
      databaseHost: dbHost,
      errorMessage: safeErr,
    });
    invalidateSubscriptionCache(tenantId);

    return {
      tenantId,
      databaseName: dbName || '',
      databaseHost: dbHost,
      provisioningStatus: 'provisioning_failed',
      error: safeErr,
    };
  } finally {
    if (tempDb) {
      await tempDb.close().catch(() => {});
    }
  }
}

/**
 * Exports an independent JSON backup strictly from the target customer's isolated database.
 */
export async function backupCustomerDatabase(
  masterDb: DB,
  tenantId: string,
  actorId?: string | null
): Promise<{ backupId: string; databaseName: string; tableCount: number; totalRows: number; filePath: string }> {
  const tenant = await masterDb.one<any>('SELECT id, database_name, encrypted_database_url FROM tenants WHERE id = ?', [tenantId]);
  if (!tenant) throw new Error('Customer tenant not found.');

  const encUrl = tenant.encryptedDatabaseUrl ?? tenant.encrypted_database_url;
  const dbName = tenant.databaseName ?? tenant.database_name ?? 'shared';
  const plainUrl = decryptTenantDbUrl(encUrl);

  const backupId = newId('bkp');
  const backupDir = path.resolve('backups', 'tenants', tenantId.replace(/[^a-zA-Z0-9_-]/g, '_'));
  fs.mkdirSync(backupDir, { recursive: true });

  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const filePath = path.join(backupDir, `${tenantId}-${ts}.json`);

  let isolatedDb: DB | null = null;
  let shouldClose = false;
  try {
    if (plainUrl) {
      isolatedDb = await connectPg(plainUrl, { max: 2, idleTimeoutMillis: 30_000, warmPing: false });
      shouldClose = true;
    } else {
      isolatedDb = masterDb;
    }

    const tablesRes = await isolatedDb.query<{ tableName: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`
    );
    const data: Record<string, { rowCount: number; rows: unknown[] }> = {};
    let totalRows = 0;

    for (const t of tablesRes) {
      const tbl = t.tableName;
      if (!/^[a-zA-Z0-9_]+$/.test(tbl)) continue;
      // When falling back to shared DB (legacy tenant), isolate rows strictly by tenant_id
      const hasTenantCol = !plainUrl
        ? await isolatedDb.one(
            `SELECT 1 AS x FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ? AND column_name = 'tenant_id'`,
            [tbl]
          )
        : null;

      const rows = hasTenantCol
        ? await isolatedDb.query(`SELECT * FROM "${tbl}" WHERE tenant_id = ?`, [tenantId])
        : plainUrl
        ? await isolatedDb.query(`SELECT * FROM "${tbl}"`)
        : [];

      data[tbl] = { rowCount: rows.length, rows };
      totalRows += rows.length;
    }

    fs.writeFileSync(
      filePath,
      JSON.stringify({ backupId, tenantId, databaseName: dbName, createdAt: new Date().toISOString(), tables: data }, null, 2),
      'utf8'
    );

    await masterDb.exec(
      `INSERT INTO tenant_backup_records (id, tenant_id, database_name, status, table_count, total_rows, file_path, created_by)
       VALUES (?, ?, ?, 'completed', ?, ?, ?, ?)`,
      [backupId, tenantId, dbName, Object.keys(data).length, totalRows, filePath, actorId ?? null]
    );

    return { backupId, databaseName: dbName, tableCount: Object.keys(data).length, totalRows, filePath };
  } catch (err: any) {
    const safeErr = sanitizeDbErrorMessage(err);
    await masterDb.exec(
      `INSERT INTO tenant_backup_records (id, tenant_id, database_name, status, error_message, created_by)
       VALUES (?, ?, ?, 'failed', ?, ?)`,
      [backupId, tenantId, dbName, safeErr, actorId ?? null]
    ).catch(() => {});
    throw new Error(safeErr);
  } finally {
    if (shouldClose && isolatedDb) {
      await isolatedDb.close().catch(() => {});
    }
  }
}

/**
 * Deletes a customer's isolated Neon database (when client offboards / cancels),
 * closes any active pool, and either disconnects the DB in Master DB or deletes the tenant record.
 */
export async function deleteTenantDatabase(
  masterDb: DB,
  tenantId: string,
  opts?: { deleteTenantRecord?: boolean; actorId?: string | null; actorName?: string | null }
): Promise<{
  tenantId: string;
  databaseName: string | null;
  deletedFromNeon: boolean;
  deletedTenantRecord: boolean;
}> {
  if (!tenantId || tenantId === DEVELOPER_PLATFORM_TENANT_ID) {
    throw new Error('Cannot delete the platform tenant.');
  }
  if (inFlightProvisions.has(tenantId)) {
    throw new Error('Provisioning is currently in progress for this tenant. Wait for it to finish before deleting.');
  }

  const tenant = await masterDb.one<any>('SELECT * FROM tenants WHERE id = ?', [tenantId]);
  if (!tenant) {
    throw new Error(`Tenant "${tenantId}" not found.`);
  }

  const databaseName = tenant.databaseName ?? tenant.database_name ?? null;
  const projectId = tenant.neonProjectId ?? tenant.neon_project_id ?? null;
  const branchId = tenant.neonBranchId ?? tenant.neon_branch_id ?? null;
  const roleName = tenant.neonRoleName ?? tenant.neon_role_name ?? null;

  // Close and evict cached connection pool immediately before dropping the DB
  invalidateTenantPoolCache(tenantId);

  let deletedFromNeon = false;
  if (databaseName || projectId) {
    const res = await deleteNeonDatabaseForTenant({
      projectId,
      branchId,
      databaseName,
      roleName,
    });
    deletedFromNeon = res.deletedFromNeon;
  }

  const deleteTenantRecord = Boolean(opts?.deleteTenantRecord);
  if (deleteTenantRecord) {
    await masterDb.tx(async (q) => {
      const cols = await q.query<{ tableName?: string; table_name?: string }>(
        `SELECT table_name
         FROM information_schema.columns
         WHERE table_schema = 'public'
           AND column_name = 'tenant_id'
           AND table_name <> 'tenants'`
      );
      let remaining = cols
        .map((r) => String(r.tableName ?? r.table_name ?? '').trim())
        .filter((t) => /^[a-zA-Z0-9_]+$/.test(t));

      // Multi-pass SAVEPOINT deletion clears leaf/child tables first, then parent tables (e.g. branches, users)
      for (let pass = 0; pass < 6 && remaining.length > 0; pass++) {
        const nextRemaining: string[] = [];
        let deletedAny = false;
        for (const tbl of remaining) {
          await q.exec('SAVEPOINT del_tenant_sp');
          try {
            await q.exec(`DELETE FROM "${tbl}" WHERE tenant_id = ?`, [tenantId]);
            await q.exec('RELEASE SAVEPOINT del_tenant_sp');
            deletedAny = true;
          } catch {
            await q.exec('ROLLBACK TO SAVEPOINT del_tenant_sp');
            nextRemaining.push(tbl);
          }
        }
        remaining = nextRemaining;
        if (!deletedAny) break;
      }

      await q.exec('DELETE FROM tenants WHERE id = ?', [tenantId]);
    });
  } else {
    await masterDb.tx(async (q) => {
      await q.exec(
        `UPDATE tenants
         SET database_name = NULL,
             database_host = NULL,
             encrypted_database_url = NULL,
             neon_project_id = NULL,
             neon_branch_id = NULL,
             neon_role_name = NULL,
             provisioning_status = 'deleted',
             provisioning_error = NULL,
             subscription_status = 'cancelled',
             updated_at = now()
         WHERE id = ?`,
        [tenantId]
      );
      await q.exec(
        `UPDATE customer_subscriptions
         SET status = 'cancelled',
             notes = COALESCE(notes || E'\n', '') || ?,
             updated_at = now()
         WHERE tenant_id = ?`,
        [`Database deleted by ${opts?.actorName || 'Developer Admin'}`, tenantId]
      ).catch(() => {});
    });
    await logProvisionStep(masterDb, tenantId, 'deleted', 'database_deleted', {
      databaseName,
      databaseHost: tenant.databaseHost ?? tenant.database_host ?? null,
    });
  }

  invalidateSubscriptionCache(tenantId);
  return {
    tenantId,
    databaseName,
    deletedFromNeon,
    deletedTenantRecord: deleteTenantRecord,
  };
}

/**
 * Runs pending shared + tenant-specific migrations ONLY on a single customer's isolated Neon DB.
 * Does NOT touch Master DB or any other customer's database.
 */
export async function migrateSingleTenantDatabase(
  masterDb: DB,
  tenantId: string
): Promise<{ tenantId: string; databaseName: string; applied: number[] }> {
  if (!tenantId || tenantId === DEVELOPER_PLATFORM_TENANT_ID) {
    throw new Error('Provide a valid customer tenantId.');
  }

  const tenant = await masterDb.one<any>(
    'SELECT id, database_name, encrypted_database_url FROM tenants WHERE id = ?',
    [tenantId]
  );
  if (!tenant) {
    throw new Error(`Tenant "${tenantId}" not found.`);
  }

  const encUrl = tenant.encryptedDatabaseUrl ?? tenant.encrypted_database_url;
  const databaseName = tenant.databaseName ?? tenant.database_name ?? tenantId;
  const plainUrl = decryptTenantDbUrl(encUrl);
  if (!plainUrl) {
    throw new Error(`Tenant "${tenantId}" does not have an isolated database URL provisioned yet.`);
  }

  let tenantDb: DB | null = null;
  try {
    tenantDb = await connectPg(plainUrl, { max: 2, idleTimeoutMillis: 15_000, warmPing: false });
    const applied = await migrate(tenantDb, { tenantId });
    await logProvisionStep(masterDb, tenantId, 'active', `single_tenant_migrate:${applied.join(',') || 'up_to_date'}`, {
      databaseName,
    });
    return { tenantId, databaseName, applied };
  } finally {
    if (tenantDb) await tenantDb.close().catch(() => {});
  }
}
