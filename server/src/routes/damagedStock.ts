import { requirePerm } from '../auth.ts';
import { audit } from '../audit.ts';
import { ensureDefaultBranchId, resolveBranchScope, resolveWriteBranchId } from '../branchScope.ts';
import type { Queryable } from '../db/index.ts';
import { bad, notFound, V, type Router } from '../http.ts';
import { newId } from '../security.ts';
import { syncItemStockStatus } from '../services/stockStatus.ts';
import { generateUniqueInternalBarcode, generateUniqueShortSku } from '../../../shared/bulkImport.ts';

async function getNextSeriesNumber(
  q: Queryable,
  tenantId: string,
  branchId: string,
  series: string,
  prefix: string,
  startOffset = 1000,
): Promise<string> {
  const seriesRow = await q.one<any>(
    `INSERT INTO number_series (tenant_id, branch_id, series, next_no)
     VALUES (?, ?, ?, 2)
     ON CONFLICT (tenant_id, branch_id, series) DO UPDATE SET next_no = number_series.next_no + 1
     RETURNING (next_no - 1) AS assigned_no`,
    [tenantId, branchId, series],
  );
  const seqNo = Number(seriesRow?.assignedNo ?? seriesRow?.assigned_no ?? 1);
  return `${prefix}-${startOffset + seqNo}`;
}

function parseCustom(raw: unknown): Record<string, any> {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) || {};
    } catch {
      return {};
    }
  }
  return typeof raw === 'object' ? (raw as Record<string, any>) : {};
}

export function registerDamagedStock(r: Router): void {
  // ==========================================
  // 1. DAMAGED & DEFECTIVE STOCK ENDPOINTS
  // ==========================================

  // GET /api/inventory/damaged-stock
  r.get('/api/inventory/damaged-stock', requirePerm('stock.view'), async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const scope = await resolveBranchScope(ctx);
    const branchFilter = (!scope.isSuperAdminAll && scope.branchId) ? ' AND ds.branch_id = ?' : '';
    const branchParams = (!scope.isSuperAdminAll && scope.branchId) ? [scope.branchId] : [];

    const status = ctx.query?.status as string | undefined;
    const classification = ctx.query?.classification as string | undefined;
    const supplierId = ctx.query?.supplierId as string | undefined;
    const search = (ctx.query?.search as string | undefined)?.trim();
    const from = ctx.query?.from as string | undefined;
    const to = ctx.query?.to as string | undefined;

    let sql = `
      SELECT
        ds.*,
        i.name AS current_item_name,
        i.sku AS current_sku,
        i.barcode AS current_barcode,
        p.name AS supplier_name,
        u.name AS reporter_name,
        pur.purchase_number AS original_purchase_number,
        sr.return_number AS supplier_return_number,
        sr.return_date AS supplier_return_date,
        sr.dispatch_date,
        sr.dispatch_ref,
        srep.replacement_number,
        srep.received_date AS replacement_received_date
      FROM damaged_stock ds
      LEFT JOIN items i ON i.id = ds.item_id AND i.tenant_id = ds.tenant_id
      LEFT JOIN parties p ON p.id = ds.supplier_id AND p.tenant_id = ds.tenant_id
      LEFT JOIN users u ON u.id = ds.reported_by AND u.tenant_id = ds.tenant_id
      LEFT JOIN purchases pur ON pur.id = ds.purchase_id AND pur.tenant_id = ds.tenant_id
      LEFT JOIN LATERAL (
        SELECT sr_sub.return_number, sr_sub.return_date, sr_sub.dispatch_date, sr_sub.dispatch_ref
        FROM supplier_return_lines srl_sub
        JOIN supplier_returns sr_sub ON sr_sub.id = srl_sub.return_id AND sr_sub.tenant_id = srl_sub.tenant_id
        WHERE srl_sub.damaged_stock_id = ds.id
        ORDER BY sr_sub.created_at DESC LIMIT 1
      ) sr ON true
      LEFT JOIN LATERAL (
        SELECT srep_sub.replacement_number, srep_sub.received_date
        FROM supplier_return_lines srl_sub2
        JOIN supplier_replacements srep_sub ON srep_sub.return_line_id = srl_sub2.id AND srep_sub.tenant_id = srl_sub2.tenant_id
        WHERE srl_sub2.damaged_stock_id = ds.id
        ORDER BY srep_sub.created_at DESC LIMIT 1
      ) srep ON true
      WHERE ds.tenant_id = ? ${branchFilter}
    `;
    const params: unknown[] = [tenantId, ...branchParams];

    if (status) {
      sql += ' AND ds.status = ?';
      params.push(status);
    }
    if (classification) {
      sql += ' AND ds.classification = ?';
      params.push(classification);
    }
    if (supplierId) {
      sql += ' AND ds.supplier_id = ?';
      params.push(supplierId);
    }
    if (search) {
      sql += ` AND (
        lower(ds.damage_number) LIKE ? OR
        lower(COALESCE(ds.item_name, i.name, '')) LIKE ? OR
        lower(COALESCE(ds.sku, '')) LIKE ? OR
        lower(COALESCE(ds.barcode, '')) LIKE ? OR
        lower(COALESCE(ds.roll_no, '')) LIKE ? OR
        lower(COALESCE(ds.batch_no, '')) LIKE ?
      )`;
      const wild = `%${search.toLowerCase()}%`;
      params.push(wild, wild, wild, wild, wild, wild);
    }
    if (from) {
      sql += ' AND ds.damage_date >= ?';
      params.push(from);
    }
    if (to) {
      sql += ' AND ds.damage_date <= ?';
      params.push(to);
    }

    sql += ' ORDER BY ds.created_at DESC LIMIT 200';

    const rows = await ctx.db.query(sql, params);
    return { damagedStock: rows };
  });

  // GET /api/inventory/damaged-stock/stats
  r.get('/api/inventory/damaged-stock/stats', requirePerm('stock.view'), async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const scope = await resolveBranchScope(ctx);
    const branchFilter = (!scope.isSuperAdminAll && scope.branchId) ? ' AND branch_id = ?' : '';
    const branchParams = (!scope.isSuperAdminAll && scope.branchId) ? [scope.branchId] : [];

    const stats = await ctx.db.one<any>(
      `SELECT
        COUNT(*) FILTER (WHERE status = 'DAMAGED')::int AS damaged_count,
        COALESCE(SUM(qty_milli) FILTER (WHERE status = 'DAMAGED'), 0)::bigint AS damaged_qty_milli,

        COUNT(*) FILTER (WHERE status = 'DEFECTIVE')::int AS defective_count,
        COALESCE(SUM(qty_milli) FILTER (WHERE status = 'DEFECTIVE'), 0)::bigint AS defective_qty_milli,

        COUNT(*) FILTER (WHERE status = 'RETURN_PENDING')::int AS return_pending_count,
        COALESCE(SUM(qty_milli) FILTER (WHERE status = 'RETURN_PENDING'), 0)::bigint AS return_pending_qty_milli,

        COUNT(*) FILTER (WHERE status = 'SENT_TO_SUPPLIER')::int AS sent_to_supplier_count,
        COALESCE(SUM(qty_milli) FILTER (WHERE status = 'SENT_TO_SUPPLIER'), 0)::bigint AS sent_to_supplier_qty_milli,

        COUNT(*) FILTER (WHERE status = 'REPLACEMENT_PENDING')::int AS replacement_pending_count,
        COALESCE(SUM(qty_milli) FILTER (WHERE status = 'REPLACEMENT_PENDING'), 0)::bigint AS replacement_pending_qty_milli,

        COUNT(*) FILTER (WHERE status = 'SCRAPPED')::int AS scrapped_count,
        COALESCE(SUM(qty_milli) FILTER (WHERE status = 'SCRAPPED'), 0)::bigint AS scrapped_qty_milli,

        COUNT(*) FILTER (WHERE status = 'RESOLVED')::int AS resolved_count,
        COALESCE(SUM(qty_milli) FILTER (WHERE status = 'RESOLVED'), 0)::bigint AS resolved_qty_milli,

        COUNT(*)::int AS total_records
      FROM damaged_stock
      WHERE tenant_id = ? ${branchFilter}`,
      [tenantId, ...branchParams],
    );

    return { stats: stats || {} };
  });

  // POST /api/inventory/damaged-stock (Manual Quarantine from Warehouse Stock)
  r.post('/api/inventory/damaged-stock', requirePerm('stock.adjust'), async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const b = ctx.body ?? {};

    const itemId = V.str(b.itemId, 'Item ID');
    const classification = b.classification === 'DEFECTIVE' ? 'DEFECTIVE' : 'DAMAGED';
    const damageReason = V.str(b.damageReason, 'Damage / Defect Reason', { max: 100 });
    const customReason = V.optStr(b.customReason, 'Custom Reason', 255);
    const notes = V.optStr(b.notes, 'Notes', 500);
    const rollNo = V.optStr(b.rollNo, 'Roll Number', 100);
    const batchNo = V.optStr(b.batchNo, 'Batch Number', 100);
    const size = V.optStr(b.size, 'Size', 50);
    const colour = V.optStr(b.colour, 'Colour', 50);
    const design = V.optStr(b.design, 'Design', 100);
    const fabricType = V.optStr(b.fabricType, 'Fabric Type', 100);
    const purchaseId = V.optStr(b.purchaseId, 'Purchase ID', 64);
    const supplierId = V.optStr(b.supplierId, 'Supplier ID', 64);
    const damageDate = V.optStr(b.damageDate, 'Damage Date', 20) || new Date().toISOString().slice(0, 10);
    const photoUrl = V.optStr(b.photoUrl, 'Photo URL', 500);

    let qtyMilli: number;
    if (b.qtyMilli !== undefined) {
      qtyMilli = V.int(b.qtyMilli, 'Damage quantity (milli-units)', { min: 1 });
    } else {
      const units = Number(b.qty ?? b.quantity ?? 1);
      if (isNaN(units) || units <= 0) throw bad('Quantity must be greater than zero.');
      qtyMilli = Math.round(units * 1000);
    }

    const writeBranchFallback = await resolveWriteBranchId(ctx);

    return ctx.db.tx(async (q) => {
      const item = await q.one<any>(
        `SELECT id, branch_id, name, sku, barcode, category, unit, price_minor, cost_minor, preferred_supplier_id, custom
         FROM items
         WHERE id = ? AND tenant_id = ? FOR UPDATE`,
        [itemId, tenantId],
      );
      if (!item) throw notFound('Item');

      const branchId = item.branchId ?? item.branch_id ?? writeBranchFallback ?? (await ensureDefaultBranchId(q, tenantId));
      const itemCostMinor = Number(item.costMinor ?? item.cost_minor ?? 0);
      const itemSellingMinor = Number(item.priceMinor ?? item.price_minor ?? 0);
      const itemCustom = parseCustom(item.custom);
      const unit = b.unit || item.unit || 'pcs';

      const stockRow = await q.one<any>(
        `SELECT COALESCE(SUM(qty_milli), 0)::bigint AS current_stock_milli
         FROM stock_moves
         WHERE item_id = ? AND tenant_id = ? AND branch_id = ? AND location NOT IN ('DAMAGED', 'DEFECTIVE')`,
        [itemId, tenantId, branchId],
      );
      const currentStockMilli = Number(stockRow?.currentStockMilli ?? stockRow?.current_stock_milli ?? 0);

      if (currentStockMilli < qtyMilli) {
        throw bad(
          `Insufficient saleable stock. Current available: ${(currentStockMilli / 1000).toFixed(2)} ${unit}, requested: ${(qtyMilli / 1000).toFixed(2)} ${unit}.`,
          'INSUFFICIENT_STOCK',
        );
      }

      const damageNumber = await getNextSeriesNumber(q, tenantId, branchId, 'DMG', 'DMG', 1000);
      const damageId = newId('dmg');
      const moveId = newId('sm');
      const now = new Date().toISOString();

      const resolvedSupplierId = supplierId || item.preferredSupplierId || item.preferred_supplier_id || null;

      await q.exec(
        `INSERT INTO damaged_stock (
          id, tenant_id, branch_id, damage_number, item_id, item_name,
          category, sku, barcode, qty_milli, unit, cost_price_minor, selling_price_minor,
          roll_no, batch_no, size, colour, design, fabric_type, purchase_id, supplier_id,
          damage_date, damage_reason, custom_reason, notes, photo_url,
          status, classification, reported_by, created_at, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?
        )`,
        [
          damageId, tenantId, branchId, damageNumber, itemId, item.name,
          item.category || null, item.sku || null, item.barcode || null, qtyMilli, unit, itemCostMinor, itemSellingMinor,
          rollNo || null, batchNo || null,
          size || itemCustom.size || null,
          colour || itemCustom.colour || null,
          design || itemCustom.design || null,
          fabricType || itemCustom.fabricType || null,
          purchaseId || null, resolvedSupplierId,
          damageDate, damageReason, customReason || null, notes || null, photoUrl || null,
          classification, classification, ctx.user!.id, now, now,
        ],
      );

      await q.exec(
        `INSERT INTO stock_moves (
          id, tenant_id, branch_id, item_id, location, qty_milli, kind,
          ref_type, ref_id, unit_cost_minor, reason, notes, user_id, bdate, created_at
        ) VALUES (
          ?, ?, ?, ?, 'MAIN', ?, 'adjust',
          'damaged_stock', ?, ?, ?, ?, ?, ?, ?
        )`,
        [
          moveId, tenantId, branchId, itemId, -qtyMilli,
          damageId, itemCostMinor, damageReason,
          `Damaged Stock ${damageNumber}: ${damageReason}${notes ? ' - ' + notes : ''}`,
          ctx.user!.id, damageDate, now,
        ],
      );

      await syncItemStockStatus(q, tenantId, [itemId], branchId);

      await audit(q, ctx, {
        action: 'stock.damaged',
        entity: 'damaged_stock',
        entityId: damageId,
        detail: { damageNumber, itemId, qtyMilli, classification, damageReason },
      });

      const created = await q.one('SELECT * FROM damaged_stock WHERE id = ?', [damageId]);
      return { success: true, damagedStock: created };
    });
  });

  // POST /api/inventory/damaged-stock/:id/scrap (Write-off)
  r.post('/api/inventory/damaged-stock/:id/scrap', requirePerm('stock.adjust'), async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const id = ctx.params.id;
    const reason = V.optStr(ctx.body?.reason, 'Scrap reason', 255) || 'Written off / Scrapped';

    return ctx.db.tx(async (q) => {
      const existing = await q.one<any>(
        'SELECT id, status, damage_number, item_id, branch_id FROM damaged_stock WHERE id = ? AND tenant_id = ? FOR UPDATE',
        [id, tenantId],
      );
      if (!existing) throw notFound('Damaged stock record');
      if (existing.status === 'SCRAPPED' || existing.status === 'RESOLVED') {
        throw bad(`Cannot scrap record with status "${existing.status}".`);
      }

      await q.exec(
        `UPDATE damaged_stock
         SET status = 'SCRAPPED',
             resolution_notes = ?,
             resolved_at = now(),
             notes = COALESCE(notes || E'\\n', '') || ?,
             updated_at = now()
         WHERE id = ? AND tenant_id = ?`,
        [reason, `[Scrapped on ${new Date().toLocaleDateString()}]: ${reason}`, id, tenantId],
      );

      const dmgNum = existing.damageNumber ?? existing.damage_number;
      await audit(q, ctx, {
        action: 'stock.scrapped',
        entity: 'damaged_stock',
        entityId: id,
        detail: { damageNumber: dmgNum, reason },
      });

      return { success: true, message: `Damaged stock ${dmgNum} successfully written off.` };
    });
  });

  // ==========================================
  // 2. SUPPLIER RETURNS ENDPOINTS
  // ==========================================

  // GET /api/inventory/supplier-returns
  r.get('/api/inventory/supplier-returns', requirePerm('stock.view'), async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const scope = await resolveBranchScope(ctx);
    const branchFilter = (!scope.isSuperAdminAll && scope.branchId) ? ' AND sr.branch_id = ?' : '';
    const branchParams = (!scope.isSuperAdminAll && scope.branchId) ? [scope.branchId] : [];

    const status = ctx.query?.status as string | undefined;
    const supplierId = ctx.query?.supplierId as string | undefined;
    const search = (ctx.query?.search as string | undefined)?.trim();

    let sql = `
      SELECT
        sr.*,
        p.name AS supplier_name,
        p.gstin AS supplier_gstin,
        p.phone AS supplier_phone,
        u.name AS creator_name,
        app.name AS approver_name,
        pur.purchase_number AS original_purchase_number,
        (SELECT srep.received_date FROM supplier_replacements srep WHERE srep.return_id = sr.id ORDER BY srep.created_at DESC LIMIT 1) AS replacement_received_date,
        (SELECT srep.replacement_number FROM supplier_replacements srep WHERE srep.return_id = sr.id ORDER BY srep.created_at DESC LIMIT 1) AS replacement_number
      FROM supplier_returns sr
      LEFT JOIN parties p ON p.id = sr.supplier_id AND p.tenant_id = sr.tenant_id
      LEFT JOIN users u ON u.id = sr.created_by AND u.tenant_id = sr.tenant_id
      LEFT JOIN users app ON app.id = sr.approved_by AND app.tenant_id = sr.tenant_id
      LEFT JOIN purchases pur ON pur.id = sr.purchase_id AND pur.tenant_id = sr.tenant_id
      WHERE sr.tenant_id = ? ${branchFilter}
    `;
    const params: unknown[] = [tenantId, ...branchParams];

    if (status) {
      sql += ' AND sr.status = ?';
      params.push(status);
    }
    if (supplierId) {
      sql += ' AND sr.supplier_id = ?';
      params.push(supplierId);
    }
    if (search) {
      sql += ` AND (
        lower(sr.return_number) LIKE ? OR
        lower(COALESCE(p.name, '')) LIKE ? OR
        lower(COALESCE(sr.dispatch_ref, '')) LIKE ? OR
        EXISTS (
          SELECT 1 FROM supplier_return_lines srl_s
          WHERE srl_s.return_id = sr.id
            AND (
              lower(srl_s.item_name) LIKE ? OR
              lower(COALESCE(srl_s.sku, '')) LIKE ? OR
              lower(COALESCE(srl_s.roll_no, '')) LIKE ? OR
              lower(COALESCE(srl_s.batch_no, '')) LIKE ?
            )
        )
      )`;
      const wild = `%${search.toLowerCase()}%`;
      params.push(wild, wild, wild, wild, wild, wild, wild);
    }

    sql += ' ORDER BY sr.created_at DESC LIMIT 200';
    const returns = await ctx.db.query<any>(sql, params);

    if (returns.length === 0) {
      return { supplierReturns: [] };
    }

    const retIds = returns.map((ret: any) => ret.id);
    const lines = await ctx.db.query<any>(
      `SELECT
        srl.*,
        ds.damage_number,
        ds.damage_date AS customer_return_date
       FROM supplier_return_lines srl
       LEFT JOIN damaged_stock ds ON ds.id = srl.damaged_stock_id AND ds.tenant_id = srl.tenant_id
       WHERE srl.tenant_id = ? AND srl.return_id IN (${retIds.map(() => '?').join(', ')})
       ORDER BY srl.created_at ASC`,
      [tenantId, ...retIds],
    );

    const linesByRet = new Map<string, any[]>();
    for (const l of lines) {
      const rid = l.returnId ?? l.return_id;
      if (!linesByRet.has(rid)) linesByRet.set(rid, []);
      linesByRet.get(rid)!.push(l);
    }

    const hydrated = returns.map((ret: any) => {
      const retLines = linesByRet.get(ret.id) || [];
      return {
        ...ret,
        damage_number: retLines[0]?.damageNumber ?? retLines[0]?.damage_number ?? null,
        customer_return_date: retLines[0]?.customerReturnDate ?? retLines[0]?.customer_return_date ?? null,
        lines: retLines,
      };
    });

    return { supplierReturns: hydrated };
  });

  // POST /api/inventory/supplier-returns
  r.post('/api/inventory/supplier-returns', requirePerm('stock.adjust'), async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const b = ctx.body ?? {};

    const supplierId = V.str(b.supplierId, 'Supplier ID');
    const purchaseId = V.optStr(b.purchaseId, 'Purchase ID', 64);
    const returnType = V.oneOf(
      String(b.returnType || 'REPLACEMENT').toUpperCase(),
      'Return Type',
      ['REPLACEMENT', 'REFUND', 'CREDIT_NOTE', 'SCRAP'] as const,
      'REPLACEMENT',
    );
    const returnDate = V.optStr(b.returnDate, 'Return Date', 20) || new Date().toISOString().slice(0, 10);
    const notes = V.optStr(b.notes, 'Notes', 500);
    const lines = V.arr(b.lines, 'Return lines', { min: 1 });

    const writeBranchId = await resolveWriteBranchId(ctx);

    return ctx.db.tx(async (q) => {
      const supplier = await q.one<any>(
        'SELECT id, name FROM parties WHERE id = ? AND tenant_id = ?',
        [supplierId, tenantId],
      );
      if (!supplier) throw notFound('Supplier');

      const branchId = writeBranchId || (await ensureDefaultBranchId(q, tenantId)) || 'MAIN';
      const returnNumber = await getNextSeriesNumber(q, tenantId, branchId, 'SR', 'SR', 1000);
      const returnId = newId('sr');
      const now = new Date().toISOString();

      let totalItems = 0;
      let totalQtyMilli = 0;
      const processedLines: any[] = [];

      for (const l of lines) {
        const itemId = V.str(l.itemId || l.item_id, 'Item ID in line');
        const damagedStockId = V.optStr(l.damagedStockId || l.damaged_stock_id, 'Damaged Stock ID', 64);
        const returnReason = V.str(
          l.returnReason || l.return_reason || l.damageReason || l.damage_reason || 'Damaged goods return',
          'Return reason',
          { max: 150 },
        );

        let qtyMilli: number;
        if (l.qtyMilli !== undefined || l.qty_milli !== undefined) {
          qtyMilli = V.int(l.qtyMilli ?? l.qty_milli, 'Return quantity (milli-units)', { min: 1 });
        } else {
          const units = Number(l.qty ?? 1);
          if (isNaN(units) || units <= 0) throw bad('Line quantity must be positive.');
          qtyMilli = Math.round(units * 1000);
        }

        const item = await q.one<any>(
          'SELECT id, name, sku, barcode, cost_minor, unit, custom FROM items WHERE id = ? AND tenant_id = ?',
          [itemId, tenantId],
        );
        if (!item) throw notFound(`Item ${itemId}`);

        let dmgRecord: any = null;
        if (damagedStockId) {
          dmgRecord = await q.one<any>(
            'SELECT id, status, qty_milli, roll_no, batch_no, size, colour, design, fabric_type FROM damaged_stock WHERE id = ? AND tenant_id = ? FOR UPDATE',
            [damagedStockId, tenantId],
          );
          if (!dmgRecord) throw notFound(`Damaged stock ${damagedStockId}`);
          if (['RESOLVED', 'SCRAPPED', 'SENT_TO_SUPPLIER'].includes(dmgRecord.status)) {
            throw bad(`Damaged stock item is already in ${dmgRecord.status} status.`);
          }
          const dmgQty = Number(dmgRecord.qtyMilli ?? dmgRecord.qty_milli ?? 0);
          if (qtyMilli > dmgQty) {
            throw bad('Return quantity cannot exceed damaged stock quantity.');
          }
        }

        const lineId = newId('srl');
        const unitCostMinor = Number(l.unitCostMinor ?? item.costMinor ?? item.cost_minor ?? 0);
        const itemCustom = parseCustom(item.custom);

        processedLines.push({
          lineId,
          damagedStockId: damagedStockId || null,
          itemId,
          itemName: item.name,
          sku: item.sku || null,
          barcode: item.barcode || null,
          qtyMilli,
          unit: l.unit || item.unit || 'pcs',
          unitCostMinor,
          rollNo: l.rollNo || dmgRecord?.roll_no || null,
          batchNo: l.batchNo || dmgRecord?.batch_no || null,
          size: l.size || dmgRecord?.size || itemCustom.size || null,
          colour: l.colour || dmgRecord?.colour || itemCustom.colour || null,
          design: l.design || dmgRecord?.design || itemCustom.design || null,
          fabricType: l.fabricType || dmgRecord?.fabric_type || itemCustom.fabricType || null,
          returnReason,
          notes: l.notes || null,
        });

        totalItems += 1;
        totalQtyMilli += qtyMilli;
      }

      await q.exec(
        `INSERT INTO supplier_returns (
          id, tenant_id, branch_id, return_number, supplier_id, purchase_id,
          return_date, status, return_type, total_items, total_qty_milli,
          notes, created_by, approved_by, approved_at, created_at, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?,
          ?, 'APPROVED', ?, ?, ?,
          ?, ?, ?, ?, ?, ?
        )`,
        [
          returnId, tenantId, branchId, returnNumber, supplierId, purchaseId || null,
          returnDate, returnType, totalItems, totalQtyMilli,
          notes || null, ctx.user!.id, ctx.user!.id, now, now, now,
        ],
      );

      for (const pl of processedLines) {
        await q.exec(
          `INSERT INTO supplier_return_lines (
            id, tenant_id, return_id, damaged_stock_id, item_id, item_name,
            sku, barcode, qty_milli, unit, unit_cost_minor,
            roll_no, batch_no, size, colour, design, fabric_type,
            return_reason, replaced_qty_milli, pending_qty_milli, notes, created_at
          ) VALUES (
            ?, ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?, ?,
            ?, 0, ?, ?, ?
          )`,
          [
            pl.lineId, tenantId, returnId, pl.damagedStockId, pl.itemId, pl.itemName,
            pl.sku, pl.barcode, pl.qtyMilli, pl.unit, pl.unitCostMinor,
            pl.rollNo, pl.batchNo, pl.size, pl.colour, pl.design, pl.fabricType,
            pl.returnReason, pl.qtyMilli, pl.notes, now,
          ],
        );

        if (pl.damagedStockId) {
          await q.exec(
            `UPDATE damaged_stock SET status = 'RETURN_PENDING', supplier_id = COALESCE(supplier_id, ?), updated_at = now() WHERE id = ? AND tenant_id = ?`,
            [supplierId, pl.damagedStockId, tenantId],
          );
        }
      }

      await audit(q, ctx, {
        action: 'supplier_return.created',
        entity: 'supplier_returns',
        entityId: returnId,
        detail: { returnNumber, supplierId, totalItems, totalQtyMilli },
      });

      const created = await q.one('SELECT * FROM supplier_returns WHERE id = ?', [returnId]);
      return { success: true, supplierReturn: created };
    });
  });

  // POST /api/inventory/supplier-returns/:id/dispatch
  r.post('/api/inventory/supplier-returns/:id/dispatch', requirePerm('stock.adjust'), async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const id = ctx.params.id;
    const b = ctx.body ?? {};

    const dispatchDate = V.optStr(b.dispatchDate, 'Dispatch Date', 20) || new Date().toISOString().slice(0, 10);
    const dispatchRef = V.str(b.dispatchRef || b.challanNo || 'DISPATCH', 'Dispatch Reference / Challan', { max: 100 });
    const notes = V.optStr(b.notes, 'Notes', 255);

    return ctx.db.tx(async (q) => {
      const ret = await q.one<any>(
        'SELECT * FROM supplier_returns WHERE id = ? AND tenant_id = ? FOR UPDATE',
        [id, tenantId],
      );
      if (!ret) throw notFound('Supplier return');
      if (ret.status === 'SENT_TO_SUPPLIER' || ret.status === 'FULLY_REPLACED' || ret.status === 'CLOSED') {
        throw bad(`Return is already in ${ret.status} status.`);
      }

      await q.exec(
        `UPDATE supplier_returns
         SET status = 'SENT_TO_SUPPLIER', dispatch_date = ?, dispatch_ref = ?,
             notes = COALESCE(notes || E'\\n', '') || ?, updated_at = now()
         WHERE id = ? AND tenant_id = ?`,
        [dispatchDate, dispatchRef, notes ? `[Dispatched]: ${notes}` : `Dispatched on ${dispatchDate}`, id, tenantId],
      );

      await q.exec(
        `UPDATE damaged_stock ds
         SET status = 'SENT_TO_SUPPLIER', updated_at = now()
         FROM supplier_return_lines srl
         WHERE srl.return_id = ? AND srl.damaged_stock_id = ds.id AND ds.tenant_id = ?`,
        [id, tenantId],
      );

      const retNum = ret.returnNumber ?? ret.return_number;
      await audit(q, ctx, {
        action: 'supplier_return.dispatched',
        entity: 'supplier_returns',
        entityId: id,
        detail: { returnNumber: retNum, dispatchDate, dispatchRef },
      });

      return { success: true, message: `Supplier return ${retNum} marked as dispatched to supplier.` };
    });
  });

  // POST /api/inventory/supplier-returns/:id/reject
  r.post('/api/inventory/supplier-returns/:id/reject', requirePerm('stock.adjust'), async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const id = ctx.params.id;
    const reason = V.optStr(ctx.body?.reason, 'Rejection reason', 255) || 'Rejected by supplier';

    return ctx.db.tx(async (q) => {
      const ret = await q.one<any>(
        'SELECT * FROM supplier_returns WHERE id = ? AND tenant_id = ? FOR UPDATE',
        [id, tenantId],
      );
      if (!ret) throw notFound('Supplier return');

      await q.exec(
        `UPDATE supplier_returns
         SET status = 'REJECTED', notes = COALESCE(notes || E'\\n', '') || ?, updated_at = now()
         WHERE id = ? AND tenant_id = ?`,
        [`[Rejected by supplier]: ${reason}`, id, tenantId],
      );

      // Revert linked damaged_stock back to its original classification ('DAMAGED' / 'DEFECTIVE') if not already RESOLVED/SCRAPPED
      await q.exec(
        `UPDATE damaged_stock ds
         SET status = ds.classification, updated_at = now()
         FROM supplier_return_lines srl
         WHERE srl.return_id = ? AND srl.damaged_stock_id = ds.id AND ds.tenant_id = ?
           AND ds.status NOT IN ('RESOLVED', 'SCRAPPED')`,
        [id, tenantId],
      );

      const retNum = ret.returnNumber ?? ret.return_number;
      return { success: true, message: `Supplier return ${retNum} marked as rejected.` };
    });
  });

  // ==========================================
  // 3. SUPPLIER REPLACEMENTS ENDPOINTS (ENHANCED)
  // ==========================================

  // GET /api/inventory/supplier-returns/pending-claims
  r.get('/api/inventory/supplier-returns/pending-claims', requirePerm('stock.view'), async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const supplierId = ctx.query?.supplierId as string | undefined;
    const excludeReturnId = ctx.query?.excludeReturnId as string | undefined;
    const excludeLineId = ctx.query?.excludeLineId as string | undefined;

    if (!supplierId) {
      throw bad('Supplier ID is required to fetch pending claims.');
    }

    let sql = `
      SELECT
        srl.id AS line_id,
        srl.return_id,
        sr.return_number,
        sr.return_date,
        sr.supplier_id,
        p.name AS supplier_name,
        srl.item_id,
        srl.item_name,
        srl.sku,
        srl.barcode,
        srl.unit,
        srl.qty_milli,
        srl.replaced_qty_milli,
        srl.pending_qty_milli,
        srl.size,
        srl.colour,
        srl.design,
        srl.roll_no,
        srl.batch_no,
        srl.unit_cost_minor
      FROM supplier_return_lines srl
      JOIN supplier_returns sr ON sr.id = srl.return_id AND sr.tenant_id = srl.tenant_id
      JOIN parties p ON p.id = sr.supplier_id AND p.tenant_id = sr.tenant_id
      WHERE srl.tenant_id = ?
        AND sr.supplier_id = ?
        AND srl.pending_qty_milli > 0
        AND sr.status IN ('APPROVED', 'READY_TO_DISPATCH', 'SENT_TO_SUPPLIER', 'PARTIALLY_REPLACED')
    `;
    const params: unknown[] = [tenantId, supplierId];

    if (excludeReturnId) {
      sql += ' AND srl.return_id != ?';
      params.push(excludeReturnId);
    }
    if (excludeLineId) {
      sql += ' AND srl.id != ?';
      params.push(excludeLineId);
    }

    sql += ' ORDER BY sr.created_at ASC, srl.created_at ASC';

    const claims = await ctx.db.query(sql, params);
    return { pendingClaims: claims };
  });

  // GET /api/inventory/supplier-replacements/:id/movements
  r.get('/api/inventory/supplier-replacements/:id/movements', requirePerm('stock.view'), async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const id = ctx.params.id;

    const rep = await ctx.db.one<any>(
      'SELECT id, purchase_id FROM supplier_replacements WHERE id = ? AND tenant_id = ?',
      [id, tenantId],
    );
    if (!rep) throw notFound('Supplier replacement');

    const repPurchaseId = rep.purchaseId ?? rep.purchase_id ?? 'NONE';
    const moves = await ctx.db.query(
      `SELECT sm.*, i.name AS item_name, i.sku AS item_sku, i.barcode AS item_barcode, u.name AS user_name
       FROM stock_moves sm
       JOIN items i ON i.id = sm.item_id AND i.tenant_id = sm.tenant_id
       LEFT JOIN users u ON u.id = sm.user_id
       WHERE sm.tenant_id = ? AND (
         (sm.ref_type = 'supplier_replacement' AND sm.ref_id = ?)
         OR (sm.ref_type = 'purchase' AND sm.ref_id = ?)
       )
       ORDER BY sm.created_at ASC`,
      [tenantId, id, repPurchaseId],
    );

    return { stockMoves: moves };
  });

  // GET /api/inventory/supplier-replacements (Enhanced Register)
  r.get('/api/inventory/supplier-replacements', requirePerm('stock.view'), async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const scope = await resolveBranchScope(ctx);
    const branchFilter = (!scope.isSuperAdminAll && scope.branchId) ? ' AND srep.branch_id = ?' : '';
    const branchParams = (!scope.isSuperAdminAll && scope.branchId) ? [scope.branchId] : [];

    const returnId = ctx.query?.returnId as string | undefined;
    const supplierId = ctx.query?.supplierId as string | undefined;
    const itemId = ctx.query?.itemId as string | undefined;
    const from = ctx.query?.from as string | undefined;
    const to = ctx.query?.to as string | undefined;
    const statusFilter = ctx.query?.statusFilter as string | undefined;
    const search = (ctx.query?.search as string | undefined)?.trim();

    let sql = `
      SELECT
        srep.*,
        p.name AS supplier_name,
        p.gstin AS supplier_gstin,
        sr.return_number,
        sr.return_date,
        sr.dispatch_date,
        sr.dispatch_ref,
        sr.status AS return_status,
        pur.purchase_number AS original_purchase_number,
        pur.supplier_invoice_number AS original_supplier_invoice_number,
        ds.damage_date AS customer_return_date,
        ds.damage_number,
        srl.qty_milli AS original_defective_qty_milli,
        srl.replaced_qty_milli AS line_replaced_qty_milli,
        srl.pending_qty_milli AS line_pending_qty_milli,
        orig_i.name AS original_item_name,
        orig_i.sku AS original_sku,
        rep_i.name AS replacement_item_name,
        rep_i.sku AS replacement_sku,
        u.name AS receiver_name,
        appr_u.name AS approver_name,
        adj_sr.return_number AS adjusted_return_number,
        paid_pur.purchase_number AS extra_purchase_number
      FROM supplier_replacements srep
      JOIN supplier_returns sr ON sr.id = srep.return_id AND sr.tenant_id = srep.tenant_id
      LEFT JOIN supplier_return_lines srl ON srl.id = srep.return_line_id AND srl.tenant_id = srep.tenant_id
      LEFT JOIN damaged_stock ds ON ds.id = srl.damaged_stock_id AND ds.tenant_id = srep.tenant_id
      LEFT JOIN purchases pur ON pur.id = sr.purchase_id AND pur.tenant_id = sr.tenant_id
      LEFT JOIN parties p ON p.id = srep.supplier_id AND p.tenant_id = srep.tenant_id
      LEFT JOIN items orig_i ON orig_i.id = srep.original_item_id AND orig_i.tenant_id = srep.tenant_id
      LEFT JOIN items rep_i ON rep_i.id = srep.replacement_item_id AND rep_i.tenant_id = srep.tenant_id
      LEFT JOIN users u ON u.id = srep.received_by AND u.tenant_id = srep.tenant_id
      LEFT JOIN users appr_u ON appr_u.id = srep.approved_by AND appr_u.tenant_id = srep.tenant_id
      LEFT JOIN supplier_returns adj_sr ON adj_sr.id = srep.adjusted_return_id AND adj_sr.tenant_id = srep.tenant_id
      LEFT JOIN purchases paid_pur ON paid_pur.id = srep.purchase_id AND paid_pur.tenant_id = srep.tenant_id
      WHERE srep.tenant_id = ? ${branchFilter}
    `;
    const params: unknown[] = [tenantId, ...branchParams];

    if (returnId) {
      sql += ' AND srep.return_id = ?';
      params.push(returnId);
    }
    if (supplierId) {
      sql += ' AND srep.supplier_id = ?';
      params.push(supplierId);
    }
    if (itemId) {
      sql += ' AND (srep.original_item_id = ? OR srep.replacement_item_id = ?)';
      params.push(itemId, itemId);
    }
    if (from) {
      sql += ' AND srep.received_date >= ?';
      params.push(from);
    }
    if (to) {
      sql += ' AND srep.received_date <= ?';
      params.push(to);
    }
    if (statusFilter) {
      if (statusFilter === 'PENDING_REPLACEMENT') {
        sql += ' AND COALESCE(srl.pending_qty_milli, 0) > 0';
      } else if (statusFilter === 'PARTIALLY_RECEIVED') {
        sql += " AND sr.status = 'PARTIALLY_REPLACED'";
      } else if (statusFilter === 'FULLY_RECEIVED') {
        sql += " AND sr.status = 'FULLY_REPLACED'";
      } else if (statusFilter === 'HAS_EXTRA') {
        sql += ' AND COALESCE(srep.extra_qty_milli, 0) > 0';
      } else if (statusFilter === 'UNVERIFIED') {
        sql += " AND (COALESCE(srep.extra_unverified_qty_milli, 0) > 0 OR srep.extra_classification = 'UNVERIFIED' OR srep.supplier_confirmation_status = 'PENDING_CONFIRMATION')";
      } else if (statusFilter === 'DAMAGED') {
        sql += " AND (COALESCE(srep.total_damaged_qty_milli, 0) > 0 OR srep.condition != 'GOOD' OR COALESCE(srep.extra_damaged_qty_milli, 0) > 0)";
      }
    }
    if (search) {
      sql += ` AND (
        lower(srep.replacement_number) LIKE ? OR
        lower(sr.return_number) LIKE ? OR
        lower(COALESCE(srep.challan_no, '')) LIKE ? OR
        lower(COALESCE(p.name, '')) LIKE ? OR
        lower(COALESCE(rep_i.name, '')) LIKE ? OR
        lower(COALESCE(rep_i.sku, '')) LIKE ? OR
        lower(COALESCE(rep_i.barcode, '')) LIKE ? OR
        lower(COALESCE(srep.roll_no, '')) LIKE ? OR
        lower(COALESCE(srep.batch_no, '')) LIKE ?
      )`;
      const wild = `%${search.toLowerCase()}%`;
      params.push(wild, wild, wild, wild, wild, wild, wild, wild, wild);
    }

    sql += ' ORDER BY srep.created_at DESC LIMIT 200';

    const replacements = await ctx.db.query(sql, params);
    return { supplierReplacements: replacements };
  });

  // GET /api/inventory/supplier-replacements/by-invoice
  r.get('/api/inventory/supplier-replacements/by-invoice', requirePerm('stock.view'), async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const invoiceNo = (ctx.query.invoiceNo || ctx.query.invoiceNumber || '').toString().trim();
    if (!invoiceNo) {
      return { invoiceNo: '', replacements: [], totalAlreadyReceivedMilli: 0 };
    }

    const rows = await ctx.db.query<any>(
      `SELECT srep.id, srep.replacement_number, srep.supplier_invoice_no, srep.supplier_invoice_date,
              srep.original_item_id, srep.replacement_item_id,
              i.name AS item_name, i.sku, i.barcode,
              srep.size, srep.colour, srep.design, srep.fabric_type,
              srep.delivered_qty_milli, srep.claimed_qty_milli, srep.extra_qty_milli,
              srep.total_saleable_qty_milli, srep.total_damaged_qty_milli,
              srep.extra_classification, srep.extra_condition,
              COALESCE(srep.reconciled_qty_milli, 0) AS reconciled_qty_milli,
              GREATEST(0, srep.total_saleable_qty_milli - COALESCE(srep.reconciled_qty_milli, 0)) AS remaining_reconcilable_qty_milli,
              srep.created_at
       FROM supplier_replacements srep
       JOIN items i ON i.id = srep.replacement_item_id AND i.tenant_id = srep.tenant_id
       WHERE srep.tenant_id = ?
         AND UPPER(TRIM(srep.supplier_invoice_no)) = UPPER(TRIM(?))
       ORDER BY srep.created_at ASC`,
      [tenantId, invoiceNo],
    );

    const totalAlreadyReceivedMilli = rows.reduce(
      (sum, row) => sum + Number(row.remainingReconcilableQtyMilli ?? row.remaining_reconcilable_qty_milli ?? 0),
      0,
    );

    return {
      invoiceNo,
      replacements: rows,
      totalAlreadyReceivedMilli,
    };
  });

  // POST /api/inventory/supplier-replacements
  r.post('/api/inventory/supplier-replacements', requirePerm('stock.adjust'), async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const b = ctx.body ?? {};

    const itemsList = Array.isArray(b.items) && b.items.length > 0 ? b.items : [b];
    const returnId = V.str(b.returnId || itemsList[0]?.returnId, 'Return ID');
    const globalChallanNo = V.optStr(b.challanNo, 'Challan Number', 100);
    const globalSupplierInvoiceNo = V.optStr(b.supplierInvoiceNo || b.supplier_invoice_no, 'Supplier Invoice Number', 100);
    const globalSupplierInvoiceDate = V.optStr(b.supplierInvoiceDate || b.supplier_invoice_date, 'Supplier Invoice Date', 20);
    const globalReceivedDate = V.optStr(b.receivedDate, 'Received Date', 20) || new Date().toISOString().slice(0, 10);
    const globalNotes = V.optStr(b.notes, 'Notes', 500);
    const writeBranchFallback = await resolveWriteBranchId(ctx);

    return ctx.db.tx(async (q) => {
      const createdReplacements: any[] = [];

      for (const item of itemsList) {
        const returnLineId = V.optStr(item.returnLineId || item.return_line_id, 'Return Line ID');
        const challanNo = V.optStr(item.challanNo || globalChallanNo, 'Challan Number', 100);
        const supplierInvoiceNo = V.optStr(item.supplierInvoiceNo || item.supplier_invoice_no || globalSupplierInvoiceNo, 'Supplier Invoice Number', 100);
        const supplierInvoiceDate = V.optStr(item.supplierInvoiceDate || item.supplier_invoice_date || globalSupplierInvoiceDate, 'Supplier Invoice Date', 20);
        const receivedDate = V.optStr(item.receivedDate || globalReceivedDate, 'Received Date', 20) || new Date().toISOString().slice(0, 10);
        const safeSupplierInvoiceNo = (supplierInvoiceNo || challanNo || '').toString().trim() || null;
        const safeSupplierInvoiceDate = (supplierInvoiceDate || receivedDate || new Date().toISOString().slice(0, 10)).toString().trim() || null;

        if (!safeSupplierInvoiceNo) {
          throw bad('Supplier Invoice / Bill Number is mandatory.');
        }

        const batchNo = V.optStr(item.batchNo, 'Batch Number', 100);
        const rollNo = V.optStr(item.rollNo, 'Roll Number', 100);
        const size = V.optStr(item.size, 'Size', 50);
        const colour = V.optStr(item.colour, 'Colour', 50);
        const design = V.optStr(item.design, 'Design', 100);
        const fabricType = V.optStr(item.fabricType, 'Fabric Type', 100);
        const notes = V.optStr(item.notes || globalNotes, 'Notes', 500);
        const idempotencyKey = V.optStr(item.idempotencyKey || b.idempotencyKey, 'Idempotency Key', 100);

        if (idempotencyKey) {
          const existing = await q.one<any>(
            'SELECT * FROM supplier_replacements WHERE tenant_id = ? AND idempotency_key = ?',
            [tenantId, idempotencyKey],
          );
          if (existing) {
            createdReplacements.push(existing);
            continue;
          }
        }

        let line: any = null;
        let pendingQtyMilli = 0;

        if (returnLineId) {
          line = await q.one<any>(
            `SELECT srl.*, sr.return_number, sr.supplier_id, sr.branch_id, p.name AS supplier_name
             FROM supplier_return_lines srl
             JOIN supplier_returns sr ON sr.id = srl.return_id AND sr.tenant_id = srl.tenant_id
             JOIN parties p ON p.id = sr.supplier_id AND p.tenant_id = sr.tenant_id
             WHERE srl.id = ? AND srl.return_id = ? AND srl.tenant_id = ? FOR UPDATE`,
            [returnLineId, returnId, tenantId],
          );
          if (!line) throw notFound('Return line');
          pendingQtyMilli = Number(line.pendingQtyMilli ?? line.pending_qty_milli ?? 0);
          if (pendingQtyMilli <= 0 && itemsList.length === 1 && !Array.isArray(b.items)) {
            throw bad('This return line has already been fully replaced.');
          }
        } else {
          const sr = await q.one<any>(
            `SELECT sr.*, p.name AS supplier_name
             FROM supplier_returns sr
             JOIN parties p ON p.id = sr.supplier_id AND p.tenant_id = sr.tenant_id
             WHERE sr.id = ? AND sr.tenant_id = ?`,
            [returnId, tenantId],
          );
          if (!sr) throw notFound('Supplier return');
          line = {
            id: null,
            returnId: sr.id,
            returnNumber: sr.returnNumber || sr.return_number,
            supplierId: sr.supplierId || sr.supplier_id,
            branchId: sr.branchId || sr.branch_id,
            supplierName: sr.supplierName || sr.supplier_name,
            pendingQtyMilli: 0,
            qtyMilli: 0,
            replacedQtyMilli: 0,
            unit: 'pcs',
          };
          pendingQtyMilli = 0;
        }

        const branchId = line.branchId || line.branch_id || writeBranchFallback || (await ensureDefaultBranchId(q, tenantId));
        const lineSupplierId = line.supplierId || line.supplier_id;
        const replacementItemId = (item.replacementItemId || item.replacement_item_id || item.itemId || item.item_id)
          ? V.str(item.replacementItemId || item.replacement_item_id || item.itemId || item.item_id, 'Replacement Item ID')
          : (line.itemId || line.item_id);
        const originalItemId = line.itemId || line.item_id || replacementItemId;

        const repItem = await q.one<any>(
          'SELECT * FROM items WHERE id = ? AND tenant_id = ?',
          [replacementItemId, tenantId],
        );
        if (!repItem) throw notFound('Replacement item');

        const repCustom = parseCustom(repItem.custom);
        const oldSellingPriceMinor = Number(repItem.priceMinor ?? repItem.price_minor ?? 0);
        const oldCostPriceMinor = Number(repItem.costMinor ?? repItem.cost_minor ?? 0);
        const oldMrpMinor = Number(repCustom.mrpMinor ?? oldSellingPriceMinor);

        // Quantity calculations
        let deliveredQtyMilli: number;
        if (item.deliveredQtyMilli !== undefined || item.delivered_qty_milli !== undefined) {
          deliveredQtyMilli = V.int(item.deliveredQtyMilli ?? item.delivered_qty_milli, 'Total delivered quantity', { min: 1 });
        } else if (item.deliveredQty !== undefined) {
          deliveredQtyMilli = Math.round(Number(item.deliveredQty) * 1000);
        } else {
          deliveredQtyMilli = 1000;
        }

        let claimedQtyMilli = 0;
        if (returnLineId && pendingQtyMilli > 0) {
          if (item.claimedQtyMilli !== undefined) {
            claimedQtyMilli = Math.min(Number(item.claimedQtyMilli), pendingQtyMilli);
          } else if (item.claimedQty !== undefined) {
            claimedQtyMilli = Math.min(Math.round(Number(item.claimedQty) * 1000), pendingQtyMilli);
          } else {
            claimedQtyMilli = Math.min(deliveredQtyMilli, pendingQtyMilli);
          }
        }
        claimedQtyMilli = Math.min(deliveredQtyMilli, Math.max(0, claimedQtyMilli));

        const extraQtyMilli = Math.max(0, deliveredQtyMilli - claimedQtyMilli);

        let extraClassification = (item.extraClassification || item.extra_classification || 'NONE').toUpperCase();
        if (extraQtyMilli > 0) {
          const validClassifications = ['FREE_REPLACEMENT', 'CLAIM_ADJUSTMENT', 'PAID_PURCHASE', 'UNVERIFIED'];
          if (!validClassifications.includes(extraClassification)) {
            extraClassification = 'FREE_REPLACEMENT';
          }
        } else {
          extraClassification = 'NONE';
        }

        const supplierConfirmationNotes = V.optStr(
          item.supplierConfirmationNotes || item.supplier_confirmation_notes || item.extraNotes,
          'Supplier Confirmation Notes',
          500,
        );

        const cond = (item.condition || 'GOOD').toUpperCase();
        const originalCondition = ['GOOD', 'DAMAGED', 'DEFECTIVE', 'PENDING_INSPECTION'].includes(cond) ? cond : 'GOOD';
        const extraCondition = item.extraCondition ? String(item.extraCondition).toUpperCase() : originalCondition;

        let originalGoodQtyMilli = 0;
        let originalDamagedQtyMilli = 0;
        let extraGoodQtyMilli = 0;
        let extraDamagedQtyMilli = 0;
        let extraUnverifiedQtyMilli = 0;

        if (item.goodQty !== undefined && item.damagedQty !== undefined) {
          const gMilli = Math.round(Number(item.goodQty) * 1000);
          const dMilli = Math.round(Number(item.damagedQty) * 1000);
          originalGoodQtyMilli = Math.min(claimedQtyMilli, gMilli);
          originalDamagedQtyMilli = Math.max(0, claimedQtyMilli - originalGoodQtyMilli);
          extraGoodQtyMilli = Math.max(0, gMilli - originalGoodQtyMilli);
          extraDamagedQtyMilli = Math.max(0, dMilli - originalDamagedQtyMilli);
        } else if (originalCondition === 'GOOD') {
          originalGoodQtyMilli = claimedQtyMilli;
          if (extraClassification === 'UNVERIFIED') {
            extraUnverifiedQtyMilli = extraQtyMilli;
          } else {
            extraGoodQtyMilli = extraQtyMilli;
          }
        } else if (originalCondition === 'DAMAGED' || originalCondition === 'DEFECTIVE') {
          originalDamagedQtyMilli = claimedQtyMilli;
          extraDamagedQtyMilli = extraQtyMilli;
        } else if (originalCondition === 'PENDING_INSPECTION') {
          extraUnverifiedQtyMilli = deliveredQtyMilli;
        }

        const totalSaleableQtyMilli = originalGoodQtyMilli + extraGoodQtyMilli;
        const totalDamagedQtyMilli = originalDamagedQtyMilli + extraDamagedQtyMilli;

        // Rate handling: Same rate vs New rate (via separate SKU item row when rate/price differs)
        const rateMode = (item.rateMode || item.rate_mode || 'SAME_RATE').toUpperCase();
        let sameRateGoodQtyMilli = 0;
        let newRateGoodQtyMilli = 0;

        if (extraGoodQtyMilli > 0) {
          if (rateMode === 'NEW_RATE') {
            sameRateGoodQtyMilli = 0;
            newRateGoodQtyMilli = extraGoodQtyMilli;
          } else if (rateMode === 'SPLIT_RATE') {
            const splitSameMilli = item.sameRateExtraQty !== undefined
              ? Math.round(Number(item.sameRateExtraQty) * 1000)
              : Math.round(extraGoodQtyMilli / 2);
            sameRateGoodQtyMilli = Math.max(0, Math.min(extraGoodQtyMilli, splitSameMilli));
            newRateGoodQtyMilli = Math.max(0, extraGoodQtyMilli - sameRateGoodQtyMilli);
          } else {
            sameRateGoodQtyMilli = extraGoodQtyMilli;
            newRateGoodQtyMilli = 0;
          }
        }

        const targetNewSellingPriceMinor = (item.newSellingPrice !== undefined && !isNaN(Number(item.newSellingPrice)))
          ? Math.round(Number(item.newSellingPrice) * 100)
          : oldSellingPriceMinor;
        const targetNewCostMinor = (item.newCostPrice !== undefined && !isNaN(Number(item.newCostPrice)))
          ? Math.round(Number(item.newCostPrice) * 100)
          : oldCostPriceMinor;
        const targetNewMrpMinor = (item.newMrp !== undefined && !isNaN(Number(item.newMrp)))
          ? Math.round(Number(item.newMrp) * 100)
          : targetNewSellingPriceMinor;

        if (newRateGoodQtyMilli > 0 && targetNewSellingPriceMinor === oldSellingPriceMinor && targetNewCostMinor === oldCostPriceMinor) {
          sameRateGoodQtyMilli += newRateGoodQtyMilli;
          newRateGoodQtyMilli = 0;
        }

        let targetNewRateItemId: string = replacementItemId;

        if (newRateGoodQtyMilli > 0) {
          const itemSize = size || repCustom.size || null;
          const itemColour = colour || repCustom.colour || null;

          // Check if a SKU already exists with the same name and matching new selling price in this branch
          const sameNameItems = await q.query<any>(
            `SELECT id, sku, barcode, price_minor, cost_minor, custom
             FROM items
             WHERE tenant_id = ? AND branch_id = ? AND lower(trim(name)) = lower(trim(?))`,
            [tenantId, branchId, repItem.name],
          );

          const matchedItem = sameNameItems.find((cand: any) => {
            if (Number(cand.priceMinor ?? cand.price_minor ?? 0) !== targetNewSellingPriceMinor) return false;
            const cCustom = parseCustom(cand.custom);
            const cSize = String(cCustom.size || '').trim().toLowerCase();
            const cColour = String(cCustom.colour || '').trim().toLowerCase();
            const rSize = String(itemSize || '').trim().toLowerCase();
            const rColour = String(itemColour || '').trim().toLowerCase();
            if (rSize && rColour) return cSize === rSize && cColour === rColour;
            if (rSize) return cSize === rSize;
            if (rColour) return cColour === rColour;
            return true;
          });

          if (matchedItem) {
            targetNewRateItemId = matchedItem.id;
            const mergedCustom = {
              ...parseCustom(matchedItem.custom),
              mrpMinor: targetNewMrpMinor,
              ...(itemSize ? { size: itemSize } : {}),
              ...(itemColour ? { colour: itemColour } : {}),
              ...(design ? { design } : {}),
            };
            await q.exec(
              'UPDATE items SET cost_minor = ?, custom = ?, active = true, deactivation_reason = NULL, updated_at = now() WHERE id = ? AND tenant_id = ?',
              [targetNewCostMinor, JSON.stringify(mergedCustom), targetNewRateItemId, tenantId],
            );
          } else {
            const allDbSkus = await q.query<any>(
              'SELECT lower(sku) AS s FROM items WHERE tenant_id = ? AND sku IS NOT NULL',
              [tenantId],
            );
            const allDbBarcodes = await q.query<any>(
              `SELECT barcode AS b FROM items WHERE tenant_id = ? AND barcode IS NOT NULL
               UNION
               SELECT barcode AS b FROM product_barcodes WHERE tenant_id = ? AND barcode IS NOT NULL`,
              [tenantId, tenantId],
            );
            const existingSkus = new Set<string>(allDbSkus.map((r: any) => r.s).filter(Boolean));
            const existingBarcodes = new Set<string>(allDbBarcodes.map((r: any) => r.b).filter(Boolean));
            const seenSkus = new Set<string>();
            const seenBarcodes = new Set<string>();

            targetNewRateItemId = newId('i');
            const newSku = generateUniqueShortSku(repItem.name, existingSkus, seenSkus);
            const newBarcode = generateUniqueInternalBarcode(existingBarcodes, seenBarcodes);

            const newCustom = {
              ...repCustom,
              parentProductId: replacementItemId,
              mrpMinor: targetNewMrpMinor,
              ...(itemSize ? { size: itemSize } : {}),
              ...(itemColour ? { colour: itemColour } : {}),
              ...(design ? { design } : {}),
              ...(fabricType ? { fabricType } : {}),
            };

            await q.exec(
              `INSERT INTO items (
                id, tenant_id, branch_id, name, sku, barcode, barcode_type, hsn, unit, category,
                price_minor, cost_minor, tax_rate_bp, tax_inclusive, track_stock, track_batch,
                reorder_milli, min_stock_milli, preferred_supplier_id, favorite, custom, active
              ) VALUES (?, ?, ?, ?, ?, ?, 'INTERNAL', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, false, ?, true)`,
              [
                targetNewRateItemId, tenantId, branchId, repItem.name, newSku, newBarcode,
                repItem.hsn || null, item.unit || repItem.unit || 'pcs', repItem.category || null,
                targetNewSellingPriceMinor, targetNewCostMinor,
                Number(repItem.taxRateBp ?? repItem.tax_rate_bp ?? 0),
                Boolean(repItem.taxInclusive ?? repItem.tax_inclusive),
                Boolean(repItem.trackStock ?? repItem.track_stock ?? true),
                Boolean(repItem.trackBatch ?? repItem.track_batch ?? false),
                Number(repItem.reorderMilli ?? repItem.reorder_milli ?? 0),
                Number(repItem.minStockMilli ?? repItem.min_stock_milli ?? 0),
                lineSupplierId || repItem.preferredSupplierId || repItem.preferred_supplier_id || null,
                JSON.stringify(newCustom),
              ],
            );

            await q.exec(
              `INSERT INTO product_barcodes (id, tenant_id, branch_id, product_id, barcode, barcode_type)
               VALUES (?, ?, ?, ?, ?, 'INTERNAL')
               ON CONFLICT DO NOTHING`,
              [newId('bc'), tenantId, branchId, targetNewRateItemId, newBarcode],
            );
          }
        }

        // Specific classifications (Claim adjustment, Paid purchase)
        let adjustedReturnId: string | null = null;
        let adjustedReturnLineId: string | null = null;

        if (extraClassification === 'CLAIM_ADJUSTMENT' && extraQtyMilli > 0) {
          adjustedReturnLineId = V.optStr(item.adjustedReturnLineId || item.adjusted_return_line_id, 'Adjusted Return Line ID');
          if (adjustedReturnLineId) {
            const secondLine = await q.one<any>(
              `SELECT srl.*, sr.return_number, sr.supplier_id
               FROM supplier_return_lines srl
               JOIN supplier_returns sr ON sr.id = srl.return_id AND sr.tenant_id = srl.tenant_id
               WHERE srl.id = ? AND srl.tenant_id = ? FOR UPDATE`,
              [adjustedReturnLineId, tenantId],
            );
            if (secondLine && (secondLine.supplierId || secondLine.supplier_id) === lineSupplierId) {
              adjustedReturnId = secondLine.returnId ?? secondLine.return_id;
              const secondPendingMilli = Number(secondLine.pendingQtyMilli ?? secondLine.pending_qty_milli ?? 0);
              const settleMilli = Math.min(extraQtyMilli, secondPendingMilli);
              const secNewPendingMilli = Math.max(0, secondPendingMilli - settleMilli);
              const secNewReplacedMilli = Number(secondLine.replacedQtyMilli ?? secondLine.replaced_qty_milli ?? 0) + settleMilli;

              await q.exec(
                'UPDATE supplier_return_lines SET replaced_qty_milli = ?, pending_qty_milli = ? WHERE id = ? AND tenant_id = ?',
                [secNewReplacedMilli, secNewPendingMilli, adjustedReturnLineId, tenantId],
              );

              const secRemaining = await q.query<any>(
                'SELECT pending_qty_milli FROM supplier_return_lines WHERE return_id = ? AND tenant_id = ?',
                [adjustedReturnId, tenantId],
              );
              const secTotalPending = secRemaining.reduce((acc, row) => acc + Number(row.pendingQtyMilli ?? row.pending_qty_milli ?? 0), 0);
              const secStatus = secTotalPending === 0 ? 'FULLY_REPLACED' : 'PARTIALLY_REPLACED';
              await q.exec(
                'UPDATE supplier_returns SET status = ?, updated_at = now() WHERE id = ? AND tenant_id = ?',
                [secStatus, adjustedReturnId, tenantId],
              );

              const adjDmgId = secondLine.damagedStockId ?? secondLine.damaged_stock_id;
              if (adjDmgId && secNewPendingMilli === 0) {
                await q.exec(
                  `UPDATE damaged_stock SET status = 'RESOLVED', resolved_at = now(), updated_at = now() WHERE id = ? AND tenant_id = ?`,
                  [adjDmgId, tenantId],
                );
              }
            }
          }
        }

        let createdPurchaseId: string | null = null;
        let extraCostMinor = 0;
        let extraTaxRateBp = 0;

        if (extraClassification === 'PAID_PURCHASE' && extraQtyMilli > 0) {
          extraCostMinor = Number(item.extraCostMinor ?? item.extra_cost_minor ?? oldCostPriceMinor);
          extraTaxRateBp = Number(item.extraTaxRateBp ?? item.extra_tax_rate_bp ?? 500);
          const purchaseInvoiceNo = safeSupplierInvoiceNo || (challanNo ? String(challanNo).trim() : null) || null;
          const purchaseInvoiceDate = safeSupplierInvoiceDate || receivedDate;

          const purNumber = await getNextSeriesNumber(q, tenantId, branchId, 'PUR', 'PUR', 1000);
          createdPurchaseId = newId('pur');

          const sameRateUnits = sameRateGoodQtyMilli / 1000;
          const sameTaxableMinor = Math.round(sameRateUnits * extraCostMinor);

          const newRateUnits = newRateGoodQtyMilli / 1000;
          const newRateLineCostMinor = targetNewCostMinor > 0 ? targetNewCostMinor : extraCostMinor;
          const newTaxableMinor = Math.round(newRateUnits * newRateLineCostMinor);

          const taxableMinor = sameTaxableMinor + newTaxableMinor;
          const taxMinor = Math.round((taxableMinor * extraTaxRateBp) / 10000);
          const cgstMinor = Math.round(taxMinor / 2);
          const sgstMinor = taxMinor - cgstMinor;
          const totalMinor = taxableMinor + taxMinor;

          await q.exec(
            `INSERT INTO purchases (
              id, tenant_id, branch_id, supplier_id, purchase_number, bill_no, supplier_invoice_number,
              supplier_invoice_date, purchase_date, bdate, status,
              subtotal_minor, discount_minor, taxable_minor, tax_minor,
              cgst_minor, sgst_minor, igst_minor, itc_minor,
              round_off_minor, total_minor, paid_minor, balance_minor,
              note, created_by, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'posted', ?, 0, ?, ?, ?, ?, 0, ?, 0, ?, 0, ?, ?, ?, now())`,
            [
              createdPurchaseId, tenantId, branchId, lineSupplierId, purNumber,
              purchaseInvoiceNo, purchaseInvoiceNo, purchaseInvoiceDate, receivedDate, receivedDate,
              taxableMinor, taxableMinor, taxMinor,
              cgstMinor, sgstMinor, taxMinor,
              totalMinor, totalMinor,
              `Paid additional purchase delivered with replacement (Challan: ${challanNo || 'N/A'})`,
              ctx.user!.id,
            ],
          );

          if (sameRateGoodQtyMilli > 0) {
            const lineTaxMinor = Math.round((sameTaxableMinor * extraTaxRateBp) / 10000);
            const lineCgstMinor = Math.round(lineTaxMinor / 2);
            const lineSgstMinor = lineTaxMinor - lineCgstMinor;
            const lineTotalMinor = sameTaxableMinor + lineTaxMinor;
            await q.exec(
              `INSERT INTO purchase_lines (
                id, tenant_id, branch_id, purchase_id, item_id, name, unit,
                qty_milli, billed_qty_milli, received_qty_milli,
                cost_minor, discount_minor, tax_rate_bp,
                taxable_minor, tax_minor, cgst_minor, sgst_minor, igst_minor, total_minor, batch_no
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, 0, ?, ?)`,
              [
                newId('prl'), tenantId, branchId, createdPurchaseId, replacementItemId, repItem.name,
                item.unit || repItem.unit || 'pcs',
                sameRateGoodQtyMilli, sameRateGoodQtyMilli, sameRateGoodQtyMilli,
                extraCostMinor, extraTaxRateBp,
                sameTaxableMinor, lineTaxMinor, lineCgstMinor, lineSgstMinor, lineTotalMinor,
                batchNo || null,
              ],
            );
          }

          if (newRateGoodQtyMilli > 0 && targetNewRateItemId) {
            const lineTaxMinor = Math.round((newTaxableMinor * extraTaxRateBp) / 10000);
            const lineCgstMinor = Math.round(lineTaxMinor / 2);
            const lineSgstMinor = lineTaxMinor - lineCgstMinor;
            const lineTotalMinor = newTaxableMinor + lineTaxMinor;
            await q.exec(
              `INSERT INTO purchase_lines (
                id, tenant_id, branch_id, purchase_id, item_id, name, unit,
                qty_milli, billed_qty_milli, received_qty_milli,
                cost_minor, discount_minor, tax_rate_bp,
                taxable_minor, tax_minor, cgst_minor, sgst_minor, igst_minor, total_minor, batch_no
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, 0, ?, ?)`,
              [
                newId('prl'), tenantId, branchId, createdPurchaseId, targetNewRateItemId, repItem.name,
                item.unit || repItem.unit || 'pcs',
                newRateGoodQtyMilli, newRateGoodQtyMilli, newRateGoodQtyMilli,
                newRateLineCostMinor, extraTaxRateBp,
                newTaxableMinor, lineTaxMinor, lineCgstMinor, lineSgstMinor, lineTotalMinor,
                batchNo || null,
              ],
            );
          }
        }

        // Insert replacement record
        const replacementNumber = await getNextSeriesNumber(q, tenantId, branchId, 'SRP', 'SRP', 1000);
        const replacementId = newId('srp');
        const now = new Date().toISOString();
        const isManagerOrOwner = ['owner', 'manager', 'admin'].includes(ctx.user!.role);
        const approvedBy = isManagerOrOwner ? ctx.user!.id : null;
        const approvedAt = isManagerOrOwner ? now : null;
        const supplierConfirmationStatus = extraClassification === 'UNVERIFIED' ? 'PENDING_CONFIRMATION' : 'CONFIRMED';

        await q.exec(
          `INSERT INTO supplier_replacements (
            id, tenant_id, branch_id, replacement_number, return_id, return_line_id,
            supplier_id, challan_no, received_date, original_item_id, replacement_item_id,
            qty_milli, unit, condition, batch_no, roll_no, size, colour, design, fabric_type,
            notes, received_by, created_at,
            delivered_qty_milli, claimed_qty_milli, extra_qty_milli, extra_classification, extra_condition,
            extra_saleable_qty_milli, extra_damaged_qty_milli, extra_unverified_qty_milli,
            original_damaged_qty_milli, total_saleable_qty_milli, total_damaged_qty_milli,
            adjusted_return_id, adjusted_return_line_id, purchase_id,
            extra_cost_minor, extra_tax_rate_bp, supplier_invoice_no, supplier_invoice_date,
            supplier_confirmation_status, supplier_confirmation_notes, approved_by, approved_at, idempotency_key
          ) VALUES (
            ?, ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?, ?, ?, ?, ?,
            ?, ?, ?,
            ?, ?, ?, ?, ?,
            ?, ?, ?,
            ?, ?, ?,
            ?, ?, ?,
            ?, ?, ?, ?,
            ?, ?, ?, ?, ?
          )`,
          [
            replacementId, tenantId, branchId, replacementNumber, returnId, returnLineId || null,
            lineSupplierId, challanNo || null, receivedDate, originalItemId, replacementItemId,
            deliveredQtyMilli, item.unit || line.unit || repItem.unit || 'pcs', originalCondition, batchNo || null, rollNo || null,
            size || null, colour || null, design || null, fabricType || null,
            notes || null, ctx.user!.id, now,
            deliveredQtyMilli, claimedQtyMilli, extraQtyMilli, extraClassification, extraCondition,
            extraGoodQtyMilli, extraDamagedQtyMilli, extraUnverifiedQtyMilli,
            originalDamagedQtyMilli, totalSaleableQtyMilli, totalDamagedQtyMilli,
            adjustedReturnId || null, adjustedReturnLineId || null, createdPurchaseId || null,
            extraCostMinor, extraTaxRateBp, safeSupplierInvoiceNo, safeSupplierInvoiceDate,
            supplierConfirmationStatus, supplierConfirmationNotes || null, approvedBy || null, approvedAt || null, idempotencyKey || null,
          ],
        );

        // Update return line if present
        if (returnLineId && claimedQtyMilli > 0) {
          const newPendingMilli = Math.max(0, pendingQtyMilli - claimedQtyMilli);
          const newReplacedMilli = Number(line.replacedQtyMilli ?? line.replaced_qty_milli ?? 0) + claimedQtyMilli;
          await q.exec(
            'UPDATE supplier_return_lines SET replaced_qty_milli = ?, pending_qty_milli = ? WHERE id = ? AND tenant_id = ?',
            [newReplacedMilli, newPendingMilli, returnLineId, tenantId],
          );

          const dmgIdForLine = line.damagedStockId ?? line.damaged_stock_id;
          if (dmgIdForLine) {
            await q.exec(
              `UPDATE damaged_stock SET status = ?, resolved_at = CASE WHEN ? = 'RESOLVED' THEN now() ELSE resolved_at END, updated_at = now() WHERE id = ? AND tenant_id = ?`,
              [newPendingMilli === 0 ? 'RESOLVED' : 'REPLACEMENT_PENDING', newPendingMilli === 0 ? 'RESOLVED' : 'REPLACEMENT_PENDING', dmgIdForLine, tenantId],
            );
          }
        }

        // 1. Stock movements for original replacement piece(s)
        if (originalGoodQtyMilli > 0) {
          await q.exec(
            `INSERT INTO stock_moves (id, tenant_id, branch_id, item_id, location, qty_milli, kind, ref_type, ref_id, unit_cost_minor, reason, notes, user_id, bdate, created_at)
             VALUES (?, ?, ?, ?, 'MAIN', ?, 'adjust', 'supplier_replacement', ?, ?, 'SUPPLIER_REPLACEMENT_RECEIVED', ?, ?, ?, ?)`,
            [
              newId('sm'), tenantId, branchId, replacementItemId, originalGoodQtyMilli,
              replacementId, oldCostPriceMinor,
              `Original replacement accepted at old rate (Challan: ${challanNo || 'N/A'})`,
              ctx.user!.id, receivedDate, now,
            ],
          );
        }

        // 2. Stock movements for same-rate extra pieces
        if (sameRateGoodQtyMilli > 0) {
          if (extraClassification === 'FREE_REPLACEMENT') {
            await q.exec(
              `INSERT INTO stock_moves (id, tenant_id, branch_id, item_id, location, qty_milli, kind, ref_type, ref_id, unit_cost_minor, reason, notes, user_id, bdate, created_at)
               VALUES (?, ?, ?, ?, 'MAIN', ?, 'adjust', 'supplier_replacement', ?, ?, 'SUPPLIER_ADDITIONAL_FREE_GOODS', ?, ?, ?, ?)`,
              [
                newId('sm'), tenantId, branchId, replacementItemId, sameRateGoodQtyMilli,
                replacementId, oldCostPriceMinor,
                `Free extra goods from supplier (Same rate ₹${(oldSellingPriceMinor / 100).toFixed(2)})`,
                ctx.user!.id, receivedDate, now,
              ],
            );
          } else if (extraClassification === 'CLAIM_ADJUSTMENT') {
            await q.exec(
              `INSERT INTO stock_moves (id, tenant_id, branch_id, item_id, location, qty_milli, kind, ref_type, ref_id, ref_line_id, unit_cost_minor, reason, notes, user_id, bdate, created_at)
               VALUES (?, ?, ?, ?, 'MAIN', ?, 'adjust', 'supplier_replacement', ?, ?, ?, 'SUPPLIER_CLAIM_ADJUSTMENT_RECEIVED', ?, ?, ?, ?)`,
              [
                newId('sm'), tenantId, branchId, replacementItemId, sameRateGoodQtyMilli,
                replacementId, adjustedReturnLineId, oldCostPriceMinor,
                `Claim adjustment settled (Same rate ₹${(oldSellingPriceMinor / 100).toFixed(2)})`,
                ctx.user!.id, receivedDate, now,
              ],
            );
          } else if (extraClassification === 'PAID_PURCHASE' && createdPurchaseId) {
            await q.exec(
              `INSERT INTO stock_moves (id, tenant_id, branch_id, item_id, location, qty_milli, kind, ref_type, ref_id, unit_cost_minor, reason, notes, user_id, bdate, created_at)
               VALUES (?, ?, ?, ?, 'MAIN', ?, 'purchase', 'purchase', ?, ?, 'SUPPLIER_PAID_PURCHASE_RECEIVED', ?, ?, ?, ?)`,
              [
                newId('sm'), tenantId, branchId, replacementItemId, sameRateGoodQtyMilli,
                createdPurchaseId, extraCostMinor,
                `Paid additional purchase inward (Invoice: ${safeSupplierInvoiceNo || 'N/A'})`,
                ctx.user!.id, receivedDate, now,
              ],
            );
          }
        }

        // 3. Stock movements for new-rate extra pieces
        if (newRateGoodQtyMilli > 0 && targetNewRateItemId) {
          const newRateLineCost = targetNewCostMinor > 0 ? targetNewCostMinor : extraCostMinor;
          if (extraClassification === 'FREE_REPLACEMENT') {
            await q.exec(
              `INSERT INTO stock_moves (id, tenant_id, branch_id, item_id, location, qty_milli, kind, ref_type, ref_id, unit_cost_minor, reason, notes, user_id, bdate, created_at)
               VALUES (?, ?, ?, ?, 'MAIN', ?, 'adjust', 'supplier_replacement', ?, ?, 'SUPPLIER_ADDITIONAL_FREE_GOODS_NEW_RATE', ?, ?, ?, ?)`,
              [
                newId('sm'), tenantId, branchId, targetNewRateItemId, newRateGoodQtyMilli,
                replacementId, newRateLineCost,
                `Free extra goods at new rate ₹${(targetNewSellingPriceMinor / 100).toFixed(2)}`,
                ctx.user!.id, receivedDate, now,
              ],
            );
          } else if (extraClassification === 'CLAIM_ADJUSTMENT') {
            await q.exec(
              `INSERT INTO stock_moves (id, tenant_id, branch_id, item_id, location, qty_milli, kind, ref_type, ref_id, ref_line_id, unit_cost_minor, reason, notes, user_id, bdate, created_at)
               VALUES (?, ?, ?, ?, 'MAIN', ?, 'adjust', 'supplier_replacement', ?, ?, ?, 'SUPPLIER_CLAIM_ADJUSTMENT_RECEIVED_NEW_RATE', ?, ?, ?, ?)`,
              [
                newId('sm'), tenantId, branchId, targetNewRateItemId, newRateGoodQtyMilli,
                replacementId, adjustedReturnLineId, newRateLineCost,
                `Claim adjustment at new rate ₹${(targetNewSellingPriceMinor / 100).toFixed(2)}`,
                ctx.user!.id, receivedDate, now,
              ],
            );
          } else if (extraClassification === 'PAID_PURCHASE' && createdPurchaseId) {
            await q.exec(
              `INSERT INTO stock_moves (id, tenant_id, branch_id, item_id, location, qty_milli, kind, ref_type, ref_id, unit_cost_minor, reason, notes, user_id, bdate, created_at)
               VALUES (?, ?, ?, ?, 'MAIN', ?, 'purchase', 'purchase', ?, ?, 'SUPPLIER_PAID_PURCHASE_RECEIVED_NEW_RATE', ?, ?, ?, ?)`,
              [
                newId('sm'), tenantId, branchId, targetNewRateItemId, newRateGoodQtyMilli,
                createdPurchaseId, newRateLineCost,
                `Paid purchase at new rate ₹${(targetNewSellingPriceMinor / 100).toFixed(2)}`,
                ctx.user!.id, receivedDate, now,
              ],
            );
          }
        }

        // Damaged stock quarantine when supplier replacement arrives damaged/defective
        if (totalDamagedQtyMilli > 0) {
          const dmgId = newId('dmg');
          const dmgNum = await getNextSeriesNumber(q, tenantId, branchId, 'DMG', 'DMG', 1000);
          await q.exec(
            `INSERT INTO damaged_stock (
              id, tenant_id, branch_id, damage_number, item_id, item_name,
              category, sku, barcode, qty_milli, unit, cost_price_minor, selling_price_minor,
              roll_no, batch_no, size, colour, design, fabric_type, supplier_id,
              damage_date, damage_reason, custom_reason, notes,
              status, classification, reported_by, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'SUPPLIER_RECEIPT_DAMAGED', ?, ?, 'DEFECTIVE', 'DEFECTIVE', ?, ?, ?)`,
            [
              dmgId, tenantId, branchId, dmgNum, replacementItemId, repItem.name,
              repItem.category || null, repItem.sku || null, repItem.barcode || null, totalDamagedQtyMilli,
              item.unit || repItem.unit || 'pcs', oldCostPriceMinor, oldSellingPriceMinor,
              rollNo || null, batchNo || null, size || null, colour || null, design || null, fabricType || null, lineSupplierId,
              receivedDate, `Damaged on arrival from supplier delivery (Challan: ${challanNo || 'N/A'})`,
              `Condition: ${originalCondition !== 'GOOD' ? originalCondition : extraCondition}`,
              ctx.user!.id, now, now,
            ],
          );
        }

        const totalOldRateSaleableMilli = originalGoodQtyMilli + sameRateGoodQtyMilli;
        if (totalOldRateSaleableMilli > 0) {
          await syncItemStockStatus(q, tenantId, [replacementItemId], branchId);
        }
        if (targetNewRateItemId && targetNewRateItemId !== replacementItemId && newRateGoodQtyMilli > 0) {
          await syncItemStockStatus(q, tenantId, [targetNewRateItemId], branchId);
        }

        await audit(q, ctx, {
          action: 'supplier_replacement.created',
          entity: 'supplier_replacements',
          entityId: replacementId,
          detail: { replacementNumber, returnId, returnLineId, deliveredQtyMilli, totalSaleableQtyMilli, totalDamagedQtyMilli },
        });

        createdReplacements.push({ id: replacementId, replacementNumber });
      }

      const remainingLines = await q.query<any>(
        'SELECT pending_qty_milli FROM supplier_return_lines WHERE return_id = ? AND tenant_id = ?',
        [returnId, tenantId],
      );
      const totalRemainingMilli = remainingLines.reduce(
        (acc, row) => acc + Number(row.pendingQtyMilli ?? row.pending_qty_milli ?? 0),
        0,
      );
      const nextReturnStatus = totalRemainingMilli === 0 ? 'FULLY_REPLACED' : 'PARTIALLY_REPLACED';
      await q.exec(
        'UPDATE supplier_returns SET status = ?, updated_at = now() WHERE id = ? AND tenant_id = ?',
        [nextReturnStatus, returnId, tenantId],
      );

      return {
        success: true,
        count: createdReplacements.length,
        supplierReplacements: createdReplacements,
        nextReturnStatus,
      };
    });
  });

  // POST /api/inventory/supplier-replacements/:id/classify-unverified
  r.post('/api/inventory/supplier-replacements/:id/classify-unverified', requirePerm('stock.adjust'), async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const id = ctx.params.id;
    const b = ctx.body ?? {};

    const targetClassification = V.str(b.targetClassification || b.newClassification, 'New Classification').toUpperCase();
    const reason = V.str(b.reason, 'Classification Reason', { min: 3, max: 255 });
    const notes = V.optStr(b.notes, 'Notes', 500);

    const validTargets = ['FREE_REPLACEMENT', 'CLAIM_ADJUSTMENT', 'PAID_PURCHASE', 'SCRAP_OR_DEFECTIVE'];
    if (!validTargets.includes(targetClassification)) {
      throw bad(`Invalid target classification. Must be one of: ${validTargets.join(', ')}`);
    }

    const writeBranchFallback = await resolveWriteBranchId(ctx);

    return ctx.db.tx(async (q) => {
      const rep = await q.one<any>(
        'SELECT * FROM supplier_replacements WHERE id = ? AND tenant_id = ? FOR UPDATE',
        [id, tenantId],
      );
      if (!rep) throw notFound('Supplier replacement');

      const unverifiedMilli = Number(rep.extraUnverifiedQtyMilli ?? rep.extra_unverified_qty_milli ?? 0);
      const prevClassification = rep.extraClassification ?? rep.extra_classification ?? 'UNVERIFIED';
      if (unverifiedMilli <= 0 && prevClassification !== 'UNVERIFIED') {
        throw bad('This replacement record does not contain any unverified quantity.');
      }

      const branchId = rep.branchId || rep.branch_id || writeBranchFallback || (await ensureDefaultBranchId(q, tenantId));
      const itemId = rep.replacementItemId || rep.replacement_item_id;
      const repSupplierId = rep.supplierId || rep.supplier_id;
      const repReceivedDate = rep.receivedDate || rep.received_date || new Date().toISOString().slice(0, 10);
      const repChallanNo = rep.challanNo || rep.challan_no;
      const now = new Date().toISOString();

      const repItem = await q.one<any>(
        'SELECT id, name, sku, barcode, category, price_minor, cost_minor, unit FROM items WHERE id = ? AND tenant_id = ?',
        [itemId, tenantId],
      );
      if (!repItem) throw notFound('Item');

      let createdPurchaseId = rep.purchaseId || rep.purchase_id;
      const repItemCost = Number(repItem.costMinor ?? repItem.cost_minor ?? 0);
      const repItemPrice = Number(repItem.priceMinor ?? repItem.price_minor ?? 0);

      if (targetClassification === 'FREE_REPLACEMENT') {
        await q.exec(
          `INSERT INTO stock_moves (
            id, tenant_id, branch_id, item_id, location, qty_milli, kind,
            ref_type, ref_id, unit_cost_minor, reason, notes, user_id, bdate, created_at
          ) VALUES (
            ?, ?, ?, ?, 'MAIN', ?, 'adjust',
            'supplier_replacement', ?, ?, 'SUPPLIER_ADDITIONAL_FREE_GOODS', ?, ?, ?, ?
          )`,
          [
            newId('sm'), tenantId, branchId, itemId, unverifiedMilli,
            id, repItemCost,
            `Confirmed unverified stock resolved as Free Replacement: ${reason}`,
            ctx.user!.id, repReceivedDate, now,
          ],
        );
        await syncItemStockStatus(q, tenantId, [itemId], branchId);
      } else if (targetClassification === 'CLAIM_ADJUSTMENT') {
        const adjustedReturnId = V.str(b.adjustedReturnId, 'Adjusted Return ID');
        const adjustedReturnLineId = V.str(b.adjustedReturnLineId, 'Adjusted Return Line ID');

        const secLine = await q.one<any>(
          `SELECT srl.*, sr.return_number
           FROM supplier_return_lines srl
           JOIN supplier_returns sr ON sr.id = srl.return_id AND sr.tenant_id = srl.tenant_id
           WHERE srl.id = ? AND srl.return_id = ? AND srl.tenant_id = ? FOR UPDATE`,
          [adjustedReturnLineId, adjustedReturnId, tenantId],
        );
        if (!secLine) throw notFound('Target claim line for adjustment');

        const secPending = Number(secLine.pendingQtyMilli ?? secLine.pending_qty_milli ?? 0);
        if (unverifiedMilli > secPending) {
          throw bad(`Unverified quantity (${unverifiedMilli / 1000}) exceeds claim pending quantity (${secPending / 1000}).`);
        }

        await q.exec(
          `UPDATE supplier_return_lines
           SET replaced_qty_milli = replaced_qty_milli + ?, pending_qty_milli = pending_qty_milli - ?
           WHERE id = ? AND tenant_id = ?`,
          [unverifiedMilli, unverifiedMilli, adjustedReturnLineId, tenantId],
        );

        const secRemaining = await q.query<any>(
          'SELECT pending_qty_milli FROM supplier_return_lines WHERE return_id = ? AND tenant_id = ?',
          [adjustedReturnId, tenantId],
        );
        const secTotalPending = secRemaining.reduce((acc, row) => acc + Number(row.pendingQtyMilli ?? row.pending_qty_milli ?? 0), 0);
        await q.exec(
          'UPDATE supplier_returns SET status = ?, updated_at = now() WHERE id = ? AND tenant_id = ?',
          [secTotalPending === 0 ? 'FULLY_REPLACED' : 'PARTIALLY_REPLACED', adjustedReturnId, tenantId],
        );

        await q.exec(
          `INSERT INTO stock_moves (
            id, tenant_id, branch_id, item_id, location, qty_milli, kind,
            ref_type, ref_id, ref_line_id, unit_cost_minor, reason, notes, user_id, bdate, created_at
          ) VALUES (
            ?, ?, ?, ?, 'MAIN', ?, 'adjust',
            'supplier_replacement', ?, ?, ?, 'SUPPLIER_CLAIM_ADJUSTMENT_RECEIVED', ?, ?, ?, ?
          )`,
          [
            newId('sm'), tenantId, branchId, itemId, unverifiedMilli,
            id, adjustedReturnLineId, repItemCost,
            `Confirmed unverified stock resolved as Claim Adjustment for Return ${secLine.returnNumber ?? secLine.return_number}`,
            ctx.user!.id, repReceivedDate, now,
          ],
        );
        await syncItemStockStatus(q, tenantId, [itemId], branchId);
      } else if (targetClassification === 'PAID_PURCHASE') {
        const costMinor = Number(b.extraCostMinor ?? repItemCost);
        const taxRateBp = Number(b.extraTaxRateBp ?? 500);
        const invNo = V.optStr(b.supplierInvoiceNo || repChallanNo, 'Invoice Number', 100);
        const invDate = V.optStr(b.supplierInvoiceDate || repReceivedDate, 'Invoice Date', 20);

        const purNumber = await getNextSeriesNumber(q, tenantId, branchId, 'PUR', 'PUR', 1000);
        createdPurchaseId = newId('pur');

        const extraUnits = unverifiedMilli / 1000;
        const taxableMinor = Math.round(extraUnits * costMinor);
        const taxMinor = Math.round((taxableMinor * taxRateBp) / 10000);
        const totalMinor = taxableMinor + taxMinor;

        await q.exec(
          `INSERT INTO purchases (
            id, tenant_id, branch_id, supplier_id, purchase_number, bill_no, supplier_invoice_number,
            supplier_invoice_date, purchase_date, bdate, status,
            subtotal_minor, discount_minor, taxable_minor, tax_minor,
            cgst_minor, sgst_minor, igst_minor, itc_minor,
            round_off_minor, total_minor, paid_minor, balance_minor,
            note, created_by, created_at
          ) VALUES (
            ?, ?, ?, ?, ?, ?, ?,
            ?, ?, ?, 'posted',
            ?, 0, ?, ?,
            ?, ?, 0, ?,
            0, ?, 0, ?,
            ?, ?, now()
          )`,
          [
            createdPurchaseId, tenantId, branchId, repSupplierId, purNumber,
            invNo, invNo, invDate, repReceivedDate, repReceivedDate,
            taxableMinor, taxableMinor, taxMinor,
            Math.round(taxMinor / 2), taxMinor - Math.round(taxMinor / 2), taxMinor,
            totalMinor, totalMinor,
            `Resolved unverified stock into paid purchase (Challan: ${repChallanNo || 'N/A'})`,
            ctx.user!.id,
          ],
        );

        await q.exec(
          `INSERT INTO purchase_lines (
            id, tenant_id, branch_id, purchase_id, item_id, name, unit,
            qty_milli, billed_qty_milli, received_qty_milli,
            cost_minor, discount_minor, tax_rate_bp,
            taxable_minor, tax_minor, cgst_minor, sgst_minor, igst_minor, total_minor
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, 0, ?)`,
          [
            newId('prl'), tenantId, branchId, createdPurchaseId, itemId, repItem.name, repItem.unit || 'pcs',
            unverifiedMilli, unverifiedMilli, unverifiedMilli,
            costMinor, taxRateBp, taxableMinor, taxMinor,
            Math.round(taxMinor / 2), taxMinor - Math.round(taxMinor / 2), totalMinor,
          ],
        );

        await q.exec(
          `INSERT INTO stock_moves (
            id, tenant_id, branch_id, item_id, location, qty_milli, kind,
            ref_type, ref_id, unit_cost_minor, reason, notes, user_id, bdate, created_at
          ) VALUES (
            ?, ?, ?, ?, 'MAIN', ?, 'purchase',
            'purchase', ?, ?, 'SUPPLIER_PAID_PURCHASE_RECEIVED', ?, ?, ?, ?
          )`,
          [
            newId('sm'), tenantId, branchId, itemId, unverifiedMilli,
            createdPurchaseId, costMinor,
            `Resolved unverified stock into paid purchase (Invoice: ${invNo || 'N/A'})`,
            ctx.user!.id, repReceivedDate, now,
          ],
        );
        await syncItemStockStatus(q, tenantId, [itemId], branchId);
      } else if (targetClassification === 'SCRAP_OR_DEFECTIVE') {
        const dmgId = newId('dmg');
        const dmgNum = await getNextSeriesNumber(q, tenantId, branchId, 'DMG', 'DMG', 1000);
        await q.exec(
          `INSERT INTO damaged_stock (
            id, tenant_id, branch_id, damage_number, item_id, item_name,
            category, sku, barcode, qty_milli, unit, cost_price_minor, selling_price_minor, supplier_id,
            damage_date, damage_reason, custom_reason, notes,
            status, classification, reported_by, created_at, updated_at
          ) VALUES (
            ?, ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?, ?, ?, ?,
            ?, 'SUPPLIER_RECEIPT_DAMAGED', ?, ?,
            'DEFECTIVE', 'DEFECTIVE', ?, ?, ?
          )`,
          [
            dmgId, tenantId, branchId, dmgNum, itemId, repItem.name,
            repItem.category || null, repItem.sku || null, repItem.barcode || null, unverifiedMilli,
            rep.unit || 'pcs', repItemCost, repItemPrice, repSupplierId, repReceivedDate,
            `Unverified goods rejected/damaged: ${reason}`,
            notes || null, ctx.user!.id, now, now,
          ],
        );
      }

      const classId = newId('src');
      await q.exec(
        `INSERT INTO supplier_replacement_classifications (
          id, tenant_id, branch_id, replacement_id, previous_classification, new_classification, reason, notes, changed_by, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, now())`,
        [classId, tenantId, branchId, id, prevClassification, targetClassification, reason, notes || null, ctx.user!.id],
      );

      await q.exec(
        `UPDATE supplier_replacements
         SET extra_classification = ?,
             supplier_confirmation_status = 'RESOLVED',
             supplier_confirmation_notes = COALESCE(supplier_confirmation_notes || E'\\n', '') || ?,
             extra_unverified_qty_milli = 0,
             extra_saleable_qty_milli = (CASE WHEN ? IN ('FREE_REPLACEMENT', 'CLAIM_ADJUSTMENT', 'PAID_PURCHASE') THEN extra_qty_milli ELSE 0 END),
             extra_damaged_qty_milli = (CASE WHEN ? = 'SCRAP_OR_DEFECTIVE' THEN extra_qty_milli ELSE 0 END),
             total_saleable_qty_milli = total_saleable_qty_milli + (CASE WHEN ? IN ('FREE_REPLACEMENT', 'CLAIM_ADJUSTMENT', 'PAID_PURCHASE') THEN extra_qty_milli ELSE 0 END),
             total_damaged_qty_milli = total_damaged_qty_milli + (CASE WHEN ? = 'SCRAP_OR_DEFECTIVE' THEN extra_qty_milli ELSE 0 END),
             purchase_id = COALESCE(purchase_id, ?),
             updated_at = now()
         WHERE id = ? AND tenant_id = ?`,
        [
          targetClassification,
          `[Resolved on ${new Date().toLocaleDateString('en-IN')} by ${ctx.user!.email}]: ${reason}`,
          targetClassification,
          targetClassification,
          targetClassification,
          targetClassification,
          createdPurchaseId || null,
          id,
          tenantId,
        ],
      );

      await audit(q, ctx, {
        action: 'supplier_replacement.unverified_resolved',
        entity: 'supplier_replacements',
        entityId: id,
        detail: { previousClassification: prevClassification, newClassification: targetClassification, reason },
      });

      const updated = await q.one('SELECT * FROM supplier_replacements WHERE id = ?', [id]);
      return { success: true, supplierReplacement: updated };
    });
  });
}
