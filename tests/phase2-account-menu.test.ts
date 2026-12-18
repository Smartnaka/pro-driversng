import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  getAccountMenuItems,
  getDashboardLabel,
  getDashboardRoute,
  getRoleLabel,
  getUserInitials,
  isDashboardPathActive,
  isWorkspacePath,
} from '../src/lib/routes.ts';

function readRepoFile(relativePath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relativePath), 'utf8');
}

test('getDashboardLabel returns Admin Console for ADMIN and Dashboard for other roles', () => {
  assert.equal(getDashboardLabel('CUSTOMER'), 'Dashboard');
  assert.equal(getDashboardLabel('DRIVER'), 'Dashboard');
  assert.equal(getDashboardLabel('VEHICLE_OWNER'), 'Dashboard');
  assert.equal(getDashboardLabel('ADMIN'), 'Admin Console');
});

test('getRoleLabel and getDashboardRoute stay consistent for all four roles', () => {
  assert.equal(getDashboardRoute('CUSTOMER'), '/dashboard');
  assert.equal(getDashboardRoute('DRIVER'), '/dashboard/driver');
  assert.equal(getDashboardRoute('VEHICLE_OWNER'), '/dashboard/owner');
  assert.equal(getDashboardRoute('ADMIN'), '/admin');

  assert.equal(getRoleLabel('CUSTOMER'), 'Customer');
  assert.equal(getRoleLabel('DRIVER'), 'Driver');
  assert.equal(getRoleLabel('VEHICLE_OWNER'), 'Fleet Partner');
  assert.equal(getRoleLabel('ADMIN'), 'Operations Admin');
});

test('isWorkspacePath distinguishes dashboard/admin/onboarding routes from public routes', () => {
  for (const p of [
    '/dashboard',
    '/dashboard/',
    '/dashboard/driver',
    '/dashboard/owner',
    '/dashboard/bookings/42',
    '/admin',
    '/admin/users',
    '/onboarding',
    '/onboarding?redirect=%2Fbook',
  ]) {
    assert.equal(isWorkspacePath(p), true, `Expected workspace path: ${p}`);
  }

  for (const p of [
    '/',
    '/drivers',
    '/drivers/10',
    '/cars',
    '/cars/5',
    '/book',
    '/login',
    '/register',
    '/reset-password',
    '/dashboard-info',
  ]) {
    assert.equal(isWorkspacePath(p), false, `Expected non-workspace path: ${p}`);
  }
});

test('isDashboardPathActive matches exact /dashboard for customers and prefixes for sub-workspaces', () => {
  assert.equal(isDashboardPathActive('/dashboard', '/dashboard'), true);
  assert.equal(isDashboardPathActive('/dashboard/', '/dashboard'), true);
  assert.equal(isDashboardPathActive('/dashboard/bookings/42', '/dashboard'), false);
  assert.equal(isDashboardPathActive('/dashboard/driver', '/dashboard'), false);

  assert.equal(isDashboardPathActive('/dashboard/driver', '/dashboard/driver'), true);
  assert.equal(isDashboardPathActive('/dashboard/driver/trips', '/dashboard/driver'), true);
  assert.equal(isDashboardPathActive('/dashboard/owner', '/dashboard/owner'), true);
  assert.equal(isDashboardPathActive('/admin', '/admin'), true);
  assert.equal(isDashboardPathActive('/admin/audit', '/admin'), true);
  assert.equal(isDashboardPathActive('/', '/admin'), false);
});

test('getUserInitials handles multi-word, single-word, whitespace, and empty names', () => {
  assert.equal(getUserInitials('Ada Lovelace'), 'AL');
  assert.equal(getUserInitials('Chidi Nwosu Okafor'), 'CO');
  assert.equal(getUserInitials('Tunde'), 'TU');
  assert.equal(getUserInitials('  A  '), 'A');
  assert.equal(getUserInitials('   '), '');
});

test('getAccountMenuItems builds correct links for completed users on public pages', () => {
  assert.deepEqual(
    getAccountMenuItems({ role: 'CUSTOMER', onboardingCompleted: true }, { isWorkspace: false }),
    [{ id: 'dashboard', label: 'Dashboard', to: '/dashboard' }],
  );
  assert.deepEqual(
    getAccountMenuItems({ role: 'DRIVER', onboardingCompleted: true }, { isWorkspace: false }),
    [{ id: 'dashboard', label: 'Dashboard', to: '/dashboard/driver' }],
  );
  assert.deepEqual(
    getAccountMenuItems({ role: 'VEHICLE_OWNER', onboardingCompleted: true }, { isWorkspace: false }),
    [{ id: 'dashboard', label: 'Dashboard', to: '/dashboard/owner' }],
  );
  assert.deepEqual(
    getAccountMenuItems({ role: 'ADMIN', onboardingCompleted: true }, { isWorkspace: false }),
    [{ id: 'dashboard', label: 'Admin Console', to: '/admin' }],
  );
});

test('getAccountMenuItems shows Finish Setup only for incomplete non-admins', () => {
  for (const role of ['CUSTOMER', 'DRIVER', 'VEHICLE_OWNER'] as const) {
    const items = getAccountMenuItems({ role, onboardingCompleted: false }, { isWorkspace: false });
    assert.deepEqual(
      items.map((i) => ({ id: i.id, label: i.label, to: i.to })),
      [
        { id: 'dashboard', label: 'Dashboard', to: getDashboardRoute(role) },
        { id: 'onboarding', label: 'Finish Setup', to: '/onboarding' },
      ],
    );
  }

  // Null/undefined onboardingCompleted is treated as incomplete for non-admins
  const nullItems = getAccountMenuItems(
    { role: 'DRIVER', onboardingCompleted: null },
    { isWorkspace: false },
  );
  assert.equal(nullItems.some((i) => i.id === 'onboarding'), true);

  // Admin never sees Finish Setup regardless of onboardingCompleted flag
  for (const flag of [false, null, undefined, true] as const) {
    const adminItems = getAccountMenuItems(
      { role: 'ADMIN', onboardingCompleted: flag },
      { isWorkspace: false },
    );
    assert.equal(adminItems.some((i) => i.id === 'onboarding'), false);
    assert.equal(adminItems[0].label, 'Admin Console');
  }
});

test('getAccountMenuItems includes Public Marketplace link inside workspaces only', () => {
  const customerWorkspace = getAccountMenuItems(
    { role: 'CUSTOMER', onboardingCompleted: true },
    { isWorkspace: true },
  );
  assert.deepEqual(customerWorkspace, [
    { id: 'dashboard', label: 'Dashboard', to: '/dashboard' },
    { id: 'marketplace', label: 'Public Marketplace', to: '/' },
  ]);

  const driverOnboardingWorkspace = getAccountMenuItems(
    { role: 'DRIVER', onboardingCompleted: false },
    { isWorkspace: true },
  );
  assert.deepEqual(driverOnboardingWorkspace, [
    { id: 'dashboard', label: 'Dashboard', to: '/dashboard/driver' },
    { id: 'onboarding', label: 'Finish Setup', to: '/onboarding' },
    { id: 'marketplace', label: 'Public Marketplace', to: '/' },
  ]);

  const adminWorkspace = getAccountMenuItems(
    { role: 'ADMIN', onboardingCompleted: false },
    { isWorkspace: true },
  );
  assert.deepEqual(adminWorkspace, [
    { id: 'dashboard', label: 'Admin Console', to: '/admin' },
    { id: 'marketplace', label: 'Public Marketplace', to: '/' },
  ]);
});

test('AccountMenu component contract covers accessibility, design tokens, and logout flow', () => {
  const src = readRepoFile('src/components/AccountMenu.tsx');

  // Shared helpers reused instead of duplicating role/route mappings
  assert.match(src, /from '\.\.\/lib\/routes'/);
  assert.match(src, /getAccountMenuItems/);
  assert.match(src, /getDashboardRoute/);
  assert.match(src, /getRoleLabel/);
  assert.match(src, /getUserInitials/);
  assert.doesNotMatch(src, /const DASHBOARD_ROUTES/);
  assert.doesNotMatch(src, /const ROLE_LABELS/);

  // Accessibility attributes and keyboard/pointer dismissal
  assert.match(src, /useId\(/);
  assert.match(src, /aria-haspopup="menu"/);
  assert.match(src, /aria-expanded=\{open\}/);
  assert.match(src, /aria-controls=/);
  assert.match(src, /role="menu"/);
  assert.match(src, /role="menuitem"/);
  assert.match(src, /role="separator"/);
  assert.match(src, /event\.key !== 'Escape'/);
  assert.match(src, /triggerRef\.current\?\.focus\(\)/);
  assert.match(src, /addEventListener\('mousedown'/);
  assert.match(src, /addEventListener\('touchstart'/);
  assert.match(src, /location\.pathname,\s*location\.search/);
  assert.match(src, /min-h-\[44px\]/);

  // Public design tokens & avatar safety
  assert.match(src, /--pd-primary/);
  assert.match(src, /--pd-surface/);
  assert.match(src, /--pd-border/);
  assert.match(src, /referrerPolicy="no-referrer"/);
  assert.match(src, /onError=\{\(\) => setImageError\(true\)\}/);

  // Logout guards and navigation to /
  assert.match(src, /if \(isSigningOut\) return;/);
  assert.match(src, /disabled=\{isSigningOut\}/);
  assert.match(src, /Signing out\.\.\./);
  assert.match(src, /navigate\('\/',\s*\{\s*replace:\s*true\s*\}\)/);
});

test('Navbar and DashboardShell share AccountMenu without duplicated account dropdowns', () => {
  const navbarSrc = readRepoFile('src/components/Navbar.tsx');
  assert.match(navbarSrc, /import \{ AccountMenu \} from '\.\/AccountMenu';/);
  assert.match(navbarSrc, /<AccountMenu\s*\/>/);
  assert.match(navbarSrc, /<AccountMenu[\s\S]*layout="inline"/);
  assert.doesNotMatch(navbarSrc, /role="menu"/);
  assert.doesNotMatch(navbarSrc, /function UserAvatar/);
  assert.doesNotMatch(navbarSrc, /function getInitials/);
  assert.doesNotMatch(navbarSrc, /accountMenuOpen/);
  assert.doesNotMatch(navbarSrc, /\blogout\s*\(/);
  assert.doesNotMatch(navbarSrc, /\bLogOut\b/);
  assert.doesNotMatch(navbarSrc, /Sign [Oo]ut/);

  const shellSrc = readRepoFile('src/components/DashboardShell.tsx');
  assert.match(shellSrc, /import \{ AccountMenu \} from '\.\/AccountMenu';/);
  assert.match(shellSrc, /<AccountMenu[\s\S]*isWorkspace[\s\S]*hideNameOnMobile/);
  assert.doesNotMatch(shellSrc, /role="menu"/);
  assert.doesNotMatch(shellSrc, /profileOpen/);
  assert.doesNotMatch(shellSrc, /profileRef/);
  assert.doesNotMatch(shellSrc, /Dashboard Overview/);
  assert.doesNotMatch(shellSrc, /Setup Checklist/);
  assert.doesNotMatch(shellSrc, /\blogout\s*\(/);
  assert.doesNotMatch(shellSrc, /\bisSigningOut\b/);
  assert.doesNotMatch(shellSrc, /\bhandleSignOut\b/);
  assert.doesNotMatch(shellSrc, /\bLogOut\b/);
  assert.doesNotMatch(shellSrc, /Sign [Oo]ut/);
  assert.match(shellSrc, /!user\.onboardingCompleted/);

  // AuthContext logout remains protected against concurrent calls and errors
  const authSrc = readRepoFile('src/context/AuthContext.tsx');
  assert.match(authSrc, /isSigningOutRef\.current/);
  assert.match(authSrc, /await authClient\.signOut\(\)/);
  assert.match(authSrc, /options\?\.onSignedOut\?\.\(\)/);
  assert.doesNotMatch(authSrc, /localStorage|sessionStorage|firebase/i);
});
