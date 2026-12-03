import crypto from 'node:crypto';
import { requireUser } from '../auth.ts';
import { env } from '../env.ts';
import { bad, forbidden, notFound, type Router } from '../http.ts';
import { newId, verifyWebhookSignature } from '../security.ts';
import { j } from '../db/index.ts';
import { getActiveTenantPoolStats, sanitizeDbErrorMessage } from '../db/tenantManager.ts';
import {
  getTenantSubscription,
  invalidateSubscriptionCache,
  listPlans,
} from '../services/subscriptionService.ts';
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

async function markTenantPaymentVerifiedAndProvision(
  masterDb: any,
  params: {
    tenantId: string;
    planCode?: string;
    billingCycle?: 'monthly' | 'yearly';
    amountMinor?: number;
    paymentRef?: string;
    orderId?: string | null;
    gateway?: string;
    actorId?: string | null;
    actorName?: string | null;
  }
) {
  const tenant = await masterDb.one('SELECT * FROM tenants WHERE id = ?', [params.tenantId]);
  if (!tenant) throw notFound('Tenant');

  const planCode = String(
    params.planCode || tenant.subscriptionPlan || tenant.subscription_plan || tenant.plan || 'STANDARD'
  ).toUpperCase();
  const billingCycle = params.billingCycle === 'yearly' ? 'yearly' : 'monthly';
  const plan =
    (await masterDb.one('SELECT * FROM subscription_plans WHERE upper(code) = ? LIMIT 1', [planCode])) ||
    (await masterDb.one('SELECT * FROM subscription_plans ORDER BY sort_order ASC LIMIT 1'));

  const durationDays =
    billingCycle === 'yearly' ? 365 : Math.max(1, Number(plan?.durationDays ?? plan?.duration_days ?? 30));
  const now = new Date();
  const expiry = new Date(now.getTime() + durationDays * 86400_000);

  await masterDb.tx(async (q: any) => {
    if (params.orderId) {
      await q.exec(
        `UPDATE platform_payment_orders
         SET status = 'paid',
             gateway_payment_id = COALESCE(?, gateway_payment_id),
             verified_at = now(),
             updated_at = now()
         WHERE id = ? OR gateway_order_id = ?`,
        [params.paymentRef || null, params.orderId, params.orderId]
      );
    }

    await q.exec(
      `UPDATE tenants
       SET payment_status = 'paid',
           subscription_plan = ?,
           plan = ?,
           subscription_status = CASE
             WHEN provisioning_status = 'active' AND encrypted_database_url IS NOT NULL THEN 'active'
             ELSE 'payment_verified'
           END,
           provisioning_status = CASE
             WHEN provisioning_status = 'active' AND encrypted_database_url IS NOT NULL THEN 'active'
             ELSE 'payment_verified'
           END,
           updated_at = now()
       WHERE id = ?`,
      [plan?.code || planCode, String(plan?.code || planCode).toLowerCase(), params.tenantId]
    );

    const existingSub = await q.one('SELECT * FROM customer_subscriptions WHERE tenant_id = ?', [params.tenantId]);
    if (existingSub) {
      const nextSubStatus =
        (tenant.provisioningStatus === 'active' || tenant.provisioning_status === 'active') &&
        (tenant.encryptedDatabaseUrl || tenant.encrypted_database_url)
          ? 'active'
          : 'payment_verified';

      await q.exec(
        `UPDATE customer_subscriptions
         SET plan_id = COALESCE(?, plan_id),
             billing_cycle = ?,
             start_date = ?::timestamptz,
             expiry_date = ?::timestamptz,
             status = ?,
             payment_status = 'paid',
             activated_by = COALESCE(?, activated_by),
             activated_by_name = COALESCE(?, activated_by_name),
             activated_at = now(),
             notes = ?,
             updated_at = now()
         WHERE tenant_id = ?`,
        [
          plan?.id || null,
          billingCycle,
          now.toISOString(),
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
          Number(params.amountMinor ?? 0),
          params.paymentRef || null,
          now.toISOString(),
          expiry.toISOString(),
          params.actorId || null,
          params.actorName || `${params.gateway || 'Payment'} Gateway`,
          'Subscription payment verified; initiating/updating workspace.',
        ]
      );
    }
  });

  invalidateSubscriptionCache(params.tenantId);

  // Trigger idempotent Neon database provisioning & migrations
  const provResult = await provisionTenantDatabase(masterDb, params.tenantId, {
    actorId: params.actorId || undefined,
    actorName: params.actorName || `${params.gateway || 'Payment'} Provisioner`,
  });

  const subscription = await getTenantSubscription(masterDb, params.tenantId, { skipCache: true });
  return { provisioning: provResult, subscription };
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

    const body = (ctx.body ?? {}) as { planCode?: string; billingCycle?: 'monthly' | 'yearly' };
    const planCode = String(body.planCode || 'STANDARD').trim().toUpperCase();
    const billingCycle = body.billingCycle === 'yearly' ? 'yearly' : 'monthly';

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
        (id, tenant_id, plan_code, billing_cycle, amount_minor, currency, gateway, gateway_order_id, status, metadata)
       VALUES (?, ?, ?, ?, ?, 'INR', ?, ?, 'created', ?::jsonb)`,
      [orderId, tenantId, plan.code, billingCycle, amountMinor, gateway, gatewayOrderId, j({ userId: ctx.user!.id })]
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
      planCode: order.planCode ?? order.plan_code,
      billingCycle: (order.billingCycle ?? order.billing_cycle) === 'yearly' ? 'yearly' : 'monthly',
      amountMinor: Number(order.amountMinor ?? order.amount_minor ?? 0),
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

  // 3. Server-to-server Razorpay Platform Subscription Webhook (idempotent + signature-verified)
  r.post('/api/webhooks/platform/razorpay', async (ctx) => {
    const webhookSecret = env.platformRazorpayWebhookSecret?.trim();
    if (!webhookSecret) {
      throw forbidden('Platform Razorpay webhook secret is not configured.');
    }

    const signature = ctx.req.headers['x-razorpay-signature'] as string | undefined;
    const rawBody = ctx.raw ? ctx.raw.toString('utf8') : JSON.stringify(ctx.body || {});
    if (!verifyWebhookSignature(rawBody, signature, webhookSecret)) {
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
    const notes = payEntity?.notes || orderEntity?.notes || {};
    const rzpOrderId = payEntity?.order_id || orderEntity?.id || null;
    const rzpPaymentId = payEntity?.id || null;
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
      payEntity?.status === 'captured';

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
      return { status: 'ok', processed: true, tenantId, provisioningStatus: res.provisioning.provisioningStatus };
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
    return { success: res.provisioningStatus === 'active', provisioning: res, subscription };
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
    return { success: res.provisioningStatus === 'active', provisioning: res, subscription };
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
}
