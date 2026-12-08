import { assertFeatureAccess, requireFeature, requirePerm, requireUser } from '../auth.ts';
import { audit } from '../audit.ts';
import { ensureDefaultBranchId, isMultiBranchEnabled, resolveBranchScope } from '../branchScope.ts';
import { j, type Queryable } from '../db/index.ts';
import { getTenantDb } from '../db/tenantManager.ts';
import { bad, FileResponse, HtmlResponse, notFound, V, type Router } from '../http.ts';
import { newId } from '../security.ts';
import { generateInvoicePdf } from '../services/invoicePdfGenerator.ts';
import { syncItemStockStatus } from '../services/stockStatus.ts';
import { invalidateTodayDashboardCache } from './dashboard.ts';
import { renderBillDoc, type PrintableBill } from '../../../shared/bill.ts';
import { qrSvg, upiUri } from '../../../shared/qr.ts';
import { stateName } from '../../../shared/states.ts';
import { calcBill } from '../../../shared/tax.ts';
import { DEFAULT_CONFIG } from '../../../shared/types.ts';
import { normalizePhone } from '../../../shared/whatsapp.ts';

function toKolkataYMD(date: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const y = parts.find((p) => p.type === 'year')?.value || '2026';
  const m = parts.find((p) => p.type === 'month')?.value || '01';
  const d = parts.find((p) => p.type === 'day')?.value || '01';
  return `${y}-${m}-${d}`;
}

function addDaysYMD(ymd: string, days: number): string {
  const d = new Date(ymd + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function dayDiffInclusive(from: string, to: string): number {
  const t1 = new Date(from + 'T00:00:00Z').getTime();
  const t2 = new Date(to + 'T00:00:00Z').getTime();
  return Math.max(1, Math.round((t2 - t1) / 86400000) + 1);
}

function computeLineCogsMinor(qtyMilli: number, costMinor: number): number {
  if (!qtyMilli || !costMinor) return 0;
  return Math.round((qtyMilli * costMinor) / 1000);
}

async function nextSeriesNumber(
  q: Queryable,
  tenantId: string,
  branchId: string,
  series: string,
  table: string,
  offsetBase = 1000
): Promise<string> {
  const cleanSeries = (series || 'WH').trim().toUpperCase();
  while (true) {
    const row = await q.one<{ assignedNo?: number; assigned_no?: number }>(
      `INSERT INTO number_series (tenant_id, branch_id, series, next_no)
       VALUES (?, ?, ?, 2)
       ON CONFLICT (tenant_id, branch_id, series) DO UPDATE SET next_no = number_series.next_no + 1
       RETURNING (next_no - 1) AS assigned_no`,
      [tenantId, branchId, cleanSeries]
    );
    const seqNo = Number(row?.assignedNo ?? row?.assigned_no ?? 1);
    const candidate = `${cleanSeries}-${offsetBase + seqNo}`;
    const existing = await q.one<{ id: string }>(
      `SELECT id FROM ${table} WHERE tenant_id = ? AND ${table === 'wholesale_payments' ? 'payment_number' : 'number'} = ? LIMIT 1`,
      [tenantId, candidate]
    );
    if (!existing) return candidate;
  }
}

export async function loadPrintableWholesaleInvoice(db: Queryable, invoiceId: string): Promise<{
  printable: PrintableBill;
  shop: any;
  inv: any;
}> {
  const inv = await db.one<any>('SELECT * FROM wholesale_invoices WHERE id = ?', [invoiceId]);
  if (!inv) throw notFound('Wholesale invoice');

  const shop = await db.one<any>('SELECT * FROM tenants WHERE id = ?', [inv.tenantId ?? inv.tenant_id]);
  if (!shop) throw notFound('Shop');

  const lines = await db.query<any>(
    `SELECT wil.*, it.custom AS item_custom
     FROM wholesale_invoice_lines wil
     LEFT JOIN items it ON it.id = wil.item_id
     WHERE wil.wholesale_invoice_id = ?
     ORDER BY wil.pos ASC`,
    [inv.id]
  );

  const payments = await db.query<any>(
    `SELECT * FROM wholesale_payments
     WHERE wholesale_invoice_id = ? AND status = 'posted' AND kind = 'receipt'
     ORDER BY created_at ASC`,
    [inv.id]
  );

  const wcId = inv.wholesaleCustomerId ?? inv.wholesale_customer_id;
  let wcRow: any = null;
  if (wcId) {
    wcRow = await db.one<any>(
      'SELECT name, company_name, phone, email, gstin, state_code, billing_address, shipping_address, contact_person FROM wholesale_customers WHERE id = ?',
      [wcId]
    );
  }

  const customObj = typeof inv.custom === 'string' ? JSON.parse(inv.custom || '{}') : (inv.custom || {});
  const profileSnapshot = typeof inv.profileSnapshot === 'string'
    ? JSON.parse(inv.profileSnapshot)
    : (inv.profileSnapshot ?? (typeof inv.profile_snapshot === 'string' ? JSON.parse(inv.profile_snapshot) : (inv.profile_snapshot || null)));
  const rawShopProfiles = shop.invoiceProfiles ?? shop.invoice_profiles;
  const shopProfiles = typeof rawShopProfiles === 'string' ? JSON.parse(rawShopProfiles) : (rawShopProfiles || null);
  const wholesaleProfile = profileSnapshot || shopProfiles?.wholesale || {};

  const finalCustName = (wcRow?.name || wcRow?.companyName || wcRow?.company_name || inv.customerName || inv.customer_name || customObj?.customerName || '').trim();
  const finalCustPhone = (wcRow?.phone || inv.customerPhone || inv.customer_phone || customObj?.customerPhone || '').trim();
  const finalCustGstin = (wcRow?.gstin || inv.customerGstin || inv.customer_gstin || customObj?.customerGstin || '').trim().toUpperCase();
  const finalCustAddress = (inv.billingAddress || inv.billing_address || wcRow?.billingAddress || wcRow?.billing_address || customObj?.billingAddress || '').trim();
  const finalCustShipping = (inv.shippingAddress || inv.shipping_address || wcRow?.shippingAddress || wcRow?.shipping_address || customObj?.shippingAddress || finalCustAddress).trim();
  const finalContactPerson = (inv.contactPerson || inv.contact_person || wcRow?.contactPerson || wcRow?.contact_person || customObj?.contactPerson || '').trim();
  const finalStateCode = (customObj?.customerStateCode || wcRow?.stateCode || wcRow?.state_code || (finalCustGstin ? finalCustGstin.slice(0, 2) : '') || inv.placeState || inv.place_state || '').trim();
  const finalStateName = (customObj?.customerState || (finalStateCode ? stateName(finalStateCode) : '') || '').trim();

  const wholesaleDisplayName = (
    wholesaleProfile?.displayName ||
    shop.wholesaleBusinessName ||
    shop.wholesale_business_name ||
    ''
  ).trim();
  const wholesaleLegalName = (wholesaleProfile?.legalName || '').trim();

  const printable: PrintableBill = {
    number: inv.number,
    kind: (inv.kind === 'credit_note' ? 'credit_note' : 'sale'),
    invoiceType: 'wholesale',
    dateText: new Date(inv.createdAt ?? inv.created_at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }),
    shop: {
      name: wholesaleDisplayName || wholesaleLegalName || shop.name,
      address: wholesaleProfile?.address || shop.address,
      phone: wholesaleProfile?.phone || shop.phone,
      gstin: wholesaleProfile?.gstin || shop.gstin,
      upiId: shop.upiId ?? shop.upi_id,
      logoUrl: wholesaleProfile?.logoUrl || shop.logoUrl || shop.logo_url || null,
    },
    customer: finalCustName ? {
      name: finalCustName,
      phone: finalCustPhone || null,
      gstin: finalCustGstin || null,
      address: finalCustAddress || null,
      shippingAddress: finalCustShipping || null,
      contactPerson: finalContactPerson || null,
      stateCode: finalStateCode || null,
      stateName: finalStateName || null,
    } : null,
    lines: lines.map((l: any) => {
      let mrpMinor = 0;
      try {
        const ic = typeof l.itemCustom === 'string' ? JSON.parse(l.itemCustom) : (l.itemCustom || {});
        if (typeof ic.mrpMinor === 'number' && ic.mrpMinor > 0) mrpMinor = ic.mrpMinor;
        else if (typeof ic.mrp_minor === 'number' && ic.mrp_minor > 0) mrpMinor = ic.mrp_minor;
      } catch {}
      const priceMinor = Number(l.priceMinor ?? l.price_minor ?? 0);
      const discountMinor = Number(l.discountMinor ?? l.discount_minor ?? 0);
      const qtyMilli = Number(l.qtyMilli ?? l.qty_milli ?? 0);
      const discPerUnit = qtyMilli > 0 ? Math.round((discountMinor * 1000) / qtyMilli) : 0;
      if (!mrpMinor || mrpMinor <= priceMinor) {
        mrpMinor = discPerUnit > 0 ? priceMinor + discPerUnit : Math.max(priceMinor, Math.ceil((priceMinor * 1.15) / 100) * 100);
      }
      return {
        name: l.name,
        hsn: l.hsn,
        unit: l.unit,
        qtyMilli,
        priceMinor,
        mrpMinor,
        discountMinor,
        taxRateBp: Number(l.taxRateBp ?? l.tax_rate_bp ?? 0),
        taxableMinor: Number(l.taxableMinor ?? l.taxable_minor ?? 0),
        cgstMinor: Number(l.cgstMinor ?? l.cgst_minor ?? 0),
        sgstMinor: Number(l.sgstMinor ?? l.sgst_minor ?? 0),
        igstMinor: Number(l.igstMinor ?? l.igst_minor ?? 0),
        totalMinor: Number(l.totalMinor ?? l.total_minor ?? 0),
      };
    }),
    totals: {
      subtotalMinor: Number(inv.subtotalMinor ?? inv.subtotal_minor ?? 0),
      discountMinor: Number(inv.discountMinor ?? inv.discount_minor ?? 0),
      taxableMinor: Number(inv.taxableMinor ?? inv.taxable_minor ?? 0),
      cgstMinor: Number(inv.cgstMinor ?? inv.cgst_minor ?? 0),
      sgstMinor: Number(inv.sgstMinor ?? inv.sgst_minor ?? 0),
      igstMinor: Number(inv.igstMinor ?? inv.igst_minor ?? 0),
      roundOffMinor: Number(inv.roundOffMinor ?? inv.round_off_minor ?? 0),
      totalMinor: Number(inv.totalMinor ?? inv.total_minor ?? 0),
      paidMinor: Number(inv.paidMinor ?? inv.paid_minor ?? 0),
      balanceMinor: Number(inv.balanceMinor ?? inv.balance_minor ?? 0),
    },
    payments: payments.map((p: any) => ({
      method: p.method,
      amountMinor: Number(p.amountMinor ?? p.amount_minor ?? 0),
    })),
    tender: null,
    customFields: [],
    intra: Boolean(inv.intra !== false),
    wholesale: {
      invoiceType: 'wholesale',
      displayName: wholesaleDisplayName || wholesaleLegalName || shop.name,
      legalName: wholesaleLegalName || null,
      logoUrl: wholesaleProfile?.logoUrl || null,
      phone: wholesaleProfile?.phone || shop.phone || null,
      email: wholesaleProfile?.email || null,
      gstin: wholesaleProfile?.gstin || shop.gstin || null,
      address: wholesaleProfile?.address || shop.address || null,
      paymentTerms: inv.paymentTerms || inv.payment_terms || customObj?.paymentTerms || 'Due on Receipt',
      billingAddress: finalCustAddress || null,
      shippingAddress: finalCustShipping || null,
      contactPerson: finalContactPerson || null,
      customerState: finalStateName || null,
      customerStateCode: finalStateCode || null,
      terms: wholesaleProfile?.terms || null,
      jurisdiction: wholesaleProfile?.jurisdiction || null,
    },
  };

  return { printable, shop, inv };
}

function mapWholesaleInvoiceRow(r: any) {
  const totalMinor = Number(r.totalMinor ?? r.total_minor ?? 0);
  const paidMinor = Number(r.paidMinor ?? r.paid_minor ?? 0);
  const balanceMinor = Number(r.balanceMinor ?? r.balance_minor ?? 0);
  const rawPayStatus = r.paymentStatus ?? r.payment_status;
  const paymentStatus: 'paid' | 'partial' | 'unpaid' =
    rawPayStatus === 'paid' || rawPayStatus === 'partial' || rawPayStatus === 'unpaid'
      ? rawPayStatus
      : (balanceMinor === 0 ? 'paid' : (paidMinor > 0 ? 'partial' : 'unpaid'));

  return {
    id: r.id,
    tenantId: r.tenantId ?? r.tenant_id,
    branchId: r.branchId ?? r.branch_id ?? null,
    number: r.number,
    kind: (r.kind || 'sale') as 'sale' | 'credit_note',
    status: (r.status || 'posted') as 'posted' | 'cancelled' | 'voided',
    bdate: r.bdate,
    createdAt: r.createdAt ?? r.created_at,
    wholesaleCustomerId: r.wholesaleCustomerId ?? r.wholesale_customer_id ?? null,
    customerName: r.customerName ?? r.customer_name ?? 'Wholesale Buyer',
    customerPhone: r.customerPhone ?? r.customer_phone ?? null,
    customerGstin: r.customerGstin ?? r.customer_gstin ?? null,
    placeState: r.placeState ?? r.place_state ?? '33',
    intra: Boolean(r.intra !== false),
    billingAddress: r.billingAddress ?? r.billing_address ?? null,
    shippingAddress: r.shippingAddress ?? r.shipping_address ?? null,
    contactPerson: r.contactPerson ?? r.contact_person ?? null,
    lineCount: Number(r.lineCount ?? r.line_count ?? 0),
    totalQtyMilli: Number(r.totalQtyMilli ?? r.total_qty_milli ?? 0),
    subtotalMinor: Number(r.subtotalMinor ?? r.subtotal_minor ?? 0),
    lineDiscountMinor: Number(r.lineDiscountMinor ?? r.line_discount_minor ?? 0),
    billDiscountMinor: Number(r.billDiscountMinor ?? r.bill_discount_minor ?? 0),
    discountMinor: Number(r.discountMinor ?? r.discount_minor ?? 0),
    taxableMinor: Number(r.taxableMinor ?? r.taxable_minor ?? 0),
    cgstMinor: Number(r.cgstMinor ?? r.cgst_minor ?? 0),
    sgstMinor: Number(r.sgstMinor ?? r.sgst_minor ?? 0),
    igstMinor: Number(r.igstMinor ?? r.igst_minor ?? 0),
    roundOffMinor: Number(r.roundOffMinor ?? r.round_off_minor ?? 0),
    totalMinor,
    cogsMinor: Number(r.cogsMinor ?? r.cogs_minor ?? 0),
    profitMinor: Number(r.profitMinor ?? r.profit_minor ?? 0),
    paidMinor,
    balanceMinor,
    returnedMinor: Number(r.returnedMinor ?? r.returned_minor ?? 0),
    paymentStatus,
    paymentTerms: r.paymentTerms ?? r.payment_terms ?? 'Due on Receipt',
    linkedInvoiceId: r.linkedInvoiceId ?? r.linked_invoice_id ?? null,
    refundAmountMinor: Number(r.refundAmountMinor ?? r.refund_amount_minor ?? 0),
    refundMode: r.refundMode ?? r.refund_mode ?? null,
    voidReason: r.voidReason ?? r.void_reason ?? null,
    voidedAt: r.voidedAt ?? r.voided_at ?? null,
    voidedByName: r.voidedByName ?? r.voided_by_name ?? null,
    shareToken: r.shareToken ?? r.share_token,
    whatsappSendCount: Number(r.whatsappSendCount ?? r.whatsapp_send_count ?? 0),
    whatsappLastSentAt: r.whatsappLastSentAt ?? r.whatsapp_last_sent_at ?? null,
    whatsappLastSentTo: r.whatsappLastSentTo ?? r.whatsapp_last_sent_to ?? null,
    whatsappLastLanguage: r.whatsappLastLanguage ?? r.whatsapp_last_language ?? null,
    location: r.location || 'MAIN',
    payments: r.payments || [],
    creditNotes: r.creditNotes ?? r.credit_notes ?? [],
    createdByName: r.createdByName ?? r.created_by_name ?? null,
  };
}

export function registerWholesaleInvoices(r: Router) {
  // 1. LIST WHOLESALE INVOICES (Strictly wholesale_invoices table)
  r.get('/api/wholesale/invoices', requireFeature('wholesale'), requireUser, async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const scope = await resolveBranchScope(ctx);

    const limit = Math.min(1000, Math.max(1, Number(ctx.query.limit ?? 250)));
    const q = (ctx.query.q ?? '').trim().toLowerCase();
    const from = (ctx.query.from ?? '').trim();
    const to = (ctx.query.to ?? '').trim();
    const customerId = (ctx.query.customerId ?? ctx.query.wholesaleCustomerId ?? '').trim();
    const paymentStatus = (ctx.query.paymentStatus ?? 'ALL').trim().toLowerCase();
    const status = (ctx.query.status ?? 'ALL').trim().toLowerCase();
    const kind = (ctx.query.kind ?? 'sale').trim().toLowerCase();

    let sql = `
      SELECT wi.*,
             u.name AS created_by_name,
             vu.name AS voided_by_name,
             COALESCE((SELECT COUNT(*)::int FROM wholesale_invoice_lines wil WHERE wil.wholesale_invoice_id = wi.id), 0) AS line_count,
             COALESCE((SELECT SUM(wil.qty_milli) FROM wholesale_invoice_lines wil WHERE wil.wholesale_invoice_id = wi.id), 0)::bigint AS total_qty_milli,
             COALESCE((
               SELECT json_agg(
                 json_build_object(
                   'id', wp.id,
                   'paymentNumber', wp.payment_number,
                   'kind', wp.kind,
                   'method', wp.method,
                   'amountMinor', wp.amount_minor,
                   'reference', wp.reference,
                   'note', wp.note,
                   'isInitial', wp.is_initial,
                   'bdate', wp.bdate,
                   'paymentDate', wp.payment_date,
                   'status', wp.status,
                   'createdAt', wp.created_at
                 )
                 ORDER BY wp.created_at ASC
               )
               FROM wholesale_payments wp WHERE wp.wholesale_invoice_id = wi.id
             ), '[]'::json) AS payments,
             COALESCE((
               SELECT json_agg(
                 json_build_object('id', cn.id, 'number', cn.number, 'totalMinor', cn.total_minor, 'status', cn.status, 'bdate', cn.bdate)
                 ORDER BY cn.created_at DESC
               )
               FROM wholesale_invoices cn WHERE cn.linked_invoice_id = wi.id AND cn.status = 'posted'
             ), '[]'::json) AS credit_notes,
             COALESCE((
               SELECT SUM(cn.total_minor)
               FROM wholesale_invoices cn WHERE cn.linked_invoice_id = wi.id AND cn.status = 'posted'
             ), 0)::bigint AS returned_minor
      FROM wholesale_invoices wi
      LEFT JOIN users u ON u.id = wi.created_by
      LEFT JOIN users vu ON vu.id = wi.voided_by
      WHERE wi.tenant_id = ?
    `;
    const params: unknown[] = [tenantId];

    if (!scope.isSuperAdminAll && scope.branchId) {
      sql += ' AND wi.branch_id = ?';
      params.push(scope.branchId);
    }

    if (kind && kind !== 'all') {
      sql += ' AND wi.kind = ?';
      params.push(kind);
    }

    if (status && status !== 'all') {
      if (status === 'cancelled' || status === 'voided') {
        sql += " AND wi.status IN ('cancelled', 'voided')";
      } else {
        sql += ' AND wi.status = ?';
        params.push(status);
      }
    }

    if (from && /^\d{4}-\d{2}-\d{2}$/.test(from)) {
      sql += ' AND wi.bdate >= ?';
      params.push(from);
    }
    if (to && /^\d{4}-\d{2}-\d{2}$/.test(to)) {
      sql += ' AND wi.bdate <= ?';
      params.push(to);
    }

    if (customerId && customerId !== 'ALL') {
      sql += ' AND wi.wholesale_customer_id = ?';
      params.push(customerId);
    }

    if (paymentStatus && paymentStatus !== 'all') {
      sql += ' AND wi.payment_status = ?';
      params.push(paymentStatus);
    }

    if (q) {
      sql += ` AND (
        lower(wi.number) LIKE ?
        OR lower(COALESCE(wi.customer_name, '')) LIKE ?
        OR lower(COALESCE(wi.customer_gstin, '')) LIKE ?
        OR COALESCE(wi.customer_phone, '') LIKE ?
      )`;
      const s = `%${q}%`;
      params.push(s, s, s, s);
    }

    sql += ' ORDER BY wi.created_at DESC LIMIT ?';
    params.push(limit);

    const rows = await ctx.db.query<any>(sql, params);
    const invoices = rows.map(mapWholesaleInvoiceRow);

    const validSales = invoices.filter((i) => i.kind === 'sale' && i.status === 'posted');
    const summary = {
      count: invoices.length,
      validCount: validSales.length,
      totalBilledMinor: validSales.reduce((s, i) => s + i.totalMinor, 0),
      totalPaidMinor: validSales.reduce((s, i) => s + i.paidMinor, 0),
      totalOutstandingMinor: validSales.reduce((s, i) => s + i.balanceMinor, 0),
      totalProfitMinor: validSales.reduce((s, i) => s + i.profitMinor, 0),
    };

    return { invoices, summary };
  });

  // 2. GET SINGLE WHOLESALE INVOICE DETAIL (Lines, Payments, Returns, Audit Trail)
  r.get('/api/wholesale/invoices/:id', requireFeature('wholesale'), requireUser, async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const scope = await resolveBranchScope(ctx);
    const branchFilter = (!scope.isSuperAdminAll && scope.branchId) ? ' AND wi.branch_id = ?' : '';
    const branchParams = (!scope.isSuperAdminAll && scope.branchId) ? [scope.branchId] : [];

    const inv = await ctx.db.one<any>(
      `SELECT wi.*,
              u.name AS created_by_name,
              vu.name AS voided_by_name
       FROM wholesale_invoices wi
       LEFT JOIN users u ON u.id = wi.created_by
       LEFT JOIN users vu ON vu.id = wi.voided_by
       WHERE wi.id = ? AND wi.tenant_id = ?${branchFilter}`,
      [ctx.params.id, tenantId, ...branchParams]
    );
    if (!inv) throw notFound('Wholesale invoice');

    const [lines, payments, creditNotes, auditRows] = await Promise.all([
      ctx.db.query<any>(
        'SELECT * FROM wholesale_invoice_lines WHERE wholesale_invoice_id = ? ORDER BY pos ASC',
        [inv.id]
      ),
      ctx.db.query<any>(
        `SELECT wp.*, u.name AS created_by_name, ru.name AS reversed_by_name
         FROM wholesale_payments wp
         LEFT JOIN users u ON u.id = wp.created_by
         LEFT JOIN users ru ON ru.id = wp.reversed_by
         WHERE wp.wholesale_invoice_id = ?
         ORDER BY wp.created_at ASC`,
        [inv.id]
      ),
      ctx.db.query<any>(
        `SELECT cn.*, u.name AS created_by_name
         FROM wholesale_invoices cn
         LEFT JOIN users u ON u.id = cn.created_by
         WHERE cn.linked_invoice_id = ? AND cn.tenant_id = ?
         ORDER BY cn.created_at DESC`,
        [inv.id, tenantId]
      ),
      ctx.db.query<any>(
        `SELECT id, user_name, action, detail, reason, created_at
         FROM audit_log
         WHERE tenant_id = ? AND entity = 'wholesale_invoice' AND entity_id = ?
         ORDER BY created_at DESC`,
        [tenantId, inv.id]
      ),
    ]);

    return {
      invoice: mapWholesaleInvoiceRow(inv),
      lines: lines.map((l: any) => ({
        id: l.id,
        pos: Number(l.pos),
        itemId: l.itemId ?? l.item_id ?? null,
        name: l.name,
        hsn: l.hsn ?? null,
        unit: l.unit ?? 'pcs',
        qtyMilli: Number(l.qtyMilli ?? l.qty_milli ?? 0),
        costMinor: Number(l.costMinor ?? l.cost_minor ?? 0),
        priceMinor: Number(l.priceMinor ?? l.price_minor ?? 0),
        discountMinor: Number(l.discountMinor ?? l.discount_minor ?? 0),
        taxRateBp: Number(l.taxRateBp ?? l.tax_rate_bp ?? 0),
        inclusive: Boolean(l.inclusive),
        taxableMinor: Number(l.taxableMinor ?? l.taxable_minor ?? 0),
        cgstMinor: Number(l.cgstMinor ?? l.cgst_minor ?? 0),
        sgstMinor: Number(l.sgstMinor ?? l.sgst_minor ?? 0),
        igstMinor: Number(l.igstMinor ?? l.igst_minor ?? 0),
        totalMinor: Number(l.totalMinor ?? l.total_minor ?? 0),
        profitMinor: Number(l.profitMinor ?? l.profit_minor ?? 0),
      })),
      payments: payments.map((p: any) => ({
        id: p.id,
        paymentNumber: p.paymentNumber ?? p.payment_number ?? null,
        kind: p.kind || 'receipt',
        method: p.method,
        amountMinor: Number(p.amountMinor ?? p.amount_minor ?? 0),
        reference: p.reference ?? null,
        note: p.note ?? null,
        isInitial: Boolean(p.isInitial ?? p.is_initial),
        bdate: p.bdate,
        paymentDate: p.paymentDate ?? p.payment_date ?? p.createdAt ?? p.created_at,
        status: p.status || 'posted',
        createdByName: p.createdByName ?? p.created_by_name ?? null,
        reversedAt: p.reversedAt ?? p.reversed_at ?? null,
        reversalReason: p.reversalReason ?? p.reversal_reason ?? null,
        reversedByName: p.reversedByName ?? p.reversed_by_name ?? null,
        createdAt: p.createdAt ?? p.created_at,
      })),
      creditNotes: creditNotes.map((cn: any) => ({
        id: cn.id,
        number: cn.number,
        status: cn.status,
        bdate: cn.bdate,
        totalMinor: Number(cn.totalMinor ?? cn.total_minor ?? 0),
        profitMinor: Number(cn.profitMinor ?? cn.profit_minor ?? 0),
        refundAmountMinor: Number(cn.refundAmountMinor ?? cn.refund_amount_minor ?? 0),
        refundMode: cn.refundMode ?? cn.refund_mode ?? null,
        reason: cn.note || cn.voidReason || cn.void_reason || null,
        createdByName: cn.createdByName ?? cn.created_by_name ?? null,
        createdAt: cn.createdAt ?? cn.created_at,
      })),
      auditHistory: auditRows.map((a: any) => ({
        id: a.id,
        userName: a.userName ?? a.user_name ?? 'System',
        action: a.action,
        detail: a.detail || {},
        reason: a.reason ?? null,
        createdAt: a.createdAt ?? a.created_at,
      })),
    };
  });

  // 3. CREATE WHOLESALE INVOICE (Writes ONLY to wholesale_invoices / wholesale_invoice_lines / wholesale_payments, deducts shared stock_moves)
  r.post('/api/wholesale/invoices', requireFeature('wholesale'), requirePerm('sell'), async (ctx) => {
    await assertFeatureAccess(ctx, 'wholesale');
    const b = ctx.body ?? {};
    const tenantId = ctx.user!.tenantId;
    const multiBranch = await isMultiBranchEnabled(ctx);

    let invoiceBranchId = b.branchId ?? b.branch_id ?? ctx.user!.branchId;
    if (!invoiceBranchId || String(invoiceBranchId).trim().toLowerCase() === 'all') {
      invoiceBranchId = await ensureDefaultBranchId(ctx.db, tenantId);
    }
    if (!invoiceBranchId) {
      throw bad('Branch is required for wholesale billing.', 'BRANCH_REQUIRED');
    }

    const invoiceBranchRow = await ctx.db.one<{ id: string; code: string }>(
      'SELECT id, code FROM branches WHERE tenant_id = ? AND (id = ? OR UPPER(code) = UPPER(?)) LIMIT 1',
      [tenantId, invoiceBranchId, invoiceBranchId]
    );
    if (invoiceBranchRow?.id) invoiceBranchId = invoiceBranchRow.id;
    const location = invoiceBranchRow?.code || 'MAIN';

    const linesInput = V.arr(b.lines, 'Bill items', { min: 1 });
    const paymentsInput = V.arr(b.payments ?? [], 'Payments');

    const wholesaleCustomerId = V.str(
      b.wholesaleCustomerId ?? b.wholesale_customer_id ?? b.customerId ?? b.customer_id ?? b.partyId ?? b.party_id,
      'Wholesale customer',
      { min: 1, max: 50 }
    );

    const wcRow = await ctx.db.one<any>(
      'SELECT id, name, company_name, contact_person, phone, email, gstin, state_code, billing_address, shipping_address, credit_limit_minor FROM wholesale_customers WHERE id = ? AND tenant_id = ?',
      [wholesaleCustomerId, tenantId]
    );
    if (!wcRow) {
      throw bad('Selected customer does not exist in Wholesale Customers.', 'NOT_FOUND');
    }

    const shop = await ctx.db.one<any>('SELECT * FROM tenants WHERE id = ?', [tenantId]);
    if (!shop) throw notFound('Shop');

    const customerName = V.optStr(b.customerName ?? b.customer?.name, 'Customer name', 150) || wcRow.name || wcRow.companyName || wcRow.company_name;
    const customerPhone = V.optStr(b.customerPhone ?? b.customer?.phone, 'Customer phone', 25) || wcRow.phone || null;
    const customerGstin = (V.optStr(b.customerGstin ?? b.customer?.gstin ?? b.custom?.customerGstin, 'Customer GSTIN', 20) || wcRow.gstin || '').trim().toUpperCase() || null;
    const customerAddress = V.optStr(b.billingAddress ?? b.customer?.address ?? b.custom?.billingAddress, 'Billing address', 500) || wcRow.billingAddress || wcRow.billing_address || null;
    const customerShippingAddress = V.optStr(b.shippingAddress ?? b.customer?.shippingAddress ?? b.custom?.shippingAddress, 'Shipping address', 500) || wcRow.shippingAddress || wcRow.shipping_address || customerAddress;
    const customerContactPerson = V.optStr(b.contactPerson ?? b.customer?.contactPerson ?? b.custom?.contactPerson, 'Contact person', 100) || wcRow.contactPerson || wcRow.contact_person || null;
    const shopStateCode = String(shop.stateCode ?? shop.state_code ?? '33').trim();
    const customerStateCode = V.optStr(b.customerStateCode ?? b.placeState ?? b.customer?.stateCode ?? b.custom?.customerStateCode, 'State code', 10)
      || wcRow.stateCode || wcRow.state_code || (customerGstin ? customerGstin.slice(0, 2) : shopStateCode);
    const customerState = V.optStr(b.customerState ?? b.customer?.stateName ?? b.custom?.customerState, 'State name', 100)
      || (customerStateCode ? stateName(customerStateCode) : null);

    const placeState = customerStateCode || shopStateCode;
    const isIntra = typeof b.intra === 'boolean' ? b.intra : (placeState === shopStateCode);
    const billDiscountMinor = Math.max(0, V.int(b.billDiscountMinor ?? 0, 'Bill discount', { min: 0 }));

    // Validate & enrich lines with current product cost snapshot
    const formattedLines: Array<{
      itemId: string | null;
      name: string;
      hsn: string | null;
      unit: string;
      qtyMilli: number;
      priceMinor: number;
      costMinor: number;
      discountMinor: number;
      taxRateBp: number;
      inclusive: boolean;
    }> = [];

    for (const rawLine of linesInput) {
      const itemId = rawLine.itemId ? String(rawLine.itemId) : null;
      let dbItem: any = null;
      if (itemId) {
        dbItem = await ctx.db.one<any>('SELECT * FROM items WHERE id = ? AND tenant_id = ?', [itemId, tenantId]);
        if (!dbItem) throw notFound(`Item ${itemId}`);
      }
      const qtyMilli = V.int(rawLine.qtyMilli, 'Quantity', { min: 1 });
      const priceMinor = V.int(
        rawLine.priceMinor ?? dbItem?.wholesalePriceMinor ?? dbItem?.wholesale_price_minor ?? dbItem?.priceMinor ?? dbItem?.price_minor ?? 0,
        'Wholesale price',
        { min: 0 }
      );
      const costMinor = Math.max(0, Math.round(Number(rawLine.costMinor ?? dbItem?.costMinor ?? dbItem?.cost_minor ?? 0)));
      const discountMinor = Math.max(0, V.int(rawLine.discountMinor ?? 0, 'Line discount', { min: 0 }));
      const taxRateBp = Number(rawLine.taxRateBp ?? dbItem?.taxRateBp ?? dbItem?.tax_rate_bp ?? 0);
      const inclusive = Boolean(rawLine.inclusive ?? dbItem?.taxInclusive ?? dbItem?.tax_inclusive ?? false);

      // Verify shared stock if item is stock-tracked
      if (dbItem && Boolean(dbItem.trackStock ?? dbItem.track_stock ?? true)) {
        const stockRow = multiBranch
          ? await ctx.db.one<{ stockMilli?: number; stock_milli?: number }>(
              `SELECT COALESCE(SUM(qty_milli), 0)::bigint AS stock_milli
               FROM stock_moves
               WHERE tenant_id = ? AND item_id = ? AND (branch_id = ? OR UPPER(location) = UPPER(?))`,
              [tenantId, dbItem.id, invoiceBranchId, location]
            )
          : await ctx.db.one<{ stockMilli?: number; stock_milli?: number }>(
              `SELECT COALESCE(SUM(qty_milli), 0)::bigint AS stock_milli
               FROM stock_moves
               WHERE tenant_id = ? AND item_id = ?`,
              [tenantId, dbItem.id]
            );
        const availMilli = Number(stockRow?.stockMilli ?? stockRow?.stock_milli ?? 0);
        if (availMilli < qtyMilli) {
          throw bad(
            `Insufficient stock for "${dbItem.name}". Available: ${(availMilli / 1000).toFixed(2)}, Requested: ${(qtyMilli / 1000).toFixed(2)}.`,
            'INSUFFICIENT_STOCK'
          );
        }
      }

      formattedLines.push({
        itemId: dbItem?.id || null,
        name: V.str(rawLine.name ?? dbItem?.name, 'Item name', { min: 1, max: 200 }),
        hsn: V.optStr(rawLine.hsn ?? dbItem?.hsn, 'HSN', 20) || null,
        unit: V.optStr(rawLine.unit ?? dbItem?.unit, 'Unit', 20) || 'pcs',
        qtyMilli,
        priceMinor,
        costMinor,
        discountMinor,
        taxRateBp,
        inclusive,
      });
    }

    const calculated = calcBill(
      formattedLines.map((l) => ({
        qtyMilli: l.qtyMilli,
        priceMinor: l.priceMinor,
        discountMinor: l.discountMinor,
        taxRateBp: l.taxRateBp,
        inclusive: l.inclusive,
      })),
      { intraState: isIntra, billDiscountMinor, roundTotal: 'rupee' }
    );

    const lineDiscountsSum = formattedLines.reduce((s, l) => s + l.discountMinor, 0);
    const totalCogsMinor = formattedLines.reduce((s, l) => s + computeLineCogsMinor(l.qtyMilli, l.costMinor), 0);
    const netProfitMinor = calculated.totalMinor - totalCogsMinor;

    // Validate payments
    let totalPaidMinor = 0;
    const validatedPayments: Array<{ method: 'cash' | 'upi' | 'cheque' | 'bank' | 'card'; amountMinor: number; reference: string | null }> = [];
    for (const p of paymentsInput) {
      const rawM = String(p.method ?? p.mode ?? 'cash').toLowerCase().trim();
      if (rawM === 'credit') continue;
      const amt = V.int(p.amountMinor, 'Payment amount', { min: 1 });
      const normalizedMethod = rawM === 'cheque/dd' || rawM === 'dd' ? 'cheque' : rawM;
      const method = V.oneOf(normalizedMethod, 'Payment method', ['cash', 'upi', 'cheque', 'bank', 'card'] as const, 'cash');
      totalPaidMinor += amt;
      validatedPayments.push({
        method,
        amountMinor: amt,
        reference: V.optStr(p.reference, 'Payment reference', 120) || null,
      });
    }

    if (totalPaidMinor > calculated.totalMinor) {
      throw bad('Paid amount cannot exceed invoice grand total.', 'VALIDATION');
    }
    const balanceMinor = Math.max(0, calculated.totalMinor - totalPaidMinor);
    const paymentStatus: 'paid' | 'partial' | 'unpaid' =
      balanceMinor === 0 ? 'paid' : (totalPaidMinor > 0 ? 'partial' : 'unpaid');

    const rawShopProfiles = shop.invoiceProfiles ?? shop.invoice_profiles;
    const shopProfiles = typeof rawShopProfiles === 'string' ? JSON.parse(rawShopProfiles) : (rawShopProfiles || null);
    const whPrefix = (shopProfiles?.wholesale?.invoicePrefix || 'WH').trim().toUpperCase();
    const profileSnapshot = shopProfiles?.wholesale || null;
    const effectiveBdate = toKolkataYMD(new Date());
    const invoiceId = newId('winv');
    const shareToken = newId('tok');
    const paymentTerms = V.optStr(b.custom?.paymentTerms ?? b.paymentTerms, 'Payment terms', 100)
      || (balanceMinor > 0 ? 'Credit / Due' : 'Due on Receipt');

    let assignedNumber = '';

    await ctx.db.tx(async (q) => {
      // Lock wholesale customer & verify credit limit against wholesale_invoices ONLY
      const lockedCust = await q.one<any>(
        `SELECT w.id, w.name, w.credit_limit_minor,
                COALESCE((
                  SELECT SUM(wi.balance_minor)
                  FROM wholesale_invoices wi
                  WHERE wi.wholesale_customer_id = w.id
                    AND wi.tenant_id = w.tenant_id
                    AND wi.status = 'posted'
                    AND wi.kind = 'sale'
                ), 0)::bigint AS unpaid_minor
         FROM wholesale_customers w
         WHERE w.id = ? AND w.tenant_id = ? FOR UPDATE`,
        [wholesaleCustomerId, tenantId]
      );
      if (!lockedCust) throw notFound('Wholesale customer');

      if (balanceMinor > 0) {
        const credLimit = Number(lockedCust.creditLimitMinor ?? lockedCust.credit_limit_minor ?? 0);
        if (credLimit > 0) {
          const currentDues = Number(lockedCust.unpaidMinor ?? lockedCust.unpaid_minor ?? 0);
          if (currentDues + balanceMinor > credLimit) {
            const avail = Math.max(0, credLimit - currentDues);
            throw bad(
              `Wholesale credit limit of ₹${(credLimit / 100).toFixed(2)} exceeded for "${lockedCust.name}". Current dues: ₹${(currentDues / 100).toFixed(2)}, Available: ₹${(avail / 100).toFixed(2)}.`,
              'CREDIT_LIMIT_EXCEEDED'
            );
          }
        }
      }

      assignedNumber = await nextSeriesNumber(q, tenantId, invoiceBranchId, whPrefix, 'wholesale_invoices', 1000);

      const customPayload = {
        ...(b.custom && typeof b.custom === 'object' ? b.custom : {}),
        invoiceType: 'wholesale',
        paymentTerms,
        customerGstin,
        customerState,
        customerStateCode,
        billingAddress: customerAddress,
        shippingAddress: customerShippingAddress,
        contactPerson: customerContactPerson,
      };

      await q.exec(
        `INSERT INTO wholesale_invoices (
          id, tenant_id, branch_id, client_id, number, kind, status, bdate,
          wholesale_customer_id, customer_name, customer_phone, customer_gstin, place_state, intra,
          billing_address, shipping_address, contact_person,
          subtotal_minor, line_discount_minor, bill_discount_minor, discount_minor,
          taxable_minor, cgst_minor, sgst_minor, igst_minor, round_off_minor, total_minor,
          cogs_minor, profit_minor, paid_minor, balance_minor, payment_status, payment_terms,
          share_token, profile_snapshot, calc, custom, location, created_by
        ) VALUES (
          ?, ?, ?, ?, ?, 'sale', 'posted', ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?::jsonb, ?::jsonb, ?::jsonb, ?, ?
        )`,
        [
          invoiceId, tenantId, invoiceBranchId, newId('wcid'), assignedNumber, effectiveBdate,
          wholesaleCustomerId, customerName, customerPhone, customerGstin, placeState, isIntra,
          customerAddress, customerShippingAddress, customerContactPerson,
          calculated.subtotalMinor, lineDiscountsSum, billDiscountMinor, calculated.discountMinor,
          calculated.taxableMinor, calculated.cgstMinor, calculated.sgstMinor, calculated.igstMinor,
          calculated.roundOffMinor, calculated.totalMinor,
          totalCogsMinor, netProfitMinor, totalPaidMinor, balanceMinor, paymentStatus, paymentTerms,
          shareToken, j(profileSnapshot), j(calculated), j(customPayload), location, ctx.user!.id,
        ]
      );

      // Insert lines & deduct shared inventory via stock_moves
      for (let i = 0; i < formattedLines.length; i++) {
        const line = formattedLines[i];
        const calcL = calculated.lines[i];
        const lineId = newId('winl');
        const lineCogs = computeLineCogsMinor(line.qtyMilli, line.costMinor);
        const lineProfit = calcL.totalMinor - lineCogs;

        await q.exec(
          `INSERT INTO wholesale_invoice_lines (
            id, tenant_id, branch_id, wholesale_invoice_id, pos, item_id, name, hsn, unit,
            qty_milli, cost_minor, price_minor, discount_minor, tax_rate_bp, inclusive,
            taxable_minor, cgst_minor, sgst_minor, igst_minor, total_minor, profit_minor
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            lineId, tenantId, invoiceBranchId, invoiceId, i + 1, line.itemId, line.name, line.hsn, line.unit,
            line.qtyMilli, line.costMinor, line.priceMinor, calcL.discountMinor, line.taxRateBp, line.inclusive,
            calcL.taxableMinor, calcL.cgstMinor, calcL.sgstMinor, calcL.igstMinor, calcL.totalMinor, lineProfit,
          ]
        );

        if (line.itemId) {
          await q.exec(
            `INSERT INTO stock_moves (id, tenant_id, branch_id, item_id, location, qty_milli, kind, ref_type, ref_id, ref_line_id, unit_cost_minor, reason, user_id)
             VALUES (?, ?, ?, ?, ?, ?, 'sale', 'wholesale_invoice', ?, ?, ?, ?, ?)`,
            [
              newId('sm'), tenantId, invoiceBranchId, line.itemId, location,
              -line.qtyMilli, invoiceId, lineId, line.costMinor,
              `Wholesale Invoice ${assignedNumber}`, ctx.user!.id,
            ]
          );
        }
      }

      const billedItemIds = formattedLines.map((l) => l.itemId).filter(Boolean) as string[];
      if (billedItemIds.length > 0) {
        await syncItemStockStatus(q, tenantId, billedItemIds, invoiceBranchId);
      }

      // Insert initial wholesale payment rows
      for (const pay of validatedPayments) {
        const payNum = await nextSeriesNumber(q, tenantId, invoiceBranchId, 'WPAY', 'wholesale_payments', 1000);
        await q.exec(
          `INSERT INTO wholesale_payments (
            id, tenant_id, branch_id, wholesale_invoice_id, wholesale_customer_id,
            payment_number, kind, method, amount_minor, reference, note, is_initial,
            bdate, payment_date, status, created_by
          ) VALUES (?, ?, ?, ?, ?, ?, 'receipt', ?, ?, ?, ?, TRUE, ?, now(), 'posted', ?)`,
          [
            newId('wpay'), tenantId, invoiceBranchId, invoiceId, wholesaleCustomerId,
            payNum, pay.method, pay.amountMinor, pay.reference, `Initial payment for ${assignedNumber}`,
            effectiveBdate, ctx.user!.id,
          ]
        );
      }

      await audit(q, ctx, {
        action: 'wholesale_invoice.create',
        entity: 'wholesale_invoice',
        entityId: invoiceId,
        detail: {
          number: assignedNumber,
          wholesaleCustomerId,
          customerName,
          totalMinor: calculated.totalMinor,
          paidMinor: totalPaidMinor,
          balanceMinor,
          cogsMinor: totalCogsMinor,
          profitMinor: netProfitMinor,
        },
      });
    });

    ctx.masterDb.exec(
      `INSERT INTO master_bill_shares (share_token, tenant_id, invoice_id) VALUES (?, ?, ?) ON CONFLICT (share_token) DO NOTHING`,
      [shareToken, tenantId, invoiceId]
    ).catch(() => {});

    invalidateTodayDashboardCache(tenantId);

    return {
      id: invoiceId,
      invoiceId,
      number: assignedNumber,
      invoiceType: 'wholesale',
      totalMinor: calculated.totalMinor,
      paidMinor: totalPaidMinor,
      balanceMinor,
      paymentStatus,
      cogsMinor: totalCogsMinor,
      profitMinor: netProfitMinor,
      shareToken,
      customerName,
      customerPhone,
      customerGstin,
      invoice: {
        id: invoiceId,
        invoiceId,
        number: assignedNumber,
        invoiceType: 'wholesale',
        totalMinor: calculated.totalMinor,
        paidMinor: totalPaidMinor,
        balanceMinor,
        paymentStatus,
        shareToken,
        customerName,
        customerPhone,
        customerGstin,
      },
      location,
    };
  });

  // 4. RECORD ADDITIONAL PAYMENT / SETTLEMENT FOR WHOLESALE INVOICE
  r.post('/api/wholesale/invoices/:id/payments', requireFeature('wholesale'), requirePerm('collect'), async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const b = ctx.body ?? {};
    const amountMinor = V.int(b.amountMinor, 'Payment amount', { min: 1 });
    const rawM = String(b.method ?? b.mode ?? 'cash').toLowerCase().trim();
    const normalizedMethod = rawM === 'cheque/dd' || rawM === 'dd' ? 'cheque' : rawM;
    const method = V.oneOf(normalizedMethod, 'Payment method', ['cash', 'upi', 'cheque', 'bank', 'card'] as const, 'cash');
    const reference = V.optStr(b.reference ?? b.referenceNo, 'Payment reference / UTR / Cheque No.', 120) || null;
    const note = V.optStr(b.note, 'Note', 300) || null;
    const paymentBdate = (typeof b.bdate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(b.bdate.trim()))
      ? b.bdate.trim()
      : toKolkataYMD(new Date());

    let updatedInvoice: any = null;
    let savedPayment: any = null;

    await ctx.db.tx(async (q) => {
      const inv = await q.one<any>(
        'SELECT * FROM wholesale_invoices WHERE id = ? AND tenant_id = ? FOR UPDATE',
        [ctx.params.id, tenantId]
      );
      if (!inv) throw notFound('Wholesale invoice');
      if (inv.status !== 'posted' || inv.kind !== 'sale') {
        throw bad('Payments can only be recorded on active posted wholesale invoices.');
      }
      const curBalance = Number(inv.balanceMinor ?? inv.balance_minor ?? 0);
      if (curBalance <= 0) {
        throw bad('This wholesale invoice is already fully paid.');
      }
      if (amountMinor > curBalance) {
        throw bad(`Payment amount ₹${(amountMinor / 100).toFixed(2)} exceeds outstanding balance ₹${(curBalance / 100).toFixed(2)}.`);
      }

      const branchId = inv.branchId ?? inv.branch_id ?? (await ensureDefaultBranchId(q, tenantId));
      const payNum = await nextSeriesNumber(q, tenantId, branchId, 'WPAY', 'wholesale_payments', 1000);
      const payId = newId('wpay');
      const wcId = inv.wholesaleCustomerId ?? inv.wholesale_customer_id ?? null;

      await q.exec(
        `INSERT INTO wholesale_payments (
          id, tenant_id, branch_id, wholesale_invoice_id, wholesale_customer_id,
          payment_number, kind, method, amount_minor, reference, note, is_initial,
          bdate, payment_date, status, created_by
        ) VALUES (?, ?, ?, ?, ?, ?, 'receipt', ?, ?, ?, ?, FALSE, ?, now(), 'posted', ?)`,
        [payId, tenantId, branchId, inv.id, wcId, payNum, method, amountMinor, reference, note, paymentBdate, ctx.user!.id]
      );

      const newPaid = Number(inv.paidMinor ?? inv.paid_minor ?? 0) + amountMinor;
      const newBalance = Math.max(0, curBalance - amountMinor);
      const newStatus: 'paid' | 'partial' | 'unpaid' =
        newBalance === 0 ? 'paid' : (newPaid > 0 ? 'partial' : 'unpaid');

      await q.exec(
        `UPDATE wholesale_invoices
         SET paid_minor = ?, balance_minor = ?, payment_status = ?, updated_at = now()
         WHERE id = ? AND tenant_id = ?`,
        [newPaid, newBalance, newStatus, inv.id, tenantId]
      );

      await audit(q, ctx, {
        action: 'wholesale_invoice.payment',
        entity: 'wholesale_invoice',
        entityId: inv.id,
        detail: {
          invoiceNumber: inv.number,
          paymentNumber: payNum,
          method,
          amountMinor,
          reference,
          newBalanceMinor: newBalance,
          paymentStatus: newStatus,
        },
      });

      updatedInvoice = await q.one<any>('SELECT * FROM wholesale_invoices WHERE id = ?', [inv.id]);
      savedPayment = await q.one<any>('SELECT * FROM wholesale_payments WHERE id = ?', [payId]);
    });

    invalidateTodayDashboardCache(tenantId);

    return {
      invoice: mapWholesaleInvoiceRow(updatedInvoice),
      payment: savedPayment,
    };
  });

  // 5. CANCEL / VOID WHOLESALE INVOICE WITH MANDATORY REASON & RESTOCK
  r.post('/api/wholesale/invoices/:id/void', requireFeature('wholesale'), requirePerm('sell'), async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const b = ctx.body ?? {};
    const reason = V.str(b.reason, 'Cancellation/void reason', { min: 3, max: 500 });

    let updated: any = null;

    await ctx.db.tx(async (q) => {
      const inv = await q.one<any>(
        'SELECT * FROM wholesale_invoices WHERE id = ? AND tenant_id = ? FOR UPDATE',
        [ctx.params.id, tenantId]
      );
      if (!inv) throw notFound('Wholesale invoice');
      if (inv.status !== 'posted') {
        throw bad('This wholesale invoice has already been cancelled or voided.');
      }

      const activeReturns = await q.one<{ cnt: number }>(
        "SELECT COUNT(*)::int AS cnt FROM wholesale_invoices WHERE linked_invoice_id = ? AND status = 'posted'",
        [inv.id]
      );
      if (Number(activeReturns?.cnt || 0) > 0) {
        throw bad('Cannot void an invoice that has posted credit notes/returns linked to it.');
      }

      const lines = await q.query<any>(
        'SELECT * FROM wholesale_invoice_lines WHERE wholesale_invoice_id = ?',
        [inv.id]
      );

      await q.exec(
        `UPDATE wholesale_invoices
         SET status = 'voided',
             void_reason = ?,
             voided_by = ?,
             voided_at = now(),
             balance_minor = 0,
             updated_at = now()
         WHERE id = ? AND tenant_id = ?`,
        [reason, ctx.user!.id, inv.id, tenantId]
      );

      // Reverse any posted receipt payments tied to this voided invoice
      await q.exec(
        `UPDATE wholesale_payments
         SET status = 'reversed',
             reversed_by = ?,
             reversed_at = now(),
             reversal_reason = ?
         WHERE wholesale_invoice_id = ? AND tenant_id = ? AND status = 'posted'`,
        [ctx.user!.id, `Invoice Voided: ${reason}`, inv.id, tenantId]
      );

      // Restock shared inventory for every billed item
      const restockItemIds: string[] = [];
      const invBranchId = inv.branchId ?? inv.branch_id ?? null;
      const loc = inv.location || 'MAIN';

      for (const l of lines) {
        const itemId = l.itemId ?? l.item_id;
        const qtyMilli = Number(l.qtyMilli ?? l.qty_milli ?? 0);
        if (!itemId || qtyMilli <= 0) continue;
        const exists = await q.one<{ id: string }>('SELECT id FROM items WHERE id = ? AND tenant_id = ? LIMIT 1', [itemId, tenantId]);
        if (!exists) continue;
        restockItemIds.push(itemId);
        await q.exec(
          `INSERT INTO stock_moves (id, tenant_id, branch_id, item_id, location, qty_milli, kind, ref_type, ref_id, ref_line_id, unit_cost_minor, reason, user_id)
           VALUES (?, ?, ?, ?, ?, ?, 'return', 'wholesale_void', ?, ?, ?, ?, ?)`,
          [
            newId('sm'), tenantId, invBranchId, itemId, loc,
            qtyMilli, inv.id, l.id, Number(l.costMinor ?? l.cost_minor ?? 0),
            `Void Wholesale Invoice ${inv.number}: ${reason}`, ctx.user!.id,
          ]
        );
      }

      if (restockItemIds.length > 0 && invBranchId) {
        await syncItemStockStatus(q, tenantId, restockItemIds, invBranchId);
      }

      await audit(q, ctx, {
        action: 'wholesale_invoice.void',
        entity: 'wholesale_invoice',
        entityId: inv.id,
        reason,
        detail: {
          number: inv.number,
          totalMinor: Number(inv.totalMinor ?? inv.total_minor ?? 0),
          paidMinor: Number(inv.paidMinor ?? inv.paid_minor ?? 0),
          restockedLines: restockItemIds.length,
        },
      });

      updated = await q.one<any>('SELECT * FROM wholesale_invoices WHERE id = ?', [inv.id]);
    });

    invalidateTodayDashboardCache(tenantId);

    return { invoice: mapWholesaleInvoiceRow(updated) };
  });

  // 5b. DELETE WHOLESALE INVOICE (Restores stock & removes invoice, lines, and payments)
  r.delete('/api/wholesale/invoices/:id', requireFeature('wholesale'), requirePerm('sell'), async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    let deletedId = '';
    let deletedNumber = '';

    await ctx.db.tx(async (q) => {
      const inv = await q.one<any>(
        'SELECT * FROM wholesale_invoices WHERE id = ? AND tenant_id = ? FOR UPDATE',
        [ctx.params.id, tenantId]
      );
      if (!inv) throw notFound('Wholesale invoice');

      const linkedChildren = await q.one<{ cnt: number }>(
        'SELECT COUNT(*)::int AS cnt FROM wholesale_invoices WHERE linked_invoice_id = ? AND tenant_id = ?',
        [inv.id, tenantId]
      );
      if (Number(linkedChildren?.cnt || 0) > 0) {
        throw bad('Cannot delete this wholesale invoice because it has linked returns/credit notes. Delete those first.');
      }

      const lines = await q.query<any>(
        'SELECT item_id FROM wholesale_invoice_lines WHERE wholesale_invoice_id = ?',
        [inv.id]
      );
      const affectedItemIds = Array.from(
        new Set(lines.map((l: any) => l.itemId ?? l.item_id).filter(Boolean))
      ) as string[];
      const invBranchId = inv.branchId ?? inv.branch_id ?? null;

      await q.exec(
        `DELETE FROM stock_moves
         WHERE tenant_id = ? AND ref_id = ? AND ref_type IN ('wholesale_invoice', 'wholesale_void', 'wholesale_credit_note', 'wholesale', 'wholesale_return')`,
        [tenantId, inv.id]
      );

      await q.exec(
        'DELETE FROM wholesale_payments WHERE wholesale_invoice_id = ? AND tenant_id = ?',
        [inv.id, tenantId]
      );
      await q.exec(
        'DELETE FROM wholesale_invoice_lines WHERE wholesale_invoice_id = ? AND tenant_id = ?',
        [inv.id, tenantId]
      );
      await q.exec(
        'DELETE FROM wholesale_invoices WHERE id = ? AND tenant_id = ?',
        [inv.id, tenantId]
      );

      if (affectedItemIds.length > 0 && invBranchId) {
        await syncItemStockStatus(q, tenantId, affectedItemIds, invBranchId);
      }

      await audit(q, ctx, {
        action: 'wholesale_invoice.delete',
        entity: 'wholesale_invoice',
        entityId: inv.id,
        detail: {
          number: inv.number,
          customerName: inv.customerName ?? inv.customer_name ?? null,
          totalMinor: Number(inv.totalMinor ?? inv.total_minor ?? 0),
        },
      });

      deletedId = inv.id;
      deletedNumber = inv.number;
    });

    invalidateTodayDashboardCache(tenantId);

    return { ok: true, id: deletedId, number: deletedNumber };
  });

  // 6. WHOLESALE PRODUCT RETURN / CREDIT NOTE
  r.post('/api/wholesale/invoices/:id/returns', requireFeature('wholesale'), requirePerm('sell'), async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const b = ctx.body ?? {};
    const returnLinesInput = V.arr(b.lines, 'Return lines', { min: 1 });
    const reason = V.str(b.reason || 'Wholesale sales return', 'Return reason', { min: 2, max: 300 });
    const rawRefundMode = String(b.refundMode || 'cash').toLowerCase().trim();
    const refundMode = V.oneOf(rawRefundMode === 'cheque/dd' ? 'cheque' : rawRefundMode, 'Refund mode', ['cash', 'upi', 'cheque', 'bank', 'credit_adjustment'] as const, 'credit_adjustment');
    const refundReference = V.optStr(b.refundReference, 'Refund reference', 120) || null;
    const todayYMD = toKolkataYMD(new Date());

    let creditNoteId = newId('wcn');
    let creditNoteNumber = '';
    let creditTotalMinor = 0;

    await ctx.db.tx(async (q) => {
      const orig = await q.one<any>(
        'SELECT * FROM wholesale_invoices WHERE id = ? AND tenant_id = ? FOR UPDATE',
        [ctx.params.id, tenantId]
      );
      if (!orig) throw notFound('Wholesale invoice');
      if (orig.status !== 'posted' || orig.kind !== 'sale') {
        throw bad('Returns can only be processed against active posted wholesale invoices.');
      }

      const origLines = await q.query<any>(
        'SELECT * FROM wholesale_invoice_lines WHERE wholesale_invoice_id = ?',
        [orig.id]
      );
      const origMap = new Map<string, any>(origLines.map((l: any) => [l.id, l]));

      // Track already returned qty per orig_line_id
      const prevRetRows = await q.query<any>(
        `SELECT wil.orig_line_id, SUM(wil.qty_milli)::bigint AS ret_qty
         FROM wholesale_invoice_lines wil
         JOIN wholesale_invoices cn ON cn.id = wil.wholesale_invoice_id
         WHERE cn.linked_invoice_id = ? AND cn.status = 'posted'
         GROUP BY wil.orig_line_id`,
        [orig.id]
      );
      const alreadyRet = new Map<string, number>();
      for (const rRow of prevRetRows) {
        const lid = rRow.origLineId ?? rRow.orig_line_id;
        if (lid) alreadyRet.set(lid, Number(rRow.retQty ?? rRow.ret_qty ?? 0));
      }

      const calcInputs: Array<{ qtyMilli: number; priceMinor: number; discountMinor: number; taxRateBp: number; inclusive: boolean }> = [];
      const preparedLines: Array<{ origLine: any; qtyMilli: number; restock: boolean; condition: 'resellable' | 'damaged' | 'defective'; costMinor: number; discountMinor: number }> = [];

      for (const rl of returnLinesInput) {
        const origLine = origMap.get(String(rl.origLineId || rl.lineId));
        if (!origLine) throw bad('Invalid original wholesale invoice line ID.');
        const qtyMilli = V.int(rl.qtyMilli, 'Return quantity', { min: 1 });
        const billedQty = Number(origLine.qtyMilli ?? origLine.qty_milli ?? 0);
        const prevQty = alreadyRet.get(origLine.id) || 0;
        if (prevQty + qtyMilli > billedQty) {
          throw bad(`Return quantity exceeds remaining returnable qty for "${origLine.name}".`);
        }

        const rawCond = String(rl.condition || '').toLowerCase().trim();
        const condition: 'resellable' | 'damaged' | 'defective' =
          rawCond === 'damaged' || rawCond === 'defective'
            ? rawCond
            : (rl.restock === false ? 'damaged' : 'resellable');
        const restock = condition === 'resellable' && rl.restock !== false;

        const origDisc = Number(origLine.discountMinor ?? origLine.discount_minor ?? 0);
        const propDisc = billedQty > 0 ? Math.round((origDisc * qtyMilli) / billedQty) : 0;
        const costMinor = Number(origLine.costMinor ?? origLine.cost_minor ?? 0);
        const priceMinor = Number(origLine.priceMinor ?? origLine.price_minor ?? 0);
        const taxRateBp = Number(origLine.taxRateBp ?? origLine.tax_rate_bp ?? 0);
        const inclusive = Boolean(origLine.inclusive);

        calcInputs.push({ qtyMilli, priceMinor, discountMinor: propDisc, taxRateBp, inclusive });
        preparedLines.push({ origLine, qtyMilli, restock, condition, costMinor, discountMinor: propDisc });
      }

      const calculated = calcBill(calcInputs, { intraState: Boolean(orig.intra !== false), billDiscountMinor: 0, roundTotal: 'rupee' });
      const totalCogsReversed = preparedLines.reduce((s, pl) => s + computeLineCogsMinor(pl.qtyMilli, pl.costMinor), 0);
      creditTotalMinor = calculated.totalMinor;
      const profitAdjustedMinor = creditTotalMinor - totalCogsReversed;

      const branchId = orig.branchId ?? orig.branch_id ?? (await ensureDefaultBranchId(q, tenantId));
      creditNoteNumber = await nextSeriesNumber(q, tenantId, branchId, 'WCN', 'wholesale_invoices', 1000);

      // Adjust balance first, refund remaining if customer already paid more than adjusted total
      const origBalance = Number(orig.balanceMinor ?? orig.balance_minor ?? 0);
      const balanceReduction = Math.min(origBalance, creditTotalMinor);
      const refundDueMinor = Math.max(0, creditTotalMinor - balanceReduction);
      const actualCashRefundMinor = refundMode === 'credit_adjustment' ? 0 : refundDueMinor;

      await q.exec(
        `INSERT INTO wholesale_invoices (
          id, tenant_id, branch_id, client_id, number, kind, status, bdate,
          wholesale_customer_id, customer_name, customer_phone, customer_gstin, place_state, intra,
          subtotal_minor, line_discount_minor, discount_minor, taxable_minor, cgst_minor, sgst_minor, igst_minor,
          round_off_minor, total_minor, cogs_minor, profit_minor, paid_minor, balance_minor, payment_status,
          linked_invoice_id, refund_amount_minor, refund_mode, refund_reference,
          share_token, note, location, created_by
        ) VALUES (
          ?, ?, ?, ?, ?, 'credit_note', 'posted', ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, 0, 0, 'paid',
          ?, ?, ?, ?,
          ?, ?, ?, ?
        )`,
        [
          creditNoteId, tenantId, branchId, newId('wcnc'), creditNoteNumber, todayYMD,
          orig.wholesaleCustomerId ?? orig.wholesale_customer_id ?? null,
          orig.customerName ?? orig.customer_name,
          orig.customerPhone ?? orig.customer_phone,
          orig.customerGstin ?? orig.customer_gstin,
          orig.placeState ?? orig.place_state,
          Boolean(orig.intra !== false),
          calculated.subtotalMinor, preparedLines.reduce((s, p) => s + p.discountMinor, 0), calculated.discountMinor,
          calculated.taxableMinor, calculated.cgstMinor, calculated.sgstMinor, calculated.igstMinor,
          calculated.roundOffMinor, creditTotalMinor, totalCogsReversed, profitAdjustedMinor,
          orig.id, actualCashRefundMinor, refundMode, refundReference,
          newId('tok'), reason, orig.location || 'MAIN', ctx.user!.id,
        ]
      );

      const restockIds: string[] = [];
      for (let i = 0; i < preparedLines.length; i++) {
        const pl = preparedLines[i];
        const calcL = calculated.lines[i];
        const lineCogs = computeLineCogsMinor(pl.qtyMilli, pl.costMinor);
        const cnLineId = newId('wcnl');
        const itemId = pl.origLine.itemId ?? pl.origLine.item_id ?? null;

        await q.exec(
          `INSERT INTO wholesale_invoice_lines (
            id, tenant_id, branch_id, wholesale_invoice_id, pos, item_id, name, hsn, unit,
            qty_milli, cost_minor, price_minor, discount_minor, tax_rate_bp, inclusive,
            taxable_minor, cgst_minor, sgst_minor, igst_minor, total_minor, profit_minor,
            orig_line_id, reason, restock, item_condition
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            cnLineId, tenantId, branchId, creditNoteId, i + 1, itemId,
            pl.origLine.name, pl.origLine.hsn ?? null, pl.origLine.unit ?? 'pcs',
            pl.qtyMilli, pl.costMinor, Number(pl.origLine.priceMinor ?? pl.origLine.price_minor ?? 0),
            calcL.discountMinor, Number(pl.origLine.taxRateBp ?? pl.origLine.tax_rate_bp ?? 0),
            Boolean(pl.origLine.inclusive), calcL.taxableMinor, calcL.cgstMinor, calcL.sgstMinor,
            calcL.igstMinor, calcL.totalMinor, calcL.totalMinor - lineCogs,
            pl.origLine.id, reason, pl.restock, pl.condition,
          ]
        );

        if (itemId) {
          const itemDetails = await q.one<any>(
            `SELECT id, name, sku, barcode, category, unit, price_minor, cost_minor, preferred_supplier_id, custom
             FROM items WHERE id = ? AND tenant_id = ? LIMIT 1`,
            [itemId, tenantId]
          );
          if (itemDetails) {
            if (pl.restock && pl.condition === 'resellable') {
              restockIds.push(itemId);
              await q.exec(
                `INSERT INTO stock_moves (id, tenant_id, branch_id, item_id, location, qty_milli, kind, ref_type, ref_id, ref_line_id, unit_cost_minor, reason, user_id)
                 VALUES (?, ?, ?, ?, ?, ?, 'return', 'wholesale_credit_note', ?, ?, ?, ?, ?)`,
                [newId('sm'), tenantId, branchId, itemId, orig.location || 'MAIN', pl.qtyMilli, creditNoteId, cnLineId, pl.costMinor, `Wholesale Return ${creditNoteNumber}: ${reason}`, ctx.user!.id]
              );
            } else {
              const dmgSeriesRow = await q.one<any>(
                `INSERT INTO number_series (tenant_id, branch_id, series, next_no)
                 VALUES (?, ?, 'DMG', 2)
                 ON CONFLICT (tenant_id, branch_id, series) DO UPDATE SET next_no = number_series.next_no + 1
                 RETURNING (next_no - 1) AS assigned_no`,
                [tenantId, branchId]
              );
              const dmgSeqNo = Number(dmgSeriesRow?.assignedNo ?? dmgSeriesRow?.assigned_no ?? 1);
              const damageNumber = `DMG-${1000 + dmgSeqNo}`;
              const damageId = newId('dmg');
              let customObj: Record<string, any> = {};
              try {
                customObj = typeof itemDetails.custom === 'string'
                  ? JSON.parse(itemDetails.custom || '{}')
                  : (itemDetails.custom || {});
              } catch {
                customObj = {};
              }
              const classification = pl.condition === 'defective' ? 'DEFECTIVE' : 'DAMAGED';

              await q.exec(
                `INSERT INTO damaged_stock (
                  id, tenant_id, branch_id, damage_number, item_id, item_name,
                  category, sku, barcode, qty_milli, unit, cost_price_minor, selling_price_minor,
                  size, colour, design, fabric_type, supplier_id,
                  damage_date, damage_reason, custom_reason, notes,
                  status, classification, reported_by, created_at, updated_at
                ) VALUES (
                  ?, ?, ?, ?, ?, ?,
                  ?, ?, ?, ?, ?, ?, ?,
                  ?, ?, ?, ?, ?,
                  CURRENT_DATE, ?, ?, ?,
                  ?, ?, ?, now(), now()
                )`,
                [
                  damageId,
                  tenantId,
                  branchId,
                  damageNumber,
                  itemId,
                  itemDetails.name || pl.origLine.name || 'Textile Product',
                  itemDetails.category || null,
                  itemDetails.sku || null,
                  itemDetails.barcode || null,
                  pl.qtyMilli,
                  itemDetails.unit || pl.origLine.unit || 'pcs',
                  pl.costMinor || Number(itemDetails.costMinor ?? itemDetails.cost_minor ?? 0),
                  Number(pl.origLine.priceMinor ?? pl.origLine.price_minor ?? itemDetails.priceMinor ?? itemDetails.price_minor ?? 0),
                  customObj.size || null,
                  customObj.colour || null,
                  customObj.design || null,
                  customObj.fabricType || null,
                  itemDetails.preferredSupplierId ?? itemDetails.preferred_supplier_id ?? null,
                  reason || 'Wholesale Customer Return (Damaged)',
                  null,
                  `Wholesale Return from Credit Note ${creditNoteNumber} (Orig Invoice: ${orig.number})`,
                  classification,
                  classification,
                  ctx.user!.id,
                ]
              );
            }
          }
        }
      }

      if (restockIds.length > 0 && branchId) {
        await syncItemStockStatus(q, tenantId, restockIds, branchId);
      }

      if (balanceReduction > 0) {
        const nextBal = Math.max(0, origBalance - balanceReduction);
        const origPaid = Number(orig.paidMinor ?? orig.paid_minor ?? 0);
        const nextPayStatus = nextBal === 0 ? 'paid' : (origPaid > 0 ? 'partial' : 'unpaid');
        await q.exec(
          'UPDATE wholesale_invoices SET balance_minor = ?, payment_status = ?, updated_at = now() WHERE id = ?',
          [nextBal, nextPayStatus, orig.id]
        );
      }

      if (actualCashRefundMinor > 0) {
        const payNum = await nextSeriesNumber(q, tenantId, branchId, 'WREF', 'wholesale_payments', 1000);
        await q.exec(
          `INSERT INTO wholesale_payments (
            id, tenant_id, branch_id, wholesale_invoice_id, wholesale_customer_id,
            payment_number, kind, method, amount_minor, reference, note, is_initial,
            bdate, payment_date, status, created_by
          ) VALUES (?, ?, ?, ?, ?, ?, 'refund', ?, ?, ?, ?, FALSE, ?, now(), 'posted', ?)`,
          [
            newId('wpay'), tenantId, branchId, orig.id,
            orig.wholesaleCustomerId ?? orig.wholesale_customer_id ?? null,
            payNum, refundMode, actualCashRefundMinor, refundReference,
            `Refund for ${creditNoteNumber}`, todayYMD, ctx.user!.id,
          ]
        );
      }

      await audit(q, ctx, {
        action: 'wholesale_invoice.return',
        entity: 'wholesale_invoice',
        entityId: orig.id,
        reason,
        detail: {
          creditNoteId,
          creditNoteNumber,
          creditTotalMinor,
          profitAdjustedMinor,
          refundAmountMinor: actualCashRefundMinor,
        },
      });
    });

    invalidateTodayDashboardCache(tenantId);
    return { creditNoteId, number: creditNoteNumber, totalMinor: creditTotalMinor };
  });

  // 7. PRINT / PDF / WHATSAPP TRACK / PUBLIC SHARE FOR WHOLESALE INVOICES
  r.get('/api/wholesale/invoices/:id/print', async (ctx) => {
    let targetDb = ctx.db;
    if (!ctx.user && targetDb === ctx.masterDb) {
      const shareEntry = await ctx.masterDb.one<{ tenantId: string }>(
        'SELECT tenant_id FROM master_bill_shares WHERE invoice_id = ? LIMIT 1',
        [ctx.params.id]
      ).catch(() => null);
      if (shareEntry?.tenantId) {
        targetDb = await getTenantDb(shareEntry.tenantId, ctx.masterDb).catch(() => ctx.masterDb);
      }
    }

    const { printable, shop, inv } = await loadPrintableWholesaleInvoice(targetDb, ctx.params.id);

    if (ctx.query.format === 'pdf' || ctx.query.download === 'true') {
      const pdfBuffer = await generateInvoicePdf(printable);
      const safeNum = (printable.number || 'WH').replace(/[^a-zA-Z0-9_-]/g, '_');
      return new FileResponse(pdfBuffer, 'application/pdf', `Wholesale_Invoice_${safeNum}.pdf`);
    }

    const autoPrint = ctx.query.autoprint === 'true';
    let qrSvgMarkup = '';
    const upiId = shop.upiId ?? shop.upi_id;
    if (upiId) {
      const amt = printable.totals.balanceMinor > 0 ? printable.totals.balanceMinor : printable.totals.totalMinor;
      qrSvgMarkup = qrSvg(upiUri({ vpa: upiId, name: shop.name, amountMinor: amt, note: `Invoice ${inv.number}` }), { size: 120 });
    }
    const html = renderBillDoc(printable, { ...DEFAULT_CONFIG.template, paper: 'wholesale_a4' }, { qrSvg: qrSvgMarkup, qrCaption: 'Scan UPI to pay', autoPrint });
    return new HtmlResponse(html);
  });

  r.get('/api/wholesale/invoices/:id/download-pdf', requireFeature('wholesale'), requireUser, async (ctx) => {
    const { printable } = await loadPrintableWholesaleInvoice(ctx.db, ctx.params.id);
    const pdfBuffer = await generateInvoicePdf(printable);
    const safeNum = (printable.number || 'WH').replace(/[^a-zA-Z0-9_-]/g, '_');
    return new FileResponse(pdfBuffer, 'application/pdf', `Wholesale_Invoice_${safeNum}.pdf`);
  });

  r.post('/api/wholesale/invoices/:id/whatsapp-track', requireFeature('wholesale'), requireUser, async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const inv = await ctx.db.one<any>('SELECT * FROM wholesale_invoices WHERE id = ? AND tenant_id = ?', [ctx.params.id, tenantId]);
    if (!inv) throw notFound('Wholesale invoice');

    const b = ctx.body ?? {};
    const phone = V.str(b.phone ?? inv.customerPhone ?? inv.customer_phone ?? '', 'Phone number', { min: 10, max: 20 });
    const normalized = normalizePhone(phone);
    if (!normalized) throw bad('Valid 10-digit WhatsApp mobile number required', 'VALIDATION');

    const lang = (b.language === 'ta' ? 'ta' : 'en') as 'en' | 'ta';
    const newCount = Number(inv.whatsappSendCount ?? inv.whatsapp_send_count ?? 0) + 1;
    const now = new Date().toISOString();

    await ctx.db.exec(
      `UPDATE wholesale_invoices
       SET whatsapp_send_count = ?, whatsapp_last_sent_at = ?, whatsapp_last_sent_to = ?, whatsapp_last_language = ?, whatsapp_last_sent_by = ?
       WHERE id = ? AND tenant_id = ?`,
      [newCount, now, normalized, lang, ctx.user!.id, inv.id, tenantId]
    );

    if (b.saveToCustomer && (inv.wholesaleCustomerId ?? inv.wholesale_customer_id)) {
      await ctx.db.exec(
        'UPDATE wholesale_customers SET phone = COALESCE(NULLIF(phone, \'\'), ?) WHERE id = ? AND tenant_id = ?',
        [normalized, inv.wholesaleCustomerId ?? inv.wholesale_customer_id, tenantId]
      ).catch(() => {});
    }

    await audit(ctx.db, ctx, {
      action: 'wholesale_invoice.whatsapp_sent',
      entity: 'wholesale_invoice',
      entityId: inv.id,
      detail: { number: inv.number, phone: normalized, language: lang, sendCount: newCount },
    });

    return { success: true, sendCount: newCount, lastSentAt: now, lastSentTo: normalized, lastLanguage: lang };
  });

  // 8. WHOLESALE SALES ANALYSIS (Complete historical & period-filtered B2B analytics)
  r.get('/api/wholesale/sales-analysis', requireFeature('wholesale'), requireUser, async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const scope = await resolveBranchScope(ctx);
    const todayYMD = toKolkataYMD(new Date());

    const isAllTime = ctx.query.allTime === '1' || ctx.query.allTime === 'true' || ctx.query.preset === 'all_time' || (!ctx.query.from && !ctx.query.to);
    let fromYMD = (ctx.query.from as string || '').trim();
    let toYMD = (ctx.query.to as string || '').trim();
    if (!isAllTime) {
      if (!toYMD) toYMD = todayYMD;
      if (!fromYMD) fromYMD = addDaysYMD(todayYMD, -29);
      if (fromYMD > toYMD) [fromYMD, toYMD] = [toYMD, fromYMD];
    }

    const branchSql = (!scope.isSuperAdminAll && scope.branchId) ? ' AND wi.branch_id = ?' : '';
    const branchParams = (!scope.isSuperAdminAll && scope.branchId) ? [scope.branchId] : [];
    const dateSql = !isAllTime ? ' AND wi.bdate >= ? AND wi.bdate <= ?' : '';
    const dateParams = !isAllTime ? [fromYMD, toYMD] : [];

    const payBranchSql = (!scope.isSuperAdminAll && scope.branchId) ? ' AND wp.branch_id = ?' : '';
    const payDateSql = !isAllTime ? ' AND wp.bdate >= ? AND wp.bdate <= ?' : '';

    // Parallel analytics queries strictly over wholesale tables
    const [
      salesAgg,
      returnsAgg,
      voidedAgg,
      itemsAgg,
      customersAgg,
      collectionsAgg,
      trendRows,
      productRows,
      customerRows,
      paymentMethodRows,
      subsequentSettlementsRows,
      returnDetailsRows,
      voidedInvoicesRows,
      prevSalesAgg,
    ] = await Promise.all([
      // 1. Valid sales summary
      ctx.db.one<any>(
        `SELECT
          COUNT(DISTINCT wi.id)::int AS invoices_count,
          COUNT(DISTINCT wi.wholesale_customer_id)::int AS active_customers_count,
          COALESCE(SUM(wi.subtotal_minor), 0)::bigint AS gross_subtotal_minor,
          COALESCE(SUM(wi.discount_minor), 0)::bigint AS discounts_minor,
          COALESCE(SUM(wi.taxable_minor), 0)::bigint AS taxable_minor,
          COALESCE(SUM(wi.cgst_minor), 0)::bigint AS cgst_minor,
          COALESCE(SUM(wi.sgst_minor), 0)::bigint AS sgst_minor,
          COALESCE(SUM(wi.igst_minor), 0)::bigint AS igst_minor,
          COALESCE(SUM(wi.total_minor), 0)::bigint AS gross_sales_minor,
          COALESCE(SUM(wi.cogs_minor), 0)::bigint AS gross_cogs_minor,
          COALESCE(SUM(wi.paid_minor), 0)::bigint AS invoice_paid_minor,
          COALESCE(SUM(wi.balance_minor), 0)::bigint AS outstanding_minor
         FROM wholesale_invoices wi
         WHERE wi.tenant_id = ? AND wi.status = 'posted' AND wi.kind = 'sale'
           ${dateSql} ${branchSql}`,
        [tenantId, ...dateParams, ...branchParams]
      ),

      // 2. Posted returns / credit notes summary
      ctx.db.one<any>(
        `SELECT
          COUNT(DISTINCT wi.id)::int AS returns_count,
          COALESCE(SUM(wi.total_minor), 0)::bigint AS returns_minor,
          COALESCE(SUM(wi.cogs_minor), 0)::bigint AS returns_cogs_minor,
          COALESCE(SUM(wi.refund_amount_minor), 0)::bigint AS refund_amount_minor
         FROM wholesale_invoices wi
         WHERE wi.tenant_id = ? AND wi.status = 'posted' AND wi.kind = 'credit_note'
           ${dateSql} ${branchSql}`,
        [tenantId, ...dateParams, ...branchParams]
      ),

      // 3. Voided / cancelled invoices summary
      ctx.db.one<any>(
        `SELECT
          COUNT(DISTINCT wi.id)::int AS voided_count,
          COALESCE(SUM(wi.total_minor), 0)::bigint AS voided_total_minor,
          COALESCE(SUM(wi.profit_minor), 0)::bigint AS voided_profit_minor
         FROM wholesale_invoices wi
         WHERE wi.tenant_id = ? AND wi.status IN ('cancelled', 'voided') AND wi.kind = 'sale'
           ${dateSql} ${branchSql}`,
        [tenantId, ...dateParams, ...branchParams]
      ),

      // 4. Units sold (net of returns)
      ctx.db.one<any>(
        `SELECT
          COALESCE(SUM(
            CASE WHEN wi.kind = 'sale' THEN wil.qty_milli ELSE -wil.qty_milli END
          ), 0)::bigint AS net_qty_milli,
          COALESCE(SUM(CASE WHEN wi.kind = 'credit_note' THEN wil.qty_milli ELSE 0 END), 0)::bigint AS returned_qty_milli,
          COUNT(DISTINCT CASE WHEN wi.kind = 'sale' THEN wil.item_id END)::int AS distinct_products
         FROM wholesale_invoice_lines wil
         JOIN wholesale_invoices wi ON wi.id = wil.wholesale_invoice_id
         WHERE wi.tenant_id = ? AND wi.status = 'posted'
           ${dateSql} ${branchSql}`,
        [tenantId, ...dateParams, ...branchParams]
      ),

      // 5. Registered active wholesale customers count
      ctx.db.one<any>(
        'SELECT COUNT(*)::int AS total_registered FROM wholesale_customers WHERE tenant_id = ? AND active = TRUE',
        [tenantId]
      ),

      // 6. Collections & Refunds summary from wholesale_payments
      ctx.db.one<any>(
        `SELECT
          COALESCE(SUM(CASE WHEN wp.kind = 'receipt' THEN wp.amount_minor ELSE 0 END), 0)::bigint AS collected_minor,
          COALESCE(SUM(CASE WHEN wp.kind = 'refund' THEN wp.amount_minor ELSE 0 END), 0)::bigint AS refunded_minor,
          COALESCE(SUM(CASE WHEN wp.kind = 'receipt' AND wp.is_initial = TRUE THEN wp.amount_minor ELSE 0 END), 0)::bigint AS initial_collected_minor,
          COALESCE(SUM(CASE WHEN wp.kind = 'receipt' AND wp.is_initial = FALSE THEN wp.amount_minor ELSE 0 END), 0)::bigint AS subsequent_collected_minor
         FROM wholesale_payments wp
         WHERE wp.tenant_id = ? AND wp.status = 'posted'
           ${payDateSql} ${payBranchSql}`,
        [tenantId, ...dateParams, ...branchParams]
      ),

      // 7. Sales Overview by date
      ctx.db.query<any>(
        `SELECT
          wi.bdate AS dt,
          COUNT(DISTINCT CASE WHEN wi.kind = 'sale' THEN wi.id END)::int AS invoices_count,
          COALESCE(SUM(CASE WHEN wi.kind = 'sale' THEN wi.total_minor ELSE -wi.total_minor END), 0)::bigint AS sales_minor,
          COALESCE(SUM(CASE WHEN wi.kind = 'sale' THEN wi.cogs_minor ELSE -wi.cogs_minor END), 0)::bigint AS cogs_minor,
          COALESCE(SUM(CASE WHEN wi.kind = 'sale' THEN wi.profit_minor ELSE -wi.profit_minor END), 0)::bigint AS profit_minor
         FROM wholesale_invoices wi
         WHERE wi.tenant_id = ? AND wi.status = 'posted'
           ${dateSql} ${branchSql}
         GROUP BY wi.bdate
         ORDER BY wi.bdate ASC`,
        [tenantId, ...dateParams, ...branchParams]
      ),

      // 8. Product performance (best & lowest selling using stored cost snapshot)
      ctx.db.query<any>(
        `SELECT
          COALESCE(wil.item_id, 'item_' || md5(wil.name)) AS item_key,
          wil.item_id,
          MAX(wil.name) AS name,
          MAX(wil.hsn) AS hsn,
          MAX(wil.unit) AS unit,
          COALESCE(SUM(CASE WHEN wi.kind = 'sale' THEN wil.qty_milli ELSE -wil.qty_milli END), 0)::bigint AS net_qty_milli,
          COALESCE(SUM(CASE WHEN wi.kind = 'sale' THEN wil.total_minor ELSE -wil.total_minor END), 0)::bigint AS net_sales_minor,
          COALESCE(SUM(
            CASE
              WHEN wi.kind = 'sale' THEN ROUND((wil.qty_milli::numeric * wil.cost_minor::numeric) / 1000.0)::bigint
              ELSE -ROUND((wil.qty_milli::numeric * wil.cost_minor::numeric) / 1000.0)::bigint
            END
          ), 0)::bigint AS net_cogs_minor,
          COALESCE(SUM(CASE WHEN wi.kind = 'sale' THEN wil.profit_minor ELSE -wil.profit_minor END), 0)::bigint AS net_profit_minor,
          COUNT(DISTINCT CASE WHEN wi.kind = 'sale' THEN wi.id END)::int AS orders_count
         FROM wholesale_invoice_lines wil
         JOIN wholesale_invoices wi ON wi.id = wil.wholesale_invoice_id
         WHERE wi.tenant_id = ? AND wi.status = 'posted'
           ${dateSql} ${branchSql}
         GROUP BY item_key, wil.item_id
         HAVING SUM(CASE WHEN wi.kind = 'sale' THEN wil.qty_milli ELSE -wil.qty_milli END) > 0
         ORDER BY net_sales_minor DESC`,
        [tenantId, ...dateParams, ...branchParams]
      ),

      // 9. Customer performance
      ctx.db.query<any>(
        `SELECT
          COALESCE(wi.wholesale_customer_id, 'cust_' || md5(COALESCE(wi.customer_name, ''))) AS cust_key,
          wi.wholesale_customer_id AS customer_id,
          COALESCE(MAX(wc.name), MAX(wi.customer_name), 'Wholesale Buyer') AS customer_name,
          MAX(COALESCE(wc.gstin, wi.customer_gstin)) AS gstin,
          MAX(COALESCE(wc.phone, wi.customer_phone)) AS phone,
          COUNT(DISTINCT CASE WHEN wi.kind = 'sale' THEN wi.id END)::int AS invoices_count,
          COALESCE(SUM(CASE WHEN wi.kind = 'sale' THEN wi.total_minor ELSE -wi.total_minor END), 0)::bigint AS total_purchases_minor,
          COALESCE(SUM(CASE WHEN wi.kind = 'sale' THEN wi.profit_minor ELSE -wi.profit_minor END), 0)::bigint AS profit_minor,
          COALESCE(SUM(CASE WHEN wi.kind = 'sale' THEN wi.paid_minor ELSE 0 END), 0)::bigint AS paid_minor,
          COALESCE(SUM(CASE WHEN wi.kind = 'sale' THEN wi.balance_minor ELSE 0 END), 0)::bigint AS outstanding_minor,
          MAX(CASE WHEN wi.kind = 'sale' THEN wi.bdate END) AS last_purchase_date
         FROM wholesale_invoices wi
         LEFT JOIN wholesale_customers wc ON wc.id = wi.wholesale_customer_id AND wc.tenant_id = wi.tenant_id
         WHERE wi.tenant_id = ? AND wi.status = 'posted'
           ${dateSql} ${branchSql}
         GROUP BY cust_key, wi.wholesale_customer_id
         ORDER BY total_purchases_minor DESC`,
        [tenantId, ...dateParams, ...branchParams]
      ),

      // 10. Payment methods breakdown
      ctx.db.query<any>(
        `SELECT
          LOWER(wp.method) AS method,
          COALESCE(SUM(wp.amount_minor), 0)::bigint AS total_minor,
          COUNT(*)::int AS tx_count
         FROM wholesale_payments wp
         WHERE wp.tenant_id = ? AND wp.status = 'posted' AND wp.kind = 'receipt'
           ${payDateSql} ${payBranchSql}
         GROUP BY LOWER(wp.method)`,
        [tenantId, ...dateParams, ...branchParams]
      ),

      // 11. Subsequent settlements list
      ctx.db.query<any>(
        `SELECT
          wp.id, wp.payment_number, wp.method, wp.amount_minor, wp.reference, wp.bdate, wp.payment_date,
          wi.number AS invoice_number, wi.customer_name,
          u.name AS recorded_by_name
         FROM wholesale_payments wp
         LEFT JOIN wholesale_invoices wi ON wi.id = wp.wholesale_invoice_id
         LEFT JOIN users u ON u.id = wp.created_by
         WHERE wp.tenant_id = ? AND wp.status = 'posted' AND wp.kind = 'receipt' AND wp.is_initial = FALSE
           ${payDateSql} ${payBranchSql}
         ORDER BY wp.payment_date DESC
         LIMIT 50`,
        [tenantId, ...dateParams, ...branchParams]
      ),

      // 12. Returns / Credit notes details
      ctx.db.query<any>(
        `SELECT
          wi.id, wi.number, wi.bdate, wi.customer_name, wi.total_minor, wi.cogs_minor, wi.profit_minor,
          wi.refund_amount_minor, wi.refund_mode, wi.note,
          orig.number AS orig_invoice_number,
          COALESCE((SELECT SUM(wil.qty_milli) FROM wholesale_invoice_lines wil WHERE wil.wholesale_invoice_id = wi.id), 0)::bigint AS returned_qty_milli
         FROM wholesale_invoices wi
         LEFT JOIN wholesale_invoices orig ON orig.id = wi.linked_invoice_id
         WHERE wi.tenant_id = ? AND wi.status = 'posted' AND wi.kind = 'credit_note'
           ${dateSql} ${branchSql}
         ORDER BY wi.created_at DESC
         LIMIT 50`,
        [tenantId, ...dateParams, ...branchParams]
      ),

      // 13. Cancelled / Voided invoices list
      ctx.db.query<any>(
        `SELECT
          wi.id, wi.number, wi.bdate, wi.customer_name, wi.total_minor, wi.profit_minor,
          wi.void_reason, wi.voided_at, vu.name AS voided_by_name
         FROM wholesale_invoices wi
         LEFT JOIN users vu ON vu.id = wi.voided_by
         WHERE wi.tenant_id = ? AND wi.status IN ('cancelled', 'voided') AND wi.kind = 'sale'
           ${dateSql} ${branchSql}
         ORDER BY wi.voided_at DESC NULLS LAST, wi.created_at DESC
         LIMIT 50`,
        [tenantId, ...dateParams, ...branchParams]
      ),

      // 14. Previous period comparison (when date-filtered)
      !isAllTime
        ? (() => {
            const len = dayDiffInclusive(fromYMD, toYMD);
            const prevTo = addDaysYMD(fromYMD, -1);
            const prevFrom = addDaysYMD(prevTo, -(len - 1));
            return ctx.db.one<any>(
              `SELECT
                COALESCE(SUM(CASE WHEN wi.kind = 'sale' THEN wi.total_minor ELSE -wi.total_minor END), 0)::bigint AS net_sales_minor,
                COALESCE(SUM(CASE WHEN wi.kind = 'sale' THEN wi.profit_minor ELSE -wi.profit_minor END), 0)::bigint AS net_profit_minor,
                COUNT(DISTINCT CASE WHEN wi.kind = 'sale' THEN wi.id END)::int AS invoices_count
               FROM wholesale_invoices wi
               WHERE wi.tenant_id = ? AND wi.status = 'posted'
                 AND wi.bdate >= ? AND wi.bdate <= ? ${branchSql}`,
              [tenantId, prevFrom, prevTo, ...branchParams]
            );
          })()
        : Promise.resolve(null),
    ]);

    const grossSalesMinor = Number(salesAgg?.grossSalesMinor ?? salesAgg?.gross_sales_minor ?? 0);
    const grossSubtotalMinor = Number(salesAgg?.grossSubtotalMinor ?? salesAgg?.gross_subtotal_minor ?? 0);
    const discountsMinor = Number(salesAgg?.discountsMinor ?? salesAgg?.discounts_minor ?? 0);
    const taxableMinor = Number(salesAgg?.taxableMinor ?? salesAgg?.taxable_minor ?? 0);
    const cgstMinor = Number(salesAgg?.cgstMinor ?? salesAgg?.cgst_minor ?? 0);
    const sgstMinor = Number(salesAgg?.sgstMinor ?? salesAgg?.sgst_minor ?? 0);
    const igstMinor = Number(salesAgg?.igstMinor ?? salesAgg?.igst_minor ?? 0);
    const grossCogsMinor = Number(salesAgg?.grossCogsMinor ?? salesAgg?.gross_cogs_minor ?? 0);
    const invoicesCount = Number(salesAgg?.invoicesCount ?? salesAgg?.invoices_count ?? 0);
    const outstandingMinor = Number(salesAgg?.outstandingMinor ?? salesAgg?.outstanding_minor ?? 0);

    const returnsMinor = Number(returnsAgg?.returnsMinor ?? returnsAgg?.returns_minor ?? 0);
    const returnsCogsMinor = Number(returnsAgg?.returnsCogsMinor ?? returnsAgg?.returns_cogs_minor ?? 0);
    const returnsCount = Number(returnsAgg?.returnsCount ?? returnsAgg?.returns_count ?? 0);
    const totalRefundAmountMinor = Number(returnsAgg?.refundAmountMinor ?? returnsAgg?.refund_amount_minor ?? 0);

    const totalSalesMinor = Math.max(0, grossSalesMinor - returnsMinor);
    const netCogsMinor = Math.max(0, grossCogsMinor - returnsCogsMinor);
    const grossProfitBeforeReturnsMinor = grossSalesMinor - grossCogsMinor;
    const profitAdjustmentsMinor = returnsMinor - returnsCogsMinor;
    const netProfitMinor = totalSalesMinor - netCogsMinor;
    const marginPct = totalSalesMinor > 0 ? Number(((netProfitMinor / totalSalesMinor) * 100).toFixed(1)) : 0;

    const netQtyMilli = Math.max(0, Number(itemsAgg?.netQtyMilli ?? itemsAgg?.net_qty_milli ?? 0));
    const totalProductsSold = Math.round((netQtyMilli / 1000) * 100) / 100;
    const returnedQtyMilli = Math.max(0, Number(itemsAgg?.returnedQtyMilli ?? itemsAgg?.returned_qty_milli ?? 0));
    const distinctProductsCount = Number(itemsAgg?.distinctProducts ?? itemsAgg?.distinct_products ?? 0);

    const totalWholesaleCustomers = Number(customersAgg?.totalRegistered ?? customersAgg?.total_registered ?? 0);
    const transactingCustomersCount = Number(salesAgg?.activeCustomersCount ?? salesAgg?.active_customers_count ?? 0);

    const collectedMinor = Number(collectionsAgg?.collectedMinor ?? collectionsAgg?.collected_minor ?? 0);
    const refundedPayMinor = Number(collectionsAgg?.refundedMinor ?? collectionsAgg?.refunded_minor ?? 0);
    const netCollectedMinor = Math.max(0, collectedMinor - refundedPayMinor);
    const initialCollectedMinor = Number(collectionsAgg?.initialCollectedMinor ?? collectionsAgg?.initial_collected_minor ?? 0);
    const subsequentCollectedMinor = Number(collectionsAgg?.subsequentCollectedMinor ?? collectionsAgg?.subsequent_collected_minor ?? 0);

    const avgOrderValueMinor = invoicesCount > 0 ? Math.round(totalSalesMinor / invoicesCount) : 0;

    const prevSales = prevSalesAgg ? Number(prevSalesAgg.netSalesMinor ?? prevSalesAgg.net_sales_minor ?? 0) : null;
    const salesGrowthPct = prevSales !== null && prevSales > 0
      ? Number((((totalSalesMinor - prevSales) / prevSales) * 100).toFixed(1))
      : (prevSales === 0 && totalSalesMinor > 0 ? 100 : null);

    // Trend series fill continuous range when date range <= 62 days
    const trendMap = new Map<string, { date: string; invoicesCount: number; salesMinor: number; cogsMinor: number; profitMinor: number }>();
    for (const row of trendRows) {
      const dt = row.dt;
      trendMap.set(dt, {
        date: dt,
        invoicesCount: Number(row.invoicesCount ?? row.invoices_count ?? 0),
        salesMinor: Number(row.salesMinor ?? row.sales_minor ?? 0),
        cogsMinor: Number(row.cogsMinor ?? row.cogs_minor ?? 0),
        profitMinor: Number(row.profitMinor ?? row.profit_minor ?? 0),
      });
    }

    let salesTrend: Array<{ date: string; label: string; invoicesCount: number; salesMinor: number; cogsMinor: number; profitMinor: number }> = [];
    if (!isAllTime && dayDiffInclusive(fromYMD, toYMD) <= 62) {
      let cur = fromYMD;
      while (cur <= toYMD) {
        const hit = trendMap.get(cur) || { date: cur, invoicesCount: 0, salesMinor: 0, cogsMinor: 0, profitMinor: 0 };
        const dObj = new Date(cur + 'T12:00:00Z');
        salesTrend.push({
          ...hit,
          label: dObj.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }),
        });
        cur = addDaysYMD(cur, 1);
      }
    } else {
      salesTrend = Array.from(trendMap.values()).map((hit) => {
        const dObj = new Date(hit.date + 'T12:00:00Z');
        return {
          ...hit,
          label: dObj.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }),
        };
      });
    }

    const mappedProducts = productRows.map((p: any) => {
      const qtyMilli = Number(p.netQtyMilli ?? p.net_qty_milli ?? 0);
      const qtySold = Math.round((qtyMilli / 1000) * 100) / 100;
      const salesMinor = Number(p.netSalesMinor ?? p.net_sales_minor ?? 0);
      const cogsMinor = Number(p.netCogsMinor ?? p.net_cogs_minor ?? 0);
      const profitMinor = Number(p.netProfitMinor ?? p.net_profit_minor ?? (salesMinor - cogsMinor));
      const avgSellingPriceMinor = qtyMilli > 0 ? Math.round((salesMinor * 1000) / qtyMilli) : 0;
      const avgCostMinor = qtyMilli > 0 ? Math.round((cogsMinor * 1000) / qtyMilli) : 0;
      return {
        itemId: p.itemId ?? p.item_id ?? null,
        name: p.name,
        hsn: p.hsn ?? null,
        unit: p.unit || 'pcs',
        qtySold,
        ordersCount: Number(p.ordersCount ?? p.orders_count ?? 0),
        salesMinor,
        cogsMinor,
        profitMinor,
        avgSellingPriceMinor,
        avgCostMinor,
        marginPct: salesMinor > 0 ? Number(((profitMinor / salesMinor) * 100).toFixed(1)) : 0,
      };
    });

    const mappedCustomers = customerRows.map((c: any) => ({
      customerId: c.customerId ?? c.customer_id ?? null,
      customerName: c.customerName ?? c.customer_name,
      gstin: c.gstin ?? null,
      phone: c.phone ?? null,
      invoicesCount: Number(c.invoicesCount ?? c.invoices_count ?? 0),
      totalPurchasesMinor: Number(c.totalPurchasesMinor ?? c.total_purchases_minor ?? 0),
      profitMinor: Number(c.profitMinor ?? c.profit_minor ?? 0),
      paidMinor: Number(c.paidMinor ?? c.paid_minor ?? 0),
      outstandingMinor: Number(c.outstandingMinor ?? c.outstanding_minor ?? 0),
      lastPurchaseDate: c.lastPurchaseDate ?? c.last_purchase_date ?? null,
    }));

    const methodMap: Record<string, { amountMinor: number; count: number }> = {
      cash: { amountMinor: 0, count: 0 },
      upi: { amountMinor: 0, count: 0 },
      cheque: { amountMinor: 0, count: 0 },
      bank: { amountMinor: 0, count: 0 },
      card: { amountMinor: 0, count: 0 },
    };
    for (const pm of paymentMethodRows) {
      const m = String(pm.method || 'cash').toLowerCase();
      const bucket = methodMap[m] ? m : 'bank';
      methodMap[bucket].amountMinor += Number(pm.totalMinor ?? pm.total_minor ?? 0);
      methodMap[bucket].count += Number(pm.txCount ?? pm.tx_count ?? 0);
    }

    return {
      period: {
        isAllTime,
        from: isAllTime ? null : fromYMD,
        to: isAllTime ? null : toYMD,
      },
      summary: {
        totalSalesMinor,
        grossSalesMinor,
        returnsMinor,
        totalProfitMinor: netProfitMinor,
        totalInvoicesCount: invoicesCount,
        totalProductsSold,
        distinctProductsCount,
        totalWholesaleCustomers,
        transactingCustomersCount,
        totalOutstandingMinor: outstandingMinor,
        totalCollectedMinor: netCollectedMinor,
        avgOrderValueMinor,
        salesGrowthPct,
      },
      profitAnalysis: {
        grossSubtotalMinor,
        grossRevenueMinor: grossSalesMinor,
        taxableRevenueMinor: taxableMinor,
        gstTotalMinor: cgstMinor + sgstMinor + igstMinor,
        cogsMinor: netCogsMinor,
        grossProfitMinor: grossProfitBeforeReturnsMinor,
        discountsMinor,
        returnsAndAdjustmentsMinor: profitAdjustmentsMinor,
        returnsMinor,
        netProfitMinor,
        marginPct,
      },
      salesTrend,
      productPerformance: {
        allProducts: mappedProducts,
        bestSelling: mappedProducts.slice(0, 10),
        lowestSelling: [...mappedProducts].sort((a, b) => a.qtySold - b.qtySold || a.salesMinor - b.salesMinor).slice(0, 10),
      },
      customerPerformance: mappedCustomers,
      paymentAnalysis: {
        cashMinor: methodMap.cash.amountMinor,
        upiMinor: methodMap.upi.amountMinor,
        chequeMinor: methodMap.cheque.amountMinor,
        bankMinor: methodMap.bank.amountMinor,
        cardMinor: methodMap.card.amountMinor,
        creditSalesMinor: outstandingMinor,
        outstandingReceivablesMinor: outstandingMinor,
        initialCollectionsMinor: initialCollectedMinor,
        subsequentCollectionsMinor: subsequentCollectedMinor,
        totalCollectedMinor: collectedMinor,
        methods: [
          { key: 'cash', label: 'Cash', amountMinor: methodMap.cash.amountMinor, count: methodMap.cash.count },
          { key: 'upi', label: 'UPI', amountMinor: methodMap.upi.amountMinor, count: methodMap.upi.count },
          { key: 'cheque', label: 'Cheque / DD', amountMinor: methodMap.cheque.amountMinor, count: methodMap.cheque.count },
          { key: 'bank', label: 'Bank / NEFT / RTGS', amountMinor: methodMap.bank.amountMinor, count: methodMap.bank.count },
          { key: 'card', label: 'Card', amountMinor: methodMap.card.amountMinor, count: methodMap.card.count },
        ].filter((m) => m.amountMinor > 0 || ['cash', 'upi', 'cheque'].includes(m.key)),
        subsequentSettlements: subsequentSettlementsRows.map((s: any) => ({
          id: s.id,
          paymentNumber: s.paymentNumber ?? s.payment_number ?? null,
          method: s.method,
          amountMinor: Number(s.amountMinor ?? s.amount_minor ?? 0),
          reference: s.reference ?? null,
          bdate: s.bdate,
          paymentDate: s.paymentDate ?? s.payment_date,
          invoiceNumber: s.invoiceNumber ?? s.invoice_number ?? null,
          customerName: s.customerName ?? s.customer_name ?? 'Wholesale Buyer',
          recordedByName: s.recordedByName ?? s.recorded_by_name ?? null,
        })),
      },
      returnsAndCancellations: {
        returnsCount,
        returnedQty: Math.round((returnedQtyMilli / 1000) * 100) / 100,
        returnsMinor,
        totalRefundAmountMinor,
        profitAdjustmentMinor: profitAdjustmentsMinor,
        voidedCount: Number(voidedAgg?.voidedCount ?? voidedAgg?.voided_count ?? 0),
        voidedTotalMinor: Number(voidedAgg?.voidedTotalMinor ?? voidedAgg?.voided_total_minor ?? 0),
        voidedProfitMinor: Number(voidedAgg?.voidedProfitMinor ?? voidedAgg?.voided_profit_minor ?? 0),
        returns: returnDetailsRows.map((r: any) => ({
          id: r.id,
          number: r.number,
          bdate: r.bdate,
          customerName: r.customerName ?? r.customer_name ?? 'Wholesale Buyer',
          origInvoiceNumber: r.origInvoiceNumber ?? r.orig_invoice_number ?? null,
          returnedQty: Math.round((Number(r.returnedQtyMilli ?? r.returned_qty_milli ?? 0) / 1000) * 100) / 100,
          totalMinor: Number(r.totalMinor ?? r.total_minor ?? 0),
          cogsReversedMinor: Number(r.cogsMinor ?? r.cogs_minor ?? 0),
          profitAdjustmentMinor: Number(r.profitMinor ?? r.profit_minor ?? 0),
          refundAmountMinor: Number(r.refundAmountMinor ?? r.refund_amount_minor ?? 0),
          refundMode: r.refundMode ?? r.refund_mode ?? null,
          reason: r.note ?? null,
        })),
        voidedInvoices: voidedInvoicesRows.map((v: any) => ({
          id: v.id,
          number: v.number,
          bdate: v.bdate,
          customerName: v.customerName ?? v.customer_name ?? 'Wholesale Buyer',
          totalMinor: Number(v.totalMinor ?? v.total_minor ?? 0),
          profitMinor: Number(v.profitMinor ?? v.profit_minor ?? 0),
          voidReason: v.voidReason ?? v.void_reason ?? null,
          voidedAt: v.voidedAt ?? v.voided_at ?? null,
          voidedByName: v.voidedByName ?? v.voided_by_name ?? null,
        })),
      },
    };
  });
}
