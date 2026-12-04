import assert from 'node:assert/strict';
import http from 'node:http';
import test, { after, before } from 'node:test';
import { createApp } from '../src/app.ts';
import { connectWire } from '../src/db/wire.ts';
import { migrate, type DB } from '../src/db/index.ts';
import { startTestDb, type TestDb } from './support/testdb.ts';
import { getTenantSubscription } from '../src/services/subscriptionService.ts';

let pg: TestDb | null = null;
let db: DB;
let server: http.Server;
let base = '';
let ownerToken = '';
let cashierToken = '';
let tenantId = '';
let branchId = '';
let ownerUserId = '';

async function api(method: string, path: string, body?: unknown, token?: string) {
  const res = await fetch(base + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(branchId ? { 'x-branch-id': branchId } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { }
  return { status: res.status, body: json, text };
}

before(async () => {
  pg = await startTestDb();
  if (!pg) throw new Error('Local test database could not be started');
  db = await connectWire(pg.url);
  await migrate(db);

  server = http.createServer(createApp(db, { secret: 'test-secret-three-flows-2026-long', log: false }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as any).port}`;

  const reg = await api('POST', '/api/auth/register', {
    name: 'Three Flows Store',
    ownerName: 'Owner Test',
    email: 'owner3flows@store.local',
    password: 'Password123!',
    businessType: 'retail',
  });
  assert.equal(reg.status, 200, reg.text);
  ownerToken = reg.body.token;
  tenantId = reg.body.shop.id;
  ownerUserId = reg.body.user.id;

  // Activate PREMIUM subscription so all endpoints are unlocked in this test
  await db.exec(
    `UPDATE tenants SET subscription_plan = 'PREMIUM', subscription_status = 'active', payment_status = 'paid' WHERE id = ?`,
    [tenantId],
  );
  await db.exec(
    `UPDATE customer_subscriptions
     SET plan_id = COALESCE((SELECT id FROM subscription_plans WHERE UPPER(code) = 'PREMIUM' LIMIT 1), plan_id),
         status = 'active',
         payment_status = 'paid',
         start_date = now(),
         expiry_date = (now() + interval '30 days'),
         updated_at = now()
     WHERE tenant_id = ?`,
    [tenantId],
  );
  await getTenantSubscription(db, tenantId, { skipCache: true });

  const brRes = await api('GET', '/api/branches', undefined, ownerToken);
  branchId = brRes.body.branches?.[0]?.id || 'MAIN';

  const cashierRes = await api('POST', '/api/users', {
    name: 'Cashier Test',
    email: 'cashier3flows@store.local',
    password: 'Password123!',
    role: 'cashier',
    branchId,
    assignedLocation: branchId,
  }, ownerToken);
  assert.equal(cashierRes.status, 200, cashierRes.text);

  const cLogin = await api('POST', '/api/auth/login', {
    identifier: 'cashier3flows@store.local',
    password: 'Password123!',
  });
  assert.equal(cLogin.status, 200, cLogin.text);
  cashierToken = cLogin.body.token;

  const shiftRes = await api('POST', '/api/shifts', {
    branchId,
    counter: 'COUNTER-1',
    openingCashMinor: 50000,
  }, cashierToken);
  assert.equal(shiftRes.status, 200, shiftRes.text);
});

after(async () => {
  if (server) await new Promise<void>((r) => server.close(() => r()));
  if (db) await db.close();
  pg?.stop();
});

test('Flow 1: Multi-row FIFO temp sale match on bulk-import, purchases, and manual reconcile', async () => {
  // 1A. Sell 2 separate temporary non-inventory bills under SUP-513
  const inv1 = await api('POST', '/api/invoices', {
    branchId,
    counter: 'COUNTER-1',
    customerPhone: '9876543210',
    customerName: 'Cust One',
    lines: [{
      name: 'Basmati Rice',
      qtyMilli: 1500,
      priceMinor: 12000,
      taxRateBp: 0,
      unit: 'kg',
      isTemporary: true,
      lineType: 'temporary',
      supplierInvoiceNumber: 'SUP-513',
    }],
    payments: [{ method: 'cash', amountMinor: 18000 }],
  }, cashierToken);
  assert.equal(inv1.status, 200, inv1.text);

  const inv2 = await api('POST', '/api/invoices', {
    branchId,
    counter: 'COUNTER-1',
    customerPhone: '9876543211',
    customerName: 'Cust Two',
    lines: [{
      name: 'Basmati',
      qtyMilli: 500,
      priceMinor: 12000,
      taxRateBp: 0,
      unit: 'kg',
      isTemporary: true,
      lineType: 'temporary',
      supplierInvoiceNumber: 'sup-513',
    }],
    payments: [{ method: 'cash', amountMinor: 6000 }],
  }, cashierToken);
  assert.equal(inv2.status, 200, inv2.text);

  // Match preview endpoint
  const matchRes = await api('GET', '/api/temporary-sales/match?supplierInvoiceNumber=SUP-513', undefined, ownerToken);
  assert.equal(matchRes.status, 200, matchRes.text);
  assert.equal(matchRes.body.hasPendingSales, true);
  assert.equal(matchRes.body.matches.length, 2);
  assert.equal(matchRes.body.totalUnreconciledQty, 2);

  // Bulk import with substring product name "India Gate Basmati Rice 1kg" for 10 kg
  const bulkRes = await api('POST', '/api/items/bulk-import', {
    importId: 'imp_flow1_513',
    branchId,
    supplierInvoiceNumber: 'SUP-513',
    rows: [{
      name: 'India Gate Basmati Rice 1kg',
      unit: 'kg',
      priceMinor: 12000,
      costMinor: 9000,
      taxRateBp: 0,
      openingQtyMilli: 10000,
    }],
  }, ownerToken);
  assert.equal(bulkRes.status, 200, bulkRes.text);
  assert.equal(bulkRes.body.created, 1);
  assert.equal(bulkRes.body.reconciledCount, 2);
  assert.equal(bulkRes.body.reconciledQty, 2);

  const createdItemId = bulkRes.body.results[0].itemId;
  const stockRow = await db.one<any>(
    `SELECT COALESCE(SUM(qty_milli), 0)::bigint AS stock FROM stock_moves WHERE tenant_id = ? AND item_id = ?`,
    [tenantId, createdItemId],
  );
  // 10000 - (1500 + 500) = 8000 net stock
  assert.equal(Number(stockRow.stock), 8000);

  const backfilledLines = await db.query<any>(
    `SELECT item_id FROM invoice_lines WHERE tenant_id = ? AND invoice_id IN (?, ?)`,
    [tenantId, inv1.body.invoiceId, inv2.body.invoiceId],
  );
  assert.equal(backfilledLines.length, 2);
  assert.ok(backfilledLines.every((l) => (l.itemId ?? l.item_id) === createdItemId));

  // 1B. Purchase Bill inward auto-deduction
  const supRes = await api('POST', '/api/parties', {
    name: 'Spice Supplier',
    type: 'supplier',
    phone: '9988776655',
  }, ownerToken);
  assert.equal(supRes.status, 200, supRes.text);
  const supplierId = supRes.body.id ?? supRes.body.party?.id;

  const cardItem = await api('POST', '/api/items', {
    name: 'Green Cardamom',
    unit: 'kg',
    priceMinor: 150000,
    costMinor: 100000,
    taxRateBp: 500,
    openingStockMilli: 0,
  }, ownerToken);
  assert.equal(cardItem.status, 200, cardItem.text);
  const cardItemId = cardItem.body.item.id;

  const inv3 = await api('POST', '/api/invoices', {
    branchId,
    counter: 'COUNTER-1',
    customerPhone: '9876543212',
    lines: [{
      name: 'Cardamom',
      qtyMilli: 2000,
      priceMinor: 150000,
      taxRateBp: 0,
      unit: 'kg',
      isTemporary: true,
      lineType: 'temporary',
      supplierInvoiceNumber: 'SUP-514',
    }],
    payments: [{ method: 'cash', amountMinor: 300000 }],
  }, cashierToken);
  assert.equal(inv3.status, 200, inv3.text);

  const purRes = await api('POST', '/api/purchases', {
    supplierId,
    supplierInvoiceNumber: 'SUP-514',
    supplierInvoiceDate: new Date().toISOString().slice(0, 10),
    lines: [{
      itemId: cardItemId,
      receivedQtyMilli: 5000,
      billedQtyMilli: 5000,
      costMinor: 100000,
      taxRateBp: 500,
    }],
  }, ownerToken);
  assert.equal(purRes.status, 200, purRes.text);
  const cardStock = await db.one<any>(
    `SELECT COALESCE(SUM(qty_milli), 0)::bigint AS stock FROM stock_moves WHERE tenant_id = ? AND item_id = ?`,
    [tenantId, cardItemId],
  );
  // 5000 purchased - 2000 pre-sold = 3000 net stock
  assert.equal(Number(cardStock.stock), 3000);

  // 1C. Manual Reconcile deducts stock_moves
  const safItem = await api('POST', '/api/items', {
    name: 'Kashmir Saffron 1g',
    unit: 'pcs',
    priceMinor: 50000,
    costMinor: 30000,
    taxRateBp: 0,
    openingStockMilli: 5000,
  }, ownerToken);
  assert.equal(safItem.status, 200, safItem.text);

  const inv4 = await api('POST', '/api/invoices', {
    branchId,
    counter: 'COUNTER-1',
    customerPhone: '9876543213',
    lines: [{
      name: 'Kesar Pack',
      qtyMilli: 1000,
      priceMinor: 50000,
      taxRateBp: 0,
      unit: 'pcs',
      isTemporary: true,
      lineType: 'temporary',
      supplierInvoiceNumber: 'SUP-515',
    }],
    payments: [{ method: 'cash', amountMinor: 50000 }],
  }, cashierToken);
  assert.equal(inv4.status, 200, inv4.text);

  const m515 = await api('GET', '/api/temporary-sales/match?supplierInvoiceNumber=SUP-515', undefined, ownerToken);
  assert.equal(m515.status, 200);
  const tsId = m515.body.matches[0].id;

  const manRec = await api('POST', `/api/temporary-sales/${tsId}/reconcile-manual`, {
    itemId: safItem.body.item.id,
  }, ownerToken);
  assert.equal(manRec.status, 200, manRec.text);
  assert.equal(manRec.body.sale.reconciliationStatus, 'reconciled');

  const safStock = await db.one<any>(
    `SELECT COALESCE(SUM(qty_milli), 0)::bigint AS stock FROM stock_moves WHERE tenant_id = ? AND item_id = ?`,
    [tenantId, safItem.body.item.id],
  );
  assert.equal(Number(safStock.stock), 4000);
});

test('Flow 2: Late Sale Entry closed-dates, detail, role & date validation, and day_closing_adjustments', async () => {
  const yd = new Date();
  yd.setDate(yd.getDate() - 1);
  const yesterdayStr = yd.toISOString().slice(0, 10);
  const todayStr = new Date().toISOString().slice(0, 10);

  await db.exec(
    `INSERT INTO day_closings (
      id, tenant_id, branch_id, bdate, status, opening_cash_minor, cash_sales_minor,
      gross_sales_minor, net_sales_minor, invoices_count, expected_cash_minor, actual_cash_minor,
      variance_minor, cash_expenses_minor, collections_summary, closed_by, closed_at, created_at
    ) VALUES (?, ?, ?, ?, 'closed', 10000, 50000, 75000, 70000, 3, 60000, 60000, 0, 0, '{"upi":25000}', ?, now(), now())`,
    ['dc_test_yday', tenantId, branchId, yesterdayStr, ownerUserId],
  );

  const datesRes = await api('GET', `/api/day-closing/closed-dates?branchId=${encodeURIComponent(branchId)}`, undefined, ownerToken);
  assert.equal(datesRes.status, 200, datesRes.text);
  assert.ok(datesRes.body.closedDates.some((d: any) => d.bdate === yesterdayStr));

  const detailRes = await api('GET', `/api/day-closing/closed-date-detail?bdate=${yesterdayStr}&branchId=${encodeURIComponent(branchId)}`, undefined, ownerToken);
  assert.equal(detailRes.status, 200, detailRes.text);
  assert.equal(detailRes.body.detail.originalSalesTotalMinor, 75000);
  assert.equal(detailRes.body.detail.upiSalesMinor, 25000);

  const itemRes = await api('POST', '/api/items', {
    name: 'Late Sale Saree',
    unit: 'pcs',
    priceMinor: 100000,
    costMinor: 60000,
    taxRateBp: 0,
    openingStockMilli: 5000,
  }, ownerToken);
  assert.equal(itemRes.status, 200, itemRes.text);

  // Cashier must be rejected
  const cashierLate = await api('POST', '/api/invoices', {
    branchId,
    counter: 'COUNTER-1',
    customerPhone: '9876500001',
    isLateSale: true,
    businessDate: yesterdayStr,
    lateSaleReason: 'Attempt',
    lines: [{ itemId: itemRes.body.item.id, name: 'Late Sale Saree', qtyMilli: 1000, priceMinor: 100000, taxRateBp: 0 }],
    payments: [{ method: 'cash', amountMinor: 100000 }],
  }, cashierToken);
  assert.equal(cashierLate.status, 400);
  assert.equal(cashierLate.body.error.code, 'FORBIDDEN');

  // Today's date must be rejected
  const todayLate = await api('POST', '/api/invoices', {
    branchId,
    counter: 'COUNTER-1',
    customerPhone: '9876500002',
    isLateSale: true,
    businessDate: todayStr,
    lateSaleReason: 'Today attempt',
    lines: [{ itemId: itemRes.body.item.id, name: 'Late Sale Saree', qtyMilli: 1000, priceMinor: 100000, taxRateBp: 0 }],
    payments: [{ method: 'cash', amountMinor: 100000 }],
  }, ownerToken);
  assert.equal(todayLate.status, 400);
  assert.equal(todayLate.body.error.code, 'DATE_NOT_CLOSED');

  // Valid Late Sale Entry for closed date
  const validLate = await api('POST', '/api/invoices', {
    branchId,
    counter: 'COUNTER-1',
    customerPhone: '9876500003',
    customerName: 'Late Customer',
    isLateSale: true,
    businessDate: yesterdayStr,
    lateSaleReason: 'Missed offline bill before closing',
    lines: [{ itemId: itemRes.body.item.id, name: 'Late Sale Saree', qtyMilli: 1000, priceMinor: 100000, taxRateBp: 0 }],
    payments: [{ method: 'cash', amountMinor: 100000 }],
  }, ownerToken);
  assert.equal(validLate.status, 200, validLate.text);

  const adjRow = await db.one<any>(
    `SELECT * FROM day_closing_adjustments WHERE tenant_id = ? AND invoice_id = ?`,
    [tenantId, validLate.body.invoiceId],
  );
  assert.ok(adjRow);
  assert.equal(adjRow.adjustmentType ?? adjRow.adjustment_type, 'late_sale');

  const detailAfter = await api('GET', `/api/day-closing/closed-date-detail?bdate=${yesterdayStr}&branchId=${encodeURIComponent(branchId)}`, undefined, ownerToken);
  assert.equal(detailAfter.status, 200);
  assert.equal(detailAfter.body.detail.lateSalesCount, 1);
  assert.equal(detailAfter.body.detail.lateSalesTotalMinor, 100000);
  assert.equal(detailAfter.body.detail.revisedSalesTotalMinor, 175000);
});

test('Flow 3: Exchange damaged quarantine into damaged_stock + replacement invoice offset on bulk-import', async () => {
  const kurta = await api('POST', '/api/items', {
    name: 'Banarasi Kurta',
    unit: 'pcs',
    priceMinor: 200000,
    costMinor: 120000,
    taxRateBp: 0,
    openingStockMilli: 5000,
  }, ownerToken);
  assert.equal(kurta.status, 200, kurta.text);

  const kurtaId = kurta.body.item.id;

  const sale = await api('POST', '/api/invoices', {
    branchId,
    counter: 'COUNTER-1',
    customerPhone: '9876511111',
    lines: [{ itemId: kurtaId, name: 'Banarasi Kurta', qtyMilli: 2000, priceMinor: 200000, taxRateBp: 0 }],
    payments: [{ method: 'cash', amountMinor: 400000 }],
  }, cashierToken);
  assert.equal(sale.status, 200, sale.text);

  const invDetail = await api('GET', `/api/invoices/${sale.body.invoiceId}`, undefined, ownerToken);
  assert.equal(invDetail.status, 200, invDetail.text);
  const origLineId = invDetail.body.lines[0].id;

  const replItem = await api('POST', '/api/items', {
    name: 'Linen Tunic',
    unit: 'pcs',
    priceMinor: 200000,
    costMinor: 120000,
    taxRateBp: 0,
    openingStockMilli: 3000,
  }, ownerToken);
  assert.equal(replItem.status, 200, replItem.text);
  const replItemId = replItem.body.item.id;

  // Exchange 1 damaged kurta for 1 linen tunic
  const exRes = await api('POST', '/api/exchanges', {
    branchId,
    counter: 'COUNTER-1',
    origInvoiceId: sale.body.invoiceId,
    customerPhone: '9876511111',
    returnLines: [{
      origInvoiceId: sale.body.invoiceId,
      origLineId,
      returnQtyMilli: 1000,
      condition: 'damaged',
      reason: 'Torn sleeve on exchange',
    }],
    newLines: [{
      itemId: replItemId,
      name: 'Linen Tunic',
      qtyMilli: 1000,
      priceMinor: 200000,
      taxRateBp: 0,
    }],
    paymentMethod: 'cash',
  }, ownerToken);
  assert.equal(exRes.status, 200, exRes.text);

  // Kurta must still have 3000 sellable stock (5000 - 2000 sold, damaged return must NOT enter stock_moves)
  const kurtaStock = await db.one<any>(
    `SELECT COALESCE(SUM(qty_milli), 0)::bigint AS stock FROM stock_moves WHERE tenant_id = ? AND item_id = ?`,
    [tenantId, kurtaId],
  );
  assert.equal(Number(kurtaStock.stock), 3000);

  const dmgRows = await db.query<any>(
    `SELECT * FROM damaged_stock WHERE tenant_id = ? AND item_id = ?`,
    [tenantId, kurtaId],
  );
  assert.equal(dmgRows.length, 1);
  assert.equal(dmgRows[0].status, 'DAMAGED');
  assert.equal(Number(dmgRows[0].qtyMilli ?? dmgRows[0].qty_milli), 1000);

  // Test supplier return -> supplier replacement -> bulk import deduction
  const supRes = await api('POST', '/api/parties', {
    name: 'Weaver Mill',
    type: 'supplier',
    phone: '9911223344',
  }, ownerToken);
  assert.equal(supRes.status, 200, supRes.text);
  const weaverSupId = supRes.body.id ?? supRes.body.party?.id;

  const srRes = await api('POST', '/api/inventory/supplier-returns', {
    supplierId: weaverSupId,
    lines: [{ itemId: kurtaId, damagedStockId: dmgRows[0].id, qtyMilli: 1000, returnReason: 'Damaged kurta return' }],
    notes: 'Send defective kurta back',
  }, ownerToken);
  assert.equal(srRes.status, 200, srRes.text);
  const srId = srRes.body.supplierReturn.id;
  const srLineRow = await db.one<any>(
    `SELECT id FROM supplier_return_lines WHERE tenant_id = ? AND return_id = ? LIMIT 1`,
    [tenantId, srId],
  );
  const srLineId = srLineRow.id;

  const dispRes = await api('POST', `/api/inventory/supplier-returns/${srId}/dispatch`, {}, ownerToken);
  assert.equal(dispRes.status, 200, dispRes.text);

  const srepRes = await api('POST', '/api/inventory/supplier-replacements', {
    returnId: srId,
    returnLineId: srLineId,
    supplierInvoiceNo: 'SUP-REP-99',
    replacementItemId: kurtaId,
    deliveredQtyMilli: 1000,
  }, ownerToken);
  assert.equal(srepRes.status, 200, srepRes.text);
  const repId = srepRes.body.supplierReplacements?.[0]?.id ?? srepRes.body.replacements?.[0]?.id ?? srepRes.body.replacement?.id;
  assert.ok(repId, srepRes.text);

  // By-invoice lookup returns our replacement
  const byInv = await api('GET', '/api/inventory/supplier-replacements/by-invoice?invoiceNo=SUP-REP-99', undefined, ownerToken);
  assert.equal(byInv.status, 200, byInv.text);
  assert.equal(byInv.body.replacements.length, 1);
  assert.equal(Number(byInv.body.totalAlreadyReceivedMilli), 1000);

  // Kurta stock went up to 4000 from replacement receipt (3000 + 1000)
  const kurtaStockBeforeImport = await db.one<any>(
    `SELECT COALESCE(SUM(qty_milli), 0)::bigint AS stock FROM stock_moves WHERE tenant_id = ? AND item_id = ?`,
    [tenantId, kurtaId],
  );
  assert.equal(Number(kurtaStockBeforeImport.stock), 4000);

  // Now import SUP-REP-99 with 3000 milli Banarasi Kurta -> only +2000 net should be added!
  const impRepRes = await api('POST', '/api/items/bulk-import', {
    importId: 'imp_rep_99',
    branchId,
    supplierId: weaverSupId,
    supplierInvoiceNumber: 'SUP-REP-99',
    rows: [{
      name: 'Banarasi Kurta',
      unit: 'pcs',
      priceMinor: 200000,
      costMinor: 120000,
      taxRateBp: 0,
      openingQtyMilli: 3000,
      isRestock: true,
      matchedItemId: kurtaId,
      reconciledReplacementQtyMilli: 1000,
      replacementId: repId,
    }],
  }, ownerToken);
  assert.equal(impRepRes.status, 200, impRepRes.text);

  const kurtaStockAfterImport = await db.one<any>(
    `SELECT COALESCE(SUM(qty_milli), 0)::bigint AS stock FROM stock_moves WHERE tenant_id = ? AND item_id = ?`,
    [tenantId, kurtaId],
  );
  assert.equal(Number(kurtaStockAfterImport.stock), 6000);
});
