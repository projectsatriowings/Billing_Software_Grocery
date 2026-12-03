// client/src/components/pos/LateSaleModal.tsx
import React, { useState, useEffect } from 'react';
import { Clock, Calendar, X, AlertCircle } from 'lucide-react';
import { fetchClosedBusinessDates } from '../../api';

interface LateSaleModalProps {
  isOpen: boolean;
  initialDate?: string;
  onClose: () => void;
  onConfirm: (businessDate: string, reason?: string) => void;
}

export const LateSaleModal: React.FC<LateSaleModalProps> = ({
  isOpen,
  initialDate,
  onClose,
  onConfirm,
}) => {
  const yesterdayDefault = (() => {
    const d = new Date();
    d.setDate(d.getDate() - 1);
    return d.toISOString().slice(0, 10);
  })();
  const todayMax = new Date().toISOString().slice(0, 10);

  const [businessDate, setBusinessDate] = useState(initialDate || yesterdayDefault);
  const [reason, setReason] = useState('');
  const [closedDates, setClosedDates] = useState<Array<{ bdate: string; status: string }>>([]);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!isOpen) return;
    setBusinessDate(initialDate || yesterdayDefault);
    setReason('');
    setError('');
    fetchClosedBusinessDates()
      .then((res) => {
        if (res?.closedDates) {
          setClosedDates(res.closedDates);
        }
      })
      .catch(() => {});
  }, [isOpen, initialDate, yesterdayDefault]);

  if (!isOpen) return null;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    if (!businessDate || !/^\d{4}-\d{2}-\d{2}$/.test(businessDate)) {
      setError('Please select a valid business date.');
      return;
    }
    if (businessDate > todayMax) {
      setError('Cannot select a future business date.');
      return;
    }
    onConfirm(businessDate, reason.trim() || undefined);
    onClose();
  };

  return (
    <div className="modal-overlay" style={{ zIndex: 1000010 }} onClick={onClose}>
      <div
        className="modal-content"
        onClick={(e) => e.stopPropagation()}
        style={{ maxWidth: '480px', width: '95%', padding: '1.35rem 1.5rem', borderRadius: '16px' }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.9rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
            <div
              style={{
                width: '36px',
                height: '36px',
                borderRadius: '10px',
                background: '#fef3c7',
                border: '1px solid #fcd34d',
                color: '#92400e',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <Clock size={18} />
            </div>
            <div>
              <h3 style={{ margin: 0, fontSize: '1.08rem', fontWeight: 800, color: '#0f172a' }}>
                Late Sale Entry (Post-Day-Close)
              </h3>
              <div style={{ fontSize: '0.76rem', color: '#64748b' }}>
                Record a sale for a closed business date without altering your open shift.
              </div>
            </div>
          </div>
          <button type="button" className="btn btn-secondary" onClick={onClose} style={{ padding: '0.35rem 0.55rem' }}>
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
          {closedDates.length > 0 && (
            <div>
              <div style={{ fontSize: '0.74rem', fontWeight: 700, color: '#64748b', marginBottom: '0.4rem' }}>
                Recently Closed Business Dates:
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem' }}>
                {closedDates.slice(0, 6).map((cd) => (
                  <button
                    key={cd.bdate}
                    type="button"
                    onClick={() => setBusinessDate(cd.bdate)}
                    style={{
                      padding: '4px 10px',
                      borderRadius: '999px',
                      fontSize: '0.74rem',
                      fontWeight: 700,
                      cursor: 'pointer',
                      border: businessDate === cd.bdate ? '1.5px solid #d97706' : '1px solid #cbd5e1',
                      background: businessDate === cd.bdate ? '#fef3c7' : '#f8fafc',
                      color: businessDate === cd.bdate ? '#92400e' : '#334155',
                    }}
                  >
                    {cd.bdate}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div>
            <label className="form-label" style={{ display: 'flex', alignItems: 'center', gap: '5px', fontWeight: 700 }}>
              <Calendar size={14} color="#92400e" />
              <span>Closed Business Date *</span>
            </label>
            <input
              type="date"
              className="form-input"
              max={todayMax}
              value={businessDate}
              onChange={(e) => setBusinessDate(e.target.value)}
              required
            />
          </div>

          <div>
            <label className="form-label" style={{ fontWeight: 700 }}>
              Reason (Optional)
            </label>
            <input
              type="text"
              className="form-input"
              placeholder="e.g. Offline bill entered after closing / power outage"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={250}
            />
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.55rem', marginTop: '0.25rem' }}>
            <button type="button" className="btn btn-secondary" onClick={onClose}>
              Cancel
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              style={{ background: '#d97706', borderColor: '#d97706', fontWeight: 700 }}
            >
              Activate Late Sale Mode
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
