// client/src/components/settings/PlanAccessControlView.tsx
import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
  Crown,
  Sliders,
  Search,
  RefreshCw,
  Check,
  RotateCcw,
  Building2,
  Package,
  Layers,
  ShieldCheck,
  Sparkles,
  Clock,
  XCircle,
} from 'lucide-react';
import {
  decideAdminAddonRequest,
  fetchAdminPlans,
  fetchAdminSubscriptions,
  updateAdminPlan,
  updateAdminCustomerModules,
  getPlanLimits,
  mergePlanLimits,
  type AdminCustomerSubscriptionRow,
  type FeatureKey,
  type PlanFeatureMap,
  type PlanFeatureMeta,
  type PlanLimitOverrides,
  type PlanLimits,
  type SubscriptionPlan,
} from '../../api.ts';
import { PLAN_FEATURES, computeAddonExpiryIso, type AddonValidityMap } from '../../../../shared/plans.ts';
import './PlanAccessControlView.css';

interface PlanAccessControlViewProps {
  showToast: (msg: string, type?: 'success' | 'error' | 'warning' | 'info') => void;
}

const CATEGORIES: PlanFeatureMeta['category'][] = [
  'Core',
  'Inventory',
  'Finance & Tax',
  'Growth & Analytics',
  'Administration',
];

const fmtINR = (minor: number = 0) =>
  '₹' + (Number(minor || 0) / 100).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 });

function planPillStyle(code: string): React.CSSProperties {
  const c = String(code || '').toUpperCase();
  if (c === 'PREMIUM') return { background: '#f3e8ff', color: '#6b21a8', border: '1px solid #e9d5ff' };
  if (c === 'PRO') return { background: '#e0f2fe', color: '#0369a1', border: '1px solid #bae6fd' };
  return { background: '#f1f5f9', color: '#334155', border: '1px solid #cbd5e1' };
}

export const PlanAccessControlView: React.FC<PlanAccessControlViewProps> = ({ showToast }) => {
  const [activeMode, setActiveMode] = useState<'client' | 'plans'>('client');
  const [loading, setLoading] = useState(true);
  const [plans, setPlans] = useState<SubscriptionPlan[]>([]);
  const [customers, setCustomers] = useState<AdminCustomerSubscriptionRow[]>([]);
  const [featureCatalog, setFeatureCatalog] = useState<PlanFeatureMeta[]>(PLAN_FEATURES);

  // Mode 1: Plan Matrix toggles (Standard -> Pro -> Premium)
  const [savingPlanKey, setSavingPlanKey] = useState<string | null>(null);

  // Mode 2: Client Custom Access
  const [planFilter, setPlanFilter] = useState<'ALL' | 'STANDARD' | 'PRO' | 'PREMIUM'>('ALL');
  const [searchQ, setSearchQ] = useState('');
  const [selectedTenantId, setSelectedTenantId] = useState<string>('');
  const [draftModules, setDraftModules] = useState<Partial<Record<FeatureKey, boolean>>>({});
  const [draftLimits, setDraftLimits] = useState<PlanLimitOverrides>({});
  const [savingClient, setSavingClient] = useState(false);
  const [decidingRequestId, setDecidingRequestId] = useState<string | null>(null);

  const showToastRef = useRef(showToast);
  showToastRef.current = showToast;

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [plansRes, subsRes] = await Promise.all([
        fetchAdminPlans(),
        fetchAdminSubscriptions(),
      ]);
      if (plansRes?.plans) setPlans(plansRes.plans);
      if (plansRes?.featureCatalog || subsRes?.featureCatalog) {
        setFeatureCatalog(plansRes?.featureCatalog || subsRes?.featureCatalog || PLAN_FEATURES);
      }
      if (subsRes?.subscriptions) {
        setCustomers(subsRes.subscriptions);
        setSelectedTenantId((prev) =>
          prev && subsRes.subscriptions.some((s) => s.tenantId === prev)
            ? prev
            : subsRes.subscriptions[0]?.tenantId || ''
        );
      }
    } catch (err: any) {
      showToastRef.current(err?.message || 'Failed to load plans & customer access', 'error');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const orderedPlans = useMemo(() => {
    const order = ['STANDARD', 'PRO', 'PREMIUM'];
    return [...plans].sort((a, b) => {
      const ia = order.indexOf(a.code.toUpperCase());
      const ib = order.indexOf(b.code.toUpperCase());
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return a.sortOrder - b.sortOrder;
    });
  }, [plans]);

  const selectedCustomer = useMemo(
    () => customers.find((c) => c.tenantId === selectedTenantId) || null,
    [customers, selectedTenantId]
  );

  // Sync draft state whenever customer changes
  useEffect(() => {
    if (!selectedCustomer) return;
    const mergedFeatures: Partial<Record<FeatureKey, boolean>> = {};
    for (const f of featureCatalog) {
      mergedFeatures[f.key] = Boolean(
        selectedCustomer.moduleOverrides?.[f.key] !== undefined
          ? selectedCustomer.moduleOverrides[f.key]
          : selectedCustomer.planFeatures?.[f.key]
      );
    }
    setDraftModules(mergedFeatures);
    const nextLimits = { ...(selectedCustomer.limitOverrides || {}) };
    delete nextLimits.featurePrices;
    setDraftLimits(nextLimits);
  }, [selectedCustomer, featureCatalog]);

  const filteredCustomers = useMemo(() => {
    const q = searchQ.trim().toLowerCase();
    return customers.filter((c) => {
      const matchPlan = planFilter === 'ALL' || c.planCode.toUpperCase() === planFilter;
      const matchQ =
        !q ||
        (c.tenantName || '').toLowerCase().includes(q) ||
        (c.customerName || '').toLowerCase().includes(q) ||
        (c.customerEmail || '').toLowerCase().includes(q) ||
        (c.phone || '').toLowerCase().includes(q);
      return matchPlan && matchQ;
    });
  }, [customers, planFilter, searchQ]);

  const baseLimitsForSelected: PlanLimits = useMemo(() => {
    if (!selectedCustomer) return getPlanLimits('STANDARD', null);
    return getPlanLimits(selectedCustomer.planCode, selectedCustomer.proStoreOption);
  }, [selectedCustomer]);

  const effectiveDraftLimits: PlanLimits = useMemo(
    () => mergePlanLimits(baseLimitsForSelected, draftLimits),
    [baseLimitsForSelected, draftLimits]
  );

  // Toggle a single feature inside Standard / Pro / Premium Plan Matrix
  const handleTogglePlanFeature = async (plan: SubscriptionPlan, key: FeatureKey) => {
    const nextVal = !Boolean(plan.features?.[key]);
    const nextFeatures: PlanFeatureMap = {
      ...plan.features,
      [key]: nextVal,
    };
    const busyKey = `${plan.id}:${key}`;
    setSavingPlanKey(busyKey);
    // Optimistic update
    setPlans((prev) => prev.map((p) => (p.id === plan.id ? { ...p, features: nextFeatures } : p)));
    try {
      const res = await updateAdminPlan(plan.id, { features: nextFeatures });
      if (res?.plan) {
        setPlans((prev) => prev.map((p) => (p.id === res.plan.id ? res.plan : p)));
      }
      showToast(`${plan.name}: "${featureCatalog.find((f) => f.key === key)?.label || key}" ${nextVal ? 'enabled' : 'locked'}.`, 'success');
    } catch (err: any) {
      // Revert on failure
      setPlans((prev) => prev.map((p) => (p.id === plan.id ? plan : p)));
      showToast(err?.message || 'Failed to update plan feature', 'error');
    } finally {
      setSavingPlanKey(null);
    }
  };

  const applySingleStoreUnlimitedPreset = () => {
    if (!selectedCustomer) return;
    const allFeaturesOn: Partial<Record<FeatureKey, boolean>> = {};
    for (const f of featureCatalog) {
      allFeaturesOn[f.key] = true;
    }
    setDraftModules(allFeaturesOn);
    setDraftLimits({
      allowBranchCreation: false,
      maxBranches: 1,
      maxManagers: 0,
      maxCountersTotal: null,
      maxCountersPerBranch: null,
      maxCashiersPerBranch: null,
      maxProducts: null,
    });
    showToast('Applied "All Features + Unlimited Products (No Multi-Branch)" preset. Click Save to apply.', 'info');
  };

  const handleResetCustomerToDefaults = async () => {
    if (!selectedCustomer) return;
    setSavingClient(true);
    try {
      const res = await updateAdminCustomerModules(selectedCustomer.tenantId, {
        resetToPlanDefaults: true,
      });
      setCustomers((prev) =>
        prev.map((c) => (c.tenantId === selectedCustomer.tenantId ? { ...c, ...res.subscription } : c))
      );
      showToast(`Reset ${selectedCustomer.tenantName} to ${selectedCustomer.planName} defaults.`, 'success');
    } catch (err: any) {
      showToast(err?.message || 'Failed to reset customer access', 'error');
    } finally {
      setSavingClient(false);
    }
  };

  const handleSaveClientAccess = async () => {
    if (!selectedCustomer) return;
    setSavingClient(true);
    try {
      const moduleOverridesPayload: Partial<Record<FeatureKey, boolean | null>> = {};
      for (const f of featureCatalog) {
        const val = Boolean(draftModules[f.key]);
        const planDef = Boolean(selectedCustomer.planFeatures?.[f.key]);
        moduleOverridesPayload[f.key] = val === planDef ? null : val;
      }
      const res = await updateAdminCustomerModules(selectedCustomer.tenantId, {
        moduleOverrides: moduleOverridesPayload,
        limitOverrides: draftLimits,
      });
      setCustomers((prev) =>
        prev.map((c) => (c.tenantId === selectedCustomer.tenantId ? { ...c, ...res.subscription } : c))
      );
      showToast(`Saved custom access & limits for ${selectedCustomer.tenantName}.`, 'success');
    } catch (err: any) {
      showToast(err?.message || 'Failed to save customer access', 'error');
    } finally {
      setSavingClient(false);
    }
  };

  const handleDecideAddonRequest = async (
    tenantId: string,
    requestId: string,
    decision: 'approve' | 'reject'
  ) => {
    setDecidingRequestId(requestId);
    try {
      const res = await decideAdminAddonRequest(tenantId, requestId, decision);
      if (res?.subscription) {
        setCustomers((prev) =>
          prev.map((c) => (c.tenantId === tenantId ? { ...c, ...res.subscription } : c))
        );
      }
      showToast(res?.message || (decision === 'approve' ? 'Add-on enabled!' : 'Add-on request rejected.'), 'success');
    } catch (err: any) {
      showToast(err?.message || 'Failed to process add-on request', 'error');
    } finally {
      setDecidingRequestId(null);
    }
  };

  const updateDraftLimit = <K extends keyof PlanLimitOverrides>(key: K, value: PlanLimitOverrides[K]) => {
    setDraftLimits((prev) => {
      const next = { ...prev, [key]: value };
      if ((baseLimitsForSelected as any)[key] === value) {
        delete next[key];
      }
      return next;
    });
  };

  const toggleDraftModule = (key: FeatureKey, nextEnabled: boolean, planDefault: boolean) => {
    setDraftModules((prev) => ({ ...prev, [key]: nextEnabled }));
    setDraftLimits((prev) => {
      const nextValidity: AddonValidityMap = { ...(prev.addonValidity || {}) };
      if (nextEnabled && !planDefault) {
        if (!nextValidity[key]) {
          const nowIso = new Date().toISOString();
          nextValidity[key] = {
            months: 1,
            startDate: nowIso,
            expiryDate: computeAddonExpiryIso(nowIso, 1),
          };
        }
      } else {
        delete nextValidity[key];
      }
      const next: PlanLimitOverrides = { ...prev };
      if (Object.keys(nextValidity).length > 0) {
        next.addonValidity = nextValidity;
      } else {
        delete next.addonValidity;
      }
      return next;
    });
  };

  const updateAddonMonths = (key: FeatureKey, months: number) => {
    const safeMonths = Math.max(1, Math.min(120, Math.floor(months || 1)));
    setDraftLimits((prev) => {
      const existing = prev.addonValidity?.[key];
      const existingExpired =
        existing?.expiryDate ? new Date(existing.expiryDate).getTime() <= Date.now() : true;
      const startIso =
        existing?.startDate && !existingExpired ? existing.startDate : new Date().toISOString();
      const nextValidity: AddonValidityMap = {
        ...(prev.addonValidity || {}),
        [key]: {
          months: safeMonths,
          startDate: startIso,
          expiryDate: computeAddonExpiryIso(startIso, safeMonths),
        },
      };
      return { ...prev, addonValidity: nextValidity };
    });
  };

  return (
    <div className="pac-root">
      {/* Deep Plum Header & Mode Tabs */}
      <div className="pac-hero">
        <div>
          <h2 className="pac-hero-title">
            <Sliders size={21} />
            <span>Plan &amp; Client Access Control</span>
          </h2>
          <p className="pac-hero-sub">
            Toggle modules &amp; capacity limits per customer (e.g. Unlimited Products without Multi-Branch) or across Standard → Pro → Premium.
          </p>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
          <div className="pac-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={activeMode === 'client'}
              className={`pac-tab-btn ${activeMode === 'client' ? 'active' : ''}`}
              onClick={() => setActiveMode('client')}
            >
              <ShieldCheck size={15} />
              <span>Client Custom Access</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeMode === 'plans'}
              className={`pac-tab-btn ${activeMode === 'plans' ? 'active' : ''}`}
              onClick={() => setActiveMode('plans')}
            >
              <Crown size={15} />
              <span>Standard → Premium Matrix</span>
            </button>
          </div>
          <button
            type="button"
            onClick={loadAll}
            disabled={loading}
            className="btn"
            style={{
              background: 'rgba(255,255,255,0.16)',
              color: '#ffffff',
              border: '1px solid rgba(255,255,255,0.28)',
              padding: '0.48rem 0.85rem',
              borderRadius: '10px',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '5px',
              fontSize: '0.8rem',
              fontWeight: 700,
            }}
          >
            <RefreshCw size={14} className={loading ? 'spin' : ''} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {/* =====================================================================
          MODE 1: CLIENT CUSTOM ACCESS (FEATURES + MULTI-BRANCH / PRODUCT LIMITS)
         ===================================================================== */}
      {activeMode === 'client' && (
        <div className="pac-client-layout">
          {/* Left Panel: Client Picker */}
          <div className="pac-card">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.65rem', gap: '6px' }}>
              <span style={{ fontSize: '0.84rem', fontWeight: 800 }}>Customers ({filteredCustomers.length})</span>
              {(() => {
                const totalPending = customers.reduce((sum, c) => sum + (c.pendingAddonRequests?.length || 0), 0);
                if (totalPending === 0) return null;
                return (
                  <span style={{ fontSize: '0.68rem', fontWeight: 800, padding: '2px 8px', borderRadius: '999px', background: '#fef3c7', color: '#b45309', border: '1px solid #fcd34d' }}>
                    {totalPending} Pending Req{totalPending === 1 ? '' : 's'}
                  </span>
                );
              })()}
            </div>

            <div style={{ position: 'relative', marginBottom: '0.6rem' }}>
              <Search size={14} style={{ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)', color: '#94a3b8' }} />
              <input
                type="text"
                className="form-input"
                placeholder="Search customer..."
                value={searchQ}
                onChange={(e) => setSearchQ(e.target.value)}
                style={{ paddingLeft: '31px', fontSize: '0.8rem' }}
              />
            </div>

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px' }}>
              {(['ALL', 'STANDARD', 'PRO', 'PREMIUM'] as const).map((pCode) => {
                const active = planFilter === pCode;
                return (
                  <button
                    key={pCode}
                    type="button"
                    onClick={() => setPlanFilter(pCode)}
                    style={{
                      padding: '3px 9px',
                      borderRadius: '999px',
                      fontSize: '0.7rem',
                      fontWeight: 700,
                      border: active ? 'none' : '1px solid #e2d8e3',
                      background: active ? '#3b1e36' : '#ffffff',
                      color: active ? '#ffffff' : '#475569',
                      cursor: 'pointer',
                    }}
                  >
                    {pCode === 'ALL' ? 'All' : pCode.charAt(0) + pCode.slice(1).toLowerCase()}
                  </button>
                );
              })}
            </div>

            <div className="pac-client-list">
              {filteredCustomers.map((c) => {
                const isSel = c.tenantId === selectedTenantId;
                const modCnt = Object.keys(c.moduleOverrides || {}).length;
                const limCnt = Object.keys(c.limitOverrides || {}).length;
                const customCnt = modCnt + limCnt;
                const pendingCnt = (c.pendingAddonRequests || []).length;
                return (
                  <button
                    key={c.tenantId}
                    type="button"
                    className={`pac-client-item ${isSel ? 'active' : ''}`}
                    onClick={() => setSelectedTenantId(c.tenantId)}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px' }}>
                      <span style={{ fontWeight: 800, fontSize: '0.84rem', color: '#1f1620', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {c.tenantName || c.tenantId}
                      </span>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexShrink: 0 }}>
                        {pendingCnt > 0 && (
                          <span style={{ fontSize: '0.64rem', fontWeight: 800, padding: '1px 6px', borderRadius: '999px', background: '#fef3c7', color: '#b45309', border: '1px solid #f59e0b' }}>
                            {pendingCnt} Pending
                          </span>
                        )}
                        {customCnt > 0 && (
                          <span style={{ fontSize: '0.65rem', fontWeight: 800, padding: '1px 6px', borderRadius: '999px', background: '#f3e8ff', color: '#6b21a8' }}>
                            {customCnt} Custom
                          </span>
                        )}
                      </div>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                      <span style={{ ...planPillStyle(c.planCode), fontSize: '0.67rem', fontWeight: 700, padding: '1px 7px', borderRadius: '999px' }}>
                        {c.planName}{c.planCode === 'PRO' && c.proStoreOption ? ` (${c.proStoreOption}S)` : ''}
                      </span>
                      <span style={{ fontSize: '0.71rem', color: '#64748b' }}>
                        {c.customerName}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Right Panel: Selected Client Access & Capacity Overrides */}
          {selectedCustomer ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              {/* Summary & Presets */}
              <div className="pac-card" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                    <h3 style={{ margin: 0, fontSize: '1.12rem', fontWeight: 800 }}>{selectedCustomer.tenantName}</h3>
                    <span style={{ ...planPillStyle(selectedCustomer.planCode), padding: '3px 10px', borderRadius: '999px', fontSize: '0.72rem', fontWeight: 800 }}>
                      {selectedCustomer.planName}{selectedCustomer.planCode === 'PRO' && selectedCustomer.proStoreOption ? ` (${selectedCustomer.proStoreOption} Stores)` : ''}
                    </span>
                  </div>
                  <div style={{ fontSize: '0.77rem', color: '#64748b', marginTop: '3px' }}>
                    Owner: {selectedCustomer.customerName} • Status: <strong style={{ textTransform: 'capitalize' }}>{selectedCustomer.effectiveStatus}</strong>
                  </div>
                </div>

                <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    onClick={applySingleStoreUnlimitedPreset}
                    className="btn"
                    style={{
                      background: '#faf5ff',
                      color: '#6b21a8',
                      border: '1px solid #d8b4fe',
                      fontSize: '0.76rem',
                      fontWeight: 700,
                      padding: '0.45rem 0.78rem',
                      borderRadius: '9px',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '5px',
                    }}
                  >
                    <Sparkles size={14} />
                    <span>Unlimited Products Only (No Multi-Branch)</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleResetCustomerToDefaults}
                    disabled={savingClient}
                    className="btn btn-secondary"
                    style={{ fontSize: '0.76rem', fontWeight: 700, padding: '0.45rem 0.75rem', borderRadius: '9px', display: 'inline-flex', alignItems: 'center', gap: '5px' }}
                  >
                    <RotateCcw size={13} />
                    <span>Reset Plan Defaults</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleSaveClientAccess}
                    disabled={savingClient}
                    className="btn btn-primary"
                    style={{ background: '#3b1e36', border: 'none', fontSize: '0.8rem', fontWeight: 800, padding: '0.48rem 1rem', borderRadius: '9px', display: 'inline-flex', alignItems: 'center', gap: '5px' }}
                  >
                    <Check size={15} />
                    <span>{savingClient ? 'Saving...' : 'Save Access'}</span>
                  </button>
                </div>
              </div>

              {/* Pending Add-on Feature Requests for this Customer */}
              {(selectedCustomer.pendingAddonRequests || []).length > 0 && (
                <div
                  className="pac-card"
                  style={{
                    background: '#fffbeb',
                    border: '1.5px solid #fcd34d',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '0.75rem',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                      <Clock size={18} color="#b45309" />
                      <h4 style={{ margin: 0, fontSize: '0.95rem', fontWeight: 800, color: '#92400e' }}>
                        Pending Add-on Feature Requests ({selectedCustomer.pendingAddonRequests!.length})
                      </h4>
                    </div>
                    <span style={{ fontSize: '0.74rem', fontWeight: 700, color: '#b45309' }}>
                      Accept to enable immediately for this client
                    </span>
                  </div>

                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
                    {selectedCustomer.pendingAddonRequests!.map((req) => {
                      const busy = decidingRequestId === req.id;
                      return (
                        <div
                          key={req.id}
                          style={{
                            background: '#ffffff',
                            border: '1px solid #fde68a',
                            borderRadius: '11px',
                            padding: '0.8rem 0.95rem',
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            flexWrap: 'wrap',
                            gap: '0.75rem',
                          }}
                        >
                          <div style={{ minWidth: '220px', flex: 1 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
                              <span style={{ fontWeight: 800, fontSize: '0.88rem', color: '#0f172a' }}>
                                {req.featureLabel}
                              </span>
                              <span style={{ fontSize: '0.7rem', fontWeight: 800, padding: '2px 8px', borderRadius: '999px', background: '#fef3c7', color: '#b45309' }}>
                                {req.billingCycle.toUpperCase()} • {fmtINR(req.amountMinor)}
                              </span>
                            </div>
                            <div style={{ fontSize: '0.75rem', color: '#64748b', marginTop: '3px' }}>
                              Requested by <strong>{req.requestedByName || 'Business Owner'}</strong> on{' '}
                              {new Date(req.requestedAt).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })}
                              {req.paymentRef ? ` • TXN/UTR: ${req.paymentRef}` : ''}
                            </div>
                            {req.notes && (
                              <div style={{ fontSize: '0.75rem', color: '#475569', marginTop: '3px', fontStyle: 'italic' }}>
                                &ldquo;{req.notes}&rdquo;
                              </div>
                            )}
                          </div>

                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexShrink: 0 }}>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => handleDecideAddonRequest(selectedCustomer.tenantId, req.id, 'approve')}
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '5px',
                                padding: '0.48rem 0.9rem',
                                borderRadius: '8px',
                                border: 'none',
                                background: '#059669',
                                color: '#ffffff',
                                fontSize: '0.78rem',
                                fontWeight: 700,
                                cursor: busy ? 'not-allowed' : 'pointer',
                                opacity: busy ? 0.6 : 1,
                              }}
                            >
                              <Check size={14} />
                              <span>{busy ? 'Processing...' : 'Accept & Enable'}</span>
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => handleDecideAddonRequest(selectedCustomer.tenantId, req.id, 'reject')}
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '5px',
                                padding: '0.48rem 0.85rem',
                                borderRadius: '8px',
                                border: '1px solid #fecaca',
                                background: '#fef2f2',
                                color: '#dc2626',
                                fontSize: '0.78rem',
                                fontWeight: 700,
                                cursor: busy ? 'not-allowed' : 'pointer',
                                opacity: busy ? 0.6 : 1,
                              }}
                            >
                              <XCircle size={14} />
                              <span>Reject</span>
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Capacity & Multi-Branch Overrides */}
              <div className="pac-card">
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '0.85rem' }}>
                  <Building2 size={17} color="#3b1e36" />
                  <h4 style={{ margin: 0, fontSize: '0.95rem', fontWeight: 800 }}>Branch, Product DB &amp; Staff Capacity</h4>
                </div>

                <div className="pac-limit-grid">
                  {/* Multi-Branch Toggle */}
                  <div className="pac-limit-tile">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
                      <div>
                        <div style={{ fontWeight: 800, fontSize: '0.84rem' }}>Multi-Branch Access</div>
                        <div style={{ fontSize: '0.72rem', color: '#64748b' }}>Allow creating branches &amp; managers</div>
                      </div>
                      <button
                        type="button"
                        className={`pac-switch ${effectiveDraftLimits.allowBranchCreation ? 'on' : ''}`}
                        onClick={() => {
                          const next = !effectiveDraftLimits.allowBranchCreation;
                          setDraftLimits((prev) => ({
                            ...prev,
                            allowBranchCreation: next,
                            maxBranches: next ? baseLimitsForSelected.maxBranches : 1,
                            maxManagers: next ? baseLimitsForSelected.maxManagers : 0,
                          }));
                        }}
                        aria-pressed={effectiveDraftLimits.allowBranchCreation}
                        aria-label="Toggle Multi-Branch Access"
                      >
                        <span className="pac-switch-thumb" />
                      </button>
                    </div>
                    <div style={{ fontSize: '0.73rem', fontWeight: 700, color: effectiveDraftLimits.allowBranchCreation ? '#15803d' : '#b45309' }}>
                      {effectiveDraftLimits.allowBranchCreation ? 'Enabled (Multi-Store)' : 'Disabled (Single Branch Only)'}
                    </div>
                  </div>

                  {/* Unlimited Products Toggle */}
                  <div className="pac-limit-tile">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
                      <div>
                        <div style={{ fontWeight: 800, fontSize: '0.84rem' }}>Unlimited Products DB</div>
                        <div style={{ fontSize: '0.72rem', color: '#64748b' }}>Import &amp; store unlimited products</div>
                      </div>
                      <button
                        type="button"
                        className={`pac-switch ${effectiveDraftLimits.maxProducts === null ? 'on' : ''}`}
                        onClick={() =>
                          updateDraftLimit('maxProducts', effectiveDraftLimits.maxProducts === null ? 3000 : null)
                        }
                        aria-pressed={effectiveDraftLimits.maxProducts === null}
                        aria-label="Toggle Unlimited Products DB"
                      >
                        <span className="pac-switch-thumb" />
                      </button>
                    </div>
                    {effectiveDraftLimits.maxProducts !== null ? (
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                        <Package size={14} color="#64748b" />
                        <input
                          type="number"
                          min={100}
                          className="form-input"
                          value={effectiveDraftLimits.maxProducts}
                          onChange={(e) => updateDraftLimit('maxProducts', Math.max(1, Number(e.target.value || 3000)))}
                          style={{ padding: '0.28rem 0.5rem', fontSize: '0.8rem' }}
                        />
                      </div>
                    ) : (
                      <div style={{ fontSize: '0.73rem', fontWeight: 700, color: '#6b21a8' }}>Unlimited Products Enabled</div>
                    )}
                  </div>

                  {/* Max Branches */}
                  <div className="pac-limit-tile" style={{ opacity: effectiveDraftLimits.allowBranchCreation ? 1 : 0.65 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
                      <div>
                        <div style={{ fontWeight: 800, fontSize: '0.84rem' }}>Branches Limit</div>
                        <div style={{ fontSize: '0.72rem', color: '#64748b' }}>
                          {effectiveDraftLimits.maxBranches === null ? 'Unlimited branches' : `Up to ${effectiveDraftLimits.maxBranches} branch(es)`}
                        </div>
                      </div>
                      {effectiveDraftLimits.allowBranchCreation && (
                        <button
                          type="button"
                          className={`pac-switch ${effectiveDraftLimits.maxBranches === null ? 'on' : ''}`}
                          onClick={() =>
                            updateDraftLimit('maxBranches', effectiveDraftLimits.maxBranches === null ? 3 : null)
                          }
                          aria-pressed={effectiveDraftLimits.maxBranches === null}
                          aria-label="Toggle Unlimited Branches"
                        >
                          <span className="pac-switch-thumb" />
                        </button>
                      )}
                    </div>
                    {effectiveDraftLimits.maxBranches !== null && (
                      <input
                        type="number"
                        min={1}
                        disabled={!effectiveDraftLimits.allowBranchCreation}
                        className="form-input"
                        value={effectiveDraftLimits.maxBranches}
                        onChange={(e) => updateDraftLimit('maxBranches', Math.max(1, Number(e.target.value || 1)))}
                        style={{ padding: '0.28rem 0.5rem', fontSize: '0.8rem' }}
                      />
                    )}
                  </div>

                  {/* Max Store Managers */}
                  <div className="pac-limit-tile">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
                      <div>
                        <div style={{ fontWeight: 800, fontSize: '0.84rem' }}>Store Managers</div>
                        <div style={{ fontSize: '0.72rem', color: '#64748b' }}>
                          {effectiveDraftLimits.maxManagers === null
                            ? 'Unlimited managers'
                            : effectiveDraftLimits.maxManagers === 0
                            ? 'Disabled (0 managers)'
                            : `Up to ${effectiveDraftLimits.maxManagers} managers`}
                        </div>
                      </div>
                      <button
                        type="button"
                        className={`pac-switch ${effectiveDraftLimits.maxManagers === null ? 'on' : ''}`}
                        onClick={() =>
                          updateDraftLimit('maxManagers', effectiveDraftLimits.maxManagers === null ? 3 : null)
                        }
                        aria-pressed={effectiveDraftLimits.maxManagers === null}
                        aria-label="Toggle Unlimited Store Managers"
                      >
                        <span className="pac-switch-thumb" />
                      </button>
                    </div>
                    {effectiveDraftLimits.maxManagers !== null && (
                      <input
                        type="number"
                        min={0}
                        className="form-input"
                        value={effectiveDraftLimits.maxManagers}
                        onChange={(e) => updateDraftLimit('maxManagers', Math.max(0, Number(e.target.value || 0)))}
                        style={{ padding: '0.28rem 0.5rem', fontSize: '0.8rem' }}
                      />
                    )}
                  </div>

                  {/* Cashiers per Branch */}
                  <div className="pac-limit-tile">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
                      <div>
                        <div style={{ fontWeight: 800, fontSize: '0.84rem' }}>Cashiers / Branch</div>
                        <div style={{ fontSize: '0.72rem', color: '#64748b' }}>
                          {effectiveDraftLimits.maxCashiersPerBranch === null
                            ? 'Unlimited cashiers'
                            : `Up to ${effectiveDraftLimits.maxCashiersPerBranch} / branch`}
                        </div>
                      </div>
                      <button
                        type="button"
                        className={`pac-switch ${effectiveDraftLimits.maxCashiersPerBranch === null ? 'on' : ''}`}
                        onClick={() =>
                          updateDraftLimit(
                            'maxCashiersPerBranch',
                            effectiveDraftLimits.maxCashiersPerBranch === null ? 5 : null
                          )
                        }
                        aria-pressed={effectiveDraftLimits.maxCashiersPerBranch === null}
                        aria-label="Toggle Unlimited Cashiers"
                      >
                        <span className="pac-switch-thumb" />
                      </button>
                    </div>
                    {effectiveDraftLimits.maxCashiersPerBranch !== null && (
                      <input
                        type="number"
                        min={1}
                        className="form-input"
                        value={effectiveDraftLimits.maxCashiersPerBranch}
                        onChange={(e) => updateDraftLimit('maxCashiersPerBranch', Math.max(1, Number(e.target.value || 1)))}
                        style={{ padding: '0.28rem 0.5rem', fontSize: '0.8rem' }}
                      />
                    )}
                  </div>

                  {/* Counters / Branch */}
                  <div className="pac-limit-tile">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
                      <div>
                        <div style={{ fontWeight: 800, fontSize: '0.84rem' }}>Counters / Branch</div>
                        <div style={{ fontSize: '0.72rem', color: '#64748b' }}>
                          {effectiveDraftLimits.maxCountersPerBranch === null && effectiveDraftLimits.maxCountersTotal === null
                            ? 'Unlimited counters'
                            : effectiveDraftLimits.maxCountersTotal !== null
                            ? `Max ${effectiveDraftLimits.maxCountersTotal} total`
                            : `Up to ${effectiveDraftLimits.maxCountersPerBranch} / branch`}
                        </div>
                      </div>
                      <button
                        type="button"
                        className={`pac-switch ${effectiveDraftLimits.maxCountersPerBranch === null && effectiveDraftLimits.maxCountersTotal === null ? 'on' : ''}`}
                        onClick={() => {
                          const isUnlim =
                            effectiveDraftLimits.maxCountersPerBranch === null &&
                            effectiveDraftLimits.maxCountersTotal === null;
                          setDraftLimits((prev) => ({
                            ...prev,
                            maxCountersTotal: null,
                            maxCountersPerBranch: isUnlim ? 5 : null,
                          }));
                        }}
                        aria-label="Toggle Unlimited Counters"
                      >
                        <span className="pac-switch-thumb" />
                      </button>
                    </div>
                    {(effectiveDraftLimits.maxCountersPerBranch !== null || effectiveDraftLimits.maxCountersTotal !== null) && (
                      <input
                        type="number"
                        min={1}
                        className="form-input"
                        value={effectiveDraftLimits.maxCountersTotal ?? effectiveDraftLimits.maxCountersPerBranch ?? 3}
                        onChange={(e) => {
                          const n = Math.max(1, Number(e.target.value || 1));
                          setDraftLimits((prev) => ({
                            ...prev,
                            maxCountersTotal: null,
                            maxCountersPerBranch: n,
                          }));
                        }}
                        style={{ padding: '0.28rem 0.5rem', fontSize: '0.8rem' }}
                      />
                    )}
                  </div>
                </div>
              </div>

              {/* Per-Client Feature Toggles */}
              <div className="pac-card">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem', marginBottom: '0.9rem' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                    <Layers size={17} color="#3b1e36" />
                    <h4 style={{ margin: 0, fontSize: '0.95rem', fontWeight: 800 }}>
                      Feature &amp; Module Toggles ({Object.values(draftModules).filter(Boolean).length}/{featureCatalog.length} enabled)
                    </h4>
                  </div>
                  <div style={{ display: 'flex', gap: '0.45rem' }}>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      style={{ fontSize: '0.73rem', padding: '0.3rem 0.65rem' }}
                      onClick={() => {
                        const allOn: Partial<Record<FeatureKey, boolean>> = {};
                        for (const f of featureCatalog) allOn[f.key] = true;
                        setDraftModules(allOn);
                      }}
                    >
                      Enable All Features
                    </button>
                  </div>
                </div>

                {CATEGORIES.map((cat) => {
                  const catFeatures = featureCatalog.filter((f) => f.category === cat);
                  if (catFeatures.length === 0) return null;
                  return (
                    <div key={cat} style={{ marginBottom: '1rem' }}>
                      <div style={{ fontSize: '0.72rem', fontWeight: 800, textTransform: 'uppercase', letterSpacing: '0.05em', color: '#64748b', marginBottom: '0.45rem' }}>
                        {cat}
                      </div>
                      <div className="pac-feature-grid">
                        {catFeatures.map((f) => {
                          const enabled = Boolean(draftModules[f.key]);
                          const planDefault = Boolean(selectedCustomer.planFeatures?.[f.key]);
                          const isOverride = enabled !== planDefault;
                          const pendingFeatureReq = (selectedCustomer.pendingAddonRequests || []).find((r) => r.featureKey === f.key && r.status === 'pending');
                          const validity = draftLimits.addonValidity?.[f.key];
                          const isAddonExpired = Boolean(
                            validity?.expiryDate && new Date(validity.expiryDate).getTime() <= Date.now()
                          );
                          return (
                            <div
                              key={f.key}
                              className={`pac-feature-tile ${isOverride ? 'override' : ''}`}
                              style={pendingFeatureReq ? { borderColor: '#f59e0b', background: '#fffbeb' } : undefined}
                            >
                              <div className="pac-feature-tile-top">
                                <div style={{ minWidth: 0 }}>
                                  <div style={{ fontWeight: 700, fontSize: '0.82rem', display: 'flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap' }}>
                                    <span>{f.label}</span>
                                    {pendingFeatureReq && (
                                      <span style={{ fontSize: '0.62rem', fontWeight: 800, padding: '1px 6px', borderRadius: '999px', background: '#fef3c7', color: '#b45309', border: '1px solid #f59e0b' }}>
                                        Pending Request
                                      </span>
                                    )}
                                    {isOverride && (
                                      <span style={{ fontSize: '0.62rem', fontWeight: 800, padding: '1px 5px', borderRadius: '999px', background: '#f3e8ff', color: '#6b21a8' }}>
                                        Override
                                      </span>
                                    )}
                                  </div>
                                  <div style={{ fontSize: '0.7rem', color: '#64748b', marginTop: '2px' }}>
                                    Plan default: {planDefault ? 'On' : 'Off'}
                                  </div>
                                </div>
                                <button
                                  type="button"
                                  className={`pac-switch ${enabled ? 'on' : ''}`}
                                  onClick={() => toggleDraftModule(f.key, !enabled, planDefault)}
                                  aria-pressed={enabled}
                                  aria-label={`Toggle ${f.label}`}
                                >
                                  <span className="pac-switch-thumb" />
                                </button>
                              </div>

                              {enabled && !planDefault && (
                                <div
                                  style={{
                                    marginTop: '0.5rem',
                                    paddingTop: '0.45rem',
                                    borderTop: '1px dashed #e2e8f0',
                                    display: 'flex',
                                    alignItems: 'center',
                                    justifyContent: 'space-between',
                                    gap: '0.45rem',
                                    flexWrap: 'wrap',
                                  }}
                                >
                                  <label
                                    style={{
                                      display: 'inline-flex',
                                      alignItems: 'center',
                                      gap: '0.35rem',
                                      fontSize: '0.71rem',
                                      fontWeight: 700,
                                      color: '#475569',
                                    }}
                                  >
                                    <span>Months</span>
                                    <input
                                      type="number"
                                      min={1}
                                      max={120}
                                      value={validity?.months ?? 1}
                                      onChange={(e) => updateAddonMonths(f.key, Number(e.target.value || 1))}
                                      aria-label={`${f.label} add-on months`}
                                      style={{
                                        width: '52px',
                                        padding: '2px 6px',
                                        borderRadius: '6px',
                                        border: '1px solid #cbd5e1',
                                        fontSize: '0.74rem',
                                        fontWeight: 700,
                                        color: '#0f172a',
                                      }}
                                    />
                                  </label>
                                  <span
                                    style={{
                                      fontSize: '0.68rem',
                                      fontWeight: 700,
                                      padding: '2px 7px',
                                      borderRadius: '999px',
                                      background: isAddonExpired ? '#fee2e2' : '#ecfdf5',
                                      color: isAddonExpired ? '#b91c1c' : '#047857',
                                      border: `1px solid ${isAddonExpired ? '#fecaca' : '#a7f3d0'}`,
                                    }}
                                  >
                                    {validity?.expiryDate
                                      ? `${isAddonExpired ? 'Expired' : 'Exp'}: ${new Date(validity.expiryDate).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })}`
                                      : 'Set months'}
                                  </span>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : (
            <div className="pac-card" style={{ padding: '2.5rem', textAlign: 'center', color: '#64748b' }}>
              Select a customer from the left to customize their feature &amp; capacity access.
            </div>
          )}
        </div>
      )}

      {/* =====================================================================
          MODE 2: PLAN MATRIX TOGGLES (STANDARD -> PRO -> PREMIUM)
         ===================================================================== */}
      {activeMode === 'plans' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          {/* Tier Header Cards */}
          <div className="pac-tier-grid">
            {orderedPlans.map((p) => {
              const code = p.code.toUpperCase();
              const lim = getPlanLimits(code, 3);
              const enabledCnt = featureCatalog.filter((f) => Boolean(p.features?.[f.key])).length;
              return (
                <div key={p.id} className={`pac-tier-card ${code === 'PRO' ? 'pro' : code === 'PREMIUM' ? 'premium' : ''}`}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span style={{ ...planPillStyle(code), padding: '3px 10px', borderRadius: '999px', fontSize: '0.72rem', fontWeight: 800 }}>
                      {p.name} ({code})
                    </span>
                    <span style={{ fontSize: '0.76rem', fontWeight: 800, color: '#3b1e36' }}>
                      {enabledCnt}/{featureCatalog.length} features
                    </span>
                  </div>
                  <div style={{ fontSize: '1.25rem', fontWeight: 900, color: '#1f1620' }}>
                    {fmtINR(p.monthlyPriceMinor)}
                    <span style={{ fontSize: '0.76rem', fontWeight: 600, color: '#64748b' }}>/mo</span>
                  </div>
                  <div style={{ fontSize: '0.74rem', color: '#475569', lineHeight: 1.45 }}>
                    {code === 'STANDARD' && '1 Branch • 0 Managers • Max 3 Counters • 3,000 Products'}
                    {code === 'PRO' && '3 or 5 Branches & Managers • 5 or 7 Counters/Br • 5 Cashiers/Br • 15,000 Products'}
                    {code === 'PREMIUM' && `Unlimited Branches, Managers, Counters, Cashiers & Products (${lim.maxProducts === null ? 'Unlimited' : lim.maxProducts})`}
                  </div>
                </div>
              );
            })}
          </div>

          {/* Interactive Toggle Matrix */}
          <div className="pac-card" style={{ padding: 0, overflow: 'hidden' }}>
            <div style={{ overflowX: 'auto' }}>
              <table className="pac-matrix-table">
                <thead>
                  <tr>
                    <th style={{ minWidth: '280px' }}>Feature / Permission</th>
                    {orderedPlans.map((p) => (
                      <th key={p.id} style={{ textAlign: 'center', width: '130px' }}>
                        <div>{p.name}</div>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {CATEGORIES.map((cat) => {
                    const catFeatures = featureCatalog.filter((f) => f.category === cat);
                    if (catFeatures.length === 0) return null;
                    return (
                      <React.Fragment key={cat}>
                        <tr className="pac-cat-row">
                          <td colSpan={1 + orderedPlans.length}>{cat}</td>
                        </tr>
                        {catFeatures.map((f) => (
                          <tr key={f.key}>
                            <td>
                              <div style={{ fontWeight: 700, fontSize: '0.84rem', color: '#1f1620' }}>{f.label}</div>
                              <div style={{ fontSize: '0.73rem', color: '#64748b' }}>{f.description}</div>
                            </td>
                            {orderedPlans.map((p) => {
                              const on = Boolean(p.features?.[f.key]);
                              const busy = savingPlanKey === `${p.id}:${f.key}`;
                              return (
                                <td key={p.id} style={{ textAlign: 'center' }}>
                                  <button
                                    type="button"
                                    disabled={busy}
                                    className={`pac-switch ${on ? 'on' : ''}`}
                                    onClick={() => handleTogglePlanFeature(p, f.key)}
                                    aria-pressed={on}
                                    aria-label={`Toggle ${f.label} for ${p.name}`}
                                  >
                                    <span className="pac-switch-thumb" />
                                  </button>
                                </td>
                              );
                            })}
                          </tr>
                        ))}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
