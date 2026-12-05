import { requireFeature, requirePerm } from '../auth.ts';
import { bad, notFound, FileResponse, V, type Router } from '../http.ts';
import { newId } from '../security.ts';
import { audit } from '../audit.ts';
import { j } from '../db/index.ts';
import {
  extractTextFromInvoice,
  parseInvoiceMetadata,
  detectTableColumns,
  parseLineItems,
  parsePurchaseInvoiceOcr,
  enrichWithCatalog,
  generateTemplateExcel,
  isValidProductRow,
  type ColumnMapping,
  type ExtractedProductItem,
} from '../services/supplierInvoiceParser.ts';
import { extractTextWithGoogleVision } from '../services/googleVisionOcrService.ts';
import { parseImportNumeric } from '../../../shared/bulkImport.ts';

export function registerSupplierInvoices(r: Router): void {
  // ── 1. EXTRACT INVOICE DATA (PDF / OCR) ──────────────────────────────────────
  r.post('/api/supplier-invoices/extract', requireFeature('photo_to_excel'), requirePerm('items.view'), async (ctx) => {
    const b = ctx.body || {};
    const tenantId = ctx.user!.tenantId;

    const fileName = V.str(b.fileName, 'File name', { required: true, max: 255 });
    if (typeof b.fileData !== 'string' || !b.fileData.trim()) {
      throw bad('File data is required', 'VALIDATION', { field: 'fileData' });
    }
    const fileData = b.fileData.trim();
    const mimeType = typeof b.mimeType === 'string' ? b.mimeType : undefined;
    const supplierId = typeof b.supplierId === 'string' ? b.supplierId : undefined;

    // Decode base64 buffer
    let buffer: Buffer;
    try {
      // Strip potential data URL prefix: "data:application/pdf;base64,..."
      const cleanData = fileData.replace(/^data:[^;]+;base64,/, '');
      buffer = Buffer.from(cleanData, 'base64');
    } catch {
      throw bad('Invalid base64 file data provided', 'INVALID_FILE_DATA');
    }

    if (buffer.byteLength === 0) {
      throw bad('Uploaded file is empty (0 bytes)', 'EMPTY_FILE');
    }

    // Check for saved supplier mapping if supplierId was chosen
    let savedMapping: any = null;
    if (supplierId) {
      savedMapping = await ctx.db.one(
        'SELECT * FROM supplier_invoice_mappings WHERE tenant_id = ? AND supplier_id = ? LIMIT 1',
        [tenantId, supplierId]
      );
    }

    const isPlainTextUpload = Boolean(mimeType?.startsWith('text/') || fileName.toLowerCase().endsWith('.txt'));
    let text = '';
    let pages = 1;
    let isOcr = false;
    let tableData: string[][] | undefined;
    let sparseText: string | undefined;
    let visionResult: Awaited<ReturnType<typeof extractTextWithGoogleVision>> | null = null;

    if (!isPlainTextUpload) {
      try {
        visionResult = await extractTextWithGoogleVision({
          buffer,
          fileName,
          mimeType,
          languageHints: ['en'],
          cacheScope: tenantId,
          maxPdfPages: 15,
        });
        text = visionResult.rawText;
        sparseText = visionResult.layoutLines.join('\n');
        pages = visionResult.pages;
        isOcr = true;
      } catch (visionErr: any) {
        // Fallback to local engine only if Google Vision is not configured on the server
        if (visionErr?.code === 'OCR_NOT_CONFIGURED' || visionErr?.code === 'OCR_INVALID_CREDENTIALS') {
          const localRes = await extractTextFromInvoice(buffer, fileName, mimeType);
          text = localRes.text;
          pages = localRes.pages;
          isOcr = localRes.isOcr;
          tableData = localRes.tableData;
          sparseText = localRes.sparseText;
        } else {
          throw visionErr;
        }
      }
    } else {
      const localRes = await extractTextFromInvoice(buffer, fileName, mimeType);
      text = localRes.text;
      pages = localRes.pages;
      isOcr = localRes.isOcr;
      tableData = localRes.tableData;
      sparseText = localRes.sparseText;
    }

    if (!text || text.trim().length === 0) {
      throw bad(
        'Unable to recognize text in this invoice. The document may be blurry, blank, or protected. Please try a clearer scan or enter details manually.',
        'OCR_EMPTY'
      );
    }

    // Parse metadata (Supplier name, GSTIN, Inv No, Date, Total)
    const metadata = parseInvoiceMetadata(text, sparseText);
    const supplierRows = visionResult
      ? await ctx.db.query<{ id: string; name: string; phone?: string | null; email?: string | null; gstin?: string | null; address?: string | null; stateCode?: string | null }>(
        `SELECT id, name, phone, email, gstin, address, state_code as "stateCode"
           FROM parties
           WHERE tenant_id = ? AND type = 'supplier' AND active = true`,
        [tenantId],
      )
      : [];
    const visionParsed = visionResult ? parsePurchaseInvoiceOcr(visionResult, supplierRows, []) : null;
    if (visionParsed) {
      if (visionParsed.supplier.name) metadata.supplierName = visionParsed.supplier.name;
      if (visionParsed.supplier.gstin) metadata.supplierGstin = visionParsed.supplier.gstin;
      if (visionParsed.invoice.invoiceNumber) metadata.invoiceNumber = visionParsed.invoice.invoiceNumber;
      if (visionParsed.invoice.invoiceDate || visionParsed.invoice.rawInvoiceDate) {
        metadata.invoiceDate = visionParsed.invoice.invoiceDate || visionParsed.invoice.rawInvoiceDate;
      }
      if (visionParsed.summary.grandTotal !== null) metadata.totalAmount = visionParsed.summary.grandTotal;
      if (visionParsed.summary.subtotal !== null) metadata.subtotalAmount = visionParsed.summary.subtotal;
      if (visionParsed.summary.cgstAmount !== null) metadata.cgstAmount = visionParsed.summary.cgstAmount;
      if (visionParsed.summary.sgstAmount !== null) metadata.sgstAmount = visionParsed.summary.sgstAmount;
      if (visionParsed.summary.igstAmount !== null) metadata.igstAmount = visionParsed.summary.igstAmount;
    }

    // If no saved mapping by supplierId, attempt match by extracted GSTIN or Name
    if (!savedMapping && metadata.supplierGstin) {
      savedMapping = await ctx.db.one(
        'SELECT * FROM supplier_invoice_mappings WHERE tenant_id = ? AND lower(supplier_gstin) = lower(?) LIMIT 1',
        [tenantId, metadata.supplierGstin]
      );
    }
    if (!savedMapping && metadata.supplierName) {
      savedMapping = await ctx.db.one(
        'SELECT * FROM supplier_invoice_mappings WHERE tenant_id = ? AND lower(supplier_name) = lower(?) LIMIT 1',
        [tenantId, metadata.supplierName]
      );
    }

    const lines = (visionResult?.layoutLines?.length ? visionResult.layoutLines : text.split(/\r?\n/))
      .map((l) => l.trim())
      .filter(Boolean);

    // Detect columns and map headers
    const initialMapping: ColumnMapping = savedMapping?.mapping
      ? (typeof savedMapping.mapping === 'string' ? JSON.parse(savedMapping.mapping) : savedMapping.mapping)
      : undefined;

    const { headers, columnMap, dataLines } = detectTableColumns(lines, initialMapping);

    // Parse product items: use multi-layout Vision parser when no custom saved mapping overrides it
    let rawProducts: ExtractedProductItem[] = [];
    if (!savedMapping && visionParsed && visionParsed.items.length > 0) {
      rawProducts = visionParsed.items.map((item, idx) => {
        const qty = item.quantity !== null && item.quantity > 0 ? item.quantity : 1;
        const gstPct = item.gstRate !== null ? item.gstRate : 0;
        const unitCostIncl =
          item.totalAmount !== null && item.totalAmount > 0 && qty > 0
            ? (item.totalAmount / qty).toFixed(2)
            : item.purchasePrice !== null
              ? (item.purchasePrice * (1 + gstPct / 100)).toFixed(2)
              : '';
        return {
          id: item.rowId || `inv-item-${idx + 1}`,
          name: [item.productName, item.description, item.sizeVariant].filter(Boolean).join(' ').replace(/\s+-\s+/g, ' - ').trim(),
          uom: item.unit || 'pcs',
          sellingPrice: item.sellingPrice !== null ? item.sellingPrice.toFixed(2) : '',
          costPrice: unitCostIncl,
          hsn: item.hsn || '',
          gstRate: `${gstPct}%`,
          priceInclusive: 'Yes',
          openingStock: Number.isInteger(qty) ? String(qty) : String(qty),
          rawRate: item.purchasePrice !== null ? String(item.purchasePrice) : '',
          rawQty: item.quantity !== null ? String(item.quantity) : '',
          rawDiscount: item.discountAmount !== null ? String(item.discountAmount) : '',
          rawTotal: item.totalAmount !== null ? String(item.totalAmount) : '',
          confidence: item.uncertainFields.filter((f) => f !== 'matchedItemId').length === 0 ? 'high' : 'medium',
          flags: item.uncertainFields.includes('purchasePrice') ? ['Cost Price uncertain'] : [],
        };
      });
    } else {
      rawProducts = parseLineItems(dataLines, columnMap, headers, sparseText, tableData);
      if (rawProducts.length === 0 && tableData && tableData.length > 1) {
        const tableLines = tableData.map((row) => row.join('\t'));
        const colDet = detectTableColumns(tableLines, initialMapping);
        rawProducts = parseLineItems(colDet.dataLines, colDet.columnMap, colDet.headers, sparseText, tableData);
      }
    }

    rawProducts = rawProducts.filter(isValidProductRow);

    // Cross-reference existing items in catalog to fill Selling Price
    const catalogRows = await ctx.db.query<{
      name: string;
      sku: string;
      barcode: string;
      hsn: string;
      spMinor: number;
      costMinor: number;
    }>(
      'SELECT name, sku, barcode, hsn, price_minor as "spMinor", cost_minor as "costMinor" FROM items WHERE tenant_id = ? AND active = true',
      [tenantId]
    );

    const enrichedProducts = enrichWithCatalog(rawProducts, catalogRows);

    // Calculate sum of extracted item costs & line item tax (Cost Price is inclusive of GST)
    let calculatedTotalCost = 0;
    let calculatedItemTax = 0;
    for (const p of enrichedProducts) {
      const cp = parseImportNumeric(p.costPrice) || 0;
      const qty = parseImportNumeric(p.openingStock) || 0;
      const gstNum = parseImportNumeric(p.gstRate ? p.gstRate.replace('%', '') : null);
      const rateBp = gstNum !== null ? Math.round(gstNum * 100) : 500;
      if (cp > 0 && qty > 0) {
        const lineCost = cp * qty;
        calculatedTotalCost += lineCost;
        const lineTaxable = rateBp > 0 ? lineCost / (1 + rateBp / 10000) : lineCost;
        calculatedItemTax += lineCost - lineTaxable;
      }
    }

    const invoiceTaxSummary = (metadata.cgstAmount ?? 0) + (metadata.sgstAmount ?? 0) + (metadata.igstAmount ?? 0);
    if (invoiceTaxSummary > 0 && Math.abs(invoiceTaxSummary - calculatedItemTax) > 1.5) {
      metadata.discrepancyWarning = `Tax discrepancy: Calculated item tax (₹${calculatedItemTax.toFixed(2)}) differs from invoice tax summary (₹${invoiceTaxSummary.toFixed(2)}) by ₹${Math.abs(invoiceTaxSummary - calculatedItemTax).toFixed(2)}. Please verify.`;
    } else if (metadata.totalAmount && Math.abs(metadata.totalAmount - calculatedTotalCost) > 1.5) {
      metadata.discrepancyWarning = `Total discrepancy: Calculated items total (₹${calculatedTotalCost.toFixed(2)}) differs from invoice grand total (₹${metadata.totalAmount.toFixed(2)}) by ₹${Math.abs(metadata.totalAmount - calculatedTotalCost).toFixed(2)}. Please verify.`;
    }

    await audit(ctx.db, ctx, {
      action: 'extract_supplier_invoice',
      entity: 'supplier_invoices',
      entityId: metadata.invoiceNumber || fileName,
      detail: { fileName, pages, isOcr, itemCount: enrichedProducts.length },
    });

    return {
      ok: true,
      metadata,
      headers,
      detectedColumns: headers,
      columnMap,
      savedMapping: savedMapping
        ? {
          id: savedMapping.id,
          supplierId: savedMapping.supplier_id,
          supplierName: savedMapping.supplier_name,
          supplierGstin: savedMapping.supplier_gstin,
          mapping: typeof savedMapping.mapping === 'string' ? JSON.parse(savedMapping.mapping) : savedMapping.mapping,
        }
        : null,
      pageCount: pages,
      isOcr,
      products: enrichedProducts,
      calculatedTotalCost: Math.round(calculatedTotalCost * 100) / 100,
      dataLinesPreview: dataLines.slice(0, 100),
    };
  });

  // ── 2. REPARSE WITH UPDATED COLUMN MAPPING ──────────────────────────────────
  r.post('/api/supplier-invoices/reparse', requireFeature('photo_to_excel'), requirePerm('items.view'), async (ctx) => {
    const b = ctx.body || {};
    const tenantId = ctx.user!.tenantId;

    const dataLines = Array.isArray(b.dataLines) ? (b.dataLines as string[]) : [];
    const headers = Array.isArray(b.headers) ? (b.headers as string[]) : [];
    const columnMap = (b.columnMap || {}) as ColumnMapping;

    if (!dataLines.length) {
      throw bad('No data lines provided to reparse', 'NO_DATA');
    }

    const rawProducts = parseLineItems(dataLines, columnMap, headers);

    const catalogRows = await ctx.db.query<{
      name: string;
      sku: string;
      barcode: string;
      hsn: string;
      spMinor: number;
      costMinor: number;
    }>(
      'SELECT name, sku, barcode, hsn, price_minor as "spMinor", cost_minor as "costMinor" FROM items WHERE tenant_id = ? AND active = true',
      [tenantId]
    );

    const enrichedProducts = enrichWithCatalog(rawProducts, catalogRows);

    let calculatedTotalCost = 0;
    for (const p of enrichedProducts) {
      const cp = parseImportNumeric(p.costPrice) || 0;
      const qty = parseImportNumeric(p.openingStock) || 0;
      if (cp > 0 && qty > 0) {
        calculatedTotalCost += cp * qty;
      }
    }

    return {
      ok: true,
      products: enrichedProducts,
      calculatedTotalCost: Math.round(calculatedTotalCost * 100) / 100,
      columnMap,
    };
  });

  // ── 3. GET SAVED SUPPLIER MAPPINGS ──────────────────────────────────────────
  r.get('/api/supplier-invoices/mappings', requireFeature('photo_to_excel'), requirePerm('items.view'), async (ctx) => {
    const tenantId = ctx.user!.tenantId;

    const mappings = await ctx.db.query(
      `SELECT id, supplier_id as "supplierId", supplier_name as "supplierName",
              supplier_gstin as "supplierGstin", mapping, header_sample as "headerSample",
              created_at as "createdAt", updated_at as "updatedAt"
       FROM supplier_invoice_mappings
       WHERE tenant_id = ?
       ORDER BY supplier_name ASC`,
      [tenantId]
    );

    return {
      ok: true,
      mappings: mappings.map((m: any) => ({
        ...m,
        mapping: typeof m.mapping === 'string' ? JSON.parse(m.mapping) : m.mapping,
      })),
    };
  });

  // ── 4. SAVE / UPDATE SUPPLIER MAPPING ───────────────────────────────────────
  r.post('/api/supplier-invoices/mappings', requireFeature('photo_to_excel'), requirePerm('items.write'), async (ctx) => {
    const b = ctx.body || {};
    const tenantId = ctx.user!.tenantId;

    const supplierName = V.str(b.supplierName, 'Supplier name', { required: true });
    const supplierGstin = typeof b.supplierGstin === 'string' ? b.supplierGstin.trim().toUpperCase() : null;
    const supplierId = typeof b.supplierId === 'string' ? b.supplierId.trim() : null;
    const mapping = (b.mapping && typeof b.mapping === 'object') ? b.mapping : {};
    const headerSample = Array.isArray(b.headerSample) ? b.headerSample : [];

    // Check if mapping for this supplier already exists
    let existing: any = null;
    if (b.id) {
      existing = await ctx.db.one(
        'SELECT id FROM supplier_invoice_mappings WHERE tenant_id = ? AND id = ?',
        [tenantId, b.id]
      );
    }
    if (!existing && supplierId) {
      existing = await ctx.db.one(
        'SELECT id FROM supplier_invoice_mappings WHERE tenant_id = ? AND supplier_id = ?',
        [tenantId, supplierId]
      );
    }
    if (!existing && supplierGstin) {
      existing = await ctx.db.one(
        'SELECT id FROM supplier_invoice_mappings WHERE tenant_id = ? AND lower(supplier_gstin) = lower(?)',
        [tenantId, supplierGstin]
      );
    }

    if (existing) {
      await ctx.db.exec(
        `UPDATE supplier_invoice_mappings
         SET supplier_name = ?, supplier_gstin = ?, supplier_id = ?, mapping = ?::jsonb,
             header_sample = ?, updated_at = now()
         WHERE tenant_id = ? AND id = ?`,
        [supplierName, supplierGstin, supplierId, j(mapping), headerSample, tenantId, existing.id]
      );
      return { ok: true, id: existing.id, updated: true };
    }

    const id = newId('sim');
    await ctx.db.exec(
      `INSERT INTO supplier_invoice_mappings
       (id, tenant_id, supplier_id, supplier_name, supplier_gstin, mapping, header_sample, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?::jsonb, ?, now(), now())`,
      [id, tenantId, supplierId, supplierName, supplierGstin, j(mapping), headerSample]
    );

    return { ok: true, id, created: true };
  });

  // ── 5. DELETE SUPPLIER MAPPING ──────────────────────────────────────────────
  r.delete('/api/supplier-invoices/mappings/:id', requireFeature('photo_to_excel'), requirePerm('items.write'), async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const id = ctx.params.id;

    const count = await ctx.db.exec(
      'DELETE FROM supplier_invoice_mappings WHERE tenant_id = ? AND id = ?',
      [tenantId, id]
    );

    if (count === 0) {
      throw notFound('Supplier mapping');
    }

    return { ok: true, deleted: true };
  });

  // ── 6. EXPORT EXACT 8-COLUMN EXCEL TEMPLATE (ExcelJS) ───────────────────────
  r.post('/api/supplier-invoices/export-excel', requireFeature('photo_to_excel'), requirePerm('items.view'), async (ctx) => {
    const b = ctx.body || {};
    const products: ExtractedProductItem[] = Array.isArray(b.products) ? b.products : [];

    if (products.length === 0) {
      throw bad('No products provided for Excel export', 'EMPTY_PRODUCTS');
    }

    const invoiceMeta = b.invoiceMeta && typeof b.invoiceMeta === 'object' ? {
      supplierName: typeof b.invoiceMeta.supplierName === 'string' ? b.invoiceMeta.supplierName.trim() : null,
      supplierGstin: typeof b.invoiceMeta.supplierGstin === 'string' ? b.invoiceMeta.supplierGstin.trim().toUpperCase() : null,
      invoiceNumber: typeof b.invoiceMeta.invoiceNumber === 'string' ? b.invoiceMeta.invoiceNumber.trim() : (typeof b.invoiceNumber === 'string' ? b.invoiceNumber.trim() : null),
      invoiceDate: typeof b.invoiceMeta.invoiceDate === 'string' ? b.invoiceMeta.invoiceDate.trim() : null,
      gstAmount: typeof b.invoiceMeta.gstAmount === 'number' && Number.isFinite(b.invoiceMeta.gstAmount) ? b.invoiceMeta.gstAmount : null,
      subtotalAmount: typeof b.invoiceMeta.subtotalAmount === 'number' && Number.isFinite(b.invoiceMeta.subtotalAmount) ? b.invoiceMeta.subtotalAmount : null,
      totalAmount: typeof b.invoiceMeta.totalAmount === 'number' && Number.isFinite(b.invoiceMeta.totalAmount) ? b.invoiceMeta.totalAmount : null,
    } : null;

    const buffer = await generateTemplateExcel(products, invoiceMeta);

    const invoiceNum = (b.invoiceNumber || 'INV').replace(/[^\w-]/g, '_');
    const dateStr = new Date().toISOString().slice(0, 10);
    const filename = `Supplier_Product_Import_${invoiceNum}_${dateStr}.xlsx`;

    return new FileResponse(
      buffer,
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      filename
    );
  });
}
