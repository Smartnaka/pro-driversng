export type UserRole = 'CUSTOMER' | 'DRIVER' | 'VEHICLE_OWNER' | 'ADMIN';

export interface RouteAuthUser {
  role: UserRole;
  onboardingCompleted?: boolean | null;
}

export interface SafeRedirectOptions {
  role?: UserRole;
  allowOnboarding?: boolean;
  disallowPath?: string;
}

export interface LoginUrlOptions {
  redirect?: string | null;
  sessionExpired?: boolean;
  deactivated?: boolean;
  authError?: string | null;
}

export const AUTH_ROUTES = ['/login', '/register', '/reset-password'] as const;

const DUMMY_ORIGIN = 'https://prodrivers.local';
const MAX_REDIRECT_LENGTH = 2048;
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/;

const DASHBOARD_ROUTES: Record<UserRole, string> = {
  CUSTOMER: '/dashboard',
  DRIVER: '/dashboard/driver',
  VEHICLE_OWNER: '/dashboard/owner',
  ADMIN: '/admin',
};

const ROLE_LABELS: Record<UserRole, string> = {
  CUSTOMER: 'Customer',
  DRIVER: 'Driver',
  VEHICLE_OWNER: 'Fleet Partner',
  ADMIN: 'Operations Admin',
};

function matchesRoutePrefix(normalizedPath: string, prefix: string): boolean {
  return normalizedPath === prefix || normalizedPath.startsWith(`${prefix}/`);
}

function normalizePathname(rawPath: string): string {
  const withoutHash = rawPath.split('#')[0] ?? '';
  const withoutQuery = withoutHash.split('?')[0] ?? '';
  const trimmed = withoutQuery.trim().replace(/\/+$/, '');
  return (trimmed || '/').toLowerCase();
}

export interface AccountMenuItem {
  id: 'dashboard' | 'onboarding' | 'marketplace';
  label: string;
  to: string;
}

export function getDashboardRoute(role: UserRole): string {
  return DASHBOARD_ROUTES[role] ?? '/dashboard';
}

export function getDashboardLabel(role: UserRole): string {
  return role === 'ADMIN' ? 'Admin Console' : 'Dashboard';
}

export function getRoleLabel(role: UserRole): string {
  return ROLE_LABELS[role] ?? 'Customer';
}

export function isAuthRoute(path: string): boolean {
  const normalized = normalizePathname(path);
  return AUTH_ROUTES.some((route) => matchesRoutePrefix(normalized, route));
}

export function isOnboardingRoute(path: string): boolean {
  return matchesRoutePrefix(normalizePathname(path), '/onboarding');
}

export function isWorkspacePath(path: string): boolean {
  const normalized = normalizePathname(path);
  return (
    matchesRoutePrefix(normalized, '/dashboard') ||
    matchesRoutePrefix(normalized, '/admin') ||
    matchesRoutePrefix(normalized, '/onboarding')
  );
}

export function isDashboardPathActive(pathname: string, dashboardHref: string): boolean {
  const normalizedPath = normalizePathname(pathname);
  const normalizedTarget = normalizePathname(dashboardHref);
  if (normalizedTarget === '/dashboard') {
    return normalizedPath === '/dashboard';
  }
  return matchesRoutePrefix(normalizedPath, normalizedTarget);
}

export function getUserInitials(fullName: string): string {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

export function getAccountMenuItems(
  user: RouteAuthUser,
  options: { isWorkspace: boolean },
): AccountMenuItem[] {
  const items: AccountMenuItem[] = [
    {
      id: 'dashboard',
      label: getDashboardLabel(user.role),
      to: getDashboardRoute(user.role),
    },
  ];

  if (user.role !== 'ADMIN' && !user.onboardingCompleted) {
    items.push({
      id: 'onboarding',
      label: 'Finish Setup',
      to: '/onboarding',
    });
  }

  if (options.isWorkspace) {
    items.push({
      id: 'marketplace',
      label: 'Public Marketplace',
      to: '/',
    });
  }

  return items;
}

export function canRoleAccessPath(role: UserRole, path: string): boolean {
  if (typeof path !== 'string') return false;
  const trimmed = path.trim();
  if (!trimmed || !trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('\\')) {
    return false;
  }

  let decodedPathname: string;
  try {
    const parsed = new URL(trimmed, DUMMY_ORIGIN);
    if (parsed.origin !== DUMMY_ORIGIN) return false;
    decodedPathname = decodeURIComponent(parsed.pathname);
  } catch {
    return false;
  }

  if (decodedPathname.includes('\\') || decodedPathname.startsWith('//')) {
    return false;
  }

  const normalized = normalizePathname(decodedPathname);

  if (matchesRoutePrefix(normalized, '/admin')) {
    return role === 'ADMIN';
  }
  if (matchesRoutePrefix(normalized, '/dashboard/driver')) {
    return role === 'DRIVER';
  }
  if (matchesRoutePrefix(normalized, '/dashboard/owner')) {
    return role === 'VEHICLE_OWNER';
  }
  if (matchesRoutePrefix(normalized, '/dashboard/bookings')) {
    return true;
  }
  if (matchesRoutePrefix(normalized, '/dashboard')) {
    return role === 'CUSTOMER';
  }
  if (matchesRoutePrefix(normalized, '/onboarding')) {
    return role !== 'ADMIN';
  }

  return true;
}

export function getSafeRedirect(
  raw: string | null | undefined,
  fallback: string,
  options?: SafeRedirectOptions,
): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_REDIRECT_LENGTH) return fallback;
  if (CONTROL_CHARS_RE.test(trimmed) || trimmed.includes('\\')) return fallback;
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return fallback;

  let parsed: URL;
  let decodedPathname: string;
  try {
    parsed = new URL(trimmed, DUMMY_ORIGIN);
    if (parsed.origin !== DUMMY_ORIGIN || parsed.username || parsed.password) {
      return fallback;
    }
    if (parsed.pathname.startsWith('//')) return fallback;
    decodedPathname = decodeURIComponent(parsed.pathname);
  } catch {
    return fallback;
  }

  if (
    CONTROL_CHARS_RE.test(decodedPathname) ||
    decodedPathname.includes('\\') ||
    decodedPathname.startsWith('//')
  ) {
    return fallback;
  }

  if (isAuthRoute(decodedPathname)) return fallback;
  if (!options?.allowOnboarding && isOnboardingRoute(decodedPathname)) return fallback;

  if (
    options?.disallowPath &&
    normalizePathname(decodedPathname) === normalizePathname(options.disallowPath)
  ) {
    return fallback;
  }

  if (options?.role && !canRoleAccessPath(options.role, decodedPathname)) {
    return fallback;
  }

  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

export function buildOnboardingUrl(redirectPath?: string | null, role?: UserRole): string {
  if (role === 'ADMIN') return getDashboardRoute('ADMIN');

  const safeTarget = getSafeRedirect(redirectPath, '', {
    role,
    allowOnboarding: false,
  });

  if (!safeTarget) return '/onboarding';
  if (role && safeTarget === getDashboardRoute(role)) return '/onboarding';

  return `/onboarding?redirect=${encodeURIComponent(safeTarget)}`;
}

export function buildLoginUrl(options?: LoginUrlOptions): string {
  const params = new URLSearchParams();

  if (options?.redirect) {
    let candidate = options.redirect;
    if (isOnboardingRoute(candidate)) {
      try {
        const parsed = new URL(candidate, DUMMY_ORIGIN);
        candidate = parsed.searchParams.get('redirect') ?? '';
      } catch {
        candidate = '';
      }
    }
    const safeRedirect = getSafeRedirect(candidate, '', { allowOnboarding: false });
    if (safeRedirect) {
      params.set('redirect', safeRedirect);
    }
  }

  if (options?.sessionExpired) {
    params.set('session', 'expired');
  }
  if (options?.deactivated) {
    params.set('deactivated', '1');
  }
  if (options?.authError) {
    params.set('authError', options.authError);
  }

  const query = params.toString();
  return query ? `/login?${query}` : '/login';
}

export function buildGoogleCallbackUrl(origin: string, redirectPath?: string | null): string {
  const cleanOrigin = origin.replace(/\/+$/, '');
  return `${cleanOrigin}${buildLoginUrl({ redirect: redirectPath })}`;
}

export function buildGoogleErrorCallbackUrl(origin: string, redirectPath?: string | null): string {
  const cleanOrigin = origin.replace(/\/+$/, '');
  return `${cleanOrigin}${buildLoginUrl({ redirect: redirectPath, authError: 'google' })}`;
}

export function getPostAuthRoute(user: RouteAuthUser, redirectPath?: string | null): string {
  if (user.role !== 'ADMIN' && !user.onboardingCompleted) {
    return buildOnboardingUrl(redirectPath, user.role);
  }

  return getSafeRedirect(redirectPath, getDashboardRoute(user.role), {
    role: user.role,
    allowOnboarding: false,
  });
}
