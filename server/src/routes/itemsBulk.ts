import { getTenantPlanLimits, requirePerm } from '../auth.ts';
import { resolveBranchScope, resolveWriteBranchId } from '../branchScope.ts';
import { bad, conflict, forbidden, type Router } from '../http.ts';
import { newId } from '../security.ts';
import { audit } from '../audit.ts';
import { validateGstin } from '../../../shared/tax.ts';
import { generateUniqueShortSku, generateUniqueInternalBarcode, parseImportNumeric } from '../../../shared/bulkImport.ts';
import { syncItemStockStatus } from '../services/stockStatus.ts';
import { reconcilePendingTempSalesForInward, normalizeTempProductKey } from '../services/tempSaleReconcile.ts';

// ── Supported GST rates (basis points) ──────────────────────────────────────
const VALID_GST_RATES_BP = new Set([0, 250, 500, 1200, 1800, 2800]);

export interface AdditionalBarcode {
  barcode: string;
  barcodeType?: 'INTERNAL' | 'MANUFACTURER' | null;
}

export interface BulkImportRow {
  name: string;
  sku?: string | null;
  barcode?: string | null;
  barcodeType?: 'INTERNAL' | 'MANUFACTURER' | null;
  additionalBarcodes?: (string | AdditionalBarcode)[] | null;
  productNature?: 'BRANDED' | 'SHOP_PRODUCT' | null;
  imageUrl?: string | null;
  hsn?: string | null;
  unit?: string | null;
  categoryId?: string | null;
  category?: string | null;
  priceMinor: number;          // selling price in paise
  costMinor?: number | null;
  taxRateBp?: number | null;
  taxInclusive?: boolean | null;
  openingQtyMilli?: number | null; // quantity supplied in this import
  reorderMilli?: number | null;
  reorderLevel?: number | null;

  // Restock & matching fields
  isRestock?: boolean;
  matchedItemId?: string | null;
  updatePrices?: boolean;
  reconciledReplacementQtyMilli?: number | null;
  replacementId?: string | null;
  explicitTempSaleIds?: string[] | null;
}

interface ValidatedRow extends Omit<BulkImportRow, 'additionalBarcodes'> {
  _rowIndex: number;            // 1-based
  additionalBarcodes?: { barcode: string; barcodeType: 'INTERNAL' | 'MANUFACTURER' }[];
  imageUrl?: string | null;
  reorderMilli?: number | null;
  reconciledReplacementQtyMilli?: number | null;
  replacementId?: string | null;
  explicitTempSaleIds?: string[] | null;
}

interface RowResult {
  rowIndex: number;
  status: 'created' | 'restocked' | 'skipped';
  name?: string;
  itemId?: string;
  reason?: string;
}

/** Coerce a value to number or null (handles direct numbers, formatted strings with commas/lakhs, etc.). */
function toNum(v: unknown): number | null {
  return parseImportNumeric(v);
}

/** Trim string or return null. */
function toStr(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
}

/**
 * Validate a single raw row from the payload.
 * Returns { errors } when invalid, or { row } when valid.
 */
function validateRow(raw: Record<string, unknown>, rowIndex: number): { errors: string[] } | { row: ValidatedRow } {
  const errors: string[] = [];

  const name = toStr(raw.name);
  if (!name) errors.push('Product name is required');
  else if (name.length > 120) errors.push('Product name is too long (max 120 characters)');

  const priceRaw = toNum(raw.priceMinor);
  if (priceRaw === null) errors.push('Selling price is required and must be a number');
  else if (priceRaw < 0) errors.push('Selling price cannot be negative');

  const costRaw = toNum(raw.costMinor);
  if (costRaw !== null && costRaw < 0) errors.push('Cost price cannot be negative');

  const openingQtyRaw = toNum(raw.openingQtyMilli ?? raw.openingStockMilli);
  if (openingQtyRaw !== null && openingQtyRaw < 0) errors.push('Stock quantity cannot be negative');

  const reorderRaw = toNum(raw.reorderMilli ?? raw.reorderLevel);
  if (reorderRaw !== null && reorderRaw < 0) errors.push('Reorder level cannot be negative');

  const taxRateBpRaw = toNum(raw.taxRateBp);
  if (taxRateBpRaw !== null && !VALID_GST_RATES_BP.has(taxRateBpRaw)) {
    errors.push(`GST rate ${(taxRateBpRaw / 100).toFixed(1)}% is not a supported rate (valid: 0%, 2.5%, 5%, 12%, 18%, 28%)`);
  }

  const sku = toStr(raw.sku);
  if (sku && sku.length > 60) errors.push('SKU is too long (max 60 characters)');

  let barcode = toStr(raw.barcode);
  let imageUrl = toStr(raw.imageUrl);

  // If barcode is a Drive link or web URL, move it to imageUrl and clear barcode
  if (barcode && (/^https?:\/\//i.test(barcode) || /drive\.google\.com/i.test(barcode) || /googleusercontent\.com/i.test(barcode))) {
    if (!imageUrl) imageUrl = barcode;
    barcode = null;
  }
  if (barcode && barcode.length > 60) errors.push('Barcode is too long (max 60 characters)');

  const rawBarcodeType = toStr(raw.barcodeType);
  const barcodeType: 'INTERNAL' | 'MANUFACTURER' | null =
    rawBarcodeType === 'INTERNAL' || rawBarcodeType === 'MANUFACTURER'
      ? rawBarcodeType
      : null;

  const SCIENTIFIC_NOTATION_RE = /^[0-9]+(\.[0-9]+)?[eE]\+[0-9]+$/;
  if (barcode && SCIENTIFIC_NOTATION_RE.test(barcode)) {
    errors.push('Barcode looks like Excel scientific notation (e.g. 8.9E+12). Format the column as Text and re-export.');
  }
  if (sku && SCIENTIFIC_NOTATION_RE.test(sku)) {
    errors.push('SKU looks like Excel scientific notation. Format the column as Text and re-export.');
  }

  const hsn = toStr(raw.hsn);
  if (hsn && hsn.length > 20) errors.push('HSN code is too long (max 20 characters)');

  const categoryId = toStr(raw.categoryId);
  const category = toStr(raw.category);
  if (category && category.length > 60) errors.push('Category name is too long (max 60 characters)');

  const unit = toStr(raw.unit) || 'pcs';
  if (unit.length > 20) errors.push('Unit is too long (max 20 characters)');

  const isRestock = Boolean(raw.isRestock || raw.matchedItemId);
  const matchedItemId = toStr(raw.matchedItemId);
  if (isRestock && !matchedItemId) {
    errors.push('Matched product ID is required for restock');
  }

  const additionalBarcodes: { barcode: string; barcodeType: 'INTERNAL' | 'MANUFACTURER' }[] = [];
  if (Array.isArray(raw.additionalBarcodes)) {
    for (const item of raw.additionalBarcodes) {
      if (!item) continue;
      const bStr = typeof item === 'string' ? toStr(item) : toStr((item as any).barcode);
      if (!bStr) continue;
      if (bStr.length > 60) {
        errors.push(`Additional barcode "${bStr}" is too long (max 60 characters)`);
      }
      const bTypeStr = typeof item === 'object' && item !== null ? toStr((item as any).barcodeType) : null;
      const bType: 'INTERNAL' | 'MANUFACTURER' =
        bTypeStr === 'INTERNAL' || bTypeStr === 'MANUFACTURER'
          ? bTypeStr
          : (bStr.startsWith('20') && bStr.length === 13 ? 'INTERNAL' : 'MANUFACTURER');
      additionalBarcodes.push({ barcode: bStr, barcodeType: bType });
    }
  }

  const rawNature = toStr(raw.productNature);
  const productNature: 'BRANDED' | 'SHOP_PRODUCT' | null =
    rawNature === 'BRANDED' || rawNature === 'SHOP_PRODUCT' ? rawNature : null;

  if (errors.length > 0) return { errors };

  return {
    row: {
      _rowIndex: rowIndex,
      name: name!,
      sku,
      barcode,
      barcodeType,
      additionalBarcodes,
      productNature,
      hsn,
      unit,
      categoryId,
      category,
      priceMinor: Math.round(priceRaw!),
      costMinor: costRaw !== null ? Math.round(costRaw) : 0,
      taxRateBp: taxRateBpRaw ?? 500,
      taxInclusive: Boolean(raw.taxInclusive),
      openingQtyMilli: openingQtyRaw !== null ? Math.round(openingQtyRaw) : 0,
      reorderMilli: reorderRaw !== null ? Math.round(reorderRaw) : null,
      isRestock,
      matchedItemId,
      updatePrices: Boolean(raw.updatePrices),
      reconciledReplacementQtyMilli: toNum(raw.reconciledReplacementQtyMilli) !== null ? Math.round(toNum(raw.reconciledReplacementQtyMilli)!) : null,
      replacementId: toStr(raw.replacementId) || null,
      explicitTempSaleIds: Array.isArray(raw.explicitTempSaleIds)
        ? raw.explicitTempSaleIds.map((x: unknown) => String(x || '').trim()).filter(Boolean)
        : null,
      imageUrl: imageUrl || null,
    },
  };
}

export function registerItemsBulk(r: Router) {
  /**
   * POST /api/items/bulk-import
   *
   * Body: {
   *   importBatchId?: string,
   *   rows: BulkImportRow[]
   * }
   * Returns: { importId, totalRows, created, restocked, skipped, results: RowResult[] }
   *
   * Each row is processed inside a single shared transaction.
   * New products receive unique SKUs & internal barcodes if not provided.
   * Restocks add incoming quantity to existing stock and reuse existing product IDs & SKUs.
   * Missing categories are created safely.
   */
  r.post('/api/items/bulk-import', requirePerm('items.write'), async (ctx) => {
    const b = ctx.body ?? {};
    const tenantId = ctx.user!.tenantId;
    const branchId = await resolveWriteBranchId(ctx, b.branchId ?? b.branch_id);
    if (!branchId) throw bad('Branch is required for bulk product import', 'BRANCH_REQUIRED');

    if (!Array.isArray(b.rows)) throw bad('rows must be an array', 'VALIDATION', { field: 'rows' });
    if (b.rows.length === 0) throw bad('rows array is empty', 'VALIDATION', { field: 'rows' });
    if (b.rows.length > 500) throw bad('Cannot import more than 500 products at a time', 'VALIDATION', { field: 'rows' });

    // ── Supplier validation & auto-resolution from invoice metadata ────────
    let supplierId = toStr(b.supplierId || b.partyId);
    const fallbackSupplierName = toStr(b.supplierName);
    const rawFallbackGstin = toStr(b.supplierGstin)?.toUpperCase() || null;
    const normalizeGstinSyntax = (raw: string | null): string | null => {
      if (!raw) return null;
      let g = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (g.length !== 15) return null;
      const fixPanL = (s: string) => s.replace(/0/g, 'O').replace(/1/g, 'I').replace(/5/g, 'S').replace(/8/g, 'B');
      const fixPanD = (s: string) => s.replace(/I/g, '1').replace(/O/g, '0');
      g = g.slice(0, 2) + fixPanL(g.slice(2, 7)) + fixPanD(g.slice(7, 11)) + fixPanL(g[11]) + g.slice(12);
      if (g[13] === '2' || g[13] === '0' || g[13] === 'O') g = g.slice(0, 13) + 'Z' + g.slice(14);
      return /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(g) ? g : null;
    };
    const fallbackSupplierGstin = normalizeGstinSyntax(rawFallbackGstin);
    let supplier: { id: string; name: string; type: string; active: boolean; gstin: string | null; state_code?: string | null; stateCode?: string | null } | null = null;
    if (supplierId) {
      supplier = await ctx.db.one<{ id: string; name: string; type: string; active: boolean; gstin: string | null; state_code?: string | null; stateCode?: string | null }>(
        `SELECT id, name, type, active, gstin, state_code FROM parties WHERE id = ? AND tenant_id = ? AND type = 'supplier'`,
        [supplierId, tenantId],
      ) ?? null;
      if (!supplier) {
        throw bad('Selected supplier was not found or is invalid', 'VALIDATION', { field: 'supplierId' });
      }
      if (!supplier.active) {
        throw bad(`Supplier "${supplier.name}" is deactivated. Please select an active supplier.`, 'VALIDATION', { field: 'supplierId' });
      }
      if (!supplier.gstin && fallbackSupplierGstin) {
        const supState = fallbackSupplierGstin.slice(0, 2);
        await ctx.db.exec(
          `UPDATE parties SET gstin = ?, state_code = ? WHERE id = ? AND tenant_id = ?`,
          [fallbackSupplierGstin, supState, supplier.id, tenantId],
        );
        supplier.gstin = fallbackSupplierGstin;
        supplier.state_code = supState;
      }
    } else if (fallbackSupplierName) {
      const validFallbackGstin = fallbackSupplierGstin && (validateGstin(fallbackSupplierGstin).ok || /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(fallbackSupplierGstin))
        ? fallbackSupplierGstin
        : null;
      if (validFallbackGstin) {
        supplier = await ctx.db.one<{ id: string; name: string; type: string; active: boolean; gstin: string | null; state_code?: string | null; stateCode?: string | null }>(
          `SELECT id, name, type, active, gstin, state_code FROM parties WHERE tenant_id = ? AND type = 'supplier' AND UPPER(gstin) = UPPER(?) AND active = true LIMIT 1`,
          [tenantId, validFallbackGstin],
        ) ?? null;
      }
      if (!supplier) {
        supplier = await ctx.db.one<{ id: string; name: string; type: string; active: boolean; gstin: string | null; state_code?: string | null; stateCode?: string | null }>(
          `SELECT id, name, type, active, gstin, state_code FROM parties WHERE tenant_id = ? AND type = 'supplier' AND lower(trim(name)) = lower(trim(?)) AND active = true LIMIT 1`,
          [tenantId, fallbackSupplierName],
        ) ?? null;
      }
      if (supplier && !supplier.gstin && validFallbackGstin) {
        const supState = validFallbackGstin.slice(0, 2);
        await ctx.db.exec(
          `UPDATE parties SET gstin = ?, state_code = ? WHERE id = ? AND tenant_id = ?`,
          [validFallbackGstin, supState, supplier.id, tenantId],
        );
        supplier.gstin = validFallbackGstin;
        supplier.state_code = supState;
      }
      if (!supplier) {
        const shopStateRow = await ctx.db.one<{ state_code?: string; stateCode?: string }>('SELECT state_code FROM tenants WHERE id = ?', [tenantId]);
        const gstStatePrefix = validFallbackGstin ? validFallbackGstin.slice(0, 2) : null;
        const supStateCode = gstStatePrefix || shopStateRow?.stateCode || shopStateRow?.state_code || '33';
        const newSupId = newId('p');
        await ctx.db.exec(
          `INSERT INTO parties (
            id, tenant_id, branch_id, type, name, phone, email, gstin, state_code,
            address, credit_limit_minor, loyalty_points, custom, active
          ) VALUES (?, ?, ?, 'supplier', ?, NULL, NULL, ?, ?, NULL, 0, 0, '{}'::jsonb, true)`,
          [newSupId, tenantId, branchId, fallbackSupplierName.slice(0, 120), validFallbackGstin, supStateCode],
        );
        supplier = {
          id: newSupId,
          name: fallbackSupplierName.slice(0, 120),
          type: 'supplier',
          active: true,
          gstin: validFallbackGstin,
          state_code: supStateCode,
        };
      }
      supplierId = supplier.id;
    }

    const supplierInvoiceNumber = toStr(b.supplierInvoiceNumber)?.toUpperCase() || null;
    const gstAmountMinor = Math.max(0, Math.round(Number(b.gstAmountMinor ?? 0) || 0));
    const todayStr = new Date().toISOString().slice(0, 10);
    const rawPurchaseDate = toStr(b.purchaseDate);
    const effectivePurchaseDate =
      rawPurchaseDate && /^\d{4}-\d{2}-\d{2}$/.test(rawPurchaseDate)
        ? rawPurchaseDate
        : todayStr;
    const rawSupplierInvoiceDate = toStr(b.supplierInvoiceDate);
    const effectiveSupplierInvoiceDate =
      rawSupplierInvoiceDate && /^\d{4}-\d{2}-\d{2}$/.test(rawSupplierInvoiceDate)
        ? (rawSupplierInvoiceDate > todayStr ? todayStr : rawSupplierInvoiceDate)
        : effectivePurchaseDate;

    // ── Idempotency check ───────────────────────────────────────────────────
    const importBatchId = b.importBatchId ? String(b.importBatchId).trim() : null;
    if (importBatchId) {
      const existingImport = await ctx.db.one<{ id: string; status: string }>(
        `SELECT id, status FROM imports WHERE id = ? AND tenant_id = ? AND status = 'committed'`,
        [importBatchId, tenantId],
      );
      if (existingImport) {
        throw conflict('This import batch has already been processed and committed.', 'CONFLICT', { importBatchId });
      }
    }
    const importId = importBatchId || newId('imp');

    // ── Step 1: Validate all rows up-front ──────────────────────────────────
    const validRows: ValidatedRow[] = [];
    const results: RowResult[] = [];

    for (let i = 0; i < b.rows.length; i++) {
      const raw = b.rows[i];
      if (typeof raw !== 'object' || raw === null) {
        results.push({ rowIndex: i + 1, status: 'skipped', reason: 'Row is not a valid object' });
        continue;
      }
      const validated = validateRow(raw as Record<string, unknown>, i + 1);
      if ('errors' in validated) {
        results.push({ rowIndex: i + 1, status: 'skipped', name: toStr((raw as any).name) ?? undefined, reason: validated.errors.join('; ') });
      } else {
        validRows.push(validated.row);
      }
    }

    // ── Step 2: Separate restocks from new products ─────────────────────────
    const restockRows: ValidatedRow[] = [];
    const newProductRows: ValidatedRow[] = [];

    for (const r of validRows) {
      if (r.isRestock && r.matchedItemId) {
        restockRows.push(r);
      } else {
        newProductRows.push(r);
      }
    }

    // Verify all restock matched items belong to this tenant
    const matchedItemIds = [...new Set(restockRows.map((r) => r.matchedItemId!))];
    const existingMatchedItems = new Map<string, { id: string; name: string; sku: string | null; barcode: string | null; barcode_type?: string | null; hsn: string | null }>();
    if (matchedItemIds.length > 0) {
      const placeholders = matchedItemIds.map(() => '?').join(', ');
      const rows = await ctx.db.query<{ id: string; name: string; sku: string | null; barcode: string | null; barcode_type?: string | null; hsn: string | null }>(
        `SELECT id, name, sku, barcode, barcode_type, hsn FROM items WHERE tenant_id = ? AND id IN (${placeholders})`,
        [tenantId, ...matchedItemIds],
      );
      for (const item of rows) {
        existingMatchedItems.set(item.id, item);
      }
    }

    const validRestocks: ValidatedRow[] = [];
    for (const row of restockRows) {
      if (!existingMatchedItems.has(row.matchedItemId!)) {
        results.push({
          rowIndex: row._rowIndex,
          status: 'skipped',
          name: row.name,
          reason: `Matched product ID ${row.matchedItemId} was not found in your catalog`,
        });
      } else {
        validRestocks.push(row);
      }
    }

    // ── Step 3: Duplicate checks for NEW products (Intra-batch & Against DB) ─
    const barcodesInPayload = new Map<string, number>(); // barcode -> first rowIndex
    const skusInPayload = new Map<string, number>();      // lower(sku) -> first rowIndex

    for (const row of newProductRows) {
      let isDup = false;
      if (row.barcode) {
        const first = barcodesInPayload.get(row.barcode);
        if (first !== undefined) {
          results.push({
            rowIndex: row._rowIndex,
            status: 'skipped',
            name: row.name,
            reason: `Duplicate barcode "${row.barcode}" — already present in row ${first} of this import`,
          });
          isDup = true;
        } else {
          barcodesInPayload.set(row.barcode, row._rowIndex);
        }
      }
      if (row.sku && !isDup) {
        const key = row.sku.toLowerCase();
        const first = skusInPayload.get(key);
        if (first !== undefined) {
          results.push({
            rowIndex: row._rowIndex,
            status: 'skipped',
            name: row.name,
            reason: `Duplicate SKU "${row.sku}" — already present in row ${first} of this import`,
          });
          isDup = true;
        } else {
          skusInPayload.set(key, row._rowIndex);
        }
      }
    }

    const newRowsAfterIntraDedup = newProductRows.filter(
      (r) =>
        (!r.barcode || barcodesInPayload.get(r.barcode) === r._rowIndex) &&
        (!r.sku || skusInPayload.get(r.sku.toLowerCase()) === r._rowIndex),
    );

    // Check duplicate barcodes & SKUs against database
    const barcodesToCheck = newRowsAfterIntraDedup.map((r) => r.barcode).filter(Boolean) as string[];
    const existingBarcodes = new Map<string, string>();
    if (barcodesToCheck.length > 0) {
      const placeholders = barcodesToCheck.map(() => '?').join(', ');
      const existing = await ctx.db.query<{ barcode: string; name: string }>(
        `SELECT barcode, name FROM items WHERE tenant_id = ? AND branch_id = ? AND barcode IN (${placeholders}) AND barcode IS NOT NULL
         UNION
         SELECT pb.barcode, i.name FROM product_barcodes pb JOIN items i ON i.id = pb.product_id WHERE pb.tenant_id = ? AND pb.branch_id = ? AND pb.barcode IN (${placeholders})`,
        [tenantId, branchId, ...barcodesToCheck, tenantId, branchId, ...barcodesToCheck],
      );
      for (const e of existing) existingBarcodes.set(e.barcode, e.name);
    }

    const skusToCheck = newRowsAfterIntraDedup.map((r) => r.sku).filter(Boolean) as string[];
    const existingSkus = new Map<string, string>();
    if (skusToCheck.length > 0) {
      const placeholders = skusToCheck.map(() => '?').join(', ');
      const existing = await ctx.db.query<{ sku: string; name: string }>(
        `SELECT sku, name FROM items WHERE tenant_id = ? AND branch_id = ? AND lower(sku) IN (${placeholders}) AND sku IS NOT NULL`,
        [tenantId, branchId, ...skusToCheck.map((s) => s.toLowerCase())],
      );
      for (const e of existing) existingSkus.set(e.sku.toLowerCase(), e.name);
    }

    const validNewRows: ValidatedRow[] = [];
    for (const row of newRowsAfterIntraDedup) {
      if (row.barcode && existingBarcodes.has(row.barcode)) {
        const existingName = existingBarcodes.get(row.barcode);
        results.push({
          rowIndex: row._rowIndex,
          status: 'skipped',
          name: row.name,
          reason: `Barcode "${row.barcode}" already exists — used by existing product "${existingName}"`,
        });
      } else if (row.sku && existingSkus.has(row.sku.toLowerCase())) {
        const existingName = existingSkus.get(row.sku.toLowerCase());
        results.push({
          rowIndex: row._rowIndex,
          status: 'skipped',
          name: row.name,
          reason: `SKU "${row.sku}" already exists in this branch — used by existing product "${existingName}"`,
        });
      } else {
        validNewRows.push(row);
      }
    }

    if (validRestocks.length === 0 && validNewRows.length === 0) {
      // Nothing to insert — return results immediately
      const created = results.filter((r) => r.status === 'created').length;
      const restocked = results.filter((r) => r.status === 'restocked').length;
      const skipped = results.filter((r) => r.status === 'skipped').length;
      return { importId, totalRows: b.rows.length, created, restocked, skipped, results };
    }

    // ── Step 4: Validate categories & reject deleted / missing ones ─────────
    const categoryIds = [...new Set(validNewRows.map((r) => r.categoryId).filter(Boolean) as string[])];
    const categoryNames = [...new Set(validNewRows.map((r) => r.category).filter(Boolean) as string[])];

    const catById = new Map<string, { id: string; name: string; active: boolean }>();
    const catByName = new Map<string, { id: string; name: string; active: boolean }>();

    if (categoryIds.length > 0) {
      const placeholders = categoryIds.map(() => '?').join(', ');
      const cats = await ctx.db.query<{ id: string; name: string; active: boolean }>(
        `SELECT id, name, active FROM categories WHERE tenant_id = ? AND id IN (${placeholders})`,
        [tenantId, ...categoryIds],
      );
      for (const c of cats) {
        catById.set(c.id, c);
        catByName.set(c.name.toLowerCase(), c);
      }
    }

    if (categoryNames.length > 0) {
      const placeholders = categoryNames.map(() => '?').join(', ');
      const cats = await ctx.db.query<{ id: string; name: string; active: boolean }>(
        `SELECT id, name, active FROM categories WHERE tenant_id = ? AND lower(name) IN (${placeholders})`,
        [tenantId, ...categoryNames.map((c) => c.toLowerCase())],
      );
      for (const c of cats) {
        catById.set(c.id, c);
        catByName.set(c.name.toLowerCase(), c);
      }
    }

    const rowsReadyForInsert: ValidatedRow[] = [];
    for (const row of validNewRows) {
      if (row.categoryId) {
        const resolved = catById.get(row.categoryId);
        if (!resolved) {
          results.push({
            rowIndex: row._rowIndex,
            status: 'skipped',
            name: row.name,
            reason: 'Category is invalid or does not exist. Please select an active category.',
          });
          continue;
        }
        if (!resolved.active) {
          results.push({
            rowIndex: row._rowIndex,
            status: 'skipped',
            name: row.name,
            reason: `Category "${resolved.name}" has been deleted or deactivated. Please select a valid active category.`,
          });
          continue;
        }
        row.categoryId = resolved.id;
        row.category = resolved.name;
        rowsReadyForInsert.push(row);
      } else if (row.category) {
        const resolved = catByName.get(row.category.toLowerCase());
        if (resolved) {
          if (!resolved.active) {
            results.push({
              rowIndex: row._rowIndex,
              status: 'skipped',
              name: row.name,
              reason: `Category "${resolved.name}" has been deleted or deactivated. Please select a valid active category.`,
            });
            continue;
          }
          row.categoryId = resolved.id;
          row.category = resolved.name;
        } else {
          // Auto-create missing category by name
          const catName = row.category.trim();
          const newCatId = newId('cat');
          try {
            const existingCat = await ctx.db.one<{ id: string; name: string; active: boolean }>(
              'SELECT id, name, active FROM categories WHERE tenant_id = ? AND branch_id = ? AND lower(name) = lower(?)',
              [tenantId, branchId, catName],
            );
            if (existingCat) {
              row.categoryId = existingCat.id;
              row.category = existingCat.name;
              catById.set(existingCat.id, existingCat);
              catByName.set(catName.toLowerCase(), existingCat);
            } else {
              await ctx.db.exec(
                'INSERT INTO categories (id, tenant_id, branch_id, name, active) VALUES (?, ?, ?, ?, true)',
                [newCatId, tenantId, branchId, catName],
              );
              const createdCat = { id: newCatId, name: catName, active: true };
              catById.set(newCatId, createdCat);
              catByName.set(catName.toLowerCase(), createdCat);
              row.categoryId = newCatId;
              row.category = catName;
            }
          } catch {
            // ignore
          }
        }
        rowsReadyForInsert.push(row);
      } else {
        // No category provided
        rowsReadyForInsert.push(row);
      }
    }

    if (rowsReadyForInsert.length > 0) {
      const { subscription, limits, isDeveloper } = await getTenantPlanLimits(ctx);
      if (!isDeveloper && limits.maxProducts !== null) {
        const cntRow = await ctx.db.one<{ cnt: number }>(
          'SELECT count(*)::int AS cnt FROM items WHERE tenant_id = ?',
          [tenantId]
        );
        const currentProducts = Number(cntRow?.cnt ?? 0);
        if (currentProducts + rowsReadyForInsert.length > limits.maxProducts) {
          const remaining = Math.max(0, limits.maxProducts - currentProducts);
          throw forbidden(
            `Upgrade Plan: Your ${subscription.planName} plan allows up to ${limits.maxProducts.toLocaleString('en-IN')} products in the database (${currentProducts.toLocaleString('en-IN')} used, ${remaining.toLocaleString('en-IN')} slots remaining, importing ${rowsReadyForInsert.length.toLocaleString('en-IN')} new). Upgrade Plan to import more products.`,
            'PLAN_LIMIT_REACHED',
            { upgradeRequired: true, recommendedPlan: subscription.planCode === 'STANDARD' ? 'PRO' : 'PREMIUM', currentPlan: subscription.planCode, limitType: 'products', maxAllowed: limits.maxProducts, currentCount: currentProducts }
          );
        }
      }
    }

    // ── Step 5: Get warehouse location & tenant state code for tax split ───────
    let firstLocation = 'MAIN';
    const shop = await ctx.db.one<{ locations: unknown; state_code?: string; stateCode?: string }>('SELECT locations, state_code FROM tenants WHERE id = ?', [tenantId]);
    if (shop?.locations) {
      const locs = typeof shop.locations === 'string' ? JSON.parse(shop.locations) : shop.locations;
      if (Array.isArray(locs) && locs.length > 0 && typeof locs[0] === 'string' && locs[0].trim()) {
        firstLocation = locs[0].trim();
      }
    }
    const shopState = shop?.stateCode ?? shop?.state_code ?? '33';
    const supplierState = supplier
      ? (supplier.stateCode ?? supplier.state_code ?? (supplier.gstin ? supplier.gstin.slice(0, 2) : shopState))
      : shopState;
    const isIntraState = !supplier?.gstin || supplierState === shopState;

    // Fetch existing SKUs for auto-SKU generator collision avoidance (within current branch)
    const allBranchSkus = new Set(
      (await ctx.db.query<{ sku: string }>('SELECT lower(sku) as sku FROM items WHERE tenant_id = ? AND branch_id = ? AND sku IS NOT NULL', [tenantId, branchId]))
        .map((r) => r.sku)
    );
    const seenImportSkus = new Set<string>();

    // Fetch existing Barcodes for auto-barcode generator collision avoidance (within current branch)
    const allBranchBarcodes = new Set(
      (await ctx.db.query<{ barcode: string }>(
        `SELECT barcode FROM items WHERE tenant_id = ? AND branch_id = ? AND barcode IS NOT NULL AND (barcode LIKE '20%' OR length(barcode) = 13)
         UNION
         SELECT barcode FROM product_barcodes WHERE tenant_id = ? AND branch_id = ? AND (barcode_type = 'INTERNAL' OR (barcode LIKE '20%' OR length(barcode) = 13))`,
        [tenantId, branchId, tenantId, branchId],
      )).map((r) => r.barcode)
    );
    const seenImportBarcodes = new Set<string>();

    // Pre-fetch supplier replacements recorded against this supplier invoice number
    const pendingReplacements = supplierInvoiceNumber
      ? await ctx.db.query<any>(
          `SELECT srep.*, i.name AS item_name,
                  GREATEST(0, srep.total_saleable_qty_milli - COALESCE(srep.reconciled_qty_milli, 0)) AS remaining_reconcilable_qty_milli
           FROM supplier_replacements srep
           JOIN items i ON i.id = srep.replacement_item_id AND i.tenant_id = srep.tenant_id
           WHERE srep.tenant_id = ?
             AND UPPER(TRIM(srep.supplier_invoice_no)) = ?
             AND (srep.total_saleable_qty_milli - COALESCE(srep.reconciled_qty_milli, 0)) > 0
           ORDER BY srep.created_at ASC`,
          [tenantId, supplierInvoiceNumber],
        )
      : [];

    const reconcileReplacementsForProduct = async (
      q: any,
      args: {
        itemId: string;
        itemName: string;
        availableStockMilli: number;
        explicitReconciledMilli?: number | null;
        explicitReplacementId?: string | null;
      },
    ): Promise<{ effectiveStockMilli: number; reconciledReplacementMilli: number }> => {
      if (args.availableStockMilli <= 0) {
        return { effectiveStockMilli: args.availableStockMilli, reconciledReplacementMilli: 0 };
      }

      if (args.explicitReconciledMilli && args.explicitReconciledMilli > 0) {
        const deducted = Math.min(args.availableStockMilli, args.explicitReconciledMilli);
        if (args.explicitReplacementId && deducted > 0) {
          await q.exec(
            `UPDATE supplier_replacements
             SET reconciled_qty_milli = COALESCE(reconciled_qty_milli, 0) + ?,
                 import_batch_id = COALESCE(?, import_batch_id),
                 reconciled_at = now(),
                 updated_at = now()
             WHERE id = ? AND tenant_id = ?`,
            [deducted, importId, args.explicitReplacementId, tenantId],
          );
        }
        return {
          effectiveStockMilli: Math.max(0, args.availableStockMilli - deducted),
          reconciledReplacementMilli: deducted,
        };
      }

      if (!pendingReplacements.length) {
        return { effectiveStockMilli: args.availableStockMilli, reconciledReplacementMilli: 0 };
      }

      const rowKey = normalizeTempProductKey(args.itemName);
      let remainingMilli = args.availableStockMilli;
      let totalDeductedMilli = 0;

      for (const rep of pendingReplacements) {
        if (remainingMilli <= 0) break;
        const repRemMilli = Number(rep._remainingRecMilli ?? rep.remainingReconcilableQtyMilli ?? rep.remaining_reconcilable_qty_milli ?? 0);
        if (repRemMilli <= 0) continue;

        const idMatches = Boolean(args.itemId && (rep.replacementItemId ?? rep.replacement_item_id) === args.itemId);
        const repKey = normalizeTempProductKey(rep.itemName || rep.item_name || '');
        const nameMatches = Boolean(repKey && rowKey && (repKey === rowKey || rowKey.includes(repKey) || repKey.includes(rowKey)));
        if (!idMatches && !nameMatches) continue;

        const matchMilli = Math.min(remainingMilli, repRemMilli);
        rep._remainingRecMilli = repRemMilli - matchMilli;
        remainingMilli -= matchMilli;
        totalDeductedMilli += matchMilli;

        await q.exec(
          `UPDATE supplier_replacements
           SET reconciled_qty_milli = COALESCE(reconciled_qty_milli, 0) + ?,
               import_batch_id = COALESCE(?, import_batch_id),
               reconciled_at = now(),
               updated_at = now()
           WHERE id = ? AND tenant_id = ?`,
          [matchMilli, importId, rep.id, tenantId],
        );
      }

      return {
        effectiveStockMilli: Math.max(0, args.availableStockMilli - totalDeductedMilli),
        reconciledReplacementMilli: totalDeductedMilli,
      };
    };

    // ── Step 6: Atomic transaction for all restocks and new products ──────────
    let created = 0;
    let restocked = 0;
    let skipped = results.filter((r) => r.status === 'skipped').length;
    let barcodesSaved = 0;
    let totalReconciledCount = 0;
    let totalReconciledQtyMilli = 0;
    let purchaseId: string | null = null;
    let purchaseNumber: string | null = null;

    await ctx.db.tx(async (q) => {
      // Lock ALL unreconciled temporary non-inventory sales matching Supplier Inv # inside the transaction
      const pendingTempSales = supplierInvoiceNumber
        ? await q.query<any>(
            `SELECT * FROM temporary_product_sales
             WHERE tenant_id = ?
               AND upper(trim(supplier_invoice_number)) = ?
               AND reconciliation_status != 'reconciled'
             ORDER BY created_at ASC
             FOR UPDATE`,
            [tenantId, supplierInvoiceNumber],
          )
        : [];
      // 1. Create missing categories if not already existing or deleted
      for (const row of rowsReadyForInsert) {
        if (row.category && !catByName.has(row.category.toLowerCase())) {
          const existingCat = await q.one<{ id: string; name: string; active: boolean }>(
            'SELECT id, name, active FROM categories WHERE tenant_id = ? AND branch_id = ? AND lower(name) = lower(?)',
            [tenantId, branchId, row.category],
          );
          if (existingCat) {
            catByName.set(row.category.toLowerCase(), { id: existingCat.id, name: existingCat.name, active: true });
          } else {
            const catId = newId('cat');
            await q.exec(
              'INSERT INTO categories (id, tenant_id, branch_id, name, active) VALUES (?, ?, ?, ?, true)',
              [catId, tenantId, branchId, row.category],
            );
            catByName.set(row.category.toLowerCase(), { id: catId, name: row.category, active: true });
          }
        }
      }

      // ── Step 6.1: Initialize Purchase record for inward stock & restock shipments ──
      const hasIncomingStock = validRestocks.some((r) => (r.openingQtyMilli ?? 0) > 0) ||
        rowsReadyForInsert.some((r) => (r.openingQtyMilli ?? 0) > 0);

      if (hasIncomingStock && ((supplierId && supplier) || supplierInvoiceNumber)) {
        purchaseId = newId('pur');
        const seriesRow = await q.one<{ assignedNo?: number; assigned_no?: number }>(
          `INSERT INTO number_series (tenant_id, branch_id, series, next_no)
           VALUES (?, ?, 'PUR', 2)
           ON CONFLICT (tenant_id, branch_id, series) DO UPDATE SET next_no = number_series.next_no + 1
           RETURNING (next_no - 1) AS assigned_no`,
          [tenantId, branchId],
        );
        const seqNo = Number(seriesRow?.assignedNo ?? seriesRow?.assigned_no ?? 1);
        purchaseNumber = `PUR-${1000 + seqNo}`;
        const purBillRef = supplierInvoiceNumber || importId;
        const purchaseNote = supplier
          ? `Bulk import from ${supplier.name} (${purBillRef})`
          : `Bulk Excel import (${purBillRef})`;

        await q.exec(
          `INSERT INTO purchases (
            id, tenant_id, branch_id, supplier_id, purchase_number, bill_no, supplier_invoice_number,
            supplier_invoice_date, purchase_date, bdate, status,
            subtotal_minor, discount_minor, taxable_minor, tax_minor,
            cgst_minor, sgst_minor, igst_minor, itc_minor,
            other_charges_minor, other_charges_gst_minor, other_charges_gst_bp,
            round_off_minor, total_minor, paid_minor, balance_minor,
            note, created_by, idempotency_key, created_at
          ) VALUES (
            ?, ?, ?, ?, ?, ?, ?,
            ?, ?, ?, 'posted',
            0, 0, 0, 0,
            0, 0, 0, 0,
            0, 0, 0,
            0, 0, 0, 0,
            ?, ?, ?, now()
          )`,
          [
            purchaseId, tenantId, branchId, supplier ? supplierId : null, purchaseNumber, purBillRef, purBillRef,
            effectiveSupplierInvoiceDate, effectivePurchaseDate, effectivePurchaseDate,
            purchaseNote, ctx.user!.id, importId,
          ],
        );
      }

      let purchaseSubtotal = 0;
      let purchaseTaxable = 0;
      let purchaseTax = 0;
      let purchaseCgst = 0;
      let purchaseSgst = 0;
      let purchaseIgst = 0;
      let purchaseTotal = 0;
      let purchaseLinesCount = 0;
      const insertedPurchaseLines: Array<{ id: string; lineSubtotal: number }> = [];

      // 2. Process Restocks
      for (const row of validRestocks) {
        const itemId = row.matchedItemId!;
        await q.exec('SAVEPOINT sp_bulk_restock');
        try {
          // If incoming stock > 0, record inventory stock-in movement and purchase line
          if ((row.openingQtyMilli ?? 0) > 0) {
            const qtyMilli = row.openingQtyMilli!;
            const costMinor = row.costMinor ?? 0;
            const taxRateBp = row.taxRateBp ?? 500;
            const lineRawTotal = Math.round((costMinor * qtyMilli) / 1000);
            let lineTaxable = lineRawTotal;
            let lineTax = 0;
            let lineTotal = lineRawTotal;
            let lineUnitCostMinor = costMinor;
            if (taxRateBp > 0) {
              if (row.taxInclusive) {
                lineTotal = lineRawTotal;
                lineTaxable = Math.round((lineTotal * 10000) / (10000 + taxRateBp));
                lineTax = Math.max(0, lineTotal - lineTaxable);
                lineUnitCostMinor = Math.round((costMinor * 10000) / (10000 + taxRateBp));
              } else {
                lineTaxable = lineRawTotal;
                lineTax = Math.round((lineTaxable * taxRateBp) / 10000);
                lineTotal = lineTaxable + lineTax;
              }
            }
            const lineCgst = isIntraState ? Math.round(lineTax / 2) : 0;
            const lineSgst = isIntraState ? lineTax - lineCgst : 0;
            const lineIgst = isIntraState ? 0 : lineTax;

            let lineId: string | null = null;
            if (purchaseId) {
              lineId = newId('prl');
              await q.exec(
                `INSERT INTO purchase_lines (
                  id, tenant_id, branch_id, purchase_id, item_id, name, hsn, unit,
                  qty_milli, billed_qty_milli, received_qty_milli,
                  cost_minor, discount_minor, tax_rate_bp,
                  taxable_minor, tax_minor, cgst_minor, sgst_minor, igst_minor, total_minor
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
                [
                  lineId, tenantId, branchId, purchaseId, itemId, row.name, row.hsn || null, row.unit || 'pcs',
                  qtyMilli, qtyMilli, qtyMilli,
                  lineUnitCostMinor, taxRateBp,
                  lineTaxable, lineTax, lineCgst, lineSgst, lineIgst, lineTotal,
                ],
              );
              purchaseSubtotal += lineTaxable;
              purchaseTaxable += lineTaxable;
              purchaseTax += lineTax;
              purchaseCgst += lineCgst;
              purchaseSgst += lineSgst;
              purchaseIgst += lineIgst;
              purchaseTotal += lineTotal;
              purchaseLinesCount++;
              insertedPurchaseLines.push({ id: lineId, lineSubtotal: lineTaxable });
            }

            const rec = await reconcilePendingTempSalesForInward(q, {
              tenantId,
              purchaseId,
              pendingTempSales,
              input: {
                itemId,
                productName: row.name,
                importedQtyMilli: qtyMilli,
                explicitTempSaleIds: row.explicitTempSaleIds ?? undefined,
              },
            });
            totalReconciledCount += rec.reconciledCount;
            totalReconciledQtyMilli += rec.totalDeductedMilli;

            const repRec = await reconcileReplacementsForProduct(q, {
              itemId,
              itemName: row.name,
              availableStockMilli: rec.effectiveStockMilli,
              explicitReconciledMilli: row.reconciledReplacementQtyMilli,
              explicitReplacementId: row.replacementId,
            });

            if (repRec.effectiveStockMilli > 0) {
              const supplierNote = supplier ? `Supplier: ${supplier.name}` : 'Direct bulk import';
              const notesParts: string[] = [];
              if (rec.totalDeductedMilli > 0) {
                notesParts.push(`Reconciled ${(rec.totalDeductedMilli / 1000).toFixed(3).replace(/\.?0+$/, '')} from pending temp sales`);
              }
              if (repRec.reconciledReplacementMilli > 0) {
                notesParts.push(`Deducted ${(repRec.reconciledReplacementMilli / 1000).toFixed(3).replace(/\.?0+$/, '')} already received via supplier replacement`);
              }
              const recNote = notesParts.length > 0 ? `${supplierNote} (${notesParts.join('; ')})` : supplierNote;
              await q.exec(
                `INSERT INTO stock_moves (id, tenant_id, branch_id, item_id, location, qty_milli, kind, ref_type, ref_id, ref_line_id, unit_cost_minor, reason, notes, bdate, user_id)
                 VALUES (?, ?, ?, ?, ?, ?, 'purchase', 'purchase', ?, ?, ?, 'Bulk import restock shipment', ?, ?, ?)`,
                [newId('sm'), tenantId, branchId, itemId, firstLocation, repRec.effectiveStockMilli, purchaseId || importId, lineId, costMinor, recNote, effectivePurchaseDate, ctx.user!.id],
              );
            }
          }

          const matchedItemInfo = existingMatchedItems.get(itemId);

          // Synchronize SKU: use provided SKU, or retain existing, or generate short SKU if missing
          let finalRestockSku = row.sku && row.sku.trim() ? row.sku.trim() : (matchedItemInfo?.sku || null);
          if (!finalRestockSku) {
            finalRestockSku = generateUniqueShortSku(row.name, allBranchSkus, seenImportSkus);
          }
          if (finalRestockSku) {
            allBranchSkus.add(finalRestockSku.toLowerCase());
            seenImportSkus.add(finalRestockSku);
          }

          const finalRestockHsn = row.hsn && row.hsn.trim() ? row.hsn.trim() : (matchedItemInfo?.hsn || null);
          const finalRestockCategory = row.category && row.category.trim() ? row.category.trim() : null;
          const finalRestockImageUrl = row.imageUrl && row.imageUrl.trim() ? row.imageUrl.trim() : null;

          // Always persist product metadata (SKU, HSN, Category, Image) and preserve existing preferred supplier
          await q.exec(
            `UPDATE items
             SET sku = COALESCE(NULLIF(?, ''), sku),
                 hsn = COALESCE(NULLIF(?, ''), hsn),
                 category = COALESCE(NULLIF(?, ''), category),
                 image_url = COALESCE(NULLIF(?, ''), image_url),
                 preferred_supplier_id = COALESCE(preferred_supplier_id, ?),
                 reorder_milli = COALESCE(?, reorder_milli),
                 updated_at = now()
             WHERE id = ? AND tenant_id = ?`,
            [finalRestockSku, finalRestockHsn, finalRestockCategory, finalRestockImageUrl, supplierId, row.reorderMilli ?? null, itemId, tenantId],
          );

          // If price updates requested, update product pricing
          if (row.updatePrices) {
            await q.exec(
              `UPDATE items
               SET price_minor = ?, cost_minor = ?, tax_rate_bp = ?, tax_inclusive = false, updated_at = now()
               WHERE id = ? AND tenant_id = ?`,
              [row.priceMinor, row.costMinor ?? 0, row.taxRateBp ?? 500, itemId, tenantId],
            );
          }

          // matchedItemInfo already fetched above
          const oldPrimaryBarcode = matchedItemInfo?.barcode ? matchedItemInfo.barcode.trim() : null;
          const oldPrimaryBarcodeType = matchedItemInfo?.barcode_type || 'INTERNAL';
          const newBarcodeTrim = row.barcode ? row.barcode.trim() : null;

          // If row specifies a barcode or explicitly cleared, update primary barcode on items table
          if (newBarcodeTrim !== oldPrimaryBarcode) {
            if (newBarcodeTrim) {
              const conflictItem = await q.one<{ id: string; name: string }>(
                'SELECT id, name FROM items WHERE tenant_id = ? AND branch_id = ? AND barcode = ? AND id <> ?',
                [tenantId, branchId, newBarcodeTrim, itemId],
              );
              if (!conflictItem) {
                const bType = row.barcodeType || (newBarcodeTrim.startsWith('20') && newBarcodeTrim.length === 13 ? 'INTERNAL' : 'MANUFACTURER');
                await q.exec(
                  'UPDATE items SET barcode = ?, barcode_type = ?, updated_at = now() WHERE id = ? AND tenant_id = ?',
                  [newBarcodeTrim, bType, itemId, tenantId],
                );
              }
            } else if (row.barcode === null || row.barcode === '') {
              await q.exec(
                'UPDATE items SET barcode = NULL, updated_at = now() WHERE id = ? AND tenant_id = ?',
                [itemId, tenantId],
              );
            }

            // If the old barcode was in product_barcodes, remove unless retained in additionalBarcodes
            if (oldPrimaryBarcode && oldPrimaryBarcode !== newBarcodeTrim) {
              const keepInAdditional = (row.additionalBarcodes || []).some(
                (ab) => ab.barcode && ab.barcode.trim() === oldPrimaryBarcode,
              );
              if (!keepInAdditional) {
                await q.exec(
                  'DELETE FROM product_barcodes WHERE tenant_id = ? AND branch_id = ? AND product_id = ? AND barcode = ?',
                  [tenantId, branchId, itemId, oldPrimaryBarcode],
                );
              }
            }
          }

          // Register new barcode in product_barcodes table
          if (newBarcodeTrim) {
            const existingBc = await q.one<{ id: string; productId?: string; product_id?: string; barcodeType?: string; barcode_type?: string }>(
              'SELECT id, product_id, barcode_type FROM product_barcodes WHERE tenant_id = ? AND (branch_id = ? OR branch_id IS NULL) AND barcode = ?',
              [tenantId, branchId, newBarcodeTrim],
            );
            const defaultType = newBarcodeTrim.startsWith('20') && newBarcodeTrim.length === 13 ? 'INTERNAL' : 'MANUFACTURER';
            if (!existingBc) {
              const bType = row.barcodeType || defaultType;
              await q.exec(
                `INSERT INTO product_barcodes (id, tenant_id, branch_id, product_id, barcode, barcode_type)
                 VALUES (?, ?, ?, ?, ?, ?)`,
                [newId('bc'), tenantId, branchId, itemId, newBarcodeTrim, bType],
              );
              await q.exec(
                'UPDATE items SET barcode_type = ? WHERE id = ? AND tenant_id = ?',
                [bType, itemId, tenantId],
              );
              barcodesSaved++;
            } else {
              const exProductId = existingBc.productId || existingBc.product_id;
              const exBarcodeType = existingBc.barcodeType || existingBc.barcode_type || defaultType;
              if (exProductId !== itemId) {
                const bType = row.barcodeType || exBarcodeType;
                await q.exec(
                  'UPDATE product_barcodes SET product_id = ?, barcode_type = ? WHERE id = ?',
                  [itemId, bType, existingBc.id],
                );
                await q.exec(
                  'UPDATE items SET barcode_type = ? WHERE id = ? AND tenant_id = ?',
                  [bType, itemId, tenantId],
                );
              } else {
                // Existing barcode already belongs to this product.
                // PRESERVE the existing barcode_type! Do NOT convert existing IBC into MBC during restocking!
                const preservedType = (newBarcodeTrim === oldPrimaryBarcode)
                  ? exBarcodeType
                  : (row.barcodeType || exBarcodeType);
                await q.exec(
                  'UPDATE product_barcodes SET barcode_type = ? WHERE id = ?',
                  [preservedType, existingBc.id],
                );
                await q.exec(
                  'UPDATE items SET barcode_type = ? WHERE id = ? AND tenant_id = ?',
                  [preservedType, itemId, tenantId],
                );
              }
            }
          }

          if (row.additionalBarcodes && row.additionalBarcodes.length > 0) {
            for (const ab of row.additionalBarcodes) {
              const abTrim = ab.barcode.trim();
              if (abTrim && abTrim !== row.barcode?.trim()) {
                const existingAb = await q.one<{ id: string; productId: string }>(
                  'SELECT id, product_id FROM product_barcodes WHERE tenant_id = ? AND branch_id = ? AND barcode = ?',
                  [tenantId, branchId, abTrim],
                );
                if (!existingAb) {
                  const abType = ab.barcodeType || (abTrim.startsWith('20') && abTrim.length === 13 ? 'INTERNAL' : 'MANUFACTURER');
                  await q.exec(
                    `INSERT INTO product_barcodes (id, tenant_id, branch_id, product_id, barcode, barcode_type)
                     VALUES (?, ?, ?, ?, ?, ?)`,
                    [newId('bc'), tenantId, branchId, itemId, abTrim, abType],
                  );
                  barcodesSaved++;
                }
              }
            }
          }

          results.push({ rowIndex: row._rowIndex, status: 'restocked', name: row.name, itemId });
          restocked++;
        } catch (err: any) {
          await q.exec('ROLLBACK TO SAVEPOINT sp_bulk_restock');
          console.error('RESTOCK TX ERROR:', err);
          results.push({
            rowIndex: row._rowIndex,
            status: 'skipped',
            name: row.name,
            reason: `Restock failed: ${err.message || 'database error'}`,
          });
          skipped++;
        }
      }

      // 3. Process New Products
      for (const row of rowsReadyForInsert) {
        const id = newId('i');
        // Ensure compact short SKU
        const finalSku = row.sku ? row.sku.trim() : generateUniqueShortSku(row.name, allBranchSkus, seenImportSkus);
        allBranchSkus.add(finalSku.toLowerCase());

        // Ensure Barcode (manufacturer if given, or generate internal EAN-13)
        let finalBarcode = row.barcode ? row.barcode.trim() : null;
        let barcodeType: 'INTERNAL' | 'MANUFACTURER' = row.barcodeType || 'MANUFACTURER';
        if (!finalBarcode) {
          finalBarcode = generateUniqueInternalBarcode(allBranchBarcodes, seenImportBarcodes);
          seenImportBarcodes.add(finalBarcode);
          barcodeType = 'INTERNAL';
        } else if (!row.barcodeType) {
          barcodeType = finalBarcode.startsWith('20') && finalBarcode.length === 13 ? 'INTERNAL' : 'MANUFACTURER';
          seenImportBarcodes.add(finalBarcode);
        } else {
          seenImportBarcodes.add(finalBarcode);
        }

        await q.exec('SAVEPOINT sp_bulk_row');
        try {
          const hasOpeningStock = (row.openingQtyMilli ?? 0) > 0;
          const initialActive = hasOpeningStock;
          const initialDeactivationReason = hasOpeningStock ? null : 'out_of_stock';

          // Insert item with preferred supplier
          await q.exec(
            `INSERT INTO items (
              id, tenant_id, branch_id, name, sku, barcode, barcode_type, hsn, unit, category,
              price_minor, cost_minor, tax_rate_bp, tax_inclusive, track_stock,
              reorder_milli, preferred_supplier_id, favorite, custom, active, deactivation_reason, image_url
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, true, ?, ?, false, '{}'::jsonb, ?, ?, ?)`,
            [
              id, tenantId, branchId, row.name, finalSku, finalBarcode, finalBarcode ? barcodeType : 'INTERNAL', row.hsn || null,
              row.unit || 'pcs', row.category || null,
              row.priceMinor, row.costMinor ?? 0, row.taxRateBp ?? 500, false,
              row.reorderMilli ?? 0,
              supplierId, initialActive, initialDeactivationReason, row.imageUrl || null,
            ],
          );

          // Insert into product_barcodes table (if barcode mapping fails, rolls back item creation)
          if (finalBarcode) {
            const existingPb = await q.one<{ id: string }>(
              'SELECT id FROM product_barcodes WHERE tenant_id = ? AND branch_id = ? AND barcode = ?',
              [tenantId, branchId, finalBarcode],
            );
            if (existingPb) {
              await q.exec(
                'UPDATE product_barcodes SET product_id = ?, barcode_type = ? WHERE id = ?',
                [id, barcodeType, existingPb.id],
              );
            } else {
              await q.exec(
                `INSERT INTO product_barcodes (id, tenant_id, branch_id, product_id, barcode, barcode_type)
                 VALUES (?, ?, ?, ?, ?, ?)`,
                [newId('bc'), tenantId, branchId, id, finalBarcode, barcodeType],
              );
            }
            barcodesSaved++;
          }

          if (row.additionalBarcodes && row.additionalBarcodes.length > 0) {
            for (const ab of row.additionalBarcodes) {
              const abTrim = ab.barcode.trim();
              if (abTrim && abTrim !== finalBarcode) {
                const abType = ab.barcodeType || (abTrim.startsWith('20') && abTrim.length === 13 ? 'INTERNAL' : 'MANUFACTURER');
                const existingAb = await q.one<{ id: string }>(
                  'SELECT id FROM product_barcodes WHERE tenant_id = ? AND branch_id = ? AND barcode = ?',
                  [tenantId, branchId, abTrim],
                );
                if (!existingAb) {
                  await q.exec(
                    `INSERT INTO product_barcodes (id, tenant_id, branch_id, product_id, barcode, barcode_type)
                     VALUES (?, ?, ?, ?, ?, ?)`,
                    [newId('bc'), tenantId, branchId, id, abTrim, abType],
                  );
                  barcodesSaved++;
                }
                seenImportBarcodes.add(abTrim);
              }
            }
          }

          // Record opening stock if provided and record purchase line
          if ((row.openingQtyMilli ?? 0) > 0) {
            const qtyMilli = row.openingQtyMilli!;
            const costMinor = row.costMinor ?? 0;
            const taxRateBp = row.taxRateBp ?? 500;
            const lineRawTotal = Math.round((costMinor * qtyMilli) / 1000);
            let lineTaxable = lineRawTotal;
            let lineTax = 0;
            let lineTotal = lineRawTotal;
            let lineUnitCostMinor = costMinor;
            if (taxRateBp > 0) {
              if (row.taxInclusive) {
                lineTotal = lineRawTotal;
                lineTaxable = Math.round((lineTotal * 10000) / (10000 + taxRateBp));
                lineTax = Math.max(0, lineTotal - lineTaxable);
                lineUnitCostMinor = Math.round((costMinor * 10000) / (10000 + taxRateBp));
              } else {
                lineTaxable = lineRawTotal;
                lineTax = Math.round((lineTaxable * taxRateBp) / 10000);
                lineTotal = lineTaxable + lineTax;
              }
            }
            const lineCgst = isIntraState ? Math.round(lineTax / 2) : 0;
            const lineSgst = isIntraState ? lineTax - lineCgst : 0;
            const lineIgst = isIntraState ? 0 : lineTax;

            let lineId: string | null = null;
            if (purchaseId) {
              lineId = newId('prl');
              await q.exec(
                `INSERT INTO purchase_lines (
                  id, tenant_id, branch_id, purchase_id, item_id, name, hsn, unit,
                  qty_milli, billed_qty_milli, received_qty_milli,
                  cost_minor, discount_minor, tax_rate_bp,
                  taxable_minor, tax_minor, cgst_minor, sgst_minor, igst_minor, total_minor
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
                [
                  lineId, tenantId, branchId, purchaseId, id, row.name, row.hsn || null, row.unit || 'pcs',
                  qtyMilli, qtyMilli, qtyMilli,
                  lineUnitCostMinor, taxRateBp,
                  lineTaxable, lineTax, lineCgst, lineSgst, lineIgst, lineTotal,
                ],
              );
              purchaseSubtotal += lineTaxable;
              purchaseTaxable += lineTaxable;
              purchaseTax += lineTax;
              purchaseCgst += lineCgst;
              purchaseSgst += lineSgst;
              purchaseIgst += lineIgst;
              purchaseTotal += lineTotal;
              purchaseLinesCount++;
              insertedPurchaseLines.push({ id: lineId, lineSubtotal: lineTaxable });
            }

            const rec = await reconcilePendingTempSalesForInward(q, {
              tenantId,
              purchaseId,
              pendingTempSales,
              input: {
                itemId: id,
                productName: row.name,
                importedQtyMilli: qtyMilli,
                explicitTempSaleIds: row.explicitTempSaleIds ?? undefined,
              },
            });
            totalReconciledCount += rec.reconciledCount;
            totalReconciledQtyMilli += rec.totalDeductedMilli;

            const repRec = await reconcileReplacementsForProduct(q, {
              itemId: id,
              itemName: row.name,
              availableStockMilli: rec.effectiveStockMilli,
              explicitReconciledMilli: row.reconciledReplacementQtyMilli,
              explicitReplacementId: row.replacementId,
            });

            if (repRec.effectiveStockMilli > 0) {
              const supplierNote = supplier ? `Supplier: ${supplier.name}` : 'Direct bulk import';
              const notesParts: string[] = [];
              if (rec.totalDeductedMilli > 0) {
                notesParts.push(`Reconciled ${(rec.totalDeductedMilli / 1000).toFixed(3).replace(/\.?0+$/, '')} from pending temp sales`);
              }
              if (repRec.reconciledReplacementMilli > 0) {
                notesParts.push(`Deducted ${(repRec.reconciledReplacementMilli / 1000).toFixed(3).replace(/\.?0+$/, '')} already received via supplier replacement`);
              }
              const recNote = notesParts.length > 0 ? `${supplierNote} (${notesParts.join('; ')})` : supplierNote;
              await q.exec(
                `INSERT INTO stock_moves (id, tenant_id, branch_id, item_id, location, qty_milli, kind, ref_type, ref_id, ref_line_id, unit_cost_minor, reason, notes, bdate, user_id)
                 VALUES (?, ?, ?, ?, ?, ?, 'opening', 'purchase', ?, ?, ?, 'Bulk import opening stock', ?, ?, ?)`,
                [newId('sm'), tenantId, branchId, id, firstLocation, repRec.effectiveStockMilli, purchaseId || importId, lineId, costMinor, recNote, effectivePurchaseDate, ctx.user!.id],
              );
            } else if (qtyMilli > 0) {
              await syncItemStockStatus(q, tenantId, id);
            }
          }

          await q.exec('RELEASE SAVEPOINT sp_bulk_row');
          results.push({ rowIndex: row._rowIndex, status: 'created', name: row.name, itemId: id });
          created++;
        } catch (err: any) {
          await q.exec('ROLLBACK TO SAVEPOINT sp_bulk_row');
          console.error(`[bulk-import] Insertion failed for row ${row._rowIndex} (${row.name}):`, err?.message || err);
          results.push({
            rowIndex: row._rowIndex,
            status: 'skipped',
            name: row.name,
            reason: err?.code === '23505'
              ? 'Product code or barcode conflict occurred during insertion'
              : (err?.message || 'Insertion failed'),
          });
          skipped++;
        }
      }

      // Finalize purchase totals if lines were recorded (with optional header GST apportionment)
      if (purchaseId) {
        if (purchaseLinesCount > 0) {
          let finalTax = purchaseTax;
          let finalCgst = purchaseCgst;
          let finalSgst = purchaseSgst;
          let finalIgst = purchaseIgst;
          let finalTotal = purchaseTotal;
          let finalItc = purchaseTax;

          if (gstAmountMinor > 0 && (purchaseTax === 0 || Math.abs(gstAmountMinor - purchaseTax) > 5)) {
            finalTax = gstAmountMinor;
            finalCgst = isIntraState ? Math.round(gstAmountMinor / 2) : 0;
            finalSgst = isIntraState ? gstAmountMinor - finalCgst : 0;
            finalIgst = isIntraState ? 0 : gstAmountMinor;
            finalItc = gstAmountMinor;
            finalTotal = purchaseTaxable + gstAmountMinor;

            const totalBasis = insertedPurchaseLines.reduce((acc, l) => acc + l.lineSubtotal, 0);
            let distributedTax = 0;
            for (let idx = 0; idx < insertedPurchaseLines.length; idx++) {
              const pl = insertedPurchaseLines[idx];
              const isLast = idx === insertedPurchaseLines.length - 1;
              const lineGst = isLast
                ? Math.max(0, gstAmountMinor - distributedTax)
                : (totalBasis > 0
                    ? Math.round((gstAmountMinor * pl.lineSubtotal) / totalBasis)
                    : Math.round(gstAmountMinor / insertedPurchaseLines.length));
              distributedTax += lineGst;
              const lCgst = isIntraState ? Math.round(lineGst / 2) : 0;
              const lSgst = isIntraState ? lineGst - lCgst : 0;
              const lIgst = isIntraState ? 0 : lineGst;
              await q.exec(
                `UPDATE purchase_lines
                 SET tax_minor = ?, cgst_minor = ?, sgst_minor = ?, igst_minor = ?, total_minor = taxable_minor + ?
                 WHERE id = ?`,
                [lineGst, lCgst, lSgst, lIgst, lineGst, pl.id],
              );
            }
          }

          await q.exec(
            `UPDATE purchases
             SET subtotal_minor = ?, taxable_minor = ?, tax_minor = ?,
                 cgst_minor = ?, sgst_minor = ?, igst_minor = ?, itc_minor = ?, total_minor = ?, balance_minor = ?
             WHERE id = ?`,
            [purchaseSubtotal, purchaseTaxable, finalTax, finalCgst, finalSgst, finalIgst, finalItc, finalTotal, finalTotal, purchaseId],
          );
        } else {
          await q.exec('DELETE FROM purchases WHERE id = ?', [purchaseId]);
          purchaseId = null;
          purchaseNumber = null;
        }
      }

      // Synchronize product active status for all affected products
      const allAffectedItemIds = results
        .filter((r) => r.itemId && (r.status === 'created' || r.status === 'restocked'))
        .map((r) => r.itemId) as string[];
      if (allAffectedItemIds.length > 0) {
        await syncItemStockStatus(q, tenantId, allAffectedItemIds, branchId);
      }

      // 4. Record in imports table
      const totalSkipped = b.rows.length - (created + restocked);
      await q.exec(
        `INSERT INTO imports (id, tenant_id, kind, total_rows, accepted, rejected, status, created_by)
         VALUES (?, ?, 'items', ?, ?, ?, 'committed', ?)`,
        [importId, tenantId, b.rows.length, created + restocked, totalSkipped, ctx.user!.id],
      );

      // 5. Audit log
      await audit(q, ctx, {
        action: 'item.bulk_import',
        entity: 'item',
        entityId: importId,
        detail: {
          importId,
          purchaseId,
          purchaseNumber,
          supplierId: supplierId || null,
          supplierName: supplier?.name || null,
          supplierInvoiceNumber,
          gstAmountMinor,
          purchaseDate: effectivePurchaseDate,
          reconciledCount: totalReconciledCount,
          reconciledQty: Number((totalReconciledQtyMilli / 1000).toFixed(3)),
          totalRows: b.rows.length,
          created,
          restocked,
          skipped: totalSkipped,
          barcodesSaved,
        },
      });
    });

    skipped = results.filter((r) => r.status === 'skipped').length;
    results.sort((a, b) => a.rowIndex - b.rowIndex);

    return {
      importId,
      purchaseId,
      purchaseNumber,
      supplierId: supplierId || null,
      supplierName: supplier?.name || null,
      supplierInvoiceNumber,
      reconciledCount: totalReconciledCount,
      reconciledQty: Number((totalReconciledQtyMilli / 1000).toFixed(3)),
      totalRows: b.rows.length,
      created,
      restocked,
      skipped,
      barcodesSaved,
      results,
    };
  });
}
