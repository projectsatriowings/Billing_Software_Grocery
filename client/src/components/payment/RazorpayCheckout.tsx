import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  CreditCard,
  Loader2,
  RefreshCw,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { RazorpayCheckoutController } from '../../services/razorpayCheckout.ts';
import type {
  PaymentOutcomeResult,
  PaymentState,
  RazorpayPaymentInput,
  SubscriptionOrderResponse,
} from '../../types/payment.ts';

export interface RazorpayCheckoutProps {
  paymentDetails: RazorpayPaymentInput;
  buttonLabel?: string;
  disabled?: boolean;
  onSuccess?: (result: PaymentOutcomeResult) => void;
  onPending?: (result: PaymentOutcomeResult) => void;
  onFailure?: (result: PaymentOutcomeResult) => void;
  onCancel?: (result: PaymentOutcomeResult) => void;
  onStateChange?: (state: PaymentState, message?: string) => void;
}

const IN_FLIGHT_STATES = new Set<PaymentState>([
  'creating_order',
  'loading_checkout',
  'checkout_open',
  'verifying_payment',
  'checking_status',
]);

export const RazorpayCheckout: React.FC<RazorpayCheckoutProps> = ({
  paymentDetails,
  buttonLabel = 'Pay Online with Razorpay',
  disabled = false,
  onSuccess,
  onPending,
  onFailure,
  onCancel,
  onStateChange,
}) => {
  const controllerRef = useRef<RazorpayCheckoutController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = new RazorpayCheckoutController();
  }

  const [paymentState, setPaymentState] = useState<PaymentState>('idle');
  const [statusMessage, setStatusMessage] = useState<string>('');
  const [lastOrder, setLastOrder] = useState<SubscriptionOrderResponse | null>(null);
  const [lastOutcome, setLastOutcome] = useState<PaymentOutcomeResult | null>(null);
  const [isAutoPolling, setIsAutoPolling] = useState(false);

  const handleStateChange = useCallback(
    (nextState: PaymentState, message?: string) => {
      setPaymentState(nextState);
      if (message !== undefined) setStatusMessage(message);
      onStateChange?.(nextState, message);
    },
    [onStateChange]
  );

  const dispatchOutcome = useCallback(
    (outcome: PaymentOutcomeResult) => {
      setLastOutcome(outcome);
      if (outcome.state === 'payment_success') {
        onSuccess?.(outcome);
      } else if (outcome.state === 'provisioning_pending' || outcome.state === 'provisioning_failed') {
        onPending?.(outcome);
      } else if (outcome.state === 'payment_cancelled') {
        onCancel?.(outcome);
      } else {
        onFailure?.(outcome);
      }
    },
    [onCancel, onFailure, onPending, onSuccess]
  );

  const handleStartPayment = useCallback(async () => {
    if (disabled || IN_FLIGHT_STATES.has(paymentState)) return;
    setLastOutcome(null);
    setStatusMessage('');
    setPaymentState('creating_order');
    const outcome = await controllerRef.current!.startCheckout(paymentDetails, {
      onStateChange: handleStateChange,
      onOrderCreated: (order) => setLastOrder(order),
      onOutcome: dispatchOutcome,
    });
    return outcome;
  }, [disabled, dispatchOutcome, handleStateChange, paymentDetails, paymentState]);

  const handleCheckStatus = useCallback(async () => {
    if (!lastOrder?.orderId || IN_FLIGHT_STATES.has(paymentState)) return;
    await controllerRef.current!.reconcileOrder(lastOrder.orderId, {
      onStateChange: handleStateChange,
      onOutcome: dispatchOutcome,
    });
  }, [dispatchOutcome, handleStateChange, lastOrder?.orderId, paymentState]);

  const handleRetryProvisioning = useCallback(async () => {
    if (IN_FLIGHT_STATES.has(paymentState)) return;
    await controllerRef.current!.retryProvisioning(
      lastOrder?.orderId,
      lastOrder?.gatewayOrderId,
      {
        onStateChange: handleStateChange,
        onOutcome: dispatchOutcome,
      }
    );
  }, [dispatchOutcome, handleStateChange, lastOrder?.gatewayOrderId, lastOrder?.orderId, paymentState]);

  const handleStateChangeRef = useRef(handleStateChange);
  handleStateChangeRef.current = handleStateChange;
  const dispatchOutcomeRef = useRef(dispatchOutcome);
  dispatchOutcomeRef.current = dispatchOutcome;

  // Automatically poll order/provisioning status when payment is verified and workspace setup is still running
  useEffect(() => {
    if (paymentState !== 'provisioning_pending' || !lastOrder?.orderId) {
      setIsAutoPolling(false);
      return;
    }
    let cancelled = false;
    let attempts = 0;
    let consecutiveNetworkErrors = 0;
    const maxAttempts = 90; // up to ~3 minutes at 2s intervals
    setIsAutoPolling(true);

    const pollOnce = async () => {
      if (cancelled) return true;
      attempts += 1;
      const outcome = await controllerRef.current!.reconcileOrder(lastOrder.orderId, {
        onStateChange: (st, msg) => {
          if (cancelled) return;
          // Keep provisioning_pending banner smooth instead of flickering to checking_status or transient fetch errors
          if (st === 'checking_status') return;
          if (st === 'error' && consecutiveNetworkErrors < 5) return;
          handleStateChangeRef.current(st, msg);
        },
        onOutcome: (res) => {
          if (cancelled) return;
          if (res.state === 'error') {
            consecutiveNetworkErrors += 1;
            if (consecutiveNetworkErrors < 5) return;
          } else {
            consecutiveNetworkErrors = 0;
          }
          if (res.state !== 'provisioning_pending') {
            setIsAutoPolling(false);
            dispatchOutcomeRef.current(res);
          }
        },
      });
      if (outcome.state === 'error' && consecutiveNetworkErrors < 5) {
        if (attempts >= maxAttempts) {
          setIsAutoPolling(false);
          return true;
        }
        return false;
      }
      if (outcome.state !== 'provisioning_pending') {
        setIsAutoPolling(false);
        return true;
      }
      if (attempts >= maxAttempts) {
        setIsAutoPolling(false);
        return true;
      }
      return false;
    };

    let timer: ReturnType<typeof setInterval> | null = null;
    const initialKickoff = setTimeout(async () => {
      const done = await pollOnce();
      if (done || cancelled) return;
      timer = setInterval(async () => {
        const finished = await pollOnce();
        if (finished && timer) {
          clearInterval(timer);
          timer = null;
        }
      }, 2000);
    }, 1000);

    return () => {
      cancelled = true;
      clearTimeout(initialKickoff);
      if (timer) clearInterval(timer);
    };
  }, [lastOrder?.orderId, paymentState]);

  const isBusy = IN_FLIGHT_STATES.has(paymentState);
  const isSuccess = paymentState === 'payment_success';
  const isPending = paymentState === 'provisioning_pending' || paymentState === 'provisioning_failed';
  const isErrorOrFailed = paymentState === 'payment_failed' || paymentState === 'error';
  const isCancelled = paymentState === 'payment_cancelled';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
      {!isSuccess && !isPending && (
        <button
          type="button"
          onClick={handleStartPayment}
          disabled={disabled || isBusy}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: '0.5rem',
            width: '100%',
            padding: '0.85rem 1.25rem',
            borderRadius: '10px',
            border: 'none',
            background: disabled || isBusy ? '#94a3b8' : '#4f46e5',
            color: '#ffffff',
            fontWeight: 600,
            fontSize: '0.95rem',
            cursor: disabled || isBusy ? 'not-allowed' : 'pointer',
          }}
        >
          {isBusy ? <Loader2 size={18} className="animate-spin" /> : <CreditCard size={18} />}
          <span>
            {paymentState === 'creating_order'
              ? 'Creating Payment Order...'
              : paymentState === 'loading_checkout'
              ? 'Loading Razorpay...'
              : paymentState === 'checkout_open'
              ? 'Waiting for Payment...'
              : paymentState === 'verifying_payment'
              ? 'Verifying Payment...'
              : paymentState === 'checking_status'
              ? 'Checking Payment Status...'
              : isErrorOrFailed || isCancelled
              ? 'Try Payment Again'
              : buttonLabel}
          </span>
        </button>
      )}

      {statusMessage && (
        <div
          role="status"
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            gap: '0.6rem',
            padding: '0.85rem 1rem',
            borderRadius: '10px',
            fontSize: '0.875rem',
            lineHeight: 1.45,
            background: isSuccess
              ? '#ecfdf5'
              : isAutoPolling
              ? '#eef2ff'
              : isPending || isCancelled
              ? '#fffbeb'
              : isErrorOrFailed
              ? '#fef2f2'
              : '#eef2ff',
            border: `1px solid ${
              isSuccess
                ? '#a7f3d0'
                : isAutoPolling
                ? '#c7d2fe'
                : isPending || isCancelled
                ? '#fde68a'
                : isErrorOrFailed
                ? '#fecaca'
                : '#c7d2fe'
            }`,
            color: isSuccess
              ? '#065f46'
              : isAutoPolling
              ? '#3730a3'
              : isPending || isCancelled
              ? '#92400e'
              : isErrorOrFailed
              ? '#991b1b'
              : '#3730a3',
          }}
        >
          <span style={{ flexShrink: 0, marginTop: '2px' }}>
            {isSuccess ? (
              <CheckCircle2 size={18} />
            ) : isAutoPolling ? (
              <Loader2 size={18} className="animate-spin" />
            ) : isPending || isCancelled ? (
              <AlertTriangle size={18} />
            ) : isErrorOrFailed ? (
              <XCircle size={18} />
            ) : (
              <ShieldCheck size={18} />
            )}
          </span>
          <div style={{ flex: 1 }}>
            <div>
              {isAutoPolling
                ? 'Payment confirmed! Activating your subscription and setting up your workspace...'
                : statusMessage}
            </div>
            {(lastOutcome?.canCheckStatus || (isErrorOrFailed && lastOrder?.orderId)) && !isBusy && !isAutoPolling && (
              <button
                type="button"
                onClick={handleCheckStatus}
                style={{
                  marginTop: '0.5rem',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '0.35rem',
                  padding: '0.4rem 0.75rem',
                  borderRadius: '8px',
                  border: '1px solid currentColor',
                  background: '#ffffff',
                  color: 'inherit',
                  fontSize: '0.8rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                <RefreshCw size={14} />
                Check Payment Status
              </button>
            )}
            {lastOutcome?.canRetryProvisioning && !isBusy && (
              <button
                type="button"
                onClick={handleRetryProvisioning}
                style={{
                  marginTop: '0.5rem',
                  marginLeft: lastOutcome?.canCheckStatus ? '0.5rem' : 0,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '0.35rem',
                  padding: '0.4rem 0.75rem',
                  borderRadius: '8px',
                  border: 'none',
                  background: '#d97706',
                  color: '#ffffff',
                  fontSize: '0.8rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                <RefreshCw size={14} />
                Retry Workspace Setup
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
