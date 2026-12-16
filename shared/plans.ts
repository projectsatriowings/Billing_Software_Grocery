// shared/plans.ts
// Centralized source of truth for subscription plans, configurable features, and module/tab permissions.

export type FeatureKey =
  | 'dashboard'
  | 'pos'
  | 'items'
  | 'barcode_management'
  | 'photo_to_excel'
  | 'phone_scanner'
  | 'pos_camera'
  | 'customer_screen'
  | 'wholesale'
  | 'inventory'
  | 'stock_transfer'
  | 'stock_report'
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
export type SubscriptionStatus =
  | 'new'
  | 'pending_payment'
  | 'payment_verified'
  | 'provisioning'
  | 'provisioning_failed'
  | 'trial'
  | 'active'
  | 'expired'
  | 'suspended'
  | 'cancelled';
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
    recommendedPlan: 'STANDARD',
  },
  {
    key: 'photo_to_excel',
    label: 'Photo to Excel (Invoice OCR)',
    description: 'Convert supplier invoice photos or PDFs into ready-to-import Excel sheets',
    category: 'Inventory',
    recommendedPlan: 'PREMIUM',
  },
  {
    key: 'phone_scanner',
    label: 'Phone as Scanner',
    description: 'Pair your mobile phone over Wi-Fi/QR to scan barcodes directly into the POS billing cart',
    category: 'Core',
    recommendedPlan: 'PRO',
  },
  {
    key: 'pos_camera',
    label: 'POS Camera Scanner',
    description: 'Scan product barcodes directly using a connected desktop webcam or device camera at POS',
    category: 'Core',
    recommendedPlan: 'PREMIUM',
  },
  {
    key: 'customer_screen',
    label: 'Customer Screen',
    description: 'Customer-facing secondary display for live cart, UPI QR, and bill summary at POS',
    category: 'Core',
    recommendedPlan: 'PREMIUM',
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
    key: 'stock_report',
    label: 'Stock Report & Movement Insights',
    description: 'Stockout risk insights, fast/slow/non-moving product movement, and replenishment reports',
    category: 'Inventory',
    recommendedPlan: 'PREMIUM',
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
    label: 'Sales Analysis & Analytics',
    description: 'Hourly traffic analytics, profit margin breakdown, product performance, and scheduled reports',
    category: 'Growth & Analytics',
    recommendedPlan: 'PRO',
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
export type FeaturePriceMap = Partial<Record<FeatureKey, number>>;

export const DEFAULT_FEATURE_ADDON_PRICE_INR: Record<FeatureKey, number> = {
  dashboard: 149,
  pos: 299,
  items: 149,
  barcode_management: 199,
  photo_to_excel: 399,
  phone_scanner: 149,
  pos_camera: 149,
  customer_screen: 199,
  wholesale: 299,
  inventory: 199,
  stock_transfer: 299,
  stock_report: 199,
  purchases: 199,
  suppliers: 149,
  customers: 149,
  accounts: 249,
  expenses: 149,
  gst: 499,
  promotions: 199,
  loyalty: 249,
  advanced_reports: 299,
  advanced_analytics: 299,
  user_management: 199,
};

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

export interface AddonFeatureRequest {
  id: string;
  featureKey: FeatureKey;
  featureLabel: string;
  billingCycle: BillingCycle;
  amountMinor: number;
  paymentStatus?: SubscriptionPaymentStatus | 'waived' | 'expired';
  paymentRef?: string | null;
  notes?: string | null;
  requestedAt: string;
  requestedByName?: string | null;
  status: 'pending' | 'approved' | 'rejected';
  decidedAt?: string | null;
  decidedByName?: string | null;
  rejectionReason?: string | null;
  startDate?: string | null;
  expiryDate?: string | null;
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

export type ProStoreOption = 3 | 5;

export interface PlanLimits {
  planCode: PlanCode;
  proStoreOption: ProStoreOption | null;
  allowBranchCreation: boolean;
  maxBranches: number | null; // null = unlimited
  maxManagers: number | null; // null = unlimited
  maxCountersPerBranch: number | null; // null = per-branch unlimited (or check maxCountersTotal)
  maxCountersTotal: number | null; // non-null for Standard (3 total user counters), else null
  maxCashiersPerBranch: number | null; // null = unlimited
  maxProducts: number | null; // null = unlimited
}

export type AddonValidityEntry = {
  months: number;
  startDate: string;
  expiryDate: string;
};

export type AddonValidityMap = Partial<Record<FeatureKey, AddonValidityEntry>>;

export function computeAddonExpiryIso(startDateIso: string, months: number): string {
  const start = new Date(startDateIso);
  const base = Number.isNaN(start.getTime()) ? new Date() : start;
  const safeMonths = Math.max(1, Math.min(120, Math.floor(months || 1)));
  const exp = new Date(base.getTime());
  exp.setMonth(exp.getMonth() + safeMonths);
  return exp.toISOString();
}

export type PlanLimitOverrides = {
  allowBranchCreation?: boolean;
  maxBranches?: number | null;
  maxManagers?: number | null;
  maxCountersPerBranch?: number | null;
  maxCountersTotal?: number | null;
  maxCashiersPerBranch?: number | null;
  maxProducts?: number | null;
  featurePrices?: FeaturePriceMap;
  addonValidity?: AddonValidityMap;
};

const LIMIT_OVERRIDE_NUM_KEYS = [
  'maxBranches',
  'maxManagers',
  'maxCountersPerBranch',
  'maxCountersTotal',
  'maxCashiersPerBranch',
  'maxProducts',
] as const;

export function normalizeLimitOverrides(raw: unknown): PlanLimitOverrides {
  const out: PlanLimitOverrides = {};
  let obj: Record<string, unknown> | null = null;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    obj = raw as Record<string, unknown>;
  } else if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') obj = parsed;
    } catch {}
  }
  if (!obj) return out;
  if (typeof obj.allowBranchCreation === 'boolean') {
    out.allowBranchCreation = obj.allowBranchCreation;
  }
  for (const key of LIMIT_OVERRIDE_NUM_KEYS) {
    const val = obj[key];
    if (val === null) {
      out[key] = null;
    } else if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      out[key] = Math.floor(val);
    }
  }
  if (obj.featurePrices && typeof obj.featurePrices === 'object' && !Array.isArray(obj.featurePrices)) {
    const fp: FeaturePriceMap = {};
    const rawFp = obj.featurePrices as Record<string, unknown>;
    for (const f of PLAN_FEATURES) {
      const pVal = rawFp[f.key];
      if (typeof pVal === 'number' && Number.isFinite(pVal) && pVal >= 0) {
        fp[f.key] = Math.floor(pVal);
      }
    }
    if (Object.keys(fp).length > 0) {
      out.featurePrices = fp;
    }
  }
  if (obj.addonValidity && typeof obj.addonValidity === 'object' && !Array.isArray(obj.addonValidity)) {
    const av: AddonValidityMap = {};
    const rawAv = obj.addonValidity as Record<string, unknown>;
    for (const f of PLAN_FEATURES) {
      const entry = rawAv[f.key] as Record<string, unknown> | undefined;
      if (!entry || typeof entry !== 'object') continue;
      const monthsNum = Number(entry.months);
      const startStr = typeof entry.startDate === 'string' ? entry.startDate : '';
      const expiryStr = typeof entry.expiryDate === 'string' ? entry.expiryDate : '';
      if (
        Number.isFinite(monthsNum) &&
        monthsNum >= 1 &&
        !Number.isNaN(Date.parse(startStr)) &&
        !Number.isNaN(Date.parse(expiryStr))
      ) {
        av[f.key] = {
          months: Math.max(1, Math.min(120, Math.floor(monthsNum))),
          startDate: new Date(startStr).toISOString(),
          expiryDate: new Date(expiryStr).toISOString(),
        };
      }
    }
    if (Object.keys(av).length > 0) {
      out.addonValidity = av;
    }
  }
  return out;
}

export function mergePlanLimits(base: PlanLimits, overrides?: PlanLimitOverrides | null): PlanLimits {
  if (!overrides || typeof overrides !== 'object') return base;
  const allowBranchCreation =
    overrides.allowBranchCreation !== undefined ? overrides.allowBranchCreation : base.allowBranchCreation;
  const maxBranches =
    overrides.maxBranches !== undefined
      ? overrides.maxBranches
      : !allowBranchCreation
      ? 1
      : base.maxBranches;
  const maxCountersTotal =
    overrides.maxCountersTotal !== undefined
      ? overrides.maxCountersTotal
      : overrides.maxCountersPerBranch !== undefined
      ? null
      : base.maxCountersTotal;
  return {
    ...base,
    allowBranchCreation,
    maxBranches,
    maxManagers: overrides.maxManagers !== undefined ? overrides.maxManagers : (!allowBranchCreation ? 0 : base.maxManagers),
    maxCountersPerBranch:
      overrides.maxCountersPerBranch !== undefined ? overrides.maxCountersPerBranch : base.maxCountersPerBranch,
    maxCountersTotal,
    maxCashiersPerBranch:
      overrides.maxCashiersPerBranch !== undefined ? overrides.maxCashiersPerBranch : base.maxCashiersPerBranch,
    maxProducts: overrides.maxProducts !== undefined ? overrides.maxProducts : base.maxProducts,
  };
}

export function normalizeProStoreOption(raw: unknown): ProStoreOption {
  const num = Number(raw);
  return num === 5 ? 5 : 3;
}

export function getPlanLimits(
  planCode: string | null | undefined,
  proStoreOption?: unknown
): PlanLimits {
  const code = String(planCode || 'STANDARD').toUpperCase();
  if (code === 'PREMIUM') {
    return {
      planCode: 'PREMIUM',
      proStoreOption: null,
      allowBranchCreation: true,
      maxBranches: null,
      maxManagers: null,
      maxCountersPerBranch: null,
      maxCountersTotal: null,
      maxCashiersPerBranch: null,
      maxProducts: null,
    };
  }
  if (code === 'PRO') {
    const stores = normalizeProStoreOption(proStoreOption);
    return {
      planCode: 'PRO',
      proStoreOption: stores,
      allowBranchCreation: true,
      maxBranches: stores,
      maxManagers: stores,
      maxCountersPerBranch: stores === 5 ? 7 : 5,
      maxCountersTotal: null,
      maxCashiersPerBranch: 5,
      maxProducts: 15000,
    };
  }
  return {
    planCode: 'STANDARD',
    proStoreOption: null,
    allowBranchCreation: false,
    maxBranches: 1,
    maxManagers: 0,
    maxCountersPerBranch: 3,
    maxCountersTotal: 3,
    maxCashiersPerBranch: null,
    maxProducts: 3000,
  };
}

export interface ScheduledSubscription {
  id: string;
  tenantId: string;
  subscriptionId: string;
  planId: string;
  planCode: string;
  proStoreOption?: ProStoreOption | null;
  billingCycle: BillingCycle;
  durationDays: number;
  amountMinor: number;
  paymentRef?: string | null;
  paymentOrderId?: string | null;
  purchaseDate: string;
  scheduledStartDate: string;
  scheduledExpiryDate: string;
  status: 'scheduled' | 'active' | 'cancelled';
  activatedAt?: string | null;
  cancelledAt?: string | null;
  metadata?: Record<string, any> | null;
  createdAt?: string;
  updatedAt?: string;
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
  proStoreOption?: ProStoreOption | null;
  limits?: PlanLimits;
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
  limitOverrides?: PlanLimitOverrides;
  scheduledUpgrades?: ScheduledSubscription[];
  featurePriceOverrides?: FeaturePriceMap;
  addonValidity?: AddonValidityMap;
  addonRequests?: AddonFeatureRequest[];
  pendingAddonRequests?: AddonFeatureRequest[];
  effectiveFeatures: PlanFeatureMap;
  provisioningStatus?: string | null;
  databaseName?: string | null;
  databaseProvisioned?: boolean;
  hasPendingUpgrade?: boolean;
  requestedPlanId?: string | null;
  requestedPlanCode?: PlanCode | null;
  requestedPlanName?: string | null;
  requestedProStoreOption?: ProStoreOption | null;
  requestedBillingCycle?: BillingCycle | null;
  requestedPaymentRef?: string | null;
  requestedAt?: string | null;
  requestNotes?: string | null;
  history?: SubscriptionHistoryEntry[];
}

export const DEFAULT_PLAN_FEATURES_BY_CODE: Record<'STANDARD' | 'PRO' | 'PREMIUM', PlanFeatureMap> = {
  STANDARD: {
    dashboard: true,
    pos: true,
    items: true,
    barcode_management: true,
    photo_to_excel: false,
    phone_scanner: false,
    pos_camera: false,
    customer_screen: false,
    wholesale: false,
    inventory: true,
    stock_transfer: false,
    stock_report: false,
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
    photo_to_excel: false,
    phone_scanner: true,
    pos_camera: false,
    customer_screen: false,
    wholesale: true,
    inventory: true,
    stock_transfer: true,
    stock_report: false,
    purchases: true,
    suppliers: true,
    customers: true,
    accounts: true,
    expenses: false,
    gst: true,
    promotions: true,
    loyalty: false,
    advanced_reports: true,
    advanced_analytics: true,
    user_management: true,
  },
  PREMIUM: {
    dashboard: true,
    pos: true,
    items: true,
    barcode_management: true,
    photo_to_excel: true,
    phone_scanner: true,
    pos_camera: true,
    customer_screen: false,
    wholesale: true,
    inventory: true,
    stock_transfer: true,
    stock_report: true,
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
  'wholesale.billing': 'wholesale',
  'wholesale.invoices': 'wholesale',
  'wholesale.sales_analysis': 'wholesale',
  items: 'items',
  categories: 'items',
  inventory: 'inventory',
  'inventory.adjustment': 'inventory',
  'inventory.levels': 'inventory',
  'inventory.transfers': 'stock_transfer',
  'inventory.reports': 'stock_report',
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
  'wholesale-invoices': 'wholesale',
  'wholesale-sales-analysis': 'wholesale',
  notifications: 'dashboard',
  items: 'items',
  categories: 'items',
  inventory: 'inventory',
  'stock-transfer': 'stock_transfer',
  'product-movement': 'stock_report',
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

  if (
    subscription.effectiveStatus === 'new' ||
    subscription.effectiveStatus === 'pending_payment' ||
    subscription.effectiveStatus === 'payment_verified' ||
    subscription.effectiveStatus === 'provisioning' ||
    subscription.effectiveStatus === 'provisioning_failed'
  ) {
    const statusMsg =
      subscription.effectiveStatus === 'provisioning_failed'
        ? `Your payment is verified, but workspace database provisioning encountered an issue. Please retry provisioning or contact support.`
        : `Your ${subscription.planName} plan is registered and will be activated within a few hours to 1 day. Once activated, ${meta.label} and all included features will unlock automatically.`;
    return {
      allowed: false,
      reason: 'PAYMENT_PENDING',
      message: statusMsg,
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
      message: `Your ${subscription.planName} plan expired on ${new Date(subscription.expiryDate).toLocaleDateString('en-IN')}. Please renew the plan or upgrade to continue using ${meta.label}. All your business data is safely preserved.`,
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

export function getSubscriptionLimits(
  subscription: TenantSubscriptionInfo | null | undefined
): PlanLimits {
  if (!subscription) {
    return getPlanLimits('STANDARD', null);
  }
  if (subscription.limits) return subscription.limits;
  const base = getPlanLimits(subscription.planCode, subscription.proStoreOption);
  return mergePlanLimits(base, subscription.limitOverrides);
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
