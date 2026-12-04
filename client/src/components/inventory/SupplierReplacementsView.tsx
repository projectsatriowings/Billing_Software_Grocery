import React, { useState, useEffect, useCallback } from 'react';
import type { SupplierReplacement, Role, Item, Party } from '../../api.ts';
import {
  fetchSupplierReplacements,
  fetchSupplierReplacementMovements,
  classifyUnverifiedReplacement,
  fetchPendingSupplierClaims,
} from '../../api.ts';
import { Pagination } from '../common/Pagination.tsx';

interface SupplierReplacementsViewProps {
  items?: Item[];
  suppliers?: Party[];
  userRole?: Role;
  showToast: (msg: string) => void;
  onNavigateToReturns?: () => void;
}

export const SupplierReplacementsView: React.FC<SupplierReplacementsViewProps> = ({
  items = [],
  suppliers = [],
  userRole,
  showToast,
  onNavigateToReturns,
}) => {
  const [replacements, setReplacements] = useState<SupplierReplacement[]>([]);
  const [loading, setLoading] = useState<boolean>(true);

  // Filters
  const [search, setSearch] = useState<string>('');
  const [supplierIdFilter, setSupplierIdFilter] = useState<string>('');
  const [itemIdFilter, setItemIdFilter] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<string>('ALL');
  const [fromDate, setFromDate] = useState<string>('');
  const [toDate, setToDate] = useState<string>('');
  const [page, setPage] = useState<number>(1);
  const [pageSize, setPageSize] = useState<number>(10);

  // Details Modal & Stock Movements
  const [selectedReplacement, setSelectedReplacement] = useState<SupplierReplacement | null>(null);
  const [movements, setMovements] = useState<any[]>([]);
  const [loadingMovements, setLoadingMovements] = useState<boolean>(false);

  // Unverified Resolution Modal
  const [resolvingRep, setResolvingRep] = useState<SupplierReplacement | null>(null);
  const [targetClassification, setTargetClassification] = useState<'FREE_REPLACEMENT' | 'CLAIM_ADJUSTMENT' | 'PAID_PURCHASE' | 'SCRAP_OR_DEFECTIVE'>('FREE_REPLACEMENT');
  const [resolutionReason, setResolutionReason] = useState<string>('');
  const [resolutionNotes, setResolutionNotes] = useState<string>('');
  const [pendingClaims, setPendingClaims] = useState<any[]>([]);
  const [selectedAdjustedLineId, setSelectedAdjustedLineId] = useState<string>('');
  const [resolutionCostStr, setResolutionCostStr] = useState<string>('');
  const [resolutionTaxRateBp, setResolutionTaxRateBp] = useState<number>(500);
  const [submittingResolution, setSubmittingResolution] = useState<boolean>(false);

  const isManagerOrOwner = ['owner', 'manager', 'admin'].includes(userRole || '');

  const loadData = useCallback(async () => {
    try {
      setLoading(true);
      const res = await fetchSupplierReplacements({
        search: search || undefined,
        supplierId: supplierIdFilter || undefined,
        itemId: itemIdFilter || undefined,
        statusFilter: statusFilter !== 'ALL' ? statusFilter : undefined,
        from: fromDate || undefined,
        to: toDate || undefined,
      });
      setReplacements(res.supplierReplacements || []);
    } catch (err: any) {
      showToast(err.message || 'Failed to load supplier replacements.');
    } finally {
      setLoading(false);
    }
  }, [search, supplierIdFilter, itemIdFilter, statusFilter, fromDate, toDate, showToast]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  // Open details and load stock movements
  const handleOpenDetails = async (rep: SupplierReplacement) => {
    setSelectedReplacement(rep);
    setLoadingMovements(true);
    try {
      const res = await fetchSupplierReplacementMovements(rep.id);
      setMovements(res.stockMoves || []);
    } catch {
      setMovements([]);
    } finally {
      setLoadingMovements(false);
    }
  };

  // Open Unverified Resolution Modal
  const handleOpenResolutionModal = async (rep: SupplierReplacement) => {
    setResolvingRep(rep);
    setTargetClassification('FREE_REPLACEMENT');
    setResolutionReason('');
    setResolutionNotes('');
    setResolutionCostStr('0');
    if (rep.supplierId || rep.supplier_id) {
      try {
        const res = await fetchPendingSupplierClaims({
          supplierId: (rep.supplierId || rep.supplier_id)!,
          excludeReturnId: rep.returnId || rep.return_id,
        });
        setPendingClaims(res.pendingClaims || []);
        if (res.pendingClaims && res.pendingClaims.length > 0) {
          setSelectedAdjustedLineId(res.pendingClaims[0].line_id);
        }
      } catch {
        setPendingClaims([]);
      }
    }
  };

  const handleConfirmResolution = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!resolvingRep) return;
    if (!resolutionReason.trim()) {
      showToast('Mandatory classification resolution reason required.');
      return;
    }

    try {
      setSubmittingResolution(true);
      const selectedClaim = pendingClaims.find((c) => c.line_id === selectedAdjustedLineId);
      await classifyUnverifiedReplacement(resolvingRep.id, {
        targetClassification,
        reason: resolutionReason.trim(),
        notes: resolutionNotes || undefined,
        adjustedReturnId: targetClassification === 'CLAIM_ADJUSTMENT' ? selectedClaim?.return_id : undefined,
        adjustedReturnLineId: targetClassification === 'CLAIM_ADJUSTMENT' ? selectedAdjustedLineId : undefined,
        extraCostMinor: targetClassification === 'PAID_PURCHASE' ? Math.round(parseFloat(resolutionCostStr || '0') * 100) : undefined,
        extraTaxRateBp: targetClassification === 'PAID_PURCHASE' ? resolutionTaxRateBp : undefined,
        supplierInvoiceNo: targetClassification === 'PAID_PURCHASE' ? resolvingRep.challanNo : undefined,
      });

      showToast(`Successfully classified unverified quantity as ${targetClassification}.`);
      setResolvingRep(null);
      if (selectedReplacement?.id === resolvingRep.id) {
        setSelectedReplacement(null);
      }
      loadData();
    } catch (err: any) {
      showToast(err.message || 'Failed to resolve unverified replacement.');
    } finally {
      setSubmittingResolution(false);
    }
  };

  const formatDate = (val?: string | Date | null) => {
    if (!val) return '—';
    try {
      const d = new Date(val);
      if (isNaN(d.getTime())) return String(val);
      return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
    } catch {
      return String(val);
    }
  };

  const getExtraClassificationBadge = (cls?: string) => {
    switch (cls) {
      case 'FREE_REPLACEMENT':
        return (
          <span style={{ backgroundColor: '#dcfce7', color: '#15803d', padding: '0.2rem 0.5rem', borderRadius: '4px', fontSize: '0.725rem', fontWeight: 700 }}>
            🎁 Extra Free Goodwill
          </span>
        );
      case 'CLAIM_ADJUSTMENT':
        return (
          <span style={{ backgroundColor: '#dbeafe', color: '#1e40af', padding: '0.2rem 0.5rem', borderRadius: '4px', fontSize: '0.725rem', fontWeight: 700 }}>
            🔗 Settle Other Claim
          </span>
        );
      case 'PAID_PURCHASE':
        return (
          <span style={{ backgroundColor: '#ede9fe', color: '#6d28d9', padding: '0.2rem 0.5rem', borderRadius: '4px', fontSize: '0.725rem', fontWeight: 700 }}>
            💰 Paid Purchase
          </span>
        );
      case 'UNVERIFIED':
        return (
          <span style={{ backgroundColor: '#fee2e2', color: '#b91c1c', padding: '0.2rem 0.5rem', borderRadius: '4px', fontSize: '0.725rem', fontWeight: 700 }}>
            ⚠️ Unconfirmed / Quarantined
          </span>
        );
      default:
        return <span style={{ color: '#94a3b8', fontSize: '0.75rem' }}>None (Exact Claim)</span>;
    }
  };

  const getConfirmationBadge = (status?: string) => {
    switch (status) {
      case 'CONFIRMED':
        return <span style={{ color: '#059669', fontWeight: 600, fontSize: '0.75rem' }}>✓ Confirmed</span>;
      case 'PENDING_CONFIRMATION':
        return <span style={{ color: '#ea580c', fontWeight: 700, fontSize: '0.75rem' }}>⏳ Pending Vendor Confirm</span>;
      case 'RESOLVED':
        return <span style={{ color: '#2563eb', fontWeight: 600, fontSize: '0.75rem' }}>✓ Resolved</span>;
      default:
        return <span style={{ color: '#059669', fontSize: '0.75rem' }}>Confirmed</span>;
    }
  };

  return (
    <div style={{ padding: '1.5rem', backgroundColor: '#f8fafc', minHeight: '100%' }}>
      {/* Header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.25rem' }}>
        <div>
          <h2 style={{ fontSize: '1.5rem', fontWeight: 700, color: '#0f172a', margin: 0 }}>
            Supplier Replacement Register
          </h2>
          <p style={{ margin: '0.25rem 0 0', color: '#64748b', fontSize: '0.875rem' }}>
            Comprehensive audit log of replacement goods received from vendors with extra quantity tracking
          </p>
        </div>
        {onNavigateToReturns && (
          <button
            onClick={onNavigateToReturns}
            style={{
              padding: '0.6rem 1.25rem',
              backgroundColor: '#059669',
              color: '#fff',
              border: 'none',
              borderRadius: '8px',
              fontWeight: 700,
              fontSize: '0.875rem',
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: '0.5rem',
              boxShadow: '0 2px 4px rgba(5, 150, 105, 0.2)',
            }}
          >
            <span>+</span> Receive Against Return
          </button>
        )}
      </div>

      {/* Accounting Guarantee Box */}
      <div
        style={{
          backgroundColor: '#eff6ff',
          border: '1px solid #bfdbfe',
          borderRadius: '10px',
          padding: '0.75rem 1rem',
          marginBottom: '1.25rem',
          fontSize: '0.825rem',
          color: '#1e40af',
          display: 'flex',
          alignItems: 'center',
          gap: '0.75rem',
        }}
      >
        <span style={{ fontSize: '1.2rem' }}>⚖️</span>
        <div>
          <strong>Accounting & Inventory Guarantee:</strong> Original replacement and additional free goods restore inventory without creating duplicate purchase payables or duplicate GST Input Tax Credit (ITC). Paid additional quantities are separately billed and added to supplier payables.
        </div>
      </div>

      {/* Status Filter Tabs */}
      <div style={{ display: 'flex', gap: '0.5rem', marginBottom: '1rem', flexWrap: 'wrap' }}>
        {[
          { id: 'ALL', label: 'All Replacements' },
          { id: 'HAS_EXTRA', label: '⚡ Has Additional Qty' },
          { id: 'UNVERIFIED', label: '⚠️ Unverified Quarantined' },
          { id: 'DAMAGED', label: '✗ Damaged / Defective' },
          { id: 'PARTIALLY_RECEIVED', label: '⏳ Partially Replaced' },
          { id: 'FULLY_RECEIVED', label: '✓ Fully Replaced' },
          { id: 'PENDING_REPLACEMENT', label: '📦 Open Pending Returns' },
        ].map((tab) => (
          <button
            key={tab.id}
            onClick={() => setStatusFilter(tab.id)}
            style={{
              padding: '0.45rem 0.85rem',
              borderRadius: '6px',
              border: statusFilter === tab.id ? '2px solid #2563eb' : '1px solid #cbd5e1',
              backgroundColor: statusFilter === tab.id ? '#eff6ff' : '#fff',
              color: statusFilter === tab.id ? '#1e40af' : '#475569',
              fontWeight: statusFilter === tab.id ? 700 : 500,
              fontSize: '0.8rem',
              cursor: 'pointer',
            }}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* Search & Dynamic Filters Bar */}
      <div
        style={{
          backgroundColor: '#fff',
          padding: '1rem 1.25rem',
          borderRadius: '10px',
          border: '1px solid #e2e8f0',
          marginBottom: '1.25rem',
          display: 'grid',
          gridTemplateColumns: '2fr 1.2fr 1.2fr 1fr 1fr auto',
          gap: '0.75rem',
          alignItems: 'center',
        }}
      >
        <div>
          <input
            type="text"
            placeholder="Search by Replacement #, Return #, Challan #, Vendor, Product, SKU..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            style={{
              width: '100%',
              padding: '0.5rem 0.75rem',
              border: '1px solid #cbd5e1',
              borderRadius: '6px',
              fontSize: '0.85rem',
              boxSizing: 'border-box',
            }}
          />
        </div>

        <div>
          <select
            value={supplierIdFilter}
            onChange={(e) => setSupplierIdFilter(e.target.value)}
            style={{ width: '100%', padding: '0.5rem 0.75rem', border: '1px solid #cbd5e1', borderRadius: '6px', fontSize: '0.85rem' }}
          >
            <option value="">All Suppliers</option>
            {suppliers.map((s) => (
              <option key={s.id} value={s.id}>{s.name}</option>
            ))}
          </select>
        </div>

        <div>
          <select
            value={itemIdFilter}
            onChange={(e) => setItemIdFilter(e.target.value)}
            style={{ width: '100%', padding: '0.5rem 0.75rem', border: '1px solid #cbd5e1', borderRadius: '6px', fontSize: '0.85rem' }}
          >
            <option value="">All Products</option>
            {items.map((it) => (
              <option key={it.id} value={it.id}>{it.name}</option>
            ))}
          </select>
        </div>

        <div>
          <input
            type="date"
            placeholder="From Date"
            value={fromDate}
            onChange={(e) => setFromDate(e.target.value)}
            style={{ width: '100%', padding: '0.45rem', border: '1px solid #cbd5e1', borderRadius: '6px', fontSize: '0.8rem' }}
          />
        </div>

        <div>
          <input
            type="date"
            placeholder="To Date"
            value={toDate}
            onChange={(e) => setToDate(e.target.value)}
            style={{ width: '100%', padding: '0.45rem', border: '1px solid #cbd5e1', borderRadius: '6px', fontSize: '0.8rem' }}
          />
        </div>

        <button
          onClick={loadData}
          style={{
            padding: '0.5rem 1rem',
            backgroundColor: '#f1f5f9',
            border: '1px solid #cbd5e1',
            borderRadius: '6px',
            fontSize: '0.85rem',
            fontWeight: 600,
            cursor: 'pointer',
          }}
        >
          Filter
        </button>
      </div>

      {/* Main Register Table */}
      <div
        style={{
          backgroundColor: '#fff',
          borderRadius: '10px',
          border: '1px solid #e2e8f0',
          overflowX: 'auto',
          boxShadow: '0 1px 3px rgba(0,0,0,0.05)',
        }}
      >
        <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', fontSize: '0.825rem' }}>
          <thead>
            <tr style={{ backgroundColor: '#f8fafc', borderBottom: '1px solid #e2e8f0' }}>
              <th style={{ padding: '0.75rem 0.85rem', fontWeight: 700, color: '#475569' }}>Ref & Date</th>
              <th style={{ padding: '0.75rem 0.85rem', fontWeight: 700, color: '#475569' }}>Supplier & References</th>
              <th style={{ padding: '0.75rem 0.85rem', fontWeight: 700, color: '#475569' }}>Product & Variant</th>
              <th style={{ padding: '0.75rem 0.85rem', fontWeight: 700, color: '#475569' }}>Claim vs Delivered</th>
              <th style={{ padding: '0.75rem 0.85rem', fontWeight: 700, color: '#475569' }}>Additional Qty & Classification</th>
              <th style={{ padding: '0.75rem 0.85rem', fontWeight: 700, color: '#475569' }}>Inventory Breakdown</th>
              <th style={{ padding: '0.75rem 0.85rem', fontWeight: 700, color: '#475569' }}>Status & Receiver</th>
              <th style={{ padding: '0.75rem 0.85rem', fontWeight: 700, color: '#475569', textAlign: 'center' }}>Actions</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr>
                <td colSpan={8} style={{ padding: '3rem', textAlign: 'center', color: '#94a3b8' }}>
                  Loading supplier replacement records...
                </td>
              </tr>
            ) : replacements.length === 0 ? (
              <tr>
                <td colSpan={8} style={{ padding: '3rem', textAlign: 'center', color: '#94a3b8' }}>
                  No supplier replacements match the selected filters.
                </td>
              </tr>
            ) : (
              (() => {
                const startIdx = (page - 1) * pageSize;
                const paginatedReplacements = replacements.slice(startIdx, startIdx + pageSize);
                return paginatedReplacements.map((rep) => {
                const repNum = rep.replacementNumber || rep.replacement_number;
                const recDate = rep.receivedDate || rep.received_date;
                const retNum = rep.returnNumber || rep.return_number;
                const suppName = rep.supplierName || rep.supplier_name;
                const origPurNum = rep.originalPurchaseNumber || rep.original_purchase_number;
                const itemName = rep.replacementItemName || rep.replacement_item_name || rep.originalItemName || rep.original_item_name;
                const origDefective = ((rep.originalDefectiveQtyMilli ?? rep.original_defective_qty_milli ?? 0) / 1000).toFixed(1);
                const deliveredQty = ((rep.deliveredQtyMilli ?? rep.delivered_qty_milli ?? rep.qtyMilli ?? rep.qty_milli ?? 0) / 1000).toFixed(1);
                const claimedQty = ((rep.claimedQtyMilli ?? rep.claimed_qty_milli ?? rep.qtyMilli ?? rep.qty_milli ?? 0) / 1000).toFixed(1);
                const extraQty = ((rep.extraQtyMilli ?? rep.extra_qty_milli ?? 0) / 1000).toFixed(1);
                const extraCls = rep.extraClassification || rep.extra_classification;
                const saleableQty = ((rep.totalSaleableQtyMilli ?? rep.total_saleable_qty_milli ?? 0) / 1000).toFixed(1);
                const damagedQty = ((rep.totalDamagedQtyMilli ?? rep.total_damaged_qty_milli ?? 0) / 1000).toFixed(1);
                const unverifiedQty = ((rep.extraUnverifiedQtyMilli ?? rep.extra_unverified_qty_milli ?? 0) / 1000).toFixed(1);
                const remainingPending = ((rep.linePendingQtyMilli ?? rep.line_pending_qty_milli ?? 0) / 1000).toFixed(1);
                const isUnverified = Number(unverifiedQty) > 0 || extraCls === 'UNVERIFIED' || rep.supplierConfirmationStatus === 'PENDING_CONFIRMATION' || rep.supplier_confirmation_status === 'PENDING_CONFIRMATION';

                return (
                  <tr key={rep.id} style={{ borderBottom: '1px solid #f1f5f9' }}>
                    {/* Ref & Date */}
                    <td style={{ padding: '0.85rem', verticalAlign: 'top' }}>
                      <div style={{ fontWeight: 700, color: '#0f172a' }}>{repNum}</div>
                      <div style={{ fontSize: '0.725rem', color: '#059669', fontWeight: 600 }}>{formatDate(recDate)}</div>
                      <div style={{ fontSize: '0.725rem', color: '#64748b', marginTop: '0.15rem' }}>
                        Challan: {rep.challanNo || rep.challan_no || 'N/A'}
                      </div>
                    </td>

                    {/* Supplier & References */}
                    <td style={{ padding: '0.85rem', verticalAlign: 'top' }}>
                      <div style={{ fontWeight: 600, color: '#1e293b' }}>{suppName || 'Vendor'}</div>
                      <div style={{ fontSize: '0.725rem', color: '#2563eb', fontWeight: 600 }}>
                        Return Ref: {retNum}
                      </div>
                      {origPurNum && (
                        <div style={{ fontSize: '0.725rem', color: '#64748b' }}>
                          Orig Purchase: {origPurNum}
                        </div>
                      )}
                    </td>

                    {/* Product & Variant */}
                    <td style={{ padding: '0.85rem', verticalAlign: 'top' }}>
                      <strong style={{ color: '#0f172a' }}>{itemName}</strong>
                      <div style={{ fontSize: '0.725rem', color: '#64748b' }}>
                        SKU: {rep.replacementSku || rep.replacement_sku || rep.originalSku || rep.original_sku || 'N/A'}
                      </div>
                      <div style={{ fontSize: '0.725rem', color: '#475569', display: 'flex', gap: '0.35rem', flexWrap: 'wrap', marginTop: '0.2rem' }}>
                        {rep.size && <span>Size: {rep.size}</span>}
                        {rep.colour && <span>Color: {rep.colour}</span>}
                        {rep.rollNo || rep.roll_no ? <span>Roll: {rep.rollNo || rep.roll_no}</span> : null}
                        {rep.batchNo || rep.batch_no ? <span>Batch: {rep.batchNo || rep.batch_no}</span> : null}
                      </div>
                    </td>

                    {/* Claim vs Delivered */}
                    <td style={{ padding: '0.85rem', verticalAlign: 'top' }}>
                      <div>
                        <span style={{ color: '#64748b', fontSize: '0.725rem' }}>Delivered: </span>
                        <strong style={{ color: '#0f172a' }}>{deliveredQty} {rep.unit}</strong>
                      </div>
                      <div style={{ fontSize: '0.725rem', color: '#16a34a' }}>
                        Claim Accepted: {claimedQty} {rep.unit}
                      </div>
                      <div style={{ fontSize: '0.725rem', color: '#d97706' }}>
                        Remaining Claim: {remainingPending} {rep.unit}
                      </div>
                    </td>

                    {/* Additional Qty & Classification */}
                    <td style={{ padding: '0.85rem', verticalAlign: 'top' }}>
                      {Number(extraQty) > 0 ? (
                        <div>
                          <div style={{ fontWeight: 700, color: '#b45309', marginBottom: '0.2rem' }}>
                            +{extraQty} {rep.unit}
                          </div>
                          {getExtraClassificationBadge(extraCls)}
                          {(rep.adjustedReturnNumber || rep.adjusted_return_number) && (
                            <div style={{ fontSize: '0.725rem', color: '#1d4ed8', marginTop: '0.2rem' }}>
                              Settles: {rep.adjustedReturnNumber || rep.adjusted_return_number}
                            </div>
                          )}
                          {(rep.extraPurchaseNumber || rep.extra_purchase_number) && (
                            <div style={{ fontSize: '0.725rem', color: '#6d28d9', marginTop: '0.2rem' }}>
                              Purchase: {rep.extraPurchaseNumber || rep.extra_purchase_number}
                            </div>
                          )}
                        </div>
                      ) : (
                        <span style={{ color: '#94a3b8' }}>—</span>
                      )}
                    </td>

                    {/* Inventory Breakdown */}
                    <td style={{ padding: '0.85rem', verticalAlign: 'top' }}>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
                        <span style={{ color: '#059669', fontWeight: 600, fontSize: '0.75rem' }}>
                          ✓ Saleable: {saleableQty} {rep.unit}
                        </span>
                        {Number(damagedQty) > 0 && (
                          <span style={{ color: '#dc2626', fontWeight: 600, fontSize: '0.75rem' }}>
                            ✗ Damaged: {damagedQty} {rep.unit}
                          </span>
                        )}
                        {Number(unverifiedQty) > 0 && (
                          <span style={{ color: '#ea580c', fontWeight: 700, fontSize: '0.75rem' }}>
                            ⚠️ Unverified: {unverifiedQty} {rep.unit}
                          </span>
                        )}
                      </div>
                    </td>

                    {/* Status & Receiver */}
                    <td style={{ padding: '0.85rem', verticalAlign: 'top' }}>
                      <div>{getConfirmationBadge(rep.supplierConfirmationStatus || rep.supplier_confirmation_status)}</div>
                      <div style={{ fontSize: '0.725rem', color: '#64748b', marginTop: '0.2rem' }}>
                        Rec: {rep.receiverName || rep.receiver_name || 'Staff'}
                      </div>
                      {(rep.approverName || rep.approver_name) && (
                        <div style={{ fontSize: '0.725rem', color: '#059669' }}>
                          Appr: {rep.approverName || rep.approver_name}
                        </div>
                      )}
                    </td>

                    {/* Actions */}
                    <td style={{ padding: '0.85rem', verticalAlign: 'top', textAlign: 'center' }}>
                      <button
                        onClick={() => handleOpenDetails(rep)}
                        style={{
                          padding: '0.35rem 0.65rem',
                          backgroundColor: '#f1f5f9',
                          border: '1px solid #cbd5e1',
                          borderRadius: '6px',
                          fontSize: '0.75rem',
                          fontWeight: 600,
                          color: '#334155',
                          cursor: 'pointer',
                          display: 'block',
                          width: '100%',
                          marginBottom: isUnverified ? '0.35rem' : '0',
                        }}
                      >
                        View Details
                      </button>

                      {isUnverified && isManagerOrOwner && (
                        <button
                          onClick={() => handleOpenResolutionModal(rep)}
                          style={{
                            padding: '0.35rem 0.65rem',
                            backgroundColor: '#ea580c',
                            border: 'none',
                            borderRadius: '6px',
                            fontSize: '0.75rem',
                            fontWeight: 700,
                            color: '#fff',
                            cursor: 'pointer',
                            display: 'block',
                            width: '100%',
                          }}
                        >
                          Resolve Extra
                        </button>
                      )}
                    </td>
                  </tr>
                );
              });
            })()
            )}
          </tbody>
        </table>
        <Pagination
          currentPage={page}
          totalItems={replacements.length}
          pageSize={pageSize}
          onPageChange={(p) => setPage(p)}
          onPageSizeChange={(sz) => {
            setPageSize(sz);
            setPage(1);
          }}
          pageSizeOptions={[5, 10, 20, 50]}
          itemLabel="replacements"
        />
      </div>

      {/* FULL RECEIPT DETAILS & STOCK MOVEMENTS MODAL */}
      {selectedReplacement && (
        <div
          style={{
            position: 'fixed',
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            backgroundColor: 'rgba(15, 23, 42, 0.65)',
            backdropFilter: 'blur(3px)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 1100,
            padding: '1rem',
          }}
        >
          <div
            style={{
              backgroundColor: '#fff',
              borderRadius: '16px',
              width: '100%',
              maxWidth: '780px',
              maxHeight: '90vh',
              overflowY: 'auto',
              boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.25)',
              padding: '1.75rem',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid #e2e8f0', paddingBottom: '1rem', marginBottom: '1.25rem' }}>
              <div>
                <h3 style={{ margin: 0, fontSize: '1.25rem', fontWeight: 700, color: '#0f172a' }}>
                  Replacement Receipt Details: {selectedReplacement.replacementNumber || selectedReplacement.replacement_number}
                </h3>
                <p style={{ margin: '0.2rem 0 0', color: '#64748b', fontSize: '0.85rem' }}>
                  Supplier: {selectedReplacement.supplierName || selectedReplacement.supplier_name} | Received: {formatDate(selectedReplacement.receivedDate || selectedReplacement.received_date)}
                </p>
              </div>
              <button
                onClick={() => setSelectedReplacement(null)}
                style={{ background: '#f1f5f9', border: 'none', borderRadius: '8px', width: '32px', height: '32px', fontSize: '1.2rem', cursor: 'pointer' }}
              >
                ×
              </button>
            </div>

            {/* Receipt Summary Grid */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '1rem', marginBottom: '1.5rem', backgroundColor: '#f8fafc', padding: '1rem', borderRadius: '10px', border: '1px solid #e2e8f0', fontSize: '0.85rem' }}>
              <div>
                <span style={{ color: '#64748b', display: 'block', fontSize: '0.75rem' }}>Return Reference</span>
                <strong style={{ color: '#2563eb' }}>{selectedReplacement.returnNumber || selectedReplacement.return_number}</strong>
              </div>
              <div>
                <span style={{ color: '#64748b', display: 'block', fontSize: '0.75rem' }}>Challan / LR #</span>
                <strong>{selectedReplacement.challanNo || selectedReplacement.challan_no || 'N/A'}</strong>
              </div>
              <div>
                <span style={{ color: '#64748b', display: 'block', fontSize: '0.75rem' }}>Original Purchase Ref</span>
                <span>{selectedReplacement.originalPurchaseNumber || selectedReplacement.original_purchase_number || 'Direct Defect'}</span>
              </div>
              <div>
                <span style={{ color: '#64748b', display: 'block', fontSize: '0.75rem' }}>Physical Quantity Delivered</span>
                <strong style={{ fontSize: '1rem', color: '#0f172a' }}>
                  {((selectedReplacement.deliveredQtyMilli ?? selectedReplacement.delivered_qty_milli ?? selectedReplacement.qtyMilli ?? selectedReplacement.qty_milli ?? 0) / 1000).toFixed(1)} {selectedReplacement.unit}
                </strong>
              </div>
              <div>
                <span style={{ color: '#64748b', display: 'block', fontSize: '0.75rem' }}>Claim Allocation</span>
                <strong style={{ color: '#059669' }}>
                  {((selectedReplacement.claimedQtyMilli ?? selectedReplacement.claimed_qty_milli ?? selectedReplacement.qtyMilli ?? selectedReplacement.qty_milli ?? 0) / 1000).toFixed(1)} {selectedReplacement.unit}
                </strong>
              </div>
              <div>
                <span style={{ color: '#64748b', display: 'block', fontSize: '0.75rem' }}>Additional Quantity</span>
                <strong style={{ color: '#b45309' }}>
                  +{((selectedReplacement.extraQtyMilli ?? selectedReplacement.extra_qty_milli ?? 0) / 1000).toFixed(1)} {selectedReplacement.unit}
                </strong>
              </div>
            </div>

            {/* Extra Goods & Confirmation */}
            {(selectedReplacement.extraQtyMilli ?? selectedReplacement.extra_qty_milli ?? 0) > 0 && (
              <div style={{ backgroundColor: '#fffbeb', border: '1px solid #fcd34d', padding: '1rem', borderRadius: '10px', marginBottom: '1.5rem', fontSize: '0.85rem' }}>
                <h4 style={{ margin: '0 0 0.5rem', fontSize: '0.875rem', fontWeight: 700, color: '#92400e' }}>
                  Additional Quantity Treatment: {getExtraClassificationBadge(selectedReplacement.extraClassification || selectedReplacement.extra_classification)}
                </h4>
                <div>
                  <strong>Supplier Confirmation Notes: </strong>
                  <span>{selectedReplacement.supplierConfirmationNotes || selectedReplacement.supplier_confirmation_notes || 'None recorded'}</span>
                </div>
                {selectedReplacement.adjustedReturnNumber && (
                  <div style={{ marginTop: '0.25rem' }}>
                    <strong>Adjusted Return Claim: </strong>
                    <span style={{ color: '#1e40af' }}>{selectedReplacement.adjustedReturnNumber}</span>
                  </div>
                )}
                {selectedReplacement.extraPurchaseNumber && (
                  <div style={{ marginTop: '0.25rem' }}>
                    <strong>Linked Purchase Invoice: </strong>
                    <span style={{ color: '#6d28d9' }}>{selectedReplacement.extraPurchaseNumber}</span>
                  </div>
                )}
              </div>
            )}

            {/* Associated Stock Movement Audit Trail */}
            <div>
              <h4 style={{ margin: '0 0 0.75rem', fontSize: '0.95rem', fontWeight: 700, color: '#1e293b' }}>
                Linked Stock Movements & Inventory Ledger
              </h4>
              {loadingMovements ? (
                <div style={{ padding: '1.5rem', textAlign: 'center', color: '#64748b' }}>Loading stock movements...</div>
              ) : movements.length === 0 ? (
                <div style={{ padding: '1rem', backgroundColor: '#f8fafc', borderRadius: '8px', color: '#64748b', textAlign: 'center', fontSize: '0.85rem' }}>
                  No saleable stock moves recorded (goods may be damaged, unverified, or quarantined).
                </div>
              ) : (
                <div style={{ border: '1px solid #e2e8f0', borderRadius: '8px', overflow: 'hidden' }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.8rem' }}>
                    <thead>
                      <tr style={{ backgroundColor: '#f1f5f9', borderBottom: '1px solid #e2e8f0' }}>
                        <th style={{ padding: '0.6rem 0.75rem', textAlign: 'left' }}>Movement Reason</th>
                        <th style={{ padding: '0.6rem 0.75rem', textAlign: 'left' }}>Item</th>
                        <th style={{ padding: '0.6rem 0.75rem', textAlign: 'right' }}>Qty Added</th>
                        <th style={{ padding: '0.6rem 0.75rem', textAlign: 'left' }}>Destination</th>
                        <th style={{ padding: '0.6rem 0.75rem', textAlign: 'left' }}>Notes</th>
                      </tr>
                    </thead>
                    <tbody>
                      {movements.map((sm) => (
                        <tr key={sm.id} style={{ borderBottom: '1px solid #f8fafc' }}>
                          <td style={{ padding: '0.6rem 0.75rem', fontWeight: 600, color: '#0f172a' }}>
                            {sm.reason || sm.kind}
                          </td>
                          <td style={{ padding: '0.6rem 0.75rem' }}>{sm.itemName || sm.item_name}</td>
                          <td style={{ padding: '0.6rem 0.75rem', textAlign: 'right', fontWeight: 700, color: '#059669' }}>
                            +{(Number(sm.qtyMilli ?? sm.qty_milli ?? 0) / 1000).toFixed(1)}
                          </td>
                          <td style={{ padding: '0.6rem 0.75rem' }}>{sm.location || 'MAIN'}</td>
                          <td style={{ padding: '0.6rem 0.75rem', color: '#64748b' }}>{sm.notes || '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div style={{ marginTop: '1.5rem', textAlign: 'right' }}>
              <button
                onClick={() => setSelectedReplacement(null)}
                style={{ padding: '0.5rem 1.25rem', backgroundColor: '#f1f5f9', border: '1px solid #cbd5e1', borderRadius: '8px', fontWeight: 600, cursor: 'pointer' }}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* RESOLUTION MODAL FOR UNVERIFIED EXTRA QUANTITIES */}
      {resolvingRep && (
        <div
          style={{
            position: 'fixed',
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            backgroundColor: 'rgba(15, 23, 42, 0.7)',
            backdropFilter: 'blur(3px)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 1200,
            padding: '1rem',
          }}
        >
          <div
            style={{
              backgroundColor: '#fff',
              borderRadius: '16px',
              width: '100%',
              maxWidth: '650px',
              padding: '1.75rem',
              boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.25)',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid #e2e8f0', paddingBottom: '0.75rem', marginBottom: '1.25rem' }}>
              <div>
                <h3 style={{ margin: 0, fontSize: '1.2rem', fontWeight: 700, color: '#0f172a' }}>
                  Resolve Unverified Stock (+{((resolvingRep.extraUnverifiedQtyMilli ?? resolvingRep.extra_unverified_qty_milli ?? resolvingRep.extraQtyMilli ?? resolvingRep.extra_qty_milli ?? 0) / 1000).toFixed(1)} {resolvingRep.unit})
                </h3>
                <p style={{ margin: '0.2rem 0 0', color: '#64748b', fontSize: '0.85rem' }}>
                  Replacement: {resolvingRep.replacementNumber || resolvingRep.replacement_number} | Supplier: {resolvingRep.supplierName || resolvingRep.supplier_name}
                </p>
              </div>
              <button
                onClick={() => setResolvingRep(null)}
                style={{ background: '#f1f5f9', border: 'none', borderRadius: '8px', width: '32px', height: '32px', fontSize: '1.2rem', cursor: 'pointer' }}
              >
                ×
              </button>
            </div>

            <form onSubmit={handleConfirmResolution}>
              <div style={{ marginBottom: '1rem' }}>
                <label style={{ display: 'block', fontSize: '0.85rem', fontWeight: 600, color: '#374151', marginBottom: '0.4rem' }}>
                  Confirmed Business Classification *
                </label>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.5rem' }}>
                  {[
                    { id: 'FREE_REPLACEMENT', label: 'Free Goodwill Replacement' },
                    { id: 'CLAIM_ADJUSTMENT', label: 'Settle Another Pending Claim' },
                    { id: 'PAID_PURCHASE', label: 'Paid Additional Purchase' },
                    { id: 'SCRAP_OR_DEFECTIVE', label: 'Reject / Defective Stock' },
                  ].map((opt) => (
                    <label
                      key={opt.id}
                      style={{
                        padding: '0.6rem 0.75rem',
                        borderRadius: '6px',
                        border: targetClassification === opt.id ? '2px solid #2563eb' : '1px solid #cbd5e1',
                        backgroundColor: targetClassification === opt.id ? '#eff6ff' : '#fff',
                        cursor: 'pointer',
                        fontSize: '0.8rem',
                        fontWeight: 600,
                        display: 'flex',
                        alignItems: 'center',
                        gap: '0.4rem',
                      }}
                    >
                      <input
                        type="radio"
                        name="targetClassification"
                        value={opt.id}
                        checked={targetClassification === opt.id}
                        onChange={() => setTargetClassification(opt.id as any)}
                      />
                      <span>{opt.label}</span>
                    </label>
                  ))}
                </div>
              </div>

              {targetClassification === 'CLAIM_ADJUSTMENT' && (
                <div style={{ marginBottom: '1rem' }}>
                  <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, color: '#1e40af', marginBottom: '0.3rem' }}>
                    Select Open Claim to Settle:
                  </label>
                  <select
                    value={selectedAdjustedLineId}
                    onChange={(e) => setSelectedAdjustedLineId(e.target.value)}
                    style={{ width: '100%', padding: '0.5rem', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '0.85rem' }}
                  >
                    {pendingClaims.map((c) => (
                      <option key={c.line_id} value={c.line_id}>
                        Return {c.return_number} - {c.item_name} [Pending: {(c.pending_qty_milli / 1000).toFixed(1)} {c.unit}]
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {targetClassification === 'PAID_PURCHASE' && (
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem', marginBottom: '1rem' }}>
                  <div>
                    <label style={{ display: 'block', fontSize: '0.75rem', fontWeight: 600, color: '#374151' }}>Agreed Cost / Unit (₹) *</label>
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      required
                      value={resolutionCostStr}
                      onChange={(e) => setResolutionCostStr(e.target.value)}
                      style={{ width: '100%', padding: '0.45rem', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '0.85rem' }}
                    />
                  </div>
                  <div>
                    <label style={{ display: 'block', fontSize: '0.75rem', fontWeight: 600, color: '#374151' }}>GST Rate (%)</label>
                    <select
                      value={resolutionTaxRateBp}
                      onChange={(e) => setResolutionTaxRateBp(Number(e.target.value))}
                      style={{ width: '100%', padding: '0.45rem', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '0.85rem' }}
                    >
                      <option value={0}>0%</option>
                      <option value={500}>5%</option>
                      <option value={1200}>12%</option>
                      <option value={1800}>18%</option>
                    </select>
                  </div>
                </div>
              )}

              <div style={{ marginBottom: '1rem' }}>
                <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, color: '#374151', marginBottom: '0.3rem' }}>
                  Resolution Reason / Supplier Confirmation *
                </label>
                <input
                  type="text"
                  required
                  placeholder="e.g. Supplier confirmed via call that 3 extra pieces are promotional goodwill"
                  value={resolutionReason}
                  onChange={(e) => setResolutionReason(e.target.value)}
                  style={{ width: '100%', padding: '0.5rem 0.75rem', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '0.85rem', boxSizing: 'border-box' }}
                />
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.75rem', borderTop: '1px solid #e2e8f0', paddingTop: '1rem' }}>
                <button
                  type="button"
                  onClick={() => setResolvingRep(null)}
                  disabled={submittingResolution}
                  style={{ padding: '0.5rem 1rem', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#fff', cursor: 'pointer' }}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submittingResolution}
                  style={{ padding: '0.5rem 1.25rem', borderRadius: '6px', border: 'none', background: '#059669', color: '#fff', fontWeight: 700, cursor: submittingResolution ? 'not-allowed' : 'pointer' }}
                >
                  {submittingResolution ? 'Saving...' : 'Confirm Resolution'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
