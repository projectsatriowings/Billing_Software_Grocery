// client/src/components/pos/TemporaryProductModal.tsx
import React, { useState, useEffect } from 'react';
import { Package, Plus, Trash2, X, FileText, AlertCircle } from 'lucide-react';

export interface TemporaryProductRowInput {
  name: string;
  sellingPrice: number;
  quantity: number;
  unit: string;
}

interface TemporaryProductModalProps {
  isOpen: boolean;
  onClose: () => void;
  onAdd: (supplierInvoiceNumber: string, products: TemporaryProductRowInput[]) => void;
}

const GROCERY_UNITS = ['pcs', 'kg', 'g', 'ltr', 'ml', 'pkt', 'bag', 'box', 'bottle'];

export const TemporaryProductModal: React.FC<TemporaryProductModalProps> = ({
  isOpen,
  onClose,
  onAdd,
}) => {
  const [supplierInvoiceNumber, setSupplierInvoiceNumber] = useState('');
  const [rows, setRows] = useState<Array<{ name: string; sellingPrice: string; quantity: string; unit: string }>>([
    { name: '', sellingPrice: '', quantity: '1', unit: 'pcs' },
  ]);
  const [error, setError] = useState('');

  useEffect(() => {
    if (isOpen) {
      setSupplierInvoiceNumber('');
      setRows([{ name: '', sellingPrice: '', quantity: '1', unit: 'pcs' }]);
      setError('');
    }
  }, [isOpen]);

  if (!isOpen) return null;

  const addRow = () => {
    setRows((prev) => [...prev, { name: '', sellingPrice: '', quantity: '1', unit: 'pcs' }]);
  };

  const removeRow = (index: number) => {
    if (rows.length <= 1) return;
    setRows((prev) => prev.filter((_, idx) => idx !== index));
  };

  const updateRow = (index: number, field: 'name' | 'sellingPrice' | 'quantity' | 'unit', value: string) => {
    setRows((prev) => prev.map((r, idx) => (idx === index ? { ...r, [field]: value } : r)));
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    const cleanInv = supplierInvoiceNumber.trim().toUpperCase();
    if (!cleanInv) {
      setError('Supplier Invoice # is required so stock can auto-reconcile when imported.');
      return;
    }

    const validProducts: TemporaryProductRowInput[] = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const name = r.name.trim();
      const sellingPrice = Number(r.sellingPrice);
      const quantity = Number(r.quantity);
      if (!name) {
        setError(`Row ${i + 1}: Product name is required.`);
        return;
      }
      if (!Number.isFinite(sellingPrice) || sellingPrice < 0) {
        setError(`Row ${i + 1}: Enter a valid selling price (₹).`);
        return;
      }
      if (!Number.isFinite(quantity) || quantity <= 0) {
        setError(`Row ${i + 1}: Quantity must be greater than 0.`);
        return;
      }
      validProducts.push({
        name,
        sellingPrice,
        quantity,
        unit: r.unit || 'pcs',
      });
    }

    onAdd(cleanInv, validProducts);
    onClose();
  };

  return (
    <div className="modal-overlay" style={{ zIndex: 1000010 }} onClick={onClose}>
      <div
        className="modal-content"
        onClick={(e) => e.stopPropagation()}
        style={{ maxWidth: '640px', width: '95%', padding: '1.35rem 1.5rem', borderRadius: '16px' }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.9rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
            <div
              style={{
                width: '36px',
                height: '36px',
                borderRadius: '10px',
                background: '#fffbeb',
                border: '1px solid #fde68a',
                color: '#b45309',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <Package size={18} />
            </div>
            <div>
              <h3 style={{ margin: 0, fontSize: '1.08rem', fontWeight: 800, color: '#0f172a' }}>
                Add Non-Inventory Product
              </h3>
              <div style={{ fontSize: '0.76rem', color: '#64748b' }}>
                Sell items before stock import; automatically reconciles when bulk imported.
              </div>
            </div>
          </div>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={onClose}
            style={{ padding: '0.35rem 0.55rem' }}
            aria-label="Close"
          >
            <X size={16} />
          </button>
        </div>

        {error && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              padding: '0.55rem 0.75rem',
              borderRadius: '8px',
              background: '#fef2f2',
              border: '1px solid #fecaca',
              color: '#b91c1c',
              fontSize: '0.8rem',
              fontWeight: 600,
              marginBottom: '0.85rem',
            }}
          >
            <AlertCircle size={15} />
            <span>{error}</span>
          </div>
        )}

        <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '0.9rem' }}>
          <div>
            <label className="form-label" style={{ display: 'flex', alignItems: 'center', gap: '5px', fontWeight: 700 }}>
              <FileText size={14} color="#b45309" />
              <span>Supplier Invoice # *</span>
            </label>
            <input
              type="text"
              className="form-input"
              placeholder="e.g. INV-2026-10"
              value={supplierInvoiceNumber}
              onChange={(e) => setSupplierInvoiceNumber(e.target.value.toUpperCase())}
              autoFocus
              required
              style={{ fontWeight: 700, textTransform: 'uppercase' }}
            />
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.55rem', maxHeight: '300px', overflowY: 'auto' }}>
            <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr 0.8fr 0.75fr 34px', gap: '0.45rem', fontSize: '0.72rem', fontWeight: 700, color: '#64748b', textTransform: 'uppercase' }}>
              <span>Product Name *</span>
              <span>Selling ₹ *</span>
              <span>Qty *</span>
              <span>Unit</span>
              <span />
            </div>

            {rows.map((row, idx) => (
              <div
                key={idx}
                style={{ display: 'grid', gridTemplateColumns: '2fr 1fr 0.8fr 0.75fr 34px', gap: '0.45rem', alignItems: 'center' }}
              >
                <input
                  type="text"
                  className="form-input"
                  placeholder="e.g. Fortune Oil 1L"
                  value={row.name}
                  onChange={(e) => updateRow(idx, 'name', e.target.value)}
                  required
                />
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  className="form-input"
                  placeholder="0.00"
                  value={row.sellingPrice}
                  onChange={(e) => updateRow(idx, 'sellingPrice', e.target.value)}
                  required
                />
                <input
                  type="number"
                  min="0.001"
                  step="any"
                  className="form-input"
                  placeholder="1"
                  value={row.quantity}
                  onChange={(e) => updateRow(idx, 'quantity', e.target.value)}
                  required
                />
                <select
                  className="form-input"
                  value={row.unit}
                  onChange={(e) => updateRow(idx, 'unit', e.target.value)}
                >
                  {GROCERY_UNITS.map((u) => (
                    <option key={u} value={u}>
                      {u}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={rows.length <= 1}
                  onClick={() => removeRow(idx)}
                  title="Remove row"
                  style={{ padding: '0.45rem', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#dc2626' }}
                >
                  <Trash2 size={14} />
                </button>
              </div>
            ))}
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '0.25rem' }}>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={addRow}
              style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '0.8rem', fontWeight: 700 }}
            >
              <Plus size={14} />
              <span>Add Another Product</span>
            </button>

            <div style={{ display: 'flex', gap: '0.55rem' }}>
              <button type="button" className="btn btn-secondary" onClick={onClose}>
                Cancel
              </button>
              <button
                type="submit"
                className="btn btn-primary"
                style={{ background: '#b45309', borderColor: '#b45309', fontWeight: 700 }}
              >
                Add to POS Cart ({rows.length})
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};
