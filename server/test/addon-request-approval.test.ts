import assert from 'node:assert/strict';
import http from 'node:http';
import test, { after, before } from 'node:test';
import { createApp } from '../src/app.ts';
import { connectDb, migrate, type DB } from '../src/db/index.ts';
import { signToken, hashPassword, passwordStamp } from '../src/security.ts';

const JWT_SECRET = process.env.JWT_SECRET || 'test-secret-long-enough-32-chars-at-least';
const TEST_TENANT = 't_addon_req_' + Date.now();
const BRANCH_MAIN = 'b_addon_main_' + Date.now();

let db: DB;
let server: http.Server;
let base = '';
let ownerToken = '';
let devToken = '';
let ownerId = '';

async function api(method: string, path: string, body?: any, token?: string) {
  const res = await fetch(base + path, {
    method,
    headers: {
      'content-type': 'application/json',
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
    `INSERT INTO tenants (id, name, business_type, state_code) VALUES (?, 'Addon Test Store', 'retail', '33')`,
    [TEST_TENANT]
  );
  await db.exec(
    `INSERT INTO branches (id, tenant_id, name, code, active) VALUES (?, ?, 'Main Branch', 'MAIN', true)`,
    [BRANCH_MAIN, TEST_TENANT]
  );

  const pwd = hashPassword('OwnerPass123!');
  ownerId = 'u_owner_addon_' + Date.now();
  await db.exec(
    `INSERT INTO users (id, tenant_id, branch_id, name, email, password_hash, role, active)
     VALUES (?, ?, ?, 'Addon Owner', ?, ?, 'owner', true)`,
    [ownerId, TEST_TENANT, BRANCH_MAIN, `owner_addon_${Date.now()}@store.local`, pwd]
  );
  ownerToken = signToken(
    { sub: ownerId, tid: TEST_TENANT, ph: passwordStamp(pwd), role: 'owner', branchId: BRANCH_MAIN },
    JWT_SECRET,
    3600
  );

  const devUser = await db.one<{ id: string; tenantId?: string; tenant_id?: string; passwordHash?: string; password_hash?: string }>(
    `SELECT id, tenant_id, password_hash FROM users WHERE role = 'developer' LIMIT 1`
  );
  assert.ok(devUser, 'Developer account should exist after migrate');
  devToken = signToken(
    {
      sub: devUser.id,
      tid: devUser.tenantId ?? devUser.tenant_id ?? 't_developer_platform',
      ph: passwordStamp(devUser.passwordHash ?? devUser.password_hash ?? ''),
      role: 'developer',
    },
    JWT_SECRET,
    3600
  );

  const stdPlan = await db.one<{ id: string }>(`SELECT id FROM subscription_plans WHERE upper(code) = 'STANDARD' LIMIT 1`);
  if (stdPlan) {
    await db.exec(
      `INSERT INTO customer_subscriptions
        (id, tenant_id, customer_user_id, plan_id, billing_cycle, start_date, expiry_date, status, payment_status)
       VALUES (?, ?, ?, ?, 'monthly', now(), now() + interval '30 days', 'active', 'paid')
       ON CONFLICT (tenant_id) DO NOTHING`,
      [`sub_${TEST_TENANT}`, TEST_TENANT, ownerId, stdPlan.id]
    );
  }
});

after(async () => {
  try {
    if (server) await new Promise<void>((r) => server.close(() => r()));
    if (db) {
      await db.exec('DELETE FROM audit_logs WHERE tenant_id = ?', [TEST_TENANT]);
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

test('Add-on request sets pending status for client and Developer can approve/enable or reject', async () => {
  // 1. Client requests Photo to Excel add-on
  const reqRes = await api(
    'POST',
    '/api/subscription/me/addon',
    {
      featureKey: 'photo_to_excel',
      billingCycle: 'monthly',
      amountMinor: 39900,
      paymentRef: 'UTR123456',
      notes: 'Paid via UPI',
    },
    ownerToken
  );
  assert.equal(reqRes.status, 200);
  assert.equal(reqRes.body.subscription.effectiveFeatures.photo_to_excel, false);
  assert.equal(reqRes.body.subscription.pendingAddonRequests.length, 1);
  const reqId = reqRes.body.subscription.pendingAddonRequests[0].id;
  assert.equal(reqRes.body.subscription.pendingAddonRequests[0].status, 'pending');

  // 2. Developer fetches subscriptions and sees pending request
  const adminList = await api('GET', '/api/admin/subscriptions', undefined, devToken);
  assert.equal(adminList.status, 200);
  const targetSub = adminList.body.subscriptions.find((s: any) => s.tenantId === TEST_TENANT);
  assert.ok(targetSub);
  assert.equal(targetSub.pendingAddonRequests.length, 1);

  // 3. Developer approves & enables Photo to Excel
  const approveRes = await api(
    'POST',
    `/api/admin/subscriptions/${TEST_TENANT}/addon-requests/${reqId}`,
    { decision: 'approve' },
    devToken
  );
  assert.equal(approveRes.status, 200);
  assert.equal(approveRes.body.subscription.effectiveFeatures.photo_to_excel, true);
  assert.equal(approveRes.body.subscription.pendingAddonRequests.length, 0);

  // 4. Client requests Expenses add-on, Developer rejects it
  const reqRes2 = await api(
    'POST',
    '/api/subscription/me/addon',
    {
      featureKey: 'expenses',
      billingCycle: 'monthly',
      amountMinor: 14900,
    },
    ownerToken
  );
  assert.equal(reqRes2.status, 200);
  const reqId2 = reqRes2.body.subscription.pendingAddonRequests[0].id;

  const rejectRes = await api(
    'POST',
    `/api/admin/subscriptions/${TEST_TENANT}/addon-requests/${reqId2}`,
    { decision: 'reject', reason: 'Payment not received' },
    devToken
  );
  assert.equal(rejectRes.status, 200);
  assert.equal(rejectRes.body.subscription.effectiveFeatures.expenses, false);
  assert.equal(rejectRes.body.subscription.pendingAddonRequests.length, 0);
});
