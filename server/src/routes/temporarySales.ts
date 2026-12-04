// server/src/routes/temporarySales.ts
import { requirePerm } from '../auth.ts';
import { ensureDefaultBranchId, resolveBranchScope, resolveWriteBranchId } from '../branchScope.ts';
import { bad, notFound, type Router } from '../http.ts';
import { newId } from '../security.ts';
import { syncItemStockStatus } from '../services/stockStatus.ts';

function mapTempSaleRow(row: any) {
  return {
    id: row.id,
    tenantId: row.tenantId ?? row.tenant_id,
    branchId: row.branchId ?? row.branch_id ?? null,
    invoiceId: row.invoiceId ?? row.invoice_id,
    invoiceLineId: row.invoiceLineId ?? row.invoice_line_id,
    invoiceNumber: row.invoiceNumber ?? row.invoice_number ?? 'POS',
    invoiceBdate: row.invoiceBdate ?? row.invoice_bdate ?? null,
    saleDate: row.invoiceBdate ?? row.invoice_bdate ?? null,
    customerName: row.customerName ?? row.customer_name ?? null,
    supplierInvoiceNumber: row.supplierInvoiceNumber ?? row.supplier_invoice_number,
    productName: row.productName ?? row.product_name,
    normalizedName: row.normalizedName ?? row.normalized_name,
    unit: row.unit || 'pcs',
    sellingPriceMinor: Number(row.sellingPriceMinor ?? row.selling_price_minor ?? 0),
    soldQuantity: Number(row.soldQuantity ?? row.sold_quantity ?? 0),
    soldQtyMilli: Number(row.soldQtyMilli ?? row.sold_qty_milli ?? Math.round(Number(row.soldQuantity ?? row.sold_quantity ?? 0) * 1000)),
    reconciledQuantity: Number(row.reconciledQuantity ?? row.reconciled_quantity ?? 0),
    reconciledQtyMilli: Number(row.reconciledQtyMilli ?? row.reconciled_qty_milli ?? Math.round(Number(row.reconciledQuantity ?? row.reconciled_quantity ?? 0) * 1000)),
    remainingQuantity: Number(row.remainingQuantity ?? row.remaining_quantity ?? 0),
    remainingQtyMilli: Number(row.remainingQtyMilli ?? row.remaining_qty_milli ?? Math.round(Number(row.remainingQuantity ?? row.remaining_quantity ?? 0) * 1000)),
    reconciliationStatus: row.reconciliationStatus ?? row.reconciliation_status ?? 'pending',
    matchedItemId: row.matchedItemId ?? row.matched_item_id ?? null,
    reconciledPurchaseId: row.reconciledPurchaseId ?? row.reconciled_purchase_id ?? null,
    reconciledAt: row.reconciledAt ?? row.reconciled_at ?? null,
    createdAt: row.createdAt ?? row.created_at,
  };
}

export function registerTemporarySales(r: Router) {
  // 1. GET /api/temporary-sales/pending - Preview pending non-inventory sales
  r.get('/api/temporary-sales/pending', requirePerm('items.view'), async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const scope = await resolveBranchScope(ctx);
    const invNum = String(ctx.query?.supplierInvoiceNumber || '').trim().toUpperCase();

    let sql = `
      SELECT tps.*, i.number AS invoice_number, i.bdate AS invoice_bdate, i.customer_name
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

    sql += ` ORDER BY tps.created_at ASC LIMIT 200`;

    const rows = await ctx.db.query<any>(sql, params);
    const pendingSales = rows.map(mapTempSaleRow);

    return {
      ok: true,
      success: true,
      pendingSales,
      count: pendingSales.length,
      summary: {
        totalPendingCount: pendingSales.length,
        totalRemainingQty: pendingSales.reduce((acc, s) => acc + s.remainingQuantity, 0),
      },
    };
  });

  // 2. GET /api/temporary-sales/match - Check temporary sales matches for a specific supplier invoice
  r.get('/api/temporary-sales/match', requirePerm('items.view'), async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const scope = await resolveBranchScope(ctx);
    const supplierInvoiceNumber = String(ctx.query?.supplierInvoiceNumber || '').trim().toUpperCase();

    if (!supplierInvoiceNumber) {
      return {
        ok: true,
        success: true,
        supplierInvoiceNumber: '',
        matches: [],
        totalUnreconciledQty: 0,
        hasPendingSales: false,
      };
    }

    let sql = `
      SELECT tps.*, i.number AS invoice_number, i.bdate AS invoice_bdate, i.customer_name
      FROM temporary_product_sales tps
      JOIN invoices i ON tps.invoice_id = i.id
      WHERE tps.tenant_id = ?
        AND upper(trim(tps.supplier_invoice_number)) = ?
        AND tps.reconciliation_status != 'reconciled'
        AND i.status = 'posted'
    `;
    const params: unknown[] = [tenantId, supplierInvoiceNumber];

    if (!scope.isSuperAdminAll && scope.branchId) {
      sql += ` AND (tps.branch_id = ? OR tps.branch_id IS NULL)`;
      params.push(scope.branchId);
    }

    sql += ` ORDER BY tps.created_at ASC`;

    const rows = await ctx.db.query<any>(sql, params);
    const matches = rows.map(mapTempSaleRow);
    const totalUnreconciledQty = matches.reduce((sum, m) => sum + m.remainingQuantity, 0);

    return {
      ok: true,
      success: true,
      supplierInvoiceNumber,
      matches,
      totalUnreconciledQty,
      hasPendingSales: matches.length > 0,
    };
  });

  // 3. POST /api/temporary-sales/:id/reconcile-manual - Link & deduct stock for already-imported products
  r.post('/api/temporary-sales/:id/reconcile-manual', requirePerm('items.write'), async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const id = ctx.params.id;
    const b = ctx.body || {};

    const itemId = String(b.itemId || '').trim();
    const purchaseId = b.purchaseId ? String(b.purchaseId).trim() : null;
    if (!itemId) throw bad('itemId is required for manual reconciliation', 'VALIDATION');

    const writeBranchFallback = await resolveWriteBranchId(ctx);

    const updatedSale = await ctx.db.tx(async (q) => {
      const sale = await q.one<any>(
        `SELECT tps.*, i.bdate AS invoice_bdate, i.location AS invoice_location, i.branch_id AS invoice_branch_id
         FROM temporary_product_sales tps
         LEFT JOIN invoices i ON i.id = tps.invoice_id
         WHERE tps.id = ? AND tps.tenant_id = ? FOR UPDATE OF tps`,
        [id, tenantId],
      );
      if (!sale) throw notFound('Temporary product sale record not found');
      if (sale.reconciliation_status === 'reconciled' || sale.reconciliationStatus === 'reconciled') {
        throw bad('This temporary sale has already been fully reconciled.', 'ALREADY_RECONCILED');
      }

      const item = await q.one<any>(
        'SELECT id, name, branch_id, cost_minor FROM items WHERE id = ? AND tenant_id = ?',
        [itemId, tenantId],
      );
      if (!item) throw notFound('Item not found');

      const remainingMilli = Number(
        sale.remainingQtyMilli ??
          sale.remaining_qty_milli ??
          Math.round(Number(sale.remainingQuantity ?? sale.remaining_quantity ?? 0) * 1000),
      );
      const soldMilli = Number(
        sale.soldQtyMilli ??
          sale.sold_qty_milli ??
          Math.round(Number(sale.soldQuantity ?? sale.sold_quantity ?? 0) * 1000),
      );
      const soldQty = Number((soldMilli / 1000).toFixed(3));

      await q.exec(
        `UPDATE temporary_product_sales
         SET reconciled_quantity = ?,
             reconciled_qty_milli = ?,
             remaining_quantity = 0,
             remaining_qty_milli = 0,
             reconciliation_status = 'reconciled',
             matched_item_id = ?,
             reconciled_purchase_id = COALESCE(?, reconciled_purchase_id),
             reconciled_at = now(),
             updated_at = now()
         WHERE id = ? AND tenant_id = ?`,
        [soldQty, soldMilli, itemId, purchaseId, id, tenantId],
      );

      const invoiceLineId = sale.invoiceLineId ?? sale.invoice_line_id;
      if (invoiceLineId) {
        await q.exec(
          `UPDATE invoice_lines
           SET item_id = COALESCE(item_id, ?)
           WHERE id = ? AND tenant_id = ?`,
          [itemId, invoiceLineId, tenantId],
        );
      }

      const branchId =
        sale.branchId ||
        sale.branch_id ||
        sale.invoiceBranchId ||
        sale.invoice_branch_id ||
        item.branchId ||
        item.branch_id ||
        writeBranchFallback ||
        (await ensureDefaultBranchId(q, tenantId));

      if (remainingMilli > 0) {
        const moveLocation = sale.invoiceLocation ?? sale.invoice_location ?? 'MAIN';
        const bdate = sale.invoiceBdate ?? sale.invoice_bdate ?? new Date().toISOString().slice(0, 10);
        const unitCost = Number(item.costMinor ?? item.cost_minor ?? 0);
        await q.exec(
          `INSERT INTO stock_moves (
            id, tenant_id, branch_id, item_id, location, qty_milli, kind,
            ref_type, ref_id, ref_line_id, unit_cost_minor, reason, notes, bdate, user_id
          ) VALUES (?, ?, ?, ?, ?, ?, 'sale', 'invoice', ?, ?, ?, 'Manual temp sale reconciliation', ?, ?, ?)`,
          [
            newId('sm'),
            tenantId,
            branchId,
            itemId,
            moveLocation,
            -remainingMilli,
            sale.invoiceId ?? sale.invoice_id,
            invoiceLineId || null,
            unitCost,
            `Linked post-import to ${sale.productName ?? sale.product_name} (Inv #${sale.supplierInvoiceNumber ?? sale.supplier_invoice_number})`,
            bdate,
            ctx.user!.id,
          ],
        );
        await syncItemStockStatus(q, tenantId, [itemId], branchId);
      }

      return await q.one<any>('SELECT * FROM temporary_product_sales WHERE id = ? AND tenant_id = ?', [id, tenantId]);
    });

    return {
      ok: true,
      success: true,
      message: `Reconciled "${updatedSale?.product_name || 'item'}" and adjusted inventory stock.`,
      sale: mapTempSaleRow(updatedSale),
    };
  });
}
