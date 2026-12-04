import { requireFeature, requireUser } from '../auth.ts';
import { bad, type Router } from '../http.ts';
import { computeShiftFinancials } from './shifts.ts';
import { isMultiBranchEnabled } from '../branchScope.ts';

/** Helper to format YYYY-MM-DD in shop timezone */
function getShopDateYMD(date: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const y = parts.find((p) => p.type === 'year')?.value || '2026';
  const m = parts.find((p) => p.type === 'month')?.value || '01';
  const d = parts.find((p) => p.type === 'day')?.value || '01';
  return `${y}-${m}-${d}`;
}

/** Get shop time parts (hour, minute, second) */
function getShopTimeParts(date: Date, timezone: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const hour = parseInt(parts.find((p) => p.type === 'hour')?.value || '0', 10);
  const minute = parseInt(parts.find((p) => p.type === 'minute')?.value || '0', 10);
  const second = parseInt(parts.find((p) => p.type === 'second')?.value || '0', 10);
  return { hour, minute, second };
}

/** Format hour to range string, e.g. 12 -> "12–1 PM" */
function formatHourRange(hour: number): string {
  const startPeriod = hour >= 12 ? 'PM' : 'AM';
  const endHour = (hour + 1) % 24;
  const endPeriod = endHour >= 12 ? 'PM' : 'AM';

  const displayStart = hour % 12 === 0 ? 12 : hour % 12;
  const displayEnd = endHour % 12 === 0 ? 12 : endHour % 12;

  if (startPeriod === endPeriod) {
    return `${displayStart}–${displayEnd} ${startPeriod}`;
  }
  return `${displayStart} ${startPeriod}–${displayEnd} ${endPeriod}`;
}

/** Format single hour label, e.g. 8 -> "8am", 12 -> "12pm" */
function formatHourTick(hour: number): string {
  const period = hour >= 12 ? 'pm' : 'am';
  const display = hour % 12 === 0 ? 12 : hour % 12;
  return `${display}${period}`;
}

export function parseCounters(v: any): string[] {
  if (Array.isArray(v)) {
    const list = v
      .map((item) => (typeof item === 'string' ? item.trim() : String(item?.name || item?.code || item).trim()))
      .filter(Boolean);
    return list.length > 0 ? Array.from(new Set(list)) : ['COUNTER-1'];
  }
  if (typeof v === 'string') {
    try {
      const parsed = JSON.parse(v);
      if (Array.isArray(parsed)) {
        const list = parsed
          .map((item) => (typeof item === 'string' ? item.trim() : String(item?.name || item?.code || item).trim()))
          .filter(Boolean);
        return list.length > 0 ? Array.from(new Set(list)) : ['COUNTER-1'];
      }
      if (parsed && typeof parsed === 'string' && parsed.trim()) return [parsed.trim()];
    } catch {
      if (v.trim()) return [v.trim()];
    }
  }
  return ['COUNTER-1'];
}

export function formatCounterDisplayName(code: string): string {
  if (!code) return 'Counter 1';
  const trimmed = code.trim();
  const m = trimmed.match(/^counter[_\-\s]*(\d+)$/i);
  if (m) return `Counter ${parseInt(m[1], 10)}`;
  const mCode = trimmed.match(/^[A-Z0-9]+[_\-]C(?:0*)(\d+)$/i);
  if (mCode) return `Counter ${parseInt(mCode[1], 10)}`;
  if (trimmed.toUpperCase().includes('EXP')) return 'Express Counter';
  return trimmed;
}

const PAYMENT_MODE_COLORS: Record<string, string> = {
  upi: '#8b5cf6',
  cash: '#10b981',
  card: '#3b82f6',
  credit: '#f59e0b',
  bank: '#06b6d4',
  cheque: '#64748b',
};

// In-memory cache for ultra-fast dashboard queries (TTL: 3.5s)
interface CachedTodayDashboard {
  data: any;
  expiresAt: number;
}
const todayDashboardCache = new Map<string, CachedTodayDashboard>();

export function invalidateTodayDashboardCache(tenantId?: string) {
  if (!tenantId) {
    todayDashboardCache.clear();
    return;
  }
  for (const key of todayDashboardCache.keys()) {
    if (key.startsWith(`${tenantId}:`)) {
      todayDashboardCache.delete(key);
    }
  }
}

export function registerDashboard(r: Router) {
  r.get('/api/dashboard/today', requireFeature('dashboard'), async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const userRole = ctx.user!.role;
    const isOwnerOrManager = ['owner', 'manager'].includes(userRole);
    const isOwner = userRole === 'owner';
    const isManager = userRole === 'manager';
    const isCashier = userRole === 'cashier';

    const rawBranchParam = (
      (ctx.query.branch as string) ||
      (ctx.query.branchId as string) ||
      (ctx.query.branchCode as string) ||
      (ctx.req.headers['x-branch-id'] as string) ||
      ''
    ).trim();

    const multiBranch = await isMultiBranchEnabled(ctx);
    const isSuperAdmin =
      !multiBranch ||
      userRole === 'owner' ||
      (userRole as string) === 'admin' ||
      String(userRole).toUpperCase() === 'SUPER_ADMIN';

    // 1. Fetch authorized branches and timezone concurrently
    let branchWhereClause = 'WHERE b.tenant_id = ?';
    const branchQueryParams: unknown[] = [tenantId];

    if (multiBranch && !isSuperAdmin) {
      const userBranchId = ctx.user!.branchId;
      if (!userBranchId) {
        throw bad("Your account isn't linked to a branch. Contact your admin.", 'NO_BRANCH');
      }
      branchWhereClause += ' AND (b.id = ? OR b.code = ?)';
      branchQueryParams.push(userBranchId, userBranchId);
    }

    const [tenantRow, branchRows] = await Promise.all([
      ctx.db.one<any>('SELECT timezone FROM tenants WHERE id = ?', [tenantId]),
      ctx.db.query<any>(
        `SELECT b.*, u.name AS manager_name,
           (SELECT json_agg(c.code ORDER BY c.code ASC) FROM counters c WHERE c.branch_id = b.id AND c.tenant_id = b.tenant_id AND c.status = 'ACTIVE') AS dynamic_counters,
           (SELECT json_agg(json_build_object('id', c.id, 'name', c.name, 'code', c.code, 'status', c.status) ORDER BY c.code ASC) FROM counters c WHERE c.branch_id = b.id AND c.tenant_id = b.tenant_id AND c.status = 'ACTIVE') AS dynamic_counter_details
         FROM branches b
         LEFT JOIN users u ON u.id = b.manager_id
         ${branchWhereClause}
         ORDER BY b.code = 'MAIN' DESC, b.code ASC`,
        branchQueryParams,
      ),
    ]);

    const tz = tenantRow?.timezone || 'Asia/Kolkata';

    if (multiBranch && !isSuperAdmin && branchRows.length === 0) {
      throw bad("Your account isn't linked to a branch. Contact your admin.", 'NO_BRANCH');
    }

    // 2. Identify active branch requested by client
    const requestedBranchParam =
      rawBranchParam && !['true', 'false', 'undefined', 'null'].includes(rawBranchParam.toLowerCase())
        ? rawBranchParam
        : '';

    // Enforce role permission for 'all'
    if (multiBranch && !isSuperAdmin && requestedBranchParam.toLowerCase() === 'all') {
      throw bad('Unauthorized branch access. Only super admins can view overall data across all branches.', 'FORBIDDEN');
    }

    // Determine user's assigned branch code for non-super-admin
    let userAssignedBranchCode = ctx.user!.assignedLocation || 'MAIN';
    const userBranchId = ctx.user!.branchId;
    if (userBranchId) {
      const userBr = branchRows.find(
        (b: any) => b.id === userBranchId || (b.code && b.code.toUpperCase() === userBranchId.toUpperCase())
      );
      if (userBr) userAssignedBranchCode = userBr.code;
    }

    let isAllBranches = false;
    let activeBranch: any = null;

    if (!multiBranch) {
      isAllBranches = true;
      const allCounters = Array.from(new Set(branchRows.flatMap((b: any) => parseCounters(b.counters))));
      activeBranch = {
        id: 'all',
        code: 'all',
        name: branchRows[0]?.name || 'Main Store',
        counters: allCounters.length > 0 ? allCounters : ['COUNTER-1'],
      };
    } else if (isSuperAdmin) {
      if (requestedBranchParam.toLowerCase() === 'all') {
        isAllBranches = true;
        const allCounters = Array.from(new Set(branchRows.flatMap((b: any) => parseCounters(b.counters))));
        activeBranch = {
          id: 'all',
          code: 'all',
          name: 'All branches (overall)',
          counters: allCounters.length > 0 ? allCounters : ['COUNTER-1'],
        };
      } else if (requestedBranchParam) {
        const match = branchRows.find(
          (b: any) => b.id === requestedBranchParam || b.code.toUpperCase() === requestedBranchParam.toUpperCase()
        );
        if (match) {
          activeBranch = match;
        } else {
          isAllBranches = true;
          activeBranch = {
            id: 'all',
            code: 'all',
            name: 'All branches (overall)',
            counters: ['COUNTER-1'],
          };
        }
      } else {
        // Default on login for super admin: "All branches (overall)"
        isAllBranches = true;
        activeBranch = {
          id: 'all',
          code: 'all',
          name: 'All branches (overall)',
          counters: ['COUNTER-1'],
        };
      }
    } else {
      // Non-super-admin: strictly restricted to their assigned branch
      if (requestedBranchParam) {
        const match = branchRows.find(
          (b: any) => b.id === requestedBranchParam || b.code.toUpperCase() === requestedBranchParam.toUpperCase()
        );
        if (!match) {
          const isCounterParam = /^counter[_-\s]*\d+$/i.test(requestedBranchParam) || /^express$/i.test(requestedBranchParam);
          if (!isCounterParam && (isCashier || isManager)) {
            throw bad('Unauthorized branch access.', 'FORBIDDEN');
          }
        }
      }
      activeBranch = branchRows[0];
    }

    // 0. Ultra-fast in-memory cache check with accurate branch key
    const effectiveBranchKey = isAllBranches ? 'ALL' : (activeBranch.code || activeBranch.id).toUpperCase();
    const cacheKey = `${tenantId}:${effectiveBranchKey}:${userRole}:${ctx.user!.id}`;
    const cached = todayDashboardCache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.data;
    }

    // 3. Branch transactions filtering
    let invBranchClause = '';
    let invBranchParams: string[] = [];
    let invDirectBranchClause = '';
    let invDirectBranchParams: string[] = [];
    let payBranchClause = '';
    let payBranchParams: string[] = [];
    let smBranchClause = '';
    let smBranchParams: string[] = [];
    let itemBranchClause = '';
    let itemBranchParams: string[] = [];

    if (!isAllBranches && activeBranch?.id) {
      invBranchClause = ' AND i.branch_id = ?';
      invBranchParams = [activeBranch.id];

      invDirectBranchClause = ' AND branch_id = ?';
      invDirectBranchParams = [activeBranch.id];

      payBranchClause = ' AND p.branch_id = ?';
      payBranchParams = [activeBranch.id];

      smBranchClause = ' AND sm.branch_id = ?';
      smBranchParams = [activeBranch.id];

      itemBranchClause = ' AND i.branch_id = ?';
      itemBranchParams = [activeBranch.id];
    }

    const now = new Date();
    const todayYMD = getShopDateYMD(now, tz);
    const { hour: currentHour, minute: currentMinute } = getShopTimeParts(now, tz);

    // Previous calendar day (Yesterday) in shop timezone
    const dYesterday = new Date(todayYMD + 'T12:00:00Z');
    dYesterday.setUTCDate(dYesterday.getUTCDate() - 1);
    const compDateYMD = getShopDateYMD(dYesterday, tz);

    // Cutoff timestamp for comparison metrics: exactly 24 hours ago
    const compCutoff = new Date(now.getTime() - 24 * 60 * 60 * 1000);

    const weekdayFormatter = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'long' });
    const fullDateFormatter = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    });
    const timeFormatter = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    });

    const todayWeekday = weekdayFormatter.format(now);
    const compWeekday = weekdayFormatter.format(dYesterday);
    const compWeekdayShort = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short' }).format(dYesterday);
    const todayFormattedDate = fullDateFormatter.format(now);
    const nowTimeStr = timeFormatter.format(now);

    const openingHour = 8;
    const closingHour = 21;

    // Shift query parameters
    const counterParam = ((ctx.query.counter as string) || (ctx.query.location as string) || '').trim();

    let shiftSql = `SELECT s.*, u.name AS user_name, u.role AS user_role
       FROM shifts s
       JOIN users u ON u.id = s.user_id
       WHERE s.tenant_id = ? AND s.user_id = ? AND s.status = 'open'`;
    const shiftParams: any[] = [tenantId, ctx.user!.id];

    if (!isAllBranches && activeBranch?.id) {
      shiftSql += ' AND s.branch_id = ?';
      shiftParams.push(activeBranch.id);
    }
    shiftSql += ' ORDER BY s.opened_at DESC LIMIT 1';

    // Resolve active counters for this branch from database records
    let activeCounters: Array<{ id: string; code: string; name: string }> = [];
    if (activeBranch?.id) {
      const dbCounters = isAllBranches
        ? await ctx.db.query<any>(
            "SELECT id, code, name, status FROM counters WHERE tenant_id = ? AND status = 'ACTIVE' ORDER BY branch_id ASC, code ASC",
            [tenantId],
          )
        : await ctx.db.query<any>(
            "SELECT id, code, name, status FROM counters WHERE tenant_id = ? AND branch_id = ? AND status = 'ACTIVE' ORDER BY code ASC",
            [tenantId, activeBranch.id],
          );
      if (dbCounters && dbCounters.length > 0) {
        activeCounters = dbCounters.map((c) => ({
          id: c.id,
          code: c.code,
          name: c.name || formatCounterDisplayName(c.code),
        }));
      }
    }

    if (activeCounters.length === 0) {
      const rawDetails = activeBranch?.dynamicCounterDetails || activeBranch?.dynamic_counter_details;
      if (Array.isArray(rawDetails) && rawDetails.length > 0) {
        activeCounters = rawDetails
          .filter((c: any) => c && c.id && c.status !== 'DISABLED')
          .map((c: any) => ({
            id: c.id,
            code: c.code,
            name: c.name || formatCounterDisplayName(c.code),
          }));
      }
    }

    const assignedCounters: string[] = activeCounters.map((c) => c.code);

    // ── STRICT ISOLATION: RETAIL VS WHOLESALE B2B INVOICES ──────────────────
    // Does not identify transaction types using product or customer names.
    // Strictly uses stored invoice_type, invoice number prefix (WH-), and wholesale counter.
    const WHOLESALE_CONDITION = `(
      i.invoice_type = 'wholesale'
      OR i.number LIKE 'WH-%'
      OR i.number LIKE 'WH%'
      OR i.counter = 'WHOLESALE'
    )`;

    const RETAIL_CONDITION = `NOT (
      i.invoice_type = 'wholesale'
      OR i.number LIKE 'WH-%'
      OR i.number LIKE 'WH%'
      OR i.counter = 'WHOLESALE'
    )`;

    const RETAIL_DIRECT_CONDITION = `NOT (
      invoice_type = 'wholesale'
      OR number LIKE 'WH-%'
      OR number LIKE 'WH%'
      OR counter = 'WHOLESALE'
    )`;

    // 4. PARALLELIZE ALL DATABASE QUERIES CONCURRENTLY VIA Promise.all
    const [
      todaySalesRes,
      compSalesRes,
      cogsRes,
      itemsSoldRes,
      todayHourlyRows,
      compHourlyRows,
      paymentRows,
      refundRows,
      topSellersRows,
      stockAttentionRows,
      shiftRow,
      todayCounterInvoicesRows,
      todayWholesaleSalesRes,
      todayWholesaleItemsRes,
      compWholesaleSalesRes,
      wholesaleTopItemsRows,
      wholesalePaymentRows,
      todayWholesaleCogsRes,
    ] = await Promise.all([
      // 1. Today sales (Retail Only)
      ctx.db.one<any>(
        `SELECT
          COUNT(DISTINCT CASE WHEN i.kind = 'sale' THEN i.id END)::int AS bills_count,
          COALESCE(SUM(CASE WHEN i.kind = 'sale' THEN i.total_minor ELSE 0 END), 0)::bigint AS gross_sales,
          COALESCE(SUM(CASE WHEN i.kind = 'sale' THEN i.taxable_minor ELSE 0 END), 0)::bigint AS gross_taxable,
          COALESCE(SUM(CASE WHEN i.kind = 'sale' THEN i.cgst_minor ELSE 0 END), 0)::bigint AS gross_cgst,
          COALESCE(SUM(CASE WHEN i.kind = 'sale' THEN i.sgst_minor ELSE 0 END), 0)::bigint AS gross_sgst,
          COALESCE(SUM(CASE WHEN i.kind = 'sale' THEN i.igst_minor ELSE 0 END), 0)::bigint AS gross_igst,
          COALESCE(SUM(CASE WHEN i.kind = 'sale' THEN i.balance_minor ELSE 0 END), 0)::bigint AS credit_unpaid,
          COUNT(DISTINCT CASE WHEN i.kind = 'credit_note' THEN i.id END)::int AS returns_count,
          COALESCE(SUM(CASE WHEN i.kind = 'credit_note' THEN i.total_minor ELSE 0 END), 0)::bigint AS returns_total,
          COALESCE(SUM(CASE WHEN i.kind = 'credit_note' THEN i.cgst_minor ELSE 0 END), 0)::bigint AS returns_cgst,
          COALESCE(SUM(CASE WHEN i.kind = 'credit_note' THEN i.sgst_minor ELSE 0 END), 0)::bigint AS returns_sgst,
          COALESCE(SUM(CASE WHEN i.kind = 'credit_note' THEN i.igst_minor ELSE 0 END), 0)::bigint AS returns_igst
         FROM invoices i
         WHERE i.tenant_id = ?
           AND (i.bdate = ? OR (i.created_at AT TIME ZONE ?)::date = ?::date)
           AND i.status = 'posted'
           AND i.kind IN ('sale', 'credit_note')
           AND ${RETAIL_CONDITION}
           ${invBranchClause}`,
        [tenantId, todayYMD, tz, todayYMD, ...invBranchParams],
      ),

      // 2. Comparison sales (yesterday, Retail Only)
      ctx.db.one<any>(
        `SELECT
          COUNT(DISTINCT CASE WHEN i.kind = 'sale' THEN i.id END)::int AS bills_count,
          COALESCE(SUM(CASE WHEN i.kind = 'sale' THEN i.total_minor ELSE 0 END), 0)::bigint AS gross_sales,
          COALESCE(SUM(CASE WHEN i.kind = 'credit_note' THEN i.total_minor ELSE 0 END), 0)::bigint AS returns_total
         FROM invoices i
         WHERE i.tenant_id = ?
           AND (i.bdate = ? OR (i.created_at AT TIME ZONE ?)::date = ?::date)
           AND i.status = 'posted'
           AND i.kind IN ('sale', 'credit_note')
           AND i.created_at <= ?
           AND ${RETAIL_CONDITION}
           ${invBranchClause}`,
        [tenantId, compDateYMD, tz, compDateYMD, compCutoff.toISOString(), ...invBranchParams],
      ),

      // 3. COGS (if owner or manager, Retail Only)
      isOwnerOrManager
        ? ctx.db.one<any>(
          `SELECT
              COALESCE(SUM(
                CASE
                  WHEN i.kind = 'sale' THEN (il.qty_milli * COALESCE(it.cost_minor, 0)) / 1000
                  WHEN i.kind = 'credit_note' THEN -((il.qty_milli * COALESCE(it.cost_minor, 0)) / 1000)
                  ELSE 0
                END
              ), 0)::bigint AS cogs,
              COUNT(CASE WHEN it.cost_minor IS NULL OR it.cost_minor = 0 THEN 1 END)::int AS missing_cost_lines
             FROM invoice_lines il
             JOIN invoices i ON i.id = il.invoice_id
             LEFT JOIN items it ON it.id = il.item_id AND it.tenant_id = il.tenant_id
             WHERE i.tenant_id = ?
               AND (i.bdate = ? OR (i.created_at AT TIME ZONE ?)::date = ?::date)
               AND i.status = 'posted'
               AND i.kind IN ('sale', 'credit_note')
               AND ${RETAIL_CONDITION}
               ${invBranchClause}`,
          [tenantId, todayYMD, tz, todayYMD, ...invBranchParams],
        )
        : Promise.resolve(null),

      // 4. Items sold today (Retail Only - Wholesale quantities strictly excluded)
      ctx.db.one<any>(
        `SELECT
          COALESCE(SUM(
            CASE
              WHEN i.kind = 'sale' THEN il.qty_milli / 1000
              WHEN i.kind = 'credit_note' THEN -(il.qty_milli / 1000)
              ELSE 0
            END
          ), 0)::bigint AS total_units,
          COUNT(DISTINCT il.item_id)::int AS distinct_products
         FROM invoice_lines il
         JOIN invoices i ON i.id = il.invoice_id
         WHERE i.tenant_id = ?
           AND (i.bdate = ? OR (i.created_at AT TIME ZONE ?)::date = ?::date)
           AND i.status = 'posted'
           AND i.kind = 'sale'
           AND ${RETAIL_CONDITION}
           ${invBranchClause}`,
        [tenantId, todayYMD, tz, todayYMD, ...invBranchParams],
      ),

      // 5. Today hourly breakdown (Retail Only)
      ctx.db.query<any>(
        `WITH inv_summary AS (
          SELECT
            i.id,
            EXTRACT(HOUR FROM (i.created_at AT TIME ZONE ?))::int AS hr,
            i.kind,
            i.total_minor
          FROM invoices i
          WHERE i.tenant_id = ?
            AND (i.bdate = ? OR (i.created_at AT TIME ZONE ?)::date = ?::date)
            AND i.status = 'posted'
            AND i.kind IN ('sale', 'credit_note')
            AND ${RETAIL_CONDITION}
            ${invBranchClause}
        ),
        hourly_invoices AS (
          SELECT
            hr,
            COUNT(DISTINCT CASE WHEN kind = 'sale' THEN id END)::int AS bills,
            COALESCE(SUM(CASE WHEN kind = 'sale' THEN total_minor WHEN kind = 'credit_note' THEN -total_minor ELSE 0 END), 0)::bigint AS net_sales
          FROM inv_summary
          GROUP BY hr
        ),
        hourly_cogs AS (
          SELECT
            EXTRACT(HOUR FROM (i.created_at AT TIME ZONE ?))::int AS hr,
            COALESCE(SUM(
              CASE
                WHEN i.kind = 'sale' THEN (il.qty_milli * COALESCE(it.cost_minor, 0)) / 1000
                WHEN i.kind = 'credit_note' THEN -((il.qty_milli * COALESCE(it.cost_minor, 0)) / 1000)
                ELSE 0
              END
            ), 0)::bigint AS cogs
          FROM invoice_lines il
          JOIN invoices i ON i.id = il.invoice_id
          LEFT JOIN items it ON it.id = il.item_id AND it.tenant_id = il.tenant_id
          WHERE i.tenant_id = ?
            AND (i.bdate = ? OR (i.created_at AT TIME ZONE ?)::date = ?::date)
            AND i.status = 'posted'
            AND i.kind IN ('sale', 'credit_note')
            AND ${RETAIL_CONDITION}
            ${invBranchClause}
          GROUP BY hr
        )
        SELECT
          hi.hr,
          hi.bills,
          hi.net_sales,
          COALESCE(hc.cogs, 0)::bigint AS cogs
        FROM hourly_invoices hi
        LEFT JOIN hourly_cogs hc ON hc.hr = hi.hr
        ORDER BY hi.hr ASC`,
        [tz, tenantId, todayYMD, tz, todayYMD, ...invBranchParams, tz, tenantId, todayYMD, tz, todayYMD, ...invBranchParams],
      ),

      // 6. Comparison hourly breakdown (yesterday, Retail Only)
      ctx.db.query<any>(
        `WITH inv_summary AS (
          SELECT
            i.id,
            EXTRACT(HOUR FROM (i.created_at AT TIME ZONE ?))::int AS hr,
            i.kind,
            i.total_minor
          FROM invoices i
          WHERE i.tenant_id = ?
            AND (i.bdate = ? OR (i.created_at AT TIME ZONE ?)::date = ?::date)
            AND i.status = 'posted'
            AND i.kind IN ('sale', 'credit_note')
            AND ${RETAIL_CONDITION}
            ${invBranchClause}
        ),
        hourly_invoices AS (
          SELECT
            hr,
            COUNT(DISTINCT CASE WHEN kind = 'sale' THEN id END)::int AS bills,
            COALESCE(SUM(CASE WHEN kind = 'sale' THEN total_minor WHEN kind = 'credit_note' THEN -total_minor ELSE 0 END), 0)::bigint AS net_sales
          FROM inv_summary
          GROUP BY hr
        ),
        hourly_cogs AS (
          SELECT
            EXTRACT(HOUR FROM (i.created_at AT TIME ZONE ?))::int AS hr,
            COALESCE(SUM(
              CASE
                WHEN i.kind = 'sale' THEN (il.qty_milli * COALESCE(it.cost_minor, 0)) / 1000
                WHEN i.kind = 'credit_note' THEN -((il.qty_milli * COALESCE(it.cost_minor, 0)) / 1000)
                ELSE 0
              END
            ), 0)::bigint AS cogs
          FROM invoice_lines il
          JOIN invoices i ON i.id = il.invoice_id
          LEFT JOIN items it ON it.id = il.item_id AND it.tenant_id = il.tenant_id
          WHERE i.tenant_id = ?
            AND (i.bdate = ? OR (i.created_at AT TIME ZONE ?)::date = ?::date)
            AND i.status = 'posted'
            AND i.kind IN ('sale', 'credit_note')
            AND ${RETAIL_CONDITION}
            ${invBranchClause}
          GROUP BY hr
        )
        SELECT
          hi.hr,
          hi.bills,
          hi.net_sales,
          COALESCE(hc.cogs, 0)::bigint AS cogs
        FROM hourly_invoices hi
        LEFT JOIN hourly_cogs hc ON hc.hr = hi.hr
        ORDER BY hi.hr ASC`,
        [tz, tenantId, compDateYMD, tz, compDateYMD, ...invBranchParams, tz, tenantId, compDateYMD, tz, compDateYMD, ...invBranchParams],
      ),

      // 7. Payment modes breakdown (Retail Only - Wholesale receipts excluded)
      ctx.db.query<any>(
        `SELECT
          LOWER(COALESCE(p.mode, p.method, 'cash')) AS mode,
          COALESCE(SUM(p.amount_minor), 0)::bigint AS total_minor
         FROM payments p
         LEFT JOIN invoices i ON i.id = p.invoice_id
         LEFT JOIN shifts s ON s.id = p.shift_id
         WHERE p.tenant_id = ?
           AND (p.status IS NULL OR p.status = 'posted')
           AND COALESCE(p.kind, 'receipt') = 'receipt'
           AND (
             (p.invoice_id IS NOT NULL AND (i.bdate = ? OR (i.created_at AT TIME ZONE ?)::date = ?::date) AND i.status = 'posted' AND i.kind = 'sale' AND ${RETAIL_CONDITION})
             OR
             (p.invoice_id IS NULL AND (p.bdate = ? OR (p.created_at AT TIME ZONE ?)::date = ?::date))
           )
           ${payBranchClause}
         GROUP BY LOWER(COALESCE(p.mode, p.method, 'cash'))`,
        [tenantId, todayYMD, tz, todayYMD, todayYMD, tz, todayYMD, ...payBranchParams],
      ),

      // 8. Refunds breakdown (Retail Only)
      ctx.db.query<any>(
        `SELECT
          LOWER(COALESCE(refund_mode, 'cash')) AS mode,
          COALESCE(SUM(refund_amount_minor), 0)::bigint AS total_refund_minor
         FROM invoices
         WHERE tenant_id = ?
           AND (bdate = ? OR (created_at AT TIME ZONE ?)::date = ?::date)
           AND kind = 'credit_note'
           AND status = 'posted'
           AND refund_amount_minor > 0
           AND ${RETAIL_DIRECT_CONDITION}
           ${invDirectBranchClause}
         GROUP BY LOWER(COALESCE(refund_mode, 'cash'))`,
        [tenantId, todayYMD, tz, todayYMD, ...invDirectBranchParams],
      ),

      // 9. Top 5 sellers (Retail Only - Wholesale sales strictly excluded)
      ctx.db.query<any>(
        `SELECT
          COALESCE(it.id, il.item_id) AS item_id,
          COALESCE(it.name, il.name, 'Item') AS name,
          COALESCE(it.unit, il.unit, 'pcs') AS unit,
          COALESCE(SUM(
            CASE
              WHEN i.kind = 'sale' THEN il.qty_milli
              WHEN i.kind = 'credit_note' THEN -il.qty_milli
              ELSE 0
            END
          ), 0)::bigint AS qty_milli,
          COALESCE(SUM(
            CASE
              WHEN i.kind = 'sale' THEN il.total_minor
              WHEN i.kind = 'credit_note' THEN -il.total_minor
              ELSE 0
            END
          ), 0)::bigint AS sales_minor
         FROM invoice_lines il
         JOIN invoices i ON i.id = il.invoice_id
         LEFT JOIN items it ON it.id = il.item_id AND it.tenant_id = il.tenant_id
         WHERE i.tenant_id = ?
           AND (i.bdate = ? OR (i.created_at AT TIME ZONE ?)::date = ?::date)
           AND i.status = 'posted'
           AND i.kind IN ('sale', 'credit_note')
           AND ${RETAIL_CONDITION}
           ${invBranchClause}
         GROUP BY COALESCE(it.id, il.item_id), COALESCE(it.name, il.name, 'Item'), COALESCE(it.unit, il.unit, 'pcs')
         HAVING SUM(CASE WHEN i.kind = 'sale' THEN il.total_minor WHEN i.kind = 'credit_note' THEN -il.total_minor ELSE 0 END) > 0
         ORDER BY sales_minor DESC
         LIMIT 5`,
        [tenantId, todayYMD, tz, todayYMD, ...invBranchParams],
      ),

      // 10. Stock attention (Retail sold today)
      ctx.db.query<any>(
        `WITH sm_agg AS (
          SELECT sm.item_id, SUM(sm.qty_milli)::bigint AS stock_milli
          FROM stock_moves sm
          WHERE sm.tenant_id = ?
            ${smBranchClause}
          GROUP BY sm.item_id
        ),
        today_sold AS (
          SELECT
            il.item_id,
            COALESCE(SUM(il.qty_milli), 0)::bigint AS sold_today_milli
          FROM invoice_lines il
          JOIN invoices i ON i.id = il.invoice_id
          WHERE i.tenant_id = ?
            AND (i.bdate = ? OR (i.created_at AT TIME ZONE ?)::date = ?::date)
            AND i.status = 'posted'
            AND i.kind = 'sale'
            AND ${RETAIL_CONDITION}
            ${invBranchClause}
          GROUP BY il.item_id
        ),
        item_stock AS (
          SELECT
            i.id,
            i.name,
            i.unit,
            i.reorder_milli,
            COALESCE(sma.stock_milli, 0)::bigint AS stock_milli,
            COALESCE(ts.sold_today_milli, 0)::bigint AS sold_today_milli
          FROM items i
          LEFT JOIN sm_agg sma ON sma.item_id = i.id
          LEFT JOIN today_sold ts ON ts.item_id = i.id
          WHERE i.tenant_id = ?
            ${itemBranchClause}
            AND i.active = true
            AND i.track_stock = true
        )
        SELECT
          id,
          name,
          unit,
          reorder_milli,
          stock_milli,
          sold_today_milli
        FROM item_stock
        WHERE stock_milli <= 0
           OR (reorder_milli > 0 AND stock_milli <= reorder_milli)
           OR sold_today_milli > 0
        ORDER BY
          (CASE
            WHEN stock_milli <= 0 THEN 1
            WHEN reorder_milli > 0 AND stock_milli <= reorder_milli THEN 2
            ELSE 3
          END) ASC,
          sold_today_milli DESC,
          stock_milli ASC
        LIMIT 5`,
        [tenantId, ...smBranchParams, tenantId, todayYMD, tz, todayYMD, ...invBranchParams, tenantId, ...itemBranchParams],
      ),

      // 11. Shift row
      ctx.db.one<any>(shiftSql, shiftParams),

      // 12. Counter sales from invoices (Retail checkout counters only)
      ctx.db.query<any>(
        `SELECT 
           i.id,
           i.kind,
           i.total_minor,
           i.counter_id,
           i.counter,
           i.counter_name_snapshot,
           i.created_at
         FROM invoices i
         WHERE i.tenant_id = ?
           AND (i.bdate = ? OR (i.created_at AT TIME ZONE ?)::date = ?::date)
           AND i.status = 'posted'
           AND i.kind IN ('sale', 'credit_note')
           AND ${RETAIL_CONDITION}
           ${invBranchClause}`,
        [tenantId, todayYMD, tz, todayYMD, ...invBranchParams],
      ),

      // 13. Wholesale Today Sales Analysis (Strictly isolated wholesale_invoices table)
      ctx.db.one<any>(
        `SELECT
          COUNT(DISTINCT CASE WHEN wi.kind = 'sale' THEN wi.id END)::int AS invoices_count,
          COALESCE(SUM(CASE WHEN wi.kind = 'sale' THEN wi.total_minor ELSE 0 END), 0)::bigint AS gross_sales,
          COALESCE(SUM(CASE WHEN wi.kind = 'credit_note' THEN wi.total_minor ELSE 0 END), 0)::bigint AS returns_total,
          COALESCE(SUM(CASE WHEN wi.kind = 'sale' THEN wi.total_minor WHEN wi.kind = 'credit_note' THEN -wi.total_minor ELSE 0 END), 0)::bigint AS total_sales,
          COALESCE(SUM(CASE WHEN wi.kind = 'sale' THEN wi.taxable_minor WHEN wi.kind = 'credit_note' THEN -wi.taxable_minor ELSE 0 END), 0)::bigint AS taxable_amount,
          COALESCE(SUM(CASE WHEN wi.kind = 'sale' THEN wi.cgst_minor WHEN wi.kind = 'credit_note' THEN -wi.cgst_minor ELSE 0 END), 0)::bigint AS cgst_amount,
          COALESCE(SUM(CASE WHEN wi.kind = 'sale' THEN wi.sgst_minor WHEN wi.kind = 'credit_note' THEN -wi.sgst_minor ELSE 0 END), 0)::bigint AS sgst_amount,
          COALESCE(SUM(CASE WHEN wi.kind = 'sale' THEN wi.igst_minor WHEN wi.kind = 'credit_note' THEN -wi.igst_minor ELSE 0 END), 0)::bigint AS igst_amount,
          COALESCE(SUM(CASE WHEN wi.kind = 'sale' THEN wi.balance_minor ELSE 0 END), 0)::bigint AS outstanding_credit,
          COALESCE(SUM(CASE WHEN wi.kind = 'sale' THEN wi.paid_minor ELSE 0 END), 0)::bigint AS paid_amount
         FROM wholesale_invoices wi
         WHERE wi.tenant_id = ?
           AND (wi.bdate = ? OR (wi.created_at AT TIME ZONE ?)::date = ?::date)
           AND wi.status = 'posted'
           AND wi.kind IN ('sale', 'credit_note')
           ${invBranchClause.replace(/i\.branch_id/g, 'wi.branch_id')}`,
        [tenantId, todayYMD, tz, todayYMD, ...invBranchParams],
      ),

      // 14. Wholesale Items Sold Today
      ctx.db.one<any>(
        `SELECT
          COALESCE(SUM(
            CASE
              WHEN wi.kind = 'sale' THEN wil.qty_milli / 1000
              WHEN wi.kind = 'credit_note' THEN -(wil.qty_milli / 1000)
              ELSE 0
            END
          ), 0)::bigint AS total_units,
          COUNT(DISTINCT wil.item_id)::int AS distinct_products
         FROM wholesale_invoice_lines wil
         JOIN wholesale_invoices wi ON wi.id = wil.wholesale_invoice_id
         WHERE wi.tenant_id = ?
           AND (wi.bdate = ? OR (wi.created_at AT TIME ZONE ?)::date = ?::date)
           AND wi.status = 'posted'
           AND wi.kind IN ('sale', 'credit_note')
           ${invBranchClause.replace(/i\.branch_id/g, 'wi.branch_id')}`,
        [tenantId, todayYMD, tz, todayYMD, ...invBranchParams],
      ),

      // 15. Wholesale Comparison Sales (yesterday)
      ctx.db.one<any>(
        `SELECT
          COUNT(DISTINCT CASE WHEN wi.kind = 'sale' THEN wi.id END)::int AS invoices_count,
          COALESCE(SUM(CASE WHEN wi.kind = 'sale' THEN wi.total_minor WHEN wi.kind = 'credit_note' THEN -wi.total_minor ELSE 0 END), 0)::bigint AS total_sales
         FROM wholesale_invoices wi
         WHERE wi.tenant_id = ?
           AND (wi.bdate = ? OR (wi.created_at AT TIME ZONE ?)::date = ?::date)
           AND wi.status = 'posted'
           AND wi.kind IN ('sale', 'credit_note')
           AND wi.created_at <= ?
           ${invBranchClause.replace(/i\.branch_id/g, 'wi.branch_id')}`,
        [tenantId, compDateYMD, tz, compDateYMD, compCutoff.toISOString(), ...invBranchParams],
      ),

      // 16. Wholesale Top 5 Items
      ctx.db.query<any>(
        `SELECT
          COALESCE(it.id, wil.item_id) AS item_id,
          COALESCE(it.name, wil.name, 'Wholesale Product') AS name,
          COALESCE(it.unit, wil.unit, 'pcs') AS unit,
          COALESCE(SUM(
            CASE
              WHEN wi.kind = 'sale' THEN wil.qty_milli
              WHEN wi.kind = 'credit_note' THEN -wil.qty_milli
              ELSE 0
            END
          ), 0)::bigint AS qty_milli,
          COALESCE(SUM(
            CASE
              WHEN wi.kind = 'sale' THEN wil.total_minor
              WHEN wi.kind = 'credit_note' THEN -wil.total_minor
              ELSE 0
            END
          ), 0)::bigint AS sales_minor
         FROM wholesale_invoice_lines wil
         JOIN wholesale_invoices wi ON wi.id = wil.wholesale_invoice_id
         LEFT JOIN items it ON it.id = wil.item_id AND it.tenant_id = wil.tenant_id
         WHERE wi.tenant_id = ?
           AND (wi.bdate = ? OR (wi.created_at AT TIME ZONE ?)::date = ?::date)
           AND wi.status = 'posted'
           AND wi.kind IN ('sale', 'credit_note')
           ${invBranchClause.replace(/i\.branch_id/g, 'wi.branch_id')}
         GROUP BY COALESCE(it.id, wil.item_id), COALESCE(it.name, wil.name, 'Wholesale Product'), COALESCE(it.unit, wil.unit, 'pcs')
         HAVING SUM(CASE WHEN wi.kind = 'sale' THEN wil.total_minor WHEN wi.kind = 'credit_note' THEN -wil.total_minor ELSE 0 END) > 0
         ORDER BY sales_minor DESC
         LIMIT 5`,
        [tenantId, todayYMD, tz, todayYMD, ...invBranchParams],
      ),

      // 17. Wholesale Payment modes breakdown (wholesale_payments table)
      ctx.db.query<any>(
        `SELECT
          LOWER(COALESCE(wp.method, 'bank')) AS mode,
          COALESCE(SUM(wp.amount_minor), 0)::bigint AS total_minor
         FROM wholesale_payments wp
         JOIN wholesale_invoices wi ON wi.id = wp.wholesale_invoice_id
         WHERE wp.tenant_id = ?
           AND wp.status = 'posted'
           AND wp.kind = 'receipt'
           AND (wp.bdate = ? OR (wp.payment_date AT TIME ZONE ?)::date = ?::date)
           AND wi.status = 'posted'
           ${payBranchClause.replace(/p\.branch_id/g, 'wp.branch_id')}
         GROUP BY LOWER(COALESCE(wp.method, 'bank'))`,
        [tenantId, todayYMD, tz, todayYMD, ...payBranchParams],
      ),

      // 18. Wholesale COGS & Profit Today (using actual line cost snapshot with catalog fallback)
      isOwnerOrManager
        ? ctx.db.one<any>(
            `SELECT
              COALESCE(SUM(
                CASE
                  WHEN wi.kind = 'sale' THEN ROUND((wil.qty_milli::numeric * COALESCE(NULLIF(wil.cost_minor, 0), it.cost_minor, 0)::numeric) / 1000.0)::bigint
                  WHEN wi.kind = 'credit_note' THEN -ROUND((wil.qty_milli::numeric * COALESCE(NULLIF(wil.cost_minor, 0), it.cost_minor, 0)::numeric) / 1000.0)::bigint
                  ELSE 0
                END
              ), 0)::bigint AS cogs
             FROM wholesale_invoice_lines wil
             JOIN wholesale_invoices wi ON wi.id = wil.wholesale_invoice_id
             LEFT JOIN items it ON it.id = wil.item_id AND it.tenant_id = wil.tenant_id
             WHERE wi.tenant_id = ?
               AND (wi.bdate = ? OR (wi.created_at AT TIME ZONE ?)::date = ?::date)
               AND wi.status = 'posted'
               AND wi.kind IN ('sale', 'credit_note')
               ${invBranchClause.replace(/i\.branch_id/g, 'wi.branch_id')}`,
            [tenantId, todayYMD, tz, todayYMD, ...invBranchParams],
          )
        : Promise.resolve(null),
    ]);

    // Active shift resolution
    let activeShift = shiftRow;
    if (!activeShift && isOwnerOrManager) {
      let fallbackSql = `SELECT s.*, u.name AS user_name, u.role AS user_role
         FROM shifts s
         JOIN users u ON u.id = s.user_id
         WHERE s.tenant_id = ? AND s.status = 'open'`;
      const fallbackParams: any[] = [tenantId];
      if (!isAllBranches && activeBranch?.id) {
        fallbackSql += ' AND s.branch_id = ?';
        fallbackParams.push(activeBranch.id);
      }
      fallbackSql += ' ORDER BY s.opened_at DESC LIMIT 1';

      activeShift = await ctx.db.one<any>(fallbackSql, fallbackParams);
    }

    // 5. CALCULATIONS RUN SYNCHRONOUSLY IN MEMORY (< 1ms)
    // Note: ctx.db.one applies camelKeys, so we read both camelCase and snake_case
    const grossSalesMinor = Number(todaySalesRes?.grossSales ?? todaySalesRes?.gross_sales ?? 0);
    const returnsMinor = Number(todaySalesRes?.returnsTotal ?? todaySalesRes?.returns_total ?? 0);
    const netSalesMinor = Math.max(0, grossSalesMinor - returnsMinor);
    const billsCount = Number(todaySalesRes?.billsCount ?? todaySalesRes?.bills_count ?? 0);
    const returnsCount = Number(todaySalesRes?.returnsCount ?? todaySalesRes?.returns_count ?? 0);
    const returnRatePct = grossSalesMinor > 0 ? Number(((returnsMinor / grossSalesMinor) * 100).toFixed(1)) : 0;
    const avgBillValueMinor = billsCount > 0 ? Math.round(netSalesMinor / billsCount) : 0;

    const netCgstMinor = Math.max(
      0,
      Number(todaySalesRes?.grossCgst ?? todaySalesRes?.gross_cgst ?? 0) -
      Number(todaySalesRes?.returnsCgst ?? todaySalesRes?.returns_cgst ?? 0),
    );
    const netSgstMinor = Math.max(
      0,
      Number(todaySalesRes?.grossSgst ?? todaySalesRes?.gross_sgst ?? 0) -
      Number(todaySalesRes?.returnsSgst ?? todaySalesRes?.returns_sgst ?? 0),
    );
    const netIgstMinor = Math.max(
      0,
      Number(todaySalesRes?.grossIgst ?? todaySalesRes?.gross_igst ?? 0) -
      Number(todaySalesRes?.returnsIgst ?? todaySalesRes?.returns_igst ?? 0),
    );
    const totalGstMinor = netCgstMinor + netSgstMinor + netIgstMinor;

    const compGrossSalesMinor = Number(compSalesRes?.grossSales ?? compSalesRes?.gross_sales ?? 0);
    const compReturnsMinor = Number(compSalesRes?.returnsTotal ?? compSalesRes?.returns_total ?? 0);
    const compNetSalesMinor = Math.max(0, compGrossSalesMinor - compReturnsMinor);
    const compBillsCount = Number(compSalesRes?.billsCount ?? compSalesRes?.bills_count ?? 0);
    const compAvgBillValueMinor = compBillsCount > 0 ? Math.round(compNetSalesMinor / compBillsCount) : 0;

    const salesChangePct = compNetSalesMinor > 0
      ? Number((((netSalesMinor - compNetSalesMinor) / compNetSalesMinor) * 100).toFixed(1))
      : null;

    const billsDiffCount = billsCount - compBillsCount;
    const avgBillChangePct = compAvgBillValueMinor > 0
      ? Number((((avgBillValueMinor - compAvgBillValueMinor) / compAvgBillValueMinor) * 100).toFixed(1))
      : null;

    const returnsChangePct = compReturnsMinor > 0
      ? Number((((returnsMinor - compReturnsMinor) / compReturnsMinor) * 100).toFixed(1))
      : null;

    let cogsMinor = 0;
    let grossProfitMinor = 0;
    let marginPct = 0;
    let isCostEstimated = false;

    if (isOwnerOrManager && cogsRes) {
      cogsMinor = Number(cogsRes?.cogs ?? 0);
      grossProfitMinor = Math.max(0, netSalesMinor - cogsMinor);
      marginPct = netSalesMinor > 0 ? Number(((grossProfitMinor / netSalesMinor) * 100).toFixed(1)) : 0;
      const missingLines = Number(cogsRes?.missingCostLines ?? cogsRes?.missing_cost_lines ?? 0);
      isCostEstimated = missingLines > 0;
    }

    const totalUnitsSold = Math.max(0, Number(itemsSoldRes?.totalUnits ?? itemsSoldRes?.total_units ?? 0));
    const distinctProductsSold = Number(itemsSoldRes?.distinctProducts ?? itemsSoldRes?.distinct_products ?? 0);

    const todayHourMap = new Map<number, { bills: number; netSales: number; profit: number }>();
    for (const r of todayHourlyRows) {
      const hr = Number(r.hr);
      const bills = Number(r.bills ?? 0);
      const netSales = Math.max(0, Number(r.netSales ?? r.net_sales ?? 0));
      const cogs = Number(r.cogs ?? 0);
      const profit = Math.max(0, netSales - cogs);
      todayHourMap.set(hr, { bills, netSales, profit });
    }

    const compHourMap = new Map<number, { bills: number; netSales: number; profit: number }>();
    for (const r of compHourlyRows) {
      const hr = Number(r.hr);
      const bills = Number(r.bills ?? 0);
      const netSales = Math.max(0, Number(r.netSales ?? r.net_sales ?? 0));
      const cogs = Number(r.cogs ?? 0);
      const profit = Math.max(0, netSales - cogs);
      compHourMap.set(hr, { bills, netSales, profit });
    }

    const hourlySeries: Array<{
      hour: number;
      label: string;
      hourRange: string;
      isPastOrCurrent: boolean;
      todaySalesMinor: number | null;
      todayBillsCount: number | null;
      todayProfitMinor: number | null;
      compSalesMinor: number;
      compBillsCount: number;
      compProfitMinor: number;
      lastWeekSalesMinor: number;
      lastWeekBillsCount: number;
      lastWeekProfitMinor: number;
    }> = [];

    let busiestHourToday: {
      hour: number;
      label: string;
      salesMinor: number;
      billsCount: number;
      profitMinor: number;
      compSalesMinor: number;
      compBillsCount: number;
      compProfitMinor: number;
    } | null = null;

    let busiestHourComp: {
      hour: number;
      label: string;
      salesMinor: number;
      billsCount: number;
      profitMinor: number;
    } | null = null;

    let maxTodaySales = 0;
    let maxCompSales = 0;

    for (let h = openingHour; h <= closingHour; h++) {
      const isPastOrCurrent = h <= currentHour;
      const todayData = todayHourMap.get(h);
      const compData = compHourMap.get(h) || { bills: 0, netSales: 0, profit: 0 };

      const tSales = isPastOrCurrent ? (todayData?.netSales ?? 0) : null;
      const tBills = isPastOrCurrent ? (todayData?.bills ?? 0) : null;
      const tProfit = isPastOrCurrent && isOwnerOrManager ? (todayData?.profit ?? 0) : null;

      const cSales = compData.netSales;
      const cBills = compData.bills;
      const cProfit = isOwnerOrManager ? compData.profit : 0;

      const rangeLabel = formatHourRange(h);

      if (isPastOrCurrent && tSales !== null && tSales > maxTodaySales) {
        maxTodaySales = tSales;
        busiestHourToday = {
          hour: h,
          label: rangeLabel,
          salesMinor: tSales,
          billsCount: tBills ?? 0,
          profitMinor: tProfit ?? 0,
          compSalesMinor: cSales,
          compBillsCount: cBills,
          compProfitMinor: cProfit,
        };
      }

      if (cSales > maxCompSales) {
        maxCompSales = cSales;
        busiestHourComp = {
          hour: h,
          label: rangeLabel,
          salesMinor: cSales,
          billsCount: cBills,
          profitMinor: cProfit,
        };
      }

      hourlySeries.push({
        hour: h,
        label: formatHourTick(h),
        hourRange: rangeLabel,
        isPastOrCurrent,
        todaySalesMinor: tSales,
        todayBillsCount: tBills,
        todayProfitMinor: tProfit,
        compSalesMinor: cSales,
        compBillsCount: cBills,
        compProfitMinor: cProfit,
        lastWeekSalesMinor: cSales,
        lastWeekBillsCount: cBills,
        lastWeekProfitMinor: cProfit,
      });
    }

    const isEveningRushAhead = Boolean(busiestHourComp && busiestHourComp.hour > currentHour && maxCompSales > 0);

    const busiestRangeText = busiestHourToday && maxTodaySales > 0 ? busiestHourToday.label : null;
    const subtitle = busiestRangeText
      ? `${Math.round(netSalesMinor / 100).toLocaleString('en-IN')} so far · busiest hour ${busiestRangeText}${isEveningRushAhead ? ' · evening rush still ahead' : ''
      }`
      : `${Math.round(netSalesMinor / 100).toLocaleString('en-IN')} so far${isEveningRushAhead ? ' · evening rush still ahead' : ''}`;

    const paymentModesMap = new Map<string, number>();
    for (const r of paymentRows) {
      const mode = String(r.mode || 'cash').toLowerCase();
      const amt = Number(r.totalMinor ?? r.total_minor ?? 0);
      if (amt > 0) {
        paymentModesMap.set(mode, (paymentModesMap.get(mode) || 0) + amt);
      }
    }

    for (const r of refundRows) {
      const mode = String(r.mode || 'cash').toLowerCase();
      const refAmt = Number(r.totalRefundMinor ?? r.total_refund_minor ?? 0);
      if (refAmt > 0 && paymentModesMap.has(mode)) {
        const current = paymentModesMap.get(mode)!;
        const net = Math.max(0, current - refAmt);
        if (net > 0) {
          paymentModesMap.set(mode, net);
        } else {
          paymentModesMap.delete(mode);
        }
      }
    }

    const collectedTotalMinor = Array.from(paymentModesMap.values()).reduce((sum, v) => sum + v, 0);

    const paymentModes = Array.from(paymentModesMap.entries()).map(([modeKey, amt]) => {
      const name =
        modeKey === 'upi' ? 'UPI' :
          modeKey === 'cash' ? 'Cash' :
            modeKey === 'card' ? 'Card' :
              modeKey === 'bank' ? 'Bank Transfer' :
                modeKey === 'cheque' ? 'Cheque' :
                  modeKey.toUpperCase();

      const percentage = collectedTotalMinor > 0 ? Math.round((amt / collectedTotalMinor) * 100) : 0;
      const color = PAYMENT_MODE_COLORS[modeKey] || '#6366f1';

      return {
        key: modeKey,
        name,
        amountMinor: amt,
        percentage,
        color,
      };
    }).sort((a, b) => b.amountMinor - a.amountMinor);

    const firstSellerSales = topSellersRows.length > 0 ? Number(topSellersRows[0].salesMinor ?? topSellersRows[0].sales_minor ?? 0) : 1;
    const maxSellerSales = Math.max(1, firstSellerSales);

    const topSellers = topSellersRows
      .map((r: any) => {
        const itemId = r.itemId ?? r.item_id ?? '';
        const name = r.name || 'Item';
        const unit = r.unit || 'pcs';
        const rawQtyMilli = Number(r.qtyMilli ?? r.qty_milli ?? 0);
        const quantity = Math.round((rawQtyMilli / 1000) * 100) / 100;
        const salesMinor = Number(r.salesMinor ?? r.sales_minor ?? 0);
        return {
          itemId,
          name,
          unit,
          quantity,
          salesMinor,
          barPct: maxSellerSales > 0 ? Math.min(100, Math.round((salesMinor / maxSellerSales) * 100)) : 0,
        };
      })
      .filter((item: any) => item.salesMinor > 0 && item.quantity > 0);

    const stockAttention = stockAttentionRows.map((r: any) => {
      const stockMilli = Number(r.stockMilli ?? r.stock_milli ?? 0);
      const reorderMilli = Number(r.reorderMilli ?? r.reorder_milli ?? 0);
      const soldTodayMilli = Number(r.soldTodayMilli ?? r.sold_today_milli ?? 0);

      const stockQty = Math.round((stockMilli / 1000) * 100) / 100;
      const reorderQty = reorderMilli > 0 ? Math.round((reorderMilli / 1000) * 100) / 100 : null;
      const threshold = reorderQty;
      const soldToday = Math.round((soldTodayMilli / 1000) * 100) / 100;

      let status: 'out_of_stock' | 'sold_today' | 'below_reorder' | 'not_configured' = 'not_configured';
      let badgeText = '';
      let badgeType: 'danger' | 'warning' | 'neutral' = 'neutral';

      if (stockQty <= 0) {
        status = 'out_of_stock';
        badgeText = 'Out of stock';
        badgeType = 'danger';
      } else if (threshold !== null && threshold > 0 && stockQty <= threshold) {
        status = 'below_reorder';
        badgeText = `Below reorder (${threshold})`;
        badgeType = 'warning';
      } else if (soldToday > 0) {
        status = 'sold_today';
        badgeText = `Sold ${soldToday} today`;
        badgeType = 'warning';
      } else {
        status = 'not_configured';
        badgeText = 'Reorder level not configured';
        badgeType = 'neutral';
      }

      return {
        itemId: r.id,
        name: r.name,
        unit: r.unit || 'pcs',
        stockQty,
        reorderLevel: threshold,
        soldTodayQty: soldToday,
        status,
        badgeText,
        badgeType,
      };
    });

    let shiftDrawer: {
      hasOpenShift: boolean;
      shiftNumber: string | null;
      counterName: string;
      openedAt: string | null;
      openedAtFormatted: string | null;
      cashierName: string;
      openingCashMinor: number;
      cashSalesMinor: number;
      cashPaymentsMinor: number;
      cashRefundsMinor: number;
      cashInMinor: number;
      cashOutMinor: number;
      expectedCashMinor: number;
      activeShift: any | null;
    } = {
      hasOpenShift: false,
      shiftNumber: null,
      counterName: 'Counter 1',
      openedAt: null,
      openedAtFormatted: null,
      cashierName: ctx.user!.name,
      openingCashMinor: 0,
      cashSalesMinor: 0,
      cashPaymentsMinor: 0,
      cashRefundsMinor: 0,
      cashInMinor: 0,
      cashOutMinor: 0,
      expectedCashMinor: 0,
      activeShift: null,
    };

    if (activeShift) {
      const financials = await computeShiftFinancials(ctx.db, activeShift, tenantId, null, todayYMD);
      const summary = financials.summary;
      const rawOpenedAt = activeShift.openedAt ?? activeShift.opened_at ?? null;

      let shiftOpenedAtFormatted: string = 'Opening time unavailable';
      if (rawOpenedAt) {
        const openedAtDate = new Date(rawOpenedAt);
        if (!isNaN(openedAtDate.getTime())) {
          const openedYMD = getShopDateYMD(openedAtDate, tz);
          const timeStr = timeFormatter.format(openedAtDate);
          if (openedYMD === todayYMD) {
            shiftOpenedAtFormatted = timeStr;
          } else if (openedYMD === compDateYMD) {
            shiftOpenedAtFormatted = `Yesterday · ${timeStr}`;
          } else {
            const shortDateFormatter = new Intl.DateTimeFormat('en-US', {
              timeZone: tz,
              month: 'short',
              day: 'numeric',
            });
            shiftOpenedAtFormatted = `${shortDateFormatter.format(openedAtDate)} · ${timeStr}`;
          }
        }
      }

      const shiftCashierName = activeShift.userName ?? activeShift.user_name ?? ctx.user!.name;

      shiftDrawer = {
        hasOpenShift: true,
        shiftNumber: activeShift.shiftNumber ?? activeShift.shift_number ?? '1',
        counterName: activeShift.counter
          ? formatCounterDisplayName(activeShift.counter)
          : (activeShift.location === 'MAIN' ? 'Counter 1' : activeShift.location || 'Counter 1'),
        openedAt: rawOpenedAt,
        openedAtFormatted: shiftOpenedAtFormatted,
        cashierName: shiftCashierName,
        openingCashMinor: summary.openingCashMinor,
        cashSalesMinor: summary.cashSalesMinor,
        cashPaymentsMinor: summary.cashPaymentsMinor,
        cashRefundsMinor: summary.cashRefundsMinor,
        cashInMinor: summary.cashInMinor,
        cashOutMinor: summary.cashOutMinor,
        expectedCashMinor: summary.expectedCashMinor,
        activeShift: {
          id: activeShift.id,
          shiftNumber: activeShift.shiftNumber ?? activeShift.shift_number,
          userId: activeShift.userId ?? activeShift.user_id,
          userName: shiftCashierName,
          userRole: activeShift.userRole ?? activeShift.user_role ?? ctx.user!.role,
          location: activeShift.location || 'MAIN',
          counter: activeShift.counter || 'COUNTER-1',
          status: activeShift.status || 'open',
          openedAt: rawOpenedAt,
          openingCashMinor: summary.openingCashMinor,
          summary,
        },
      };
    }

    const counterAmountsMap = new Map<string, number>();
    for (const c of activeCounters) {
      counterAmountsMap.set(c.id, 0);
    }

    for (const inv of todayCounterInvoicesRows) {
      const amt = Number(inv.totalMinor ?? inv.total_minor ?? 0);
      const netAmt = inv.kind === 'credit_note' ? -amt : amt;

      let targetCounterId: string | null = null;
      const rawId = inv.counterId ?? inv.counter_id;
      if (rawId && typeof rawId === 'string' && rawId.trim()) {
        const match = activeCounters.find((c) => c.id === rawId.trim());
        if (match) targetCounterId = match.id;
      }

      // Safe fallback ONLY for historical legacy records where counter_id was null:
      // Exact code or exact name match against an active counter in the same branch
      if (!targetCounterId && !rawId) {
        const rawCode = (inv.counter || '').trim();
        const rawName = ((inv.counterNameSnapshot ?? inv.counter_name_snapshot) || '').trim();
        if (rawCode) {
          const matchByCode = activeCounters.find((c) => c.code.toUpperCase() === rawCode.toUpperCase());
          if (matchByCode) targetCounterId = matchByCode.id;
        }
        if (!targetCounterId && rawName) {
          const matchByName = activeCounters.find((c) => c.name.toLowerCase() === rawName.toLowerCase());
          if (matchByName) targetCounterId = matchByName.id;
        }
      }

      if (targetCounterId && counterAmountsMap.has(targetCounterId)) {
        counterAmountsMap.set(targetCounterId, Math.max(0, counterAmountsMap.get(targetCounterId)! + netAmt));
      }
    }

    function formatCounterRupees(minor: number): string {
      const val = Math.round(minor / 100);
      return `₹${val.toLocaleString('en-IN')}`;
    }

    const countersList = activeCounters.map((c) => {
      const amtMinor = counterAmountsMap.get(c.id) || 0;
      return {
        id: c.id,
        code: c.code,
        name: c.name || formatCounterDisplayName(c.code),
        amountMinor: amtMinor,
        formattedAmount: formatCounterRupees(amtMinor),
      };
    });

    const countersTotalMinor = countersList.reduce((sum: number, c: { amountMinor: number }) => sum + c.amountMinor, 0);

    const countersToday = {
      title: 'Counters Today',
      subtitle: 'Collected from open till now',
      branchId: activeBranch.id,
      branchCode: activeBranch.code,
      branchName: activeBranch.name,
      counters: countersList,
      totalMinor: countersTotalMinor,
      formattedTotal: formatCounterRupees(countersTotalMinor),
    };

    // ── WHOLESALE B2B METRICS CALCULATION (ISOLATED FROM RETAIL) ────────────
    const wsInvoicesCount = Number(todayWholesaleSalesRes?.invoicesCount ?? todayWholesaleSalesRes?.invoices_count ?? 0);
    const wsTotalSalesMinor = Math.max(0, Number(todayWholesaleSalesRes?.totalSales ?? todayWholesaleSalesRes?.total_sales ?? 0));
    const wsGrossSalesMinor = Number(todayWholesaleSalesRes?.grossSales ?? todayWholesaleSalesRes?.gross_sales ?? 0);
    const wsReturnsMinor = Number(todayWholesaleSalesRes?.returnsTotal ?? todayWholesaleSalesRes?.returns_total ?? 0);
    const wsTaxableMinor = Math.max(0, Number(todayWholesaleSalesRes?.taxableAmount ?? todayWholesaleSalesRes?.taxable_amount ?? 0));
    const wsCgstMinor = Math.max(0, Number(todayWholesaleSalesRes?.cgstAmount ?? todayWholesaleSalesRes?.cgst_amount ?? 0));
    const wsSgstMinor = Math.max(0, Number(todayWholesaleSalesRes?.sgstAmount ?? todayWholesaleSalesRes?.sgst_amount ?? 0));
    const wsIgstMinor = Math.max(0, Number(todayWholesaleSalesRes?.igstAmount ?? todayWholesaleSalesRes?.igst_amount ?? 0));
    const wsTotalGstMinor = wsCgstMinor + wsSgstMinor + wsIgstMinor;
    const wsOutstandingCreditMinor = Math.max(0, Number(todayWholesaleSalesRes?.outstandingCredit ?? todayWholesaleSalesRes?.outstanding_credit ?? 0));
    const wsPaidMinor = Math.max(0, Number(todayWholesaleSalesRes?.paidAmount ?? todayWholesaleSalesRes?.paid_amount ?? 0));
    const wsTotalUnitsSold = Math.max(0, Number(todayWholesaleItemsRes?.totalUnits ?? todayWholesaleItemsRes?.total_units ?? 0));
    const wsDistinctProducts = Number(todayWholesaleItemsRes?.distinctProducts ?? todayWholesaleItemsRes?.distinct_products ?? 0);
    const wsCogsMinor = isOwnerOrManager && todayWholesaleCogsRes ? Number(todayWholesaleCogsRes?.cogs ?? 0) : 0;
    const wsProfitMinor = isOwnerOrManager ? Math.max(0, wsTotalSalesMinor - wsCogsMinor) : 0;
    const wsMarginPct = wsTotalSalesMinor > 0 ? Number(((wsProfitMinor / wsTotalSalesMinor) * 100).toFixed(1)) : 0;

    const compWsTotalSalesMinor = Math.max(0, Number(compWholesaleSalesRes?.totalSales ?? compWholesaleSalesRes?.total_sales ?? 0));
    const compWsInvoicesCount = Number(compWholesaleSalesRes?.invoicesCount ?? compWholesaleSalesRes?.invoices_count ?? 0);
    const wsSalesChangePct = compWsTotalSalesMinor > 0
      ? Number((((wsTotalSalesMinor - compWsTotalSalesMinor) / compWsTotalSalesMinor) * 100).toFixed(1))
      : null;

    const wsTopItems = (wholesaleTopItemsRows || []).map((r: any) => {
      const rawQtyMilli = Number(r.qtyMilli ?? r.qty_milli ?? 0);
      const quantity = Math.round((rawQtyMilli / 1000) * 100) / 100;
      const salesMinor = Number(r.salesMinor ?? r.sales_minor ?? 0);
      return {
        itemId: r.itemId ?? r.item_id ?? '',
        name: r.name || 'Wholesale Product',
        unit: r.unit || 'pcs',
        quantity,
        salesMinor,
      };
    });

    const wsPaymentModesMap = new Map<string, number>();
    for (const r of wholesalePaymentRows || []) {
      const mode = String(r.mode || 'bank').toLowerCase();
      const amt = Number(r.totalMinor ?? r.total_minor ?? 0);
      if (amt > 0) {
        wsPaymentModesMap.set(mode, (wsPaymentModesMap.get(mode) || 0) + amt);
      }
    }
    const wsCollectedTotalMinor = Array.from(wsPaymentModesMap.values()).reduce((sum, v) => sum + v, 0);
    const wsPaymentModes = Array.from(wsPaymentModesMap.entries()).map(([modeKey, amt]) => {
      const name =
        modeKey === 'neft' || modeKey === 'rtgs' ? 'NEFT / RTGS' :
        modeKey === 'bank' ? 'Bank Transfer' :
        modeKey === 'cheque' ? 'Cheque' :
        modeKey === 'upi' ? 'UPI' :
        modeKey === 'cash' ? 'Cash' :
        modeKey === 'credit' ? 'Trade Credit' :
        modeKey.toUpperCase();
      const percentage = wsCollectedTotalMinor > 0 ? Math.round((amt / wsCollectedTotalMinor) * 100) : 0;
      const color = PAYMENT_MODE_COLORS[modeKey] || '#0284c7';
      return {
        key: modeKey,
        name,
        amountMinor: amt,
        percentage,
        color,
      };
    }).sort((a, b) => b.amountMinor - a.amountMinor);

    const responsePayload = {
      serverTime: now.toISOString(),
      selectedBranch: {
        id: activeBranch.id,
        code: activeBranch.code,
        name: activeBranch.name,
        counters: assignedCounters,
      },
      branches: branchRows.map((b: any) => {
        const rawCounters = b.dynamicCounters || b.dynamic_counters;
        const bCounters: string[] = (Array.isArray(rawCounters) && rawCounters.length > 0)
          ? rawCounters.map((c: any) => typeof c === 'object' ? c.code : String(c))
          : parseCounters(b.counters);
        return {
          id: b.id,
          code: b.code,
          name: b.name,
          active: Boolean(b.active ?? true),
          counters: bCounters,
        };
      }),
      nowKolkata: {
        timeStr: nowTimeStr,
        hour: currentHour,
        minute: currentMinute,
        todayYMD,
        weekday: todayWeekday,
        formattedDate: todayFormattedDate,
        compDateYMD,
        compWeekday,
        compWeekdayShort,
        compLabel: 'yesterday',
        lastWeekYMD: compDateYMD,
        lastWeekday: compWeekday,
      },
      cards: {
        todaySales: {
          netSalesMinor,
          grossSalesMinor,
          compNetSalesMinor,
          changePct: salesChangePct,
          diffMinor: netSalesMinor - compNetSalesMinor,
        },
        bills: {
          billsCount,
          compBillsCount,
          diffCount: billsDiffCount,
          hasCompBills: compBillsCount > 0,
        },
        avgBillValue: {
          avgBillMinor: avgBillValueMinor,
          compAvgBillMinor: compAvgBillValueMinor,
          changePct: avgBillChangePct,
        },
        grossProfit: {
          profitMinor: grossProfitMinor,
          marginPct,
          cogsMinor,
          isEstimated: isCostEstimated,
          visible: isOwnerOrManager,
        },
        itemsSold: {
          totalUnits: totalUnitsSold,
          distinctProductsCount: distinctProductsSold,
        },
        returns: {
          returnsMinor,
          returnsCount,
          returnRatePct,
          compReturnsMinor,
          changePct: returnsChangePct,
        },
      },
      hourly: {
        openingHour,
        closingHour,
        currentHour,
        currentMinute,
        busiestHourToday,
        busiestHourComp,
        isEveningRushAhead,
        subtitle,
        series: hourlySeries,
      },
      payments: {
        collectedTotalMinor,
        modes: paymentModes,
        gst: {
          totalGstMinor,
          cgstMinor: netCgstMinor,
          sgstMinor: netSgstMinor,
          igstMinor: netIgstMinor,
        },
      },
      topSellers,
      stockAttention,
      shiftDrawer,
      countersToday,
      wholesale: {
        totalSalesMinor: wsTotalSalesMinor,
        grossSalesMinor: wsGrossSalesMinor,
        returnsMinor: wsReturnsMinor,
        invoicesCount: wsInvoicesCount,
        totalUnitsSold: wsTotalUnitsSold,
        distinctProductsCount: wsDistinctProducts,
        taxableMinor: wsTaxableMinor,
        cgstMinor: wsCgstMinor,
        sgstMinor: wsSgstMinor,
        igstMinor: wsIgstMinor,
        totalGstMinor: wsTotalGstMinor,
        outstandingCreditMinor: wsOutstandingCreditMinor,
        paidMinor: wsPaidMinor,
        profitMinor: wsProfitMinor,
        cogsMinor: wsCogsMinor,
        marginPct: wsMarginPct,
        profitVisible: isOwnerOrManager,
        compTotalSalesMinor: compWsTotalSalesMinor,
        compInvoicesCount: compWsInvoicesCount,
        salesChangePct: wsSalesChangePct,
        topItems: wsTopItems,
        paymentModes: wsPaymentModes,
      },
    };

    // Cache response for 3.5s
    todayDashboardCache.set(cacheKey, {
      data: responsePayload,
      expiresAt: Date.now() + 3500,
    });

    if (todayDashboardCache.size > 200) {
      const nowMs = Date.now();
      for (const [k, v] of todayDashboardCache.entries()) {
        if (nowMs >= v.expiresAt) todayDashboardCache.delete(k);
      }
    }

    return responsePayload;
  });
}
