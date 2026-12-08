// client/src/components/settings/SubscriptionManagementView.tsx
import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  RefreshCw,
  XCircle,
  Clock,
  History,
  Check,
  AlertTriangle,
  CreditCard,
  ShieldCheck,
} from 'lucide-react';
import {
  fetchMySubscription,
  fetchActivePlans,
  getSubscriptionLimits,
  renewMySubscription,
  retryTenantProvisioning,
  type PlanFeatureMeta,
  type SubscriptionPlan,
  type TenantSubscriptionInfo,
} from '../../api';
import { PLAN_FEATURES } from '../../../../shared/plans.ts';
import { RazorpayCheckout } from '../payment/RazorpayCheckout.tsx';
import { DeveloperSubscriptionPortal } from './DeveloperSubscriptionPortal.tsx';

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

function planBadgeStyle(code: string): React.CSSProperties {
  const c = String(code || '').toUpperCase();
  if (c === 'PREMIUM') return { background: '#f3e8ff', color: '#6b21a8', border: '1px solid #e9d5ff' };
  if (c === 'PRO') return { background: '#e0f2fe', color: '#0369a1', border: '1px solid #bae6fd' };
  return { background: '#f1f5f9', color: '#334155', border: '1px solid #cbd5e1' };
}

export const SubscriptionManagementView: React.FC<SubscriptionManagementViewProps> = ({
  isSuperAdmin,
  isDeveloper = false,
  onSubscriptionChanged,
  showToast,
}) => {
  const [loading, setLoading] = useState(true);

  // My Subscription state
  const [mySub, setMySub] = useState<TenantSubscriptionInfo | null>(null);
  const [activePlans, setActivePlans] = useState<SubscriptionPlan[]>([]);
  const [plansLoadError, setPlansLoadError] = useState<string | null>(null);
  const [featureCatalog, setFeatureCatalog] = useState<PlanFeatureMeta[]>(PLAN_FEATURES);
  const [myBillingCycle, setMyBillingCycle] = useState<'monthly' | 'yearly'>('monthly');
  const [myProStoreOption, setMyProStoreOption] = useState<3 | 5>(3);
  const [selectedCheckoutPlanCode, setSelectedCheckoutPlanCode] = useState<string>('');
  const [retryingProvisioning, setRetryingProvisioning] = useState(false);
  const [showManualFallback, setShowManualFallback] = useState(false);
  const [manualPaymentRef, setManualPaymentRef] = useState('');
  const [myRenewBusy, setMyRenewBusy] = useState(false);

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
      const [myRes, plansRes] = await Promise.all([
        fetchMySubscription(),
        fetchActivePlans().catch((err: any) => {
          setPlansLoadError(err?.message || 'Unable to load subscription plan pricing.');
          return null;
        }),
      ]);
      if (myRes?.subscription) {
        setMySub(myRes.subscription);
        if (myRes.subscription.requestedProStoreOption === 5 || myRes.subscription.proStoreOption === 5) {
          setMyProStoreOption(5);
        } else {
          setMyProStoreOption(3);
        }
        setSelectedCheckoutPlanCode((prev) => prev || String(myRes.subscription.planCode || 'STANDARD').toUpperCase());
        onSubscriptionChangedRef.current?.(myRes.subscription);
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
      onSubscriptionChanged?.(res.subscription);
      showToast(res.message || 'Manual payment reference submitted for Developer review.', 'info');
      await loadAllData();
    } catch (err: any) {
      showToast(err?.message || 'Failed to submit manual payment reference', 'error');
    } finally {
      setMyRenewBusy(false);
    }
  };

  if (isDeveloper) {
    return <DeveloperSubscriptionPortal showToast={showToast} />;
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
      {mySub && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1.15rem' }}>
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
                {mySub.effectiveStatus === 'provisioning_failed' && isSuperAdmin && (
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

          {/* Current Subscription Card */}
          <div className="card" style={{ padding: '1.35rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '1rem', alignItems: 'center' }}>
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
                  <span style={{ ...planBadgeStyle(mySub.planCode), padding: '4px 12px', borderRadius: '999px', fontSize: '0.76rem', fontWeight: 800 }}>
                    {mySub.planName}{mySub.planCode === 'PRO' && mySub.proStoreOption ? ` (${mySub.proStoreOption} Stores)` : ''} Plan ({mySub.planCode})
                  </span>
                  <span style={{ ...statusBadgeStyle(mySub.effectiveStatus), padding: '4px 12px', borderRadius: '999px', fontSize: '0.76rem', fontWeight: 800, textTransform: 'capitalize' }}>
                    {mySub.effectiveStatus}
                  </span>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={loadAllData}
                    disabled={loading}
                    title="Refresh subscription status"
                    style={{ padding: '4px 9px', fontSize: '0.75rem', display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                  >
                    <RefreshCw size={13} className={loading ? 'spin' : ''} />
                    <span>Refresh</span>
                  </button>
                </div>
                <h3 style={{ margin: '0.6rem 0 0.25rem', fontSize: '1.3rem', fontWeight: 800, color: '#0f172a' }}>
                  {mySub.tenantName || 'My Business'}
                </h3>
                <p style={{ margin: 0, fontSize: '0.84rem', color: '#64748b' }}>
                  {mySub.planDescription}
                </p>
                {(() => {
                  const lim = getSubscriptionLimits(mySub);
                  return (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', marginTop: '0.55rem' }}>
                      <span style={{ fontSize: '0.74rem', fontWeight: 700, padding: '3px 9px', borderRadius: '8px', background: '#f1f5f9', color: '#334155' }}>
                        Branches: {lim.allowBranchCreation ? (lim.maxBranches === null ? 'Unlimited' : `Up to ${lim.maxBranches}`) : '1 Only (Upgrade for more)'}
                      </span>
                      <span style={{ fontSize: '0.74rem', fontWeight: 700, padding: '3px 9px', borderRadius: '8px', background: '#f1f5f9', color: '#334155' }}>
                        Managers: {lim.maxManagers === 0 ? 'None (Upgrade)' : lim.maxManagers === null ? 'Unlimited' : `Up to ${lim.maxManagers}`}
                      </span>
                      <span style={{ fontSize: '0.74rem', fontWeight: 700, padding: '3px 9px', borderRadius: '8px', background: '#f1f5f9', color: '#334155' }}>
                        Counters: {lim.maxCountersTotal !== null ? `Max ${lim.maxCountersTotal} Total` : lim.maxCountersPerBranch !== null ? `${lim.maxCountersPerBranch} / Branch` : 'Unlimited'}
                      </span>
                      <span style={{ fontSize: '0.74rem', fontWeight: 700, padding: '3px 9px', borderRadius: '8px', background: '#f1f5f9', color: '#334155' }}>
                        Cashiers: {lim.maxCashiersPerBranch === null ? 'Unlimited' : `${lim.maxCashiersPerBranch} / Branch`}
                      </span>
                      <span style={{ fontSize: '0.74rem', fontWeight: 700, padding: '3px 9px', borderRadius: '8px', background: '#f1f5f9', color: '#334155' }}>
                        Products DB: {lim.maxProducts === null ? 'Unlimited' : `${lim.maxProducts.toLocaleString('en-IN')} max`}
                      </span>
                    </div>
                  );
                })()}
              </div>

              <div style={{ display: 'flex', gap: '1.25rem', flexWrap: 'wrap', background: '#f8fafc', padding: '0.85rem 1.15rem', borderRadius: '12px', border: '1px solid #e2e8f0' }}>
                <div>
                  <div style={{ fontSize: '0.7rem', fontWeight: 700, color: '#64748b', textTransform: 'uppercase' }}>Start Date</div>
                  <div style={{ fontSize: '0.92rem', fontWeight: 700, color: '#0f172a' }}>{fmtDate(mySub.startDate)}</div>
                </div>
                <div>
                  <div style={{ fontSize: '0.7rem', fontWeight: 700, color: '#64748b', textTransform: 'uppercase' }}>Expiry Date</div>
                  <div style={{ fontSize: '0.92rem', fontWeight: 700, color: mySub.isExpired ? '#dc2626' : '#0f172a' }}>{fmtDate(mySub.expiryDate)}</div>
                </div>
                <div>
                  <div style={{ fontSize: '0.7rem', fontWeight: 700, color: '#64748b', textTransform: 'uppercase' }}>Remaining</div>
                  <div style={{ fontSize: '0.92rem', fontWeight: 700, color: mySub.daysRemaining <= 5 ? '#dc2626' : '#059669' }}>
                    {mySub.isExpired ? 'Expired' : `${mySub.daysRemaining} days`}
                  </div>
                </div>
                <div>
                  <div style={{ fontSize: '0.7rem', fontWeight: 700, color: '#64748b', textTransform: 'uppercase' }}>Payment</div>
                  <div style={{ fontSize: '0.92rem', fontWeight: 700, color: '#0f172a', textTransform: 'capitalize' }}>{mySub.paymentStatus}</div>
                </div>
              </div>
            </div>
          </div>

          {/* Available Plans for Upgrade / Downgrade / Renewal */}
          {isSuperAdmin && (
            <div className="card" style={{ padding: '1.35rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem', marginBottom: '1rem' }}>
                <div>
                  <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 800, color: '#0f172a' }}>
                    Upgrade, Downgrade or Renew Plan
                  </h3>
                  <div style={{ fontSize: '0.8rem', color: '#64748b' }}>
                    Select billing cycle and click any plan to switch or renew immediately.
                  </div>
                </div>
                <div style={{ display: 'inline-flex', borderRadius: '10px', background: '#f1f5f9', padding: '3px' }}>
                  <button
                    type="button"
                    onClick={() => setMyBillingCycle('monthly')}
                    style={{
                      border: 'none',
                      borderRadius: '8px',
                      padding: '0.4rem 0.9rem',
                      fontSize: '0.8rem',
                      fontWeight: 700,
                      cursor: 'pointer',
                      background: myBillingCycle === 'monthly' ? '#ffffff' : 'transparent',
                      color: myBillingCycle === 'monthly' ? '#0f172a' : '#64748b',
                    }}
                  >
                    Monthly
                  </button>
                  <button
                    type="button"
                    onClick={() => setMyBillingCycle('yearly')}
                    style={{
                      border: 'none',
                      borderRadius: '8px',
                      padding: '0.4rem 0.9rem',
                      fontSize: '0.8rem',
                      fontWeight: 700,
                      cursor: 'pointer',
                      background: myBillingCycle === 'yearly' ? '#ffffff' : 'transparent',
                      color: myBillingCycle === 'yearly' ? '#0f172a' : '#64748b',
                    }}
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
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '1rem' }}>
                    {activePlans.map((p) => {
                      const isCurrent = p.code === mySub.planCode;
                      const isSelected = p.code === (selectedCheckoutPlanCode || mySub.planCode);
                      const price = myBillingCycle === 'yearly' ? p.yearlyPriceMinor : p.monthlyPriceMinor;
                      return (
                        <div
                          key={p.id}
                          style={{
                            border: isSelected ? '2px solid #4f46e5' : '1px solid #e2e8f0',
                            borderRadius: '14px',
                            padding: '1.15rem',
                            background: isSelected ? '#f8faff' : '#ffffff',
                            display: 'flex',
                            flexDirection: 'column',
                            justifyContent: 'space-between',
                            gap: '0.85rem',
                          }}
                        >
                          <div>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                              <span style={{ fontWeight: 800, fontSize: '1.1rem', color: '#0f172a' }}>{p.name}</span>
                              {isCurrent && (
                                <span style={{ fontSize: '0.7rem', padding: '2px 8px', borderRadius: '999px', background: '#4f46e5', color: '#fff', fontWeight: 700 }}>
                                  Current
                                </span>
                              )}
                            </div>
                            <div style={{ fontSize: '1.4rem', fontWeight: 900, color: '#0f172a', margin: '0.4rem 0' }}>
                              {fmtINR(price)}
                              <span style={{ fontSize: '0.78rem', fontWeight: 600, color: '#64748b' }}>
                                /{myBillingCycle === 'yearly' ? 'year' : `${p.durationDays}d`}
                              </span>
                            </div>
                            <p style={{ fontSize: '0.78rem', color: '#64748b', margin: '0 0 0.75rem' }}>{p.description}</p>
                            {p.code === 'PRO' && (
                              <div style={{ display: 'flex', gap: '0.45rem', marginBottom: '0.75rem' }}>
                                {([3, 5] as const).map((stores) => {
                                  const chosen = myProStoreOption === stores;
                                  return (
                                    <button
                                      key={stores}
                                      type="button"
                                      onClick={() => setMyProStoreOption(stores)}
                                      style={{
                                        flex: 1,
                                        textAlign: 'left',
                                        padding: '0.45rem 0.6rem',
                                        borderRadius: '9px',
                                        border: chosen ? '1.5px solid #4f46e5' : '1px solid #cbd5e1',
                                        background: chosen ? '#eef2ff' : '#ffffff',
                                        color: chosen ? '#312e81' : '#334155',
                                        cursor: 'pointer',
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
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.28rem' }}>
                              {featureCatalog.map((f) => {
                                const has = Boolean(p.features?.[f.key]);
                                return (
                                  <div key={f.key} style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '0.76rem', color: has ? '#1e293b' : '#94a3b8' }}>
                                    {has ? <Check size={13} color="#16a34a" /> : <XCircle size={13} color="#cbd5e1" />}
                                    <span>{f.label}</span>
                                  </div>
                                );
                              })}
                            </div>
                          </div>

                          <button
                            type="button"
                            className={`btn ${isSelected ? 'btn-primary' : 'btn-secondary'}`}
                            onClick={() => setSelectedCheckoutPlanCode(p.code)}
                            style={{ width: '100%', padding: '0.55rem', fontWeight: 700 }}
                          >
                            {isSelected
                              ? `Selected: ${p.name}`
                              : isCurrent
                              ? `Renew ${p.name}`
                              : `Select ${p.name}`}
                          </button>
                        </div>
                      );
                    })}
                  </div>

                  {/* Authoritative Online Razorpay Checkout Panel */}
                  {(() => {
                    const chosenPlan =
                      activePlans.find((p) => p.code === (selectedCheckoutPlanCode || mySub.planCode)) ||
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
                          border: '1.5px solid #e0e7ff',
                          background: '#f8fafc',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: '0.85rem',
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem' }}>
                            <CreditCard size={18} color="#4f46e5" />
                            <div>
                              <div style={{ fontWeight: 800, fontSize: '0.96rem', color: '#0f172a' }}>
                                Online Payment (Razorpay): {chosenPlan.name}
                                {chosenPlan.code === 'PRO' ? ` (${myProStoreOption} Stores)` : ''} —{' '}
                                {myBillingCycle === 'yearly' ? 'Yearly' : 'Monthly'}
                              </div>
                              <div style={{ fontSize: '0.8rem', color: '#64748b' }}>
                                Payable Amount: <strong>{fmtINR(chosenAmountMinor)}</strong> (verified securely via Razorpay)
                              </div>
                            </div>
                          </div>
                        </div>

                        {isAlreadyPaidProvisioningIssue ? (
                          <div style={{ fontSize: '0.84rem', color: '#92400e', fontWeight: 600 }}>
                            Your payment is already verified. Please use &ldquo;Retry Workspace Setup&rdquo; above—no additional payment is needed.
                          </div>
                        ) : (
                          <RazorpayCheckout
                            paymentDetails={{
                              planCode: chosenPlan.code,
                              billingCycle: myBillingCycle,
                              proStoreOption: chosenPlan.code === 'PRO' ? myProStoreOption : undefined,
                              businessName: mySub.tenantName || 'Atriowings A2Z Billing',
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
            </div>
          )}

          {/* Renewal & Payment History */}
          <div className="card" style={{ padding: '1.25rem' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '0.85rem' }}>
              <History size={18} color="#4f46e5" />
              <h3 style={{ margin: 0, fontSize: '1rem', fontWeight: 800, color: '#0f172a' }}>
                Renewal &amp; Payment History
              </h3>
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
                        <td style={{ padding: '0.6rem', fontWeight: 700 }}>{fmtINR(h.amountMinor)} ({h.paymentStatus})</td>
                        <td style={{ padding: '0.6rem', fontSize: '0.76rem' }}>
                          {fmtDate(h.startDate)} → {fmtDate(h.expiryDate)}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
