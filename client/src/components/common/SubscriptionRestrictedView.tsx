// client/src/components/common/SubscriptionRestrictedView.tsx
import React from 'react';
import { Lock, Crown, AlertTriangle, ArrowUpRight, ShieldAlert } from 'lucide-react';
import type { FeatureAccessCheck, TenantSubscriptionInfo } from '../../../../shared/plans.ts';

interface SubscriptionRestrictedViewProps {
  decision: FeatureAccessCheck;
  subscription: TenantSubscriptionInfo | null;
  isSuperAdmin: boolean;
  onOpenSubscriptionPage: () => void;
  onGoHome?: () => void;
}

export const SubscriptionRestrictedView: React.FC<SubscriptionRestrictedViewProps> = ({
  decision,
  subscription,
  isSuperAdmin,
  onOpenSubscriptionPage,
  onGoHome,
}) => {
  const isPendingPayment = decision.reason === 'PAYMENT_PENDING';
  const isExpired = decision.reason === 'EXPIRED';
  const isSuspended = decision.reason === 'SUSPENDED';

  return (
    <div
      style={{
        maxWidth: '640px',
        margin: '3rem auto',
        padding: '2.25rem',
        background: '#ffffff',
        borderRadius: '18px',
        border: isExpired || isSuspended ? '1.5px solid #fecaca' : isPendingPayment ? '1.5px solid #fde68a' : '1.5px solid #e2e8f0',
        boxShadow: '0 14px 36px rgba(15, 23, 42, 0.08)',
        textAlign: 'center',
      }}
    >
      <div
        style={{
          width: '64px',
          height: '64px',
          borderRadius: '16px',
          margin: '0 auto 1.25rem',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: isExpired || isSuspended ? '#fef2f2' : isPendingPayment ? '#fffbeb' : '#eef2ff',
          color: isExpired || isSuspended ? '#dc2626' : isPendingPayment ? '#d97706' : '#4f46e5',
        }}
      >
        {isExpired || isPendingPayment ? (
          <AlertTriangle size={30} />
        ) : isSuspended ? (
          <ShieldAlert size={30} />
        ) : (
          <Lock size={30} />
        )}
      </div>

      <div
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: '6px',
          padding: '4px 12px',
          borderRadius: '999px',
          fontSize: '0.75rem',
          fontWeight: 700,
          textTransform: 'uppercase',
          letterSpacing: '0.04em',
          marginBottom: '0.9rem',
          background: isExpired || isSuspended ? '#fee2e2' : '#fef3c7',
          color: isExpired || isSuspended ? '#b91c1c' : '#92400e',
        }}
      >
        <Crown size={13} />
        {isPendingPayment
          ? 'Plan Activation Pending'
          : isExpired
          ? 'Plan Expired'
          : isSuspended
          ? `Subscription ${subscription?.effectiveStatus || 'Suspended'}`
          : `${subscription?.planName || 'Current'} Plan Restriction`}
      </div>

      <h2 style={{ margin: '0 0 0.65rem', fontSize: '1.4rem', fontWeight: 800, color: '#0f172a' }}>
        {isPendingPayment
          ? 'Plan Will Be Activated Soon'
          : isExpired
          ? 'Renew or Upgrade Your Plan'
          : isSuspended
          ? 'Subscription Access Paused'
          : `${decision.featureLabel} Requires ${decision.recommendedPlan} Plan`}
      </h2>

      <p style={{ margin: '0 0 1.35rem', fontSize: '0.94rem', lineHeight: 1.6, color: '#475569' }}>
        {decision.message}
      </p>

      {subscription && (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(3, 1fr)',
            gap: '0.75rem',
            padding: '0.9rem 1rem',
            borderRadius: '12px',
            background: '#f8fafc',
            border: '1px solid #e2e8f0',
            marginBottom: '1.5rem',
            textAlign: 'left',
          }}
        >
          <div>
            <div style={{ fontSize: '0.7rem', fontWeight: 600, color: '#64748b', textTransform: 'uppercase' }}>
              Current Plan
            </div>
            <div style={{ fontSize: '0.9rem', fontWeight: 700, color: '#0f172a', marginTop: '2px' }}>
              {subscription.planName}
            </div>
          </div>
          <div>
            <div style={{ fontSize: '0.7rem', fontWeight: 600, color: '#64748b', textTransform: 'uppercase' }}>
              Status
            </div>
            <div
              style={{
                fontSize: '0.9rem',
                fontWeight: 700,
                marginTop: '2px',
                textTransform: 'capitalize',
                color: subscription.isActive ? '#059669' : isPendingPayment ? '#d97706' : '#dc2626',
              }}
            >
              {isPendingPayment ? 'Pending Activation' : subscription.effectiveStatus}
            </div>
          </div>
          <div>
            <div style={{ fontSize: '0.7rem', fontWeight: 600, color: '#64748b', textTransform: 'uppercase' }}>
              {isPendingPayment ? 'Activation Window' : 'Expiry Date'}
            </div>
            <div style={{ fontSize: '0.9rem', fontWeight: 700, color: '#0f172a', marginTop: '2px' }}>
              {isPendingPayment
                ? 'Few hours to 1 day'
                : new Date(subscription.expiryDate).toLocaleDateString('en-IN', {
                    day: '2-digit',
                    month: 'short',
                    year: 'numeric',
                  })}
            </div>
          </div>
        </div>
      )}

      <div style={{ display: 'flex', justifyContent: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
        {isSuperAdmin ? (
          <button
            type="button"
            className="btn btn-primary"
            onClick={onOpenSubscriptionPage}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              padding: '0.68rem 1.35rem',
              fontWeight: 700,
            }}
          >
            <span>
              {isPendingPayment
                ? 'View Plan & Subscription Status'
                : isExpired
                ? 'Renew or Upgrade Plan'
                : isSuspended
                ? 'Renew / Reactivate Subscription'
                : 'Upgrade Plan & Manage Subscriptions'}
            </span>
            <ArrowUpRight size={16} />
          </button>
        ) : (
          <div
            style={{
              padding: '0.65rem 1rem',
              borderRadius: '10px',
              background: '#fffbeb',
              border: '1px solid #fde68a',
              color: '#92400e',
              fontSize: '0.84rem',
              fontWeight: 600,
            }}
          >
            Contact your Business Super Admin to renew or upgrade this business subscription.
          </div>
        )}
        {onGoHome && (
          <button
            type="button"
            className="btn btn-secondary"
            onClick={onGoHome}
            style={{ padding: '0.68rem 1.2rem' }}
          >
            Back to Available Screen
          </button>
        )}
      </div>
    </div>
  );
};
