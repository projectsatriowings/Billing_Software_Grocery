import React, { useState, useEffect, useMemo, useCallback } from 'react';
import {
  FileText,
  Search,
  RefreshCw,
  Eye,
  Printer,
  Download,
  MessageCircle,
  CreditCard,
  History,
  XCircle,
  RotateCcw,
  Plus,
  X,
  CheckCircle2,
  Clock,
  ShieldAlert,
} from 'lucide-react';
import type {
  Shop,
  User,
  WholesaleCustomer,
  WholesaleInvoiceRow,
  WholesaleInvoiceDetail,
} from '../../api';
import {
  fetchWholesaleInvoices,
  fetchWholesaleInvoiceDetail,
  fetchWholesaleCustomers,
  recordWholesaleInvoicePayment,
  voidWholesaleInvoice,
  createWholesaleInvoiceReturn,
  trackWholesaleInvoiceWhatsapp,
  downloadWholesaleInvoicePdf,
  triggerBlobDownload,
  withAuthToken,
} from '../../api';

export interface WholesaleInvoicesViewProps {
  user: User;
  shop: Shop | null;
  selectedBranch?: string;
  showToast: (msg: string, type?: 'success' | 'error' | 'warning' | 'info') => void;
  onNavigateToBilling?: () => void;
  onRefreshData?: () => Promise<void> | void;
}

type DateFilterPreset = 'all' | 'today' | 'yesterday' | 'this_week' | 'this_month' | 'custom';

function getKolkataYMD(date: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const y = parts.find((p) => p.type === 'year')?.value || '2026';
  const m = parts.find((p) => p.type === 'month')?.value || '01';
  const d = parts.find((p) => p.type === 'day')?.value || '01';
  return `${y}-${m}-${d}`;
}

function addDaysYMD(ymd: string, delta: number): string {
  const dt = new Date(ymd + 'T12:00:00Z');
  dt.setUTCDate(dt.getUTCDate() + delta);
  return dt.toISOString().slice(0, 10);
}

function getDateRangeForPreset(preset: DateFilterPreset): { from: string; to: string } {
  const today = getKolkataYMD();
  if (preset === 'today') return { from: today, to: today };
  if (preset === 'yesterday') {
    const yest = addDaysYMD(today, -1);
    return { from: yest, to: yest };
  }
  if (preset === 'this_week') {
    const dt = new Date(today + 'T12:00:00Z');
    const day = dt.getUTCDay(); // 0=Sun..6=Sat
    const mondayOffset = day === 0 ? -6 : 1 - day;
    return { from: addDaysYMD(today, mondayOffset), to: today };
  }
  if (preset === 'this_month') {
    return { from: `${today.slice(0, 7)}-01`, to: today };
  }
  return { from: '', to: '' };
}

function formatINR(minor: number = 0): string {
  return '₹' + (Number(minor || 0) / 100).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function formatDateTimeIST(bdate: string, createdAt?: string): { date: string; time: string } {
  if (createdAt) {
    const d = new Date(createdAt);
    if (!Number.isNaN(d.getTime())) {
      return {
        date: d.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric' }),
        time: d.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true }),
      };
    }
  }
  return { date: bdate || '—', time: '' };
}

function methodLabel(method: string): string {
  switch (String(method || '').toLowerCase()) {
    case 'cash': return 'Cash';
    case 'upi': return 'UPI / QR';
    case 'cheque': return 'Cheque / DD';
    case 'bank': return 'Bank / NEFT';
    case 'card': return 'Card';
    default: return method || 'Payment';
  }
}

export const WholesaleInvoicesView: React.FC<WholesaleInvoicesViewProps> = ({
  user,
  shop,
  selectedBranch,
  showToast,
  onNavigateToBilling,
  onRefreshData,
}) => {
  const [loading, setLoading] = useState(true);
  const [invoices, setInvoices] = useState<WholesaleInvoiceRow[]>([]);
  const [summary, setSummary] = useState({
    count: 0,
    validCount: 0,
    totalBilledMinor: 0,
    totalPaidMinor: 0,
    totalOutstandingMinor: 0,
    totalProfitMinor: 0,
  });
  const [customers, setCustomers] = useState<WholesaleCustomer[]>([]);

  // Filters
  const [datePreset, setDatePreset] = useState<DateFilterPreset>('all');
  const [customFrom, setCustomFrom] = useState<string>(() => getKolkataYMD());
  const [customTo, setCustomTo] = useState<string>(() => getKolkataYMD());
  const [customerIdFilter, setCustomerIdFilter] = useState<string>('ALL');
  const [paymentStatusFilter, setPaymentStatusFilter] = useState<string>('ALL');
  const [statusFilter, setStatusFilter] = useState<string>('ALL');
  const [searchQ, setSearchQ] = useState<string>('');
  const [debouncedQ, setDebouncedQ] = useState<string>('');

  // Detail modal
  const [detailModalInv, setDetailModalInv] = useState<WholesaleInvoiceDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailTab, setDetailTab] = useState<'items' | 'payments' | 'returns' | 'audit'>('items');

  // Record Additional Payment modal
  const [paymentModalInv, setPaymentModalInv] = useState<WholesaleInvoiceRow | null>(null);
  const [payAmountRupees, setPayAmountRupees] = useState<string>('');
  const [payMethod, setPayMethod] = useState<'cash' | 'upi' | 'cheque' | 'bank'>('cash');
  const [payReference, setPayReference] = useState<string>('');
  const [payNote, setPayNote] = useState<string>('');
  const [payDate, setPayDate] = useState<string>(() => getKolkataYMD());
  const [paySubmitting, setPaySubmitting] = useState(false);

  // Cancel / Void modal
  const [voidModalInv, setVoidModalInv] = useState<WholesaleInvoiceRow | null>(null);
  const [voidReason, setVoidReason] = useState<string>('');
  const [voidSubmitting, setVoidSubmitting] = useState(false);

  // Return modal
  const [returnModalDetail, setReturnModalDetail] = useState<WholesaleInvoiceDetail | null>(null);
  const [returnQtyMap, setReturnQtyMap] = useState<Record<string, string>>({});
  const [returnCondMap, setReturnCondMap] = useState<Record<string, 'resellable' | 'damaged' | 'defective'>>({});
  const [returnRefundMode, setReturnRefundMode] = useState<'credit_adjustment' | 'cash' | 'upi' | 'cheque' | 'bank'>('credit_adjustment');
  const [returnRef, setReturnRef] = useState<string>('');
  const [returnReason, setReturnReason] = useState<string>('');
  const [returnSubmitting, setReturnSubmitting] = useState(false);

  // WhatsApp share modal
  const [waModalInv, setWaModalInv] = useState<WholesaleInvoiceRow | null>(null);
  const [waPhone, setWaPhone] = useState<string>('');
  const [waLang, setWaLang] = useState<'en' | 'ta'>('en');
  const [waSending, setWaSending] = useState(false);

  const [downloadingId, setDownloadingId] = useState<string | null>(null);

  const isOwnerOrManager = useMemo(() => {
    const r = String(user?.role || '').toLowerCase();
    return r === 'owner' || r === 'super_admin' || r === 'admin' || r === 'manager' || r === 'store_manager';
  }, [user?.role]);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQ(searchQ.trim()), 250);
    return () => clearTimeout(t);
  }, [searchQ]);

  const effectiveRange = useMemo(() => {
    if (datePreset === 'custom') return { from: customFrom, to: customTo };
    return getDateRangeForPreset(datePreset);
  }, [datePreset, customFrom, customTo]);

  const loadCustomers = useCallback(async () => {
    try {
      const res = await fetchWholesaleCustomers({ includeInactive: true });
      setCustomers(res.customers || []);
    } catch {
      // silent
    }
  }, []);

  const loadInvoices = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetchWholesaleInvoices({
        from: effectiveRange.from || undefined,
        to: effectiveRange.to || undefined,
        customerId: customerIdFilter !== 'ALL' ? customerIdFilter : undefined,
        paymentStatus: paymentStatusFilter !== 'ALL' ? paymentStatusFilter : undefined,
        status: statusFilter !== 'ALL' ? statusFilter : undefined,
        q: debouncedQ || undefined,
        kind: 'sale',
        limit: 500,
      });
      setInvoices(res.invoices || []);
      setSummary(res.summary || {
        count: 0,
        validCount: 0,
        totalBilledMinor: 0,
        totalPaidMinor: 0,
        totalOutstandingMinor: 0,
        totalProfitMinor: 0,
      });
    } catch (err: any) {
      showToast(err?.message || 'Failed to load wholesale invoices', 'error');
    } finally {
      setLoading(false);
    }
  }, [effectiveRange.from, effectiveRange.to, customerIdFilter, paymentStatusFilter, statusFilter, debouncedQ, selectedBranch, showToast]);

  useEffect(() => {
    loadCustomers();
  }, [loadCustomers]);

  useEffect(() => {
    loadInvoices();
  }, [loadInvoices]);

  const openInvoiceDetail = async (inv: WholesaleInvoiceRow, tab: 'items' | 'payments' | 'returns' | 'audit' = 'items') => {
    setDetailTab(tab);
    setDetailLoading(true);
    try {
      const detail = await fetchWholesaleInvoiceDetail(inv.id);
      setDetailModalInv(detail);
    } catch (err: any) {
      showToast(err?.message || 'Failed to load wholesale invoice details', 'error');
    } finally {
      setDetailLoading(false);
    }
  };

  const handlePrint = (inv: WholesaleInvoiceRow) => {
    window.open(withAuthToken(`/api/wholesale/invoices/${encodeURIComponent(inv.id)}/print?paper=wholesale_a4&autoprint=true`), '_blank');
  };

  const handleDownloadPdf = async (inv: WholesaleInvoiceRow) => {
    if (downloadingId) return;
    setDownloadingId(inv.id);
    try {
      const blob = await downloadWholesaleInvoicePdf(inv.id);
      triggerBlobDownload(blob, `Wholesale_Invoice_${inv.number}.pdf`);
      showToast(`Downloaded ${inv.number}.pdf`, 'success');
    } catch (err: any) {
      showToast(err?.message || 'Failed to download wholesale invoice PDF', 'error');
    } finally {
      setDownloadingId(null);
    }
  };

  const openPaymentModal = (inv: WholesaleInvoiceRow) => {
    setPaymentModalInv(inv);
    setPayAmountRupees((inv.balanceMinor / 100).toFixed(2));
    setPayMethod('cash');
    setPayReference('');
    setPayNote('');
    setPayDate(getKolkataYMD());
  };

  const handleRecordPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!paymentModalInv) return;
    const amtMinor = Math.round(Number(payAmountRupees || 0) * 100);
    if (!Number.isFinite(amtMinor) || amtMinor <= 0) {
      showToast('Enter a valid positive payment amount.', 'warning');
      return;
    }
    if (amtMinor > paymentModalInv.balanceMinor) {
      showToast(`Amount cannot exceed outstanding balance (${formatINR(paymentModalInv.balanceMinor)}).`, 'warning');
      return;
    }

    setPaySubmitting(true);
    try {
      await recordWholesaleInvoicePayment(paymentModalInv.id, {
        amountMinor: amtMinor,
        method: payMethod,
        reference: payReference.trim() || undefined,
        note: payNote.trim() || undefined,
        bdate: payDate || undefined,
      });
      showToast(`Recorded ${formatINR(amtMinor)} payment against ${paymentModalInv.number}.`, 'success');
      const updatedInvId = paymentModalInv.id;
      setPaymentModalInv(null);
      await loadInvoices();
      if (detailModalInv?.invoice.id === updatedInvId) {
        const refreshed = await fetchWholesaleInvoiceDetail(updatedInvId);
        setDetailModalInv(refreshed);
      }
      if (onRefreshData) await onRefreshData();
    } catch (err: any) {
      showToast(err?.message || 'Failed to record payment', 'error');
    } finally {
      setPaySubmitting(false);
    }
  };

  const openVoidModal = (inv: WholesaleInvoiceRow) => {
    setVoidModalInv(inv);
    setVoidReason('');
  };

  const handleConfirmVoid = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!voidModalInv) return;
    const cleanReason = voidReason.trim();
    if (cleanReason.length < 3) {
      showToast('Please enter a mandatory reason (at least 3 characters) to cancel/void this invoice.', 'warning');
      return;
    }

    setVoidSubmitting(true);
    try {
      await voidWholesaleInvoice(voidModalInv.id, cleanReason);
      showToast(`Wholesale invoice ${voidModalInv.number} has been voided and stock restored.`, 'success');
      const voidedId = voidModalInv.id;
      setVoidModalInv(null);
      await loadInvoices();
      if (detailModalInv?.invoice.id === voidedId) {
        const refreshed = await fetchWholesaleInvoiceDetail(voidedId);
        setDetailModalInv(refreshed);
      }
      if (onRefreshData) await onRefreshData();
    } catch (err: any) {
      showToast(err?.message || 'Failed to void wholesale invoice', 'error');
    } finally {
      setVoidSubmitting(false);
    }
  };

  const openReturnModal = async (inv: WholesaleInvoiceRow) => {
    try {
      const detail = detailModalInv?.invoice.id === inv.id
        ? detailModalInv
        : await fetchWholesaleInvoiceDetail(inv.id);
      const initQty: Record<string, string> = {};
      const initCond: Record<string, 'resellable' | 'damaged' | 'defective'> = {};
      detail.lines.forEach((l) => {
        initQty[l.id] = '';
        initCond[l.id] = 'resellable';
      });
      setReturnQtyMap(initQty);
      setReturnCondMap(initCond);
      setReturnRefundMode(inv.balanceMinor > 0 ? 'credit_adjustment' : 'cash');
      setReturnRef('');
      setReturnReason('');
      setReturnModalDetail(detail);
    } catch (err: any) {
      showToast(err?.message || 'Could not load invoice lines for return', 'error');
    }
  };

  const handleSubmitReturn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!returnModalDetail) return;
    const cleanReason = returnReason.trim();
    if (cleanReason.length < 2) {
      showToast('Please enter a return reason.', 'warning');
      return;
    }
    const lines = returnModalDetail.lines
      .map((l) => {
        const qtyVal = Number(returnQtyMap[l.id] || 0);
        const cond = returnCondMap[l.id] || 'resellable';
        return qtyVal > 0
          ? { origLineId: l.id, qtyMilli: Math.round(qtyVal * 1000), restock: cond === 'resellable', condition: cond }
          : null;
      })
      .filter(Boolean) as Array<{ origLineId: string; qtyMilli: number; restock: boolean; condition: 'resellable' | 'damaged' | 'defective' }>;

    if (lines.length === 0) {
      showToast('Enter return quantity for at least one line item.', 'warning');
      return;
    }

    setReturnSubmitting(true);
    try {
      const res = await createWholesaleInvoiceReturn(returnModalDetail.invoice.id, {
        lines,
        reason: cleanReason,
        refundMode: returnRefundMode,
        refundReference: returnRef.trim() || undefined,
      });
      showToast(`Wholesale Return ${res.number} (${formatINR(res.totalMinor)}) recorded.`, 'success');
      const origId = returnModalDetail.invoice.id;
      setReturnModalDetail(null);
      await loadInvoices();
      if (detailModalInv?.invoice.id === origId) {
        const refreshed = await fetchWholesaleInvoiceDetail(origId);
        setDetailModalInv(refreshed);
      }
      if (onRefreshData) await onRefreshData();
    } catch (err: any) {
      showToast(err?.message || 'Failed to record wholesale return', 'error');
    } finally {
      setReturnSubmitting(false);
    }
  };

  const openWhatsappModal = (inv: WholesaleInvoiceRow) => {
    setWaModalInv(inv);
    setWaPhone(inv.customerPhone || '');
    setWaLang('en');
  };

  const handleSendWhatsapp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!waModalInv) return;
    const digits = waPhone.replace(/\D/g, '');
    if (digits.length < 10) {
      showToast('Enter a valid 10-digit WhatsApp mobile number.', 'warning');
      return;
    }
    setWaSending(true);
    try {
      const res = await trackWholesaleInvoiceWhatsapp(waModalInv.id, {
        phone: waPhone,
        language: waLang,
        saveToCustomer: true,
      });
      const billUrl = `${window.location.origin}/b/${waModalInv.shareToken}`;
      const bizName = shop?.wholesaleBusinessName || shop?.invoiceProfiles?.wholesale?.displayName || shop?.name || 'Wholesale Store';
      const msg =
        waLang === 'ta'
          ? `வணக்கம் ${waModalInv.customerName},\n${bizName} மொத்த விற்பனை பில் #${waModalInv.number}\nமொத்த தொகை: ${formatINR(waModalInv.totalMinor)}\nநிலுவை: ${formatINR(waModalInv.balanceMinor)}\nபில் இணைப்பு: ${billUrl}`
          : `Hello ${waModalInv.customerName},\nGreetings from ${bizName}.\nWholesale Tax Invoice: *${waModalInv.number}*\nDate: ${waModalInv.bdate}\nGrand Total: *${formatINR(waModalInv.totalMinor)}*\nPaid: ${formatINR(waModalInv.paidMinor)}\nBalance Due: *${formatINR(waModalInv.balanceMinor)}*\n\nView / Download Invoice:\n${billUrl}`;
      const waTarget = res.lastSentTo.startsWith('91') && res.lastSentTo.length === 12
        ? res.lastSentTo
        : `91${res.lastSentTo.slice(-10)}`;
      window.open(`https://wa.me/${waTarget}?text=${encodeURIComponent(msg)}`, '_blank', 'noopener,noreferrer');
      setWaModalInv(null);
      await loadInvoices();
      showToast('WhatsApp share logged and opened.', 'success');
    } catch (err: any) {
      showToast(err?.message || 'Failed to prepare WhatsApp share', 'error');
    } finally {
      setWaSending(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.15rem', paddingBottom: '2.5rem' }}>
      {/* Top KPI Summary Cards */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(195px, 1fr))', gap: '0.85rem' }}>
        <div className="card" style={{ padding: '1rem 1.15rem', borderRadius: '14px', border: '1px solid #e5dce5', background: 'linear-gradient(135deg, #3B1E36 0%, #582F52 100%)', color: '#fff' }}>
          <div style={{ fontSize: '0.73rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em', opacity: 0.82 }}>
            Wholesale Billed Total
          </div>
          <div className="mono" style={{ fontSize: '1.45rem', fontWeight: 800, marginTop: '4px' }}>
            {formatINR(summary.totalBilledMinor)}
          </div>
          <div style={{ fontSize: '0.75rem', opacity: 0.8, marginTop: '3px' }}>
            {summary.validCount} posted WH invoice{summary.validCount === 1 ? '' : 's'}
          </div>
        </div>

        <div className="card" style={{ padding: '1rem 1.15rem', borderRadius: '14px', border: '1px solid #e2e8f0', background: '#fff' }}>
          <div style={{ fontSize: '0.73rem', fontWeight: 700, textTransform: 'uppercase', color: '#64748b' }}>
            Amount Collected
          </div>
          <div className="mono" style={{ fontSize: '1.4rem', fontWeight: 800, color: '#059669', marginTop: '4px' }}>
            {formatINR(summary.totalPaidMinor)}
          </div>
          <div style={{ fontSize: '0.75rem', color: '#64748b', marginTop: '3px' }}>
            Initial + settled B2B receipts
          </div>
        </div>

        <div className="card" style={{ padding: '1rem 1.15rem', borderRadius: '14px', border: '1px solid #e2e8f0', background: '#fff' }}>
          <div style={{ fontSize: '0.73rem', fontWeight: 700, textTransform: 'uppercase', color: '#64748b' }}>
            Outstanding Receivables
          </div>
          <div className="mono" style={{ fontSize: '1.4rem', fontWeight: 800, color: summary.totalOutstandingMinor > 0 ? '#dc2626' : '#0f172a', marginTop: '4px' }}>
            {formatINR(summary.totalOutstandingMinor)}
          </div>
          <div style={{ fontSize: '0.75rem', color: '#64748b', marginTop: '3px' }}>
            Wholesale customer balance due
          </div>
        </div>

        {isOwnerOrManager && (
          <div className="card" style={{ padding: '1rem 1.15rem', borderRadius: '14px', border: '1px solid #e2e8f0', background: '#fff' }}>
            <div style={{ fontSize: '0.73rem', fontWeight: 700, textTransform: 'uppercase', color: '#64748b' }}>
              Wholesale Profit (Filtered)
            </div>
            <div className="mono" style={{ fontSize: '1.4rem', fontWeight: 800, color: '#4f46e5', marginTop: '4px' }}>
              {formatINR(summary.totalProfitMinor)}
            </div>
            <div style={{ fontSize: '0.75rem', color: '#64748b', marginTop: '3px' }}>
              Based on unit cost snapshots
            </div>
          </div>
        )}
      </div>

      {/* Filter Bar */}
      <div className="card" style={{ padding: '1rem 1.2rem', borderRadius: '14px', border: '1px solid #e2e8f0', background: '#fff', display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
          <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
            {(
              [
                { id: 'all', label: 'All Time' },
                { id: 'today', label: 'Today' },
                { id: 'yesterday', label: 'Yesterday' },
                { id: 'this_week', label: 'This Week' },
                { id: 'this_month', label: 'This Month' },
                { id: 'custom', label: 'Custom Range' },
              ] as const
            ).map((p) => {
              const active = datePreset === p.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => setDatePreset(p.id)}
                  style={{
                    padding: '0.42rem 0.85rem',
                    borderRadius: '999px',
                    fontSize: '0.78rem',
                    fontWeight: 700,
                    cursor: 'pointer',
                    border: active ? '1.5px solid #3B1E36' : '1px solid #cbd5e1',
                    background: active ? '#3B1E36' : '#f8fafc',
                    color: active ? '#fff' : '#475569',
                  }}
                >
                  {p.label}
                </button>
              );
            })}
          </div>

          <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
            {onNavigateToBilling && (
              <button
                type="button"
                className="btn btn-primary"
                onClick={onNavigateToBilling}
                style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', padding: '0.45rem 0.9rem', fontSize: '0.8rem', background: '#3B1E36', borderColor: '#3B1E36' }}
              >
                <Plus size={15} /> New Wholesale Bill
              </button>
            )}
            <button
              type="button"
              className="btn btn-secondary"
              onClick={loadInvoices}
              disabled={loading}
              style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', padding: '0.45rem 0.85rem', fontSize: '0.8rem' }}
            >
              <RefreshCw size={14} className={loading ? 'spin' : ''} /> Refresh
            </button>
          </div>
        </div>

        {datePreset === 'custom' && (
          <div style={{ display: 'flex', gap: '0.75rem', alignItems: 'center', flexWrap: 'wrap', padding: '0.65rem 0.85rem', background: '#faf7fa', borderRadius: '10px', border: '1px solid #eadfeb' }}>
            <label style={{ fontSize: '0.78rem', fontWeight: 700, color: '#475569' }}>
              From:{' '}
              <input
                type="date"
                className="form-input"
                value={customFrom}
                onChange={(e) => setCustomFrom(e.target.value)}
                style={{ display: 'inline-block', width: 'auto', marginLeft: '6px', padding: '0.35rem 0.55rem' }}
              />
            </label>
            <label style={{ fontSize: '0.78rem', fontWeight: 700, color: '#475569' }}>
              To:{' '}
              <input
                type="date"
                className="form-input"
                value={customTo}
                onChange={(e) => setCustomTo(e.target.value)}
                style={{ display: 'inline-block', width: 'auto', marginLeft: '6px', padding: '0.35rem 0.55rem' }}
              />
            </label>
          </div>
        )}

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: '0.7rem' }}>
          <div style={{ position: 'relative' }}>
            <Search size={15} style={{ position: 'absolute', left: '11px', top: '50%', transform: 'translateY(-50%)', color: '#94a3b8' }} />
            <input
              type="text"
              className="form-input"
              value={searchQ}
              onChange={(e) => setSearchQ(e.target.value)}
              placeholder="Invoice # (WH-...), buyer, GSTIN..."
              style={{ paddingLeft: '34px', width: '100%' }}
            />
          </div>

          <select
            className="form-input"
            value={customerIdFilter}
            onChange={(e) => setCustomerIdFilter(e.target.value)}
          >
            <option value="ALL">All Wholesale Customers</option>
            {customers.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}{c.gstin ? ` (${c.gstin})` : ''}
              </option>
            ))}
          </select>

          <select
            className="form-input"
            value={paymentStatusFilter}
            onChange={(e) => setPaymentStatusFilter(e.target.value)}
          >
            <option value="ALL">All Payment Status</option>
            <option value="paid">Paid</option>
            <option value="partial">Partially Paid</option>
            <option value="unpaid">Unpaid</option>
          </select>

          <select
            className="form-input"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
          >
            <option value="ALL">All Invoice Status</option>
            <option value="posted">Posted (Valid)</option>
            <option value="voided">Cancelled / Voided</option>
          </select>
        </div>
      </div>

      {/* Invoices Table */}
      <div className="card" style={{ padding: '0', borderRadius: '14px', border: '1px solid #e2e8f0', background: '#fff', overflow: 'hidden' }}>
        <div style={{ overflowX: 'auto' }}>
          <table className="table" style={{ width: '100%', borderCollapse: 'collapse', minWidth: '1240px' }}>
            <thead>
              <tr style={{ background: '#f8fafc', borderBottom: '1.5px solid #e2e8f0', fontSize: '0.72rem', textTransform: 'uppercase', color: '#64748b', textAlign: 'left' }}>
                <th style={{ padding: '0.75rem 0.75rem' }}>Invoice # &amp; Date</th>
                <th style={{ padding: '0.75rem 0.65rem' }}>Wholesale Customer &amp; GSTIN</th>
                <th style={{ padding: '0.75rem 0.6rem', textAlign: 'right' }}>Items / Qty</th>
                <th style={{ padding: '0.75rem 0.6rem', textAlign: 'right' }}>Gross</th>
                <th style={{ padding: '0.75rem 0.6rem', textAlign: 'right' }}>Discount</th>
                <th style={{ padding: '0.75rem 0.6rem', textAlign: 'right' }}>Taxable</th>
                <th style={{ padding: '0.75rem 0.6rem', textAlign: 'right' }}>CGST / SGST / IGST</th>
                <th style={{ padding: '0.75rem 0.6rem', textAlign: 'right' }}>Grand Total</th>
                <th style={{ padding: '0.75rem 0.6rem', textAlign: 'right' }}>Paid</th>
                <th style={{ padding: '0.75rem 0.6rem', textAlign: 'right' }}>Balance</th>
                <th style={{ padding: '0.75rem 0.6rem', textAlign: 'center' }}>Pay / Status</th>
                <th style={{ padding: '0.75rem 0.75rem', textAlign: 'right' }}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr>
                  <td colSpan={12} style={{ padding: '2.5rem', textAlign: 'center', color: '#64748b' }}>
                    Loading wholesale invoices...
                  </td>
                </tr>
              ) : invoices.length === 0 ? (
                <tr>
                  <td colSpan={12} style={{ padding: '3rem 1.5rem', textAlign: 'center', color: '#64748b' }}>
                    <FileText size={34} style={{ color: '#cbd5e1', marginBottom: '0.5rem' }} />
                    <div style={{ fontWeight: 700, fontSize: '0.95rem', color: '#334155' }}>No wholesale invoices found</div>
                    <div style={{ fontSize: '0.82rem', marginTop: '4px' }}>
                      Adjust filters or generate a new WH-series invoice from Wholesale Billing.
                    </div>
                  </td>
                </tr>
              ) : (
                invoices.map((inv) => {
                  const dt = formatDateTimeIST(inv.bdate, inv.createdAt);
                  const totalQty = Math.round(((inv.totalQtyMilli || 0) / 1000) * 100) / 100;
                  const isVoided = inv.status !== 'posted';
                  const payBadge =
                    inv.paymentStatus === 'paid'
                      ? { bg: '#dcfce7', color: '#166534', label: 'Paid' }
                      : inv.paymentStatus === 'partial'
                      ? { bg: '#fef3c7', color: '#92400e', label: 'Partially Paid' }
                      : { bg: '#fee2e2', color: '#991b1b', label: 'Unpaid' };

                  return (
                    <tr
                      key={inv.id}
                      style={{
                        borderBottom: '1px solid #f1f5f9',
                        fontSize: '0.82rem',
                        opacity: isVoided ? 0.65 : 1,
                        background: isVoided ? '#fffafa' : '#fff',
                      }}
                    >
                      <td style={{ padding: '0.75rem 0.75rem', whiteSpace: 'nowrap' }}>
                        <div style={{ fontWeight: 800, color: '#3B1E36' }} className="mono">{inv.number}</div>
                        <div style={{ fontSize: '0.73rem', color: '#64748b' }}>{dt.date}{dt.time ? ` · ${dt.time}` : ''}</div>
                        {inv.returnedMinor > 0 && (
                          <div style={{ fontSize: '0.68rem', color: '#b45309', fontWeight: 700, marginTop: '2px' }}>
                            Returned: {formatINR(inv.returnedMinor)}
                          </div>
                        )}
                      </td>

                      <td style={{ padding: '0.75rem 0.65rem' }}>
                        <div style={{ fontWeight: 700, color: '#0f172a' }}>{inv.customerName}</div>
                        {inv.customerGstin ? (
                          <div className="mono" style={{ fontSize: '0.72rem', color: '#4f46e5', fontWeight: 600 }}>
                            GSTIN: {inv.customerGstin}
                          </div>
                        ) : (
                          <div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>Unregistered / No GSTIN</div>
                        )}
                        {inv.customerPhone && (
                          <div style={{ fontSize: '0.71rem', color: '#64748b' }}>{inv.customerPhone}</div>
                        )}
                      </td>

                      <td style={{ padding: '0.75rem 0.6rem', textAlign: 'right', whiteSpace: 'nowrap' }}>
                        <div className="mono" style={{ fontWeight: 700 }}>{inv.lineCount} items</div>
                        <div style={{ fontSize: '0.73rem', color: '#64748b' }}>{totalQty} qty</div>
                      </td>

                      <td className="mono" style={{ padding: '0.75rem 0.6rem', textAlign: 'right' }}>{formatINR(inv.subtotalMinor)}</td>
                      <td className="mono" style={{ padding: '0.75rem 0.6rem', textAlign: 'right', color: inv.discountMinor > 0 ? '#d97706' : '#94a3b8' }}>
                        {inv.discountMinor > 0 ? `-${formatINR(inv.discountMinor)}` : '₹0.00'}
                      </td>
                      <td className="mono" style={{ padding: '0.75rem 0.6rem', textAlign: 'right' }}>{formatINR(inv.taxableMinor)}</td>

                      <td className="mono" style={{ padding: '0.75rem 0.6rem', textAlign: 'right', fontSize: '0.74rem', whiteSpace: 'nowrap' }}>
                        {inv.igstMinor > 0 ? (
                          <div>IGST: {formatINR(inv.igstMinor)}</div>
                        ) : (
                          <>
                            <div>C: {formatINR(inv.cgstMinor)}</div>
                            <div>S: {formatINR(inv.sgstMinor)}</div>
                          </>
                        )}
                      </td>

                      <td className="mono" style={{ padding: '0.75rem 0.6rem', textAlign: 'right', fontWeight: 800, color: '#0f172a' }}>
                        {formatINR(inv.totalMinor)}
                      </td>

                      <td className="mono" style={{ padding: '0.75rem 0.6rem', textAlign: 'right', fontWeight: 700, color: '#059669' }}>
                        {formatINR(inv.paidMinor)}
                      </td>

                      <td className="mono" style={{ padding: '0.75rem 0.6rem', textAlign: 'right', fontWeight: 700, color: inv.balanceMinor > 0 ? '#dc2626' : '#64748b' }}>
                        {formatINR(inv.balanceMinor)}
                      </td>

                      <td style={{ padding: '0.75rem 0.6rem', textAlign: 'center', whiteSpace: 'nowrap' }}>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', alignItems: 'center' }}>
                          <span style={{ padding: '2px 8px', borderRadius: '999px', fontSize: '0.7rem', fontWeight: 700, background: payBadge.bg, color: payBadge.color }}>
                            {payBadge.label}
                          </span>
                          <span
                            style={{
                              padding: '2px 8px',
                              borderRadius: '999px',
                              fontSize: '0.68rem',
                              fontWeight: 700,
                              background: isVoided ? '#fee2e2' : '#eef2ff',
                              color: isVoided ? '#991b1b' : '#3730a3',
                              textTransform: 'capitalize',
                            }}
                          >
                            {isVoided ? 'Cancelled / Voided' : 'Posted'}
                          </span>
                        </div>
                      </td>

                      <td style={{ padding: '0.75rem 0.75rem', textAlign: 'right', whiteSpace: 'nowrap' }}>
                        <div style={{ display: 'inline-flex', gap: '4px', alignItems: 'center', justifyContent: 'flex-end' }}>
                          <button
                            type="button"
                            onClick={() => openInvoiceDetail(inv, 'items')}
                            title="View Invoice"
                            style={actionBtnStyle('#3B1E36')}
                          >
                            <Eye size={14} />
                          </button>
                          <button
                            type="button"
                            onClick={() => handlePrint(inv)}
                            title="Print Invoice"
                            style={actionBtnStyle('#334155')}
                          >
                            <Printer size={14} />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDownloadPdf(inv)}
                            disabled={downloadingId === inv.id}
                            title="Download PDF"
                            style={actionBtnStyle('#2563eb')}
                          >
                            <Download size={14} />
                          </button>
                          <button
                            type="button"
                            onClick={() => openWhatsappModal(inv)}
                            title="Share via WhatsApp"
                            style={actionBtnStyle('#16a34a')}
                          >
                            <MessageCircle size={14} />
                          </button>
                          <button
                            type="button"
                            onClick={() => openInvoiceDetail(inv, 'payments')}
                            title="View Payment History"
                            style={actionBtnStyle('#0284c7')}
                          >
                            <History size={14} />
                          </button>
                          {!isVoided && inv.balanceMinor > 0 && (
                            <button
                              type="button"
                              onClick={() => openPaymentModal(inv)}
                              title="Record Additional Payment"
                              style={{ ...actionBtnStyle('#059669'), background: '#ecfdf5', borderColor: '#86efac' }}
                            >
                              <CreditCard size={14} />
                            </button>
                          )}
                          {!isVoided && (
                            <button
                              type="button"
                              onClick={() => openVoidModal(inv)}
                              title="Cancel / Void Invoice"
                              style={{ ...actionBtnStyle('#dc2626'), background: '#fef2f2', borderColor: '#fecaca' }}
                            >
                              <XCircle size={14} />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* LOADING DETAIL OVERLAY */}
      {detailLoading && (
        <div className="modal-backdrop" style={{ zIndex: 1300 }}>
          <div className="modal-card" style={{ padding: '2rem', maxWidth: '320px', textAlign: 'center' }}>
            Loading invoice details...
          </div>
        </div>
      )}

      {/* VIEW INVOICE DETAIL MODAL */}
      {detailModalInv && (
        <div className="modal-backdrop" onClick={() => setDetailModalInv(null)} style={{ zIndex: 1250 }}>
          <div
            className="modal-card"
            onClick={(e) => e.stopPropagation()}
            style={{ maxWidth: '940px', width: '96%', maxHeight: '92vh', display: 'flex', flexDirection: 'column', padding: 0, overflow: 'hidden' }}
          >
            {/* Header */}
            <div style={{ padding: '1.1rem 1.4rem', borderBottom: '1px solid #e2e8f0', background: '#faf8fa', display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '1rem', flexWrap: 'wrap' }}>
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
                  <h3 style={{ margin: 0, fontSize: '1.15rem', fontWeight: 800, color: '#1F1620' }} className="mono">
                    {detailModalInv.invoice.number}
                  </h3>
                  <span style={{
                    padding: '2px 9px', borderRadius: '999px', fontSize: '0.72rem', fontWeight: 700,
                    background: detailModalInv.invoice.status === 'posted' ? '#eef2ff' : '#fee2e2',
                    color: detailModalInv.invoice.status === 'posted' ? '#3730a3' : '#991b1b',
                    textTransform: 'capitalize',
                  }}>
                    {detailModalInv.invoice.status}
                  </span>
                  <span style={{
                    padding: '2px 9px', borderRadius: '999px', fontSize: '0.72rem', fontWeight: 700,
                    background: detailModalInv.invoice.paymentStatus === 'paid' ? '#dcfce7' : detailModalInv.invoice.paymentStatus === 'partial' ? '#fef3c7' : '#fee2e2',
                    color: detailModalInv.invoice.paymentStatus === 'paid' ? '#166534' : detailModalInv.invoice.paymentStatus === 'partial' ? '#92400e' : '#991b1b',
                  }}>
                    {detailModalInv.invoice.paymentStatus === 'partial' ? 'Partially Paid' : detailModalInv.invoice.paymentStatus.toUpperCase()}
                  </span>
                </div>
                <div style={{ fontSize: '0.8rem', color: '#475569', marginTop: '3px' }}>
                  Buyer: <strong>{detailModalInv.invoice.customerName}</strong>
                  {detailModalInv.invoice.customerGstin && <> · GSTIN: <span className="mono">{detailModalInv.invoice.customerGstin}</span></>}
                  {detailModalInv.invoice.customerPhone && <> · {detailModalInv.invoice.customerPhone}</>}
                </div>
              </div>

              <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap', alignItems: 'center' }}>
                <button type="button" className="btn btn-secondary" onClick={() => handlePrint(detailModalInv.invoice)} style={{ padding: '0.4rem 0.75rem', fontSize: '0.78rem', display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                  <Printer size={14} /> Print
                </button>
                <button type="button" className="btn btn-secondary" onClick={() => handleDownloadPdf(detailModalInv.invoice)} style={{ padding: '0.4rem 0.75rem', fontSize: '0.78rem', display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                  <Download size={14} /> PDF
                </button>
                <button type="button" className="btn btn-secondary" onClick={() => openWhatsappModal(detailModalInv.invoice)} style={{ padding: '0.4rem 0.75rem', fontSize: '0.78rem', display: 'inline-flex', alignItems: 'center', gap: '4px', color: '#15803d', borderColor: '#bbf7d0' }}>
                  <MessageCircle size={14} /> WhatsApp
                </button>
                {detailModalInv.invoice.status === 'posted' && detailModalInv.invoice.balanceMinor > 0 && (
                  <button type="button" className="btn btn-primary" onClick={() => openPaymentModal(detailModalInv.invoice)} style={{ padding: '0.4rem 0.75rem', fontSize: '0.78rem', display: 'inline-flex', alignItems: 'center', gap: '4px', background: '#059669', borderColor: '#059669' }}>
                    <CreditCard size={14} /> Record Payment
                  </button>
                )}
                {detailModalInv.invoice.status === 'posted' && (
                  <button type="button" className="btn btn-secondary" onClick={() => openReturnModal(detailModalInv.invoice)} style={{ padding: '0.4rem 0.75rem', fontSize: '0.78rem', display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                    <RotateCcw size={14} /> Return
                  </button>
                )}
                {detailModalInv.invoice.status === 'posted' && (
                  <button type="button" className="btn btn-secondary" onClick={() => openVoidModal(detailModalInv.invoice)} style={{ padding: '0.4rem 0.75rem', fontSize: '0.78rem', display: 'inline-flex', alignItems: 'center', gap: '4px', color: '#dc2626', borderColor: '#fecaca' }}>
                    <XCircle size={14} /> Void
                  </button>
                )}
                <button type="button" className="btn btn-secondary" onClick={() => setDetailModalInv(null)} style={{ padding: '0.4rem 0.65rem' }}>
                  <X size={15} />
                </button>
              </div>
            </div>

            {/* Sub-tabs */}
            <div style={{ display: 'flex', gap: '0.5rem', padding: '0.65rem 1.4rem', borderBottom: '1px solid #e2e8f0', background: '#fff' }}>
              {(
                [
                  { id: 'items', label: `Line Items & Tax (${detailModalInv.lines.length})` },
                  { id: 'payments', label: `Payment History (${detailModalInv.payments.length})` },
                  { id: 'returns', label: `Returns / Credit Notes (${detailModalInv.creditNotes.length})` },
                  { id: 'audit', label: `Audit History (${detailModalInv.auditHistory.length})` },
                ] as const
              ).map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setDetailTab(t.id)}
                  style={{
                    padding: '0.4rem 0.85rem',
                    borderRadius: '8px',
                    fontSize: '0.78rem',
                    fontWeight: 700,
                    cursor: 'pointer',
                    border: detailTab === t.id ? '1.5px solid #3B1E36' : '1px solid #e2e8f0',
                    background: detailTab === t.id ? '#3B1E36' : '#f8fafc',
                    color: detailTab === t.id ? '#fff' : '#475569',
                  }}
                >
                  {t.label}
                </button>
              ))}
            </div>

            {/* Body */}
            <div style={{ flex: 1, overflowY: 'auto', padding: '1.15rem 1.4rem', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              {detailModalInv.invoice.status !== 'posted' && detailModalInv.invoice.voidReason && (
                <div style={{ padding: '0.75rem 1rem', borderRadius: '10px', background: '#fef2f2', border: '1px solid #fecaca', color: '#991b1b', fontSize: '0.82rem' }}>
                  <strong>Void / Cancellation Reason:</strong> {detailModalInv.invoice.voidReason}
                  {detailModalInv.invoice.voidedByName && <> · By {detailModalInv.invoice.voidedByName}</>}
                </div>
              )}

              {detailTab === 'items' && (
                <>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '0.75rem', fontSize: '0.8rem', background: '#f8fafc', padding: '0.85rem 1rem', borderRadius: '10px', border: '1px solid #e2e8f0' }}>
                    <div>
                      <div style={{ color: '#64748b', fontSize: '0.72rem', fontWeight: 700 }}>BILLING ADDRESS</div>
                      <div>{detailModalInv.invoice.billingAddress || '—'}</div>
                    </div>
                    <div>
                      <div style={{ color: '#64748b', fontSize: '0.72rem', fontWeight: 700 }}>SHIPPING ADDRESS</div>
                      <div>{detailModalInv.invoice.shippingAddress || detailModalInv.invoice.billingAddress || '—'}</div>
                    </div>
                    <div>
                      <div style={{ color: '#64748b', fontSize: '0.72rem', fontWeight: 700 }}>PAYMENT TERMS &amp; SUPPLY</div>
                      <div>{detailModalInv.invoice.paymentTerms || 'Due on Receipt'} · {detailModalInv.invoice.intra ? 'Intra-State (CGST+SGST)' : 'Inter-State (IGST)'}</div>
                    </div>
                  </div>

                  <div style={{ overflowX: 'auto' }}>
                    <table className="table" style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.8rem' }}>
                      <thead>
                        <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', textAlign: 'left', fontSize: '0.72rem', color: '#64748b' }}>
                          <th style={{ padding: '0.6rem 0.5rem' }}>#</th>
                          <th style={{ padding: '0.6rem 0.5rem' }}>Product</th>
                          <th style={{ padding: '0.6rem 0.5rem' }}>HSN</th>
                          <th style={{ padding: '0.6rem 0.5rem', textAlign: 'right' }}>Qty</th>
                          <th style={{ padding: '0.6rem 0.5rem', textAlign: 'right' }}>Rate</th>
                          {isOwnerOrManager && <th style={{ padding: '0.6rem 0.5rem', textAlign: 'right' }}>Cost</th>}
                          <th style={{ padding: '0.6rem 0.5rem', textAlign: 'right' }}>Disc</th>
                          <th style={{ padding: '0.6rem 0.5rem', textAlign: 'right' }}>Taxable</th>
                          <th style={{ padding: '0.6rem 0.5rem', textAlign: 'right' }}>GST</th>
                          <th style={{ padding: '0.6rem 0.5rem', textAlign: 'right' }}>Line Total</th>
                          {isOwnerOrManager && <th style={{ padding: '0.6rem 0.5rem', textAlign: 'right' }}>Profit</th>}
                        </tr>
                      </thead>
                      <tbody>
                        {detailModalInv.lines.map((l) => (
                          <tr key={l.id} style={{ borderBottom: '1px solid #f1f5f9' }}>
                            <td style={{ padding: '0.55rem 0.5rem', color: '#64748b' }}>{l.pos}</td>
                            <td style={{ padding: '0.55rem 0.5rem', fontWeight: 600 }}>{l.name}</td>
                            <td className="mono" style={{ padding: '0.55rem 0.5rem', color: '#64748b' }}>{l.hsn || '—'}</td>
                            <td className="mono" style={{ padding: '0.55rem 0.5rem', textAlign: 'right' }}>{(l.qtyMilli / 1000).toFixed(l.qtyMilli % 1000 === 0 ? 0 : 2)} {l.unit}</td>
                            <td className="mono" style={{ padding: '0.55rem 0.5rem', textAlign: 'right' }}>{formatINR(l.priceMinor)}</td>
                            {isOwnerOrManager && <td className="mono" style={{ padding: '0.55rem 0.5rem', textAlign: 'right', color: '#64748b' }}>{formatINR(l.costMinor)}</td>}
                            <td className="mono" style={{ padding: '0.55rem 0.5rem', textAlign: 'right' }}>{formatINR(l.discountMinor)}</td>
                            <td className="mono" style={{ padding: '0.55rem 0.5rem', textAlign: 'right' }}>{formatINR(l.taxableMinor)}</td>
                            <td className="mono" style={{ padding: '0.55rem 0.5rem', textAlign: 'right' }}>
                              {formatINR(l.cgstMinor + l.sgstMinor + l.igstMinor)} ({(l.taxRateBp / 100).toFixed(0)}%)
                            </td>
                            <td className="mono" style={{ padding: '0.55rem 0.5rem', textAlign: 'right', fontWeight: 700 }}>{formatINR(l.totalMinor)}</td>
                            {isOwnerOrManager && (
                              <td className="mono" style={{ padding: '0.55rem 0.5rem', textAlign: 'right', fontWeight: 700, color: l.profitMinor >= 0 ? '#059669' : '#dc2626' }}>
                                {formatINR(l.profitMinor)}
                              </td>
                            )}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  {/* Financial Totals */}
                  <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                    <div style={{ width: '340px', maxWidth: '100%', background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '10px', padding: '0.9rem 1rem', fontSize: '0.82rem', display: 'flex', flexDirection: 'column', gap: '5px' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>Gross Amount</span><span className="mono">{formatINR(detailModalInv.invoice.subtotalMinor)}</span></div>
                      <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>Total Discount</span><span className="mono">-{formatINR(detailModalInv.invoice.discountMinor)}</span></div>
                      <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>Taxable Amount</span><span className="mono">{formatINR(detailModalInv.invoice.taxableMinor)}</span></div>
                      {detailModalInv.invoice.igstMinor > 0 ? (
                        <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>IGST</span><span className="mono">{formatINR(detailModalInv.invoice.igstMinor)}</span></div>
                      ) : (
                        <>
                          <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>CGST</span><span className="mono">{formatINR(detailModalInv.invoice.cgstMinor)}</span></div>
                          <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>SGST</span><span className="mono">{formatINR(detailModalInv.invoice.sgstMinor)}</span></div>
                        </>
                      )}
                      <div style={{ display: 'flex', justifyContent: 'space-between', borderTop: '1px solid #cbd5e1', paddingTop: '6px', marginTop: '3px', fontWeight: 800, fontSize: '0.95rem' }}>
                        <span>Grand Total</span><span className="mono">{formatINR(detailModalInv.invoice.totalMinor)}</span>
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', color: '#059669', fontWeight: 700 }}><span>Amount Paid</span><span className="mono">{formatINR(detailModalInv.invoice.paidMinor)}</span></div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', color: detailModalInv.invoice.balanceMinor > 0 ? '#dc2626' : '#475569', fontWeight: 700 }}><span>Outstanding Balance</span><span className="mono">{formatINR(detailModalInv.invoice.balanceMinor)}</span></div>
                      {isOwnerOrManager && (
                        <div style={{ display: 'flex', justifyContent: 'space-between', color: '#4f46e5', fontWeight: 700, borderTop: '1px dashed #cbd5e1', paddingTop: '5px', marginTop: '3px' }}>
                          <span>Net Wholesale Profit (COGS {formatINR(detailModalInv.invoice.cogsMinor)})</span>
                          <span className="mono">{formatINR(detailModalInv.invoice.profitMinor)}</span>
                        </div>
                      )}
                    </div>
                  </div>
                </>
              )}

              {detailTab === 'payments' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <div style={{ fontSize: '0.84rem', color: '#475569' }}>
                      Paid: <strong className="mono" style={{ color: '#059669' }}>{formatINR(detailModalInv.invoice.paidMinor)}</strong> · Outstanding: <strong className="mono" style={{ color: '#dc2626' }}>{formatINR(detailModalInv.invoice.balanceMinor)}</strong>
                    </div>
                    {detailModalInv.invoice.status === 'posted' && detailModalInv.invoice.balanceMinor > 0 && (
                      <button type="button" className="btn btn-primary" onClick={() => openPaymentModal(detailModalInv.invoice)} style={{ padding: '0.4rem 0.8rem', fontSize: '0.78rem', background: '#059669', borderColor: '#059669' }}>
                        + Record Settlement Payment
                      </button>
                    )}
                  </div>
                  {detailModalInv.payments.length === 0 ? (
                    <div style={{ padding: '1.5rem', textAlign: 'center', color: '#64748b', background: '#f8fafc', borderRadius: '10px' }}>
                      No payments recorded yet (Full Credit / Due bill).
                    </div>
                  ) : (
                    <table className="table" style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.8rem' }}>
                      <thead>
                        <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', textAlign: 'left', fontSize: '0.72rem', color: '#64748b' }}>
                          <th style={{ padding: '0.55rem' }}>Payment #</th>
                          <th style={{ padding: '0.55rem' }}>Date</th>
                          <th style={{ padding: '0.55rem' }}>Mode</th>
                          <th style={{ padding: '0.55rem' }}>Reference</th>
                          <th style={{ padding: '0.55rem' }}>Type</th>
                          <th style={{ padding: '0.55rem', textAlign: 'right' }}>Amount</th>
                          <th style={{ padding: '0.55rem' }}>Status</th>
                          <th style={{ padding: '0.55rem' }}>By</th>
                        </tr>
                      </thead>
                      <tbody>
                        {detailModalInv.payments.map((p) => (
                          <tr key={p.id} style={{ borderBottom: '1px solid #f1f5f9', opacity: p.status === 'reversed' ? 0.6 : 1 }}>
                            <td className="mono" style={{ padding: '0.55rem', fontWeight: 700 }}>{p.paymentNumber || p.id.slice(0, 10)}</td>
                            <td style={{ padding: '0.55rem' }}>{p.bdate}</td>
                            <td style={{ padding: '0.55rem', fontWeight: 600 }}>{methodLabel(p.method)}</td>
                            <td style={{ padding: '0.55rem', color: '#64748b' }}>{p.reference || p.note || '—'}</td>
                            <td style={{ padding: '0.55rem' }}>
                              <span style={{ padding: '2px 7px', borderRadius: '6px', fontSize: '0.7rem', fontWeight: 700, background: p.kind === 'refund' ? '#fef3c7' : p.isInitial ? '#eef2ff' : '#ecfdf5', color: p.kind === 'refund' ? '#92400e' : p.isInitial ? '#4338ca' : '#166534' }}>
                                {p.kind === 'refund' ? 'Refund' : p.isInitial ? 'At Billing' : 'Settlement'}
                              </span>
                            </td>
                            <td className="mono" style={{ padding: '0.55rem', textAlign: 'right', fontWeight: 700, color: p.kind === 'refund' ? '#b45309' : '#059669' }}>
                              {p.kind === 'refund' ? '-' : ''}{formatINR(p.amountMinor)}
                            </td>
                            <td style={{ padding: '0.55rem', textTransform: 'capitalize' }}>{p.status}</td>
                            <td style={{ padding: '0.55rem', color: '#64748b' }}>{p.createdByName || '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              )}

              {detailTab === 'returns' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                  {detailModalInv.invoice.status === 'posted' && (
                    <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                      <button type="button" className="btn btn-secondary" onClick={() => openReturnModal(detailModalInv.invoice)} style={{ padding: '0.4rem 0.8rem', fontSize: '0.78rem' }}>
                        + Create Wholesale Return / Credit Note
                      </button>
                    </div>
                  )}
                  {detailModalInv.creditNotes.length === 0 ? (
                    <div style={{ padding: '1.5rem', textAlign: 'center', color: '#64748b', background: '#f8fafc', borderRadius: '10px' }}>
                      No returns or credit notes recorded for this wholesale invoice.
                    </div>
                  ) : (
                    <table className="table" style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.8rem' }}>
                      <thead>
                        <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', textAlign: 'left', fontSize: '0.72rem', color: '#64748b' }}>
                          <th style={{ padding: '0.55rem' }}>Credit Note #</th>
                          <th style={{ padding: '0.55rem' }}>Date</th>
                          <th style={{ padding: '0.55rem' }}>Reason</th>
                          <th style={{ padding: '0.55rem', textAlign: 'right' }}>Return Total</th>
                          <th style={{ padding: '0.55rem', textAlign: 'right' }}>Cash Refunded</th>
                          <th style={{ padding: '0.55rem' }}>Mode</th>
                        </tr>
                      </thead>
                      <tbody>
                        {detailModalInv.creditNotes.map((cn) => (
                          <tr key={cn.id} style={{ borderBottom: '1px solid #f1f5f9' }}>
                            <td className="mono" style={{ padding: '0.55rem', fontWeight: 700 }}>{cn.number}</td>
                            <td style={{ padding: '0.55rem' }}>{cn.bdate}</td>
                            <td style={{ padding: '0.55rem' }}>{cn.reason || '—'}</td>
                            <td className="mono" style={{ padding: '0.55rem', textAlign: 'right', fontWeight: 700 }}>{formatINR(cn.totalMinor)}</td>
                            <td className="mono" style={{ padding: '0.55rem', textAlign: 'right' }}>{formatINR(cn.refundAmountMinor || 0)}</td>
                            <td style={{ padding: '0.55rem', textTransform: 'capitalize' }}>{cn.refundMode || '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              )}

              {detailTab === 'audit' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                  {detailModalInv.auditHistory.length === 0 ? (
                    <div style={{ padding: '1.5rem', textAlign: 'center', color: '#64748b', background: '#f8fafc', borderRadius: '10px' }}>
                      No audit events logged.
                    </div>
                  ) : (
                    detailModalInv.auditHistory.map((a) => (
                      <div key={a.id} style={{ padding: '0.7rem 0.9rem', borderRadius: '10px', border: '1px solid #e2e8f0', background: '#f8fafc', fontSize: '0.8rem', display: 'flex', justifyContent: 'space-between', gap: '1rem' }}>
                        <div>
                          <div style={{ fontWeight: 700, color: '#1F1620' }}>{a.action}</div>
                          {a.reason && <div style={{ color: '#991b1b', marginTop: '2px' }}>Reason: {a.reason}</div>}
                          <div style={{ fontSize: '0.74rem', color: '#64748b', marginTop: '2px' }}>By {a.userName}</div>
                        </div>
                        <div style={{ fontSize: '0.74rem', color: '#64748b', whiteSpace: 'nowrap' }}>
                          {new Date(a.createdAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* RECORD PAYMENT MODAL */}
      {paymentModalInv && (
        <div className="modal-backdrop" onClick={() => !paySubmitting && setPaymentModalInv(null)} style={{ zIndex: 1350 }}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()} style={{ maxWidth: '460px', width: '95%' }}>
            <div className="modal-header">
              <div>
                <h3 style={{ margin: 0 }}>Record Wholesale Payment</h3>
                <div style={{ fontSize: '0.8rem', color: '#64748b' }}>
                  {paymentModalInv.number} · {paymentModalInv.customerName}
                </div>
              </div>
              <button type="button" onClick={() => setPaymentModalInv(null)} style={{ background: 'none', border: 'none', cursor: 'pointer' }}>
                <X size={18} />
              </button>
            </div>
            <form onSubmit={handleRecordPayment} className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
              <div style={{ background: '#faf7fa', border: '1px solid #eadfeb', borderRadius: '10px', padding: '0.75rem 0.9rem', display: 'flex', justifyContent: 'space-between', fontSize: '0.84rem' }}>
                <span>Outstanding Balance:</span>
                <strong className="mono" style={{ color: '#dc2626' }}>{formatINR(paymentModalInv.balanceMinor)}</strong>
              </div>

              <div>
                <label className="form-label" style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <span>Amount Received (₹) *</span>
                  <button
                    type="button"
                    onClick={() => setPayAmountRupees((paymentModalInv.balanceMinor / 100).toFixed(2))}
                    style={{ background: 'none', border: 'none', color: '#4f46e5', fontWeight: 700, cursor: 'pointer', fontSize: '0.75rem' }}
                  >
                    Fill Full Balance
                  </button>
                </label>
                <input
                  type="number"
                  step="0.01"
                  min="0.01"
                  max={(paymentModalInv.balanceMinor / 100).toFixed(2)}
                  required
                  className="form-input mono bold"
                  value={payAmountRupees}
                  onChange={(e) => setPayAmountRupees(e.target.value)}
                />
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
                <div>
                  <label className="form-label">Payment Mode *</label>
                  <select className="form-input" value={payMethod} onChange={(e) => setPayMethod(e.target.value as any)}>
                    <option value="cash">Cash</option>
                    <option value="upi">UPI / QR</option>
                    <option value="cheque">Cheque / DD</option>
                    <option value="bank">Bank / NEFT / RTGS</option>
                  </select>
                </div>
                <div>
                  <label className="form-label">Payment Date</label>
                  <input type="date" className="form-input" value={payDate} onChange={(e) => setPayDate(e.target.value)} />
                </div>
              </div>

              <div>
                <label className="form-label">Reference / UTR / Cheque No.</label>
                <input
                  type="text"
                  className="form-input"
                  value={payReference}
                  onChange={(e) => setPayReference(e.target.value)}
                  placeholder="e.g. UTR-982341 / CHQ-00412"
                />
              </div>

              <div>
                <label className="form-label">Settlement Note</label>
                <input
                  type="text"
                  className="form-input"
                  value={payNote}
                  onChange={(e) => setPayNote(e.target.value)}
                  placeholder="Optional remark"
                />
              </div>

              <div className="modal-footer" style={{ paddingTop: '0.5rem', display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
                <button type="button" className="btn btn-secondary" onClick={() => setPaymentModalInv(null)} disabled={paySubmitting}>
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary" disabled={paySubmitting} style={{ background: '#059669', borderColor: '#059669' }}>
                  {paySubmitting ? 'Saving...' : 'Confirm Payment'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* CANCEL / VOID MODAL */}
      {voidModalInv && (
        <div className="modal-backdrop" onClick={() => !voidSubmitting && setVoidModalInv(null)} style={{ zIndex: 1350 }}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()} style={{ maxWidth: '470px', width: '95%' }}>
            <div className="modal-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', color: '#dc2626' }}>
                <ShieldAlert size={20} />
                <h3 style={{ margin: 0 }}>Cancel / Void Wholesale Invoice</h3>
              </div>
              <button type="button" onClick={() => setVoidModalInv(null)} style={{ background: 'none', border: 'none', cursor: 'pointer' }}>
                <X size={18} />
              </button>
            </div>
            <form onSubmit={handleConfirmVoid} className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
              <div style={{ padding: '0.8rem 0.95rem', borderRadius: '10px', background: '#fef2f2', border: '1px solid #fecaca', fontSize: '0.82rem', color: '#991b1b', lineHeight: 1.45 }}>
                Voiding <strong>{voidModalInv.number}</strong> ({formatINR(voidModalInv.totalMinor)}) for <strong>{voidModalInv.customerName}</strong> will automatically:
                <ul style={{ margin: '0.35rem 0 0 1.1rem', padding: 0 }}>
                  <li>Restore all billed quantities back into shared inventory</li>
                  <li>Clear outstanding balance &amp; reverse linked wholesale payment receipts</li>
                  <li>Record this cancellation permanently in audit history</li>
                </ul>
              </div>

              <div>
                <label className="form-label">Mandatory Reason for Cancellation / Void *</label>
                <textarea
                  className="form-input"
                  rows={3}
                  required
                  minLength={3}
                  value={voidReason}
                  onChange={(e) => setVoidReason(e.target.value)}
                  placeholder="Enter exact reason (e.g. Buyer cancelled order, wrong GSTIN billed...)"
                />
              </div>

              <div className="modal-footer" style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
                <button type="button" className="btn btn-secondary" onClick={() => setVoidModalInv(null)} disabled={voidSubmitting}>
                  Keep Invoice
                </button>
                <button type="submit" className="btn btn-primary" disabled={voidSubmitting} style={{ background: '#dc2626', borderColor: '#dc2626' }}>
                  {voidSubmitting ? 'Voiding...' : 'Confirm Void Invoice'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* WHOLESALE RETURN MODAL */}
      {returnModalDetail && (
        <div className="modal-backdrop" onClick={() => !returnSubmitting && setReturnModalDetail(null)} style={{ zIndex: 1350 }}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()} style={{ maxWidth: '640px', width: '95%', maxHeight: '90vh', overflowY: 'auto' }}>
            <div className="modal-header">
              <div>
                <h3 style={{ margin: 0 }}>Wholesale Product Return / Credit Note</h3>
                <div style={{ fontSize: '0.8rem', color: '#64748b' }}>
                  Against {returnModalDetail.invoice.number} · {returnModalDetail.invoice.customerName}
                </div>
              </div>
              <button type="button" onClick={() => setReturnModalDetail(null)} style={{ background: 'none', border: 'none', cursor: 'pointer' }}>
                <X size={18} />
              </button>
            </div>
            <form onSubmit={handleSubmitReturn} className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
              <table className="table" style={{ width: '100%', fontSize: '0.8rem', borderCollapse: 'collapse' }}>
                <thead>
                  <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', textAlign: 'left', fontSize: '0.72rem' }}>
                    <th style={{ padding: '0.5rem' }}>Item</th>
                    <th style={{ padding: '0.5rem', textAlign: 'right' }}>Billed Qty</th>
                    <th style={{ padding: '0.5rem', textAlign: 'right' }}>Rate</th>
                    <th style={{ padding: '0.5rem', textAlign: 'right', width: '100px' }}>Return Qty</th>
                    <th style={{ padding: '0.5rem', width: '145px' }}>Condition</th>
                  </tr>
                </thead>
                <tbody>
                  {returnModalDetail.lines.map((l) => (
                    <tr key={l.id} style={{ borderBottom: '1px solid #f1f5f9' }}>
                      <td style={{ padding: '0.5rem', fontWeight: 600 }}>{l.name}</td>
                      <td className="mono" style={{ padding: '0.5rem', textAlign: 'right' }}>{(l.qtyMilli / 1000).toFixed(l.qtyMilli % 1000 === 0 ? 0 : 2)} {l.unit}</td>
                      <td className="mono" style={{ padding: '0.5rem', textAlign: 'right' }}>{formatINR(l.priceMinor)}</td>
                      <td style={{ padding: '0.5rem', textAlign: 'right' }}>
                        <input
                          type="number"
                          min="0"
                          step="any"
                          max={l.qtyMilli / 1000}
                          className="form-input mono"
                          value={returnQtyMap[l.id] || ''}
                          onChange={(e) => setReturnQtyMap((prev) => ({ ...prev, [l.id]: e.target.value }))}
                          placeholder="0"
                          style={{ padding: '0.3rem 0.5rem', textAlign: 'right' }}
                        />
                      </td>
                      <td style={{ padding: '0.5rem' }}>
                        <select
                          className="form-input"
                          value={returnCondMap[l.id] || 'resellable'}
                          onChange={(e) => setReturnCondMap((prev) => ({ ...prev, [l.id]: e.target.value as any }))}
                          style={{ padding: '0.3rem 0.45rem', fontSize: '0.76rem' }}
                        >
                          <option value="resellable">Resellable (Restock)</option>
                          <option value="damaged">Damaged (Quarantine)</option>
                          <option value="defective">Defective (Quarantine)</option>
                        </select>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
                <div>
                  <label className="form-label">Settlement / Refund Mode</label>
                  <select className="form-input" value={returnRefundMode} onChange={(e) => setReturnRefundMode(e.target.value as any)}>
                    <option value="credit_adjustment">Adjust Against Balance</option>
                    <option value="cash">Cash Refund</option>
                    <option value="upi">UPI Refund</option>
                    <option value="cheque">Cheque / DD Refund</option>
                    <option value="bank">Bank Transfer</option>
                  </select>
                </div>
                <div>
                  <label className="form-label">Refund Reference (Optional)</label>
                  <input type="text" className="form-input" value={returnRef} onChange={(e) => setReturnRef(e.target.value)} placeholder="UTR / Ref" />
                </div>
              </div>

              <div style={{ fontSize: '0.78rem', color: '#475569', background: '#f8fafc', padding: '0.5rem 0.75rem', borderRadius: '8px', border: '1px solid #e2e8f0' }}>
                Items marked <strong>Resellable</strong> return to sellable inventory. Items marked <strong>Damaged</strong> or <strong>Defective</strong> are automatically quarantined into Damaged &amp; Defective Stock without entering sellable stock.
              </div>

              <div>
                <label className="form-label">Return Reason *</label>
                <input type="text" required className="form-input" value={returnReason} onChange={(e) => setReturnReason(e.target.value)} placeholder="e.g. Damaged cartons / Size exchange / Excess stock" />
              </div>

              <div className="modal-footer" style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
                <button type="button" className="btn btn-secondary" onClick={() => setReturnModalDetail(null)} disabled={returnSubmitting}>
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary" disabled={returnSubmitting} style={{ background: '#3B1E36', borderColor: '#3B1E36' }}>
                  {returnSubmitting ? 'Processing...' : 'Create Wholesale Return'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* WHATSAPP SHARE MODAL */}
      {waModalInv && (
        <div className="modal-backdrop" onClick={() => !waSending && setWaModalInv(null)} style={{ zIndex: 1350 }}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()} style={{ maxWidth: '440px', width: '95%' }}>
            <div className="modal-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', color: '#15803d' }}>
                <MessageCircle size={20} />
                <h3 style={{ margin: 0 }}>Share Wholesale Invoice</h3>
              </div>
              <button type="button" onClick={() => setWaModalInv(null)} style={{ background: 'none', border: 'none', cursor: 'pointer' }}>
                <X size={18} />
              </button>
            </div>
            <form onSubmit={handleSendWhatsapp} className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
              <div style={{ fontSize: '0.82rem', color: '#475569' }}>
                Send hosted link for <strong>{waModalInv.number}</strong> ({formatINR(waModalInv.totalMinor)}) to <strong>{waModalInv.customerName}</strong>.
              </div>
              <div>
                <label className="form-label">WhatsApp Mobile Number *</label>
                <input
                  type="tel"
                  required
                  className="form-input mono"
                  value={waPhone}
                  onChange={(e) => setWaPhone(e.target.value)}
                  placeholder="10-digit WhatsApp number"
                />
              </div>
              <div>
                <label className="form-label">Message Language</label>
                <select className="form-input" value={waLang} onChange={(e) => setWaLang(e.target.value as 'en' | 'ta')}>
                  <option value="en">English</option>
                  <option value="ta">Tamil (தமிழ்)</option>
                </select>
              </div>
              <div className="modal-footer" style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
                <button type="button" className="btn btn-secondary" onClick={() => setWaModalInv(null)} disabled={waSending}>
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary" disabled={waSending} style={{ background: '#16a34a', borderColor: '#16a34a' }}>
                  {waSending ? 'Opening...' : 'Send via WhatsApp'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};

function actionBtnStyle(color: string): React.CSSProperties {
  return {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '28px',
    height: '28px',
    borderRadius: '7px',
    border: '1px solid #e2e8f0',
    background: '#ffffff',
    color,
    cursor: 'pointer',
  };
}
