import React, { useEffect } from 'react';
import { Navigate, useLocation, useSearchParams } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import {
  buildLoginUrl,
  buildOnboardingUrl,
  getDashboardRoute,
  getPostAuthRoute,
  getSafeRedirect,
  type UserRole,
} from '../../lib/routes';
import { Button, Card } from '../ui';

function AuthLoadingFallback() {
  return (
    <div className="mx-auto max-w-5xl px-4 py-20" aria-busy="true" aria-live="polite">
      <div className="h-40 animate-pulse rounded-xl bg-slate-100" />
    </div>
  );
}

function AuthErrorFallback({
  message,
  onRetry,
}: {
  message: string | null;
  onRetry: () => void;
}) {
  return (
    <div className="mx-auto max-w-md px-4 py-20">
      <Card className="p-6 text-center">
        <h1 className="font-display text-lg font-bold text-[var(--pd-ink)]">
          Unable to verify your session
        </h1>
        <p className="mt-2 text-sm text-[var(--pd-ink-muted)]">
          {message || 'We could not reach the server to verify your account. Please try again.'}
        </p>
        <div className="mt-5">
          <Button type="button" variant="primary" onClick={onRetry}>
            Try again
          </Button>
        </div>
      </Card>
    </div>
  );
}

function RedirectWithToast({
  to,
  toast,
}: {
  to: string;
  toast: {
    id: string;
    variant: 'error' | 'info' | 'success';
    title?: string;
    message: string;
    durationMs?: number;
  };
}) {
  const { showToast } = useToast();

  useEffect(() => {
    showToast(toast);
    // Intentionally keyed by stable toast.id so the notice fires once per redirect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showToast, toast.id]);

  return <Navigate to={to} replace />;
}

export function PublicOnlyRoute({ children }: { children: React.ReactNode }) {
  const { user, loading, isSigningOut, authStatus, authError, refreshUser } = useAuth();
  const [searchParams] = useSearchParams();

  if (loading || isSigningOut || authStatus === 'loading') {
    return <AuthLoadingFallback />;
  }

  if (!user && authStatus === 'error') {
    return (
      <AuthErrorFallback
        message={authError}
        onRetry={() => {
          void refreshUser();
        }}
      />
    );
  }

  if (user) {
    const redirectParam = searchParams.get('redirect');
    return <Navigate to={getPostAuthRoute(user, redirectParam)} replace />;
  }

  return <>{children}</>;
}

export function RequireAuthRoute({ children }: { children: React.ReactNode }) {
  const {
    user,
    loading,
    isSigningOut,
    sessionExpired,
    authStatus,
    authError,
    refreshUser,
  } = useAuth();
  const location = useLocation();

  if (loading || isSigningOut || authStatus === 'loading') {
    return <AuthLoadingFallback />;
  }

  if (!user && authStatus === 'error') {
    return (
      <AuthErrorFallback
        message={authError}
        onRetry={() => {
          void refreshUser();
        }}
      />
    );
  }

  if (!user && authStatus === 'deactivated') {
    return <Navigate to={buildLoginUrl({ deactivated: true })} replace />;
  }

  if (!user) {
    const redirectTarget = `${location.pathname}${location.search}`;
    return (
      <Navigate
        to={buildLoginUrl({
          redirect: redirectTarget,
          sessionExpired,
        })}
        replace
      />
    );
  }

  return <>{children}</>;
}

function RequireOnboardingInner({ children }: { children: React.ReactNode }) {
  const { user } = useAuth();
  const location = useLocation();

  if (!user) return null;
  if (user.role === 'ADMIN') return <>{children}</>;

  if (!user.onboardingCompleted) {
    const target = `${location.pathname}${location.search}`;
    return <Navigate to={buildOnboardingUrl(target, user.role)} replace />;
  }

  return <>{children}</>;
}

export function RequireOnboardingRoute({ children }: { children: React.ReactNode }) {
  return (
    <RequireAuthRoute>
      <RequireOnboardingInner>{children}</RequireOnboardingInner>
    </RequireAuthRoute>
  );
}

function RequireRoleInner({
  children,
  allowedRoles,
}: {
  children: React.ReactNode;
  allowedRoles: readonly UserRole[];
}) {
  const { user } = useAuth();

  if (!user) return null;

  if (!allowedRoles.includes(user.role)) {
    return (
      <RedirectWithToast
        to={getDashboardRoute(user.role)}
        toast={{
          id: 'unauthorized-route',
          variant: 'info',
          title: 'Redirected to your workspace',
          message: 'That page is not available for your current account role.',
        }}
      />
    );
  }

  return <>{children}</>;
}

export function RequireRoleRoute({
  children,
  allowedRoles,
}: {
  children: React.ReactNode;
  allowedRoles: readonly UserRole[];
}) {
  return (
    <RequireAuthRoute>
      <RequireRoleInner allowedRoles={allowedRoles}>{children}</RequireRoleInner>
    </RequireAuthRoute>
  );
}

function OnboardingRouteInner({ children }: { children: React.ReactNode }) {
  const { user } = useAuth();
  const [searchParams] = useSearchParams();

  if (!user) return null;

  if (user.role === 'ADMIN') {
    return <Navigate to={getDashboardRoute('ADMIN')} replace />;
  }

  if (user.onboardingCompleted) {
    const redirectParam = searchParams.get('redirect');
    const destination = getSafeRedirect(redirectParam, getDashboardRoute(user.role), {
      role: user.role,
      allowOnboarding: false,
    });
    return <Navigate to={destination} replace />;
  }

  return <>{children}</>;
}

export function OnboardingRoute({ children }: { children: React.ReactNode }) {
  return (
    <RequireAuthRoute>
      <OnboardingRouteInner>{children}</OnboardingRouteInner>
    </RequireAuthRoute>
  );
}
