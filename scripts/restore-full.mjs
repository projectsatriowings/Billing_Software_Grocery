import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

function getArg(name) {
  const prefix = `--${name}=`;
  const found = process.argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : undefined;
}

const targetUrl = getArg('url') || process.env.TARGET_DATABASE_URL || process.env.DATABASE_URL;
if (!targetUrl) {
  console.error('Error: Provide target connection string via --url="postgresql://..." or TARGET_DATABASE_URL');
  process.exit(1);
}

const backupDir = path.join(projectRoot, 'backups');
let backupFile = getArg('file');

if (!backupFile) {
  if (!fs.existsSync(backupDir)) {
    console.error('Error: backups/ directory not found. Run npm run backup:full first.');
    process.exit(1);
  }
  const files = fs
    .readdirSync(backupDir)
    .filter((f) => f.startsWith('full-backup-') && f.endsWith('.json'))
    .sort()
    .reverse();
  if (files.length === 0) {
    console.error('Error: No full-backup-*.json files found in backups/.');
    process.exit(1);
  }
  backupFile = path.join(backupDir, files[0]);
} else {
  backupFile = path.resolve(backupFile);
}

if (!fs.existsSync(backupFile)) {
  console.error(`Error: Backup file not found: ${backupFile}`);
  process.exit(1);
}

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function prepareParam(value, col) {
  if (value === null || value === undefined) return null;
  const udt = col.udt_name;
  if (udt === 'json' || udt === 'jsonb') {
    return JSON.stringify(value);
  }
  if (udt === 'bytea') {
    if (Buffer.isBuffer(value)) return value;
    if (typeof value === 'object' && value.type === 'Buffer' && Array.isArray(value.data)) {
      return Buffer.from(value.data);
    }
    return Buffer.from(value);
  }
  return value;
}

async function runRestore() {
  console.log(`Reading backup: ${backupFile}`);
  const backup = JSON.parse(fs.readFileSync(backupFile, 'utf8'));
  const tableNames = Object.keys(backup.tables);

  console.log(`Backup contains ${tableNames.length} tables and ${backup.totalRows} total rows.`);
  console.log('Connecting to target PostgreSQL database...');

  const pool = new pg.Pool({
    connectionString: targetUrl,
    ssl: { rejectUnauthorized: false },
    connectionTimeoutMillis: 30000,
    keepAlive: true,
    max: 2,
  });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET statement_timeout = 0; SET standard_conforming_strings = on;");

    for (const ext of backup.extensions || []) {
      await client.query(`CREATE EXTENSION IF NOT EXISTS ${quoteIdent(ext)};`);
    }

    for (const s of backup.schemas || []) {
      if (s !== 'public') {
        await client.query(`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(s)};`);
      }
    }

    for (const s of backup.sequences || []) {
      const cycle = s.cycle_option === 'YES' ? 'CYCLE' : 'NO CYCLE';
      await client.query(
        `CREATE SEQUENCE IF NOT EXISTS ${quoteIdent(s.sequence_schema)}.${quoteIdent(s.sequence_name)} AS ${s.data_type} INCREMENT BY ${s.increment} MINVALUE ${s.minimum_value} MAXVALUE ${s.maximum_value} START WITH ${s.start_value} ${cycle};`
      );
    }

    console.log('Creating tables...');
    for (const tableName of tableNames) {
      await client.query(backup.tables[tableName].createSql);
    }

    console.log('Restoring table data...');
    for (const tableName of tableNames) {
      const tbl = backup.tables[tableName];
      const cols = tbl.columns.filter((c) => c.attgenerated !== 's');
      const rows = tbl.rows || [];

      if (rows.length === 0) {
        console.log(`  -> ${tableName}: 0 rows (empty table created)`);
        continue;
      }

      const colList = cols.map((c) => quoteIdent(c.column_name)).join(', ');
      const batchSize = 100;

      for (let i = 0; i < rows.length; i += batchSize) {
        const batch = rows.slice(i, i + batchSize);
        const params = [];
        const tuples = [];
        let pIdx = 1;

        for (const row of batch) {
          const placeholders = [];
          for (const col of cols) {
            params.push(prepareParam(row[col.column_name], col));
            placeholders.push(`$${pIdx++}`);
          }
          tuples.push(`(${placeholders.join(', ')})`);
        }

        const insertSql = `INSERT INTO "public".${quoteIdent(tableName)} (${colList}) VALUES ${tuples.join(', ')} ON CONFLICT DO NOTHING;`;
        await client.query(insertSql, params);
      }
      console.log(`  -> ${tableName}: ${rows.length} rows inserted`);
    }

    console.log('Applying foreign key constraints...');
    for (const fk of backup.foreignKeys || []) {
      const existsRes = await client.query(
        `SELECT 1 FROM pg_constraint WHERE conname = $1 AND conrelid = $2::regclass`,
        [fk.constraintName, `"public".${quoteIdent(fk.tableName)}`]
      );
      if (existsRes.rowCount === 0) {
        await client.query(
          `ALTER TABLE "public".${quoteIdent(fk.tableName)} ADD CONSTRAINT ${quoteIdent(fk.constraintName)} ${fk.definition};`
        );
      }
    }

    console.log('Creating indexes...');
    for (const idx of backup.extraIndexes || []) {
      const def = idx.indexdef.replace(/^CREATE (UNIQUE )?INDEX /i, 'CREATE $1INDEX IF NOT EXISTS ');
      await client.query(`${def};`);
    }

    console.log('Syncing sequences...');
    for (const s of backup.sequences || []) {
      await client.query(
        `SELECT pg_catalog.setval($1::regclass, $2::bigint, $3::boolean);`,
        [`${s.sequence_schema}.${s.sequence_name}`, s.last_value, s.is_called]
      );
    }

    await client.query('COMMIT');
    console.log('Transaction committed! Verifying row counts across all tables...');

    let mismatches = 0;
    let verifiedRows = 0;
    for (const tableName of tableNames) {
      const expected = backup.tables[tableName].rowCount;
      const res = await client.query(`SELECT count(*)::int AS cnt FROM "public".${quoteIdent(tableName)};`);
      const actual = res.rows[0].cnt;
      verifiedRows += actual;
      if (actual !== expected) {
        console.error(`  [MISMATCH] ${tableName}: expected ${expected}, got ${actual}`);
        mismatches++;
      }
    }

    if (mismatches > 0) {
      console.error(`\nRestore verification failed: ${mismatches} table(s) had row count mismatches.`);
      process.exit(1);
    }

    console.log('\n========================================');
    console.log('FULL RESTORE + VERIFICATION PASSED!');
    console.log(`Tables verified : ${tableNames.length}/${tableNames.length}`);
    console.log(`Rows verified   : ${verifiedRows}/${backup.totalRows}`);
    console.log('========================================\n');
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch {}
    console.error('Restore failed (rolled back):', err);
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

runRestore();
