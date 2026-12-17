import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import {
  apiRequest,
  registerSessionExpiredHandler,
} from '../lib/api';
import { authClient } from '../lib/auth-client';
import {
  ApiError,
  AUTH_ERROR_CODES,
  normalizeAuthError,
} from '../lib/auth-errors';
import {
  buildGoogleCallbackUrl,
  buildGoogleErrorCallbackUrl,
  type UserRole,
} from '../lib/routes';
import { useToast } from './ToastContext';

export type AuthStatus =
  | 'loading'
  | 'authenticated'
  | 'unauthenticated'
  | 'deactivated'
  | 'error';

export interface NotificationPrefs {
  bookingAlerts: boolean;
  paymentAlerts: boolean;
  marketingEmails: boolean;
}

export interface AppUser {
  id: number;
  email: string;
  emailVerified?: boolean;
  fullName: string;
  phone: string | null;
  role: UserRole;
  avatarUrl: string | null;
  defaultPickupLocation?: string | null;
  onboardingCompleted?: boolean;
  notificationPrefs?: NotificationPrefs;
  hasPassword?: boolean;
  isActive?: boolean;
}

interface LogoutOptions {
  onSignedOut?: () => void;
}

interface AuthContextValue {
  user: AppUser | null;
  loading: boolean;
  isSigningOut: boolean;
  authStatus: AuthStatus;
  authError: string | null;
  sessionExpired: boolean;
  clearSessionExpired: () => void;
  clearLocalSession: (options?: { onCleared?: () => void }) => void;
  loginWithGoogle: (
    requestedRole?: string,
    redirectPath?: string
  ) => Promise<void>;
  loginWithPassword: (email: string, password: string) => Promise<AppUser>;
  registerAccount: (payload: {
    email: string;
    password: string;
    confirmPassword?: string;
    fullName: string;
    phone?: string;
    role: 'CUSTOMER' | 'DRIVER' | 'VEHICLE_OWNER';
    location?: string;
    companyName?: string;
    yearsExperience?: number;
  }) => Promise<AppUser>;
  refreshUser: () => Promise<void>;
  logout: (options?: LogoutOptions) => Promise<void>;
  logoutAll: (options?: LogoutOptions) => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

function toApiError(err: unknown, fallbackMessage: string): ApiError {
  if (err instanceof ApiError) return err;
  const normalized = normalizeAuthError(err, fallbackMessage);
  return new ApiError({
    status: normalized.status ?? (normalized.isNetworkError ? 0 : 400),
    code: normalized.code,
    message: normalized.message,
    fieldErrors: normalized.fieldErrors,
    retryAfterSeconds: normalized.retryAfterSeconds,
  });
}

function classifyHydrationError(err: unknown): {
  kind: 'unauthenticated' | 'deactivated' | 'error';
  error: ApiError;
} {
  const apiErr = toApiError(err, 'Unable to verify your session right now.');
  if (
    apiErr.status === 401 ||
    apiErr.code === AUTH_ERROR_CODES.UNAUTHORIZED ||
    apiErr.code === AUTH_ERROR_CODES.SESSION_EXPIRED
  ) {
    return { kind: 'unauthenticated', error: apiErr };
  }
  if (apiErr.status === 403 && apiErr.code === AUTH_ERROR_CODES.FORBIDDEN) {
    return { kind: 'deactivated', error: apiErr };
  }
  return { kind: 'error', error: apiErr };
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const { showToast } = useToast();
  const [user, setUser] = useState<AppUser | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [isSigningOut, setIsSigningOut] = useState<boolean>(false);
  const [authStatus, setAuthStatus] = useState<AuthStatus>('loading');
  const [authError, setAuthError] = useState<string | null>(null);
  const [sessionExpired, setSessionExpired] = useState<boolean>(false);

  const hadActiveSessionRef = useRef<boolean>(false);
  const isSigningOutRef = useRef<boolean>(false);
  const mountedRef = useRef<boolean>(true);

  const clearSessionExpired = useCallback(() => {
    setSessionExpired(false);
  }, []);

  const releaseSigningOutFlag = useCallback(() => {
    setTimeout(() => {
      isSigningOutRef.current = false;
      if (mountedRef.current) {
        setIsSigningOut(false);
      }
    }, 0);
  }, []);

  const clearLocalSession = useCallback(
    (options?: { onCleared?: () => void }) => {
      isSigningOutRef.current = true;
      setIsSigningOut(true);
      hadActiveSessionRef.current = false;
      setSessionExpired(false);
      setAuthError(null);
      setAuthStatus('unauthenticated');
      options?.onCleared?.();
      setUser(null);
      releaseSigningOutFlag();
    },
    [releaseSigningOutFlag]
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    registerSessionExpiredHandler((err) => {
      if (isSigningOutRef.current) return;

      const wasActive = hadActiveSessionRef.current;
      hadActiveSessionRef.current = false;
      setAuthError(null);
      setAuthStatus('unauthenticated');
      setUser(null);

      if (wasActive) {
        setSessionExpired(true);
        showToast({
          id: 'session-expired',
          variant: 'error',
          title: 'Session expired',
          message: err.message || 'Your session has expired. Please sign in again.',
        });
      }
    });

    return () => {
      registerSessionExpiredHandler(null);
    };
  }, [showToast]);

  const applyHydrationFailure = useCallback(
    (err: unknown, preserveExistingUserOnError: boolean) => {
      const { kind, error } = classifyHydrationError(err);
      if (kind === 'unauthenticated') {
        hadActiveSessionRef.current = false;
        setAuthError(null);
        setAuthStatus('unauthenticated');
        setUser(null);
        return;
      }

      if (kind === 'deactivated') {
        hadActiveSessionRef.current = false;
        setSessionExpired(false);
        setAuthError(error.message);
        setAuthStatus('deactivated');
        setUser(null);
        showToast({
          id: 'account-deactivated',
          variant: 'error',
          title: 'Account deactivated',
          message: error.message || 'This account has been deactivated.',
        });
        return;
      }

      console.error('[auth] session verification failed:', error.code);
      setAuthError(error.message);
      if (!preserveExistingUserOnError || !hadActiveSessionRef.current) {
        setAuthStatus('error');
      } else {
        showToast({
          id: 'session-refresh-error',
          variant: 'error',
          title: 'Connection issue',
          message: error.message,
        });
      }
    },
    [showToast]
  );

  const refreshUser = useCallback(async () => {
    if (!hadActiveSessionRef.current) {
      setLoading(true);
      setAuthStatus('loading');
      setAuthError(null);
    }

    try {
      const data = await apiRequest<{ user: AppUser }>('/api/account/me');
      if (!mountedRef.current) return;
      hadActiveSessionRef.current = true;
      setSessionExpired(false);
      setAuthError(null);
      setAuthStatus('authenticated');
      setUser(data.user);
    } catch (err) {
      if (!mountedRef.current) return;
      applyHydrationFailure(err, true);
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  }, [applyHydrationFailure]);

  useEffect(() => {
    let cancelled = false;

    async function hydrate() {
      try {
        const data = await apiRequest<{ user: AppUser }>('/api/account/me');
        if (cancelled) return;
        hadActiveSessionRef.current = true;
        setSessionExpired(false);
        setAuthError(null);
        setAuthStatus('authenticated');
        setUser(data.user);
      } catch (err) {
        if (cancelled) return;
        applyHydrationFailure(err, false);
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    }

    void hydrate();

    return () => {
      cancelled = true;
    };
  }, [applyHydrationFailure]);

  const loginWithGoogle = useCallback(
    async (_requestedRole?: string, redirectPath?: string) => {
      const origin = window.location.origin;
      // Always route Google OAuth callbacks through /login so the centralized
      // post-auth resolver enforces onboarding and role checks without silently
      // mutating an existing account's role from a URL query parameter.
      const callbackURL = buildGoogleCallbackUrl(origin, redirectPath);
      const errorCallbackURL = buildGoogleErrorCallbackUrl(origin, redirectPath);

      const { error } = await authClient.signIn.social({
        provider: 'google',
        callbackURL,
        errorCallbackURL,
      });

      if (error) {
        throw toApiError(error, 'Google Sign-In failed. Please try again.');
      }
    },
    []
  );

  const loginWithPassword = useCallback(async (email: string, password: string) => {
    const { error } = await authClient.signIn.email({
      email: email.trim(),
      password,
    });

    if (error) {
      throw toApiError(error, 'The email or password you entered is incorrect.');
    }

    const me = await apiRequest<{ user: AppUser }>('/api/account/me');
    hadActiveSessionRef.current = true;
    setSessionExpired(false);
    setAuthError(null);
    setAuthStatus('authenticated');
    setUser(me.user);
    return me.user;
  }, []);

  const registerAccount = useCallback(
    async (payload: {
      email: string;
      password: string;
      confirmPassword?: string;
      fullName: string;
      phone?: string;
      role: 'CUSTOMER' | 'DRIVER' | 'VEHICLE_OWNER';
      location?: string;
      companyName?: string;
      yearsExperience?: number;
    }) => {
      if (
        typeof payload.confirmPassword === 'string' &&
        payload.password !== payload.confirmPassword
      ) {
        throw new ApiError({
          status: 400,
          code: AUTH_ERROR_CODES.PASSWORD_MISMATCH,
          message: 'Passwords do not match.',
          fieldErrors: { confirmPassword: 'Passwords do not match.' },
        });
      }

      const { error } = await authClient.signUp.email({
        email: payload.email.trim(),
        password: payload.password,
        name: payload.fullName.trim(),
        phone: payload.phone?.trim() || undefined,
        role: payload.role,
      });

      if (error) {
        throw toApiError(
          error,
          'Unable to complete registration. Please try again.'
        );
      }

      if (payload.role === 'DRIVER') {
        try {
          await apiRequest('/api/driver/profile', {
            method: 'PATCH',
            body: JSON.stringify({
              fullName: payload.fullName.trim(),
              phone: payload.phone?.trim() || undefined,
              location: payload.location || 'Victoria Island, Lagos',
              yearsExperience: Math.max(1, Number(payload.yearsExperience) || 3),
            }),
          });
        } catch (profileErr) {
          const apiErr = toApiError(
            profileErr,
            'Could not save your initial driver profile details.'
          );
          console.error('[auth] initial driver profile update failed:', apiErr.code);
          showToast({
            id: 'register-profile-error',
            variant: 'error',
            title: 'Profile details not saved yet',
            message:
              'Your account was created, but we could not save your initial driver details. Please finish them during onboarding.',
          });
        }
      } else if (payload.role === 'VEHICLE_OWNER') {
        try {
          await apiRequest('/api/owner/profile', {
            method: 'PATCH',
            body: JSON.stringify({
              companyName: payload.companyName?.trim() || `${payload.fullName.trim()} Fleet`,
              location: payload.location || 'Lagos',
              contactPhone: payload.phone?.trim() || undefined,
            }),
          });
        } catch (profileErr) {
          const apiErr = toApiError(
            profileErr,
            'Could not save your initial fleet profile details.'
          );
          console.error('[auth] initial owner profile update failed:', apiErr.code);
          showToast({
            id: 'register-profile-error',
            variant: 'error',
            title: 'Profile details not saved yet',
            message:
              'Your account was created, but we could not save your initial fleet details. Please finish them during onboarding.',
          });
        }
      }

      const me = await apiRequest<{ user: AppUser }>('/api/account/me');
      hadActiveSessionRef.current = true;
      setSessionExpired(false);
      setAuthError(null);
      setAuthStatus('authenticated');
      setUser(me.user);
      return me.user;
    },
    [showToast]
  );

  const performSignOut = useCallback(
    async (revokeAll: boolean, options?: LogoutOptions) => {
      if (isSigningOutRef.current) return;
      isSigningOutRef.current = true;
      setIsSigningOut(true);

      let succeeded = false;
      try {
        if (revokeAll) {
          const revokeResult = await authClient.revokeSessions();
          if (revokeResult?.error) {
            throw toApiError(
              revokeResult.error,
              'Unable to sign out from other devices right now. Please try again.'
            );
          }
        }

        const signOutResult = await authClient.signOut();
        if (signOutResult?.error) {
          throw toApiError(
            signOutResult.error,
            'Unable to sign out right now. Please try again.'
          );
        }

        succeeded = true;
        hadActiveSessionRef.current = false;
        setSessionExpired(false);
        setAuthError(null);
        setAuthStatus('unauthenticated');
        options?.onSignedOut?.();
        setUser(null);
      } catch (err) {
        const apiErr = toApiError(err, 'Unable to sign out right now. Please try again.');
        console.error('[auth] sign-out failed:', apiErr.code);
        showToast({
          id: 'sign-out-error',
          variant: 'error',
          title: 'Sign-out failed',
          message: apiErr.message,
        });
        throw apiErr;
      } finally {
        if (succeeded) {
          releaseSigningOutFlag();
        } else {
          isSigningOutRef.current = false;
          if (mountedRef.current) {
            setIsSigningOut(false);
          }
        }
      }
    },
    [releaseSigningOutFlag, showToast]
  );

  const logout = useCallback(
    (options?: LogoutOptions) => performSignOut(false, options),
    [performSignOut]
  );

  const logoutAll = useCallback(
    (options?: LogoutOptions) => performSignOut(true, options),
    [performSignOut]
  );

  return (
    <AuthContext.Provider
      value={{
        user,
        loading,
        isSigningOut,
        authStatus,
        authError,
        sessionExpired,
        clearSessionExpired,
        clearLocalSession,
        loginWithGoogle,
        loginWithPassword,
        registerAccount,
        refreshUser,
        logout,
        logoutAll,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
