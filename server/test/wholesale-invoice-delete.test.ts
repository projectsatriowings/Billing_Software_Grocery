import assert from 'node:assert/strict';
import http from 'node:http';
import test, { after, before } from 'node:test';
import { createApp } from '../src/app.ts';
import { connectDb, migrate, type DB } from '../src/db/index.ts';
import { signToken, hashPassword, passwordStamp, newId } from '../src/security.ts';

const JWT_SECRET = process.env.JWT_SECRET || 'test-secret-long-enough-32-chars-at-least';
const TEST_TENANT = 't_wh_del_' + Date.now();
const BRANCH_ID = 'b_wh_del_' + Date.now();

let db: DB;
let server: http.Server;
let base = '';
let ownerToken = '';
let ownerId = '';
let itemId = '';
let wcId = '';

async function api(method: string, path: string, body?: any, token?: string) {
  const res = await fetch(base + path, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-branch-id': BRANCH_ID,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, body: json };
}

before(async () => {
  db = await connectDb();
  await migrate(db);
  server = http.createServer(createApp(db, { secret: JWT_SECRET, log: false }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as any).port}`;

  await db.exec(
    `INSERT INTO tenants (id, name, business_type, state_code, gstin) VALUES (?, 'Wholesale Delete Store', 'retail', '33', '33AAAAA0000A1Z5')`,
    [TEST_TENANT]
  );
  await db.exec(
    `INSERT INTO branches (id, tenant_id, name, code, active) VALUES (?, ?, 'Main Branch', 'MAIN', true)`,
    [BRANCH_ID, TEST_TENANT]
  );

  const pwd = hashPassword('OwnerPass123!');
  ownerId = 'u_wh_del_' + Date.now();
  await db.exec(
    `INSERT INTO users (id, tenant_id, branch_id, name, email, password_hash, role, active)
     VALUES (?, ?, ?, 'Owner', ?, ?, 'owner', true)`,
    [ownerId, TEST_TENANT, BRANCH_ID, `owner_del_${Date.now()}@store.local`, pwd]
  );
  ownerToken = signToken(
    { sub: ownerId, tid: TEST_TENANT, ph: passwordStamp(pwd), role: 'owner', branchId: BRANCH_ID },
    JWT_SECRET,
    3600
  );

  // Ensure Pro/Wholesale feature is enabled via subscription override
  const proPlan = await db.one<{ id: string }>(`SELECT id FROM subscription_plans WHERE upper(code) = 'PRO' LIMIT 1`);
  if (proPlan) {
    await db.exec(
      `INSERT INTO customer_subscriptions
        (id, tenant_id, customer_user_id, plan_id, billing_cycle, start_date, expiry_date, status, payment_status, module_overrides)
       VALUES (?, ?, ?, ?, 'monthly', now(), now() + interval '30 days', 'active', 'paid', '{"wholesale": true}'::jsonb)
       ON CONFLICT (tenant_id) DO NOTHING`,
      [`sub_${TEST_TENANT}`, TEST_TENANT, ownerId, proPlan.id]
    );
  }

  itemId = newId('it');
  await db.exec(
    `INSERT INTO items (id, tenant_id, branch_id, name, sku, unit, price_minor, wholesale_price_minor, cost_minor, tax_rate_bp, track_stock, active)
     VALUES (?, ?, ?, 'Bulk Rice Bag', 'RICE-25', 'Bag', 5000, 4400, 4200, 500, true, true)`,
    [itemId, TEST_TENANT, BRANCH_ID]
  );
  await db.exec(
    `INSERT INTO stock_moves (id, tenant_id, branch_id, item_id, location, qty_milli, kind)
     VALUES (?, ?, ?, ?, 'MAIN', 10000, 'opening')`,
    [newId('sm'), TEST_TENANT, BRANCH_ID, itemId]
  );

  wcId = newId('wc');
  await db.exec(
    `INSERT INTO wholesale_customers (id, tenant_id, branch_id, name, company_name, phone)
     VALUES (?, ?, ?, 'FM Traders', 'FM Traders', '917896554545')`,
    [wcId, TEST_TENANT, BRANCH_ID]
  );
});

after(async () => {
  try {
    if (server) await new Promise<void>((r) => server.close(() => r()));
    if (db) {
      await db.exec('DELETE FROM audit_logs WHERE tenant_id = ?', [TEST_TENANT]);
      await db.exec('DELETE FROM wholesale_payments WHERE tenant_id = ?', [TEST_TENANT]);
      await db.exec('DELETE FROM wholesale_invoice_lines WHERE tenant_id = ?', [TEST_TENANT]);
      await db.exec('DELETE FROM wholesale_invoices WHERE tenant_id = ?', [TEST_TENANT]);
      await db.exec('DELETE FROM wholesale_customers WHERE tenant_id = ?', [TEST_TENANT]);
      await db.exec('DELETE FROM stock_moves WHERE tenant_id = ?', [TEST_TENANT]);
      await db.exec('DELETE FROM items WHERE tenant_id = ?', [TEST_TENANT]);
      await db.exec('DELETE FROM subscription_history WHERE tenant_id = ?', [TEST_TENANT]);
      await db.exec('DELETE FROM customer_subscriptions WHERE tenant_id = ?', [TEST_TENANT]);
      await db.exec('DELETE FROM users WHERE tenant_id = ?', [TEST_TENANT]);
      await db.exec('DELETE FROM branches WHERE tenant_id = ?', [TEST_TENANT]);
      await db.exec('DELETE FROM tenants WHERE id = ?', [TEST_TENANT]);
      await db.close();
    }
  } catch {}
  process.exit(0);
});

test('DELETE /api/wholesale/invoices/:id deletes invoice & payments and restores stock', async () => {
  const createRes = await api(
    'POST',
    '/api/wholesale/invoices',
    {
      wholesaleCustomerId: wcId,
      branchId: BRANCH_ID,
      lines: [
        {
          itemId,
          name: 'Bulk Rice Bag',
          qtyMilli: 2000, // 2 bags
          priceMinor: 4400,
          taxRateBp: 500,
        },
      ],
      payments: [{ mode: 'cash', amountMinor: 9200 }],
    },
    ownerToken
  );

  assert.equal(createRes.status, 200, `Expected 200 creating wholesale invoice, got ${JSON.stringify(createRes.body)}`);
  const invId = createRes.body.invoice.id;

  // Stock should now be 8000 milli (10 - 2 = 8)
  const stockBefore = await db.one<{ qty: number }>(
    'SELECT COALESCE(SUM(qty_milli), 0)::bigint AS qty FROM stock_moves WHERE tenant_id = ? AND item_id = ?',
    [TEST_TENANT, itemId]
  );
  assert.equal(Number(stockBefore?.qty), 8000);

  // Delete the wholesale invoice
  const delRes = await api('DELETE', `/api/wholesale/invoices/${invId}`, undefined, ownerToken);
  assert.equal(delRes.status, 200);
  assert.equal(delRes.body.ok, true);
  assert.equal(delRes.body.id, invId);

  // Invoice & payments must be gone
  const invRow = await db.one('SELECT id FROM wholesale_invoices WHERE id = ?', [invId]);
  assert.equal(invRow, undefined);

  const payRow = await db.one('SELECT id FROM wholesale_payments WHERE wholesale_invoice_id = ?', [invId]);
  assert.equal(payRow, undefined);

  // Stock must be restored back to 10000 milli
  const stockAfter = await db.one<{ qty: number }>(
    'SELECT COALESCE(SUM(qty_milli), 0)::bigint AS qty FROM stock_moves WHERE tenant_id = ? AND item_id = ?',
    [TEST_TENANT, itemId]
  );
  assert.equal(Number(stockAfter?.qty), 10000);
});
