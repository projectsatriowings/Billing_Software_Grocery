// server/src/services/subscriptionService.ts
import type { DB, Queryable } from '../db/index.ts';
import type { Ctx } from '../http.ts';
import { bad, notFound } from '../http.ts';
import { hashPassword, newId } from '../security.ts';
import { audit } from '../audit.ts';
import { env } from '../env.ts';
import {
  PLAN_FEATURES,
  normalizePlanFeatures,
  type BillingCycle,
  type FeatureKey,
  type PlanFeatureMap,
  type SubscriptionHistoryEntry,
  type SubscriptionPaymentStatus,
  type SubscriptionPlan,
  type SubscriptionStatus,
  type TenantSubscriptionInfo,
} from '../../../shared/plans.ts';

// Strictly isolated per-tenant subscription cache (60s TTL, invalidated immediately on any mutation)
const tenantSubCache = new Map<string, { info: TenantSubscriptionInfo; ts: number }>();
const SUB_CACHE_TTL_MS = 60_000;

export function invalidateSubscriptionCache(tenantId?: string) {
  if (tenantId) {
    tenantSubCache.delete(tenantId);
  } else {
    tenantSubCache.clear();
  }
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
  const planFeatures = normalizePlanFeatures(row.planFeatures ?? row.plan_features, planCode);
  const moduleOverrides = normalizeModuleOverrides(row.moduleOverrides ?? row.module_overrides);
  const planActive = row.planActive !== false && row.plan_active !== false;
  const rawStatus = String(row.status || 'new') as SubscriptionStatus;
  const paymentStatus = String(row.paymentStatus ?? row.payment_status ?? 'pending') as SubscriptionPaymentStatus;
  const startDate = row.startDate ? new Date(row.startDate) : new Date();
  const expiryDate = row.expiryDate ? new Date(row.expiryDate) : new Date(Date.now() + 30 * 86400_000);
  const nowMs = Date.now();
  const isTimeExpired = expiryDate.getTime() <= nowMs;
  const isNew = rawStatus === 'new';
  const isExpired = rawStatus === 'expired' || ((rawStatus === 'active' || rawStatus === 'trial') && isTimeExpired);
  const isSuspended = rawStatus === 'suspended' || rawStatus === 'cancelled';

  let effectiveStatus: SubscriptionStatus = rawStatus;
  if (isNew) {
    effectiveStatus = 'new';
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

  let effectiveFeatures: PlanFeatureMap;
  if (!isActive) {
    effectiveFeatures = buildLockedFeatureMap();
  } else {
    const merged: PlanFeatureMap = { ...planFeatures };
    for (const f of PLAN_FEATURES) {
      if (moduleOverrides[f.key] !== undefined) {
        merged[f.key] = Boolean(moduleOverrides[f.key]);
      }
    }
    effectiveFeatures = merged;
  }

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
    effectiveFeatures,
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
  opts?: { customerUserId?: string | null; activatedBy?: string | null; activatedByName?: string | null; defaultPlanCode?: string; status?: SubscriptionStatus; paymentStatus?: SubscriptionPaymentStatus; days?: number }
): Promise<void> {
  if (!tenantId || tenantId === DEVELOPER_PLATFORM_TENANT_ID) return;
  const existing = await q.one('SELECT id FROM customer_subscriptions WHERE tenant_id = ?', [tenantId]);
  if (existing) return;

  const targetCode = (opts?.defaultPlanCode || 'STANDARD').toUpperCase();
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
      (id, tenant_id, customer_user_id, plan_id, billing_cycle, start_date, expiry_date, status, payment_status, activated_by, activated_by_name, activated_at, notes)
     VALUES (?, ?, ?, ?, 'monthly', now(), ?::timestamptz, ?, ?, ?, ?, now(), ?)
     ON CONFLICT (tenant_id) DO NOTHING`,
    [
      subId,
      tenantId,
      customerUserId,
      plan.id,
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

  await q.exec('UPDATE tenants SET plan = ? WHERE id = ?', [String(plan.code).toLowerCase(), tenantId]).catch(() => {});
}

const SUB_SELECT_SQL = `
  SELECT cs.*,
         t.name AS tenant_name,
         t.phone,
         t.created_at AS registered_at,
         COALESCE(u.name, 'Business Owner') AS customer_name,
         COALESCE(u.email, t.owner_email) AS customer_email,
         sp.code AS plan_code,
         sp.name AS plan_name,
         sp.description AS plan_description,
         sp.features AS plan_features,
         sp.active AS plan_active,
         sp.monthly_price_minor,
         sp.yearly_price_minor,
         sp.duration_days
  FROM customer_subscriptions cs
  JOIN tenants t ON t.id = cs.tenant_id
  JOIN subscription_plans sp ON sp.id = cs.plan_id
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
      // Check wall-clock expiry even on cache hit
      if (!(cached.info.isActive && new Date(cached.info.expiryDate).getTime() <= Date.now())) {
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
            t.created_at AS registered_at,
            COALESCE(u.name, 'Business Owner') AS customer_name,
            COALESCE(u.email, t.owner_email) AS customer_email,
            sp.code AS plan_code,
            sp.name AS plan_name,
            sp.description AS plan_description,
            sp.features AS plan_features,
            sp.active AS plan_active,
            sp.monthly_price_minor,
            sp.yearly_price_minor,
            sp.duration_days,
            (SELECT count(*)::int FROM users ux WHERE ux.tenant_id = t.id AND ux.deleted_at IS NULL) AS users_count,
            (SELECT count(*)::int FROM branches bx WHERE bx.tenant_id = t.id AND bx.deleted_at IS NULL) AS branches_count
     FROM customer_subscriptions cs
     JOIN tenants t ON t.id = cs.tenant_id
     JOIN subscription_plans sp ON sp.id = cs.plan_id
     LEFT JOIN users u ON u.id = COALESCE(
       cs.customer_user_id,
       (SELECT u2.id FROM users u2 WHERE u2.tenant_id = t.id AND u2.role = 'owner' ORDER BY u2.created_at ASC LIMIT 1)
     )
     WHERE t.id <> ?
     ORDER BY t.created_at DESC`,
    [DEVELOPER_PLATFORM_TENANT_ID]
  );

  let list = rows.map((row) => ({
    ...computeSubscriptionInfo(row),
    businessType: row.businessType ?? row.business_type,
    phone: row.phone ?? null,
    gstin: row.gstin ?? null,
    usersCount: Number(row.usersCount ?? row.users_count ?? 0),
    branchesCount: Number(row.branchesCount ?? row.branches_count ?? 0),
  }));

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
    list = list.filter((item) => item.effectiveStatus === statusFilter);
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
    if (!payload.startDate && (current.isExpired || current.effectiveStatus === 'new' || current.effectiveStatus === 'trial' || payload.action === 'activate' || payload.action === 'convert_to_paid')) {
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
    } else if (nextPaymentStatus === 'paid' && current.effectiveStatus === 'new') {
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
           billing_cycle = ?,
           start_date = ?::timestamptz,
           expiry_date = ?::timestamptz,
           status = ?,
           payment_status = ?,
           activated_by = CASE WHEN ? THEN ? ELSE activated_by END,
           activated_by_name = CASE WHEN ? THEN ? ELSE activated_by_name END,
           activated_at = CASE WHEN ? THEN now() ELSE activated_at END,
           notes = COALESCE(?, notes),
           updated_at = now()
       WHERE tenant_id = ?`,
      [
        targetPlan.id,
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

    await q.exec('UPDATE tenants SET plan = ? WHERE id = ?', [targetPlan.code.toLowerCase(), targetTenantId]);

    await audit(q, ctx, {
      action: `subscription.${actionLabel}`,
      entity: 'customer_subscription',
      entityId: current.id,
      tenantId: targetTenantId,
      detail: {
        targetTenantId,
        previousPlan: current.planCode,
        newPlan: targetPlan.code,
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

  return getTenantSubscription(db, targetTenantId, { skipCache: true, includeHistory: true });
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
  if (!payload.resetToPlanDefaults && payload.moduleOverrides && typeof payload.moduleOverrides === 'object') {
    const baseOverrides: Record<string, boolean | undefined> = { ...(current.moduleOverrides || {}) };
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
    nextOverrides = baseOverrides as Partial<PlanFeatureMap>;
  }

  const actorId = ctx.user?.id || null;
  const actorName = ctx.user?.name || 'Developer Admin';
  const overrideCount = Object.keys(nextOverrides).length;

  await db.tx(async (q) => {
    await q.exec(
      `UPDATE customer_subscriptions
       SET module_overrides = ?::jsonb,
           updated_at = now()
       WHERE tenant_id = ?`,
      [JSON.stringify(nextOverrides), targetTenantId]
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
            ? `Reset customer modules to ${current.planName} defaults`
            : `Updated customer-specific module permissions (${overrideCount} override${overrideCount === 1 ? '' : 's'})`),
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
      },
    });
  });

  // Invalidate cache strictly for this single customer
  invalidateSubscriptionCache(targetTenantId);
  return getTenantSubscription(db, targetTenantId, { skipCache: true, includeHistory: true });
}
