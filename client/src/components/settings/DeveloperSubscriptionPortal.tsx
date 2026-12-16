// client/src/components/settings/DeveloperSubscriptionPortal.tsx
import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
  Rocket,
  Users,
  CheckCircle2,
  Hourglass,
  UserPlus,
  Clock,
  CreditCard,
  Search,
  RefreshCw,
  Eye,
  Edit3,
  Plus,
  History,
  Check,
  XCircle,
  AlertTriangle,
  Sliders,
  Calendar,
  Phone,
  Mail,
  Building2,
  Database,
  Trash2,
  Server,
  HardDriveDownload,
} from 'lucide-react';
import {
  fetchAdminPlans,
  createAdminPlan,
  updateAdminPlan,
  toggleAdminPlanStatus,
  fetchAdminSubscriptions,
  fetchAdminSubscriptionDetail,
  fetchAdminSubscriptionHistory,
  updateAdminSubscription,
  manageCustomerTrial,
  fetchAdminTenants,
  provisionAdminTenantDb,
  deleteAdminTenantDb,
  triggerAdminTenantBackup,
  type AdminCustomerSubscriptionRow,
  type AdminTenantDbRow,
  type ActiveTenantPoolRow,
  type BillingCycle,
  type GlobalSubscriptionHistoryRow,
  type PlanFeatureMap,
  type PlanFeatureMeta,
  type SubscriptionPaymentStatus,
  type SubscriptionPlan,
  type SubscriptionStatus,
  type TenantSubscriptionInfo,
} from '../../api';
import { PLAN_FEATURES } from '../../../../shared/plans.ts';
import { Tooltip } from '../common/Tooltip';

export type DeveloperSection =
  | 'dashboard'
  | 'new_customers'
  | 'trial_customers'
  | 'active_customers'
  | 'plans'
  | 'history'
  | 'databases'
  | 'schedule';

interface DeveloperSubscriptionPortalProps {
  section?: DeveloperSection;
  onChangeSection?: (section: DeveloperSection) => void;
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

const fmtDateTime = (iso?: string | null) => {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
};

function renderDevActionBtn({
  label,
  icon,
  onClick,
  variant = 'secondary',
  disabled = false,
}: {
  label: string;
  icon: React.ReactNode;
  onClick: () => void;
  variant?: 'primary' | 'secondary' | 'plum' | 'success' | 'danger';
  disabled?: boolean;
}) {
  const variantStyles: Record<string, React.CSSProperties> = {
    primary: { border: 'none', background: '#3B1E36', color: '#ffffff' },
    plum: { border: '1px solid #D8CBD8', background: '#FAF8FA', color: '#3B1E36' },
    success: { border: 'none', background: '#059669', color: '#ffffff' },
    danger: { border: '1px solid #fecaca', background: '#fef2f2', color: '#b91c1c' },
    secondary: { border: '1px solid #cbd5e1', background: '#ffffff', color: '#334155' },
  };
  return (
    <Tooltip label={label} position="top">
      <button
        type="button"
        disabled={disabled}
        onClick={onClick}
        aria-label={label}
        style={{
          width: '32px',
          height: '32px',
          padding: 0,
          borderRadius: '8px',
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          cursor: disabled ? 'wait' : 'pointer',
          transition: 'all 0.15s ease',
          flexShrink: 0,
          ...variantStyles[variant],
        }}
      >
        {icon}
      </button>
    </Tooltip>
  );
}

const toDateInput = (iso?: string | null) => {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toISOString().slice(0, 10);
};

function statusBadgeStyle(status: string): React.CSSProperties {
  const s = String(status || '').toLowerCase();
  if (s === 'active') return { background: '#dcfce7', color: '#15803d', border: '1px solid #bbf7d0' };
  if (s === 'trial') return { background: '#dbeafe', color: '#1d4ed8', border: '1px solid #bfdbfe' };
  if (s === 'new' || s === 'pending_payment') return { background: '#f3e8ff', color: '#7e22ce', border: '1px solid #e9d5ff' };
  if (s === 'payment_verified' || s === 'provisioning') return { background: '#e0e7ff', color: '#3730a3', border: '1px solid #c7d2fe' };
  if (s === 'expired' || s === 'provisioning_failed') return { background: '#fee2e2', color: '#b91c1c', border: '1px solid #fecaca' };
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

function planBadgeStyle(code: string): React.CSSProperties {
  const c = String(code || '').toUpperCase();
  if (c === 'PREMIUM') return { background: '#f3e8ff', color: '#6b21a8', border: '1px solid #e9d5ff' };
  if (c === 'PRO') return { background: '#ede9fe', color: '#5b21b6', border: '1px solid #ddd6fe' };
  return { background: '#e0f2fe', color: '#0369a1', border: '1px solid #bae6fd' };
}

export const DeveloperSubscriptionPortal: React.FC<DeveloperSubscriptionPortalProps> = ({
  section: controlledSection,
  onChangeSection,
  showToast,
}) => {
  const [internalSection, setInternalSection] = useState<DeveloperSection>(controlledSection || 'dashboard');
  const activeSection = controlledSection || internalSection;
  const setSection = (s: DeveloperSection) => {
    setInternalSection(s);
    onChangeSection?.(s);
  };

  // Dashboard customer category sub-tab when on 'dashboard'
  const [dashboardCategoryTab, setDashboardCategoryTab] = useState<'all' | 'new' | 'trial' | 'active' | 'expired'>('all');

  const [loading, setLoading] = useState(true);
  const [customers, setCustomers] = useState<AdminCustomerSubscriptionRow[]>([]);
  const [plans, setPlans] = useState<SubscriptionPlan[]>([]);
  const [featureCatalog, setFeatureCatalog] = useState<PlanFeatureMeta[]>(PLAN_FEATURES);
  const [historyRows, setHistoryRows] = useState<GlobalSubscriptionHistoryRow[]>([]);
  const [scheduledRows, setScheduledRows] = useState<any[]>([]);
  const [manageScheduledCustomer, setManageScheduledCustomer] = useState<AdminCustomerSubscriptionRow | null>(null);
  const [schedDates, setSchedDates] = useState<Record<string, { start: string; expiry: string }>>({});
  const [schedActionBusy, setSchedActionBusy] = useState<string | null>(null);

  // Tenant Databases Control Plane State
  const [tenantDbs, setTenantDbs] = useState<AdminTenantDbRow[]>([]);
  const [activePools, setActivePools] = useState<ActiveTenantPoolRow[]>([]);
  const [neonConfigured, setNeonConfigured] = useState(false);
  const [provisionMode, setProvisionMode] = useState('database');
  const [dbBusyTenantId, setDbBusyTenantId] = useState<string | null>(null);
  const [deletingDbTarget, setDeletingDbTarget] = useState<AdminTenantDbRow | null>(null);
  const [deleteConfirmText, setDeleteConfirmText] = useState('');
  const [deleteTenantRecord, setDeleteTenantRecord] = useState(false);
  const [deletingDbBusy, setDeletingDbBusy] = useState(false);

  // Search & filters
  const [searchQ, setSearchQ] = useState('');
  const [planFilter, setPlanFilter] = useState('ALL');
  const [paymentFilter, setPaymentFilter] = useState('all');

  // View Customer Details Modal
  const [viewingCustomer, setViewingCustomer] = useState<AdminCustomerSubscriptionRow | null>(null);
  const [viewingDetail, setViewingDetail] = useState<TenantSubscriptionInfo | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);

  // Manage / Activate Subscription Modal (Payment-Based Activation)
  const [managingCustomer, setManagingCustomer] = useState<AdminCustomerSubscriptionRow | null>(null);
  const [manageMode, setManageMode] = useState<'subscription' | 'trial'>('subscription');
  const [formPlanCode, setFormPlanCode] = useState('STANDARD');
  const [formProStoreOption, setFormProStoreOption] = useState<3 | 5>(3);
  const [formCycle, setFormCycle] = useState<BillingCycle>('monthly');
  const [formStartDate, setFormStartDate] = useState('');
  const [formExpiryDate, setFormExpiryDate] = useState('');
  const [formTrialDays, setFormTrialDays] = useState('14');
  const [formPaymentStatus, setFormPaymentStatus] = useState<SubscriptionPaymentStatus>('pending');
  const [formAmountRupees, setFormAmountRupees] = useState('499');
  const [formPaymentRef, setFormPaymentRef] = useState('');
  const [formNotes, setFormNotes] = useState('');
  const [savingSubscription, setSavingSubscription] = useState(false);

  // Plan Editor Modal
  const [editingPlan, setEditingPlan] = useState<SubscriptionPlan | null>(null);
  const [isNewPlan, setIsNewPlan] = useState(false);
  const [planCodeInput, setPlanCodeInput] = useState('');
  const [planNameInput, setPlanNameInput] = useState('');
  const [planDescInput, setPlanDescInput] = useState('');
  const [planMonthlyInput, setPlanMonthlyInput] = useState('499');
  const [planYearlyInput, setPlanYearlyInput] = useState('4990');
  const [planDurationInput, setPlanDurationInput] = useState('30');
  const [planActiveInput, setPlanActiveInput] = useState(true);
  const [planFeaturesInput, setPlanFeaturesInput] = useState<PlanFeatureMap>({} as PlanFeatureMap);
  const [savingPlan, setSavingPlan] = useState(false);

  const showToastRef = useRef(showToast);
  showToastRef.current = showToast;

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [subsRes, plansRes, histRes, tenantsRes, schedRes] = await Promise.all([
        fetchAdminSubscriptions(),
        fetchAdminPlans(),
        fetchAdminSubscriptionHistory({ limit: 120 }),
        fetchAdminTenants().catch(() => null),
        fetch('/api/developer/scheduled-subscriptions', {
          headers: {
            Authorization: `Bearer ${localStorage.getItem('billing_token') || localStorage.getItem('token') || ''}`,
          },
        }).then((r) => (r.ok ? r.json() : { scheduled: [] })).catch(() => ({ scheduled: [] })),
      ]);
      setCustomers(subsRes.subscriptions || []);
      setPlans(plansRes.plans || []);
      if (subsRes.featureCatalog || plansRes.featureCatalog) {
        setFeatureCatalog(subsRes.featureCatalog || plansRes.featureCatalog);
      }
      setHistoryRows(histRes.history || []);
      setScheduledRows(schedRes?.scheduled || []);
      if (tenantsRes) {
        setTenantDbs(tenantsRes.tenants || []);
        setActivePools(tenantsRes.activePools || []);
        setNeonConfigured(Boolean(tenantsRes.neonConfigured));
        setProvisionMode(tenantsRes.provisionMode || 'database');
      }
    } catch (err: any) {
      showToastRef.current(err?.message || 'Failed to load Developer Dashboard data', 'error');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const isPendingOnboardingStatus = (s: string) =>
    ['new', 'pending_payment', 'payment_verified', 'provisioning', 'provisioning_failed'].includes(s);
  const isNewPendingCustomer = (c: AdminCustomerSubscriptionRow) =>
    !c.databaseProvisioned && isPendingOnboardingStatus(c.effectiveStatus);

  // Derived metrics cleanly computed from live DB customer list
  const metrics = useMemo(() => {
    const totalCustomers = customers.length;
    const newCustomers = customers.filter((c) => isNewPendingCustomer(c)).length;
    const trialCustomers = customers.filter((c) => c.effectiveStatus === 'trial').length;
    const activeCustomers = customers.filter((c) => c.effectiveStatus === 'active').length;
    const expiredCustomers = customers.filter((c) => c.effectiveStatus === 'expired').length;
    const pendingPayments = customers.filter((c) => c.paymentStatus === 'pending' || c.paymentStatus === 'failed' || Boolean(c.hasPendingUpgrade)).length;
    const activeSubscriptions = customers.filter((c) => c.effectiveStatus === 'active' && c.paymentStatus === 'paid').length;
    return {
      totalCustomers,
      newCustomers,
      trialCustomers,
      activeCustomers,
      expiredCustomers,
      pendingPayments,
      activeSubscriptions,
    };
  }, [customers]);

  // Determine effective category filter based on active Developer section or Dashboard sub-tab
  const activeCategoryFilter = useMemo(() => {
    if (activeSection === 'new_customers') return 'new';
    if (activeSection === 'trial_customers') return 'trial';
    if (activeSection === 'active_customers') return 'active';
    if (activeSection === 'dashboard') return dashboardCategoryTab;
    return 'all';
  }, [activeSection, dashboardCategoryTab]);

  const filteredCustomers = useMemo(() => {
    const q = searchQ.trim().toLowerCase();
    return customers.filter((c) => {
      const matchesCategory =
        activeCategoryFilter === 'all' ||
        (activeCategoryFilter === 'new'
          ? isNewPendingCustomer(c)
          : c.effectiveStatus === activeCategoryFilter);
      const matchesPlan = planFilter === 'ALL' || c.planCode === planFilter || (c.hasPendingUpgrade && c.requestedPlanCode === planFilter);
      const matchesPayment =
        paymentFilter === 'all' ||
        c.paymentStatus === paymentFilter ||
        (paymentFilter === 'pending' && Boolean(c.hasPendingUpgrade));
      const matchesSearch =
        !q ||
        (c.tenantName || '').toLowerCase().includes(q) ||
        (c.customerName || '').toLowerCase().includes(q) ||
        (c.customerEmail || '').toLowerCase().includes(q) ||
        (c.phone || '').toLowerCase().includes(q) ||
        (c.planName || '').toLowerCase().includes(q) ||
        (c.tenantId || '').toLowerCase().includes(q);
      return matchesCategory && matchesPlan && matchesPayment && matchesSearch;
    });
  }, [customers, activeCategoryFilter, planFilter, paymentFilter, searchQ]);

  const filteredHistory = useMemo(() => {
    const q = searchQ.trim().toLowerCase();
    return historyRows.filter((h) => {
      const matchesPay = paymentFilter === 'all' || h.paymentStatus === paymentFilter;
      const matchesQ =
        !q ||
        (h.tenantName || '').toLowerCase().includes(q) ||
        (h.customerName || '').toLowerCase().includes(q) ||
        (h.customerEmail || '').toLowerCase().includes(q) ||
        (h.action || '').toLowerCase().includes(q) ||
        (h.newPlanName || '').toLowerCase().includes(q) ||
        (h.paymentRef || '').toLowerCase().includes(q);
      return matchesPay && matchesQ;
    });
  }, [historyRows, searchQ, paymentFilter]);

  const openViewCustomer = async (cust: AdminCustomerSubscriptionRow) => {
    setViewingCustomer(cust);
    setViewingDetail(null);
    setLoadingDetail(true);
    try {
      const res = await fetchAdminSubscriptionDetail(cust.tenantId);
      setViewingDetail(res.subscription);
    } catch (err: any) {
      showToast(err?.message || 'Could not load customer subscription history', 'error');
    } finally {
      setLoadingDetail(false);
    }
  };

  const openManageModal = (
    cust: AdminCustomerSubscriptionRow,
    mode: 'subscription' | 'trial' = 'subscription',
    opts?: { presetPlanCode?: string; presetPaymentStatus?: SubscriptionPaymentStatus }
  ) => {
    setManagingCustomer(cust);
    setManageMode(mode);
    const hasPendingReq = Boolean(cust.hasPendingUpgrade && cust.requestedPlanCode);
    const chosenCode = opts?.presetPlanCode || (hasPendingReq ? cust.requestedPlanCode! : cust.planCode) || 'STANDARD';
    setFormPlanCode(chosenCode);
    const chosenProOpt = hasPendingReq && cust.requestedProStoreOption ? cust.requestedProStoreOption : cust.proStoreOption;
    setFormProStoreOption(chosenProOpt === 5 ? 5 : 3);
    const cycle = ((hasPendingReq && cust.requestedBillingCycle ? cust.requestedBillingCycle : cust.billingCycle) || 'monthly') as BillingCycle;
    setFormCycle(cycle);

    const todayStr = new Date().toISOString().slice(0, 10);
    const startStr = isNewPendingCustomer(cust) || cust.isExpired ? todayStr : (toDateInput(cust.startDate) || todayStr);
    setFormStartDate(startStr);

    const planObj = plans.find((p) => p.code === chosenCode);
    if (mode === 'trial') {
      const exp = new Date(new Date(startStr).getTime() + 14 * 86400_000).toISOString().slice(0, 10);
      setFormTrialDays('14');
      setFormExpiryDate(cust.effectiveStatus === 'trial' ? (toDateInput(cust.expiryDate) || exp) : exp);
      setFormPaymentStatus('trial');
      setFormAmountRupees('0');
    } else {
      const days = cycle === 'yearly' ? 365 : Math.max(1, planObj?.durationDays || 30);
      const computedExp = new Date(new Date(startStr).getTime() + days * 86400_000).toISOString().slice(0, 10);
      setFormExpiryDate(cust.effectiveStatus === 'active' && !opts?.presetPlanCode && !hasPendingReq ? (toDateInput(cust.expiryDate) || computedExp) : computedExp);
      setFormPaymentStatus(opts?.presetPaymentStatus || (hasPendingReq ? 'pending' : cust.paymentStatus) || 'pending');
      const amt = planObj ? (cycle === 'yearly' ? planObj.yearlyPriceMinor : planObj.monthlyPriceMinor) : 0;
      setFormAmountRupees(String(amt / 100));
    }

    setFormPaymentRef(hasPendingReq && cust.requestedPaymentRef ? cust.requestedPaymentRef : '');
    setFormNotes((hasPendingReq && cust.requestNotes) || cust.notes || '');
  };

  const recalcDatesForPlanChange = (nextCode: string, nextCycle: BillingCycle, nextStart: string) => {
    setFormPlanCode(nextCode);
    setFormCycle(nextCycle);
    const planObj = plans.find((p) => p.code === nextCode);
    if (planObj) {
      const amt = nextCycle === 'yearly' ? planObj.yearlyPriceMinor : planObj.monthlyPriceMinor;
      setFormAmountRupees(String(amt / 100));
      if (nextCycle !== 'custom') {
        const start = nextStart ? new Date(nextStart) : new Date();
        if (!Number.isNaN(start.getTime())) {
          const days = nextCycle === 'yearly' ? 365 : Math.max(1, planObj.durationDays || 30);
          setFormExpiryDate(new Date(start.getTime() + days * 86400_000).toISOString().slice(0, 10));
        }
      }
    }
  };

  const handleSaveSubscription = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!managingCustomer) return;
    setSavingSubscription(true);
    try {
      if (manageMode === 'trial') {
        const isExtending = managingCustomer.effectiveStatus === 'trial';
        await manageCustomerTrial(managingCustomer.tenantId, {
          action: isExtending ? 'extend_trial' : 'start_trial',
          planCode: formPlanCode,
          proStoreOption: formPlanCode === 'PRO' ? formProStoreOption : null,
          startDate: formStartDate ? new Date(formStartDate + 'T00:00:00Z').toISOString() : undefined,
          expiryDate: formExpiryDate ? new Date(formExpiryDate + 'T23:59:59Z').toISOString() : undefined,
          durationDays: Math.max(1, Number(formTrialDays || 14)),
          notes: formNotes.trim() || undefined,
        });
        showToast(
          isExtending
            ? `Trial extended for ${managingCustomer.tenantName}`
            : `Trial started for ${managingCustomer.tenantName}`,
          'success'
        );
      } else {
        const res = await updateAdminSubscription(managingCustomer.tenantId, {
          planCode: formPlanCode,
          proStoreOption: formPlanCode === 'PRO' ? formProStoreOption : null,
          billingCycle: formCycle,
          startDate: formStartDate ? new Date(formStartDate + 'T00:00:00Z').toISOString() : undefined,
          expiryDate: formExpiryDate ? new Date(formExpiryDate + 'T23:59:59Z').toISOString() : undefined,
          paymentStatus: formPaymentStatus,
          amountMinor: Math.max(0, Math.round(Number(formAmountRupees || 0) * 100)),
          paymentRef: formPaymentRef.trim() || undefined,
          notes: formNotes.trim() || undefined,
        });
        showToast(res.message || 'Customer subscription updated.', res.subscription.effectiveStatus === 'active' ? 'success' : 'info');
      }
      setManagingCustomer(null);
      await loadAll();
    } catch (err: any) {
      showToast(err?.message || 'Failed to update subscription', 'error');
    } finally {
      setSavingSubscription(false);
    }
  };

  const openPlanEditor = (plan: SubscriptionPlan | null) => {
    if (plan) {
      setIsNewPlan(false);
      setEditingPlan(plan);
      setPlanCodeInput(plan.code);
      setPlanNameInput(plan.name);
      setPlanDescInput(plan.description || '');
      setPlanMonthlyInput(String((plan.monthlyPriceMinor || 0) / 100));
      setPlanYearlyInput(String((plan.yearlyPriceMinor || 0) / 100));
      setPlanDurationInput(String(plan.durationDays || 30));
      setPlanActiveInput(plan.active !== false);
      setPlanFeaturesInput({ ...plan.features });
    } else {
      setIsNewPlan(true);
      setEditingPlan({
        id: 'new',
        code: '',
        name: '',
        description: '',
        monthlyPriceMinor: 49900,
        yearlyPriceMinor: 499000,
        durationDays: 30,
        features: PLAN_FEATURES.reduce((a, f) => ({ ...a, [f.key]: f.recommendedPlan === 'STANDARD' }), {} as PlanFeatureMap),
        active: true,
        sortOrder: plans.length + 1,
      });
      setPlanCodeInput('');
      setPlanNameInput('');
      setPlanDescInput('');
      setPlanMonthlyInput('499');
      setPlanYearlyInput('4990');
      setPlanDurationInput('30');
      setPlanActiveInput(true);
      setPlanFeaturesInput(PLAN_FEATURES.reduce((a, f) => ({ ...a, [f.key]: f.recommendedPlan === 'STANDARD' }), {} as PlanFeatureMap));
    }
  };

  const handleSavePlan = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingPlan) return;
    setSavingPlan(true);
    try {
      const payload = {
        code: planCodeInput.trim().toUpperCase(),
        name: planNameInput.trim(),
        description: planDescInput.trim(),
        monthlyPriceMinor: Math.max(0, Math.round(Number(planMonthlyInput || 0) * 100)),
        yearlyPriceMinor: Math.max(0, Math.round(Number(planYearlyInput || 0) * 100)),
        durationDays: Math.max(1, Math.round(Number(planDurationInput || 30))),
        active: planActiveInput,
        features: planFeaturesInput,
      };
      if (isNewPlan) {
        await createAdminPlan(payload);
        showToast(`Created ${payload.name} plan!`, 'success');
      } else {
        await updateAdminPlan(editingPlan.id, payload);
        showToast(`Updated ${payload.name} plan!`, 'success');
      }
      setEditingPlan(null);
      await loadAll();
    } catch (err: any) {
      showToast(err?.message || 'Failed to save plan', 'error');
    } finally {
      setSavingPlan(false);
    }
  };

  const handleProvisionDb = async (row: AdminTenantDbRow, forceRetry = false) => {
    setDbBusyTenantId(row.id);
    try {
      const res = await provisionAdminTenantDb(row.id, forceRetry);
      if (res.success) {
        showToast(`Database "${res.provisioning.databaseName}" provisioned and active for ${row.shopName || row.id}`, 'success');
      } else {
        showToast(res.provisioning?.error || 'Database provisioning failed', 'error');
      }
      await loadAll();
    } catch (err: any) {
      showToast(err?.message || 'Failed to provision tenant database', 'error');
    } finally {
      setDbBusyTenantId(null);
    }
  };

  const handleBackupDb = async (row: AdminTenantDbRow) => {
    setDbBusyTenantId(row.id);
    try {
      const res = await triggerAdminTenantBackup(row.id);
      showToast(
        `Backup created (${res.backup.databaseName}): ${res.backup.tableCount} tables, ${res.backup.totalRows} rows`,
        'success'
      );
    } catch (err: any) {
      showToast(err?.message || 'Backup failed', 'error');
    } finally {
      setDbBusyTenantId(null);
    }
  };

  const handleConfirmDeleteDb = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!deletingDbTarget) return;
    setDeletingDbBusy(true);
    try {
      const res = await deleteAdminTenantDb(deletingDbTarget.id, deleteTenantRecord);
      showToast(res.message || 'Tenant database deleted successfully.', 'success');
      setDeletingDbTarget(null);
      setDeleteConfirmText('');
      setDeleteTenantRecord(false);
      await loadAll();
    } catch (err: any) {
      showToast(err?.message || 'Failed to delete tenant database', 'error');
    } finally {
      setDeletingDbBusy(false);
    }
  };

  const isCustomerTableView =
    activeSection === 'dashboard' ||
    activeSection === 'new_customers' ||
    activeSection === 'trial_customers' ||
    activeSection === 'active_customers';

  const sectionHeading = (() => {
    if (activeSection === 'new_customers') return { title: 'New Customers', sub: 'Registered customers awaiting payment verification & plan activation' };
    if (activeSection === 'trial_customers') return { title: 'Trial Customers', sub: 'Customers using a trial subscription — extend trial or convert to paid upon payment' };
    if (activeSection === 'active_customers') return { title: 'Active Customers', sub: 'Customers with active Paid subscriptions — upgrade, downgrade, or renew' };
    if (activeSection === 'plans') return { title: 'Plan Management (Standard, Pro & Premium)', sub: 'Configure monthly/yearly pricing, duration, status, and centralized feature permissions' };
    if (activeSection === 'history') return { title: 'Customer Subscription History', sub: 'Complete customer plan assignment, payment verification, renewal, and expiry audit log' };
    if (activeSection === 'databases') return { title: 'Tenant Databases (Neon Control Plane)', sub: 'Inspect isolated per-customer Neon databases, active connection pools, backups, or delete databases for offboarded clients' };
    return { title: 'Developer Dashboard', sub: 'Manage your clients, plans, payment verification, and subscriptions' };
  })();

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.15rem' }}>
      {/* Top Hero Header */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: '0.85rem',
          padding: '0.25rem 0.15rem',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.8rem' }}>
          <div
            style={{
              width: '40px',
              height: '40px',
              borderRadius: '11px',
              background: 'linear-gradient(135deg, #49364A 0%, #6D3B68 100%)',
              color: '#FFFFFF',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              boxShadow: '0 4px 12px rgba(73, 54, 74, 0.2)',
              flexShrink: 0,
            }}
          >
            <Rocket size={19} />
          </div>
          <div>
            <h2 style={{ margin: 0, fontSize: '1.25rem', fontWeight: 800, color: '#1F1620' }}>
              {sectionHeading.title}
            </h2>
            <p style={{ margin: '2px 0 0', fontSize: '0.83rem', color: '#64748b' }}>
              {sectionHeading.sub}
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={loadAll}
          disabled={loading}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '6px',
            padding: '0.45rem 0.9rem',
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

      {/* Summary KPI Cards (Always visible on Developer Dashboard & Customer Tabs) */}
      {isCustomerTableView && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))', gap: '0.85rem' }}>
          {[
            {
              label: 'Total Customers',
              val: metrics.totalCustomers,
              icon: Users,
              iconBg: '#f3e8ff',
              iconColor: '#6b21a8',
              accent: '#1F1620',
            },
            {
              label: 'Active Subscriptions',
              val: metrics.activeSubscriptions,
              icon: CheckCircle2,
              iconBg: '#dcfce7',
              iconColor: '#15803d',
              accent: '#15803d',
            },
            {
              label: 'Trial Customers',
              val: metrics.trialCustomers,
              icon: Hourglass,
              iconBg: '#fef3c7',
              iconColor: '#d97706',
              accent: '#b45309',
            },
            {
              label: 'New Customers',
              val: metrics.newCustomers,
              icon: UserPlus,
              iconBg: '#ede9fe',
              iconColor: '#5b21b6',
              accent: '#5b21b6',
            },
            {
              label: 'Pending Payments',
              val: metrics.pendingPayments,
              icon: CreditCard,
              iconBg: '#fee2e2',
              iconColor: '#dc2626',
              accent: '#b91c1c',
            },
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
                    width: '44px',
                    height: '44px',
                    borderRadius: '12px',
                    background: card.iconBg,
                    color: card.iconColor,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    flexShrink: 0,
                  }}
                >
                  <Icon size={21} />
                </div>
                <div>
                  <div style={{ fontSize: '0.76rem', fontWeight: 700, color: '#64748b' }}>{card.label}</div>
                  <div style={{ fontSize: '1.55rem', fontWeight: 800, color: card.accent, lineHeight: 1.15 }}>
                    {card.val}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* =====================================================================
          CUSTOMER MANAGEMENT TABLES (Dashboard / New / Trial / Active)
         ===================================================================== */}
      {isCustomerTableView && (
        <div
          className="card"
          style={{
            padding: '1.1rem 1.25rem',
            borderRadius: '14px',
            border: '1px solid #EBE5EB',
            background: '#FFFFFF',
          }}
        >
          {/* Category Tabs inside Dashboard */}
          {activeSection === 'dashboard' && (
            <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', marginBottom: '0.95rem', borderBottom: '1px solid #f1eef1', paddingBottom: '0.75rem' }}>
              {(
                [
                  { id: 'all', label: `All Customers (${metrics.totalCustomers})`, icon: Users },
                  { id: 'new', label: `New Customers (${metrics.newCustomers})`, icon: UserPlus },
                  { id: 'trial', label: `Trial Customers (${metrics.trialCustomers})`, icon: Hourglass },
                  { id: 'active', label: `Active Customers (${metrics.activeCustomers})`, icon: CheckCircle2 },
                  { id: 'expired', label: `Expired (${metrics.expiredCustomers})`, icon: AlertTriangle },
                ] as const
              ).map((tab) => {
                const Icon = tab.icon;
                const isAct = dashboardCategoryTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setDashboardCategoryTab(tab.id)}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '6px',
                      padding: '0.48rem 0.95rem',
                      borderRadius: '10px',
                      fontSize: '0.82rem',
                      fontWeight: 700,
                      cursor: 'pointer',
                      border: isAct ? '1.5px solid #3B1E36' : '1px solid #e2e8f0',
                      background: isAct ? '#3B1E36' : '#f8fafc',
                      color: isAct ? '#FFFFFF' : '#475569',
                    }}
                  >
                    <Icon size={14} />
                    <span>{tab.label}</span>
                  </button>
                );
              })}
            </div>
          )}

          {/* Search & Dropdown Filters */}
          <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap', alignItems: 'center' }}>
            <div style={{ position: 'relative', flex: '1 1 280px' }}>
              <Search size={15} style={{ position: 'absolute', left: '12px', top: '50%', transform: 'translateY(-50%)', color: '#94a3b8' }} />
              <input
                type="text"
                className="form-input"
                placeholder="Search by business name, owner, phone, email, or plan..."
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
              value={paymentFilter}
              onChange={(e) => setPaymentFilter(e.target.value)}
              style={{ width: 'auto', minWidth: '165px' }}
            >
              <option value="all">All Payment Status</option>
              <option value="pending">Pending</option>
              <option value="paid">Paid</option>
              <option value="failed">Failed</option>
              <option value="refunded">Refunded</option>
              <option value="trial">Trial</option>
            </select>
          </div>

          {/* Customer Overview Table */}
          <div style={{ overflowX: 'auto', marginTop: '1rem' }}>
            <table className="table" style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr style={{ borderBottom: '1.5px solid #e9e2e9', background: '#faf8fa', textAlign: 'left', fontSize: '0.74rem', color: '#64748b', textTransform: 'uppercase' }}>
                  <th style={{ padding: '0.7rem 0.6rem' }}>#</th>
                  <th style={{ padding: '0.7rem 0.6rem' }}>Business Name</th>
                  <th style={{ padding: '0.7rem 0.6rem' }}>Owner Name</th>
                  <th style={{ padding: '0.7rem 0.6rem' }}>Contact &amp; Email</th>
                  <th style={{ padding: '0.7rem 0.6rem' }}>Selected Plan</th>
                  <th style={{ padding: '0.7rem 0.6rem' }}>Payment Status</th>
                  <th style={{ padding: '0.7rem 0.6rem' }}>Customer Status</th>
                  <th style={{ padding: '0.7rem 0.6rem' }}>Duration / Dates</th>
                  <th style={{ padding: '0.7rem 0.6rem', textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredCustomers.length === 0 ? (
                  <tr>
                    <td colSpan={9} style={{ padding: '2.2rem', textAlign: 'center', color: '#64748b' }}>
                      No customer businesses found in this category.
                    </td>
                  </tr>
                ) : (
                  filteredCustomers.map((c, idx) => (
                    <tr key={c.tenantId} style={{ borderBottom: '1px solid #f1eef1', fontSize: '0.84rem' }}>
                      <td style={{ padding: '0.75rem 0.6rem', color: '#64748b', fontWeight: 700 }}>{idx + 1}</td>
                      <td style={{ padding: '0.75rem 0.6rem' }}>
                        <div style={{ fontWeight: 700, color: '#1F1620' }}>{c.tenantName || c.tenantId}</div>
                        <div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>
                          {c.businessType || 'retail'} • {c.usersCount} user{c.usersCount === 1 ? '' : 's'}
                        </div>
                      </td>
                      <td style={{ padding: '0.75rem 0.6rem', fontWeight: 600, color: '#334155' }}>
                        {c.customerName || 'Business Owner'}
                      </td>
                      <td style={{ padding: '0.75rem 0.6rem' }}>
                        <div style={{ fontSize: '0.8rem', fontWeight: 600, color: '#1e293b' }}>
                          {c.phone || 'No phone'}
                        </div>
                        <div style={{ fontSize: '0.73rem', color: '#64748b' }}>
                          {c.customerEmail || 'No email'}
                        </div>
                      </td>
                      <td style={{ padding: '0.75rem 0.6rem' }}>
                        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: '3px' }}>
                          <span
                            style={{
                              ...planBadgeStyle(c.planCode),
                              padding: '3px 10px',
                              borderRadius: '999px',
                              fontSize: '0.74rem',
                              fontWeight: 700,
                              display: 'inline-block',
                            }}
                          >
                            {c.planName}{c.planCode === 'PRO' && c.proStoreOption ? ` (${c.proStoreOption} Stores)` : ''}
                          </span>
                          {c.hasPendingUpgrade && c.requestedPlanName && (
                            <span
                              style={{
                                fontSize: '0.68rem',
                                fontWeight: 700,
                                padding: '2px 7px',
                                borderRadius: '6px',
                                background: '#fef3c7',
                                color: '#92400e',
                                border: '1px solid #fde68a',
                              }}
                            >
                              Upgrade Req: {c.requestedPlanName}{c.requestedPlanCode === 'PRO' && c.requestedProStoreOption ? ` (${c.requestedProStoreOption} Stores)` : ''}
                            </span>
                          )}
                        </div>
                      </td>
                      <td style={{ padding: '0.75rem 0.6rem' }}>
                        <span
                          style={{
                            ...paymentBadgeStyle(c.paymentStatus),
                            padding: '3px 10px',
                            borderRadius: '999px',
                            fontSize: '0.74rem',
                            fontWeight: 700,
                            textTransform: 'capitalize',
                            display: 'inline-block',
                          }}
                        >
                          {c.paymentStatus}
                        </span>
                      </td>
                      <td style={{ padding: '0.75rem 0.6rem' }}>
                        <span
                          style={{
                            ...statusBadgeStyle(c.effectiveStatus),
                            padding: '3px 10px',
                            borderRadius: '999px',
                            fontSize: '0.74rem',
                            fontWeight: 700,
                            textTransform: 'capitalize',
                            display: 'inline-block',
                          }}
                        >
                          {c.effectiveStatus}
                        </span>
                      </td>
                      <td style={{ padding: '0.75rem 0.6rem', fontSize: '0.76rem', color: '#334155' }}>
                        {isNewPendingCustomer(c) ? (
                          <div>
                            <div style={{ color: '#64748b' }}>Reg: {fmtDate(c.registeredAt || c.startDate)}</div>
                            <div style={{ fontWeight: 600, color: c.effectiveStatus === 'provisioning_failed' ? '#dc2626' : '#7e22ce' }}>
                              {c.effectiveStatus === 'provisioning'
                                ? 'Provisioning DB...'
                                : c.effectiveStatus === 'provisioning_failed'
                                ? 'DB Provisioning Failed'
                                : 'Awaiting Payment'}
                            </div>
                          </div>
                        ) : (
                          <div>
                            <div style={{ textTransform: 'capitalize', fontWeight: 600 }}>
                              {c.billingCycle} • {fmtDate(c.startDate)}
                            </div>
                            <div style={{ fontWeight: 700, color: c.isExpired ? '#dc2626' : '#0f172a' }}>
                              Exp: {fmtDate(c.expiryDate)} {c.isExpired ? '' : `(${c.daysRemaining}d)`}
                            </div>
                          </div>
                        )}
                      </td>
                      <td style={{ padding: '0.75rem 0.6rem', textAlign: 'right', whiteSpace: 'nowrap' }}>
                        <div style={{ display: 'inline-flex', gap: '0.4rem', flexWrap: 'nowrap', alignItems: 'center', justifyContent: 'flex-end' }}>
                          {isNewPendingCustomer(c) && (
                            <>
                              {renderDevActionBtn({
                                label: 'Activate Plan',
                                variant: 'primary',
                                icon: <Check size={15} strokeWidth={2.3} />,
                                onClick: () => openManageModal(c, 'subscription', { presetPaymentStatus: 'paid' }),
                              })}
                              {renderDevActionBtn({
                                label: 'Start Trial',
                                variant: 'secondary',
                                icon: <Hourglass size={15} strokeWidth={2.1} />,
                                onClick: () => openManageModal(c, 'trial'),
                              })}
                            </>
                          )}

                          {c.effectiveStatus === 'trial' && (
                            <>
                              {renderDevActionBtn({
                                label: 'Convert to Paid',
                                variant: 'success',
                                icon: <CheckCircle2 size={15} strokeWidth={2.2} />,
                                onClick: () => openManageModal(c, 'subscription', { presetPaymentStatus: 'paid' }),
                              })}
                              {renderDevActionBtn({
                                label: 'Extend Trial',
                                variant: 'secondary',
                                icon: <Clock size={15} strokeWidth={2.1} />,
                                onClick: () => openManageModal(c, 'trial'),
                              })}
                            </>
                          )}

                          {(c.effectiveStatus === 'active' || c.effectiveStatus === 'expired') &&
                            renderDevActionBtn({
                              label: c.isExpired || c.effectiveStatus === 'expired' ? 'Renew / Manage' : 'Manage / Upgrade',
                              variant: 'plum',
                              icon: <Sliders size={15} strokeWidth={2.1} />,
                              onClick: () => openManageModal(c, 'subscription'),
                            })}

                          {((c.scheduledUpgrades && c.scheduledUpgrades.length > 0) ||
                            scheduledRows.some((s: any) => s.tenantId === c.tenantId && s.status === 'scheduled')) &&
                            renderDevActionBtn({
                              label: `Scheduled (${(c.scheduledUpgrades?.length || scheduledRows.filter((s: any) => s.tenantId === c.tenantId && s.status === 'scheduled').length)})`,
                              variant: 'plum',
                              icon: <Clock size={15} strokeWidth={2.1} />,
                              onClick: () => {
                                const list = c.scheduledUpgrades?.length
                                  ? c.scheduledUpgrades
                                  : scheduledRows.filter((s: any) => s.tenantId === c.tenantId && s.status === 'scheduled');
                                const init: Record<string, { start: string; expiry: string }> = {};
                                list.forEach((s: any) => {
                                  init[s.id] = {
                                    start: s.scheduledStartDate ? new Date(s.scheduledStartDate).toISOString().slice(0, 10) : '',
                                    expiry: s.scheduledExpiryDate ? new Date(s.scheduledExpiryDate).toISOString().slice(0, 10) : '',
                                  };
                                });
                                setSchedDates(init);
                                setManageScheduledCustomer({ ...c, scheduledUpgrades: list });
                              },
                            })}

                          {renderDevActionBtn({
                            label: 'View Details',
                            variant: 'secondary',
                            icon: <Eye size={15} strokeWidth={2.1} />,
                            onClick: () => openViewCustomer(c),
                          })}

                          {renderDevActionBtn({
                            label: 'Delete Client & DB',
                            variant: 'danger',
                            icon: <Trash2 size={15} strokeWidth={2.1} />,
                            onClick: () => {
                              const existingDbRow = tenantDbs.find((t) => t.id === c.tenantId);
                              setDeletingDbTarget(
                                existingDbRow || {
                                  id: c.tenantId,
                                  shopName: c.tenantName || c.tenantId,
                                  ownerName: c.customerName || null,
                                  email: c.customerEmail || null,
                                  mobileNumber: c.phone || null,
                                  databaseName: c.databaseName || null,
                                  databaseHost: null,
                                  subscriptionPlan: c.planCode,
                                  subscriptionStatus: c.effectiveStatus,
                                  paymentStatus: c.paymentStatus,
                                  provisioningStatus: c.provisioningStatus || null,
                                  provisioningError: null,
                                  provisionedAt: null,
                                  createdAt: c.registeredAt || c.startDate,
                                  updatedAt: c.startDate,
                                }
                              );
                              setDeleteConfirmText('');
                              setDeleteTenantRecord(true);
                            },
                          })}
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* =====================================================================
          PLAN MANAGEMENT SECTION
         ===================================================================== */}
      {activeSection === 'plans' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
            <div style={{ fontSize: '0.85rem', color: '#475569' }}>
              Configure Standard, Pro, and Premium pricing, billing durations, status, and module permissions centrally.
            </div>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => openPlanEditor(null)}
              style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', background: '#3B1E36' }}
            >
              <Plus size={16} />
              Create Custom Plan
            </button>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '1rem' }}>
            {plans.map((plan) => {
              const enabledCount = Object.values(plan.features || {}).filter(Boolean).length;
              return (
                <div
                  key={plan.id}
                  className="card"
                  style={{
                    padding: '1.25rem',
                    display: 'flex',
                    flexDirection: 'column',
                    justifyContent: 'space-between',
                    gap: '1rem',
                    opacity: plan.active ? 1 : 0.72,
                    border: plan.code === 'PREMIUM' ? '1.5px solid #c084fc' : plan.code === 'PRO' ? '1.5px solid #49364A' : '1.5px solid #e2e8f0',
                  }}
                >
                  <div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '0.5rem' }}>
                      <div>
                        <span style={{ ...planBadgeStyle(plan.code), padding: '3px 10px', borderRadius: '999px', fontSize: '0.72rem', fontWeight: 800 }}>
                          {plan.code}
                        </span>
                        <h3 style={{ margin: '0.5rem 0 0.25rem', fontSize: '1.2rem', fontWeight: 800, color: '#0f172a' }}>
                          {plan.name}
                        </h3>
                      </div>
                      <span
                        style={{
                          padding: '3px 9px',
                          borderRadius: '8px',
                          fontSize: '0.72rem',
                          fontWeight: 700,
                          background: plan.active ? '#dcfce7' : '#fee2e2',
                          color: plan.active ? '#15803d' : '#b91c1c',
                        }}
                      >
                        {plan.active ? 'Active' : 'Inactive'}
                      </span>
                    </div>

                    <p style={{ margin: '0.25rem 0 0.85rem', fontSize: '0.82rem', color: '#64748b', lineHeight: 1.45 }}>
                      {plan.description || 'No description'}
                    </p>

                    <div style={{ display: 'flex', gap: '1rem', padding: '0.75rem', borderRadius: '10px', background: '#FAF8FA', marginBottom: '0.85rem' }}>
                      <div>
                        <div style={{ fontSize: '0.7rem', color: '#64748b', fontWeight: 600 }}>Monthly</div>
                        <div style={{ fontSize: '1.15rem', fontWeight: 800, color: '#0f172a' }}>{fmtINR(plan.monthlyPriceMinor)}</div>
                      </div>
                      <div style={{ borderLeft: '1px solid #e2e8f0', paddingLeft: '1rem' }}>
                        <div style={{ fontSize: '0.7rem', color: '#64748b', fontWeight: 600 }}>Yearly</div>
                        <div style={{ fontSize: '1.15rem', fontWeight: 800, color: '#0f172a' }}>{fmtINR(plan.yearlyPriceMinor)}</div>
                      </div>
                      <div style={{ borderLeft: '1px solid #e2e8f0', paddingLeft: '1rem' }}>
                        <div style={{ fontSize: '0.7rem', color: '#64748b', fontWeight: 600 }}>Duration</div>
                        <div style={{ fontSize: '1.05rem', fontWeight: 700, color: '#334155' }}>{plan.durationDays}d</div>
                      </div>
                    </div>

                    <div style={{ fontSize: '0.76rem', fontWeight: 700, color: '#475569', marginBottom: '0.45rem' }}>
                      Included Features ({enabledCount}/{featureCatalog.length})
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.32rem', maxHeight: '220px', overflowY: 'auto' }}>
                      {featureCatalog.map((f) => {
                        const on = Boolean(plan.features?.[f.key]);
                        return (
                          <div key={f.key} style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '0.78rem', color: on ? '#0f172a' : '#94a3b8' }}>
                            {on ? <CheckCircle2 size={14} color="#16a34a" /> : <XCircle size={14} color="#cbd5e1" />}
                            <span style={{ textDecoration: on ? 'none' : 'line-through' }}>{f.label}</span>
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  <div style={{ display: 'flex', gap: '0.45rem', justifyContent: 'flex-end', alignItems: 'center', borderTop: '1px solid #f1f5f9', paddingTop: '0.85rem' }}>
                    {renderDevActionBtn({
                      label: 'Configure Plan',
                      variant: 'primary',
                      icon: <Edit3 size={15} strokeWidth={2.1} />,
                      onClick: () => openPlanEditor(plan),
                    })}
                    {renderDevActionBtn({
                      label: plan.active ? 'Deactivate Plan' : 'Activate Plan',
                      variant: plan.active ? 'danger' : 'success',
                      icon: plan.active ? <XCircle size={15} strokeWidth={2.1} /> : <CheckCircle2 size={15} strokeWidth={2.1} />,
                      onClick: async () => {
                        try {
                          await toggleAdminPlanStatus(plan.id, !plan.active);
                          showToast(`${plan.name} plan ${!plan.active ? 'activated' : 'deactivated'}`, 'success');
                          await loadAll();
                        } catch (err: any) {
                          showToast(err?.message || 'Failed to update plan status', 'error');
                        }
                      },
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* =====================================================================
          CUSTOMER SUBSCRIPTION HISTORY SECTION
         ===================================================================== */}
      {activeSection === 'history' && (
        <div className="card" style={{ padding: '1.15rem 1.25rem', borderRadius: '14px', border: '1px solid #EBE5EB' }}>
          <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap', alignItems: 'center', marginBottom: '0.9rem' }}>
            <div style={{ position: 'relative', flex: '1 1 260px' }}>
              <Search size={15} style={{ position: 'absolute', left: '12px', top: '50%', transform: 'translateY(-50%)', color: '#94a3b8' }} />
              <input
                type="text"
                className="form-input"
                placeholder="Search history by business, plan, action, or payment ref..."
                value={searchQ}
                onChange={(e) => setSearchQ(e.target.value)}
                style={{ paddingLeft: '36px', width: '100%' }}
              />
            </div>
            <select
              className="form-input"
              value={paymentFilter}
              onChange={(e) => setPaymentFilter(e.target.value)}
              style={{ width: 'auto', minWidth: '175px' }}
            >
              <option value="all">All Payment Status</option>
              <option value="paid">Paid</option>
              <option value="pending">Pending</option>
              <option value="failed">Failed</option>
              <option value="refunded">Refunded</option>
              <option value="trial">Trial</option>
            </select>
          </div>

          <div style={{ overflowX: 'auto' }}>
            <table className="table" style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr style={{ borderBottom: '1.5px solid #e9e2e9', background: '#faf8fa', textAlign: 'left', fontSize: '0.74rem', color: '#64748b', textTransform: 'uppercase' }}>
                  <th style={{ padding: '0.68rem 0.6rem' }}>Timestamp</th>
                  <th style={{ padding: '0.68rem 0.6rem' }}>Business Name</th>
                  <th style={{ padding: '0.68rem 0.6rem' }}>Action</th>
                  <th style={{ padding: '0.68rem 0.6rem' }}>Plan Change</th>
                  <th style={{ padding: '0.68rem 0.6rem' }}>Status Change</th>
                  <th style={{ padding: '0.68rem 0.6rem' }}>Amount / Payment</th>
                  <th style={{ padding: '0.68rem 0.6rem' }}>Performed By</th>
                </tr>
              </thead>
              <tbody>
                {filteredHistory.length === 0 ? (
                  <tr>
                    <td colSpan={7} style={{ padding: '2rem', textAlign: 'center', color: '#64748b' }}>
                      No subscription history records match your search.
                    </td>
                  </tr>
                ) : (
                  filteredHistory.map((h) => (
                    <tr key={h.id} style={{ borderBottom: '1px solid #f1eef1', fontSize: '0.82rem' }}>
                      <td style={{ padding: '0.68rem 0.6rem', color: '#475569' }}>{fmtDateTime(h.createdAt)}</td>
                      <td style={{ padding: '0.68rem 0.6rem' }}>
                        <div style={{ fontWeight: 700, color: '#1F1620' }}>{h.tenantName || h.tenantId}</div>
                        <div style={{ fontSize: '0.72rem', color: '#64748b' }}>{h.customerName}</div>
                      </td>
                      <td style={{ padding: '0.68rem 0.6rem', textTransform: 'capitalize', fontWeight: 700 }}>
                        {h.action.replace(/_/g, ' ')}
                      </td>
                      <td style={{ padding: '0.68rem 0.6rem' }}>
                        {h.previousPlanName && h.previousPlanName !== h.newPlanName
                          ? `${h.previousPlanName} → ${h.newPlanName || ''}`
                          : h.newPlanName || '—'}
                      </td>
                      <td style={{ padding: '0.68rem 0.6rem', textTransform: 'capitalize' }}>
                        {h.previousStatus && h.previousStatus !== h.newStatus
                          ? `${h.previousStatus} → ${h.newStatus || ''}`
                          : h.newStatus || '—'}
                      </td>
                      <td style={{ padding: '0.68rem 0.6rem' }}>
                        <span style={{ fontWeight: 700 }}>{fmtINR(h.amountMinor)}</span>{' '}
                        <span style={{ ...paymentBadgeStyle(h.paymentStatus), padding: '1px 7px', borderRadius: '999px', fontSize: '0.7rem', fontWeight: 700, textTransform: 'capitalize' }}>
                          {h.paymentStatus}
                        </span>
                        {h.paymentRef && <div style={{ fontSize: '0.7rem', color: '#64748b' }}>Ref: {h.paymentRef}</div>}
                      </td>
                      <td style={{ padding: '0.68rem 0.6rem', color: '#475569' }}>
                        <div>{h.performedByName || 'System'}</div>
                        {h.notes && <div style={{ fontSize: '0.71rem', color: '#94a3b8', maxWidth: '210px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={h.notes}>{h.notes}</div>}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* =====================================================================
          SECTION 5: TENANT DATABASES (NEON CONTROL PLANE)
         ===================================================================== */}
      {activeSection === 'databases' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          {/* Status Banner */}
          <div
            className="card"
            style={{
              padding: '1rem 1.25rem',
              borderRadius: '14px',
              border: '1px solid #EBE5EB',
              background: '#FFFFFF',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: '0.85rem',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
              <div
                style={{
                  width: '40px',
                  height: '40px',
                  borderRadius: '10px',
                  background: neonConfigured ? '#dcfce7' : '#fef3c7',
                  color: neonConfigured ? '#15803d' : '#b45309',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <Server size={20} />
              </div>
              <div>
                <div style={{ fontSize: '0.92rem', fontWeight: 800, color: '#1F1620' }}>
                  {neonConfigured
                    ? `Neon API Provisioning Active (${provisionMode} mode)`
                    : 'Neon API Key Not Configured (Legacy Shared Fallback)'}
                </div>
                <div style={{ fontSize: '0.78rem', color: '#64748b', marginTop: '2px' }}>
                  {tenantDbs.length} registered shop{tenantDbs.length === 1 ? '' : 's'} •{' '}
                  {tenantDbs.filter((t) => Boolean(t.databaseName)).length} isolated DB
                  {tenantDbs.filter((t) => Boolean(t.databaseName)).length === 1 ? '' : 's'} •{' '}
                  {activePools.length} active connection pool{activePools.length === 1 ? '' : 's'}
                </div>
              </div>
            </div>

            <div style={{ position: 'relative', minWidth: '260px', flex: '0 1 320px' }}>
              <Search size={15} style={{ position: 'absolute', left: '11px', top: '50%', transform: 'translateY(-50%)', color: '#94a3b8' }} />
              <input
                className="form-input"
                placeholder="Search shop, database name, email..."
                value={searchQ}
                onChange={(e) => setSearchQ(e.target.value)}
                style={{ paddingLeft: '34px' }}
              />
            </div>
          </div>

          {/* Tenant Databases Table */}
          <div
            className="card"
            style={{
              padding: '1.1rem 1.25rem',
              borderRadius: '14px',
              border: '1px solid #EBE5EB',
              background: '#FFFFFF',
            }}
          >
            <div style={{ overflowX: 'auto' }}>
              <table className="table" style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead>
                  <tr style={{ borderBottom: '1.5px solid #e9e2e9', background: '#faf8fa', textAlign: 'left', fontSize: '0.74rem', color: '#64748b', textTransform: 'uppercase' }}>
                    <th style={{ padding: '0.68rem 0.6rem' }}>Shop / Tenant ID</th>
                    <th style={{ padding: '0.68rem 0.6rem' }}>Owner Contact</th>
                    <th style={{ padding: '0.68rem 0.6rem' }}>Neon Database & Host</th>
                    <th style={{ padding: '0.68rem 0.6rem' }}>Provisioning</th>
                    <th style={{ padding: '0.68rem 0.6rem' }}>Plan / Payment</th>
                    <th style={{ padding: '0.68rem 0.6rem', textAlign: 'right' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {tenantDbs
                    .filter((t) => {
                      const q = searchQ.trim().toLowerCase();
                      if (!q) return true;
                      return (
                        (t.shopName || '').toLowerCase().includes(q) ||
                        (t.id || '').toLowerCase().includes(q) ||
                        (t.databaseName || '').toLowerCase().includes(q) ||
                        (t.email || '').toLowerCase().includes(q)
                      );
                    })
                    .map((t) => {
                      const poolInfo = activePools.find((p) => p.tenantId === t.id);
                      const prov = String(t.provisioningStatus || 'legacy_shared').toLowerCase();
                      const isBusy = dbBusyTenantId === t.id;
                      return (
                        <tr key={t.id} style={{ borderBottom: '1px solid #f1eef1', fontSize: '0.82rem' }}>
                          <td style={{ padding: '0.72rem 0.6rem' }}>
                            <div style={{ fontWeight: 700, color: '#1F1620' }}>{t.shopName || t.id}</div>
                            <div style={{ fontSize: '0.71rem', color: '#64748b', fontFamily: 'monospace' }}>{t.id}</div>
                          </td>
                          <td style={{ padding: '0.72rem 0.6rem' }}>
                            <div style={{ fontWeight: 600, color: '#334155' }}>{t.ownerName || 'Owner'}</div>
                            <div style={{ fontSize: '0.72rem', color: '#64748b' }}>{t.email || '—'}</div>
                            {t.mobileNumber && <div style={{ fontSize: '0.71rem', color: '#94a3b8' }}>{t.mobileNumber}</div>}
                          </td>
                          <td style={{ padding: '0.72rem 0.6rem' }}>
                            {t.databaseName ? (
                              <div>
                                <div style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontWeight: 700, color: '#0f172a', fontFamily: 'monospace', fontSize: '0.78rem' }}>
                                  <Database size={13} style={{ color: '#4f46e5' }} />
                                  <span>{t.databaseName}</span>
                                </div>
                                <div style={{ fontSize: '0.7rem', color: '#64748b', maxWidth: '240px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={t.databaseHost || ''}>
                                  {t.databaseHost || 'Neon Host'}
                                </div>
                                {poolInfo && (
                                  <span style={{ display: 'inline-block', marginTop: '3px', fontSize: '0.67rem', fontWeight: 700, background: '#dcfce7', color: '#15803d', padding: '1px 7px', borderRadius: '999px' }}>
                                    ● Live Pool
                                  </span>
                                )}
                              </div>
                            ) : (
                              <span style={{ fontSize: '0.74rem', color: '#94a3b8', fontStyle: 'italic' }}>
                                Not provisioned (Shared / Pending)
                              </span>
                            )}
                          </td>
                          <td style={{ padding: '0.72rem 0.6rem' }}>
                            <span
                              style={{
                                ...statusBadgeStyle(prov === 'deleted' ? 'cancelled' : prov === 'legacy_shared' ? 'trial' : prov),
                                padding: '3px 9px',
                                borderRadius: '999px',
                                fontSize: '0.71rem',
                                fontWeight: 700,
                                textTransform: 'capitalize',
                              }}
                            >
                              {prov.replace(/_/g, ' ')}
                            </span>
                            {t.provisioningError && (
                              <div style={{ fontSize: '0.69rem', color: '#dc2626', marginTop: '3px', maxWidth: '200px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={t.provisioningError}>
                                {t.provisioningError}
                              </div>
                            )}
                          </td>
                          <td style={{ padding: '0.72rem 0.6rem' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap' }}>
                              <span style={{ ...planBadgeStyle(t.subscriptionPlan || 'STANDARD'), padding: '2px 8px', borderRadius: '999px', fontSize: '0.7rem', fontWeight: 700 }}>
                                {t.subscriptionPlan || 'STANDARD'}
                              </span>
                              <span style={{ ...paymentBadgeStyle(t.paymentStatus || 'pending'), padding: '2px 8px', borderRadius: '999px', fontSize: '0.7rem', fontWeight: 700, textTransform: 'capitalize' }}>
                                {t.paymentStatus || 'pending'}
                              </span>
                            </div>
                          </td>
                          <td style={{ padding: '0.72rem 0.6rem', textAlign: 'right', whiteSpace: 'nowrap' }}>
                            <div style={{ display: 'inline-flex', gap: '0.4rem', alignItems: 'center', justifyContent: 'flex-end' }}>
                              {(!t.databaseName || prov === 'provisioning_failed' || prov === 'deleted') &&
                                renderDevActionBtn({
                                  label: isBusy ? 'Working...' : prov === 'provisioning_failed' ? 'Retry Provision' : 'Provision DB',
                                  variant: 'primary',
                                  disabled: isBusy,
                                  icon: isBusy ? <RefreshCw size={15} className="spin" /> : <Database size={15} strokeWidth={2.1} />,
                                  onClick: () => handleProvisionDb(t, prov === 'provisioning_failed'),
                                })}
                              {t.databaseName &&
                                renderDevActionBtn({
                                  label: 'Export Isolated DB Backup',
                                  variant: 'secondary',
                                  disabled: isBusy,
                                  icon: <HardDriveDownload size={15} strokeWidth={2.1} />,
                                  onClick: () => handleBackupDb(t),
                                })}
                              {renderDevActionBtn({
                                label: 'Delete Customer DB',
                                variant: 'danger',
                                disabled: isBusy,
                                icon: <Trash2 size={15} strokeWidth={2.1} />,
                                onClick: () => {
                                  setDeletingDbTarget(t);
                                  setDeleteConfirmText('');
                                  setDeleteTenantRecord(false);
                                },
                              })}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* =====================================================================
          MODAL 1: VIEW CUSTOMER & SUBSCRIPTION DETAILS
         ===================================================================== */}
      {viewingCustomer && (
        <div className="modal-backdrop" onClick={() => setViewingCustomer(null)} style={{ zIndex: 1300 }}>
          <div
            className="modal-card"
            onClick={(e) => e.stopPropagation()}
            style={{
              maxWidth: '780px',
              width: '95%',
              maxHeight: '90vh',
              background: '#ffffff',
              borderRadius: '18px',
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
              boxShadow: '0 25px 60px -15px rgba(15, 23, 42, 0.35)',
              border: '1px solid #e2e8f0',
              padding: 0,
            }}
          >
            {/* Fixed Modal Header */}
            <div
              style={{
                padding: '1.15rem 1.45rem',
                borderBottom: '1px solid #e2e8f0',
                background: '#ffffff',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'flex-start',
                gap: '1rem',
                flexShrink: 0,
              }}
            >
              <div style={{ minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                  <h3 style={{ margin: 0, fontSize: '1.18rem', fontWeight: 800, color: '#1F1620' }}>
                    {viewingCustomer.tenantName || viewingCustomer.tenantId}
                  </h3>
                  <span style={{ ...planBadgeStyle(viewingCustomer.planCode), padding: '3px 10px', borderRadius: '999px', fontSize: '0.72rem', fontWeight: 700 }}>
                    {viewingCustomer.planName}{viewingCustomer.planCode === 'PRO' && viewingCustomer.proStoreOption ? ` (${viewingCustomer.proStoreOption} Stores)` : ''}
                  </span>
                  <span style={{ ...statusBadgeStyle(viewingCustomer.effectiveStatus), padding: '3px 10px', borderRadius: '999px', fontSize: '0.72rem', fontWeight: 700, textTransform: 'capitalize' }}>
                    {viewingCustomer.effectiveStatus}
                  </span>
                  <span style={{ ...paymentBadgeStyle(viewingCustomer.paymentStatus), padding: '3px 10px', borderRadius: '999px', fontSize: '0.72rem', fontWeight: 700, textTransform: 'capitalize' }}>
                    Payment: {viewingCustomer.paymentStatus}
                  </span>
                </div>
                <div style={{ fontSize: '0.79rem', color: '#64748b', marginTop: '5px' }}>
                  Tenant ID: <code style={{ background: '#f1f5f9', padding: '1px 6px', borderRadius: '5px', color: '#334155' }}>{viewingCustomer.tenantId}</code> • Registered: {fmtDate(viewingCustomer.registeredAt || viewingCustomer.startDate)}
                </div>
              </div>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setViewingCustomer(null)}
                aria-label="Close customer details"
                style={{ padding: '0.35rem 0.65rem', borderRadius: '8px', flexShrink: 0 }}
              >
                ✕
              </button>
            </div>

            {/* Scrollable Body */}
            <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '1.25rem 1.45rem', background: '#ffffff' }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '0.8rem', marginBottom: '1.15rem' }}>
                <div style={{ background: '#FAF8FA', borderRadius: '12px', padding: '0.9rem', border: '1px solid #ece4ec', minWidth: 0 }}>
                  <div style={{ fontSize: '0.7rem', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.03em' }}>Owner &amp; Contact</div>
                  <div style={{ fontWeight: 700, color: '#1F1620', marginTop: '5px', fontSize: '0.9rem', overflowWrap: 'anywhere' }}>{viewingCustomer.customerName}</div>
                  <div style={{ fontSize: '0.78rem', color: '#475569', display: 'flex', alignItems: 'center', gap: '6px', marginTop: '4px' }}>
                    <Phone size={12} style={{ flexShrink: 0 }} /> <span>{viewingCustomer.phone || 'Not provided'}</span>
                  </div>
                  <div style={{ fontSize: '0.78rem', color: '#475569', display: 'flex', alignItems: 'flex-start', gap: '6px', marginTop: '3px', overflowWrap: 'anywhere' }}>
                    <Mail size={12} style={{ flexShrink: 0, marginTop: '3px' }} /> <span>{viewingCustomer.customerEmail || 'Not provided'}</span>
                  </div>
                </div>

                <div style={{ background: '#FAF8FA', borderRadius: '12px', padding: '0.9rem', border: '1px solid #ece4ec', minWidth: 0 }}>
                  <div style={{ fontSize: '0.7rem', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.03em' }}>Subscription Period</div>
                  <div style={{ fontSize: '0.88rem', fontWeight: 700, color: '#1F1620', marginTop: '5px' }}>
                    {fmtDate(viewingCustomer.startDate)} → {fmtDate(viewingCustomer.expiryDate)}
                  </div>
                  <div style={{ fontSize: '0.78rem', color: '#475569', marginTop: '4px', textTransform: 'capitalize' }}>
                    Duration: {viewingCustomer.billingCycle} • {viewingCustomer.isExpired ? 'Expired' : `${viewingCustomer.daysRemaining}d remaining`}
                  </div>
                  <div style={{ fontSize: '0.75rem', color: '#64748b', marginTop: '3px' }}>
                    Activated by: {viewingCustomer.activatedByName || 'Not activated yet'}
                  </div>
                </div>

                <div style={{ background: '#FAF8FA', borderRadius: '12px', padding: '0.9rem', border: '1px solid #ece4ec', minWidth: 0 }}>
                  <div style={{ fontSize: '0.7rem', fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.03em' }}>Business Metrics</div>
                  <div style={{ fontSize: '0.88rem', fontWeight: 700, color: '#1F1620', marginTop: '5px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <Building2 size={14} style={{ flexShrink: 0 }} /> {viewingCustomer.branchesCount} Branch(es) • {viewingCustomer.usersCount} User(s)
                  </div>
                  <div style={{ fontSize: '0.78rem', color: '#475569', marginTop: '4px', textTransform: 'capitalize' }}>
                    Type: {viewingCustomer.businessType || 'retail'} {viewingCustomer.gstin ? `• GST: ${viewingCustomer.gstin}` : ''}
                  </div>
                </div>
              </div>

              <div style={{ marginBottom: '1.15rem' }}>
                <div style={{ fontSize: '0.84rem', fontWeight: 800, marginBottom: '0.5rem', color: '#1F1620' }}>
                  Effective Feature Access ({Object.values(viewingCustomer.effectiveFeatures || {}).filter(Boolean).length}/{featureCatalog.length} unlocked)
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.45rem' }}>
                  {featureCatalog.map((f) => {
                    const unlocked = Boolean(viewingCustomer.effectiveFeatures?.[f.key]);
                    return (
                      <span
                        key={f.key}
                        style={{
                          fontSize: '0.74rem',
                          fontWeight: 600,
                          padding: '4px 10px',
                          borderRadius: '8px',
                          background: unlocked ? '#dcfce7' : '#f1f5f9',
                          color: unlocked ? '#15803d' : '#94a3b8',
                          border: unlocked ? '1px solid #bbf7d0' : '1px solid #e2e8f0',
                        }}
                      >
                        {unlocked ? '✓ ' : '✕ '}
                        {f.label}
                      </span>
                    );
                  })}
                </div>
              </div>

              <div>
                <div style={{ fontSize: '0.84rem', fontWeight: 800, marginBottom: '0.5rem', color: '#1F1620' }}>
                  Customer Subscription History
                </div>
                {loadingDetail ? (
                  <div style={{ fontSize: '0.82rem', color: '#64748b', padding: '0.75rem', background: '#FAF8FA', borderRadius: '10px', border: '1px solid #ece4ec' }}>Loading history...</div>
                ) : (viewingDetail?.history || []).length === 0 ? (
                  <div style={{ fontSize: '0.82rem', color: '#64748b', padding: '0.75rem', background: '#FAF8FA', borderRadius: '10px', border: '1px solid #ece4ec' }}>No history entries yet.</div>
                ) : (
                  <div style={{ border: '1px solid #e2e8f0', borderRadius: '12px', overflow: 'hidden', background: '#ffffff' }}>
                    {(viewingDetail?.history || []).map((h, idx, arr) => (
                      <div
                        key={h.id}
                        style={{
                          padding: '0.65rem 0.85rem',
                          borderBottom: idx < arr.length - 1 ? '1px solid #f1f5f9' : 'none',
                          background: idx % 2 === 0 ? '#ffffff' : '#fafafb',
                          fontSize: '0.8rem',
                          display: 'flex',
                          justifyContent: 'space-between',
                          gap: '0.75rem',
                        }}
                      >
                        <div style={{ color: '#1F1620' }}>
                          <strong style={{ textTransform: 'capitalize' }}>{h.action.replace(/_/g, ' ')}</strong>
                          {h.newPlanName && ` • ${h.newPlanName}`}
                          {h.newStatus && ` → ${h.newStatus}`}
                          {h.notes && <div style={{ color: '#64748b', fontSize: '0.74rem', marginTop: '2px' }}>{h.notes}</div>}
                        </div>
                        <div style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                          <div style={{ fontWeight: 700, color: '#1F1620' }}>{fmtINR(h.amountMinor)} ({h.paymentStatus})</div>
                          <div style={{ color: '#64748b', fontSize: '0.72rem', marginTop: '2px' }}>{fmtDate(h.createdAt)} • {h.performedByName || 'System'}</div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* Fixed Footer */}
            <div
              style={{
                padding: '0.9rem 1.45rem',
                borderTop: '1px solid #e2e8f0',
                background: '#f8fafc',
                display: 'flex',
                justifyContent: 'flex-end',
                gap: '0.6rem',
                flexShrink: 0,
              }}
            >
              <button type="button" className="btn btn-secondary" onClick={() => setViewingCustomer(null)}>Close</button>
              <button
                type="button"
                className="btn btn-primary"
                style={{ background: '#3B1E36' }}
                onClick={() => {
                  const target = viewingCustomer;
                  setViewingCustomer(null);
                  openManageModal(target, 'subscription');
                }}
              >
                Manage Subscription
              </button>
            </div>
          </div>
        </div>
      )}

      {/* =====================================================================
          MODAL 2: PAYMENT-BASED SUBSCRIPTION ACTIVATION / TRIAL / PAYMENT
         ===================================================================== */}
      {managingCustomer && (
        <div className="modal-backdrop" onClick={() => setManagingCustomer(null)} style={{ zIndex: 1300 }}>
          <div
            className="modal-card"
            onClick={(e) => e.stopPropagation()}
            style={{
              maxWidth: '660px',
              width: '95%',
              maxHeight: '90vh',
              background: '#ffffff',
              borderRadius: '18px',
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
              boxShadow: '0 25px 60px -15px rgba(15, 23, 42, 0.35)',
              border: '1px solid #e2e8f0',
              padding: 0,
            }}
          >
            {/* Fixed Modal Header */}
            <div
              style={{
                padding: '1.1rem 1.45rem 0.95rem',
                borderBottom: '1px solid #e2e8f0',
                background: '#ffffff',
                flexShrink: 0,
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '1rem', marginBottom: '0.85rem' }}>
                <div style={{ minWidth: 0 }}>
                  <h3 style={{ margin: 0, fontSize: '1.15rem', fontWeight: 800, color: '#1F1620' }}>
                    {manageMode === 'trial'
                      ? `Manage Trial: ${managingCustomer.tenantName}`
                      : `Manage Subscription: ${managingCustomer.tenantName}`}
                  </h3>
                  <div style={{ fontSize: '0.79rem', color: '#64748b', marginTop: '3px', overflowWrap: 'anywhere' }}>
                    Owner: {managingCustomer.customerName} ({managingCustomer.customerEmail || managingCustomer.phone || managingCustomer.tenantId})
                  </div>
                </div>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setManagingCustomer(null)}
                  aria-label="Close modal"
                  style={{ padding: '0.35rem 0.65rem', borderRadius: '8px', flexShrink: 0 }}
                >
                  ✕
                </button>
              </div>

              {/* Mode Switcher Tabs */}
              <div style={{ display: 'flex', gap: '0.45rem' }}>
                {(
                  [
                    { id: 'subscription', label: 'Paid Plan & Activation' },
                    { id: 'trial', label: 'Trial Subscription' },
                  ] as const
                ).map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => {
                      setManageMode(m.id);
                      if (m.id === 'trial') {
                        setFormPaymentStatus('trial');
                        setFormAmountRupees('0');
                        const exp = new Date(new Date(formStartDate || new Date().toISOString().slice(0, 10)).getTime() + Number(formTrialDays || 14) * 86400_000).toISOString().slice(0, 10);
                        setFormExpiryDate(exp);
                      }
                    }}
                    style={{
                      flex: 1,
                      padding: '0.48rem 0.6rem',
                      borderRadius: '9px',
                      fontSize: '0.78rem',
                      fontWeight: 700,
                      cursor: 'pointer',
                      border: manageMode === m.id ? '1.5px solid #3B1E36' : '1px solid #cbd5e1',
                      background: manageMode === m.id ? '#3B1E36' : '#f8fafc',
                      color: manageMode === m.id ? '#FFFFFF' : '#475569',
                    }}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            </div>

            <form
              onSubmit={handleSaveSubscription}
              style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, overflow: 'hidden' }}
            >
              {/* Scrollable Body */}
              <div
                style={{
                  flex: 1,
                  minHeight: 0,
                  overflowY: 'auto',
                  padding: '1.15rem 1.45rem',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '0.85rem',
                  background: '#ffffff',
                }}
              >
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.85rem' }}>
                  <div>
                    <label className="form-label">Select Plan</label>
                    <select
                      className="form-input"
                      value={formPlanCode}
                      onChange={(e) => recalcDatesForPlanChange(e.target.value, formCycle, formStartDate)}
                    >
                      {plans.map((p) => (
                        <option key={p.id} value={p.code}>
                          {p.name} ({fmtINR(p.monthlyPriceMinor)}/mo)
                        </option>
                      ))}
                    </select>
                  </div>

                  {formPlanCode === 'PRO' && (
                    <div style={{ gridColumn: '1 / -1', background: '#faf5fb', border: '1px solid #dccae0', borderRadius: '10px', padding: '0.75rem 0.9rem' }}>
                      <label className="form-label" style={{ marginBottom: '0.45rem', display: 'block' }}>Pro Store Option</label>
                      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.6rem' }}>
                        {([3, 5] as const).map((stores) => {
                          const selected = formProStoreOption === stores;
                          return (
                            <button
                              key={stores}
                              type="button"
                              onClick={() => setFormProStoreOption(stores)}
                              style={{
                                textAlign: 'left',
                                padding: '0.6rem 0.75rem',
                                borderRadius: '9px',
                                border: selected ? '1.5px solid #4a284b' : '1px solid #cbd5e1',
                                background: selected ? '#3a203b' : '#ffffff',
                                color: selected ? '#ffffff' : '#1e293b',
                                cursor: 'pointer',
                              }}
                            >
                              <div style={{ fontWeight: 800, fontSize: '0.84rem' }}>{stores} Stores</div>
                              <div style={{ fontSize: '0.72rem', opacity: 0.85, marginTop: '2px' }}>
                                {stores} Branches · {stores} Managers · {stores === 5 ? 7 : 5} Counters/Branch · 15,000 Products
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {manageMode === 'trial' ? (
                    <div>
                      <label className="form-label">Trial Duration (Days)</label>
                      <input
                        type="number"
                        min={1}
                        max={90}
                        className="form-input"
                        value={formTrialDays}
                        onChange={(e) => {
                          const d = Math.max(1, Number(e.target.value || 14));
                          setFormTrialDays(e.target.value);
                          const start = formStartDate ? new Date(formStartDate) : new Date();
                          if (!Number.isNaN(start.getTime())) {
                            setFormExpiryDate(new Date(start.getTime() + d * 86400_000).toISOString().slice(0, 10));
                          }
                        }}
                      />
                    </div>
                  ) : (
                    <div>
                      <label className="form-label">Billing Duration</label>
                      <select
                        className="form-input"
                        value={formCycle}
                        onChange={(e) => recalcDatesForPlanChange(formPlanCode, e.target.value as BillingCycle, formStartDate)}
                      >
                        <option value="monthly">Monthly</option>
                        <option value="yearly">Yearly (365 Days)</option>
                        <option value="custom">Custom Duration</option>
                      </select>
                    </div>
                  )}

                  <div>
                    <label className="form-label">Start Date</label>
                    <input
                      type="date"
                      className="form-input"
                      value={formStartDate}
                      onChange={(e) => {
                        setFormStartDate(e.target.value);
                        if (manageMode === 'trial') {
                          const d = Math.max(1, Number(formTrialDays || 14));
                          if (e.target.value) {
                            setFormExpiryDate(new Date(new Date(e.target.value).getTime() + d * 86400_000).toISOString().slice(0, 10));
                          }
                        } else if (formCycle !== 'custom' && e.target.value) {
                          recalcDatesForPlanChange(formPlanCode, formCycle, e.target.value);
                        }
                      }}
                    />
                  </div>

                  <div>
                    <label className="form-label">Expiry Date</label>
                    <input
                      type="date"
                      className="form-input"
                      value={formExpiryDate}
                      onChange={(e) => setFormExpiryDate(e.target.value)}
                    />
                  </div>

                  {manageMode !== 'trial' && (
                    <>
                      <div>
                        <label className="form-label">Payment Status</label>
                        <select
                          className="form-input"
                          value={formPaymentStatus}
                          onChange={(e) => setFormPaymentStatus(e.target.value as SubscriptionPaymentStatus)}
                        >
                          <option value="pending">Pending (Not Activated)</option>
                          <option value="paid">Paid (Activates Plan)</option>
                          <option value="failed">Failed (No Paid Access)</option>
                          <option value="refunded">Refunded</option>
                        </select>
                      </div>

                      <div>
                        <label className="form-label">Payment Amount (₹)</label>
                        <input
                          type="number"
                          min={0}
                          className="form-input"
                          value={formAmountRupees}
                          onChange={(e) => setFormAmountRupees(e.target.value)}
                        />
                      </div>
                    </>
                  )}
                </div>

                {manageMode !== 'trial' && (
                  <div>
                    <label className="form-label">Payment Reference / Transaction ID</label>
                    <input
                      type="text"
                      className="form-input"
                      placeholder="e.g. UPI-REF-892341 or TXN-2026-01"
                      value={formPaymentRef}
                      onChange={(e) => setFormPaymentRef(e.target.value)}
                    />
                  </div>
                )}

                <div>
                  <label className="form-label">Notes</label>
                  <input
                    type="text"
                    className="form-input"
                    placeholder="Optional activation or payment verification note..."
                    value={formNotes}
                    onChange={(e) => setFormNotes(e.target.value)}
                  />
                </div>

                {/* Payment-Based Activation Policy Preview Banner */}
                {manageMode !== 'trial' && (
                  <div
                    style={{
                      padding: '0.75rem 0.9rem',
                      borderRadius: '10px',
                      fontSize: '0.8rem',
                      lineHeight: 1.45,
                      background: formPaymentStatus === 'paid' ? '#f0fdf4' : '#fffbeb',
                      border: formPaymentStatus === 'paid' ? '1px solid #86efac' : '1px solid #fde68a',
                      color: formPaymentStatus === 'paid' ? '#166534' : '#92400e',
                    }}
                  >
                    {formPaymentStatus === 'paid' ? (
                      <>
                        <strong>Payment is Paid:</strong> Saving will immediately activate{' '}
                        <strong>{formPlanCode}{formPlanCode === 'PRO' ? ` (${formProStoreOption} Stores)` : ''}</strong> ({formCycle}) for{' '}
                        <strong>{managingCustomer.tenantName}</strong> only, set status to{' '}
                        <strong>Active</strong> through <strong>{formExpiryDate || 'computed date'}</strong>, and unlock plan features for this customer.
                      </>
                    ) : (
                      <>
                        <strong>Payment is {formPaymentStatus.toUpperCase()}:</strong> Plan selection will be saved, but paid subscription will{' '}
                        <strong>NOT activate</strong> and paid features remain locked until payment status is changed to{' '}
                        <strong>Paid</strong>. Customer stays in their current category ({managingCustomer.effectiveStatus}).
                      </>
                    )}
                  </div>
                )}
              </div>

              {/* Fixed Footer */}
              <div
                style={{
                  padding: '0.9rem 1.45rem',
                  borderTop: '1px solid #e2e8f0',
                  background: '#f8fafc',
                  display: 'flex',
                  justifyContent: 'flex-end',
                  gap: '0.6rem',
                  flexShrink: 0,
                }}
              >
                <button type="button" className="btn btn-secondary" onClick={() => setManagingCustomer(null)} disabled={savingSubscription}>
                  Cancel
                </button>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={savingSubscription}
                  style={{ background: manageMode !== 'trial' && formPaymentStatus === 'paid' ? '#059669' : '#3B1E36' }}
                >
                  {savingSubscription
                    ? 'Saving...'
                    : manageMode === 'trial'
                    ? 'Save Trial Subscription'
                    : formPaymentStatus === 'paid'
                    ? 'Confirm Paid & Activate Plan'
                    : 'Save Without Activating'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* =====================================================================
          MODAL 3: CONFIGURE PLAN & FEATURE MATRIX
         ===================================================================== */}
      {editingPlan && (
        <div className="modal-backdrop" onClick={() => setEditingPlan(null)} style={{ zIndex: 1300 }}>
          <div
            className="modal-card"
            onClick={(e) => e.stopPropagation()}
            style={{
              maxWidth: '760px',
              width: '95%',
              maxHeight: '90vh',
              background: '#ffffff',
              borderRadius: '18px',
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
              boxShadow: '0 25px 60px -15px rgba(15, 23, 42, 0.35)',
              border: '1px solid #e2e8f0',
              padding: 0,
            }}
          >
            {/* Fixed Modal Header */}
            <div
              style={{
                padding: '1.1rem 1.45rem',
                borderBottom: '1px solid #e2e8f0',
                background: '#ffffff',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                flexShrink: 0,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <Sliders size={18} color="#49364A" />
                <h3 style={{ margin: 0, fontSize: '1.15rem', fontWeight: 800, color: '#1F1620' }}>
                  {isNewPlan ? 'Create Subscription Plan' : `Configure ${editingPlan.name} Plan`}
                </h3>
              </div>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setEditingPlan(null)}
                aria-label="Close plan modal"
                style={{ padding: '0.35rem 0.65rem', borderRadius: '8px' }}
              >
                ✕
              </button>
            </div>

            <form
              onSubmit={handleSavePlan}
              style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, overflow: 'hidden' }}
            >
              <div
                style={{
                  flex: 1,
                  minHeight: 0,
                  overflowY: 'auto',
                  padding: '1.15rem 1.45rem',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '0.9rem',
                  background: '#ffffff',
                }}
              >
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.8rem' }}>
                  <div>
                    <label className="form-label">Plan Name</label>
                    <input type="text" className="form-input" required value={planNameInput} onChange={(e) => setPlanNameInput(e.target.value)} />
                  </div>
                  <div>
                    <label className="form-label">Plan Code</label>
                    <input
                      type="text"
                      className="form-input"
                      required
                      disabled={!isNewPlan}
                      value={planCodeInput}
                      onChange={(e) => setPlanCodeInput(e.target.value.toUpperCase())}
                    />
                  </div>
                  <div>
                    <label className="form-label">Monthly Price (₹)</label>
                    <input type="number" min={0} className="form-input" required value={planMonthlyInput} onChange={(e) => setPlanMonthlyInput(e.target.value)} />
                  </div>
                  <div>
                    <label className="form-label">Yearly Price (₹)</label>
                    <input type="number" min={0} className="form-input" required value={planYearlyInput} onChange={(e) => setPlanYearlyInput(e.target.value)} />
                  </div>
                  <div>
                    <label className="form-label">Default Duration (Days)</label>
                    <input type="number" min={1} className="form-input" required value={planDurationInput} onChange={(e) => setPlanDurationInput(e.target.value)} />
                  </div>
                  <div style={{ display: 'flex', alignItems: 'flex-end', paddingBottom: '0.4rem' }}>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontWeight: 700, fontSize: '0.85rem' }}>
                      <input type="checkbox" checked={planActiveInput} onChange={(e) => setPlanActiveInput(e.target.checked)} />
                      Plan is Active
                    </label>
                  </div>
                </div>

                <div>
                  <label className="form-label">Description</label>
                  <input type="text" className="form-input" value={planDescInput} onChange={(e) => setPlanDescInput(e.target.value)} />
                </div>

                <div>
                  <div style={{ fontSize: '0.84rem', fontWeight: 800, marginBottom: '0.5rem', color: '#1F1620' }}>
                    Included Module &amp; Feature Permissions
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '0.5rem' }}>
                    {featureCatalog.map((f) => {
                      const checked = Boolean(planFeaturesInput[f.key]);
                      return (
                        <label
                          key={f.key}
                          style={{
                            display: 'flex',
                            alignItems: 'flex-start',
                            gap: '8px',
                            padding: '0.55rem 0.65rem',
                            borderRadius: '9px',
                            border: checked ? '1.5px solid #49364A' : '1px solid #e2e8f0',
                            background: checked ? '#FAF8FA' : '#ffffff',
                            cursor: 'pointer',
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(e) =>
                              setPlanFeaturesInput((prev) => ({
                                ...prev,
                                [f.key]: e.target.checked,
                              }))
                            }
                            style={{ marginTop: '3px', accentColor: '#49364A' }}
                          />
                          <div>
                            <div style={{ fontSize: '0.8rem', fontWeight: 700, color: '#1F1620' }}>{f.label}</div>
                            <div style={{ fontSize: '0.7rem', color: '#64748b' }}>{f.category}</div>
                          </div>
                        </label>
                      );
                    })}
                  </div>
                </div>
              </div>

              {/* Fixed Modal Footer */}
              <div
                style={{
                  padding: '0.9rem 1.45rem',
                  borderTop: '1px solid #e2e8f0',
                  background: '#f8fafc',
                  display: 'flex',
                  justifyContent: 'flex-end',
                  gap: '0.6rem',
                  flexShrink: 0,
                }}
              >
                <button type="button" className="btn btn-secondary" onClick={() => setEditingPlan(null)} disabled={savingPlan}>
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary" disabled={savingPlan} style={{ background: '#3B1E36' }}>
                  {savingPlan ? 'Saving...' : 'Save Plan Configuration'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* =====================================================================
          MODAL 4: DELETE TENANT DATABASE CONFIRMATION (OFFBOARDING)
         ===================================================================== */}
      {deletingDbTarget && (
        <div className="modal-backdrop" onClick={() => !deletingDbBusy && setDeletingDbTarget(null)} style={{ zIndex: 1350 }}>
          <div
            className="modal-card"
            onClick={(e) => e.stopPropagation()}
            style={{
              maxWidth: '490px',
              width: '94%',
              background: '#ffffff',
              borderRadius: '18px',
              overflow: 'hidden',
              boxShadow: '0 25px 60px -15px rgba(15, 23, 42, 0.35)',
              border: '1px solid #fecaca',
              padding: 0,
            }}
          >
            <div style={{ padding: '1.15rem 1.35rem', borderBottom: '1px solid #fee2e2', background: '#fef2f2', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', color: '#b91c1c' }}>
                <Trash2 size={19} />
                <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 800 }}>Delete Customer Database</h3>
              </div>
              <button type="button" className="btn btn-secondary" onClick={() => setDeletingDbTarget(null)} disabled={deletingDbBusy} style={{ padding: '0.25rem 0.6rem' }}>
                ✕
              </button>
            </div>
            <form onSubmit={handleConfirmDeleteDb} style={{ padding: '1.25rem 1.35rem', display: 'flex', flexDirection: 'column', gap: '0.9rem' }}>
              <div style={{ fontSize: '0.84rem', color: '#334155', lineHeight: 1.5 }}>
                You are about to permanently delete the isolated Neon PostgreSQL database for{' '}
                <strong>{deletingDbTarget.shopName || deletingDbTarget.id}</strong>
                {deletingDbTarget.databaseName ? (
                  <>
                    {' '}
                    (<code style={{ background: '#f1f5f9', padding: '1px 5px', borderRadius: '4px' }}>{deletingDbTarget.databaseName}</code>)
                  </>
                ) : null}
                . All invoices, products, customers, and stock records inside that database will be permanently removed.
              </div>

              <label style={{ display: 'flex', alignItems: 'flex-start', gap: '8px', padding: '0.65rem 0.75rem', borderRadius: '10px', background: '#f8fafc', border: '1px solid #e2e8f0', cursor: 'pointer', fontSize: '0.8rem', color: '#334155' }}>
                <input
                  type="checkbox"
                  checked={deleteTenantRecord}
                  onChange={(e) => setDeleteTenantRecord(e.target.checked)}
                  style={{ marginTop: '2px' }}
                />
                <span>
                  <strong>Also delete shop account from Master Database</strong> (removes login directory & subscription history; leave unchecked to keep an audit trail as Cancelled)
                </span>
              </label>

              <div>
                <label className="form-label" style={{ fontSize: '0.79rem', color: '#475569' }}>
                  Type <strong>DELETE</strong> to confirm permanent deletion:
                </label>
                <input
                  className="form-input"
                  value={deleteConfirmText}
                  onChange={(e) => setDeleteConfirmText(e.target.value)}
                  placeholder="DELETE"
                  required
                />
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.6rem', marginTop: '0.25rem' }}>
                <button type="button" className="btn btn-secondary" onClick={() => setDeletingDbTarget(null)} disabled={deletingDbBusy}>
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={deletingDbBusy || deleteConfirmText.trim().toUpperCase() !== 'DELETE'}
                  style={{
                    padding: '0.55rem 1rem',
                    borderRadius: '9px',
                    border: 'none',
                    background: deleteConfirmText.trim().toUpperCase() === 'DELETE' ? '#dc2626' : '#fca5a5',
                    color: '#ffffff',
                    fontSize: '0.83rem',
                    fontWeight: 700,
                    cursor: deleteConfirmText.trim().toUpperCase() === 'DELETE' && !deletingDbBusy ? 'pointer' : 'not-allowed',
                  }}
                >
                  {deletingDbBusy ? 'Deleting...' : 'Delete Database Permanently'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      {/* SCHEDULED PLANS MODULE (RENEWALS & UPGRADES QUEUED AFTER CURRENT PLAN) */}
      {(controlledSection || internalSection) === 'schedule' && (
        <div style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '14px', padding: '1.25rem', marginBottom: '1.25rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem', marginBottom: '1rem' }}>
            <div>
              <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 800, color: '#0f172a' }}>
                Scheduled Plan Renewals &amp; Upgrades
              </h3>
              <p style={{ margin: '0.2rem 0 0 0', fontSize: '0.82rem', color: '#64748b' }}>
                Paid renewals and upgrades queued to activate automatically after the customer&apos;s current active plan expires.
              </p>
            </div>
            <button
              type="button"
              onClick={loadAll}
              style={{
                padding: '0.45rem 0.85rem',
                borderRadius: '8px',
                border: '1px solid #cbd5e1',
                background: '#f8fafc',
                color: '#0f172a',
                fontSize: '0.8rem',
                fontWeight: 700,
                cursor: 'pointer',
              }}
            >
              Refresh
            </button>
          </div>

          {scheduledRows.length === 0 ? (
            <div style={{ padding: '2rem', textAlign: 'center', color: '#64748b', fontSize: '0.88rem', background: '#f8fafc', borderRadius: '10px' }}>
              No scheduled renewals or upgrades found.
            </div>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.82rem' }}>
                <thead>
                  <tr style={{ borderBottom: '1px solid #e2e8f0', textAlign: 'left', color: '#475569' }}>
                    <th style={{ padding: '0.6rem 0.75rem' }}>Store / Customer</th>
                    <th style={{ padding: '0.6rem 0.75rem' }}>Current Plan</th>
                    <th style={{ padding: '0.6rem 0.75rem' }}>Scheduled Plan</th>
                    <th style={{ padding: '0.6rem 0.75rem' }}>Type</th>
                    <th style={{ padding: '0.6rem 0.75rem' }}>Cycle &amp; Amount</th>
                    <th style={{ padding: '0.6rem 0.75rem' }}>Activates On</th>
                    <th style={{ padding: '0.6rem 0.75rem' }}>New Expiry</th>
                    <th style={{ padding: '0.6rem 0.75rem' }}>Status</th>
                    <th style={{ padding: '0.6rem 0.75rem', textAlign: 'right' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {scheduledRows.map((row: any) => (
                    <tr key={row.id} style={{ borderBottom: '1px solid #f1f5f9' }}>
                      <td style={{ padding: '0.65rem 0.75rem', fontWeight: 700, color: '#0f172a' }}>
                        {row.tenantName}
                        {row.tenantPhone && <div style={{ fontSize: '0.74rem', fontWeight: 500, color: '#64748b' }}>{row.tenantPhone}</div>}
                      </td>
                      <td style={{ padding: '0.65rem 0.75rem', fontWeight: 600, color: '#334155' }}>
                        {row.currentPlanCode || row.activePlanCode || 'STANDARD'}
                      </td>
                      <td style={{ padding: '0.65rem 0.75rem', fontWeight: 700, color: '#4f46e5' }}>
                        {row.scheduledPlanCode}
                        {row.proStoreOption ? ` (${row.proStoreOption} Stores)` : ''}
                      </td>
                      <td style={{ padding: '0.65rem 0.75rem' }}>
                        <span style={{
                          padding: '0.2rem 0.55rem',
                          borderRadius: '999px',
                          fontSize: '0.72rem',
                          fontWeight: 700,
                          background: row.actionType === 'renew' ? '#e0f2fe' : '#ede9fe',
                          color: row.actionType === 'renew' ? '#0369a1' : '#6d28d9',
                          textTransform: 'uppercase',
                        }}>
                          {row.actionType}
                        </span>
                      </td>
                      <td style={{ padding: '0.65rem 0.75rem' }}>
                        <span style={{ textTransform: 'capitalize', fontWeight: 600 }}>{row.billingCycle}</span>
                        <div style={{ fontSize: '0.75rem', color: '#64748b' }}>{fmtINR(row.amountMinor)}</div>
                      </td>
                      <td style={{ padding: '0.65rem 0.75rem', color: '#334155' }}>
                        {row.scheduledStartDate ? new Date(row.scheduledStartDate).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '—'}
                      </td>
                      <td style={{ padding: '0.65rem 0.75rem', color: '#334155' }}>
                        {row.scheduledExpiryDate ? new Date(row.scheduledExpiryDate).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '—'}
                      </td>
                      <td style={{ padding: '0.65rem 0.75rem' }}>
                        <span style={{
                          padding: '0.2rem 0.55rem',
                          borderRadius: '999px',
                          fontSize: '0.72rem',
                          fontWeight: 700,
                          background: row.status === 'activated' || row.status === 'active' ? '#dcfce7' : '#fef3c7',
                          color: row.status === 'activated' || row.status === 'active' ? '#15803d' : '#b45309',
                          textTransform: 'uppercase',
                        }}>
                          {row.status}
                        </span>
                      </td>
                      <td style={{ padding: '0.65rem 0.75rem', textAlign: 'right' }}>
                        {row.status === 'scheduled' && (
                          <button
                            type="button"
                            onClick={() => {
                              setSchedDates({
                                [row.id]: {
                                  start: row.scheduledStartDate ? new Date(row.scheduledStartDate).toISOString().slice(0, 10) : '',
                                  expiry: row.scheduledExpiryDate ? new Date(row.scheduledExpiryDate).toISOString().slice(0, 10) : '',
                                },
                              });
                              setManageScheduledCustomer({
                                tenantId: row.tenantId,
                                tenantName: row.tenantName,
                                scheduledUpgrades: [row],
                              } as any);
                            }}
                            style={{
                              padding: '0.35rem 0.75rem',
                              borderRadius: '8px',
                              border: '1px solid #D5C3D6',
                              background: '#F3EDF3',
                              color: '#49364A',
                              fontSize: '0.76rem',
                              fontWeight: 700,
                              cursor: 'pointer',
                            }}
                          >
                            Manage
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
      {/* MANAGE SCHEDULED PLANS MODAL */}
      {manageScheduledCustomer && (
        <div className="modal-overlay" style={{ zIndex: 1200 }}>
          <div className="modal-content" style={{ maxWidth: '680px', width: '94%', padding: '1.5rem', borderRadius: '16px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem' }}>
              <div>
                <h3 style={{ margin: 0, fontSize: '1.08rem', fontWeight: 800, color: '#49364A' }}>
                  Manage Scheduled Plans — {manageScheduledCustomer.tenantName}
                </h3>
                <p style={{ margin: '0.2rem 0 0 0', fontSize: '0.8rem', color: '#64748b' }}>
                  Reschedule dates, activate immediately, or cancel queued plan upgrades.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setManageScheduledCustomer(null)}
                style={{ border: '1px solid #D5C3D6', background: '#F3EDF3', color: '#49364A', borderRadius: '8px', padding: '0.35rem 0.7rem', fontWeight: 700, cursor: 'pointer' }}
              >
                Close
              </button>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem', maxHeight: '65vh', overflowY: 'auto' }}>
              {(manageScheduledCustomer.scheduledUpgrades || []).map((sp: any) => {
                const d = schedDates[sp.id] || {
                  start: sp.scheduledStartDate ? new Date(sp.scheduledStartDate).toISOString().slice(0, 10) : '',
                  expiry: sp.scheduledExpiryDate ? new Date(sp.scheduledExpiryDate).toISOString().slice(0, 10) : '',
                };
                const runAction = async (action: 'reschedule' | 'activate_now' | 'cancel') => {
                  setSchedActionBusy(`${sp.id}:${action}`);
                  try {
                    const res = await fetch(
                      `/api/admin/subscriptions/${encodeURIComponent(manageScheduledCustomer.tenantId)}/scheduled/${encodeURIComponent(sp.id)}`,
                      {
                        method: 'POST',
                        headers: {
                          'Content-Type': 'application/json',
                          Authorization: `Bearer ${localStorage.getItem('billing_token') || localStorage.getItem('token') || ''}`,
                        },
                        body: JSON.stringify({
                          action,
                          scheduledStartDate: d.start,
                          scheduledExpiryDate: d.expiry,
                        }),
                      }
                    );
                    const data = await res.json().catch(() => ({}));
                    if (!res.ok) throw new Error(data?.error || data?.message || 'Action failed');
                    showToastRef.current(
                      action === 'activate_now'
                        ? 'Scheduled plan activated immediately.'
                        : action === 'cancel'
                          ? 'Scheduled plan cancelled.'
                          : 'Scheduled dates updated.',
                      'success'
                    );
                    setManageScheduledCustomer(null);
                    await loadAll();
                  } catch (err: any) {
                    showToastRef.current(err?.message || 'Failed to update scheduled plan', 'error');
                  } finally {
                    setSchedActionBusy(null);
                  }
                };
                return (
                  <div key={sp.id} style={{ border: '1px solid #D5C3D6', background: '#F3EDF3', borderRadius: '12px', padding: '0.95rem' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem', marginBottom: '0.65rem' }}>
                      <div style={{ fontWeight: 800, color: '#49364A', fontSize: '0.92rem' }}>
                        {sp.planCode || sp.scheduledPlanCode} • {String(sp.billingCycle || 'monthly').toUpperCase()} • {fmtINR(sp.amountMinor)}
                      </div>
                      {sp.paymentRef && (
                        <span style={{ fontSize: '0.75rem', color: '#475569', fontFamily: 'monospace' }}>Ref: {sp.paymentRef}</span>
                      )}
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem', marginBottom: '0.75rem' }}>
                      <div>
                        <label style={{ display: 'block', fontSize: '0.74rem', fontWeight: 700, color: '#49364A', marginBottom: '0.25rem' }}>
                          Scheduled Start Date
                        </label>
                        <input
                          type="date"
                          value={d.start}
                          onChange={(e) => setSchedDates((prev) => ({ ...prev, [sp.id]: { ...d, start: e.target.value } }))}
                          style={{ width: '100%', padding: '0.45rem 0.6rem', borderRadius: '8px', border: '1px solid #cbd5e1', fontSize: '0.82rem' }}
                        />
                      </div>
                      <div>
                        <label style={{ display: 'block', fontSize: '0.74rem', fontWeight: 700, color: '#49364A', marginBottom: '0.25rem' }}>
                          Scheduled Expiry Date
                        </label>
                        <input
                          type="date"
                          value={d.expiry}
                          onChange={(e) => setSchedDates((prev) => ({ ...prev, [sp.id]: { ...d, expiry: e.target.value } }))}
                          style={{ width: '100%', padding: '0.45rem 0.6rem', borderRadius: '8px', border: '1px solid #cbd5e1', fontSize: '0.82rem' }}
                        />
                      </div>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem', flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        disabled={Boolean(schedActionBusy)}
                        onClick={() => runAction('reschedule')}
                        style={{ padding: '0.42rem 0.85rem', borderRadius: '8px', border: '1px solid #49364A', background: '#ffffff', color: '#49364A', fontSize: '0.78rem', fontWeight: 700, cursor: 'pointer' }}
                      >
                        {schedActionBusy === `${sp.id}:reschedule` ? 'Saving...' : 'Save Dates'}
                      </button>
                      <button
                        type="button"
                        disabled={Boolean(schedActionBusy)}
                        onClick={() => runAction('activate_now')}
                        style={{ padding: '0.42rem 0.85rem', borderRadius: '8px', border: 'none', background: '#49364A', color: '#ffffff', fontSize: '0.78rem', fontWeight: 700, cursor: 'pointer' }}
                      >
                        {schedActionBusy === `${sp.id}:activate_now` ? 'Activating...' : 'Activate Now'}
                      </button>
                      <button
                        type="button"
                        disabled={Boolean(schedActionBusy)}
                        onClick={() => runAction('cancel')}
                        style={{ padding: '0.42rem 0.85rem', borderRadius: '8px', border: '1px solid #fca5a5', background: '#fef2f2', color: '#dc2626', fontSize: '0.78rem', fontWeight: 700, cursor: 'pointer' }}
                      >
                        {schedActionBusy === `${sp.id}:cancel` ? 'Cancelling...' : 'Cancel Plan'}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
