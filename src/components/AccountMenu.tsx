import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import {
  ChevronDown,
  ChevronRight,
  LayoutDashboard,
  LogOut,
  Shield,
  Sparkles,
  Store,
  User,
} from 'lucide-react';
import { useAuth, type AppUser } from '../context/AuthContext';
import {
  getAccountMenuItems,
  getDashboardRoute,
  getRoleLabel,
  getUserInitials,
  isDashboardPathActive,
  isOnboardingRoute,
  isWorkspacePath,
  type AccountMenuItem,
} from '../lib/routes';
import { cn } from './ui';

export interface AccountMenuProps {
  layout?: 'dropdown' | 'inline';
  isWorkspace?: boolean;
  hideNameOnMobile?: boolean;
  onAction?: () => void;
  onOpenChange?: (open: boolean) => void;
  className?: string;
}

function AccountAvatar({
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
  const initials = getUserInitials(user.fullName);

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

function getMenuItemIcon(
  item: AccountMenuItem,
  role: AppUser['role']
): React.ComponentType<{ className?: string; 'aria-hidden'?: boolean }> {
  if (item.id === 'dashboard') {
    return role === 'ADMIN' ? Shield : LayoutDashboard;
  }
  if (item.id === 'onboarding') {
    return Sparkles;
  }
  return Store;
}

function isMenuItemActive(pathname: string, item: AccountMenuItem): boolean {
  if (item.id === 'dashboard') {
    return isDashboardPathActive(pathname, item.to);
  }
  if (item.id === 'onboarding') {
    return isOnboardingRoute(pathname);
  }
  return pathname === '/';
}

export function AccountMenu({
  layout = 'dropdown',
  isWorkspace,
  hideNameOnMobile = false,
  onAction,
  onOpenChange,
  className,
}: AccountMenuProps) {
  const { user, isSigningOut, logout } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const menuId = useId();

  const [open, setOpen] = useState(false);
  const openRef = useRef(false);
  const onOpenChangeRef = useRef(onOpenChange);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const pendingFocusRef = useRef<'first' | 'last' | null>(null);

  useEffect(() => {
    onOpenChangeRef.current = onOpenChange;
  }, [onOpenChange]);

  const setMenuOpen = useCallback((next: boolean) => {
    if (openRef.current === next) return;
    openRef.current = next;
    setOpen(next);
    onOpenChangeRef.current?.(next);
  }, []);

  // Close dropdown automatically after route navigation
  useEffect(() => {
    if (layout !== 'dropdown') return;
    setMenuOpen(false);
  }, [layout, location.pathname, location.search, setMenuOpen]);

  // Focus first/last item when opened via keyboard ArrowDown/ArrowUp
  useEffect(() => {
    if (layout !== 'dropdown' || !open || !pendingFocusRef.current) return;
    const target = pendingFocusRef.current;
    pendingFocusRef.current = null;
    const items = menuRef.current?.querySelectorAll<HTMLElement>(
      '[role="menuitem"]:not([disabled])'
    );
    if (!items || items.length === 0) return;
    if (target === 'last') {
      items[items.length - 1].focus();
    } else {
      items[0].focus();
    }
  }, [layout, open]);

  // Close dropdown on outside pointer/touch event
  useEffect(() => {
    if (layout !== 'dropdown' || !open) return;

    function handlePointerDown(event: MouseEvent | TouchEvent) {
      if (
        containerRef.current &&
        !containerRef.current.contains(event.target as Node)
      ) {
        setMenuOpen(false);
      }
    }

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('touchstart', handlePointerDown, { passive: true });
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('touchstart', handlePointerDown);
    };
  }, [layout, open, setMenuOpen]);

  // Close dropdown on Escape and return focus to trigger
  useEffect(() => {
    if (layout !== 'dropdown' || !open) return;

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setMenuOpen(false);
      triggerRef.current?.focus();
    }

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [layout, open, setMenuOpen]);

  if (!user) return null;

  const currentUser = user;
  const workspaceActive = isWorkspace ?? isWorkspacePath(location.pathname);
  const dashboardHref = getDashboardRoute(currentUser.role);
  const roleLabel = getRoleLabel(currentUser.role);
  const menuItems = getAccountMenuItems(currentUser, {
    isWorkspace: workspaceActive,
  });
  const firstName = currentUser.fullName.trim().split(/\s+/)[0] || 'Account';
  const isTriggerActive =
    open ||
    isDashboardPathActive(location.pathname, dashboardHref) ||
    isOnboardingRoute(location.pathname);

  function handleNavigateClick() {
    setMenuOpen(false);
    onAction?.();
  }

  async function handleSignOut() {
    if (isSigningOut) return;
    try {
      await logout({
        onSignedOut: () => {
          setMenuOpen(false);
          onAction?.();
          navigate('/', { replace: true });
        },
      });
    } catch {
      // AuthContext displays an error toast and preserves the current session on failure.
    }
  }

  function handleTriggerKeyDown(event: React.KeyboardEvent<HTMLButtonElement>) {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      pendingFocusRef.current = 'first';
      setMenuOpen(true);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      pendingFocusRef.current = 'last';
      setMenuOpen(true);
    }
  }

  function handleMenuKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Tab') {
      setMenuOpen(false);
      return;
    }

    if (
      event.key !== 'ArrowDown' &&
      event.key !== 'ArrowUp' &&
      event.key !== 'Home' &&
      event.key !== 'End'
    ) {
      return;
    }

    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLElement>(
        '[role="menuitem"]:not([disabled])'
      ) ?? []
    );
    if (items.length === 0) return;

    event.preventDefault();
    const currentIndex = items.indexOf(document.activeElement as HTMLElement);

    if (event.key === 'Home') {
      items[0].focus();
    } else if (event.key === 'End') {
      items[items.length - 1].focus();
    } else if (event.key === 'ArrowDown') {
      const nextIndex = currentIndex >= 0 ? (currentIndex + 1) % items.length : 0;
      items[nextIndex].focus();
    } else if (event.key === 'ArrowUp') {
      const prevIndex =
        currentIndex > 0 ? currentIndex - 1 : items.length - 1;
      items[prevIndex].focus();
    }
  }

  if (layout === 'inline') {
    return (
      <div className={cn('space-y-3', className)}>
        <div className="flex items-center gap-3 rounded-xl border border-[var(--pd-border)] bg-[var(--pd-bg)] px-3.5 py-3">
          <AccountAvatar user={currentUser} size="md" />
          <div className="min-w-0 flex-1">
            <p className="truncate font-display text-sm font-semibold text-[var(--pd-ink)]">
              {currentUser.fullName}
            </p>
            <p className="truncate text-xs text-[var(--pd-ink-muted)]">
              {currentUser.email}
            </p>
            <p className="mt-0.5 text-[11px] font-medium text-[var(--pd-primary)]">
              {roleLabel}
            </p>
          </div>
        </div>

        <nav aria-label="Account options" className="flex flex-col gap-1">
          {menuItems.map((item) => {
            const Icon = getMenuItemIcon(item, currentUser.role);
            const active = isMenuItemActive(location.pathname, item);
            return (
              <Link
                key={item.id}
                to={item.to}
                aria-current={active ? 'page' : undefined}
                onClick={handleNavigateClick}
                className={cn(
                  'flex min-h-[44px] items-center justify-between gap-2.5 rounded-lg px-3.5 text-sm transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pd-primary)] motion-reduce:transition-none',
                  active
                    ? 'bg-[var(--pd-primary-soft)] font-semibold text-[var(--pd-primary)]'
                    : 'font-medium text-[var(--pd-ink)] hover:bg-[var(--pd-surface-muted)]'
                )}
              >
                <span className="flex min-w-0 items-center gap-2.5">
                  <Icon
                    aria-hidden={true}
                    className={cn(
                      'h-4 w-4 shrink-0',
                      !active &&
                        item.id === 'onboarding' &&
                        'text-[var(--pd-primary)]'
                    )}
                  />
                  <span className="truncate">{item.label}</span>
                </span>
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

        <div className="border-t border-[var(--pd-border)] pt-2">
          <button
            type="button"
            onClick={handleSignOut}
            disabled={isSigningOut}
            className="flex min-h-[44px] w-full cursor-pointer items-center justify-center gap-2 rounded-lg border border-[var(--pd-border-strong)] bg-[var(--pd-surface)] px-4 text-sm font-semibold text-[var(--pd-ink)] transition-colors duration-150 hover:bg-[var(--pd-surface-muted)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pd-primary)] focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 motion-reduce:transition-none"
          >
            <LogOut aria-hidden="true" className="h-4 w-4 shrink-0" />
            <span>{isSigningOut ? 'Signing out...' : 'Sign out'}</span>
          </button>
        </div>
      </div>
    );
  }

  return (
    <div ref={containerRef} className={cn('relative', className)}>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setMenuOpen(!open)}
        onKeyDown={handleTriggerKeyDown}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={`${firstName} account menu`}
        className={cn(
          'inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center gap-2 rounded-lg border pl-1.5 pr-2.5 text-sm whitespace-nowrap transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pd-primary)] focus-visible:ring-offset-2 lg:h-10 lg:min-h-[40px] lg:min-w-0 motion-reduce:transition-none',
          isTriggerActive
            ? 'border-[var(--pd-primary)]/35 bg-[var(--pd-primary-soft)]/70 text-[var(--pd-ink)]'
            : 'border-[var(--pd-border)] bg-[var(--pd-surface)] text-[var(--pd-ink)] hover:border-[var(--pd-border-strong)] hover:bg-[var(--pd-surface-muted)]/70'
        )}
      >
        <AccountAvatar user={currentUser} size="sm" />
        <span
          className={cn(
            'max-w-[120px] truncate font-semibold',
            hideNameOnMobile && 'hidden md:inline'
          )}
        >
          {firstName}
        </span>
        <ChevronDown
          aria-hidden="true"
          className={cn(
            'h-3.5 w-3.5 shrink-0 text-[var(--pd-ink-subtle)] transition-transform duration-150 motion-reduce:transition-none',
            open && 'rotate-180 text-[var(--pd-ink)]'
          )}
        />
      </button>

      {open ? (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-label="Account options"
          aria-orientation="vertical"
          onKeyDown={handleMenuKeyDown}
          className="absolute right-0 z-50 mt-2 w-64 max-w-[calc(100vw-2rem)] origin-top-right rounded-xl border border-[var(--pd-border)] bg-[var(--pd-surface)] p-1.5 shadow-[0_12px_32px_-12px_rgba(18,23,20,0.18)]"
        >
          <div className="mb-1 border-b border-[var(--pd-border)] px-3 py-2.5">
            <p className="truncate font-display text-sm font-semibold text-[var(--pd-ink)]">
              {currentUser.fullName}
            </p>
            <p className="mt-0.5 truncate text-xs text-[var(--pd-ink-muted)]">
              {currentUser.email}
            </p>
            <p className="mt-1 text-[11px] font-medium text-[var(--pd-primary)]">
              {roleLabel}
            </p>
          </div>

          <div className="flex flex-col gap-0.5">
            {menuItems.map((item) => {
              const Icon = getMenuItemIcon(item, currentUser.role);
              const active = isMenuItemActive(location.pathname, item);
              return (
                <Link
                  key={item.id}
                  to={item.to}
                  role="menuitem"
                  aria-current={active ? 'page' : undefined}
                  onClick={handleNavigateClick}
                  className={cn(
                    'flex min-h-[44px] items-center gap-2.5 rounded-lg px-3 py-2 text-sm transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--pd-primary)] sm:min-h-[40px] motion-reduce:transition-none',
                    active
                      ? 'bg-[var(--pd-primary-soft)] font-semibold text-[var(--pd-primary)]'
                      : 'font-medium text-[var(--pd-ink)] hover:bg-[var(--pd-surface-muted)]'
                  )}
                >
                  <Icon
                    aria-hidden={true}
                    className={cn(
                      'h-4 w-4 shrink-0',
                      !active &&
                        item.id === 'onboarding' &&
                        'text-[var(--pd-primary)]'
                    )}
                  />
                  <span className="truncate">{item.label}</span>
                </Link>
              );
            })}
          </div>

          <div
            role="separator"
            className="my-1 border-t border-[var(--pd-border)]"
          />

          <button
            type="button"
            role="menuitem"
            onClick={handleSignOut}
            disabled={isSigningOut}
            className="flex min-h-[44px] w-full cursor-pointer items-center gap-2.5 rounded-lg px-3 py-2 text-left text-sm font-medium text-[var(--pd-ink-muted)] transition-colors duration-150 hover:bg-[var(--pd-surface-muted)] hover:text-[var(--pd-ink)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--pd-primary)] disabled:pointer-events-none disabled:opacity-50 sm:min-h-[40px] motion-reduce:transition-none"
          >
            <LogOut aria-hidden="true" className="h-4 w-4 shrink-0" />
            <span>{isSigningOut ? 'Signing out...' : 'Sign out'}</span>
          </button>
        </div>
      ) : null}
    </div>
  );
}
