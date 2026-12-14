import test from 'node:test';
import assert from 'node:assert/strict';
import type { Queryable } from '../src/db/index.ts';
import { rechargeFeatureAddonByAdmin } from '../src/services/subscriptionService.ts';
import { DEFAULT_PLAN_FEATURES_BY_CODE } from '../../shared/plans.ts';

function createMockDb() {
  const plans = new Map<string, any>([
    [
      'plan_std',
      {
        id: 'plan_std',
        code: 'STANDARD',
        name: 'Standard',
        description: 'Standard Plan',
        monthlyPriceMinor: 49900,
        yearlyPriceMinor: 499000,
        durationDays: 30,
        features: DEFAULT_PLAN_FEATURES_BY_CODE.STANDARD,
        active: true,
        sortOrder: 1,
      },
    ],
  ]);
  const tenants = new Map<string, any>([
    [
      't_ap1',
      {
        id: 't_ap1',
        name: 'AutoPay Grocery',
        businessType: 'grocery',
        phone: '9876543210',
        ownerEmail: 'owner@ap.test',
        proStoreOption: null,
        provisioningStatus: 'legacy_shared',
        subscriptionStatus: 'active',
        paymentStatus: 'paid',
        createdAt: new Date().toISOString(),
      },
    ],
  ]);
  const futureExp = new Date(Date.now() + 10 * 86400_000).toISOString();
  const subscriptions = new Map<string, any>([
    [
      't_ap1',
      {
        id: 'sub_ap1',
        tenantId: 't_ap1',
        customerUserId: 'u_ap1',
        planId: 'plan_std',
        proStoreOption: null,
        billingCycle: 'monthly',
        startDate: new Date().toISOString(),
        expiryDate: futureExp,
        status: 'active',
        paymentStatus: 'paid',
        moduleOverrides: {},
        limitOverrides: {},
        addonRequests: [],
        notes: null,
      },
    ],
  ]);
  const orders = new Map<string, any>();
  const rzpPlans = new Map<string, any>();
  const autopaySubs = new Map<string, any>();
  const addonRows = new Map<string, any>();
  const webhookEvents = new Set<string>();
  const history: any[] = [];

  const q: Queryable & { tx: <T>(fn: (q: Queryable) => Promise<T>) => Promise<T>; driver: string } = {
    driver: 'wire',
    async query<T = any>(sql: string, params: unknown[] = []): Promise<T[]> {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.startsWith('SELECT * FROM subscription_addon_requests WHERE tenant_id = ?')) {
        const tid = params[0] as string;
        return Array.from(addonRows.values()).filter((r) => r.tenantId === tid) as T[];
      }
      if (s.startsWith('SELECT * FROM platform_autopay_subscriptions WHERE tenant_id = ?')) {
        const tid = params[0] as string;
        return Array.from(autopaySubs.values()).filter((r) => r.tenantId === tid) as T[];
      }
      if (s.includes('FROM platform_autopay_subscriptions') && s.includes('AND id <> ?')) {
        const tid = params[0] as string;
        const ttype = params[1] as string;
        const excludeId = params[params.length - 1] as string;
        return Array.from(autopaySubs.values()).filter(
          (r) => r.tenantId === tid && r.targetType === ttype && r.id !== excludeId && ['active', 'authenticated', 'created', 'pending'].includes(r.status)
        ) as T[];
      }
      if (s.startsWith('SELECT id, name FROM tenant_backup_records')) return [] as T[];
      return [] as T[];
    },
    async one<T = any>(sql: string, params: unknown[] = []): Promise<T | undefined> {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.startsWith('SELECT * FROM subscription_plans WHERE upper(code) = ?')) {
        const code = String(params[0] || '').toUpperCase();
        return Array.from(plans.values()).find((p) => p.code === code) as T;
      }
      if (s.includes('FROM customer_subscriptions cs') && s.includes('WHERE cs.tenant_id = ?')) {
        const tid = params[0] as string;
        const sub = subscriptions.get(tid);
        const t = tenants.get(tid);
        if (!sub || !t) return undefined;
        const p = plans.get(sub.planId);
        return {
          ...sub,
          tenantName: t.name,
          customerName: 'Owner AP',
          customerEmail: t.ownerEmail,
          phone: t.phone,
          planCode: p.code,
          planName: p.name,
          planDescription: p.description,
          planFeatures: p.features,
          planActive: p.active,
          monthlyPriceMinor: p.monthlyPriceMinor,
          yearlyPriceMinor: p.yearlyPriceMinor,
          durationDays: p.durationDays,
          provisioningStatus: t.provisioningStatus,
        } as T;
      }
      if (s.startsWith('SELECT * FROM customer_subscriptions WHERE tenant_id = ?')) {
        return subscriptions.get(params[0] as string) as T;
      }
      if (s.startsWith('SELECT addon_requests, module_overrides, limit_overrides FROM customer_subscriptions WHERE tenant_id = ?')) {
        return subscriptions.get(params[0] as string) as T;
      }
      if (s.startsWith('SELECT razorpay_plan_id FROM platform_razorpay_plans WHERE cache_key = ? AND amount_minor = ?')) {
        return rzpPlans.get(`${params[0]}:${params[1]}`) as T;
      }
      if (s.startsWith('SELECT * FROM platform_payment_orders WHERE id = ?') || s.startsWith('SELECT * FROM platform_payment_orders WHERE (id = ? OR gateway_order_id = ?)')) {
        return orders.get(params[0] as string) as T;
      }
      if (s.startsWith('SELECT * FROM platform_payment_orders WHERE tenant_id = ? AND (gateway_subscription_id = ? OR id = ?)')) {
        const [tid, subId, ordId] = params as string[];
        return Array.from(orders.values()).find(
          (o) => o.tenantId === tid && (o.gatewaySubscriptionId === subId || o.id === ordId)
        ) as T;
      }
      if (s.startsWith('SELECT * FROM platform_payment_orders WHERE gateway_subscription_id = ?')) {
        return Array.from(orders.values()).find((o) => o.gatewaySubscriptionId === params[0]) as T;
      }
      if (s.startsWith('SELECT * FROM platform_autopay_subscriptions WHERE tenant_id = ? AND razorpay_subscription_id = ?')) {
        return Array.from(autopaySubs.values()).find(
          (a) => a.tenantId === params[0] && a.razorpaySubscriptionId === params[1]
        ) as T;
      }
      if (s.startsWith('SELECT * FROM platform_autopay_subscriptions WHERE razorpay_subscription_id = ?')) {
        return Array.from(autopaySubs.values()).find((a) => a.razorpaySubscriptionId === params[0]) as T;
      }
      if (s.startsWith('SELECT * FROM platform_autopay_subscriptions WHERE tenant_id = ?')) {
        const tid = params[0] as string;
        return Array.from(autopaySubs.values()).find(
          (a) => a.tenantId === tid && ['active', 'authenticated', 'created', 'pending'].includes(a.status)
        ) as T;
      }
      if (s.startsWith('SELECT id FROM platform_payment_webhook_events WHERE event_id = ?')) {
        return webhookEvents.has(params[0] as string) ? ({ id: 'evt' } as T) : undefined;
      }
      if (s.startsWith('SELECT * FROM tenants WHERE id = ?')) {
        return tenants.get(params[0] as string) as T;
      }
      if (s.startsWith('SELECT provisioning_status FROM tenants WHERE id = ?')) {
        const t = tenants.get(params[0] as string);
        return t ? ({ provisioningStatus: t.provisioningStatus } as T) : undefined;
      }
      return undefined;
    },
    async exec(sql: string, params: unknown[] = []): Promise<number> {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.startsWith('SAVEPOINT') || s.startsWith('RELEASE SAVEPOINT') || s.startsWith('ROLLBACK TO SAVEPOINT')) {
        return 0;
      }
      if (s.startsWith('INSERT INTO platform_razorpay_plans')) {
        const [id, cacheKey, amountMinor, billingCycle, razorpayPlanId] = params as any[];
        rzpPlans.set(`${cacheKey}:${amountMinor}`, { id, cacheKey, amountMinor, billingCycle, razorpayPlanId });
        return 1;
      }
      if (s.startsWith('DELETE FROM platform_razorpay_plans WHERE cache_key = ? AND amount_minor = ?')) {
        rzpPlans.delete(`${params[0]}:${params[1]}`);
        return 1;
      }
      if (s.startsWith('INSERT INTO platform_autopay_subscriptions')) {
        const [id, tenantId, subscriptionId, targetType, planCode, proStoreOption, featureKey, featureName, billingCycle, amountMinor, razorpayPlanId, razorpaySubscriptionId, status, shortUrl, metadata] = params as any[];
        autopaySubs.set(id, {
          id, tenantId, subscriptionId, targetType, planCode, proStoreOption, featureKey, featureName,
          billingCycle, amountMinor, razorpayPlanId, razorpaySubscriptionId, status, cancelAtCycleEnd: false,
          chargeCount: 0, lastPaymentId: null, lastChargedAt: null, shortUrl, metadata: JSON.parse(metadata || '{}'),
        });
        return 1;
      }
      if (s.startsWith('INSERT INTO platform_payment_orders')) {
        const [id, tenantId, planCode, proStoreOption, billingCycle, amountMinor, gatewaySubscriptionId, metadata] = params as any[];
        orders.set(id, {
          id, tenantId, planCode, proStoreOption, billingCycle, amountMinor, currency: 'INR',
          gateway: 'razorpay', gatewayOrderId: null, gatewaySubscriptionId, isAutopay: true,
          status: 'created', metadata: JSON.parse(metadata || '{}'),
        });
        return 1;
      }
      if (s.startsWith('UPDATE platform_payment_orders SET status = \'paid\'')) {
        const [payRef, id] = params as any[];
        const o = orders.get(id);
        if (o) { o.status = 'paid'; o.gatewayPaymentId = payRef; }
        return 1;
      }
      if (s.startsWith('UPDATE platform_autopay_subscriptions SET status = \'active\', cancel_at_cycle_end = FALSE')) {
        const [payId, nowIso, startIso, endIso, id] = params as any[];
        const a = autopaySubs.get(id);
        if (a) {
          a.status = 'active';
          a.cancelAtCycleEnd = false;
          a.chargeCount = Math.max(a.chargeCount || 0, 1);
          a.lastPaymentId = payId;
          a.lastChargedAt = nowIso;
          a.currentStart = a.currentStart || startIso;
          a.currentEnd = a.currentEnd || endIso;
        }
        return 1;
      }
      if (s.startsWith('UPDATE platform_autopay_subscriptions SET status = \'active\', charge_count = charge_count + 1')) {
        const [payId, nowIso, id] = params as any[];
        const a = autopaySubs.get(id);
        if (a) {
          a.status = 'active';
          a.chargeCount = (a.chargeCount || 0) + 1;
          a.lastPaymentId = payId;
          a.lastChargedAt = nowIso;
        }
        return 1;
      }
      if (s.startsWith('UPDATE platform_autopay_subscriptions SET cancel_at_cycle_end = TRUE')) {
        const a = autopaySubs.get(params[0] as string);
        if (a) a.cancelAtCycleEnd = true;
        return 1;
      }
      if (s.startsWith('UPDATE platform_autopay_subscriptions SET status = \'cancelled\'')) {
        const a = autopaySubs.get(params[0] as string);
        if (a) { a.status = 'cancelled'; a.cancelAtCycleEnd = false; }
        return 1;
      }
      if (s.startsWith('INSERT INTO platform_payment_webhook_events')) {
        webhookEvents.add(params[1] as string);
        return 1;
      }
      if (s.startsWith('UPDATE customer_subscriptions SET addon_requests = ?::jsonb, module_overrides = ?::jsonb, limit_overrides = ?::jsonb')) {
        const [addons, modOv, limOv, tid] = params as any[];
        const sub = subscriptions.get(tid);
        if (sub) {
          sub.addonRequests = JSON.parse(addons);
          sub.moduleOverrides = JSON.parse(modOv);
          sub.limitOverrides = JSON.parse(limOv);
        }
        return 1;
      }
      if (s.startsWith('UPDATE customer_subscriptions SET addon_requests = ?::jsonb, limit_overrides = ?::jsonb')) {
        const [addons, limOv, id] = params as any[];
        const sub = Array.from(subscriptions.values()).find((x) => x.id === id);
        if (sub) {
          sub.addonRequests = JSON.parse(addons);
          sub.limitOverrides = JSON.parse(limOv);
        }
        return 1;
      }
      if (s.startsWith('UPDATE customer_subscriptions SET module_overrides = ?::jsonb, addon_requests = ?::jsonb, limit_overrides = ?::jsonb')) {
        const [modOv, addons, limOv, tid] = params as any[];
        const sub = subscriptions.get(tid);
        if (sub) {
          sub.moduleOverrides = JSON.parse(modOv);
          sub.addonRequests = JSON.parse(addons);
          sub.limitOverrides = JSON.parse(limOv);
        }
        return 1;
      }
      if (s.startsWith('UPDATE customer_subscriptions SET status = \'active\', payment_status = \'paid\', expiry_date = ?::timestamptz')) {
        const [nextExp, id] = params as any[];
        const sub = Array.from(subscriptions.values()).find((x) => x.id === id);
        if (sub) {
          sub.status = 'active';
          sub.paymentStatus = 'paid';
          sub.expiryDate = nextExp;
        }
        return 1;
      }
      if (s.startsWith('UPDATE customer_subscriptions SET plan_id = COALESCE')) {
        const [planId, proOpt, billingCycle, startDate, expiryDate, status, , , notes, tid] = params as any[];
        const sub = subscriptions.get(tid);
        if (sub) {
          if (planId) sub.planId = planId;
          sub.proStoreOption = proOpt;
          sub.billingCycle = billingCycle;
          sub.startDate = startDate;
          sub.expiryDate = expiryDate;
          sub.status = status;
          sub.paymentStatus = 'paid';
          sub.notes = notes;
        }
        return 1;
      }
      if (s.startsWith('INSERT INTO subscription_addon_requests')) {
        const id = params[0] as string;
        const tenantId = params[1] as string;
        const subscriptionId = params[2] as string;
        const featureKey = params[3] as string;
        const featureLabel = params[4] as string;
        const billingCycle = params[5] as string;
        const amountMinor = params[6] as number;
        const hasStatusCol = s.includes('payment_status, payment_ref');
        const startDate = params[params.length - 2] as string | null;
        const expiryDate = params[params.length - 1] as string | null;
        addonRows.set(id, {
          id,
          tenantId,
          subscriptionId,
          featureKey,
          featureLabel,
          billingCycle,
          amountMinor,
          paymentStatus: hasStatusCol ? (params[7] as string) : 'paid',
          paymentRef: params[8] ?? null,
          notes: params[9] ?? null,
          requestedAt: new Date().toISOString(),
          requestedByName: 'Test',
          status: 'approved',
          decidedAt: new Date().toISOString(),
          decidedByName: 'Razorpay',
          rejectionReason: null,
          startDate,
          expiryDate,
        });
        return 1;
      }
      if (s.startsWith('INSERT INTO subscription_history')) {
        history.push({ action: params[4] || 'history', params });
        return 1;
      }
      return 1;
    },
    async tx<T>(fn: (txQ: Queryable) => Promise<T>): Promise<T> {
      return fn(q);
    },
  };

  return { db: q as any, subscriptions, autopaySubs, orders, rzpPlans, addonRows, history };
}

test('Add-on Management expiration & rechargeFeatureAddonByAdmin', async (t) => {
  const mock = createMockDb();

  await t.test('1. rechargeFeatureAddonByAdmin unlocks until expiry and auto-locks when expired', async () => {
    const devCtx: any = { user: { id: 'u_dev', role: 'developer', name: 'Developer Admin' } };
    const futureIso = new Date(Date.now() + 15 * 86400_000).toISOString();
    const res1 = await rechargeFeatureAddonByAdmin(mock.db, devCtx, 't_ap1', {
      featureKey: 'photo_to_excel',
      billingCycle: 'custom',
      startDate: new Date().toISOString(),
      expiryDate: futureIso,
      paymentStatus: 'paid',
      amountMinor: 39900,
    });
    assert.equal(res1.subscription.effectiveFeatures.photo_to_excel, true);
    assert.equal(res1.subscription.moduleOverrides?.photo_to_excel, undefined);

    // Now expire it
    const pastIso = new Date(Date.now() - 3600_000).toISOString();
    const res2 = await rechargeFeatureAddonByAdmin(mock.db, devCtx, 't_ap1', {
      requestId: res1.addon.id,
      featureKey: 'photo_to_excel',
      billingCycle: 'custom',
      expiryDate: pastIso,
      paymentStatus: 'expired',
    });
    assert.equal(res2.subscription.effectiveFeatures.photo_to_excel, false);
  });
});
