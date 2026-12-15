import {
  createSubscriptionPaymentOrder,
  fetchSubscriptionOrderStatus,
  retryTenantProvisioning,
  verifySubscriptionPayment,
} from '../api.ts';
import type {
  OrderStatusResponse,
  PaymentOutcomeResult,
  PaymentState,
  PaymentVerificationResponse,
  RazorpayConstructor,
  RazorpayFailedEvent,
  RazorpayPaymentInput,
  RazorpaySuccessResponse,
  SubscriptionOrderResponse,
} from '../types/payment.ts';

export const RAZORPAY_CHECKOUT_SDK_URL = 'https://checkout.razorpay.com/v1/checkout.js';

export interface PaymentApiAdapter {
  createOrder: (payload: {
    planCode: string;
    billingCycle: RazorpayPaymentInput['billingCycle'];
    proStoreOption?: RazorpayPaymentInput['proStoreOption'];
    featureKey?: RazorpayPaymentInput['featureKey'];
  }) => Promise<SubscriptionOrderResponse>;
  verifyPayment: (payload: {
    orderId?: string;
    razorpay_order_id: string;
    razorpay_payment_id: string;
    razorpay_signature: string;
  }) => Promise<PaymentVerificationResponse>;
  fetchOrderStatus: (orderId: string) => Promise<OrderStatusResponse>;
  retryProvisioning: () => Promise<PaymentVerificationResponse>;
}

export interface RazorpayFlowDeps {
  api?: PaymentApiAdapter;
  loadSdk?: () => Promise<boolean>;
  getRazorpayConstructor?: () => RazorpayConstructor | undefined;
}

export interface RazorpayFlowCallbacks {
  onStateChange?: (state: PaymentState, message?: string) => void;
  onOrderCreated?: (order: SubscriptionOrderResponse) => void;
  onOutcome?: (result: PaymentOutcomeResult) => void;
}

const defaultApiAdapter: PaymentApiAdapter = {
  createOrder: (payload) => createSubscriptionPaymentOrder(payload),
  verifyPayment: (payload) => verifySubscriptionPayment(payload),
  fetchOrderStatus: (orderId) => fetchSubscriptionOrderStatus(orderId),
  retryProvisioning: () => retryTenantProvisioning(),
};

let sdkLoadPromise: Promise<boolean> | null = null;

export function resetRazorpaySdkLoaderForTest() {
  sdkLoadPromise = null;
}

export function loadRazorpayCheckoutScript(
  doc: Document | undefined = typeof document !== 'undefined' ? document : undefined,
  win: Window | undefined = typeof window !== 'undefined' ? window : undefined
): Promise<boolean> {
  if (!win || !doc) return Promise.resolve(false);
  if (win.Razorpay) return Promise.resolve(true);
  if (sdkLoadPromise) return sdkLoadPromise;

  sdkLoadPromise = new Promise<boolean>((resolve) => {
    const existing = doc.querySelector<HTMLScriptElement>(
      `script[src="${RAZORPAY_CHECKOUT_SDK_URL}"]`
    );

    if (existing) {
      if (win.Razorpay) {
        resolve(true);
        return;
      }
      const onExistingLoad = () => {
        cleanup();
        const ok = Boolean(win.Razorpay);
        if (!ok) sdkLoadPromise = null;
        resolve(ok);
      };
      const onExistingError = () => {
        cleanup();
        sdkLoadPromise = null;
        resolve(false);
      };
      const cleanup = () => {
        existing.removeEventListener('load', onExistingLoad);
        existing.removeEventListener('error', onExistingError);
      };
      existing.addEventListener('load', onExistingLoad);
      existing.addEventListener('error', onExistingError);
      return;
    }

    const script = doc.createElement('script');
    script.src = RAZORPAY_CHECKOUT_SDK_URL;
    script.async = true;
    script.onload = () => {
      const ok = Boolean(win.Razorpay);
      if (!ok) sdkLoadPromise = null;
      resolve(ok);
    };
    script.onerror = () => {
      sdkLoadPromise = null;
      resolve(false);
    };
    (doc.body || doc.head || doc.documentElement).appendChild(script);
  });

  return sdkLoadPromise;
}

function sanitizeCustomerMessage(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  // Avoid leaking internal SQL/stack details or raw browser fetch errors
  if (/SELECT |INSERT |UPDATE |DELETE |pg_|ECONNREFUSED|at\s+\S+\s+\(|failed to fetch|networkerror|load failed|fetch failed/i.test(trimmed)) {
    return fallback;
  }
  return trimmed.slice(0, 220);
}

function isExplicitVerificationRejection(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err ?? '')).toLowerCase();
  return (
    msg.includes('signature') ||
    msg.includes('validation') ||
    msg.includes('missing razorpay') ||
    msg.includes('not found') ||
    msg.includes('http error 400') ||
    msg.includes('http error 403') ||
    msg.includes('http error 404')
  );
}

export function classifyVerificationOutcome(
  res: PaymentVerificationResponse,
  orderId: string,
  gatewayOrderId: string | null,
  paymentId?: string
): PaymentOutcomeResult {
  const provStatus = String(res.provisioning?.provisioningStatus || '').toLowerCase();
  const subActive = Boolean(res.subscription?.isActive);

  if (subActive && (provStatus === 'active' || provStatus === 'legacy_shared')) {
    return {
      state: 'payment_success',
      orderId,
      gatewayOrderId,
      paymentId,
      message: 'Payment verified and subscription activated.',
      subscription: res.subscription,
      provisioning: res.provisioning,
    };
  }

  if (provStatus === 'provisioning_failed') {
    return {
      state: 'provisioning_failed',
      orderId,
      gatewayOrderId,
      paymentId,
      canRetryProvisioning: true,
      message:
        'Payment was received, but workspace setup encountered an issue. You do not need to pay again—please retry workspace setup.',
      subscription: res.subscription,
      provisioning: res.provisioning,
    };
  }

  return {
    state: 'provisioning_pending',
    orderId,
    gatewayOrderId,
    paymentId,
    canCheckStatus: true,
    message:
      'Payment was received and verified. Your workspace setup is still in progress—please check status shortly.',
    subscription: res.subscription,
    provisioning: res.provisioning,
  };
}

export function classifyOrderStatusOutcome(statusRes: OrderStatusResponse): PaymentOutcomeResult {
  if (statusRes.status === 'paid' && statusRes.paymentVerified) {
    const provStatus = String(statusRes.provisioningStatus || '').toLowerCase();
    if (statusRes.subscription?.isActive && (provStatus === 'active' || provStatus === 'legacy_shared')) {
      return {
        state: 'payment_success',
        orderId: statusRes.orderId,
        gatewayOrderId: statusRes.gatewayOrderId,
        message: 'Payment verified and subscription activated.',
        subscription: statusRes.subscription,
      };
    }
    if (provStatus === 'provisioning_failed') {
      return {
        state: 'provisioning_failed',
        orderId: statusRes.orderId,
        gatewayOrderId: statusRes.gatewayOrderId,
        canRetryProvisioning: true,
        message:
          'Payment was confirmed, but workspace setup needs recovery. Retry setup without making another payment.',
        subscription: statusRes.subscription,
      };
    }
    return {
      state: 'provisioning_pending',
      orderId: statusRes.orderId,
      gatewayOrderId: statusRes.gatewayOrderId,
      canCheckStatus: true,
      message: 'Payment was confirmed. Account setup is still completing.',
      subscription: statusRes.subscription,
    };
  }

  if (statusRes.status === 'failed') {
    return {
      state: 'payment_failed',
      orderId: statusRes.orderId,
      gatewayOrderId: statusRes.gatewayOrderId,
      message: statusRes.failureReason || 'Payment was not completed. Please try again.',
    };
  }

  return {
    state: 'payment_cancelled',
    orderId: statusRes.orderId,
    gatewayOrderId: statusRes.gatewayOrderId,
    canCheckStatus: true,
    message: 'Checkout was closed before payment confirmation.',
  };
}

export class RazorpayCheckoutController {
  private activeLock = false;
  private deps: Required<RazorpayFlowDeps>;

  constructor(deps: RazorpayFlowDeps = {}) {
    this.deps = {
      api: deps.api ?? defaultApiAdapter,
      loadSdk: deps.loadSdk ?? (() => loadRazorpayCheckoutScript()),
      getRazorpayConstructor:
        deps.getRazorpayConstructor ??
        (() => (typeof window !== 'undefined' ? window.Razorpay : undefined)),
    };
  }

  isBusy(): boolean {
    return this.activeLock;
  }

  async reconcileOrder(
    orderId: string,
    callbacks: Pick<RazorpayFlowCallbacks, 'onStateChange' | 'onOutcome'> = {}
  ): Promise<PaymentOutcomeResult> {
    callbacks.onStateChange?.('checking_status', 'Checking payment status with server...');
    try {
      const statusRes = await this.deps.api.fetchOrderStatus(orderId);
      const outcome = classifyOrderStatusOutcome(statusRes);
      callbacks.onStateChange?.(outcome.state, outcome.message);
      callbacks.onOutcome?.(outcome);
      return outcome;
    } catch (err) {
      const outcome: PaymentOutcomeResult = {
        state: 'error',
        orderId,
        canCheckStatus: true,
        message: sanitizeCustomerMessage(
          err,
          'Unable to confirm payment status right now. Please check status again before making another payment.'
        ),
      };
      callbacks.onStateChange?.('error', outcome.message);
      callbacks.onOutcome?.(outcome);
      return outcome;
    }
  }

  async retryProvisioning(
    orderId: string | undefined,
    gatewayOrderId: string | null | undefined,
    callbacks: Pick<RazorpayFlowCallbacks, 'onStateChange' | 'onOutcome'> = {}
  ): Promise<PaymentOutcomeResult> {
    if (this.activeLock) {
      return {
        state: 'error',
        orderId,
        gatewayOrderId,
        message: 'A payment or setup operation is already in progress.',
      };
    }
    this.activeLock = true;
    callbacks.onStateChange?.('verifying_payment', 'Retrying workspace setup...');
    try {
      const res = await this.deps.api.retryProvisioning();
      const outcome = classifyVerificationOutcome(res, orderId || '', gatewayOrderId ?? null);
      callbacks.onStateChange?.(outcome.state, outcome.message);
      callbacks.onOutcome?.(outcome);
      return outcome;
    } catch (err) {
      const outcome: PaymentOutcomeResult = {
        state: 'provisioning_failed',
        orderId,
        gatewayOrderId,
        canRetryProvisioning: true,
        message: sanitizeCustomerMessage(
          err,
          'Workspace setup could not be completed yet. Your payment is safe—please retry setup.'
        ),
      };
      callbacks.onStateChange?.('provisioning_failed', outcome.message);
      callbacks.onOutcome?.(outcome);
      return outcome;
    } finally {
      this.activeLock = false;
    }
  }

  async startCheckout(
    input: RazorpayPaymentInput,
    callbacks: RazorpayFlowCallbacks = {}
  ): Promise<PaymentOutcomeResult> {
    if (this.activeLock) {
      return {
        state: 'error',
        message: 'A payment is already in progress. Please complete or close the active checkout.',
      };
    }

    this.activeLock = true;
    let order: SubscriptionOrderResponse | null = null;

    try {
      callbacks.onStateChange?.('creating_order', 'Creating secure payment order...');
      order = await this.deps.api.createOrder({
        planCode: input.planCode,
        billingCycle: input.billingCycle,
        ...(input.proStoreOption != null ? { proStoreOption: input.proStoreOption } : {}),
        ...(input.featureKey ? { featureKey: input.featureKey } : {}),
      });
      callbacks.onOrderCreated?.(order);

      if (
        order.gateway !== 'razorpay' ||
        !order.keyId ||
        !order.gatewayOrderId ||
        !(Number(order.amountMinor) > 0)
      ) {
        const outcome: PaymentOutcomeResult = {
          state: 'error',
          orderId: order.orderId,
          gatewayOrderId: order.gatewayOrderId,
          message: 'Online Razorpay checkout is not configured on the server.',
        };
        callbacks.onStateChange?.('error', outcome.message);
        callbacks.onOutcome?.(outcome);
        this.activeLock = false;
        return outcome;
      }

      callbacks.onStateChange?.('loading_checkout', 'Loading Razorpay Checkout...');
      const sdkReady = await this.deps.loadSdk();
      const RazorpayCtor = sdkReady ? this.deps.getRazorpayConstructor() : undefined;
      if (!sdkReady || !RazorpayCtor) {
        const outcome: PaymentOutcomeResult = {
          state: 'error',
          orderId: order.orderId,
          gatewayOrderId: order.gatewayOrderId,
          message: 'Unable to load Razorpay Checkout SDK. Check your internet connection and try again.',
        };
        callbacks.onStateChange?.('error', outcome.message);
        callbacks.onOutcome?.(outcome);
        this.activeLock = false;
        return outcome;
      }

      const activeOrder = order;
      return await new Promise<PaymentOutcomeResult>((resolve) => {
        let settled = false;
        let handlerInvoked = false;
        let dismissTimer: ReturnType<typeof setTimeout> | null = null;
        const finish = (outcome: PaymentOutcomeResult) => {
          if (settled) return;
          settled = true;
          if (dismissTimer) {
            clearTimeout(dismissTimer);
            dismissTimer = null;
          }
          this.activeLock = false;
          callbacks.onStateChange?.(outcome.state, outcome.message);
          callbacks.onOutcome?.(outcome);
          resolve(outcome);
        };

        try {
          const rzp = new RazorpayCtor({
            key: activeOrder.keyId!,
            amount: activeOrder.amountMinor,
            currency: activeOrder.currency || 'INR',
            name: input.businessName || 'Atriowings Billing Software',
            description:
              input.description ||
              `${activeOrder.planCode} Plan (${activeOrder.billingCycle === 'yearly' ? 'Yearly' : 'Monthly'})`,
            order_id: activeOrder.gatewayOrderId!,
            prefill: input.prefill,
            theme: { color: input.themeColor || '#3b1e36' },
            modal: {
              ondismiss: () => {
                if (settled || handlerInvoked) return;
                // Give Razorpay Checkout a brief grace window in case handler() fires right after modal close
                dismissTimer = setTimeout(() => {
                  if (settled || handlerInvoked) return;
                  void (async () => {
                    callbacks.onStateChange?.('checking_status', 'Verifying checkout status...');
                    try {
                      const statusRes = await this.deps.api.fetchOrderStatus(activeOrder.orderId);
                      if (handlerInvoked || settled) return;
                      finish(classifyOrderStatusOutcome(statusRes));
                    } catch {
                      if (handlerInvoked || settled) return;
                      finish({
                        state: 'payment_cancelled',
                        orderId: activeOrder.orderId,
                        gatewayOrderId: activeOrder.gatewayOrderId,
                        canCheckStatus: true,
                        message: 'Checkout was closed. If you completed payment, click "Check Payment Status".',
                      });
                    }
                  })();
                }, 350);
              },
            },
            handler: (response: RazorpaySuccessResponse) => {
              handlerInvoked = true;
              if (dismissTimer) {
                clearTimeout(dismissTimer);
                dismissTimer = null;
              }
              if (settled) return;
              void (async () => {
                callbacks.onStateChange?.('verifying_payment', 'Verifying payment signature...');
                try {
                  const verifyRes = await this.deps.api.verifyPayment({
                    orderId: activeOrder.orderId,
                    razorpay_order_id: response.razorpay_order_id,
                    razorpay_payment_id: response.razorpay_payment_id,
                    razorpay_signature: response.razorpay_signature,
                  });
                  finish(
                    classifyVerificationOutcome(
                      verifyRes,
                      activeOrder.orderId,
                      activeOrder.gatewayOrderId,
                      response.razorpay_payment_id
                    )
                  );
                } catch (verifyErr) {
                  // Reconcile order status with backend before concluding failure or allowing retry
                  callbacks.onStateChange?.('checking_status', 'Reconciling payment status...');
                  try {
                    const statusRes = await this.deps.api.fetchOrderStatus(activeOrder.orderId);
                    if (statusRes.status === 'paid' && statusRes.paymentVerified) {
                      finish(classifyOrderStatusOutcome(statusRes));
                      return;
                    }
                    if (isExplicitVerificationRejection(verifyErr)) {
                      finish({
                        state: 'payment_failed',
                        orderId: activeOrder.orderId,
                        gatewayOrderId: activeOrder.gatewayOrderId,
                        paymentId: response.razorpay_payment_id,
                        message: sanitizeCustomerMessage(
                          verifyErr,
                          'Payment verification was rejected by the server.'
                        ),
                      });
                      return;
                    }
                    finish({
                      state: statusRes.status === 'failed' ? 'payment_failed' : 'error',
                      orderId: activeOrder.orderId,
                      gatewayOrderId: activeOrder.gatewayOrderId,
                      canCheckStatus: true,
                      message:
                        statusRes.failureReason ||
                        'Could not verify payment due to a network interruption. Please check payment status before paying again.',
                    });
                  } catch {
                    if (isExplicitVerificationRejection(verifyErr)) {
                      finish({
                        state: 'payment_failed',
                        orderId: activeOrder.orderId,
                        gatewayOrderId: activeOrder.gatewayOrderId,
                        message: sanitizeCustomerMessage(
                          verifyErr,
                          'Payment verification failed. Please try again.'
                        ),
                      });
                    } else {
                      finish({
                        state: 'error',
                        orderId: activeOrder.orderId,
                        gatewayOrderId: activeOrder.gatewayOrderId,
                        canCheckStatus: true,
                        message:
                          'Payment status is being checked after a network interruption. Please click "Check Payment Status" before making another payment.',
                      });
                    }
                  }
                }
              })();
            },
          });

          rzp.on('payment.failed', (failedEvt: RazorpayFailedEvent) => {
            if (settled) return;
            const reason =
              failedEvt?.error?.description ||
              failedEvt?.error?.reason ||
              'Payment failed. Please try again.';
            finish({
              state: 'payment_failed',
              orderId: activeOrder.orderId,
              gatewayOrderId: activeOrder.gatewayOrderId,
              message: sanitizeCustomerMessage(reason, 'Payment failed. Please try again.'),
            });
          });

          callbacks.onStateChange?.('checkout_open', 'Complete payment in the Razorpay window...');
          rzp.open();
        } catch (initErr) {
          finish({
            state: 'error',
            orderId: activeOrder.orderId,
            gatewayOrderId: activeOrder.gatewayOrderId,
            message: sanitizeCustomerMessage(initErr, 'Failed to open Razorpay Checkout window.'),
          });
        }
      });
    } catch (err) {
      this.activeLock = false;
      const outcome: PaymentOutcomeResult = {
        state: 'error',
        orderId: order?.orderId,
        gatewayOrderId: order?.gatewayOrderId ?? null,
        message: sanitizeCustomerMessage(err, 'Unable to start payment. Please try again.'),
      };
      callbacks.onStateChange?.('error', outcome.message);
      callbacks.onOutcome?.(outcome);
      return outcome;
    }
  }
}
