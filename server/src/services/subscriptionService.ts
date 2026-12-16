// server/src/services/subscriptionService.ts
import type { DB, Queryable } from '../db/index.ts';
import type { Ctx } from '../http.ts';
import { bad, notFound } from '../http.ts';
import { hashPassword, newId } from '../security.ts';
import { audit } from '../audit.ts';
import { env } from '../env.ts';
import {
  ensureScheduledSubscriptionsTable,
  mapScheduledRow,
  activateDueScheduledSubscriptions,
} from './scheduledSubscriptionService.ts';
import {
  DEFAULT_FEATURE_ADDON_PRICE_INR,
  PLAN_FEATURES,
  computeAddonExpiryIso,
  getPlanLimits,
  mergePlanLimits,
  normalizeLimitOverrides,
  normalizePlanFeatures,
  normalizeProStoreOption,
  type AddonFeatureRequest,
  type BillingCycle,
  type FeatureKey,
  type PlanFeatureMap,
  type PlanLimitOverrides,
  type ProStoreOption,
  type SubscriptionHistoryEntry,
  type SubscriptionPaymentStatus,
  type SubscriptionPlan,
  type SubscriptionStatus,
  type TenantSubscriptionInfo,
} from '../../../shared/plans.ts';

// Strictly isolated per-tenant subscription cache (60s TTL, invalidated immediately on any mutation)
const tenantSubCache = new Map<string, { info: TenantSubscriptionInfo; ts: number }>();
const SUB_CACHE_TTL_MS = 60_000;
let defaultFeaturePricesCache: { prices: Record<FeatureKey, number>; ts: number } | null = null;

export function invalidateSubscriptionCache(tenantId?: string) {
  if (tenantId) {
    tenantSubCache.delete(tenantId);
  } else {
    tenantSubCache.clear();
  }
}

async function ensurePlatformFeaturePricesTable(q: Queryable): Promise<void> {
  await q.exec(
    `CREATE TABLE IF NOT EXISTS platform_feature_prices (
      feature_key TEXT PRIMARY KEY,
      monthly_price_inr INTEGER NOT NULL CHECK (monthly_price_inr >= 0),
      updated_by TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`
  ).catch(() => {});
}

async function ensureAddonRequestsColumn(q: Queryable): Promise<void> {
  await q.exec(
    `ALTER TABLE customer_subscriptions ADD COLUMN IF NOT EXISTS addon_requests JSONB NOT NULL DEFAULT '[]'::jsonb`
  ).catch(() => {});
}

function normalizeAddonRequests(raw: unknown): AddonFeatureRequest[] {
  let arr: unknown[] = [];
  if (Array.isArray(raw)) {
    arr = raw;
  } else if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) arr = parsed;
    } catch {}
  }
  const out: AddonFeatureRequest[] = [];
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const key = String(r.featureKey ?? r.feature_key ?? '') as FeatureKey;
    if (!key || !PLAN_FEATURES.some((f) => f.key === key)) continue;
    const status = r.status === 'approved' || r.status === 'rejected' ? r.status : 'pending';
    const rawCycle = String(r.billingCycle ?? r.billing_cycle ?? 'monthly');
    const billingCycle: BillingCycle =
      rawCycle === 'yearly' ? 'yearly' : rawCycle === 'custom' ? 'custom' : 'monthly';
    const rawPayStatus = String(r.paymentStatus ?? r.payment_status ?? '');
    const paymentStatus = (
      ['paid', 'pending', 'failed', 'trial', 'waived', 'expired'].includes(rawPayStatus)
        ? rawPayStatus
        : status === 'approved'
        ? 'paid'
        : 'pending'
    ) as AddonFeatureRequest['paymentStatus'];
    const startRaw = r.startDate ?? r.start_date;
    const expiryRaw = r.expiryDate ?? r.expiry_date;
    out.push({
      id: String(r.id || newId('addon')),
      featureKey: key,
      featureLabel: String(
        r.featureLabel ?? r.feature_label ?? (PLAN_FEATURES.find((f) => f.key === key)?.label || key)
      ),
      billingCycle,
      amountMinor: Math.max(0, Math.round(Number(r.amountMinor ?? r.amount_minor ?? 0))),
      paymentStatus,
      paymentRef: r.paymentRef ?? r.payment_ref ? String(r.paymentRef ?? r.payment_ref) : null,
      notes: r.notes ? String(r.notes) : null,
      requestedAt: r.requestedAt ?? r.requested_at ? new Date(String(r.requestedAt ?? r.requested_at)).toISOString() : new Date().toISOString(),
      requestedByName: r.requestedByName ?? r.requested_by_name ? String(r.requestedByName ?? r.requested_by_name) : null,
      status,
      decidedAt: r.decidedAt ?? r.decided_at ? new Date(String(r.decidedAt ?? r.decided_at)).toISOString() : null,
      decidedByName: r.decidedByName ?? r.decided_by_name ? String(r.decidedByName ?? r.decided_by_name) : null,
      rejectionReason: r.rejectionReason ?? r.rejection_reason ? String(r.rejectionReason ?? r.rejection_reason) : null,
      startDate: startRaw ? new Date(String(startRaw)).toISOString() : null,
      expiryDate: expiryRaw ? new Date(String(expiryRaw)).toISOString() : null,
    });
  }
  return out;
}

export async function getDefaultFeaturePrices(db: DB): Promise<Record<FeatureKey, number>> {
  if (defaultFeaturePricesCache && Date.now() - defaultFeaturePricesCache.ts < SUB_CACHE_TTL_MS) {
    return { ...defaultFeaturePricesCache.prices };
  }
  await ensurePlatformFeaturePricesTable(db);
  const rows = await db.query<{ featureKey?: string; feature_key?: string; monthlyPriceInr?: number; monthly_price_inr?: number }>(
    'SELECT feature_key, monthly_price_inr FROM platform_feature_prices'
  ).catch(() => []);

  const merged: Record<FeatureKey, number> = { ...DEFAULT_FEATURE_ADDON_PRICE_INR };
  for (const r of rows) {
    const key = String(r.featureKey ?? r.feature_key ?? '') as FeatureKey;
    const val = Number(r.monthlyPriceInr ?? r.monthly_price_inr);
    if (key in merged && Number.isFinite(val) && val >= 0) {
      merged[key] = Math.floor(val);
    }
  }
  defaultFeaturePricesCache = { prices: merged, ts: Date.now() };
  return { ...merged };
}

export async function updateDefaultFeaturePrices(
  db: DB,
  ctx: Ctx,
  payload: { prices?: Partial<Record<FeatureKey, number>>; resetToSystemDefaults?: boolean }
): Promise<Record<FeatureKey, number>> {
  await ensurePlatformFeaturePricesTable(db);
  const actorId = ctx.user?.id || null;

  await db.tx(async (q) => {
    if (payload.resetToSystemDefaults) {
      await q.exec('DELETE FROM platform_feature_prices');
    } else if (payload.prices && typeof payload.prices === 'object') {
      for (const f of PLAN_FEATURES) {
        const raw = (payload.prices as Record<string, unknown>)[f.key];
        if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) continue;
        const cleanVal = Math.floor(raw);
        if (cleanVal === DEFAULT_FEATURE_ADDON_PRICE_INR[f.key]) {
          await q.exec('DELETE FROM platform_feature_prices WHERE feature_key = ?', [f.key]);
        } else {
          await q.exec(
            `INSERT INTO platform_feature_prices (feature_key, monthly_price_inr, updated_by, updated_at)
             VALUES (?, ?, ?, now())
             ON CONFLICT (feature_key) DO UPDATE
               SET monthly_price_inr = EXCLUDED.monthly_price_inr,
                   updated_by = EXCLUDED.updated_by,
                   updated_at = now()`,
            [f.key, cleanVal, actorId]
          );
        }
      }
    }

    await audit(q, ctx, {
      action: payload.resetToSystemDefaults ? 'subscription.default_feature_prices_reset' : 'subscription.default_feature_prices_updated',
      entity: 'platform_feature_prices',
      entityId: 'global',
      tenantId: DEVELOPER_PLATFORM_TENANT_ID,
      detail: payload.resetToSystemDefaults ? { resetToSystemDefaults: true } : { prices: payload.prices || {} },
    });
  });

  defaultFeaturePricesCache = null;
  invalidateSubscriptionCache();
  return getDefaultFeaturePrices(db);
}

function mapPlanRow(row: any): SubscriptionPlan {
  const code = String(row.code || 'STANDARD').toUpperCase();
  return {
    id: row.id,
    code,
    name: row.name,
    description: row.description || '',
    monthlyPriceMinor: Number(row.monthlyPriceMinor ?? row.monthly_price_minor ?? 0),
    yearlyPriceMinor: Number(row.yearlyPriceMinor ?? row.yearly_price_minor ?? 0),
    durationDays: Number(row.durationDays ?? row.duration_days ?? 30),
    features: normalizePlanFeatures(row.features, code),
    active: row.active !== false,
    sortOrder: Number(row.sortOrder ?? row.sort_order ?? 0),
    createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : undefined,
    updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : undefined,
  };
}

function mapHistoryRow(row: any): SubscriptionHistoryEntry {
  return {
    id: row.id,
    subscriptionId: row.subscriptionId ?? row.subscription_id,
    tenantId: row.tenantId ?? row.tenant_id,
    customerUserId: row.customerUserId ?? row.customer_user_id ?? null,
    action: row.action,
    previousPlanId: row.previousPlanId ?? row.previous_plan_id ?? null,
    previousPlanName: row.previousPlanName ?? row.previous_plan_name ?? null,
    previousPlanCode: row.previousPlanCode ?? row.previous_plan_code ?? null,
    newPlanId: row.newPlanId ?? row.new_plan_id ?? null,
    newPlanName: row.newPlanName ?? row.new_plan_name ?? null,
    newPlanCode: row.newPlanCode ?? row.new_plan_code ?? null,
    previousStatus: row.previousStatus ?? row.previous_status ?? null,
    newStatus: row.newStatus ?? row.new_status ?? null,
    billingCycle: row.billingCycle ?? row.billing_cycle ?? null,
    amountMinor: Number(row.amountMinor ?? row.amount_minor ?? 0),
    paymentStatus: row.paymentStatus ?? row.payment_status ?? 'paid',
    paymentRef: row.paymentRef ?? row.payment_ref ?? null,
    startDate: row.startDate ? new Date(row.startDate).toISOString() : null,
    expiryDate: row.expiryDate ? new Date(row.expiryDate).toISOString() : null,
    performedBy: row.performedBy ?? row.performed_by ?? null,
    performedByName: row.performedByName ?? row.performed_by_name ?? null,
    notes: row.notes ?? null,
    createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : new Date().toISOString(),
  };
}

function buildLockedFeatureMap(): PlanFeatureMap {
  const out = {} as PlanFeatureMap;
  for (const f of PLAN_FEATURES) out[f.key] = false;
  return out;
}

export const DEVELOPER_PLATFORM_TENANT_ID = 't_developer_platform';

/**
 * Ensures the platform tenant and authenticated Developer account exist in PostgreSQL
 * so the Developer signs in through the standard A2Z Billing login page.
 */
export async function ensureDeveloperPlatformAccount(db: DB): Promise<void> {
  const devEmail = String(env.developerEmail || 'developer@billing.local').trim().toLowerCase();
  const devPassword = String(env.developerPassword || 'Password123!');

  await db.exec(
    `INSERT INTO tenants (id, name, business_type, owner_email)
     VALUES (?, 'Atriowings Developer Platform', 'retail', ?)
     ON CONFLICT (id) DO NOTHING`,
    [DEVELOPER_PLATFORM_TENANT_ID, devEmail]
  ).catch(() => {});

  const existingDev = await db.one<{ id: string }>(
    "SELECT id FROM users WHERE role = 'developer' OR lower(email) = ? LIMIT 1",
    [devEmail]
  );

  if (!existingDev) {
    const pwHash = hashPassword(devPassword);
    await db.exec(
      `INSERT INTO users (id, tenant_id, name, email, username, password_hash, role, active, status)
       VALUES ('u_platform_developer', ?, 'Developer Admin', ?, 'developer', ?, 'developer', TRUE, 'ACTIVE')
       ON CONFLICT (id) DO NOTHING`,
      [DEVELOPER_PLATFORM_TENANT_ID, devEmail, pwHash]
    );
  }
}

function buildPlatformDeveloperSubscription(): TenantSubscriptionInfo {
  const allFeatures = PLAN_FEATURES.reduce((acc, f) => {
    acc[f.key] = true;
    return acc;
  }, {} as PlanFeatureMap);
  const now = new Date();
  const future = new Date(now.getTime() + 3650 * 86400_000);
  return {
    id: 'sub_developer_platform',
    tenantId: DEVELOPER_PLATFORM_TENANT_ID,
    tenantName: 'Atriowings Developer Platform',
    planId: 'plan_platform',
    planCode: 'DEVELOPER',
    planName: 'Developer Platform',
    planDescription: 'Platform Developer & Subscription Administration Workspace',
    planActive: true,
    monthlyPriceMinor: 0,
    yearlyPriceMinor: 0,
    durationDays: 3650,
    billingCycle: 'yearly',
    startDate: now.toISOString(),
    expiryDate: future.toISOString(),
    status: 'active',
    effectiveStatus: 'active',
    isExpired: false,
    isSuspended: false,
    isActive: true,
    daysRemaining: 3650,
    paymentStatus: 'paid',
    planFeatures: allFeatures,
    effectiveFeatures: allFeatures,
  };
}

function normalizeModuleOverrides(raw: unknown): Partial<PlanFeatureMap> {
  const out: Partial<PlanFeatureMap> = {};
  let obj: Record<string, unknown> | null = null;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    obj = raw as Record<string, unknown>;
  } else if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') obj = parsed;
    } catch {}
  }
  if (obj) {
    for (const f of PLAN_FEATURES) {
      if (typeof obj[f.key] === 'boolean') {
        out[f.key] = obj[f.key] as boolean;
      }
    }
  }
  return out;
}

function computeSubscriptionInfo(row: any): TenantSubscriptionInfo {
  const planCode = String(row.planCode ?? row.plan_code ?? 'STANDARD').toUpperCase();
  const proStoreOption: ProStoreOption | null =
    planCode === 'PRO'
      ? normalizeProStoreOption(
          row.proStoreOption ??
            row.pro_store_option ??
            row.tenantProStoreOption ??
            row.tenant_pro_store_option
        )
      : null;
  const baseLimits = getPlanLimits(planCode, proStoreOption);
  const planFeatures = normalizePlanFeatures(row.planFeatures ?? row.plan_features, planCode);
  const moduleOverrides = normalizeModuleOverrides(row.moduleOverrides ?? row.module_overrides);
  const limitOverrides = normalizeLimitOverrides(row.limitOverrides ?? row.limit_overrides);
  const jsonAddonRequests = normalizeAddonRequests(row.addonRequests ?? row.addon_requests);
  const tableAddonRequests = normalizeAddonRequests(row._tableAddonRequests);
  const scheduledUpgrades = Array.isArray(row._scheduledUpgrades) ? row._scheduledUpgrades : [];
  const addonById = new Map<string, AddonFeatureRequest>();
  for (const r of jsonAddonRequests) addonById.set(r.id, r);
  for (const r of tableAddonRequests) addonById.set(r.id, r);
  const addonRequests = Array.from(addonById.values()).sort(
    (a, b) => new Date(b.requestedAt).getTime() - new Date(a.requestedAt).getTime()
  );
  const pendingAddonRequests = addonRequests.filter((r) => r.status === 'pending');
  const limits = mergePlanLimits(baseLimits, limitOverrides);
  const planActive = row.planActive !== false && row.plan_active !== false;
  const rawStatus = String(row.status || 'new') as SubscriptionStatus;
  const paymentStatus = String(row.paymentStatus ?? row.payment_status ?? 'pending') as SubscriptionPaymentStatus;
  const startDate = row.startDate ? new Date(row.startDate) : new Date();
  const expiryDate = row.expiryDate ? new Date(row.expiryDate) : new Date(Date.now() + 30 * 86400_000);
  const nowMs = Date.now();
  const isTimeExpired = expiryDate.getTime() <= nowMs;
  const isNew =
    rawStatus === 'new' ||
    rawStatus === 'pending_payment' ||
    rawStatus === 'payment_verified' ||
    rawStatus === 'provisioning' ||
    rawStatus === 'provisioning_failed';
  const isExpired = rawStatus === 'expired' || ((rawStatus === 'active' || rawStatus === 'trial') && isTimeExpired);
  const isSuspended = rawStatus === 'suspended' || rawStatus === 'cancelled';

  let effectiveStatus: SubscriptionStatus = rawStatus;
  if (isNew) {
    effectiveStatus = rawStatus;
  } else if (isSuspended) {
    effectiveStatus = rawStatus;
  } else if (isExpired) {
    effectiveStatus = 'expired';
  }

  // Paid subscription requires payment_status === 'paid'; trial works during active trial window
  const isTrialActive = effectiveStatus === 'trial' && !isExpired;
  const isPaidActive = effectiveStatus === 'active' && !isExpired && paymentStatus === 'paid';
  const isActive = !isNew && !isExpired && !isSuspended && planActive && (isTrialActive || isPaidActive);
  const daysRemaining = isNew || isExpired ? 0 : Math.max(0, Math.ceil((expiryDate.getTime() - nowMs) / 86400_000));

  // Group approved add-on requests by featureKey to govern time-limited add-on access
  const approvedByFeature = new Map<FeatureKey, AddonFeatureRequest[]>();
  for (const req of addonRequests) {
    if (req.status !== 'approved') continue;
    if (req.paymentStatus === 'expired' || req.paymentStatus === 'failed') continue;
    const list = approvedByFeature.get(req.featureKey) || [];
    list.push(req);
    approvedByFeature.set(req.featureKey, list);
  }

  let effectiveFeatures: PlanFeatureMap;
  if (!isActive) {
    effectiveFeatures = buildLockedFeatureMap();
  } else {
    const merged: PlanFeatureMap = { ...planFeatures };
    for (const f of PLAN_FEATURES) {
      if (moduleOverrides[f.key] === false) {
        merged[f.key] = false;
        continue;
      }
      const approvedRows = approvedByFeature.get(f.key);
      if (approvedRows && approvedRows.length > 0 && !planFeatures[f.key]) {
        // Grant access ONLY if at least one approved row has no expiry or expiry_date > now
        const hasValidRow = approvedRows.some(
          (r) => !r.expiryDate || new Date(r.expiryDate).getTime() > nowMs
        );
        merged[f.key] = hasValidRow;
        continue;
      }
      if (moduleOverrides[f.key] !== undefined) {
        const overrideVal = Boolean(moduleOverrides[f.key]);
        if (overrideVal && !planFeatures[f.key]) {
          const validity = limitOverrides.addonValidity?.[f.key];
          if (validity?.expiryDate && new Date(validity.expiryDate).getTime() <= nowMs) {
            merged[f.key] = false;
            continue;
          }
        }
        merged[f.key] = overrideVal;
      }
    }
    effectiveFeatures = merged;
  }

  const requestedPlanId = row.requestedPlanId ?? row.requested_plan_id ?? null;
  const requestedPlanCode = row.requestedPlanCode ?? row.requested_plan_code ?? null;
  const requestedPlanName = row.requestedPlanName ?? row.requested_plan_name ?? null;
  const requestedProStoreOption: ProStoreOption | null =
    String(requestedPlanCode || '').toUpperCase() === 'PRO'
      ? normalizeProStoreOption(row.requestedProStoreOption ?? row.requested_pro_store_option)
      : null;

  return {
    id: row.id,
    tenantId: row.tenantId ?? row.tenant_id,
    tenantName: row.tenantName ?? row.tenant_name ?? undefined,
    customerUserId: row.customerUserId ?? row.customer_user_id ?? null,
    customerName: row.customerName ?? row.customer_name ?? null,
    customerEmail: row.customerEmail ?? row.customer_email ?? null,
    phone: row.phone ?? null,
    registeredAt: row.registeredAt
      ? new Date(row.registeredAt).toISOString()
      : row.registered_at
      ? new Date(row.registered_at).toISOString()
      : null,
    planId: row.planId ?? row.plan_id,
    planCode,
    planName: row.planName ?? row.plan_name ?? planCode,
    proStoreOption,
    limits,
    planDescription: row.planDescription ?? row.plan_description ?? '',
    planActive,
    monthlyPriceMinor: Number(row.monthlyPriceMinor ?? row.monthly_price_minor ?? 0),
    yearlyPriceMinor: Number(row.yearlyPriceMinor ?? row.yearly_price_minor ?? 0),
    durationDays: Number(row.durationDays ?? row.duration_days ?? 30),
    billingCycle: (row.billingCycle ?? row.billing_cycle ?? 'monthly') as BillingCycle,
    startDate: startDate.toISOString(),
    expiryDate: expiryDate.toISOString(),
    status: rawStatus,
    effectiveStatus,
    isExpired,
    isSuspended,
    isActive,
    daysRemaining,
    paymentStatus,
    activatedBy: row.activatedBy ?? row.activated_by ?? null,
    activatedByName: row.activatedByName ?? row.activated_by_name ?? null,
    activatedAt: row.activatedAt ? new Date(row.activatedAt).toISOString() : null,
    notes: row.notes ?? null,
    planFeatures,
    moduleOverrides,
    limitOverrides,
    scheduledUpgrades,
    featurePriceOverrides:
      limitOverrides.featurePrices && Object.keys(limitOverrides.featurePrices).length > 0
        ? limitOverrides.featurePrices
        : undefined,
    addonValidity:
      limitOverrides.addonValidity && Object.keys(limitOverrides.addonValidity).length > 0
        ? limitOverrides.addonValidity
        : undefined,
    addonRequests,
    pendingAddonRequests,
    effectiveFeatures,
    provisioningStatus: row.provisioningStatus ?? row.provisioning_status ?? null,
    databaseName: row.databaseName ?? row.database_name ?? null,
    databaseProvisioned: Boolean(row.databaseProvisioned ?? row.database_provisioned ?? false),
    hasPendingUpgrade: Boolean(requestedPlanId),
    requestedPlanId,
    requestedPlanCode,
    requestedPlanName,
    requestedProStoreOption,
    requestedBillingCycle: (row.requestedBillingCycle ?? row.requested_billing_cycle ?? null) as BillingCycle | null,
    requestedPaymentRef: row.requestedPaymentRef ?? row.requested_payment_ref ?? null,
    requestedAt: row.requestedAt
      ? new Date(row.requestedAt).toISOString()
      : row.requested_at
      ? new Date(row.requested_at).toISOString()
      : null,
    requestNotes: row.requestNotes ?? row.request_notes ?? null,
  };
}

export async function listPlans(q: Queryable, includeInactive = false): Promise<SubscriptionPlan[]> {
  const where = includeInactive ? '' : 'WHERE active = TRUE';
  const rows = await q.query<any>(
    `SELECT * FROM subscription_plans ${where} ORDER BY sort_order ASC, monthly_price_minor ASC`
  );
  return rows.map(mapPlanRow);
}

export async function createPlan(
  db: DB,
  ctx: Ctx,
  body: {
    code?: string;
    name?: string;
    description?: string;
    monthlyPriceMinor?: number;
    yearlyPriceMinor?: number;
    durationDays?: number;
    features?: Partial<PlanFeatureMap>;
    active?: boolean;
    sortOrder?: number;
  }
): Promise<SubscriptionPlan> {
  const code = String(body.code || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '_');
  const name = String(body.name || '').trim();
  if (!code) throw bad('Plan code is required', 'VALIDATION');
  if (!name) throw bad('Plan name is required', 'VALIDATION');

  const monthlyPriceMinor = Math.max(0, Math.round(Number(body.monthlyPriceMinor ?? 0)));
  const yearlyPriceMinor = Math.max(0, Math.round(Number(body.yearlyPriceMinor ?? monthlyPriceMinor * 10)));
  const durationDays = Math.max(1, Math.round(Number(body.durationDays ?? 30)));
  const features = normalizePlanFeatures(body.features, code);
  const active = body.active !== false;
  const sortOrder = Number(body.sortOrder ?? 10);
  const id = `plan_${code.toLowerCase()}_${newId('').slice(0, 6)}`;

  const existing = await db.one('SELECT id FROM subscription_plans WHERE upper(code) = ?', [code]);
  if (existing) {
    throw bad(`A plan with code "${code}" already exists.`, 'PLAN_CODE_EXISTS');
  }

  await db.exec(
    `INSERT INTO subscription_plans
      (id, code, name, description, monthly_price_minor, yearly_price_minor, duration_days, features, active, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?, ?)`,
    [id, code, name, body.description || '', monthlyPriceMinor, yearlyPriceMinor, durationDays, JSON.stringify(features), active, sortOrder]
  );

  invalidateSubscriptionCache();
  await audit(db, ctx, {
    action: 'subscription_plan.create',
    entity: 'subscription_plan',
    entityId: id,
    detail: { code, name, monthlyPriceMinor, yearlyPriceMinor, durationDays, active },
  }).catch(() => {});

  const row = await db.one('SELECT * FROM subscription_plans WHERE id = ?', [id]);
  return mapPlanRow(row);
}

export async function updatePlan(
  db: DB,
  ctx: Ctx,
  planId: string,
  body: {
    code?: string;
    name?: string;
    description?: string;
    monthlyPriceMinor?: number;
    yearlyPriceMinor?: number;
    durationDays?: number;
    features?: Partial<PlanFeatureMap>;
    active?: boolean;
    sortOrder?: number;
  }
): Promise<SubscriptionPlan> {
  const existing = await db.one<any>('SELECT * FROM subscription_plans WHERE id = ? OR upper(code) = ?', [
    planId,
    String(planId).toUpperCase(),
  ]);
  if (!existing) throw notFound('Subscription plan');

  const nextCode = body.code ? String(body.code).trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '_') : existing.code;
  const nextName = body.name !== undefined ? String(body.name).trim() : existing.name;
  if (!nextName) throw bad('Plan name cannot be empty', 'VALIDATION');

  const nextDesc = body.description !== undefined ? String(body.description) : (existing.description || '');
  const nextMonthly =
    body.monthlyPriceMinor !== undefined
      ? Math.max(0, Math.round(Number(body.monthlyPriceMinor)))
      : Number(existing.monthlyPriceMinor ?? existing.monthly_price_minor ?? 0);
  const nextYearly =
    body.yearlyPriceMinor !== undefined
      ? Math.max(0, Math.round(Number(body.yearlyPriceMinor)))
      : Number(existing.yearlyPriceMinor ?? existing.yearly_price_minor ?? 0);
  const nextDuration =
    body.durationDays !== undefined
      ? Math.max(1, Math.round(Number(body.durationDays)))
      : Number(existing.durationDays ?? existing.duration_days ?? 30);
  const currentFeatures = normalizePlanFeatures(existing.features, existing.code);
  const nextFeatures = body.features ? normalizePlanFeatures({ ...currentFeatures, ...body.features }, nextCode) : currentFeatures;
  const nextActive = body.active !== undefined ? Boolean(body.active) : existing.active !== false;
  const nextSort = body.sortOrder !== undefined ? Number(body.sortOrder) : Number(existing.sortOrder ?? existing.sort_order ?? 0);

  await db.exec(
    `UPDATE subscription_plans
     SET code = ?, name = ?, description = ?, monthly_price_minor = ?, yearly_price_minor = ?,
         duration_days = ?, features = ?::jsonb, active = ?, sort_order = ?, updated_at = now()
     WHERE id = ?`,
    [nextCode, nextName, nextDesc, nextMonthly, nextYearly, nextDuration, JSON.stringify(nextFeatures), nextActive, nextSort, existing.id]
  );

  // Clear all tenant subscription caches so updated plan features/status take effect immediately
  invalidateSubscriptionCache();

  await audit(db, ctx, {
    action: 'subscription_plan.update',
    entity: 'subscription_plan',
    entityId: existing.id,
    detail: { code: nextCode, name: nextName, monthlyPriceMinor: nextMonthly, yearlyPriceMinor: nextYearly, active: nextActive, features: nextFeatures },
  }).catch(() => {});

  const updated = await db.one('SELECT * FROM subscription_plans WHERE id = ?', [existing.id]);
  return mapPlanRow(updated);
}

/**
 * Ensures an initial Standard subscription row exists for a newly registered or legacy tenant.
 */
export async function ensureTenantSubscriptionRow(
  q: Queryable,
  tenantId: string,
  opts?: { customerUserId?: string | null; activatedBy?: string | null; activatedByName?: string | null; defaultPlanCode?: string; proStoreOption?: number | null; status?: SubscriptionStatus; paymentStatus?: SubscriptionPaymentStatus; days?: number }
): Promise<void> {
  if (!tenantId || tenantId === DEVELOPER_PLATFORM_TENANT_ID) return;
  const existing = await q.one('SELECT id FROM customer_subscriptions WHERE tenant_id = ?', [tenantId]);
  if (existing) return;

  const targetCode = (opts?.defaultPlanCode || 'STANDARD').toUpperCase();
  const proStoreOption = targetCode === 'PRO' ? normalizeProStoreOption(opts?.proStoreOption) : null;
  const plan =
    (await q.one<any>('SELECT * FROM subscription_plans WHERE upper(code) = ? LIMIT 1', [targetCode])) ||
    (await q.one<any>('SELECT * FROM subscription_plans ORDER BY sort_order ASC LIMIT 1'));
  if (!plan) return;

  let customerUserId = opts?.customerUserId || null;
  if (!customerUserId) {
    const owner = await q.one<any>("SELECT id FROM users WHERE tenant_id = ? AND role = 'owner' ORDER BY created_at ASC LIMIT 1", [tenantId]);
    customerUserId = owner?.id || null;
  }

  const days = Math.max(1, Number(opts?.days ?? plan.durationDays ?? plan.duration_days ?? 30));
  const subId = `sub_${tenantId}`;
  const status: SubscriptionStatus = opts?.status || 'new';
  const paymentStatus: SubscriptionPaymentStatus = opts?.paymentStatus || 'pending';
  const expiryDate = new Date(Date.now() + days * 86400_000).toISOString();

  await q.exec(
    `INSERT INTO customer_subscriptions
      (id, tenant_id, customer_user_id, plan_id, pro_store_option, billing_cycle, start_date, expiry_date, status, payment_status, activated_by, activated_by_name, activated_at, notes)
     VALUES (?, ?, ?, ?, ?, 'monthly', now(), ?::timestamptz, ?, ?, ?, ?, now(), ?)
     ON CONFLICT (tenant_id) DO NOTHING`,
    [
      subId,
      tenantId,
      customerUserId,
      plan.id,
      proStoreOption,
      expiryDate,
      status,
      paymentStatus,
      opts?.activatedBy || customerUserId,
      opts?.activatedByName || 'Registration',
      'Default subscription created upon business setup',
    ]
  );

  await q.exec(
    `INSERT INTO subscription_history
      (id, subscription_id, tenant_id, customer_user_id, action, new_plan_id, new_status, billing_cycle, amount_minor, payment_status, start_date, expiry_date, performed_by, performed_by_name, notes)
     VALUES (?, ?, ?, ?, 'assigned', ?, ?, 'monthly', 0, ?, now(), ?::timestamptz, ?, ?, ?)`,
    [
      newId('subh'),
      subId,
      tenantId,
      customerUserId,
      plan.id,
      status,
      paymentStatus,
      expiryDate,
      opts?.activatedBy || customerUserId,
      opts?.activatedByName || 'Registration',
      'Initial subscription assigned',
    ]
  );

  await q.exec('UPDATE tenants SET plan = ?, pro_store_option = ? WHERE id = ?', [String(plan.code).toLowerCase(), proStoreOption, tenantId]).catch(() => {});
}

const SUB_SELECT_SQL = `
  SELECT cs.*,
         t.name AS tenant_name,
         t.phone,
         t.created_at AS registered_at,
         t.pro_store_option AS tenant_pro_store_option,
         t.database_name,
         t.provisioning_status,
         (t.encrypted_database_url IS NOT NULL AND t.encrypted_database_url <> '') AS database_provisioned,
         COALESCE(u.name, t.owner_name, 'Business Owner') AS customer_name,
         COALESCE(u.email, t.email, t.owner_email) AS customer_email,
         sp.code AS plan_code,
         sp.name AS plan_name,
         sp.description AS plan_description,
         sp.features AS plan_features,
         sp.active AS plan_active,
         sp.monthly_price_minor,
         sp.yearly_price_minor,
         sp.duration_days,
         req_sp.code AS requested_plan_code,
         req_sp.name AS requested_plan_name
  FROM customer_subscriptions cs
  JOIN tenants t ON t.id = cs.tenant_id
  JOIN subscription_plans sp ON sp.id = cs.plan_id
  LEFT JOIN subscription_plans req_sp ON req_sp.id = cs.requested_plan_id
  LEFT JOIN users u ON u.id = cs.customer_user_id
  WHERE cs.tenant_id = ?
  LIMIT 1
`;

export async function getTenantSubscription(
  db: DB,
  tenantId: string,
  opts?: { skipCache?: boolean; includeHistory?: boolean }
): Promise<TenantSubscriptionInfo> {
  if (tenantId === DEVELOPER_PLATFORM_TENANT_ID) {
    return buildPlatformDeveloperSubscription();
  }
  if (!opts?.skipCache && !opts?.includeHistory) {
    const cached = tenantSubCache.get(tenantId);
    if (cached && Date.now() - cached.ts < SUB_CACHE_TTL_MS) {
      // Check wall-clock expiry even on cache hit, and bypass cache if expired with a due scheduled upgrade
      const hasDueScheduled =
        cached.info.effectiveStatus === 'expired' &&
        Array.isArray(cached.info.scheduledUpgrades) &&
        cached.info.scheduledUpgrades.some((s) => new Date(s.scheduledStartDate).getTime() <= Date.now());
      if (!hasDueScheduled && !(cached.info.isActive && new Date(cached.info.expiryDate).getTime() <= Date.now())) {
        return cached.info;
      }
      tenantSubCache.delete(tenantId);
    }
  }

  let row = await db.one<any>(SUB_SELECT_SQL, [tenantId]);
  if (!row) {
    await ensureTenantSubscriptionRow(db, tenantId);
    row = await db.one<any>(SUB_SELECT_SQL, [tenantId]);
  }

  if (!row) {
    throw notFound('Subscription');
  }

  // Automatic subscription expiry check & persistence (preserves all customer business records)
  const rawStatus = String(row.status || 'active');
  const expiryMs = new Date(row.expiryDate).getTime();
  if ((rawStatus === 'active' || rawStatus === 'trial') && expiryMs <= Date.now()) {
    await db.tx(async (q) => {
      const updated = await q.one<any>(
        `UPDATE customer_subscriptions
         SET status = 'expired', updated_at = now()
         WHERE id = ? AND status IN ('active', 'trial')
         RETURNING id`,
        [row.id]
      );
      await q.exec(
        `UPDATE tenants SET subscription_status = 'expired', updated_at = now() WHERE id = ? AND subscription_status IN ('active', 'trial')`,
        [tenantId]
      ).catch(() => {});
      if (updated) {
        await q.exec(
          `INSERT INTO subscription_history
            (id, subscription_id, tenant_id, customer_user_id, action, previous_plan_id, new_plan_id, previous_status, new_status, billing_cycle, amount_minor, payment_status, start_date, expiry_date, performed_by_name, notes)
           VALUES (?, ?, ?, ?, 'expired', ?, ?, ?, 'expired', ?, 0, ?, ?, ?, 'Auto Expiry Scheduler', ?)`,
          [
            newId('subh'),
            row.id,
            tenantId,
            row.customerUserId ?? row.customer_user_id ?? null,
            row.planId ?? row.plan_id,
            row.planId ?? row.plan_id,
            rawStatus,
            row.billingCycle ?? row.billing_cycle ?? 'monthly',
            row.paymentStatus ?? row.payment_status ?? 'paid',
            row.startDate,
            row.expiryDate,
            'Subscription automatically marked expired upon reaching expiry date; all business records preserved.',
          ]
        );
      }
    }).catch((err) => console.warn('[Subscription] Auto-expiry update error:', err?.message));
    row.status = 'expired';
  }

  if (String(row.status || '') === 'expired') {
    const activated = await db.tx((q) => activateDueScheduledSubscriptions(q, tenantId)).catch(() => 0);
    if (activated > 0) {
      tenantSubCache.delete(tenantId);
      const refreshed = await db.one<any>(SUB_SELECT_SQL, [tenantId]);
      if (refreshed) row = refreshed;
    }
  }

  const schedRows = await db
    .query<any>(
      `SELECT * FROM scheduled_subscriptions WHERE tenant_id = ? AND status = 'scheduled' ORDER BY scheduled_start_date ASC`,
      [tenantId]
    )
    .catch(() => []);
  row._scheduledUpgrades = schedRows.map(mapScheduledRow);

  const tableAddons = await db
    .query<any>(
      'SELECT * FROM subscription_addon_requests WHERE tenant_id = ? ORDER BY requested_at DESC',
      [tenantId]
    )
    .catch(() => []);
  row._tableAddonRequests = tableAddons;

  const info = computeSubscriptionInfo(row);
  tenantSubCache.set(tenantId, { info, ts: Date.now() });

  if (opts?.includeHistory) {
    const history = await getSubscriptionHistory(db, tenantId);
    return { ...info, history };
  }
  return info;
}

export async function getSubscriptionHistory(q: Queryable, tenantId: string, limit = 50): Promise<SubscriptionHistoryEntry[]> {
  const rows = await q.query<any>(
    `SELECT sh.*,
            prev_p.name AS previous_plan_name,
            prev_p.code AS previous_plan_code,
            new_p.name AS new_plan_name,
            new_p.code AS new_plan_code
     FROM subscription_history sh
     LEFT JOIN subscription_plans prev_p ON prev_p.id = sh.previous_plan_id
     LEFT JOIN subscription_plans new_p ON new_p.id = sh.new_plan_id
     WHERE sh.tenant_id = ?
     ORDER BY sh.created_at DESC
     LIMIT ?`,
    [tenantId, limit]
  );
  return rows.map(mapHistoryRow);
}

export async function listAllCustomerSubscriptions(
  db: DB,
  filters?: { q?: string; status?: string; planCode?: string; paymentStatus?: string }
): Promise<Array<TenantSubscriptionInfo & { businessType?: string; phone?: string | null; gstin?: string | null; usersCount: number; branchesCount: number }>> {
  // Ensure any customer tenant without a subscription row gets one before listing (exclude Developer platform tenant)
  const missing = await db.query<{ id: string }>(
    `SELECT t.id
     FROM tenants t
     LEFT JOIN customer_subscriptions cs ON cs.tenant_id = t.id
     WHERE cs.id IS NULL AND t.id <> ?`,
    [DEVELOPER_PLATFORM_TENANT_ID]
  );
  for (const m of missing) {
    await ensureTenantSubscriptionRow(db, m.id);
  }

  // Run automatic expiry sweep across any expired active/trial subscriptions
  const justExpired = await db.query<any>(
    `UPDATE customer_subscriptions
     SET status = 'expired', updated_at = now()
     WHERE tenant_id <> ? AND status IN ('active', 'trial') AND expiry_date <= now()
     RETURNING id, tenant_id, customer_user_id, plan_id, billing_cycle, payment_status, start_date, expiry_date`,
    [DEVELOPER_PLATFORM_TENANT_ID]
  );
  for (const exp of justExpired) {
    invalidateSubscriptionCache(exp.tenantId ?? exp.tenant_id);
    await db.exec(
      `INSERT INTO subscription_history
        (id, subscription_id, tenant_id, customer_user_id, action, previous_plan_id, new_plan_id, previous_status, new_status, billing_cycle, amount_minor, payment_status, start_date, expiry_date, performed_by_name, notes)
       VALUES (?, ?, ?, ?, 'expired', ?, ?, 'active', 'expired', ?, 0, ?, ?, ?, 'Auto Expiry Scheduler', ?)`,
      [
        newId('subh'),
        exp.id,
        exp.tenantId ?? exp.tenant_id,
        exp.customerUserId ?? exp.customer_user_id ?? null,
        exp.planId ?? exp.plan_id,
        exp.planId ?? exp.plan_id,
        exp.billingCycle ?? exp.billing_cycle ?? 'monthly',
        exp.paymentStatus ?? exp.payment_status ?? 'pending',
        exp.startDate,
        exp.expiryDate,
        'Automatically marked expired upon reaching expiry date; customer business records preserved.',
      ]
    ).catch(() => {});
  }

  const rows = await db.query<any>(
    `SELECT cs.*,
            t.name AS tenant_name,
            t.business_type,
            t.phone,
            t.gstin,
            t.owner_email,
            t.pro_store_option AS tenant_pro_store_option,
            t.database_name,
            t.provisioning_status,
            (t.encrypted_database_url IS NOT NULL AND t.encrypted_database_url <> '') AS database_provisioned,
            t.created_at AS registered_at,
            COALESCE(u.name, t.owner_name, 'Business Owner') AS customer_name,
            COALESCE(u.email, t.email, t.owner_email) AS customer_email,
            sp.code AS plan_code,
            sp.name AS plan_name,
            sp.description AS plan_description,
            sp.features AS plan_features,
            sp.active AS plan_active,
            sp.monthly_price_minor,
            sp.yearly_price_minor,
            sp.duration_days,
            req_sp.code AS requested_plan_code,
            req_sp.name AS requested_plan_name,
            (SELECT count(*)::int FROM master_user_directory mud WHERE mud.tenant_id = t.id) AS users_count,
            (SELECT count(*)::int FROM branches bx WHERE bx.tenant_id = t.id AND bx.deleted_at IS NULL) AS branches_count
     FROM customer_subscriptions cs
     JOIN tenants t ON t.id = cs.tenant_id
     JOIN subscription_plans sp ON sp.id = cs.plan_id
     LEFT JOIN subscription_plans req_sp ON req_sp.id = cs.requested_plan_id
     LEFT JOIN users u ON u.id = COALESCE(
       cs.customer_user_id,
       (SELECT u2.id FROM users u2 WHERE u2.tenant_id = t.id AND u2.role = 'owner' ORDER BY u2.created_at ASC LIMIT 1)
     )
     WHERE t.id <> ?
     ORDER BY t.created_at DESC`,
    [DEVELOPER_PLATFORM_TENANT_ID]
  );

  const allTableAddons = await db
    .query<any>('SELECT * FROM subscription_addon_requests ORDER BY requested_at DESC')
    .catch(() => []);
  const addonsByTenant = new Map<string, any[]>();
  for (const r of allTableAddons) {
    const tid = String(r.tenantId ?? r.tenant_id ?? '');
    if (!tid) continue;
    const arr = addonsByTenant.get(tid) || [];
    arr.push(r);
    addonsByTenant.set(tid, arr);
  }

  await db.tx((q) => activateDueScheduledSubscriptions(q)).catch(() => 0);

  const allSchedRows = await db
    .query<any>(`SELECT * FROM scheduled_subscriptions WHERE status = 'scheduled' ORDER BY scheduled_start_date ASC`)
    .catch(() => []);
  const schedByTenant = new Map<string, any[]>();
  for (const sr of allSchedRows) {
    const tid = String(sr.tenantId ?? sr.tenant_id ?? '');
    if (!tid) continue;
    const arr = schedByTenant.get(tid) || [];
    arr.push(mapScheduledRow(sr));
    schedByTenant.set(tid, arr);
  }

  let list = rows.map((row) => {
    const tid = String(row.tenantId ?? row.tenant_id ?? '');
    row._tableAddonRequests = addonsByTenant.get(tid) || [];
    row._scheduledUpgrades = schedByTenant.get(tid) || [];
    return {
      ...computeSubscriptionInfo(row),
      businessType: row.businessType ?? row.business_type,
      phone: row.phone ?? null,
      gstin: row.gstin ?? null,
      usersCount: Number(row.usersCount ?? row.users_count ?? 0),
      branchesCount: Number(row.branchesCount ?? row.branches_count ?? 0),
    };
  });

  const search = (filters?.q || '').trim().toLowerCase();
  if (search) {
    list = list.filter(
      (item) =>
        (item.tenantName || '').toLowerCase().includes(search) ||
        (item.tenantId || '').toLowerCase().includes(search) ||
        (item.customerName || '').toLowerCase().includes(search) ||
        (item.customerEmail || '').toLowerCase().includes(search) ||
        (item.phone || '').toLowerCase().includes(search) ||
        (item.planName || '').toLowerCase().includes(search)
    );
  }

  const statusFilter = (filters?.status || '').trim().toLowerCase();
  if (statusFilter && statusFilter !== 'all') {
    if (statusFilter === 'new') {
      list = list.filter((item) =>
        ['new', 'pending_payment', 'payment_verified', 'provisioning', 'provisioning_failed'].includes(item.effectiveStatus)
      );
    } else {
      list = list.filter((item) => item.effectiveStatus === statusFilter);
    }
  }

  const planFilter = (filters?.planCode || '').trim().toUpperCase();
  if (planFilter && planFilter !== 'ALL') {
    list = list.filter((item) => item.planCode === planFilter);
  }

  const paymentFilter = (filters?.paymentStatus || '').trim().toLowerCase();
  if (paymentFilter && paymentFilter !== 'all') {
    list = list.filter((item) => item.paymentStatus === paymentFilter);
  }

  return list;
}

export interface GlobalSubscriptionHistoryRow extends SubscriptionHistoryEntry {
  tenantName?: string | null;
  customerName?: string | null;
  customerEmail?: string | null;
  phone?: string | null;
}

export async function listGlobalSubscriptionHistory(
  db: DB,
  filters?: { q?: string; action?: string; paymentStatus?: string; tenantId?: string; limit?: number }
): Promise<GlobalSubscriptionHistoryRow[]> {
  const limit = Math.min(250, Math.max(10, Number(filters?.limit ?? 100)));
  const rows = await db.query<any>(
    `SELECT sh.*,
            t.name AS tenant_name,
            t.phone,
            COALESCE(u.name, 'Business Owner') AS customer_name,
            COALESCE(u.email, t.owner_email) AS customer_email,
            prev_p.name AS previous_plan_name,
            prev_p.code AS previous_plan_code,
            new_p.name AS new_plan_name,
            new_p.code AS new_plan_code
     FROM subscription_history sh
     JOIN tenants t ON t.id = sh.tenant_id
     LEFT JOIN users u ON u.id = sh.customer_user_id
     LEFT JOIN subscription_plans prev_p ON prev_p.id = sh.previous_plan_id
     LEFT JOIN subscription_plans new_p ON new_p.id = sh.new_plan_id
     WHERE t.id <> ?
     ORDER BY sh.created_at DESC
     LIMIT ?`,
    [DEVELOPER_PLATFORM_TENANT_ID, limit]
  );

  let mapped: GlobalSubscriptionHistoryRow[] = rows.map((row) => ({
    ...mapHistoryRow(row),
    tenantName: row.tenantName ?? row.tenant_name ?? null,
    customerName: row.customerName ?? row.customer_name ?? null,
    customerEmail: row.customerEmail ?? row.customer_email ?? null,
    phone: row.phone ?? null,
  }));

  if (filters?.tenantId) {
    mapped = mapped.filter((h) => h.tenantId === filters.tenantId);
  }
  const q = (filters?.q || '').trim().toLowerCase();
  if (q) {
    mapped = mapped.filter(
      (h) =>
        (h.tenantName || '').toLowerCase().includes(q) ||
        (h.customerName || '').toLowerCase().includes(q) ||
        (h.customerEmail || '').toLowerCase().includes(q) ||
        (h.action || '').toLowerCase().includes(q) ||
        (h.newPlanName || '').toLowerCase().includes(q) ||
        (h.paymentRef || '').toLowerCase().includes(q)
    );
  }
  const act = (filters?.action || '').trim().toLowerCase();
  if (act && act !== 'all') {
    mapped = mapped.filter((h) => h.action.toLowerCase() === act);
  }
  const pay = (filters?.paymentStatus || '').trim().toLowerCase();
  if (pay && pay !== 'all') {
    mapped = mapped.filter((h) => h.paymentStatus.toLowerCase() === pay);
  }

  return mapped;
}

export async function manageCustomerSubscription(
  db: DB,
  ctx: Ctx,
  targetTenantId: string,
  payload: {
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
  }
): Promise<TenantSubscriptionInfo> {
  if (!targetTenantId || targetTenantId === DEVELOPER_PLATFORM_TENANT_ID) {
    throw bad('Invalid target customer business', 'VALIDATION');
  }
  const tenant = await db.one<any>('SELECT id, name FROM tenants WHERE id = ?', [targetTenantId]);
  if (!tenant) throw notFound('Customer business');

  await ensureTenantSubscriptionRow(db, targetTenantId);
  const current = await getTenantSubscription(db, targetTenantId, { skipCache: true });

  // Resolve target plan
  let targetPlanRow: any = null;
  if (payload.planId) {
    targetPlanRow = await db.one<any>('SELECT * FROM subscription_plans WHERE id = ?', [payload.planId]);
  } else if (payload.planCode) {
    targetPlanRow = await db.one<any>('SELECT * FROM subscription_plans WHERE upper(code) = ?', [
      String(payload.planCode).trim().toUpperCase(),
    ]);
  } else {
    targetPlanRow = await db.one<any>('SELECT * FROM subscription_plans WHERE id = ?', [current.planId]);
  }
  if (!targetPlanRow) throw notFound('Subscription plan');
  const targetPlan = mapPlanRow(targetPlanRow);
  const nextProStoreOption: ProStoreOption | null =
    targetPlan.code === 'PRO'
      ? normalizeProStoreOption(payload.proStoreOption ?? current.proStoreOption ?? 3)
      : null;

  const cycle: BillingCycle = payload.billingCycle || current.billingCycle || 'monthly';
  const isTrialAction =
    payload.action === 'start_trial' ||
    payload.action === 'extend_trial' ||
    payload.action === 'manage_trial';

  // Compute startDate & expiryDate
  let nextStartDate = payload.startDate ? new Date(payload.startDate) : new Date(current.startDate);
  if (Number.isNaN(nextStartDate.getTime())) throw bad('Invalid subscription start date', 'VALIDATION');

  let nextExpiryDate: Date;
  if (payload.expiryDate) {
    nextExpiryDate = new Date(payload.expiryDate);
    if (Number.isNaN(nextExpiryDate.getTime())) throw bad('Invalid subscription expiry date', 'VALIDATION');
  } else if (isTrialAction) {
    const trialDays = Math.max(1, Number(payload.durationDays ?? 14));
    if (payload.action === 'extend_trial') {
      const baseMs = Math.max(Date.now(), new Date(current.expiryDate).getTime());
      nextExpiryDate = new Date(baseMs + trialDays * 86400_000);
    } else {
      if (!payload.startDate) nextStartDate = new Date();
      nextExpiryDate = new Date(nextStartDate.getTime() + trialDays * 86400_000);
    }
  } else if (payload.action === 'renew') {
    const baseMs = Math.max(Date.now(), new Date(current.expiryDate).getTime());
    if (!payload.startDate && new Date(current.expiryDate).getTime() <= Date.now()) {
      nextStartDate = new Date();
    }
    const addDays =
      payload.durationDays ??
      (cycle === 'yearly' ? 365 : Math.max(1, targetPlan.durationDays || 30));
    nextExpiryDate = new Date(baseMs + addDays * 86400_000);
  } else if (payload.planId || payload.planCode || payload.billingCycle || payload.durationDays || payload.action === 'activate' || payload.action === 'convert_to_paid') {
    const isPendingInit = ['new', 'pending_payment', 'payment_verified', 'provisioning', 'provisioning_failed'].includes(current.effectiveStatus);
    if (!payload.startDate && (current.isExpired || isPendingInit || current.effectiveStatus === 'trial' || payload.action === 'activate' || payload.action === 'convert_to_paid')) {
      nextStartDate = new Date();
    }
    const addDays =
      payload.durationDays ??
      (cycle === 'yearly' ? 365 : Math.max(1, targetPlan.durationDays || 30));
    nextExpiryDate = new Date(nextStartDate.getTime() + addDays * 86400_000);
  } else {
    nextExpiryDate = new Date(current.expiryDate);
  }

  if (nextExpiryDate.getTime() <= nextStartDate.getTime()) {
    throw bad('Subscription expiry date must be after start date', 'VALIDATION');
  }

  // Strictly enforce Payment-Based Plan Activation
  const nextPaymentStatus: SubscriptionPaymentStatus =
    payload.paymentStatus ||
    (isTrialAction ? 'trial' : current.paymentStatus);

  if (
    (payload.action === 'activate' || payload.action === 'convert_to_paid' || payload.action === 'renew') &&
    nextPaymentStatus !== 'paid'
  ) {
    throw bad(
      `Cannot activate ${targetPlan.name} plan while payment status is "${nextPaymentStatus}". Set Payment Status to Paid to activate.`,
      'PAYMENT_REQUIRED'
    );
  }

  let nextStatus: SubscriptionStatus;
  if (isTrialAction) {
    nextStatus = 'trial';
  } else if (payload.status === 'suspended' || payload.action === 'suspend') {
    nextStatus = 'suspended';
  } else if (nextPaymentStatus === 'paid') {
    // Only activate when payment status is Paid and expiry is in the future
    nextStatus = nextExpiryDate.getTime() <= Date.now() ? 'expired' : 'active';
  } else {
    // Pending / Failed / Refunded -> do NOT activate paid subscription! Keep New or non-expired Trial
    if (current.status === 'trial' && new Date(current.expiryDate).getTime() > Date.now() && payload.status !== 'new') {
      nextStatus = 'trial';
    } else if (current.status === 'expired' && payload.status !== 'new') {
      nextStatus = 'expired';
    } else {
      nextStatus = 'new';
    }
  }

  // Determine action label for history
  let actionLabel = payload.action || '';
  if (!actionLabel) {
    if (isTrialAction) {
      actionLabel = 'trial_started';
    } else if (nextPaymentStatus === 'paid' && current.effectiveStatus === 'trial') {
      actionLabel = 'converted_to_paid';
    } else if (nextPaymentStatus === 'paid' && ['new', 'pending_payment', 'payment_verified', 'provisioning', 'provisioning_failed'].includes(current.effectiveStatus)) {
      actionLabel = 'activated';
    } else if (targetPlan.id !== current.planId) {
      const rank = (code: string) => (code === 'STANDARD' ? 1 : code === 'PRO' ? 2 : 3);
      if (rank(targetPlan.code) > rank(current.planCode)) actionLabel = 'upgraded';
      else if (rank(targetPlan.code) < rank(current.planCode)) actionLabel = 'downgraded';
      else actionLabel = 'plan_changed';
    } else if (nextPaymentStatus !== current.paymentStatus) {
      actionLabel = 'payment_updated';
    } else if (nextStatus !== current.status) {
      actionLabel = nextStatus;
    } else {
      actionLabel = 'dates_updated';
    }
  }

  const defaultAmount =
    cycle === 'yearly' ? targetPlan.yearlyPriceMinor : targetPlan.monthlyPriceMinor;
  const amountMinor =
    payload.amountMinor !== undefined
      ? Math.max(0, Math.round(Number(payload.amountMinor)))
      : isTrialAction || actionLabel === 'suspended' || actionLabel === 'dates_updated' || nextPaymentStatus === 'failed'
      ? 0
      : defaultAmount;

  const actorId = ctx.user?.id || null;
  const actorName = ctx.user?.name || 'Developer Admin';
  const isActivating = nextStatus === 'active' && nextPaymentStatus === 'paid';

  await db.tx(async (q) => {
    await q.exec(
      `UPDATE customer_subscriptions
       SET plan_id = ?,
           pro_store_option = ?,
           billing_cycle = ?,
           start_date = ?::timestamptz,
           expiry_date = ?::timestamptz,
           status = ?,
           payment_status = ?,
           activated_by = CASE WHEN ? THEN ? ELSE activated_by END,
           activated_by_name = CASE WHEN ? THEN ? ELSE activated_by_name END,
           activated_at = CASE WHEN ? THEN now() ELSE activated_at END,
           notes = COALESCE(?, notes),
           requested_plan_id = NULL,
           requested_pro_store_option = NULL,
           requested_billing_cycle = NULL,
           requested_payment_ref = NULL,
           requested_at = NULL,
           request_notes = NULL,
           updated_at = now()
       WHERE tenant_id = ?`,
      [
        targetPlan.id,
        nextProStoreOption,
        cycle,
        nextStartDate.toISOString(),
        nextExpiryDate.toISOString(),
        nextStatus,
        nextPaymentStatus,
        isActivating,
        actorId,
        isActivating,
        actorName,
        isActivating,
        payload.notes !== undefined ? payload.notes : null,
        targetTenantId,
      ]
    );

    await q.exec(
      `INSERT INTO subscription_history
        (id, subscription_id, tenant_id, customer_user_id, action, previous_plan_id, new_plan_id, previous_status, new_status, billing_cycle, amount_minor, payment_status, payment_ref, start_date, expiry_date, performed_by, performed_by_name, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::timestamptz, ?::timestamptz, ?, ?, ?)`,
      [
        newId('subh'),
        current.id,
        targetTenantId,
        current.customerUserId ?? null,
        actionLabel,
        current.planId,
        targetPlan.id,
        current.status,
        nextStatus,
        cycle,
        amountMinor,
        nextPaymentStatus,
        payload.paymentRef || null,
        nextStartDate.toISOString(),
        nextExpiryDate.toISOString(),
        actorId,
        actorName,
        payload.notes || null,
      ]
    );

    await q.exec(
      `UPDATE tenants
       SET plan = ?,
           subscription_plan = ?,
           pro_store_option = ?,
           subscription_status = ?,
           payment_status = ?,
           updated_at = now()
       WHERE id = ?`,
      [targetPlan.code.toLowerCase(), targetPlan.code, nextProStoreOption, nextStatus, nextPaymentStatus, targetTenantId]
    );

    await audit(q, ctx, {
      action: `subscription.${actionLabel}`,
      entity: 'customer_subscription',
      entityId: current.id,
      tenantId: targetTenantId,
      detail: {
        targetTenantId,
        previousPlan: current.planCode,
        newPlan: targetPlan.code,
        proStoreOption: nextProStoreOption,
        previousStatus: current.status,
        newStatus: nextStatus,
        paymentStatus: nextPaymentStatus,
        amountMinor,
        startDate: nextStartDate.toISOString(),
        expiryDate: nextExpiryDate.toISOString(),
      },
    });
  });

  // Invalidate cache ONLY for this specific target customer/business
  invalidateSubscriptionCache(targetTenantId);

  // If payment was just verified/activated by Developer and Neon provisioning is configured, ensure dedicated tenant DB is provisioned
  if (isActivating) {
    const tMeta = await db.one<any>(
      'SELECT provisioning_status, encrypted_database_url FROM tenants WHERE id = ?',
      [targetTenantId]
    ).catch(() => null);
    const needsProvisioning =
      tMeta &&
      !tMeta.encryptedDatabaseUrl &&
      !tMeta.encrypted_database_url &&
      ['pending_payment', 'payment_verified', 'provisioning_failed', 'new'].includes(
        String(tMeta.provisioningStatus ?? tMeta.provisioning_status ?? '')
      );
    if (needsProvisioning) {
      const { isNeonProvisioningConfigured } = await import('./neonService.ts');
      if (isNeonProvisioningConfigured()) {
        const { provisionTenantDatabase } = await import('./tenantProvisioningService.ts');
        await provisionTenantDatabase(db, targetTenantId, {
          actorId: actorId || undefined,
          actorName,
        }).catch(() => {});
      }
    }
  }

  return getTenantSubscription(db, targetTenantId, { skipCache: true, includeHistory: true });
}

/**
 * Handles self-service plan upgrade / renewal requests from business owners.
 * For existing customers (already provisioned / active / trial / expired), keeps their
 * live subscription status, active plan, and modules intact while queueing the upgrade request
 * for Developer payment verification—never reverting an existing client to "New".
 */
export async function requestCustomerPlanChange(
  db: DB,
  ctx: Ctx,
  targetTenantId: string,
  payload: {
    planId?: string;
    planCode?: string;
    proStoreOption?: number | null;
    billingCycle?: BillingCycle;
    paymentRef?: string;
    notes?: string;
  }
): Promise<TenantSubscriptionInfo> {
  if (!targetTenantId || targetTenantId === DEVELOPER_PLATFORM_TENANT_ID) {
    throw bad('Invalid target customer business', 'VALIDATION');
  }

  await ensureTenantSubscriptionRow(db, targetTenantId);
  const current = await getTenantSubscription(db, targetTenantId, { skipCache: true });

  const isBrandNewUnactivated =
    !current.databaseProvisioned &&
    ['new', 'pending_payment', 'payment_verified', 'provisioning', 'provisioning_failed'].includes(
      current.status
    );

  if (isBrandNewUnactivated) {
    return manageCustomerSubscription(db, ctx, targetTenantId, {
      action: 'renewal_requested',
      planId: payload.planId,
      planCode: payload.planCode,
      proStoreOption: payload.proStoreOption,
      billingCycle: payload.billingCycle || 'monthly',
      paymentStatus: 'pending',
      paymentRef: payload.paymentRef,
      notes: payload.notes || 'Plan change requested prior to initial activation.',
    });
  }

  let targetPlanRow: any = null;
  if (payload.planId) {
    targetPlanRow = await db.one<any>('SELECT * FROM subscription_plans WHERE id = ?', [payload.planId]);
  } else if (payload.planCode) {
    targetPlanRow = await db.one<any>('SELECT * FROM subscription_plans WHERE upper(code) = ?', [
      String(payload.planCode).trim().toUpperCase(),
    ]);
  } else {
    targetPlanRow = await db.one<any>('SELECT * FROM subscription_plans WHERE id = ?', [current.planId]);
  }
  if (!targetPlanRow) throw notFound('Subscription plan');
  const targetPlan = mapPlanRow(targetPlanRow);

  const cycle: BillingCycle = payload.billingCycle || current.billingCycle || 'monthly';
  const reqProStores: ProStoreOption | null =
    targetPlan.code === 'PRO'
      ? normalizeProStoreOption(payload.proStoreOption ?? current.proStoreOption ?? 3)
      : null;
  const amountMinor =
    cycle === 'yearly' ? targetPlan.yearlyPriceMinor : targetPlan.monthlyPriceMinor;
  const actorId = ctx.user?.id || null;
  const actorName = ctx.user?.name || 'Business Owner';
  const isRenewal = targetPlan.id === current.planId;
  const actionLabel = isRenewal ? 'renewal_requested' : 'upgrade_requested';
  const noteText =
    payload.notes ||
    (isRenewal
      ? `Renewal requested for ${targetPlan.name} (${cycle}); awaiting Developer payment verification.`
      : `Upgrade requested from ${current.planName} to ${targetPlan.name}${reqProStores ? ` (${reqProStores} Stores)` : ''} (${cycle}); current plan remains active pending verification.`);

  await db.tx(async (q) => {
    await q.exec(
      `UPDATE customer_subscriptions
       SET requested_plan_id = ?,
           requested_pro_store_option = ?,
           requested_billing_cycle = ?,
           requested_payment_ref = ?,
           requested_at = now(),
           request_notes = ?,
           updated_at = now()
       WHERE tenant_id = ?`,
      [targetPlan.id, reqProStores, cycle, payload.paymentRef || null, noteText, targetTenantId]
    );

    await q.exec(
      `INSERT INTO subscription_history
        (id, subscription_id, tenant_id, customer_user_id, action, previous_plan_id, new_plan_id, previous_status, new_status, billing_cycle, amount_minor, payment_status, payment_ref, start_date, expiry_date, performed_by, performed_by_name, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?::timestamptz, ?::timestamptz, ?, ?, ?)`,
      [
        newId('subh'),
        current.id,
        targetTenantId,
        current.customerUserId ?? null,
        actionLabel,
        current.planId,
        targetPlan.id,
        current.status,
        current.status,
        cycle,
        amountMinor,
        payload.paymentRef || null,
        current.startDate,
        current.expiryDate,
        actorId,
        actorName,
        noteText,
      ]
    );

    await audit(q, ctx, {
      action: `subscription.${actionLabel}`,
      entity: 'customer_subscription',
      entityId: current.id,
      tenantId: targetTenantId,
      detail: {
        currentPlan: current.planCode,
        requestedPlan: targetPlan.code,
        requestedProStoreOption: reqProStores,
        billingCycle: cycle,
        statusPreserved: current.status,
      },
    });
  });

  invalidateSubscriptionCache(targetTenantId);
  return getTenantSubscription(db, targetTenantId, { skipCache: true, includeHistory: true });
}

export async function requestCustomerAddonFeature(
  db: DB,
  ctx: Ctx,
  targetTenantId: string,
  payload: {
    featureKey: string;
    billingCycle?: BillingCycle;
    amountMinor?: number;
    paymentRef?: string;
    notes?: string;
  }
): Promise<TenantSubscriptionInfo> {
  if (!targetTenantId || targetTenantId === DEVELOPER_PLATFORM_TENANT_ID) {
    throw bad('Invalid target customer business', 'VALIDATION');
  }

  const featureMeta = PLAN_FEATURES.find((f) => f.key === payload.featureKey);
  if (!featureMeta) {
    throw bad('Unknown add-on feature requested', 'VALIDATION');
  }

  await ensureAddonRequestsColumn(db);
  await ensureTenantSubscriptionRow(db, targetTenantId);
  const current = await getTenantSubscription(db, targetTenantId, { skipCache: true });

  const cycle: BillingCycle = payload.billingCycle === 'yearly' ? 'yearly' : 'monthly';
  const amountMinor = Math.max(0, Math.round(Number(payload.amountMinor || 0)));
  const actorId = ctx.user?.id || null;
  const actorName = ctx.user?.name || 'Business Owner';
  const noteText =
    payload.notes?.trim() ||
    `Add-on unlock requested for "${featureMeta.label}" (${cycle}); awaiting Developer verification.`;
  const nowIso = new Date().toISOString();

  await db.tx(async (q) => {
    const subRow = await q.one<{ addonRequests?: unknown; addon_requests?: unknown }>(
      'SELECT addon_requests FROM customer_subscriptions WHERE tenant_id = ? FOR UPDATE',
      [targetTenantId]
    );
    const existingList = normalizeAddonRequests(subRow?.addonRequests ?? subRow?.addon_requests);
    const existingPendingIdx = existingList.findIndex(
      (r) => r.featureKey === featureMeta.key && r.status === 'pending'
    );
    const nextEntry: AddonFeatureRequest = {
      id: existingPendingIdx >= 0 ? existingList[existingPendingIdx].id : newId('addon'),
      featureKey: featureMeta.key,
      featureLabel: featureMeta.label,
      billingCycle: cycle,
      amountMinor,
      paymentRef: payload.paymentRef?.trim() || null,
      notes: payload.notes?.trim() || null,
      requestedAt: nowIso,
      requestedByName: actorName,
      status: 'pending',
      decidedAt: null,
      decidedByName: null,
      rejectionReason: null,
    };
    const nextList =
      existingPendingIdx >= 0
        ? existingList.map((item, idx) => (idx === existingPendingIdx ? nextEntry : item))
        : [nextEntry, ...existingList];

    await q.exec(
      `UPDATE customer_subscriptions
       SET addon_requests = ?::jsonb,
           updated_at = now()
       WHERE tenant_id = ?`,
      [JSON.stringify(nextList), targetTenantId]
    );

    await q.exec('SAVEPOINT sp_addon_req_ins').catch(() => {});
    try {
      await q.exec(
        `INSERT INTO subscription_addon_requests
          (id, tenant_id, subscription_id, feature_key, feature_label, billing_cycle, amount_minor, payment_status, payment_ref, notes, requested_by, requested_by_name, requested_at, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?::timestamptz, 'pending')
         ON CONFLICT (id) DO UPDATE SET
           billing_cycle = EXCLUDED.billing_cycle,
           amount_minor = EXCLUDED.amount_minor,
           payment_ref = EXCLUDED.payment_ref,
           notes = EXCLUDED.notes,
           requested_at = EXCLUDED.requested_at,
           updated_at = now()`,
        [
          nextEntry.id,
          targetTenantId,
          current.id,
          featureMeta.key,
          featureMeta.label,
          cycle,
          amountMinor,
          payload.paymentRef?.trim() || null,
          payload.notes?.trim() || null,
          actorId,
          actorName,
          nowIso,
        ]
      );
      await q.exec('RELEASE SAVEPOINT sp_addon_req_ins').catch(() => {});
    } catch {
      await q.exec('ROLLBACK TO SAVEPOINT sp_addon_req_ins').catch(() => {});
    }

    await q.exec(
      `INSERT INTO subscription_history
        (id, subscription_id, tenant_id, customer_user_id, action, previous_plan_id, new_plan_id, previous_status, new_status, billing_cycle, amount_minor, payment_status, payment_ref, start_date, expiry_date, performed_by, performed_by_name, notes)
       VALUES (?, ?, ?, ?, 'addon_requested', ?, ?, ?, ?, ?, ?, 'pending', ?, ?::timestamptz, ?::timestamptz, ?, ?, ?)`,
      [
        newId('subh'),
        current.id,
        targetTenantId,
        current.customerUserId ?? null,
        current.planId,
        current.planId,
        current.status,
        current.status,
        cycle,
        amountMinor,
        payload.paymentRef?.trim() || null,
        current.startDate,
        current.expiryDate,
        actorId,
        actorName,
        noteText,
      ]
    );

    await audit(q, ctx, {
      action: 'subscription.addon_requested',
      entity: 'customer_subscription',
      entityId: current.id,
      tenantId: targetTenantId,
      detail: {
        requestId: nextEntry.id,
        featureKey: featureMeta.key,
        featureLabel: featureMeta.label,
        billingCycle: cycle,
        amountMinor,
        paymentRef: payload.paymentRef?.trim() || null,
      },
    });
  });

  invalidateSubscriptionCache(targetTenantId);
  return getTenantSubscription(db, targetTenantId, { skipCache: true, includeHistory: true });
}

export async function decideCustomerAddonRequest(
  db: DB,
  ctx: Ctx,
  targetTenantId: string,
  requestId: string,
  decision: 'approve' | 'reject',
  rejectionReason?: string
): Promise<{ subscription: TenantSubscriptionInfo; request: AddonFeatureRequest }> {
  if (!targetTenantId || targetTenantId === DEVELOPER_PLATFORM_TENANT_ID) {
    throw bad('Invalid target customer business', 'VALIDATION');
  }
  await ensureAddonRequestsColumn(db);
  await ensureTenantSubscriptionRow(db, targetTenantId);
  const current = await getTenantSubscription(db, targetTenantId, { skipCache: true });

  const actorId = ctx.user?.id || null;
  const actorName = ctx.user?.name || 'Developer Admin';
  const nowIso = new Date().toISOString();
  let decidedEntry: AddonFeatureRequest | null = null;

  await db.tx(async (q) => {
    const subRow = await q.one<{ addonRequests?: unknown; addon_requests?: unknown; moduleOverrides?: unknown; module_overrides?: unknown; limitOverrides?: unknown; limit_overrides?: unknown }>(
      'SELECT addon_requests, module_overrides, limit_overrides FROM customer_subscriptions WHERE tenant_id = ? FOR UPDATE',
      [targetTenantId]
    );
    const list = normalizeAddonRequests(subRow?.addonRequests ?? subRow?.addon_requests);
    let idx = list.findIndex((r) => r.id === requestId);
    let targetReq = idx >= 0 ? list[idx] : undefined;

    if (!targetReq) {
      await q.exec('SAVEPOINT sp_addon_lookup').catch(() => {});
      try {
        const tblRow = await q.one<any>(
          'SELECT * FROM subscription_addon_requests WHERE id = ? AND tenant_id = ? LIMIT 1',
          [requestId, targetTenantId]
        );
        await q.exec('RELEASE SAVEPOINT sp_addon_lookup').catch(() => {});
        if (tblRow) {
          targetReq = normalizeAddonRequests([tblRow])[0];
        }
      } catch {
        await q.exec('ROLLBACK TO SAVEPOINT sp_addon_lookup').catch(() => {});
      }
    }
    if (!targetReq) {
      throw notFound('Add-on feature request');
    }
    if (targetReq.status !== 'pending') {
      throw bad(`This add-on request has already been ${targetReq.status}.`, 'INVALID_STATE');
    }

    const durationDays = targetReq.billingCycle === 'yearly' ? 365 : 30;
    const expiryIso = new Date(Date.now() + durationDays * 86400_000).toISOString();
    const updatedReq: AddonFeatureRequest = {
      ...targetReq,
      status: decision === 'approve' ? 'approved' : 'rejected',
      paymentStatus: decision === 'approve' ? 'paid' : 'failed',
      decidedAt: nowIso,
      decidedByName: actorName,
      rejectionReason: decision === 'reject' ? (rejectionReason?.trim() || 'Rejected by Developer') : null,
      startDate: decision === 'approve' ? nowIso : null,
      expiryDate: decision === 'approve' ? expiryIso : null,
    };
    decidedEntry = updatedReq;
    const nextList =
      idx >= 0
        ? list.map((r, i) => (i === idx ? updatedReq : r))
        : [updatedReq, ...list];

    const nextOverrides: Record<string, boolean | undefined> = { ...(current.moduleOverrides || {}) };
    const nextLimitOverrides = normalizeLimitOverrides(subRow?.limitOverrides ?? subRow?.limit_overrides ?? current.limitOverrides);
    if (decision === 'approve') {
      // Clear from module_overrides so paid time-limited add-on access is governed strictly by expiry_date > now()
      delete nextOverrides[targetReq.featureKey];
      if (!current.planFeatures?.[targetReq.featureKey]) {
        const months = targetReq.billingCycle === 'yearly' ? 12 : 1;
        nextLimitOverrides.addonValidity = {
          ...(nextLimitOverrides.addonValidity || {}),
          [targetReq.featureKey]: {
            months,
            startDate: nowIso,
            expiryDate: expiryIso,
          },
        };
      }
    }

    await q.exec(
      `UPDATE customer_subscriptions
       SET addon_requests = ?::jsonb,
           module_overrides = ?::jsonb,
           limit_overrides = ?::jsonb,
           updated_at = now()
       WHERE tenant_id = ?`,
      [JSON.stringify(nextList), JSON.stringify(nextOverrides), JSON.stringify(nextLimitOverrides), targetTenantId]
    );

    await q.exec('SAVEPOINT sp_addon_decide_tbl').catch(() => {});
    try {
      await q.exec(
        `UPDATE subscription_addon_requests
         SET status = ?,
             payment_status = ?,
             decided_by = ?,
             decided_by_name = ?,
             decided_at = ?::timestamptz,
             rejection_reason = ?,
             start_date = ?::timestamptz,
             expiry_date = ?::timestamptz,
             updated_at = now()
         WHERE id = ? AND tenant_id = ?`,
        [
          updatedReq.status,
          updatedReq.paymentStatus || (decision === 'approve' ? 'paid' : 'failed'),
          actorId,
          actorName,
          nowIso,
          updatedReq.rejectionReason || null,
          updatedReq.startDate || null,
          updatedReq.expiryDate || null,
          requestId,
          targetTenantId,
        ]
      );
      await q.exec('RELEASE SAVEPOINT sp_addon_decide_tbl').catch(() => {});
    } catch {
      await q.exec('ROLLBACK TO SAVEPOINT sp_addon_decide_tbl').catch(() => {});
    }

    const actionLabel = decision === 'approve' ? 'addon_approved' : 'addon_rejected';
    const noteText =
      decision === 'approve'
        ? `Approved & enabled add-on module "${targetReq.featureLabel}" (${targetReq.billingCycle}).`
        : `Rejected add-on request for "${targetReq.featureLabel}"${updatedReq.rejectionReason ? `: ${updatedReq.rejectionReason}` : ''}.`;

    await q.exec(
      `INSERT INTO subscription_history
        (id, subscription_id, tenant_id, customer_user_id, action, previous_plan_id, new_plan_id, previous_status, new_status, billing_cycle, amount_minor, payment_status, payment_ref, start_date, expiry_date, performed_by, performed_by_name, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::timestamptz, ?::timestamptz, ?, ?, ?)`,
      [
        newId('subh'),
        current.id,
        targetTenantId,
        current.customerUserId ?? null,
        actionLabel,
        current.planId,
        current.planId,
        current.status,
        current.status,
        targetReq.billingCycle,
        decision === 'approve' ? targetReq.amountMinor : 0,
        decision === 'approve' ? 'paid' : 'failed',
        targetReq.paymentRef || null,
        current.startDate,
        current.expiryDate,
        actorId,
        actorName,
        noteText,
      ]
    );

    await audit(q, ctx, {
      action: `subscription.${actionLabel}`,
      entity: 'customer_subscription',
      entityId: current.id,
      tenantId: targetTenantId,
      detail: {
        requestId,
        featureKey: targetReq.featureKey,
        featureLabel: targetReq.featureLabel,
        decision,
        rejectionReason: updatedReq.rejectionReason,
      },
    });
  });

  invalidateSubscriptionCache(targetTenantId);
  const subscription = await getTenantSubscription(db, targetTenantId, { skipCache: true, includeHistory: true });
  return { subscription, request: decidedEntry! };
}

export async function rechargeFeatureAddonByAdmin(
  db: DB,
  ctx: Ctx,
  targetTenantId: string,
  payload: {
    requestId?: string;
    featureKey: FeatureKey;
    billingCycle?: BillingCycle;
    startDate?: string;
    expiryDate?: string;
    paymentStatus?: 'paid' | 'pending' | 'failed' | 'trial' | 'waived' | 'expired';
    amountMinor?: number;
    paymentRef?: string;
    notes?: string;
  }
): Promise<{ subscription: TenantSubscriptionInfo; addon: AddonFeatureRequest }> {
  if (!targetTenantId || targetTenantId === DEVELOPER_PLATFORM_TENANT_ID) {
    throw bad('Invalid target customer business', 'VALIDATION');
  }
  const featureMeta = PLAN_FEATURES.find((f) => f.key === payload.featureKey);
  if (!featureMeta) {
    throw bad(`Unknown add-on feature "${payload.featureKey}"`, 'VALIDATION');
  }

  await ensureAddonRequestsColumn(db);
  await ensureTenantSubscriptionRow(db, targetTenantId);
  const current = await getTenantSubscription(db, targetTenantId, { skipCache: true });

  const cycle: BillingCycle =
    payload.billingCycle === 'yearly'
      ? 'yearly'
      : payload.billingCycle === 'custom'
      ? 'custom'
      : 'monthly';
  const payStatus = (
    ['paid', 'pending', 'failed', 'trial', 'waived', 'expired'].includes(String(payload.paymentStatus || ''))
      ? String(payload.paymentStatus)
      : 'paid'
  ) as 'paid' | 'pending' | 'failed' | 'trial' | 'waived' | 'expired';

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const startDateObj = payload.startDate && !Number.isNaN(Date.parse(payload.startDate))
    ? new Date(payload.startDate)
    : new Date(nowMs);
  const defaultDays = cycle === 'yearly' ? 365 : 30;
  const expiryDateObj = payload.expiryDate && !Number.isNaN(Date.parse(payload.expiryDate))
    ? new Date(payload.expiryDate)
    : new Date(startDateObj.getTime() + defaultDays * 86400_000);

  const startIso = startDateObj.toISOString();
  const expiryIso = expiryDateObj.toISOString();
  const isExpiringOrDisabling =
    payStatus === 'expired' ||
    payStatus === 'failed' ||
    expiryDateObj.getTime() <= nowMs;

  const nextStatus: AddonFeatureRequest['status'] =
    payStatus === 'failed'
      ? 'rejected'
      : payStatus === 'pending'
      ? 'pending'
      : 'approved';

  const amountMinor = Math.max(0, Math.round(Number(payload.amountMinor ?? 0)));
  const actorId = ctx.user?.id || null;
  const actorName = ctx.user?.name || 'Developer Admin';
  let savedEntry: AddonFeatureRequest | null = null;

  await db.tx(async (q) => {
    const subRow = await q.one<{ addonRequests?: unknown; addon_requests?: unknown; moduleOverrides?: unknown; module_overrides?: unknown; limitOverrides?: unknown; limit_overrides?: unknown }>(
      'SELECT addon_requests, module_overrides, limit_overrides FROM customer_subscriptions WHERE tenant_id = ? FOR UPDATE',
      [targetTenantId]
    );
    const existingJsonList = normalizeAddonRequests(subRow?.addonRequests ?? subRow?.addon_requests);
    let tableList: AddonFeatureRequest[] = [];
    await q.exec('SAVEPOINT sp_recharge_read').catch(() => {});
    try {
      const tblRows = await q.query<any>(
        'SELECT * FROM subscription_addon_requests WHERE tenant_id = ? ORDER BY requested_at DESC',
        [targetTenantId]
      );
      await q.exec('RELEASE SAVEPOINT sp_recharge_read').catch(() => {});
      tableList = normalizeAddonRequests(tblRows);
    } catch {
      await q.exec('ROLLBACK TO SAVEPOINT sp_recharge_read').catch(() => {});
    }

    const mergedMap = new Map<string, AddonFeatureRequest>();
    for (const r of existingJsonList) mergedMap.set(r.id, r);
    for (const r of tableList) mergedMap.set(r.id, r);

    const existingTarget = payload.requestId ? mergedMap.get(payload.requestId) : undefined;
    const entryId = existingTarget ? existingTarget.id : newId('addon');
    const updatedEntry: AddonFeatureRequest = {
      id: entryId,
      featureKey: featureMeta.key,
      featureLabel: featureMeta.label,
      billingCycle: cycle,
      amountMinor,
      paymentStatus: payStatus,
      paymentRef: payload.paymentRef !== undefined ? (payload.paymentRef?.trim() || null) : (existingTarget?.paymentRef ?? null),
      notes: payload.notes !== undefined ? (payload.notes?.trim() || null) : (existingTarget?.notes ?? null),
      requestedAt: existingTarget?.requestedAt || nowIso,
      requestedByName: existingTarget?.requestedByName || actorName,
      status: nextStatus,
      decidedAt: nextStatus === 'pending' ? null : nowIso,
      decidedByName: nextStatus === 'pending' ? null : actorName,
      rejectionReason: payStatus === 'failed' ? (payload.notes?.trim() || 'Marked failed by Developer') : null,
      startDate: startIso,
      expiryDate: expiryIso,
    };
    savedEntry = updatedEntry;
    mergedMap.set(entryId, updatedEntry);

    // If expiring or disabling, clamp any overlapping active rows for (tenantId, featureKey)
    const clampedExpiryIso = expiryDateObj.getTime() <= nowMs ? expiryIso : nowIso;
    if (isExpiringOrDisabling) {
      for (const [k, item] of mergedMap.entries()) {
        if (item.featureKey === featureMeta.key && item.status === 'approved' && k !== entryId) {
          const itemExpMs = item.expiryDate ? new Date(item.expiryDate).getTime() : Infinity;
          if (itemExpMs > new Date(clampedExpiryIso).getTime()) {
            mergedMap.set(k, {
              ...item,
              expiryDate: clampedExpiryIso,
              paymentStatus: 'expired',
            });
          }
        }
      }
    }

    const nextJsonList = Array.from(mergedMap.values()).sort(
      (a, b) => new Date(b.requestedAt).getTime() - new Date(a.requestedAt).getTime()
    );

    // Never store paid/recharged/expired time-limited add-on in module_overrides
    const nextOverrides: Record<string, boolean | undefined> = { ...(current.moduleOverrides || {}) };
    delete nextOverrides[featureMeta.key];

    const nextLimitOverrides = normalizeLimitOverrides(
      subRow?.limitOverrides ?? subRow?.limit_overrides ?? current.limitOverrides
    );
    if (isExpiringOrDisabling) {
      if (nextLimitOverrides.addonValidity) {
        delete nextLimitOverrides.addonValidity[featureMeta.key];
        if (Object.keys(nextLimitOverrides.addonValidity).length === 0) {
          delete nextLimitOverrides.addonValidity;
        }
      }
    } else if (nextStatus === 'approved') {
      const approxMonths = Math.max(
        1,
        Math.round((expiryDateObj.getTime() - startDateObj.getTime()) / (30 * 86400_000))
      );
      nextLimitOverrides.addonValidity = {
        ...(nextLimitOverrides.addonValidity || {}),
        [featureMeta.key]: {
          months: cycle === 'yearly' ? 12 : approxMonths,
          startDate: startIso,
          expiryDate: expiryIso,
        },
      };
    }

    await q.exec(
      `UPDATE customer_subscriptions
       SET addon_requests = ?::jsonb,
           module_overrides = ?::jsonb,
           limit_overrides = ?::jsonb,
           updated_at = now()
       WHERE tenant_id = ?`,
      [
        JSON.stringify(nextJsonList),
        JSON.stringify(nextOverrides),
        JSON.stringify(nextLimitOverrides),
        targetTenantId,
      ]
    );

    await q.exec('SAVEPOINT sp_recharge_tbl').catch(() => {});
    try {
      await q.exec(
        `INSERT INTO subscription_addon_requests
          (id, tenant_id, subscription_id, feature_key, feature_label, billing_cycle, amount_minor, payment_status, payment_ref, notes, requested_by, requested_by_name, requested_at, status, decided_by, decided_by_name, decided_at, rejection_reason, start_date, expiry_date)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::timestamptz, ?, ?, ?, ?::timestamptz, ?, ?::timestamptz, ?::timestamptz)
         ON CONFLICT (id) DO UPDATE SET
           billing_cycle = EXCLUDED.billing_cycle,
           amount_minor = EXCLUDED.amount_minor,
           payment_status = EXCLUDED.payment_status,
           payment_ref = EXCLUDED.payment_ref,
           notes = EXCLUDED.notes,
           status = EXCLUDED.status,
           decided_by = EXCLUDED.decided_by,
           decided_by_name = EXCLUDED.decided_by_name,
           decided_at = EXCLUDED.decided_at,
           rejection_reason = EXCLUDED.rejection_reason,
           start_date = EXCLUDED.start_date,
           expiry_date = EXCLUDED.expiry_date,
           updated_at = now()`,
        [
          updatedEntry.id,
          targetTenantId,
          current.id,
          featureMeta.key,
          featureMeta.label,
          cycle,
          amountMinor,
          payStatus,
          updatedEntry.paymentRef || null,
          updatedEntry.notes || null,
          actorId,
          updatedEntry.requestedByName || actorName,
          updatedEntry.requestedAt,
          updatedEntry.status,
          updatedEntry.decidedByName ? actorId : null,
          updatedEntry.decidedByName || null,
          updatedEntry.decidedAt || null,
          updatedEntry.rejectionReason || null,
          startIso,
          expiryIso,
        ]
      );
      if (isExpiringOrDisabling) {
        await q.exec(
          `UPDATE subscription_addon_requests
           SET expiry_date = ?::timestamptz,
               payment_status = 'expired',
               updated_at = now()
           WHERE tenant_id = ? AND feature_key = ? AND status = 'approved' AND id <> ? AND (expiry_date IS NULL OR expiry_date > ?::timestamptz)`,
          [clampedExpiryIso, targetTenantId, featureMeta.key, entryId, clampedExpiryIso]
        );
      }
      await q.exec('RELEASE SAVEPOINT sp_recharge_tbl').catch(() => {});
    } catch {
      await q.exec('ROLLBACK TO SAVEPOINT sp_recharge_tbl').catch(() => {});
    }

    const histAction = isExpiringOrDisabling ? 'addon_expired' : 'addon_purchase_approved';
    const histNote =
      payload.notes?.trim() ||
      (isExpiringOrDisabling
        ? `Add-on "${featureMeta.label}" marked ${payStatus} / expired as of ${expiryIso.slice(0, 10)}.`
        : `Add-on "${featureMeta.label}" (${cycle}) recharged/activated until ${expiryIso.slice(0, 10)}.`);

    await q.exec(
      `INSERT INTO subscription_history
        (id, subscription_id, tenant_id, customer_user_id, action, previous_plan_id, new_plan_id, previous_status, new_status, billing_cycle, amount_minor, payment_status, payment_ref, start_date, expiry_date, performed_by, performed_by_name, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::timestamptz, ?::timestamptz, ?, ?, ?)`,
      [
        newId('subh'),
        current.id,
        targetTenantId,
        current.customerUserId ?? null,
        histAction,
        current.planId,
        current.planId,
        current.status,
        current.status,
        cycle,
        amountMinor,
        payStatus === 'waived' ? 'paid' : payStatus,
        updatedEntry.paymentRef || null,
        startIso,
        expiryIso,
        actorId,
        actorName,
        histNote,
      ]
    );
  });

  invalidateSubscriptionCache(targetTenantId);
  const subscription = await getTenantSubscription(db, targetTenantId, { skipCache: true, includeHistory: true });
  return { subscription, addon: savedEntry! };
}

/**
 * Updates customer-specific module overrides isolated strictly to targetTenantId.
 * Allows two customers on the same plan to have customized enabled/disabled modules.
 */
export async function updateCustomerModuleOverrides(
  db: DB,
  ctx: Ctx,
  targetTenantId: string,
  payload: {
    moduleOverrides?: Partial<Record<FeatureKey, boolean | null>>;
    limitOverrides?: PlanLimitOverrides | null;
    resetToPlanDefaults?: boolean;
    notes?: string;
  }
): Promise<TenantSubscriptionInfo> {
  if (!targetTenantId || targetTenantId === DEVELOPER_PLATFORM_TENANT_ID) {
    throw bad('Invalid target customer business', 'VALIDATION');
  }
  const tenant = await db.one<any>('SELECT id, name FROM tenants WHERE id = ?', [targetTenantId]);
  if (!tenant) throw notFound('Customer business');

  await ensureTenantSubscriptionRow(db, targetTenantId);
  const current = await getTenantSubscription(db, targetTenantId, { skipCache: true });

  let nextOverrides: Partial<PlanFeatureMap> = {};
  if (!payload.resetToPlanDefaults) {
    const baseOverrides: Record<string, boolean | undefined> = { ...(current.moduleOverrides || {}) };
    if (payload.moduleOverrides && typeof payload.moduleOverrides === 'object') {
      for (const f of PLAN_FEATURES) {
        const incoming = (payload.moduleOverrides as Record<string, unknown>)[f.key];
        if (incoming === null) {
          delete baseOverrides[f.key];
        } else if (typeof incoming === 'boolean') {
          const planDefault = Boolean(current.planFeatures?.[f.key]);
          if (incoming === planDefault) {
            delete baseOverrides[f.key];
          } else {
            baseOverrides[f.key] = incoming;
          }
        }
      }
    }
    nextOverrides = baseOverrides as Partial<PlanFeatureMap>;
  }

  let nextLimitOverrides: PlanLimitOverrides = {};
  if (!payload.resetToPlanDefaults) {
    const baseLimits = getPlanLimits(current.planCode, current.proStoreOption);
    const mergedRaw: Record<string, unknown> = { ...(current.limitOverrides || {}) };
    if (payload.limitOverrides && typeof payload.limitOverrides === 'object') {
      for (const [k, val] of Object.entries(payload.limitOverrides)) {
        if (val === undefined) {
          delete mergedRaw[k];
        } else {
          mergedRaw[k] = val;
        }
      }
    }
    const clean = normalizeLimitOverrides(mergedRaw);
    for (const [k, val] of Object.entries(clean)) {
      if (k === 'featurePrices' || k === 'addonValidity') {
        if (!val || Object.keys(val as Record<string, unknown>).length === 0) {
          delete (clean as any)[k];
        }
        continue;
      }
      if ((baseLimits as any)[k] === val) {
        delete (clean as any)[k];
      }
    }
    if (clean.addonValidity) {
      for (const f of PLAN_FEATURES) {
        if (nextOverrides[f.key] !== true) {
          delete clean.addonValidity[f.key];
        }
      }
      if (Object.keys(clean.addonValidity).length === 0) {
        delete clean.addonValidity;
      }
    }
    nextLimitOverrides = clean;
  }

  const actorId = ctx.user?.id || null;
  const actorName = ctx.user?.name || 'Developer Admin';
  const overrideCount = Object.keys(nextOverrides).length + Object.keys(nextLimitOverrides).length;

  await db.tx(async (q) => {
    await q.exec(
      `UPDATE customer_subscriptions
       SET module_overrides = ?::jsonb,
           limit_overrides = ?::jsonb,
           updated_at = now()
       WHERE tenant_id = ?`,
      [JSON.stringify(nextOverrides), JSON.stringify(nextLimitOverrides), targetTenantId]
    );

    await q.exec(
      `INSERT INTO subscription_history
        (id, subscription_id, tenant_id, customer_user_id, action, previous_plan_id, new_plan_id, previous_status, new_status, billing_cycle, amount_minor, payment_status, start_date, expiry_date, performed_by, performed_by_name, notes)
       VALUES (?, ?, ?, ?, 'module_overrides_updated', ?, ?, ?, ?, ?, 0, ?, ?::timestamptz, ?::timestamptz, ?, ?, ?)`,
      [
        newId('subh'),
        current.id,
        targetTenantId,
        current.customerUserId ?? null,
        current.planId,
        current.planId,
        current.status,
        current.status,
        current.billingCycle,
        current.paymentStatus,
        current.startDate,
        current.expiryDate,
        actorId,
        actorName,
        payload.notes ||
          (payload.resetToPlanDefaults
            ? `Reset customer modules & limits to ${current.planName} defaults`
            : `Updated customer-specific access & limits (${overrideCount} override${overrideCount === 1 ? '' : 's'})`),
      ]
    );

    await audit(q, ctx, {
      action: 'subscription.module_overrides_updated',
      entity: 'customer_subscription',
      entityId: current.id,
      tenantId: targetTenantId,
      detail: {
        targetTenantId,
        planCode: current.planCode,
        resetToPlanDefaults: Boolean(payload.resetToPlanDefaults),
        moduleOverrides: nextOverrides,
        limitOverrides: nextLimitOverrides,
      },
    });
  });

  // Invalidate cache strictly for this single customer
  invalidateSubscriptionCache(targetTenantId);
  return getTenantSubscription(db, targetTenantId, { skipCache: true, includeHistory: true });
}

export async function manageScheduledUpgrade(
  db: DB,
  tenantId: string,
  scheduledId: string,
  payload: {
    action: 'activate_now' | 'cancel' | 'reschedule';
    scheduledStartDate?: string;
    scheduledExpiryDate?: string;
    actorId?: string | null;
    actorName?: string | null;
  }
): Promise<TenantSubscriptionInfo> {
  await db.tx(async (q) => {
    await ensureScheduledSubscriptionsTable(q);
    const row = await q.one<any>(
      `SELECT * FROM scheduled_subscriptions WHERE id = ? AND tenant_id = ? FOR UPDATE`,
      [scheduledId, tenantId]
    );
    if (!row) throw notFound('Scheduled subscription');
    const sched = mapScheduledRow(row);
    if (sched.status !== 'scheduled') {
      throw bad(`Cannot modify scheduled plan because its status is '${sched.status}'.`);
    }

    if (payload.action === 'reschedule') {
      if (!payload.scheduledStartDate || !payload.scheduledExpiryDate) {
        throw bad('scheduledStartDate and scheduledExpiryDate are required for reschedule.');
      }
      const startIso = new Date(payload.scheduledStartDate).toISOString();
      const expiryIso = new Date(payload.scheduledExpiryDate).toISOString();
      await q.exec(
        `UPDATE scheduled_subscriptions
         SET scheduled_start_date = ?::timestamptz,
             scheduled_expiry_date = ?::timestamptz,
             updated_at = now()
         WHERE id = ?`,
        [startIso, expiryIso, scheduledId]
      );
      await q.exec(
        `INSERT INTO subscription_history
          (id, subscription_id, tenant_id, action, new_plan_id, previous_status, new_status, billing_cycle, amount_minor, start_date, expiry_date, performed_by, performed_by_name, notes)
         VALUES (?, ?, ?, 'scheduled_upgrade_rescheduled', ?, 'scheduled', 'scheduled', ?, ?, ?::timestamptz, ?::timestamptz, ?, ?, ?)`,
        [
          newId('subh'),
          sched.subscriptionId || null,
          tenantId,
          sched.planId || null,
          sched.billingCycle,
          sched.amountMinor,
          startIso,
          expiryIso,
          payload.actorId || null,
          payload.actorName || 'Developer Admin',
          `Scheduled upgrade (${sched.planCode}) rescheduled to ${startIso} – ${expiryIso}.`,
        ]
      );
    } else if (payload.action === 'activate_now') {
      const durationDays = Math.max(1, sched.durationDays || (sched.billingCycle === 'yearly' ? 365 : 30));
      const startIso = new Date().toISOString();
      const expiryIso = new Date(Date.now() + durationDays * 86400_000).toISOString();

      await q.exec(
        `UPDATE tenants
         SET subscription_plan = ?,
             plan = ?,
             pro_store_option = ?,
             payment_status = 'paid',
             subscription_status = 'active',
             updated_at = now()
         WHERE id = ?`,
        [sched.planCode, sched.planCode.toLowerCase(), sched.proStoreOption, tenantId]
      );
      await q.exec(
        `UPDATE customer_subscriptions
         SET plan_id = ?,
             pro_store_option = ?,
             billing_cycle = ?,
             start_date = ?::timestamptz,
             expiry_date = ?::timestamptz,
             status = 'active',
             payment_status = 'paid',
             activated_at = now(),
             updated_at = now()
         WHERE tenant_id = ?`,
        [sched.planId, sched.proStoreOption, sched.billingCycle, startIso, expiryIso, tenantId]
      );
      await q.exec(
        `UPDATE scheduled_subscriptions
         SET status = 'active',
             activated_at = now(),
             updated_at = now()
         WHERE id = ?`,
        [scheduledId]
      );
      await q.exec(
        `INSERT INTO subscription_history
          (id, subscription_id, tenant_id, action, new_plan_id, previous_status, new_status, billing_cycle, amount_minor, payment_status, payment_ref, start_date, expiry_date, performed_by, performed_by_name, notes)
         VALUES (?, ?, ?, 'scheduled_upgrade_activated_now', ?, 'scheduled', 'active', ?, ?, 'paid', ?, ?::timestamptz, ?::timestamptz, ?, ?, ?)`,
        [
          newId('subh'),
          sched.subscriptionId || null,
          tenantId,
          sched.planId || null,
          sched.billingCycle,
          sched.amountMinor,
          sched.paymentRef || null,
          startIso,
          expiryIso,
          payload.actorId || null,
          payload.actorName || 'Developer Admin',
          `Scheduled upgrade (${sched.planCode}) activated immediately by Developer Admin.`,
        ]
      );
    } else if (payload.action === 'cancel') {
      await q.exec(
        `UPDATE scheduled_subscriptions
         SET status = 'cancelled',
             cancelled_at = now(),
             updated_at = now()
         WHERE id = ?`,
        [scheduledId]
      );
      await q.exec(
        `INSERT INTO subscription_history
          (id, subscription_id, tenant_id, action, new_plan_id, previous_status, new_status, billing_cycle, amount_minor, performed_by, performed_by_name, notes)
         VALUES (?, ?, ?, 'scheduled_upgrade_cancelled', ?, 'scheduled', 'cancelled', ?, ?, ?, ?, ?)`,
        [
          newId('subh'),
          sched.subscriptionId || null,
          tenantId,
          sched.planId || null,
          sched.billingCycle,
          sched.amountMinor,
          payload.actorId || null,
          payload.actorName || 'Developer Admin',
          `Scheduled upgrade (${sched.planCode}) cancelled by Developer Admin.`,
        ]
      );
    } else {
      throw bad('Invalid scheduled upgrade action.');
    }
  });

  invalidateSubscriptionCache(tenantId);
  return getTenantSubscription(db, tenantId, { skipCache: true, includeHistory: true });
}
