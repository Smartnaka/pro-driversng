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
  logout: () => Promise<void>;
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

  // Session token stored strictly in React/JS memory (never localStorage)
  const memoryTokenRef = useRef<string | null>(null);
  const firebaseUserRef = useRef<FirebaseUser | null>(null);
  const googleLoginInFlightRef = useRef<boolean>(false);
  const hadActiveSessionRef = useRef<boolean>(false);

  const clearSessionExpired = useCallback(() => {
    setSessionExpired(false);
  }, []);

  const getBearerToken = useCallback(async (): Promise<string | null> => {
    if (memoryTokenRef.current) {
      return memoryTokenRef.current;
    }
    if (firebaseUserRef.current) {
      return await firebaseUserRef.current.getIdToken();
    }
    return null;
  }, []);

  useEffect(() => {
    registerTokenGetter(getBearerToken);
  }, [getBearerToken]);

  useEffect(() => {
    registerSessionExpiredHandler((err) => {
      const wasActive = hadActiveSessionRef.current;
      memoryTokenRef.current = null;
      firebaseUserRef.current = null;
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
    const token = await getBearerToken();
    if (!token) {
      hadActiveSessionRef.current = false;
      setUser(null);
      return;
    }
    try {
      const data = await apiRequest<{ user: AppUser }>('/api/auth/me');
      hadActiveSessionRef.current = true;
      setSessionExpired(false);
      setUser(data.user);
    } catch {
      memoryTokenRef.current = null;
      hadActiveSessionRef.current = false;
      setUser(null);
    }
  }, [getBearerToken]);

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, async (fbUser) => {
      firebaseUserRef.current = fbUser;
      if (googleLoginInFlightRef.current) {
        setLoading(false);
        return;
      }
      if (fbUser && !memoryTokenRef.current) {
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
          hadActiveSessionRef.current = true;
          setSessionExpired(false);
          setUser(data.user);
        } catch {
          hadActiveSessionRef.current = false;
          setUser(null);
        }
      } else if (!fbUser && !memoryTokenRef.current) {
        hadActiveSessionRef.current = false;
        setUser(null);
      }
      setLoading(false);
    });

    return () => unsubscribe();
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
      firebaseUserRef.current = cred.user;
      memoryTokenRef.current = null;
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
    const data = await apiRequest<{ token: string; user: AppUser }>(
      '/api/auth/login',
      {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      }
    );
    memoryTokenRef.current = data.token;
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
      const data = await apiRequest<{ token: string; user: AppUser }>(
        '/api/auth/register',
        {
          method: 'POST',
          body: JSON.stringify(payload),
        }
      );
      memoryTokenRef.current = data.token;
      hadActiveSessionRef.current = true;
      setSessionExpired(false);
      setUser(data.user);
      return data.user;
    },
    []
  );

  const logout = useCallback(async () => {
    memoryTokenRef.current = null;
    firebaseUserRef.current = null;
    hadActiveSessionRef.current = false;
    setSessionExpired(false);
    setUser(null);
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
        logout,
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
