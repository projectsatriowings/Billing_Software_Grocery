import crypto from 'node:crypto';
import { PERMS, type Perm, type Role } from '../../../shared/types.ts';
import { audit } from '../audit.ts';
import { requireUser } from '../auth.ts';
import { bad, conflict, HttpError, rateLimit, clearRateLimit, unauthorized, V, type Router } from '../http.ts';
import {
  burnPasswordTime,
  generateTemporaryPassword,
  hashPassword,
  newId,
  passwordProblem,
  passwordStamp,
  signToken,
  validateNewPassword,
  verifyPassword,
} from '../security.ts';
import { parseEmail, parseShopFields, shopView } from '../shopFields.ts';
import { j, type DB } from '../db/index.ts';
import {
  getTenantDb,
  resolveCandidateTenantsFromDirectory,
  syncUserToDirectory,
} from '../db/tenantManager.ts';
import { enqueuePasswordResetLinkEmail, getMailerConfig } from '../services/mailer.ts';
import { ensureTenantSubscriptionRow, getTenantSubscription } from '../services/subscriptionService.ts';

export const permsFor = (role: Role): Perm[] => (Object.keys(PERMS) as Perm[]).filter((p) => (PERMS[p] as readonly Role[]).includes(role));
export const userView = (u: any) => {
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
    employeeId: u.id,
    name: u.name,
    email: u.email,
    username: u.username || null,
    role: u.role as Role,
    status: u.status || (u.active ? 'ACTIVE' : 'DISABLED'),
    mustChangePassword: Boolean(u.mustChangePassword ?? u.must_change_password),
    branchId: u.branchId ?? u.branch_id ?? null,
    assignedLocation,
    assignedCounter,
    allowedLocations,
  };
};

const weak = (pw: unknown) => {
  const p = passwordProblem(pw);
  if (p) throw bad(p, 'WEAK_PASSWORD', { field: 'Password' });
};

/** The secret that signs tokens is the same one the request checker uses: it is passed in once, from createApp. */
export function registerAuth(r: Router, tokens: { secret: string; ttlSeconds: number }) {
  const issueToken = (u: any) =>
    signToken({ sub: u.id, tid: u.tenantId, ph: passwordStamp(u.passwordHash), role: u.role, branchId: u.branchId ?? u.branch_id ?? null }, tokens.secret, tokens.ttlSeconds);

  // Create a new shop and its first (owner) user in Master DB (ready for plan payment & Neon DB provisioning).
  r.post('/api/auth/register', async (ctx) => {
    rateLimit(`reg:${ctx.ip}`, 10, 60 * 60_000);
    const b = ctx.body ?? {};
    const shop = parseShopFields(b);
    const ownerName = V.str(b.ownerName, 'Your name', { required: true, max: 80 });
    const email = parseEmail(b.email);
    weak(b.password);
    const existingInUsers = await ctx.masterDb.one('SELECT 1 AS x FROM users WHERE lower(email) = ?', [email]);
    const existingInDir = await ctx.masterDb.one('SELECT 1 AS x FROM master_user_directory WHERE lower(email) = ?', [email]);
    if (existingInUsers || existingInDir) {
      throw conflict('An account with this email already exists. Please sign in instead.', 'EMAIL_TAKEN');
    }
    const tenantId = newId('t');
    const userId = newId('u');
    const passwordHash = hashPassword(b.password);
    const planCode = b.planCode ? String(b.planCode).trim().toUpperCase() : 'STANDARD';
    const rawProStores = b.proStoreOption ?? b.proStores;
    const proStoreOption = planCode === 'PRO' ? (Number(rawProStores) === 5 ? 5 : 3) : null;
    const isTrial = b.startTrial === true;
    const subStatus = isTrial ? 'trial' : 'pending_payment';
    const payStatus = isTrial ? 'trial' : 'pending';
    const provStatus = 'pending_payment';

    try {
      await ctx.masterDb.tx(async (q) => {
        await q.exec(
          `INSERT INTO tenants
            (id, name, shop_name, owner_name, email, owner_email, mobile_number, phone, business_type, gstin, state_code, address, upi_id, invoice_prefix, language, locations, plan, subscription_plan, pro_store_option, subscription_status, payment_status, provisioning_status, pending_admin_password_hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?, ?, ?, ?, ?, ?, ?)`,
          [
            tenantId,
            shop.name,
            shop.name,
            ownerName,
            email,
            email,
            shop.phone,
            shop.phone,
            shop.businessType,
            shop.gstin,
            shop.stateCode,
            shop.address,
            shop.upiId,
            shop.invoicePrefix,
            shop.language,
            j(shop.locations),
            planCode.toLowerCase(),
            planCode,
            proStoreOption,
            subStatus,
            payStatus,
            provStatus,
            passwordHash,
          ],
        );
        await q.exec(
          `INSERT INTO users (id, tenant_id, name, email, password_hash, role, last_login_at)
           VALUES (?, ?, ?, ?, ?, 'owner', now())`,
          [userId, tenantId, ownerName, email, passwordHash]
        );
        await ensureTenantSubscriptionRow(q, tenantId, {
          customerUserId: userId,
          activatedBy: userId,
          activatedByName: ownerName,
          defaultPlanCode: planCode,
          proStoreOption,
          status: subStatus,
          paymentStatus: payStatus,
          days: isTrial ? 14 : 30,
        });
        await audit(q, ctx, { action: 'shop.create', entity: 'tenant', entityId: tenantId, tenantId, userId, userName: ownerName, detail: { name: shop.name, businessType: shop.businessType, planCode, proStoreOption } });
      });
      await syncUserToDirectory(ctx.masterDb, {
        tenantId,
        userId,
        email,
        employeeCode: userId,
        role: 'owner',
        active: true,
      });
    } catch (e: any) {
      if (e?.code === '23505' && String(e.constraint ?? '').includes('users_email')) throw conflict('An account with this email already exists. Please sign in instead.', 'EMAIL_TAKEN');
      throw e;
    }
    const tenant = await ctx.masterDb.one('SELECT * FROM tenants WHERE id = ?', [tenantId]);
    const subscription = await getTenantSubscription(ctx.masterDb, tenantId, { skipCache: true });
    return { token: issueToken({ id: userId, tenantId, passwordHash }), user: { id: userId, name: ownerName, email, role: 'owner' as Role }, shop: shopView(tenant), perms: permsFor('owner'), subscription };
  });

  r.post('/api/auth/login', async (ctx) => {
    const rawLogin = V.str(
      ctx.body?.identifier || ctx.body?.email || ctx.body?.login || ctx.body?.employeeId,
      'Username or email ID',
      { required: true, max: 254 }
    ).trim();
    const password = V.str(ctx.body?.password, 'Password', { required: true, max: 128 });
    const explicitTenantId = typeof ctx.body?.tenantId === 'string' && ctx.body.tenantId.trim() ? ctx.body.tenantId.trim() : null;
    const loginLower = rawLogin.toLowerCase();
    const loginUpper = rawLogin.toUpperCase();
    rateLimit(`login:${ctx.ip}:${loginLower}`, 10, 15 * 60_000);
    rateLimit(`login-ip:${ctx.ip}`, 100, 15 * 60_000);

    const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawLogin);
    const cleanUsername = loginLower.startsWith('@') ? loginLower.slice(1) : loginLower;

    const findUserInDb = async (db: DB, tenantIdFilter?: string) => {
      const tenantClause = tenantIdFilter ? ' AND tenant_id = ?' : '';
      const tenantArgs = tenantIdFilter ? [tenantIdFilter] : [];
      if (isEmail) {
        return db.one(
          `SELECT id, tenant_id, name, email, username, role, active, status, must_change_password, branch_id, password_hash, assigned_location, assigned_counter, allowed_locations
           FROM users
           WHERE lower(email) = ?${tenantClause} AND deleted_at IS NULL
           LIMIT 1`,
          [loginLower, ...tenantArgs]
        );
      }
      return db.one(
        `SELECT id, tenant_id, name, email, username, role, active, status, must_change_password, branch_id, password_hash, assigned_location, assigned_counter, allowed_locations
         FROM users
         WHERE (lower(username) = ? OR upper(id) = ? OR lower(id) = ? OR lower(email) = ?)${tenantClause} AND deleted_at IS NULL
         LIMIT 1`,
        [cleanUsername, loginUpper, loginLower, `${cleanUsername}@billing.local`, ...tenantArgs]
      );
    };

    let u: any = null;
    let userDb: DB = ctx.masterDb;

    // 1. Resolve candidate tenants via Master User Directory and authenticate against the tenant's isolated database
    const candidates = await resolveCandidateTenantsFromDirectory(ctx.masterDb, rawLogin, explicitTenantId);
    const seenTenants = new Set<string>();

    for (const cand of candidates) {
      if (!cand.tenantId || seenTenants.has(cand.tenantId)) continue;
      seenTenants.add(cand.tenantId);

      const tDb = await getTenantDb(cand.tenantId, ctx.masterDb).catch(() => ctx.masterDb);
      const found = (await findUserInDb(tDb, cand.tenantId)) || (tDb !== ctx.masterDb ? await findUserInDb(ctx.masterDb, cand.tenantId) : null);
      if (found) {
        if (verifyPassword(password, found.passwordHash)) {
          u = found;
          userDb = found && tDb !== ctx.masterDb && (await findUserInDb(tDb, cand.tenantId)) ? tDb : ctx.masterDb;
          break;
        }
        // Remember first candidate if no password matches so audit/error handling behaves consistently
        if (!u) {
          u = found;
          userDb = tDb;
        }
      }
    }

    // 2. Legacy fallback: check Master DB directly if directory had no entry
    if (!u) {
      u = await findUserInDb(ctx.masterDb, explicitTenantId ?? undefined);
      if (u) {
        userDb = await getTenantDb(u.tenantId, ctx.masterDb).catch(() => ctx.masterDb);
        // Prefer user record inside tenant's dedicated database if already provisioned
        if (userDb !== ctx.masterDb) {
          const tenantCopy = await findUserInDb(userDb, u.tenantId).catch(() => null);
          if (tenantCopy) u = tenantCopy;
          else userDb = ctx.masterDb;
        }
      }
    }

    if (!u) {
      burnPasswordTime(password);
      throw new HttpError(401, 'BAD_LOGIN', 'Incorrect username/email or password');
    }
    if (!verifyPassword(password, u.passwordHash)) {
      await audit(userDb, ctx, { action: 'auth.login_failed', entity: 'user', entityId: u.id, tenantId: u.tenantId, userId: u.id, userName: u.name });
      throw new HttpError(401, 'BAD_LOGIN', 'Incorrect username/email or password');
    }
    if (u.status === 'DISABLED' || !u.active) {
      throw new HttpError(403, 'ACCOUNT_OFF', 'This account has been switched off. Please contact your Super Admin.');
    }

    // Keep directory synchronized on successful login
    await syncUserToDirectory(ctx.masterDb, {
      tenantId: u.tenantId,
      userId: u.id,
      email: u.email,
      username: u.username,
      employeeCode: u.id,
      role: u.role,
      active: u.active,
    });

    const mustChange = Boolean(u.mustChangePassword ?? u.must_change_password);
    if (mustChange) {
      const changeToken = signToken(
        {
          sub: u.id,
          tid: u.tenantId,
          ph: passwordStamp(u.passwordHash),
          role: u.role,
          branchId: u.branchId ?? u.branch_id ?? null,
          scope: 'pwd_change',
        },
        tokens.secret,
        15 * 60
      );
      return {
        requirePasswordChange: true,
        changeToken,
      };
    }

    const nextStatus = u.status === 'INVITED' ? 'ACTIVE' : (u.status || 'ACTIVE');
    await userDb.exec(
      'UPDATE users SET last_login_at = now(), status = ? WHERE id = ?',
      [nextStatus, u.id]
    );
    u.status = nextStatus;

    await audit(userDb, ctx, { action: 'auth.login', entity: 'user', entityId: u.id, tenantId: u.tenantId, userId: u.id, userName: u.name });
    const shop =
      (await userDb.one('SELECT * FROM tenants WHERE id = ?', [u.tenantId])) ||
      (await ctx.masterDb.one('SELECT * FROM tenants WHERE id = ?', [u.tenantId]));
    const subscription = await getTenantSubscription(ctx.masterDb, u.tenantId, { skipCache: true });
    const uv = userView(u);
    return { token: issueToken(u), user: uv, shop: shopView(shop), perms: permsFor(u.role), role: uv.role, isDeveloper: u.role === 'developer', branchId: uv.branchId, subscription };
  });

  r.get('/api/auth/me', requireUser, async (ctx) => {
    const shop =
      (await ctx.db.one('SELECT * FROM tenants WHERE id = ?', [ctx.user!.tenantId])) ||
      (await ctx.masterDb.one('SELECT * FROM tenants WHERE id = ?', [ctx.user!.tenantId]));
    const subscription = await getTenantSubscription(ctx.masterDb, ctx.user!.tenantId, { skipCache: true });
    const uv = userView(ctx.user);
    return { user: uv, shop: shopView(shop), perms: permsFor(ctx.user!.role), role: uv.role, isDeveloper: ctx.user!.role === 'developer', branchId: uv.branchId, subscription };
  });

  // Tokens are stateless: the browser simply forgets its token. Recorded so the audit trail shows sign-outs.
  r.post('/api/auth/logout', requireUser, async (ctx) => {
    try {
      const closeActiveShift = ctx.body?.closeActiveShift === true || ctx.query?.closeActiveShift === 'true';
      if (closeActiveShift) {
        await ctx.db.exec(
          `UPDATE shifts 
           SET status = 'closed', closed_at = now(), note = CASE 
             WHEN note IS NULL OR note = '' THEN 'Closed on cashier logout'
             ELSE note || ' (Closed on cashier logout)'
           END
           WHERE tenant_id = ? AND user_id = ? AND status = 'open'`,
          [ctx.user!.tenantId, ctx.user!.id],
        );
      }

      // Clear counter assignment if no active open shift exists (or if shift was closed on logout)
      const hasOpenShift = await ctx.db.one(
        "SELECT id FROM shifts WHERE tenant_id = ? AND user_id = ? AND status = 'open' LIMIT 1",
        [ctx.user!.tenantId, ctx.user!.id],
      );
      if (!hasOpenShift) {
        await ctx.db.exec(
          'UPDATE users SET counter_id = NULL, assigned_counter = NULL, updated_at = now() WHERE id = ? AND tenant_id = ?',
          [ctx.user!.id, ctx.user!.tenantId],
        );
      }
    } catch {}
    await audit(ctx.db, ctx, { action: 'auth.logout', entity: 'user', entityId: ctx.user!.id });
    return { ok: true };
  });

  // Changing your own password signs out every other device (their tokens carry the old password fingerprint).
  r.post('/api/auth/change-password', requireUser, async (ctx) => {
    rateLimit(`pw:${ctx.user!.id}`, 10, 15 * 60_000);
    const cur = V.str(ctx.body?.currentPassword, 'Current password', { required: true, max: 128 });
    const next = V.str(ctx.body?.newPassword, 'New password', { required: true, max: 128 });

    const u = await ctx.db.one<any>(
      `SELECT id, tenant_id, name, email, username, role, status, active, branch_id, password_hash, assigned_location, assigned_counter, allowed_locations
       FROM users WHERE id = ? AND tenant_id = ?`,
      [ctx.user!.id, ctx.user!.tenantId]
    );
    if (!u) throw unauthorized('User not found');

    if (!verifyPassword(cur, u.passwordHash)) {
      throw new HttpError(400, 'BAD_PASSWORD', 'Current password is incorrect', { field: 'Current password' });
    }

    const valErr = validateNewPassword(next, cur);
    if (valErr) {
      throw bad(valErr, 'VALIDATION', { field: 'New password' });
    }

    const passwordHash = hashPassword(next);
    const nextStatus = u.status === 'INVITED' ? 'ACTIVE' : (u.status || 'ACTIVE');

    await ctx.db.tx(async (q) => {
      await q.exec(
        `UPDATE users
         SET password_hash = ?,
             must_change_password = false,
             password_changed_at = now(),
             status = ?,
             updated_at = now()
         WHERE id = ?`,
        [passwordHash, nextStatus, u.id]
      );
      await audit(q, ctx, { action: 'auth.password_changed', entity: 'user', entityId: u.id });
    });

    u.passwordHash = passwordHash;
    u.mustChangePassword = false;
    u.status = nextStatus;

    const token = issueToken(u);
    const shop =
      (await ctx.db.one('SELECT * FROM tenants WHERE id = ?', [u.tenantId])) ||
      (await ctx.masterDb.one('SELECT * FROM tenants WHERE id = ?', [u.tenantId]));
    const subscription = await getTenantSubscription(ctx.masterDb, u.tenantId, { skipCache: true });
    const uv = userView(u);
    return {
      token,
      user: uv,
      shop: shopView(shop),
      perms: permsFor(u.role),
      role: uv.role,
      branchId: uv.branchId,
      subscription,
    };
  });

  // Step 5: Forgot-password flow with database tokens and single-use link
  r.post('/api/auth/forgot-password', async (ctx) => {
    const rawIdentifier = V.str(
      ctx.body?.identifier || ctx.body?.email || ctx.body?.username || ctx.body?.login,
      'Username or email ID',
      { required: true, max: 254 }
    ).trim();

    rateLimit(`forgot-pw:${ctx.ip}`, 5, 15 * 60_000);
    rateLimit(`forgot-pw-id:${rawIdentifier.toLowerCase()}`, 5, 15 * 60_000);

    const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawIdentifier);
    const cleanUsername = rawIdentifier.startsWith('@') ? rawIdentifier.slice(1) : rawIdentifier;

    let targetDb: DB = ctx.masterDb;
    let u: any = null;

    const candidates = await resolveCandidateTenantsFromDirectory(ctx.masterDb, rawIdentifier);
    for (const cand of candidates) {
      const tDb = await getTenantDb(cand.tenantId, ctx.masterDb).catch(() => ctx.masterDb);
      u = isEmail
        ? await tDb.one<any>(
            'SELECT id, tenant_id, name, email, username FROM users WHERE lower(email) = ? AND tenant_id = ? AND deleted_at IS NULL',
            [rawIdentifier.toLowerCase(), cand.tenantId]
          )
        : await tDb.one<any>(
            'SELECT id, tenant_id, name, email, username FROM users WHERE (lower(username) = ? OR lower(id) = ?) AND tenant_id = ? AND deleted_at IS NULL',
            [cleanUsername.toLowerCase(), rawIdentifier.toLowerCase(), cand.tenantId]
          );
      if (u) {
        targetDb = tDb;
        break;
      }
    }

    if (!u) {
      if (isEmail) {
        u = await ctx.masterDb.one<any>(
          'SELECT id, tenant_id, name, email, username FROM users WHERE lower(email) = ? AND deleted_at IS NULL',
          [rawIdentifier.toLowerCase()]
        );
      } else {
        u = await ctx.masterDb.one<any>(
          'SELECT id, tenant_id, name, email, username FROM users WHERE (lower(username) = ? OR lower(id) = ?) AND deleted_at IS NULL',
          [cleanUsername.toLowerCase(), rawIdentifier.toLowerCase()]
        );
      }
    }

    if (u && u.email) {
      const tenantId = u.tenantId ?? u.tenant_id;
      const rawToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
      const tokenId = newId('rst');
      const combinedToken = `${tenantId}.${rawToken}`;

      await targetDb.exec(
        `INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, created_at)
         VALUES (?, ?, ?, now() + interval '30 minutes', now())`,
        [tokenId, u.id, tokenHash]
      );

      const config = getMailerConfig();
      const resetUrl = `${config.appLoginUrl || 'http://localhost:3000'}/reset-password?token=${encodeURIComponent(combinedToken)}`;

      enqueuePasswordResetLinkEmail(targetDb, {
        tenantId,
        userId: u.id,
        toEmail: u.email,
        userName: u.name,
        resetUrl,
      }).catch((err) => {
        console.warn('[Forgot Password] Failed to enqueue email:', err.message);
      });
    }

    return {
      ok: true,
      message: "If an account exists, we've emailed a reset link.",
    };
  });

  r.post('/api/auth/reset-password', async (ctx) => {
    rateLimit(`reset-pw:${ctx.ip}`, 5, 15 * 60_000);
    const token = V.str(ctx.body?.token, 'Reset token', { required: true });
    const next = V.str(ctx.body?.newPassword, 'New password', { required: true, max: 128 });

    const valErr = validateNewPassword(next);
    if (valErr) throw bad(valErr, 'VALIDATION', { field: 'New password' });

    const trimmed = token.trim();
    const dotIdx = trimmed.indexOf('.');
    let targetDb: DB = ctx.masterDb;
    let rawToken = trimmed;
    if (dotIdx > 0) {
      const tid = trimmed.slice(0, dotIdx);
      rawToken = trimmed.slice(dotIdx + 1);
      targetDb = await getTenantDb(tid, ctx.masterDb).catch(() => ctx.masterDb);
    }

    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const record = await targetDb.one<any>(
      `SELECT t.id, t.user_id, t.expires_at, t.used_at, u.tenant_id, u.name
       FROM password_reset_tokens t
       JOIN users u ON u.id = t.user_id
       WHERE t.token_hash = ?`,
      [tokenHash]
    );

    if (!record || record.used_at || new Date(record.expires_at).getTime() < Date.now()) {
      throw bad('This password reset link is invalid or has expired.', 'EXPIRED_TOKEN');
    }

    const passwordHash = hashPassword(next);
    await targetDb.tx(async (q) => {
      await q.exec(
        `UPDATE users
         SET password_hash = ?,
             must_change_password = false,
             password_changed_at = now(),
             status = CASE WHEN status = 'INVITED' THEN 'ACTIVE' ELSE status END,
             updated_at = now()
         WHERE id = ?`,
        [passwordHash, record.user_id]
      );
      await q.exec('UPDATE password_reset_tokens SET used_at = now() WHERE id = ?', [record.id]);
      await audit(q, ctx, { action: 'auth.password_reset', entity: 'user', entityId: record.user_id });
    });

    return { ok: true, message: 'Password reset. Sign in with your new password.' };
  });

  // Return ONLY public demo businesses (t_demo_*) for preview and sandbox exploration.
  // Real registered customer businesses are NEVER leaked here!
  r.get('/api/auth/demo-businesses', async (ctx) => {
    const rows = await ctx.masterDb.query(
      `SELECT t.id, t.name, t.business_type as "businessType", t.gstin, t.phone, t.address, t.invoice_prefix as "invoicePrefix",
              COALESCE(u.email, t.email, t.owner_email) as "ownerEmail", COALESCE(u.name, t.owner_name) as "ownerName"
       FROM tenants t
       LEFT JOIN users u ON u.tenant_id = t.id AND u.role = 'owner'
       WHERE t.id LIKE 't_demo_%'
       ORDER BY t.created_at ASC`
    );
    return { businesses: rows };
  });

  // Switch to another demo business without re-entering credentials (strictly demo only!)
  r.post('/api/auth/demo-switch', async (ctx) => {
    const tenantId = ctx.body?.tenantId;
    if (!tenantId) throw bad('tenantId is required', 'VALIDATION');
    if (!String(tenantId).startsWith('t_demo_')) {
      throw new HttpError(403, 'FORBIDDEN', 'Access denied: Cannot switch to private customer business');
    }
    const targetDb = await getTenantDb(tenantId, ctx.masterDb).catch(() => ctx.masterDb);
    const u = await targetDb.one(
      `SELECT u.id, u.tenant_id, u.name, u.email, u.role, u.active, u.password_hash 
       FROM users u 
       WHERE u.tenant_id = ? AND u.role = 'owner' LIMIT 1`,
      [tenantId]
    );
    if (!u) throw new HttpError(404, 'NOT_FOUND', 'Demo business account not found');
    const shop = await targetDb.one('SELECT * FROM tenants WHERE id = ?', [u.tenantId]);
    const subscription = await getTenantSubscription(ctx.masterDb, u.tenantId, { skipCache: true });
    return { token: issueToken(u), user: userView(u), shop: shopView(shop), perms: permsFor(u.role), subscription };
  });

  // Return ONLY the businesses belonging to the current authenticated user
  r.get('/api/auth/my-businesses', requireUser, async (ctx) => {
    const user = ctx.user!;
    const rows = await ctx.masterDb.query(
      `SELECT DISTINCT t.id, t.name, t.business_type as "businessType", t.gstin, t.phone, t.address, t.invoice_prefix as "invoicePrefix",
              COALESCE(d.email, t.email, t.owner_email) as "ownerEmail", COALESCE(t.owner_name, ?) as "ownerName", t.created_at
       FROM tenants t
       JOIN master_user_directory d ON d.tenant_id = t.id
       WHERE d.user_id = ? OR (lower(d.email) = lower(?) AND d.role = 'owner')
       ORDER BY t.created_at ASC`,
      [user.name, user.id, user.email]
    );

    if (rows.length === 0) {
      const currentShop =
        (await ctx.db.one('SELECT * FROM tenants WHERE id = ?', [user.tenantId])) ||
        (await ctx.masterDb.one('SELECT * FROM tenants WHERE id = ?', [user.tenantId]));
      if (currentShop) {
        rows.push({
          id: currentShop.id,
          name: currentShop.name,
          businessType: currentShop.businessType,
          gstin: currentShop.gstin,
          phone: currentShop.phone,
          address: currentShop.address,
          invoicePrefix: currentShop.invoicePrefix,
          ownerEmail: user.email,
          ownerName: user.name,
        });
      }
    }

    return { businesses: rows };
  });

  // Switch between user's own registered businesses/branches
  r.post('/api/auth/my-business-switch', requireUser, async (ctx) => {
    const tenantId = ctx.body?.tenantId;
    if (!tenantId) throw bad('tenantId is required', 'VALIDATION');
    const user = ctx.user!;
    const dirMatch = await ctx.masterDb.one(
      `SELECT user_id FROM master_user_directory
       WHERE tenant_id = ? AND (user_id = ? OR (lower(email) = lower(?) AND role = 'owner'))
       LIMIT 1`,
      [tenantId, user.id, user.email]
    );
    const targetDb = await getTenantDb(tenantId, ctx.masterDb).catch(() => ctx.masterDb);
    const u = await targetDb.one(
      `SELECT u.id, u.tenant_id, u.name, u.email, u.role, u.active, u.password_hash 
       FROM users u 
       WHERE u.tenant_id = ? AND (u.id = ? OR (lower(u.email) = lower(?) AND u.role = 'owner'))
       LIMIT 1`,
      [tenantId, dirMatch?.userId || user.id, user.email]
    );
    if (!u) {
      throw new HttpError(403, 'FORBIDDEN', 'Access denied: You do not have permission to access this business.');
    }
    const shop =
      (await targetDb.one('SELECT * FROM tenants WHERE id = ?', [u.tenantId])) ||
      (await ctx.masterDb.one('SELECT * FROM tenants WHERE id = ?', [u.tenantId]));
    const subscription = await getTenantSubscription(ctx.masterDb, u.tenantId, { skipCache: true });
    return { token: issueToken(u), user: userView(u), shop: shopView(shop), perms: permsFor(u.role), subscription };
  });
}
