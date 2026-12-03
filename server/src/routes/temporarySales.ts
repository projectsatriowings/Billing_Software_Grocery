// server/src/routes/temporarySales.ts
import { requirePerm, requireUser } from '../auth.ts';
import { resolveBranchScope } from '../branchScope.ts';
import type { Router } from '../http.ts';

export function registerTemporarySales(r: Router) {
  // GET /api/temporary-sales/pending - Preview pending non-inventory sales for reconciliation
  r.get('/api/temporary-sales/pending', requirePerm('items.view'), async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const scope = await resolveBranchScope(ctx);
    const invNum = String(ctx.query?.supplierInvoiceNumber || '').trim().toUpperCase();

    let sql = `
      SELECT tps.*, i.number AS invoice_number, i.bdate AS invoice_bdate
      FROM temporary_product_sales tps
      JOIN invoices i ON i.id = tps.invoice_id
      WHERE tps.tenant_id = ?
        AND tps.reconciliation_status != 'reconciled'
        AND i.status = 'posted'
    `;
    const params: unknown[] = [tenantId];

    if (!scope.isSuperAdminAll && scope.branchId) {
      sql += ` AND (tps.branch_id = ? OR tps.branch_id IS NULL)`;
      params.push(scope.branchId);
    }

    if (invNum) {
      sql += ` AND upper(trim(tps.supplier_invoice_number)) = ?`;
      params.push(invNum);
    }

    sql += ` ORDER BY tps.created_at ASC`;

    const rows = await ctx.db.query<any>(sql, params);
    const pendingSales = rows.map((row) => ({
      id: row.id,
      invoiceId: row.invoiceId ?? row.invoice_id,
      invoiceLineId: row.invoiceLineId ?? row.invoice_line_id,
      invoiceNumber: row.invoiceNumber ?? row.invoice_number,
      invoiceBdate: row.invoiceBdate ?? row.invoice_bdate,
      supplierInvoiceNumber: row.supplierInvoiceNumber ?? row.supplier_invoice_number,
      productName: row.productName ?? row.product_name,
      normalizedName: row.normalizedName ?? row.normalized_name,
      unit: row.unit || 'pcs',
      sellingPriceMinor: Number(row.sellingPriceMinor ?? row.selling_price_minor ?? 0),
      soldQuantity: Number(row.soldQuantity ?? row.sold_quantity ?? 0),
      soldQtyMilli: Number(row.soldQtyMilli ?? row.sold_qty_milli ?? 0),
      reconciledQuantity: Number(row.reconciledQuantity ?? row.reconciled_quantity ?? 0),
      remainingQuantity: Number(row.remainingQuantity ?? row.remaining_quantity ?? 0),
      remainingQtyMilli: Number(row.remainingQtyMilli ?? row.remaining_qty_milli ?? 0),
      reconciliationStatus: row.reconciliationStatus ?? row.reconciliation_status ?? 'pending',
      createdAt: row.createdAt ?? row.created_at,
    }));

    return {
      success: true,
      pendingSales,
      summary: {
        totalPendingCount: pendingSales.length,
        totalRemainingQty: pendingSales.reduce((acc, s) => acc + s.remainingQuantity, 0),
      },
    };
  });

  // GET /api/day-closing/closed-dates - Return closed business dates for Late Sale Entry
  r.get('/api/day-closing/closed-dates', requireUser, async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const scope = await resolveBranchScope(ctx);

    let sql = `
      SELECT DISTINCT dc.bdate, dc.status, dc.branch_id
      FROM day_closings dc
      WHERE dc.tenant_id = ?
        AND dc.status IN ('submitted', 'approved', 'closed')
    `;
    const params: unknown[] = [tenantId];

    if (!scope.isSuperAdminAll && scope.branchId) {
      sql += ` AND dc.branch_id = ?`;
      params.push(scope.branchId);
    }

    sql += ` ORDER BY dc.bdate DESC LIMIT 30`;

    const rows = await ctx.db.query<any>(sql, params);
    return {
      success: true,
      closedDates: rows.map((r) => ({
        bdate: typeof r.bdate === 'string' ? r.bdate.slice(0, 10) : new Date(r.bdate).toISOString().slice(0, 10),
        status: r.status,
        branchId: r.branchId ?? r.branch_id,
      })),
    };
  });
}
