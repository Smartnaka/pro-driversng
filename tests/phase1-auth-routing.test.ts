import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildGoogleCallbackUrl,
  buildGoogleErrorCallbackUrl,
  buildLoginUrl,
  buildOnboardingUrl,
  canRoleAccessPath,
  getDashboardRoute,
  getPostAuthRoute,
  getRoleLabel,
  getSafeRedirect,
  isAuthRoute,
  isOnboardingRoute,
} from '../src/lib/routes';

const ROOT = process.cwd();

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

test('getDashboardRoute and getRoleLabel return canonical values for all roles', () => {
  assert.equal(getDashboardRoute('CUSTOMER'), '/dashboard');
  assert.equal(getDashboardRoute('DRIVER'), '/dashboard/driver');
  assert.equal(getDashboardRoute('VEHICLE_OWNER'), '/dashboard/owner');
  assert.equal(getDashboardRoute('ADMIN'), '/admin');

  assert.equal(getRoleLabel('CUSTOMER'), 'Customer');
  assert.equal(getRoleLabel('DRIVER'), 'Driver');
  assert.equal(getRoleLabel('VEHICLE_OWNER'), 'Fleet Partner');
  assert.equal(getRoleLabel('ADMIN'), 'Operations Admin');
});

test('canRoleAccessPath enforces dashboard, admin, onboarding, booking, and public rules', () => {
  // Customer
  assert.equal(canRoleAccessPath('CUSTOMER', '/dashboard'), true);
  assert.equal(canRoleAccessPath('CUSTOMER', '/dashboard/bookings/42'), true);
  assert.equal(canRoleAccessPath('CUSTOMER', '/onboarding'), true);
  assert.equal(canRoleAccessPath('CUSTOMER', '/drivers'), true);
  assert.equal(canRoleAccessPath('CUSTOMER', '/book?driverId=5'), true);
  assert.equal(canRoleAccessPath('CUSTOMER', '/dashboard/driver'), false);
  assert.equal(canRoleAccessPath('CUSTOMER', '/dashboard/owner'), false);
  assert.equal(canRoleAccessPath('CUSTOMER', '/admin'), false);

  // Driver
  assert.equal(canRoleAccessPath('DRIVER', '/dashboard/driver'), true);
  assert.equal(canRoleAccessPath('DRIVER', '/dashboard/bookings/42'), true);
  assert.equal(canRoleAccessPath('DRIVER', '/onboarding'), true);
  assert.equal(canRoleAccessPath('DRIVER', '/dashboard'), false);
  assert.equal(canRoleAccessPath('DRIVER', '/dashboard/owner'), false);
  assert.equal(canRoleAccessPath('DRIVER', '/admin'), false);

  // Vehicle Owner
  assert.equal(canRoleAccessPath('VEHICLE_OWNER', '/dashboard/owner'), true);
  assert.equal(canRoleAccessPath('VEHICLE_OWNER', '/dashboard/bookings/99'), true);
  assert.equal(canRoleAccessPath('VEHICLE_OWNER', '/onboarding'), true);
  assert.equal(canRoleAccessPath('VEHICLE_OWNER', '/dashboard'), false);
  assert.equal(canRoleAccessPath('VEHICLE_OWNER', '/dashboard/driver'), false);
  assert.equal(canRoleAccessPath('VEHICLE_OWNER', '/admin'), false);

  // Admin
  assert.equal(canRoleAccessPath('ADMIN', '/admin'), true);
  assert.equal(canRoleAccessPath('ADMIN', '/ADMIN/users'), true);
  assert.equal(canRoleAccessPath('ADMIN', '/dashboard/bookings/7'), true);
  assert.equal(canRoleAccessPath('ADMIN', '/dashboard'), false);
  assert.equal(canRoleAccessPath('ADMIN', '/dashboard/driver'), false);
  assert.equal(canRoleAccessPath('ADMIN', '/dashboard/owner'), false);
  assert.equal(canRoleAccessPath('ADMIN', '/onboarding'), false);

  // Malformed / external
  assert.equal(canRoleAccessPath('ADMIN', 'https://evil.com/admin'), false);
  assert.equal(canRoleAccessPath('CUSTOMER', '//evil.com'), false);
  assert.equal(canRoleAccessPath('CUSTOMER', '/\\evil.com'), false);
});

test('getSafeRedirect rejects external, protocol-relative, backslash, encoded, control-char, auth, and loop URLs', () => {
  const malicious = [
    '',
    '   ',
    null,
    undefined,
    'https://evil.com',
    'http://evil.com/dashboard',
    '//evil.com',
    '//evil.com/dashboard',
    '///evil.com',
    '/\\evil.com',
    '\\evil.com',
    '/%5cevil.com',
    '/%5Cevil.com',
    '/%2fevil.com',
    '/%2Fevil.com',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'dashboard',
    '/dashboard\r\nSet-Cookie: a=b',
    '/dashboard\u0000',
    '/%E0%A4%A', // malformed URI encoding
    `/${'a'.repeat(2100)}`,
    '/login',
    '/login?redirect=/dashboard',
    '/LOGIN',
    '/register',
    '/register?role=DRIVER',
    '/reset-password',
    '/reset-password?token=abc',
    '/onboarding',
    '/onboarding?redirect=/dashboard',
  ];

  for (const input of malicious) {
    assert.equal(
      getSafeRedirect(input, '/dashboard'),
      '/dashboard',
      `Expected ${JSON.stringify(input)} to be rejected`,
    );
  }

  assert.equal(isAuthRoute('/login'), true);
  assert.equal(isAuthRoute('/register?role=DRIVER'), true);
  assert.equal(isAuthRoute('/reset-password/confirm'), true);
  assert.equal(isAuthRoute('/dashboard'), false);
  assert.equal(isOnboardingRoute('/onboarding?redirect=/book'), true);
  assert.equal(isOnboardingRoute('/dashboard'), false);
});

test('getSafeRedirect preserves valid internal paths with query parameters and checks role & disallowPath', () => {
  assert.equal(
    getSafeRedirect('/book?driverId=12&mode=daily#summary', '/dashboard'),
    '/book?driverId=12&mode=daily#summary',
  );
  assert.equal(
    getSafeRedirect('/dashboard/bookings/42?tab=receipt', '/dashboard', { role: 'DRIVER' }),
    '/dashboard/bookings/42?tab=receipt',
  );
  assert.equal(
    getSafeRedirect('/admin?tab=users', '/dashboard', { role: 'CUSTOMER' }),
    '/dashboard',
  );
  assert.equal(
    getSafeRedirect('/dashboard?tab=trips', '/dashboard/driver', { role: 'DRIVER' }),
    '/dashboard/driver',
  );
  assert.equal(
    getSafeRedirect('/dashboard/driver', '/dashboard', { role: 'CUSTOMER' }),
    '/dashboard',
  );
  assert.equal(
    getSafeRedirect('/dashboard', '/dashboard/owner', {
      role: 'VEHICLE_OWNER',
    }),
    '/dashboard/owner',
  );
  assert.equal(
    getSafeRedirect('/book', '/dashboard', { disallowPath: '/book' }),
    '/dashboard',
  );
});

test('getPostAuthRoute enforces onboarding BEFORE redirectPath for non-admins and never sends admins to onboarding', () => {
  // New / incomplete customer, driver, owner
  assert.equal(
    getPostAuthRoute({ role: 'CUSTOMER', onboardingCompleted: false }),
    '/onboarding',
  );
  assert.equal(
    getPostAuthRoute({ role: 'DRIVER', onboardingCompleted: false }),
    '/onboarding',
  );
  assert.equal(
    getPostAuthRoute({ role: 'VEHICLE_OWNER', onboardingCompleted: false }),
    '/onboarding',
  );

  // Incomplete user with valid redirect -> /onboarding?redirect=...
  assert.equal(
    getPostAuthRoute({ role: 'CUSTOMER', onboardingCompleted: false }, '/book?driverId=9'),
    '/onboarding?redirect=%2Fbook%3FdriverId%3D9',
  );
  assert.equal(
    getPostAuthRoute(
      { role: 'DRIVER', onboardingCompleted: false },
      '/dashboard/driver?tab=requests',
    ),
    '/onboarding?redirect=%2Fdashboard%2Fdriver%3Ftab%3Drequests',
  );

  // Incomplete user with bare default dashboard redirect omits redundant redirect query
  assert.equal(
    getPostAuthRoute({ role: 'CUSTOMER', onboardingCompleted: false }, '/dashboard'),
    '/onboarding',
  );

  // Incomplete user with wrong-role or malicious redirect drops redirect safely
  assert.equal(
    getPostAuthRoute({ role: 'CUSTOMER', onboardingCompleted: false }, '/admin'),
    '/onboarding',
  );
  assert.equal(
    getPostAuthRoute({ role: 'DRIVER', onboardingCompleted: false }, '/dashboard'),
    '/onboarding',
  );
  assert.equal(
    getPostAuthRoute({ role: 'CUSTOMER', onboardingCompleted: false }, 'https://evil.com'),
    '/onboarding',
  );
  assert.equal(
    getPostAuthRoute({ role: 'CUSTOMER', onboardingCompleted: false }, '//evil.com'),
    '/onboarding',
  );

  // Admin is never sent to onboarding even when onboardingCompleted is false
  assert.equal(
    getPostAuthRoute({ role: 'ADMIN', onboardingCompleted: false }),
    '/admin',
  );
  assert.equal(
    getPostAuthRoute({ role: 'ADMIN', onboardingCompleted: false }, '/dashboard/bookings/55'),
    '/dashboard/bookings/55',
  );
  assert.equal(
    getPostAuthRoute({ role: 'ADMIN', onboardingCompleted: false }, '/dashboard'),
    '/admin',
  );
  assert.equal(buildOnboardingUrl('/admin', 'ADMIN'), '/admin');

  // Completed users route to preserved valid destination or their own role dashboard
  assert.equal(
    getPostAuthRoute({ role: 'CUSTOMER', onboardingCompleted: true }),
    '/dashboard',
  );
  assert.equal(
    getPostAuthRoute({ role: 'DRIVER', onboardingCompleted: true }),
    '/dashboard/driver',
  );
  assert.equal(
    getPostAuthRoute({ role: 'VEHICLE_OWNER', onboardingCompleted: true }),
    '/dashboard/owner',
  );
  assert.equal(
    getPostAuthRoute({ role: 'ADMIN', onboardingCompleted: true }),
    '/admin',
  );
  assert.equal(
    getPostAuthRoute({ role: 'CUSTOMER', onboardingCompleted: true }, '/cars/14?days=3'),
    '/cars/14?days=3',
  );
  assert.equal(
    getPostAuthRoute({ role: 'CUSTOMER', onboardingCompleted: true }, '/dashboard/owner'),
    '/dashboard',
  );
  assert.equal(
    getPostAuthRoute({ role: 'DRIVER', onboardingCompleted: true }, '/admin'),
    '/dashboard/driver',
  );
  assert.equal(
    getPostAuthRoute({ role: 'CUSTOMER', onboardingCompleted: true }, '/login'),
    '/dashboard',
  );
});

test('buildLoginUrl unwraps onboarding redirect and encodes flags cleanly', () => {
  assert.equal(buildLoginUrl(), '/login');
  assert.equal(
    buildLoginUrl({ redirect: '/dashboard/bookings/11?tab=receipt', sessionExpired: true }),
    '/login?redirect=%2Fdashboard%2Fbookings%2F11%3Ftab%3Dreceipt&session=expired',
  );
  assert.equal(
    buildLoginUrl({ redirect: '/onboarding?redirect=%2Fbook%3FcarId%3D3' }),
    '/login?redirect=%2Fbook%3FcarId%3D3',
  );
  assert.equal(buildLoginUrl({ redirect: '/onboarding' }), '/login');
  assert.equal(buildLoginUrl({ redirect: '//evil.com', deactivated: true }), '/login?deactivated=1');
});

test('Google OAuth callback URLs always route through /login and drop unsafe or partnerRole targets', () => {
  const origin = 'https://pro-driversng.vercel.app/';

  assert.equal(
    buildGoogleCallbackUrl(origin),
    'https://pro-driversng.vercel.app/login',
  );
  assert.equal(
    buildGoogleCallbackUrl(origin, '/dashboard?tab=trips'),
    'https://pro-driversng.vercel.app/login?redirect=%2Fdashboard%3Ftab%3Dtrips',
  );
  assert.equal(
    buildGoogleCallbackUrl(origin, '//evil.com'),
    'https://pro-driversng.vercel.app/login',
  );
  assert.equal(
    buildGoogleCallbackUrl(origin, 'https://evil.com/phish'),
    'https://pro-driversng.vercel.app/login',
  );
  assert.equal(
    buildGoogleCallbackUrl(origin, '/onboarding?partnerRole=DRIVER'),
    'https://pro-driversng.vercel.app/login',
  );
  assert.equal(
    buildGoogleErrorCallbackUrl(origin, '/book?driverId=4'),
    'https://pro-driversng.vercel.app/login?redirect=%2Fbook%3FdriverId%3D4&authError=google',
  );
});

test('Phase 1 server & client security contracts hold', () => {
  const betterAuthSrc = readRepoFile('src/server/better-auth.ts');
  assert.match(
    betterAuthSrc,
    /onboardingCompleted:\s*\{[\s\S]*?input:\s*false/,
    'better-auth.ts must disallow client input for onboardingCompleted',
  );
  assert.match(
    betterAuthSrc,
    /onboardingCompleted:\s*resolvedRole\s*===\s*'ADMIN'/,
    'better-auth.ts must force onboardingCompleted to false for non-admin signups',
  );
  assert.match(
    betterAuthSrc,
    /requestedRole\s*===\s*'ADMIN'/,
    'better-auth.ts must continue rejecting ADMIN during public signup',
  );

  const authCtxSrc = readRepoFile('src/context/AuthContext.tsx');
  assert.doesNotMatch(authCtxSrc, /signOut\(\)\.catch\(/, 'signOut must not swallow errors');
  assert.doesNotMatch(
    authCtxSrc,
    /revokeSessions\(\)\.catch\(/,
    'revokeSessions must not swallow errors',
  );
  assert.doesNotMatch(
    authCtxSrc,
    /\/api\/(?:driver|owner)\/profile[\s\S]*?\.catch\(\(\)\s*=>\s*undefined\)/,
    'initial driver/owner profile updates must not swallow errors',
  );
  assert.doesNotMatch(
    authCtxSrc,
    /partnerRole=/,
    'Google OAuth callback must not append partnerRole auto-promotion query parameter',
  );
  assert.doesNotMatch(authCtxSrc, /localStorage|sessionStorage|firebase/i);
  assert.match(authCtxSrc, /isSigningOut/);
  assert.match(authCtxSrc, /authStatus/);

  const onboardingSrc = readRepoFile('src/pages/OnboardingPage.tsx');
  assert.doesNotMatch(
    onboardingSrc,
    /\/api\/account\/partner-role/,
    'OnboardingPage must not automatically invoke POST /api/account/partner-role',
  );
  assert.match(onboardingSrc, /navigate\(safeTarget,\s*\{\s*replace:\s*true\s*\}\)/);

  const dashboardShellSrc = readRepoFile('src/components/DashboardShell.tsx');
  assert.doesNotMatch(
    dashboardShellSrc,
    /navigate\('\/login'\)/,
    'DashboardShell must not redirect to /login on sign-out',
  );
  assert.doesNotMatch(
    dashboardShellSrc,
    /\blogout\s*\(/,
    'DashboardShell should delegate sign-out exclusively to AccountMenu',
  );
  const accountMenuSrc = readRepoFile('src/components/AccountMenu.tsx');
  assert.match(accountMenuSrc, /navigate\('\/',\s*\{\s*replace:\s*true\s*\}\)/);

  const loginSrc = readRepoFile('src/pages/LoginPage.tsx');
  assert.doesNotMatch(
    loginSrc,
    /export function getPostAuthRoute/,
    'LoginPage must not export a duplicate getPostAuthRoute helper',
  );

  const appSrc = readRepoFile('src/App.tsx');
  assert.doesNotMatch(appSrc, /function ProtectedRoute/);
  assert.match(appSrc, /<PublicOnlyRoute>/);
  assert.match(appSrc, /<OnboardingRoute>/);
  assert.match(appSrc, /<RequireRoleRoute allowedRoles=\{\['CUSTOMER'\]\}>/);
  assert.match(appSrc, /<RequireRoleRoute allowedRoles=\{\['DRIVER'\]\}>/);
  assert.match(appSrc, /<RequireRoleRoute allowedRoles=\{\['VEHICLE_OWNER'\]\}>/);
  assert.match(appSrc, /<RequireRoleRoute allowedRoles=\{\['ADMIN'\]\}>/);
});
