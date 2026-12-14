import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock,
  Layers,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Sliders,
  Sparkles,
  X,
  XCircle,
} from 'lucide-react';
import {
  DEFAULT_FEATURE_ADDON_PRICE_INR,
  decideAdminAddonRequest,
  fetchAdminSubscriptions,
  rechargeAdminCustomerAddon,
  type AddonFeatureRequest,
  type AdminCustomerSubscriptionRow,
  type BillingCycle,
  type FeatureKey,
} from '../../api.ts';
import { PLAN_FEATURES } from '../../../../shared/plans.ts';
import './PlanAccessControlView.css';

interface AddonManagementViewProps {
  showToast: (msg: string, type?: 'success' | 'error' | 'warning' | 'info') => void;
}

type FilterMode = 'all' | 'expiring' | 'expired' | 'pending';
type ModalMode = 'recharge' | 'trial' | 'status';

const fmtINR = (minor = 0) =>
  '₹' + (Number(minor || 0) / 100).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 });

const fmtDate = (iso?: string | null) => {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
};

const toDateTimeLocalInput = (iso?: string | null) => {
  const d = iso ? new Date(iso) : new Date();
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

interface ClientAddonSummary {
  featureKey: FeatureKey;
  featureLabel: string;
  latest: AddonFeatureRequest;
  rechargeCount: number;
  totalPaidMinor: number;
  isCurrentlyUnlocked: boolean;
  daysLeft: number | null;
  isExpiringSoon: boolean;
  isExpired: boolean;
  isPending: boolean;
}

function summarizeCustomerAddons(c: AdminCustomerSubscriptionRow): ClientAddonSummary[] {
  const byKey = new Map<FeatureKey, AddonFeatureRequest[]>();
  for (const r of c.addonRequests || []) {
    const list = byKey.get(r.featureKey) || [];
    list.push(r);
    byKey.set(r.featureKey, list);
  }
  const nowMs = Date.now();
  const out: ClientAddonSummary[] = [];
  for (const [key, rows] of byKey.entries()) {
    const sorted = [...rows].sort(
      (a, b) => new Date(b.requestedAt).getTime() - new Date(a.requestedAt).getTime()
    );
    const activeApproved = sorted.find(
      (r) =>
        r.status === 'approved' &&
        r.paymentStatus !== 'expired' &&
        r.paymentStatus !== 'failed' &&
        (!r.expiryDate || new Date(r.expiryDate).getTime() > nowMs)
    );
    const pendingRow = sorted.find((r) => r.status === 'pending');
    const latest = activeApproved || pendingRow || sorted[0];
    const rechargeCount = sorted.filter((r) => r.status === 'approved').length;
    const totalPaidMinor = sorted
      .filter((r) => r.status === 'approved' && r.paymentStatus !== 'waived' && r.paymentStatus !== 'trial')
      .reduce((acc, r) => acc + Number(r.amountMinor || 0), 0);

    const expMs = latest.expiryDate ? new Date(latest.expiryDate).getTime() : null;
    const daysLeft = expMs !== null ? Math.ceil((expMs - nowMs) / 86400_000) : null;
    const isCurrentlyUnlocked = Boolean(c.effectiveFeatures?.[key]);
    const isExpired =
      !isCurrentlyUnlocked &&
      (latest.paymentStatus === 'expired' ||
        (latest.status === 'approved' && expMs !== null && expMs <= nowMs));
    const isExpiringSoon =
      isCurrentlyUnlocked && daysLeft !== null && daysLeft >= 0 && daysLeft <= 7;
    const isPending = latest.status === 'pending';

    out.push({
      featureKey: key,
      featureLabel: latest.featureLabel,
      latest,
      rechargeCount,
      totalPaidMinor,
      isCurrentlyUnlocked,
      daysLeft,
      isExpiringSoon,
      isExpired,
      isPending,
    });
  }
  return out.sort((a, b) => Number(b.isPending) - Number(a.isPending) || Number(b.isExpiringSoon) - Number(a.isExpiringSoon));
}

export const AddonManagementView: React.FC<AddonManagementViewProps> = ({ showToast }) => {
  const [loading, setLoading] = useState(true);
  const [customers, setCustomers] = useState<AdminCustomerSubscriptionRow[]>([]);
  const [defaultPrices, setDefaultPrices] = useState<Record<FeatureKey, number>>(DEFAULT_FEATURE_ADDON_PRICE_INR);
  const [search, setSearch] = useState('');
  const [filterMode, setFilterMode] = useState<FilterMode>('all');
  const [busyKey, setBusyKey] = useState<string | null>(null);

  // Unified Manage Add-on Modal State
  const [modalCustomer, setModalCustomer] = useState<AdminCustomerSubscriptionRow | null>(null);
  const [modalMode, setModalMode] = useState<ModalMode>('recharge');
  const [modalRequestId, setModalRequestId] = useState<string | undefined>(undefined);
  const [modalFeatureKey, setModalFeatureKey] = useState<FeatureKey>('photo_to_excel');
  const [modalCycle, setModalCycle] = useState<BillingCycle>('monthly');
  const [modalStart, setModalStart] = useState<string>('');
  const [modalExpiry, setModalExpiry] = useState<string>('');
  const [modalPayStatus, setModalPayStatus] = useState<'paid' | 'pending' | 'failed' | 'trial' | 'waived' | 'expired'>('paid');
  const [modalAmountInr, setModalAmountInr] = useState<string>('0');
  const [modalPaymentRef, setModalPaymentRef] = useState<string>('');
  const [modalNotes, setModalNotes] = useState<string>('');
  const [savingModal, setSavingModal] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetchAdminSubscriptions();
      setCustomers(res.subscriptions || []);
      if (res.defaultFeaturePrices) {
        setDefaultPrices(res.defaultFeaturePrices);
      }
    } catch (err: any) {
      showToast(err?.message || 'Failed to load add-on management data', 'error');
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const getPriceInr = (c: AdminCustomerSubscriptionRow, key: FeatureKey, cycle: BillingCycle) => {
    const monthly = Number(c.limitOverrides?.featurePrices?.[key] ?? defaultPrices[key] ?? DEFAULT_FEATURE_ADDON_PRICE_INR[key] ?? 0);
    return cycle === 'yearly' ? monthly * 10 : monthly;
  };

  const openManageAddonModal = (
    c: AdminCustomerSubscriptionRow,
    opts?: { featureKey?: FeatureKey; existing?: AddonFeatureRequest; mode?: ModalMode }
  ) => {
    const firstNonPlan =
      opts?.featureKey ||
      opts?.existing?.featureKey ||
      PLAN_FEATURES.find((f) => !c.planFeatures?.[f.key])?.key ||
      'photo_to_excel';
    const mode: ModalMode = opts?.mode || 'recharge';
    const cycle: BillingCycle = opts?.existing?.billingCycle || 'monthly';
    const nowIso = new Date().toISOString();
    const days = cycle === 'yearly' ? 365 : 30;
    const defaultExpIso = new Date(Date.now() + days * 86400_000).toISOString();

    setModalCustomer(c);
    setModalMode(mode);
    setModalRequestId(opts?.existing?.id);
    setModalFeatureKey(firstNonPlan);
    setModalCycle(cycle);
    setModalStart(toDateTimeLocalInput(opts?.existing?.startDate || nowIso));
    setModalExpiry(toDateTimeLocalInput(opts?.existing?.expiryDate || defaultExpIso));
    const rawPs = opts?.existing?.paymentStatus;
    const normalizedPs: 'paid' | 'pending' | 'failed' | 'trial' | 'waived' | 'expired' =
      rawPs === 'pending' || rawPs === 'failed' || rawPs === 'trial' || rawPs === 'waived' || rawPs === 'expired'
        ? rawPs
        : 'paid';
    setModalPayStatus(mode === 'trial' ? 'trial' : normalizedPs);
    const amtMinor =
      opts?.existing?.amountMinor ?? getPriceInr(c, firstNonPlan, cycle) * 100;
    setModalAmountInr(mode === 'trial' ? '0' : String(Math.round(amtMinor / 100)));
    setModalPaymentRef(opts?.existing?.paymentRef || '');
    setModalNotes(opts?.existing?.notes || '');
  };

  const handleCycleChangeInModal = (nextCycle: BillingCycle) => {
    setModalCycle(nextCycle);
    if (!modalCustomer) return;
    if (nextCycle !== 'custom') {
      const startMs = modalStart ? new Date(modalStart).getTime() : Date.now();
      const baseMs = Number.isNaN(startMs) ? Date.now() : startMs;
      const days = nextCycle === 'yearly' ? 365 : 30;
      setModalExpiry(toDateTimeLocalInput(new Date(baseMs + days * 86400_000).toISOString()));
      if (modalMode === 'recharge') {
        setModalAmountInr(String(getPriceInr(modalCustomer, modalFeatureKey, nextCycle)));
      }
    }
  };

  const handleQuickRecharge = async (
    c: AdminCustomerSubscriptionRow,
    summary: ClientAddonSummary,
    days: 30 | 365
  ) => {
    const k = `${c.tenantId}:${summary.featureKey}:${days}`;
    setBusyKey(k);
    try {
      const cycle: BillingCycle = days === 365 ? 'yearly' : 'monthly';
      const baseMs =
        summary.isCurrentlyUnlocked && summary.latest.expiryDate
          ? Math.max(Date.now(), new Date(summary.latest.expiryDate).getTime())
          : Date.now();
      const startIso = new Date().toISOString();
      const expIso = new Date(baseMs + days * 86400_000).toISOString();
      const priceInr = getPriceInr(c, summary.featureKey, cycle);
      const res = await rechargeAdminCustomerAddon(c.tenantId, {
        featureKey: summary.featureKey,
        billingCycle: cycle,
        startDate: startIso,
        expiryDate: expIso,
        paymentStatus: 'paid',
        amountMinor: priceInr * 100,
        notes: `Quick +${days === 365 ? '1 Yr (+365d)' : '1 Mo (+30d)'} recharge by Developer`,
      });
      setCustomers((prev) =>
        prev.map((row) => (row.tenantId === c.tenantId ? { ...row, ...res.subscription } : row))
      );
      showToast(`Extended ${summary.featureLabel} for ${c.tenantName} until ${fmtDate(expIso)}.`, 'success');
    } catch (err: any) {
      showToast(err?.message || 'Quick recharge failed', 'error');
    } finally {
      setBusyKey(null);
    }
  };

  const handleToggleAddonStatus = async (
    c: AdminCustomerSubscriptionRow,
    summary: ClientAddonSummary,
    enable: boolean
  ) => {
    const k = `${c.tenantId}:${summary.featureKey}:toggle`;
    setBusyKey(k);
    try {
      const nowIso = new Date().toISOString();
      const expIso = enable
        ? new Date(Date.now() + 30 * 86400_000).toISOString()
        : nowIso;
      const res = await rechargeAdminCustomerAddon(c.tenantId, {
        requestId: summary.latest.id,
        featureKey: summary.featureKey,
        billingCycle: summary.latest.billingCycle || 'monthly',
        startDate: enable ? nowIso : (summary.latest.startDate || nowIso),
        expiryDate: expIso,
        paymentStatus: enable ? 'paid' : 'expired',
        amountMinor: enable ? summary.latest.amountMinor : 0,
        notes: enable ? 'Enabled by Developer' : 'Disabled / Expired by Developer',
      });
      setCustomers((prev) =>
        prev.map((row) => (row.tenantId === c.tenantId ? { ...row, ...res.subscription } : row))
      );
      showToast(
        `${summary.featureLabel} ${enable ? 'enabled' : 'disabled'} for ${c.tenantName}.`,
        enable ? 'success' : 'info'
      );
    } catch (err: any) {
      showToast(err?.message || 'Failed to update add-on status', 'error');
    } finally {
      setBusyKey(null);
    }
  };

  const handleDecidePending = async (
    c: AdminCustomerSubscriptionRow,
    reqId: string,
    decision: 'approve' | 'reject'
  ) => {
    setBusyKey(reqId);
    try {
      const res = await decideAdminAddonRequest(c.tenantId, reqId, decision);
      if (res?.subscription) {
        setCustomers((prev) =>
          prev.map((row) => (row.tenantId === c.tenantId ? { ...row, ...res.subscription } : row))
        );
      }
      showToast(res?.message || `Request ${decision}d.`, 'success');
    } catch (err: any) {
      showToast(err?.message || 'Failed to process request', 'error');
    } finally {
      setBusyKey(null);
    }
  };

  const handleSaveModal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!modalCustomer) return;
    setSavingModal(true);
    try {
      const res = await rechargeAdminCustomerAddon(modalCustomer.tenantId, {
        requestId: modalRequestId,
        featureKey: modalFeatureKey,
        billingCycle: modalCycle,
        startDate: modalStart ? new Date(modalStart).toISOString() : undefined,
        expiryDate: modalExpiry ? new Date(modalExpiry).toISOString() : undefined,
        paymentStatus: modalPayStatus,
        amountMinor: Math.max(0, Math.round(Number(modalAmountInr || 0) * 100)),
        paymentRef: modalPaymentRef.trim() || undefined,
        notes: modalNotes.trim() || undefined,
      });
      setCustomers((prev) =>
        prev.map((row) => (row.tenantId === modalCustomer.tenantId ? { ...row, ...res.subscription } : row))
      );
      showToast(res.message || 'Add-on updated successfully.', 'success');
      setModalCustomer(null);
    } catch (err: any) {
      showToast(err?.message || 'Failed to save add-on', 'error');
    } finally {
      setSavingModal(false);
    }
  };

  const clientEntries = useMemo(() => {
    const q = search.trim().toLowerCase();
    return customers
      .map((c) => ({
        customer: c,
        addons: summarizeCustomerAddons(c),
      }))
      .filter(({ customer, addons }) => {
        if (q) {
          const hit =
            (customer.tenantName || '').toLowerCase().includes(q) ||
            (customer.customerName || '').toLowerCase().includes(q) ||
            (customer.customerEmail || '').toLowerCase().includes(q) ||
            (customer.phone || '').toLowerCase().includes(q);
          if (!hit) return false;
        }
        if (filterMode === 'expiring') return addons.some((a) => a.isExpiringSoon);
        if (filterMode === 'expired') return addons.some((a) => a.isExpired);
        if (filterMode === 'pending') return addons.some((a) => a.isPending);
        return true;
      });
  }, [customers, filterMode, search]);

  const willModalUnlock = useMemo(() => {
    if (modalPayStatus === 'expired' || modalPayStatus === 'failed' || modalPayStatus === 'pending') {
      return false;
    }
    if (!modalExpiry) return true;
    const expMs = new Date(modalExpiry).getTime();
    return !Number.isNaN(expMs) && expMs > Date.now();
  }, [modalExpiry, modalPayStatus]);

  return (
    <div className="pac-root">
      <div className="pac-hero">
        <div>
          <h2 className="pac-hero-title">
            <Layers size={21} />
            <span>Add-on Management</span>
          </h2>
          <p className="pac-hero-sub">
            Manage per-client module add-on recharges, expiry dates, AutoPay mandates, and custom validity overrides.
          </p>
        </div>
        <button
          type="button"
          className="pac-btn-outline"
          onClick={loadData}
          disabled={loading}
          style={{ background: '#ffffff' }}
        >
          <RefreshCw size={15} />
          <span>{loading ? 'Refreshing...' : 'Refresh'}</span>
        </button>
      </div>

      {/* Search & Status Filters */}
      <div
        className="pac-card"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '0.75rem',
          flexWrap: 'wrap',
        }}
      >
        <div className="pac-search-wrap" style={{ flex: '1 1 260px', maxWidth: '420px' }}>
          <Search size={15} className="pac-search-icon" />
          <input
            type="text"
            className="pac-search-input"
            placeholder="Search by shop name, owner, email, or phone..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
          {(
            [
              { id: 'all', label: 'All Clients' },
              { id: 'expiring', label: 'Expiring ≤ 7d' },
              { id: 'expired', label: 'Expired' },
              { id: 'pending', label: 'Pending' },
            ] as const
          ).map((f) => (
            <button
              key={f.id}
              type="button"
              onClick={() => setFilterMode(f.id)}
              style={{
                padding: '0.42rem 0.85rem',
                borderRadius: '999px',
                border: filterMode === f.id ? '1.5px solid #3b1e36' : '1px solid #cbd5e1',
                background: filterMode === f.id ? '#3b1e36' : '#ffffff',
                color: filterMode === f.id ? '#ffffff' : '#334155',
                fontSize: '0.78rem',
                fontWeight: 700,
                cursor: 'pointer',
              }}
            >
              {f.label}
            </button>
          ))}
        </div>
      </div>

      {/* Segregated Client Add-on Cards */}
      {loading && customers.length === 0 ? (
        <div className="pac-card" style={{ padding: '2rem', textAlign: 'center', color: '#64748b' }}>
          Loading client add-on records...
        </div>
      ) : clientEntries.length === 0 ? (
        <div className="pac-card" style={{ padding: '2rem', textAlign: 'center', color: '#64748b' }}>
          No clients match the current search or filter.
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.9rem' }}>
          {clientEntries.map(({ customer, addons }) => (
            <div key={customer.tenantId} className="pac-card" style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem', borderBottom: '1px solid #f1f5f9', paddingBottom: '0.6rem' }}>
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                    <span style={{ fontWeight: 800, fontSize: '0.98rem', color: '#0f172a' }}>
                      {customer.tenantName || customer.tenantId}
                    </span>
                    <span style={{ fontSize: '0.7rem', fontWeight: 700, padding: '2px 8px', borderRadius: '999px', background: '#ede9fe', color: '#5b21b6' }}>
                      {customer.planName}
                    </span>
                  </div>
                  <div style={{ fontSize: '0.75rem', color: '#64748b', marginTop: '2px' }}>
                    {customer.customerName || 'Owner'} • {customer.customerEmail || customer.phone || '—'}
                  </div>
                </div>

                <button
                  type="button"
                  className="pac-btn-plum"
                  onClick={() => openManageAddonModal(customer, { mode: 'recharge' })}
                  style={{ padding: '0.45rem 0.85rem', fontSize: '0.78rem' }}
                >
                  <Plus size={14} />
                  <span>Grant / Recharge Add-on</span>
                </button>
              </div>

              {addons.length === 0 ? (
                <div style={{ fontSize: '0.8rem', color: '#94a3b8', padding: '0.35rem 0' }}>
                  No add-on purchases or requests for this client yet.
                </div>
              ) : (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(310px, 1fr))', gap: '0.7rem' }}>
                  {addons.map((a) => {
                    const statusBadge = a.isPending
                      ? { bg: '#fef3c7', color: '#b45309', text: 'Pending Approval' }
                      : a.isExpired
                      ? { bg: '#fee2e2', color: '#b91c1c', text: 'Expired' }
                      : a.isCurrentlyUnlocked
                      ? {
                          bg: a.isExpiringSoon ? '#fef3c7' : '#dcfce7',
                          color: a.isExpiringSoon ? '#b45309' : '#15803d',
                          text:
                            a.daysLeft !== null
                              ? `${a.daysLeft}d left`
                              : 'Active',
                        }
                      : { bg: '#f1f5f9', color: '#475569', text: a.latest.status };

                    return (
                      <div
                        key={a.featureKey}
                        style={{
                          border: `1.5px solid ${a.isPending || a.isExpiringSoon ? '#fcd34d' : a.isExpired ? '#fecaca' : '#e2e8f0'}`,
                          background: a.isPending ? '#fffbeb' : '#ffffff',
                          borderRadius: '12px',
                          padding: '0.8rem 0.9rem',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: '0.55rem',
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '0.5rem' }}>
                          <div>
                            <div style={{ fontWeight: 800, fontSize: '0.86rem', color: '#0f172a' }}>
                              {a.featureLabel}
                            </div>
                            <div style={{ fontSize: '0.73rem', color: '#64748b', marginTop: '2px' }}>
                              {fmtDate(a.latest.startDate || a.latest.requestedAt)} → {fmtDate(a.latest.expiryDate)}
                            </div>
                          </div>
                          <span
                            style={{
                              fontSize: '0.68rem',
                              fontWeight: 800,
                              padding: '2px 8px',
                              borderRadius: '999px',
                              background: statusBadge.bg,
                              color: statusBadge.color,
                              flexShrink: 0,
                            }}
                          >
                            {statusBadge.text}
                          </span>
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap', fontSize: '0.72rem', color: '#475569' }}>
                          <span>Recharges: <strong>{a.rechargeCount}</strong></span>
                          <span>•</span>
                          <span>Total Paid: <strong>{fmtINR(a.totalPaidMinor)}</strong></span>
                        </div>

                        <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap', marginTop: '0.15rem' }}>
                          {a.isPending ? (
                            <>
                              <button
                                type="button"
                                disabled={busyKey === a.latest.id}
                                onClick={() => handleDecidePending(customer, a.latest.id, 'approve')}
                                style={{
                                  padding: '0.32rem 0.65rem',
                                  borderRadius: '7px',
                                  border: 'none',
                                  background: '#059669',
                                  color: '#ffffff',
                                  fontSize: '0.72rem',
                                  fontWeight: 700,
                                  cursor: 'pointer',
                                }}
                              >
                                <Check size={12} style={{ verticalAlign: 'middle', marginRight: '3px' }} />
                                Approve
                              </button>
                              <button
                                type="button"
                                disabled={busyKey === a.latest.id}
                                onClick={() => handleDecidePending(customer, a.latest.id, 'reject')}
                                style={{
                                  padding: '0.32rem 0.65rem',
                                  borderRadius: '7px',
                                  border: '1px solid #fecaca',
                                  background: '#fef2f2',
                                  color: '#dc2626',
                                  fontSize: '0.72rem',
                                  fontWeight: 700,
                                  cursor: 'pointer',
                                }}
                              >
                                <XCircle size={12} style={{ verticalAlign: 'middle', marginRight: '3px' }} />
                                Reject
                              </button>
                            </>
                          ) : (
                            <>
                              <button
                                type="button"
                                disabled={busyKey === `${customer.tenantId}:${a.featureKey}:30`}
                                onClick={() => handleQuickRecharge(customer, a, 30)}
                                style={{
                                  padding: '0.3rem 0.58rem',
                                  borderRadius: '7px',
                                  border: '1px solid #cbd5e1',
                                  background: '#f8fafc',
                                  color: '#0f172a',
                                  fontSize: '0.71rem',
                                  fontWeight: 700,
                                  cursor: 'pointer',
                                }}
                              >
                                +1 Mo (+30d)
                              </button>
                              <button
                                type="button"
                                disabled={busyKey === `${customer.tenantId}:${a.featureKey}:365`}
                                onClick={() => handleQuickRecharge(customer, a, 365)}
                                style={{
                                  padding: '0.3rem 0.58rem',
                                  borderRadius: '7px',
                                  border: '1px solid #cbd5e1',
                                  background: '#f8fafc',
                                  color: '#0f172a',
                                  fontSize: '0.71rem',
                                  fontWeight: 700,
                                  cursor: 'pointer',
                                }}
                              >
                                +1 Yr (+365d)
                              </button>
                              <button
                                type="button"
                                disabled={busyKey === `${customer.tenantId}:${a.featureKey}:toggle`}
                                onClick={() => handleToggleAddonStatus(customer, a, !a.isCurrentlyUnlocked)}
                                style={{
                                  padding: '0.3rem 0.58rem',
                                  borderRadius: '7px',
                                  border: `1px solid ${a.isCurrentlyUnlocked ? '#fecaca' : '#bbf7d0'}`,
                                  background: a.isCurrentlyUnlocked ? '#fef2f2' : '#f0fdf4',
                                  color: a.isCurrentlyUnlocked ? '#b91c1c' : '#15803d',
                                  fontSize: '0.71rem',
                                  fontWeight: 700,
                                  cursor: 'pointer',
                                }}
                              >
                                {a.isCurrentlyUnlocked ? 'Disable' : 'Enable'}
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            onClick={() =>
                              openManageAddonModal(customer, {
                                featureKey: a.featureKey,
                                existing: a.latest,
                                mode: 'recharge',
                              })
                            }
                            style={{
                              marginLeft: 'auto',
                              padding: '0.3rem 0.68rem',
                              borderRadius: '7px',
                              border: '1px solid #d8cbd8',
                              background: '#faf8fa',
                              color: '#3b1e36',
                              fontSize: '0.71rem',
                              fontWeight: 700,
                              cursor: 'pointer',
                            }}
                          >
                            <Sliders size={11} style={{ verticalAlign: 'middle', marginRight: '3px' }} />
                            Manage
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Unified Manage Add-on Modal */}
      {modalCustomer && (
        <div
          role="dialog"
          aria-modal="true"
          onClick={() => !savingModal && setModalCustomer(null)}
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 1200,
            background: 'rgba(15, 23, 42, 0.52)',
            backdropFilter: 'blur(3px)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '1rem',
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              width: '100%',
              maxWidth: '540px',
              background: '#ffffff',
              borderRadius: '16px',
              border: '1px solid #e2e8f0',
              boxShadow: '0 22px 50px rgba(15, 23, 42, 0.25)',
              overflow: 'hidden',
            }}
          >
            <div
              style={{
                background: 'linear-gradient(135deg, #3b1e36 0%, #52294b 100%)',
                color: '#ffffff',
                padding: '1rem 1.25rem',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
              }}
            >
              <div>
                <h3 style={{ margin: 0, fontSize: '1rem', fontWeight: 800 }}>
                  Manage Add-on · {modalCustomer.tenantName || modalCustomer.tenantId}
                </h3>
                <div style={{ fontSize: '0.74rem', color: 'rgba(255,255,255,0.8)' }}>
                  Configure billing duration, dates, payment status &amp; module access
                </div>
              </div>
              <button
                type="button"
                onClick={() => !savingModal && setModalCustomer(null)}
                style={{
                  background: 'rgba(255,255,255,0.14)',
                  border: 'none',
                  borderRadius: '8px',
                  width: '30px',
                  height: '30px',
                  color: '#ffffff',
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <X size={16} />
              </button>
            </div>

            <form onSubmit={handleSaveModal} style={{ padding: '1.15rem 1.25rem', display: 'flex', flexDirection: 'column', gap: '0.85rem', maxHeight: '80vh', overflowY: 'auto' }}>
              {/* Mode Tabs */}
              <div style={{ display: 'flex', gap: '0.4rem', background: '#f1f5f9', padding: '4px', borderRadius: '10px' }}>
                {(
                  [
                    { id: 'recharge', label: 'Paid Recharge & Activation' },
                    { id: 'trial', label: 'Trial Add-on' },
                    { id: 'status', label: 'Payment / Expiry Status' },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => {
                      setModalMode(tab.id);
                      if (tab.id === 'trial') {
                        setModalPayStatus('trial');
                        setModalAmountInr('0');
                      } else if (tab.id === 'recharge') {
                        setModalPayStatus('paid');
                        setModalAmountInr(String(getPriceInr(modalCustomer, modalFeatureKey, modalCycle)));
                      }
                    }}
                    style={{
                      flex: 1,
                      padding: '0.45rem 0.5rem',
                      borderRadius: '8px',
                      border: 'none',
                      background: modalMode === tab.id ? '#ffffff' : 'transparent',
                      color: modalMode === tab.id ? '#3b1e36' : '#64748b',
                      fontWeight: 700,
                      fontSize: '0.74rem',
                      cursor: 'pointer',
                      boxShadow: modalMode === tab.id ? '0 1px 3px rgba(0,0,0,0.08)' : 'none',
                    }}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
                <div>
                  <label className="form-label" style={{ fontSize: '0.76rem' }}>Add-on Feature</label>
                  <select
                    className="form-input"
                    value={modalFeatureKey}
                    onChange={(e) => {
                      const nextKey = e.target.value as FeatureKey;
                      setModalFeatureKey(nextKey);
                      if (modalMode === 'recharge') {
                        setModalAmountInr(String(getPriceInr(modalCustomer, nextKey, modalCycle)));
                      }
                    }}
                  >
                    {PLAN_FEATURES.map((f) => (
                      <option key={f.key} value={f.key}>
                        {f.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="form-label" style={{ fontSize: '0.76rem' }}>Billing Duration</label>
                  <select
                    className="form-input"
                    value={modalCycle}
                    onChange={(e) => handleCycleChangeInModal(e.target.value as BillingCycle)}
                  >
                    <option value="monthly">Monthly (+30 days)</option>
                    <option value="yearly">Yearly (+365 days)</option>
                    <option value="custom">Custom Dates</option>
                  </select>
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
                <div>
                  <label className="form-label" style={{ fontSize: '0.76rem' }}>Start Date &amp; Time</label>
                  <input
                    type="datetime-local"
                    className="form-input"
                    value={modalStart}
                    onChange={(e) => setModalStart(e.target.value)}
                  />
                </div>
                <div>
                  <label className="form-label" style={{ fontSize: '0.76rem' }}>Expiry Date &amp; Time</label>
                  <input
                    type="datetime-local"
                    className="form-input"
                    value={modalExpiry}
                    onChange={(e) => {
                      setModalExpiry(e.target.value);
                      setModalCycle('custom');
                    }}
                  />
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
                <div>
                  <label className="form-label" style={{ fontSize: '0.76rem' }}>Payment Status</label>
                  <select
                    className="form-input"
                    value={modalPayStatus}
                    onChange={(e) => setModalPayStatus(e.target.value as any)}
                  >
                    <option value="paid">Paid</option>
                    <option value="pending">Pending</option>
                    <option value="trial">Trial</option>
                    <option value="waived">Waived (Free)</option>
                    <option value="expired">Expired</option>
                    <option value="failed">Failed</option>
                  </select>
                </div>
                <div>
                  <label className="form-label" style={{ fontSize: '0.76rem' }}>Payment Amount (₹)</label>
                  <input
                    type="number"
                    min={0}
                    className="form-input"
                    value={modalAmountInr}
                    onChange={(e) => setModalAmountInr(e.target.value)}
                  />
                </div>
              </div>

              <div>
                <label className="form-label" style={{ fontSize: '0.76rem' }}>Payment Ref / TXN ID</label>
                <input
                  type="text"
                  className="form-input"
                  placeholder="Optional Razorpay / UPI / Bank reference"
                  value={modalPaymentRef}
                  onChange={(e) => setModalPaymentRef(e.target.value)}
                />
              </div>

              <div>
                <label className="form-label" style={{ fontSize: '0.76rem' }}>Notes</label>
                <textarea
                  rows={2}
                  className="form-input"
                  placeholder="Internal developer note..."
                  value={modalNotes}
                  onChange={(e) => setModalNotes(e.target.value)}
                />
              </div>

              {/* Live Impact Banner */}
              <div
                style={{
                  padding: '0.7rem 0.9rem',
                  borderRadius: '10px',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '0.55rem',
                  fontSize: '0.8rem',
                  fontWeight: 700,
                  background: willModalUnlock ? '#ecfdf5' : '#fef2f2',
                  border: `1px solid ${willModalUnlock ? '#a7f3d0' : '#fecaca'}`,
                  color: willModalUnlock ? '#065f46' : '#991b1b',
                }}
              >
                {willModalUnlock ? <CheckCircle2 size={16} /> : <AlertTriangle size={16} />}
                <span>
                  {willModalUnlock
                    ? `Impact: Module will UNLOCK immediately until ${fmtDate(modalExpiry)}.`
                    : 'Impact: Module will LOCK / stay disabled for this client.'}
                </span>
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.6rem', paddingTop: '0.25rem' }}>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setModalCustomer(null)}
                  disabled={savingModal}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="pac-btn-plum"
                  disabled={savingModal}
                >
                  <ShieldCheck size={15} />
                  <span>{savingModal ? 'Saving...' : 'Save Add-on Changes'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
