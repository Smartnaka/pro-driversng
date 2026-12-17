import React from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { Footer } from './components/Footer';
import { Navbar } from './components/Navbar';
import {
  OnboardingRoute,
  PublicOnlyRoute,
  RequireAuthRoute,
  RequireOnboardingRoute,
  RequireRoleRoute,
} from './components/routing/RouteGuards';
import { AuthProvider } from './context/AuthContext';
import { ToastProvider } from './context/ToastContext';
import { AdminDashboard } from './pages/AdminDashboard';
import { BookingDetailsPage } from './pages/BookingDetailsPage';
import { BookingPage } from './pages/BookingPage';
import { CarDetailsPage } from './pages/CarDetailsPage';
import { CarsPage } from './pages/CarsPage';
import { CustomerDashboard } from './pages/CustomerDashboard';
import { DriverDashboard } from './pages/DriverDashboard';
import { DriverProfilePage } from './pages/DriverProfilePage';
import { DriversPage } from './pages/DriversPage';
import { HomePage } from './pages/HomePage';
import { LoginPage } from './pages/LoginPage';
import { OnboardingPage } from './pages/OnboardingPage';
import { OwnerDashboard } from './pages/OwnerDashboard';
import { RegisterPage } from './pages/RegisterPage';
import { ResetPasswordPage } from './pages/ResetPasswordPage';

function AppRoutes() {
  const { pathname } = useLocation();
  const isWorkspaceRoute =
    pathname.startsWith('/dashboard/bookings') ||
    pathname.startsWith('/dashboard/driver') ||
    pathname.startsWith('/dashboard/owner') ||
    pathname.startsWith('/admin') ||
    pathname.startsWith('/onboarding');

  const showFooter = pathname === '/';

  return (
    <div className="flex min-h-screen flex-col bg-[var(--pd-bg)] text-[var(--pd-ink)]">
      {!isWorkspaceRoute ? <Navbar /> : null}
      <main className="flex-1">
        <Routes>
          <Route path="/" element={<HomePage />} />
          <Route path="/drivers" element={<DriversPage />} />
          <Route path="/drivers/:id" element={<DriverProfilePage />} />
          <Route path="/cars" element={<CarsPage />} />
          <Route path="/cars/:id" element={<CarDetailsPage />} />
          <Route path="/book" element={<BookingPage />} />
          <Route
            path="/login"
            element={
              <PublicOnlyRoute>
                <LoginPage />
              </PublicOnlyRoute>
            }
          />
          <Route
            path="/register"
            element={
              <PublicOnlyRoute>
                <RegisterPage />
              </PublicOnlyRoute>
            }
          />
          <Route path="/reset-password" element={<ResetPasswordPage />} />
          <Route
            path="/onboarding"
            element={
              <OnboardingRoute>
                <OnboardingPage />
              </OnboardingRoute>
            }
          />
          <Route
            path="/dashboard"
            element={
              <RequireAuthRoute>
                <RequireOnboardingRoute>
                  <RequireRoleRoute allowedRoles={['CUSTOMER']}>
                    <CustomerDashboard />
                  </RequireRoleRoute>
                </RequireOnboardingRoute>
              </RequireAuthRoute>
            }
          />
          <Route
            path="/dashboard/bookings/:id"
            element={
              <RequireAuthRoute>
                <RequireOnboardingRoute>
                  <BookingDetailsPage />
                </RequireOnboardingRoute>
              </RequireAuthRoute>
            }
          />
          <Route
            path="/dashboard/driver"
            element={
              <RequireAuthRoute>
                <RequireOnboardingRoute>
                  <RequireRoleRoute allowedRoles={['DRIVER']}>
                    <DriverDashboard />
                  </RequireRoleRoute>
                </RequireOnboardingRoute>
              </RequireAuthRoute>
            }
          />
          <Route
            path="/dashboard/owner"
            element={
              <RequireAuthRoute>
                <RequireOnboardingRoute>
                  <RequireRoleRoute allowedRoles={['VEHICLE_OWNER']}>
                    <OwnerDashboard />
                  </RequireRoleRoute>
                </RequireOnboardingRoute>
              </RequireAuthRoute>
            }
          />
          <Route
            path="/admin"
            element={
              <RequireAuthRoute>
                <RequireOnboardingRoute>
                  <RequireRoleRoute allowedRoles={['ADMIN']}>
                    <AdminDashboard />
                  </RequireRoleRoute>
                </RequireOnboardingRoute>
              </RequireAuthRoute>
            }
          />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </main>
      {showFooter ? <Footer /> : null}
    </div>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <ToastProvider>
        <AuthProvider>
          <AppRoutes />
        </AuthProvider>
      </ToastProvider>
    </BrowserRouter>
  );
}
