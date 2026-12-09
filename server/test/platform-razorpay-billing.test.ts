import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import test, { after, before } from 'node:test';
import { createApp } from '../src/app.ts';
import { connectWire } from '../src/db/wire.ts';
import type { DB, Queryable } from '../src/db/index.ts';
import { env } from '../src/env.ts';
import { MIGRATIONS } from '../src/db/schema.ts';
import { hashPassword, passwordStamp, signToken } from '../src/security.ts';
import { startTestDb, type TestDb } from './support/testdb.ts';

let pg: TestDb | null = null;
let db: DB;
let server: http.Server;
let base = '';
let skipReason: string | false = false;

const origEnv = {
  keyId: env.platformRazorpayKeyId,
  keySecret: env.platformRazorpayKeySecret,
  webhookSecret: env.platformRazorpayWebhookSecret,
  neonApiKey: env.neonApiKey,
  neonProjectId: env.neonProjectId,
};
const origFetch = globalThis.fetch;

const TEST_KEY_ID = 'rzp_test_atriowings_key';
const TEST_KEY_SECRET = 'rzp_test_atriowings_secret_12345';
const TEST_WEBHOOK_SECRET = 'rzp_test_webhook_secret_67890';

let rzpOrderSeq = 0;
let mockNeonFail = false;

function signCheckout(orderId: string, paymentId: string): string {
  return crypto.createHmac('sha256', TEST_KEY_SECRET).update(`${orderId}|${paymentId}`).digest('hex');
}

function signWebhook(rawBody: string): string {
  return crypto.createHmac('sha256', TEST_WEBHOOK_SECRET).update(rawBody).digest('hex');
}

async function api(method: string, path: string, body?: unknown, token?: string, extraHeaders?: Record<string, string>) {
  const res = await origFetch(base + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(extraHeaders || {}),
    },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* non-json */
  }
  return { status: res.status, body: json, code: json?.error?.code as string | undefined };
}

before(async () => {
  pg = await startTestDb();
  if (!pg) {
    skipReason = 'PostgreSQL server binaries (initdb, pg_ctl) were not found.';
    return;
  }
  db = await connectWire(pg.url);
  server = http.createServer(createApp(db, { secret: 'test-jwt-secret-for-razorpay-suite', log: false }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as any).port}`;

  env.platformRazorpayKeyId = TEST_KEY_ID;
  env.platformRazorpayKeySecret = TEST_KEY_SECRET;
  env.platformRazorpayWebhookSecret = TEST_WEBHOOK_SECRET;
  env.neonApiKey = '';
  env.neonProjectId = '';

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.startsWith('https://api.razorpay.com/v1/orders')) {
      rzpOrderSeq += 1;
      const reqBody = init?.body ? JSON.parse(String(init.body)) : {};
      return new Response(
        JSON.stringify({
          id: `order_mock_${rzpOrderSeq}`,
          entity: 'order',
          amount: reqBody.amount,
          currency: reqBody.currency || 'INR',
          receipt: reqBody.receipt,
          status: 'created',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (url.startsWith('https://console.neon.tech/')) {
      if (mockNeonFail) {
        return new Response(JSON.stringify({ message: 'Simulated Neon outage' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ message: 'Mock Neon unavailable' }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      });
    }
    return origFetch(input as any, init);
  }) as typeof fetch;
});

after(async () => {
  globalThis.fetch = origFetch;
  env.platformRazorpayKeyId = origEnv.keyId;
  env.platformRazorpayKeySecret = origEnv.keySecret;
  env.platformRazorpayWebhookSecret = origEnv.webhookSecret;
  env.neonApiKey = origEnv.neonApiKey;
  env.neonProjectId = origEnv.neonProjectId;
  if (server) await new Promise<void>((r) => server.close(() => r()));
  if (db) await db.close();
  pg?.stop();
});

async function registerTenant(email: string, opts?: { startTrial?: boolean; planCode?: string; proStoreOption?: number }) {
  const res = await api('POST', '/api/auth/register', {
    name: `Shop ${email}`,
    ownerName: 'Test Owner',
    email,
    password: 'StrongPassword#2026',
    phone: '9876543210',
    stateCode: '33',
    planCode: opts?.planCode ?? 'STANDARD',
    proStoreOption: opts?.proStoreOption,
    startTrial: opts?.startTrial ?? false,
  });
  assert.equal(res.status, 200, `register failed: ${JSON.stringify(res.body)}`);
  return {
    token: res.body.token as string,
    tenantId: res.body.shop.id as string,
    userId: res.body.user.id as string,
  };
}

test('Phase 1 Razorpay backend hardening suite', async (t) => {
  if (skipReason) {
    t.skip(skipReason);
    return;
  }

  const tenantA = await registerTenant('owner-a@example.com', { startTrial: false, planCode: 'PRO', proStoreOption: 5 });
  const tenantB = await registerTenant('owner-b@example.com', { startTrial: true, planCode: 'STANDARD' });

  await t.test('1. Pro store option validation & authoritative pricing on create-order', async () => {
    const badPro = await api('POST', '/api/billing/subscription/create-order', {
      planCode: 'PRO',
      billingCycle: 'monthly',
      proStoreOption: 7,
    }, tenantA.token);
    assert.equal(badPro.status, 400);
    assert.equal(badPro.code, 'INVALID_PRO_STORE_OPTION');

    const badStd = await api('POST', '/api/billing/subscription/create-order', {
      planCode: 'STANDARD',
      billingCycle: 'monthly',
      proStoreOption: 3,
    }, tenantA.token);
    assert.equal(badStd.status, 400);
    assert.equal(badStd.code, 'INVALID_PRO_STORE_OPTION');

    const okPro = await api('POST', '/api/billing/subscription/create-order', {
      planCode: 'PRO',
      billingCycle: 'monthly',
      proStoreOption: 5,
    }, tenantA.token);
    assert.equal(okPro.status, 200);
    assert.equal(okPro.body.planCode, 'PRO');
    assert.equal(okPro.body.proStoreOption, 5);
    assert.equal(okPro.body.amountMinor, 79900);
    assert.ok(okPro.body.gatewayOrderId);
  });

  await t.test('2. Order status endpoint enforces auth, tenant isolation, and created state', async () => {
    const orderRes = await api('POST', '/api/billing/subscription/create-order', {
      planCode: 'PRO',
      billingCycle: 'monthly',
      proStoreOption: 5,
    }, tenantA.token);
    const { orderId, gatewayOrderId } = orderRes.body;

    const unauth = await api('GET', `/api/billing/subscription/order/${orderId}`);
    assert.equal(unauth.status, 401);

    const crossTenant = await api('GET', `/api/billing/subscription/order/${orderId}`, undefined, tenantB.token);
    assert.equal(crossTenant.status, 404);

    const own = await api('GET', `/api/billing/subscription/order/${orderId}`, undefined, tenantA.token);
    assert.equal(own.status, 200);
    assert.equal(own.body.status, 'created');
    assert.equal(own.body.paymentVerified, false);
    assert.equal(own.body.proStoreOption, 5);
    assert.equal(own.body.gatewayOrderId, gatewayOrderId);
  });

  await t.test('3. Payment verification rejects invalid/missing/cross-tenant signatures and activates once idempotently', async () => {
    const orderRes = await api('POST', '/api/billing/subscription/create-order', {
      planCode: 'PRO',
      billingCycle: 'monthly',
      proStoreOption: 5,
    }, tenantA.token);
    const { orderId, gatewayOrderId } = orderRes.body;

    const missing = await api('POST', '/api/billing/subscription/verify-payment', {
      orderId,
      razorpay_order_id: gatewayOrderId,
    }, tenantA.token);
    assert.equal(missing.status, 400);

    const invalidSig = await api('POST', '/api/billing/subscription/verify-payment', {
      orderId,
      razorpay_order_id: gatewayOrderId,
      razorpay_payment_id: 'pay_test_1',
      razorpay_signature: '0'.repeat(64),
    }, tenantA.token);
    assert.equal(invalidSig.status, 403);
    assert.equal(invalidSig.code, 'INVALID_SIGNATURE');

    const wrongTenant = await api('POST', '/api/billing/subscription/verify-payment', {
      orderId,
      razorpay_order_id: gatewayOrderId,
      razorpay_payment_id: 'pay_test_1',
      razorpay_signature: signCheckout(gatewayOrderId, 'pay_test_1'),
    }, tenantB.token);
    assert.equal(wrongTenant.status, 404);

    // Valid verification (even with tampered client planCode/amountMinor, backend uses stored order)
    const valid = await api('POST', '/api/billing/subscription/verify-payment', {
      orderId,
      razorpay_order_id: gatewayOrderId,
      razorpay_payment_id: 'pay_test_1',
      razorpay_signature: signCheckout(gatewayOrderId, 'pay_test_1'),
      planCode: 'PREMIUM',
      amountMinor: 100,
    }, tenantA.token);
    assert.equal(valid.status, 200);
    assert.equal(valid.body.alreadyProcessed, false);
    assert.equal(valid.body.subscription.planCode, 'PRO');
    assert.equal(valid.body.subscription.proStoreOption, 5);
    assert.equal(valid.body.subscription.effectiveStatus, 'active');
    assert.equal(valid.body.subscription.paymentStatus, 'paid');
    assert.equal(valid.body.provisioning.provisioningStatus, 'legacy_shared');
    const firstExpiry = valid.body.subscription.expiryDate;

    // Second verification of the same order must be idempotent
    const second = await api('POST', '/api/billing/subscription/verify-payment', {
      orderId,
      razorpay_order_id: gatewayOrderId,
      razorpay_payment_id: 'pay_test_1',
      razorpay_signature: signCheckout(gatewayOrderId, 'pay_test_1'),
    }, tenantA.token);
    assert.equal(second.status, 200);
    assert.equal(second.body.alreadyProcessed, true);
    assert.equal(second.body.subscription.expiryDate, firstExpiry);

    // order.paid webhook for the already-paid order must NOT extend expiry again
    const orderPaidPayload = JSON.stringify({
      event: 'order.paid',
      event_id: 'evt_order_paid_after_verify_1',
      payload: {
        order: { entity: { id: gatewayOrderId, amount: 79900, notes: { tenantId: tenantA.tenantId } } },
        payment: { entity: { id: 'pay_test_1', order_id: gatewayOrderId, amount: 79900, status: 'captured' } },
      },
    });
    const whAfter = await api('POST', '/api/webhooks/platform/razorpay', orderPaidPayload, undefined, {
      'x-razorpay-signature': signWebhook(orderPaidPayload),
      'x-razorpay-event-id': 'evt_order_paid_after_verify_1',
    });
    assert.equal(whAfter.status, 200);
    assert.equal(whAfter.body.alreadyProcessed, true);

    const subAfter = await api('GET', '/api/subscription/me', undefined, tenantA.token);
    assert.equal(subAfter.body.subscription.expiryDate, firstExpiry);

    const paidHistRows = await db.query(
      "SELECT id FROM subscription_history WHERE tenant_id = ? AND action = 'payment_verified' AND payment_ref = 'pay_test_1'",
      [tenantA.tenantId]
    );
    assert.equal(paidHistRows.length, 1);

    const orderStatus = await api('GET', `/api/billing/subscription/order/${orderId}`, undefined, tenantA.token);
    assert.equal(orderStatus.status, 200);
    assert.equal(orderStatus.body.status, 'paid');
    assert.equal(orderStatus.body.paymentVerified, true);
    assert.ok(orderStatus.body.subscription);
  });

  await t.test('4. Early renewal extends from existing future expiryDate', async () => {
    const beforeSub = await api('GET', '/api/subscription/me', undefined, tenantA.token);
    const prevExpiryMs = new Date(beforeSub.body.subscription.expiryDate).getTime();
    const prevStart = beforeSub.body.subscription.startDate;

    const renewOrder = await api('POST', '/api/billing/subscription/create-order', {
      planCode: 'PRO',
      billingCycle: 'monthly',
      proStoreOption: 5,
    }, tenantA.token);
    const { orderId, gatewayOrderId } = renewOrder.body;

    const verifyRenew = await api('POST', '/api/billing/subscription/verify-payment', {
      orderId,
      razorpay_order_id: gatewayOrderId,
      razorpay_payment_id: 'pay_renew_1',
      razorpay_signature: signCheckout(gatewayOrderId, 'pay_renew_1'),
    }, tenantA.token);
    assert.equal(verifyRenew.status, 200);
    assert.equal(verifyRenew.body.subscription.startDate, prevStart);
    const newExpiryMs = new Date(verifyRenew.body.subscription.expiryDate).getTime();
    assert.equal(newExpiryMs - prevExpiryMs, 30 * 86400_000);
  });

  await t.test('5. Concurrent verification and webhook converge to single activation', async () => {
    const tenantC = await registerTenant('owner-c@example.com', { startTrial: false, planCode: 'STANDARD' });
    const orderRes = await api('POST', '/api/billing/subscription/create-order', {
      planCode: 'STANDARD',
      billingCycle: 'monthly',
    }, tenantC.token);
    const { orderId, gatewayOrderId } = orderRes.body;

    const webhookPayload = JSON.stringify({
      event: 'payment.captured',
      event_id: 'evt_concurrent_1',
      payload: {
        payment: {
          entity: {
            id: 'pay_concurrent_1',
            order_id: gatewayOrderId,
            amount: 49900,
            status: 'captured',
            notes: { tenantId: tenantC.tenantId },
          },
        },
      },
    });

    const [clientRes, whRes] = await Promise.all([
      api('POST', '/api/billing/subscription/verify-payment', {
        orderId,
        razorpay_order_id: gatewayOrderId,
        razorpay_payment_id: 'pay_concurrent_1',
        razorpay_signature: signCheckout(gatewayOrderId, 'pay_concurrent_1'),
      }, tenantC.token),
      api('POST', '/api/webhooks/platform/razorpay', webhookPayload, undefined, {
        'x-razorpay-signature': signWebhook(webhookPayload),
        'x-razorpay-event-id': 'evt_concurrent_1',
      }),
    ]);

    assert.equal(clientRes.status, 200);
    assert.equal(whRes.status, 200);

    const hist = await db.query(
      "SELECT id FROM subscription_history WHERE tenant_id = ? AND action = 'payment_verified'",
      [tenantC.tenantId]
    );
    assert.equal(hist.length, 1);
  });

  await t.test('6. Webhooks: raw body required, invalid sig rejected, deduplication, payment.failed & refund', async () => {
    const orderRes = await api('POST', '/api/billing/subscription/create-order', {
      planCode: 'STANDARD',
      billingCycle: 'monthly',
    }, tenantB.token);
    const { orderId, gatewayOrderId } = orderRes.body;

    // Non-JSON content-type -> ctx.raw is null -> rejected
    const missingRaw = await origFetch(base + '/api/webhooks/platform/razorpay', {
      method: 'POST',
      headers: {
        'content-type': 'text/plain',
        'x-razorpay-signature': signWebhook('{}'),
      },
      body: '{}',
    });
    assert.equal(missingRaw.status, 400);

    // Invalid signature
    const badSig = await api('POST', '/api/webhooks/platform/razorpay', '{"event":"payment.failed"}', undefined, {
      'x-razorpay-signature': 'bad_sig',
      'x-razorpay-event-id': 'evt_bad_1',
    });
    assert.equal(badSig.status, 403);

    // payment.failed
    const failPayload = JSON.stringify({
      event: 'payment.failed',
      event_id: 'evt_fail_1',
      payload: {
        payment: {
          entity: {
            id: 'pay_failed_1',
            order_id: gatewayOrderId,
            amount: 49900,
            status: 'failed',
            error_description: 'Insufficient funds',
            notes: { tenantId: tenantB.tenantId },
          },
        },
      },
    });
    const failRes = await api('POST', '/api/webhooks/platform/razorpay', failPayload, undefined, {
      'x-razorpay-signature': signWebhook(failPayload),
      'x-razorpay-event-id': 'evt_fail_1',
    });
    assert.equal(failRes.status, 200);
    assert.equal(failRes.body.eventType, 'payment.failed');

    // Duplicate event_id -> deduplicated
    const dupFail = await api('POST', '/api/webhooks/platform/razorpay', failPayload, undefined, {
      'x-razorpay-signature': signWebhook(failPayload),
      'x-razorpay-event-id': 'evt_fail_1',
    });
    assert.equal(dupFail.status, 200);
    assert.equal(dupFail.body.deduplicated, true);

    const failedOrder = await api('GET', `/api/billing/subscription/order/${orderId}`, undefined, tenantB.token);
    assert.equal(failedOrder.body.status, 'failed');
    assert.equal(failedOrder.body.paymentVerified, false);
    assert.equal(failedOrder.body.failureReason, 'Insufficient funds');

    // Trial subscription on tenantB remains intact (not activated or destroyed)
    const subB = await api('GET', '/api/subscription/me', undefined, tenantB.token);
    assert.equal(subB.body.subscription.effectiveStatus, 'trial');

    // refund.processed on tenantA records history without revoking active subscription
    const refundPayload = JSON.stringify({
      event: 'refund.processed',
      event_id: 'evt_refund_1',
      payload: {
        refund: { entity: { id: 'rfnd_1', payment_id: 'pay_test_1', amount: 79900 } },
      },
    });
    const refundRes = await api('POST', '/api/webhooks/platform/razorpay', refundPayload, undefined, {
      'x-razorpay-signature': signWebhook(refundPayload),
      'x-razorpay-event-id': 'evt_refund_1',
    });
    assert.equal(refundRes.status, 200);
    const subA = await api('GET', '/api/subscription/me', undefined, tenantA.token);
    assert.equal(subA.body.subscription.effectiveStatus, 'active');
  });

  await t.test('7. Neon provisioning failure preserves paid order and blocks access until retry succeeds', async () => {
    const tenantD = await registerTenant('owner-d@example.com', { startTrial: false, planCode: 'STANDARD' });
    const orderRes = await api('POST', '/api/billing/subscription/create-order', {
      planCode: 'STANDARD',
      billingCycle: 'monthly',
    }, tenantD.token);
    const { orderId, gatewayOrderId } = orderRes.body;

    // Enable Neon mode and simulate Neon API failure
    env.neonApiKey = 'mock-neon-api-key';
    env.neonProjectId = 'mock-neon-project';
    mockNeonFail = true;

    const verifyRes = await api('POST', '/api/billing/subscription/verify-payment', {
      orderId,
      razorpay_order_id: gatewayOrderId,
      razorpay_payment_id: 'pay_neon_fail_1',
      razorpay_signature: signCheckout(gatewayOrderId, 'pay_neon_fail_1'),
    }, tenantD.token);
    assert.equal(verifyRes.status, 200);
    assert.equal(verifyRes.body.provisioning.provisioningStatus, 'provisioning_failed');
    assert.equal(verifyRes.body.subscription.paymentStatus, 'paid');
    assert.equal(verifyRes.body.subscription.isActive, false);

    // Feature-gated POS/items endpoint must NOT grant access to an unready DB
    const itemsRes = await api('GET', '/api/items', undefined, tenantD.token);
    assert.equal(itemsRes.status, 403);

    // Order remains paid so customer is not charged again
    const ordStatus = await api('GET', `/api/billing/subscription/order/${orderId}`, undefined, tenantD.token);
    assert.equal(ordStatus.body.status, 'paid');
    assert.equal(ordStatus.body.paymentVerified, true);

    // Disable Neon mode (shared DB fallback) and retry provisioning without recharging
    env.neonApiKey = '';
    env.neonProjectId = '';
    mockNeonFail = false;

    const retryRes = await api('POST', '/api/billing/subscription/retry-provisioning', {}, tenantD.token);
    assert.equal(retryRes.status, 200);
    assert.equal(retryRes.body.success, true);
    assert.equal(retryRes.body.provisioning.provisioningStatus, 'legacy_shared');
    assert.equal(retryRes.body.subscription.isActive, true);
  });
});

// ---------------------------------------------------------------------------
// In-memory unit/HTTP verification suite (runs even without local PostgreSQL)
// ---------------------------------------------------------------------------
function createInMemoryBillingDb() {
  const tenants = new Map<string, any>();
  const users = new Map<string, any>();
  const plans = new Map<string, any>([
    ['plan_standard', { id: 'plan_standard', code: 'STANDARD', name: 'Standard', description: '', monthlyPriceMinor: 49900, yearlyPriceMinor: 499000, durationDays: 30, features: {}, active: true, sortOrder: 1 }],
    ['plan_pro', { id: 'plan_pro', code: 'PRO', name: 'Pro', description: '', monthlyPriceMinor: 79900, yearlyPriceMinor: 799000, durationDays: 30, features: {}, active: true, sortOrder: 2 }],
    ['plan_premium', { id: 'plan_premium', code: 'PREMIUM', name: 'Premium', description: '', monthlyPriceMinor: 99900, yearlyPriceMinor: 999000, durationDays: 30, features: {}, active: true, sortOrder: 3 }],
  ]);
  const subscriptions = new Map<string, any>();
  const orders = new Map<string, any>();
  const webhookEvents = new Map<string, any>();
  const history: any[] = [];
  const provLogs: any[] = [];
  let lockChain = Promise.resolve();

  const q: Queryable = {
    async query<T = any>(sql: string, params: unknown[] = []): Promise<T[]> {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.includes('FROM tenants WHERE id <>')) {
        return Array.from(tenants.values()).filter((t) => t.id !== 't_developer_platform') as T[];
      }
      if (s.includes('FROM subscription_plans') && s.includes('ORDER BY')) {
        return Array.from(plans.values()) as T[];
      }
      if (s.includes('FROM subscription_history') && s.includes('tenant_id = ?')) {
        return history.filter((h) => h.tenantId === params[0]) as T[];
      }
      if (s.includes('FROM tenant_provisioning_logs')) {
        return provLogs.filter((l) => l.tenantId === params[0]) as T[];
      }
      return [];
    },
    async one<T = any>(sql: string, params: unknown[] = []): Promise<T | undefined> {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.includes('FROM users WHERE id = ? AND tenant_id = ?')) {
        const u = users.get(String(params[0]));
        if (u && u.tenantId === params[1]) return { ...u } as T;
        return undefined;
      }
      if (s.includes('FROM users WHERE tenant_id = ? AND role = \'owner\'')) {
        for (const u of users.values()) {
          if (u.tenantId === params[0] && u.role === 'owner' && u.active) return { ...u } as T;
        }
        return undefined;
      }
      if (s.includes('FROM schema_migrations')) {
        return { maxVer: MIGRATIONS[MIGRATIONS.length - 1].version } as T;
      }
      if (s.includes('FROM tenants WHERE id = ?')) {
        const t = tenants.get(String(params[0]));
        return t ? ({ ...t } as T) : undefined;
      }
      if (s.includes('FROM subscription_plans WHERE upper(code) = ?')) {
        const code = String(params[0]).toUpperCase();
        for (const p of plans.values()) {
          if (p.code === code && (!s.includes('active = TRUE') || p.active)) return { ...p } as T;
        }
        return undefined;
      }
      if (s.includes('FROM platform_payment_orders WHERE (id = ? OR gateway_order_id = ?) AND tenant_id = ?')) {
        for (const o of orders.values()) {
          if ((o.id === params[0] || o.gatewayOrderId === params[1]) && o.tenantId === params[2]) return { ...o } as T;
        }
        return undefined;
      }
      if (s.includes('FROM platform_payment_orders WHERE tenant_id = ? AND (gateway_order_id = ? OR id = ?)')) {
        for (const o of orders.values()) {
          if (o.tenantId === params[0] && (o.gatewayOrderId === params[1] || o.id === params[2])) return { ...o } as T;
        }
        return undefined;
      }
      if (s.includes('FROM platform_payment_orders WHERE tenant_id = ? AND (id = ? OR gateway_order_id = ?)')) {
        for (const o of orders.values()) {
          if (o.tenantId === params[0] && (o.id === params[1] || o.gatewayOrderId === params[2])) return { ...o } as T;
        }
        return undefined;
      }
      if (s.includes('FROM platform_payment_orders WHERE gateway_order_id = ?')) {
        for (const o of orders.values()) {
          if (o.gatewayOrderId === params[0]) return { ...o } as T;
        }
        return undefined;
      }
      if (s.includes('FROM platform_payment_orders WHERE gateway_payment_id = ?')) {
        for (const o of orders.values()) {
          if (o.gatewayPaymentId === params[0]) return { ...o } as T;
        }
        return undefined;
      }
      if (s.includes('FROM platform_payment_webhook_events WHERE event_id = ?')) {
        return webhookEvents.get(String(params[0])) as T | undefined;
      }
      if (s.includes('FROM customer_subscriptions cs') && s.includes('WHERE cs.tenant_id = ?')) {
        const sub = subscriptions.get(String(params[0]));
        if (!sub) return undefined;
        const plan = plans.get(sub.planId) || plans.get('plan_standard')!;
        const t = tenants.get(sub.tenantId);
        return {
          ...sub,
          tenantName: t?.name,
          planCode: plan.code,
          planName: plan.name,
          planFeatures: plan.features,
          planActive: plan.active,
          monthlyPriceMinor: plan.monthlyPriceMinor,
          yearlyPriceMinor: plan.yearlyPriceMinor,
          durationDays: plan.durationDays,
          tenantProStoreOption: t?.proStoreOption ?? null,
        } as T;
      }
      if (s.includes('FROM customer_subscriptions WHERE tenant_id = ?')) {
        const sub = subscriptions.get(String(params[0]));
        return sub ? ({ ...sub } as T) : undefined;
      }
      if (s.includes('FROM tenants WHERE id = ?')) {
        const t = tenants.get(String(params[0]));
        return t ? ({ ...t } as T) : undefined;
      }
      if (s.includes('FROM subscription_history WHERE tenant_id = ? AND action = \'payment_verified\'')) {
        return history.find((h) => h.tenantId === params[0] && h.action === 'payment_verified' && h.paymentRef === params[1]) as T | undefined;
      }
      return undefined;
    },
    async exec(sql: string, params: unknown[] = []): Promise<number> {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.startsWith('INSERT INTO platform_payment_orders')) {
        const [id, tenantId, planCode, proStoreOption, billingCycle, amountMinor, gateway, gatewayOrderId, metadata] = params as any[];
        orders.set(id, {
          id,
          tenantId,
          planCode,
          proStoreOption,
          billingCycle,
          amountMinor,
          currency: 'INR',
          gateway,
          gatewayOrderId,
          gatewayPaymentId: null,
          status: 'created',
          metadata: typeof metadata === 'string' ? JSON.parse(metadata) : metadata || {},
          failureReason: null,
          verifiedAt: null,
          createdAt: new Date().toISOString(),
        });
        return 1;
      }
      if (s.startsWith('UPDATE platform_payment_orders SET status = \'paid\'')) {
        const [gwPayId, id] = params as any[];
        const o = orders.get(id);
        if (!o) return 0;
        o.status = 'paid';
        o.gatewayPaymentId = gwPayId || o.gatewayPaymentId;
        o.failureReason = null;
        o.verifiedAt = new Date().toISOString();
        return 1;
      }
      if (s.startsWith('UPDATE platform_payment_orders SET status = \'failed\'')) {
        const [gwPayId, reason, gwOrderId] = params as any[];
        for (const o of orders.values()) {
          if (o.gatewayOrderId === gwOrderId && o.status === 'created') {
            o.status = 'failed';
            o.gatewayPaymentId = o.gatewayPaymentId || gwPayId;
            o.failureReason = reason;
            return 1;
          }
        }
        return 0;
      }
      if (s.startsWith('INSERT INTO platform_payment_webhook_events')) {
        const [id, eventId, eventType, tenantId] = params as any[];
        if (!webhookEvents.has(eventId)) {
          webhookEvents.set(eventId, { id, eventId, eventType, tenantId });
        }
        return 1;
      }
      if (s.startsWith('UPDATE tenants SET payment_status = \'paid\'')) {
        const [subPlan, planLower, proOpt, hasLegacy, , tenantId] = params as any[];
        const t = tenants.get(tenantId);
        if (!t) return 0;
        t.paymentStatus = 'paid';
        t.subscriptionPlan = subPlan;
        t.plan = planLower;
        t.proStoreOption = proOpt;
        const hasDedicated = t.provisioningStatus === 'active' && Boolean(t.encryptedDatabaseUrl);
        t.subscriptionStatus = hasDedicated || hasLegacy ? 'active' : 'payment_verified';
        t.provisioningStatus = hasDedicated ? 'active' : hasLegacy ? 'legacy_shared' : 'payment_verified';
        return 1;
      }
      if (s.startsWith('UPDATE tenants SET provisioning_status = \'legacy_shared\'')) {
        const [subStatus, tenantId] = params as any[];
        const t = tenants.get(tenantId);
        if (!t) return 0;
        t.provisioningStatus = 'legacy_shared';
        t.provisioningError = null;
        t.subscriptionStatus = subStatus;
        return 1;
      }
      if (s.startsWith('UPDATE tenants SET provisioning_status = \'provisioning_failed\'')) {
        const [err, tenantId] = params as any[];
        const t = tenants.get(tenantId);
        if (!t) return 0;
        t.provisioningStatus = 'provisioning_failed';
        t.provisioningError = err;
        if (t.subscriptionStatus !== 'active' && t.subscriptionStatus !== 'trial') {
          t.subscriptionStatus = 'provisioning_failed';
        }
        return 1;
      }
      if (s.startsWith('UPDATE customer_subscriptions SET plan_id = COALESCE')) {
        const [planId, proOpt, billingCycle, startDate, expiryDate, status, , , notes, tenantId] = params as any[];
        const sub = subscriptions.get(tenantId);
        if (!sub) return 0;
        if (planId) sub.planId = planId;
        sub.proStoreOption = proOpt;
        sub.billingCycle = billingCycle;
        sub.startDate = startDate;
        sub.expiryDate = expiryDate;
        sub.status = status;
        sub.paymentStatus = 'paid';
        sub.notes = notes;
        return 1;
      }
      if (s.startsWith('UPDATE customer_subscriptions SET module_overrides = ?::jsonb, addon_requests = ?::jsonb')) {
        const hasLimits = s.includes('limit_overrides = ?::jsonb');
        const modOv = params[0];
        const addonReqs = params[1];
        const limitOv = hasLimits ? params[2] : undefined;
        const tenantId = (hasLimits ? params[3] : params[2]) as string;
        const sub = subscriptions.get(tenantId);
        if (!sub) return 0;
        sub.moduleOverrides = typeof modOv === 'string' ? JSON.parse(modOv) : modOv;
        sub.addonRequests = typeof addonReqs === 'string' ? JSON.parse(addonReqs) : addonReqs;
        if (hasLimits) {
          sub.limitOverrides = typeof limitOv === 'string' ? JSON.parse(limitOv) : limitOv;
        }
        return 1;
      }
      if (s.startsWith('UPDATE customer_subscriptions SET status = ?')) {
        const [status, , , tenantId] = params as any[];
        const sub = subscriptions.get(tenantId);
        if (!sub) return 0;
        sub.status = status;
        return 1;
      }
      if (s.startsWith('UPDATE customer_subscriptions SET status = CASE')) {
        const [tenantId] = params as any[];
        const sub = subscriptions.get(tenantId);
        if (!sub) return 0;
        if (sub.status !== 'active' && sub.status !== 'trial') sub.status = 'provisioning_failed';
        return 1;
      }
      if (s.startsWith('INSERT INTO subscription_history')) {
        const [id, subscriptionId, tenantId] = params as any[];
        const action = s.includes("'payment_verified'") ? 'payment_verified' : s.includes("'refund_recorded'") ? 'refund_recorded' : 'other';
        history.push({ id, subscriptionId, tenantId, action, paymentRef: params[11] ?? null });
        return 1;
      }
      if (s.startsWith('INSERT INTO tenant_provisioning_logs')) {
        provLogs.push({ id: params[0], tenantId: params[1], status: params[2], step: params[5] });
        return 1;
      }
      return 0;
    },
  };

  const mockDb: DB = {
    ...q,
    driver: 'mock',
    async close() {},
    async tx<T>(fn: (txQ: Queryable) => Promise<T>): Promise<T> {
      const prev = lockChain;
      let release!: () => void;
      lockChain = new Promise<void>((r) => { release = r; });
      await prev;
      try {
        return await fn(q);
      } finally {
        release();
      }
    },
  };

  return { mockDb, tenants, users, subscriptions, orders, history };
}

test('Phase 1 Razorpay unit & HTTP contract suite (no local Postgres required)', async (t) => {
  assert.ok(MIGRATIONS.some((m) => m.version === 94), 'Migration v94 must be registered');

  const { mockDb, tenants, users, subscriptions, history } = createInMemoryBillingDb();
  const secret = 'unit-test-jwt-secret';
  const pwHash = hashPassword('StrongPassword#2026');

  tenants.set('t_u1', {
    id: 't_u1',
    name: 'Unit Shop 1',
    subscriptionPlan: 'PRO',
    subscriptionStatus: 'pending_payment',
    paymentStatus: 'pending',
    provisioningStatus: 'pending_payment',
    proStoreOption: 5,
  });
  users.set('u_u1', {
    id: 'u_u1',
    tenantId: 't_u1',
    role: 'owner',
    name: 'Owner 1',
    email: 'u1@example.com',
    active: true,
    passwordHash: pwHash,
    mustChangePassword: false,
  });
  subscriptions.set('t_u1', {
    id: 'sub_u1',
    tenantId: 't_u1',
    planId: 'plan_pro',
    status: 'pending_payment',
    paymentStatus: 'pending',
    billingCycle: 'monthly',
    proStoreOption: 5,
    startDate: new Date().toISOString(),
    expiryDate: new Date(Date.now() + 30 * 86400_000).toISOString(),
  });

  tenants.set('t_u2', {
    id: 't_u2',
    name: 'Unit Shop 2',
    subscriptionPlan: 'STANDARD',
    subscriptionStatus: 'trial',
    paymentStatus: 'trial',
    provisioningStatus: 'pending_payment',
  });
  users.set('u_u2', {
    id: 'u_u2',
    tenantId: 't_u2',
    role: 'owner',
    name: 'Owner 2',
    email: 'u2@example.com',
    active: true,
    passwordHash: pwHash,
    mustChangePassword: false,
  });
  subscriptions.set('t_u2', {
    id: 'sub_u2',
    tenantId: 't_u2',
    planId: 'plan_standard',
    status: 'trial',
    paymentStatus: 'trial',
    billingCycle: 'monthly',
    startDate: new Date().toISOString(),
    expiryDate: new Date(Date.now() + 7 * 86400_000).toISOString(),
  });

  const stamp = passwordStamp(pwHash);
  const token1 = signToken({ sub: 'u_u1', tid: 't_u1', ph: stamp, role: 'owner' }, secret, 3600);
  const token2 = signToken({ sub: 'u_u2', tid: 't_u2', ph: stamp, role: 'owner' }, secret, 3600);

  const unitServer = http.createServer(createApp(mockDb, { secret, log: false }));
  await new Promise<void>((r) => unitServer.listen(0, '127.0.0.1', r));
  const unitBase = `http://127.0.0.1:${(unitServer.address() as any).port}`;

  const savedEnv = {
    keyId: env.platformRazorpayKeyId,
    keySecret: env.platformRazorpayKeySecret,
    webhookSecret: env.platformRazorpayWebhookSecret,
    neonApiKey: env.neonApiKey,
    neonProjectId: env.neonProjectId,
  };
  const savedFetch = globalThis.fetch;
  let seq = 100;
  env.platformRazorpayKeyId = TEST_KEY_ID;
  env.platformRazorpayKeySecret = TEST_KEY_SECRET;
  env.platformRazorpayWebhookSecret = TEST_WEBHOOK_SECRET;
  env.neonApiKey = '';
  env.neonProjectId = '';

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.startsWith('https://api.razorpay.com/v1/orders')) {
      seq += 1;
      const reqBody = init?.body ? JSON.parse(String(init.body)) : {};
      return new Response(
        JSON.stringify({ id: `order_unit_${seq}`, amount: reqBody.amount, currency: 'INR', status: 'created' }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (url.startsWith('https://console.neon.tech/')) {
      return new Response(JSON.stringify({ message: 'Simulated Neon outage' }), { status: 500 });
    }
    return savedFetch(input as any, init);
  }) as typeof fetch;

  async function callUnit(method: string, path: string, body?: unknown, token?: string, headers?: Record<string, string>) {
    const res = await savedFetch(unitBase + path, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...(headers || {}) },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    return { status: res.status, body: json, code: json?.error?.code };
  }

  try {
    await t.test('creates PRO 5-store order, rejects invalid proStoreOption, enforces order status isolation', async () => {
      const bad = await callUnit('POST', '/api/billing/subscription/create-order', { planCode: 'PRO', proStoreOption: 4 }, token1);
      assert.equal(bad.status, 400);
      assert.equal(bad.code, 'INVALID_PRO_STORE_OPTION');

      const ok = await callUnit('POST', '/api/billing/subscription/create-order', { planCode: 'PRO', billingCycle: 'monthly', proStoreOption: 5 }, token1);
      assert.equal(ok.status, 200);
      assert.equal(ok.body.proStoreOption, 5);
      assert.equal(ok.body.amountMinor, 79900);

      const cross = await callUnit('GET', `/api/billing/subscription/order/${ok.body.orderId}`, undefined, token2);
      assert.equal(cross.status, 404);

      const own = await callUnit('GET', `/api/billing/subscription/order/${ok.body.orderId}`, undefined, token1);
      assert.equal(own.status, 200);
      assert.equal(own.body.status, 'created');
      assert.equal(own.body.paymentVerified, false);

      // Verify + concurrent webhook -> only 1 payment_verified history entry & early renewal extends expiry
      const gwOrder = ok.body.gatewayOrderId;
      const whPayload = JSON.stringify({
        event: 'payment.captured',
        event_id: 'evt_unit_conc_1',
        payload: { payment: { entity: { id: 'pay_u1', order_id: gwOrder, amount: 79900, status: 'captured', notes: { tenantId: 't_u1' } } } },
      });
      const [vRes, wRes] = await Promise.all([
        callUnit('POST', '/api/billing/subscription/verify-payment', {
          orderId: ok.body.orderId,
          razorpay_order_id: gwOrder,
          razorpay_payment_id: 'pay_u1',
          razorpay_signature: signCheckout(gwOrder, 'pay_u1'),
        }, token1),
        callUnit('POST', '/api/webhooks/platform/razorpay', whPayload, undefined, {
          'x-razorpay-signature': signWebhook(whPayload),
          'x-razorpay-event-id': 'evt_unit_conc_1',
        }),
      ]);
      assert.equal(vRes.status, 200);
      assert.equal(wRes.status, 200);
      assert.equal(history.filter((h) => h.tenantId === 't_u1' && h.action === 'payment_verified').length, 1);

      const firstExpiryMs = new Date(subscriptions.get('t_u1').expiryDate).getTime();

      // Early renewal preserves remaining period
      const renewOrd = await callUnit('POST', '/api/billing/subscription/create-order', { planCode: 'PRO', billingCycle: 'monthly', proStoreOption: 5 }, token1);
      const renewVer = await callUnit('POST', '/api/billing/subscription/verify-payment', {
        orderId: renewOrd.body.orderId,
        razorpay_order_id: renewOrd.body.gatewayOrderId,
        razorpay_payment_id: 'pay_u1_r',
        razorpay_signature: signCheckout(renewOrd.body.gatewayOrderId, 'pay_u1_r'),
      }, token1);
      assert.equal(renewVer.status, 200);
      assert.equal(new Date(renewVer.body.subscription.expiryDate).getTime() - firstExpiryMs, 30 * 86400_000);
    });

    await t.test('rejects missing raw body, records payment.failed, preserves trial, and handles refund', async () => {
      const ord2 = await callUnit('POST', '/api/billing/subscription/create-order', { planCode: 'STANDARD', billingCycle: 'monthly' }, token2);
      const missingRaw = await savedFetch(unitBase + '/api/webhooks/platform/razorpay', {
        method: 'POST',
        headers: { 'content-type': 'text/plain', 'x-razorpay-signature': signWebhook('{}') },
        body: '{}',
      });
      assert.equal(missingRaw.status, 400);

      const failPayload = JSON.stringify({
        event: 'payment.failed',
        event_id: 'evt_unit_fail_1',
        payload: { payment: { entity: { id: 'pay_f2', order_id: ord2.body.gatewayOrderId, error_description: 'Card declined', notes: { tenantId: 't_u2' } } } },
      });
      const failRes = await callUnit('POST', '/api/webhooks/platform/razorpay', failPayload, undefined, {
        'x-razorpay-signature': signWebhook(failPayload),
        'x-razorpay-event-id': 'evt_unit_fail_1',
      });
      assert.equal(failRes.status, 200);

      const statusRes = await callUnit('GET', `/api/billing/subscription/order/${ord2.body.orderId}`, undefined, token2);
      assert.equal(statusRes.body.status, 'failed');
      assert.equal(statusRes.body.failureReason, 'Card declined');
      assert.equal(subscriptions.get('t_u2').status, 'trial');
    });

    await t.test('Phase 6.1: runtime HTTP role authorization across owner, manager, cashier, accountant, counter, and developer', async () => {
      const nonOwnerRoles = ['manager', 'cashier', 'accountant', 'counter'] as const;
      const roleTokens: Record<string, string> = {};
      for (const r of nonOwnerRoles) {
        const uid = `u_${r}_1`;
        users.set(uid, {
          id: uid,
          tenantId: 't_u1',
          role: r,
          name: `Test ${r}`,
          email: `${r}@example.com`,
          active: true,
          passwordHash: pwHash,
          mustChangePassword: false,
        });
        roleTokens[r] = signToken({ sub: uid, tid: 't_u1', ph: stamp, role: r as any }, secret, 3600);
      }

      // Developer platform user
      tenants.set('t_developer_platform', { id: 't_developer_platform', name: 'Developer Platform' });
      users.set('u_dev_1', {
        id: 'u_dev_1',
        tenantId: 't_developer_platform',
        role: 'developer',
        name: 'Platform Dev',
        email: 'dev@atriowings.in',
        active: true,
        passwordHash: pwHash,
        mustChangePassword: false,
      });
      const devToken = signToken({ sub: 'u_dev_1', tid: 't_developer_platform', ph: stamp, role: 'developer' }, secret, 3600);

      // 1. Unauthenticated requests rejected (401)
      assert.equal((await callUnit('GET', '/api/subscription/me')).status, 401);
      assert.equal((await callUnit('POST', '/api/billing/subscription/create-order', { planCode: 'STANDARD', billingCycle: 'monthly' })).status, 401);
      assert.equal((await callUnit('POST', '/api/billing/subscription/verify-payment', {})).status, 401);
      assert.equal((await callUnit('POST', '/api/billing/subscription/retry-provisioning', {})).status, 401);
      assert.equal((await callUnit('POST', '/api/subscription/me/renew', { planCode: 'STANDARD' })).status, 401);

      // 2. Owner can access own subscription & create order
      const ownerSub = await callUnit('GET', '/api/subscription/me', undefined, token1);
      assert.equal(ownerSub.status, 200);
      const ownerOrd = await callUnit('POST', '/api/billing/subscription/create-order', { planCode: 'STANDARD', billingCycle: 'monthly' }, token1);
      assert.equal(ownerOrd.status, 200);

      // 3. Cross-tenant owner cannot read or verify t_u1's order (404)
      assert.equal((await callUnit('GET', `/api/billing/subscription/order/${ownerOrd.body.orderId}`, undefined, token2)).status, 404);
      assert.equal((await callUnit('POST', '/api/billing/subscription/verify-payment', {
        orderId: ownerOrd.body.orderId,
        razorpay_order_id: ownerOrd.body.gatewayOrderId,
        razorpay_payment_id: 'pay_cross',
        razorpay_signature: signCheckout(ownerOrd.body.gatewayOrderId, 'pay_cross'),
      }, token2)).status, 404);

      // 4. Non-owner roles (manager, cashier, accountant, counter) receive 403 on all owner-only billing/renewal endpoints
      for (const r of nonOwnerRoles) {
        const tok = roleTokens[r];
        assert.equal((await callUnit('POST', '/api/billing/subscription/create-order', { planCode: 'STANDARD', billingCycle: 'monthly' }, tok)).status, 403, `${r} must get 403 on create-order`);
        assert.equal((await callUnit('POST', '/api/billing/subscription/verify-payment', {
          orderId: ownerOrd.body.orderId,
          razorpay_order_id: ownerOrd.body.gatewayOrderId,
          razorpay_payment_id: 'pay_x',
          razorpay_signature: 'sig_x',
        }, tok)).status, 403, `${r} must get 403 on verify-payment`);
        assert.equal((await callUnit('GET', `/api/billing/subscription/order/${ownerOrd.body.orderId}`, undefined, tok)).status, 403, `${r} must get 403 on order status`);
        assert.equal((await callUnit('POST', '/api/billing/subscription/retry-provisioning', {}, tok)).status, 403, `${r} must get 403 on retry-provisioning`);
        assert.equal((await callUnit('POST', '/api/subscription/me/renew', { planCode: 'STANDARD' }, tok)).status, 403, `${r} must get 403 on me/renew`);
      }

      // 5. Developer can access admin routes, while owner/manager receive 403
      assert.equal((await callUnit('GET', '/api/admin/plans', undefined, devToken)).status, 200);
      assert.equal((await callUnit('GET', '/api/admin/tenants', undefined, devToken)).status, 200);
      assert.equal((await callUnit('GET', '/api/admin/plans', undefined, token1)).status, 403);
      assert.equal((await callUnit('GET', '/api/admin/tenants', undefined, token1)).status, 403);
      assert.equal((await callUnit('GET', '/api/admin/plans', undefined, roleTokens.manager)).status, 403);
    });

    await t.test('Add-on Razorpay purchase unlocks feature via module_overrides while preserving existing plan', async () => {
      const prevPlan = subscriptions.get('t_u1').planId;
      const prevExpiry = subscriptions.get('t_u1').expiryDate;

      const addonOrd = await callUnit('POST', '/api/billing/subscription/create-order', {
        planCode: 'PRO',
        billingCycle: 'monthly',
        featureKey: 'photo_to_excel',
      }, token1);
      assert.equal(addonOrd.status, 200);
      assert.equal(addonOrd.body.featureKey, 'photo_to_excel');
      assert.equal(addonOrd.body.amountMinor, 39900);

      const addonVer = await callUnit('POST', '/api/billing/subscription/verify-payment', {
        orderId: addonOrd.body.orderId,
        razorpay_order_id: addonOrd.body.gatewayOrderId,
        razorpay_payment_id: 'pay_addon_1',
        razorpay_signature: signCheckout(addonOrd.body.gatewayOrderId, 'pay_addon_1'),
      }, token1);
      assert.equal(addonVer.status, 200);
      assert.equal(addonVer.body.subscription.effectiveFeatures.photo_to_excel, true);
      assert.equal(subscriptions.get('t_u1').planId, prevPlan);
      assert.equal(subscriptions.get('t_u1').expiryDate, prevExpiry);
    });
  } finally {
    globalThis.fetch = savedFetch;
    env.platformRazorpayKeyId = savedEnv.keyId;
    env.platformRazorpayKeySecret = savedEnv.keySecret;
    env.platformRazorpayWebhookSecret = savedEnv.webhookSecret;
    env.neonApiKey = savedEnv.neonApiKey;
    env.neonProjectId = savedEnv.neonProjectId;
    await new Promise<void>((r) => unitServer.close(() => r()));
  }
});
