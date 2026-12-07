import React, { useState, useEffect, useMemo } from 'react';
import type { Item, SupplierReturn, Role } from '../../api.ts';
import { createSupplierReplacement, fetchPendingSupplierClaims } from '../../api.ts';
import {
  PackageIcon,
  XIcon,
  PlusIcon,
  Trash2Icon,
  ZapIcon,
  ClockIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  FileTextIcon,
  CheckCircleIcon,
  TagIcon,
  LayersIcon,
} from './InventoryIcons.tsx';

interface SupplierReplacementModalProps {
  isOpen: boolean;
  onClose: () => void;
  supplierReturn: SupplierReturn;
  items: Item[];
  onSuccess: () => void;
  showToast: (msg: string, type?: 'success' | 'error' | 'warning' | 'info') => void;
  userRole?: Role;
}

interface ReceivedProductRow {
  rowId: string;
  returnLineId?: string;
  itemId: string;
  itemName: string;
  sku: string;
  barcode: string;
  unit: string;
  expectedQty: number;
  deliveredQty: number;
  // Rate handling fields
  originalSellingPrice: number;
  originalCostPrice: number;
  rateMode: 'SAME_RATE' | 'NEW_RATE';
  newSellingPrice: string;
  newCostPrice: string;
  newMrp: string;
  sameRateExtraQty: number;
  newRateExtraQty: number;
  // Condition & Extras
  condition: 'GOOD' | 'DAMAGED' | 'PENDING_INSPECTION';
  isSplitCondition: boolean;
  goodQty: number;
  damagedQty: number;
  pendingInspectionQty: number;
  extraClassification: 'NONE' | 'FREE_REPLACEMENT' | 'CLAIM_ADJUSTMENT' | 'PAID_PURCHASE' | 'UNVERIFIED';
  extraNotes: string;
  adjustedReturnLineId: string;
  extraCost: string;
  extraTaxRateBp: number;
  // Attributes
  size: string;
  colour: string;
  design: string;
  fabricType: string;
  batchNo: string;
  rollNo: string;
  // UI helpers
  searchQuery?: string;
}

export const SupplierReplacementModal: React.FC<SupplierReplacementModalProps> = ({
  isOpen,
  onClose,
  supplierReturn,
  items,
  onSuccess,
  showToast,
}) => {
  const [receivedDate, setReceivedDate] = useState<string>(() => new Date().toISOString().slice(0, 10));
  const [challanNo, setChallanNo] = useState<string>('');
  const [supplierInvoiceNo, setSupplierInvoiceNo] = useState<string>('');
  const [supplierInvoiceDate, setSupplierInvoiceDate] = useState<string>(() => new Date().toISOString().slice(0, 10));
  const [isAdditionalOpen, setIsAdditionalOpen] = useState<boolean>(false);
  const [submitting, setSubmitting] = useState<boolean>(false);

  // Rows state
  const [productRows, setProductRows] = useState<ReceivedProductRow[]>([]);

  // Pending claims for adjustment
  const [pendingClaims, setPendingClaims] = useState<any[]>([]);

  // Initialize rows from supplierReturn
  useEffect(() => {
    if (!isOpen) return;

    const returnLines = supplierReturn.lines || [];
    if (returnLines.length > 0) {
      const initialRows: ReceivedProductRow[] = returnLines.map((line, idx) => {
        const pQty = (line.pendingQtyMilli ?? line.pending_qty_milli ?? line.qtyMilli ?? line.qty_milli ?? 1000) / 1000;
        const initialItem = items.find((it) => it.id === (line.itemId || line.item_id));
        const itemCustom = ((initialItem as any)?.custom || {}) as Record<string, any>;

        const origSp = (initialItem?.priceMinor ?? 0) / 100;
        const origCp = (initialItem?.costMinor ?? 0) / 100;

        return {
          rowId: `row-${line.id || idx}-${Date.now()}`,
          returnLineId: line.id,
          itemId: line.itemId || line.item_id || initialItem?.id || '',
          itemName: line.itemName || line.item_name || initialItem?.name || 'Product',
          sku: line.sku || initialItem?.sku || '',
          barcode: line.barcode || initialItem?.barcode || '',
          unit: line.unit || initialItem?.unit || 'pcs',
          expectedQty: pQty > 0 ? pQty : 1,
          deliveredQty: pQty > 0 ? pQty : 1,
          originalSellingPrice: origSp,
          originalCostPrice: origCp,
          rateMode: 'SAME_RATE',
          newSellingPrice: origSp > 0 ? origSp.toFixed(2) : '',
          newCostPrice: origCp > 0 ? origCp.toFixed(2) : '',
          newMrp: origSp > 0 ? origSp.toFixed(2) : '',
          sameRateExtraQty: 0,
          newRateExtraQty: 0,
          condition: 'GOOD',
          isSplitCondition: false,
          goodQty: pQty > 0 ? pQty : 1,
          damagedQty: 0,
          pendingInspectionQty: 0,
          extraClassification: 'FREE_REPLACEMENT',
          extraNotes: '',
          adjustedReturnLineId: '',
          extraCost: origCp > 0 ? origCp.toFixed(2) : ((initialItem as any)?.cost_minor ? ((initialItem as any).cost_minor / 100).toFixed(2) : initialItem?.costMinor ? (initialItem.costMinor / 100).toFixed(2) : '0'),
          extraTaxRateBp: 500,
          size: line.size || itemCustom.size || '',
          colour: line.colour || itemCustom.colour || '',
          design: line.design || itemCustom.design || '',
          fabricType: line.fabricType || line.fabric_type || itemCustom.fabricType || '',
          batchNo: line.batchNo || line.batch_no || '',
          rollNo: line.rollNo || line.roll_no || '',
        };
      });
      setProductRows(initialRows);
    } else {
      // Empty fallback row
      const firstItem = items[0];
      const firstCustom = ((firstItem as any)?.custom || {}) as Record<string, any>;
      const origSp = (firstItem?.priceMinor ?? 0) / 100;
      const origCp = (firstItem?.costMinor ?? 0) / 100;
      setProductRows([
        {
          rowId: `row-new-${Date.now()}`,
          itemId: firstItem?.id || '',
          itemName: firstItem?.name || '',
          sku: firstItem?.sku || '',
          barcode: firstItem?.barcode || '',
          unit: firstItem?.unit || 'pcs',
          expectedQty: 0,
          deliveredQty: 1,
          originalSellingPrice: origSp,
          originalCostPrice: origCp,
          rateMode: 'SAME_RATE',
          newSellingPrice: origSp > 0 ? origSp.toFixed(2) : '',
          newCostPrice: origCp > 0 ? origCp.toFixed(2) : '',
          newMrp: origSp > 0 ? origSp.toFixed(2) : '',
          sameRateExtraQty: 0,
          newRateExtraQty: 0,
          condition: 'GOOD',
          isSplitCondition: false,
          goodQty: 1,
          damagedQty: 0,
          pendingInspectionQty: 0,
          extraClassification: 'FREE_REPLACEMENT',
          extraNotes: '',
          adjustedReturnLineId: '',
          extraCost: origCp > 0 ? origCp.toFixed(2) : ((firstItem as any)?.cost_minor ? ((firstItem as any).cost_minor / 100).toFixed(2) : firstItem?.costMinor ? (firstItem.costMinor / 100).toFixed(2) : '0'),
          extraTaxRateBp: 500,
          size: firstCustom.size || '',
          colour: firstCustom.colour || '',
          design: firstCustom.design || '',
          fabricType: firstCustom.fabricType || '',
          batchNo: '',
          rollNo: '',
        },
      ]);
    }

    setReceivedDate(new Date().toISOString().slice(0, 10));
    setChallanNo('');
    setSupplierInvoiceNo('');
    setIsAdditionalOpen(false);
  }, [isOpen, supplierReturn, items]);

  // Load other pending claims for this supplier
  useEffect(() => {
    if (!isOpen || !supplierReturn.supplier_id) return;
    fetchPendingSupplierClaims({
      supplierId: supplierReturn.supplier_id,
      excludeReturnId: supplierReturn.id,
    })
      .then((res) => {
        setPendingClaims(res.pendingClaims || []);
      })
      .catch((err) => {
        console.warn('Failed to load pending supplier claims:', err);
      });
  }, [isOpen, supplierReturn.supplier_id, supplierReturn.id]);

  // Row update helper
  const updateRow = (rowId: string, updates: Partial<ReceivedProductRow>) => {
    setProductRows((prev) =>
      prev.map((r) => {
        if (r.rowId !== rowId) return r;
        const next = { ...r, ...updates };

        // Auto calculate good/damaged if not split
        if (!next.isSplitCondition) {
          if (next.condition === 'GOOD') {
            next.goodQty = next.deliveredQty;
            next.damagedQty = 0;
            next.pendingInspectionQty = 0;
          } else if (next.condition === 'DAMAGED') {
            next.goodQty = 0;
            next.damagedQty = next.deliveredQty;
            next.pendingInspectionQty = 0;
          } else {
            next.goodQty = 0;
            next.damagedQty = 0;
            next.pendingInspectionQty = next.deliveredQty;
          }
        }

        // Auto manage classification if extra exists
        const extra = Math.max(0, next.deliveredQty - next.expectedQty);
        if (extra > 0 && next.extraClassification === 'NONE') {
          next.extraClassification = 'FREE_REPLACEMENT';
        } else if (extra === 0) {
          next.extraClassification = 'NONE';
        }

        return next;
      }),
    );
  };

  // Add a new product row to the delivery
  const handleAddProductRow = () => {
    const firstItem = items[0];
    const firstCustom = ((firstItem as any)?.custom || {}) as Record<string, any>;
    const origSp = (firstItem?.priceMinor ?? 0) / 100;
    const origCp = (firstItem?.costMinor ?? 0) / 100;

    const newRow: ReceivedProductRow = {
      rowId: `row-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
      itemId: firstItem?.id || '',
      itemName: firstItem?.name || '',
      sku: firstItem?.sku || '',
      barcode: firstItem?.barcode || '',
      unit: firstItem?.unit || 'pcs',
      expectedQty: 0,
      deliveredQty: 1,
      originalSellingPrice: origSp,
      originalCostPrice: origCp,
      rateMode: 'SAME_RATE',
      newSellingPrice: origSp > 0 ? origSp.toFixed(2) : '',
      newCostPrice: origCp > 0 ? origCp.toFixed(2) : '',
      newMrp: origSp > 0 ? origSp.toFixed(2) : '',
      sameRateExtraQty: 0,
      newRateExtraQty: 0,
      condition: 'GOOD',
      isSplitCondition: false,
      goodQty: 1,
      damagedQty: 0,
      pendingInspectionQty: 0,
      extraClassification: 'FREE_REPLACEMENT',
      extraNotes: '',
      adjustedReturnLineId: '',
      extraCost: origCp > 0 ? origCp.toFixed(2) : ((firstItem as any)?.cost_minor ? ((firstItem as any).cost_minor / 100).toFixed(2) : firstItem?.costMinor ? (firstItem.costMinor / 100).toFixed(2) : '0'),
      extraTaxRateBp: 500,
      size: firstCustom.size || '',
      colour: firstCustom.colour || '',
      design: firstCustom.design || '',
      fabricType: firstCustom.fabricType || '',
      batchNo: '',
      rollNo: '',
    };
    setProductRows((prev) => [...prev, newRow]);
  };

  // Remove a product row
  const handleRemoveRow = (rowId: string) => {
    setProductRows((prev) => prev.filter((r) => r.rowId !== rowId));
  };

  // When user selects a different product in a row
  const handleSelectProduct = (rowId: string, itemId: string) => {
    const selectedItem = items.find((it) => it.id === itemId);
    if (!selectedItem) return;

    const selCustom = ((selectedItem as any)?.custom || {}) as Record<string, any>;
    const origSp = (selectedItem.priceMinor ?? 0) / 100;
    const origCp = (selectedItem.costMinor ?? 0) / 100;

    updateRow(rowId, {
      itemId: selectedItem.id,
      itemName: selectedItem.name,
      sku: selectedItem.sku || '',
      barcode: selectedItem.barcode || '',
      unit: selectedItem.unit || 'pcs',
      originalSellingPrice: origSp,
      originalCostPrice: origCp,
      newSellingPrice: origSp > 0 ? origSp.toFixed(2) : '',
      newCostPrice: origCp > 0 ? origCp.toFixed(2) : '',
      newMrp: origSp > 0 ? origSp.toFixed(2) : '',
      size: selCustom.size || '',
      colour: selCustom.colour || '',
      design: selCustom.design || '',
      fabricType: selCustom.fabricType || '',
      extraCost: origCp > 0 ? origCp.toFixed(2) : ((selectedItem as any)?.cost_minor ? ((selectedItem as any).cost_minor / 100).toFixed(2) : selectedItem?.costMinor ? (selectedItem.costMinor / 100).toFixed(2) : '0'),
    });
  };

  // Dynamic Summary calculations
  const summary = useMemo(() => {
    let totalPhysical = 0;
    let totalGood = 0;
    let totalDamaged = 0;
    let totalPending = 0;
    let replacementCount = 0;
    let sameRateExtraCount = 0;
    let newRateExtraCount = 0;

    productRows.forEach((r) => {
      totalPhysical += r.deliveredQty;
      const claimed = Math.min(r.deliveredQty, r.expectedQty);
      const extra = Math.max(0, r.deliveredQty - r.expectedQty);
      replacementCount += claimed;

      if (extra > 0) {
        if (r.rateMode === 'SAME_RATE') {
          sameRateExtraCount += extra;
        } else if (r.rateMode === 'NEW_RATE') {
          newRateExtraCount += extra;
        }
      }

      if (r.isSplitCondition) {
        totalGood += r.goodQty;
        totalDamaged += r.damagedQty;
        totalPending += r.pendingInspectionQty;
      } else if (r.condition === 'GOOD') {
        totalGood += r.deliveredQty;
      } else if (r.condition === 'DAMAGED') {
        totalDamaged += r.deliveredQty;
      } else {
        totalPending += r.deliveredQty;
      }
    });

    return {
      productsCount: productRows.length,
      totalPhysical,
      totalGood,
      totalDamaged,
      totalPending,
      saleableAddition: totalGood,
      damagedAddition: totalDamaged,
      pendingStock: totalPending,
      replacementCount,
      sameRateExtraCount,
      newRateExtraCount,
    };
  }, [productRows]);

  // Form submission
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (productRows.length === 0) {
      showToast('Please add at least one product.', 'warning');
      return;
    }

    if (!supplierInvoiceNo.trim()) {
      showToast('Supplier Invoice / Bill Number is mandatory.', 'warning');
      return;
    }

      for (let i = 0; i < productRows.length; i++) {
        const r = productRows[i];
        if (r.deliveredQty <= 0) {
          showToast(`Row ${i + 1} (${r.itemName}): Delivered quantity must be greater than zero.`, 'warning');
          return;
        }
        const extra = Math.max(0, r.deliveredQty - r.expectedQty);
        if (extra > 0 && r.extraClassification === 'NONE') {
          showToast(`Row ${i + 1} (${r.itemName}): Please select why the supplier brought ${extra} extra pieces.`, 'warning');
          return;
        }
        if (extra > 0 && r.extraClassification === 'CLAIM_ADJUSTMENT' && !r.adjustedReturnLineId) {
          showToast(`Row ${i + 1} (${r.itemName}): Please select another pending claim to adjust.`, 'warning');
          return;
        }
        if (extra > 0 && r.extraClassification === 'PAID_PURCHASE' && (!r.extraCost || parseFloat(r.extraCost) <= 0)) {
          showToast(`Row ${i + 1} (${r.itemName}): Please enter an agreed cost for paid additional purchase.`, 'warning');
          return;
        }
        if (extra > 0 && r.rateMode === 'NEW_RATE') {
          if (!r.newSellingPrice || parseFloat(r.newSellingPrice) <= 0) {
            showToast(`Row ${i + 1} (${r.itemName}): Please enter the new selling price / rate for additional items.`, 'warning');
            return;
          }
        }
      }

      try {
        setSubmitting(true);

        const itemsPayload = productRows.map((r) => {
          const claimed = Math.min(r.deliveredQty, r.expectedQty);
          const extra = Math.max(0, r.deliveredQty - r.expectedQty);

          let goodQty = r.goodQty;
          let damagedQty = r.damagedQty;
          if (!r.isSplitCondition) {
            if (r.condition === 'GOOD') {
              goodQty = r.deliveredQty;
              damagedQty = 0;
            } else if (r.condition === 'DAMAGED') {
              goodQty = 0;
              damagedQty = r.deliveredQty;
            } else {
              goodQty = 0;
              damagedQty = 0;
            }
          }

          const sameExtra = r.rateMode === 'SAME_RATE' ? extra : 0;
          const newExtra = r.rateMode === 'NEW_RATE' ? extra : 0;

          return {
            returnId: supplierReturn.id,
            returnLineId: r.returnLineId || undefined,
            replacementItemId: r.itemId,
            deliveredQty: r.deliveredQty,
            claimedQty: claimed,
            extraQty: extra,
            extraClassification: extra > 0 ? r.extraClassification : 'NONE',
            // Rate handling
            rateMode: r.rateMode,
            originalSellingPrice: r.originalSellingPrice,
            originalCostPrice: r.originalCostPrice,
            newSellingPrice: (r.rateMode !== 'SAME_RATE' && r.newSellingPrice) ? parseFloat(r.newSellingPrice) : undefined,
            newCostPrice: (r.rateMode !== 'SAME_RATE' && r.newCostPrice) ? parseFloat(r.newCostPrice) : undefined,
            newMrp: (r.rateMode !== 'SAME_RATE' && r.newMrp) ? parseFloat(r.newMrp) : undefined,
            sameRateExtraQty: sameExtra,
            newRateExtraQty: newExtra,
            condition: r.condition,
            goodQty,
            damagedQty,
            pendingInspectionQty: r.pendingInspectionQty,
            challanNo: challanNo.trim() || undefined,
            supplierInvoiceNo: supplierInvoiceNo.trim() || undefined,
            supplierInvoiceDate: supplierInvoiceDate || receivedDate,
            receivedDate,
            batchNo: r.batchNo.trim() || undefined,
            rollNo: r.rollNo.trim() || undefined,
            size: r.size.trim() || undefined,
            colour: r.colour.trim() || undefined,
            design: r.design.trim() || undefined,
            fabricType: r.fabricType.trim() || undefined,
            extraCostMinor: r.extraCost ? Math.round(parseFloat(r.extraCost) * 100) : undefined,
            extraTaxRateBp: r.extraTaxRateBp,
            adjustedReturnLineId: r.adjustedReturnLineId || undefined,
            supplierConfirmationNotes: r.extraNotes.trim() || undefined,
          };
        });

      await createSupplierReplacement({
        returnId: supplierReturn.id,
        challanNo: challanNo.trim() || undefined,
        supplierInvoiceNo: supplierInvoiceNo.trim() || undefined,
        supplierInvoiceDate: supplierInvoiceDate || receivedDate,
        receivedDate,
        items: itemsPayload,
      });

      showToast(`Successfully received ${summary.totalPhysical} pieces (${summary.saleableAddition} added to saleable stock).`, 'success');
      onSuccess();
      onClose();
    } catch (err: any) {
      showToast(err.message || 'Failed to record supplier receiving.', 'error');
    } finally {
      setSubmitting(false);
    }
  };

  if (!isOpen) return null;

  return (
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
        zIndex: 1000,
        padding: '1rem',
      }}
    >
      <div
        style={{
          backgroundColor: '#ffffff',
          borderRadius: '16px',
          width: '100%',
          maxWidth: '920px',
          maxHeight: '92vh',
          display: 'flex',
          flexDirection: 'column',
          boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.25)',
          overflow: 'hidden',
        }}
      >
        {/* ── Modal Header (Part 1.1) ────────────────────────────────────────── */}
        <div
          style={{
            padding: '1.2rem 1.6rem',
            borderBottom: '1px solid #e2e8f0',
            backgroundColor: '#f8fafc',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
          }}
        >
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
              <PackageIcon size={22} color="#0284c7" />
              <h3 style={{ margin: 0, fontSize: '1.2rem', fontWeight: 700, color: '#0f172a' }}>
                Receive Products from Supplier
              </h3>
            </div>
            <p style={{ margin: '0.2rem 0 0', fontSize: '0.82rem', color: '#64748b' }}>
              Enter the products received from your supplier.
            </p>
          </div>

          <button
            type="button"
            onClick={onClose}
            style={{
              background: '#f1f5f9',
              border: 'none',
              borderRadius: '8px',
              width: '32px',
              height: '32px',
              cursor: 'pointer',
              color: '#64748b',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <XIcon size={18} color="#64748b" />
          </button>
        </div>

        {/* ── Basic Details Top Bar (Supplier, Date, Reference) ─────────────── */}
        <div
          style={{
            padding: '0.75rem 1.6rem',
            backgroundColor: '#ffffff',
            borderBottom: '1px solid #f1f5f9',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: '1rem',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <span style={{ fontSize: '0.82rem', color: '#64748b', fontWeight: 600 }}>Supplier:</span>
            <span
              style={{
                fontSize: '0.85rem',
                fontWeight: 700,
                color: '#1e293b',
                backgroundColor: '#f1f5f9',
                padding: '0.2rem 0.65rem',
                borderRadius: '6px',
              }}
            >
              {supplierReturn.supplier_name || 'Vendor'}
            </span>
            {supplierReturn.return_number && (
              <span style={{ fontSize: '0.76rem', color: '#64748b', marginLeft: '4px' }}>
                (Return Ref: <strong style={{ color: '#2563eb' }}>{supplierReturn.return_number}</strong>)
              </span>
            )}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
              <span style={{ fontSize: '0.8rem', color: '#64748b', fontWeight: 600 }}>Receipt Date *:</span>
              <input
                type="date"
                required
                value={receivedDate}
                onChange={(e) => setReceivedDate(e.target.value)}
                style={{
                  padding: '0.3rem 0.55rem',
                  borderRadius: '6px',
                  border: '1px solid #cbd5e1',
                  fontSize: '0.8rem',
                  fontWeight: 600,
                  color: '#0f172a',
                  outline: 'none',
                }}
              />
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
              <span style={{ fontSize: '0.8rem', color: '#b91c1c', fontWeight: 700 }}>Supplier Bill / Inv # *:</span>
              <input
                type="text"
                required
                placeholder="e.g. INV-2026-099"
                value={supplierInvoiceNo}
                onChange={(e) => setSupplierInvoiceNo(e.target.value.toUpperCase())}
                style={{
                  width: '140px',
                  padding: '0.3rem 0.55rem',
                  borderRadius: '6px',
                  border: '1px solid #cbd5e1',
                  fontSize: '0.8rem',
                  fontWeight: 600,
                  color: '#0f172a',
                  outline: 'none',
                }}
              />
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
              <span style={{ fontSize: '0.8rem', color: '#64748b', fontWeight: 600 }}>Ref / Challan #:</span>
              <input
                type="text"
                placeholder="Optional"
                value={challanNo}
                onChange={(e) => setChallanNo(e.target.value)}
                style={{
                  width: '120px',
                  padding: '0.3rem 0.55rem',
                  borderRadius: '6px',
                  border: '1px solid #cbd5e1',
                  fontSize: '0.8rem',
                  color: '#0f172a',
                  outline: 'none',
                }}
              />
            </div>
          </div>
        </div>

        {/* ── Scrollable Body: Products List ─────────────────────────────────── */}
        <div style={{ flex: 1, overflowY: 'auto', padding: '1.25rem 1.6rem' }}>
          <form id="receive-supplier-form" onSubmit={handleSubmit}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.75rem' }}>
              <span style={{ fontSize: '0.86rem', fontWeight: 700, color: '#1e293b' }}>
                Delivered Products ({productRows.length})
              </span>
              <button
                type="button"
                onClick={handleAddProductRow}
                style={{
                  background: '#f0fdf4',
                  border: '1px solid #86efac',
                  color: '#15803d',
                  padding: '0.35rem 0.75rem',
                  borderRadius: '6px',
                  fontSize: '0.78rem',
                  fontWeight: 700,
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                }}
              >
                <PlusIcon size={14} color="#15803d" /> Add Another Product
              </button>
            </div>

            {/* List of Product Rows */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
              {productRows.map((row, index) => {
                const extra = Math.max(0, row.deliveredQty - row.expectedQty);

                return (
                  <div
                    key={row.rowId}
                    style={{
                      border: '1.5px solid #e2e8f0',
                      borderRadius: '10px',
                      padding: '0.85rem 1rem',
                      backgroundColor: '#ffffff',
                      boxShadow: '0 1px 3px rgba(0,0,0,0.03)',
                    }}
                  >
                    {/* Row Header & Main Controls */}
                    <div style={{ display: 'grid', gridTemplateColumns: '2fr 0.9fr 1fr 1.2fr auto', gap: '0.75rem', alignItems: 'center' }}>
                      {/* 1. Product Selection / Display */}
                      <div>
                        {row.returnLineId ? (
                          <div>
                            <span style={{ fontSize: '0.88rem', fontWeight: 700, color: '#0f172a' }}>
                              {row.itemName}
                            </span>
                            <div style={{ fontSize: '0.73rem', color: '#64748b', marginTop: '2px', display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                              {row.sku && <span>SKU: {row.sku}</span>}
                              {row.size && <span>Size: <strong>{row.size}</strong></span>}
                              {row.colour && <span>Color: <strong>{row.colour}</strong></span>}
                              {row.fabricType && <span>Fabric: {row.fabricType}</span>}
                            </div>
                            <div style={{ marginTop: '3px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                              <span style={{ fontSize: '0.74rem', color: '#047857', fontWeight: 700, background: '#f0fdf4', padding: '1px 6px', borderRadius: '4px', border: '1px solid #bbf7d0' }}>
                                Rate: ₹{row.originalSellingPrice.toFixed(2)}
                              </span>
                              {row.originalCostPrice > 0 && (
                                <span style={{ fontSize: '0.72rem', color: '#64748b' }}>
                                  (Cost: ₹{row.originalCostPrice.toFixed(2)})
                                </span>
                              )}
                            </div>
                          </div>
                        ) : (
                          <div>
                            <select
                              value={row.itemId}
                              onChange={(e) => handleSelectProduct(row.rowId, e.target.value)}
                              style={{
                                width: '100%',
                                padding: '0.35rem 0.5rem',
                                borderRadius: '6px',
                                border: '1px solid #cbd5e1',
                                fontSize: '0.82rem',
                                fontWeight: 600,
                              }}
                            >
                              {items.map((it) => (
                                <option key={it.id} value={it.id}>
                                  {it.name} {it.sku ? `(${it.sku})` : ''}
                                </option>
                              ))}
                            </select>

                            {row.originalSellingPrice > 0 && (
                              <div style={{ marginTop: '3px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                                <span style={{ fontSize: '0.74rem', color: '#047857', fontWeight: 700, background: '#f0fdf4', padding: '1px 6px', borderRadius: '4px', border: '1px solid #bbf7d0' }}>
                                  Rate: ₹{row.originalSellingPrice.toFixed(2)}
                                </span>
                                {row.originalCostPrice > 0 && (
                                  <span style={{ fontSize: '0.72rem', color: '#64748b' }}>
                                    (Cost: ₹{row.originalCostPrice.toFixed(2)})
                                  </span>
                                )}
                              </div>
                            )}
                          </div>
                        )}
                      </div>

                      {/* 2. Expected Quantity */}
                      <div style={{ textAlign: 'center' }}>
                        <span style={{ fontSize: '0.72rem', color: '#64748b', display: 'block', fontWeight: 600 }}>Expected</span>
                        <span style={{ fontSize: '0.85rem', fontWeight: 700, color: row.expectedQty > 0 ? '#0284c7' : '#94a3b8' }}>
                          {row.expectedQty > 0 ? `${row.expectedQty} ${row.unit}` : '—'}
                        </span>
                      </div>

                      {/* 3. Received Quantity */}
                      <div>
                        <span style={{ fontSize: '0.72rem', color: '#64748b', display: 'block', fontWeight: 600 }}>Received Qty *</span>
                        <input
                          type="number"
                          step="any"
                          min="0.001"
                          required
                          value={row.deliveredQty}
                          onChange={(e) => {
                            const val = Math.max(0, parseFloat(e.target.value) || 0);
                            updateRow(row.rowId, { deliveredQty: val });
                          }}
                          style={{
                            width: '100%',
                            padding: '0.35rem 0.5rem',
                            borderRadius: '6px',
                            border: '1.5px solid #3b82f6',
                            fontSize: '0.88rem',
                            fontWeight: 700,
                            color: '#1e3a8a',
                            textAlign: 'center',
                          }}
                        />
                      </div>

                      {/* 4. Condition Selection (Part 3) */}
                      <div>
                        <span style={{ fontSize: '0.72rem', color: '#64748b', display: 'block', fontWeight: 600 }}>Condition</span>
                        <select
                          value={row.condition}
                          onChange={(e) => updateRow(row.rowId, { condition: e.target.value as any })}
                          style={{
                            width: '100%',
                            padding: '0.35rem 0.5rem',
                            borderRadius: '6px',
                            border: '1px solid #cbd5e1',
                            fontSize: '0.8rem',
                            fontWeight: 600,
                            color: row.condition === 'GOOD' ? '#15803d' : row.condition === 'DAMAGED' ? '#b91c1c' : '#b45309',
                            backgroundColor: row.condition === 'GOOD' ? '#f0fdf4' : row.condition === 'DAMAGED' ? '#fef2f2' : '#fffbeb',
                          }}
                        >
                          <option value="GOOD">Good (Saleable)</option>
                          <option value="DAMAGED">Damaged</option>
                          <option value="PENDING_INSPECTION">Pending Inspection</option>
                        </select>
                      </div>

                      {/* 5. Delete Action (if row added or >1 rows) */}
                      <div>
                        {productRows.length > 1 && (
                          <button
                            type="button"
                            onClick={() => handleRemoveRow(row.rowId)}
                            style={{
                              background: '#f8fafc',
                              border: '1px solid #e2e8f0',
                              borderRadius: '6px',
                              color: '#94a3b8',
                              cursor: 'pointer',
                              padding: '5px',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                            }}
                            title="Remove row"
                          >
                            <Trash2Icon size={14} color="#ef4444" />
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Split Condition Mini Controls (if needed) */}
                    <div style={{ marginTop: '0.4rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                      <button
                        type="button"
                        onClick={() => updateRow(row.rowId, { isSplitCondition: !row.isSplitCondition })}
                        style={{
                          background: 'none',
                          border: 'none',
                          padding: 0,
                          fontSize: '0.72rem',
                          color: '#2563eb',
                          cursor: 'pointer',
                          textDecoration: 'underline',
                        }}
                      >
                        {row.isSplitCondition ? '– Revert single condition' : '+ Split mixed condition (e.g. 7 good, 1 damaged)'}
                      </button>

                      {row.isSplitCondition && (
                        <div style={{ display: 'inline-flex', gap: '0.5rem', alignItems: 'center', marginLeft: '0.5rem', background: '#f8fafc', padding: '2px 8px', borderRadius: '4px' }}>
                          <span style={{ fontSize: '0.72rem', color: '#15803d', fontWeight: 600 }}>Good:</span>
                          <input
                            type="number"
                            min="0"
                            step="any"
                            value={row.goodQty}
                            onChange={(e) => updateRow(row.rowId, { goodQty: Math.max(0, parseFloat(e.target.value) || 0) })}
                            style={{ width: '50px', padding: '2px', fontSize: '0.75rem', textAlign: 'center', borderRadius: '4px', border: '1px solid #cbd5e1' }}
                          />
                          <span style={{ fontSize: '0.72rem', color: '#b91c1c', fontWeight: 600 }}>Damaged:</span>
                          <input
                            type="number"
                            min="0"
                            step="any"
                            value={row.damagedQty}
                            onChange={(e) => updateRow(row.rowId, { damagedQty: Math.max(0, parseFloat(e.target.value) || 0) })}
                            style={{ width: '50px', padding: '2px', fontSize: '0.75rem', textAlign: 'center', borderRadius: '4px', border: '1px solid #cbd5e1' }}
                          />
                        </div>
                      )}
                    </div>

                    {/* ── Automatic Extra Quantity Handling (Part 2) ────────────────── */}
                    {extra > 0 && (
                      <div
                        style={{
                          marginTop: '0.65rem',
                          padding: '0.65rem 0.85rem',
                          borderRadius: '8px',
                          background: '#fffbeb',
                          border: '1.5px solid #fde68a',
                        }}
                      >
                        {/* Rate Comparison & Handling */}
                        <div style={{ marginBottom: '0.75rem', paddingBottom: '0.75rem', borderBottom: '1px dashed #fde68a' }}>
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.4rem' }}>
                            <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#92400e', display: 'flex', alignItems: 'center', gap: '5px' }}>
                              <TagIcon size={14} color="#d97706" />
                              <span>Additional Quantity Rate Handling ({extra} {row.unit}):</span>
                            </div>
                            <span style={{ fontSize: '0.72rem', color: '#78350f' }}>
                              Existing Rate: <strong>₹{row.originalSellingPrice.toFixed(2)}</strong>
                            </span>
                          </div>

                          <div style={{ fontSize: '0.74rem', color: '#b45309', marginBottom: '0.5rem' }}>
                            Check whether additional quantity has the same rate or a new rate:
                          </div>

                          {/* Rate Mode Radio Group */}
                          <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap', marginBottom: '0.5rem' }}>
                            <label style={{ display: 'flex', alignItems: 'center', gap: '5px', fontSize: '0.76rem', fontWeight: row.rateMode === 'SAME_RATE' ? 700 : 500, color: '#1e293b', cursor: 'pointer' }}>
                              <input
                                type="radio"
                                name={`rateMode-${row.rowId}`}
                                value="SAME_RATE"
                                checked={row.rateMode === 'SAME_RATE'}
                                onChange={() => updateRow(row.rowId, { rateMode: 'SAME_RATE', sameRateExtraQty: extra, newRateExtraQty: 0 })}
                              />
                              Same Rate (₹{row.originalSellingPrice.toFixed(2)})
                            </label>

                            <label style={{ display: 'flex', alignItems: 'center', gap: '5px', fontSize: '0.76rem', fontWeight: row.rateMode === 'NEW_RATE' ? 700 : 500, color: '#1e293b', cursor: 'pointer' }}>
                              <input
                                type="radio"
                                name={`rateMode-${row.rowId}`}
                                value="NEW_RATE"
                                checked={row.rateMode === 'NEW_RATE'}
                                onChange={() => updateRow(row.rowId, { rateMode: 'NEW_RATE', sameRateExtraQty: 0, newRateExtraQty: extra })}
                              />
                              New Rate (Different Price)
                            </label>
                          </div>

                          {/* Inputs for New Rate */}
                          {row.rateMode === 'NEW_RATE' && (
                            <div style={{ background: '#ffffff', padding: '0.5rem 0.75rem', borderRadius: '6px', border: '1px solid #fde68a', marginBottom: '0.5rem', display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                                <span style={{ fontSize: '0.74rem', fontWeight: 600, color: '#78350f' }}>New Selling Rate ₹: *</span>
                                <input
                                  type="number"
                                  step="any"
                                  min="0"
                                  placeholder="e.g. 130"
                                  value={row.newSellingPrice}
                                  onChange={(e) => updateRow(row.rowId, { newSellingPrice: e.target.value })}
                                  style={{ width: '85px', padding: '0.25rem 0.5rem', borderRadius: '4px', border: '1px solid #cbd5e1', fontSize: '0.76rem', fontWeight: 700, color: '#0f172a' }}
                                />
                              </div>

                              <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                                <span style={{ fontSize: '0.74rem', color: '#64748b' }}>New Cost ₹:</span>
                                <input
                                  type="number"
                                  step="any"
                                  min="0"
                                  placeholder="Cost"
                                  value={row.newCostPrice}
                                  onChange={(e) => updateRow(row.rowId, { newCostPrice: e.target.value })}
                                  style={{ width: '75px', padding: '0.25rem 0.5rem', borderRadius: '4px', border: '1px solid #cbd5e1', fontSize: '0.76rem' }}
                                />
                              </div>

                              <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                                <span style={{ fontSize: '0.74rem', color: '#64748b' }}>New MRP ₹:</span>
                                <input
                                  type="number"
                                  step="any"
                                  min="0"
                                  placeholder="MRP"
                                  value={row.newMrp}
                                  onChange={(e) => updateRow(row.rowId, { newMrp: e.target.value })}
                                  style={{ width: '75px', padding: '0.25rem 0.5rem', borderRadius: '4px', border: '1px solid #cbd5e1', fontSize: '0.76rem' }}
                                />
                              </div>
                            </div>
                          )}

                          {/* Dynamic Destination Preview Badge */}
                          <div style={{ marginTop: '0.35rem', display: 'flex', flexDirection: 'column', gap: '3px' }}>
                            {row.rateMode === 'SAME_RATE' && (
                              <div style={{ fontSize: '0.74rem', color: '#15803d', display: 'flex', alignItems: 'center', gap: '5px', background: '#f0fdf4', padding: '4px 8px', borderRadius: '4px', border: '1px solid #bbf7d0' }}>
                                <CheckCircleIcon size={13} color="#16a34a" />
                                <span><strong>Same Rate → Add to Existing Product:</strong> All {extra} additional pieces will be added directly to existing <em>{row.itemName}</em> stock at rate ₹{row.originalSellingPrice.toFixed(2)}.</span>
                              </div>
                            )}

                            {row.rateMode === 'NEW_RATE' && (
                              <div style={{ fontSize: '0.74rem', color: '#0369a1', display: 'flex', alignItems: 'center', gap: '5px', background: '#f0f9ff', padding: '4px 8px', borderRadius: '4px', border: '1px solid #bae6fd' }}>
                                <LayersIcon size={13} color="#0284c7" />
                                <span><strong>New Rate → Separate Product Entry:</strong> All {extra} pieces will be added under a separate product entry at rate <strong>₹{row.newSellingPrice || '...'}</strong> without altering the old rate (₹{row.originalSellingPrice.toFixed(2)}).</span>
                              </div>
                            )}
                          </div>
                        </div>

                        {/* Extra Quantity Reason */}
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem' }}>
                          <span style={{ fontSize: '0.8rem', fontWeight: 700, color: '#92400e', display: 'flex', alignItems: 'center', gap: '6px' }}>
                            <ZapIcon size={15} color="#d97706" />
                            Supplier brought {extra} extra pieces. Please select why:
                          </span>

                          <select
                            value={row.extraClassification}
                            onChange={(e) => updateRow(row.rowId, { extraClassification: e.target.value as any })}
                            style={{
                              padding: '0.3rem 0.55rem',
                              borderRadius: '6px',
                              border: '1px solid #d97706',
                              fontSize: '0.8rem',
                              fontWeight: 700,
                              color: '#92400e',
                              backgroundColor: '#ffffff',
                            }}
                          >
                            <option value="FREE_REPLACEMENT">1. Free extra products from supplier</option>
                            <option value="CLAIM_ADJUSTMENT">2. Adjustment against another pending replacement</option>
                            <option value="PAID_PURCHASE">3. Normal paid purchase</option>
                            <option value="UNVERIFIED">4. Supplier confirmation pending</option>
                          </select>
                        </div>

                        {/* Option 1: Free Goods - remarks */}
                        {row.extraClassification === 'FREE_REPLACEMENT' && (
                          <div style={{ marginTop: '0.45rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                            <span style={{ fontSize: '0.74rem', color: '#78350f' }}>Confirmation / Remarks:</span>
                            <input
                              type="text"
                              placeholder="e.g. Free replacement / goodwill from supplier"
                              value={row.extraNotes}
                              onChange={(e) => updateRow(row.rowId, { extraNotes: e.target.value })}
                              style={{ flex: 1, padding: '0.25rem 0.5rem', borderRadius: '4px', border: '1px solid #cbd5e1', fontSize: '0.76rem' }}
                            />
                          </div>
                        )}

                        {/* Option 2: Settle another pending claim */}
                        {row.extraClassification === 'CLAIM_ADJUSTMENT' && (
                          <div style={{ marginTop: '0.45rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                            <span style={{ fontSize: '0.74rem', color: '#78350f' }}>Select Pending Claim:</span>
                            {pendingClaims.length > 0 ? (
                              <select
                                value={row.adjustedReturnLineId}
                                onChange={(e) => updateRow(row.rowId, { adjustedReturnLineId: e.target.value })}
                                style={{ flex: 1, padding: '0.25rem 0.5rem', borderRadius: '4px', border: '1px solid #cbd5e1', fontSize: '0.76rem' }}
                              >
                                <option value="">-- Choose claim --</option>
                                {pendingClaims.map((c) => (
                                  <option key={c.line_id} value={c.line_id}>
                                    {c.return_number} - {c.item_name} (Pending: {((c.pending_qty_milli || 0) / 1000).toFixed(1)})
                                  </option>
                                ))}
                              </select>
                            ) : (
                              <span style={{ fontSize: '0.74rem', color: '#dc2626' }}>No other pending claims found for this supplier.</span>
                            )}
                          </div>
                        )}

                        {/* Option 3: Normal Paid Purchase */}
                        {row.extraClassification === 'PAID_PURCHASE' && (
                          <div style={{ marginTop: '0.45rem', display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                              <span style={{ fontSize: '0.74rem', color: '#78350f' }}>Cost Price ₹:</span>
                              <input
                                type="number"
                                step="any"
                                min="0"
                                value={row.extraCost}
                                onChange={(e) => updateRow(row.rowId, { extraCost: e.target.value })}
                                style={{ width: '80px', padding: '0.25rem 0.5rem', borderRadius: '4px', border: '1px solid #cbd5e1', fontSize: '0.76rem', fontWeight: 600 }}
                              />
                            </div>

                            <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                              <span style={{ fontSize: '0.74rem', color: '#78350f' }}>GST:</span>
                              <select
                                value={row.extraTaxRateBp}
                                onChange={(e) => updateRow(row.rowId, { extraTaxRateBp: parseInt(e.target.value, 10) })}
                                style={{ padding: '0.25rem 0.5rem', borderRadius: '4px', border: '1px solid #cbd5e1', fontSize: '0.76rem' }}
                              >
                                <option value="0">0%</option>
                                <option value="500">5%</option>
                                <option value="1200">12%</option>
                                <option value="1800">18%</option>
                              </select>
                            </div>

                            <span style={{ fontSize: '0.72rem', color: '#64748b' }}>
                              Follows normal purchase inward and accounts payable.
                            </span>
                          </div>
                        )}

                        {/* Option 4: Confirmation Pending */}
                        {row.extraClassification === 'UNVERIFIED' && (
                          <div style={{ marginTop: '0.35rem', fontSize: '0.74rem', color: '#b45309', display: 'flex', alignItems: 'center', gap: '6px' }}>
                            <ClockIcon size={14} color="#b45309" />
                            <span>This extra quantity will be kept in quarantine / unverified stock and will not enter saleable inventory until confirmed.</span>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {/* ── Collapsible Additional Details (Part 4) ────────────────────────── */}
            <div style={{ marginTop: '1rem', border: '1px solid #e2e8f0', borderRadius: '10px', overflow: 'hidden' }}>
              <button
                type="button"
                onClick={() => setIsAdditionalOpen(!isAdditionalOpen)}
                style={{
                  width: '100%',
                  padding: '0.65rem 1rem',
                  backgroundColor: '#f8fafc',
                  border: 'none',
                  textAlign: 'left',
                  fontSize: '0.82rem',
                  fontWeight: 700,
                  color: '#475569',
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                }}
              >
                <span style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                  {isAdditionalOpen ? <ChevronDownIcon size={15} color="#475569" /> : <ChevronRightIcon size={15} color="#475569" />}
                  Additional Details (Optional)
                </span>
                <span style={{ fontSize: '0.74rem', color: '#94a3b8', fontWeight: 500 }}>
                  Challan, Supplier Invoice, Batch & Roll tracking
                </span>
              </button>

              {isAdditionalOpen && (
                <div style={{ padding: '1rem', backgroundColor: '#ffffff', display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '0.85rem' }}>
                  <div>
                    <label style={{ display: 'block', fontSize: '0.75rem', fontWeight: 600, color: '#475569', marginBottom: '3px' }}>
                      Supplier Invoice # (Import Key)
                    </label>
                    <input
                      type="text"
                      placeholder="e.g. INV-2026-205"
                      value={supplierInvoiceNo}
                      onChange={(e) => setSupplierInvoiceNo(e.target.value.toUpperCase())}
                      style={{ width: '100%', padding: '0.4rem 0.55rem', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '0.8rem', fontWeight: 600, color: '#0f172a' }}
                    />
                    <span style={{ fontSize: '0.68rem', color: '#64748b', marginTop: '2px', display: 'block' }}>
                      Used to match and exclude duplicates on Excel import
                    </span>
                  </div>

                  <div>
                    <label style={{ display: 'block', fontSize: '0.75rem', fontWeight: 600, color: '#475569', marginBottom: '3px' }}>
                      Invoice Date
                    </label>
                    <input
                      type="date"
                      value={supplierInvoiceDate}
                      onChange={(e) => setSupplierInvoiceDate(e.target.value)}
                      style={{ width: '100%', padding: '0.4rem 0.55rem', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '0.8rem' }}
                    />
                  </div>

                  <div>
                    <label style={{ display: 'block', fontSize: '0.75rem', fontWeight: 600, color: '#475569', marginBottom: '3px' }}>
                      Delivery Challan / LR #
                    </label>
                    <input
                      type="text"
                      placeholder="e.g. DC-9841"
                      value={challanNo}
                      onChange={(e) => setChallanNo(e.target.value)}
                      style={{ width: '100%', padding: '0.4rem 0.55rem', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '0.8rem' }}
                    />
                  </div>
                </div>
              )}
            </div>

            {/* ── Final Receiving Summary (Part 5) ─────────────────────────────── */}
            <div
              style={{
                marginTop: '1.25rem',
                padding: '0.9rem 1.25rem',
                borderRadius: '10px',
                backgroundColor: '#f8fafc',
                border: '1.5px solid #cbd5e1',
              }}
            >
              <div style={{ fontSize: '0.82rem', fontWeight: 700, color: '#0f172a', marginBottom: '0.5rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <FileTextIcon size={16} color="#0284c7" />
                  Receiving Summary
                </span>
                <span>Supplier: <strong style={{ color: '#1e293b' }}>{supplierReturn.supplier_name || 'Vendor'}</strong></span>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: '0.75rem', fontSize: '0.78rem' }}>
                <div style={{ background: '#ffffff', padding: '0.4rem 0.65rem', borderRadius: '6px', border: '1px solid #e2e8f0' }}>
                  <span style={{ color: '#64748b', display: 'block' }}>Products Received:</span>
                  <strong style={{ fontSize: '0.95rem', color: '#0f172a' }}>{summary.productsCount}</strong>
                </div>

                <div style={{ background: '#ffffff', padding: '0.4rem 0.65rem', borderRadius: '6px', border: '1px solid #e2e8f0' }}>
                  <span style={{ color: '#64748b', display: 'block' }}>Total Physical Qty:</span>
                  <strong style={{ fontSize: '0.95rem', color: '#0f172a' }}>{summary.totalPhysical} pieces</strong>
                </div>

                <div style={{ background: '#f0fdf4', padding: '0.4rem 0.65rem', borderRadius: '6px', border: '1px solid #bbf7d0' }}>
                  <span style={{ color: '#15803d', display: 'block' }}>Saleable Stock Addition:</span>
                  <strong style={{ fontSize: '0.95rem', color: '#16a34a' }}>+{summary.saleableAddition} pieces</strong>
                  {(summary.sameRateExtraCount > 0 || summary.newRateExtraCount > 0) && (
                    <div style={{ marginTop: '4px', fontSize: '0.68rem', display: 'flex', flexDirection: 'column', gap: '1px', borderTop: '1px dashed #bbf7d0', paddingTop: '3px' }}>
                      <span style={{ color: '#166534' }}>• Replacement: {summary.replacementCount} pcs (Old Rate)</span>
                      {summary.sameRateExtraCount > 0 && <span style={{ color: '#166534' }}>• Same-Rate: +{summary.sameRateExtraCount} pcs (Existing)</span>}
                      {summary.newRateExtraCount > 0 && <span style={{ color: '#0369a1', fontWeight: 600 }}>• New-Rate: +{summary.newRateExtraCount} pcs (Separate Entry)</span>}
                    </div>
                  )}
                </div>

                <div style={{ background: summary.damagedAddition > 0 ? '#fef2f2' : '#ffffff', padding: '0.4rem 0.65rem', borderRadius: '6px', border: '1px solid ' + (summary.damagedAddition > 0 ? '#fecaca' : '#e2e8f0') }}>
                  <span style={{ color: summary.damagedAddition > 0 ? '#b91c1c' : '#64748b', display: 'block' }}>Damaged / Pending:</span>
                  <strong style={{ fontSize: '0.95rem', color: summary.damagedAddition > 0 ? '#dc2626' : '#64748b' }}>
                    {summary.damagedAddition + summary.pendingStock} pieces
                  </strong>
                </div>
              </div>
            </div>
          </form>
        </div>

        {/* ── Footer Action Buttons ─────────────────────────────────────────── */}
        <div
          style={{
            padding: '1rem 1.6rem',
            borderTop: '1px solid #e2e8f0',
            backgroundColor: '#f8fafc',
            display: 'flex',
            justifyContent: 'flex-end',
            gap: '0.75rem',
            alignItems: 'center',
          }}
        >
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            style={{
              padding: '0.55rem 1.15rem',
              borderRadius: '8px',
              border: '1px solid #cbd5e1',
              backgroundColor: '#ffffff',
              fontSize: '0.85rem',
              fontWeight: 600,
              color: '#475569',
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
            }}
          >
            <XIcon size={15} color="#64748b" /> Cancel
          </button>

          <button
            type="submit"
            form="receive-supplier-form"
            disabled={submitting}
            style={{
              padding: '0.55rem 1.35rem',
              borderRadius: '8px',
              border: 'none',
              backgroundColor: '#16a34a',
              fontSize: '0.85rem',
              fontWeight: 700,
              color: '#ffffff',
              cursor: submitting ? 'not-allowed' : 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              boxShadow: '0 2px 4px rgba(22, 163, 74, 0.25)',
              opacity: submitting ? 0.7 : 1,
            }}
          >
            <CheckCircleIcon size={16} color="#ffffff" />
            {submitting ? 'Adding Stock...' : 'Confirm & Add Stock'}
          </button>
        </div>
      </div>
    </div>
  );
};
