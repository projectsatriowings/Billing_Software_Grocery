// client/src/components/settings/ModuleManagementView.tsx
import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
  Users,
  CheckCircle2,
  Sliders,
  AlertTriangle,
  Search,
  RefreshCw,
  Crown,
  Eye,
  Edit3,
  Check,
  XCircle,
  RotateCcw,
  ShieldCheck,
  GitCompare,
  Layers,
  Lock,
  UserCog,
  X,
} from 'lucide-react';
import {
  fetchAdminSubscriptions,
  fetchAdminPlans,
  updateAdminPlan,
  updateAdminCustomerModules,
  fetchAdminCustomerRoleModules,
  updateAdminCustomerRoleModules,
  type AdminCustomerSubscriptionRow,
  type FeatureKey,
  type PlanFeatureMap,
  type PlanFeatureMeta,
  type SubscriptionPlan,
} from '../../api.ts';
import { PLAN_FEATURES } from '../../../../shared/plans.ts';
import { APP_MODULES, DEFAULT_ROLE_MODULE_ACCESS, type RoleModuleAccessConfig } from '../../../../shared/modules.ts';
import { Tooltip } from '../common/Tooltip';
import './ModuleManagementView.css';

interface ModuleManagementViewProps {
  onModuleAccessUpdated?: (newConfig: RoleModuleAccessConfig) => void;
  onNavigateTab?: (tab: string) => void;
  onSelectSettingsTab?: (tab: string) => void;
  showToast?: (msg: string, type?: 'success' | 'error' | 'info' | 'warning') => void;
}

const fmtINR = (minor: number = 0) =>
  '₹' + (Number(minor || 0) / 100).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 });

const fmtDate = (iso?: string | null) => {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
};

function planBadgeStyle(code: string): React.CSSProperties {
  const c = String(code || '').toUpperCase();
  if (c === 'PREMIUM') return { background: '#f3e8ff', color: '#6b21a8', border: '1px solid #e9d5ff' };
  if (c === 'PRO') return { background: '#ede9fe', color: '#5b21b6', border: '1px solid #ddd6fe' };
  return { background: '#e0f2fe', color: '#0369a1', border: '1px solid #bae6fd' };
}

function statusBadgeStyle(status: string): React.CSSProperties {
  const s = String(status || '').toLowerCase();
  if (s === 'active') return { background: '#dcfce7', color: '#15803d', border: '1px solid #bbf7d0' };
  if (s === 'trial') return { background: '#dbeafe', color: '#1d4ed8', border: '1px solid #bfdbfe' };
  if (s === 'new') return { background: '#f3e8ff', color: '#7e22ce', border: '1px solid #e9d5ff' };
  if (s === 'expired') return { background: '#fee2e2', color: '#b91c1c', border: '1px solid #fecaca' };
  if (s === 'suspended' || s === 'cancelled') return { background: '#fef3c7', color: '#92400e', border: '1px solid #fde68a' };
  return { background: '#f1f5f9', color: '#475569', border: '1px solid #e2e8f0' };
}

function paymentBadgeStyle(status: string): React.CSSProperties {
  const s = String(status || '').toLowerCase();
  if (s === 'paid') return { background: '#dcfce7', color: '#15803d', border: '1px solid #bbf7d0' };
  if (s === 'pending') return { background: '#fef3c7', color: '#b45309', border: '1px solid #fde68a' };
  if (s === 'failed') return { background: '#fee2e2', color: '#b91c1c', border: '1px solid #fecaca' };
  if (s === 'refunded') return { background: '#e0e7ff', color: '#3730a3', border: '1px solid #c7d2fe' };
  if (s === 'trial') return { background: '#eff6ff', color: '#1d4ed8', border: '1px solid #bfdbfe' };
  return { background: '#f1f5f9', color: '#475569', border: '1px solid #e2e8f0' };
}

export const ModuleManagementView: React.FC<ModuleManagementViewProps> = ({
  showToast = (msg: string) => alert(msg),
}) => {
  const showToastRef = useRef(showToast);
  showToastRef.current = showToast;

  const [activeSubTab, setActiveSubTab] = useState<'customers' | 'plan_features' | 'comparison'>('customers');
  const [loading, setLoading] = useState(true);
  const [customers, setCustomers] = useState<AdminCustomerSubscriptionRow[]>([]);
  const [plans, setPlans] = useState<SubscriptionPlan[]>([]);
  const [featureCatalog, setFeatureCatalog] = useState<PlanFeatureMeta[]>(PLAN_FEATURES);

  // Filters
  const [searchQ, setSearchQ] = useState('');
  const [planFilter, setPlanFilter] = useState('ALL');
  const [statusFilter, setStatusFilter] = useState('all');
  const [paymentFilter, setPaymentFilter] = useState('all');

  // Individual Customer Module Configuration Dialog state
  const [managingCustomer, setManagingCustomer] = useState<AdminCustomerSubscriptionRow | null>(null);
  const [viewingModulesCustomer, setViewingModulesCustomer] = useState<AdminCustomerSubscriptionRow | null>(null);
  const [draftCustomerModules, setDraftCustomerModules] = useState<Partial<Record<FeatureKey, boolean>>>({});
  const [savingCustomerModules, setSavingCustomerModules] = useState(false);

  // Separate Admin & Store Manager Role Module Access state (strictly separate from Subscription Modules)
  const [roleModalCustomer, setRoleModalCustomer] = useState<AdminCustomerSubscriptionRow | null>(null);
  const [roleAccessDraft, setRoleAccessDraft] = useState<RoleModuleAccessConfig>(DEFAULT_ROLE_MODULE_ACCESS);
  const [loadingRoleAccess, setLoadingRoleAccess] = useState(false);
  const [savingRoleAccess, setSavingRoleAccess] = useState(false);

  // Plan Features inline editable drafts (keyed by plan.id)
  const [planDrafts, setPlanDrafts] = useState<Record<string, PlanFeatureMap>>({});
  const [savingPlanId, setSavingPlanId] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [subsRes, plansRes] = await Promise.all([
        fetchAdminSubscriptions(),
        fetchAdminPlans(),
      ]);
      const nextSubs = subsRes.subscriptions || [];
      const nextPlans = plansRes.plans || [];
      setCustomers(nextSubs);
      setPlans(nextPlans);
      if (subsRes.featureCatalog || plansRes.featureCatalog) {
        setFeatureCatalog(subsRes.featureCatalog || plansRes.featureCatalog);
      }
      const nextDrafts: Record<string, PlanFeatureMap> = {};
      for (const p of nextPlans) {
        nextDrafts[p.id] = { ...p.features };
      }
      setPlanDrafts(nextDrafts);
    } catch (err: any) {
      showToastRef.current(err?.message || 'Failed to load module management data', 'error');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  // Summary metrics
  const summaryStats = useMemo(() => {
    const total = customers.length;
    const active = customers.filter((c) => c.effectiveStatus === 'active').length;
    const withOverrides = customers.filter((c) => Object.keys(c.moduleOverrides || {}).length > 0).length;
    const restricted = customers.filter((c) => !c.isActive).length;
    return { total, active, withOverrides, restricted };
  }, [customers]);

  // Filtered customers table
  const filteredCustomers = useMemo(() => {
    const q = searchQ.trim().toLowerCase();
    return customers.filter((c) => {
      const matchesQ =
        !q ||
        (c.tenantName || '').toLowerCase().includes(q) ||
        (c.customerName || '').toLowerCase().includes(q) ||
        (c.customerEmail || '').toLowerCase().includes(q) ||
        (c.phone || '').toLowerCase().includes(q);
      const matchesPlan = planFilter === 'ALL' || c.planCode === planFilter;
      const matchesStatus = statusFilter === 'all' || c.effectiveStatus === statusFilter;
      const matchesPayment = paymentFilter === 'all' || c.paymentStatus === paymentFilter;
      return matchesQ && matchesPlan && matchesStatus && matchesPayment;
    });
  }, [customers, searchQ, planFilter, statusFilter, paymentFilter]);

  const openManageDialog = (cust: AdminCustomerSubscriptionRow) => {
    setManagingCustomer(cust);
    const initialDraft: Partial<Record<FeatureKey, boolean>> = {};
    for (const f of featureCatalog) {
      const overrideVal = cust.moduleOverrides?.[f.key];
      const planVal = Boolean(cust.planFeatures?.[f.key]);
      initialDraft[f.key] = overrideVal !== undefined ? Boolean(overrideVal) : planVal;
    }
    setDraftCustomerModules(initialDraft);
  };

  const handleSaveCustomerModules = async () => {
    if (!managingCustomer) return;
    setSavingCustomerModules(true);
    try {
      const overridesPayload: Partial<Record<FeatureKey, boolean | null>> = {};
      for (const f of featureCatalog) {
        const chosen = Boolean(draftCustomerModules[f.key]);
        const planDefault = Boolean(managingCustomer.planFeatures?.[f.key]);
        overridesPayload[f.key] = chosen === planDefault ? null : chosen;
      }
      const res = await updateAdminCustomerModules(managingCustomer.tenantId, {
        moduleOverrides: overridesPayload,
      });
      showToastRef.current(res.message || `Updated module access for ${managingCustomer.tenantName}`, 'success');
      setManagingCustomer(null);
      await loadData();
    } catch (err: any) {
      showToastRef.current(err?.message || 'Failed to save customer module access', 'error');
    } finally {
      setSavingCustomerModules(false);
    }
  };

  const handleResetCustomerToDefaults = async () => {
    if (!managingCustomer) return;
    setSavingCustomerModules(true);
    try {
      await updateAdminCustomerModules(managingCustomer.tenantId, {
        resetToPlanDefaults: true,
      });
      showToastRef.current(
        `Reset ${managingCustomer.tenantName} to ${managingCustomer.planName} plan defaults`,
        'success'
      );
      setManagingCustomer(null);
      await loadData();
    } catch (err: any) {
      showToastRef.current(err?.message || 'Failed to reset customer modules', 'error');
    } finally {
      setSavingCustomerModules(false);
    }
  };

  const handleTogglePlanFeature = (planId: string, key: FeatureKey) => {
    setPlanDrafts((prev) => {
      const curr = prev[planId] || ({} as PlanFeatureMap);
      return {
        ...prev,
        [planId]: {
          ...curr,
          [key]: !curr[key],
        },
      };
    });
  };

  const handleSavePlanDefaults = async (plan: SubscriptionPlan) => {
    const draft = planDrafts[plan.id];
    if (!draft) return;
    setSavingPlanId(plan.id);
    try {
      await updateAdminPlan(plan.id, { features: draft });
      showToastRef.current(
        `Updated default module permissions for ${plan.name} plan (existing customer overrides preserved)`,
        'success'
      );
      await loadData();
    } catch (err: any) {
      showToastRef.current(err?.message || `Failed to update ${plan.name} plan defaults`, 'error');
    } finally {
      setSavingPlanId(null);
    }
  };

  const openRoleAccessDialog = async (cust: AdminCustomerSubscriptionRow) => {
    setRoleModalCustomer(cust);
    setLoadingRoleAccess(true);
    try {
      const res = await fetchAdminCustomerRoleModules(cust.tenantId);
      if (res?.access) {
        setRoleAccessDraft({
          owner: { ...DEFAULT_ROLE_MODULE_ACCESS.owner, ...res.access.owner, settings: true, pos: true },
          manager: { ...DEFAULT_ROLE_MODULE_ACCESS.manager, ...res.access.manager },
          cashier: { ...DEFAULT_ROLE_MODULE_ACCESS.cashier, ...res.access.cashier },
        });
      } else {
        setRoleAccessDraft(DEFAULT_ROLE_MODULE_ACCESS);
      }
    } catch (err: any) {
      showToastRef.current(err?.message || 'Failed to load Admin & Store Manager role access', 'error');
      setRoleAccessDraft(DEFAULT_ROLE_MODULE_ACCESS);
    } finally {
      setLoadingRoleAccess(false);
    }
  };

  const handleToggleRoleModule = (role: 'owner' | 'manager', key: string) => {
    if (role === 'owner' && (key === 'settings' || key === 'pos')) return;
    setRoleAccessDraft((prev) => ({
      ...prev,
      [role]: {
        ...prev[role],
        [key]: !(prev[role]?.[key] ?? true),
      },
    }));
  };

  const handleSaveRoleAccess = async () => {
    if (!roleModalCustomer) return;
    setSavingRoleAccess(true);
    try {
      const res = await updateAdminCustomerRoleModules(roleModalCustomer.tenantId, {
        access: roleAccessDraft,
      });
      showToastRef.current(
        res.message || `Updated Admin & Store Manager role access for ${roleModalCustomer.tenantName}`,
        'success'
      );
      setRoleModalCustomer(null);
    } catch (err: any) {
      showToastRef.current(err?.message || 'Failed to save role access', 'error');
    } finally {
      setSavingRoleAccess(false);
    }
  };

  const getCustomerConfiguredCount = (c: AdminCustomerSubscriptionRow) => {
    let enabled = 0;
    for (const f of featureCatalog) {
      const ov = c.moduleOverrides?.[f.key];
      const val = ov !== undefined ? Boolean(ov) : Boolean(c.planFeatures?.[f.key]);
      if (val) enabled++;
    }
    return enabled;
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.15rem' }}>
      {/* Header Card */}
      <div
        className="card"
        style={{
          padding: '1.1rem 1.35rem',
          borderRadius: '14px',
          border: '1px solid #EBE5EB',
          background: '#FFFFFF',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: '1rem',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.85rem' }}>
          <div
            style={{
              width: '44px',
              height: '44px',
              borderRadius: '12px',
              background: 'linear-gradient(135deg, #49364A 0%, #6D3B68 100%)',
              color: '#FFFFFF',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              boxShadow: '0 4px 12px rgba(73, 54, 74, 0.25)',
            }}
          >
            <Layers size={21} />
          </div>
          <div>
            <h2 style={{ margin: 0, fontSize: '1.22rem', fontWeight: 800, color: '#1F1620' }}>
              Module Management
            </h2>
            <p style={{ margin: '2px 0 0', fontSize: '0.83rem', color: '#64748b' }}>
              Control individual customer module access, configure Standard / Pro / Premium defaults, and compare plan features
            </p>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
          {(
            [
              { id: 'customers', label: 'Customer-wise Access', icon: Users },
              { id: 'plan_features', label: 'Plan Features', icon: Crown },
              { id: 'comparison', label: 'Feature Comparison', icon: GitCompare },
            ] as const
          ).map((t) => {
            const Icon = t.icon;
            const active = activeSubTab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setActiveSubTab(t.id)}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  padding: '0.48rem 0.9rem',
                  borderRadius: '9px',
                  fontSize: '0.82rem',
                  fontWeight: 700,
                  cursor: 'pointer',
                  border: active ? '1.5px solid #49364A' : '1px solid #E2D9E2',
                  background: active ? '#49364A' : '#FFFFFF',
                  color: active ? '#FFFFFF' : '#475569',
                }}
              >
                <Icon size={14} />
                <span>{t.label}</span>
              </button>
            );
          })}

          <button
            type="button"
            onClick={loadData}
            disabled={loading}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              padding: '0.48rem 0.85rem',
              borderRadius: '9px',
              fontSize: '0.8rem',
              fontWeight: 700,
              cursor: 'pointer',
              background: '#3B1E36',
              color: '#FFFFFF',
              border: '1px solid #3B1E36',
            }}
          >
            <RefreshCw size={14} className={loading ? 'spin' : ''} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {/* Customer Summary KPI Cards */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(185px, 1fr))', gap: '0.85rem' }}>
        {[
          { label: 'Total Customers', val: summaryStats.total, icon: Users, bg: '#f3e8ff', color: '#6b21a8' },
          { label: 'Active Subscriptions', val: summaryStats.active, icon: CheckCircle2, bg: '#dcfce7', color: '#15803d' },
          { label: 'Custom Overrides', val: summaryStats.withOverrides, icon: Sliders, bg: '#ede9fe', color: '#5b21b6' },
          { label: 'Restricted / Unpaid', val: summaryStats.restricted, icon: AlertTriangle, bg: '#fee2e2', color: '#dc2626' },
        ].map((card) => {
          const Icon = card.icon;
          return (
            <div
              key={card.label}
              className="card"
              style={{
                padding: '0.95rem 1.1rem',
                borderRadius: '14px',
                border: '1px solid #EBE5EB',
                background: '#FFFFFF',
                display: 'flex',
                alignItems: 'center',
                gap: '0.85rem',
              }}
            >
              <div
                style={{
                  width: '42px',
                  height: '42px',
                  borderRadius: '12px',
                  background: card.bg,
                  color: card.color,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                }}
              >
                <Icon size={20} />
              </div>
              <div>
                <div style={{ fontSize: '0.75rem', fontWeight: 700, color: '#64748b' }}>{card.label}</div>
                <div style={{ fontSize: '1.5rem', fontWeight: 800, color: '#1F1620', lineHeight: 1.15 }}>{card.val}</div>
              </div>
            </div>
          );
        })}
      </div>

      {/* =====================================================================
          TAB 1: CUSTOMER-WISE MODULE ACCESS
         ===================================================================== */}
      {activeSubTab === 'customers' && (
        <div
          className="card"
          style={{
            padding: '1.15rem 1.25rem',
            borderRadius: '14px',
            border: '1px solid #EBE5EB',
            background: '#FFFFFF',
          }}
        >
          {/* Search & Filters */}
          <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap', alignItems: 'center' }}>
            <div style={{ position: 'relative', flex: '1 1 260px' }}>
              <Search size={15} style={{ position: 'absolute', left: '12px', top: '50%', transform: 'translateY(-50%)', color: '#94a3b8' }} />
              <input
                type="text"
                className="form-input"
                placeholder="Search by business name or owner name..."
                value={searchQ}
                onChange={(e) => setSearchQ(e.target.value)}
                style={{ paddingLeft: '36px', width: '100%' }}
              />
            </div>

            <select
              className="form-input"
              value={planFilter}
              onChange={(e) => setPlanFilter(e.target.value)}
              style={{ width: 'auto', minWidth: '150px' }}
            >
              <option value="ALL">All Plans</option>
              {plans.map((p) => (
                <option key={p.id} value={p.code}>
                  {p.name} ({p.code})
                </option>
              ))}
            </select>

            <select
              className="form-input"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              style={{ width: 'auto', minWidth: '155px' }}
            >
              <option value="all">All Customer Status</option>
              <option value="new">New</option>
              <option value="trial">Trial</option>
              <option value="active">Active</option>
              <option value="expired">Expired</option>
              <option value="suspended">Suspended</option>
            </select>

            <select
              className="form-input"
              value={paymentFilter}
              onChange={(e) => setPaymentFilter(e.target.value)}
              style={{ width: 'auto', minWidth: '155px' }}
            >
              <option value="all">All Payment Status</option>
              <option value="paid">Paid</option>
              <option value="pending">Pending</option>
              <option value="failed">Failed</option>
              <option value="refunded">Refunded</option>
              <option value="trial">Trial</option>
            </select>
          </div>

          {/* Customer Module Access Table */}
          <div style={{ overflowX: 'auto', marginTop: '1rem' }}>
            <table className="table" style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr style={{ borderBottom: '1.5px solid #e9e2e9', background: '#faf8fa', textAlign: 'left', fontSize: '0.74rem', color: '#64748b', textTransform: 'uppercase' }}>
                  <th style={{ padding: '0.7rem 0.6rem' }}>Business Name</th>
                  <th style={{ padding: '0.7rem 0.6rem' }}>Owner Name</th>
                  <th style={{ padding: '0.7rem 0.6rem' }}>Assigned Plan</th>
                  <th style={{ padding: '0.7rem 0.6rem' }}>Customer Status</th>
                  <th style={{ padding: '0.7rem 0.6rem' }}>Payment Status</th>
                  <th style={{ padding: '0.7rem 0.6rem' }}>Subscription Expiry Date</th>
                  <th style={{ padding: '0.7rem 0.6rem' }}>Module Access</th>
                  <th style={{ padding: '0.7rem 0.6rem', textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredCustomers.length === 0 ? (
                  <tr>
                    <td colSpan={8} style={{ padding: '2rem', textAlign: 'center', color: '#64748b' }}>
                      No customer businesses match the selected search or filters.
                    </td>
                  </tr>
                ) : (
                  filteredCustomers.map((c) => {
                    const overrides = c.moduleOverrides || {};
                    const overrideKeys = Object.keys(overrides) as FeatureKey[];
                    const configuredEnabled = getCustomerConfiguredCount(c);
                    const totalModules = featureCatalog.length;
                    return (
                      <tr key={c.tenantId} style={{ borderBottom: '1px solid #f1eef1', fontSize: '0.84rem' }}>
                        <td style={{ padding: '0.75rem 0.6rem' }}>
                          <div style={{ fontWeight: 700, color: '#1F1620' }}>{c.tenantName || c.tenantId}</div>
                          <div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>
                            {c.businessType || 'retail'} {c.phone ? `• ${c.phone}` : ''}
                          </div>
                        </td>
                        <td style={{ padding: '0.75rem 0.6rem' }}>
                          <div style={{ fontWeight: 600, color: '#334155' }}>{c.customerName || 'Business Owner'}</div>
                          <div style={{ fontSize: '0.72rem', color: '#64748b' }}>{c.customerEmail || '—'}</div>
                        </td>
                        <td style={{ padding: '0.75rem 0.6rem' }}>
                          <span style={{ ...planBadgeStyle(c.planCode), padding: '3px 10px', borderRadius: '999px', fontSize: '0.74rem', fontWeight: 700 }}>
                            {c.planName}
                          </span>
                        </td>
                        <td style={{ padding: '0.75rem 0.6rem' }}>
                          <span style={{ ...statusBadgeStyle(c.effectiveStatus), padding: '3px 10px', borderRadius: '999px', fontSize: '0.74rem', fontWeight: 700, textTransform: 'capitalize' }}>
                            {c.effectiveStatus}
                          </span>
                        </td>
                        <td style={{ padding: '0.75rem 0.6rem' }}>
                          <span style={{ ...paymentBadgeStyle(c.paymentStatus), padding: '3px 10px', borderRadius: '999px', fontSize: '0.74rem', fontWeight: 700, textTransform: 'capitalize' }}>
                            {c.paymentStatus}
                          </span>
                        </td>
                        <td style={{ padding: '0.75rem 0.6rem', fontSize: '0.79rem' }}>
                          <div style={{ fontWeight: 700, color: c.isExpired ? '#dc2626' : '#0f172a' }}>
                            {fmtDate(c.expiryDate)}
                          </div>
                          <div style={{ fontSize: '0.71rem', color: '#64748b' }}>
                            {['new', 'pending_payment', 'payment_verified', 'provisioning', 'provisioning_failed'].includes(c.effectiveStatus)
                              ? 'Pending activation'
                              : c.isExpired
                              ? 'Expired'
                              : `${c.daysRemaining}d remaining`}
                          </div>
                        </td>
                        <td style={{ padding: '0.75rem 0.6rem' }}>
                          {!c.isActive ? (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
                              <span
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '4px',
                                  fontSize: '0.74rem',
                                  fontWeight: 700,
                                  color: '#b91c1c',
                                  background: '#fef2f2',
                                  border: '1px solid #fecaca',
                                  borderRadius: '999px',
                                  padding: '2px 8px',
                                  width: 'fit-content',
                                }}
                              >
                                <Lock size={11} />
                                Locked ({c.effectiveStatus})
                              </span>
                              <span style={{ fontSize: '0.71rem', color: '#64748b' }}>
                                Config: {configuredEnabled}/{totalModules} {overrideKeys.length > 0 ? `(${overrideKeys.length} override)` : ''}
                              </span>
                            </div>
                          ) : (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
                              <span
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '4px',
                                  fontSize: '0.74rem',
                                  fontWeight: 700,
                                  color: '#15803d',
                                  background: '#dcfce7',
                                  border: '1px solid #bbf7d0',
                                  borderRadius: '999px',
                                  padding: '2px 8px',
                                  width: 'fit-content',
                                }}
                              >
                                <ShieldCheck size={12} />
                                {configuredEnabled} / {totalModules} enabled
                              </span>
                              {overrideKeys.length > 0 ? (
                                <span style={{ fontSize: '0.71rem', fontWeight: 700, color: '#6b21a8' }}>
                                  {overrideKeys.length} custom override{overrideKeys.length === 1 ? '' : 's'}
                                </span>
                              ) : (
                                <span style={{ fontSize: '0.71rem', color: '#64748b' }}>Plan Default</span>
                              )}
                            </div>
                          )}
                        </td>
                        <td style={{ padding: '0.75rem 0.6rem', textAlign: 'right' }}>
                          <div style={{ display: 'inline-flex', gap: '0.4rem', flexWrap: 'nowrap', justifyContent: 'flex-end', alignItems: 'center' }}>
                            <Tooltip label="Manage Customer Modules" position="top">
                              <button
                                type="button"
                                onClick={() => openManageDialog(c)}
                                aria-label="Manage Customer Modules"
                                style={{
                                  width: '32px',
                                  height: '32px',
                                  padding: 0,
                                  borderRadius: '8px',
                                  border: 'none',
                                  background: '#3B1E36',
                                  color: '#FFFFFF',
                                  cursor: 'pointer',
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                }}
                              >
                                <Edit3 size={15} strokeWidth={2.1} />
                              </button>
                            </Tooltip>
                            <Tooltip label="Role Access (Admin & Manager)" position="top">
                              <button
                                type="button"
                                onClick={() => openRoleAccessDialog(c)}
                                aria-label="Role Access (Admin & Manager)"
                                style={{
                                  width: '32px',
                                  height: '32px',
                                  padding: 0,
                                  borderRadius: '8px',
                                  border: '1px solid #cbd5e1',
                                  background: '#ffffff',
                                  color: '#334155',
                                  cursor: 'pointer',
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                }}
                              >
                                <UserCog size={15} strokeWidth={2.1} />
                              </button>
                            </Tooltip>
                            <Tooltip label="View Modules" position="top">
                              <button
                                type="button"
                                onClick={() => setViewingModulesCustomer(c)}
                                aria-label="View Modules"
                                style={{
                                  width: '32px',
                                  height: '32px',
                                  padding: 0,
                                  borderRadius: '8px',
                                  border: '1px solid #cbd5e1',
                                  background: '#ffffff',
                                  color: '#334155',
                                  cursor: 'pointer',
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                }}
                              >
                                <Eye size={15} strokeWidth={2.1} />
                              </button>
                            </Tooltip>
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
      )}

      {/* =====================================================================
          TAB 2: PLAN FEATURES (STANDARD, PRO, PREMIUM DEFAULTS)
         ===================================================================== */}
      {activeSubTab === 'plan_features' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          <div
            style={{
              padding: '0.85rem 1.1rem',
              borderRadius: '12px',
              background: '#FAF8FA',
              border: '1px solid #E2D9E2',
              fontSize: '0.83rem',
              color: '#475569',
            }}
          >
            Configure default modules included in <strong>Standard</strong>, <strong>Pro</strong>, and <strong>Premium</strong> plans. Customers without individual overrides inherit these defaults automatically; existing customer-specific overrides remain untouched.
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(310px, 1fr))', gap: '1rem' }}>
            {plans.map((plan) => {
              const draft = planDrafts[plan.id] || plan.features;
              const isDirty = featureCatalog.some((f) => Boolean(draft[f.key]) !== Boolean(plan.features?.[f.key]));
              const enabledCount = featureCatalog.filter((f) => Boolean(draft[f.key])).length;

              return (
                <div
                  key={plan.id}
                  className="card"
                  style={{
                    padding: '1.2rem',
                    borderRadius: '14px',
                    border: plan.code === 'PRO' ? '1.5px solid #49364A' : '1px solid #EBE5EB',
                    display: 'flex',
                    flexDirection: 'column',
                    justifyContent: 'space-between',
                    gap: '0.9rem',
                  }}
                >
                  <div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '0.5rem' }}>
                      <div>
                        <span style={{ ...planBadgeStyle(plan.code), padding: '3px 10px', borderRadius: '999px', fontSize: '0.72rem', fontWeight: 800 }}>
                          {plan.code}
                        </span>
                        <h3 style={{ margin: '0.45rem 0 0.2rem', fontSize: '1.15rem', fontWeight: 800, color: '#1F1620' }}>
                          {plan.name}
                        </h3>
                      </div>
                      <div style={{ textAlign: 'right' }}>
                        <div style={{ fontSize: '1rem', fontWeight: 800, color: '#1F1620' }}>
                          {fmtINR(plan.monthlyPriceMinor)}/mo
                        </div>
                        <div style={{ fontSize: '0.72rem', color: '#64748b' }}>
                          {fmtINR(plan.yearlyPriceMinor)}/yr • {plan.durationDays}d
                        </div>
                      </div>
                    </div>

                    <p style={{ margin: '0.2rem 0 0.75rem', fontSize: '0.8rem', color: '#64748b' }}>
                      {plan.description}
                    </p>

                    <div style={{ fontSize: '0.76rem', fontWeight: 800, color: '#475569', marginBottom: '0.5rem' }}>
                      Default Included Modules ({enabledCount}/{featureCatalog.length})
                    </div>

                    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem', maxHeight: '340px', overflowY: 'auto', paddingRight: '4px' }}>
                      {featureCatalog.map((f) => {
                        const checked = Boolean(draft[f.key]);
                        return (
                          <label
                            key={f.key}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: '8px',
                              padding: '0.42rem 0.6rem',
                              borderRadius: '8px',
                              background: checked ? '#FAF8FA' : '#ffffff',
                              border: checked ? '1px solid #D8CBD8' : '1px solid #f1f5f9',
                              cursor: 'pointer',
                              fontSize: '0.8rem',
                            }}
                          >
                            <span style={{ fontWeight: checked ? 600 : 400, color: checked ? '#1F1620' : '#94a3b8' }}>
                              {f.label}
                            </span>
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => handleTogglePlanFeature(plan.id, f.key)}
                              style={{ accentColor: '#49364A', cursor: 'pointer' }}
                            />
                          </label>
                        );
                      })}
                    </div>
                  </div>

                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={!isDirty || savingPlanId === plan.id}
                    onClick={() => handleSavePlanDefaults(plan)}
                    style={{
                      width: '100%',
                      padding: '0.55rem',
                      fontWeight: 700,
                      background: isDirty ? '#3B1E36' : '#cbd5e1',
                      border: 'none',
                    }}
                  >
                    {savingPlanId === plan.id
                      ? 'Saving...'
                      : isDirty
                      ? `Save ${plan.name} Plan Defaults`
                      : `${plan.name} Up to Date`}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* =====================================================================
          TAB 3: FEATURE COMPARISON MATRIX (LIVE FROM DB PLANS)
         ===================================================================== */}
      {activeSubTab === 'comparison' && (
        <div
          className="card"
          style={{
            padding: '1.2rem 1.35rem',
            borderRadius: '14px',
            border: '1px solid #EBE5EB',
            background: '#FFFFFF',
          }}
        >
          <div style={{ marginBottom: '0.9rem' }}>
            <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 800, color: '#1F1620' }}>
              Plan Feature Comparison
            </h3>
            <p style={{ margin: '2px 0 0', fontSize: '0.82rem', color: '#64748b' }}>
              Live feature comparison generated directly from your configured Standard, Pro, and Premium plan definitions
            </p>
          </div>

          <div style={{ overflowX: 'auto' }}>
            <table className="table" style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr style={{ borderBottom: '1.5px solid #e9e2e9', background: '#FAF8FA', textAlign: 'left' }}>
                  <th style={{ padding: '0.75rem 0.7rem', fontSize: '0.76rem', textTransform: 'uppercase', color: '#64748b' }}>
                    Module
                  </th>
                  <th style={{ padding: '0.75rem 0.7rem', fontSize: '0.76rem', textTransform: 'uppercase', color: '#64748b' }}>
                    Category
                  </th>
                  {plans.map((p) => (
                    <th key={p.id} style={{ padding: '0.75rem 0.7rem', textAlign: 'center', fontSize: '0.84rem', fontWeight: 800, color: '#1F1620' }}>
                      <div>{p.name}</div>
                      <div style={{ fontSize: '0.72rem', fontWeight: 600, color: '#64748b' }}>
                        {fmtINR(p.monthlyPriceMinor)}/mo
                      </div>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {featureCatalog.map((f) => (
                  <tr key={f.key} style={{ borderBottom: '1px solid #f1eef1', fontSize: '0.83rem' }}>
                    <td style={{ padding: '0.7rem', fontWeight: 700, color: '#1F1620' }}>
                      <div>{f.label}</div>
                      <div style={{ fontSize: '0.72rem', fontWeight: 400, color: '#64748b' }}>{f.description}</div>
                    </td>
                    <td style={{ padding: '0.7rem', fontSize: '0.76rem', color: '#64748b', fontWeight: 600 }}>
                      {f.category}
                    </td>
                    {plans.map((p) => {
                      const included = Boolean(p.features?.[f.key]);
                      return (
                        <td key={p.id} style={{ padding: '0.7rem', textAlign: 'center' }}>
                          {included ? (
                            <span
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '4px',
                                padding: '3px 10px',
                                borderRadius: '999px',
                                background: '#dcfce7',
                                color: '#15803d',
                                border: '1px solid #bbf7d0',
                                fontSize: '0.74rem',
                                fontWeight: 700,
                              }}
                            >
                              <Check size={12} />
                              Included
                            </span>
                          ) : (
                            <span
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '4px',
                                padding: '3px 10px',
                                borderRadius: '999px',
                                background: '#f1f5f9',
                                color: '#94a3b8',
                                border: '1px solid #e2e8f0',
                                fontSize: '0.74rem',
                                fontWeight: 600,
                              }}
                            >
                              <XCircle size={12} />
                              Not Included
                            </span>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* =====================================================================
          MODAL 1: INDIVIDUAL CUSTOMER MODULE CONFIGURATION (MANAGE)
         ===================================================================== */}
      {managingCustomer && (
        <div
          className="modal-backdrop"
          onClick={() => !savingCustomerModules && setManagingCustomer(null)}
          style={{
            zIndex: 1350,
            padding: '1rem',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: 'rgba(15, 23, 42, 0.52)',
            backdropFilter: 'blur(3px)',
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            style={{
              width: '100%',
              maxWidth: '780px',
              maxHeight: '88vh',
              background: '#FFFFFF',
              borderRadius: '16px',
              border: '1px solid #E5DDE5',
              boxShadow: '0 24px 48px -12px rgba(31, 22, 32, 0.28)',
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
            }}
          >
            {/* FIXED HEADER */}
            <div
              style={{
                flexShrink: 0,
                padding: '1.15rem 1.45rem',
                borderBottom: '1px solid #ECE7EC',
                background: '#FFFFFF',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'flex-start',
                gap: '1rem',
              }}
            >
              <div style={{ minWidth: 0, flex: 1 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem', flexWrap: 'wrap' }}>
                  <h3 style={{ margin: 0, fontSize: '1.12rem', fontWeight: 800, color: '#1F1620', lineHeight: 1.25 }}>
                    Configure Module Access — {managingCustomer.tenantName || managingCustomer.tenantId}
                  </h3>
                  <span style={{ ...planBadgeStyle(managingCustomer.planCode), padding: '3px 10px', borderRadius: '999px', fontSize: '0.72rem', fontWeight: 700, whiteSpace: 'nowrap' }}>
                    {managingCustomer.planName} Plan
                  </span>
                  <span style={{ ...statusBadgeStyle(managingCustomer.effectiveStatus), padding: '3px 10px', borderRadius: '999px', fontSize: '0.72rem', fontWeight: 700, textTransform: 'capitalize', whiteSpace: 'nowrap' }}>
                    {managingCustomer.effectiveStatus}
                  </span>
                  <span style={{ ...paymentBadgeStyle(managingCustomer.paymentStatus), padding: '3px 10px', borderRadius: '999px', fontSize: '0.72rem', fontWeight: 700, textTransform: 'capitalize', whiteSpace: 'nowrap' }}>
                    Payment: {managingCustomer.paymentStatus}
                  </span>
                </div>
                <p style={{ margin: '0.4rem 0 0', fontSize: '0.8rem', color: '#64748b', lineHeight: 1.45 }}>
                  Owner: <strong style={{ color: '#334155' }}>{managingCustomer.customerName}</strong> • Changes apply strictly to this customer&apos;s subscription module overrides and do not modify other customers or Admin/Store Manager role settings.
                </p>
              </div>
              <button
                type="button"
                aria-label="Close modal"
                disabled={savingCustomerModules}
                onClick={() => setManagingCustomer(null)}
                style={{
                  flexShrink: 0,
                  width: '34px',
                  height: '34px',
                  borderRadius: '9px',
                  border: '1px solid #E2D9E2',
                  background: '#FAF8FA',
                  color: '#475569',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  cursor: 'pointer',
                }}
              >
                <X size={16} />
              </button>
            </div>

            {/* SCROLLABLE MODULE LIST */}
            <div
              style={{
                flex: '1 1 auto',
                minHeight: 0,
                overflowY: 'auto',
                padding: '1rem 1.45rem',
                background: '#FAF8FA',
                display: 'flex',
                flexDirection: 'column',
                gap: '0.6rem',
              }}
            >
              {!managingCustomer.isActive && (
                <div
                  style={{
                    padding: '0.75rem 0.95rem',
                    borderRadius: '10px',
                    background: '#fffbeb',
                    border: '1px solid #fde68a',
                    color: '#92400e',
                    fontSize: '0.8rem',
                    lineHeight: 1.45,
                  }}
                >
                  <strong>Subscription Restricted ({managingCustomer.effectiveStatus} / Payment: {managingCustomer.paymentStatus}):</strong>{' '}
                  Module overrides configured below are saved for this customer, while runtime paid access remains locked until the subscription is Active &amp; Paid (or in active Trial).
                </div>
              )}

              {featureCatalog.map((f) => {
                const planDefault = Boolean(managingCustomer.planFeatures?.[f.key]);
                const currentVal = Boolean(draftCustomerModules[f.key]);
                const isOverridden = currentVal !== planDefault;
                const isCorePos = f.key === 'pos';

                return (
                  <div
                    key={f.key}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '1rem',
                      padding: '0.8rem 1rem',
                      borderRadius: '11px',
                      border: isOverridden ? '1.5px solid #49364A' : '1px solid #E5DDE5',
                      background: '#FFFFFF',
                      boxShadow: '0 1px 2px rgba(31, 22, 32, 0.03)',
                    }}
                  >
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
                        <span style={{ fontWeight: 700, fontSize: '0.88rem', color: '#1F1620' }}>{f.label}</span>
                        {isCorePos && (
                          <span
                            style={{
                              fontSize: '0.68rem',
                              fontWeight: 800,
                              padding: '2px 7px',
                              borderRadius: '999px',
                              background: '#f3e8ff',
                              color: '#6b21a8',
                            }}
                          >
                            Core POS
                          </span>
                        )}
                        <span
                          style={{
                            fontSize: '0.69rem',
                            fontWeight: 700,
                            padding: '2px 8px',
                            borderRadius: '999px',
                            background: planDefault ? '#eef2ff' : '#f1f5f9',
                            color: planDefault ? '#4338ca' : '#64748b',
                          }}
                        >
                          {managingCustomer.planName} Default: {planDefault ? 'Included' : 'Not Included'}
                        </span>
                        {isOverridden && (
                          <span
                            style={{
                              fontSize: '0.69rem',
                              fontWeight: 800,
                              padding: '2px 8px',
                              borderRadius: '999px',
                              background: currentVal ? '#dcfce7' : '#fee2e2',
                              color: currentVal ? '#15803d' : '#b91c1c',
                            }}
                          >
                            Override: {currentVal ? 'Enabled' : 'Disabled'}
                          </span>
                        )}
                      </div>
                      <div style={{ fontSize: '0.76rem', color: '#64748b', marginTop: '3px', lineHeight: 1.4 }}>
                        {f.description}
                      </div>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem', flexShrink: 0 }}>
                      <span
                        style={{
                          fontSize: '0.74rem',
                          fontWeight: 700,
                          padding: '2px 9px',
                          borderRadius: '999px',
                          background: currentVal ? '#dcfce7' : '#f1f5f9',
                          color: currentVal ? '#15803d' : '#64748b',
                          minWidth: '68px',
                          textAlign: 'center',
                        }}
                      >
                        {currentVal ? 'Enabled' : 'Disabled'}
                      </span>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={currentVal}
                        aria-label={`Toggle ${f.label}`}
                        onClick={() =>
                          setDraftCustomerModules((prev) => ({
                            ...prev,
                            [f.key]: !currentVal,
                          }))
                        }
                        style={{
                          position: 'relative',
                          width: '44px',
                          height: '24px',
                          borderRadius: '999px',
                          border: 'none',
                          background: currentVal ? '#3B1E36' : '#cbd5e1',
                          cursor: 'pointer',
                          transition: 'background 0.15s ease',
                          padding: 0,
                          flexShrink: 0,
                        }}
                      >
                        <span
                          style={{
                            position: 'absolute',
                            top: '3px',
                            left: currentVal ? '23px' : '3px',
                            width: '18px',
                            height: '18px',
                            borderRadius: '50%',
                            background: '#FFFFFF',
                            boxShadow: '0 1px 3px rgba(0, 0, 0, 0.22)',
                            transition: 'left 0.15s ease',
                          }}
                        />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* FIXED FOOTER */}
            <div
              style={{
                flexShrink: 0,
                padding: '0.95rem 1.45rem',
                borderTop: '1px solid #ECE7EC',
                background: '#FFFFFF',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: '0.75rem',
              }}
            >
              <button
                type="button"
                className="btn btn-secondary"
                disabled={savingCustomerModules}
                onClick={handleResetCustomerToDefaults}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  fontSize: '0.8rem',
                  fontWeight: 600,
                  padding: '0.5rem 0.9rem',
                  borderRadius: '9px',
                }}
              >
                <RotateCcw size={14} />
                <span>Reset to Plan Defaults</span>
              </button>

              <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={savingCustomerModules}
                  onClick={() => setManagingCustomer(null)}
                  style={{ padding: '0.52rem 1rem', borderRadius: '9px', fontSize: '0.84rem', fontWeight: 600 }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={savingCustomerModules}
                  onClick={handleSaveCustomerModules}
                  style={{
                    background: '#3B1E36',
                    border: 'none',
                    padding: '0.52rem 1.2rem',
                    borderRadius: '9px',
                    fontSize: '0.84rem',
                    fontWeight: 700,
                    color: '#FFFFFF',
                    boxShadow: '0 4px 12px rgba(59, 30, 54, 0.22)',
                  }}
                >
                  {savingCustomerModules ? 'Saving...' : 'Save Customer Module Access'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* =====================================================================
          MODAL 2: VIEW CUSTOMER MODULES SUMMARY
         ===================================================================== */}
      {viewingModulesCustomer && (
        <div
          className="modal-backdrop"
          onClick={() => setViewingModulesCustomer(null)}
          style={{
            zIndex: 1350,
            padding: '1rem',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: 'rgba(15, 23, 42, 0.52)',
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            style={{
              width: '100%',
              maxWidth: '660px',
              maxHeight: '85vh',
              background: '#FFFFFF',
              borderRadius: '16px',
              border: '1px solid #E5DDE5',
              boxShadow: '0 24px 48px -12px rgba(31, 22, 32, 0.28)',
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
            }}
          >
            <div style={{ flexShrink: 0, padding: '1.15rem 1.4rem', borderBottom: '1px solid #ECE7EC', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '1rem' }}>
              <div>
                <h3 style={{ margin: 0, fontSize: '1.1rem', fontWeight: 800, color: '#1F1620' }}>
                  Effective Module Access — {viewingModulesCustomer.tenantName}
                </h3>
                <div style={{ fontSize: '0.79rem', color: '#64748b', marginTop: '2px' }}>
                  Plan: {viewingModulesCustomer.planName} • Status: {viewingModulesCustomer.effectiveStatus} • Payment: {viewingModulesCustomer.paymentStatus}
                </div>
              </div>
              <button
                type="button"
                aria-label="Close modal"
                onClick={() => setViewingModulesCustomer(null)}
                style={{ width: '32px', height: '32px', borderRadius: '8px', border: '1px solid #E2D9E2', background: '#FAF8FA', color: '#475569', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' }}
              >
                <X size={15} />
              </button>
            </div>

            <div style={{ flex: '1 1 auto', minHeight: 0, overflowY: 'auto', padding: '1rem 1.4rem', background: '#FAF8FA' }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '0.55rem' }}>
                {featureCatalog.map((f) => {
                  const eff = Boolean(viewingModulesCustomer.effectiveFeatures?.[f.key]);
                  const ov = viewingModulesCustomer.moduleOverrides?.[f.key];
                  return (
                    <div
                      key={f.key}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        padding: '0.6rem 0.8rem',
                        borderRadius: '10px',
                        background: '#FFFFFF',
                        border: eff ? '1px solid #bbf7d0' : '1px solid #e2e8f0',
                        fontSize: '0.8rem',
                      }}
                    >
                      <div>
                        <div style={{ fontWeight: 700, color: eff ? '#14532d' : '#64748b' }}>{f.label}</div>
                        <div style={{ fontSize: '0.69rem', color: '#64748b' }}>
                          {ov !== undefined ? `Customer Override (${ov ? 'On' : 'Off'})` : 'Inherited from Plan'}
                        </div>
                      </div>
                      {eff ? <CheckCircle2 size={16} color="#16a34a" /> : <XCircle size={16} color="#cbd5e1" />}
                    </div>
                  );
                })}
              </div>
            </div>

            <div style={{ flexShrink: 0, padding: '0.9rem 1.4rem', borderTop: '1px solid #ECE7EC', background: '#FFFFFF', display: 'flex', justifyContent: 'flex-end', gap: '0.55rem' }}>
              <button type="button" className="btn btn-secondary" onClick={() => setViewingModulesCustomer(null)}>
                Close
              </button>
              <button
                type="button"
                className="btn btn-primary"
                style={{ background: '#3B1E36', border: 'none' }}
                onClick={() => {
                  const target = viewingModulesCustomer;
                  setViewingModulesCustomer(null);
                  openManageDialog(target);
                }}
              >
                Manage Modules
              </button>
            </div>
          </div>
        </div>
      )}

      {/* =====================================================================
          MODAL 3: ADMIN & STORE MANAGER ROLE ACCESS (SEPARATE FROM SUBSCRIPTION)
         ===================================================================== */}
      {roleModalCustomer && (
        <div
          className="modal-backdrop"
          onClick={() => !savingRoleAccess && setRoleModalCustomer(null)}
          style={{
            zIndex: 1350,
            padding: '1rem',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: 'rgba(15, 23, 42, 0.52)',
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            style={{
              width: '100%',
              maxWidth: '780px',
              maxHeight: '88vh',
              background: '#FFFFFF',
              borderRadius: '16px',
              border: '1px solid #E5DDE5',
              boxShadow: '0 24px 48px -12px rgba(31, 22, 32, 0.28)',
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
            }}
          >
            <div style={{ flexShrink: 0, padding: '1.15rem 1.45rem', borderBottom: '1px solid #ECE7EC', display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '1rem' }}>
              <div>
                <h3 style={{ margin: 0, fontSize: '1.12rem', fontWeight: 800, color: '#1F1620' }}>
                  Admin &amp; Store Manager Role Access — {roleModalCustomer.tenantName}
                </h3>
                <p style={{ margin: '0.35rem 0 0', fontSize: '0.8rem', color: '#64748b' }}>
                  Controls UI module visibility per role inside this business only. Independent of subscription plan defaults, customer overrides, and Cashier POS permissions.
                </p>
              </div>
              <button
                type="button"
                aria-label="Close modal"
                disabled={savingRoleAccess}
                onClick={() => setRoleModalCustomer(null)}
                style={{ width: '34px', height: '34px', borderRadius: '9px', border: '1px solid #E2D9E2', background: '#FAF8FA', color: '#475569', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', flexShrink: 0 }}
              >
                <X size={16} />
              </button>
            </div>

            <div style={{ flex: '1 1 auto', minHeight: 0, overflowY: 'auto', padding: '1rem 1.45rem', background: '#FAF8FA' }}>
              {loadingRoleAccess ? (
                <div style={{ padding: '2rem', textAlign: 'center', color: '#64748b' }}>Loading role module configuration...</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                  {APP_MODULES.map((mod) => {
                    const isCoreProtectedForAdmin = mod.key === 'settings' || mod.key === 'pos';
                    const ownerOn = isCoreProtectedForAdmin ? true : Boolean(roleAccessDraft.owner?.[mod.key] ?? true);
                    const managerOn = Boolean(roleAccessDraft.manager?.[mod.key] ?? true);
                    return (
                      <div
                        key={mod.key}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '1rem',
                          padding: '0.75rem 0.95rem',
                          borderRadius: '10px',
                          background: '#FFFFFF',
                          border: '1px solid #E5DDE5',
                        }}
                      >
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div style={{ fontWeight: 700, fontSize: '0.86rem', color: '#1F1620', display: 'flex', alignItems: 'center', gap: '6px' }}>
                            <span>{mod.name}</span>
                            {isCoreProtectedForAdmin && (
                              <span style={{ fontSize: '0.67rem', fontWeight: 700, padding: '1px 7px', borderRadius: '999px', background: '#f3e8ff', color: '#6b21a8' }}>
                                Core Protected
                              </span>
                            )}
                          </div>
                          <div style={{ fontSize: '0.74rem', color: '#64748b', marginTop: '2px' }}>{mod.description}</div>
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: '1.25rem', flexShrink: 0 }}>
                          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '0.78rem', fontWeight: 700, cursor: isCoreProtectedForAdmin ? 'not-allowed' : 'pointer', color: '#334155' }}>
                            <input
                              type="checkbox"
                              checked={ownerOn}
                              disabled={isCoreProtectedForAdmin}
                              onChange={() => handleToggleRoleModule('owner', mod.key)}
                              style={{ accentColor: '#49364A' }}
                            />
                            Admin
                          </label>
                          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '0.78rem', fontWeight: 700, cursor: 'pointer', color: '#334155' }}>
                            <input
                              type="checkbox"
                              checked={managerOn}
                              onChange={() => handleToggleRoleModule('manager', mod.key)}
                              style={{ accentColor: '#49364A' }}
                            />
                            Store Manager
                          </label>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div style={{ flexShrink: 0, padding: '0.95rem 1.45rem', borderTop: '1px solid #ECE7EC', background: '#FFFFFF', display: 'flex', justifyContent: 'flex-end', gap: '0.6rem' }}>
              <button type="button" className="btn btn-secondary" disabled={savingRoleAccess} onClick={() => setRoleModalCustomer(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={savingRoleAccess || loadingRoleAccess}
                onClick={handleSaveRoleAccess}
                style={{ background: '#3B1E36', border: 'none' }}
              >
                {savingRoleAccess ? 'Saving...' : 'Save Role Access'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
