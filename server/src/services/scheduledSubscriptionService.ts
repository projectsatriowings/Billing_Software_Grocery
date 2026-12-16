import { newId } from '../security.ts';

export async function ensureScheduledSubscriptionsTable(q: any): Promise<void> {
  await q.exec(`
    CREATE TABLE IF NOT EXISTS scheduled_subscriptions (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      subscription_id TEXT NOT NULL DEFAULT '',
      plan_id TEXT NOT NULL DEFAULT '',
      plan_code TEXT NOT NULL DEFAULT 'STANDARD',
      pro_store_option INTEGER,
      billing_cycle TEXT NOT NULL DEFAULT 'monthly',
      duration_days INTEGER NOT NULL DEFAULT 30,
      amount_minor INTEGER NOT NULL DEFAULT 0,
      payment_ref TEXT,
      payment_order_id TEXT,
      purchase_date TIMESTAMPTZ NOT NULL DEFAULT now(),
      scheduled_start_date TIMESTAMPTZ NOT NULL,
      scheduled_expiry_date TIMESTAMPTZ NOT NULL,
      status TEXT NOT NULL DEFAULT 'scheduled',
      activated_at TIMESTAMPTZ,
      cancelled_at TIMESTAMPTZ,
      metadata JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await q.exec(`ALTER TABLE scheduled_subscriptions ADD COLUMN IF NOT EXISTS plan_id TEXT NOT NULL DEFAULT ''`).catch(() => {});
  await q.exec(`ALTER TABLE scheduled_subscriptions ADD COLUMN IF NOT EXISTS plan_code TEXT NOT NULL DEFAULT 'STANDARD'`).catch(() => {});
  await q.exec(`ALTER TABLE scheduled_subscriptions ADD COLUMN IF NOT EXISTS duration_days INTEGER NOT NULL DEFAULT 30`).catch(() => {});
  await q.exec(`ALTER TABLE scheduled_subscriptions ADD COLUMN IF NOT EXISTS payment_order_id TEXT`).catch(() => {});
  await q.exec(`ALTER TABLE scheduled_subscriptions ADD COLUMN IF NOT EXISTS purchase_date TIMESTAMPTZ NOT NULL DEFAULT now()`).catch(() => {});
  await q.exec(`ALTER TABLE scheduled_subscriptions ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ`).catch(() => {});
  await q.exec(`ALTER TABLE scheduled_subscriptions ADD COLUMN IF NOT EXISTS metadata JSONB`).catch(() => {});
  await q.exec(`ALTER TABLE scheduled_subscriptions ALTER COLUMN scheduled_plan_id DROP NOT NULL`).catch(() => {});
  await q.exec(`ALTER TABLE scheduled_subscriptions ALTER COLUMN scheduled_plan_code DROP NOT NULL`).catch(() => {});
  await q.exec(`CREATE INDEX IF NOT EXISTS idx_sched_subs_tenant_status_start ON scheduled_subscriptions (tenant_id, status, scheduled_start_date)`).catch(() => {});
}

export function mapScheduledRow(row: any) {
  return {
    id: row.id,
    tenantId: row.tenantId ?? row.tenant_id,
    subscriptionId: row.subscriptionId ?? row.subscription_id ?? '',
    planId: row.planId ?? row.plan_id ?? row.scheduledPlanId ?? row.scheduled_plan_id ?? '',
    planCode: String(row.planCode ?? row.plan_code ?? row.scheduledPlanCode ?? row.scheduled_plan_code ?? 'STANDARD').toUpperCase(),
    proStoreOption: row.proStoreOption ?? row.pro_store_option ?? null,
    billingCycle: (row.billingCycle ?? row.billing_cycle) === 'yearly' ? ('yearly' as const) : ('monthly' as const),
    durationDays: Number(row.durationDays ?? row.duration_days ?? 30),
    amountMinor: Number(row.amountMinor ?? row.amount_minor ?? 0),
    paymentRef: row.paymentRef ?? row.payment_ref ?? null,
    paymentOrderId: row.paymentOrderId ?? row.payment_order_id ?? null,
    purchaseDate: row.purchaseDate ?? row.purchase_date ?? row.createdAt ?? row.created_at,
    scheduledStartDate: row.scheduledStartDate ?? row.scheduled_start_date,
    scheduledExpiryDate: row.scheduledExpiryDate ?? row.scheduled_expiry_date,
    status: (row.status === 'activated' ? 'active' : row.status) as 'scheduled' | 'active' | 'cancelled',
    activatedAt: row.activatedAt ?? row.activated_at ?? null,
    cancelledAt: row.cancelledAt ?? row.cancelled_at ?? null,
    metadata: row.metadata ?? null,
    createdAt: row.createdAt ?? row.created_at,
    updatedAt: row.updatedAt ?? row.updated_at,
  };
}

export async function activateDueScheduledSubscriptions(q: any, tenantId?: string): Promise<number> {
  await ensureScheduledSubscriptionsTable(q);
  const dueRows = await q.query(
    tenantId
      ? `SELECT * FROM scheduled_subscriptions
         WHERE tenant_id = ? AND status = 'scheduled'
           AND (scheduled_start_date <= now() OR (scheduled_start_date AT TIME ZONE 'Asia/Kolkata')::date <= (now() AT TIME ZONE 'Asia/Kolkata')::date)
         ORDER BY scheduled_start_date ASC`
      : `SELECT * FROM scheduled_subscriptions
         WHERE status = 'scheduled'
           AND (scheduled_start_date <= now() OR (scheduled_start_date AT TIME ZONE 'Asia/Kolkata')::date <= (now() AT TIME ZONE 'Asia/Kolkata')::date)
         ORDER BY scheduled_start_date ASC`,
    tenantId ? [tenantId] : []
  );

  let activatedCount = 0;
  for (const rawRow of dueRows) {
    const row = mapScheduledRow(rawRow);
    const durationDays = Math.max(1, row.durationDays || (row.billingCycle === 'yearly' ? 365 : 30));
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
      [row.planCode, row.planCode.toLowerCase(), row.proStoreOption, row.tenantId]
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
      [row.planId, row.proStoreOption, row.billingCycle, startIso, expiryIso, row.tenantId]
    );

    await q.exec(
      `UPDATE scheduled_subscriptions
       SET status = 'active',
           activated_at = now(),
           updated_at = now()
       WHERE id = ?`,
      [row.id]
    );

    await q.exec(
      `INSERT INTO subscription_history
        (id, subscription_id, tenant_id, action, new_plan_id, previous_status, new_status, billing_cycle, amount_minor, payment_status, payment_ref, start_date, expiry_date, performed_by_name, notes)
       VALUES (?, ?, ?, 'scheduled_upgrade_activated', ?, 'expired', 'active', ?, ?, 'paid', ?, ?::timestamptz, ?::timestamptz, 'System Scheduler', ?)`,
      [
        newId('subh'),
        row.subscriptionId || null,
        row.tenantId,
        row.planId || null,
        row.billingCycle,
        row.amountMinor,
        row.paymentRef || null,
        startIso,
        expiryIso,
        `Scheduled upgrade (${row.planCode} ${row.billingCycle}) activated automatically.`,
      ]
    );

    activatedCount++;
  }
  return activatedCount;
}
