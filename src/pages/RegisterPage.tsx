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
import { GoogleIcon } from '../components/auth/GoogleIcon';
import { Button, Card, Input, Select } from '../components/ui';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import {
  AUTH_ERROR_CODES,
  checkPasswordRules,
  normalizeAuthError,
  validateRegisterFields,
  type AuthFieldErrors,
} from '../lib/auth-errors';
import { LAGOS_LOCATIONS } from '../lib/format';
import { buildLoginUrl, getSafeRedirect } from '../lib/routes';

const ROLE_OPTIONS: {
  id: 'CUSTOMER' | 'DRIVER' | 'VEHICLE_OWNER';
  label: string;
  summary: string;
}[] = [
  {
    id: 'CUSTOMER',
    label: 'Customer',
    summary:
      'Hire vetted Lagos drivers, rent vehicles, and manage your trip payments.',
  },
  {
    id: 'DRIVER',
    label: 'Professional Driver',
    summary:
      'List your driving profile, upload licence & LASDRI credentials, and accept trips.',
  },
  {
    id: 'VEHICLE_OWNER',
    label: 'Vehicle Owner',
    summary:
      'Register vehicles for self-drive or chauffeur rentals and track fleet payouts.',
  },
];

function parseRequestedRole(
  rawRole: string | null
): 'CUSTOMER' | 'DRIVER' | 'VEHICLE_OWNER' {
  const normalized = rawRole?.trim().toUpperCase();
  if (normalized === 'DRIVER' || normalized === 'VEHICLE_OWNER') {
    return normalized;
  }
  return 'CUSTOMER';
}

export function RegisterPage() {
  const [searchParams] = useSearchParams();
  const roleParam = searchParams.get('role');
  const safeRedirect = getSafeRedirect(searchParams.get('redirect'), '', {
    allowOnboarding: false,
  });

  const { registerAccount, loginWithGoogle } = useAuth();
  const { showToast } = useToast();

  const [role, setRole] = useState<'CUSTOMER' | 'DRIVER' | 'VEHICLE_OWNER'>(() =>
    parseRequestedRole(roleParam)
  );

  useEffect(() => {
    if (roleParam !== null) {
      setRole(parseRequestedRole(roleParam));
    }
  }, [roleParam]);
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('+234 ');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [location, setLocation] = useState(LAGOS_LOCATIONS[0]);
  const [companyName, setCompanyName] = useState('');
  const [yearsExperience, setYearsExperience] = useState(5);
  const [fieldErrors, setFieldErrors] = useState<AuthFieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [googleSubmitting, setGoogleSubmitting] = useState(false);

  const isBusy = submitting || googleSubmitting;
  const pwRules = checkPasswordRules(password);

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

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (isBusy) return;

    setFormError(null);
    setErrorCode(null);
    setSuccess(null);

    const validationErrors = validateRegisterFields({
      fullName,
      email,
      phone,
      password,
      confirmPassword,
    });
    if (Object.keys(validationErrors).length > 0) {
      setFieldErrors(validationErrors);
      setFormError('Check the highlighted fields and try again.');
      return;
    }

    setFieldErrors({});
    setSubmitting(true);
    try {
      await registerAccount({
        email: email.trim(),
        password,
        confirmPassword,
        fullName: fullName.trim(),
        phone: phone.trim(),
        role,
        location,
        companyName: companyName.trim() || undefined,
        yearsExperience,
      });
      setSuccess('Account created. Taking you to onboarding...');
    } catch (err: unknown) {
      const normalized = normalizeAuthError(
        err,
        'Unable to complete registration.'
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
      setSubmitting(false);
    }
  }

  async function handleGoogleRegister() {
    if (isBusy) return;

    setFormError(null);
    setErrorCode(null);
    setFieldErrors({});
    setSuccess(null);
    setGoogleSubmitting(true);
    try {
      await loginWithGoogle(role, safeRedirect || undefined);
    } catch (err: unknown) {
      const normalized = normalizeAuthError(err, 'Google Sign-Up failed.');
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
      setGoogleSubmitting(false);
    }
  }

  const activeRoleInfo = ROLE_OPTIONS.find((r) => r.id === role)!;

  return (
    <div className="mx-auto max-w-2xl px-4 py-12 sm:px-6 lg:py-14">
      <Card className="p-6 sm:p-8">
        <h1 className="font-display text-2xl font-bold text-[var(--pd-ink)]">
          Create a ProDrivers Account
        </h1>
        <p className="mt-1.5 text-sm text-[var(--pd-ink-muted)]">
          Select your account type to tailor your onboarding and workspace.
        </p>

        <div className="mt-5 grid grid-cols-3 gap-1.5 rounded-xl bg-[var(--pd-surface-muted)] p-1">
          {ROLE_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => setRole(opt.id)}
              className={`rounded-lg px-2 py-2.5 text-xs font-medium transition-colors whitespace-nowrap truncate cursor-pointer ${
                role === opt.id
                  ? 'bg-white text-[var(--pd-ink)] shadow-sm'
                  : 'text-[var(--pd-ink-muted)] hover:text-[var(--pd-ink)]'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
        <p className="mt-2.5 text-xs text-[var(--pd-ink-muted)]">
          {activeRoleInfo.summary}
        </p>

        {success ? (
          <AuthFormError variant="success" message={success} className="mt-4" />
        ) : null}

        <div className="mt-5">
          <Button
            type="button"
            variant="outline"
            className="w-full"
            disabled={isBusy}
            onClick={handleGoogleRegister}
          >
            <GoogleIcon />
            <span>
              {googleSubmitting
                ? 'Connecting to Google...'
                : 'Continue with Google'}
            </span>
          </Button>
        </div>

        <div className="my-5 flex items-center gap-3">
          <div className="h-px flex-1 bg-[var(--pd-border)]" />
          <span className="text-xs text-[var(--pd-ink-subtle)]">
            or register with email
          </span>
          <div className="h-px flex-1 bg-[var(--pd-border)]" />
        </div>

        <form onSubmit={handleSubmit} className="space-y-4" noValidate>
          <div>
            <label
              htmlFor="reg-fullname"
              className="mb-1.5 block text-xs font-medium text-[var(--pd-ink-muted)]"
            >
              Full Name
            </label>
            <Input
              id="reg-fullname"
              autoComplete="name"
              value={fullName}
              onChange={(e) => {
                setFullName(e.target.value);
                clearFieldError('fullName');
              }}
              placeholder="Chinedu Okafor"
              className={authInputErrorClass(Boolean(fieldErrors.fullName))}
              {...getFieldA11yProps('reg-fullname', fieldErrors.fullName)}
              required
            />
            <AuthFieldError
              id={authFieldErrorId('reg-fullname')}
              message={fieldErrors.fullName}
            />
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label
                htmlFor="reg-email"
                className="mb-1.5 block text-xs font-medium text-[var(--pd-ink-muted)]"
              >
                Email Address
              </label>
              <Input
                id="reg-email"
                type="email"
                autoComplete="email"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  clearFieldError('email');
                }}
                placeholder="you@domain.ng"
                className={authInputErrorClass(Boolean(fieldErrors.email))}
                {...getFieldA11yProps('reg-email', fieldErrors.email)}
                required
              />
              <AuthFieldError
                id={authFieldErrorId('reg-email')}
                message={fieldErrors.email}
              />
            </div>
            <div>
              <label
                htmlFor="reg-phone"
                className="mb-1.5 block text-xs font-medium text-[var(--pd-ink-muted)]"
              >
                Phone Number
              </label>
              <Input
                id="reg-phone"
                type="tel"
                autoComplete="tel"
                value={phone}
                onChange={(e) => {
                  setPhone(e.target.value);
                  clearFieldError('phone');
                }}
                placeholder="+234 803 000 0000"
                className={authInputErrorClass(Boolean(fieldErrors.phone))}
                {...getFieldA11yProps('reg-phone', fieldErrors.phone)}
                required
              />
              <AuthFieldError
                id={authFieldErrorId('reg-phone')}
                message={fieldErrors.phone}
              />
            </div>
          </div>

          {role !== 'CUSTOMER' ? (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="reg-location"
                  className="mb-1.5 block text-xs font-medium text-[var(--pd-ink-muted)]"
                >
                  Primary Lagos Base
                </label>
                <Select
                  id="reg-location"
                  value={location}
                  onChange={(e) => setLocation(e.target.value)}
                >
                  {LAGOS_LOCATIONS.map((loc) => (
                    <option key={loc} value={loc}>
                      {loc}
                    </option>
                  ))}
                </Select>
              </div>
              {role === 'DRIVER' ? (
                <div>
                  <label
                    htmlFor="reg-exp"
                    className="mb-1.5 block text-xs font-medium text-[var(--pd-ink-muted)]"
                  >
                    Years of Experience
                  </label>
                  <Input
                    id="reg-exp"
                    type="number"
                    min={1}
                    max={45}
                    value={yearsExperience}
                    onChange={(e) =>
                      setYearsExperience(Math.max(1, Number(e.target.value) || 1))
                    }
                  />
                </div>
              ) : (
                <div>
                  <label
                    htmlFor="reg-company"
                    className="mb-1.5 block text-xs font-medium text-[var(--pd-ink-muted)]"
                  >
                    Fleet / Company Name
                  </label>
                  <Input
                    id="reg-company"
                    value={companyName}
                    onChange={(e) => setCompanyName(e.target.value)}
                    placeholder="Lagos Executive Fleet Ltd"
                  />
                </div>
              )}
            </div>
          ) : null}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label
                htmlFor="reg-password"
                className="mb-1.5 block text-xs font-medium text-[var(--pd-ink-muted)]"
              >
                Password
              </label>
              <div className="relative">
                <Input
                  id="reg-password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="new-password"
                  minLength={8}
                  value={password}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setPassword(nextVal);
                    clearFieldError('password');
                    if (
                      fieldErrors.confirmPassword &&
                      nextVal === confirmPassword
                    ) {
                      clearFieldError('confirmPassword');
                    }
                  }}
                  placeholder="Create a secure password"
                  className={`pr-11 ${authInputErrorClass(Boolean(fieldErrors.password))}`}
                  {...getFieldA11yProps('reg-password', fieldErrors.password)}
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
                id={authFieldErrorId('reg-password')}
                message={fieldErrors.password}
              />
            </div>

            <div>
              <label
                htmlFor="reg-confirm-password"
                className="mb-1.5 block text-xs font-medium text-[var(--pd-ink-muted)]"
              >
                Confirm Password
              </label>
              <div className="relative">
                <Input
                  id="reg-confirm-password"
                  type={showConfirmPassword ? 'text' : 'password'}
                  autoComplete="new-password"
                  minLength={8}
                  value={confirmPassword}
                  onChange={(e) => {
                    setConfirmPassword(e.target.value);
                    clearFieldError('confirmPassword');
                  }}
                  placeholder="Re-enter your password"
                  className={`pr-11 ${authInputErrorClass(Boolean(fieldErrors.confirmPassword))}`}
                  {...getFieldA11yProps(
                    'reg-confirm-password',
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
                id={authFieldErrorId('reg-confirm-password')}
                message={fieldErrors.confirmPassword}
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-1.5 text-xs sm:grid-cols-3">
            {[
              { ok: pwRules.hasMinLength, label: '8+ characters' },
              { ok: pwRules.hasLetter, label: 'Includes a letter' },
              { ok: pwRules.hasNumber, label: 'Includes a number' },
            ].map((req) => (
              <div
                key={req.label}
                className={`flex items-center gap-1.5 ${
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

          <AuthFormError
            message={formError}
            action={
              errorCode === AUTH_ERROR_CODES.EMAIL_ALREADY_EXISTS ? (
                <div className="flex flex-wrap gap-3 text-xs">
                  <Link
                    to={buildLoginUrl({ redirect: safeRedirect || undefined })}
                    className="font-semibold text-[var(--pd-primary)] underline"
                  >
                    Sign in instead
                  </Link>
                  <Link
                    to="/reset-password"
                    className="font-semibold text-[var(--pd-ink)] underline"
                  >
                    Reset password
                  </Link>
                </div>
              ) : undefined
            }
          />

          <Button
            type="submit"
            variant="primary"
            className="w-full"
            disabled={isBusy}
          >
            {submitting ? 'Creating Account...' : 'Create Account & Continue'}
          </Button>
        </form>

        <p className="mt-6 text-center text-xs text-[var(--pd-ink-muted)]">
          Already registered?{' '}
          <Link
            to={buildLoginUrl({ redirect: safeRedirect || undefined })}
            className="font-semibold text-[var(--pd-primary)] hover:underline"
          >
            Sign in
          </Link>
        </p>
      </Card>
    </div>
  );
}
