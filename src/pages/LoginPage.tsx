import React, { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { CheckCircle2, Eye, EyeOff, ShieldCheck } from 'lucide-react';
import {
  AuthFieldError,
  AuthFormError,
  authFieldErrorId,
  authInputErrorClass,
  getFieldA11yProps,
} from '../components/auth/AuthFormError';
import { GoogleIcon } from '../components/auth/GoogleIcon';
import { Button, Card, Input } from '../components/ui';
import { useAuth, type AppUser } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import {
  normalizeAuthError,
  validateLoginFields,
  type AuthFieldErrors,
} from '../lib/auth-errors';

export function getPostAuthRoute(user: AppUser, redirectParam?: string | null) {
  if (redirectParam && redirectParam.startsWith('/')) {
    return redirectParam;
  }
  if (!user.onboardingCompleted && user.role !== 'ADMIN') {
    return '/onboarding';
  }
  if (user.role === 'ADMIN') return '/admin';
  if (user.role === 'DRIVER') return '/dashboard/driver';
  if (user.role === 'VEHICLE_OWNER') return '/dashboard/owner';
  return '/dashboard';
}

export function LoginPage() {
  const {
    user,
    sessionExpired,
    clearSessionExpired,
    loginWithGoogle,
    loginWithPassword,
  } = useAuth();
  const { showToast } = useToast();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const redirectParam = searchParams.get('redirect');
  const resetSuccess = searchParams.get('reset') === 'success';
  const deactivatedNotice = searchParams.get('deactivated') === '1';
  const sessionExpiredParam = searchParams.get('session') === 'expired';
  const authErrorParam = searchParams.get('authError');

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<AuthFieldErrors>({});
  const [formError, setFormError] = useState<string | null>(
    sessionExpired || sessionExpiredParam
      ? 'Your session has expired. Please sign in again.'
      : authErrorParam
        ? 'Google Sign-In could not be completed. Please try again or use your email and password.'
        : null
  );
  const [success, setSuccess] = useState<string | null>(
    resetSuccess
      ? 'Your password has been updated. Sign in with your new credentials.'
      : deactivatedNotice
        ? 'Your account has been deactivated.'
        : null
  );
  const [submitting, setSubmitting] = useState(false);
  const [googleSubmitting, setGoogleSubmitting] = useState(false);

  const isBusy = submitting || googleSubmitting;

  useEffect(() => {
    if (user) {
      navigate(getPostAuthRoute(user, redirectParam), { replace: true });
    }
  }, [user, navigate, redirectParam]);

  useEffect(() => {
    if (sessionExpired || sessionExpiredParam) {
      setFormError('Your session has expired. Please sign in again.');
    }
  }, [sessionExpired, sessionExpiredParam]);

  function clearFieldError(field: string) {
    setFieldErrors((prev) => {
      if (!prev[field]) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
    if (formError) setFormError(null);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (isBusy) return;

    setFormError(null);
    setSuccess(null);
    clearSessionExpired();

    const trimmedEmail = email.trim();
    const validationErrors = validateLoginFields({
      email: trimmedEmail,
      password,
    });
    if (Object.keys(validationErrors).length > 0) {
      setFieldErrors(validationErrors);
      return;
    }

    setFieldErrors({});
    setSubmitting(true);
    try {
      const signedUser = await loginWithPassword(trimmedEmail, password);
      navigate(getPostAuthRoute(signedUser, redirectParam), {
        replace: true,
      });
    } catch (err: unknown) {
      const normalized = normalizeAuthError(err, 'Unable to sign in.');
      setFieldErrors(normalized.fieldErrors);
      const hasFieldOnlyErrors =
        Object.keys(normalized.fieldErrors).length > 0 &&
        normalized.code === 'VALIDATION_ERROR';
      if (!hasFieldOnlyErrors) {
        setFormError(normalized.message);
      }
      if (normalized.isNetworkError) {
        showToast({
          id: 'network-error',
          variant: 'error',
          title: 'Connection error',
          message: normalized.message,
        });
      }
    } finally {
      setSubmitting(false);
    }
  }

  async function handleGoogle() {
    if (isBusy) return;

    setFormError(null);
    setFieldErrors({});
    setSuccess(null);
    clearSessionExpired();
    setGoogleSubmitting(true);
    try {
      await loginWithGoogle(
        undefined,
        redirectParam && redirectParam.startsWith('/') ? redirectParam : undefined
      );
    } catch (err: unknown) {
      const normalized = normalizeAuthError(err, 'Google Sign-In failed.');
      setFormError(normalized.message);
      if (normalized.isNetworkError) {
        showToast({
          id: 'network-error',
          variant: 'error',
          title: 'Connection error',
          message: normalized.message,
        });
      }
      setGoogleSubmitting(false);
    }
  }

  return (
    <div className="mx-auto max-w-5xl px-4 py-12 sm:px-6 lg:py-16">
      <div className="grid grid-cols-1 items-stretch gap-8 lg:grid-cols-12">
        <div className="hidden flex-col justify-between rounded-xl border border-[var(--pd-border)] bg-[var(--pd-surface-muted)] p-8 lg:col-span-5 lg:flex">
          <div>
            <p className="text-xs font-semibold text-[var(--pd-primary)]">
              ProDrivers Mobility Account
            </p>
            <h2 className="mt-2 font-display text-2xl font-bold tracking-tight text-[var(--pd-ink)] text-balance">
              Manage trips, verified drivers, and rental fleets in one place.
            </h2>
            <p className="mt-3 text-sm leading-relaxed text-[var(--pd-ink-muted)]">
              Your single ProDrivers account routes directly to your customer bookings, driver dispatch workspace, or vehicle fleet portal.
            </p>
          </div>

          <div className="space-y-4 border-t border-[var(--pd-border)] pt-6 text-xs text-[var(--pd-ink-muted)]">
            <div className="flex items-start gap-2.5">
              <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-[var(--pd-primary)]" />
              <span>
                Verified Paystack receipts and transparent Naira pricing breakdown on every reservation.
              </span>
            </div>
            <div className="flex items-start gap-2.5">
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[var(--pd-primary)]" />
              <span>
                Real-time driver and vehicle owner confirmations across Lagos and intercity routes.
              </span>
            </div>
          </div>
        </div>

        <Card className="p-6 sm:p-8 lg:col-span-7">
          <h1 className="font-display text-2xl font-bold text-[var(--pd-ink)]">
            Sign in to ProDrivers
          </h1>
          <p className="mt-1.5 text-sm text-[var(--pd-ink-muted)]">
            Access your customer bookings, driver dispatch, or fleet portal.
          </p>

          {success ? (
            <AuthFormError variant="success" message={success} className="mt-4" />
          ) : null}

          <div className="mt-6">
            <Button
              type="button"
              variant="outline"
              className="w-full"
              disabled={isBusy}
              onClick={handleGoogle}
            >
              <GoogleIcon />
              <span>
                {googleSubmitting
                  ? 'Connecting to Google...'
                  : 'Continue with Google'}
              </span>
            </Button>
          </div>

          <div className="my-6 flex items-center gap-3">
            <div className="h-px flex-1 bg-[var(--pd-border)]" />
            <span className="text-xs text-[var(--pd-ink-subtle)]">
              or with email
            </span>
            <div className="h-px flex-1 bg-[var(--pd-border)]" />
          </div>

          <form onSubmit={handleSubmit} className="space-y-4" noValidate>
            <div>
              <label
                htmlFor="login-email"
                className="mb-1.5 block text-xs font-medium text-[var(--pd-ink-muted)]"
              >
                Email Address
              </label>
              <Input
                id="login-email"
                type="email"
                autoComplete="email"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  clearFieldError('email');
                }}
                placeholder="name@company.ng"
                className={authInputErrorClass(Boolean(fieldErrors.email))}
                {...getFieldA11yProps('login-email', fieldErrors.email)}
                required
              />
              <AuthFieldError
                id={authFieldErrorId('login-email')}
                message={fieldErrors.email}
              />
            </div>

            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <label
                  htmlFor="login-password"
                  className="text-xs font-medium text-[var(--pd-ink-muted)]"
                >
                  Password
                </label>
                <Link
                  to="/reset-password"
                  className="text-xs font-semibold text-[var(--pd-primary)] hover:underline"
                >
                  Forgot password?
                </Link>
              </div>
              <div className="relative">
                <Input
                  id="login-password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    clearFieldError('password');
                  }}
                  placeholder="Enter your password"
                  className={`pr-11 ${authInputErrorClass(Boolean(fieldErrors.password))}`}
                  {...getFieldA11yProps('login-password', fieldErrors.password)}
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
                id={authFieldErrorId('login-password')}
                message={fieldErrors.password}
              />
            </div>

            <AuthFormError message={formError} />

            <Button
              type="submit"
              variant="primary"
              className="w-full"
              disabled={isBusy}
            >
              {submitting ? 'Signing in...' : 'Sign In'}
            </Button>
          </form>

          <p className="mt-6 text-center text-xs text-[var(--pd-ink-muted)]">
            New to ProDrivers?{' '}
            <Link
              to="/register"
              className="font-semibold text-[var(--pd-primary)] hover:underline"
            >
              Create an account
            </Link>
          </p>
        </Card>
      </div>
    </div>
  );
}
