// server/src/routes/subscriptions.ts
import { requireUser } from '../auth.ts';
import { bad, forbidden, type Router } from '../http.ts';
import {
  PLAN_FEATURES,
  type BillingCycle,
  type FeatureKey,
  type PlanFeatureMap,
  type SubscriptionPaymentStatus,
  type SubscriptionStatus,
} from '../../../shared/plans.ts';
import {
  createPlan,
  getTenantSubscription,
  listAllCustomerSubscriptions,
  listGlobalSubscriptionHistory,
  listPlans,
  manageCustomerSubscription,
  updateCustomerModuleOverrides,
  updatePlan,
} from '../services/subscriptionService.ts';

function assertDeveloper(user: { role: string } | null) {
  if (!user) throw forbidden('Authentication required.');
  if (user.role !== 'developer') {
    throw forbidden('Only the authenticated Developer account can access subscription and customer administration.', 'DEVELOPER_REQUIRED');
  }
}

function assertCustomerOwner(user: { role: string } | null) {
  if (!user) throw forbidden('Authentication required.');
  const r = String(user.role || '').toUpperCase();
  const isOwner = user.role === 'owner' || user.role === 'developer' || r === 'SUPER_ADMIN' || r === 'ADMIN';
  if (!isOwner) {
    throw forbidden('Only the Business Owner can request plan renewals.', 'SUPER_ADMIN_REQUIRED');
  }
}

export function registerSubscriptions(r: Router) {
  // ---------------------------------------------------------------------------
  // 1. Authenticated Business / Customer Routes (always accessible, even if expired)
  // ---------------------------------------------------------------------------

  // Available active subscription plans + centralized feature metadata
  r.get('/api/subscription/plans', requireUser, async (ctx) => {
    const plans = await listPlans(ctx.db, false);
    return {
      success: true,
      plans,
      featureCatalog: PLAN_FEATURES,
    };
  });

  // Current logged-in business subscription + effective permissions + renewal history
  r.get('/api/subscription/me', requireUser, async (ctx) => {
    const subscription = await getTenantSubscription(ctx.db, ctx.user!.tenantId, {
      skipCache: true,
      includeHistory: true,
    });
    return {
      success: true,
      subscription,
      featureCatalog: PLAN_FEATURES,
    };
  });

  // Self-service renewal / upgrade request by Business Owner (never auto-activates paid features without Developer payment verification)
  r.post('/api/subscription/me/renew', requireUser, async (ctx) => {
    assertCustomerOwner(ctx.user);
    const body = (ctx.body ?? {}) as {
      planId?: string;
      planCode?: string;
      billingCycle?: BillingCycle;
      paymentRef?: string;
      notes?: string;
    };

    const subscription = await manageCustomerSubscription(ctx.db, ctx, ctx.user!.tenantId, {
      action: 'renewal_requested',
      planId: body.planId,
      planCode: body.planCode,
      billingCycle: body.billingCycle || 'monthly',
      paymentStatus: 'pending',
      paymentRef: body.paymentRef,
      notes: body.notes || 'Plan change / renewal requested; awaiting payment verification and Developer activation.',
    });

    return {
      success: true,
      subscription,
      message: `Renewal/plan request submitted for ${subscription.planName}. Access activates once payment is marked Paid by Developer.`,
    };
  });

  // ---------------------------------------------------------------------------
  // 2. Developer Plan Management Routes (STRICTLY Developer-only)
  // ---------------------------------------------------------------------------

  r.get('/api/admin/plans', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const plans = await listPlans(ctx.db, true);
    return {
      success: true,
      plans,
      featureCatalog: PLAN_FEATURES,
    };
  });

  r.post('/api/admin/plans', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const body = (ctx.body ?? {}) as {
      code?: string;
      name?: string;
      description?: string;
      monthlyPriceMinor?: number;
      yearlyPriceMinor?: number;
      durationDays?: number;
      features?: Partial<PlanFeatureMap>;
      active?: boolean;
      sortOrder?: number;
    };
    const plan = await createPlan(ctx.db, ctx, body);
    return { success: true, plan };
  });

  r.put('/api/admin/plans/:id', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const body = (ctx.body ?? {}) as {
      code?: string;
      name?: string;
      description?: string;
      monthlyPriceMinor?: number;
      yearlyPriceMinor?: number;
      durationDays?: number;
      features?: Partial<PlanFeatureMap>;
      active?: boolean;
      sortOrder?: number;
    };
    const plan = await updatePlan(ctx.db, ctx, ctx.params.id, body);
    return { success: true, plan };
  });

  r.patch('/api/admin/plans/:id/status', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const active = ctx.body?.active;
    if (typeof active !== 'boolean') throw bad('Boolean "active" field is required', 'VALIDATION');
    const plan = await updatePlan(ctx.db, ctx, ctx.params.id, { active });
    return { success: true, plan };
  });

  // ---------------------------------------------------------------------------
  // 3. Developer Customer & Subscription Management Routes (STRICTLY Developer-only)
  // ---------------------------------------------------------------------------

  // View all registered customers and businesses with search & filter
  r.get('/api/admin/subscriptions', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const subscriptions = await listAllCustomerSubscriptions(ctx.db, {
      q: ctx.query?.q,
      status: ctx.query?.status,
      planCode: ctx.query?.planCode,
      paymentStatus: ctx.query?.paymentStatus,
    });
    const plans = await listPlans(ctx.db, true);
    return {
      success: true,
      subscriptions,
      plans,
      featureCatalog: PLAN_FEATURES,
    };
  });

  // Global activity / history log for Developer Dashboard & Customer Subscription History
  r.get('/api/admin/subscription-history', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const history = await listGlobalSubscriptionHistory(ctx.db, {
      q: ctx.query?.q,
      action: ctx.query?.action,
      paymentStatus: ctx.query?.paymentStatus,
      tenantId: ctx.query?.tenantId,
      limit: ctx.query?.limit ? Number(ctx.query.limit) : 120,
    });
    return {
      success: true,
      history,
    };
  });

  // View specific customer subscription + full renewal & payment history
  r.get('/api/admin/subscriptions/:tenantId', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const subscription = await getTenantSubscription(ctx.db, ctx.params.tenantId, {
      skipCache: true,
      includeHistory: true,
    });
    return {
      success: true,
      subscription,
    };
  });

  // Assign / Upgrade / Downgrade / Set dates / Update payment status for a single customer
  r.put('/api/admin/subscriptions/:tenantId', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const b = (ctx.body ?? {}) as {
      action?: string;
      planId?: string;
      planCode?: string;
      billingCycle?: BillingCycle;
      startDate?: string;
      expiryDate?: string;
      durationDays?: number;
      status?: SubscriptionStatus;
      paymentStatus?: SubscriptionPaymentStatus;
      amountMinor?: number;
      paymentRef?: string;
      notes?: string;
    };
    const subscription = await manageCustomerSubscription(ctx.db, ctx, ctx.params.tenantId, b);
    return {
      success: true,
      subscription,
      message:
        subscription.effectiveStatus === 'active'
          ? `Activated ${subscription.planName} plan for ${subscription.tenantName || subscription.tenantId}.`
          : `Saved ${subscription.planName} plan assignment (${subscription.effectiveStatus} / Payment: ${subscription.paymentStatus}) for ${subscription.tenantName || subscription.tenantId}.`,
    };
  });

  // Update individual customer module access overrides (strictly isolated to :tenantId)
  r.put('/api/admin/subscriptions/:tenantId/modules', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const b = (ctx.body ?? {}) as {
      moduleOverrides?: Partial<Record<FeatureKey, boolean | null>>;
      resetToPlanDefaults?: boolean;
      notes?: string;
    };
    const subscription = await updateCustomerModuleOverrides(ctx.db, ctx, ctx.params.tenantId, b);
    return {
      success: true,
      subscription,
      message: `Updated module permissions for ${subscription.tenantName || subscription.tenantId}.`,
    };
  });

  r.post('/api/admin/subscriptions/:tenantId/activate', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const b = ctx.body ?? {};
    const subscription = await manageCustomerSubscription(ctx.db, ctx, ctx.params.tenantId, {
      ...b,
      action: b.action || 'activate',
      paymentStatus: b.paymentStatus || 'paid',
    });
    return { success: true, subscription };
  });

  r.post('/api/admin/subscriptions/:tenantId/trial', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const b = ctx.body ?? {};
    const subscription = await manageCustomerSubscription(ctx.db, ctx, ctx.params.tenantId, {
      ...b,
      action: b.action || 'start_trial',
      status: 'trial',
      paymentStatus: b.paymentStatus || 'trial',
    });
    return { success: true, subscription };
  });

  r.post('/api/admin/subscriptions/:tenantId/renew', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const b = ctx.body ?? {};
    const subscription = await manageCustomerSubscription(ctx.db, ctx, ctx.params.tenantId, {
      ...b,
      action: 'renew',
      paymentStatus: b.paymentStatus || 'paid',
    });
    return { success: true, subscription };
  });

  r.post('/api/admin/subscriptions/:tenantId/suspend', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const b = ctx.body ?? {};
    const subscription = await manageCustomerSubscription(ctx.db, ctx, ctx.params.tenantId, {
      ...b,
      action: 'suspend',
      status: 'suspended',
    });
    return { success: true, subscription };
  });
}
