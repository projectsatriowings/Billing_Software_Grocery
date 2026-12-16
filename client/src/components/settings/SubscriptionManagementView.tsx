// client/src/components/settings/SubscriptionManagementView.tsx
import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import {
  Crown,
  RefreshCw,
  Clock,
  History,
  CheckCircle2,
  Lock,
  AlertTriangle,
  Layers,
  ShieldCheck,
  ArrowUpRight,
  X,
  CreditCard,
} from 'lucide-react';
import {
  DEFAULT_FEATURE_ADDON_PRICE_INR,
  fetchMySubscription,
  fetchActivePlans,
  getPlanLimits,
  getSubscriptionLimits,
  renewMySubscription,
  requestAddonFeature,
  retryTenantProvisioning,
  type FeatureKey,
  type PlanFeatureMeta,
  type SubscriptionPlan,
  type SubscriptionUsage,
  type TenantSubscriptionInfo,
} from '../../api';
import { PLAN_FEATURES } from '../../../../shared/plans.ts';
import { RazorpayCheckout } from '../payment/RazorpayCheckout.tsx';
import { DeveloperSubscriptionPortal } from './DeveloperSubscriptionPortal.tsx';
import './SubscriptionManagementView.css';

interface SubscriptionManagementViewProps {
  currentTenantId?: string;
  isSuperAdmin: boolean;
  isDeveloper?: boolean;
  onSubscriptionChanged?: (sub: TenantSubscriptionInfo) => void;
  showToast: (msg: string, type?: 'success' | 'error' | 'warning' | 'info') => void;
}

const fmtINR = (minor: number = 0) =>
  '₹' + (Number(minor || 0) / 100).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 });

const fmtDate = (iso?: string | null) => {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
};

function statusBadgeStyle(status: string): React.CSSProperties {
  const s = String(status || '').toLowerCase();
  if (s === 'active') return { background: '#dcfce7', color: '#15803d', border: '1px solid #bbf7d0' };
  if (s === 'trial') return { background: '#dbeafe', color: '#1d4ed8', border: '1px solid #bfdbfe' };
  if (s === 'payment_verified' || s === 'provisioning') return { background: '#e0e7ff', color: '#3730a3', border: '1px solid #c7d2fe' };
  if (s === 'expired' || s === 'provisioning_failed') return { background: '#fee2e2', color: '#b91c1c', border: '1px solid #fecaca' };
  if (s === 'suspended' || s === 'cancelled' || s === 'pending_payment') return { background: '#fef3c7', color: '#92400e', border: '1px solid #fde68a' };
  return { background: '#f1f5f9', color: '#475569', border: '1px solid #e2e8f0' };
}

const PLAN_RANK: Record<string, number> = {
  STANDARD: 1,
  PRO: 2,
  PREMIUM: 3,
};

export const SubscriptionManagementView: React.FC<SubscriptionManagementViewProps> = ({
  isSuperAdmin,
  isDeveloper = false,
  onSubscriptionChanged,
  showToast,
}) => {
  const [loading, setLoading] = useState(true);

  const [mySub, setMySub] = useState<TenantSubscriptionInfo | null>(null);
  const [scheduledPlan, setScheduledPlan] = useState<any>(null);
  const [usage, setUsage] = useState<SubscriptionUsage>({
    productsCount: 0,
    branchesCount: 1,
    managersCount: 0,
    countersCount: 0,
    cashiersCount: 0,
    usersCount: 0,
  });
  const [activePlans, setActivePlans] = useState<SubscriptionPlan[]>([]);
  const [plansLoadError, setPlansLoadError] = useState<string | null>(null);
  const [featureCatalog, setFeatureCatalog] = useState<PlanFeatureMeta[]>(PLAN_FEATURES);
  const [defaultPrices, setDefaultPrices] = useState<Record<FeatureKey, number>>(DEFAULT_FEATURE_ADDON_PRICE_INR);
  const [myBillingCycle, setMyBillingCycle] = useState<'monthly' | 'yearly'>('monthly');
  const [myProStoreOption, setMyProStoreOption] = useState<3 | 5>(3);
  const [selectedCheckoutPlanCode, setSelectedCheckoutPlanCode] = useState<string>('');
  const [retryingProvisioning, setRetryingProvisioning] = useState(false);
  const [showManualFallback, setShowManualFallback] = useState(false);
  const [manualPaymentRef, setManualPaymentRef] = useState('');
  const [myRenewBusy, setMyRenewBusy] = useState(false);

  // Unlock Add-on Feature modal state
  const [addonModalFeature, setAddonModalFeature] = useState<PlanFeatureMeta | null>(null);
  const [addonCycle, setAddonCycle] = useState<'monthly' | 'yearly'>('monthly');
  const [addonPaymentRef, setAddonPaymentRef] = useState('');
  const [addonNotes, setAddonNotes] = useState('');
  const [addonSubmitting, setAddonSubmitting] = useState(false);

  // Request Plan Renewal / Upgrade modal state
  const [planModalOpen, setPlanModalOpen] = useState(false);
  const [modalPlanCode, setModalPlanCode] = useState<string>('STANDARD');
  const [modalCycle, setModalCycle] = useState<'monthly' | 'yearly'>('monthly');
  const [modalProStores, setModalProStores] = useState<3 | 5>(3);
  const [modalPaymentRef, setModalPaymentRef] = useState('');
  const [modalNotes, setModalNotes] = useState('');

  const onSubscriptionChangedRef = useRef(onSubscriptionChanged);
  onSubscriptionChangedRef.current = onSubscriptionChanged;
  const showToastRef = useRef(showToast);
  showToastRef.current = showToast;

  const loadAllData = useCallback(async () => {
    if (isDeveloper) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setPlansLoadError(null);
    try {
      const [myRes, plansRes, schedRes] = await Promise.all([
        fetchMySubscription(),
        fetchActivePlans().catch((err: any) => {
          setPlansLoadError(err?.message || 'Unable to load subscription plan pricing.');
          return null;
        }),
        fetch('/api/tenant-billing/scheduled', {
          headers: {
            Authorization: `Bearer ${localStorage.getItem('billing_token') || localStorage.getItem('token') || ''}`,
          },
        }).then((r) => (r.ok ? r.json() : { scheduled: null })).catch(() => ({ scheduled: null })),
      ]);
      setScheduledPlan(schedRes?.scheduled || null);
      if (myRes?.subscription) {
        setMySub(myRes.subscription);
        if (myRes.subscription.billingCycle === 'yearly') {
          setMyBillingCycle('yearly');
        }
        if (myRes.subscription.requestedProStoreOption === 5 || myRes.subscription.proStoreOption === 5) {
          setMyProStoreOption(5);
        } else {
          setMyProStoreOption(3);
        }
        setSelectedCheckoutPlanCode((prev) => prev || String(myRes.subscription.planCode || 'STANDARD').toUpperCase());
        onSubscriptionChangedRef.current?.(myRes.subscription);
      }
      if (myRes?.usage) {
        setUsage(myRes.usage);
      }
      if (myRes?.defaultFeaturePrices) {
        setDefaultPrices(myRes.defaultFeaturePrices);
      }
      if (plansRes?.plans && plansRes.plans.length > 0) {
        setActivePlans(plansRes.plans);
      } else {
        setActivePlans([]);
        setPlansLoadError((prev) => prev || 'No active subscription plans could be loaded from the server.');
      }
      if (myRes?.featureCatalog || plansRes?.featureCatalog) {
        setFeatureCatalog(myRes.featureCatalog || plansRes?.featureCatalog || PLAN_FEATURES);
      }
    } catch (err: any) {
      showToastRef.current(err?.message || 'Failed to load subscription details', 'error');
    } finally {
      setLoading(false);
    }
  }, [isDeveloper]);

  useEffect(() => {
    loadAllData();
  }, [loadAllData]);

  const openPlanRequestModal = (preferredPlanCode?: string) => {
    const fallbackCode = mySub?.planCode || activePlans[0]?.code || 'STANDARD';
    const nextCode = (preferredPlanCode || fallbackCode).toUpperCase();
    setModalPlanCode(nextCode);
    setSelectedCheckoutPlanCode(nextCode);
    setModalCycle(myBillingCycle);
    setModalProStores(myProStoreOption);
    setModalPaymentRef('');
    setModalNotes('');
    setPlanModalOpen(true);
  };

  const handleSubmitPlanRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    setMyRenewBusy(true);
    try {
      const res = await renewMySubscription({
        planCode: modalPlanCode,
        proStoreOption: modalPlanCode === 'PRO' ? modalProStores : undefined,
        billingCycle: modalCycle,
        paymentRef: modalPaymentRef.trim() || undefined,
        notes: modalNotes.trim() || undefined,
      });
      setMySub(res.subscription);
      onSubscriptionChangedRef.current?.(res.subscription);
      setPlanModalOpen(false);
      showToastRef.current(res.message || 'Subscription request submitted successfully!', 'success');
      await loadAllData();
    } catch (err: any) {
      showToastRef.current(err?.message || 'Failed to submit subscription request', 'error');
    } finally {
      setMyRenewBusy(false);
    }
  };

  const handleRetryProvisioning = async () => {
    if (retryingProvisioning) return;
    setRetryingProvisioning(true);
    try {
      const res = await retryTenantProvisioning();
      if (res.subscription) {
        setMySub(res.subscription);
        onSubscriptionChangedRef.current?.(res.subscription);
      }
      if (res.success && res.subscription?.isActive) {
        showToastRef.current('Workspace setup completed and subscription activated!', 'success');
      } else {
        showToastRef.current(
          res.provisioning?.error || 'Workspace setup is still pending. Your payment is safe—please try again.',
          'warning'
        );
      }
      await loadAllData();
    } catch (err: any) {
      showToastRef.current(err?.message || 'Failed to retry workspace setup', 'error');
    } finally {
      setRetryingProvisioning(false);
    }
  };

  const handleManualReferenceSubmit = async (e: React.FormEvent, planCode: string) => {
    e.preventDefault();
    const ref = manualPaymentRef.trim();
    if (!ref) {
      showToastRef.current('Please enter a valid UPI / Bank Transfer Reference ID.', 'warning');
      return;
    }
    setMyRenewBusy(true);
    try {
      const res = await renewMySubscription({
        planCode,
        proStoreOption: planCode === 'PRO' ? myProStoreOption : undefined,
        billingCycle: myBillingCycle,
        paymentRef: ref,
      });
      setMySub(res.subscription);
      setManualPaymentRef('');
      setShowManualFallback(false);
      onSubscriptionChangedRef.current?.(res.subscription);
      showToastRef.current(res.message || 'Manual payment reference submitted for Developer review.', 'info');
      await loadAllData();
    } catch (err: any) {
      showToastRef.current(err?.message || 'Failed to submit manual payment reference', 'error');
    } finally {
      setMyRenewBusy(false);
    }
  };

  const openAddonModal = (feature: PlanFeatureMeta) => {
    if (!isSuperAdmin) return;
    setAddonModalFeature(feature);
    setAddonCycle('monthly');
    setAddonPaymentRef('');
    setAddonNotes('');
  };

  const getFeatureAddonPriceInr = (key: FeatureKey): number => {
    const custom =
      mySub?.featurePriceOverrides?.[key] ??
      mySub?.limitOverrides?.featurePrices?.[key];
    if (typeof custom === 'number' && Number.isFinite(custom) && custom >= 0) {
      return Math.floor(custom);
    }
    return defaultPrices[key] ?? DEFAULT_FEATURE_ADDON_PRICE_INR[key] ?? 199;
  };

  const handleSubmitAddonRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!addonModalFeature) return;
    const monthlyInr = getFeatureAddonPriceInr(addonModalFeature.key);
    const amountMinor = (addonCycle === 'yearly' ? monthlyInr * 10 : monthlyInr) * 100;
    setAddonSubmitting(true);
    try {
      const res = await requestAddonFeature({
        featureKey: addonModalFeature.key,
        billingCycle: addonCycle,
        amountMinor,
        paymentRef: addonPaymentRef.trim() || undefined,
        notes: addonNotes.trim() || undefined,
      });
      setMySub(res.subscription);
      onSubscriptionChanged?.(res.subscription);
      setAddonModalFeature(null);
      showToast(res.message || 'Add-on unlock request submitted!', 'success');
      await loadAllData();
    } catch (err: any) {
      showToast(err?.message || 'Failed to submit add-on request', 'error');
    } finally {
      setAddonSubmitting(false);
    }
  };

  const orderedPlans = useMemo(() => {
    const order = ['STANDARD', 'PRO', 'PREMIUM'];
    return [...activePlans].sort((a, b) => {
      const ia = order.indexOf(a.code.toUpperCase());
      const ib = order.indexOf(b.code.toUpperCase());
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return a.sortOrder - b.sortOrder;
    });
  }, [activePlans]);

  if (isDeveloper) {
    return <DeveloperSubscriptionPortal showToast={showToast} />;
  }

  const lim = mySub ? getSubscriptionLimits(mySub) : null;
  const enabledCount = mySub
    ? featureCatalog.filter((f) => Boolean(mySub.effectiveFeatures?.[f.key])).length
    : 0;

  const latestPaidHistory = (mySub?.history || []).find((h) => Number(h.amountMinor) > 0);
  const latestRefHistory = (mySub?.history || []).find((h) => Boolean(h.paymentRef));
  const displayedPaidMinor = mySub
    ? latestPaidHistory?.amountMinor ||
      (mySub.billingCycle === 'yearly' ? mySub.yearlyPriceMinor : mySub.monthlyPriceMinor)
    : 0;
  const displayedPaymentRef =
    latestRefHistory?.paymentRef || mySub?.requestedPaymentRef || '—';

  return (
    <div className="sub-page">
      {mySub && lim && (
        <>
          {/* Status / Pending Alerts */}
          {['new', 'pending_payment', 'payment_verified', 'provisioning', 'provisioning_failed'].includes(mySub.effectiveStatus) && (
            <div
              style={{
                padding: '1rem 1.25rem',
                borderRadius: '14px',
                background: mySub.effectiveStatus === 'provisioning_failed' ? '#fef2f2' : '#fffbeb',
                border: mySub.effectiveStatus === 'provisioning_failed' ? '1.5px solid #fecaca' : '1.5px solid #fde68a',
                color: mySub.effectiveStatus === 'provisioning_failed' ? '#991b1b' : '#92400e',
                display: 'flex',
                alignItems: 'center',
                gap: '0.75rem',
              }}
            >
              <Clock size={22} />
              <div>
                <div style={{ fontWeight: 800, fontSize: '0.95rem' }}>
                  {mySub.effectiveStatus === 'provisioning'
                    ? 'Payment Verified — Provisioning Your Dedicated Database Workspace...'
                    : mySub.effectiveStatus === 'provisioning_failed'
                    ? 'Payment Verified — Workspace Database Provisioning Needs Attention'
                    : `Account Registered — Plan Activation Pending Payment (${mySub.paymentStatus})`}
                </div>
                <div style={{ fontSize: '0.83rem', marginTop: '2px' }}>
                  Selected Plan: <strong>{mySub.planName}</strong>. Paid modules unlock automatically once your payment is verified and your workspace is ready.
                </div>
                {mySub.paymentStatus === 'paid' &&
                  ['payment_verified', 'provisioning', 'provisioning_failed'].includes(mySub.effectiveStatus) &&
                  isSuperAdmin && (
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={handleRetryProvisioning}
                      disabled={retryingProvisioning}
                      style={{ marginTop: '0.6rem', padding: '0.45rem 0.9rem', fontSize: '0.8rem', fontWeight: 700 }}
                    >
                      {retryingProvisioning ? 'Retrying Workspace Setup...' : 'Retry Workspace Setup (No Extra Charge)'}
                    </button>
                  )}
              </div>
            </div>
          )}

          {mySub.hasPendingUpgrade && mySub.requestedPlanName && (
            <div
              style={{
                padding: '0.95rem 1.25rem',
                borderRadius: '14px',
                background: '#fffbeb',
                border: '1.5px solid #fde68a',
                color: '#92400e',
                display: 'flex',
                alignItems: 'center',
                gap: '0.75rem',
              }}
            >
              <Clock size={20} />
              <div>
                <div style={{ fontWeight: 800, fontSize: '0.92rem' }}>
                  Pending Plan Upgrade Request: {mySub.requestedPlanName}
                  {mySub.requestedPlanCode === 'PRO' && mySub.requestedProStoreOption ? ` (${mySub.requestedProStoreOption} Stores)` : ''}
                  {mySub.requestedBillingCycle ? ` (${mySub.requestedBillingCycle})` : ''}
                </div>
                <div style={{ fontSize: '0.82rem', marginTop: '2px' }}>
                  Awaiting Developer payment verification. Your current <strong>{mySub.planName}</strong> subscription remains active without interruption.
                </div>
              </div>
            </div>
          )}

          {(mySub.isExpired || mySub.isSuspended) && (
            <div
              style={{
                padding: '1rem 1.25rem',
                borderRadius: '14px',
                background: '#fef2f2',
                border: '1.5px solid #fecaca',
                color: '#991b1b',
                display: 'flex',
                alignItems: 'center',
                gap: '0.75rem',
              }}
            >
              <AlertTriangle size={22} />
              <div>
                <div style={{ fontWeight: 800, fontSize: '0.95rem' }}>
                  {mySub.isExpired ? 'Your Subscription Has Expired' : `Your Subscription Is ${mySub.effectiveStatus}`}
                </div>
                <div style={{ fontSize: '0.83rem', marginTop: '2px' }}>
                  Paid modules are restricted until renewal. All your products, invoices, customers, and history are safely preserved.
                </div>
              </div>
            </div>
          )}

          {/* 1. MY SUBSCRIPTION SUMMARY CARD */}
          <section className="sub-card">
            <div className="sub-card-header">
              <div>
                <div className="sub-title-row">
                  <Crown size={20} color="#3b1e36" />
                  <h2 className="sub-title-text">My Subscription</h2>
                  <span className="sub-status-pill" style={statusBadgeStyle(mySub.effectiveStatus)}>
                    {mySub.planCode} • {mySub.effectiveStatus.toUpperCase()}
                  </span>
                </div>
                <p className="sub-subtitle">
                  {mySub.planName}
                  {mySub.planCode === 'PRO' && mySub.proStoreOption ? ` (${mySub.proStoreOption} Stores)` : ''}
                  {' — '}
                  {String(mySub.billingCycle || 'monthly').toUpperCase()} billing cycle
                </p>
              </div>

              <div className="sub-header-actions">
                <button
                  type="button"
                  className="sub-btn-refresh"
                  onClick={loadAllData}
                  disabled={loading}
                >
                  <RefreshCw size={14} className={loading ? 'spin' : ''} />
                  <span>Refresh</span>
                </button>
                {isSuperAdmin && (
                  <button
                    type="button"
                    className="sub-btn-plum"
                    onClick={() => openPlanRequestModal()}
                  >
                    <ArrowUpRight size={15} />
                    <span>Renew / Upgrade Plan</span>
                  </button>
                )}
              </div>
            </div>

            <div className="sub-six-grid">
              <div className="sub-metric-box">
                <span className="sub-metric-label">Start Date</span>
                <span className="sub-metric-value">{fmtDate(mySub.startDate)}</span>
              </div>
              <div className="sub-metric-box">
                <span className="sub-metric-label">Expiry Date</span>
                <span className="sub-metric-value" style={{ color: mySub.isExpired ? '#dc2626' : '#0f172a' }}>
                  {fmtDate(mySub.expiryDate)}
                </span>
              </div>
              <div className="sub-metric-box">
                <span className="sub-metric-label">Remaining Time</span>
                <span
                  className="sub-metric-value"
                  style={{ color: mySub.isExpired || mySub.daysRemaining <= 5 ? '#b91c1c' : '#059669' }}
                >
                  {mySub.isExpired ? 'Expired' : `${mySub.daysRemaining} days`}
                </span>
              </div>
              <div className="sub-metric-box">
                <span className="sub-metric-label">Payment Status</span>
                <span className="sub-metric-value" style={{ textTransform: 'uppercase' }}>
                  {mySub.paymentStatus}
                </span>
              </div>
              <div className="sub-metric-box">
                <span className="sub-metric-label">Paid Amount</span>
                <span className="sub-metric-value">
                  {fmtINR(displayedPaidMinor)}{' '}
                  <span style={{ fontSize: '0.76rem', fontWeight: 600, color: '#64748b' }}>
                    /{mySub.billingCycle === 'yearly' ? 'yr' : 'mo'}
                  </span>
                </span>
              </div>
              <div className="sub-metric-box">
                <span className="sub-metric-label">Payment Ref / TXN ID</span>
                <span className="sub-metric-value mono" style={{ fontSize: '0.92rem' }}>
                  {displayedPaymentRef}
                </span>
              </div>
            </div>

            {(mySub.scheduledUpgrades && mySub.scheduledUpgrades.length > 0
              ? mySub.scheduledUpgrades
              : scheduledPlan
                ? [scheduledPlan]
                : []
            ).map((sp: any) => (
              <div
                key={sp.id || sp.scheduledPlanCode || sp.planCode}
                style={{
                  marginTop: '0.9rem',
                  padding: '0.7rem 0.95rem',
                  borderRadius: '10px',
                  background: 'linear-gradient(90deg, #f5f3ff 0%, #faf5ff 100%)',
                  border: '1px solid #ddd6fe',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '0.75rem',
                  flexWrap: 'wrap',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.82rem', color: '#4c1d95' }}>
                  <Clock size={15} color="#6d28d9" />
                  <span>
                    <strong>
                      Scheduled Upgrade:{' '}
                      {(() => {
                        const code = String(sp.planCode || sp.scheduledPlanCode || '');
                        return code.charAt(0).toUpperCase() + code.slice(1).toLowerCase();
                      })()}
                    </strong>{' '}
                    ({String(sp.billingCycle || 'monthly').toUpperCase()}) — Activates automatically on{' '}
                    <strong>
                      {sp.scheduledStartDate
                        ? new Date(sp.scheduledStartDate).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
                        : '—'}
                    </strong>{' '}
                    until{' '}
                    <strong>
                      {sp.scheduledExpiryDate
                        ? new Date(sp.scheduledExpiryDate).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
                        : '—'}
                    </strong>
                    .
                  </span>
                </div>
                <span
                  style={{
                    padding: '0.2rem 0.6rem',
                    borderRadius: '999px',
                    fontSize: '0.7rem',
                    fontWeight: 800,
                    background: '#ffffff',
                    border: '1px solid #c4b5fd',
                    color: '#5b21b6',
                    letterSpacing: '0.03em',
                  }}
                >
                  SCHEDULED
                </span>
              </div>
            ))}
          </section>

          {/* 2. PLAN CAPACITY & ACCOUNT LIMITS CARD */}
          <section className="sub-card">
            <div className="sub-card-header" style={{ marginBottom: '0.9rem' }}>
              <div className="sub-title-row">
                <Layers size={18} color="#3b1e36" />
                <h3 className="sub-section-heading">Plan Capacity &amp; Account Limits</h3>
              </div>
              <span className="sub-meta-right">
                Multi-Branch:{' '}
                {lim.allowBranchCreation
                  ? lim.maxBranches === null
                    ? 'Unlimited'
                    : `Up to ${lim.maxBranches} Branches`
                  : 'Single Store'}
              </span>
            </div>

            <div className="sub-six-grid">
              <div className="sub-capacity-box">
                <span className="sub-metric-label">Products DB Limit</span>
                <span className="sub-capacity-value">
                  {usage.productsCount.toLocaleString('en-IN')} /{' '}
                  {lim.maxProducts === null ? 'Unlimited' : lim.maxProducts.toLocaleString('en-IN')}
                </span>
                <span className="sub-metric-sub">Active products allowed</span>
              </div>

              <div className="sub-capacity-box">
                <span className="sub-metric-label">Branches Limit</span>
                <span className="sub-capacity-value">
                  {usage.branchesCount} / {lim.maxBranches === null ? '∞' : lim.maxBranches}
                </span>
                <span className="sub-metric-sub">
                  {lim.allowBranchCreation ? 'Multi-branch enabled' : 'Single store mode'}
                </span>
              </div>

              <div className="sub-capacity-box">
                <span className="sub-metric-label">Store Managers</span>
                <span className="sub-capacity-value">
                  {lim.maxManagers === 0
                    ? '0'
                    : lim.maxManagers === null
                    ? `${usage.managersCount} / ∞`
                    : `${usage.managersCount} / ${lim.maxManagers}`}
                </span>
                <span className="sub-metric-sub">
                  {lim.maxManagers === 0 ? 'Requires Multi-Branch' : 'Branch managers allowed'}
                </span>
              </div>

              <div className="sub-capacity-box">
                <span className="sub-metric-label">Counters / Branch</span>
                <span className="sub-capacity-value">
                  {lim.maxCountersTotal !== null
                    ? lim.maxCountersTotal
                    : lim.maxCountersPerBranch === null
                    ? 'Unlimited'
                    : lim.maxCountersPerBranch}
                </span>
                <span className="sub-metric-sub">POS billing terminals</span>
              </div>

              <div className="sub-capacity-box">
                <span className="sub-metric-label">Cashiers / Branch</span>
                <span className="sub-capacity-value">
                  {lim.maxCashiersPerBranch === null ? 'Unlimited' : lim.maxCashiersPerBranch}
                </span>
                <span className="sub-metric-sub">Active cashier logins</span>
              </div>

              <div className="sub-capacity-box">
                <span className="sub-metric-label">Total Users</span>
                <span className="sub-capacity-value">{usage.usersCount}</span>
                <span className="sub-metric-sub">Staff accounts included</span>
              </div>
            </div>
          </section>

          {/* 3. PLAN FEATURE ENTITLEMENTS CARD */}
          <section className="sub-card">
            <div className="sub-card-header" style={{ marginBottom: '0.9rem' }}>
              <div className="sub-title-row">
                <ShieldCheck size={18} color="#059669" />
                <h3 className="sub-section-heading">Plan Feature Entitlements</h3>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
                {(mySub.pendingAddonRequests || []).length > 0 && (
                  <span className="sub-feat-pending-pill" style={{ fontSize: '0.74rem', padding: '4px 10px' }}>
                    {(mySub.pendingAddonRequests || []).length} Pending Approval
                  </span>
                )}
                <span className="sub-enabled-pill">
                  {enabledCount} / {featureCatalog.length} Enabled
                </span>
              </div>
            </div>

            <div className="sub-entitlements-grid">
              {featureCatalog.map((f) => {
                const isEnabled = Boolean(mySub.effectiveFeatures?.[f.key]);
                const pendingReq = (mySub.pendingAddonRequests || []).find((r) => r.featureKey === f.key && r.status === 'pending');
                const addonPrice = getFeatureAddonPriceInr(f.key);
                if (isEnabled) {
                  const addonVal =
                    !mySub.planFeatures?.[f.key]
                      ? mySub.addonValidity?.[f.key] || mySub.limitOverrides?.addonValidity?.[f.key]
                      : undefined;
                  return (
                    <div
                      key={f.key}
                      className="sub-feat-tile active"
                      title={f.description}
                    >
                      <div className="sub-feat-left">
                        <span className="sub-feat-icon">
                          <CheckCircle2 size={15} color="#059669" />
                        </span>
                        <span className="sub-feat-name">{f.label}</span>
                      </div>
                      <span className="sub-feat-status-active" style={{ flexShrink: 0, whiteSpace: 'nowrap' }}>
                        {addonVal?.expiryDate
                          ? `Active • Exp ${fmtDate(addonVal.expiryDate)}`
                          : 'Active'}
                      </span>
                    </div>
                  );
                }
                if (pendingReq) {
                  return (
                    <button
                      key={f.key}
                      type="button"
                      className="sub-feat-tile pending"
                      title={`Pending Developer approval (requested ${fmtDate(pendingReq.requestedAt)})`}
                      onClick={() =>
                        showToast(
                          `"${f.label}" unlock request is pending Developer approval${pendingReq.paymentRef ? ` (Ref: ${pendingReq.paymentRef})` : ''}.`,
                          'info'
                        )
                      }
                    >
                      <div className="sub-feat-left">
                        <span className="sub-feat-icon">
                          <Clock size={14} color="#d97706" />
                        </span>
                        <span className="sub-feat-name">{f.label}</span>
                      </div>
                      <span className="sub-feat-pending-pill">Pending</span>
                    </button>
                  );
                }
                return (
                  <button
                    key={f.key}
                    type="button"
                    className={`sub-feat-tile locked ${isSuperAdmin ? 'clickable' : ''}`}
                    title={isSuperAdmin ? `Click to unlock ${f.label}` : f.description}
                    onClick={() => isSuperAdmin && openAddonModal(f)}
                    disabled={!isSuperAdmin}
                  >
                    <div className="sub-feat-left">
                      <span className="sub-feat-icon">
                        <Lock size={14} color="#94a3b8" />
                      </span>
                      <span className="sub-feat-name">{f.label}</span>
                    </div>
                    <span className="sub-feat-locked-pill">
                      {addonPrice > 0 ? `Locked • ₹${addonPrice}/mo` : 'Locked • Free Request'}
                    </span>
                  </button>
                );
              })}
            </div>
          </section>

          {/* 4. AVAILABLE PLANS */}
          {isSuperAdmin && (
            <section className="sub-card" id="available-plans-section">
              <div className="sub-card-header" style={{ marginBottom: '1rem' }}>
                <div>
                  <h3 className="sub-section-heading">Available Plans</h3>
                </div>
                <div className="sub-cycle-toggle">
                  <button
                    type="button"
                    className={`sub-cycle-btn ${myBillingCycle === 'monthly' ? 'active' : ''}`}
                    onClick={() => setMyBillingCycle('monthly')}
                  >
                    Monthly
                  </button>
                  <button
                    type="button"
                    className={`sub-cycle-btn ${myBillingCycle === 'yearly' ? 'active' : ''}`}
                    onClick={() => setMyBillingCycle('yearly')}
                  >
                    Yearly
                  </button>
                </div>
              </div>

              {plansLoadError || activePlans.length === 0 ? (
                <div
                  style={{
                    padding: '1rem 1.25rem',
                    borderRadius: '12px',
                    background: '#fef2f2',
                    border: '1px solid #fecaca',
                    color: '#991b1b',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: '0.75rem',
                  }}
                >
                  <div>
                    <div style={{ fontWeight: 800, fontSize: '0.9rem' }}>Unable to Load Plan Pricing</div>
                    <div style={{ fontSize: '0.82rem' }}>
                      {plansLoadError || 'Plan pricing is currently unavailable. Paid checkout is disabled until live pricing loads.'}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={loadAllData}
                    disabled={loading}
                    style={{ fontWeight: 700, fontSize: '0.82rem' }}
                  >
                    Retry Loading Plans
                  </button>
                </div>
              ) : (
                <>
                  <div className="sub-plans-grid">
                    {orderedPlans.map((p) => {
                      const codeUpper = p.code.toUpperCase();
                      const isCurrent = codeUpper === String(mySub.planCode || '').toUpperCase();
                      const isSelected = codeUpper === String(selectedCheckoutPlanCode || mySub.planCode || '').toUpperCase();
                      const pLimits = getPlanLimits(p.code, codeUpper === 'PRO' ? myProStoreOption : null);
                      const unlockedCount = featureCatalog.filter((f) => Boolean(p.features?.[f.key])).length;
                      const currentRank = PLAN_RANK[String(mySub.planCode || '').toUpperCase()] ?? 1;
                      const targetRank = PLAN_RANK[codeUpper] ?? 1;

                      const primaryPrice =
                        myBillingCycle === 'yearly' ? p.yearlyPriceMinor : p.monthlyPriceMinor;
                      const secondaryPrice =
                        myBillingCycle === 'yearly'
                          ? `${fmtINR(p.monthlyPriceMinor)}/mo`
                          : `${fmtINR(p.yearlyPriceMinor)}/yr`;

                      return (
                        <div
                          key={p.id}
                          className={`sub-plan-card ${isCurrent ? 'current' : ''}`}
                          onClick={() => setSelectedCheckoutPlanCode(codeUpper)}
                          style={{
                            cursor: 'pointer',
                            ...(isSelected && !isCurrent
                              ? { borderColor: '#3b1e36', boxShadow: '0 0 0 1px #3b1e36' }
                              : {}),
                          }}
                        >
                          <div>
                            <div className="sub-plan-top">
                              <span className="sub-plan-name">{p.name}</span>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                                {isSelected && (
                                  <span
                                    style={{
                                      fontSize: '0.68rem',
                                      padding: '2px 8px',
                                      borderRadius: '999px',
                                      background: '#faf5fa',
                                      color: '#3b1e36',
                                      border: '1px solid #d8cbd8',
                                      fontWeight: 700,
                                    }}
                                  >
                                    Selected
                                  </span>
                                )}
                                {isCurrent && <span className="sub-plan-current-badge">Current</span>}
                      {(mySub.scheduledUpgrades?.some((sp) => String(sp.planCode || '').toUpperCase() === codeUpper) ||
                        String(scheduledPlan?.scheduledPlanCode || scheduledPlan?.planCode || '').toUpperCase() === codeUpper) && (
                        <span
                          style={{
                            padding: '0.2rem 0.65rem',
                            borderRadius: '999px',
                            fontSize: '0.72rem',
                            fontWeight: 800,
                            background: '#ede9fe',
                            border: '1px solid #c4b5fd',
                            color: '#5b21b6',
                          }}
                        >
                          Upcoming
                        </span>
                      )}
                              </div>
                            </div>

                            <div className="sub-plan-price-row">
                              <span className="sub-plan-price-main">{fmtINR(primaryPrice)}</span>
                              <span className="sub-plan-price-unit">
                                /{myBillingCycle === 'yearly' ? 'year' : 'month'}
                              </span>
                              <span className="sub-plan-price-alt">({secondaryPrice})</span>
                            </div>

                            <p className="sub-plan-desc">{p.description}</p>

                            <ul className="sub-plan-bullets">
                              <li>
                                • Branches:{' '}
                                <strong>{pLimits.maxBranches === null ? 'Unlimited' : pLimits.maxBranches}</strong>
                              </li>
                              <li>
                                • Counters / Branch:{' '}
                                <strong>
                                  {pLimits.maxCountersPerBranch === null ? 'Unlimited' : pLimits.maxCountersPerBranch}
                                </strong>
                              </li>
                              <li>
                                • Products DB:{' '}
                                <strong>
                                  {pLimits.maxProducts === null
                                    ? 'Unlimited'
                                    : pLimits.maxProducts.toLocaleString('en-IN')}
                                </strong>
                              </li>
                              <li>
                                • Features: <strong>{unlockedCount} modules unlocked</strong>
                              </li>
                            </ul>

                            {codeUpper === 'PRO' && (
                              <div className="sub-pro-store-row" onClick={(e) => e.stopPropagation()}>
                                {([3, 5] as const).map((stores) => {
                                  const chosen = myProStoreOption === stores;
                                  return (
                                    <button
                                      key={stores}
                                      type="button"
                                      className={`sub-pro-store-btn ${chosen ? 'active' : ''}`}
                                      onClick={() => {
                                        setMyProStoreOption(stores);
                                        setSelectedCheckoutPlanCode(codeUpper);
                                      }}
                                    >
                                      <div style={{ fontWeight: 800, fontSize: '0.76rem' }}>{stores} Stores</div>
                                      <div style={{ fontSize: '0.67rem', opacity: 0.85 }}>
                                        {stores} Br · {stores} Mgr · {stores === 5 ? 7 : 5} Cnt/Br
                                      </div>
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                          </div>

                          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
                            <button
                              type="button"
                              className={isCurrent ? 'sub-btn-outline' : 'sub-btn-plum'}
                              style={{ width: '100%', padding: '0.65rem 1rem' }}
                              disabled={
                                myRenewBusy ||
                                (!isCurrent && ((mySub.scheduledUpgrades && mySub.scheduledUpgrades.length > 0) || Boolean(scheduledPlan)))
                              }
                              onClick={(e) => {
                                e.stopPropagation();
                                setSelectedCheckoutPlanCode(codeUpper);
                                openPlanRequestModal(p.code);
                              }}
                            >
                              {isCurrent
                                ? `Renew ${p.name}`
                                : (mySub.scheduledUpgrades && mySub.scheduledUpgrades.length > 0) || Boolean(scheduledPlan)
                                ? 'Plan Already Scheduled'
                                : targetRank > currentRank
                                ? `Upgrade Plan · ${p.name} (${fmtINR(primaryPrice)})`
                                : `Downgrade Plan · ${p.name} (${fmtINR(primaryPrice)})`}
                            </button>
                            <button
                              type="button"
                              className="sub-btn-outline"
                              style={{ width: '100%', padding: '0.45rem 0.75rem', fontSize: '0.78rem' }}
                              onClick={(e) => {
                                e.stopPropagation();
                                setSelectedCheckoutPlanCode(codeUpper);
                              }}
                            >
                              {isSelected ? `Selected for Online Pay` : `Select for Online Pay`}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {/* Authoritative Online Razorpay Checkout Panel */}
                  {(() => {
                    const chosenPlan =
                      activePlans.find((p) => p.code.toUpperCase() === (selectedCheckoutPlanCode || mySub.planCode || '').toUpperCase()) ||
                      activePlans[0];
                    if (!chosenPlan) return null;
                    const chosenAmountMinor =
                      myBillingCycle === 'yearly' ? chosenPlan.yearlyPriceMinor : chosenPlan.monthlyPriceMinor;
                    const isAlreadyPaidProvisioningIssue =
                      mySub.paymentStatus === 'paid' &&
                      ['payment_verified', 'provisioning', 'provisioning_failed'].includes(mySub.effectiveStatus);

                    return (
                      <div
                        style={{
                          marginTop: '1.25rem',
                          padding: '1.15rem',
                          borderRadius: '14px',
                          border: '1.5px solid #d8cbd8',
                          background: '#faf8fa',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: '0.85rem',
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem' }}>
                            <CreditCard size={18} color="#3b1e36" />
                            <div>
                              <div style={{ fontWeight: 800, fontSize: '0.96rem', color: '#0f172a' }}>
                                Online Payment (Razorpay): {chosenPlan.name}
                                {chosenPlan.code.toUpperCase() === 'PRO' ? ` (${myProStoreOption} Stores)` : ''} —{' '}
                                {myBillingCycle === 'yearly' ? 'Yearly' : 'Monthly'}
                              </div>
                              <div style={{ fontSize: '0.8rem', color: '#64748b' }}>
                                Payable Amount: <strong>{fmtINR(chosenAmountMinor)}</strong> (verified securely via Razorpay)
                              </div>
                            </div>
                          </div>
                        </div>

                        {isAlreadyPaidProvisioningIssue ? (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.55rem' }}>
                            <div style={{ fontSize: '0.84rem', color: '#92400e', fontWeight: 600 }}>
                              Your payment is already verified. Complete workspace setup below—no additional payment is needed.
                            </div>
                            <button
                              type="button"
                              className="btn btn-primary"
                              onClick={handleRetryProvisioning}
                              disabled={retryingProvisioning}
                              style={{ alignSelf: 'flex-start', padding: '0.5rem 1rem', fontSize: '0.82rem', fontWeight: 700 }}
                            >
                              {retryingProvisioning ? 'Setting Up Workspace...' : 'Retry Workspace Setup (No Extra Charge)'}
                            </button>
                          </div>
                        ) : (
                          <RazorpayCheckout
                            paymentDetails={{
                              planCode: chosenPlan.code,
                              billingCycle: myBillingCycle,
                              proStoreOption: chosenPlan.code.toUpperCase() === 'PRO' ? myProStoreOption : undefined,
                              businessName: mySub.tenantName || 'Atriowings Billing Software',
                              description: `${chosenPlan.name} Plan (${myBillingCycle})`,
                              prefill: {
                                name: mySub.customerName || undefined,
                                email: mySub.customerEmail || undefined,
                                contact: mySub.phone || undefined,
                              },
                            }}
                            buttonLabel={`Pay ${fmtINR(chosenAmountMinor)} Online with Razorpay`}
                            disabled={myRenewBusy || retryingProvisioning}
                            onSuccess={async (result) => {
                              if (result.subscription) {
                                setMySub(result.subscription);
                                onSubscriptionChangedRef.current?.(result.subscription);
                              }
                              showToastRef.current('Subscription activated successfully!', 'success');
                              await loadAllData();
                            }}
                            onPending={async (result) => {
                              showToastRef.current(result.message, 'warning');
                              await loadAllData();
                            }}
                            onFailure={(result) => {
                              showToastRef.current(result.message, 'error');
                            }}
                            onCancel={(result) => {
                              showToastRef.current(result.message, 'info');
                            }}
                          />
                        )}

                        <div style={{ borderTop: '1px solid #e2e8f0', paddingTop: '0.75rem' }}>
                          <button
                            type="button"
                            onClick={() => setShowManualFallback((v) => !v)}
                            style={{
                              background: 'none',
                              border: 'none',
                              padding: 0,
                              color: '#3b1e36',
                              fontSize: '0.8rem',
                              fontWeight: 700,
                              cursor: 'pointer',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '0.35rem',
                            }}
                          >
                            <ShieldCheck size={14} />
                            {showManualFallback
                              ? 'Hide Manual UPI / Bank Transfer Reference'
                              : 'Paid via direct UPI / Bank Transfer? Submit Reference for Review'}
                          </button>

                          {showManualFallback && (
                            <form
                              onSubmit={(e) => handleManualReferenceSubmit(e, chosenPlan.code)}
                              style={{ marginTop: '0.65rem', display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}
                            >
                              <input
                                type="text"
                                className="input"
                                required
                                placeholder="Enter UPI / Bank Transaction Reference ID"
                                value={manualPaymentRef}
                                onChange={(e) => setManualPaymentRef(e.target.value)}
                                style={{ flex: '1 1 240px', padding: '0.5rem 0.75rem', borderRadius: '8px', border: '1px solid #cbd5e1' }}
                              />
                              <button
                                type="submit"
                                className="btn btn-secondary"
                                disabled={myRenewBusy}
                                style={{ fontWeight: 700, fontSize: '0.82rem' }}
                              >
                                {myRenewBusy ? 'Submitting...' : 'Submit for Developer Approval'}
                              </button>
                            </form>
                          )}
                        </div>
                      </div>
                    );
                  })()}
                </>
              )}
            </section>
          )}

          {/* 5. RENEWAL & PAYMENT HISTORY */}
          <section className="sub-card">
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '0.85rem' }}>
              <History size={18} color="#3b1e36" />
              <h3 className="sub-section-heading">Renewal &amp; Payment History</h3>
            </div>
            <div style={{ overflowX: 'auto' }}>
              <table className="table" style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead>
                  <tr style={{ borderBottom: '1px solid #e2e8f0', textAlign: 'left', fontSize: '0.75rem', color: '#64748b', textTransform: 'uppercase' }}>
                    <th style={{ padding: '0.6rem' }}>Date</th>
                    <th style={{ padding: '0.6rem' }}>Action</th>
                    <th style={{ padding: '0.6rem' }}>Plan</th>
                    <th style={{ padding: '0.6rem' }}>Status</th>
                    <th style={{ padding: '0.6rem' }}>Amount</th>
                    <th style={{ padding: '0.6rem' }}>Period</th>
                  </tr>
                </thead>
                <tbody>
                  {(mySub.history || []).length === 0 ? (
                    <tr>
                      <td colSpan={6} style={{ padding: '1.25rem', textAlign: 'center', color: '#64748b' }}>
                        No renewal history recorded yet.
                      </td>
                    </tr>
                  ) : (
                    (mySub.history || []).map((h) => (
                      <tr key={h.id} style={{ borderBottom: '1px solid #f1f5f9', fontSize: '0.82rem' }}>
                        <td style={{ padding: '0.6rem' }}>{fmtDate(h.createdAt)}</td>
                        <td style={{ padding: '0.6rem', textTransform: 'capitalize', fontWeight: 700 }}>{h.action}</td>
                        <td style={{ padding: '0.6rem' }}>
                          {h.previousPlanName && h.previousPlanName !== h.newPlanName
                            ? `${h.previousPlanName} → ${h.newPlanName || ''}`
                            : h.newPlanName || '—'}
                        </td>
                        <td style={{ padding: '0.6rem', textTransform: 'capitalize' }}>{h.newStatus || '—'}</td>
                        <td style={{ padding: '0.6rem', fontWeight: 700 }}>
                          {fmtINR(h.amountMinor)} ({h.paymentStatus})
                        </td>
                        <td style={{ padding: '0.6rem', fontSize: '0.76rem' }}>
                          {fmtDate(h.startDate)} → {fmtDate(h.expiryDate)}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}

      {/* MODAL 1: UNLOCK ADD-ON FEATURE WITH RAZORPAY CHECKOUT */}
      {addonModalFeature && mySub && (() => {
        const monthlyInr = getFeatureAddonPriceInr(addonModalFeature.key);
        const yearlyInr = monthlyInr * 10;
        const chosenPrice = addonCycle === 'yearly' ? yearlyInr : monthlyInr;
        const canPayAddonOnline = mySub.isActive && !mySub.isExpired && !mySub.isSuspended;
        return (
          <div
            className="sub-modal-backdrop"
            role="presentation"
            onClick={() => !addonSubmitting && setAddonModalFeature(null)}
          >
            <div
              className="sub-modal-dialog"
              role="dialog"
              aria-modal="true"
              aria-labelledby="sub-addon-modal-title"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="sub-modal-header">
                <h3 id="sub-addon-modal-title" className="sub-modal-title">Unlock Add-on Feature</h3>
                <button
                  type="button"
                  className="sub-modal-close"
                  onClick={() => !addonSubmitting && setAddonModalFeature(null)}
                  aria-label="Close"
                >
                  <X size={18} />
                </button>
              </div>
              <div className="sub-modal-body">
                <div className="sub-addon-summary-box">
                  <div className="sub-addon-title">{addonModalFeature.label}</div>
                  <div className="sub-addon-desc">{addonModalFeature.description}</div>
                  <div className="sub-addon-tariff-row">
                    <span className="sub-addon-tariff-label">{mySub.planCode} Add-on Tariff</span>
                    <span className="sub-addon-tariff-price">
                      ₹{chosenPrice.toLocaleString('en-IN')} / {addonCycle === 'yearly' ? 'yr' : 'mo'}
                    </span>
                  </div>
                </div>

                <div className="sub-modal-field">
                  <label className="sub-modal-label" htmlFor="sub-addon-cycle">Billing Cycle</label>
                  <select
                    id="sub-addon-cycle"
                    className="sub-modal-select"
                    value={addonCycle}
                    onChange={(e) => setAddonCycle(e.target.value as 'monthly' | 'yearly')}
                  >
                    <option value="monthly">Monthly (₹{monthlyInr.toLocaleString('en-IN')}/mo)</option>
                    <option value="yearly">Yearly (₹{yearlyInr.toLocaleString('en-IN')}/yr)</option>
                  </select>
                </div>

                {!canPayAddonOnline ? (
                  <div style={{ fontSize: '0.84rem', color: '#991b1b', fontWeight: 600 }}>
                    Please ensure your base subscription plan is active before purchasing an add-on feature.
                  </div>
                ) : (
                  <RazorpayCheckout
                    paymentDetails={{
                      planCode: mySub.planCode,
                      billingCycle: addonCycle,
                      featureKey: addonModalFeature.key,
                      businessName: mySub.tenantName || 'Atriowings Billing Software',
                      description: `Add-on: ${addonModalFeature.label} (${addonCycle})`,
                      prefill: {
                        name: mySub.customerName || undefined,
                        email: mySub.customerEmail || undefined,
                        contact: mySub.phone || undefined,
                      },
                    }}
                    buttonLabel={`Pay ₹${chosenPrice.toLocaleString('en-IN')} Online with Razorpay`}
                    disabled={addonSubmitting}
                    onSuccess={async (result) => {
                      setAddonModalFeature(null);
                      if (result.subscription) {
                        setMySub(result.subscription);
                        onSubscriptionChangedRef.current?.(result.subscription);
                      }
                      showToastRef.current(`${addonModalFeature.label} unlocked and activated!`, 'success');
                      await loadAllData();
                    }}
                    onPending={async (result) => {
                      showToastRef.current(result.message, 'warning');
                      await loadAllData();
                    }}
                    onFailure={(result) => {
                      showToastRef.current(result.message, 'error');
                    }}
                    onCancel={(result) => {
                      showToastRef.current(result.message, 'info');
                    }}
                  />
                )}

                <div style={{ borderTop: '1px solid #e2e8f0', paddingTop: '0.75rem', marginTop: '0.25rem' }}>
                  <button
                    type="button"
                    onClick={() => setShowManualFallback((v) => !v)}
                    style={{
                      background: 'none',
                      border: 'none',
                      padding: 0,
                      color: '#4f46e5',
                      fontSize: '0.8rem',
                      fontWeight: 700,
                      cursor: 'pointer',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '0.35rem',
                    }}
                  >
                    <ShieldCheck size={14} />
                    {showManualFallback
                      ? 'Hide Manual UPI / Bank Transfer Reference'
                      : 'Or submit manual UPI / Bank Transfer reference for Developer approval'}
                  </button>

                  {showManualFallback && (
                    <form onSubmit={handleSubmitAddonRequest} style={{ marginTop: '0.65rem', display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
                      <div className="sub-modal-field" style={{ marginBottom: 0 }}>
                        <label className="sub-modal-label" htmlFor="sub-addon-ref">Payment Reference / UPI TXN ID *</label>
                        <input
                          id="sub-addon-ref"
                          type="text"
                          className="sub-modal-input"
                          required
                          placeholder="Enter UTR / Transaction ID if paid"
                          value={addonPaymentRef}
                          onChange={(e) => setAddonPaymentRef(e.target.value)}
                        />
                      </div>

                      <div className="sub-modal-field" style={{ marginBottom: 0 }}>
                        <label className="sub-modal-label" htmlFor="sub-addon-notes">Notes (Optional)</label>
                        <textarea
                          id="sub-addon-notes"
                          className="sub-modal-textarea"
                          placeholder="Any remarks for verification..."
                          value={addonNotes}
                          onChange={(e) => setAddonNotes(e.target.value)}
                        />
                      </div>

                      <div className="sub-modal-footer" style={{ marginTop: '0.25rem' }}>
                        <button
                          type="button"
                          className="sub-modal-btn-cancel"
                          onClick={() => setAddonModalFeature(null)}
                          disabled={addonSubmitting}
                        >
                          Cancel
                        </button>
                        <button
                          type="submit"
                          className="sub-btn-plum"
                          disabled={addonSubmitting}
                        >
                          {addonSubmitting ? 'Submitting...' : 'Submit for Developer Approval'}
                        </button>
                      </div>
                    </form>
                  )}
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {/* MODAL 2: PLAN RENEWAL / UPGRADE WITH RAZORPAY CHECKOUT */}
      {planModalOpen && mySub && (() => {
        const modalPlanObj = orderedPlans.find((p) => p.code.toUpperCase() === modalPlanCode.toUpperCase());
        const modalAmountMinor = modalPlanObj
          ? modalCycle === 'yearly'
            ? modalPlanObj.yearlyPriceMinor
            : modalPlanObj.monthlyPriceMinor
          : 0;
        const isAlreadyPaidProvIssue =
          mySub.paymentStatus === 'paid' &&
          ['payment_verified', 'provisioning', 'provisioning_failed'].includes(mySub.effectiveStatus);

        return (
          <div
            className="sub-modal-backdrop"
            role="presentation"
            onClick={() => !myRenewBusy && setPlanModalOpen(false)}
          >
            <div
              className="sub-modal-dialog"
              role="dialog"
              aria-modal="true"
              aria-labelledby="sub-plan-modal-title"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="sub-modal-header">
                <h3 id="sub-plan-modal-title" className="sub-modal-title">Plan Renewal / Upgrade</h3>
                <button
                  type="button"
                  className="sub-modal-close"
                  onClick={() => !myRenewBusy && setPlanModalOpen(false)}
                  aria-label="Close"
                >
                  <X size={18} />
                </button>
              </div>
              <div className="sub-modal-body">
                <div className="sub-modal-field">
                  <label className="sub-modal-label" htmlFor="sub-plan-select">Select Plan</label>
                  <select
                    id="sub-plan-select"
                    className="sub-modal-select"
                    value={modalPlanCode}
                    onChange={(e) => setModalPlanCode(e.target.value)}
                  >
                    {orderedPlans.map((p) => (
                      <option key={p.id} value={p.code.toUpperCase()}>
                        {p.name} ({p.code.toUpperCase()})
                      </option>
                    ))}
                  </select>
                </div>

                {modalPlanCode === 'PRO' && (
                  <div className="sub-modal-field">
                    <span className="sub-modal-label">Pro Store Tier</span>
                    <div className="sub-pro-store-row" style={{ marginTop: 0 }}>
                      {([3, 5] as const).map((stores) => (
                        <button
                          key={stores}
                          type="button"
                          className={`sub-pro-store-btn ${modalProStores === stores ? 'active' : ''}`}
                          onClick={() => setModalProStores(stores)}
                        >
                          <div style={{ fontWeight: 800, fontSize: '0.78rem' }}>{stores} Stores</div>
                          <div style={{ fontSize: '0.7rem', opacity: 0.85 }}>
                            {stores} Br · {stores} Mgr · {stores === 5 ? 7 : 5} Cnt/Br
                          </div>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                <div className="sub-modal-field">
                  <label className="sub-modal-label" htmlFor="sub-plan-cycle">Billing Cycle</label>
                  <select
                    id="sub-plan-cycle"
                    className="sub-modal-select"
                    value={modalCycle}
                    onChange={(e) => setModalCycle(e.target.value as 'monthly' | 'yearly')}
                  >
                    <option value="monthly">Monthly</option>
                    <option value="yearly">Yearly</option>
                  </select>
                </div>

                {modalPlanObj && (
                  <div className="sub-addon-summary-box" style={{ marginBottom: '0.5rem' }}>
                    <div className="sub-addon-tariff-row" style={{ marginTop: 0 }}>
                      <span className="sub-addon-tariff-label">
                        {modalPlanObj.name}
                        {modalPlanCode === 'PRO' ? ` (${modalProStores} Stores)` : ''} —{' '}
                        {modalCycle === 'yearly' ? 'Yearly' : 'Monthly'}
                      </span>
                      <span className="sub-addon-tariff-price">{fmtINR(modalAmountMinor)}</span>
                    </div>
                  </div>
                )}

                {plansLoadError || !modalPlanObj ? (
                  <div style={{ fontSize: '0.84rem', color: '#991b1b', fontWeight: 600 }}>
                    {plansLoadError || 'Live plan pricing is unavailable. Please close and retry loading plans.'}
                  </div>
                ) : isAlreadyPaidProvIssue ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
                    <div style={{ fontSize: '0.84rem', color: '#92400e', fontWeight: 600 }}>
                      Your payment is already verified and workspace setup is pending. Click below to finish workspace setup—no additional payment is needed.
                    </div>
                    <button
                      type="button"
                      className="sub-btn-plum"
                      onClick={async () => {
                        await handleRetryProvisioning();
                        setPlanModalOpen(false);
                      }}
                      disabled={retryingProvisioning}
                    >
                      {retryingProvisioning ? 'Setting Up Workspace...' : 'Complete Workspace Setup (No Extra Charge)'}
                    </button>
                  </div>
                ) : (
                  <RazorpayCheckout
                    paymentDetails={{
                      planCode: modalPlanObj.code,
                      billingCycle: modalCycle,
                      proStoreOption: modalPlanCode === 'PRO' ? modalProStores : undefined,
                      businessName: mySub.tenantName || 'Atriowings A2Z Billing',
                      description: `${modalPlanObj.name} Plan (${modalCycle})`,
                      prefill: {
                        name: mySub.customerName || undefined,
                        email: mySub.customerEmail || undefined,
                        contact: mySub.phone || undefined,
                      },
                    }}
                    buttonLabel={`Pay ${fmtINR(modalAmountMinor)} Online with Razorpay`}
                    disabled={myRenewBusy || retryingProvisioning}
                    onSuccess={async (result) => {
                      setPlanModalOpen(false);
                      if (result.subscription) {
                        setMySub(result.subscription);
                        onSubscriptionChangedRef.current?.(result.subscription);
                      }
                      showToastRef.current('Subscription activated successfully!', 'success');
                      await loadAllData();
                    }}
                    onPending={async (result) => {
                      showToastRef.current(result.message, 'warning');
                      await loadAllData();
                    }}
                    onFailure={(result) => {
                      showToastRef.current(result.message, 'error');
                    }}
                    onCancel={(result) => {
                      showToastRef.current(result.message, 'info');
                    }}
                  />
                )}

                <div style={{ borderTop: '1px solid #e2e8f0', paddingTop: '0.75rem', marginTop: '0.25rem' }}>
                  <button
                    type="button"
                    onClick={() => setShowManualFallback((v) => !v)}
                    style={{
                      background: 'none',
                      border: 'none',
                      padding: 0,
                      color: '#4f46e5',
                      fontSize: '0.8rem',
                      fontWeight: 700,
                      cursor: 'pointer',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '0.35rem',
                    }}
                  >
                    <ShieldCheck size={14} />
                    {showManualFallback
                      ? 'Hide Manual UPI / Bank Transfer Reference'
                      : 'Or submit manual UPI / Bank Transfer reference for Developer approval'}
                  </button>

                  {showManualFallback && (
                    <form onSubmit={handleSubmitPlanRequest} style={{ marginTop: '0.65rem', display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
                      <div className="sub-modal-field" style={{ marginBottom: 0 }}>
                        <label className="sub-modal-label" htmlFor="sub-plan-ref">Payment Reference / UPI TXN ID *</label>
                        <input
                          id="sub-plan-ref"
                          type="text"
                          className="sub-modal-input"
                          required
                          placeholder="Enter UTR / Transaction ID if paid"
                          value={modalPaymentRef}
                          onChange={(e) => setModalPaymentRef(e.target.value)}
                        />
                      </div>

                      <div className="sub-modal-field" style={{ marginBottom: 0 }}>
                        <label className="sub-modal-label" htmlFor="sub-plan-notes">Notes (Optional)</label>
                        <textarea
                          id="sub-plan-notes"
                          className="sub-modal-textarea"
                          placeholder="Any remarks for verification..."
                          value={modalNotes}
                          onChange={(e) => setModalNotes(e.target.value)}
                        />
                      </div>

                      <div className="sub-modal-footer" style={{ marginTop: '0.25rem' }}>
                        <button
                          type="button"
                          className="sub-modal-btn-cancel"
                          onClick={() => setPlanModalOpen(false)}
                          disabled={myRenewBusy}
                        >
                          Cancel
                        </button>
                        <button
                          type="submit"
                          className="sub-btn-plum"
                          disabled={myRenewBusy}
                        >
                          {myRenewBusy ? 'Submitting...' : 'Submit for Developer Approval'}
                        </button>
                      </div>
                    </form>
                  )}
                </div>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
};
