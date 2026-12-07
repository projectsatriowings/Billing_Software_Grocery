import { can, type Perm } from '../../shared/types.ts';
import { forbidden, unauthorized, type AuthUser, type Ctx, type Handler } from './http.ts';
import { passwordStamp, verifyToken } from './security.ts';
import { getTenantModuleAccess } from './routes/moduleManagement.ts';
import { isModuleEnabledForRole } from '../../shared/modules.ts';
import { checkSubscriptionFeature, getSubscriptionLimits, type FeatureKey } from '../../shared/plans.ts';
import { getTenantSubscription } from './services/subscriptionService.ts';
import { DEVELOPER_PLATFORM_TENANT_ID, getTenantDb, getTenantDbMetadata } from './db/tenantManager.ts';

export const PERM_TO_MODULE: Partial<Record<Perm, string | string[]>> = {
  sell: 'pos',
  returns: 'pos',
  'items.view': ['items', 'pos', 'wholesale', 'inventory'],
  'items.write': 'items',
  'stock.view': ['inventory', 'pos', 'wholesale'],
  'stock.adjust': 'inventory.levels',
  'stock.transfer': 'inventory.transfers',
  purchases: 'accounts',
  'purchases.void': 'accounts',
  'purchases.pay': 'accounts.payments',
  expenses: 'accounts.expenses',
  'expenses.write': 'accounts.expenses',
  'expenses.void': 'accounts.expenses',
  'gst.view': 'gst',
  'gst.manage': 'gst',
  'promotions.view': ['promotions', 'pos', 'wholesale'],
  'promotions.write': 'promotions',
  'promotions.reports': 'promotions',
  'promotions.apply': ['promotions', 'pos', 'wholesale'],
  users: 'user-management',
  settings: 'settings',
  'config.edit': 'settings',
  reports: 'sales-analysis',
};

export const PERM_TO_FEATURE: Partial<Record<Perm, FeatureKey | FeatureKey[]>> = {
  sell: 'pos',
  returns: 'pos',
  'bills.view': ['pos', 'accounts'],
  'items.view': ['pos', 'items', 'wholesale', 'inventory'],
  'items.write': 'items',
  'parties.view': ['pos', 'customers', 'suppliers', 'purchases', 'accounts', 'wholesale'],
  'parties.write': ['pos', 'customers', 'suppliers', 'purchases', 'accounts', 'wholesale'],
  'stock.view': ['inventory', 'pos', 'wholesale'],
  'stock.adjust': 'inventory',
  'stock.transfer': 'stock_transfer',
  purchases: 'purchases',
  'purchases.void': 'purchases',
  'purchases.pay': ['purchases', 'accounts'],
  collect: ['pos', 'accounts'],
  'payments.reverse': 'accounts',
  'payments.backdate': 'accounts',
  shift: ['pos', 'accounts'],
  expenses: 'expenses',
  'expenses.write': 'expenses',
  'expenses.void': 'expenses',
  'gst.view': 'gst',
  'gst.manage': 'gst',
  'promotions.view': ['promotions', 'pos'],
  'promotions.write': 'promotions',
  'promotions.reports': 'promotions',
  'promotions.apply': ['promotions', 'pos'],
  users: 'user_management',
  branches: 'user_management',
  reports: ['advanced_reports', 'advanced_analytics'],
  export: ['accounts', 'advanced_reports'],
};

/**
 * Centralized subscription validator: enforces authenticated user, tenant ownership,
 * subscription status, automatic expiry check, and required feature permission.
 */
export async function assertAnyFeatureAccess(ctx: Ctx, featureKeys: FeatureKey | FeatureKey[]) {
  if (!ctx.user) throw unauthorized();
  const sub = await getTenantSubscription(ctx.masterDb, ctx.user.tenantId);
  if (ctx.user.role === 'developer') return sub;
  if (sub.tenantId !== ctx.user.tenantId) {
    throw forbidden('Subscription ownership mismatch.', 'FORBIDDEN');
  }
  const keys = Array.isArray(featureKeys) ? featureKeys : [featureKeys];
  let lastFail = null as ReturnType<typeof checkSubscriptionFeature> | null;
  for (const key of keys) {
    const decision = checkSubscriptionFeature(sub, key);
    if (decision.allowed) return sub;
    lastFail = decision;
  }
  const fail = lastFail!;
  const errCode =
    fail.reason === 'PAYMENT_PENDING'
      ? 'PAYMENT_PENDING'
      : fail.reason === 'EXPIRED'
      ? 'SUBSCRIPTION_EXPIRED'
      : fail.reason === 'SUSPENDED'
      ? 'SUBSCRIPTION_SUSPENDED'
      : 'PLAN_FEATURE_RESTRICTED';
  throw forbidden(fail.message, errCode, {
    feature: fail.featureKey,
    featureLabel: fail.featureLabel,
    recommendedPlan: fail.recommendedPlan,
    currentPlan: sub.planCode,
    currentPlanName: sub.planName,
    status: sub.effectiveStatus,
  });
}

export const assertFeatureAccess = (ctx: Ctx, featureKey: FeatureKey | FeatureKey[]) =>
  assertAnyFeatureAccess(ctx, featureKey);

/** Centralized route middleware enforcing subscription status, expiry & plan feature permission. */
export const requireFeature = (featureKeys: FeatureKey | FeatureKey[]): Handler => async (ctx) => {
  await assertAnyFeatureAccess(ctx, featureKeys);
};

/**
 * Fetches current tenant subscription limits (Standard / Pro 3-store / Pro 5-store / Premium).
 */
export async function getTenantPlanLimits(ctx: Ctx) {
  if (!ctx.user) throw unauthorized();
  const sub = await getTenantSubscription(ctx.masterDb, ctx.user.tenantId);
  return {
    subscription: sub,
    limits: getSubscriptionLimits(sub),
    isDeveloper: ctx.user.role === 'developer',
  };
}

/**
 * Reads the "Authorization: Bearer <token>" header. Returns null (never throws) when there is no valid session,
 * so public routes keep working even if the browser still holds an old token.
 * The user is re-read from the database on every request, so switching a user off or changing a role
 * or password takes effect immediately.
 */
export function makeAuthenticator(secret: string) {
  return async (ctx: Ctx): Promise<AuthUser | null> => {
    let tokenStr: string | null = null;
    const h = ctx.req.headers.authorization;
    if (h && h.startsWith('Bearer ')) {
      tokenStr = h.slice(7).trim();
    } else if (ctx.query && typeof ctx.query.token === 'string' && ctx.query.token.trim()) {
      tokenStr = ctx.query.token.trim();
    }
    if (!tokenStr) return null;
    const p = verifyToken(tokenStr, secret);
    if (!p) return null;

    // Resolve tenant-specific isolated database pool (or Master DB for developer / pending-provisioning owner)
    let targetDb = ctx.masterDb;
    if (p.tid && p.tid !== DEVELOPER_PLATFORM_TENANT_ID) {
      const meta = await getTenantDbMetadata(p.tid, ctx.masterDb).catch(() => null);
      if (meta && meta.encryptedDatabaseUrl) {
        targetDb = await getTenantDb(p.tid, ctx.masterDb);
      } else {
        targetDb = await getTenantDb(p.tid, ctx.masterDb).catch(() => ctx.masterDb);
      }
    }

    let u = await targetDb.one<any>(
      'SELECT * FROM users WHERE id = ? AND tenant_id = ?',
      [p.sub, p.tid],
    );
    // Fallback to Master DB only if tenant DB isn't provisioned yet (e.g., pending payment owner completing checkout)
    if (!u && targetDb !== ctx.masterDb) {
      u = await ctx.masterDb.one<any>(
        'SELECT * FROM users WHERE id = ? AND tenant_id = ?',
        [p.sub, p.tid],
      );
    }
    if (!u || !u.active || passwordStamp(u.passwordHash) !== p.ph) return null;

    // Bind ctx.db dynamically to the authenticated tenant's isolated database pool
    ctx.db = targetDb;
    const parseAllowed = (v: any): string[] | null => {
      if (Array.isArray(v)) return v;
      if (typeof v === 'string') {
        try { const parsed = JSON.parse(v); return Array.isArray(parsed) ? parsed : [v]; } catch { return [v]; }
      }
      return null;
    };
    const assignedLocation = u.assignedLocation || u.assigned_location || 'MAIN';
    const assignedCounter = u.assignedCounter || u.assigned_counter || 'COUNTER-1';
    const allowedLocations = parseAllowed(u.allowedLocations || u.allowed_locations) || [assignedLocation];
    return {
      id: u.id,
      tenantId: u.tenantId,
      name: u.name,
      role: u.role,
      email: u.email,
      assignedLocation,
      assignedCounter,
      allowedLocations,
      branchId: u.branchId || u.branch_id || null,
      username: u.username || null,
      counterId: u.counterId || u.counter_id || null,
    };
  };
}

/** Route guard: any signed-in user. */
export const requireUser: Handler = (ctx) => {
  if (!ctx.user) throw unauthorized();
};

/** Route guard: signed in AND allowed to do `perm` (the same table the client uses to hide buttons). */
export const requirePerm = (perm: Perm): Handler => async (ctx) => {
  if (!ctx.user) throw unauthorized();
  if (!can(ctx.user.role, perm)) {
    throw forbidden('You do not have permission to do this. Ask the shop owner.', 'FORBIDDEN', { needs: perm });
  }

  // Enforce business subscription status, expiry, and feature permission on the server
  const requiredFeature = PERM_TO_FEATURE[perm];
  if (requiredFeature) {
    await assertFeatureAccess(ctx, requiredFeature);
  }

  // Check dynamic role module access enforcement
  const target = PERM_TO_MODULE[perm];
  if (target && ctx.user.role !== 'owner' && String(ctx.user.role).toUpperCase() !== 'SUPER_ADMIN') {
    const userRole = ctx.user.role;
    const access = await getTenantModuleAccess(ctx.db, ctx.user.tenantId);
    const targetModules = Array.isArray(target) ? target : [target];
    const isAllowed = targetModules.some((mod) => isModuleEnabledForRole(access, userRole, mod));
    if (!isAllowed) {
      throw forbidden('This module has been disabled by your administrator.', 'MODULE_DISABLED', {
        needs: perm,
        module: targetModules[0],
      });
    }
  }
};
