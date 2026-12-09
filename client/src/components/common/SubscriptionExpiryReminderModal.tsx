import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Clock, Crown, ShieldCheck, X } from 'lucide-react';
import {
  PLAN_FEATURES,
  type FeatureKey,
  type TenantSubscriptionInfo,
} from '../../../../shared/plans';

interface ExpiringItem {
  id: string;
  kind: 'plan' | 'addon';
  label: string;
  daysLeft: number;
  expiryDate: string;
  months?: number;
}

interface SubscriptionExpiryReminderModalProps {
  subscription: TenantSubscriptionInfo | null;
  isDeveloper: boolean;
  isSuperAdmin: boolean;
  onManageSubscription: () => void;
}

const FEATURE_LABEL_MAP = Object.fromEntries(
  PLAN_FEATURES.map((f) => [f.key, f.label])
) as Record<FeatureKey, string>;

const fmtDate = (iso?: string | null) => {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
};

export const SubscriptionExpiryReminderModal: React.FC<SubscriptionExpiryReminderModalProps> = ({
  subscription,
  isDeveloper,
  isSuperAdmin,
  onManageSubscription,
}) => {
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);

  const expiringItems = useMemo<ExpiringItem[]>(() => {
    if (isDeveloper || !subscription || !subscription.isActive || subscription.isExpired) {
      return [];
    }

    const items: ExpiringItem[] = [];
    const nowMs = Date.now();

    // 1. Base plan expiring within 7 days
    if (subscription.daysRemaining >= 0 && subscription.daysRemaining <= 7) {
      items.push({
        id: `plan:${subscription.planCode}`,
        kind: 'plan',
        label: `${subscription.planName} Plan`,
        daysLeft: subscription.daysRemaining,
        expiryDate: subscription.expiryDate,
      });
    }

    // 2. Add-on modules expiring within 7 days
    const validityMap =
      subscription.addonValidity || subscription.limitOverrides?.addonValidity || {};
    for (const f of PLAN_FEATURES) {
      if (subscription.planFeatures?.[f.key]) continue;
      if (!subscription.effectiveFeatures?.[f.key]) continue;
      const entry = validityMap[f.key];
      if (!entry?.expiryDate) continue;
      const expMs = new Date(entry.expiryDate).getTime();
      if (Number.isNaN(expMs) || expMs <= nowMs) continue;
      const daysLeft = Math.max(0, Math.ceil((expMs - nowMs) / 86400_000));
      if (daysLeft <= 7) {
        items.push({
          id: `addon:${f.key}`,
          kind: 'addon',
          label: `${FEATURE_LABEL_MAP[f.key] || f.label} Add-on`,
          daysLeft,
          expiryDate: entry.expiryDate,
          months: entry.months,
        });
      }
    }

    return items;
  }, [isDeveloper, subscription]);

  const reminderStorageKey = useMemo(() => {
    if (!subscription || expiringItems.length === 0) return null;
    const today = new Date().toISOString().slice(0, 10);
    const sig = expiringItems.map((i) => `${i.id}@${i.daysLeft}`).join('|');
    return `sub-expiry-reminder:${subscription.tenantId}:${today}:${sig}`;
  }, [expiringItems, subscription]);

  useEffect(() => {
    if (!reminderStorageKey) return;
    try {
      const seen = window.sessionStorage.getItem(reminderStorageKey);
      if (seen === '1') {
        setDismissedKey(reminderStorageKey);
      }
    } catch {
      // ignore storage errors
    }
  }, [reminderStorageKey]);

  const handleClose = () => {
    if (reminderStorageKey) {
      try {
        window.sessionStorage.setItem(reminderStorageKey, '1');
      } catch {
        // ignore storage errors
      }
      setDismissedKey(reminderStorageKey);
    }
  };

  if (!reminderStorageKey || dismissedKey === reminderStorageKey || expiringItems.length === 0) {
    return null;
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="sub-expiry-reminder-title"
      onClick={handleClose}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 1300,
        background: 'rgba(15, 23, 42, 0.55)',
        backdropFilter: 'blur(3px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '1rem',
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          width: '100%',
          maxWidth: '480px',
          background: '#ffffff',
          borderRadius: '16px',
          border: '1px solid #e2e8f0',
          boxShadow: '0 22px 50px rgba(15, 23, 42, 0.25)',
          overflow: 'hidden',
        }}
      >
        {/* Deep Plum Header matching software theme */}
        <div
          style={{
            background: 'linear-gradient(135deg, #3b1e36 0%, #52294b 100%)',
            color: '#ffffff',
            padding: '1rem 1.25rem',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '0.75rem',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
            <span
              style={{
                width: '34px',
                height: '34px',
                borderRadius: '10px',
                background: 'rgba(255, 255, 255, 0.14)',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: '#fde68a',
              }}
            >
              <Crown size={18} />
            </span>
            <div>
              <h3
                id="sub-expiry-reminder-title"
                style={{ margin: 0, fontSize: '1rem', fontWeight: 800, color: '#ffffff' }}
              >
                Subscription Expiry Reminder
              </h3>
              <div style={{ fontSize: '0.74rem', color: 'rgba(255, 255, 255, 0.8)' }}>
                Action required to avoid interruption
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={handleClose}
            aria-label="Close reminder"
            style={{
              width: '30px',
              height: '30px',
              borderRadius: '8px',
              border: '1px solid rgba(255, 255, 255, 0.2)',
              background: 'rgba(255, 255, 255, 0.1)',
              color: '#ffffff',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'pointer',
            }}
          >
            <X size={16} />
          </button>
        </div>

        {/* Body */}
        <div style={{ padding: '1.25rem', display: 'flex', flexDirection: 'column', gap: '0.9rem' }}>
          {/* AutoPay + Sufficient Balance Alert */}
          <div
            style={{
              display: 'flex',
              alignItems: 'flex-start',
              gap: '0.65rem',
              padding: '0.85rem 0.95rem',
              borderRadius: '12px',
              background: '#fffbeb',
              border: '1.5px solid #fde68a',
              color: '#92400e',
            }}
          >
            <AlertTriangle size={18} style={{ flexShrink: 0, marginTop: '2px', color: '#d97706' }} />
            <div style={{ fontSize: '0.84rem', lineHeight: 1.45 }}>
              <strong>Going to expire soon!</strong> Make sure <strong>AutoPay is ON</strong> and you have{' '}
              <strong>sufficient balance</strong> in your account so your renewal goes through smoothly without any
              interruption.
            </div>
          </div>

          {/* Expiring Items List */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
            {expiringItems.map((item) => (
              <div
                key={item.id}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '0.75rem',
                  padding: '0.7rem 0.9rem',
                  borderRadius: '11px',
                  border: '1px solid #e2e8f0',
                  background: '#f8fafc',
                }}
              >
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontWeight: 800, fontSize: '0.86rem', color: '#0f172a' }}>
                    {item.label}
                  </div>
                  <div style={{ fontSize: '0.74rem', color: '#64748b', marginTop: '2px' }}>
                    {item.kind === 'addon' && item.months
                      ? `${item.months} month${item.months === 1 ? '' : 's'} add-on • `
                      : ''}
                    Expires on <strong>{fmtDate(item.expiryDate)}</strong>
                  </div>
                </div>
                <span
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '4px',
                    flexShrink: 0,
                    fontSize: '0.72rem',
                    fontWeight: 800,
                    padding: '4px 9px',
                    borderRadius: '999px',
                    background: item.daysLeft <= 2 ? '#fee2e2' : '#fef3c7',
                    color: item.daysLeft <= 2 ? '#b91c1c' : '#b45309',
                    border: `1px solid ${item.daysLeft <= 2 ? '#fecaca' : '#fde68a'}`,
                  }}
                >
                  <Clock size={12} />
                  {item.daysLeft === 0 ? 'Expires today' : `${item.daysLeft} day${item.daysLeft === 1 ? '' : 's'} left`}
                </span>
              </div>
            ))}
          </div>

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '0.45rem',
              fontSize: '0.76rem',
              color: '#64748b',
            }}
          >
            <ShieldCheck size={14} color="#059669" />
            <span>All your bills, products, and business data stay safely preserved.</span>
          </div>

          {/* Footer Actions */}
          <div
            style={{
              display: 'flex',
              justifyContent: 'flex-end',
              alignItems: 'center',
              gap: '0.6rem',
              paddingTop: '0.35rem',
              borderTop: '1px solid #f1f5f9',
            }}
          >
            <button
              type="button"
              onClick={handleClose}
              style={{
                padding: '0.55rem 1rem',
                borderRadius: '10px',
                border: '1px solid #cbd5e1',
                background: '#ffffff',
                color: '#334155',
                fontSize: '0.82rem',
                fontWeight: 700,
                cursor: 'pointer',
              }}
            >
              Remind Me Later
            </button>
            {isSuperAdmin && (
              <button
                type="button"
                onClick={() => {
                  handleClose();
                  onManageSubscription();
                }}
                style={{
                  padding: '0.55rem 1.1rem',
                  borderRadius: '10px',
                  border: 'none',
                  background: '#3b1e36',
                  color: '#ffffff',
                  fontSize: '0.82rem',
                  fontWeight: 700,
                  cursor: 'pointer',
                }}
              >
                Manage Subscriptions
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
