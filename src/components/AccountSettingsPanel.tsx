import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Eye, EyeOff, Upload } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { apiRequest } from '../lib/api';
import { authClient } from '../lib/auth-client';
import {
  isValidEmail,
  normalizeAuthError,
  validatePasswordChangeFields,
  type AuthFieldErrors,
} from '../lib/auth-errors';
import { LAGOS_LOCATIONS } from '../lib/format';
import { AVATAR_PRESETS, readImageFileAsDataUrl } from '../lib/media';
import {
  AuthFieldError,
  AuthFormError,
  authFieldErrorId,
  authInputErrorClass,
  getFieldA11yProps,
} from './auth/AuthFormError';
import { Button, Card, Input, SafeImage, Select } from './ui';

export function AccountSettingsPanel() {
  const { user, refreshUser, clearLocalSession } = useAuth();
  const { showToast } = useToast();
  const navigate = useNavigate();

  const [fullName, setFullName] = useState(user?.fullName || '');
  const [phone, setPhone] = useState(user?.phone || '');
  const [email, setEmail] = useState(user?.email || '');
  const [defaultPickupLocation, setDefaultPickupLocation] = useState(
    user?.defaultPickupLocation || LAGOS_LOCATIONS[0]
  );
  const [avatarUrl, setAvatarUrl] = useState(user?.avatarUrl || '');
  const [bookingAlerts, setBookingAlerts] = useState(
    user?.notificationPrefs?.bookingAlerts ?? true
  );
  const [paymentAlerts, setPaymentAlerts] = useState(
    user?.notificationPrefs?.paymentAlerts ?? true
  );
  const [marketingEmails, setMarketingEmails] = useState(
    user?.notificationPrefs?.marketingEmails ?? false
  );

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showCurrentPw, setShowCurrentPw] = useState(false);
  const [showNewPw, setShowNewPw] = useState(false);
  const [showConfirmPw, setShowConfirmPw] = useState(false);

  const [showDeactivateConfirm, setShowDeactivateConfirm] = useState(false);
  const [deactivatePassword, setDeactivatePassword] = useState('');

  const [savingProfile, setSavingProfile] = useState(false);
  const [savingPassword, setSavingPassword] = useState(false);
  const [deactivating, setDeactivating] = useState(false);

  const [profileFieldErrors, setProfileFieldErrors] = useState<AuthFieldErrors>({});
  const [profileMessage, setProfileMessage] = useState<string | null>(null);
  const [profileError, setProfileError] = useState<string | null>(null);

  const [passwordFieldErrors, setPasswordFieldErrors] = useState<AuthFieldErrors>({});
  const [passwordMessage, setPasswordMessage] = useState<string | null>(null);
  const [passwordError, setPasswordError] = useState<string | null>(null);

  const [deactivateFieldErrors, setDeactivateFieldErrors] = useState<AuthFieldErrors>({});
  const [deactivateError, setDeactivateError] = useState<string | null>(null);

  function clearProfileFieldError(field: string) {
    setProfileFieldErrors((prev) => {
      if (!prev[field]) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
    if (profileError) setProfileError(null);
  }

  function clearPasswordFieldError(field: string) {
    setPasswordFieldErrors((prev) => {
      if (!prev[field]) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
    if (passwordError) setPasswordError(null);
  }

  async function handleAvatarUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setProfileError(null);
    try {
      const dataUrl = await readImageFileAsDataUrl(file, 480);
      setAvatarUrl(dataUrl);
    } catch (err: unknown) {
      const normalized = normalizeAuthError(err, 'Unable to load image.');
      setProfileError(normalized.message);
    }
  }

  async function handleSaveProfile(e: React.FormEvent) {
    e.preventDefault();
    if (savingProfile) return;

    setProfileError(null);
    setProfileMessage(null);

    const validationErrors: AuthFieldErrors = {};
    if (fullName.trim().length < 2) {
      validationErrors.fullName = 'Enter your full name (at least 2 characters).';
    }
    if (!isValidEmail(email)) {
      validationErrors.email = 'Enter a valid email address.';
    }
    if (Object.keys(validationErrors).length > 0) {
      setProfileFieldErrors(validationErrors);
      setProfileError('Check the highlighted fields and try again.');
      return;
    }

    setProfileFieldErrors({});
    setSavingProfile(true);
    try {
      await apiRequest('/api/account/me', {
        method: 'PATCH',
        body: JSON.stringify({
          fullName: fullName.trim(),
          phone: phone.trim(),
          email: email.trim(),
          avatarUrl: avatarUrl.trim() || null,
          defaultPickupLocation,
          notificationPrefs: {
            bookingAlerts,
            paymentAlerts,
            marketingEmails,
          },
        }),
      });
      await refreshUser();
      setProfileMessage('Account details and notification preferences saved.');
    } catch (err: unknown) {
      const normalized = normalizeAuthError(err, 'Unable to save settings.');
      setProfileFieldErrors(normalized.fieldErrors);
      setProfileError(normalized.message);
      if (normalized.isNetworkError) {
        showToast({
          id: 'network-error',
          variant: 'error',
          title: 'Connection error',
          message: normalized.message,
        });
      }
    } finally {
      setSavingProfile(false);
    }
  }

  async function handleChangePassword(e: React.FormEvent) {
    e.preventDefault();
    if (savingPassword) return;

    setPasswordError(null);
    setPasswordMessage(null);

    const validationErrors = validatePasswordChangeFields({
      hasPassword: Boolean(user?.hasPassword),
      currentPassword,
      newPassword,
      confirmPassword,
    });
    if (Object.keys(validationErrors).length > 0) {
      setPasswordFieldErrors(validationErrors);
      setPasswordError('Check the highlighted fields and try again.');
      return;
    }

    setPasswordFieldErrors({});
    setSavingPassword(true);
    try {
      if (user?.hasPassword) {
        const { error } = await authClient.changePassword({
          currentPassword,
          newPassword,
          revokeOtherSessions: true,
        });
        if (error) {
          throw error;
        }
        setPasswordMessage('Password updated successfully.');
      } else {
        const res = await apiRequest<{ message: string }>(
          '/api/account/set-password',
          {
            method: 'POST',
            body: JSON.stringify({
              newPassword,
              confirmPassword,
            }),
          }
        );
        setPasswordMessage(res.message);
      }
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      await refreshUser();
    } catch (err: unknown) {
      const normalized = normalizeAuthError(err, 'Password update failed.');
      setPasswordFieldErrors(normalized.fieldErrors);
      setPasswordError(normalized.message);
      if (normalized.isNetworkError) {
        showToast({
          id: 'network-error',
          variant: 'error',
          title: 'Connection error',
          message: normalized.message,
        });
      }
    } finally {
      setSavingPassword(false);
    }
  }

  async function handleDeactivate(e: React.FormEvent) {
    e.preventDefault();
    if (deactivating) return;

    setDeactivateError(null);
    if (user?.hasPassword && !deactivatePassword) {
      setDeactivateFieldErrors({
        password: 'Enter your password to confirm deactivation.',
      });
      return;
    }

    setDeactivateFieldErrors({});
    setDeactivating(true);
    try {
      await apiRequest('/api/account/deactivate', {
        method: 'POST',
        body: JSON.stringify({ password: deactivatePassword }),
      });
      clearLocalSession({
        onCleared: () => {
          navigate('/login?deactivated=1', { replace: true });
        },
      });
    } catch (err: unknown) {
      const normalized = normalizeAuthError(
        err,
        'Unable to deactivate account.'
      );
      setDeactivateFieldErrors(normalized.fieldErrors);
      setDeactivateError(normalized.message);
      if (normalized.isNetworkError) {
        showToast({
          id: 'network-error',
          variant: 'error',
          title: 'Connection error',
          message: normalized.message,
        });
      }
    } finally {
      setDeactivating(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <Card className="p-6 lg:col-span-7">
          <h2 className="font-display text-lg font-semibold text-[var(--pd-ink)]">
            Personal Profile & Preferences
          </h2>
          <p className="mt-1 text-xs text-[var(--pd-ink-muted)]">
            Keep your contact information, avatar, and Lagos pickup preferences current.
          </p>

          <form onSubmit={handleSaveProfile} className="mt-5 space-y-5" noValidate>
            <div className="flex flex-wrap items-center gap-4 border-b border-[var(--pd-border)] pb-5">
              <SafeImage
                src={avatarUrl || null}
                alt={fullName || 'Account avatar'}
                fallbackType="driver"
                className="h-16 w-16 rounded-full border border-[var(--pd-border)] object-cover object-top"
              />
              <div className="space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-[var(--pd-border-strong)] bg-[var(--pd-surface)] px-3.5 py-2 text-xs font-semibold text-[var(--pd-ink)] transition-colors hover:bg-[var(--pd-surface-muted)]">
                    <Upload className="h-3.5 w-3.5" />
                    <span>Upload Photo</span>
                    <input
                      type="file"
                      accept="image/png,image/jpeg,image/webp"
                      onChange={handleAvatarUpload}
                      className="sr-only"
                    />
                  </label>
                  {avatarUrl ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => setAvatarUrl('')}
                    >
                      Remove
                    </Button>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {AVATAR_PRESETS.map((preset) => (
                    <button
                      key={preset.label}
                      type="button"
                      onClick={() => setAvatarUrl(preset.url)}
                      className={`h-8 w-8 overflow-hidden rounded-lg border-2 transition-colors cursor-pointer ${
                        avatarUrl === preset.url
                          ? 'border-[var(--pd-primary)]'
                          : 'border-transparent hover:border-[var(--pd-border-strong)]'
                      }`}
                      title={`Use ${preset.label}`}
                    >
                      <img
                        src={preset.url}
                        alt={preset.label}
                        className="h-full w-full object-cover object-top"
                      />
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="settings-fullname"
                  className="mb-1.5 block text-xs font-medium text-[var(--pd-ink-muted)]"
                >
                  Full Name
                </label>
                <Input
                  id="settings-fullname"
                  value={fullName}
                  onChange={(e) => {
                    setFullName(e.target.value);
                    clearProfileFieldError('fullName');
                  }}
                  className={authInputErrorClass(Boolean(profileFieldErrors.fullName))}
                  {...getFieldA11yProps(
                    'settings-fullname',
                    profileFieldErrors.fullName
                  )}
                  required
                />
                <AuthFieldError
                  id={authFieldErrorId('settings-fullname')}
                  message={profileFieldErrors.fullName}
                />
              </div>
              <div>
                <label
                  htmlFor="settings-phone"
                  className="mb-1.5 block text-xs font-medium text-[var(--pd-ink-muted)]"
                >
                  Phone Number
                </label>
                <Input
                  id="settings-phone"
                  value={phone}
                  onChange={(e) => {
                    setPhone(e.target.value);
                    clearProfileFieldError('phone');
                  }}
                  placeholder="+234 803 000 0000"
                  className={authInputErrorClass(Boolean(profileFieldErrors.phone))}
                  {...getFieldA11yProps('settings-phone', profileFieldErrors.phone)}
                />
                <AuthFieldError
                  id={authFieldErrorId('settings-phone')}
                  message={profileFieldErrors.phone}
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="settings-email"
                  className="mb-1.5 block text-xs font-medium text-[var(--pd-ink-muted)]"
                >
                  Email Address
                </label>
                <Input
                  id="settings-email"
                  type="email"
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value);
                    clearProfileFieldError('email');
                  }}
                  className={authInputErrorClass(Boolean(profileFieldErrors.email))}
                  {...getFieldA11yProps('settings-email', profileFieldErrors.email)}
                  required
                />
                <AuthFieldError
                  id={authFieldErrorId('settings-email')}
                  message={profileFieldErrors.email}
                />
              </div>
              <div>
                <label
                  htmlFor="settings-pickup"
                  className="mb-1.5 block text-xs font-medium text-[var(--pd-ink-muted)]"
                >
                  Default Pickup Area
                </label>
                <Select
                  id="settings-pickup"
                  value={defaultPickupLocation}
                  onChange={(e) => setDefaultPickupLocation(e.target.value)}
                >
                  {LAGOS_LOCATIONS.map((loc) => (
                    <option key={loc} value={loc}>
                      {loc}
                    </option>
                  ))}
                </Select>
              </div>
            </div>

            <div className="space-y-2.5 border-t border-[var(--pd-border)] pt-4">
              <p className="text-xs font-semibold text-[var(--pd-ink)]">
                Notification Preferences
              </p>
              <label className="flex items-center gap-2.5 text-xs text-[var(--pd-ink-muted)] cursor-pointer">
                <input
                  type="checkbox"
                  checked={bookingAlerts}
                  onChange={(e) => setBookingAlerts(e.target.checked)}
                />
                <span>Booking confirmations, driver updates, and trip status alerts</span>
              </label>
              <label className="flex items-center gap-2.5 text-xs text-[var(--pd-ink-muted)] cursor-pointer">
                <input
                  type="checkbox"
                  checked={paymentAlerts}
                  onChange={(e) => setPaymentAlerts(e.target.checked)}
                />
                <span>Paystack payment verification receipts and payout notices</span>
              </label>
              <label className="flex items-center gap-2.5 text-xs text-[var(--pd-ink-muted)] cursor-pointer">
                <input
                  type="checkbox"
                  checked={marketingEmails}
                  onChange={(e) => setMarketingEmails(e.target.checked)}
                />
                <span>Corporate mobility offers and seasonal Lagos rate announcements</span>
              </label>
            </div>

            <AuthFormError variant="success" message={profileMessage} />
            <AuthFormError message={profileError} />

            <Button type="submit" variant="primary" disabled={savingProfile}>
              {savingProfile ? 'Saving...' : 'Save Account Settings'}
            </Button>
          </form>
        </Card>

        <div className="space-y-6 lg:col-span-5">
          <Card className="p-6">
            <h2 className="font-display text-lg font-semibold text-[var(--pd-ink)]">
              {user?.hasPassword ? 'Change Password' : 'Set Account Password'}
            </h2>
            <p className="mt-1 text-xs text-[var(--pd-ink-muted)]">
              {user?.hasPassword
                ? 'Update your ProDrivers password (minimum 8 characters, with a letter and number).'
                : 'Add a password so you can also sign in with email and password.'}
            </p>

            <form onSubmit={handleChangePassword} className="mt-4 space-y-4" noValidate>
              {user?.hasPassword ? (
                <div>
                  <label
                    htmlFor="settings-current-pw"
                    className="mb-1.5 block text-xs font-medium text-[var(--pd-ink-muted)]"
                  >
                    Current Password
                  </label>
                  <div className="relative">
                    <Input
                      id="settings-current-pw"
                      type={showCurrentPw ? 'text' : 'password'}
                      autoComplete="current-password"
                      value={currentPassword}
                      onChange={(e) => {
                        setCurrentPassword(e.target.value);
                        clearPasswordFieldError('currentPassword');
                      }}
                      className={`pr-11 ${authInputErrorClass(Boolean(passwordFieldErrors.currentPassword))}`}
                      {...getFieldA11yProps(
                        'settings-current-pw',
                        passwordFieldErrors.currentPassword
                      )}
                      required
                    />
                    <button
                      type="button"
                      onClick={() => setShowCurrentPw((p) => !p)}
                      className="absolute inset-y-0 right-0 flex w-11 items-center justify-center text-[var(--pd-ink-subtle)] cursor-pointer"
                      aria-label={showCurrentPw ? 'Hide current password' : 'Show current password'}
                    >
                      {showCurrentPw ? (
                        <EyeOff className="h-4 w-4" />
                      ) : (
                        <Eye className="h-4 w-4" />
                      )}
                    </button>
                  </div>
                  <AuthFieldError
                    id={authFieldErrorId('settings-current-pw')}
                    message={passwordFieldErrors.currentPassword}
                  />
                </div>
              ) : null}

              <div>
                <label
                  htmlFor="settings-new-pw"
                  className="mb-1.5 block text-xs font-medium text-[var(--pd-ink-muted)]"
                >
                  New Password
                </label>
                <div className="relative">
                  <Input
                    id="settings-new-pw"
                    type={showNewPw ? 'text' : 'password'}
                    autoComplete="new-password"
                    minLength={8}
                    value={newPassword}
                    onChange={(e) => {
                      const nextVal = e.target.value;
                      setNewPassword(nextVal);
                      clearPasswordFieldError('newPassword');
                      if (
                        passwordFieldErrors.confirmPassword &&
                        nextVal === confirmPassword
                      ) {
                        clearPasswordFieldError('confirmPassword');
                      }
                    }}
                    className={`pr-11 ${authInputErrorClass(Boolean(passwordFieldErrors.newPassword))}`}
                    {...getFieldA11yProps(
                      'settings-new-pw',
                      passwordFieldErrors.newPassword
                    )}
                    required
                  />
                  <button
                    type="button"
                    onClick={() => setShowNewPw((p) => !p)}
                    className="absolute inset-y-0 right-0 flex w-11 items-center justify-center text-[var(--pd-ink-subtle)] cursor-pointer"
                    aria-label={showNewPw ? 'Hide new password' : 'Show new password'}
                  >
                    {showNewPw ? (
                      <EyeOff className="h-4 w-4" />
                    ) : (
                      <Eye className="h-4 w-4" />
                    )}
                  </button>
                </div>
                <AuthFieldError
                  id={authFieldErrorId('settings-new-pw')}
                  message={passwordFieldErrors.newPassword}
                />
              </div>

              <div>
                <label
                  htmlFor="settings-confirm-pw"
                  className="mb-1.5 block text-xs font-medium text-[var(--pd-ink-muted)]"
                >
                  Confirm New Password
                </label>
                <div className="relative">
                  <Input
                    id="settings-confirm-pw"
                    type={showConfirmPw ? 'text' : 'password'}
                    autoComplete="new-password"
                    minLength={8}
                    value={confirmPassword}
                    onChange={(e) => {
                      setConfirmPassword(e.target.value);
                      clearPasswordFieldError('confirmPassword');
                    }}
                    className={`pr-11 ${authInputErrorClass(Boolean(passwordFieldErrors.confirmPassword))}`}
                    {...getFieldA11yProps(
                      'settings-confirm-pw',
                      passwordFieldErrors.confirmPassword
                    )}
                    required
                  />
                  <button
                    type="button"
                    onClick={() => setShowConfirmPw((p) => !p)}
                    className="absolute inset-y-0 right-0 flex w-11 items-center justify-center text-[var(--pd-ink-subtle)] cursor-pointer"
                    aria-label={
                      showConfirmPw ? 'Hide confirm password' : 'Show confirm password'
                    }
                  >
                    {showConfirmPw ? (
                      <EyeOff className="h-4 w-4" />
                    ) : (
                      <Eye className="h-4 w-4" />
                    )}
                  </button>
                </div>
                <AuthFieldError
                  id={authFieldErrorId('settings-confirm-pw')}
                  message={passwordFieldErrors.confirmPassword}
                />
              </div>

              <AuthFormError variant="success" message={passwordMessage} />
              <AuthFormError message={passwordError} />

              <Button
                type="submit"
                variant="secondary"
                disabled={savingPassword}
              >
                {savingPassword ? 'Updating...' : 'Update Password'}
              </Button>
            </form>
          </Card>

          {user?.role !== 'ADMIN' ? (
            <Card className="p-6">
              <h2 className="font-display text-base font-semibold text-[var(--pd-ink)]">
                Account Deactivation
              </h2>
              <p className="mt-1 text-xs text-[var(--pd-ink-muted)]">
                Deactivating your account disables sign-in and hides active partner listings while preserving booking records.
              </p>

              {!showDeactivateConfirm ? (
                <div className="mt-4">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setShowDeactivateConfirm(true)}
                  >
                    Deactivate Account
                  </Button>
                </div>
              ) : (
                <form
                  onSubmit={handleDeactivate}
                  className="mt-4 space-y-3 border-t border-[var(--pd-border)] pt-4"
                  noValidate
                >
                  <p className="text-xs font-medium text-red-700">
                    Confirm account deactivation. You will be signed out immediately.
                  </p>
                  {user?.hasPassword ? (
                    <div>
                      <Input
                        id="settings-deactivate-pw"
                        type="password"
                        value={deactivatePassword}
                        onChange={(e) => {
                          setDeactivatePassword(e.target.value);
                          setDeactivateFieldErrors({});
                          if (deactivateError) setDeactivateError(null);
                        }}
                        placeholder="Enter your password to confirm"
                        className={authInputErrorClass(
                          Boolean(deactivateFieldErrors.password)
                        )}
                        {...getFieldA11yProps(
                          'settings-deactivate-pw',
                          deactivateFieldErrors.password
                        )}
                        required
                      />
                      <AuthFieldError
                        id={authFieldErrorId('settings-deactivate-pw')}
                        message={deactivateFieldErrors.password}
                      />
                    </div>
                  ) : null}

                  <AuthFormError message={deactivateError} />

                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="submit"
                      variant="danger"
                      size="sm"
                      disabled={deactivating}
                    >
                      {deactivating ? 'Deactivating...' : 'Confirm Deactivation'}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setShowDeactivateConfirm(false);
                        setDeactivatePassword('');
                        setDeactivateFieldErrors({});
                        setDeactivateError(null);
                      }}
                    >
                      Cancel
                    </Button>
                  </div>
                </form>
              )}
            </Card>
          ) : null}
        </div>
      </div>
    </div>
  );
}
