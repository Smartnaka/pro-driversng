import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import {
  onAuthStateChanged,
  signInWithPopup,
  signOut as firebaseSignOut,
  type User as FirebaseUser,
} from 'firebase/auth';
import {
  apiRequest,
  registerSessionExpiredHandler,
  registerTokenGetter,
} from '../lib/api';
import { ApiError, normalizeAuthError } from '../lib/auth-errors';
import { auth, googleAuthProvider } from '../lib/firebase';
import { useToast } from './ToastContext';

export interface NotificationPrefs {
  bookingAlerts: boolean;
  paymentAlerts: boolean;
  marketingEmails: boolean;
}

export interface AppUser {
  id: number;
  uid: string;
  email: string;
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
  loginWithGoogle: (requestedRole?: string) => Promise<AppUser>;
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
  rotateSession: () => Promise<void>;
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

  const googleLoginInFlightRef = useRef<boolean>(false);
  const hadActiveSessionRef = useRef<boolean>(false);
  const mountedRef = useRef<boolean>(true);

  const clearSessionExpired = useCallback(() => {
    setSessionExpired(false);
  }, []);

  useEffect(() => {
    registerTokenGetter(null);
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
      void firebaseSignOut(auth).catch(() => undefined);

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
      const data = await apiRequest<{ user: AppUser }>('/api/auth/me');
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
    let initialCookieChecked = false;
    let initialMeSucceeded = false;

    const hydrateFromServerSession = async (): Promise<boolean> => {
      try {
        const data = await apiRequest<{ user: AppUser }>('/api/auth/me');
        if (cancelled) return false;
        hadActiveSessionRef.current = true;
        setSessionExpired(false);
        setUser(data.user);
        initialMeSucceeded = true;
        return true;
      } catch {
        if (!cancelled) {
          hadActiveSessionRef.current = false;
          setUser(null);
        }
        return false;
      } finally {
        initialCookieChecked = true;
      }
    };

    const cookieCheckPromise = hydrateFromServerSession();

    const unsubscribe = onAuthStateChanged(auth, async (fbUser: FirebaseUser | null) => {
      if (cancelled) return;
      if (googleLoginInFlightRef.current) {
        setLoading(false);
        return;
      }

      if (!initialCookieChecked) {
        await cookieCheckPromise;
      }
      if (cancelled) return;

      if (!initialMeSucceeded && fbUser) {
        try {
          const idToken = await fbUser.getIdToken();
          const data = await apiRequest<{ user: AppUser }>(
            '/api/auth/firebase-sync',
            {
              method: 'POST',
              headers: { Authorization: `Bearer ${idToken}` },
              body: JSON.stringify({}),
            }
          );
          if (!cancelled) {
            hadActiveSessionRef.current = true;
            setSessionExpired(false);
            setUser(data.user);
          }
        } catch {
          if (!cancelled) {
            hadActiveSessionRef.current = false;
            setUser(null);
          }
        }
      }

      if (!cancelled) {
        setLoading(false);
      }
    });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  const loginWithGoogle = useCallback(async (requestedRole?: string) => {
    if (googleLoginInFlightRef.current) {
      throw new ApiError({
        status: 400,
        code: 'VALIDATION_ERROR',
        message: 'Google sign-in is already in progress.',
      });
    }

    googleLoginInFlightRef.current = true;
    try {
      const cred = await signInWithPopup(auth, googleAuthProvider);
      const idToken = await cred.user.getIdToken();
      const data = await apiRequest<{ user: AppUser }>('/api/auth/firebase-sync', {
        method: 'POST',
        headers: { Authorization: `Bearer ${idToken}` },
        body: JSON.stringify({ role: requestedRole }),
      });
      hadActiveSessionRef.current = true;
      setSessionExpired(false);
      setUser(data.user);
      return data.user;
    } catch (err) {
      throw toApiError(err, 'Google Sign-In failed. Please try again.');
    } finally {
      googleLoginInFlightRef.current = false;
    }
  }, []);

  const loginWithPassword = useCallback(async (email: string, password: string) => {
    const data = await apiRequest<{ user: AppUser }>(
      '/api/auth/login',
      {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      }
    );
    void firebaseSignOut(auth).catch(() => undefined);
    hadActiveSessionRef.current = true;
    setSessionExpired(false);
    setUser(data.user);
    return data.user;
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
      const data = await apiRequest<{ user: AppUser }>(
        '/api/auth/register',
        {
          method: 'POST',
          body: JSON.stringify(payload),
        }
      );
      void firebaseSignOut(auth).catch(() => undefined);
      hadActiveSessionRef.current = true;
      setSessionExpired(false);
      setUser(data.user);
      return data.user;
    },
    []
  );

  const rotateSession = useCallback(async () => {
    const data = await apiRequest<{ user: AppUser }>('/api/auth/session/rotate', {
      method: 'POST',
    });
    if (!mountedRef.current) return;
    hadActiveSessionRef.current = true;
    setSessionExpired(false);
    setUser(data.user);
  }, []);

  const logout = useCallback(async () => {
    hadActiveSessionRef.current = false;
    setSessionExpired(false);
    setUser(null);
    await apiRequest('/api/auth/logout', { method: 'POST' }).catch(() => undefined);
    await firebaseSignOut(auth).catch(() => undefined);
  }, []);

  const logoutAll = useCallback(async () => {
    hadActiveSessionRef.current = false;
    setSessionExpired(false);
    setUser(null);
    await apiRequest('/api/auth/logout-all', { method: 'POST' }).catch(() => undefined);
    await firebaseSignOut(auth).catch(() => undefined);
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
        rotateSession,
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
