import { getTenantPlanLimits, requireUser } from '../auth.ts';
import { ensureDefaultBranchId, isMultiBranchEnabled } from '../branchScope.ts';
import { audit } from '../audit.ts';
import { bad, conflict, forbidden, HttpError, notFound, V, type Router, type Ctx } from '../http.ts';
import { hashPassword, newId, verifyPassword } from '../security.ts';
import { parseEmail } from '../shopFields.ts';
import { j, type DB } from '../db/index.ts';
import { removeUserFromDirectory, syncUserToDirectory } from '../db/tenantManager.ts';
import { enqueueUserEmail, getOwnerEmailForTenant, enqueueDeletionAlertEmail } from '../services/mailer.ts';
import { invalidateTodayDashboardCache } from './dashboard.ts';

/**
 * Resolves the logged-in Store Manager's branch strictly from their session/record.
 * Throws 403 NO_BRANCH if no branch is assigned.
 */
export async function requireStoreManagerBranch(ctx: Ctx): Promise<any> {
  requireUser(ctx);
  const user = ctx.user!;
  const role = user.role;

  if (role !== 'manager' && role !== 'owner' && (role as string) !== 'super_admin') {
    throw new HttpError(403, 'FORBIDDEN', 'Access denied. Only Store Managers can access this module.');
  }

  const tenantId = user.tenantId;

  // 1. Direct branchId on user
  if (user.branchId) {
    const br = await ctx.db.one<any>(
      'SELECT id, tenant_id, code, name, active, counters, manager_id FROM branches WHERE id = ? AND tenant_id = ? AND deleted_at IS NULL',
      [user.branchId, tenantId],
    );
    if (br) return br;
  }

  // 2. Lookup by manager_id
  const brByMgr = await ctx.db.one<any>(
    'SELECT id, tenant_id, code, name, active, counters, manager_id FROM branches WHERE manager_id = ? AND tenant_id = ? AND deleted_at IS NULL',
    [user.id, tenantId],
  );
  if (brByMgr) return brByMgr;

  // 3. Lookup by assignedLocation code
  if (user.assignedLocation) {
    const brByCode = await ctx.db.one<any>(
      'SELECT id, tenant_id, code, name, active, counters, manager_id FROM branches WHERE code = ? AND tenant_id = ? AND deleted_at IS NULL',
      [user.assignedLocation, tenantId],
    );
    if (brByCode) return brByCode;
  }

  // 4. If super admin / owner, or single-shop tenant, allow optional query parameter or pick first active branch
  const multiBranch = await isMultiBranchEnabled(ctx);
  if (role === 'owner' || (role as string) === 'super_admin' || !multiBranch) {
    if (ctx.query.branchId) {
      const qBr = await ctx.db.one<any>(
        'SELECT id, tenant_id, code, name, active, counters, manager_id FROM branches WHERE id = ? AND tenant_id = ? AND deleted_at IS NULL',
        [ctx.query.branchId, tenantId],
      );
      if (qBr) return qBr;
    }
    const defaultId = await ensureDefaultBranchId(ctx.db, tenantId);
    if (defaultId) {
      const anyBr = await ctx.db.one<any>(
        'SELECT id, tenant_id, code, name, active, counters, manager_id FROM branches WHERE id = ? AND tenant_id = ? AND deleted_at IS NULL LIMIT 1',
        [defaultId, tenantId],
      );
      if (anyBr) return anyBr;
    }
  }

  // Manager has no branch assigned!
  throw new HttpError(403, 'NO_BRANCH', 'Waiting for branch assignment — contact your admin.');
}

/** Username format validation: 4-20 chars, a-z 0-9 . _ , cannot start/end with . or _ */
export function validateUsernameFormat(username: string): string | null {
  const u = username.trim().toLowerCase();
  if (u.length < 4 || u.length > 20) {
    return 'Use 4–20 letters, numbers, dot or underscore (not at the start or end).';
  }
  if (!/^[a-z0-9._]+$/.test(u)) {
    return 'Use 4–20 letters, numbers, dot or underscore (not at the start or end).';
  }
  if (u.startsWith('.') || u.startsWith('_') || u.endsWith('.') || u.endsWith('_')) {
    return 'Use 4–20 letters, numbers, dot or underscore (not at the start or end).';
  }
  return null;
}

/** Password strength validation: min 8 chars, at least one number, at least 3 of 4 rules met */
export function validatePasswordRules(pw: string): string | null {
  if (!pw || pw.length < 8) return 'Password must be at least 8 characters.';
  const hasUpper = /[A-Z]/.test(pw);
  const hasLower = /[a-z]/.test(pw);
  const hasNumber = /[0-9]/.test(pw);
  const hasSymbol = /[#@!$%&*]/.test(pw);

  if (!hasNumber) return 'Password must contain at least one number.';

  let score = 0;
  if (pw.length >= 8) score++;
  if (hasUpper && hasLower) score++;
  if (hasNumber) score++;
  if (hasSymbol) score++;

  if (score < 3) {
    return 'Password must satisfy at least 3 checklist requirements.';
  }
  return null;
}

/** Generates a strong 12-char password matching the spec */
export function generateStrongPassword(): string {
  const uppers = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lowers = 'abcdefghijkmnopqrstuvwxyz';
  const digits = '23456789';
  const symbols = '#@!$%&*';
  const all = uppers + lowers + digits + symbols;

  let pwd = '';
  pwd += uppers[Math.floor(Math.random() * uppers.length)];
  pwd += lowers[Math.floor(Math.random() * lowers.length)];
  pwd += digits[Math.floor(Math.random() * digits.length)];
  pwd += symbols[Math.floor(Math.random() * symbols.length)];

  while (pwd.length < 12) {
    pwd += all[Math.floor(Math.random() * all.length)];
  }

  return pwd.split('').sort(() => 0.5 - Math.random()).join('');
}

export function registerBranchUsers(r: Router) {
  // -------------------------------------------------------------------------
  // 1. SUMMARY METRICS FOR STORE MANAGER'S BRANCH
  // -------------------------------------------------------------------------
  r.get('/api/branch/users/summary', async (ctx) => {
    ctx.res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    const branch = await requireStoreManagerBranch(ctx);
    const tenantId = ctx.user!.tenantId;

    // Counters count in this branch
    const counters = await ctx.db.query<{ id: string; status: string }>(
      'SELECT id, status FROM counters WHERE tenant_id = ? AND branch_id = ?',
      [tenantId, branch.id],
    );
    const counterTotal = counters.length;
    const counterActive = counters.filter((c) => c.status === 'ACTIVE').length;
    const counterDisabled = counterTotal - counterActive;

    // Cashiers in this branch
    const cashiers = await ctx.db.query<{ id: string; status: string; counter_id: string | null }>(
      `SELECT id, status, counter_id FROM users WHERE tenant_id = ? AND branch_id = ? AND role = 'cashier' AND deleted_at IS NULL`,
      [tenantId, branch.id],
    );
    const cashierTotal = cashiers.length;
    const cashierActive = cashiers.filter((c) => c.status === 'ACTIVE').length;
    const cashierInvited = cashiers.filter((c) => c.status === 'INVITED').length;

    // Counters without cashier (no cashier has this counter set as default counter_id)
    const defaultCounterIds = new Set(cashiers.map((c: any) => c.counterId || c.counter_id).filter(Boolean));
    const countersWithoutCashier = counters.filter((c) => !defaultCounterIds.has(c.id)).length;

    return {
      branch: {
        id: branch.id,
        name: branch.name,
        code: branch.code,
        active: Boolean(branch.active),
      },
      counters: {
        total: counterTotal,
        active: counterActive,
        disabled: counterDisabled,
      },
      cashiers: {
        total: cashierTotal,
        active: cashierActive,
        invited: cashierInvited,
      },
      countersWithoutCashier,
    };
  });

  // -------------------------------------------------------------------------
  // 2. NEXT COUNTER CODE & SUGGESTED USERNAME
  // -------------------------------------------------------------------------
  r.get('/api/branch/counters/next-code', async (ctx) => {
    const branch = await requireStoreManagerBranch(ctx);
    const tenantId = ctx.user!.tenantId;

    const prefix = branch.code.includes('_') ? branch.code.split('_')[1] : branch.code;
    const shortPrefix = prefix.toUpperCase();

    // Query existing codes in this branch
    const rows = await ctx.db.query<{ code: string }>(
      'SELECT code FROM counters WHERE tenant_id = ? AND branch_id = ?',
      [tenantId, branch.id],
    );

    let maxNum = 0;
    const regex = new RegExp(`^${shortPrefix}-C0*([0-9]+)$`, 'i');
    for (const row of rows) {
      const match = row.code.match(regex);
      if (match) {
        const n = parseInt(match[1], 10);
        if (!isNaN(n) && n > maxNum) maxNum = n;
      }
    }

    const nextNum = maxNum + 1;
    const padded = nextNum < 10 ? `0${nextNum}` : `${nextNum}`;
    const code = `${shortPrefix}-C${padded}`;
    const suggestedUsername = `sks_${shortPrefix.toLowerCase()}_c${nextNum}`;

    return {
      code,
      suggestedUsername,
      prefix: shortPrefix,
    };
  });

  // -------------------------------------------------------------------------
  // 3. GET COUNTERS (Scoped to manager's branch)
  // -------------------------------------------------------------------------
  r.get('/api/branch/counters', async (ctx) => {
    ctx.res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    const branch = await requireStoreManagerBranch(ctx);
    const tenantId = ctx.user!.tenantId;

    const { limits, isDeveloper } = await getTenantPlanLimits(ctx);
    const allowManagerCounter = isDeveloper || (limits.allowBranchCreation && limits.maxManagers !== 0);

    const search = ctx.query.search ? String(ctx.query.search).trim().toLowerCase() : '';
    const status = ctx.query.status ? String(ctx.query.status).trim().toUpperCase() : '';

    const counterRows = await ctx.db.query<any>(
      `SELECT c.id, c.name, c.code, c.status, c.created_at
       FROM counters c
       WHERE c.tenant_id = ? AND c.branch_id = ?
         ${!allowManagerCounter ? "AND upper(c.code) NOT LIKE '%-MGR' AND lower(c.name) NOT LIKE 'manager counter%'" : ''}
       ORDER BY c.code ASC`,
      [tenantId, branch.id],
    );

    let counters = counterRows.map((r) => ({
      id: r.id,
      name: r.name,
      code: r.code,
      status: (r.status as 'ACTIVE' | 'DISABLED') || 'ACTIVE',
      createdAt: r.created_at || r.createdAt,
    }));

    if (search) {
      counters = counters.filter((c) => {
        const mName = c.name.toLowerCase().includes(search);
        const mCode = c.code.toLowerCase().includes(search);
        return mName || mCode;
      });
    }

    if (status && status !== 'ALL') {
      counters = counters.filter((c) => c.status === status);
    }

    return { counters };
  });

  // -------------------------------------------------------------------------
  // 4. CREATE COUNTER (Scoped to manager's branch - Name & Code only)
  // -------------------------------------------------------------------------
  r.post('/api/branch/counters', async (ctx) => {
    const branch = await requireStoreManagerBranch(ctx);
    const tenantId = ctx.user!.tenantId;
    const b = ctx.body ?? {};

    const { subscription, limits, isDeveloper } = await getTenantPlanLimits(ctx);
    if (!isDeveloper) {
      if (limits.maxCountersTotal !== null) {
        const cntRow = await ctx.db.one<{ cnt: number }>(
          "SELECT count(*)::int AS cnt FROM counters WHERE tenant_id = ? AND upper(code) <> 'ADMIN-POS' AND upper(code) NOT LIKE '%-MGR'",
          [tenantId]
        );
        const totalCounters = Number(cntRow?.cnt ?? 0);
        if (totalCounters >= limits.maxCountersTotal) {
          throw forbidden(
            `Upgrade Plan: Standard plan allows up to ${limits.maxCountersTotal} billing counters. Upgrade Plan to create more counters.`,
            'PLAN_LIMIT_REACHED',
            { upgradeRequired: true, recommendedPlan: 'PRO', currentPlan: subscription.planCode, limitType: 'counters', maxAllowed: limits.maxCountersTotal, currentCount: totalCounters }
          );
        }
      } else if (limits.maxCountersPerBranch !== null) {
        const cntRow = await ctx.db.one<{ cnt: number }>(
          "SELECT count(*)::int AS cnt FROM counters WHERE tenant_id = ? AND branch_id = ? AND upper(code) <> 'ADMIN-POS' AND upper(code) NOT LIKE '%-MGR'",
          [tenantId, branch.id]
        );
        const branchCounters = Number(cntRow?.cnt ?? 0);
        if (branchCounters >= limits.maxCountersPerBranch) {
          throw forbidden(
            `Upgrade Plan: Your ${subscription.planName}${limits.proStoreOption ? ` (${limits.proStoreOption} Stores)` : ''} plan allows up to ${limits.maxCountersPerBranch} counters per branch. Upgrade Plan to add more counters.`,
            'PLAN_LIMIT_REACHED',
            { upgradeRequired: true, recommendedPlan: 'PREMIUM', currentPlan: subscription.planCode, limitType: 'counters', maxAllowed: limits.maxCountersPerBranch, currentCount: branchCounters }
          );
        }
      }
    }

    const name = V.str(b.name, 'Counter name', { required: true, max: 80 }).trim();
    if (name.length < 2) throw bad('Counter name must be at least 2 characters.', 'VALIDATION');

    const code = V.str(b.code, 'Counter code', { required: true, max: 20 }).trim().toUpperCase();
    if (!/^[A-Z0-9-]+$/.test(code) || code.length < 2 || code.length > 20) {
      throw bad('Counter code must be uppercase letters, numbers or hyphens.', 'INVALID_CODE');
    }

    // Check code uniqueness within this branch
    const dupCode = await ctx.db.one(
      'SELECT id FROM counters WHERE tenant_id = ? AND branch_id = ? AND upper(code) = ?',
      [tenantId, branch.id, code],
    );
    if (dupCode) {
      throw conflict('A counter with this code already exists in your branch.', 'CODE_TAKEN');
    }

    // Check name uniqueness within this branch
    const dupName = await ctx.db.one(
      'SELECT id FROM counters WHERE tenant_id = ? AND branch_id = ? AND lower(name) = lower(?)',
      [tenantId, branch.id, name],
    );
    if (dupName) {
      throw conflict('A counter with this name already exists in your branch.', 'NAME_TAKEN');
    }

    const counterId = newId('cnt');

    await ctx.db.tx(async (q) => {
      await q.exec(
        `INSERT INTO counters (id, tenant_id, branch_id, name, code, status, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'ACTIVE', ?, now(), now())`,
        [counterId, tenantId, branch.id, name, code, ctx.user!.id],
      );

      // Keep branch.counters JSON array in sync
      const brRow = await q.one<any>('SELECT counters FROM branches WHERE id = ?', [branch.id]);
      let cntList: string[] = [];
      try {
        cntList = Array.isArray(brRow?.counters) ? brRow.counters : JSON.parse(brRow?.counters || '[]');
      } catch {
        cntList = [];
      }
      if (!cntList.includes(code)) {
        cntList.push(code);
        await q.exec('UPDATE branches SET counters = ?::jsonb WHERE id = ?', [j(cntList), branch.id]);
      }

      await audit(q, ctx, {
        action: 'counter.create',
        entity: 'counter',
        entityId: counterId,
        detail: { name, code, branchId: branch.id },
      });
    });

    invalidateTodayDashboardCache(tenantId);

    return {
      ok: true,
      id: counterId,
      name,
      code,
      status: 'ACTIVE',
    };
  });

  // -------------------------------------------------------------------------
  // 5. EDIT COUNTER / TOGGLE STATUS (Scoped to manager's branch)
  // -------------------------------------------------------------------------
  r.patch('/api/branch/counters/:id', async (ctx) => {
    const branch = await requireStoreManagerBranch(ctx);
    const tenantId = ctx.user!.tenantId;
    const counterId = ctx.params.id;
    const b = ctx.body ?? {};

    const existing = await ctx.db.one<any>(
      'SELECT * FROM counters WHERE id = ? AND tenant_id = ? AND branch_id = ?',
      [counterId, tenantId, branch.id],
    );
    if (!existing) throw notFound('Counter');

    const name = b.name !== undefined ? V.str(b.name, 'Counter name', { required: true, max: 80 }).trim() : existing.name;
    const code = b.code !== undefined ? V.str(b.code, 'Counter code', { required: true, max: 20 }).trim().toUpperCase() : existing.code;
    const rawStatus = b.status !== undefined ? String(b.status).trim().toUpperCase() : undefined;
    const status = rawStatus === 'ACTIVE' || rawStatus === 'DISABLED' ? rawStatus : existing.status;

    if (code !== existing.code) {
      if (!/^[A-Z0-9-]+$/.test(code) || code.length < 2 || code.length > 20) {
        throw bad('Counter code must be uppercase letters, numbers or hyphens.', 'INVALID_CODE');
      }
      const dup = await ctx.db.one(
        'SELECT id FROM counters WHERE tenant_id = ? AND branch_id = ? AND upper(code) = ? AND id != ?',
        [tenantId, branch.id, code, counterId],
      );
      if (dup) throw conflict('A counter with this code already exists in your branch.', 'CODE_TAKEN');
    }

    if (name !== existing.name) {
      const dupName = await ctx.db.one(
        'SELECT id FROM counters WHERE tenant_id = ? AND branch_id = ? AND lower(name) = lower(?) AND id != ?',
        [tenantId, branch.id, name, counterId],
      );
      if (dupName) throw conflict('A counter with this name already exists in your branch.', 'NAME_TAKEN');
    }

    await ctx.db.tx(async (q) => {
      await q.exec(
        'UPDATE counters SET name = ?, code = ?, status = ?, updated_at = now() WHERE id = ?',
        [name, code, status, counterId],
      );

      await audit(q, ctx, {
        action: 'counter.update',
        entity: 'counter',
        entityId: counterId,
        detail: { name, code, status },
      });
    });

    invalidateTodayDashboardCache(tenantId);

    return { ok: true, id: counterId, name, code, status };
  });

  r.patch('/api/branch/counters/:id/status', async (ctx) => {
    const branch = await requireStoreManagerBranch(ctx);
    const tenantId = ctx.user!.tenantId;
    const counterId = ctx.params.id;
    const rawStatus = V.str(ctx.body?.status, 'Status', { required: true }).trim().toUpperCase();
    if (rawStatus !== 'ACTIVE' && rawStatus !== 'DISABLED') {
      throw bad('Status must be ACTIVE or DISABLED', 'VALIDATION');
    }

    const counter = await ctx.db.one<any>(
      'SELECT id, name, code FROM counters WHERE id = ? AND tenant_id = ? AND branch_id = ?',
      [counterId, tenantId, branch.id],
    );
    if (!counter) throw notFound('Counter');

    await ctx.db.tx(async (q) => {
      await q.exec('UPDATE counters SET status = ?, updated_at = now() WHERE id = ?', [rawStatus, counterId]);
      await audit(q, ctx, {
        action: rawStatus === 'ACTIVE' ? 'counter.enable' : 'counter.disable',
        entity: 'counter',
        entityId: counterId,
        detail: { name: counter.name, status: rawStatus },
      });
    });

    invalidateTodayDashboardCache(tenantId);

    return { ok: true, id: counterId, status: rawStatus };
  });

  // -------------------------------------------------------------------------
  // 6. GET CASHIERS (Scoped to manager's branch)
  // -------------------------------------------------------------------------
  r.get('/api/branch/cashiers', async (ctx) => {
    ctx.res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    const branch = await requireStoreManagerBranch(ctx);
    const tenantId = ctx.user!.tenantId;

    const search = ctx.query.search ? String(ctx.query.search).trim().toLowerCase() : '';
    const status = ctx.query.status ? String(ctx.query.status).trim().toUpperCase() : '';

    const rows = await ctx.db.query<any>(
      `SELECT u.id, u.name, u.username, u.email, u.phone, u.status, u.last_login_at, u.created_at,
              c.id AS counter_id, c.name AS counter_name, c.code AS counter_code,
              el.status AS last_email_status, el.error_message AS last_email_error, el.sent_at AS last_email_sent_at
       FROM users u
       LEFT JOIN counters c ON c.id = u.counter_id
       LEFT JOIN LATERAL (
         SELECT status, error_message, sent_at
         FROM email_logs
         WHERE user_id = u.id
         ORDER BY created_at DESC
         LIMIT 1
       ) el ON true
       WHERE u.tenant_id = ? AND u.branch_id = ? AND u.role = 'cashier' AND u.deleted_at IS NULL
       ORDER BY u.name ASC`,
      [tenantId, branch.id],
    );

    let cashiers = rows.map((r: any) => {
      const cntId = r.counterId || r.counter_id;
      const cntName = r.counterName || r.counter_name;
      const cntCode = r.counterCode || r.counter_code;
      return {
        id: r.id,
        name: r.name,
        username: r.username || null,
        email: r.email || null,
        phone: r.phone || null,
        defaultCounter: cntId ? { id: cntId, name: cntName, code: cntCode } : null,
        status: (r.status as 'ACTIVE' | 'INVITED' | 'DISABLED') || 'ACTIVE',
        lastLoginAt: r.last_login_at || r.lastLoginAt || null,
        createdAt: r.created_at || r.createdAt,
      };
    });

    if (search) {
      cashiers = cashiers.filter((c) => {
        const mName = c.name.toLowerCase().includes(search);
        const mUser = c.username ? c.username.toLowerCase().includes(search) : false;
        const mEmail = c.email ? c.email.toLowerCase().includes(search) : false;
        const mCnt = c.defaultCounter
          ? c.defaultCounter.name.toLowerCase().includes(search) || c.defaultCounter.code.toLowerCase().includes(search)
          : false;
        return mName || mUser || mEmail || mCnt;
      });
    }

    if (status && status !== 'ALL') {
      cashiers = cashiers.filter((c) => c.status === status);
    }

    return { cashiers };
  });

  // -------------------------------------------------------------------------
  // 7. CREATE CASHIER (Scoped to manager's branch)
  // -------------------------------------------------------------------------
  r.post('/api/branch/cashiers', async (ctx) => {
    const branch = await requireStoreManagerBranch(ctx);
    const tenantId = ctx.user!.tenantId;
    const b = ctx.body ?? {};

    const { subscription, limits, isDeveloper } = await getTenantPlanLimits(ctx);
    if (!isDeveloper && limits.maxCashiersPerBranch !== null) {
      const cntRow = await ctx.db.one<{ cnt: number }>(
        "SELECT count(*)::int AS cnt FROM users WHERE tenant_id = ? AND branch_id = ? AND role = 'cashier' AND deleted_at IS NULL",
        [tenantId, branch.id]
      );
      const branchCashiers = Number(cntRow?.cnt ?? 0);
      if (branchCashiers >= limits.maxCashiersPerBranch) {
        throw forbidden(
          `Upgrade Plan: Your ${subscription.planName}${limits.proStoreOption ? ` (${limits.proStoreOption} Stores)` : ''} plan allows up to ${limits.maxCashiersPerBranch} cashiers per branch. Upgrade Plan to add more cashiers.`,
          'PLAN_LIMIT_REACHED',
          { upgradeRequired: true, recommendedPlan: 'PREMIUM', currentPlan: subscription.planCode, limitType: 'cashiers', maxAllowed: limits.maxCashiersPerBranch, currentCount: branchCashiers }
        );
      }
    }

    const name = V.str(b.name, 'Full name', { required: true, max: 80 }).trim();
    if (name.length < 2) throw bad('Full name must be at least 2 characters.', 'VALIDATION');

    let username = (b.username || b.loginUsername) ? String(b.username || b.loginUsername).trim().toLowerCase() : null;
    let email = b.email ? String(b.email).trim().toLowerCase() : null;

    if (!username && !email) {
      throw bad('Add a username, an email ID, or both to create a cashier sign-in account.', 'VALIDATION');
    }

    if (username) {
      const uErr = validateUsernameFormat(username);
      if (uErr) throw bad(uErr, 'INVALID_USERNAME');

      const dupUser = await ctx.db.one('SELECT id FROM users WHERE tenant_id = ? AND lower(username) = ?', [tenantId, username]);
      if (dupUser) throw conflict('This username is already taken.', 'USERNAME_TAKEN');

      const dupCnt = await ctx.db.one('SELECT id FROM counters WHERE tenant_id = ? AND lower(login_username) = ?', [tenantId, username]);
      if (dupCnt) throw conflict('This username is already taken by a counter.', 'USERNAME_TAKEN');
    }

    if (email) {
      try {
        email = parseEmail(email);
      } catch {
        throw bad('Enter a valid email, like name@store.com', 'INVALID_EMAIL');
      }
      const dupEmail = await ctx.db.one('SELECT id FROM users WHERE tenant_id = ? AND lower(email) = ?', [tenantId, email]);
      if (dupEmail) throw conflict('This email ID is already in use.', 'EMAIL_TAKEN');
    }

    const password = V.str(b.password, 'Password', { required: true, max: 128 });
    const pwErr = validatePasswordRules(password);
    if (pwErr) throw bad(pwErr, 'WEAK_PASSWORD');

    const cashierId = newId('u');
    const passwordHash = hashPassword(password);

    await ctx.db.tx(async (q) => {
      await q.exec(
        `INSERT INTO users (id, tenant_id, name, username, email, phone, password_hash, role, status, active, branch_id, counter_id, must_change_password, created_by, created_at, updated_at, assigned_location, allowed_locations)
         VALUES (?, ?, ?, ?, ?, NULL, ?, 'cashier', 'INVITED', true, ?, NULL, false, ?, now(), now(), ?, ?::jsonb)`,
        // Location follows the manager's branch (the column default would otherwise be 'MAIN').
        [cashierId, tenantId, name, username, email, passwordHash, branch.id, ctx.user!.id, branch.code, JSON.stringify([branch.code])],
      );

      await audit(q, ctx, {
        action: 'cashier.create',
        entity: 'user',
        entityId: cashierId,
        detail: { name, username, email, branchId: branch.id },
      });
    });
    await syncUserToDirectory(ctx.masterDb, {
      tenantId,
      userId: cashierId,
      email,
      username,
      employeeCode: cashierId,
      role: 'cashier',
      active: true,
    });

    return {
      ok: true,
      id: cashierId,
      name,
      username,
      email,
      status: 'INVITED',
    };
  });

  // -------------------------------------------------------------------------
  // 8. EDIT CASHIER (Scoped to manager's branch)
  // -------------------------------------------------------------------------
  r.patch('/api/branch/cashiers/:id', async (ctx) => {
    const branch = await requireStoreManagerBranch(ctx);
    const tenantId = ctx.user!.tenantId;
    const cashierId = ctx.params.id;
    const b = ctx.body ?? {};

    const existing = await ctx.db.one<any>(
      `SELECT * FROM users WHERE id = ? AND tenant_id = ? AND branch_id = ? AND role = 'cashier' AND deleted_at IS NULL`,
      [cashierId, tenantId, branch.id],
    );
    if (!existing) throw notFound('Cashier');

    const name = b.name !== undefined ? V.str(b.name, 'Full name', { required: true, max: 80 }).trim() : existing.name;
    let username = b.username !== undefined ? (b.username ? String(b.username).trim().toLowerCase() : null) : existing.username;
    let email = b.email !== undefined ? (b.email ? String(b.email).trim().toLowerCase() : null) : existing.email;

    if (!username && !email) {
      throw bad('A cashier must have at least a username or an email ID.', 'VALIDATION');
    }

    if (username && username !== existing.username) {
      const uErr = validateUsernameFormat(username);
      if (uErr) throw bad(uErr, 'INVALID_USERNAME');

      const dupU = await ctx.db.one(
        'SELECT id FROM users WHERE tenant_id = ? AND lower(username) = ? AND id != ?',
        [tenantId, username, cashierId],
      );
      if (dupU) throw conflict('This username is already taken.', 'USERNAME_TAKEN');
    }

    if (email && email !== existing.email) {
      try {
        email = parseEmail(email);
      } catch {
        throw bad('Enter a valid email, like name@store.com', 'INVALID_EMAIL');
      }
      const dupE = await ctx.db.one(
        'SELECT id FROM users WHERE tenant_id = ? AND lower(email) = ? AND id != ?',
        [tenantId, email, cashierId],
      );
      if (dupE) throw conflict('This email ID is already in use.', 'EMAIL_TAKEN');
    }

    let counterId = existing.counter_id;
    if (b.defaultCounterId !== undefined) {
      counterId = b.defaultCounterId ? String(b.defaultCounterId).trim() : null;
      if (counterId) {
        const cnt = await ctx.db.one<any>(
          'SELECT id, status FROM counters WHERE id = ? AND branch_id = ? AND tenant_id = ?',
          [counterId, branch.id, tenantId],
        );
        if (!cnt) throw notFound('Default Counter');
        if (cnt.status === 'DISABLED') {
          throw bad('Cannot assign a disabled counter as default counter.', 'VALIDATION');
        }
      }
    }

    const phone = b.phone !== undefined ? (b.phone ? String(b.phone).trim() : null) : existing.phone;

    await ctx.db.tx(async (q) => {
      await q.exec(
        'UPDATE users SET name = ?, username = ?, email = ?, phone = ?, counter_id = ?, updated_at = now() WHERE id = ?',
        [name, username, email, phone, counterId, cashierId],
      );

      await audit(q, ctx, {
        action: 'cashier.update',
        entity: 'user',
        entityId: cashierId,
        detail: { name, username, email, defaultCounterId: counterId, phone },
      });
    });
    await syncUserToDirectory(ctx.masterDb, {
      tenantId,
      userId: cashierId,
      email,
      username,
      employeeCode: cashierId,
      role: 'cashier',
      active: existing.active !== false,
    });

    return { ok: true, id: cashierId, name, username, email, phone, defaultCounterId: counterId };
  });

  // -------------------------------------------------------------------------
  // 9. RESET PASSWORD (Scoped to manager's branch: counter or cashier)
  // -------------------------------------------------------------------------
  r.post('/api/branch/users/:id/reset-password', async (ctx) => {
    const branch = await requireStoreManagerBranch(ctx);
    const tenantId = ctx.user!.tenantId;
    const targetId = ctx.params.id;

    // Check if target is a counter in counters table
    const targetCounter = await ctx.db.one<any>(
      'SELECT id, name, login_username FROM counters WHERE id = ? AND tenant_id = ? AND branch_id = ?',
      [targetId, tenantId, branch.id],
    );

    let targetUser: any = null;
    let isCounter = false;

    if (targetCounter) {
      isCounter = true;
      targetUser = await ctx.db.one<any>(
        `SELECT id, name, username, email, role FROM users WHERE counter_id = ? AND tenant_id = ? AND role = 'counter' AND deleted_at IS NULL`,
        [targetCounter.id, tenantId],
      );
    } else {
      // Check if target is a cashier in users table
      targetUser = await ctx.db.one<any>(
        `SELECT id, name, username, email, role FROM users WHERE id = ? AND tenant_id = ? AND branch_id = ? AND role = 'cashier' AND deleted_at IS NULL`,
        [targetId, tenantId, branch.id],
      );
    }

    if (!targetUser) throw notFound('User / Counter');

    const tempPassword = generateStrongPassword();
    const passwordHash = hashPassword(tempPassword);
    const forceChange = true; // Both counters and cashiers must change on next login

    await ctx.db.tx(async (q) => {
      await q.exec(
        'UPDATE users SET password_hash = ?, must_change_password = ?, updated_at = now() WHERE id = ?',
        [passwordHash, forceChange, targetUser.id],
      );

      await audit(q, ctx, {
        action: 'user.reset_password',
        entity: 'user',
        entityId: targetUser.id,
        detail: { targetName: targetUser.name, isCounter, branchId: branch.id },
      });
    });

    let emailQueued = false;
    if (targetUser.email && ctx.body?.sendEmail !== false) {
      const roleName = targetUser.role === 'counter' ? 'Counter account' : 'Cashier';
      await enqueueUserEmail(ctx.db, {
        tenantId,
        userId: targetUser.id,
        toEmail: targetUser.email,
        type: 'RESET_PASSWORD',
        createdBy: ctx.user!.id,
        templateData: {
          name: targetUser.name,
          roleName,
          branchName: branch.name,
          branchCode: branch.code,
          username: targetUser.username,
          email: targetUser.email,
          password: tempPassword,
          mustChangePassword: true,
        },
      });
      emailQueued = true;
    }

    return {
      ok: true,
      temporaryPassword: tempPassword,
      emailQueued,
      user: {
        id: targetUser.id,
        name: targetUser.name,
        email: targetUser.email,
        username: targetUser.username,
      },
    };
  });

  // -------------------------------------------------------------------------
  // 10. STATUS CHANGE (ACTIVE / DISABLED) - Scoped to manager's branch
  // -------------------------------------------------------------------------
  r.patch('/api/branch/users/:id/status', async (ctx) => {
    const branch = await requireStoreManagerBranch(ctx);
    const tenantId = ctx.user!.tenantId;
    const targetId = ctx.params.id;
    const rawStatus = V.str(ctx.body?.status, 'Status', { required: true }).trim().toUpperCase();
    if (rawStatus !== 'ACTIVE' && rawStatus !== 'DISABLED') {
      throw bad('Status must be ACTIVE or DISABLED', 'VALIDATION');
    }
    const nextStatus = rawStatus as 'ACTIVE' | 'DISABLED';

    // Check if counter
    const counter = await ctx.db.one<any>(
      'SELECT id, name FROM counters WHERE id = ? AND tenant_id = ? AND branch_id = ?',
      [targetId, tenantId, branch.id],
    );

    if (counter) {
      await ctx.db.tx(async (q) => {
        await q.exec('UPDATE counters SET status = ?, updated_at = now() WHERE id = ?', [nextStatus, targetId]);
        const active = nextStatus === 'ACTIVE';
        await q.exec(
          `UPDATE users SET status = ?, active = ?, updated_at = now() WHERE counter_id = ? AND role = 'counter'`,
          [nextStatus, active, targetId],
        );
        await audit(q, ctx, {
          action: active ? 'counter.enable' : 'counter.disable',
          entity: 'counter',
          entityId: targetId,
          detail: { name: counter.name, status: nextStatus },
        });
      });
      return { ok: true, id: targetId, status: nextStatus };
    }

    // Check if cashier
    const cashier = await ctx.db.one<any>(
      `SELECT id, name, last_login_at FROM users WHERE id = ? AND tenant_id = ? AND branch_id = ? AND role = 'cashier' AND deleted_at IS NULL`,
      [targetId, tenantId, branch.id],
    );
    if (!cashier) throw notFound('User / Counter');

    let finalStatus: 'ACTIVE' | 'INVITED' | 'DISABLED' = nextStatus;
    const active = nextStatus === 'ACTIVE';
    if (active && !cashier.last_login_at) {
      finalStatus = 'INVITED';
    }

      await ctx.db.tx(async (q) => {
        await q.exec('UPDATE users SET status = ?, active = ?, updated_at = now() WHERE id = ?', [finalStatus, active, targetId]);
        await audit(q, ctx, {
          action: active ? 'user.enable' : 'user.disable',
          entity: 'user',
          entityId: targetId,
          detail: { name: cashier.name, status: finalStatus },
        });
      });
      await ctx.masterDb.exec(
        'UPDATE master_user_directory SET active = ?, updated_at = now() WHERE tenant_id = ? AND user_id = ?',
        [active, tenantId, targetId],
      ).catch(() => {});

    return { ok: true, id: targetId, status: finalStatus, active };
  });

  // -------------------------------------------------------------------------
  // 11. CHECK USERNAME & EMAIL (Universal availability across all system users)
  // -------------------------------------------------------------------------
  r.get('/api/users/check-username', async (ctx) => {
    requireUser(ctx);
    const tenantId = ctx.user!.tenantId;
    const username = V.str(ctx.query.username, 'Username', { required: true }).trim().toLowerCase();
    const excludeId = ctx.query.excludeId ? String(ctx.query.excludeId) : null;

    const fmtErr = validateUsernameFormat(username);
    if (fmtErr) {
      return { available: false, error: fmtErr };
    }

    let userQuery = 'SELECT id FROM users WHERE tenant_id = ? AND lower(username) = ?';
    const params: unknown[] = [tenantId, username];
    if (excludeId) {
      userQuery += ' AND id != ?';
      params.push(excludeId);
    }
    const existingUser = await ctx.db.one(userQuery, params);
    if (existingUser) return { available: false, error: 'This username is already taken.' };

    const existingCounter = await ctx.db.one(
      'SELECT id FROM counters WHERE tenant_id = ? AND lower(login_username) = ?',
      [tenantId, username],
    );
    if (existingCounter && existingCounter.id !== excludeId) {
      return { available: false, error: 'This username is already taken.' };
    }

    return { available: true };
  });

  r.get('/api/users/check-email', async (ctx) => {
    requireUser(ctx);
    const tenantId = ctx.user!.tenantId;
    const rawEmail = V.str(ctx.query.email, 'Email', { required: true }).trim().toLowerCase();
    const excludeId = ctx.query.excludeId ? String(ctx.query.excludeId) : null;

    let email = '';
    try {
      email = parseEmail(rawEmail);
    } catch {
      return { available: false, error: 'Enter a valid email, like name@store.com' };
    }

    let userQuery = 'SELECT id FROM users WHERE tenant_id = ? AND lower(email) = ?';
    const params: unknown[] = [tenantId, email];
    if (excludeId) {
      userQuery += ' AND id != ?';
      params.push(excludeId);
    }
    const existing = await ctx.db.one(userQuery, params);
    if (existing) return { available: false, error: 'This email ID is already in use.' };

    return { available: true };
  });
  // -------------------------------------------------------------------------
  // RESEND CREDENTIALS (STORE MANAGER - own branch only)
  // -------------------------------------------------------------------------
  r.post('/api/branch/users/:id/resend', async (ctx) => {
    const branch = await requireStoreManagerBranch(ctx);
    const tenantId = ctx.user!.tenantId;
    const userId = ctx.params.id;

    const user = await ctx.db.one<any>(
      `SELECT * FROM users
       WHERE id = ? AND tenant_id = ? AND branch_id = ? AND deleted_at IS NULL`,
      [userId, tenantId, branch.id],
    );
    if (!user) throw notFound('User / Counter not found');
    if (!user.email) throw bad('This account does not have an email address.', 'NO_EMAIL');

    const tempPassword = generateStrongPassword();
    const hash = hashPassword(tempPassword);

    await ctx.db.exec(
      'UPDATE users SET password_hash = ?, must_change_password = true, updated_at = now() WHERE id = ?',
      [hash, user.id],
    );

    const roleName = user.role === 'counter' ? 'Counter account' : 'Cashier';

    await enqueueUserEmail(ctx.db, {
      tenantId,
      userId: user.id,
      toEmail: user.email,
      type: 'RESEND',
      createdBy: ctx.user!.id,
      templateData: {
        name: user.name,
        roleName,
        branchName: branch.name,
        branchCode: branch.code,
        username: user.username,
        email: user.email,
        password: tempPassword,
        mustChangePassword: true,
      },
    });

    await audit(ctx.db, ctx, {
      action: 'branch_user.resend_credentials',
      entity: 'user',
      entityId: user.id,
      detail: { name: user.name, email: user.email, role: user.role, branchId: branch.id },
    });

    return {
      ok: true,
      temporaryPassword: tempPassword,
      emailQueued: true,
      toEmail: user.email,
    };
  });

  // -------------------------------------------------------------------------
  // DELETE IMPACT & DELETE: COUNTER (Store Manager - own branch only)
  // -------------------------------------------------------------------------
  r.get('/api/branch/counters/:id/delete-impact', async (ctx) => {
    const branch = await requireStoreManagerBranch(ctx);
    const tenantId = ctx.user!.tenantId;
    const counterId = ctx.params.id;

    const cnt = await ctx.db.one<any>(
      'SELECT * FROM counters WHERE id = ? AND tenant_id = ? AND branch_id = ?',
      [counterId, tenantId, branch.id],
    );
    if (!cnt) throw notFound('Counter');

    const hasInvoices = await ctx.db.one(
      'SELECT 1 FROM invoices WHERE tenant_id = ? AND (counter = ? OR counter = ?) LIMIT 1',
      [tenantId, cnt.code, cnt.name],
    );
    const hasShifts = await ctx.db.one(
      'SELECT 1 FROM shifts WHERE tenant_id = ? AND (counter = ? OR counter = ?) LIMIT 1',
      [tenantId, cnt.code, cnt.name],
    );
    const hasHistory = Boolean(hasInvoices || hasShifts);

    return {
      name: cnt.name,
      code: cnt.code,
      hasHistory,
      canDelete: !hasHistory,
      defaultCashiersCount: 0,
    };
  });

  r.delete('/api/branch/counters/:id', async (ctx) => {
    const branch = await requireStoreManagerBranch(ctx);
    const tenantId = ctx.user!.tenantId;
    const counterId = ctx.params.id;

    const cnt = await ctx.db.one<any>(
      'SELECT * FROM counters WHERE id = ? AND tenant_id = ? AND branch_id = ?',
      [counterId, tenantId, branch.id],
    );
    if (!cnt) throw notFound('Counter');

    const hasInvoices = await ctx.db.one(
      'SELECT 1 FROM invoices WHERE tenant_id = ? AND (counter = ? OR counter = ?) LIMIT 1',
      [tenantId, cnt.code, cnt.name],
    );
    const hasShifts = await ctx.db.one(
      'SELECT 1 FROM shifts WHERE tenant_id = ? AND (counter = ? OR counter = ?) LIMIT 1',
      [tenantId, cnt.code, cnt.name],
    );
    const hasPayments = await ctx.db.one(
      'SELECT 1 FROM payments WHERE tenant_id = ? AND (counter = ? OR counter = ?) LIMIT 1',
      [tenantId, cnt.code, cnt.name],
    );
    if (hasInvoices || hasShifts || hasPayments) {
      throw conflict(
        `Cannot delete "${cnt.name}" because it has existing billing transactions or shift history. Deactivate the counter instead.`,
        'COUNTER_HAS_HISTORY',
      );
    }

    await ctx.db.tx(async (q) => {
      // 1. Audit BEFORE deleting
      await audit(q, ctx, {
        action: 'DELETE',
        entity: 'counter',
        entityId: cnt.id,
        detail: { name: cnt.name, code: cnt.code, branchId: branch.id },
      });

      // 2. Snapshot counter name into bills, payments, and shifts if any
      const cName = cnt.name || cnt.code;
      await q.exec('UPDATE invoices SET counter_name_snapshot = COALESCE(counter_name_snapshot, ?) WHERE counter = ? OR counter = ?', [cName, cnt.code, cnt.name]);
      await q.exec('UPDATE payments SET counter_name_snapshot = COALESCE(counter_name_snapshot, ?) WHERE counter = ? OR counter = ?', [cName, cnt.code, cnt.name]);
      await q.exec('UPDATE shifts SET counter_name_snapshot = COALESCE(counter_name_snapshot, ?) WHERE counter = ? OR counter = ?', [cName, cnt.code, cnt.name]);

      // 3. Reset cashiers default counter to NULL if referencing this counter
      await q.exec('UPDATE users SET counter_id = NULL WHERE counter_id = ? AND branch_id = ?', [cnt.id, branch.id]);

      // 4. Delete linked counter login users if any existed
      const linked = await q.query<any>(
        `SELECT id FROM users WHERE counter_id = ? OR (tenant_id = ? AND branch_id = ? AND role = 'counter' AND (lower(username) = lower(?) OR lower(name) = lower(?)))`,
        [cnt.id, tenantId, branch.id, cnt.login_username || cnt.loginUsername || '', cnt.name],
      );
      for (const lu of linked) {
        await q.exec('DELETE FROM email_logs WHERE user_id = ?', [lu.id]);
        await q.exec('DELETE FROM users WHERE id = ?', [lu.id]);
      }

      // 5. Delete counter
      await q.exec('DELETE FROM counters WHERE id = ? AND tenant_id = ? AND branch_id = ?', [cnt.id, tenantId, branch.id]);

      // 6. Keep branch.counters JSON array in sync
      const brRow = await q.one<any>('SELECT counters FROM branches WHERE id = ?', [branch.id]);
      let cntList: string[] = [];
      try {
        cntList = Array.isArray(brRow?.counters) ? brRow.counters : JSON.parse(brRow?.counters || '[]');
      } catch {
        cntList = [];
      }
      cntList = cntList.filter((c) => c !== cnt.code && c !== cnt.name);
      await q.exec('UPDATE branches SET counters = ?::jsonb WHERE id = ?', [j(cntList), branch.id]);
    });

    invalidateTodayDashboardCache(tenantId);

    // Send alert email to store owner
    try {
      const ownerEmail = await getOwnerEmailForTenant(ctx.db, tenantId);
      if (ownerEmail) {
        await enqueueDeletionAlertEmail(ctx.db, {
          tenantId,
          toEmail: ownerEmail,
          entityType: 'counter',
          entityName: cnt.name,
          entityCode: cnt.code,
          branchName: `${branch.name} (${branch.code})`,
          deletedByUserId: ctx.user!.id,
          deletedByUserName: ctx.user!.name,
          deletedByUserRole: ctx.user!.role,
          impactDetails: {
            cashiersCount: 0,
          },
        });
      }
    } catch (err: any) {
      console.warn('[Branch Counter Delete] Failed to enqueue deletion alert email:', err.message);
    }

    return { success: true, id: cnt.id, ok: true, deleted: cnt.id, name: cnt.name };
  });

  // -------------------------------------------------------------------------
  // DELETE IMPACT & DELETE: CASHIER (Store Manager - own branch only)
  // -------------------------------------------------------------------------
  r.get('/api/branch/cashiers/:id/delete-impact', async (ctx) => {
    const branch = await requireStoreManagerBranch(ctx);
    const tenantId = ctx.user!.tenantId;
    const cashierId = ctx.params.id;

    const csh = await ctx.db.one<any>(
      `SELECT id, name FROM users WHERE id = ? AND tenant_id = ? AND branch_id = ? AND role = 'cashier' AND deleted_at IS NULL`,
      [cashierId, tenantId, branch.id],
    );
    if (!csh) throw notFound('Cashier');

    return {
      name: csh.name,
    };
  });

  r.delete('/api/branch/cashiers/:id', async (ctx) => {
    const branch = await requireStoreManagerBranch(ctx);
    const tenantId = ctx.user!.tenantId;
    const cashierId = ctx.params.id;

    if (cashierId === ctx.user!.id) {
      throw conflict('You cannot delete your own account.', 'CANNOT_DELETE_SELF');
    }

    const csh = await ctx.db.one<any>(
      `SELECT * FROM users WHERE id = ? AND tenant_id = ? AND branch_id = ? AND role = 'cashier' AND deleted_at IS NULL`,
      [cashierId, tenantId, branch.id],
    );
    if (!csh) throw notFound('Cashier');

    await ctx.db.tx(async (q) => {
      // 1. Audit BEFORE deleting
      await audit(q, ctx, {
        action: 'DELETE',
        entity: 'user',
        entityId: csh.id,
        detail: { name: csh.name, email: csh.email, role: 'cashier', branchId: branch.id },
      });

      // 2. Snapshot cashier name into bills, payments, and shifts
      await q.exec('UPDATE invoices SET cashier_name_snapshot = COALESCE(cashier_name_snapshot, ?) WHERE created_by = ?', [csh.name, csh.id]);
      await q.exec('UPDATE payments SET cashier_name_snapshot = COALESCE(cashier_name_snapshot, ?) WHERE created_by = ? OR received_by = ?', [csh.name, csh.id, csh.id]);
      await q.exec('UPDATE shifts SET cashier_name_snapshot = COALESCE(cashier_name_snapshot, ?) WHERE user_id = ?', [csh.name, csh.id]);

      // 3. Clear nullable non-cascading FK references
      await q.exec('UPDATE invoices SET created_by = NULL WHERE created_by = ?', [csh.id]);
      await q.exec('UPDATE invoices SET voided_by = NULL WHERE voided_by = ?', [csh.id]);
      await q.exec('UPDATE invoices SET whatsapp_last_sent_by = NULL WHERE whatsapp_last_sent_by = ?', [csh.id]);
      await q.exec('UPDATE payments SET created_by = NULL WHERE created_by = ?', [csh.id]);
      await q.exec('UPDATE payments SET received_by = NULL WHERE received_by = ?', [csh.id]);
      await q.exec('UPDATE payments SET reversed_by = NULL WHERE reversed_by = ?', [csh.id]);
      await q.exec('UPDATE shifts SET closed_by = NULL WHERE closed_by = ?', [csh.id]);
      await q.exec('UPDATE shifts SET reviewed_by = NULL WHERE reviewed_by = ?', [csh.id]);
      await q.exec('UPDATE day_closings SET cashier_id = NULL WHERE cashier_id = ?', [csh.id]);
      await q.exec('UPDATE day_closings SET submitted_by = NULL WHERE submitted_by = ?', [csh.id]);
      await q.exec('UPDATE day_closings SET verified_by = NULL WHERE verified_by = ?', [csh.id]);
      await q.exec('UPDATE day_closings SET approved_by = NULL WHERE approved_by = ?', [csh.id]);
      await q.exec('UPDATE day_closings SET reopened_by = NULL WHERE reopened_by = ?', [csh.id]);
      await q.exec('UPDATE expenses SET created_by = NULL WHERE created_by = ?', [csh.id]);
      await q.exec('UPDATE expenses SET voided_by = NULL WHERE voided_by = ?', [csh.id]);
      await q.exec('UPDATE purchases SET created_by = NULL WHERE created_by = ?', [csh.id]);
      await q.exec('UPDATE purchases SET voided_by = NULL WHERE voided_by = ?', [csh.id]);
      await q.exec('UPDATE store_credits SET created_by = NULL WHERE created_by = ?', [csh.id]);
      await q.exec('UPDATE temporary_product_sales SET created_by = NULL WHERE created_by = ?', [csh.id]);
      await q.exec('DELETE FROM email_logs WHERE user_id = ?', [csh.id]);

      // 4. Hard-delete if no NOT NULL audit/shift references remain; otherwise soft-delete preserving history
      const blockingRef = await q.one<{ x: number }>(
        `SELECT 1 AS x WHERE EXISTS (SELECT 1 FROM shifts WHERE user_id = ?)
           OR EXISTS (SELECT 1 FROM day_closings WHERE closed_by = ?)
           OR EXISTS (SELECT 1 FROM refund_transactions WHERE processed_by = ?)
           OR EXISTS (SELECT 1 FROM cash_movements WHERE created_by = ?)
           OR EXISTS (SELECT 1 FROM day_closing_adjustments WHERE created_by = ?)
           OR EXISTS (SELECT 1 FROM stock_adjustments WHERE created_by = ?)
           OR EXISTS (SELECT 1 FROM stock_transfers WHERE requested_by = ?)`,
        [csh.id, csh.id, csh.id, csh.id, csh.id, csh.id, csh.id],
      );
      if (blockingRef) {
        await q.exec(
          `UPDATE users
           SET active = false, status = 'DISABLED', deleted_at = now(), username = NULL, email = NULL, updated_at = now()
           WHERE id = ? AND tenant_id = ? AND branch_id = ?`,
          [csh.id, tenantId, branch.id],
        );
      } else {
        await q.exec('DELETE FROM users WHERE id = ? AND tenant_id = ? AND branch_id = ?', [csh.id, tenantId, branch.id]);
      }
    });
    await removeUserFromDirectory(ctx.masterDb, tenantId, csh.id);

    // Send alert email to store owner
    try {
      const ownerEmail = await getOwnerEmailForTenant(ctx.db, tenantId);
      if (ownerEmail) {
        await enqueueDeletionAlertEmail(ctx.db, {
          tenantId,
          toEmail: ownerEmail,
          entityType: 'cashier',
          entityName: csh.name,
          entityCode: csh.username || csh.email,
          branchName: `${branch.name} (${branch.code})`,
          deletedByUserId: ctx.user!.id,
          deletedByUserName: ctx.user!.name,
          deletedByUserRole: ctx.user!.role,
        });
      }
    } catch (err: any) {
      console.warn('[Branch Cashier Delete] Failed to enqueue deletion alert email:', err.message);
    }

    return { success: true, id: csh.id, ok: true, deleted: csh.id, name: csh.name };
  });

}