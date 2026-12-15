// server/src/routes/subscriptions.ts
import { requireUser } from '../auth.ts';
import { bad, forbidden, type Router } from '../http.ts';
import {
  DEFAULT_FEATURE_ADDON_PRICE_INR,
  PLAN_FEATURES,
  type BillingCycle,
  type FeatureKey,
  type PlanFeatureMap,
  type PlanLimitOverrides,
  type SubscriptionPaymentStatus,
  type SubscriptionStatus,
} from '../../../shared/plans.ts';
import {
  createPlan,
  decideCustomerAddonRequest,
  getDefaultFeaturePrices,
  getTenantSubscription,
  listAllCustomerSubscriptions,
  listGlobalSubscriptionHistory,
  listPlans,
  manageCustomerSubscription,
  rechargeFeatureAddonByAdmin,
  requestCustomerAddonFeature,
  requestCustomerPlanChange,
  updateCustomerModuleOverrides,
  updateDefaultFeaturePrices,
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
    const plans = await listPlans(ctx.masterDb, false);
    return {
      success: true,
      plans,
      featureCatalog: PLAN_FEATURES,
    };
  });

  // Current logged-in business subscription + effective permissions + renewal history + live usage counts
  r.get('/api/subscription/me', requireUser, async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const subscription = await getTenantSubscription(ctx.masterDb, tenantId, {
      skipCache: true,
      includeHistory: true,
    });

    const [prodRow, brRow, mgrRow, cntRow, cshRow, usrRow] = await Promise.all([
      ctx.db.one<{ cnt: number }>(
        'SELECT COUNT(*)::int AS cnt FROM items WHERE tenant_id = ? AND active = TRUE',
        [tenantId]
      ).catch(() => null),
      ctx.db.one<{ cnt: number }>(
        'SELECT COUNT(*)::int AS cnt FROM branches WHERE tenant_id = ? AND deleted_at IS NULL',
        [tenantId]
      ).catch(() => null),
      ctx.db.one<{ cnt: number }>(
        "SELECT COUNT(*)::int AS cnt FROM users WHERE tenant_id = ? AND lower(role) IN ('manager', 'store_manager') AND deleted_at IS NULL",
        [tenantId]
      ).catch(() => null),
      ctx.db.one<{ cnt: number }>(
        "SELECT COUNT(*)::int AS cnt FROM counters WHERE tenant_id = ? AND upper(code) <> 'ADMIN-POS' AND upper(code) NOT LIKE '%-MGR'",
        [tenantId]
      ).catch(() => null),
      ctx.db.one<{ cnt: number }>(
        "SELECT COUNT(*)::int AS cnt FROM users WHERE tenant_id = ? AND lower(role) = 'cashier' AND deleted_at IS NULL",
        [tenantId]
      ).catch(() => null),
      ctx.db.one<{ cnt: number }>(
        'SELECT COUNT(*)::int AS cnt FROM users WHERE tenant_id = ? AND deleted_at IS NULL',
        [tenantId]
      ).catch(() => null),
    ]);

    const defaultFeaturePrices = await getDefaultFeaturePrices(ctx.masterDb);

    return {
      success: true,
      subscription,
      featureCatalog: PLAN_FEATURES,
      defaultFeaturePrices,
      usage: {
        productsCount: Number(prodRow?.cnt ?? 0),
        branchesCount: Number(brRow?.cnt ?? 1),
        managersCount: Number(mgrRow?.cnt ?? 0),
        countersCount: Number(cntRow?.cnt ?? 0),
        cashiersCount: Number(cshRow?.cnt ?? 0),
        usersCount: Number(usrRow?.cnt ?? 0),
      },
    };
  });

  // Self-service renewal / upgrade request by Business Owner (preserves existing active plan & keeps out of New Customers)
  r.post('/api/subscription/me/renew', requireUser, async (ctx) => {
    assertCustomerOwner(ctx.user);
    const body = (ctx.body ?? {}) as {
      planId?: string;
      planCode?: string;
      proStoreOption?: number | null;
      billingCycle?: BillingCycle;
      paymentRef?: string;
      notes?: string;
    };

    const subscription = await requestCustomerPlanChange(ctx.masterDb, ctx, ctx.user!.tenantId, {
      planId: body.planId,
      planCode: body.planCode,
      proStoreOption: body.proStoreOption,
      billingCycle: body.billingCycle || 'monthly',
      paymentRef: body.paymentRef,
      notes: body.notes,
    });

    return {
      success: true,
      subscription,
      message: subscription.hasPendingUpgrade
        ? `Upgrade request submitted for ${subscription.requestedPlanName || subscription.planName}. Your existing ${subscription.planName} plan remains active while Developer verifies payment.`
        : `Plan request submitted for ${subscription.planName}. Access activates once payment is marked Paid by Developer.`,
    };
  });

  // Self-service add-on feature unlock request by Business Owner
  r.post('/api/subscription/me/addon', requireUser, async (ctx) => {
    assertCustomerOwner(ctx.user);
    const body = (ctx.body ?? {}) as {
      featureKey?: string;
      billingCycle?: BillingCycle;
      amountMinor?: number;
      paymentRef?: string;
      notes?: string;
    };

    const subscription = await requestCustomerAddonFeature(ctx.masterDb, ctx, ctx.user!.tenantId, {
      featureKey: String(body.featureKey || ''),
      billingCycle: body.billingCycle || 'monthly',
      amountMinor: body.amountMinor,
      paymentRef: body.paymentRef,
      notes: body.notes,
    });

    return {
      success: true,
      subscription,
      message: 'Add-on unlock request submitted! Developer will verify and activate the module shortly.',
    };
  });

  // Platform default feature pricing (read by both Developer and Customer views)
  r.get('/api/subscription/feature-prices', requireUser, async (ctx) => {
    const defaultFeaturePrices = await getDefaultFeaturePrices(ctx.masterDb);
    return {
      success: true,
      defaultFeaturePrices,
      systemDefaults: DEFAULT_FEATURE_ADDON_PRICE_INR,
      featureCatalog: PLAN_FEATURES,
    };
  });

  // ---------------------------------------------------------------------------
  // 2. Developer Plan Management Routes (STRICTLY Developer-only)
  // ---------------------------------------------------------------------------

  r.get('/api/admin/feature-prices', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const defaultFeaturePrices = await getDefaultFeaturePrices(ctx.masterDb);
    return {
      success: true,
      defaultFeaturePrices,
      systemDefaults: DEFAULT_FEATURE_ADDON_PRICE_INR,
      featureCatalog: PLAN_FEATURES,
    };
  });

  r.put('/api/admin/feature-prices', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const body = (ctx.body ?? {}) as {
      prices?: Partial<Record<FeatureKey, number>>;
      resetToSystemDefaults?: boolean;
    };
    const defaultFeaturePrices = await updateDefaultFeaturePrices(ctx.masterDb, ctx, body);
    return {
      success: true,
      defaultFeaturePrices,
      systemDefaults: DEFAULT_FEATURE_ADDON_PRICE_INR,
      message: body.resetToSystemDefaults
        ? 'Default feature prices reset to system defaults.'
        : 'Global default feature prices saved successfully.',
    };
  });

  r.get('/api/admin/plans', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const plans = await listPlans(ctx.masterDb, true);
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
    const plan = await createPlan(ctx.masterDb, ctx, body);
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
    const plan = await updatePlan(ctx.masterDb, ctx, ctx.params.id, body);
    return { success: true, plan };
  });

  r.patch('/api/admin/plans/:id/status', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const active = ctx.body?.active;
    if (typeof active !== 'boolean') throw bad('Boolean "active" field is required', 'VALIDATION');
    const plan = await updatePlan(ctx.masterDb, ctx, ctx.params.id, { active });
    return { success: true, plan };
  });

  // ---------------------------------------------------------------------------
  // 3. Developer Customer & Subscription Management Routes (STRICTLY Developer-only)
  // ---------------------------------------------------------------------------

  // View all registered customers and businesses with search & filter
  r.get('/api/admin/subscriptions', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const [subscriptions, plans, defaultFeaturePrices] = await Promise.all([
      listAllCustomerSubscriptions(ctx.masterDb, {
        q: ctx.query?.q,
        status: ctx.query?.status,
        planCode: ctx.query?.planCode,
        paymentStatus: ctx.query?.paymentStatus,
      }),
      listPlans(ctx.masterDb, true),
      getDefaultFeaturePrices(ctx.masterDb),
    ]);
    return {
      success: true,
      subscriptions,
      plans,
      defaultFeaturePrices,
      featureCatalog: PLAN_FEATURES,
    };
  });

  // Global activity / history log for Developer Dashboard & Customer Subscription History
  r.get('/api/admin/subscription-history', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const history = await listGlobalSubscriptionHistory(ctx.masterDb, {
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
    const subscription = await getTenantSubscription(ctx.masterDb, ctx.params.tenantId, {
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
      proStoreOption?: number | null;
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
    const subscription = await manageCustomerSubscription(ctx.masterDb, ctx, ctx.params.tenantId, b);
    return {
      success: true,
      subscription,
      message:
        subscription.effectiveStatus === 'active'
          ? `Activated ${subscription.planName} plan for ${subscription.tenantName || subscription.tenantId}.`
          : `Saved ${subscription.planName} plan assignment (${subscription.effectiveStatus} / Payment: ${subscription.paymentStatus}) for ${subscription.tenantName || subscription.tenantId}.`,
    };
  });

  // Approve/enable or reject a pending customer add-on feature request
  r.post('/api/admin/subscriptions/:tenantId/addon-requests/:requestId', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const b = (ctx.body ?? {}) as { decision?: 'approve' | 'reject'; reason?: string };
    const decision = b.decision === 'reject' ? 'reject' : b.decision === 'approve' ? 'approve' : null;
    if (!decision) {
      throw bad('Decision must be "approve" or "reject".', 'VALIDATION');
    }
    const { subscription, request } = await decideCustomerAddonRequest(
      ctx.masterDb,
      ctx,
      ctx.params.tenantId,
      ctx.params.requestId,
      decision,
      b.reason
    );
    return {
      success: true,
      subscription,
      request,
      message:
        decision === 'approve'
          ? `Approved & enabled "${request.featureLabel}" for ${subscription.tenantName || subscription.tenantId}.`
          : `Rejected add-on request for "${request.featureLabel}".`,
    };
  });

  // Recharge, activate, extend, or expire a customer's module add-on (Developer-only)
  r.post('/api/admin/subscriptions/:tenantId/addons/recharge', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const b = (ctx.body ?? {}) as {
      requestId?: string;
      featureKey?: FeatureKey;
      billingCycle?: BillingCycle;
      startDate?: string;
      expiryDate?: string;
      paymentStatus?: 'paid' | 'pending' | 'failed' | 'trial' | 'waived' | 'expired';
      amountMinor?: number;
      paymentRef?: string;
      notes?: string;
    };
    if (!b.featureKey) {
      throw bad('featureKey is required.', 'VALIDATION');
    }
    const { subscription, addon } = await rechargeFeatureAddonByAdmin(
      ctx.masterDb,
      ctx,
      ctx.params.tenantId,
      {
        requestId: b.requestId,
        featureKey: b.featureKey,
        billingCycle: b.billingCycle,
        startDate: b.startDate,
        expiryDate: b.expiryDate,
        paymentStatus: b.paymentStatus,
        amountMinor: b.amountMinor,
        paymentRef: b.paymentRef,
        notes: b.notes,
      }
    );
    return {
      success: true,
      subscription,
      addon,
      message: `Saved add-on "${addon.featureLabel}" (${addon.paymentStatus || addon.status}) for ${subscription.tenantName || subscription.tenantId}.`,
    };
  });

  // Update individual customer module access overrides (strictly isolated to :tenantId)
  r.put('/api/admin/subscriptions/:tenantId/modules', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const b = (ctx.body ?? {}) as {
      moduleOverrides?: Partial<Record<FeatureKey, boolean | null>>;
      limitOverrides?: PlanLimitOverrides | null;
      resetToPlanDefaults?: boolean;
      notes?: string;
    };
    const subscription = await updateCustomerModuleOverrides(ctx.masterDb, ctx, ctx.params.tenantId, b);
    return {
      success: true,
      subscription,
      message: `Updated access permissions for ${subscription.tenantName || subscription.tenantId}.`,
    };
  });

  r.post('/api/admin/subscriptions/:tenantId/activate', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const b = ctx.body ?? {};
    const subscription = await manageCustomerSubscription(ctx.masterDb, ctx, ctx.params.tenantId, {
      ...b,
      action: b.action || 'activate',
      paymentStatus: b.paymentStatus || 'paid',
    });
    return { success: true, subscription };
  });

  r.post('/api/admin/subscriptions/:tenantId/trial', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const b = ctx.body ?? {};
    const subscription = await manageCustomerSubscription(ctx.masterDb, ctx, ctx.params.tenantId, {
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
    const subscription = await manageCustomerSubscription(ctx.masterDb, ctx, ctx.params.tenantId, {
      ...b,
      action: 'renew',
      paymentStatus: b.paymentStatus || 'paid',
    });
    return { success: true, subscription };
  });

  r.post('/api/admin/subscriptions/:tenantId/suspend', requireUser, async (ctx) => {
    assertDeveloper(ctx.user);
    const b = ctx.body ?? {};
    const subscription = await manageCustomerSubscription(ctx.masterDb, ctx, ctx.params.tenantId, {
      ...b,
      action: 'suspend',
      status: 'suspended',
    });
    return { success: true, subscription };
  });
}
