import './env.ts'; // loads .env
import { connectDb, connectPg, migrate } from './db/index.ts';
import { decryptTenantDbUrl, sanitizeDbErrorMessage } from './db/tenantManager.ts';

const tenantArg = process.argv.find((a) => a.startsWith('--tenant='))?.slice('--tenant='.length).trim();
const masterOnly = process.argv.includes('--master-only');

const db = await connectDb();
try {
  if (tenantArg) {
    // Migrate ONLY the specified tenant's isolated Neon database (does NOT touch other customers or Master DB)
    const row = await db.one<any>(
      'SELECT id, database_name, encrypted_database_url FROM tenants WHERE id = ?',
      [tenantArg]
    );
    if (!row) {
      throw new Error(`Tenant "${tenantArg}" not found in Master Database.`);
    }
    const dbName = row.databaseName ?? row.database_name ?? tenantArg;
    const url = decryptTenantDbUrl(row.encryptedDatabaseUrl ?? row.encrypted_database_url);
    if (!url) {
      throw new Error(`Tenant "${tenantArg}" does not have a provisioned database URL yet.`);
    }
    let tDb = null;
    try {
      tDb = await connectPg(url, { max: 2, idleTimeoutMillis: 15_000, warmPing: false });
      const tApplied = await migrate(tDb, { tenantId: tenantArg });
      console.log(
        tApplied.length
          ? `Tenant ${tenantArg} (${dbName}): applied migrations ${tApplied.join(', ')}`
          : `Tenant ${tenantArg} (${dbName}) is already up to date.`
      );
    } finally {
      if (tDb) await tDb.close().catch(() => {});
    }
  } else {
    const applied = await migrate(db);
    console.log(applied.length ? `Applied master migrations: ${applied.join(', ')}` : 'Master database is already up to date.');

    if (!masterOnly) {
      // Also apply pending schema migrations to all provisioned isolated tenant databases
      const tenants = await db.query<any>(
        `SELECT id, database_name, encrypted_database_url
         FROM tenants
         WHERE encrypted_database_url IS NOT NULL AND encrypted_database_url <> ''`
      ).catch(() => []);

      for (const t of tenants) {
        const dbName = t.databaseName ?? t.database_name ?? t.id;
        const url = decryptTenantDbUrl(t.encryptedDatabaseUrl ?? t.encrypted_database_url);
        if (!url) {
          console.warn(`Skipping tenant ${t.id} (${dbName}): unable to decrypt database URL.`);
          continue;
        }
        let tDb = null;
        try {
          tDb = await connectPg(url, { max: 2, idleTimeoutMillis: 15_000, warmPing: false });
          const tApplied = await migrate(tDb, { tenantId: t.id });
          if (tApplied.length) {
            console.log(`Tenant ${t.id} (${dbName}): applied migrations ${tApplied.join(', ')}`);
          }
        } catch (err) {
          console.error(`Tenant ${t.id} (${dbName}) migration error:`, sanitizeDbErrorMessage(err));
        } finally {
          if (tDb) await tDb.close().catch(() => {});
        }
      }
    }
  }
} finally {
  await db.close();
}
