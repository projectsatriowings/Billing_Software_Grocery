// client/src/components/settings/DefaultFeaturePricingView.tsx
import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { IndianRupee, Search, RotateCcw, Check, RefreshCw } from 'lucide-react';
import {
  DEFAULT_FEATURE_ADDON_PRICE_INR,
  fetchDefaultFeaturePrices,
  updateDefaultFeaturePrices,
  type FeatureKey,
  type PlanFeatureMeta,
} from '../../api.ts';
import { PLAN_FEATURES } from '../../../../shared/plans.ts';
import './PlanAccessControlView.css';

interface DefaultFeaturePricingViewProps {
  showToast: (msg: string, type?: 'success' | 'error' | 'warning' | 'info') => void;
}

const CATEGORIES: PlanFeatureMeta['category'][] = [
  'Core',
  'Inventory',
  'Finance & Tax',
  'Growth & Analytics',
  'Administration',
];

export const DefaultFeaturePricingView: React.FC<DefaultFeaturePricingViewProps> = ({ showToast }) => {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [featureCatalog, setFeatureCatalog] = useState<PlanFeatureMeta[]>(PLAN_FEATURES);
  const [systemDefaults, setSystemDefaults] = useState<Record<FeatureKey, number>>(DEFAULT_FEATURE_ADDON_PRICE_INR);
  const [savedPrices, setSavedPrices] = useState<Record<FeatureKey, number>>(DEFAULT_FEATURE_ADDON_PRICE_INR);
  const [draftPrices, setDraftPrices] = useState<Record<FeatureKey, number>>(DEFAULT_FEATURE_ADDON_PRICE_INR);

  const [searchQ, setSearchQ] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<'ALL' | PlanFeatureMeta['category']>('ALL');

  const showToastRef = useRef(showToast);
  showToastRef.current = showToast;

  const loadPrices = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetchDefaultFeaturePrices();
      if (res?.featureCatalog) setFeatureCatalog(res.featureCatalog);
      if (res?.systemDefaults) setSystemDefaults(res.systemDefaults);
      if (res?.defaultFeaturePrices) {
        setSavedPrices(res.defaultFeaturePrices);
        setDraftPrices(res.defaultFeaturePrices);
      }
    } catch (err: any) {
      showToastRef.current(err?.message || 'Failed to load default feature pricing', 'error');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadPrices();
  }, [loadPrices]);

  const hasUnsavedChanges = useMemo(
    () => featureCatalog.some((f) => (draftPrices[f.key] ?? 0) !== (savedPrices[f.key] ?? 0)),
    [featureCatalog, draftPrices, savedPrices]
  );

  const customCount = useMemo(
    () => featureCatalog.filter((f) => (draftPrices[f.key] ?? 0) !== (systemDefaults[f.key] ?? 0)).length,
    [featureCatalog, draftPrices, systemDefaults]
  );

  const handleSave = async () => {
    setSaving(true);
    try {
      const res = await updateDefaultFeaturePrices({ prices: draftPrices });
      if (res?.defaultFeaturePrices) {
        setSavedPrices(res.defaultFeaturePrices);
        setDraftPrices(res.defaultFeaturePrices);
      }
      showToast(res?.message || 'Global default feature prices saved.', 'success');
    } catch (err: any) {
      showToast(err?.message || 'Failed to save default feature prices', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    setSaving(true);
    try {
      const res = await updateDefaultFeaturePrices({ resetToSystemDefaults: true });
      if (res?.defaultFeaturePrices) {
        setSavedPrices(res.defaultFeaturePrices);
        setDraftPrices(res.defaultFeaturePrices);
      }
      showToast(res?.message || 'Reset all feature prices to system defaults.', 'success');
    } catch (err: any) {
      showToast(err?.message || 'Failed to reset feature prices', 'error');
    } finally {
      setSaving(false);
    }
  };

  const q = searchQ.trim().toLowerCase();

  return (
    <div className="pac-root">
      {/* Deep Plum Header */}
      <div className="pac-hero">
        <div>
          <h2 className="pac-hero-title">
            <IndianRupee size={21} />
            <span>Default Feature Pricing</span>
          </h2>
          <p className="pac-hero-sub">
            Set global default monthly add-on prices (₹/mo) for every module. Per-client overrides in Plan Access Control apply only to that client.
          </p>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem', flexWrap: 'wrap' }}>
          <button
            type="button"
            onClick={loadPrices}
            disabled={loading || saving}
            style={{
              background: 'rgba(255,255,255,0.16)',
              color: '#ffffff',
              border: '1px solid rgba(255,255,255,0.28)',
              borderRadius: '10px',
              padding: '0.5rem 0.9rem',
              fontSize: '0.8rem',
              fontWeight: 700,
              cursor: 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '5px',
            }}
          >
            <RefreshCw size={14} className={loading ? 'spin' : ''} />
            <span>Refresh</span>
          </button>
          <button
            type="button"
            onClick={handleReset}
            disabled={saving}
            style={{
              background: 'rgba(255,255,255,0.16)',
              color: '#ffffff',
              border: '1px solid rgba(255,255,255,0.28)',
              borderRadius: '10px',
              padding: '0.5rem 0.9rem',
              fontSize: '0.8rem',
              fontWeight: 700,
              cursor: 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '5px',
            }}
          >
            <RotateCcw size={14} />
            <span>Reset System Defaults</span>
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={saving || !hasUnsavedChanges}
            style={{
              background: '#ffffff',
              color: '#3b1e36',
              border: 'none',
              borderRadius: '10px',
              padding: '0.52rem 1.05rem',
              fontSize: '0.82rem',
              fontWeight: 800,
              cursor: saving || !hasUnsavedChanges ? 'not-allowed' : 'pointer',
              opacity: saving || !hasUnsavedChanges ? 0.65 : 1,
              display: 'inline-flex',
              alignItems: 'center',
              gap: '5px',
            }}
          >
            <Check size={15} />
            <span>{saving ? 'Saving...' : hasUnsavedChanges ? 'Save Default Prices' : 'All Saved'}</span>
          </button>
        </div>
      </div>

      {/* Filter Toolbar */}
      <div className="pac-card" style={{ display: 'flex', flexWrap: 'wrap', gap: '0.75rem', alignItems: 'center', justifyContent: 'space-between' }}>
        <div style={{ display: 'flex', gap: '0.65rem', flexWrap: 'wrap', flex: 1, minWidth: '240px' }}>
          <div style={{ position: 'relative', flex: '1 1 240px', maxWidth: '340px' }}>
            <Search size={15} style={{ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)', color: '#94a3b8' }} />
            <input
              type="text"
              className="form-input"
              placeholder="Search feature or module..."
              value={searchQ}
              onChange={(e) => setSearchQ(e.target.value)}
              style={{ paddingLeft: '32px', fontSize: '0.83rem' }}
            />
          </div>
          <select
            className="form-input"
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value as any)}
            style={{ width: 'auto', minWidth: '180px', fontSize: '0.83rem' }}
          >
            <option value="ALL">All Categories ({featureCatalog.length})</option>
            {CATEGORIES.map((c) => (
              <option key={c} value={c}>{c}</option>
            ))}
          </select>
        </div>
        <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#475569' }}>
          {customCount} customized vs system baseline
        </div>
      </div>

      {/* Categorized Feature Pricing Table */}
      <div className="pac-card" style={{ padding: 0, overflow: 'hidden' }}>
        <div style={{ overflowX: 'auto' }}>
          <table className="pac-matrix-table">
            <thead>
              <tr>
                <th style={{ minWidth: '280px' }}>Feature / Permission</th>
                <th style={{ width: '130px' }}>Recommended</th>
                <th style={{ width: '130px', textAlign: 'right' }}>System Default</th>
                <th style={{ width: '190px', textAlign: 'right' }}>Default Price (₹/mo)</th>
                <th style={{ width: '130px', textAlign: 'right' }}>Yearly (10x)</th>
              </tr>
            </thead>
            <tbody>
              {CATEGORIES.map((cat) => {
                if (categoryFilter !== 'ALL' && categoryFilter !== cat) return null;
                const catFeatures = featureCatalog.filter((f) => {
                  if (f.category !== cat) return false;
                  if (!q) return true;
                  return f.label.toLowerCase().includes(q) || f.description.toLowerCase().includes(q);
                });
                if (catFeatures.length === 0) return null;

                return (
                  <React.Fragment key={cat}>
                    <tr className="pac-cat-row">
                      <td colSpan={5}>{cat}</td>
                    </tr>
                    {catFeatures.map((f) => {
                      const sysDef = systemDefaults[f.key] ?? 199;
                      const val = draftPrices[f.key] ?? sysDef;
                      const isCustom = val !== sysDef;
                      return (
                        <tr key={f.key}>
                          <td>
                            <div style={{ fontWeight: 700, fontSize: '0.85rem', color: '#1f1620', display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                              <span>{f.label}</span>
                              {isCustom && (
                                <span style={{ fontSize: '0.64rem', fontWeight: 800, padding: '1px 6px', borderRadius: '999px', background: '#fef3c7', color: '#92400e', border: '1px solid #fde68a' }}>
                                  Modified
                                </span>
                              )}
                            </div>
                            <div style={{ fontSize: '0.73rem', color: '#64748b', marginTop: '2px' }}>{f.description}</div>
                          </td>
                          <td>
                            <span
                              style={{
                                fontSize: '0.7rem',
                                fontWeight: 800,
                                padding: '3px 9px',
                                borderRadius: '999px',
                                background: f.recommendedPlan === 'PREMIUM' ? '#f3e8ff' : f.recommendedPlan === 'PRO' ? '#e0f2fe' : '#f1f5f9',
                                color: f.recommendedPlan === 'PREMIUM' ? '#6b21a8' : f.recommendedPlan === 'PRO' ? '#0369a1' : '#334155',
                              }}
                            >
                              {f.recommendedPlan}
                            </span>
                          </td>
                          <td style={{ textAlign: 'right', fontSize: '0.82rem', color: '#64748b', fontWeight: 600 }}>
                            ₹{sysDef.toLocaleString('en-IN')}/mo
                          </td>
                          <td style={{ textAlign: 'right' }}>
                            <label className="pac-feature-price-input-wrap" style={{ height: '34px', padding: '0 0.6rem' }}>
                              <span className="pac-feature-price-currency">₹</span>
                              <input
                                type="number"
                                min={0}
                                step={1}
                                className="pac-feature-price-input"
                                style={{ width: '76px', fontSize: '0.86rem' }}
                                value={val}
                                onChange={(e) => {
                                  const n = Math.max(0, Math.floor(Number(e.target.value || 0)));
                                  setDraftPrices((prev) => ({ ...prev, [f.key]: n }));
                                }}
                                aria-label={`Default monthly price for ${f.label}`}
                              />
                              <span className="pac-feature-price-unit">/mo</span>
                            </label>
                          </td>
                          <td style={{ textAlign: 'right', fontSize: '0.82rem', fontWeight: 700, color: '#0f172a' }}>
                            ₹{(val * 10).toLocaleString('en-IN')}/yr
                          </td>
                        </tr>
                      );
                    })}
                  </React.Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
