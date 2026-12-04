import type { Queryable } from '../db/index.ts';

export interface TempSaleMatchInput {
  itemId: string;
  productName: string;
  importedQtyMilli: number;
  explicitTempSaleIds?: string[];
}

export function normalizeTempProductKey(s: string): string {
  return String(s || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

/**
 * Reconciles ALL matching unreconciled `temporary_product_sales` rows for a given
 * supplier invoice against an incoming product stock inward (`items/bulk-import` or `purchases`).
 *
 * - Iterates in FIFO order (`created_at ASC`) across all matching rows (does NOT stop after the first match).
 * - Matches by explicit IDs first, then normalized name or substring similarity.
 * - Consumes `remaining_qty_milli` / `remaining_quantity`, updates `reconciliation_status`
 *   ('partially_reconciled' | 'reconciled'), backfills `invoice_lines.item_id`,
 *   and returns the net `effectiveStockMilli` remaining to be added to `stock_moves`.
 */
export async function reconcilePendingTempSalesForInward(
  q: Queryable,
  params: {
    tenantId: string;
    purchaseId: string | null;
    pendingTempSales: any[];
    input: TempSaleMatchInput;
  },
): Promise<{
  effectiveStockMilli: number;
  totalDeductedMilli: number;
  reconciledCount: number;
  reconciledTempSaleIds: string[];
}> {
  const { tenantId, purchaseId, pendingTempSales, input } = params;
  if (!pendingTempSales.length || input.importedQtyMilli <= 0) {
    return {
      effectiveStockMilli: Math.max(0, input.importedQtyMilli),
      totalDeductedMilli: 0,
      reconciledCount: 0,
      reconciledTempSaleIds: [],
    };
  }

  const rowNorm = normalizeTempProductKey(input.productName);
  let availableToOffsetMilli = Math.max(0, Math.round(input.importedQtyMilli));
  let totalDeductedMilli = 0;
  let reconciledCount = 0;
  const reconciledTempSaleIds: string[] = [];

  for (const ts of pendingTempSales) {
    if (availableToOffsetMilli <= 0) break;

    const remainingMilli = Number(
      ts._remainingMilli ??
        ts.remainingQtyMilli ??
        ts.remaining_qty_milli ??
        Math.round(Number(ts.remainingQuantity ?? ts.remaining_quantity ?? 0) * 1000),
    );
    if (remainingMilli <= 0) continue;

    const explicitMatch = Boolean(input.explicitTempSaleIds?.includes(ts.id));
    const tsNorm = normalizeTempProductKey(
      ts.normalizedName ?? ts.normalized_name ?? ts.productName ?? ts.product_name ?? '',
    );
    const nameMatch = Boolean(
      tsNorm &&
        rowNorm &&
        (tsNorm === rowNorm ||
          (Math.min(tsNorm.length, rowNorm.length) >= 3 && (rowNorm.includes(tsNorm) || tsNorm.includes(rowNorm)))),
    );
    if (!explicitMatch && !nameMatch) continue;

    const consumeMilli = Math.min(availableToOffsetMilli, remainingMilli);
    const newRemainingMilli = Math.max(0, remainingMilli - consumeMilli);
    const prevReconciledMilli = Number(
      ts._reconciledMilli ??
        ts.reconciledQtyMilli ??
        ts.reconciled_qty_milli ??
        Math.round(Number(ts.reconciledQuantity ?? ts.reconciled_quantity ?? 0) * 1000),
    );
    const nextReconciledMilli = prevReconciledMilli + consumeMilli;
    const newStatus = newRemainingMilli <= 0 ? 'reconciled' : 'partially_reconciled';

    ts._remainingMilli = newRemainingMilli;
    ts._reconciledMilli = nextReconciledMilli;
    ts.remaining_quantity = Number((newRemainingMilli / 1000).toFixed(3));
    ts.remainingQuantity = ts.remaining_quantity;
    ts.remaining_qty_milli = newRemainingMilli;
    ts.remainingQtyMilli = newRemainingMilli;

    await q.exec(
      `UPDATE temporary_product_sales
       SET reconciled_quantity = ?,
           reconciled_qty_milli = ?,
           remaining_quantity = ?,
           remaining_qty_milli = ?,
           reconciliation_status = ?,
           matched_item_id = ?,
           reconciled_purchase_id = COALESCE(?, reconciled_purchase_id),
           reconciled_at = now(),
           updated_at = now()
       WHERE id = ? AND tenant_id = ?`,
      [
        Number((nextReconciledMilli / 1000).toFixed(3)),
        nextReconciledMilli,
        Number((newRemainingMilli / 1000).toFixed(3)),
        newRemainingMilli,
        newStatus,
        input.itemId,
        purchaseId,
        ts.id,
        tenantId,
      ],
    );

    const lineId = ts.invoiceLineId ?? ts.invoice_line_id;
    if (lineId) {
      await q.exec(
        `UPDATE invoice_lines
         SET item_id = COALESCE(item_id, ?)
         WHERE id = ? AND tenant_id = ?`,
        [input.itemId, lineId, tenantId],
      );
    }

    availableToOffsetMilli -= consumeMilli;
    totalDeductedMilli += consumeMilli;
    reconciledCount++;
    reconciledTempSaleIds.push(ts.id);
  }

  return {
    effectiveStockMilli: Math.max(0, input.importedQtyMilli - totalDeductedMilli),
    totalDeductedMilli,
    reconciledCount,
    reconciledTempSaleIds,
  };
}
