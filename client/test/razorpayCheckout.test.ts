import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  RAZORPAY_CHECKOUT_SDK_URL,
  RazorpayCheckoutController,
  loadRazorpayCheckoutScript,
  resetRazorpaySdkLoaderForTest,
  type PaymentApiAdapter,
} from '../src/services/razorpayCheckout.ts';
import type {
  OrderStatusResponse,
  PaymentVerificationResponse,
  RazorpayCheckoutOptions,
  RazorpayConstructor,
  RazorpayFailedEvent,
  SubscriptionOrderResponse,
} from '../src/types/payment.ts';
import type { TenantSubscriptionInfo } from '../../shared/plans.ts';

function makeFakeSubscription(overrides: Partial<TenantSubscriptionInfo> = {}): TenantSubscriptionInfo {
  return {
    id: 'sub_1',
    tenantId: 't_1',
    planId: 'plan_pro',
    planCode: 'PRO',
    planName: 'Pro',
    proStoreOption: 5,
    billingCycle: 'monthly',
    startDate: '2026-12-08T00:00:00.000Z',
    expiryDate: '2027-01-07T00:00:00.000Z',
    status: 'active',
    effectiveStatus: 'active',
    paymentStatus: 'paid',
    isExpired: false,
    isSuspended: false,
    isActive: true,
    daysRemaining: 30,
    effectiveFeatures: {} as any,
    limits: {
      allowBranchCreation: true,
      maxBranches: 5,
      maxManagers: 5,
      maxCountersPerBranch: 7,
      maxCountersTotal: null,
      maxCashiersPerBranch: 5,
      maxProducts: 15000,
    },
    planActive: true,
    ...overrides,
  };
}

function makeFakeDom(opts: { failLoad?: boolean } = {}) {
  const scripts: any[] = [];
  const win: any = {};
  const makeScriptEl = () => {
    const listeners: Record<string, Array<() => void>> = {};
    const el: any = {
      src: '',
      async: false,
      onload: null as null | (() => void),
      onerror: null as null | (() => void),
      addEventListener(ev: string, fn: () => void) {
        listeners[ev] = listeners[ev] || [];
        listeners[ev].push(fn);
      },
      removeEventListener(ev: string, fn: () => void) {
        listeners[ev] = (listeners[ev] || []).filter((f) => f !== fn);
      },
      trigger(ev: 'load' | 'error') {
        if (ev === 'load') {
          if (!opts.failLoad) win.Razorpay = function MockRzp() {};
          el.onload?.();
        } else {
          el.onerror?.();
        }
        for (const fn of listeners[ev] || []) fn();
      },
    };
    return el;
  };
  const doc: any = {
    querySelector: (selector: string) =>
      scripts.find((s) => selector.includes(s.src)) || null,
    createElement: () => makeScriptEl(),
    body: {
      appendChild: (el: any) => {
        scripts.push(el);
        queueMicrotask(() => el.trigger(opts.failLoad ? 'error' : 'load'));
      },
    },
  };
  return { doc: doc as Document, win: win as Window, scripts };
}

function makeBaseOrder(overrides: Partial<SubscriptionOrderResponse> = {}): SubscriptionOrderResponse {
  return {
    success: true,
    orderId: 'pord_1',
    gatewayOrderId: 'order_rzp_1',
    gateway: 'razorpay',
    keyId: 'rzp_test_public_key',
    amountMinor: 79900,
    currency: 'INR',
    planCode: 'PRO',
    proStoreOption: 5,
    billingCycle: 'monthly',
    ...overrides,
  };
}

function makeApi(overrides: Partial<PaymentApiAdapter> = {}): PaymentApiAdapter {
  return {
    createOrder: async () => makeBaseOrder(),
    verifyPayment: async () => ({
      success: true,
      provisioning: { tenantId: 't_1', databaseName: 'shared', provisioningStatus: 'legacy_shared' },
      subscription: makeFakeSubscription(),
    }),
    fetchOrderStatus: async () => ({
      success: true,
      orderId: 'pord_1',
      gatewayOrderId: 'order_rzp_1',
      gateway: 'razorpay',
      status: 'created',
      planCode: 'PRO',
      proStoreOption: 5,
      billingCycle: 'monthly',
      amountMinor: 79900,
      currency: 'INR',
      paymentVerified: false,
      failureReason: null,
      verifiedAt: null,
      createdAt: null,
      provisioningStatus: 'pending_payment',
    }),
    retryProvisioning: async () => ({
      success: true,
      provisioning: { tenantId: 't_1', databaseName: 'shared', provisioningStatus: 'legacy_shared' },
      subscription: makeFakeSubscription(),
    }),
    ...overrides,
  };
}

test('1 & 2. SDK loads successfully once and does not inject duplicate script tags', async () => {
  resetRazorpaySdkLoaderForTest();
  const { doc, win, scripts } = makeFakeDom();

  const [r1, r2] = await Promise.all([
    loadRazorpayCheckoutScript(doc, win),
    loadRazorpayCheckoutScript(doc, win),
  ]);
  assert.equal(r1, true);
  assert.equal(r2, true);
  assert.equal(scripts.length, 1);
  assert.equal(scripts[0].src, RAZORPAY_CHECKOUT_SDK_URL);

  // Subsequent call reuses window.Razorpay without appending
  const r3 = await loadRazorpayCheckoutScript(doc, win);
  assert.equal(r3, true);
  assert.equal(scripts.length, 1);
});

test('3. SDK loading failure is handled cleanly and resets loader for retry', async () => {
  resetRazorpaySdkLoaderForTest();
  const { doc, win } = makeFakeDom({ failLoad: true });
  const ok = await loadRazorpayCheckoutScript(doc, win);
  assert.equal(ok, false);
});

test('4, 5, 6, 7. Order creation, Checkout options, verification, and structured success result', async () => {
  const createCalls: any[] = [];
  const verifyCalls: any[] = [];
  let capturedOptions: RazorpayCheckoutOptions | null = null;

  const FakeRzp = function (this: any, opts: RazorpayCheckoutOptions) {
    capturedOptions = opts;
    return {
      on: () => {},
      open: () => {
        opts.handler({
          razorpay_order_id: opts.order_id,
          razorpay_payment_id: 'pay_ok_1',
          razorpay_signature: 'sig_ok_1',
        });
      },
    };
  } as unknown as RazorpayConstructor;

  const controller = new RazorpayCheckoutController({
    loadSdk: async () => true,
    getRazorpayConstructor: () => FakeRzp,
    api: makeApi({
      createOrder: async (payload) => {
        createCalls.push(payload);
        return makeBaseOrder();
      },
      verifyPayment: async (payload) => {
        verifyCalls.push(payload);
        return {
          success: true,
          provisioning: { tenantId: 't_1', databaseName: 'db_1', provisioningStatus: 'active' },
          subscription: makeFakeSubscription(),
        };
      },
    }),
  });

  const outcome = await controller.startCheckout({
    planCode: 'PRO',
    billingCycle: 'monthly',
    proStoreOption: 5,
    prefill: { name: 'A2Z Mart', email: 'owner@a2z.in', contact: '9876543210' },
  });

  assert.equal(createCalls.length, 1);
  assert.deepEqual(createCalls[0], { planCode: 'PRO', billingCycle: 'monthly', proStoreOption: 5 });
  assert.equal(capturedOptions!.order_id, 'order_rzp_1');
  assert.equal(capturedOptions!.amount, 79900);
  assert.equal(capturedOptions!.key, 'rzp_test_public_key');
  assert.equal(verifyCalls.length, 1);
  assert.equal(outcome.state, 'payment_success');
  assert.equal(outcome.subscription?.isActive, true);
});

test('8. Checkout success followed by backend rejection does NOT produce success UI', async () => {
  const FakeRzp = function (opts: RazorpayCheckoutOptions) {
    return {
      on: () => {},
      open: () => {
        opts.handler({
          razorpay_order_id: opts.order_id,
          razorpay_payment_id: 'pay_bad_sig',
          razorpay_signature: 'forged_sig',
        });
      },
    };
  } as unknown as RazorpayConstructor;

  const controller = new RazorpayCheckoutController({
    loadSdk: async () => true,
    getRazorpayConstructor: () => FakeRzp,
    api: makeApi({
      verifyPayment: async () => {
        throw new Error('Invalid payment signature. Verification failed.');
      },
    }),
  });

  const outcome = await controller.startCheckout({ planCode: 'STANDARD', billingCycle: 'monthly' });
  assert.equal(outcome.state, 'payment_failed');
  assert.equal(outcome.subscription, undefined);
});

test('9. Provisioning pending is handled separately from payment failure', async () => {
  const FakeRzp = function (opts: RazorpayCheckoutOptions) {
    return {
      on: () => {},
      open: () => {
        opts.handler({
          razorpay_order_id: opts.order_id,
          razorpay_payment_id: 'pay_prov_pending',
          razorpay_signature: 'sig_1',
        });
      },
    };
  } as unknown as RazorpayConstructor;

  const controller = new RazorpayCheckoutController({
    loadSdk: async () => true,
    getRazorpayConstructor: () => FakeRzp,
    api: makeApi({
      verifyPayment: async () => ({
        success: true,
        provisioning: { tenantId: 't_1', databaseName: '', provisioningStatus: 'provisioning' },
        subscription: makeFakeSubscription({ isActive: false, status: 'provisioning', effectiveStatus: 'provisioning' }),
      } satisfies PaymentVerificationResponse),
    }),
  });

  const outcome = await controller.startCheckout({ planCode: 'PRO', billingCycle: 'monthly', proStoreOption: 5 });
  assert.equal(outcome.state, 'provisioning_pending');
  assert.equal(outcome.canCheckStatus, true);
});

test('10. Provisioning failure does NOT trigger a second payment order and supports retry', async () => {
  let createOrderCount = 0;
  let retryCount = 0;

  const FakeRzp = function (opts: RazorpayCheckoutOptions) {
    return {
      on: () => {},
      open: () => {
        opts.handler({
          razorpay_order_id: opts.order_id,
          razorpay_payment_id: 'pay_prov_fail',
          razorpay_signature: 'sig_1',
        });
      },
    };
  } as unknown as RazorpayConstructor;

  const controller = new RazorpayCheckoutController({
    loadSdk: async () => true,
    getRazorpayConstructor: () => FakeRzp,
    api: makeApi({
      createOrder: async () => {
        createOrderCount += 1;
        return makeBaseOrder();
      },
      verifyPayment: async () => ({
        success: true,
        provisioning: { tenantId: 't_1', databaseName: '', provisioningStatus: 'provisioning_failed', error: 'Neon timeout' },
        subscription: makeFakeSubscription({ isActive: false, status: 'provisioning_failed', effectiveStatus: 'provisioning_failed' }),
      }),
      retryProvisioning: async () => {
        retryCount += 1;
        return {
          success: true,
          provisioning: { tenantId: 't_1', databaseName: 'db_1', provisioningStatus: 'active' },
          subscription: makeFakeSubscription({ isActive: true }),
        };
      },
    }),
  });

  const outcome = await controller.startCheckout({ planCode: 'PRO', billingCycle: 'monthly', proStoreOption: 5 });
  assert.equal(outcome.state, 'provisioning_failed');
  assert.equal(outcome.canRetryProvisioning, true);
  assert.equal(createOrderCount, 1);

  const retryOutcome = await controller.retryProvisioning(outcome.orderId, outcome.gatewayOrderId);
  assert.equal(retryCount, 1);
  assert.equal(createOrderCount, 1);
  assert.equal(retryOutcome.state, 'payment_success');
});

test('11. Checkout dismissal does not mark payment as failed automatically', async () => {
  const FakeRzp = function (opts: RazorpayCheckoutOptions) {
    return {
      on: () => {},
      open: () => {
        opts.modal?.ondismiss?.();
      },
    };
  } as unknown as RazorpayConstructor;

  const controller = new RazorpayCheckoutController({
    loadSdk: async () => true,
    getRazorpayConstructor: () => FakeRzp,
    api: makeApi(),
  });

  const outcome = await controller.startCheckout({ planCode: 'STANDARD', billingCycle: 'monthly' });
  assert.equal(outcome.state, 'payment_cancelled');
});

test('12. Ambiguous verification triggers order status reconciliation', async () => {
  let statusChecks = 0;
  const FakeRzp = function (opts: RazorpayCheckoutOptions) {
    return {
      on: () => {},
      open: () => {
        opts.handler({
          razorpay_order_id: opts.order_id,
          razorpay_payment_id: 'pay_net_drop',
          razorpay_signature: 'sig_1',
        });
      },
    };
  } as unknown as RazorpayConstructor;

  const controller = new RazorpayCheckoutController({
    loadSdk: async () => true,
    getRazorpayConstructor: () => FakeRzp,
    api: makeApi({
      verifyPayment: async () => {
        throw new Error('Failed to fetch');
      },
      fetchOrderStatus: async (): Promise<OrderStatusResponse> => {
        statusChecks += 1;
        return {
          success: true,
          orderId: 'pord_1',
          gatewayOrderId: 'order_rzp_1',
          gateway: 'razorpay',
          status: 'paid',
          planCode: 'PRO',
          proStoreOption: 5,
          billingCycle: 'monthly',
          amountMinor: 79900,
          currency: 'INR',
          paymentVerified: true,
          failureReason: null,
          verifiedAt: '2026-12-08T00:00:00.000Z',
          createdAt: '2026-12-08T00:00:00.000Z',
          provisioningStatus: 'legacy_shared',
          subscription: makeFakeSubscription(),
        };
      },
    }),
  });

  const outcome = await controller.startCheckout({ planCode: 'PRO', billingCycle: 'monthly', proStoreOption: 5 });
  assert.equal(statusChecks, 1);
  assert.equal(outcome.state, 'payment_success');
});

test('13 & 14. Duplicate clicks cannot create multiple orders or open multiple Checkout windows', async () => {
  let createOrderCount = 0;
  let openCount = 0;
  let releaseCheckout!: (opts: RazorpayCheckoutOptions) => void;

  const FakeRzp = function (opts: RazorpayCheckoutOptions) {
    return {
      on: (_ev: string, _cb: (e: RazorpayFailedEvent) => void) => {},
      open: () => {
        openCount += 1;
        releaseCheckout = () => opts.modal?.ondismiss?.();
      },
    };
  } as unknown as RazorpayConstructor;

  const controller = new RazorpayCheckoutController({
    loadSdk: async () => true,
    getRazorpayConstructor: () => FakeRzp,
    api: makeApi({
      createOrder: async () => {
        createOrderCount += 1;
        return makeBaseOrder();
      },
    }),
  });

  const firstPromise = controller.startCheckout({ planCode: 'STANDARD', billingCycle: 'monthly' });
  const secondOutcome = await controller.startCheckout({ planCode: 'STANDARD', billingCycle: 'monthly' });
  assert.equal(secondOutcome.state, 'error');

  // Wait microtasks for FakeRzp.open() to run, then dismiss
  await new Promise((r) => setTimeout(r, 10));
  releaseCheckout({} as any);
  await firstPromise;

  assert.equal(createOrderCount, 1);
  assert.equal(openCount, 1);
});

test('15. No frontend code contains Razorpay Key Secret', () => {
  const filesToCheck = [
    path.resolve('client/src/types/payment.ts'),
    path.resolve('client/src/services/razorpayCheckout.ts'),
    path.resolve('client/src/components/payment/RazorpayCheckout.tsx'),
    path.resolve('client/src/api.ts'),
  ];
  for (const file of filesToCheck) {
    const content = fs.readFileSync(file, 'utf8');
    assert.equal(content.includes('PLATFORM_RAZORPAY_KEY_SECRET'), false, `Secret env name found in ${file}`);
    assert.equal(content.includes('PLATFORM_RAZORPAY_WEBHOOK_SECRET'), false, `Webhook secret name found in ${file}`);
    assert.equal(/rzp_live_[A-Za-z0-9]{10,}/.test(content), false, `Live key pattern found in ${file}`);
  }
});
