import React, { useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Building2,
  Check,
  Crown,
  Edit3,
  Eye,
  EyeOff,
  Lock,
  Receipt,
  Rocket,
  ShieldCheck,
  ShoppingBag,
  Store,
  User as UserIcon,
} from 'lucide-react';
import { STATES } from '../../../shared/states';
import { api, setToken, type User, type Shop } from '../api';
import './auth/registerWizard.css';

interface RegisterWizardProps {
  initialBusinessType?: string;
  onSuccess: (data: { token: string; user: User; shop: Shop }) => void;
  onBackToHome: () => void;
  onNavigateLogin: () => void;
}

export const RegisterWizard: React.FC<RegisterWizardProps> = ({
  initialBusinessType = 'retail',
  onSuccess,
  onBackToHome,
  onNavigateLogin,
}) => {
  const [currentStep, setCurrentStep] = useState<number>(1);
  const businessType = initialBusinessType || 'retail';
  const [error, setError] = useState<string>('');
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);

  // Step 1: Retail Business & Owner Information
  const [businessName, setBusinessName] = useState('');
  const [ownerName, setOwnerName] = useState('');
  const [ownerPhone, setOwnerPhone] = useState('');
  const [ownerEmail, setOwnerEmail] = useState('');
  const [businessAddress, setBusinessAddress] = useState('');
  const [city, setCity] = useState('');
  const [stateCode, setStateCode] = useState('33');
  const [pinCode, setPinCode] = useState('');
  const [gstin, setGstin] = useState('');

  // Step 2: Retail Billing Preferences
  const [businessModel, setBusinessModel] = useState<'retail' | 'wholesale' | 'both'>('retail');
  const [enableBarcode, setEnableBarcode] = useState(true);
  const [enableExpiry, setEnableExpiry] = useState(true);
  const [units, setUnits] = useState({ pieces: true, kg: true, grams: true, litres: false, ml: false });
  const [invoicePrefix, setInvoicePrefix] = useState('INV');
  const [language, setLanguage] = useState<'en' | 'ta' | 'hi'>('en');
  const [selectedPlan, setSelectedPlan] = useState<'STANDARD' | 'PRO' | 'PREMIUM'>('STANDARD');
  const [proStoreOption, setProStoreOption] = useState<3 | 5>(3);

  // Step 3: Account Credentials
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [agreeTerms, setAgreeTerms] = useState(false);

  const steps = [
    { num: 1, title: 'Business & Owner Info', subtitle: 'Store and contact' },
    { num: 2, title: 'Retail Configuration', subtitle: 'POS, units & billing' },
    { num: 3, title: 'Account Credentials', subtitle: 'Security & login' },
    { num: 4, title: 'Review & Submit', subtitle: 'Confirm & launch' },
  ];

  const handleNext = () => {
    setError('');
    if (currentStep === 1) {
      if (!businessName.trim()) {
        setError('Business Name is required.');
        return;
      }
      if (!ownerName.trim()) {
        setError('Owner Name is required.');
        return;
      }
      if (!ownerPhone.trim() || ownerPhone.replace(/\D/g, '').length < 10) {
        setError('Please enter a valid 10-digit mobile phone number.');
        return;
      }
      if (!ownerEmail.trim() || !ownerEmail.includes('@')) {
        setError('Please enter a valid business email address.');
        return;
      }
      if (!businessAddress.trim()) {
        setError('Business Address is required.');
        return;
      }
      if (!city.trim()) {
        setError('City is required.');
        return;
      }
      if (gstin.trim() && gstin.trim().length !== 15) {
        setError('GSTIN must be exactly 15 characters if provided.');
        return;
      }
      setCurrentStep(2);
    } else if (currentStep === 2) {
      setCurrentStep(3);
    } else if (currentStep === 3) {
      if (password.length < 8) {
        setError('Password must be at least 8 characters long.');
        return;
      }
      if (password !== confirmPassword) {
        setError('Passwords do not match. Please verify your password.');
        return;
      }
      if (!agreeTerms) {
        setError('Please accept the Terms of Service & Privacy Policy.');
        return;
      }
      setCurrentStep(4);
    }
  };

  const handleBack = () => {
    setError('');
    if (currentStep > 1) {
      setCurrentStep(currentStep - 1);
    } else {
      onBackToHome();
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    if (password.length < 8) {
      setError('Password must be at least 8 characters long.');
      return;
    }
    if (password !== confirmPassword) {
      setError('Passwords do not match.');
      return;
    }
    if (!agreeTerms) {
      setError('Please agree to the Terms of Service and Privacy Policy.');
      return;
    }

    setIsSubmitting(true);
    try {
      const fullAddress = `${businessAddress}${city ? ', ' + city : ''}${pinCode ? ' - ' + pinCode : ''}`;
      const payload: Record<string, any> = {
        name: businessName.trim(),
        businessType,
        ownerName: ownerName.trim(),
        email: ownerEmail.trim().toLowerCase(),
        password,
        phone: ownerPhone.trim(),
        address: fullAddress,
        stateCode,
        gstin: gstin.trim() ? gstin.trim().toUpperCase() : undefined,
        invoicePrefix: invoicePrefix.trim() || 'INV',
        language,
        planCode: selectedPlan,
        proStoreOption: selectedPlan === 'PRO' ? proStoreOption : undefined,
      };

      const res = await api<{ token: string; user: User; shop: Shop }>('/api/auth/register', {
        method: 'POST',
        body: JSON.stringify(payload),
      });

      setToken(res.token);
      try {
        localStorage.setItem('user', JSON.stringify(res.user));
        localStorage.setItem('shop', JSON.stringify(res.shop));
        sessionStorage.setItem('user', JSON.stringify(res.user));
        sessionStorage.setItem('shop', JSON.stringify(res.shop));
      } catch { }
      onSuccess(res);
    } catch (err: any) {
      setError(err.message || 'Registration failed. Please check your information.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const activeUnitLabels = [
    units.pieces && 'Pieces',
    units.kg && 'Kilograms',
    units.grams && 'Grams',
    units.litres && 'Litres',
    units.ml && 'Millilitres',
  ].filter(Boolean) as string[];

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
            <span className="plum-reg-brand-pill">Retail Onboarding</span>
          </button>

          <div className="plum-reg-topbar-actions">
            <button type="button" onClick={onNavigateLogin} className="plum-reg-top-ghost">
              Already Registered? Sign In
            </button>
            <button type="button" onClick={handleBack} className="plum-reg-top-back">
              <ArrowLeft size={15} strokeWidth={2.3} />
              <span>{currentStep === 1 ? 'Back' : 'Previous'}</span>
            </button>
          </div>
        </div>
      </header>

      <div className="plum-reg-shell">
        {/* Compact Mobile Stepper */}
        <div className="plum-reg-mobile-progress">
          <span>Step {currentStep} of 4 — {steps[currentStep - 1]?.title}</span>
          <span>{Math.round((currentStep / 4) * 100)}%</span>
        </div>

        {/* Left Deep Plum Stepper Sidebar */}
        <aside className="plum-reg-sidebar">
          <div className="plum-reg-stepper-head">
            <span className="plum-reg-step-pill">Step {currentStep} of 4</span>
            <h3 className="plum-reg-sidebar-title">Retail Store Setup</h3>
            <p className="plum-reg-sidebar-sub">Create your isolated retail billing workspace</p>
          </div>

          <div className="plum-reg-step-list">
            {steps.map((s) => {
              const isDone = currentStep > s.num;
              const isCurrent = currentStep === s.num;
              return (
                <div
                  key={s.num}
                  className={`plum-reg-step-item ${isCurrent ? 'active' : ''} ${isDone ? 'completed' : ''}`}
                  onClick={() => {
                    if (isDone) setCurrentStep(s.num);
                  }}
                >
                  <div className="plum-reg-step-circle">
                    {isDone ? <Check size={15} strokeWidth={2.6} /> : s.num}
                  </div>
                  <div className="plum-reg-step-meta">
                    <span className="plum-reg-step-kicker">Step {s.num}</span>
                    <span className="plum-reg-step-name">{s.title}</span>
                    <span className="plum-reg-step-hint">{s.subtitle}</span>
                  </div>
                </div>
              );
            })}
          </div>

          <div className="plum-reg-isolation-card">
            <div className="plum-reg-isolation-head">
              <ShieldCheck size={16} strokeWidth={2.2} />
              <span>Strict Isolation Active</span>
            </div>
            <p>
              Your store runs in a dedicated tenant database workspace. Your billing, GST, and stock stay completely private.
            </p>
          </div>
        </aside>

        {/* Main Content Card */}
        <main className="plum-reg-main">
          {/* STEP 1: Retail Business & Owner Profile */}
          {currentStep === 1 && (
            <div className="plum-reg-step-pane">
              <div className="plum-reg-header">
                <div className="plum-reg-type-chip">
                  <Store size={14} strokeWidth={2.2} />
                  <span>Retail Billing Software Setup</span>
                </div>
                <h2 className="plum-reg-heading">Business &amp; Owner Profile</h2>
                <p className="plum-reg-subheading">
                  Enter your retail shop details and primary owner contact. This information appears on your GST bills and receipts.
                </p>
              </div>

              <div className="plum-reg-form-sections">
                <h3 className="plum-reg-section-title">
                  <Building2 size={17} strokeWidth={2.2} />
                  <span>Store Information</span>
                </h3>

                <div className="plum-reg-grid-2">
                  <div className="plum-reg-field">
                    <label className="plum-reg-label">Business / Shop Name *</label>
                    <input
                      type="text"
                      className="plum-reg-input"
                      required
                      autoFocus
                      placeholder="e.g. Shree Krishna Retail Mart"
                      value={businessName}
                      onChange={(e) => setBusinessName(e.target.value)}
                    />
                  </div>

                  <div className="plum-reg-field">
                    <label className="plum-reg-label">GSTIN (Optional)</label>
                    <input
                      type="text"
                      className="plum-reg-input"
                      maxLength={15}
                      placeholder="e.g. 33AABCU9603R1ZM (15 chars)"
                      value={gstin}
                      onChange={(e) => setGstin(e.target.value.toUpperCase())}
                    />
                    <span className="plum-reg-hint">Leave blank if unregistered or composition dealer</span>
                  </div>
                </div>

                <div className="plum-reg-field">
                  <label className="plum-reg-label">Shop Street Address *</label>
                  <input
                    type="text"
                    className="plum-reg-input"
                    required
                    placeholder="Door No, Building, Street, Commercial Complex"
                    value={businessAddress}
                    onChange={(e) => setBusinessAddress(e.target.value)}
                  />
                </div>

                <div className="plum-reg-grid-3">
                  <div className="plum-reg-field">
                    <label className="plum-reg-label">City *</label>
                    <input
                      type="text"
                      className="plum-reg-input"
                      required
                      placeholder="e.g. Chennai / Mumbai"
                      value={city}
                      onChange={(e) => setCity(e.target.value)}
                    />
                  </div>

                  <div className="plum-reg-field">
                    <label className="plum-reg-label">State / UT (India) *</label>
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
                    <label className="plum-reg-label">PIN / Postal Code</label>
                    <input
                      type="text"
                      className="plum-reg-input"
                      maxLength={6}
                      placeholder="e.g. 600001"
                      value={pinCode}
                      onChange={(e) => setPinCode(e.target.value.replace(/\D/g, ''))}
                    />
                  </div>
                </div>

                <h3 className="plum-reg-section-title" style={{ marginTop: '0.75rem' }}>
                  <UserIcon size={17} strokeWidth={2.2} />
                  <span>Primary Owner Contact</span>
                </h3>

                <div className="plum-reg-grid-3">
                  <div className="plum-reg-field">
                    <label className="plum-reg-label">Owner Full Name *</label>
                    <input
                      type="text"
                      className="plum-reg-input"
                      required
                      placeholder="e.g. Ramesh Kumar"
                      value={ownerName}
                      onChange={(e) => setOwnerName(e.target.value)}
                    />
                  </div>

                  <div className="plum-reg-field">
                    <label className="plum-reg-label">Mobile Phone *</label>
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
                    <label className="plum-reg-label">Business Email (Login ID) *</label>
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
              </div>

              {error && <div className="plum-reg-error" role="alert">{error}</div>}

              <div className="plum-reg-footer">
                <button type="button" onClick={onNavigateLogin} className="plum-reg-link-btn">
                  Already have an account? Sign In →
                </button>
                <button type="button" onClick={handleNext} className="plum-reg-next-btn">
                  <span>Next: Retail Configuration</span>
                  <ArrowRight size={16} strokeWidth={2.3} />
                </button>
              </div>
            </div>
          )}

          {/* STEP 2: Retail Billing Preferences */}
          {currentStep === 2 && (
            <div className="plum-reg-step-pane">
              <div className="plum-reg-header">
                <div className="plum-reg-type-chip">
                  <ShoppingBag size={14} strokeWidth={2.2} />
                  <span>Step 2 • Retail Configuration</span>
                </div>
                <h2 className="plum-reg-heading">Retail Counter &amp; Billing Setup</h2>
                <p className="plum-reg-subheading">
                  Configure your retail billing workflow, barcode units, and receipt preferences. You can customize these anytime from Settings.
                </p>
              </div>

              <div className="plum-reg-form-sections">
                <div className="plum-reg-module-card">
                  <h4 className="plum-reg-module-head">
                    <Crown size={17} strokeWidth={2.2} />
                    <span>Select Subscription Plan</span>
                  </h4>

                  <div className="plum-reg-plan-grid">
                    <button
                      type="button"
                      className={`plum-reg-plan-card ${selectedPlan === 'STANDARD' ? 'active' : ''}`}
                      onClick={() => setSelectedPlan('STANDARD')}
                    >
                      <div className="plum-reg-plan-head">
                        <span className="plum-reg-plan-name">Standard</span>
                        <span className="plum-reg-plan-tag">{selectedPlan === 'STANDARD' ? 'Selected' : 'Single Store'}</span>
                      </div>
                      <ul className="plum-reg-plan-points">
                        <li><Check size={12} /> 1 Main Branch only</li>
                        <li><Check size={12} /> Max 3 Counters (No Managers)</li>
                        <li><Check size={12} /> Up to 3,000 Products</li>
                      </ul>
                    </button>

                    <button
                      type="button"
                      className={`plum-reg-plan-card ${selectedPlan === 'PRO' ? 'active' : ''}`}
                      onClick={() => setSelectedPlan('PRO')}
                    >
                      <div className="plum-reg-plan-head">
                        <span className="plum-reg-plan-name">Pro</span>
                        <span className="plum-reg-plan-tag">{selectedPlan === 'PRO' ? `${proStoreOption} Stores` : 'Multi-Store'}</span>
                      </div>
                      <ul className="plum-reg-plan-points">
                        <li><Check size={12} /> 3 or 5 Branches &amp; Managers</li>
                        <li><Check size={12} /> 5 or 7 Counters per Branch</li>
                        <li><Check size={12} /> 15,000 Products + Phone &amp; Barcode Scan</li>
                      </ul>
                    </button>

                    <button
                      type="button"
                      className={`plum-reg-plan-card ${selectedPlan === 'PREMIUM' ? 'active' : ''}`}
                      onClick={() => setSelectedPlan('PREMIUM')}
                    >
                      <div className="plum-reg-plan-head">
                        <span className="plum-reg-plan-name">Premium</span>
                        <span className="plum-reg-plan-tag">{selectedPlan === 'PREMIUM' ? 'Selected' : 'All Access'}</span>
                      </div>
                      <ul className="plum-reg-plan-points">
                        <li><Check size={12} /> Unlimited Branches &amp; Counters</li>
                        <li><Check size={12} /> Unlimited Products in DB</li>
                        <li><Check size={12} /> Photo to Excel + Open Camera</li>
                      </ul>
                    </button>
                  </div>

                  {selectedPlan === 'PRO' && (
                    <div className="plum-reg-pro-stores">
                      <label className="plum-reg-label" style={{ marginBottom: 0 }}>
                        Choose Pro Store Tier
                      </label>
                      <div className="plum-reg-pro-store-row">
                        <button
                          type="button"
                          className={`plum-reg-pro-store-btn ${proStoreOption === 3 ? 'active' : ''}`}
                          onClick={() => setProStoreOption(3)}
                        >
                          <span className="store-title">3 Stores Option</span>
                          <span className="store-desc">3 Branches · 3 Managers · 5 Counters / Branch · 15,000 Products</span>
                        </button>
                        <button
                          type="button"
                          className={`plum-reg-pro-store-btn ${proStoreOption === 5 ? 'active' : ''}`}
                          onClick={() => setProStoreOption(5)}
                        >
                          <span className="store-title">5 Stores Option</span>
                          <span className="store-desc">5 Branches · 5 Managers · 7 Counters / Branch · 15,000 Products</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                <div className="plum-reg-module-card">
                  <h4 className="plum-reg-module-head">
                    <ShoppingBag size={17} strokeWidth={2.2} />
                    <span>Retail &amp; Inventory Preferences</span>
                  </h4>

                  <div className="plum-reg-field">
                    <label className="plum-reg-label">Operating Model</label>
                    <div className="plum-reg-radio-row">
                      <label className="plum-reg-choice-label">
                        <input
                          type="radio"
                          name="retailModel"
                          checked={businessModel === 'retail'}
                          onChange={() => setBusinessModel('retail')}
                        />
                        <span>Retail Counter (Barcode &amp; Thermal)</span>
                      </label>
                      <label className="plum-reg-choice-label">
                        <input
                          type="radio"
                          name="retailModel"
                          checked={businessModel === 'wholesale'}
                          onChange={() => setBusinessModel('wholesale')}
                        />
                        <span>Wholesale B2B Billing</span>
                      </label>
                      <label className="plum-reg-choice-label">
                        <input
                          type="radio"
                          name="retailModel"
                          checked={businessModel === 'both'}
                          onChange={() => setBusinessModel('both')}
                        />
                        <span>Both (Retail + Wholesale)</span>
                      </label>
                    </div>
                  </div>

                  <div className="plum-reg-check-row">
                    <label className="plum-reg-choice-label">
                      <input
                        type="checkbox"
                        checked={enableBarcode}
                        onChange={(e) => setEnableBarcode(e.target.checked)}
                      />
                      <span>Fast USB / Bluetooth Barcode POS Mode</span>
                    </label>
                    <label className="plum-reg-choice-label">
                      <input
                        type="checkbox"
                        checked={enableExpiry}
                        onChange={(e) => setEnableExpiry(e.target.checked)}
                      />
                      <span>Batch &amp; Low Stock / Expiry Alerts</span>
                    </label>
                  </div>

                  <div className="plum-reg-field">
                    <label className="plum-reg-label">Active Units for Inventory</label>
                    <div className="plum-reg-chips-row">
                      <button
                        type="button"
                        className={`plum-reg-chip ${units.pieces ? 'active' : ''}`}
                        onClick={() => setUnits({ ...units, pieces: !units.pieces })}
                      >
                        Pieces (pcs)
                      </button>
                      <button
                        type="button"
                        className={`plum-reg-chip ${units.kg ? 'active' : ''}`}
                        onClick={() => setUnits({ ...units, kg: !units.kg })}
                      >
                        Kilograms (kg)
                      </button>
                      <button
                        type="button"
                        className={`plum-reg-chip ${units.grams ? 'active' : ''}`}
                        onClick={() => setUnits({ ...units, grams: !units.grams })}
                      >
                        Grams (g)
                      </button>
                      <button
                        type="button"
                        className={`plum-reg-chip ${units.litres ? 'active' : ''}`}
                        onClick={() => setUnits({ ...units, litres: !units.litres })}
                      >
                        Litres (l)
                      </button>
                      <button
                        type="button"
                        className={`plum-reg-chip ${units.ml ? 'active' : ''}`}
                        onClick={() => setUnits({ ...units, ml: !units.ml })}
                      >
                        Millilitres (ml)
                      </button>
                    </div>
                  </div>
                </div>

                <h3 className="plum-reg-section-title" style={{ marginTop: '0.5rem' }}>
                  <Receipt size={17} strokeWidth={2.2} />
                  <span>Invoicing &amp; Language</span>
                </h3>

                <div className="plum-reg-grid-2">
                  <div className="plum-reg-field">
                    <label className="plum-reg-label">Invoice Serial Prefix</label>
                    <input
                      type="text"
                      className="plum-reg-input"
                      maxLength={6}
                      placeholder="INV"
                      value={invoicePrefix}
                      onChange={(e) => setInvoicePrefix(e.target.value.toUpperCase())}
                    />
                    <span className="plum-reg-hint">e.g. {invoicePrefix || 'INV'}-2026-0001</span>
                  </div>

                  <div className="plum-reg-field">
                    <label className="plum-reg-label">Receipt &amp; WhatsApp Language</label>
                    <select
                      className="plum-reg-input"
                      value={language}
                      onChange={(e) => setLanguage(e.target.value as any)}
                    >
                      <option value="en">English (Default)</option>
                      <option value="ta">Tamil (தமிழ்)</option>
                      <option value="hi">Hindi (हिंदी)</option>
                    </select>
                  </div>
                </div>
              </div>

              {error && <div className="plum-reg-error" role="alert">{error}</div>}

              <div className="plum-reg-footer">
                <button type="button" onClick={() => setCurrentStep(1)} className="plum-reg-prev-btn">
                  <ArrowLeft size={15} strokeWidth={2.2} />
                  <span>Back to Business Info</span>
                </button>
                <button type="button" onClick={handleNext} className="plum-reg-next-btn">
                  <span>Next: Account Credentials</span>
                  <ArrowRight size={16} strokeWidth={2.3} />
                </button>
              </div>
            </div>
          )}

          {/* STEP 3: Owner Account Credentials */}
          {currentStep === 3 && (
            <div className="plum-reg-step-pane">
              <div className="plum-reg-header">
                <div className="plum-reg-type-chip">
                  <Lock size={14} strokeWidth={2.2} />
                  <span>Step 3 • Security &amp; Login</span>
                </div>
                <h2 className="plum-reg-heading">Owner Password &amp; Security</h2>
                <p className="plum-reg-subheading">
                  Create the master password for <strong>{ownerEmail || 'your owner account'}</strong>.
                </p>
              </div>

              <div className="plum-reg-form-sections">
                <div className="plum-reg-field">
                  <label className="plum-reg-label">Master Login Email</label>
                  <input
                    type="email"
                    className="plum-reg-input readonly"
                    readOnly
                    value={ownerEmail}
                  />
                  <span className="plum-reg-hint">To change this email, go back to Business &amp; Owner Info</span>
                </div>

                <div className="plum-reg-grid-2">
                  <div className="plum-reg-field">
                    <label className="plum-reg-label">Password *</label>
                    <div className="plum-reg-pwd-wrap">
                      <input
                        type={showPassword ? 'text' : 'password'}
                        className="plum-reg-input"
                        required
                        placeholder="At least 8 characters"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                      />
                      <button
                        type="button"
                        className="plum-reg-eye-btn"
                        onClick={() => setShowPassword((prev) => !prev)}
                        aria-label={showPassword ? 'Hide password' : 'Show password'}
                      >
                        {showPassword ? <EyeOff size={17} /> : <Eye size={17} />}
                      </button>
                    </div>
                    <span className="plum-reg-hint">Include letters, numbers, and symbols for strong security</span>
                  </div>

                  <div className="plum-reg-field">
                    <label className="plum-reg-label">Confirm Password *</label>
                    <div className="plum-reg-pwd-wrap">
                      <input
                        type={showConfirmPassword ? 'text' : 'password'}
                        className="plum-reg-input"
                        required
                        placeholder="Re-enter your password"
                        value={confirmPassword}
                        onChange={(e) => setConfirmPassword(e.target.value)}
                      />
                      <button
                        type="button"
                        className="plum-reg-eye-btn"
                        onClick={() => setShowConfirmPassword((prev) => !prev)}
                        aria-label={showConfirmPassword ? 'Hide password' : 'Show password'}
                      >
                        {showConfirmPassword ? <EyeOff size={17} /> : <Eye size={17} />}
                      </button>
                    </div>
                    {password && confirmPassword && (
                      <span
                        className="plum-reg-hint"
                        style={{ color: password === confirmPassword ? '#059669' : '#dc2626', fontWeight: 700 }}
                      >
                        {password === confirmPassword ? '✓ Passwords match' : '✗ Passwords do not match'}
                      </span>
                    )}
                  </div>
                </div>

                <div className="plum-reg-terms-box">
                  <label className="plum-reg-choice-label" style={{ alignItems: 'flex-start' }}>
                    <input
                      type="checkbox"
                      style={{ marginTop: '3px', flexShrink: 0 }}
                      checked={agreeTerms}
                      onChange={(e) => setAgreeTerms(e.target.checked)}
                    />
                    <span className="plum-reg-terms-text">
                      I agree to the <strong>Terms of Service</strong> and <strong>Privacy Policy</strong>, and confirm that our store operations comply with applicable Indian GST and trade regulations. Our retail store data remains strictly isolated in our own workspace.
                    </span>
                  </label>
                </div>
              </div>

              {error && <div className="plum-reg-error" role="alert">{error}</div>}

              <div className="plum-reg-footer">
                <button type="button" onClick={() => setCurrentStep(2)} className="plum-reg-prev-btn">
                  <ArrowLeft size={15} strokeWidth={2.2} />
                  <span>Back to Configuration</span>
                </button>
                <button type="button" onClick={handleNext} className="plum-reg-next-btn">
                  <span>Next: Review &amp; Submit</span>
                  <ArrowRight size={16} strokeWidth={2.3} />
                </button>
              </div>
            </div>
          )}

          {/* STEP 4: Review & Submit */}
          {currentStep === 4 && (
            <form onSubmit={handleSubmit} className="plum-reg-step-pane">
              <div className="plum-reg-header">
                <div className="plum-reg-type-chip">
                  <Check size={14} strokeWidth={2.4} />
                  <span>Step 4 • Review &amp; Launch</span>
                </div>
                <h2 className="plum-reg-heading">Review &amp; Confirm Registration</h2>
                <p className="plum-reg-subheading">
                  Verify your retail store information below before creating your account.
                </p>
              </div>

              <div className="plum-reg-review-list">
                <div className="plum-reg-review-card">
                  <div className="plum-reg-review-top">
                    <h4 className="plum-reg-review-title">
                      <Store size={17} strokeWidth={2.2} />
                      <span>Retail Store Identity</span>
                    </h4>
                    <button type="button" onClick={() => setCurrentStep(1)} className="plum-reg-edit-pill">
                      <Edit3 size={12} />
                      <span>Edit Info</span>
                    </button>
                  </div>
                  <div className="plum-reg-review-grid">
                    <div className="plum-reg-review-item">
                      <span className="plum-reg-review-lbl">Store Name</span>
                      <strong className="plum-reg-review-val">{businessName}</strong>
                    </div>
                    <div className="plum-reg-review-item">
                      <span className="plum-reg-review-lbl">Software Edition</span>
                      <strong className="plum-reg-review-val">Retail Billing POS</strong>
                    </div>
                    <div className="plum-reg-review-item">
                      <span className="plum-reg-review-lbl">GSTIN</span>
                      <strong className="plum-reg-review-val">{gstin || 'Unregistered / Composition'}</strong>
                    </div>
                    <div className="plum-reg-review-item">
                      <span className="plum-reg-review-lbl">Store Address</span>
                      <strong className="plum-reg-review-val">
                        {businessAddress}, {city} ({stateCode}){pinCode ? ` - ${pinCode}` : ''}
                      </strong>
                    </div>
                  </div>
                </div>

                <div className="plum-reg-review-card">
                  <div className="plum-reg-review-top">
                    <h4 className="plum-reg-review-title">
                      <UserIcon size={17} strokeWidth={2.2} />
                      <span>Owner &amp; Login Security</span>
                    </h4>
                    <button type="button" onClick={() => setCurrentStep(1)} className="plum-reg-edit-pill">
                      <Edit3 size={12} />
                      <span>Edit Contact</span>
                    </button>
                  </div>
                  <div className="plum-reg-review-grid">
                    <div className="plum-reg-review-item">
                      <span className="plum-reg-review-lbl">Owner Name</span>
                      <strong className="plum-reg-review-val">{ownerName}</strong>
                    </div>
                    <div className="plum-reg-review-item">
                      <span className="plum-reg-review-lbl">Mobile Phone</span>
                      <strong className="plum-reg-review-val">{ownerPhone}</strong>
                    </div>
                    <div className="plum-reg-review-item">
                      <span className="plum-reg-review-lbl">Login Email</span>
                      <strong className="plum-reg-review-val" style={{ color: '#49364a' }}>{ownerEmail}</strong>
                    </div>
                    <div className="plum-reg-review-item">
                      <span className="plum-reg-review-lbl">Password Security</span>
                      <strong className="plum-reg-review-val" style={{ color: '#059669' }}>•••••••• (Encrypted)</strong>
                    </div>
                  </div>
                </div>

                <div className="plum-reg-review-card">
                  <div className="plum-reg-review-top">
                    <h4 className="plum-reg-review-title">
                      <Receipt size={17} strokeWidth={2.2} />
                      <span>Active Preferences &amp; Units</span>
                    </h4>
                    <button type="button" onClick={() => setCurrentStep(2)} className="plum-reg-edit-pill">
                      <Edit3 size={12} />
                      <span>Edit Setup</span>
                    </button>
                  </div>
                  <div className="plum-reg-review-badges">
                    <span className="plum-reg-feature-badge">
                      <Check size={12} strokeWidth={2.5} />
                      Plan: {selectedPlan === 'PRO' ? `Pro (${proStoreOption} Stores)` : selectedPlan === 'PREMIUM' ? 'Premium (Unlimited)' : 'Standard (Single Store)'}
                    </span>
                    <span className="plum-reg-feature-badge">
                      <Check size={12} strokeWidth={2.5} />
                      {invoicePrefix || 'INV'}-0001 Serial Prefix
                    </span>
                    <span className="plum-reg-feature-badge">
                      <Check size={12} strokeWidth={2.5} />
                      {language === 'en' ? 'English' : language === 'ta' ? 'Tamil' : 'Hindi'} Receipts
                    </span>
                    {enableBarcode && (
                      <span className="plum-reg-feature-badge">
                        <Check size={12} strokeWidth={2.5} />
                        Barcode POS Ready
                      </span>
                    )}
                    {enableExpiry && (
                      <span className="plum-reg-feature-badge">
                        <Check size={12} strokeWidth={2.5} />
                        Stock &amp; Expiry Tracking
                      </span>
                    )}
                    {activeUnitLabels.length > 0 && (
                      <span className="plum-reg-feature-badge">
                        <Check size={12} strokeWidth={2.5} />
                        Units: {activeUnitLabels.join(', ')}
                      </span>
                    )}
                    <span className="plum-reg-feature-badge">
                      <Check size={12} strokeWidth={2.5} />
                      Dedicated Tenant Workspace
                    </span>
                  </div>
                </div>
              </div>

              {error && <div className="plum-reg-error" role="alert">{error}</div>}

              <div className="plum-reg-footer">
                <button type="button" onClick={() => setCurrentStep(3)} className="plum-reg-prev-btn">
                  <ArrowLeft size={15} strokeWidth={2.2} />
                  <span>Back to Password</span>
                </button>
                <button type="submit" disabled={isSubmitting} className="plum-reg-submit-btn">
                  {isSubmitting ? (
                    <span>Provisioning Store...</span>
                  ) : (
                    <>
                      <Rocket size={16} strokeWidth={2.2} />
                      <span>Create Store Account &amp; Launch</span>
                      <ArrowRight size={16} strokeWidth={2.3} />
                    </>
                  )}
                </button>
              </div>
            </form>
          )}
        </main>
      </div>
    </div>
  );
};
