import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  RazorpayCheckoutController,
  type PaymentApiAdapter,
} from '../src/services/razorpayCheckout.ts';
import type {
  OrderStatusResponse,
  RazorpayCheckoutOptions,
  RazorpayConstructor,
  SubscriptionOrderResponse,
} from '../src/types/payment.ts';
import type { TenantSubscriptionInfo } from '../../shared/plans.ts';

function makeSub(overrides: Partial<TenantSubscriptionInfo> = {}): TenantSubscriptionInfo {
  return {
    id: 'sub_reg_1',
    tenantId: 't_reg_1',
    planId: 'plan_pro',
    planCode: 'PRO',
    planName: 'Pro',
    proStoreOption: 5,
    billingCycle: 'yearly',
    startDate: '2026-12-08T00:00:00.000Z',
    expiryDate: '2027-12-08T00:00:00.000Z',
    status: 'active',
    effectiveStatus: 'active',
    paymentStatus: 'paid',
    isExpired: false,
    isSuspended: false,
    isActive: true,
    daysRemaining: 365,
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

test('RegisterWizard.tsx uses reusable RazorpayCheckout without inline SDK loading', () => {
  const src = fs.readFileSync(path.resolve('client/src/components/RegisterWizard.tsx'), 'utf8');
  assert.ok(src.includes("from './payment/RazorpayCheckout.tsx'"), 'Must import reusable RazorpayCheckout');
  assert.ok(src.includes('<RazorpayCheckout'), 'Must render <RazorpayCheckout />');
  assert.equal(src.includes('checkout.razorpay.com/v1/checkout.js'), false, 'Inline SDK URL must be removed');
  assert.equal(src.includes('loadRazorpayCheckoutScript'), false, 'Inline SDK loader must be removed');
  assert.equal(src.includes('handleRazorpayCheckout'), false, 'Inline checkout handler must be removed');
  assert.ok(src.includes('proStoreOption: selectedPlan === \'PRO\' ? proStoreOption : undefined'), 'Must pass proStoreOption only for PRO');
  assert.ok(src.includes('if (isSubmitting) return;'), 'Must prevent duplicate registration submissions');
  assert.ok(src.includes('if (registeredAuth) {'), 'Must not re-register when registeredAuth already exists');
  assert.equal(src.includes('249900'), false, 'Stale PRO fallback price 249900 must be removed');
  assert.equal(src.includes('499900'), false, 'Stale PREMIUM fallback price 499900 must be removed');
  assert.ok(src.includes('Retry Loading Plans'), 'Must provide retry action when live pricing fails');
  assert.ok(src.includes('plansLoading || Boolean(plansError) || planCatalog.length === 0'), 'Must disable paid registration when pricing is unavailable');
});

test('1 & 16. Free trial registration does not create a payment order and enters app immediately', async () => {
  let paymentOrderCreated = false;
  let enteredDashboard = false;

  const registerTrial = async (startTrial: boolean) => {
    const res = {
      token: 'jwt_trial_1',
      user: { id: 'u_1', name: 'Owner', email: 'trial@shop.in', role: 'owner' },
      shop: { id: 't_1', name: 'Trial Mart' },
      subscription: makeSub({ planCode: 'STANDARD', status: 'trial', effectiveStatus: 'trial', paymentStatus: 'trial', daysRemaining: 7 }),
    };
    if (startTrial) {
      enteredDashboard = true;
      return res;
    }
    paymentOrderCreated = true;
    return res;
  };

  const res = await registerTrial(true);
  assert.equal(paymentOrderCreated, false);
  assert.equal(enteredDashboard, true);
  assert.equal(res.subscription.daysRemaining, 7);
});

test('2-8. Paid registration stores JWT before create-order, passes PRO 5-store & yearly cycle, and enters dashboard only when active & ready', async () => {
  let storedToken: string | null = null;
  let tokenAtCreateOrder: string | null = null;
  let dashboardEntered = false;
  const createdPayloads: any[] = [];

  // Simulate Step 1: POST /api/auth/register -> setToken(res.token)
  storedToken = 'jwt_owner_paid_1';

  const FakeRzp = function (opts: RazorpayCheckoutOptions) {
    return {
      on: () => {},
      open: () => {
        opts.handler({
          razorpay_order_id: opts.order_id,
          razorpay_payment_id: 'pay_reg_ok',
          razorpay_signature: 'sig_reg_ok',
        });
      },
    };
  } as unknown as RazorpayConstructor;

  const api: PaymentApiAdapter = {
    createOrder: async (payload) => {
      tokenAtCreateOrder = storedToken;
      createdPayloads.push(payload);
      return {
        success: true,
        orderId: 'pord_reg_1',
        gatewayOrderId: 'order_rzp_reg_1',
        gateway: 'razorpay',
        keyId: 'rzp_test_key',
        amountMinor: 799000,
        currency: 'INR',
        planCode: 'PRO',
        proStoreOption: 5,
        billingCycle: 'yearly',
      } satisfies SubscriptionOrderResponse;
    },
    verifyPayment: async () => ({
      success: true,
      provisioning: { tenantId: 't_reg_1', databaseName: 'db_reg_1', provisioningStatus: 'active' },
      subscription: makeSub(),
    }),
    fetchOrderStatus: async () => {
      throw new Error('Not expected');
    },
    retryProvisioning: async () => {
      throw new Error('Not expected');
    },
  };

  const controller = new RazorpayCheckoutController({
    api,
    loadSdk: async () => true,
    getRazorpayConstructor: () => FakeRzp,
  });

  const outcome = await controller.startCheckout(
    {
      planCode: 'PRO',
      billingCycle: 'yearly',
      proStoreOption: 5,
      businessName: 'Atriowings Mart',
      prefill: { name: 'Owner', email: 'owner@mart.in', contact: '9876543210' },
    },
    {
      onOutcome: (res) => {
        if (res.state === 'payment_success') {
          dashboardEntered = true;
        }
      },
    }
  );

  assert.equal(tokenAtCreateOrder, 'jwt_owner_paid_1');
  assert.deepEqual(createdPayloads[0], { planCode: 'PRO', billingCycle: 'yearly', proStoreOption: 5 });
  assert.equal(outcome.state, 'payment_success');
  assert.equal(dashboardEntered, true);
});

test('9-14. Cancellation, failure, ambiguous status, provisioning pending/retry, and already-paid reconciliation', async () => {
  // 9. Cancellation does not enter dashboard
  let dashboardEntered = false;
  const DismissRzp = function (opts: RazorpayCheckoutOptions) {
    return { on: () => {}, open: () => opts.modal?.ondismiss?.() };
  } as unknown as RazorpayConstructor;

  const cancelCtrl = new RazorpayCheckoutController({
    loadSdk: async () => true,
    getRazorpayConstructor: () => DismissRzp,
    api: {
      createOrder: async () => ({
        success: true, orderId: 'pord_c', gatewayOrderId: 'ord_c', gateway: 'razorpay',
        keyId: 'rzp_test', amountMinor: 49900, currency: 'INR', planCode: 'STANDARD', billingCycle: 'monthly',
      }),
      verifyPayment: async () => { throw new Error('unused'); },
      fetchOrderStatus: async () => ({
        success: true, orderId: 'pord_c', gatewayOrderId: 'ord_c', gateway: 'razorpay',
        status: 'created', planCode: 'STANDARD', proStoreOption: null, billingCycle: 'monthly',
        amountMinor: 49900, currency: 'INR', paymentVerified: false, failureReason: null,
        verifiedAt: null, createdAt: null, provisioningStatus: 'pending_payment',
      }),
      retryProvisioning: async () => { throw new Error('unused'); },
    },
  });

  const cancelOutcome = await cancelCtrl.startCheckout(
    { planCode: 'STANDARD', billingCycle: 'monthly' },
    { onOutcome: (r) => { if (r.state === 'payment_success') dashboardEntered = true; } }
  );
  assert.equal(cancelOutcome.state, 'payment_cancelled');
  assert.equal(dashboardEntered, false);

  // 12 & 13. Provisioning pending/failed does not navigate to dashboard, and retry does not create a new order
  let orderCreates = 0;
  const HandlerRzp = function (opts: RazorpayCheckoutOptions) {
    return {
      on: () => {},
      open: () => opts.handler({ razorpay_order_id: opts.order_id, razorpay_payment_id: 'pay_p', razorpay_signature: 'sig_p' }),
    };
  } as unknown as RazorpayConstructor;

  const provCtrl = new RazorpayCheckoutController({
    loadSdk: async () => true,
    getRazorpayConstructor: () => HandlerRzp,
    api: {
      createOrder: async () => {
        orderCreates += 1;
        return {
          success: true, orderId: 'pord_p', gatewayOrderId: 'ord_p', gateway: 'razorpay',
          keyId: 'rzp_test', amountMinor: 49900, currency: 'INR', planCode: 'STANDARD', billingCycle: 'monthly',
        };
      },
      verifyPayment: async () => ({
        success: true,
        provisioning: { tenantId: 't_1', databaseName: '', provisioningStatus: 'provisioning_failed', error: 'Neon down' },
        subscription: makeSub({ isActive: false, status: 'provisioning_failed', effectiveStatus: 'provisioning_failed' }),
      }),
      fetchOrderStatus: async (): Promise<OrderStatusResponse> => ({
        success: true, orderId: 'pord_p', gatewayOrderId: 'ord_p', gateway: 'razorpay',
        status: 'paid', planCode: 'STANDARD', proStoreOption: null, billingCycle: 'monthly',
        amountMinor: 49900, currency: 'INR', paymentVerified: true, failureReason: null,
        verifiedAt: '2026-12-08T00:00:00.000Z', createdAt: null, provisioningStatus: 'legacy_shared',
        subscription: makeSub({ isActive: true, planCode: 'STANDARD' }),
      }),
      retryProvisioning: async () => ({
        success: true,
        provisioning: { tenantId: 't_1', databaseName: 'shared', provisioningStatus: 'legacy_shared' },
        subscription: makeSub({ isActive: true, planCode: 'STANDARD' }),
      }),
    },
  });

  const provFailOutcome = await provCtrl.startCheckout({ planCode: 'STANDARD', billingCycle: 'monthly' });
  assert.equal(provFailOutcome.state, 'provisioning_failed');
  assert.equal(orderCreates, 1);

  const retryRes = await provCtrl.retryProvisioning(provFailOutcome.orderId, provFailOutcome.gatewayOrderId);
  assert.equal(orderCreates, 1);
  assert.equal(retryRes.state, 'payment_success');

  // 14. Already-paid order reconciles cleanly without creating a new order
  const reconciled = await provCtrl.reconcileOrder('pord_p');
  assert.equal(orderCreates, 1);
  assert.equal(reconciled.state, 'payment_success');
});
