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
import { useToast } from './ToastContext';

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
  role: 'CUSTOMER' | 'DRIVER' | 'VEHICLE_OWNER' | 'ADMIN';
  avatarUrl: string | null;
  defaultPickupLocation?: string | null;
  onboardingCompleted?: boolean;
  notificationPrefs?: NotificationPrefs;
  hasPassword?: boolean;
  isActive?: boolean;
}

interface AuthContextValue {
  user: AppUser | null;
  loading: boolean;
  sessionExpired: boolean;
  clearSessionExpired: () => void;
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
  logout: () => Promise<void>;
  logoutAll: () => Promise<void>;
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

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const { showToast } = useToast();
  const [user, setUser] = useState<AppUser | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [sessionExpired, setSessionExpired] = useState<boolean>(false);

  const hadActiveSessionRef = useRef<boolean>(false);
  const mountedRef = useRef<boolean>(true);

  const clearSessionExpired = useCallback(() => {
    setSessionExpired(false);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    registerSessionExpiredHandler((err) => {
      const wasActive = hadActiveSessionRef.current;
      hadActiveSessionRef.current = false;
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

  const refreshUser = useCallback(async () => {
    try {
      const data = await apiRequest<{ user: AppUser }>('/api/account/me');
      if (!mountedRef.current) return;
      hadActiveSessionRef.current = true;
      setSessionExpired(false);
      setUser(data.user);
    } catch {
      if (!mountedRef.current) return;
      hadActiveSessionRef.current = false;
      setUser(null);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;

    async function hydrate() {
      try {
        const data = await apiRequest<{ user: AppUser }>('/api/account/me');
        if (cancelled) return;
        hadActiveSessionRef.current = true;
        setSessionExpired(false);
        setUser(data.user);
      } catch {
        if (cancelled) return;
        hadActiveSessionRef.current = false;
        setUser(null);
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
  }, []);

  const loginWithGoogle = useCallback(
    async (requestedRole?: string, redirectPath?: string) => {
      const origin = window.location.origin;
      const partnerRole =
        requestedRole === 'DRIVER' || requestedRole === 'VEHICLE_OWNER'
          ? requestedRole
          : null;

      let callbackURL = `${origin}/login`;
      if (partnerRole) {
        callbackURL = `${origin}/onboarding?partnerRole=${partnerRole}`;
      } else if (redirectPath && redirectPath.startsWith('/')) {
        callbackURL = `${origin}${redirectPath}`;
      }

      const errorCallbackURL = `${origin}/login?authError=google`;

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
        await apiRequest('/api/driver/profile', {
          method: 'PATCH',
          body: JSON.stringify({
            fullName: payload.fullName.trim(),
            phone: payload.phone?.trim() || undefined,
            location: payload.location || 'Victoria Island, Lagos',
            yearsExperience: Math.max(1, Number(payload.yearsExperience) || 3),
          }),
        }).catch(() => undefined);
      } else if (payload.role === 'VEHICLE_OWNER') {
        await apiRequest('/api/owner/profile', {
          method: 'PATCH',
          body: JSON.stringify({
            companyName: payload.companyName?.trim() || `${payload.fullName.trim()} Fleet`,
            location: payload.location || 'Lagos',
            contactPhone: payload.phone?.trim() || undefined,
          }),
        }).catch(() => undefined);
      }

      const me = await apiRequest<{ user: AppUser }>('/api/account/me');
      hadActiveSessionRef.current = true;
      setSessionExpired(false);
      setUser(me.user);
      return me.user;
    },
    []
  );

  const logout = useCallback(async () => {
    hadActiveSessionRef.current = false;
    setSessionExpired(false);
    setUser(null);
    await authClient.signOut().catch(() => undefined);
  }, []);

  const logoutAll = useCallback(async () => {
    hadActiveSessionRef.current = false;
    setSessionExpired(false);
    setUser(null);
    await authClient.revokeSessions().catch(() => undefined);
    await authClient.signOut().catch(() => undefined);
  }, []);

  return (
    <AuthContext.Provider
      value={{
        user,
        loading,
        sessionExpired,
        clearSessionExpired,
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
