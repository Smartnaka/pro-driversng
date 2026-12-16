import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import {
  ChevronDown,
  ChevronRight,
  LayoutDashboard,
  LogOut,
  Menu,
  Shield,
  User,
  X,
} from 'lucide-react';
import { useAuth, type AppUser } from '../context/AuthContext';
import { getStatusLabel } from '../lib/format';
import { ProDriversLogo } from './ProDriversLogo';
import { Button, cn } from './ui';

const PRIMARY_NAV_LINKS = [
  { label: 'Hire a Driver', to: '/drivers' },
  { label: 'Rent a Car', to: '/cars' },
  { label: 'Book a Trip', to: '/book' },
] as const;

const PARTNER_REGISTER_PATH = '/register?role=DRIVER';

function getDashboardHref(role: AppUser['role']): string {
  switch (role) {
    case 'ADMIN':
      return '/admin';
    case 'DRIVER':
      return '/dashboard/driver';
    case 'VEHICLE_OWNER':
      return '/dashboard/owner';
    default:
      return '/dashboard';
  }
}

function getInitials(fullName: string): string {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

function isPathActive(pathname: string, targetPath: string): boolean {
  if (targetPath === '/') return pathname === '/';
  return pathname === targetPath || pathname.startsWith(`${targetPath}/`);
}

function UserAvatar({
  user,
  size = 'sm',
}: {
  user: Pick<AppUser, 'avatarUrl' | 'fullName'>;
  size?: 'sm' | 'md';
}) {
  const [imageError, setImageError] = useState(false);

  useEffect(() => {
    setImageError(false);
  }, [user.avatarUrl]);

  const sizeClass = size === 'sm' ? 'h-7 w-7 text-[11px]' : 'h-10 w-10 text-xs';
  const initials = getInitials(user.fullName);

  if (user.avatarUrl && !imageError) {
    return (
      <img
        src={user.avatarUrl}
        alt=""
        referrerPolicy="no-referrer"
        onError={() => setImageError(true)}
        className={cn(
          sizeClass,
          'shrink-0 rounded-full border border-[var(--pd-border)] object-cover object-top'
        )}
      />
    );
  }

  return (
    <span
      aria-hidden="true"
      className={cn(
        sizeClass,
        'inline-flex shrink-0 items-center justify-center rounded-full bg-[var(--pd-primary-soft)] font-display font-bold text-[var(--pd-primary)]'
      )}
    >
      {initials || <User className={size === 'sm' ? 'h-3.5 w-3.5' : 'h-4 w-4'} />}
    </span>
  );
}

export function Navbar() {
  const { user, loading, logout } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();

  const [mobileOpen, setMobileOpen] = useState(false);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [isScrolled, setIsScrolled] = useState(false);
  const [signingOut, setSigningOut] = useState(false);

  const accountMenuRef = useRef<HTMLDivElement>(null);
  const accountTriggerRef = useRef<HTMLButtonElement>(null);
  const mobileTriggerRef = useRef<HTMLButtonElement>(null);

  const dashboardHref = user ? getDashboardHref(user.role) : '/dashboard';
  const dashboardLabel = user?.role === 'ADMIN' ? 'Admin' : 'Dashboard';
  const DashboardIcon = user?.role === 'ADMIN' ? Shield : LayoutDashboard;
  const firstName = user?.fullName.trim().split(/\s+/)[0] || 'Account';

  const registerRole = new URLSearchParams(location.search)
    .get('role')
    ?.toUpperCase();
  const isPartnerRegisterActive =
    location.pathname === '/register' &&
    (registerRole === 'DRIVER' || registerRole === 'VEHICLE_OWNER');
  const isStandardRegisterActive =
    location.pathname === '/register' && !isPartnerRegisterActive;
  const isLoginActive = location.pathname === '/login';
  const isDashboardActive = Boolean(
    user && isPathActive(location.pathname, dashboardHref)
  );

  // Subtle elevation on scroll
  useEffect(() => {
    function handleScroll() {
      setIsScrolled(window.scrollY > 8);
    }
    handleScroll();
    window.addEventListener('scroll', handleScroll, { passive: true });
    return () => window.removeEventListener('scroll', handleScroll);
  }, []);

  // Close menus on route change
  useEffect(() => {
    setMobileOpen(false);
    setAccountMenuOpen(false);
  }, [location.pathname, location.search]);

  // Close account dropdown on outside pointer event
  useEffect(() => {
    if (!accountMenuOpen) return;
    function handlePointerDown(event: MouseEvent | TouchEvent) {
      if (
        accountMenuRef.current &&
        !accountMenuRef.current.contains(event.target as Node)
      ) {
        setAccountMenuOpen(false);
      }
    }
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('touchstart', handlePointerDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('touchstart', handlePointerDown);
    };
  }, [accountMenuOpen]);

  // Close active overlays on Escape
  useEffect(() => {
    if (!mobileOpen && !accountMenuOpen) return;
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      if (accountMenuOpen) {
        setAccountMenuOpen(false);
        accountTriggerRef.current?.focus();
      }
      if (mobileOpen) {
        setMobileOpen(false);
        mobileTriggerRef.current?.focus();
      }
    }
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [mobileOpen, accountMenuOpen]);

  // Lock body scroll while mobile drawer is open
  useEffect(() => {
    if (!mobileOpen) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, [mobileOpen]);

  // Close mobile drawer when switching to desktop viewport
  useEffect(() => {
    const mediaQuery = window.matchMedia('(min-width: 1024px)');
    function handleMediaChange(event: MediaQueryListEvent) {
      if (event.matches) {
        setMobileOpen(false);
      }
    }
    mediaQuery.addEventListener('change', handleMediaChange);
    return () => mediaQuery.removeEventListener('change', handleMediaChange);
  }, []);

  function closeMenus() {
    setMobileOpen(false);
    setAccountMenuOpen(false);
  }

  async function handleSignOut() {
    if (signingOut) return;
    setSigningOut(true);
    try {
      await logout();
      closeMenus();
      navigate('/');
    } finally {
      setSigningOut(false);
    }
  }

  const primaryCtaClasses =
    'inline-flex h-10 shrink-0 items-center justify-center gap-2 rounded-lg bg-[var(--pd-primary)] px-3.5 text-sm font-semibold text-white whitespace-nowrap shadow-[0_1px_2px_rgba(20,83,45,0.2)] transition-colors duration-150 hover:bg-[var(--pd-primary-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pd-primary)] focus-visible:ring-offset-2 motion-reduce:transition-none';

  const outlineLinkClasses =
    'inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-lg border border-[var(--pd-border-strong)] bg-[var(--pd-surface)] px-4 text-sm font-semibold text-[var(--pd-ink)] whitespace-nowrap transition-colors duration-150 hover:bg-[var(--pd-surface-muted)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pd-primary)] focus-visible:ring-offset-2 motion-reduce:transition-none';

  return (
    <>
      <header
        className={cn(
          'sticky top-0 z-40 border-b transition-[background-color,border-color,box-shadow] duration-200 motion-reduce:transition-none',
          mobileOpen
            ? 'border-[var(--pd-border)] bg-[var(--pd-surface)]'
            : isScrolled
              ? 'border-[var(--pd-border)] bg-[var(--pd-surface)]/92 shadow-[0_1px_3px_rgba(18,23,20,0.05)] backdrop-blur-md'
              : 'border-[var(--pd-border)]/80 bg-[var(--pd-surface)]/80 backdrop-blur-md'
        )}
      >
        <div className="mx-auto flex h-16 max-w-7xl items-center justify-between gap-4 px-4 sm:px-6 lg:grid lg:h-[72px] lg:grid-cols-[1fr_auto_1fr] lg:items-center lg:gap-4 lg:px-8 xl:gap-8">
          {/* Left: Brand logo */}
          <div className="flex items-center justify-start">
            <Link
              to="/"
              onClick={closeMenus}
              aria-label="ProDrivers home"
              className="inline-flex shrink-0 items-center rounded-lg py-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pd-primary)] focus-visible:ring-offset-2"
            >
              <ProDriversLogo />
            </Link>
          </div>

          {/* Center: Primary public links */}
          <nav
            aria-label="Main navigation"
            className="hidden lg:flex lg:items-center lg:justify-center lg:gap-6 xl:gap-9"
          >
            {PRIMARY_NAV_LINKS.map((item) => {
              const active = isPathActive(location.pathname, item.to);
              return (
                <Link
                  key={item.to}
                  to={item.to}
                  aria-current={active ? 'page' : undefined}
                  className={cn(
                    'relative inline-flex shrink-0 items-center rounded-sm py-2 text-sm whitespace-nowrap transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pd-primary)] focus-visible:ring-offset-4 motion-reduce:transition-none',
                    'after:absolute after:inset-x-0 after:bottom-0 after:h-[2px] after:origin-center after:rounded-full after:bg-[var(--pd-primary)] after:transition-[transform,opacity] after:duration-200 motion-reduce:after:transition-none',
                    active
                      ? 'font-semibold text-[var(--pd-ink)] after:scale-x-100 after:opacity-100'
                      : 'font-medium text-[var(--pd-ink-muted)] hover:text-[var(--pd-ink)] after:scale-x-0 after:opacity-0 hover:after:scale-x-100 hover:after:opacity-35'
                  )}
                >
                  {item.label}
                </Link>
              );
            })}
          </nav>

          {/* Right: Desktop actions & mobile menu trigger */}
          <div className="flex items-center justify-end gap-2">
            <div className="hidden lg:flex lg:items-center lg:justify-end">
              {loading && !user ? (
                <div
                  aria-hidden="true"
                  className="h-10 w-32 animate-pulse rounded-lg bg-[var(--pd-surface-muted)]"
                />
              ) : user ? (
                <div ref={accountMenuRef} className="relative">
                  <button
                    ref={accountTriggerRef}
                    type="button"
                    onClick={() => setAccountMenuOpen((prev) => !prev)}
                    aria-haspopup="menu"
                    aria-expanded={accountMenuOpen}
                    aria-controls="navbar-account-menu"
                    aria-label={`${firstName} account menu`}
                    className={cn(
                      'inline-flex h-10 shrink-0 cursor-pointer items-center gap-2 rounded-lg border pl-1.5 pr-2.5 text-sm whitespace-nowrap transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pd-primary)] focus-visible:ring-offset-2 motion-reduce:transition-none',
                      accountMenuOpen || isDashboardActive
                        ? 'border-[var(--pd-primary)]/35 bg-[var(--pd-primary-soft)]/70 text-[var(--pd-ink)]'
                        : 'border-[var(--pd-border)] bg-[var(--pd-surface)] text-[var(--pd-ink)] hover:border-[var(--pd-border-strong)] hover:bg-[var(--pd-surface-muted)]/70'
                    )}
                  >
                    <UserAvatar user={user} size="sm" />
                    <span className="max-w-[120px] truncate font-semibold">
                      {firstName}
                    </span>
                    <ChevronDown
                      aria-hidden="true"
                      className={cn(
                        'h-3.5 w-3.5 shrink-0 text-[var(--pd-ink-subtle)] transition-transform duration-150 motion-reduce:transition-none',
                        accountMenuOpen && 'rotate-180 text-[var(--pd-ink)]'
                      )}
                    />
                  </button>

                  {accountMenuOpen ? (
                    <div
                      id="navbar-account-menu"
                      role="menu"
                      aria-label="Account options"
                      className="absolute right-0 mt-2 w-60 origin-top-right rounded-xl border border-[var(--pd-border)] bg-[var(--pd-surface)] p-1.5 shadow-[0_12px_32px_-12px_rgba(18,23,20,0.18)]"
                    >
                      <div className="mb-1 border-b border-[var(--pd-border)] px-3 py-2.5">
                        <p className="truncate font-display text-sm font-semibold text-[var(--pd-ink)]">
                          {user.fullName}
                        </p>
                        <p className="mt-0.5 truncate text-xs text-[var(--pd-ink-muted)]">
                          {user.email}
                        </p>
                        <p className="mt-1 text-[11px] font-medium text-[var(--pd-primary)]">
                          {getStatusLabel(user.role)}
                        </p>
                      </div>

                      <Link
                        to={dashboardHref}
                        role="menuitem"
                        aria-current={isDashboardActive ? 'page' : undefined}
                        onClick={() => setAccountMenuOpen(false)}
                        className={cn(
                          'flex items-center gap-2.5 rounded-lg px-3 py-2.5 text-sm transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pd-primary)] motion-reduce:transition-none',
                          isDashboardActive
                            ? 'bg-[var(--pd-primary-soft)] font-semibold text-[var(--pd-primary)]'
                            : 'font-medium text-[var(--pd-ink)] hover:bg-[var(--pd-surface-muted)]'
                        )}
                      >
                        <DashboardIcon
                          aria-hidden="true"
                          className="h-4 w-4 shrink-0"
                        />
                        <span>{dashboardLabel}</span>
                      </Link>

                      <div
                        role="separator"
                        className="my-1 border-t border-[var(--pd-border)]"
                      />

                      <button
                        type="button"
                        role="menuitem"
                        onClick={handleSignOut}
                        disabled={signingOut}
                        className="flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-sm font-medium text-[var(--pd-ink-muted)] transition-colors duration-150 hover:bg-[var(--pd-surface-muted)] hover:text-[var(--pd-ink)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pd-primary)] disabled:pointer-events-none disabled:opacity-50 motion-reduce:transition-none"
                      >
                        <LogOut aria-hidden="true" className="h-4 w-4 shrink-0" />
                        <span>{signingOut ? 'Signing out...' : 'Sign out'}</span>
                      </button>
                    </div>
                  ) : null}
                </div>
              ) : (
                <div className="flex items-center">
                  <Link
                    to={PARTNER_REGISTER_PATH}
                    aria-current={isPartnerRegisterActive ? 'page' : undefined}
                    className={cn(
                      'inline-flex shrink-0 items-center rounded-lg px-2 py-2 text-sm whitespace-nowrap transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pd-primary)] focus-visible:ring-offset-2 motion-reduce:transition-none',
                      isPartnerRegisterActive
                        ? 'font-semibold text-[var(--pd-primary)]'
                        : 'font-medium text-[var(--pd-ink-muted)] hover:text-[var(--pd-ink)]'
                    )}
                  >
                    Become a Partner
                  </Link>

                  <span
                    aria-hidden="true"
                    className="mx-1.5 h-4 w-px shrink-0 bg-[var(--pd-border-strong)]/80 xl:mx-2.5"
                  />

                  <Link
                    to="/login"
                    aria-current={isLoginActive ? 'page' : undefined}
                    className={cn(
                      'inline-flex shrink-0 items-center rounded-lg px-2.5 py-2 text-sm whitespace-nowrap transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pd-primary)] focus-visible:ring-offset-2 xl:px-3 motion-reduce:transition-none',
                      isLoginActive
                        ? 'bg-[var(--pd-surface-muted)] font-semibold text-[var(--pd-ink)]'
                        : 'font-medium text-[var(--pd-ink)] hover:bg-[var(--pd-surface-muted)]'
                    )}
                  >
                    Sign in
                  </Link>

                  <Link
                    to="/register"
                    aria-current={isStandardRegisterActive ? 'page' : undefined}
                    className={cn(
                      primaryCtaClasses,
                      'ml-1.5 xl:ml-2 xl:px-4',
                      isStandardRegisterActive && 'bg-[var(--pd-primary-hover)]'
                    )}
                  >
                    Get Started
                  </Link>
                </div>
              )}
            </div>

            <button
              ref={mobileTriggerRef}
              type="button"
              onClick={() => setMobileOpen((prev) => !prev)}
              aria-label={
                mobileOpen ? 'Close navigation menu' : 'Open navigation menu'
              }
              aria-expanded={mobileOpen}
              aria-controls="mobile-navigation-drawer"
              className="inline-flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-[var(--pd-border)] bg-[var(--pd-surface)] text-[var(--pd-ink)] transition-colors duration-150 hover:border-[var(--pd-border-strong)] hover:bg-[var(--pd-surface-muted)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pd-primary)] focus-visible:ring-offset-2 lg:hidden motion-reduce:transition-none"
            >
              {mobileOpen ? (
                <X aria-hidden="true" className="h-5 w-5" />
              ) : (
                <Menu aria-hidden="true" className="h-5 w-5" />
              )}
            </button>
          </div>
        </div>
      </header>

      {/* Mobile navigation drawer rendered outside sticky blurred header to preserve fixed viewport positioning */}
      {mobileOpen ? (
        <div
          id="mobile-navigation-drawer"
          className="fixed inset-x-0 bottom-0 top-16 z-30 lg:hidden"
        >
          <div
            aria-hidden="true"
            onClick={() => setMobileOpen(false)}
            className="absolute inset-0 bg-[var(--pd-ink)]/25 backdrop-blur-[2px]"
          />

          <div className="relative z-10 max-h-full overflow-y-auto border-b border-[var(--pd-border)] bg-[var(--pd-surface)] px-4 pb-6 pt-3 shadow-[0_16px_36px_-12px_rgba(18,23,20,0.2)] sm:px-6">
            <nav aria-label="Mobile navigation" className="flex flex-col gap-1">
              {PRIMARY_NAV_LINKS.map((item) => {
                const active = isPathActive(location.pathname, item.to);
                return (
                  <Link
                    key={item.to}
                    to={item.to}
                    aria-current={active ? 'page' : undefined}
                    onClick={() => setMobileOpen(false)}
                    className={cn(
                      'flex min-h-[44px] items-center justify-between rounded-lg px-3.5 text-[15px] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pd-primary)] motion-reduce:transition-none',
                      active
                        ? 'bg-[var(--pd-primary-soft)] font-semibold text-[var(--pd-primary)]'
                        : 'font-medium text-[var(--pd-ink)] hover:bg-[var(--pd-surface-muted)]'
                    )}
                  >
                    <span>{item.label}</span>
                    <ChevronRight
                      aria-hidden="true"
                      className={cn(
                        'h-4 w-4 shrink-0',
                        active
                          ? 'text-[var(--pd-primary)]'
                          : 'text-[var(--pd-ink-subtle)]'
                      )}
                    />
                  </Link>
                );
              })}
            </nav>

            <div className="mt-4 border-t border-[var(--pd-border)] pt-4">
              {loading && !user ? (
                <div
                  aria-hidden="true"
                  className="h-11 w-full animate-pulse rounded-lg bg-[var(--pd-surface-muted)]"
                />
              ) : user ? (
                <div className="space-y-3">
                  <div className="flex items-center gap-3 rounded-xl border border-[var(--pd-border)] bg-[var(--pd-bg)] px-3.5 py-3">
                    <UserAvatar user={user} size="md" />
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-display text-sm font-semibold text-[var(--pd-ink)]">
                        {user.fullName}
                      </p>
                      <p className="truncate text-xs text-[var(--pd-ink-muted)]">
                        {user.email}
                      </p>
                      <p className="mt-0.5 text-[11px] font-medium text-[var(--pd-primary)]">
                        {getStatusLabel(user.role)}
                      </p>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                    <Link
                      to={dashboardHref}
                      aria-current={isDashboardActive ? 'page' : undefined}
                      onClick={() => setMobileOpen(false)}
                      className={cn(
                        primaryCtaClasses,
                        'min-h-[44px] w-full px-4'
                      )}
                    >
                      <DashboardIcon
                        aria-hidden="true"
                        className="h-4 w-4 shrink-0"
                      />
                      <span>{dashboardLabel}</span>
                    </Link>

                    <Button
                      type="button"
                      variant="outline"
                      size="md"
                      onClick={handleSignOut}
                      disabled={signingOut}
                      className="min-h-[44px] w-full"
                    >
                      <LogOut aria-hidden="true" className="h-4 w-4 shrink-0" />
                      <span>{signingOut ? 'Signing out...' : 'Sign out'}</span>
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="space-y-3">
                  <Link
                    to={PARTNER_REGISTER_PATH}
                    aria-current={isPartnerRegisterActive ? 'page' : undefined}
                    onClick={() => setMobileOpen(false)}
                    className={cn(
                      'flex min-h-[44px] items-center justify-between rounded-lg px-3.5 text-sm transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pd-primary)] motion-reduce:transition-none',
                      isPartnerRegisterActive
                        ? 'bg-[var(--pd-primary-soft)] font-semibold text-[var(--pd-primary)]'
                        : 'font-medium text-[var(--pd-ink-muted)] hover:bg-[var(--pd-surface-muted)] hover:text-[var(--pd-ink)]'
                    )}
                  >
                    <span>Become a Partner</span>
                    <ChevronRight
                      aria-hidden="true"
                      className={cn(
                        'h-4 w-4 shrink-0',
                        isPartnerRegisterActive
                          ? 'text-[var(--pd-primary)]'
                          : 'text-[var(--pd-ink-subtle)]'
                      )}
                    />
                  </Link>

                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                    <Link
                      to="/login"
                      aria-current={isLoginActive ? 'page' : undefined}
                      onClick={() => setMobileOpen(false)}
                      className={cn(
                        outlineLinkClasses,
                        isLoginActive && 'bg-[var(--pd-surface-muted)]'
                      )}
                    >
                      Sign in
                    </Link>
                    <Link
                      to="/register"
                      aria-current={
                        isStandardRegisterActive ? 'page' : undefined
                      }
                      onClick={() => setMobileOpen(false)}
                      className={cn(
                        primaryCtaClasses,
                        'min-h-[44px] w-full px-4',
                        isStandardRegisterActive && 'bg-[var(--pd-primary-hover)]'
                      )}
                    >
                      Get Started
                    </Link>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
