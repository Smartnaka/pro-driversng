import React, { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Check, Eye, EyeOff } from 'lucide-react';
import {
  AuthFieldError,
  AuthFormError,
  authFieldErrorId,
  authInputErrorClass,
  getFieldA11yProps,
} from '../components/auth/AuthFormError';
import { Button, Card, Input } from '../components/ui';
import { useToast } from '../context/ToastContext';
import { authClient } from '../lib/auth-client';
import {
  AUTH_ERROR_CODES,
  checkPasswordRules,
  normalizeAuthError,
  validateResetConfirmFields,
  validateResetRequestFields,
  type AuthFieldErrors,
} from '../lib/auth-errors';

export function ResetPasswordPage() {
  const { showToast } = useToast();
  const [searchParams] = useSearchParams();
  const queryToken = searchParams.get('token')?.trim() || '';
  const queryError = searchParams.get('error')?.trim() || '';

  const [step, setStep] = useState<'REQUEST' | 'CONFIRM' | 'DONE'>(
    queryToken ? 'CONFIRM' : 'REQUEST'
  );
  const [email, setEmail] = useState('');
  const [token, setToken] = useState(queryToken);
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<AuthFieldErrors>({});
  const [formError, setFormError] = useState<string | null>(
    queryError
      ? 'This password reset link is invalid or has expired. Request a new reset link below.'
      : null
  );
  const [errorCode, setErrorCode] = useState<string | null>(
    queryError ? AUTH_ERROR_CODES.INVALID_RESET_TOKEN : null
  );
  const [loading, setLoading] = useState(false);

  const pwRules = checkPasswordRules(newPassword);

  useEffect(() => {
    if (queryToken) {
      setToken(queryToken);
      setStep('CONFIRM');
    }
  }, [queryToken]);

  function clearFieldError(field: string) {
    setFieldErrors((prev) => {
      if (!prev[field]) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
    if (formError) {
      setFormError(null);
      setErrorCode(null);
    }
  }

  async function handleRequest(e: React.FormEvent) {
    e.preventDefault();
    if (loading) return;

    setFormError(null);
    setErrorCode(null);
    setMessage(null);

    const validationErrors = validateResetRequestFields({ email });
    if (Object.keys(validationErrors).length > 0) {
      setFieldErrors(validationErrors);
      return;
    }

    setFieldErrors({});
    setLoading(true);
    try {
      const { error } = await authClient.requestPasswordReset({
        email: email.trim(),
        redirectTo: `${window.location.origin}/reset-password`,
      });
      if (error) {
        throw error;
      }
      setMessage(
        'If an account exists for that email address, password reset instructions have been sent.'
      );
      setStep('CONFIRM');
    } catch (err: unknown) {
      const normalized = normalizeAuthError(
        err,
        'Unable to send reset instructions.'
      );
      setFieldErrors(normalized.fieldErrors);
      setErrorCode(normalized.code);
      setFormError(normalized.message);
      if (normalized.isNetworkError) {
        showToast({
          id: 'network-error',
          variant: 'error',
          title: 'Connection error',
          message: normalized.message,
        });
      }
    } finally {
      setLoading(false);
    }
  }

  async function handleConfirm(e: React.FormEvent) {
    e.preventDefault();
    if (loading) return;

    setFormError(null);
    setErrorCode(null);

    const validationErrors = validateResetConfirmFields({
      token,
      newPassword,
      confirmPassword,
    });
    if (Object.keys(validationErrors).length > 0) {
      setFieldErrors(validationErrors);
      setFormError('Check the highlighted fields and try again.');
      return;
    }

    setFieldErrors({});
    setLoading(true);
    try {
      const { error } = await authClient.resetPassword({
        newPassword,
        token: token.trim(),
      });
      if (error) {
        throw error;
      }
      setMessage(
        'Your password has been updated and active sessions were refreshed. You can sign in now.'
      );
      setStep('DONE');
    } catch (err: unknown) {
      const normalized = normalizeAuthError(
        err,
        'Unable to update your password.'
      );
      setFieldErrors(normalized.fieldErrors);
      setErrorCode(normalized.code);
      setFormError(normalized.message);
      if (normalized.isNetworkError) {
        showToast({
          id: 'network-error',
          variant: 'error',
          title: 'Connection error',
          message: normalized.message,
        });
      }
    } finally {
      setLoading(false);
    }
  }

  function handleRequestNewCode() {
    setFormError(null);
    setErrorCode(null);
    setFieldErrors({});
    setMessage(null);
    setToken('');
    setStep('REQUEST');
  }

  return (
    <div className="mx-auto max-w-md px-4 py-14 sm:px-6">
      <Card className="p-6 sm:p-8">
        <h1 className="font-display text-2xl font-bold text-[var(--pd-ink)]">
          Reset Password
        </h1>
        <p className="mt-1.5 text-sm text-[var(--pd-ink-muted)]">
          Verify your email to set a new ProDrivers password.
        </p>

        {message ? (
          <AuthFormError
            variant={step === 'DONE' ? 'success' : 'info'}
            message={message}
            className="mt-4"
          />
        ) : null}

        {step === 'REQUEST' ? (
          <form onSubmit={handleRequest} className="mt-5 space-y-4" noValidate>
            <div>
              <label
                htmlFor="reset-email"
                className="mb-1.5 block text-xs font-medium text-[var(--pd-ink-muted)]"
              >
                Account Email Address
              </label>
              <Input
                id="reset-email"
                type="email"
                autoComplete="email"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  clearFieldError('email');
                }}
                placeholder="name@company.ng"
                className={authInputErrorClass(Boolean(fieldErrors.email))}
                {...getFieldA11yProps('reset-email', fieldErrors.email)}
                required
              />
              <AuthFieldError
                id={authFieldErrorId('reset-email')}
                message={fieldErrors.email}
              />
            </div>

            <AuthFormError message={formError} />

            <Button type="submit" className="w-full" disabled={loading}>
              {loading ? 'Sending Instructions...' : 'Send Reset Link'}
            </Button>
          </form>
        ) : step === 'CONFIRM' ? (
          <form onSubmit={handleConfirm} className="mt-5 space-y-4" noValidate>
            <div className="flex items-center justify-between gap-2 rounded-lg border border-[var(--pd-border)] bg-[var(--pd-surface-muted)] px-3 py-2 text-xs text-[var(--pd-ink-muted)]">
              <span className="truncate">
                {email.trim() || 'Password reset verification'}
              </span>
              <button
                type="button"
                onClick={handleRequestNewCode}
                className="shrink-0 font-semibold text-[var(--pd-primary)] hover:underline cursor-pointer"
              >
                Request New Link
              </button>
            </div>

            <div>
              <label
                htmlFor="reset-token"
                className="mb-1.5 block text-xs font-medium text-[var(--pd-ink-muted)]"
              >
                Reset Token
              </label>
              <Input
                id="reset-token"
                autoComplete="one-time-code"
                value={token}
                onChange={(e) => {
                  setToken(e.target.value);
                  clearFieldError('token');
                }}
                placeholder="Paste the reset token from your email"
                className={authInputErrorClass(Boolean(fieldErrors.token))}
                {...getFieldA11yProps('reset-token', fieldErrors.token)}
                required
              />
              <AuthFieldError
                id={authFieldErrorId('reset-token')}
                message={fieldErrors.token}
              />
            </div>

            <div>
              <label
                htmlFor="reset-new-password"
                className="mb-1.5 block text-xs font-medium text-[var(--pd-ink-muted)]"
              >
                New Password
              </label>
              <div className="relative">
                <Input
                  id="reset-new-password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="new-password"
                  minLength={8}
                  value={newPassword}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setNewPassword(nextVal);
                    clearFieldError('newPassword');
                    if (
                      fieldErrors.confirmPassword &&
                      nextVal === confirmPassword
                    ) {
                      clearFieldError('confirmPassword');
                    }
                  }}
                  placeholder="Create a new password"
                  className={`pr-11 ${authInputErrorClass(Boolean(fieldErrors.newPassword))}`}
                  {...getFieldA11yProps(
                    'reset-new-password',
                    fieldErrors.newPassword
                  )}
                  required
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((prev) => !prev)}
                  className="absolute inset-y-0 right-0 flex w-11 items-center justify-center text-[var(--pd-ink-subtle)] hover:text-[var(--pd-ink)] cursor-pointer"
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                >
                  {showPassword ? (
                    <EyeOff className="h-4 w-4" />
                  ) : (
                    <Eye className="h-4 w-4" />
                  )}
                </button>
              </div>
              <AuthFieldError
                id={authFieldErrorId('reset-new-password')}
                message={fieldErrors.newPassword}
              />

              <div className="mt-2 grid grid-cols-1 gap-1 text-xs sm:grid-cols-3">
                {[
                  { ok: pwRules.hasMinLength, label: '8+ chars' },
                  { ok: pwRules.hasLetter, label: 'Letter' },
                  { ok: pwRules.hasNumber, label: 'Number' },
                ].map((req) => (
                  <div
                    key={req.label}
                    className={`flex items-center gap-1 ${
                      req.ok
                        ? 'font-medium text-[var(--pd-primary)]'
                        : 'text-[var(--pd-ink-subtle)]'
                    }`}
                  >
                    <Check
                      className={`h-3.5 w-3.5 shrink-0 ${
                        req.ok ? 'opacity-100' : 'opacity-35'
                      }`}
                    />
                    <span>{req.label}</span>
                  </div>
                ))}
              </div>
            </div>

            <div>
              <label
                htmlFor="reset-confirm-password"
                className="mb-1.5 block text-xs font-medium text-[var(--pd-ink-muted)]"
              >
                Confirm New Password
              </label>
              <div className="relative">
                <Input
                  id="reset-confirm-password"
                  type={showConfirmPassword ? 'text' : 'password'}
                  autoComplete="new-password"
                  minLength={8}
                  value={confirmPassword}
                  onChange={(e) => {
                    setConfirmPassword(e.target.value);
                    clearFieldError('confirmPassword');
                  }}
                  placeholder="Re-enter your new password"
                  className={`pr-11 ${authInputErrorClass(Boolean(fieldErrors.confirmPassword))}`}
                  {...getFieldA11yProps(
                    'reset-confirm-password',
                    fieldErrors.confirmPassword
                  )}
                  required
                />
                <button
                  type="button"
                  onClick={() => setShowConfirmPassword((prev) => !prev)}
                  className="absolute inset-y-0 right-0 flex w-11 items-center justify-center text-[var(--pd-ink-subtle)] hover:text-[var(--pd-ink)] cursor-pointer"
                  aria-label={
                    showConfirmPassword
                      ? 'Hide confirm password'
                      : 'Show confirm password'
                  }
                >
                  {showConfirmPassword ? (
                    <EyeOff className="h-4 w-4" />
                  ) : (
                    <Eye className="h-4 w-4" />
                  )}
                </button>
              </div>
              <AuthFieldError
                id={authFieldErrorId('reset-confirm-password')}
                message={fieldErrors.confirmPassword}
              />
            </div>

            <AuthFormError
              message={formError}
              action={
                errorCode === AUTH_ERROR_CODES.RESET_TOKEN_EXPIRED ||
                errorCode === AUTH_ERROR_CODES.INVALID_RESET_TOKEN ? (
                  <button
                    type="button"
                    onClick={handleRequestNewCode}
                    className="text-xs font-semibold text-[var(--pd-primary)] underline cursor-pointer"
                  >
                    Request a new reset link
                  </button>
                ) : undefined
              }
            />

            <Button type="submit" className="w-full" disabled={loading}>
              {loading ? 'Updating Password...' : 'Update Password'}
            </Button>
          </form>
        ) : (
          <div className="mt-6">
            <Link to="/login?reset=success">
              <Button variant="primary" className="w-full">
                Return to Sign In
              </Button>
            </Link>
          </div>
        )}

        <p className="mt-6 text-center text-xs text-[var(--pd-ink-muted)]">
          Remembered your password?{' '}
          <Link
            to="/login"
            className="font-semibold text-[var(--pd-primary)] hover:underline"
          >
            Sign in
          </Link>
        </p>
      </Card>
    </div>
  );
}
