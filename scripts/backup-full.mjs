import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

function loadEnv() {
  const envPath = path.join(projectRoot, '.env');
  if (!fs.existsSync(envPath)) return;
  const envContent = fs.readFileSync(envPath, 'utf8');
  for (const line of envContent.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx !== -1) {
      const key = trimmed.slice(0, eqIdx).trim();
      let val = trimmed.slice(eqIdx + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!process.env[key]) {
        process.env[key] = val;
      }
    }
  }
}

loadEnv();

const argUrl = process.argv.find((a) => a.startsWith('--url='))?.slice('--url='.length);
const databaseUrl = argUrl || process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('Error: DATABASE_URL is not defined in .env or --url=...');
  process.exit(1);
}

const backupDir = path.join(projectRoot, 'backups');
if (!fs.existsSync(backupDir)) {
  fs.mkdirSync(backupDir, { recursive: true });
}

const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
const jsonBackupPath = path.join(backupDir, `full-backup-${timestamp}.json`);
const sqlBackupPath = path.join(backupDir, `full-backup-${timestamp}.sql`);

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function escapeSqlLiteral(str) {
  return `'${String(str).replace(/'/g, "''")}'`;
}

function formatSqlValue(value, col) {
  if (value === null || value === undefined) return 'NULL';

  const udt = col.udt_name;

  if (udt === 'json' || udt === 'jsonb') {
    return `${escapeSqlLiteral(JSON.stringify(value))}::${udt}`;
  }

  if (udt === 'bytea') {
    const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
    return `'\\x${buf.toString('hex')}'::bytea`;
  }

  if (udt.startsWith('_') && Array.isArray(value)) {
    const elemUdt = udt.slice(1);
    if (value.length === 0) {
      return `'{}'::${col.formatted_type}`;
    }
    const items = value.map((item) =>
      formatSqlValue(item, { udt_name: elemUdt, formatted_type: elemUdt })
    );
    return `ARRAY[${items.join(', ')}]::${col.formatted_type}`;
  }

  if (value instanceof Date) {
    return escapeSqlLiteral(value.toISOString());
  }

  if (typeof value === 'boolean') {
    return value ? 'TRUE' : 'FALSE';
  }

  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : 'NULL';
  }

  if (typeof value === 'object') {
    return escapeSqlLiteral(JSON.stringify(value));
  }

  return escapeSqlLiteral(String(value));
}

async function queryWithRetry(pool, sql, params = [], retries = 3) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await pool.query(sql, params);
    } catch (err) {
      if (attempt === retries) throw err;
      console.warn(`  [retry ${attempt}/${retries}] ${err.message}`);
      await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }
}

async function runFullBackup() {
  console.log('Connecting to source PostgreSQL database...');
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    ssl: { rejectUnauthorized: false },
    connectionTimeoutMillis: 30000,
    keepAlive: true,
    max: 3,
  });

  pool.on('error', (err) => {
    console.warn('Postgres pool warning:', err.message);
  });

  try {
    // 1. Schemas (non-system)
    const schemaRes = await queryWithRetry(pool, `
      SELECT schema_name
      FROM information_schema.schemata
      WHERE schema_name NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
        AND schema_name NOT LIKE 'pg_temp_%'
        AND schema_name NOT LIKE 'pg_toast_temp_%'
      ORDER BY schema_name;
    `);
    const schemas = schemaRes.rows.map((r) => r.schema_name);

    // 2. Extensions
    const extRes = await queryWithRetry(pool, `
      SELECT extname FROM pg_extension WHERE extname != 'plpgsql' ORDER BY extname;
    `);
    const extensions = extRes.rows.map((r) => r.extname);

    // 3. Sequences
    const seqRes = await queryWithRetry(pool, `
      SELECT sequence_schema, sequence_name, data_type, start_value, minimum_value, maximum_value, increment, cycle_option
      FROM information_schema.sequences
      WHERE sequence_schema = 'public'
      ORDER BY sequence_name;
    `);
    const sequences = [];
    for (const s of seqRes.rows) {
      const stateRes = await queryWithRetry(
        pool,
        `SELECT last_value, is_called FROM ${quoteIdent(s.sequence_schema)}.${quoteIdent(s.sequence_name)};`
      );
      sequences.push({
        ...s,
        last_value: stateRes.rows[0].last_value,
        is_called: stateRes.rows[0].is_called,
      });
    }

    // 4. Tables
    const tableRes = await queryWithRetry(pool, `
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public'
        AND table_type = 'BASE TABLE'
      ORDER BY table_name;
    `);
    const tableNames = tableRes.rows.map((r) => r.table_name);
    console.log(`Found ${tableNames.length} tables and ${sequences.length} sequences.`);

    const tables = {};
    const foreignKeys = [];

    let sqlOut = `-- ============================================================\n`;
    sqlOut += `-- FULL POSTGRESQL SCHEMA + DATA BACKUP\n`;
    sqlOut += `-- Generated: ${new Date().toISOString()}\n`;
    sqlOut += `-- Tables: ${tableNames.length}, Sequences: ${sequences.length}\n`;
    sqlOut += `-- ============================================================\n\n`;
    sqlOut += `SET statement_timeout = 0;\n`;
    sqlOut += `SET lock_timeout = 0;\n`;
    sqlOut += `SET client_encoding = 'UTF8';\n`;
    sqlOut += `SET standard_conforming_strings = on;\n`;
    sqlOut += `SET check_function_bodies = false;\n\n`;

    for (const ext of extensions) {
      sqlOut += `CREATE EXTENSION IF NOT EXISTS ${quoteIdent(ext)};\n`;
    }
    if (extensions.length) sqlOut += `\n`;

    for (const s of schemas) {
      if (s !== 'public') {
        sqlOut += `CREATE SCHEMA IF NOT EXISTS ${quoteIdent(s)};\n`;
      }
    }

    // Emit Sequences first so table column defaults referencing nextval(...) succeed
    if (sequences.length > 0) {
      sqlOut += `-- ----------------------------\n-- Sequences\n-- ----------------------------\n`;
      for (const s of sequences) {
        const cycle = s.cycle_option === 'YES' ? 'CYCLE' : 'NO CYCLE';
        sqlOut += `CREATE SEQUENCE IF NOT EXISTS ${quoteIdent(s.sequence_schema)}.${quoteIdent(s.sequence_name)} AS ${s.data_type} INCREMENT BY ${s.increment} MINVALUE ${s.minimum_value} MAXVALUE ${s.maximum_value} START WITH ${s.start_value} ${cycle};\n`;
      }
      sqlOut += `\n`;
    }

    // Emit CREATE TABLE statements (with PK, UNIQUE, CHECK constraints)
    sqlOut += `-- ----------------------------\n-- Tables (DDL)\n-- ----------------------------\n`;
    for (const tableName of tableNames) {
      const colRes = await queryWithRetry(pool, `
        SELECT
          a.attname AS column_name,
          pg_catalog.format_type(a.atttypid, a.atttypmod) AS formatted_type,
          t.typname AS udt_name,
          a.attnotnull AS not_null,
          pg_get_expr(d.adbin, d.adrelid) AS column_default,
          a.attgenerated AS attgenerated
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_type t ON t.oid = a.atttypid
        LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE n.nspname = 'public'
          AND c.relname = $1
          AND a.attnum > 0
          AND NOT a.attisdropped
        ORDER BY a.attnum;
      `, [tableName]);

      const conRes = await queryWithRetry(pool, `
        SELECT
          con.conname AS constraint_name,
          con.contype AS constraint_type,
          pg_get_constraintdef(con.oid, true) AS definition
        FROM pg_constraint con
        JOIN pg_class c ON c.oid = con.conrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relname = $1
          AND con.contype IN ('p', 'u', 'c', 'x', 'f')
        ORDER BY con.contype, con.conname;
      `, [tableName]);

      const tableConstraints = [];
      for (const con of conRes.rows) {
        if (con.constraint_type === 'f') {
          foreignKeys.push({
            tableName,
            constraintName: con.constraint_name,
            definition: con.definition,
          });
        } else {
          tableConstraints.push(con);
        }
      }

      const colDefs = colRes.rows.map((col) => {
        let def = `  ${quoteIdent(col.column_name)} ${col.formatted_type}`;
        if (col.attgenerated === 's' && col.column_default) {
          def += ` GENERATED ALWAYS AS (${col.column_default}) STORED`;
        } else {
          if (col.column_default !== null) {
            def += ` DEFAULT ${col.column_default}`;
          }
          if (col.not_null) {
            def += ` NOT NULL`;
          }
        }
        return def;
      });

      for (const con of tableConstraints) {
        colDefs.push(`  CONSTRAINT ${quoteIdent(con.constraint_name)} ${con.definition}`);
      }

      const createSql = `CREATE TABLE IF NOT EXISTS "public".${quoteIdent(tableName)} (\n${colDefs.join(',\n')}\n);`;
      sqlOut += `${createSql}\n\n`;

      tables[tableName] = {
        columns: colRes.rows,
        constraints: tableConstraints,
        createSql,
        rowCount: 0,
        rows: [],
      };
    }

    // Emit Data (INSERTs)
    sqlOut += `-- ----------------------------\n-- Table Data\n-- ----------------------------\n`;
    let totalRows = 0;
    for (const tableName of tableNames) {
      const cols = tables[tableName].columns.filter((c) => c.attgenerated !== 's');
      const rowsRes = await queryWithRetry(pool, `SELECT * FROM "public".${quoteIdent(tableName)};`);
      const rows = rowsRes.rows;
      tables[tableName].rowCount = rows.length;
      tables[tableName].rows = rows;
      totalRows += rows.length;

      console.log(`  -> ${tableName}: ${rows.length} rows`);

      if (rows.length > 0) {
        sqlOut += `-- Data for ${tableName} (${rows.length} rows)\n`;
        const colList = cols.map((c) => quoteIdent(c.column_name)).join(', ');

        // Batch inserts in chunks of 100 for speed and readability
        const chunkSize = 100;
        for (let i = 0; i < rows.length; i += chunkSize) {
          const chunk = rows.slice(i, i + chunkSize);
          const valueTuples = chunk.map((row) => {
            const vals = cols.map((col) => formatSqlValue(row[col.column_name], col));
            return `(${vals.join(', ')})`;
          });
          sqlOut += `INSERT INTO "public".${quoteIdent(tableName)} (${colList}) VALUES\n  ${valueTuples.join(',\n  ')};\n`;
        }
        sqlOut += `\n`;
      }
    }

    // Emit Foreign Keys AFTER data load
    if (foreignKeys.length > 0) {
      sqlOut += `-- ----------------------------\n-- Foreign Key Constraints\n-- ----------------------------\n`;
      for (const fk of foreignKeys) {
        sqlOut += `ALTER TABLE "public".${quoteIdent(fk.tableName)} ADD CONSTRAINT ${quoteIdent(fk.constraintName)} ${fk.definition};\n`;
      }
      sqlOut += `\n`;
    }

    // Emit Non-constraint Indexes
    const idxRes = await queryWithRetry(pool, `
      SELECT i.tablename, i.indexname, i.indexdef
      FROM pg_indexes i
      WHERE i.schemaname = 'public'
        AND NOT EXISTS (
          SELECT 1 FROM pg_constraint con
          JOIN pg_class cl ON cl.oid = con.conindid
          WHERE cl.relname = i.indexname
        )
      ORDER BY i.tablename, i.indexname;
    `);
    const extraIndexes = idxRes.rows;
    if (extraIndexes.length > 0) {
      sqlOut += `-- ----------------------------\n-- Indexes\n-- ----------------------------\n`;
      for (const idx of extraIndexes) {
        const def = idx.indexdef.replace(/^CREATE (UNIQUE )?INDEX /i, 'CREATE $1INDEX IF NOT EXISTS ');
        sqlOut += `${def};\n`;
      }
      sqlOut += `\n`;
    }

    // Reset Sequence values
    if (sequences.length > 0) {
      sqlOut += `-- ----------------------------\n-- Sequence Values\n-- ----------------------------\n`;
      for (const s of sequences) {
        sqlOut += `SELECT pg_catalog.setval('${s.sequence_schema}.${s.sequence_name}', ${s.last_value}, ${s.is_called});\n`;
      }
      sqlOut += `\n`;
    }

    await pool.end();

    const jsonPayload = {
      version: 2,
      timestamp: new Date().toISOString(),
      schemas,
      extensions,
      sequences,
      tableCount: tableNames.length,
      totalRows,
      tables,
      foreignKeys,
      extraIndexes,
    };

    const jsonString = JSON.stringify(jsonPayload, null, 2);
    fs.writeFileSync(jsonBackupPath, jsonString, 'utf8');
    fs.writeFileSync(sqlBackupPath, sqlOut, 'utf8');

    const sqlHash = crypto.createHash('sha256').update(sqlOut).digest('hex').slice(0, 16);
    const jsonHash = crypto.createHash('sha256').update(jsonString).digest('hex').slice(0, 16);

    console.log('\n========================================');
    console.log('FULL SCHEMA + DATA BACKUP COMPLETED!');
    console.log(`Tables backed up : ${tableNames.length}`);
    console.log(`Total rows       : ${totalRows}`);
    console.log(`Sequences        : ${sequences.length}`);
    console.log(`Foreign keys     : ${foreignKeys.length}`);
    console.log(`Extra indexes    : ${extraIndexes.length}`);
    console.log(`SQL Backup       : ${sqlBackupPath} (sha256:${sqlHash})`);
    console.log(`JSON Backup      : ${jsonBackupPath} (sha256:${jsonHash})`);
    console.log('========================================\n');
  } catch (err) {
    console.error('Full backup failed:', err);
    try { await pool.end(); } catch {}
    process.exit(1);
  }
}

runFullBackup();
