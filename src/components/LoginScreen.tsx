import React, { useEffect, useState } from 'react';
import { isSupabaseConfigured } from '../config/supabaseClient';
import {
  type UserProfile,
  extractIndian10Digits,
  formatIndianPhoneDisplay,
  requestPhoneOtp,
  verifyPhoneOtp,
} from '../services/authService';

interface LoginScreenProps {
  initialError?: string | null;
  onLoginSuccess: (user: UserProfile) => void;
}

const RESEND_COOLDOWN_SECONDS = 30;

export const LoginScreen: React.FC<LoginScreenProps> = ({
  initialError,
  onLoginSuccess,
}) => {
  const [step, setStep] = useState<'phone' | 'otp'>('phone');
  const [phoneDigits, setPhoneDigits] = useState('');
  const [normalizedPhone, setNormalizedPhone] = useState('');
  const [otpCode, setOtpCode] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [resendCooldown, setResendCooldown] = useState(0);
  const [errorMessage, setErrorMessage] = useState<string | null>(
    initialError ?? null
  );
  const [infoMessage, setInfoMessage] = useState<string | null>(null);

  useEffect(() => {
    if (resendCooldown <= 0) return;
    const timer = window.setInterval(() => {
      setResendCooldown((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [resendCooldown]);

  const handlePhoneInputChange = (rawValue: string) => {
    setErrorMessage(null);
    setPhoneDigits(extractIndian10Digits(rawValue));
  };

  const handleOtpInputChange = (rawValue: string) => {
    setErrorMessage(null);
    const clean = rawValue.replace(/\D/g, '').slice(0, 6);
    setOtpCode(clean);
  };

  const handleSendOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (phoneDigits.length !== 10) {
      setErrorMessage('Please enter a valid 10-digit Indian mobile number.');
      return;
    }

    setErrorMessage(null);
    setInfoMessage(null);
    setSubmitting(true);

    try {
      const res = await requestPhoneOtp(phoneDigits);
      if (!res.ok || !res.normalizedPhone) {
        setErrorMessage(res.error ?? 'Unable to send OTP.');
      } else {
        setNormalizedPhone(res.normalizedPhone);
        setOtpCode('');
        setStep('otp');
        setResendCooldown(RESEND_COOLDOWN_SECONDS);
        setInfoMessage(
          `6-digit OTP sent via SMS to ${formatIndianPhoneDisplay(res.normalizedPhone)}.`
        );
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleVerifyOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (otpCode.length !== 6) {
      setErrorMessage('Please enter the 6-digit OTP received via SMS.');
      return;
    }

    setErrorMessage(null);
    setSubmitting(true);

    try {
      const result = await verifyPhoneOtp(normalizedPhone || phoneDigits, otpCode);
      if (result.error || !result.user) {
        setErrorMessage(result.error ?? 'OTP verification failed.');
      } else {
        onLoginSuccess(result.user);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleResendOtp = async () => {
    if (resendCooldown > 0 || submitting) return;
    setErrorMessage(null);
    setInfoMessage(null);
    setSubmitting(true);

    try {
      const res = await requestPhoneOtp(normalizedPhone || phoneDigits);
      if (!res.ok) {
        setErrorMessage(res.error ?? 'Failed to resend OTP.');
      } else {
        setOtpCode('');
        setResendCooldown(RESEND_COOLDOWN_SECONDS);
        setInfoMessage(
          `A new 6-digit OTP was sent to ${formatIndianPhoneDisplay(
            res.normalizedPhone || normalizedPhone
          )}.`
        );
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleChangeNumber = () => {
    setStep('phone');
    setOtpCode('');
    setErrorMessage(null);
    setInfoMessage(null);
    setResendCooldown(0);
  };

  return (
    <div className="login-layout">
      <div className="login-card">
        <div className="login-header">
          <span className="badge badge-primary basedash-brand-pill" title="Urban Connect">
            <span className="uc-logo-crest" aria-hidden="true">U</span>
            <span className="uc-logo-text">UC</span>
            <span className="basedash-live-dot" aria-hidden="true" />
          </span>
          <h1 className="editorial-serif-heading">Amazon Now - Ops,Planning &amp; Analysis</h1>
          <p className="subtitle">
            Sign in with your registered mobile number using SMS OTP to access
            store analytics, planning, and operations.
          </p>
        </div>

        {!isSupabaseConfigured && (
          <div className="alert alert-warning" role="alert">
            <strong>Environment Configuration Required:</strong>{' '}
            <code>VITE_SUPABASE_URL</code> and <code>VITE_SUPABASE_ANON_KEY</code>{' '}
            are not set yet. Copy <code>.env.example</code> to{' '}
            <code>.env.local</code> and add your Supabase project URL and anon key.
          </div>
        )}

        {errorMessage && (
          <div className="alert alert-error" role="alert">
            <strong>Sign-In Error:</strong> {errorMessage}
          </div>
        )}

        {infoMessage && !errorMessage && (
          <div className="alert alert-success" role="status">
            {infoMessage}
          </div>
        )}

        {step === 'phone' ? (
          <form onSubmit={handleSendOtp} className="login-form">
            <div className="form-group">
              <label htmlFor="user-mobile">Mobile Number</label>
              <div className="phone-input-group">
                <span className="phone-prefix-pill" aria-hidden="true">
                  🇮🇳 +91
                </span>
                <input
                  id="user-mobile"
                  type="tel"
                  inputMode="numeric"
                  required
                  autoComplete="tel-national"
                  placeholder="Enter 10-digit mobile number"
                  maxLength={14}
                  value={phoneDigits}
                  onChange={(e) => handlePhoneInputChange(e.target.value)}
                  disabled={submitting}
                  autoFocus
                />
              </div>
              <p className="login-helper-text">
                Access is restricted to mobile numbers provisioned by your Admin.
              </p>
            </div>

            <button
              type="submit"
              className="btn btn-primary btn-block"
              disabled={submitting || phoneDigits.length !== 10}
            >
              {submitting ? 'Sending OTP...' : 'Send OTP'}
            </button>
          </form>
        ) : (
          <form onSubmit={handleVerifyOtp} className="login-form">
            <div className="otp-phone-summary">
              <div>
                <span className="text-xs text-muted">Verifying mobile number</span>
                <div className="font-semibold font-mono">
                  {formatIndianPhoneDisplay(normalizedPhone || phoneDigits)}
                </div>
              </div>
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                onClick={handleChangeNumber}
                disabled={submitting}
              >
                Change
              </button>
            </div>

            <div className="form-group">
              <label htmlFor="user-otp">6-Digit OTP</label>
              <input
                id="user-otp"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                required
                placeholder="• • • • • •"
                maxLength={6}
                className="otp-code-input"
                value={otpCode}
                onChange={(e) => handleOtpInputChange(e.target.value)}
                disabled={submitting}
                autoFocus
              />
            </div>

            <button
              type="submit"
              className="btn btn-primary btn-block"
              disabled={submitting || otpCode.length !== 6}
            >
              {submitting ? 'Verifying OTP...' : 'Verify & Sign In'}
            </button>

            <div className="flex-row items-center justify-between mt-sm">
              <span className="text-xs text-muted">Didn&apos;t receive the SMS?</span>
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                onClick={() => void handleResendOtp()}
                disabled={submitting || resendCooldown > 0}
              >
                {resendCooldown > 0 ? `Resend OTP in ${resendCooldown}s` : 'Resend OTP'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
};
