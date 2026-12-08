import assert from 'node:assert/strict';
import http from 'node:http';
import test, { after, before } from 'node:test';
import { createApp } from '../src/app.ts';
import { connectDb, type DB } from '../src/db/index.ts';
import { signToken, hashPassword, passwordStamp } from '../src/security.ts';

const JWT_SECRET = process.env.JWT_SECRET || 'test-secret-long-enough-32-chars-at-least';
const TEST_TENANT = 't_sa_sb_cnt_' + Date.now();
const BRANCH_MAIN = 'b_sa_sb_main_' + Date.now();

let db: DB;
let server: http.Server;
let base = '';
let ownerToken = '';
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
  server = http.createServer(createApp(db, { secret: JWT_SECRET, log: false }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as any).port}`;

  await db.exec(
    `INSERT INTO tenants (id, name, business_type, state_code) VALUES (?, 'Single Branch Store', 'retail', '33')`,
    [TEST_TENANT]
  );
  await db.exec(
    `INSERT INTO branches (id, tenant_id, name, code, active) VALUES (?, ?, 'Main Store', 'MAIN', true)`,
    [BRANCH_MAIN, TEST_TENANT]
  );

  const pwd = hashPassword('OwnerPass123!');
  ownerId = 'u_owner_sb_' + Date.now();
  await db.exec(
    `INSERT INTO users (id, tenant_id, branch_id, name, email, password_hash, role, active)
     VALUES (?, ?, ?, 'Super Admin Owner', ?, ?, 'owner', true)`,
    [ownerId, TEST_TENANT, BRANCH_MAIN, `owner_sb_${Date.now()}@store.local`, pwd]
  );
  ownerToken = signToken(
    { sub: ownerId, tid: TEST_TENANT, ph: passwordStamp(pwd), role: 'owner', branchId: BRANCH_MAIN },
    JWT_SECRET,
    3600
  );

  const stdPlan = await db.one<{ id: string }>(
    `SELECT id FROM subscription_plans WHERE upper(code) = 'STANDARD' LIMIT 1`
  );
  if (stdPlan) {
    await db.exec(
      `INSERT INTO customer_subscriptions
        (id, tenant_id, customer_user_id, plan_id, billing_cycle, start_date, expiry_date, status, payment_status, limit_overrides)
       VALUES (?, ?, ?, ?, 'monthly', now(), now() + interval '30 days', 'active', 'paid', ?::jsonb)
       ON CONFLICT (tenant_id) DO UPDATE SET limit_overrides = EXCLUDED.limit_overrides`,
      [
        `sub_${TEST_TENANT}`,
        TEST_TENANT,
        ownerId,
        stdPlan.id,
        JSON.stringify({
          allowBranchCreation: false,
          maxBranches: 1,
          maxManagers: 0,
          maxCashiersPerBranch: 1,
          maxCountersTotal: null,
          maxCountersPerBranch: 4,
        }),
      ]
    );
  }
});

after(async () => {
  try {
    if (server) await new Promise<void>((r) => server.close(() => r()));
    if (db) {
      await db.exec('DELETE FROM subscription_history WHERE tenant_id = ?', [TEST_TENANT]);
      await db.exec('DELETE FROM customer_subscriptions WHERE tenant_id = ?', [TEST_TENANT]);
      await db.exec('DELETE FROM counters WHERE tenant_id = ?', [TEST_TENANT]);
      await db.exec('DELETE FROM users WHERE tenant_id = ?', [TEST_TENANT]);
      await db.exec('DELETE FROM branches WHERE tenant_id = ?', [TEST_TENANT]);
      await db.exec('DELETE FROM tenants WHERE id = ?', [TEST_TENANT]);
      await db.close();
    }
  } catch {}
  process.exit(0);
});

test('Super Admin with multi-branch disabled can create counters up to configured limit (4) and 5th is blocked', async () => {
  // Verify GET /api/counters auto-creates ADMIN-POS without counting it against the 4-counter limit
  const initialList = await api('GET', '/api/counters', undefined, ownerToken);
  assert.equal(initialList.status, 200);

  for (let i = 1; i <= 4; i++) {
    const res = await api(
      'POST',
      '/api/counters',
      {
        name: `Counter ${i}`,
        code: `MAIN-C0${i}`,
        branchId: BRANCH_MAIN,
      },
      ownerToken
    );
    assert.equal(res.status, 200, `Counter ${i} creation should succeed, got ${JSON.stringify(res.body)}`);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.code, `MAIN-C0${i}`);
  }

  // 5th counter must fail with 403 PLAN_LIMIT_REACHED
  const fifth = await api(
    'POST',
    '/api/counters',
    {
      name: 'Counter 5',
      code: 'MAIN-C05',
      branchId: BRANCH_MAIN,
    },
    ownerToken
  );
  assert.equal(fifth.status, 403);
  assert.equal(fifth.body.error?.code, 'PLAN_LIMIT_REACHED');
});
