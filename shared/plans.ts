// shared/plans.ts
// Centralized source of truth for subscription plans, configurable features, and module/tab permissions.

export type FeatureKey =
  | 'dashboard'
  | 'pos'
  | 'items'
  | 'barcode_management'
  | 'wholesale'
  | 'inventory'
  | 'stock_transfer'
  | 'purchases'
  | 'suppliers'
  | 'customers'
  | 'accounts'
  | 'expenses'
  | 'gst'
  | 'promotions'
  | 'loyalty'
  | 'advanced_reports'
  | 'advanced_analytics'
  | 'user_management';

export type PlanCode = 'STANDARD' | 'PRO' | 'PREMIUM' | string;
export type SubscriptionStatus = 'new' | 'trial' | 'active' | 'expired' | 'suspended' | 'cancelled';
export type SubscriptionPaymentStatus = 'pending' | 'paid' | 'failed' | 'refunded' | 'trial' | 'waived';
export type BillingCycle = 'monthly' | 'yearly' | 'custom';

export interface PlanFeatureMeta {
  key: FeatureKey;
  label: string;
  description: string;
  category: 'Core' | 'Inventory' | 'Finance & Tax' | 'Growth & Analytics' | 'Administration';
  recommendedPlan: 'STANDARD' | 'PRO' | 'PREMIUM';
}

export const PLAN_FEATURES: PlanFeatureMeta[] = [
  {
    key: 'dashboard',
    label: 'Executive Dashboard',
    description: 'Daily sales overview, shift status cards, and quick operational shortcuts',
    category: 'Core',
    recommendedPlan: 'STANDARD',
  },
  {
    key: 'pos',
    label: 'POS Counter & Retail Billing',
    description: 'Fast retail counter checkout, thermal receipts, cash shifts, and returns',
    category: 'Core',
    recommendedPlan: 'STANDARD',
  },
  {
    key: 'items',
    label: 'Products & Categories',
    description: 'Product master catalog, categories, HSN codes, and Excel product import',
    category: 'Core',
    recommendedPlan: 'STANDARD',
  },
  {
    key: 'barcode_management',
    label: 'Barcode Management',
    description: 'Generate barcodes, print single labels, bulk barcode printing, and multi-barcode linking',
    category: 'Inventory',
    recommendedPlan: 'PRO',
  },
  {
    key: 'wholesale',
    label: 'Wholesale Billing',
    description: 'B2B wholesale tax invoices, bulk pricing tiers, and wholesale customer management',
    category: 'Core',
    recommendedPlan: 'PRO',
  },
  {
    key: 'inventory',
    label: 'Inventory Hub & Stock Adjustments',
    description: 'Branch-level stock ledger, physical stock counts, and stock adjustments',
    category: 'Inventory',
    recommendedPlan: 'STANDARD',
  },
  {
    key: 'stock_transfer',
    label: 'Stock Transfer',
    description: 'Inter-branch stock transfer dispatch, receipt acceptance, and transit tracking',
    category: 'Inventory',
    recommendedPlan: 'PRO',
  },
  {
    key: 'purchases',
    label: 'Purchase Management',
    description: 'Vendor purchase invoices, inward stock register & purchase returns',
    category: 'Finance & Tax',
    recommendedPlan: 'STANDARD',
  },
  {
    key: 'suppliers',
    label: 'Supplier Management',
    description: 'Supplier directory, GSTIN records & supplier payable tracking',
    category: 'Finance & Tax',
    recommendedPlan: 'STANDARD',
  },
  {
    key: 'customers',
    label: 'Customer Management',
    description: 'Customer directory, purchase ledger, and credit receivables',
    category: 'Core',
    recommendedPlan: 'STANDARD',
  },
  {
    key: 'accounts',
    label: 'Accounts & Finance',
    description: 'Sales invoices, payments, receivables, payables, and day closing',
    category: 'Finance & Tax',
    recommendedPlan: 'STANDARD',
  },
  {
    key: 'expenses',
    label: 'Expense Management',
    description: 'Operational expenses, vendor GST ITC tracking, and petty cash vouchers',
    category: 'Finance & Tax',
    recommendedPlan: 'PREMIUM',
  },
  {
    key: 'gst',
    label: 'GST Filing & Compliance',
    description: 'GST overview, GSTR-1, GSTR-2B ITC reconciliation, and GSTR-3B preparation',
    category: 'Finance & Tax',
    recommendedPlan: 'PRO',
  },
  {
    key: 'promotions',
    label: 'Discounts & Offers',
    description: 'Automated promotional campaigns, coupons, and cart discount rules',
    category: 'Growth & Analytics',
    recommendedPlan: 'PRO',
  },
  {
    key: 'loyalty',
    label: 'Customer Loyalty Management',
    description: 'Customer loyalty points earning, POS point redemption, and loyalty rules configuration',
    category: 'Growth & Analytics',
    recommendedPlan: 'PREMIUM',
  },
  {
    key: 'advanced_reports',
    label: 'Advanced Reports',
    description: 'Returns & profit margin reports, stock movement replenishment reports, and financial exports',
    category: 'Growth & Analytics',
    recommendedPlan: 'PRO',
  },
  {
    key: 'advanced_analytics',
    label: 'Advanced Analytics',
    description: 'Hourly traffic analytics, profit margin breakdown, product performance, and scheduled reports',
    category: 'Growth & Analytics',
    recommendedPlan: 'PREMIUM',
  },
  {
    key: 'user_management',
    label: 'User & Branch Management',
    description: 'Staff accounts, store managers, cashiers, branches, counters, and terminal setup',
    category: 'Administration',
    recommendedPlan: 'STANDARD',
  },
];

export const FEATURE_META_MAP: Record<FeatureKey, PlanFeatureMeta> = PLAN_FEATURES.reduce(
  (acc, f) => {
    acc[f.key] = f;
    return acc;
  },
  {} as Record<FeatureKey, PlanFeatureMeta>
);

export type PlanFeatureMap = Record<FeatureKey, boolean>;

export interface SubscriptionPlan {
  id: string;
  code: PlanCode;
  name: string;
  description: string;
  monthlyPriceMinor: number;
  yearlyPriceMinor: number;
  durationDays: number;
  features: PlanFeatureMap;
  active: boolean;
  sortOrder: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface SubscriptionHistoryEntry {
  id: string;
  subscriptionId: string;
  tenantId: string;
  customerUserId?: string | null;
  action: string;
  previousPlanId?: string | null;
  previousPlanName?: string | null;
  previousPlanCode?: string | null;
  newPlanId?: string | null;
  newPlanName?: string | null;
  newPlanCode?: string | null;
  previousStatus?: string | null;
  newStatus?: string | null;
  billingCycle?: string | null;
  amountMinor: number;
  paymentStatus: string;
  paymentRef?: string | null;
  startDate?: string | null;
  expiryDate?: string | null;
  performedBy?: string | null;
  performedByName?: string | null;
  notes?: string | null;
  createdAt: string;
}

export interface TenantSubscriptionInfo {
  id: string;
  tenantId: string;
  tenantName?: string;
  customerUserId?: string | null;
  customerName?: string | null;
  customerEmail?: string | null;
  phone?: string | null;
  registeredAt?: string | null;
  planId: string;
  planCode: PlanCode;
  planName: string;
  planDescription?: string;
  planActive: boolean;
  monthlyPriceMinor: number;
  yearlyPriceMinor: number;
  durationDays: number;
  billingCycle: BillingCycle;
  startDate: string;
  expiryDate: string;
  status: SubscriptionStatus;
  effectiveStatus: SubscriptionStatus;
  isExpired: boolean;
  isSuspended: boolean;
  isActive: boolean;
  daysRemaining: number;
  paymentStatus: SubscriptionPaymentStatus;
  activatedBy?: string | null;
  activatedByName?: string | null;
  activatedAt?: string | null;
  notes?: string | null;
  planFeatures: PlanFeatureMap;
  moduleOverrides?: Partial<PlanFeatureMap>;
  effectiveFeatures: PlanFeatureMap;
  history?: SubscriptionHistoryEntry[];
}

export const DEFAULT_PLAN_FEATURES_BY_CODE: Record<'STANDARD' | 'PRO' | 'PREMIUM', PlanFeatureMap> = {
  STANDARD: {
    dashboard: true,
    pos: true,
    items: true,
    barcode_management: false,
    wholesale: false,
    inventory: true,
    stock_transfer: false,
    purchases: true,
    suppliers: true,
    customers: true,
    accounts: true,
    expenses: false,
    gst: false,
    promotions: false,
    loyalty: false,
    advanced_reports: false,
    advanced_analytics: false,
    user_management: true,
  },
  PRO: {
    dashboard: true,
    pos: true,
    items: true,
    barcode_management: true,
    wholesale: true,
    inventory: true,
    stock_transfer: true,
    purchases: true,
    suppliers: true,
    customers: true,
    accounts: true,
    expenses: false,
    gst: true,
    promotions: true,
    loyalty: false,
    advanced_reports: true,
    advanced_analytics: false,
    user_management: true,
  },
  PREMIUM: {
    dashboard: true,
    pos: true,
    items: true,
    barcode_management: true,
    wholesale: true,
    inventory: true,
    stock_transfer: true,
    purchases: true,
    suppliers: true,
    customers: true,
    accounts: true,
    expenses: true,
    gst: true,
    promotions: true,
    loyalty: true,
    advanced_reports: true,
    advanced_analytics: true,
    user_management: true,
  },
};

export function normalizePlanFeatures(raw: unknown, fallbackCode?: string): PlanFeatureMap {
  const base =
    fallbackCode === 'STANDARD'
      ? DEFAULT_PLAN_FEATURES_BY_CODE.STANDARD
      : fallbackCode === 'PRO'
      ? DEFAULT_PLAN_FEATURES_BY_CODE.PRO
      : DEFAULT_PLAN_FEATURES_BY_CODE.PREMIUM;
  const out: PlanFeatureMap = { ...base };
  let obj: Record<string, unknown> | null = null;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    obj = raw as Record<string, unknown>;
  } else if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') obj = parsed;
    } catch {}
  }
  if (obj) {
    for (const f of PLAN_FEATURES) {
      if (obj[f.key] !== undefined) {
        out[f.key] = Boolean(obj[f.key]);
      }
    }
  }
  return out;
}

/** Tabs that remain accessible even when a subscription is expired or downgraded, so users can view/renew/upgrade. */
export const ALWAYS_ACCESSIBLE_TABS = new Set<string>(['settings', 'subscription']);

/** Centralized mapping: Sidebar / Role Module Key -> Subscription FeatureKey */
export const MODULE_TO_FEATURE: Record<string, FeatureKey> = {
  dashboard: 'dashboard',
  pos: 'pos',
  shifts: 'pos',
  'recent-bills': 'pos',
  'day-closing': 'pos',
  notifications: 'dashboard',
  wholesale: 'wholesale',
  items: 'items',
  categories: 'items',
  inventory: 'inventory',
  'inventory.adjustment': 'inventory',
  'inventory.levels': 'inventory',
  'inventory.transfers': 'stock_transfer',
  'inventory.reports': 'advanced_reports',
  'sales-analysis': 'advanced_analytics',
  promotions: 'promotions',
  customers: 'customers',
  suppliers: 'suppliers',
  accounts: 'accounts',
  'accounts.invoices': 'accounts',
  'accounts.sales_invoices': 'accounts',
  'accounts.purchases': 'purchases',
  'accounts.payments': 'accounts',
  'accounts.day_closing': 'accounts',
  'accounts.expenses': 'expenses',
  'accounts.return_reports': 'advanced_reports',
  gst: 'gst',
  'gst.overview': 'gst',
  'gst.gstr1': 'gst',
  'gst.itc': 'gst',
  'gst.gstr3b': 'gst',
  'gst.hsn': 'gst',
  'user-management': 'user_management',
};

/** Centralized mapping: Active UI Tab / Route -> Subscription FeatureKey */
export const TAB_TO_FEATURE: Record<string, FeatureKey> = {
  dashboard: 'dashboard',
  pos: 'pos',
  shifts: 'pos',
  'recent-bills': 'pos',
  wholesale: 'wholesale',
  notifications: 'dashboard',
  items: 'items',
  categories: 'items',
  inventory: 'inventory',
  'stock-transfer': 'stock_transfer',
  'product-movement': 'advanced_reports',
  'sales-analysis': 'advanced_analytics',
  promotions: 'promotions',
  customers: 'customers',
  suppliers: 'suppliers',
  accounts: 'accounts',
  invoices: 'accounts',
  purchases: 'purchases',
  payments: 'accounts',
  payables: 'accounts',
  receivables: 'accounts',
  expenses: 'expenses',
  'day-closing': 'accounts',
  'return-reports': 'advanced_reports',
  reports: 'advanced_reports',
  gst: 'gst',
  'gst-overview': 'gst',
  'gst-gstr1': 'gst',
  'gst-sales-register': 'gst',
  'gst-itc-reconciliation': 'gst',
  'gst-purchase-register': 'gst',
  'gst-gstr3b': 'gst',
  'gst-import-export': 'gst',
  'gst-filing-history': 'gst',
  'user-management': 'user_management',
};

export interface FeatureAccessCheck {
  allowed: boolean;
  reason?: 'PAYMENT_PENDING' | 'EXPIRED' | 'SUSPENDED' | 'PLAN_INACTIVE' | 'NOT_IN_PLAN';
  message: string;
  featureKey: FeatureKey;
  featureLabel: string;
  recommendedPlan: 'STANDARD' | 'PRO' | 'PREMIUM';
}

export function checkSubscriptionFeature(
  subscription: TenantSubscriptionInfo | null | undefined,
  featureKey: FeatureKey
): FeatureAccessCheck {
  const meta = FEATURE_META_MAP[featureKey] || {
    key: featureKey,
    label: featureKey,
    recommendedPlan: 'PRO' as const,
  };

  if (!subscription) {
    // Before subscription loads on bootstrap, do not hard-block; real checks enforce once loaded.
    return {
      allowed: true,
      message: 'OK',
      featureKey,
      featureLabel: meta.label,
      recommendedPlan: meta.recommendedPlan,
    };
  }

  if (subscription.effectiveStatus === 'new') {
    return {
      allowed: false,
      reason: 'PAYMENT_PENDING',
      message: `Your account is registered with the ${subscription.planName} plan pending payment confirmation (${subscription.paymentStatus}). Paid features including ${meta.label} will unlock once payment is marked Paid and activated.`,
      featureKey,
      featureLabel: meta.label,
      recommendedPlan: meta.recommendedPlan,
    };
  }

  if (subscription.isSuspended || subscription.effectiveStatus === 'suspended' || subscription.effectiveStatus === 'cancelled') {
    return {
      allowed: false,
      reason: 'SUSPENDED',
      message: `Your business subscription is currently ${subscription.effectiveStatus}. Please contact support or renew your subscription to regain access to ${meta.label}.`,
      featureKey,
      featureLabel: meta.label,
      recommendedPlan: meta.recommendedPlan,
    };
  }

  if (subscription.isExpired || subscription.effectiveStatus === 'expired') {
    return {
      allowed: false,
      reason: 'EXPIRED',
      message: `Your ${subscription.planName} subscription expired on ${new Date(subscription.expiryDate).toLocaleDateString('en-IN')}. Renew your plan to continue using ${meta.label}. All your business data is safely preserved.`,
      featureKey,
      featureLabel: meta.label,
      recommendedPlan: meta.recommendedPlan,
    };
  }

  if (!subscription.planActive) {
    return {
      allowed: false,
      reason: 'PLAN_INACTIVE',
      message: `The assigned plan (${subscription.planName}) is currently inactive. Please switch to an active plan.`,
      featureKey,
      featureLabel: meta.label,
      recommendedPlan: meta.recommendedPlan,
    };
  }

  if (!subscription.effectiveFeatures?.[featureKey]) {
    const disabledByOverride = subscription.moduleOverrides?.[featureKey] === false;
    return {
      allowed: false,
      reason: 'NOT_IN_PLAN',
      message: disabledByOverride
        ? `${meta.label} has been disabled for your business account. Please contact your Developer administrator.`
        : `${meta.label} is not included in your current ${subscription.planName} plan. Upgrade to ${meta.recommendedPlan} or Premium to unlock this feature.`,
      featureKey,
      featureLabel: meta.label,
      recommendedPlan: meta.recommendedPlan,
    };
  }

  return {
    allowed: true,
    message: 'OK',
    featureKey,
    featureLabel: meta.label,
    recommendedPlan: meta.recommendedPlan,
  };
}

export function isModuleAllowedBySubscription(
  subscription: TenantSubscriptionInfo | null | undefined,
  moduleKey: string
): boolean {
  if (ALWAYS_ACCESSIBLE_TABS.has(moduleKey)) return true;
  if (!subscription) return true;
  const featureKey = MODULE_TO_FEATURE[moduleKey];
  if (!featureKey) {
    // Unknown/auxiliary module -> blocked only if subscription is expired or suspended
    return subscription.isActive;
  }
  return checkSubscriptionFeature(subscription, featureKey).allowed;
}

export function isTabAllowedBySubscription(
  subscription: TenantSubscriptionInfo | null | undefined,
  tab: string,
  role?: string
): FeatureAccessCheck | null {
  if (ALWAYS_ACCESSIBLE_TABS.has(tab)) return null;
  if (!subscription) return null;

  // Cashiers using day-closing/invoices depend on POS rather than full Accounts module
  let featureKey = TAB_TO_FEATURE[tab];
  if (role === 'cashier' && (tab === 'invoices' || tab === 'day-closing' || tab === 'recent-bills')) {
    featureKey = 'pos';
  }
  if (!featureKey) return null;

  const res = checkSubscriptionFeature(subscription, featureKey);
  return res.allowed ? null : res;
}
