import React, { useEffect, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Building2,
  Check,
  ChevronDown,
  ChevronUp,
  CreditCard,
  Crown,
  Eye,
  EyeOff,
  Lock,
  ShieldCheck,
  Sparkles,
  Store,
  User as UserIcon,
} from 'lucide-react';
import { STATES } from '../../../shared/states';
import {
  api,
  createSubscriptionPaymentOrder,
  renewMySubscription,
  setToken,
  verifySubscriptionPayment,
  type BillingCycle,
  type Shop,
  type SubscriptionPlan,
  type User,
} from '../api';
import './auth/registerWizard.css';

interface RegisterWizardProps {
  initialBusinessType?: string;
  onSuccess: (data: { token: string; user: User; shop: Shop }) => void;
  onBackToHome: () => void;
  onNavigateLogin: () => void;
}

const fmtINR = (minor: number = 0) =>
  '₹' + (Number(minor || 0) / 100).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 });

function loadRazorpayCheckoutScript(): Promise<boolean> {
  if (typeof window === 'undefined') return Promise.resolve(false);
  if ((window as any).Razorpay) return Promise.resolve(true);
  return new Promise((resolve) => {
    const script = document.createElement('script');
    script.src = 'https://checkout.razorpay.com/v1/checkout.js';
    script.async = true;
    script.onload = () => resolve(true);
    script.onerror = () => resolve(false);
    document.body.appendChild(script);
  });
}

export const RegisterWizard: React.FC<RegisterWizardProps> = ({
  initialBusinessType = 'retail',
  onSuccess,
  onBackToHome,
  onNavigateLogin,
}) => {
  const businessType = initialBusinessType || 'retail';
  const [step, setStep] = useState<'details' | 'payment'>('details');
  const [error, setError] = useState<string>('');
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);

  // Essential Quick Fields
  const [businessName, setBusinessName] = useState('');
  const [ownerName, setOwnerName] = useState('');
  const [ownerPhone, setOwnerPhone] = useState('');
  const [ownerEmail, setOwnerEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  // 7-Day Free Trial Toggle (checked by default: no plan choice needed, moves straight into app)
  const [startTrial, setStartTrial] = useState<boolean>(true);
  // When Trial is unchecked, user MUST explicitly select a plan before moving to payment
  const [selectedPlan, setSelectedPlan] = useState<'STANDARD' | 'PRO' | 'PREMIUM' | ''>('');
  const [proStoreOption, setProStoreOption] = useState<3 | 5>(3);
  const [billingCycle, setBillingCycle] = useState<BillingCycle>('monthly');
  const [publicPlans, setPublicPlans] = useState<SubscriptionPlan[]>([]);

  // Optional Store Details (collapsed by default)
  const [showOptional, setShowOptional] = useState<boolean>(false);
  const [gstin, setGstin] = useState('');
  const [businessAddress, setBusinessAddress] = useState('');
  const [stateCode, setStateCode] = useState('33');

  // Payment Step State (when startTrial === false)
  const [registeredAuth, setRegisteredAuth] = useState<{ token: string; user: User; shop: Shop } | null>(null);
  const [paymentOrder, setPaymentOrder] = useState<{
    orderId: string;
    gatewayOrderId: string | null;
    gateway: string;
    keyId: string | null;
    amountMinor: number;
    planCode: string;
    billingCycle: BillingCycle;
  } | null>(null);
  const [manualPaymentRef, setManualPaymentRef] = useState('');
  const [isProcessingPayment, setIsProcessingPayment] = useState(false);

  useEffect(() => {
    api<{ success: boolean; plans: SubscriptionPlan[] }>('/api/plans/public')
      .then((res) => {
        if (Array.isArray(res?.plans)) {
          setPublicPlans(res.plans);
        }
      })
      .catch(() => {});
  }, []);

  const planCatalog: Array<{
    code: 'STANDARD' | 'PRO' | 'PREMIUM';
    title: string;
    desc: string;
    monthlyMinor: number;
    yearlyMinor: number;
  }> = (['STANDARD', 'PRO', 'PREMIUM'] as const).map((code) => {
    const dbPlan = publicPlans.find((p) => String(p.code).toUpperCase() === code);
    if (code === 'STANDARD') {
      return {
        code,
        title: dbPlan?.name || 'Standard',
        desc: '1 Branch • 3 Counters',
        monthlyMinor: dbPlan?.monthlyPriceMinor ?? 99900,
        yearlyMinor: dbPlan?.yearlyPriceMinor ?? 999000,
      };
    }
    if (code === 'PRO') {
      return {
        code,
        title: dbPlan?.name || 'Pro',
        desc: `${proStoreOption} Branches • Full POS & Stock`,
        monthlyMinor: dbPlan?.monthlyPriceMinor ?? 249900,
        yearlyMinor: dbPlan?.yearlyPriceMinor ?? 2499000,
      };
    }
    return {
      code,
      title: dbPlan?.name || 'Premium',
      desc: 'Unlimited • B2B & Analytics',
      monthlyMinor: dbPlan?.monthlyPriceMinor ?? 499900,
      yearlyMinor: dbPlan?.yearlyPriceMinor ?? 4999000,
    };
  });

  const completeRegistrationIntoApp = (authData: { token: string; user: User; shop: Shop }) => {
    setToken(authData.token);
    try {
      localStorage.setItem('user', JSON.stringify(authData.user));
      localStorage.setItem('shop', JSON.stringify(authData.shop));
      sessionStorage.setItem('user', JSON.stringify(authData.user));
      sessionStorage.setItem('shop', JSON.stringify(authData.shop));
    } catch { }
    onSuccess(authData);
  };

  const handleSubmitDetails = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    if (!businessName.trim()) {
      setError('Business / Shop Name is required.');
      return;
    }
    if (!ownerName.trim()) {
      setError('Your Name is required.');
      return;
    }
    const cleanPhone = ownerPhone.replace(/\D/g, '');
    if (cleanPhone.length < 10) {
      setError('Please enter a valid 10-digit mobile number.');
      return;
    }
    if (!ownerEmail.trim() || !ownerEmail.includes('@')) {
      setError('Please enter a valid email address.');
      return;
    }
    if (password.length < 8) {
      setError('Password must be at least 8 characters long.');
      return;
    }
    if (gstin.trim() && gstin.trim().length !== 15) {
      setError('GSTIN must be 15 characters (or leave blank for now).');
      return;
    }
    if (!startTrial && !selectedPlan) {
      setError('Please select a subscription plan (Standard, Pro, or Premium) to continue to payment.');
      return;
    }

    setIsSubmitting(true);
    try {
      const chosenPlan = startTrial ? 'STANDARD' : (selectedPlan as 'STANDARD' | 'PRO' | 'PREMIUM');
      const payload: Record<string, any> = {
        name: businessName.trim(),
        businessType,
        ownerName: ownerName.trim(),
        email: ownerEmail.trim().toLowerCase(),
        password,
        phone: cleanPhone,
        stateCode: gstin.trim().length >= 2 ? gstin.trim().slice(0, 2) : stateCode,
        address: businessAddress.trim() || undefined,
        gstin: gstin.trim() ? gstin.trim().toUpperCase() : undefined,
        invoicePrefix: 'INV',
        language: 'en',
        planCode: chosenPlan,
        proStoreOption: chosenPlan === 'PRO' ? proStoreOption : undefined,
        startTrial,
      };

      const res = await api<{ token: string; user: User; shop: Shop; subscription?: any }>('/api/auth/register', {
        method: 'POST',
        body: JSON.stringify(payload),
      });

      if (startTrial) {
        // Trial checked: no plan selection needed, enter app immediately with 7-day trial
        completeRegistrationIntoApp(res);
        return;
      }

      // Trial unchecked: store auth, create payment order, and move to payment step
      setToken(res.token);
      setRegisteredAuth(res);

      try {
        const ord = await createSubscriptionPaymentOrder({
          planCode: chosenPlan,
          billingCycle,
        });
        setPaymentOrder({
          orderId: ord.orderId,
          gatewayOrderId: ord.gatewayOrderId,
          gateway: ord.gateway,
          keyId: ord.keyId,
          amountMinor: ord.amountMinor,
          planCode: ord.planCode,
          billingCycle: ord.billingCycle,
        });
      } catch {
        const planMeta = planCatalog.find((p) => p.code === chosenPlan);
        const fallbackAmt = billingCycle === 'yearly' ? (planMeta?.yearlyMinor ?? 999000) : (planMeta?.monthlyMinor ?? 99900);
        setPaymentOrder({
          orderId: `ORD-${Date.now()}`,
          gatewayOrderId: null,
          gateway: 'manual',
          keyId: null,
          amountMinor: fallbackAmt,
          planCode: chosenPlan,
          billingCycle,
        });
      }

      setStep('payment');
    } catch (err: any) {
      setError(err.message || 'Registration failed. Please check your details.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleRazorpayCheckout = async () => {
    if (!registeredAuth || !paymentOrder || !paymentOrder.keyId || !paymentOrder.gatewayOrderId) return;
    setError('');
    setIsProcessingPayment(true);
    try {
      const loaded = await loadRazorpayCheckoutScript();
      if (!loaded || !(window as any).Razorpay) {
        setError('Unable to load Razorpay checkout. Please submit your UPI/Transaction Reference below.');
        setIsProcessingPayment(false);
        return;
      }

      const rzp = new (window as any).Razorpay({
        key: paymentOrder.keyId,
        amount: paymentOrder.amountMinor,
        currency: 'INR',
        name: 'A2Z Billing',
        description: `${paymentOrder.planCode} Plan (${paymentOrder.billingCycle})`,
        order_id: paymentOrder.gatewayOrderId,
        prefill: {
          name: ownerName.trim(),
          email: ownerEmail.trim().toLowerCase(),
          contact: ownerPhone.replace(/\D/g, ''),
        },
        handler: async (response: {
          razorpay_order_id: string;
          razorpay_payment_id: string;
          razorpay_signature: string;
        }) => {
          try {
            const verified = await verifySubscriptionPayment({
              orderId: paymentOrder.orderId,
              razorpay_order_id: response.razorpay_order_id,
              razorpay_payment_id: response.razorpay_payment_id,
              razorpay_signature: response.razorpay_signature,
            });
            completeRegistrationIntoApp({
              ...registeredAuth,
              subscription: verified.subscription,
            } as any);
          } catch (err: any) {
            setError(err?.message || 'Payment verification failed. Contact support with your payment ID.');
          } finally {
            setIsProcessingPayment(false);
          }
        },
        modal: {
          ondismiss: () => {
            setIsProcessingPayment(false);
          },
        },
      });
      rzp.open();
    } catch (err: any) {
      setError(err?.message || 'Could not launch payment checkout.');
      setIsProcessingPayment(false);
    }
  };

  const handleSubmitManualPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!registeredAuth) return;
    setError('');
    if (!manualPaymentRef.trim()) {
      setError('Please enter your UPI / Bank Transaction Reference ID.');
      return;
    }

    setIsProcessingPayment(true);
    try {
      const res = await renewMySubscription({
        planCode: paymentOrder?.planCode || (selectedPlan as string) || 'STANDARD',
        proStoreOption: (paymentOrder?.planCode || selectedPlan) === 'PRO' ? proStoreOption : undefined,
        billingCycle,
        paymentRef: manualPaymentRef.trim(),
        notes: `Submitted during registration (${paymentOrder?.orderId || 'manual'})`,
      });
      completeRegistrationIntoApp({
        ...registeredAuth,
        subscription: res.subscription,
      } as any);
    } catch (err: any) {
      setError(err?.message || 'Failed to record payment reference.');
    } finally {
      setIsProcessingPayment(false);
    }
  };

  const selectedPlanObj = planCatalog.find((p) => p.code === (paymentOrder?.planCode || selectedPlan));
  const payableAmountMinor =
    paymentOrder?.amountMinor ??
    (billingCycle === 'yearly' ? selectedPlanObj?.yearlyMinor ?? 0 : selectedPlanObj?.monthlyMinor ?? 0);

  return (
    <div className="plum-reg-page">
      {/* Top Bar */}
      <header className="plum-reg-topbar">
        <div className="plum-reg-topbar-inner">
          <button type="button" className="plum-reg-brand" onClick={onBackToHome}>
            <span className="plum-reg-brand-icon" aria-hidden="true">
              <Store size={18} strokeWidth={2.2} />
            </span>
            <span className="plum-reg-brand-title">A2Z Billing</span>
            <span className="plum-reg-brand-pill">
              {step === 'payment' ? 'Plan Payment' : 'Quick Setup'}
            </span>
          </button>

          <div className="plum-reg-topbar-actions">
            <button type="button" onClick={onNavigateLogin} className="plum-reg-top-ghost">
              Already have an account? Sign In
            </button>
            <button type="button" onClick={onBackToHome} className="plum-reg-top-back">
              <ArrowLeft size={15} strokeWidth={2.3} />
              <span>Sign In</span>
            </button>
          </div>
        </div>
      </header>

      <div className="plum-reg-shell">
        {/* Compact Mobile Banner */}
        <div className="plum-reg-mobile-progress">
          <span>{step === 'payment' ? 'Step 2 • Complete Plan Payment' : 'Quick Store Setup'}</span>
          <span>{startTrial ? '7-Day Free Trial' : selectedPlan || 'Select Plan'}</span>
        </div>

        {/* Left Info Sidebar */}
        <aside className="plum-reg-sidebar">
          <div className="plum-reg-stepper-head">
            <span className="plum-reg-step-pill">{startTrial ? '7-Day Trial' : 'Paid Setup'}</span>
            <h3 className="plum-reg-sidebar-title">
              {step === 'payment' ? 'Activate Selected Plan' : 'Start Billing in 20s'}
            </h3>
            <p className="plum-reg-sidebar-sub">
              {startTrial
                ? '7-day free trial lets you start billing immediately with zero plan selection needed now.'
                : 'Choose your subscription plan and complete payment to unlock your workspace.'}
            </p>
          </div>

          <div className="plum-reg-step-list">
            <div className={`plum-reg-step-item ${step === 'details' ? 'active' : 'completed'}`}>
              <div className="plum-reg-step-circle">
                {step === 'payment' ? <Check size={15} strokeWidth={2.6} /> : <Sparkles size={15} />}
              </div>
              <div className="plum-reg-step-meta">
                <span className="plum-reg-step-kicker">Step 1</span>
                <span className="plum-reg-step-name">Store &amp; Owner Details</span>
                <span className="plum-reg-step-hint">
                  {startTrial ? '7-Day Free Trial (Instant Access)' : 'Account & Plan Selection'}
                </span>
              </div>
            </div>

            {!startTrial && (
              <div className={`plum-reg-step-item ${step === 'payment' ? 'active' : ''}`}>
                <div className="plum-reg-step-circle">
                  <CreditCard size={15} />
                </div>
                <div className="plum-reg-step-meta">
                  <span className="plum-reg-step-kicker">Step 2</span>
                  <span className="plum-reg-step-name">Plan Payment</span>
                  <span className="plum-reg-step-hint">Pay online or submit reference</span>
                </div>
              </div>
            )}
          </div>

          <div className="plum-reg-isolation-card">
            <div className="plum-reg-isolation-head">
              <ShieldCheck size={16} strokeWidth={2.2} />
              <span>Private Store Workspace</span>
            </div>
            <p>
              Your store bills, products, customers, and reports stay completely isolated and private to your account.
            </p>
          </div>
        </aside>

        {/* Main Card */}
        <main className="plum-reg-main">
          {step === 'details' && (
            <form onSubmit={handleSubmitDetails} className="plum-reg-step-pane" noValidate>
              <div className="plum-reg-header">
                <div className="plum-reg-type-chip">
                  <Sparkles size={14} strokeWidth={2.2} />
                  <span>{startTrial ? '7-Day Free Trial Signup' : 'Paid Subscription Setup'}</span>
                </div>
                <h2 className="plum-reg-heading">Create Your Store Account</h2>
                <p className="plum-reg-subheading">
                  Enter your basic details to get started quickly. You can update GSTIN and address anytime in Settings.
                </p>
              </div>

              <div className="plum-reg-form-sections">
                <div className="plum-reg-grid-2">
                  <div className="plum-reg-field">
                    <label className="plum-reg-label">
                      <Building2 size={13} style={{ marginRight: '5px', verticalAlign: '-2px' }} />
                      Business / Shop Name *
                    </label>
                    <input
                      type="text"
                      className="plum-reg-input"
                      required
                      autoFocus
                      placeholder="e.g. Shree Krishna Mart"
                      value={businessName}
                      onChange={(e) => setBusinessName(e.target.value)}
                    />
                  </div>

                  <div className="plum-reg-field">
                    <label className="plum-reg-label">
                      <UserIcon size={13} style={{ marginRight: '5px', verticalAlign: '-2px' }} />
                      Your Name *
                    </label>
                    <input
                      type="text"
                      className="plum-reg-input"
                      required
                      placeholder="e.g. Ramesh Kumar"
                      value={ownerName}
                      onChange={(e) => setOwnerName(e.target.value)}
                    />
                  </div>
                </div>

                <div className="plum-reg-grid-2">
                  <div className="plum-reg-field">
                    <label className="plum-reg-label">Mobile Number *</label>
                    <input
                      type="tel"
                      className="plum-reg-input"
                      required
                      maxLength={10}
                      placeholder="9876543210"
                      value={ownerPhone}
                      onChange={(e) => setOwnerPhone(e.target.value.replace(/\D/g, ''))}
                    />
                  </div>

                  <div className="plum-reg-field">
                    <label className="plum-reg-label">Email (Login ID) *</label>
                    <input
                      type="email"
                      className="plum-reg-input"
                      required
                      placeholder="owner@yourstore.in"
                      value={ownerEmail}
                      onChange={(e) => setOwnerEmail(e.target.value)}
                    />
                  </div>
                </div>

                <div className="plum-reg-field">
                  <label className="plum-reg-label">
                    <Lock size={13} style={{ marginRight: '5px', verticalAlign: '-2px' }} />
                    Create Password *
                  </label>
                  <div className="plum-reg-pwd-wrap">
                    <input
                      type={showPassword ? 'text' : 'password'}
                      className="plum-reg-input"
                      required
                      minLength={8}
                      placeholder="Minimum 8 characters"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                    />
                    <button
                      type="button"
                      className="plum-reg-eye-btn"
                      onClick={() => setShowPassword((v) => !v)}
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                    >
                      {showPassword ? <EyeOff size={17} /> : <Eye size={17} />}
                    </button>
                  </div>
                </div>

                {/* 7-Day Free Trial Toggle */}
                <div className="plum-reg-module-card" style={{ padding: '1rem 1.15rem', gap: '0.65rem' }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.65rem' }}>
                    <label className="plum-reg-choice-label" style={{ margin: 0 }}>
                      <input
                        type="checkbox"
                        checked={startTrial}
                        onChange={(e) => {
                          const checked = e.target.checked;
                          setStartTrial(checked);
                          setError('');
                          if (checked) setSelectedPlan('');
                        }}
                      />
                      <span>
                        Start with <strong>7-Day Free Trial</strong> (Recommended — instant POS access)
                      </span>
                    </label>
                    <span className="plum-reg-plan-tag">No Card Required</span>
                  </div>
                </div>

                {/* If Trial is UNCHECKED: Plan Selection is MANDATORY before Payment */}
                {!startTrial && (
                  <div className="plum-reg-module-card">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.65rem' }}>
                      <h4 className="plum-reg-module-head">
                        <Crown size={17} strokeWidth={2.2} />
                        <span>Select Your Subscription Plan *</span>
                      </h4>
                      <div className="plum-reg-chips-row" style={{ marginTop: 0 }}>
                        {(['monthly', 'yearly'] as const).map((cyc) => (
                          <button
                            key={cyc}
                            type="button"
                            className={`plum-reg-chip ${billingCycle === cyc ? 'active' : ''}`}
                            onClick={() => setBillingCycle(cyc)}
                          >
                            {cyc === 'monthly' ? 'Monthly' : 'Yearly'}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="plum-reg-plan-grid">
                      {planCatalog.map((p) => {
                        const isSel = selectedPlan === p.code;
                        const priceMinor = billingCycle === 'yearly' ? p.yearlyMinor : p.monthlyMinor;
                        return (
                          <button
                            key={p.code}
                            type="button"
                            className={`plum-reg-plan-card ${isSel ? 'active' : ''}`}
                            onClick={() => {
                              setSelectedPlan(p.code);
                              setError('');
                            }}
                          >
                            <div className="plum-reg-plan-head">
                              <span className="plum-reg-plan-name">{p.title}</span>
                              <span className="plum-reg-plan-tag">{isSel ? 'Selected' : 'Choose'}</span>
                            </div>
                            <div style={{ fontSize: '1.05rem', fontWeight: 900, color: '#261427' }}>
                              {fmtINR(priceMinor)}
                              <span style={{ fontSize: '0.72rem', fontWeight: 600, color: '#6b5e6d' }}>
                                /{billingCycle === 'yearly' ? 'yr' : 'mo'}
                              </span>
                            </div>
                            <span style={{ fontSize: '0.74rem', color: '#524253' }}>{p.desc}</span>
                          </button>
                        );
                      })}
                    </div>

                    {selectedPlan === 'PRO' && (
                      <div className="plum-reg-pro-stores">
                        <span style={{ fontSize: '0.78rem', fontWeight: 700, color: '#3a203b' }}>
                          Pro Branch Pack:
                        </span>
                        <div className="plum-reg-pro-store-row">
                          {([3, 5] as const).map((cnt) => (
                            <button
                              key={cnt}
                              type="button"
                              className={`plum-reg-pro-store-btn ${proStoreOption === cnt ? 'active' : ''}`}
                              onClick={() => setProStoreOption(cnt)}
                            >
                              <span className="store-title">{cnt} Branches</span>
                              <span className="store-desc">Up to {cnt} stores &amp; managers</span>
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* Collapsible Optional Store Details (Hidden by Default) */}
                <div>
                  <button
                    type="button"
                    onClick={() => setShowOptional((v) => !v)}
                    style={{
                      background: 'none',
                      border: 'none',
                      padding: '0.25rem 0',
                      color: '#49364a',
                      fontSize: '0.84rem',
                      fontWeight: 700,
                      cursor: 'pointer',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '6px',
                    }}
                  >
                    {showOptional ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
                    <span>
                      {showOptional
                        ? 'Hide Optional GSTIN & Address'
                        : 'Optional: Add GSTIN or Store Address'}
                    </span>
                  </button>

                  {showOptional && (
                    <div className="plum-reg-module-card" style={{ marginTop: '0.75rem' }}>
                      <div className="plum-reg-grid-3">
                        <div className="plum-reg-field">
                          <label className="plum-reg-label">GSTIN (Optional)</label>
                          <input
                            type="text"
                            className="plum-reg-input"
                            maxLength={15}
                            placeholder="33AABCU9603R1ZM"
                            value={gstin}
                            onChange={(e) => setGstin(e.target.value.toUpperCase())}
                          />
                        </div>

                        <div className="plum-reg-field">
                          <label className="plum-reg-label">State</label>
                          <select
                            className="plum-reg-input"
                            value={stateCode}
                            onChange={(e) => setStateCode(e.target.value)}
                          >
                            {STATES.map((s) => (
                              <option key={s.code} value={s.code}>
                                {s.code} - {s.name}
                              </option>
                            ))}
                          </select>
                        </div>

                        <div className="plum-reg-field">
                          <label className="plum-reg-label">City / Address</label>
                          <input
                            type="text"
                            className="plum-reg-input"
                            placeholder="City or Shop Address"
                            value={businessAddress}
                            onChange={(e) => setBusinessAddress(e.target.value)}
                          />
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {error && (
                <div className="plum-reg-error" role="alert" style={{ marginTop: '1rem' }}>
                  {error}
                </div>
              )}

              <div className="plum-reg-footer">
                <button type="button" onClick={onNavigateLogin} className="plum-reg-link-btn">
                  Already have an account? Sign In →
                </button>
                <button type="submit" disabled={isSubmitting} className="plum-reg-submit-btn">
                  <span>
                    {isSubmitting
                      ? 'Creating Account...'
                      : startTrial
                        ? 'Start 7-Day Free Trial'
                        : 'Continue to Payment'}
                  </span>
                  <ArrowRight size={16} strokeWidth={2.3} />
                </button>
              </div>
            </form>
          )}

          {/* STEP 2: PAYMENT SCREEN (Only shown when Free Trial was UNCHECKED) */}
          {step === 'payment' && registeredAuth && (
            <div className="plum-reg-step-pane">
              <div className="plum-reg-header">
                <div className="plum-reg-type-chip">
                  <CreditCard size={14} strokeWidth={2.2} />
                  <span>Step 2 • Subscription Payment</span>
                </div>
                <h2 className="plum-reg-heading">Complete Plan Payment</h2>
                <p className="plum-reg-subheading">
                  Your store account <strong>{registeredAuth.shop.name}</strong> has been created. Complete payment to activate your{' '}
                  <strong>{selectedPlanObj?.title || selectedPlan}</strong> plan.
                </p>
              </div>

              <div className="plum-reg-form-sections">
                <div className="plum-reg-review-card">
                  <div className="plum-reg-review-grid">
                    <div>
                      <span className="plum-reg-review-kicker">Selected Plan</span>
                      <div className="plum-reg-review-val">
                        {selectedPlanObj?.title || selectedPlan}
                        {selectedPlan === 'PRO' ? ` (${proStoreOption} Branches)` : ''}
                      </div>
                    </div>
                    <div>
                      <span className="plum-reg-review-kicker">Billing Cycle</span>
                      <div className="plum-reg-review-val" style={{ textTransform: 'capitalize' }}>
                        {billingCycle}
                      </div>
                    </div>
                    <div>
                      <span className="plum-reg-review-kicker">Payable Amount</span>
                      <div className="plum-reg-review-val" style={{ fontSize: '1.15rem', fontWeight: 900 }}>
                        {fmtINR(payableAmountMinor)}
                      </div>
                    </div>
                  </div>
                </div>

                {paymentOrder?.gateway === 'razorpay' && paymentOrder.keyId && paymentOrder.gatewayOrderId && (
                  <div className="plum-reg-module-card" style={{ gap: '0.75rem' }}>
                    <h4 className="plum-reg-module-head">
                      <CreditCard size={17} strokeWidth={2.2} />
                      <span>Instant Online Payment (Razorpay / UPI / Card)</span>
                    </h4>
                    <p style={{ margin: 0, fontSize: '0.84rem', color: '#524253' }}>
                      Pay instantly to auto-activate your subscription and unlock all plan modules right away.
                    </p>
                    <div>
                      <button
                        type="button"
                        onClick={handleRazorpayCheckout}
                        disabled={isProcessingPayment}
                        className="plum-reg-submit-btn"
                      >
                        <span>
                          {isProcessingPayment
                            ? 'Processing Payment...'
                            : `Pay ${fmtINR(payableAmountMinor)} Now`}
                        </span>
                        <ArrowRight size={16} strokeWidth={2.3} />
                      </button>
                    </div>
                  </div>
                )}

                <form onSubmit={handleSubmitManualPayment} className="plum-reg-module-card" style={{ gap: '0.85rem' }}>
                  <h4 className="plum-reg-module-head">
                    <ShieldCheck size={17} strokeWidth={2.2} />
                    <span>
                      {paymentOrder?.gateway === 'razorpay'
                        ? 'Or Submit UPI / Bank Transfer Reference'
                        : 'Submit UPI / Bank Transfer Payment Reference'}
                    </span>
                  </h4>
                  <div className="plum-reg-field">
                    <label className="plum-reg-label">UPI / Transaction Reference Number *</label>
                    <input
                      type="text"
                      className="plum-reg-input"
                      required
                      placeholder="e.g. UPI-REF-892341 or TXN-2026-01"
                      value={manualPaymentRef}
                      onChange={(e) => setManualPaymentRef(e.target.value)}
                    />
                    <span className="plum-reg-hint">
                      Order ID: {paymentOrder?.orderId || 'Pending'} — Your plan activates as soon as payment is verified.
                    </span>
                  </div>

                  {error && (
                    <div className="plum-reg-error" role="alert">
                      {error}
                    </div>
                  )}

                  <div className="plum-reg-footer" style={{ marginTop: '0.25rem' }}>
                    <button
                      type="button"
                      className="plum-reg-link-btn"
                      onClick={() => completeRegistrationIntoApp(registeredAuth)}
                    >
                      Pay Later &amp; Continue to Dashboard →
                    </button>
                    <button
                      type="submit"
                      disabled={isProcessingPayment}
                      className="plum-reg-submit-btn"
                    >
                      <span>{isProcessingPayment ? 'Submitting...' : 'Submit Reference & Continue'}</span>
                      <ArrowRight size={16} strokeWidth={2.3} />
                    </button>
                  </div>
                </form>
              </div>
            </div>
          )}
        </main>
      </div>
    </div>
  );
};
