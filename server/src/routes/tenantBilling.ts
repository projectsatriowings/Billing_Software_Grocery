import crypto from 'node:crypto';
import { requireUser } from '../auth.ts';
import { env } from '../env.ts';
import { bad, forbidden, notFound, type Ctx, type Router } from '../http.ts';
import { newId, verifyWebhookSignature } from '../security.ts';
import { j, type DB } from '../db/index.ts';
import { getActiveTenantPoolStats, sanitizeDbErrorMessage } from '../db/tenantManager.ts';
import {
  getDefaultFeaturePrices,
  getTenantSubscription,
  invalidateSubscriptionCache,
  listPlans,
  manageScheduledUpgrade,
} from '../services/subscriptionService.ts';
import { DEFAULT_FEATURE_ADDON_PRICE_INR, PLAN_FEATURES } from '../../../shared/plans.ts';
import {
  ensureScheduledSubscriptionsTable,
  activateDueScheduledSubscriptions,
} from '../services/scheduledSubscriptionService.ts';
import {
  backupCustomerDatabase,
  deleteTenantDatabase,
  migrateSingleTenantDatabase,
  provisionTenantDatabase,
} from '../services/tenantProvisioningService.ts';
import { isNeonProvisioningConfigured } from '../services/neonService.ts';

function assertDeveloper(user: { role: string } | null) {
  if (!user) throw forbidden('Authentication required.');
  if (user.role !== 'developer') {
    throw forbidden('Developer authorization required.', 'DEVELOPER_REQUIRED');
  }
}

function assertTenantOwnerOrDeveloper(user: { role: string; tenantId: string } | null, targetTenantId: string) {
  if (!user) throw forbidden('Authentication required.');
  if (user.role === 'developer') return;
  if (user.tenantId !== targetTenantId) {
    throw forbidden('You cannot manage another customer tenant.');
  }
  const r = String(user.role || '').toUpperCase();
  if (user.role !== 'owner' && r !== 'SUPER_ADMIN' && r !== 'ADMIN') {
    throw forbidden('Only the shop owner can perform billing or provisioning actions.');
  }
}

function sanitizeFailureReason(raw: unknown): string {
  const s = String(raw ?? 'Payment failed').replace(/[\r\n\t]+/g, ' ').trim();
  return (s || 'Payment failed').slice(0, 500);
}

async function markTenantPaymentVerifiedAndProvision(
  masterDb: any,
  params: {
    tenantId: string;
    planCode?: string;
    billingCycle?: 'monthly' | 'yearly';
    amountMinor?: number;
    proStoreOption?: number | null;
    paymentRef?: string;
    orderId?: string | null;
    gateway?: string;
    actorId?: string | null;
    actorName?: string | null;
  }
) {
  const txResult = await masterDb.tx(async (q: any) => {
    const tenant = await q.one('SELECT * FROM tenants WHERE id = ? FOR UPDATE', [params.tenantId]);
    if (!tenant) throw notFound('Tenant');

    let lockedOrder: any = null;
    if (params.orderId) {
      lockedOrder = await q.one(
        'SELECT * FROM platform_payment_orders WHERE (id = ? OR gateway_order_id = ?) AND tenant_id = ? FOR UPDATE',
        [params.orderId, params.orderId, params.tenantId]
      );
      if (!lockedOrder) throw notFound('Subscription payment order');

      if (lockedOrder.status === 'paid') {
        return {
          alreadyProcessed: true,
          tenant,
        };
      }
    } else if (params.paymentRef) {
      const existingHist = await q.one(
        `SELECT id FROM subscription_history
         WHERE tenant_id = ? AND action = 'payment_verified' AND payment_ref = ?
         LIMIT 1`,
        [params.tenantId, params.paymentRef]
      );
      if (existingHist) {
        return {
          alreadyProcessed: true,
          tenant,
        };
      }
    }

    const orderMetaRaw = lockedOrder?.metadata;
    const orderMeta =
      typeof orderMetaRaw === 'string'
        ? (() => {
          try {
            return JSON.parse(orderMetaRaw);
          } catch {
            return {};
          }
        })()
        : orderMetaRaw || {};

    // Add-on module purchase: unlock the single add-on feature without altering the existing plan or dates
    if (orderMeta?.orderType === 'addon' && orderMeta?.featureKey) {
      const featureKey = String(orderMeta.featureKey);
      const featureMeta = PLAN_FEATURES.find((f) => f.key === featureKey);
      const featureLabel = featureMeta?.label || String(orderMeta.featureLabel || featureKey);

      const existingSub = await q.one(
        'SELECT * FROM customer_subscriptions WHERE tenant_id = ? FOR UPDATE',
        [params.tenantId]
      );
      if (!existingSub) throw notFound('Customer subscription');

      const billingCycle: 'monthly' | 'yearly' =
        (lockedOrder?.billingCycle ?? lockedOrder?.billing_cycle ?? params.billingCycle) === 'yearly'
          ? 'yearly'
          : 'monthly';
      const amountMinor = Number(
        lockedOrder?.amountMinor ?? lockedOrder?.amount_minor ?? params.amountMinor ?? 0
      );

      if (lockedOrder) {
        await q.exec(
          `UPDATE platform_payment_orders
           SET status = 'paid',
               gateway_payment_id = COALESCE(?, gateway_payment_id),
               failure_reason = NULL,
               verified_at = now(),
               updated_at = now()
           WHERE id = ?`,
          [params.paymentRef || null, lockedOrder.id]
        );
      }

      const rawOverrides = existingSub.moduleOverrides ?? existingSub.module_overrides ?? {};
      const nextOverrides: Record<string, boolean> =
        typeof rawOverrides === 'string' ? JSON.parse(rawOverrides || '{}') : { ...rawOverrides };
      // Clear paid time-limited add-on from module_overrides so access is governed strictly by expiry_date > now()
      delete nextOverrides[featureKey];

      const rawAddonReqs = existingSub.addonRequests ?? existingSub.addon_requests ?? [];
      const addonList: any[] = Array.isArray(rawAddonReqs)
        ? rawAddonReqs
        : typeof rawAddonReqs === 'string'
          ? JSON.parse(rawAddonReqs || '[]')
          : [];
      const nowIso = new Date().toISOString();
      const addonDays = billingCycle === 'yearly' ? 365 : 30;
      const addonExpIso = new Date(Date.now() + addonDays * 86400_000).toISOString();
      let matchedReq = false;
      let savedAddonEntry: any = null;
      const nextAddonList = addonList.map((req: any) => {
        if (req?.featureKey === featureKey && req?.status === 'pending') {
          matchedReq = true;
          savedAddonEntry = {
            ...req,
            status: 'approved',
            paymentStatus: 'paid',
            paymentRef: params.paymentRef || req.paymentRef || null,
            decidedAt: nowIso,
            decidedByName: 'Razorpay Auto-Activation',
            rejectionReason: null,
            startDate: nowIso,
            expiryDate: addonExpIso,
          };
          return savedAddonEntry;
        }
        return req;
      });
      if (!matchedReq) {
        savedAddonEntry = {
          id: newId('addon'),
          featureKey,
          featureLabel,
          billingCycle,
          amountMinor,
          paymentStatus: 'paid',
          paymentRef: params.paymentRef || null,
          notes: 'Purchased & unlocked online via Razorpay',
          requestedAt: nowIso,
          requestedByName: params.actorName || 'Business Owner',
          status: 'approved',
          decidedAt: nowIso,
          decidedByName: 'Razorpay Auto-Activation',
          rejectionReason: null,
          startDate: nowIso,
          expiryDate: addonExpIso,
        };
        nextAddonList.unshift(savedAddonEntry);
      }

      const rawLimits = existingSub.limitOverrides ?? existingSub.limit_overrides ?? {};
      const nextLimits: Record<string, any> =
        typeof rawLimits === 'string' ? JSON.parse(rawLimits || '{}') : { ...rawLimits };
      const addonMonths = billingCycle === 'yearly' ? 12 : 1;
      nextLimits.addonValidity = {
        ...(nextLimits.addonValidity || {}),
        [featureKey]: {
          months: addonMonths,
          startDate: nowIso,
          expiryDate: addonExpIso,
        },
      };

      await q.exec(
        `UPDATE customer_subscriptions
         SET module_overrides = ?::jsonb,
             addon_requests = ?::jsonb,
             limit_overrides = ?::jsonb,
             updated_at = now()
         WHERE tenant_id = ?`,
        [JSON.stringify(nextOverrides), JSON.stringify(nextAddonList), JSON.stringify(nextLimits), params.tenantId]
      );

      await q.exec('SAVEPOINT sp_addon_rzp_tbl').catch(() => { });
      try {
        await q.exec(
          `INSERT INTO subscription_addon_requests
            (id, tenant_id, subscription_id, feature_key, feature_label, billing_cycle, amount_minor, payment_status, payment_ref, notes, requested_by, requested_by_name, requested_at, status, decided_by, decided_by_name, decided_at, start_date, expiry_date)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'paid', ?, ?, ?, ?, ?::timestamptz, 'approved', ?, ?, ?::timestamptz, ?::timestamptz, ?::timestamptz)
           ON CONFLICT (id) DO UPDATE SET
             payment_status = 'paid',
             payment_ref = EXCLUDED.payment_ref,
             status = 'approved',
             decided_at = EXCLUDED.decided_at,
             decided_by_name = EXCLUDED.decided_by_name,
             start_date = EXCLUDED.start_date,
             expiry_date = EXCLUDED.expiry_date,
             updated_at = now()`,
          [
            savedAddonEntry.id,
            params.tenantId,
            existingSub.id,
            featureKey,
            featureLabel,
            billingCycle,
            amountMinor,
            params.paymentRef || null,
            savedAddonEntry.notes || null,
            params.actorId || null,
            savedAddonEntry.requestedByName || 'Business Owner',
            savedAddonEntry.requestedAt || nowIso,
            params.actorId || null,
            'Razorpay Auto-Activation',
            nowIso,
            nowIso,
            addonExpIso,
          ]
        );
        await q.exec('RELEASE SAVEPOINT sp_addon_rzp_tbl').catch(() => { });
      } catch {
        await q.exec('ROLLBACK TO SAVEPOINT sp_addon_rzp_tbl').catch(() => { });
      }

      await q.exec(
        `INSERT INTO subscription_history
          (id, subscription_id, tenant_id, customer_user_id, action, previous_plan_id, new_plan_id, previous_status, new_status, billing_cycle, amount_minor, payment_status, payment_ref, start_date, expiry_date, performed_by, performed_by_name, notes)
         VALUES (?, ?, ?, ?, 'addon_approved', ?, ?, ?, ?, ?, ?, 'paid', ?, ?, ?, ?, ?, ?)`,
        [
          newId('subh'),
          existingSub.id,
          params.tenantId,
          existingSub.customerUserId ?? existingSub.customer_user_id ?? null,
          existingSub.planId ?? existingSub.plan_id,
          existingSub.planId ?? existingSub.plan_id,
          existingSub.status,
          existingSub.status,
          billingCycle,
          amountMinor,
          params.paymentRef || null,
          existingSub.startDate ?? existingSub.start_date,
          existingSub.expiryDate ?? existingSub.expiry_date,
          params.actorId || null,
          params.actorName || `${params.gateway || 'Razorpay'} Gateway`,
          `Add-on module "${featureLabel}" (${billingCycle}) unlocked via Razorpay payment.`,
        ]
      );

      return {
        alreadyProcessed: false,
        isAddonOrder: true,
        tenant,
      };
    }

    // Use the stored payment order as the authoritative source for plan, cycle, amount, and store option
    const planCode = String(
      lockedOrder?.planCode ??
      lockedOrder?.plan_code ??
      params.planCode ??
      tenant.subscriptionPlan ??
      tenant.subscription_plan ??
      tenant.plan ??
      'STANDARD'
    ).toUpperCase();
    const billingCycle: 'monthly' | 'yearly' =
      (lockedOrder?.billingCycle ?? lockedOrder?.billing_cycle ?? params.billingCycle) === 'yearly'
        ? 'yearly'
        : 'monthly';
    const amountMinor = Number(
      lockedOrder?.amountMinor ?? lockedOrder?.amount_minor ?? params.amountMinor ?? 0
    );

    const plan =
      (await q.one('SELECT * FROM subscription_plans WHERE upper(code) = ? LIMIT 1', [planCode])) ||
      (await q.one('SELECT * FROM subscription_plans ORDER BY sort_order ASC LIMIT 1'));

    const existingSub = await q.one(
      'SELECT * FROM customer_subscriptions WHERE tenant_id = ? FOR UPDATE',
      [params.tenantId]
    );

    const rawProOpt =
      lockedOrder?.proStoreOption ??
      lockedOrder?.pro_store_option ??
      params.proStoreOption ??
      existingSub?.proStoreOption ??
      existingSub?.pro_store_option ??
      tenant.proStoreOption ??
      tenant.pro_store_option;
    const resolvedProStoreOption = planCode === 'PRO' ? (Number(rawProOpt) === 5 ? 5 : 3) : null;

    const durationDays =
      billingCycle === 'yearly' ? 365 : Math.max(1, Number(plan?.durationDays ?? plan?.duration_days ?? 30));
    const now = new Date();

    const prevStatus = String(existingSub?.status || '');
    const prevPayStatus = String(existingSub?.paymentStatus ?? existingSub?.payment_status ?? '');
    const prevPlanId = existingSub?.planId ?? existingSub?.plan_id ?? null;
    const prevExpiryRaw = existingSub?.expiryDate ?? existingSub?.expiry_date ?? null;
    const prevStartRaw = existingSub?.startDate ?? existingSub?.start_date ?? null;
    const prevExpiry = prevExpiryRaw ? new Date(prevExpiryRaw) : null;
    const prevStart = prevStartRaw ? new Date(prevStartRaw) : null;

    const hasActivePaidPlan =
      prevStatus === 'active' &&
      prevPayStatus === 'paid' &&
      prevExpiry !== null &&
      prevExpiry.getTime() > now.getTime();

    const isSamePlanRenewal =
      hasActivePaidPlan && (!plan?.id || prevPlanId === plan.id);

    if (hasActivePaidPlan && prevExpiry && !isSamePlanRenewal) {
      if (lockedOrder) {
        await q.exec(
          `UPDATE platform_payment_orders
           SET status = 'paid',
               gateway_payment_id = COALESCE(?, gateway_payment_id),
               failure_reason = NULL,
               verified_at = now(),
               updated_at = now()
           WHERE id = ?`,
          [params.paymentRef || null, lockedOrder.id]
        );
      }

      await ensureScheduledSubscriptionsTable(q);
      // Only allow 1 upcoming scheduled plan at a time
      const existingScheduled = await q.one(
        `SELECT id FROM scheduled_subscriptions
         WHERE tenant_id = ? AND status = 'scheduled'
         LIMIT 1`,
        [params.tenantId]
      );
      if (existingScheduled) {
        return { alreadyProcessed: true, scheduled: true, tenant };
      }
      const latestSched = await q.one(
        `SELECT scheduled_expiry_date FROM scheduled_subscriptions
         WHERE tenant_id = ? AND status = 'scheduled'
         ORDER BY scheduled_expiry_date DESC LIMIT 1`,
        [params.tenantId]
      );
      const baseExpiry = latestSched?.scheduled_expiry_date || latestSched?.scheduledExpiryDate
        ? new Date(latestSched.scheduled_expiry_date || latestSched.scheduledExpiryDate)
        : prevExpiry;

      const schedStart = new Date(baseExpiry.getTime() + 86400_000);
      const schedExpiry = new Date(schedStart.getTime() + durationDays * 86400_000);
      const currentPlanCode = String(
        tenant.subscriptionPlan ?? tenant.subscription_plan ?? tenant.plan ?? 'STANDARD'
      ).toUpperCase();
      const targetPlanCode = String(plan?.code || planCode).toUpperCase();
      const schedId = newId('sched');

      await q.exec(
        `INSERT INTO scheduled_subscriptions
          (id, tenant_id, subscription_id, plan_id, plan_code, pro_store_option, billing_cycle, duration_days, amount_minor, payment_ref, payment_order_id, purchase_date, scheduled_start_date, scheduled_expiry_date, status, metadata)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, now(), ?::timestamptz, ?::timestamptz, 'scheduled', ?::jsonb)`,
        [
          schedId,
          params.tenantId,
          existingSub?.id || '',
          plan?.id || '',
          targetPlanCode,
          resolvedProStoreOption,
          billingCycle,
          durationDays,
          amountMinor,
          params.paymentRef || null,
          lockedOrder?.id || null,
          schedStart.toISOString(),
          schedExpiry.toISOString(),
          JSON.stringify({ previousPlanCode: currentPlanCode, actorName: params.actorName || null }),
        ]
      );

      await q.exec(
        `INSERT INTO subscription_history
          (id, subscription_id, tenant_id, customer_user_id, action, previous_plan_id, new_plan_id, previous_status, new_status, billing_cycle, amount_minor, payment_status, payment_ref, start_date, expiry_date, performed_by, performed_by_name, notes)
         VALUES (?, ?, ?, ?, 'subscription_upgrade_scheduled', ?, ?, ?, 'scheduled', ?, ?, 'paid', ?, ?::timestamptz, ?::timestamptz, ?, ?, ?)`,
        [
          newId('subh'),
          existingSub?.id || null,
          params.tenantId,
          existingSub?.customerUserId ?? existingSub?.customer_user_id ?? null,
          prevPlanId,
          plan?.id || null,
          prevStatus,
          billingCycle,
          amountMinor,
          params.paymentRef || null,
          schedStart.toISOString(),
          schedExpiry.toISOString(),
          params.actorId || null,
          params.actorName || `${params.gateway || 'Razorpay'} Gateway`,
          `Scheduled upgrade to ${targetPlanCode} (${billingCycle}) — will activate on ${schedStart.toISOString()} after current ${currentPlanCode} plan expires.`,
        ]
      );

      return {
        alreadyProcessed: false,
        scheduled: true,
        tenant,
        scheduledSubscription: {
          id: schedId,
          planId: plan?.id || '',
          planCode: targetPlanCode,
          billingCycle,
          durationDays,
          amountMinor,
          scheduledStartDate: schedStart.toISOString(),
          scheduledExpiryDate: schedExpiry.toISOString(),
          status: 'scheduled',
        },
      };
    }

    if (isSamePlanRenewal && prevExpiry) {
      await ensureScheduledSubscriptionsTable(q);
      await q.exec(
        `UPDATE scheduled_subscriptions
         SET scheduled_start_date = scheduled_start_date + (? || ' days')::interval,
             scheduled_expiry_date = scheduled_expiry_date + (? || ' days')::interval,
             updated_at = now()
         WHERE tenant_id = ? AND status = 'scheduled'`,
        [durationDays, durationDays, params.tenantId]
      );
    }

    const startDate = isSamePlanRenewal && prevStart ? prevStart : now;
    const expiry = isSamePlanRenewal && prevExpiry
      ? new Date(prevExpiry.getTime() + durationDays * 86400_000)
      : new Date(now.getTime() + durationDays * 86400_000);

    if (lockedOrder) {
      await q.exec(
        `UPDATE platform_payment_orders
         SET status = 'paid',
             gateway_payment_id = COALESCE(?, gateway_payment_id),
             failure_reason = NULL,
             verified_at = now(),
             updated_at = now()
         WHERE id = ?`,
        [params.paymentRef || null, lockedOrder.id]
      );
    }

    const hasDedicatedDb =
      (tenant.provisioningStatus === 'active' || tenant.provisioning_status === 'active') &&
      Boolean(tenant.encryptedDatabaseUrl || tenant.encrypted_database_url);
    const hasLegacySharedDb =
      (tenant.provisioningStatus === 'legacy_shared' || tenant.provisioning_status === 'legacy_shared') &&
      !isNeonProvisioningConfigured();
    const isAlreadyUsable = hasDedicatedDb || hasLegacySharedDb;

    await q.exec(
      `UPDATE tenants
       SET payment_status = 'paid',
           subscription_plan = ?,
           plan = ?,
           pro_store_option = ?,
           subscription_status = CASE
             WHEN provisioning_status = 'active' AND encrypted_database_url IS NOT NULL THEN 'active'
             WHEN ? THEN 'active'
             ELSE 'payment_verified'
           END,
           provisioning_status = CASE
             WHEN provisioning_status = 'active' AND encrypted_database_url IS NOT NULL THEN 'active'
             WHEN ? THEN 'legacy_shared'
             ELSE 'payment_verified'
           END,
           updated_at = now()
       WHERE id = ?`,
      [
        plan?.code || planCode,
        String(plan?.code || planCode).toLowerCase(),
        resolvedProStoreOption,
        hasLegacySharedDb,
        hasLegacySharedDb,
        params.tenantId,
      ]
    );

    if (existingSub) {
      const nextSubStatus = isAlreadyUsable ? 'active' : 'payment_verified';

      await q.exec(
        `UPDATE customer_subscriptions
         SET plan_id = COALESCE(?, plan_id),
             pro_store_option = ?,
             billing_cycle = ?,
             start_date = ?::timestamptz,
             expiry_date = ?::timestamptz,
             status = ?,
             payment_status = 'paid',
             activated_by = COALESCE(?, activated_by),
             activated_by_name = COALESCE(?, activated_by_name),
             activated_at = now(),
             requested_plan_id = NULL,
             requested_pro_store_option = NULL,
             requested_billing_cycle = NULL,
             requested_payment_ref = NULL,
             requested_at = NULL,
             request_notes = NULL,
             notes = ?,
             updated_at = now()
         WHERE tenant_id = ?`,
        [
          plan?.id || null,
          resolvedProStoreOption,
          billingCycle,
          startDate.toISOString(),
          expiry.toISOString(),
          nextSubStatus,
          params.actorId || null,
          params.actorName || `${params.gateway || 'Payment'} Webhook`,
          `Payment verified (${params.paymentRef || 'gateway'})`,
          params.tenantId,
        ]
      );

      await q.exec(
        `INSERT INTO subscription_history
          (id, subscription_id, tenant_id, customer_user_id, action, previous_plan_id, new_plan_id, previous_status, new_status, billing_cycle, amount_minor, payment_status, payment_ref, start_date, expiry_date, performed_by, performed_by_name, notes)
         VALUES (?, ?, ?, ?, 'payment_verified', ?, ?, ?, ?, ?, ?, 'paid', ?, ?::timestamptz, ?::timestamptz, ?, ?, ?)`,
        [
          newId('subh'),
          existingSub.id,
          params.tenantId,
          existingSub.customerUserId ?? existingSub.customer_user_id ?? null,
          existingSub.planId ?? existingSub.plan_id,
          plan?.id || existingSub.planId || existingSub.plan_id,
          existingSub.status,
          nextSubStatus,
          billingCycle,
          amountMinor,
          params.paymentRef || null,
          startDate.toISOString(),
          expiry.toISOString(),
          params.actorId || null,
          params.actorName || `${params.gateway || 'Payment'} Gateway`,
          'Subscription payment verified; initiating/updating workspace.',
        ]
      );
    }

    return {
      alreadyProcessed: false,
      tenant,
    };
  });

  if (txResult.alreadyProcessed) {
    const provStatus = String(
      txResult.tenant.provisioningStatus ?? txResult.tenant.provisioning_status ?? 'payment_verified'
    );
    const subscription = await getTenantSubscription(masterDb, params.tenantId, { skipCache: true });
    return {
      alreadyProcessed: true,
      provisioning: {
        tenantId: params.tenantId,
        databaseName: txResult.tenant.databaseName ?? txResult.tenant.database_name ?? '',
        databaseHost: txResult.tenant.databaseHost ?? txResult.tenant.database_host ?? null,
        provisioningStatus:
          provStatus === 'active' || provStatus === 'legacy_shared' ? provStatus : 'provisioning_failed',
        alreadyProvisioned: provStatus === 'active' || provStatus === 'legacy_shared',
      },
      subscription,
    };
  }

  invalidateSubscriptionCache(params.tenantId);

  if ((txResult as any).isAddonOrder) {
    const provStatus = String(
      txResult.tenant.provisioningStatus ?? txResult.tenant.provisioning_status ?? 'legacy_shared'
    );
    const subscription = await getTenantSubscription(masterDb, params.tenantId, { skipCache: true });
    return {
      alreadyProcessed: false,
      provisioning: {
        tenantId: params.tenantId,
        databaseName: txResult.tenant.databaseName ?? txResult.tenant.database_name ?? 'shared',
        databaseHost: txResult.tenant.databaseHost ?? txResult.tenant.database_host ?? null,
        provisioningStatus: provStatus === 'active' ? 'active' : 'legacy_shared',
      },
      subscription,
    };
  }

  // Start idempotent database readiness check / Neon provisioning.
  // Race against a 2500ms budget so fast/shared setups complete synchronously while slow Neon migrations don't block the HTTP request.
  const provPromise = provisionTenantDatabase(masterDb, params.tenantId, {
    actorId: params.actorId || undefined,
    actorName: params.actorName || `${params.gateway || 'Payment'} Provisioner`,
  });
  provPromise.catch(() => { });

  const fastResult = await Promise.race([
    provPromise,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000)),
  ]);

  const subscription = await getTenantSubscription(masterDb, params.tenantId, { skipCache: true });
  if (fastResult) {
    return { alreadyProcessed: false, provisioning: fastResult, subscription };
  }

  return {
    alreadyProcessed: false,
    provisioning: {
      tenantId: params.tenantId,
      databaseName: '',
      databaseHost: null,
      provisioningStatus: 'provisioning',
    },
    subscription,
  };
}

export function registerTenantBilling(r: Router) {
  // Public catalog of active subscription plans for registration & plan selection
  r.get('/api/plans/public', async (ctx) => {
    const plans = await listPlans(ctx.masterDb, false);
    return { success: true, plans };
  });

  // 1. Create platform subscription checkout order
  r.post('/api/billing/subscription/create-order', requireUser, async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    assertTenantOwnerOrDeveloper(ctx.user, tenantId);

    const body = (ctx.body ?? {}) as {
      planCode?: string;
      billingCycle?: 'monthly' | 'yearly';
      proStoreOption?: number | null;
      featureKey?: string;
    };
    const billingCycle = body.billingCycle === 'yearly' ? 'yearly' : 'monthly';
    const featureKey = body.featureKey ? String(body.featureKey).trim() : '';

    // Add-on feature order creation (uses authoritative backend feature pricing)
    if (featureKey) {
      const featureMeta = PLAN_FEATURES.find((f) => f.key === featureKey);
      if (!featureMeta) {
        throw bad(`Unknown add-on feature "${featureKey}".`, 'INVALID_FEATURE');
      }
      const currentSub = await getTenantSubscription(ctx.masterDb, tenantId, { skipCache: true });
      if (currentSub.effectiveFeatures?.[featureMeta.key]) {
        throw bad(`${featureMeta.label} is already unlocked on your current plan.`, 'ALREADY_UNLOCKED');
      }
      const defaultFeaturePrices = await getDefaultFeaturePrices(ctx.masterDb);
      const monthlyInr = Number(
        currentSub.limitOverrides?.featurePrices?.[featureMeta.key] ??
        defaultFeaturePrices[featureMeta.key] ??
        DEFAULT_FEATURE_ADDON_PRICE_INR[featureMeta.key] ??
        0
      );
      if (monthlyInr <= 0) {
        throw bad('Invalid add-on feature pricing configured.', 'INVALID_FEATURE_PRICE');
      }
      const amountMinor = billingCycle === 'yearly' ? monthlyInr * 10 * 100 : monthlyInr * 100;

      const orderId = newId('pord');
      let gatewayOrderId: string | null = null;
      let gateway = 'manual';

      if (env.platformRazorpayKeyId && env.platformRazorpayKeySecret) {
        gateway = 'razorpay';
        const basicAuth = Buffer.from(
          `${env.platformRazorpayKeyId.trim()}:${env.platformRazorpayKeySecret.trim()}`
        ).toString('base64');

        const rzpRes = await fetch('https://api.razorpay.com/v1/orders', {
          method: 'POST',
          headers: {
            Authorization: `Basic ${basicAuth}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            amount: amountMinor,
            currency: 'INR',
            receipt: orderId,
            notes: {
              tenantId,
              orderType: 'addon',
              featureKey: featureMeta.key,
              planCode: currentSub.planCode,
              billingCycle,
            },
          }),
        });
        const rzpData = (await rzpRes.json().catch(() => ({}))) as any;
        if (!rzpRes.ok || !rzpData?.id) {
          throw bad(rzpData?.error?.description || 'Failed to create Razorpay add-on order.', 'GATEWAY_ERROR');
        }
        gatewayOrderId = String(rzpData.id);
      }

      await ctx.masterDb.exec(
        `INSERT INTO platform_payment_orders
          (id, tenant_id, plan_code, pro_store_option, billing_cycle, amount_minor, currency, gateway, gateway_order_id, status, metadata)
         VALUES (?, ?, ?, ?, ?, ?, 'INR', ?, ?, 'created', ?::jsonb)`,
        [
          orderId,
          tenantId,
          currentSub.planCode,
          null,
          billingCycle,
          amountMinor,
          gateway,
          gatewayOrderId,
          j({
            userId: ctx.user!.id,
            orderType: 'addon',
            featureKey: featureMeta.key,
            featureLabel: featureMeta.label,
          }),
        ]
      );

      return {
        success: true,
        orderId,
        gatewayOrderId,
        gateway,
        keyId: gateway === 'razorpay' ? env.platformRazorpayKeyId : null,
        amountMinor,
        currency: 'INR',
        planCode: currentSub.planCode,
        proStoreOption: null,
        billingCycle,
        featureKey: featureMeta.key,
      };
    }

    const planCode = String(body.planCode || 'STANDARD').trim().toUpperCase();

    let proStoreOption: number | null = null;
    if (planCode === 'PRO') {
      if (body.proStoreOption !== undefined && body.proStoreOption !== null) {
        const parsedOpt = Number(body.proStoreOption);
        if (parsedOpt !== 3 && parsedOpt !== 5) {
          throw bad('PRO plan only supports 3 or 5 stores.', 'INVALID_PRO_STORE_OPTION');
        }
        proStoreOption = parsedOpt;
      } else {
        proStoreOption = 3;
      }
    } else if (body.proStoreOption !== undefined && body.proStoreOption !== null) {
      throw bad('proStoreOption is only valid for the PRO plan.', 'INVALID_PRO_STORE_OPTION');
    }

    const plan = await ctx.masterDb.one<any>(
      'SELECT * FROM subscription_plans WHERE upper(code) = ? AND active = TRUE LIMIT 1',
      [planCode]
    );
    if (!plan) throw bad(`Active plan "${planCode}" was not found.`, 'INVALID_PLAN');

    const amountMinor = Number(
      billingCycle === 'yearly'
        ? plan.yearlyPriceMinor ?? plan.yearly_price_minor ?? 0
        : plan.monthlyPriceMinor ?? plan.monthly_price_minor ?? 0
    );
    if (amountMinor <= 0) throw bad('Invalid plan pricing configured.', 'INVALID_PLAN_PRICE');

    const orderId = newId('pord');
    let gatewayOrderId: string | null = null;
    let gateway = 'manual';

    if (env.platformRazorpayKeyId && env.platformRazorpayKeySecret) {
      gateway = 'razorpay';
      const basicAuth = Buffer.from(
        `${env.platformRazorpayKeyId.trim()}:${env.platformRazorpayKeySecret.trim()}`
      ).toString('base64');

      const rzpRes = await fetch('https://api.razorpay.com/v1/orders', {
        method: 'POST',
        headers: {
          Authorization: `Basic ${basicAuth}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          amount: amountMinor,
          currency: 'INR',
          receipt: orderId,
          notes: {
            tenantId,
            planCode: plan.code,
            billingCycle,
            ...(proStoreOption ? { proStoreOption: String(proStoreOption) } : {}),
          },
        }),
      });
      const rzpData = (await rzpRes.json().catch(() => ({}))) as any;
      if (!rzpRes.ok || !rzpData?.id) {
        throw bad(rzpData?.error?.description || 'Failed to create Razorpay subscription order.', 'GATEWAY_ERROR');
      }
      gatewayOrderId = String(rzpData.id);
    }

    await ctx.masterDb.exec(
      `INSERT INTO platform_payment_orders
        (id, tenant_id, plan_code, pro_store_option, billing_cycle, amount_minor, currency, gateway, gateway_order_id, status, metadata)
       VALUES (?, ?, ?, ?, ?, ?, 'INR', ?, ?, 'created', ?::jsonb)`,
      [
        orderId,
        tenantId,
        plan.code,
        proStoreOption,
        billingCycle,
        amountMinor,
        gateway,
        gatewayOrderId,
        j({ userId: ctx.user!.id, ...(proStoreOption ? { proStoreOption } : {}) }),
      ]
    );

    return {
      success: true,
      orderId,
      gatewayOrderId,
      gateway,
      keyId: gateway === 'razorpay' ? env.platformRazorpayKeyId : null,
      amountMinor,
      currency: 'INR',
      planCode: plan.code,
      proStoreOption,
      billingCycle,
    };
  });

  // 2. Verify Razorpay client checkout signature & automatically provision Neon database
  r.post('/api/billing/subscription/verify-payment', requireUser, async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    assertTenantOwnerOrDeveloper(ctx.user, tenantId);

    const b = (ctx.body ?? {}) as {
      orderId?: string;
      razorpay_order_id?: string;
      razorpay_payment_id?: string;
      razorpay_signature?: string;
    };

    const rzpOrderId = String(b.razorpay_order_id || '').trim();
    const rzpPaymentId = String(b.razorpay_payment_id || '').trim();
    const rzpSig = String(b.razorpay_signature || '').trim();

    if (!rzpOrderId || !rzpPaymentId || !rzpSig) {
      throw bad('Missing Razorpay payment verification fields.', 'VALIDATION');
    }
    if (!env.platformRazorpayKeySecret) {
      throw forbidden('Platform payment verification secret is not configured.');
    }

    const isValid = verifyWebhookSignature(
      `${rzpOrderId}|${rzpPaymentId}`,
      rzpSig,
      env.platformRazorpayKeySecret.trim()
    );
    if (!isValid) {
      throw forbidden('Invalid payment signature. Verification failed.', 'INVALID_SIGNATURE');
    }

    const order = await ctx.masterDb.one<any>(
      'SELECT * FROM platform_payment_orders WHERE tenant_id = ? AND (gateway_order_id = ? OR id = ?) LIMIT 1',
      [tenantId, rzpOrderId, b.orderId || rzpOrderId]
    );
    if (!order) throw notFound('Subscription payment order');

    const result = await markTenantPaymentVerifiedAndProvision(ctx.masterDb, {
      tenantId,
      paymentRef: rzpPaymentId,
      orderId: order.id,
      gateway: 'razorpay',
      actorId: ctx.user!.id,
      actorName: ctx.user!.name,
    });

    return {
      success: true,
      ...result,
    };
  });

  // 2b. Retrieve payment order status securely for the authenticated tenant
  r.get('/api/billing/subscription/order/:orderId', requireUser, async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    assertTenantOwnerOrDeveloper(ctx.user, tenantId);
    const orderParam = String(ctx.params.orderId || '').trim();
    if (!orderParam) throw bad('Order ID is required.', 'VALIDATION');

    let order = await ctx.masterDb.one<any>(
      `SELECT id, tenant_id, plan_code, pro_store_option, billing_cycle, amount_minor, currency,
              gateway, gateway_order_id, status, failure_reason, verified_at, created_at
       FROM platform_payment_orders
       WHERE tenant_id = ? AND (id = ? OR gateway_order_id = ?)
       LIMIT 1`,
      [tenantId, orderParam, orderParam]
    );
    if (!order) throw notFound('Subscription payment order');

    // Self-healing reconciliation: if order is still 'created' in DB, check Razorpay order payments directly
    const gwOrderId = order.gatewayOrderId ?? order.gateway_order_id ?? null;
    if (
      order.status === 'created' &&
      order.gateway === 'razorpay' &&
      gwOrderId &&
      env.platformRazorpayKeyId &&
      env.platformRazorpayKeySecret
    ) {
      try {
        const basicAuth = Buffer.from(
          `${env.platformRazorpayKeyId.trim()}:${env.platformRazorpayKeySecret.trim()}`
        ).toString('base64');
        const rzpRes = await fetch(
          `https://api.razorpay.com/v1/orders/${encodeURIComponent(String(gwOrderId))}/payments`,
          {
            method: 'GET',
            headers: { Authorization: `Basic ${basicAuth}` },
            signal: AbortSignal.timeout(4000),
          }
        );
        if (rzpRes.ok) {
          const rzpData = (await rzpRes.json().catch(() => ({}))) as any;
          const items = Array.isArray(rzpData?.items) ? rzpData.items : [];
          const captured = items.find((p: any) => p?.status === 'captured');
          if (captured?.id) {
            await markTenantPaymentVerifiedAndProvision(ctx.masterDb, {
              tenantId,
              paymentRef: String(captured.id),
              orderId: order.id,
              gateway: 'razorpay',
              actorId: ctx.user!.id,
              actorName: ctx.user!.name,
            });
            order = await ctx.masterDb.one<any>(
              `SELECT id, tenant_id, plan_code, pro_store_option, billing_cycle, amount_minor, currency,
                      gateway, gateway_order_id, status, failure_reason, verified_at, created_at
               FROM platform_payment_orders
               WHERE id = ?
               LIMIT 1`,
              [order.id]
            );
          }
        }
      } catch {
        /* ignore transient Razorpay lookup errors and return stored DB state */
      }
    }

    let tenant = await ctx.masterDb.one<any>(
      'SELECT provisioning_status FROM tenants WHERE id = ? LIMIT 1',
      [tenantId]
    );
    const currentProvStatus = String(
      tenant?.provisioningStatus ?? tenant?.provisioning_status ?? ''
    ).toLowerCase();
    // Self-healing: if payment is already paid but provisioning is still at 'payment_verified' (not yet started), trigger it idempotently
    if (order.status === 'paid' && currentProvStatus === 'payment_verified') {
      const provPromise = provisionTenantDatabase(ctx.masterDb, tenantId, {
        actorId: ctx.user!.id,
        actorName: ctx.user!.name || 'Order Status Reconciler',
      });
      provPromise.catch(() => { });
      await Promise.race([
        provPromise,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 1000)),
      ]);
      tenant = await ctx.masterDb.one<any>(
        'SELECT provisioning_status FROM tenants WHERE id = ? LIMIT 1',
        [tenantId]
      );
    }

    const paymentVerified = order.status === 'paid';
    const subscription = paymentVerified
      ? await getTenantSubscription(ctx.masterDb, tenantId, { skipCache: true })
      : undefined;

    return {
      success: true,
      orderId: order.id,
      gatewayOrderId: order.gatewayOrderId ?? order.gateway_order_id ?? null,
      gateway: order.gateway,
      status: order.status,
      planCode: order.planCode ?? order.plan_code,
      proStoreOption: order.proStoreOption ?? order.pro_store_option ?? null,
      billingCycle: order.billingCycle ?? order.billing_cycle,
      amountMinor: Number(order.amountMinor ?? order.amount_minor ?? 0),
      currency: order.currency || 'INR',
      paymentVerified,
      failureReason: order.failureReason ?? order.failure_reason ?? null,
      verifiedAt: order.verifiedAt ?? order.verified_at ?? null,
      createdAt: order.createdAt ?? order.created_at ?? null,
      provisioningStatus: tenant?.provisioningStatus ?? tenant?.provisioning_status ?? null,
      ...(subscription ? { subscription } : {}),
    };
  });

  // 3. Server-to-server Razorpay Platform Subscription Webhook (idempotent + strict raw-body signature-verified)
  r.post('/api/webhooks/platform/razorpay', async (ctx) => {
    const webhookSecret = env.platformRazorpayWebhookSecret?.trim();
    if (!webhookSecret) {
      throw forbidden('Platform Razorpay webhook secret is not configured.');
    }
    if (!ctx.raw || ctx.raw.length === 0) {
      throw bad('Raw request body is required for webhook signature verification.', 'MISSING_RAW_BODY');
    }

    const signature = ctx.req.headers['x-razorpay-signature'] as string | undefined;
    if (!verifyWebhookSignature(ctx.raw.toString('utf8'), signature, webhookSecret)) {
      throw forbidden('Invalid Razorpay platform webhook signature.');
    }

    const event = ctx.body ?? {};
    const eventId = String(ctx.req.headers['x-razorpay-event-id'] || event.event_id || event.id || '').trim();
    const eventType = String(event.event || 'unknown');
    if (!eventId) throw bad('Missing webhook event identifier.');

    // Idempotency check
    const existingEvent = await ctx.masterDb.one(
      'SELECT id FROM platform_payment_webhook_events WHERE event_id = ?',
      [eventId]
    );
    if (existingEvent) {
      return { status: 'ok', deduplicated: true };
    }

    const payEntity = event.payload?.payment?.entity;
    const orderEntity = event.payload?.order?.entity;
    const refundEntity = event.payload?.refund?.entity;
    const notes = payEntity?.notes || orderEntity?.notes || refundEntity?.notes || {};
    const rzpOrderId = payEntity?.order_id || orderEntity?.id || null;
    const rzpPaymentId = payEntity?.id || refundEntity?.payment_id || null;
    let tenantId = notes.tenantId || notes.tenant_id || null;
    let planCode = notes.planCode || notes.plan_code || undefined;
    let billingCycle = (notes.billingCycle || notes.billing_cycle) as 'monthly' | 'yearly' | undefined;
    let orderId: string | null = null;
    let amountMinor = Number(payEntity?.amount ?? orderEntity?.amount ?? 0);

    if (rzpOrderId) {
      const ord = await ctx.masterDb.one<any>(
        'SELECT * FROM platform_payment_orders WHERE gateway_order_id = ? LIMIT 1',
        [rzpOrderId]
      );
      if (ord) {
        tenantId = tenantId || ord.tenantId || ord.tenant_id;
        planCode = planCode || ord.planCode || ord.plan_code;
        billingCycle = billingCycle || ((ord.billingCycle ?? ord.billing_cycle) === 'yearly' ? 'yearly' : 'monthly');
        orderId = ord.id;
        if (!amountMinor) amountMinor = Number(ord.amountMinor ?? ord.amount_minor ?? 0);
      }
    } else if (rzpPaymentId) {
      const ordByPay = await ctx.masterDb.one<any>(
        'SELECT * FROM platform_payment_orders WHERE gateway_payment_id = ? LIMIT 1',
        [rzpPaymentId]
      );
      if (ordByPay) {
        tenantId = tenantId || ordByPay.tenantId || ordByPay.tenant_id;
        orderId = ordByPay.id;
      }
    }

    await ctx.masterDb.exec(
      `INSERT INTO platform_payment_webhook_events (id, event_id, gateway, event_type, tenant_id, payload)
       VALUES (?, ?, 'razorpay', ?, ?, ?::jsonb)
       ON CONFLICT (event_id) DO NOTHING`,
      [newId('pwe'), eventId, eventType, tenantId, j(event)]
    );

    const isPaidEvent =
      eventType === 'payment.captured' ||
      eventType === 'order.paid' ||
      (eventType !== 'payment.failed' && payEntity?.status === 'captured');

    if (isPaidEvent && tenantId) {
      const res = await markTenantPaymentVerifiedAndProvision(ctx.masterDb, {
        tenantId,
        planCode,
        billingCycle,
        amountMinor,
        paymentRef: rzpPaymentId || eventId,
        orderId,
        gateway: 'razorpay',
      });
      return {
        status: 'ok',
        processed: true,
        alreadyProcessed: res.alreadyProcessed,
        tenantId,
        provisioningStatus: res.provisioning.provisioningStatus,
      };
    }

    if (eventType === 'payment.failed' && rzpOrderId) {
      const reason = sanitizeFailureReason(
        payEntity?.error_description || payEntity?.error_reason || payEntity?.error_code || 'Payment failed'
      );
      await ctx.masterDb.exec(
        `UPDATE platform_payment_orders
         SET status = 'failed',
             gateway_payment_id = COALESCE(gateway_payment_id, ?),
             failure_reason = ?,
             updated_at = now()
         WHERE gateway_order_id = ? AND status = 'created'`,
        [rzpPaymentId, reason, rzpOrderId]
      );
      return { status: 'ok', processed: true, eventType: 'payment.failed', tenantId };
    }

    if (eventType.startsWith('refund.') || eventType === 'payment.refunded') {
      if (tenantId) {
        const subRow = await ctx.masterDb.one<any>(
          'SELECT id, plan_id, status, billing_cycle FROM customer_subscriptions WHERE tenant_id = ? LIMIT 1',
          [tenantId]
        );
        if (subRow) {
          await ctx.masterDb.exec(
            `INSERT INTO subscription_history
              (id, subscription_id, tenant_id, action, previous_plan_id, new_plan_id, previous_status, new_status, billing_cycle, amount_minor, payment_status, payment_ref, performed_by_name, notes)
             VALUES (?, ?, ?, 'refund_recorded', ?, ?, ?, ?, ?, ?, 'refunded', ?, 'Razorpay Webhook', ?)`,
            [
              newId('subh'),
              subRow.id,
              tenantId,
              subRow.planId ?? subRow.plan_id,
              subRow.planId ?? subRow.plan_id,
              subRow.status,
              subRow.status,
              subRow.billingCycle ?? subRow.billing_cycle ?? 'monthly',
              Number(refundEntity?.amount ?? payEntity?.amount_refunded ?? 0),
              refundEntity?.id || rzpPaymentId || eventId,
              `Razorpay ${eventType} recorded; active subscription preserved pending review.`,
            ]
          ).catch(() => { });
        }
      }
      return { status: 'ok', processed: true, eventType, tenantId };
    }

    return { status: 'ok', ignored: true };
  });

  // 4. Generic HMAC-signed Platform Payment Webhook (idempotent)
  r.post('/api/webhooks/platform/payment', async (ctx) => {
    const webhookSecret = env.platformWebhookSecret?.trim();
    if (!webhookSecret) {
      throw forbidden('Platform webhook secret is not configured.');
    }

    const signature = (ctx.req.headers['x-webhook-signature'] || ctx.req.headers['x-signature']) as string | undefined;
    const rawBody = ctx.raw ? ctx.raw.toString('utf8') : JSON.stringify(ctx.body || {});
    if (!verifyWebhookSignature(rawBody, signature, webhookSecret)) {
      throw forbidden('Invalid platform webhook signature.');
    }

    const body = ctx.body ?? {};
    const eventId = String(body.eventId || body.event_id || '').trim();
    const tenantId = String(body.tenantId || body.tenant_id || '').trim();
    const paymentStatus = String(body.paymentStatus || body.status || '').toLowerCase();
    if (!eventId || !tenantId) throw bad('eventId and tenantId are required.');

    const existingEvent = await ctx.masterDb.one(
      'SELECT id FROM platform_payment_webhook_events WHERE event_id = ?',
      [eventId]
    );
    if (existingEvent) {
      return { status: 'ok', deduplicated: true };
    }

    await ctx.masterDb.exec(
      `INSERT INTO platform_payment_webhook_events (id, event_id, gateway, event_type, tenant_id, payload)
       VALUES (?, ?, ?, ?, ?, ?::jsonb)
       ON CONFLICT (event_id) DO NOTHING`,
      [newId('pwe'), eventId, String(body.gateway || 'platform'), String(body.eventType || 'payment.verified'), tenantId, j(body)]
    );

    if (paymentStatus === 'paid' || paymentStatus === 'verified' || paymentStatus === 'captured') {
      const res = await markTenantPaymentVerifiedAndProvision(ctx.masterDb, {
        tenantId,
        planCode: body.planCode,
        billingCycle: body.billingCycle === 'yearly' ? 'yearly' : 'monthly',
        amountMinor: body.amountMinor !== undefined ? Number(body.amountMinor) : undefined,
        paymentRef: body.paymentRef || eventId,
        orderId: body.orderId || null,
        gateway: String(body.gateway || 'platform'),
      });
      return { status: 'ok', processed: true, tenantId, provisioningStatus: res.provisioning.provisioningStatus };
    }

    return { status: 'ok', processed: false };
  });

  // 5. Safe Provisioning Status Check (NEVER returns encrypted DB URL or credentials)
  r.get('/api/billing/subscription/provisioning-status', requireUser, async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const t = await ctx.masterDb.one<any>(
      `SELECT id, COALESCE(shop_name, name) AS shop_name, database_name, database_host,
              subscription_plan, subscription_status, payment_status, provisioning_status,
              provisioning_error, provisioned_at
       FROM tenants
       WHERE id = ?`,
      [tenantId]
    );
    if (!t) throw notFound('Tenant');

    const logs = await ctx.masterDb.query<any>(
      `SELECT id, status, step, error_message, created_at
       FROM tenant_provisioning_logs
       WHERE tenant_id = ?
       ORDER BY created_at DESC
       LIMIT 10`,
      [tenantId]
    );

    return {
      success: true,
      tenantId: t.id,
      shopName: t.shopName ?? t.shop_name,
      databaseName: t.databaseName ?? t.database_name ?? null,
      databaseHost: t.databaseHost ?? t.database_host ?? null,
      subscriptionPlan: t.subscriptionPlan ?? t.subscription_plan,
      subscriptionStatus: t.subscriptionStatus ?? t.subscription_status,
      paymentStatus: t.paymentStatus ?? t.payment_status,
      provisioningStatus: t.provisioningStatus ?? t.provisioning_status,
      provisioningError: t.provisioningError ?? t.provisioning_error ?? null,
      provisionedAt: t.provisionedAt ?? t.provisioned_at ?? null,
      logs,
    };
  });

  // 6. Safe Retry Provisioning for verified payments that failed provisioning
  r.post('/api/billing/subscription/retry-provisioning', requireUser, async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    assertTenantOwnerOrDeveloper(ctx.user, tenantId);

    const t = await ctx.masterDb.one<any>(
      'SELECT payment_status, provisioning_status FROM tenants WHERE id = ?',
      [tenantId]
    );
    if (!t) throw notFound('Tenant');
    const payStatus = String(t.paymentStatus ?? t.payment_status ?? 'pending');
    if (payStatus !== 'paid' && payStatus !== 'waived' && payStatus !== 'trial') {
      throw bad('Subscription payment must be verified before provisioning a customer database.', 'PAYMENT_REQUIRED');
    }

    const res = await provisionTenantDatabase(ctx.masterDb, tenantId, {
      actorId: ctx.user!.id,
      actorName: ctx.user!.name,
    });
    const subscription = await getTenantSubscription(ctx.masterDb, tenantId, { skipCache: true });
    return {
      success: res.provisioningStatus === 'active' || res.provisioningStatus === 'legacy_shared',
      provisioning: res,
      subscription,
    };
  });

  // 7. Developer-Only: List All Tenants & Provisioning Metadata (strictly no DB credentials exposed)
  r.get('/api/admin/tenants', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const rows = await ctx.masterDb.query<any>(
      `SELECT id, COALESCE(shop_name, name) AS shop_name, owner_name, COALESCE(email, owner_email) AS email,
              COALESCE(mobile_number, phone) AS mobile_number, database_name, database_host,
              subscription_plan, subscription_status, payment_status, provisioning_status,
              provisioning_error, provisioned_at, created_at, updated_at
       FROM tenants
       WHERE id <> 't_developer_platform'
       ORDER BY created_at DESC`
    );
    return {
      success: true,
      tenants: rows,
      activePools: getActiveTenantPoolStats(),
      neonConfigured: isNeonProvisioningConfigured(),
      provisionMode: env.neonProvisionMode,
    };
  });

  // 8. Developer-Only: Provision or Re-run Migrations for a Tenant Database
  r.post('/api/admin/tenants/:tenantId/provision', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const targetTenantId = ctx.params.tenantId;
    const forceRetry = Boolean(ctx.body?.forceRetry);
    const res = await provisionTenantDatabase(ctx.masterDb, targetTenantId, {
      forceRetry,
      actorId: ctx.user!.id,
      actorName: ctx.user!.name,
    });
    const subscription = await getTenantSubscription(ctx.masterDb, targetTenantId, { skipCache: true });
    return {
      success: res.provisioningStatus === 'active' || res.provisioningStatus === 'legacy_shared',
      provisioning: res,
      subscription,
    };
  });

  // 8b. Developer-Only: Run pending migrations on ONLY a single customer's isolated database
  r.post('/api/admin/tenants/:tenantId/migrate', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    try {
      const result = await migrateSingleTenantDatabase(ctx.masterDb, ctx.params.tenantId);
      return {
        success: true,
        ...result,
        message: result.applied.length
          ? `Applied migrations ${result.applied.join(', ')} to ${result.databaseName} only.`
          : `Database ${result.databaseName} is already up to date.`,
      };
    } catch (err: any) {
      throw bad(sanitizeDbErrorMessage(err), 'MIGRATION_FAILED');
    }
  });

  // 9. Developer-Only / Owner: Independent Customer Database Backup
  r.post('/api/admin/tenants/:tenantId/backup', requireUser, async (ctx) => {
    const targetTenantId = ctx.params.tenantId;
    assertTenantOwnerOrDeveloper(ctx.user, targetTenantId);
    try {
      const backup = await backupCustomerDatabase(ctx.masterDb, targetTenantId, ctx.user!.id);
      return {
        success: true,
        backup: {
          backupId: backup.backupId,
          databaseName: backup.databaseName,
          tableCount: backup.tableCount,
          totalRows: backup.totalRows,
        },
      };
    } catch (err: any) {
      throw bad(`Backup failed: ${sanitizeDbErrorMessage(err)}`, 'BACKUP_FAILED');
    }
  });

  r.get('/api/admin/tenants/:tenantId/backups', requireUser, async (ctx) => {
    const targetTenantId = ctx.params.tenantId;
    assertTenantOwnerOrDeveloper(ctx.user, targetTenantId);
    const backups = await ctx.masterDb.query(
      `SELECT id, tenant_id, database_name, status, table_count, total_rows, error_message, created_by, created_at
       FROM tenant_backup_records
       WHERE tenant_id = ?
       ORDER BY created_at DESC
       LIMIT 30`,
      [targetTenantId]
    );
    return { success: true, backups };
  });

  // 10. Developer-Only: Delete a Customer's Isolated Neon Database (Offboarding)
  r.delete('/api/admin/tenants/:tenantId/database', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const targetTenantId = ctx.params.tenantId;
    const deleteTenantRecord =
      ctx.body?.deleteTenantRecord === true || ctx.query?.deleteTenantRecord === 'true';

    try {
      const result = await deleteTenantDatabase(ctx.masterDb, targetTenantId, {
        deleteTenantRecord,
        actorId: ctx.user!.id,
        actorName: ctx.user!.name,
      });
      return {
        success: true,
        ...result,
        message: result.deletedFromNeon
          ? `Deleted Neon database "${result.databaseName}" for tenant ${targetTenantId}.`
          : `Removed database link for tenant ${targetTenantId}.`,
      };
    } catch (err: any) {
      throw bad(sanitizeDbErrorMessage(err), 'DELETE_DB_FAILED');
    }
  });

  // Developer: Manage a scheduled upgrade (activate_now | cancel | reschedule)
  r.post('/api/admin/subscriptions/:tenantId/scheduled/:scheduledId', requireUser, async (ctx) => {
    if (ctx.user?.role !== 'developer') throw forbidden('Developer access required.');
    const tenantId = String(ctx.params?.tenantId || '').trim();
    const scheduledId = String(ctx.params?.scheduledId || '').trim();
    const b = (ctx.body || {}) as any;
    const action = String(b.action || '').trim() as 'activate_now' | 'cancel' | 'reschedule';
    const subscription = await manageScheduledUpgrade(ctx.db, tenantId, scheduledId, {
      action,
      scheduledStartDate: b.scheduledStartDate,
      scheduledExpiryDate: b.scheduledExpiryDate,
      actorId: ctx.user?.id || null,
      actorName: ctx.user?.name || 'Developer Admin',
    });
    return { success: true, subscription };
  });

  // Shop Owner: Get own scheduled plan renewal/upgrade (auto-activates if due)
  r.get('/api/tenant-billing/scheduled', requireUser, async (ctx) => {
    const tenantId = ctx.user?.tenantId;
    if (!tenantId) return { scheduled: null };
    return await ctx.db.tx(async (q: any) => {
      await activateDueScheduledSubscriptions(q, tenantId);
      const row = await q.one(
        `SELECT * FROM scheduled_subscriptions
         WHERE tenant_id = ? AND status = 'scheduled'
         ORDER BY scheduled_start_date ASC
         LIMIT 1`,
        [tenantId]
      );
      if (!row) return { scheduled: null };
      return {
        scheduled: {
          id: row.id,
          actionType: row.actionType ?? row.action_type ?? 'upgrade',
          currentPlanCode: row.currentPlanCode ?? row.current_plan_code ?? 'STANDARD',
          scheduledPlanCode: row.scheduledPlanCode ?? row.scheduled_plan_code,
          proStoreOption: row.proStoreOption ?? row.pro_store_option ?? null,
          billingCycle: row.billingCycle ?? row.billing_cycle ?? 'monthly',
          amountMinor: Number(row.amountMinor ?? row.amount_minor ?? 0),
          scheduledStartDate: row.scheduledStartDate ?? row.scheduled_start_date,
          scheduledExpiryDate: row.scheduledExpiryDate ?? row.scheduled_expiry_date,
          status: row.status,
        },
      };
    });
  });

  // Developer: List all scheduled plan renewals & upgrades (auto-activates any due ones first)
  r.get('/api/developer/scheduled-subscriptions', requireUser, async (ctx) => {
    if (ctx.user?.role !== 'developer') throw forbidden('Developer access required.');
    return await ctx.db.tx(async (q: any) => {
      await activateDueScheduledSubscriptions(q);
      const rows = await q.query(
        `SELECT s.*,
                t.name AS tenant_name,
                t.email AS tenant_email,
                t.phone AS tenant_phone,
                t.subscription_plan AS active_plan_code
         FROM scheduled_subscriptions s
         LEFT JOIN tenants t ON t.id = s.tenant_id
         ORDER BY
           CASE WHEN s.status = 'scheduled' THEN 0 ELSE 1 END,
           s.scheduled_start_date ASC,
           s.created_at DESC
         LIMIT 200`
      );
      return {
        scheduled: rows.map((row: any) => ({
          id: row.id,
          tenantId: row.tenantId ?? row.tenant_id,
          tenantName: row.tenantName ?? row.tenant_name ?? 'Unknown Store',
          tenantEmail: row.tenantEmail ?? row.tenant_email ?? null,
          tenantPhone: row.tenantPhone ?? row.tenant_phone ?? null,
          activePlanCode: row.activePlanCode ?? row.active_plan_code ?? null,
          currentPlanCode: row.currentPlanCode ?? row.current_plan_code ?? null,
          scheduledPlanCode: row.planCode ?? row.plan_code ?? row.scheduledPlanCode ?? row.scheduled_plan_code ?? 'STANDARD',
          planCode: row.planCode ?? row.plan_code ?? row.scheduledPlanCode ?? row.scheduled_plan_code ?? 'STANDARD',
          proStoreOption: row.proStoreOption ?? row.pro_store_option ?? null,
          actionType: row.actionType ?? row.action_type ?? 'upgrade',
          billingCycle: row.billingCycle ?? row.billing_cycle ?? 'monthly',
          amountMinor: Number(row.amountMinor ?? row.amount_minor ?? 0),
          paymentStatus: row.paymentStatus ?? row.payment_status ?? 'paid',
          paymentRef: row.paymentRef ?? row.payment_ref ?? null,
          scheduledStartDate: row.scheduledStartDate ?? row.scheduled_start_date,
          scheduledExpiryDate: row.scheduledExpiryDate ?? row.scheduled_expiry_date,
          status: row.status,
          activatedAt: row.activatedAt ?? row.activated_at ?? null,
          createdByName: row.createdByName ?? row.created_by_name ?? null,
          createdAt: row.createdAt ?? row.created_at,
        })),
      };
    });
  });
}
