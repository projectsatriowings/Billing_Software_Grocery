import React, { useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Building2,
  Check,
  ChevronDown,
  ChevronUp,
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
  const businessType = initialBusinessType || 'retail';
  const [error, setError] = useState<string>('');
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);

  // Essential Quick Trial Fields (Minimal 5-field onboarding)
  const [businessName, setBusinessName] = useState('');
  const [ownerName, setOwnerName] = useState('');
  const [ownerPhone, setOwnerPhone] = useState('');
  const [ownerEmail, setOwnerEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  // Free Trial enabled by default so users can start billing immediately
  const [startTrial, setStartTrial] = useState<boolean>(true);
  const [selectedPlan, setSelectedPlan] = useState<'STANDARD' | 'PRO' | 'PREMIUM'>('PRO');
  const [proStoreOption, setProStoreOption] = useState<3 | 5>(3);

  // Optional Details (Collapsed by default — editable anytime in Business Settings)
  const [showOptional, setShowOptional] = useState<boolean>(false);
  const [gstin, setGstin] = useState('');
  const [businessAddress, setBusinessAddress] = useState('');
  const [stateCode, setStateCode] = useState('33');

  const handleSubmit = async (e: React.FormEvent) => {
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

    setIsSubmitting(true);
    try {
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
        planCode: startTrial ? selectedPlan : selectedPlan,
        proStoreOption: selectedPlan === 'PRO' ? proStoreOption : undefined,
        startTrial,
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
      setError(err.message || 'Registration failed. Please check your details.');
    } finally {
      setIsSubmitting(false);
    }
  };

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
            <span className="plum-reg-brand-pill">Quick Setup</span>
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
          <span>Quick 1-Step Store Setup</span>
          <span>14-Day Free Trial</span>
        </div>

        {/* Left Info Sidebar */}
        <aside className="plum-reg-sidebar">
          <div className="plum-reg-stepper-head">
            <span className="plum-reg-step-pill">Quick Start</span>
            <h3 className="plum-reg-sidebar-title">Start Billing in 20s</h3>
            <p className="plum-reg-sidebar-sub">
              Only basic contact details needed now. Configure GSTIN, address, and preferences anytime inside Settings.
            </p>
          </div>

          <div className="plum-reg-step-list">
            <div className="plum-reg-step-item active">
              <div className="plum-reg-step-circle">
                <Sparkles size={15} />
              </div>
              <div className="plum-reg-step-meta">
                <span className="plum-reg-step-kicker">Instant Access</span>
                <span className="plum-reg-step-name">14-Day Free Trial</span>
                <span className="plum-reg-step-hint">Start POS &amp; billing immediately</span>
              </div>
            </div>

            <div className="plum-reg-step-item completed">
              <div className="plum-reg-step-circle">
                <Check size={15} strokeWidth={2.6} />
              </div>
              <div className="plum-reg-step-meta">
                <span className="plum-reg-step-kicker">Zero Clutter</span>
                <span className="plum-reg-step-name">Minimal Setup</span>
                <span className="plum-reg-step-hint">No lengthy address or GST forms</span>
              </div>
            </div>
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

        {/* Main Single-Screen Quick Registration Card */}
        <main className="plum-reg-main">
          <form onSubmit={handleSubmit} className="plum-reg-step-pane" noValidate>
            <div className="plum-reg-header">
              <div className="plum-reg-type-chip">
                <Sparkles size={14} strokeWidth={2.2} />
                <span>1-Step Quick Registration</span>
              </div>
              <h2 className="plum-reg-heading">Create Your Store Account</h2>
              <p className="plum-reg-subheading">
                Enter just your basic details to start using A2Z Billing right away. You can add GSTIN and address later in Settings.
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

              {/* Instant Trial Mode Toggle */}
              <div className="plum-reg-module-card" style={{ padding: '1rem 1.15rem', gap: '0.65rem' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.65rem' }}>
                  <label className="plum-reg-choice-label" style={{ margin: 0 }}>
                    <input
                      type="checkbox"
                      checked={startTrial}
                      onChange={(e) => setStartTrial(e.target.checked)}
                    />
                    <span>
                      Start with <strong>14-Day Free Trial</strong> (Recommended — instant POS access)
                    </span>
                  </label>
                  <span className="plum-reg-plan-tag">No Card Required</span>
                </div>
              </div>

              {/* Collapsible Optional Section (Hidden by Default) */}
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
                      ? 'Hide Optional Store & Plan Details'
                      : 'Optional: Choose Plan, GSTIN or Store Address'}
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

                    <div style={{ marginTop: '0.25rem' }}>
                      <div className="plum-reg-label" style={{ marginBottom: '0.5rem', display: 'flex', alignItems: 'center', gap: '6px' }}>
                        <Crown size={14} />
                        <span>Subscription Plan</span>
                      </div>
                      <div className="plum-reg-plan-grid">
                        {(
                          [
                            { code: 'STANDARD', title: 'Standard', desc: '1 Branch • 3 Counters' },
                            { code: 'PRO', title: 'Pro', desc: `${proStoreOption} Branches • Full POS & Stock` },
                            { code: 'PREMIUM', title: 'Premium', desc: 'Unlimited • B2B & Analytics' },
                          ] as const
                        ).map((p) => (
                          <button
                            key={p.code}
                            type="button"
                            className={`plum-reg-plan-card ${selectedPlan === p.code ? 'active' : ''}`}
                            onClick={() => setSelectedPlan(p.code)}
                          >
                            <div className="plum-reg-plan-head">
                              <span className="plum-reg-plan-name">{p.title}</span>
                              <span className="plum-reg-plan-tag">
                                {selectedPlan === p.code ? 'Selected' : 'Select'}
                              </span>
                            </div>
                            <span style={{ fontSize: '0.74rem', color: '#524253' }}>{p.desc}</span>
                          </button>
                        ))}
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
                    ? 'Creating Workspace...'
                    : startTrial
                      ? 'Start 14-Day Free Trial'
                      : 'Create Store Account'}
                </span>
                <ArrowRight size={16} strokeWidth={2.3} />
              </button>
            </div>
          </form>
        </main>
      </div>
    </div>
  );
};
