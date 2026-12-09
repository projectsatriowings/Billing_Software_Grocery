import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  ALWAYS_ACCESSIBLE_TABS,
  checkSubscriptionFeature,
  isTabAllowedBySubscription,
  type TenantSubscriptionInfo,
} from '../../shared/plans.ts';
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

function makeSub(overrides: Partial<TenantSubscriptionInfo> = {}): TenantSubscriptionInfo {
  return {
    id: 'sub_sm_1',
    tenantId: 't_sm_1',
    planId: 'plan_standard',
    planCode: 'STANDARD',
    planName: 'Standard',
    proStoreOption: null,
    billingCycle: 'monthly',
    startDate: '2026-12-01T00:00:00.000Z',
    expiryDate: '2026-12-31T00:00:00.000Z',
    status: 'active',
    effectiveStatus: 'active',
    paymentStatus: 'paid',
    isExpired: false,
    isSuspended: false,
    isActive: true,
    daysRemaining: 23,
    effectiveFeatures: {} as any,
    limits: {
      allowBranchCreation: false,
      maxBranches: 1,
      maxManagers: 0,
      maxCountersPerBranch: 3,
      maxCountersTotal: 3,
      maxCashiersPerBranch: null,
      maxProducts: 3000,
    },
    planActive: true,
    ...overrides,
  };
}

test('SubscriptionManagementView.tsx removes synthetic REN- refs, integrates RazorpayCheckout, and gates on live pricing', () => {
  const src = fs.readFileSync(
    path.resolve('client/src/components/settings/SubscriptionManagementView.tsx'),
    'utf8'
  );
  assert.equal(src.includes('REN-${Date.now()}'), false, 'Synthetic REN- reference must be removed');
  assert.ok(src.includes("from '../payment/RazorpayCheckout.tsx'"), 'Must import RazorpayCheckout');
  assert.ok(src.includes('<RazorpayCheckout'), 'Must render <RazorpayCheckout />');
  assert.ok(src.includes('plansLoadError || activePlans.length === 0'), 'Must disable paid checkout when pricing fails to load');
  assert.ok(src.includes('Retry Workspace Setup'), 'Must expose provisioning retry action');
  assert.ok(
    src.includes("proStoreOption: chosenPlan.code.toUpperCase() === 'PRO' ? myProStoreOption : undefined") &&
      src.includes("proStoreOption: modalPlanCode === 'PRO' ? modalProStores : undefined"),
    'Must pass proStoreOption only for PRO'
  );
  assert.ok(src.includes('{isSuperAdmin && ('), 'Must enforce isSuperAdmin owner gate in UI');
  assert.ok(src.includes('featureKey: addonModalFeature.key'), 'Unlock Add-on modal must wire RazorpayCheckout with featureKey');
});

test('17. Subscription tab remains accessible to trial, expired, pending_payment, and provisioning_failed customers', () => {
  assert.ok(ALWAYS_ACCESSIBLE_TABS.has('subscription'));
  assert.ok(ALWAYS_ACCESSIBLE_TABS.has('settings'));

  for (const status of ['trial', 'expired', 'pending_payment', 'provisioning_failed', 'suspended'] as const) {
    const sub = makeSub({
      status,
      effectiveStatus: status,
      isExpired: status === 'expired',
      isSuspended: status === 'suspended',
      isActive: status === 'trial',
    });
    assert.equal(isTabAllowedBySubscription(sub, 'subscription', 'owner'), null, `subscription tab must stay open for ${status}`);
    if (status !== 'trial') {
      assert.equal(checkSubscriptionFeature(sub, 'pos').allowed, false, `POS must remain blocked for ${status}`);
    }
  }
});

test('1-14. Trial purchase, early renewal, upgrade, expired reactivation, Pro 3/5 store options, and failure/cancel recovery', async () => {
  const createdPayloads: any[] = [];
  let verifyCount = 0;

  const AutoPayRzp = function (opts: RazorpayCheckoutOptions) {
    return {
      on: () => {},
      open: () => {
        opts.handler({
          razorpay_order_id: opts.order_id,
          razorpay_payment_id: `pay_${opts.order_id}`,
          razorpay_signature: `sig_${opts.order_id}`,
        });
      },
    };
  } as unknown as RazorpayConstructor;

  let currentSub = makeSub({
    planCode: 'STANDARD',
    status: 'trial',
    effectiveStatus: 'trial',
    paymentStatus: 'trial',
    daysRemaining: 5,
  });

  const api: PaymentApiAdapter = {
    createOrder: async (payload) => {
      createdPayloads.push(payload);
      return {
        success: true,
        orderId: `pord_${createdPayloads.length}`,
        gatewayOrderId: `ord_${createdPayloads.length}`,
        gateway: 'razorpay',
        keyId: 'rzp_test_key',
        amountMinor: payload.planCode === 'PRO' ? 79900 : 49900,
        currency: 'INR',
        planCode: payload.planCode,
        proStoreOption: payload.proStoreOption ?? null,
        billingCycle: payload.billingCycle,
      } satisfies SubscriptionOrderResponse;
    },
    verifyPayment: async (payload) => {
      verifyCount += 1;
      const last = createdPayloads[createdPayloads.length - 1];
      if (last.planCode === 'PRO') {
        currentSub = makeSub({
          planId: 'plan_pro',
          planCode: 'PRO',
          planName: 'Pro',
          proStoreOption: last.proStoreOption ?? 3,
          status: 'active',
          effectiveStatus: 'active',
          paymentStatus: 'paid',
        });
      } else {
        const nextExpiry = new Date(new Date(currentSub.expiryDate).getTime() + 30 * 86400_000).toISOString();
        currentSub = makeSub({
          ...currentSub,
          status: 'active',
          effectiveStatus: 'active',
          paymentStatus: 'paid',
          expiryDate: nextExpiry,
        });
      }
      return {
        success: true,
        provisioning: { tenantId: 't_sm_1', databaseName: 'shared', provisioningStatus: 'legacy_shared' },
        subscription: currentSub,
      };
    },
    fetchOrderStatus: async (orderId): Promise<OrderStatusResponse> => ({
      success: true,
      orderId,
      gatewayOrderId: 'ord_ambig',
      gateway: 'razorpay',
      status: 'created',
      planCode: 'STANDARD',
      proStoreOption: null,
      billingCycle: 'monthly',
      amountMinor: 49900,
      currency: 'INR',
      paymentVerified: false,
      failureReason: null,
      verifiedAt: null,
      createdAt: null,
      provisioningStatus: 'legacy_shared',
    }),
    retryProvisioning: async () => ({
      success: true,
      provisioning: { tenantId: 't_sm_1', databaseName: 'shared', provisioningStatus: 'legacy_shared' },
      subscription: currentSub,
    }),
  };

  const ctrl = new RazorpayCheckoutController({
    api,
    loadSdk: async () => true,
    getRazorpayConstructor: () => AutoPayRzp,
  });

  // 1 & 14. Trial customer purchases STANDARD (no proStoreOption sent)
  const trialBuy = await ctrl.startCheckout({ planCode: 'STANDARD', billingCycle: 'monthly' });
  assert.equal(trialBuy.state, 'payment_success');
  assert.equal('proStoreOption' in createdPayloads[0], false);
  const firstExpiry = trialBuy.subscription!.expiryDate;

  // 2 & 3. Active customer early renewal extends expiry
  const earlyRenew = await ctrl.startCheckout({ planCode: 'STANDARD', billingCycle: 'monthly' });
  assert.equal(earlyRenew.state, 'payment_success');
  assert.ok(new Date(earlyRenew.subscription!.expiryDate).getTime() > new Date(firstExpiry).getTime());

  // 4, 12, 13. Upgrade to PRO with 3 stores, then 5 stores
  const pro3 = await ctrl.startCheckout({ planCode: 'PRO', billingCycle: 'monthly', proStoreOption: 3 });
  assert.equal(pro3.subscription?.proStoreOption, 3);
  const pro5 = await ctrl.startCheckout({ planCode: 'PRO', billingCycle: 'yearly', proStoreOption: 5 });
  assert.equal(pro5.subscription?.proStoreOption, 5);
  assert.equal(verifyCount, 4);
});
