import type { BillingCycle, FeatureKey, ProStoreOption, TenantSubscriptionInfo } from '../../../shared/plans.ts';

export type PaymentState =
  | 'idle'
  | 'creating_order'
  | 'loading_checkout'
  | 'checkout_open'
  | 'verifying_payment'
  | 'checking_status'
  | 'payment_success'
  | 'provisioning_pending'
  | 'provisioning_failed'
  | 'payment_failed'
  | 'payment_cancelled'
  | 'error';

export interface RazorpayPrefill {
  name?: string;
  email?: string;
  contact?: string;
}

export interface RazorpayPaymentInput {
  planCode: string;
  billingCycle: BillingCycle;
  proStoreOption?: ProStoreOption | null;
  featureKey?: FeatureKey;
  businessName?: string;
  description?: string;
  prefill?: RazorpayPrefill;
  themeColor?: string;
}

export interface SubscriptionOrderResponse {
  success: boolean;
  orderId: string;
  gatewayOrderId: string | null;
  gateway: string;
  keyId: string | null;
  amountMinor: number;
  currency: string;
  planCode: string;
  proStoreOption?: number | null;
  billingCycle: BillingCycle;
}

export interface ProvisioningSummary {
  tenantId: string;
  databaseName: string;
  provisioningStatus: string;
  error?: string;
}

export interface PaymentVerificationResponse {
  success: boolean;
  alreadyProcessed?: boolean;
  provisioning: ProvisioningSummary;
  subscription: TenantSubscriptionInfo;
}

export interface OrderStatusResponse {
  success: boolean;
  orderId: string;
  gatewayOrderId: string | null;
  gateway: string;
  status: 'created' | 'paid' | 'failed';
  planCode: string;
  proStoreOption: number | null;
  billingCycle: BillingCycle;
  amountMinor: number;
  currency: string;
  paymentVerified: boolean;
  failureReason: string | null;
  verifiedAt: string | null;
  createdAt: string | null;
  provisioningStatus: string | null;
  subscription?: TenantSubscriptionInfo;
}

export interface PaymentOutcomeResult {
  state: PaymentState;
  orderId?: string;
  gatewayOrderId?: string | null;
  paymentId?: string;
  message: string;
  canRetryProvisioning?: boolean;
  canCheckStatus?: boolean;
  subscription?: TenantSubscriptionInfo;
  provisioning?: ProvisioningSummary;
}

export interface RazorpaySuccessResponse {
  razorpay_order_id: string;
  razorpay_payment_id: string;
  razorpay_signature: string;
}

export interface RazorpayFailedEvent {
  error?: {
    code?: string;
    description?: string;
    reason?: string;
  };
}

export interface RazorpayCheckoutOptions {
  key: string;
  amount: number;
  currency: string;
  name: string;
  description?: string;
  order_id: string;
  prefill?: RazorpayPrefill;
  theme?: { color?: string };
  modal?: {
    ondismiss?: () => void;
  };
  handler: (response: RazorpaySuccessResponse) => void;
}

export interface RazorpayInstance {
  open: () => void;
  on: (event: 'payment.failed', cb: (response: RazorpayFailedEvent) => void) => void;
  close?: () => void;
}

export interface RazorpayConstructor {
  new (options: RazorpayCheckoutOptions): RazorpayInstance;
}

declare global {
  interface Window {
    Razorpay?: RazorpayConstructor;
  }
}
