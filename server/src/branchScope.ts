import type { Queryable } from './db/index.ts';
import type { Ctx } from './http.ts';
import { bad, unauthorized } from './http.ts';
import { newId } from './security.ts';
import { getSubscriptionLimits } from '../../shared/plans.ts';
import { getTenantSubscription } from './services/subscriptionService.ts';

export interface BranchScope {
  branchId: string | null;
  isSuperAdminAll: boolean;
}

/**
 * Returns true when multi-branch mode is enabled for the current tenant:
 * - Pro / Premium plans (`allowBranchCreation === true` or `maxBranches > 1` / `null`)
 * - Or explicitly enabled via Developer `limit_overrides`
 * Returns false for single-shop plans (e.g. Standard without developer multi-branch override).
 */
export async function isMultiBranchEnabled(ctx: Ctx): Promise<boolean> {
  if (!ctx.user) return false;
  if (ctx.user.role === 'developer') return true;
  try {
    const sub = await getTenantSubscription(ctx.masterDb ?? ctx.db, ctx.user.tenantId);
    const limits = sub.limits ?? getSubscriptionLimits(sub);
    return Boolean(limits.allowBranchCreation || limits.maxBranches === null || limits.maxBranches > 1);
  } catch {
    const row = await ctx.db.one<{ cnt: number }>(
      'SELECT COUNT(*)::int AS cnt FROM branches WHERE tenant_id = ? AND deleted_at IS NULL',
      [ctx.user.tenantId],
    ).catch(() => null);
    return Number(row?.cnt ?? 0) > 1;
  }
}

/**
 * Resolves the active branch scope for the current request.
 * - Single-shop tenants (multi-branch disabled):
 *     - Always returns { branchId: null, isSuperAdminAll: true } for all roles so every query
 *       operates across the shop without requiring or filtering by branch ID.
 * - Multi-branch enabled (Pro / Premium / Developer override):
 *     - Super Admin (owner):
 *         - If query param 'branch' / 'branchId' / 'branchCode' or header 'x-branch-id' is 'all' or empty:
 *           returns { branchId: null, isSuperAdminAll: true }
 *         - If specific branch ID or Code is provided:
 *           resolves to canonical branch ID and returns { branchId, isSuperAdminAll: false }
 *     - Non-Super-Admin (manager, cashier, accountant, etc.):
 *         - Strictly scoped to their assigned user.branchId or user.assignedLocation:
 *           returns { branchId: canonicalBranchId, isSuperAdminAll: false }
 *         - If user has no branch linked, throws 400 NO_BRANCH error.
 */
export async function resolveBranchScope(ctx: Ctx): Promise<BranchScope> {
  if (!ctx.user) throw unauthorized();

  const multiBranch = await isMultiBranchEnabled(ctx);
  if (!multiBranch) {
    return {
      branchId: null,
      isSuperAdminAll: true,
    };
  }

  const user = ctx.user;
  const isSuperAdmin = user.role === 'owner' || String(user.role).toUpperCase() === 'SUPER_ADMIN';

  if (!isSuperAdmin) {
    const rawBranch = user.branchId || user.assignedLocation;
    if (!rawBranch) {
      throw bad("Your account isn't linked to a branch. Contact your admin.", 'NO_BRANCH');
    }
    const br = await ctx.db.one<{ id: string }>(
      'SELECT id FROM branches WHERE tenant_id = ? AND (id = ? OR UPPER(code) = UPPER(?)) AND (deleted_at IS NULL OR active = true) LIMIT 1',
      [user.tenantId, rawBranch, rawBranch],
    );
    return {
      branchId: br?.id ?? rawBranch,
      isSuperAdminAll: false,
    };
  }

  // Super Admin view
  const rawParam = (
    (ctx.query?.branch as string) ||
    (ctx.query?.branchId as string) ||
    (ctx.query?.branchCode as string) ||
    (ctx.req?.headers?.['x-branch-id'] as string) ||
    ''
  ).trim();

  if (!rawParam || rawParam.toLowerCase() === 'all' || ['true', 'false', 'undefined', 'null'].includes(rawParam.toLowerCase())) {
    return {
      branchId: null,
      isSuperAdminAll: true,
    };
  }

  // If rawParam is a branch code (e.g. 'MAIN', 'SKS_POR', 'SKS_TNAGAR'), resolve to canonical branch ID
  const br = await ctx.db.one<{ id: string }>(
    'SELECT id FROM branches WHERE tenant_id = ? AND (id = ? OR UPPER(code) = UPPER(?)) AND (deleted_at IS NULL OR active = true) LIMIT 1',
    [user.tenantId, rawParam, rawParam],
  );

  return {
    branchId: br?.id ?? rawParam,
    isSuperAdminAll: false,
  };
}

/**
 * Ensures the tenant has at least one branch row (creating MAIN from tenant metadata if empty)
 * and returns the canonical primary branch ID.
 */
export async function ensureDefaultBranchId(db: Queryable, tenantId: string): Promise<string | null> {
  const existing = await db.one<{ id: string }>(
    `SELECT id FROM branches
     WHERE tenant_id = ? AND deleted_at IS NULL
     ORDER BY (UPPER(code) = 'MAIN') DESC, active DESC, created_at ASC
     LIMIT 1`,
    [tenantId],
  );
  if (existing?.id) return existing.id;

  const tenant = await db.one<any>(
    'SELECT locations, name, address, phone FROM tenants WHERE id = ? LIMIT 1',
    [tenantId],
  );
  if (!tenant) return null;

  let locations: string[] = ['MAIN'];
  if (Array.isArray(tenant.locations) && tenant.locations.length > 0) {
    locations = tenant.locations;
  } else if (typeof tenant.locations === 'string') {
    try {
      const parsed = JSON.parse(tenant.locations);
      if (Array.isArray(parsed) && parsed.length > 0) locations = parsed;
    } catch {
      /* fallback to ['MAIN'] */
    }
  }

  for (const loc of locations) {
    const code = String(loc || 'MAIN').trim().toUpperCase() || 'MAIN';
    await db.exec(
      `INSERT INTO branches (id, tenant_id, code, name, address, phone, active, counters)
       VALUES (?, ?, ?, ?, ?, ?, TRUE, '["COUNTER-1"]')
       ON CONFLICT (tenant_id, code) DO NOTHING`,
      [newId('br'), tenantId, code, `${tenant.name || 'Main'} (${code})`, tenant.address || null, tenant.phone || null],
    );
  }

  const created = await db.one<{ id: string }>(
    `SELECT id FROM branches
     WHERE tenant_id = ? AND deleted_at IS NULL
     ORDER BY (UPPER(code) = 'MAIN') DESC, active DESC, created_at ASC
     LIMIT 1`,
    [tenantId],
  );
  return created?.id ?? null;
}

/**
 * Resolves a concrete canonical branch ID for write operations (creating categories, items, parties, etc.).
 * - Non-Super-Admin users remain strictly locked to their assigned branch via resolveBranchScope().
 * - Single-shop owners or Super Admins in "all branches" view automatically resolve to their
 *   MAIN / first active branch (auto-creating MAIN if the tenant has no branches yet).
 */
export async function resolveWriteBranchId(ctx: Ctx, explicitBranch?: unknown): Promise<string | null> {
  const multiBranch = await isMultiBranchEnabled(ctx);
  const tenantId = ctx.user!.tenantId;
  if (!multiBranch) {
    return ensureDefaultBranchId(ctx.db, tenantId);
  }

  const scope = await resolveBranchScope(ctx);
  const isSuperAdmin = ctx.user!.role === 'owner' || String(ctx.user!.role).toUpperCase() === 'SUPER_ADMIN';

  if (!isSuperAdmin) {
    return scope.branchId;
  }

  const rawExplicit = explicitBranch != null ? String(explicitBranch).trim() : '';
  const candidate =
    rawExplicit && !['all', 'undefined', 'null'].includes(rawExplicit.toLowerCase())
      ? rawExplicit
      : (scope.branchId || '');

  if (candidate) {
    const br = await ctx.db.one<{ id: string }>(
      `SELECT id FROM branches
       WHERE tenant_id = ? AND (id = ? OR UPPER(code) = UPPER(?)) AND deleted_at IS NULL
       LIMIT 1`,
      [tenantId, candidate, candidate],
    );
    if (br?.id) return br.id;
  }

  return ensureDefaultBranchId(ctx.db, tenantId);
}
