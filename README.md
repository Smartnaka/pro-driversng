# ProDrivers — Production Operations Manual & Developer Documentation

**Tagline:** Your journey. Our professionals.  
**Initial Market:** Lagos, Nigeria (`NGN` / ₦)

ProDrivers is a full-stack mobility marketplace connecting customers with LASDRI/FRSC-verified professional drivers and inspected rental vehicles across Victoria Island, Ikoyi, Lekki, Ikeja, and Lagos Mainland.

---

## Table of Contents

1. [Architecture Overview](#1-architecture-overview)
2. [Complete Environment-Variable Reference](#2-complete-environment-variable-reference)
3. [Authentication Architecture](#3-authentication-architecture)
4. [API Request & Response Examples](#4-api-request--response-examples)
5. [Database Migration Workflow](#5-database-migration-workflow)
6. [Payment Lifecycle](#6-payment-lifecycle)
7. [Refund Lifecycle](#7-refund-lifecycle)
8. [Backup and Restore Procedures](#8-backup-and-restore-procedures)
9. [Production Deployment Instructions](#9-production-deployment-instructions)
10. [Incident Response Procedures](#10-incident-response-procedures)

---

## 1. Architecture Overview

| Layer | Technology | Entry / Key Files |
| --- | --- | --- |
| **Frontend** | React 19, TypeScript, Tailwind CSS v4, React Router v7, Lucide Icons | `src/App.tsx`, `src/context/AuthContext.tsx`, `src/lib/api.ts` |
| **Backend API** | Express 4 (Node.js ESM TypeScript via `tsx`) | `server.ts`, `src/server/app.ts`, `src/server/better-auth.ts`, `src/server/auth.ts`, `src/server/routes/account.routes.ts` |
| **Database & ORM** | Neon PostgreSQL via `pg` Pool + Drizzle ORM / Drizzle Kit | `src/db/index.ts`, `src/db/schema.ts`, `src/db/drizzle.config.ts`, `src/server/payment-repository.ts` |
| **Authentication** | Better Auth (`better-auth`) Email/Password & Google OAuth + HTTP-only Cookies | `src/lib/auth-client.ts`, `src/server/better-auth.ts`, `src/server/mailer.ts` |
| **Payments & Refunds** | Paystack REST API (`/transaction/*`, `/refund`) + HMAC-SHA512 webhook | `src/server/paystack.ts`, `src/server/payment-lifecycle.ts`, `src/server/routes/payment.routes.ts` |
| **Static Assets & Maps** | Vite 8 bundle + `vite.config.ts` `src/assets` copy + Google Maps Embed | `vite.config.ts`, `/api/config` |

### Key Frontend Routes

- `/` — Marketplace landing page with Lagos search
- `/signin`, `/signup`, `/onboarding` — Authentication & role-aware onboarding
- `/drivers` & `/drivers/:id` — Verified driver directory and profile view
- `/cars` & `/cars/:id` — Approved vehicle directory and rental details
- `/book` — Multi-step booking wizard with server-side quote & conflict locking
- `/dashboard` & `/dashboard/bookings/:id` — Customer bookings, payments, cancellations, disputes & reviews
- `/dashboard/driver` — Driver verification documents, rates, availability blocks & trip execution
- `/dashboard/owner` — Fleet registration, image management, maintenance blocks & rental approvals
- `/admin` — Operations console (driver verification, vehicle approvals, disputes, user management, commission settings)

---

## 2. Complete Environment-Variable Reference

All configuration variables referenced in `server.ts`, `src/db/index.ts`, `src/db/drizzle.config.ts`, `src/server/auth.ts`, and `.env.example`:

| Variable | Scope | Required in Prod? | Default / Fallback | Sensitivity | Purpose & Operational Notes |
| --- | --- | --- | --- | --- | --- |
| `PORT` | Server | Optional | `3000` | Public | TCP port Express binds on (`0.0.0.0:PORT`). |
| `NODE_ENV` | Server | **Yes** (`production`) | `undefined` (dev mode) | Public | In non-production, Express mounts Vite dev middleware. In `production`, Express serves API routes (and static files when `dist/` is built). |
| `FRONTEND_URL` | Server | **Yes** | `APP_URL` | Public | Canonical Vercel frontend origin (`https://pro-driversng.vercel.app`) for CORS, Better Auth `trustedOrigins`, and Paystack checkout callbacks. |
| `CORS_ALLOWED_ORIGINS` | Server | **Yes** | `FRONTEND_URL` | Public | Comma-separated allowed browser origins (`https://pro-driversng.vercel.app`). |
| `APP_URL` / `BACKEND_URL` | Server | **Yes** | `https://prodriversng-api.onrender.com` | Public | Canonical Render backend API origin. |
| `VITE_API_BASE_URL` | Frontend (Vercel) | **Yes** (cross-origin) | `""` (same-origin dev) | Public | Build-time Vite env var pointing frontend requests & Better Auth client to `https://prodriversng-api.onrender.com`. |
| `DATABASE_URL` | Server & CLI | **Yes** | `SQL_HOST` fallback | Secret | Neon PostgreSQL connection string (`postgresql://...?sslmode=require`). |
| `PG_SSL` | Server & CLI | Optional | Auto-detected | Public | Optional SSL override (`require`, `no-verify`, or `false`). |
| `BETTER_AUTH_SECRET` | Server | **Critical (Yes, >= 32 chars)** | Ephemeral dev secret | Secret | Signing & encryption key for Better Auth session cookies and OAuth state (`src/server/better-auth.ts`). **Startup fails in `NODE_ENV=production` if unset or < 32 chars.** |
| `BETTER_AUTH_URL` | Server | **Yes** | `BACKEND_URL` | Public | Canonical backend URL for Better Auth OAuth callbacks (`https://prodriversng-api.onrender.com`). |
| `GOOGLE_CLIENT_ID` | Server | **Yes** (for Google Sign-In) | `""` | Public | Google OAuth 2.0 client ID. Redirect URI: `<BETTER_AUTH_URL>/api/auth/callback/google`. |
| `GOOGLE_CLIENT_SECRET` | Server | **Yes** (for Google Sign-In) | `""` | Secret | Google OAuth 2.0 client secret. |
| `ADMIN_EMAILS` | Server | Optional | `""` | Internal | Comma-separated allowlist of verified email addresses granted `ADMIN` role automatically. Replaces legacy hardcoded admin emails. |
| `ADMIN_BOOTSTRAP_ENABLED` | Server | Optional | `true` (until used) | Internal | Set to `"false"` to hard-disable `POST /api/account/admin-bootstrap`. |
| `ADMIN_BOOTSTRAP_EMAILS` | Server | Optional | `ADMIN_EMAILS` | Internal | Approved email allowlist permitted to run `POST /api/account/admin-bootstrap`. |
| `ADMIN_BOOTSTRAP_TOKEN` | Server | Optional | `""` | Secret | Minimum 32-character token verified via SHA-256 `crypto.timingSafeEqual` by `POST /api/account/admin-bootstrap`. |
| `SEED_ADMIN_EMAIL` | Seed CLI | Optional (non-prod only) | `admin@demo.prodrivers.ng` | Internal | Demo-only admin email (`@demo.prodrivers.ng` or `.demo.ng`) inserted only by `seed:development` / opted-in `seed:preview`. |
| `VERCEL_ENV` | Server / Seed CLI | Platform-set on Vercel | `undefined` | Public | Vercel deployment environment (`production`, `preview`, `development`). |
| `ALLOW_PREVIEW_DEMO_SEED` | Seed CLI | Optional (Preview only) | `""` | Internal | Must be `"true"` to permit `npm run seed:preview` when `VERCEL_ENV=preview`. |
| `SEED_TARGET_DB_NAME` | Seed CLI | Required for preview/remote | `""` | Internal | Must match target DB name when seeding preview or non-local databases. |
| `PAYSTACK_SECRET_KEY` | Server | **Yes** (Required in `production`) | Unset (Dev-only `SANDBOX_UNCONFIGURED`) | Secret | Paystack secret key (`sk_live_...` or `sk_test_...`). |
| `PAYSTACK_PUBLIC_KEY` | Server -> Client | Optional | `""` | Public | Exposed via `GET /api/config` (`paystackPublicKey`). |
| `EMAIL_FROM` | Server | Recommended | `no-reply@prodrivers.ng` | Public | Sender address used for outbound password reset emails (`src/server/mailer.ts`). |
| `RESEND_API_KEY` | Server | **Yes** (or Webhook/SMTP) | Unset | Secret | Resend HTTPS API key for password reset email delivery (`https://api.resend.com/emails`). |
| `EMAIL_WEBHOOK_URL` | Server | Alternative to Resend/SMTP | Unset | Internal | Outbound HTTPS webhook endpoint for delivering password reset emails (`type: "password_reset"`). |
| `EMAIL_WEBHOOK_TOKEN` | Server | Optional | Unset | Secret | Bearer token sent in `Authorization` header when `EMAIL_WEBHOOK_URL` is configured. |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_SECURE` / `SMTP_USER` / `SMTP_PASS` | Server | Alternative to Resend/Webhook | `587` / `false` | Internal/Secret | SMTP relay settings for password reset delivery. |
| `VITE_GOOGLE_MAPS_API_KEY` | Client / Server | Optional | `""` | Public (HTTP-referrer restricted) | Embedded by Vite for Lagos route/pickup map embeds. |

---

## 3. Authentication Architecture

ProDrivers implements **Better Auth (`better-auth`)** backed by **Neon PostgreSQL (Drizzle adapter)** in `src/server/better-auth.ts`, `src/server/auth.ts`, and `src/lib/auth-client.ts` (`better-auth/react`).

### 3.1 Session Cookies & Transport Security

- **HTTP-Only Cookie Sessions Only:** Better Auth issues database-backed session cookies (`better-auth.session_token` in local dev, `__Secure-better-auth.session_token` in production). Tokens are **never** stored in `localStorage` or `sessionStorage`.
- **Cross-Origin Vercel ↔ Render Cookies:** Production sets `httpOnly: true`, `secure: true`, and `sameSite: 'none'` with strict CORS + `trustedOrigins` (`https://pro-driversng.vercel.app`, `https://prodriversng-api.onrender.com`). All browser requests in `src/lib/api.ts` and `authClient` include `credentials: 'include'`.
- **Express Integration:** `toNodeHandler(auth)` is mounted at `/api/auth/*` **before** `express.json()` in `src/server/app.ts`.

### 3.2 Authentication & Account Flows

#### Flow A: Email / Password (`POST /api/auth/sign-up/email`, `POST /api/auth/sign-in/email`)
1. **Registration (`POST /api/auth/sign-up/email`)**:
   - Accepts `email`, `password` (>= 8 chars), `name`, and self-selectable `role` (`CUSTOMER`, `DRIVER`, `VEHICLE_OWNER`).
   - `hooks.before` and `databaseHooks.user.create.before` explicitly reject `role: 'ADMIN'` with `403 FORBIDDEN`.
   - `databaseHooks.user.create.after` automatically creates `driver_profiles` (`PENDING`) or `vehicle_owners` (`PENDING`) and a welcome notification.
2. **Sign-In (`POST /api/auth/sign-in/email`) & Sign-Out (`POST /api/auth/sign-out`)**:
   - Verified via Better Auth credential accounts (`account.providerId = 'credential'`).
   - `databaseHooks.session.create.before` blocks deactivated (`isActive === false`) accounts and production demo-admin logins.

#### Flow B: Google OAuth (`POST /api/auth/sign-in/social` -> `/api/auth/callback/google`)
1. Client calls `authClient.signIn.social({ provider: 'google', callbackURL, errorCallbackURL })`.
2. Google redirects back to `<BETTER_AUTH_URL>/api/auth/callback/google`, sets the HTTP-only session cookie, and redirects to `/onboarding` or the requested page.
3. For partner onboarding via Google, `/onboarding?partnerRole=DRIVER|VEHICLE_OWNER` calls `POST /api/account/partner-role` to upgrade a `CUSTOMER` account and provision its partner record.
4. **Administrator Provisioning:** No hardcoded admin email exists in source. A user is granted `ADMIN` only via verified `ADMIN_EMAILS` or single-use `POST /api/account/admin-bootstrap` with `ADMIN_BOOTSTRAP_TOKEN` + `ADMIN_BOOTSTRAP_EMAILS`.

#### Flow C: Password Reset & Account Management
- **Forgot / Reset Password:** Better Auth `POST /api/auth/request-password-reset` and `POST /api/auth/reset-password` generate 15-minute reset tokens, revoke all active sessions on reset (`revokeSessionsOnPasswordReset: true`), and send reset links via `EnvMailTransport` (`RESEND_API_KEY`, `EMAIL_WEBHOOK_URL`, or `SMTP_HOST`).
- **Account Routes (`/api/account/*`):**
  - `GET /api/account/me` & `PATCH /api/account/me` — Read and update profile, pickup defaults, onboarding flag, and notification preferences.
  - `POST /api/account/partner-role` — Upgrade a `CUSTOMER` to `DRIVER` or `VEHICLE_OWNER` (blocks `ADMIN`).
  - `POST /api/account/set-password` — Set an initial credential password for Google OAuth accounts via `auth.api.setPassword`.
  - `POST /api/account/deactivate` — Verifies current password (for credential accounts via `better-auth/crypto` `verifyPassword`), sets `isActive = false`, revokes all sessions, and clears session cookies (`ADMIN` accounts cannot self-deactivate).

### 3.3 Authorization, Partner Verification & Identity Document Guardrails

- **Middleware:** `requireAuth` populates `req.authUser`; `requireRole(...roles)` enforces `CUSTOMER | DRIVER | VEHICLE_OWNER | ADMIN` (`403` on mismatch).
- **Owner & Driver Verification Enforcement:** Both `driver_profiles` and `vehicle_owners` start in `verificationStatus = 'PENDING'`. Public listings (`GET /api/cars`, `GET /api/cars/:id`), booking creation (`createTransactionalBooking`), partner acceptance (`POST /api/owner/bookings/:id/decision`, `POST /api/driver/bookings/:id/decision`), and admin vehicle approval (`POST /api/admin/vehicles/:id/approve`) enforce `verificationStatus === 'VERIFIED'` for the partner.
- **Identity Document Protection (`src/server/identity-docs.ts`):**
  - Uploads (`POST /api/driver/documents`) accept only PNG, JPEG, WEBP, or PDF `data:` payloads `<= 650 KB` whose decoded binary magic bytes match their declared MIME type (external `https://` URLs and active scripts/HTML/SVG are rejected).
  - Listing responses (`/api/driver/me`, `/api/admin/overview`, `/api/driver/documents`) strip raw `fileUrl` payloads and return only `maskedDocumentNumber` + `hasFile`.
  - Binary files are streamed exclusively through `GET /api/driver-documents/:id/file` (`requireAuth`, restricted to `ADMIN` or owning driver `userId`) with `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and `Content-Security-Policy: default-src 'none'; sandbox`.
- **Resource Ownership & PII Redaction:** `GET /api/bookings/:id` permits only `ADMIN`, `booking.customerId`, assigned `driver.userId`, or assigned vehicle's `owner.userId`. Partner views redact `customerEmail` and mask `customerPhone` until confirmed.

---

## 4. API Request & Response Examples

Base URL: `https://<host>` (local dev: `http://localhost:3000`). All JSON bodies require `Content-Type: application/json`.

### 4.1 Health & Public Config

```bash
curl -s http://localhost:3000/api/health
```
```json
{
  "status": "ok",
  "service": "prodrivers-api"
}
```

```bash
curl -s http://localhost:3000/api/config
```
```json
{
  "paystackConfigured": true,
  "paystackPublicKey": "pk_test_...",
  "mapsApiKeyConfigured": true,
  "commissionRatePct": 10,
  "currency": "NGN"
}
```

### 4.2 Authentication & Account

**Register (`POST /api/auth/sign-up/email`)**
```bash
curl -c cookies.txt -X POST http://localhost:3000/api/auth/sign-up/email \
  -H "Content-Type: application/json" \
  -d '{
    "email": "adaeze@example.ng",
    "password": "StrongPassword!2026",
    "name": "Adaeze Okafor",
    "phone": "+2348090001122",
    "role": "CUSTOMER"
  }'
```
Response (`200 OK`, sets HTTP-only `better-auth.session_token` cookie):
```json
{
  "token": "...",
  "user": {
    "id": "11",
    "email": "adaeze@example.ng",
    "name": "Adaeze Okafor",
    "role": "CUSTOMER",
    "emailVerified": false
  }
}
```

**Sign-In (`POST /api/auth/sign-in/email`) & Account Hydration (`GET /api/account/me`)**
```bash
curl -b cookies.txt -c cookies.txt -X POST http://localhost:3000/api/auth/sign-in/email \
  -H "Content-Type: application/json" \
  -d '{"email":"adaeze@example.ng","password":"StrongPassword!2026"}'

curl -b cookies.txt http://localhost:3000/api/account/me
```

### 4.3 Discovery & Server-Side Quote

**List Verified Drivers (`GET /api/drivers`)**
```bash
curl "http://localhost:3000/api/drivers?location=Victoria%20Island&availability=AVAILABLE&minExp=5"
```

**Calculate Booking Quote (`POST /api/pricing/quote`)**
```bash
curl -X POST http://localhost:3000/api/pricing/quote \
  -H "Content-Type: application/json" \
  -d '{
    "driverId": 1,
    "vehicleId": 2,
    "serviceType": "CORPORATE",
    "rentalOption": "CHAUFFEUR",
    "durationUnit": "DAILY",
    "durationCount": 2
  }'
```
Response (`200 OK`):
```json
{
  "quote": {
    "driverFeeNgn": 56000,
    "vehicleFeeNgn": 270000,
    "serviceSurchargeNgn": 0,
    "subtotalNgn": 326000,
    "commissionRatePct": 10,
    "platformFeeNgn": 32600,
    "totalAmountNgn": 358600,
    "breakdown": [
      { "label": "Professional Driver (Chinedu Okafor · 2 daily)", "amountNgn": 56000 },
      { "label": "Vehicle Rental (2023 Mercedes-Benz E300 AMG Line · 2 daily)", "amountNgn": 270000 },
      { "label": "ProDrivers Platform Service & Protection (10%)", "amountNgn": 32600 }
    ]
  }
}
```
*Note: Service surcharges applied automatically by `src/server/pricing.ts`: `AIRPORT_TRANSFER` (+₦8,000), `INTERCITY` (+₦15,000), `EVENT` (+₦10,000). Vehicle rentals reject `HOURLY` duration (`400`).*

### 4.4 Booking Creation & Conflict Prevention

**Create Booking (`POST /api/bookings`)**
```bash
curl -X POST http://localhost:3000/api/bookings \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "driverId": 1,
    "vehicleId": 2,
    "serviceType": "CHAUFFEUR_CAR",
    "rentalOption": "CHAUFFEUR",
    "durationUnit": "DAILY",
    "durationCount": 2,
    "startDateIso": "2026-12-20T09:00:00.000Z",
    "pickupLocation": "Eko Hotel & Suites, Victoria Island",
    "destination": "Ikoyi Links Road",
    "customerName": "Adaeze Okafor",
    "customerPhone": "+2348090001122",
    "customerEmail": "adaeze@example.ng"
  }'
```
Response (`201 Created`):
```json
{
  "booking": {
    "id": 15,
    "bookingCode": "PD-A3F91C",
    "status": "AWAITING_PAYMENT",
    "driverDecision": "PENDING",
    "ownerDecision": "PENDING",
    "subtotalNgn": 326000,
    "platformFeeNgn": 32600,
    "totalAmountNgn": 358600
  },
  "quote": { "...": "..." }
}
```
Conflict Response (`409 Conflict`):
```json
{
  "error": "Selected driver already has an overlapping booking during this window."
}
```

### 4.5 Payments

**Initialize Payment (`POST /api/payments/initialize`)**
```bash
curl -X POST http://localhost:3000/api/payments/initialize \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"bookingId": 15}'
```
Response (`200 OK`, Paystack configured):
```json
{
  "mode": "PAYSTACK_LIVE_TEST",
  "reference": "PSK_PD-A3F91C_8D12AB",
  "authorizationUrl": "https://checkout.paystack.com/...",
  "accessCode": "access_...",
  "amountNgn": 358600
}
```

**Verify Payment (`POST /api/payments/verify`)**
```bash
curl -X POST http://localhost:3000/api/payments/verify \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"reference": "PSK_PD-A3F91C_8D12AB"}'
```
Response (`200 OK`):
```json
{
  "payment": { "id": 9, "reference": "PSK_PD-A3F91C_8D12AB", "status": "PAID", "channel": "card" },
  "booking": { "id": 15, "bookingCode": "PD-A3F91C", "status": "CONFIRMED" },
  "alreadyProcessed": false
}
```

### 4.6 Cancellation, Partner Decisions & Admin Operations

| Action | Endpoint | Payload | Result / Status |
| --- | --- | --- | --- |
| Customer Cancel | `POST /api/bookings/:id/cancel` | `{}` | `CANCELLED` (unpaid) or executes Paystack `/refund` -> `REFUNDED` (if paid) |
| Open Dispute | `POST /api/bookings/:id/dispute` | `{"reason":"Driver delayed 45 mins"}` | Sets `disputeStatus: "OPEN"` |
| Driver Accept/Reject | `POST /api/driver/bookings/:id/decision` | `{"decision":"ACCEPTED"}` | `ACCEPTED` (verified driver + conflict-checked) or `REJECTED` (`CANCELLED` unpaid / Paystack refund if paid) |
| Driver Trip Progress | `POST /api/driver/bookings/:id/status` | `{"status":"IN_PROGRESS"}` | `CONFIRMED -> IN_PROGRESS -> COMPLETED` |
| Driver Document Scan | `GET /api/driver-documents/:id/file` | — | Streams authorized PNG/JPEG/WEBP/PDF binary (`ADMIN` or owning driver only; `no-store`, `nosniff`, `sandbox`) |
| Owner Profile Update | `PATCH /api/owner/profile` | `{"companyName":"...","location":"...","contactPhone":"..."}` | Updates fleet partner profile |
| Owner Accept/Reject | `POST /api/owner/bookings/:id/decision` | `{"decision":"ACCEPTED"}` | `ACCEPTED` (verified owner + conflict-checked) or `REJECTED` (`CANCELLED` unpaid / Paystack refund if paid) |
| Admin Bootstrap | `POST /api/account/admin-bootstrap` | `{"bootstrapToken":"<ADMIN_BOOTSTRAP_TOKEN>"}` | Elevates authenticated session when `ADMIN_BOOTSTRAP_TOKEN` (`>= 32` chars) matches |
| Admin Verify Driver | `POST /api/admin/drivers/:id/verify` | `{"status":"VERIFIED"}` | Updates profile + marks driver docs `VERIFIED` |
| Admin Verify Owner | `POST /api/admin/owners/:id/verify` | `{"status":"VERIFIED"}` | Updates fleet partner verification status (`VERIFIED` / `REJECTED` / `PENDING`) |
| Admin Approve Vehicle | `POST /api/admin/vehicles/:id/approve` | `{"status":"APPROVED"}` | Requires `owner.verificationStatus === 'VERIFIED'` before publishing vehicle to `/api/cars` |
| Admin Booking Override | `PATCH /api/admin/bookings/:id` | `{"status":"REFUNDED","disputeStatus":"RESOLVED","note":"Dispute settled"}` | Invokes Paystack `/refund` when setting `REFUNDED`; writes `booking_status_logs` |
| Admin Direct Refund | `POST /api/admin/bookings/:id/refund` | `{"reason":"Dispute settlement","resolveDispute":true}` | Claims refund lock, executes Paystack `/refund`, settles ledger |
| Admin Commission | `PATCH /api/admin/settings/commission` | `{"commissionRatePct":12}` | `0`–`40`%, persisted in `platform_settings` |

### 4.7 Standard Error Codes

- `400 Bad Request` — Validation error, invalid ID, disallowed status transition, exact amount/currency verification mismatch, invalid reset code, unverified owner vehicle approval, or invalid document upload.
- `401 Unauthorized` — Missing/expired/invalid Bearer token or invalid Paystack webhook signature.
- `403 Forbidden` — Insufficient RBAC role, `sandboxConfirm` attempted in production or with live key configured, unverified driver/owner accepting booking, unauthorized document access, invalid admin bootstrap token, or deactivated account.
- `404 Not Found` — Resource does not exist or caller fails ownership check.
- `409 Conflict` — Duplicate email/review, double-payment attempt, concurrent refund conflict (`REFUND_CONFLICT`), or overlapping booking/availability block.
- `429 Too Many Requests` — Password reset request or confirmation attempt throttled/locked out (includes `Retry-After` header).
- `502 Bad Gateway` — Upstream Paystack checkout or refund rejection/network timeout (refund lock automatically released on failure).
- `503 Service Unavailable` — Paystack secret key unset in `NODE_ENV=production` or on webhook endpoint.

---

## 5. Database Migration Workflow

PostgreSQL schema is defined declaratively in `src/db/schema.ts` (including Better Auth `users`, `session`, `account`, and `verification` tables alongside marketplace, payment, booking, audit, and rate-limit tables).

### 5.1 Configuration (`src/db/drizzle.config.ts`)

Drizzle Kit uses `DATABASE_URL` (for Neon PostgreSQL) or `SQL_HOST`, `SQL_DB_NAME`, `SQL_ADMIN_USER`, and `SQL_ADMIN_PASSWORD` fallback.

> **TLS Note:** Neon connection strings (`neon.tech` / `sslmode=require`) automatically enable TLS in `src/db/index.ts` and `src/db/apply-constraints.ts` (override via `PG_SSL`).

### 5.2 Development / Rapid Prototype Push

For local/staging iteration where schema diffs can be synced directly:

```bash
npx drizzle-kit push --config=src/db/drizzle.config.ts
```

### 5.3 Production Migration Workflow (Versioned SQL)

Never run blind `drizzle-kit push` against production without reviewing DDL changes first:

1. **Take a pre-migration backup** (see [Section 8](#8-backup-and-restore-procedures)).
2. **Generate versioned SQL migration files** into `./drizzle`:
   ```bash
   npx drizzle-kit generate --config=src/db/drizzle.config.ts
   ```
3. **Inspect generated SQL** under `./drizzle/*.sql`:
   - Confirm no destructive `DROP COLUMN` or `DROP TABLE` statements on financial tables (`bookings`, `payments`, `transactions`, `booking_status_logs`).
   - Prefer **expand-and-contract** across two releases when renaming or changing column types.
4. **Apply migration during maintenance/deployment window**:
   ```bash
   npx drizzle-kit migrate --config=src/db/drizzle.config.ts
   ```
5. **Verify applied schema** against PostgreSQL metadata:
   ```sql
   SELECT table_name, column_name, data_type, is_nullable
   FROM information_schema.columns
   WHERE table_schema = 'public'
   ORDER BY table_name, ordinal_position;
   ```

### 5.4 Database Seeding Behavior (Fail-Closed Non-Production Policy)

- **No Automatic Seeding:** Neither `server.ts` startup nor any `/api/*` endpoint invokes seeding. Production API traffic, health checks, and deployments never populate demo records.
- **Explicit Commands Only:**
  - Development: `npm run seed:development` (requires `NODE_ENV=development` or `VERCEL_ENV=development`, refuses production and preview).
  - Vercel Preview: `npm run seed:preview` (requires `VERCEL_ENV=preview`, `ALLOW_PREVIEW_DEMO_SEED=true`, and `SEED_TARGET_DB_NAME` matching `SQL_DB_NAME`).
- **Fail-Closed & Non-Destructive:** Unrecognized environments, `NODE_ENV=production`, `VERCEL_ENV=production`, and database names/hosts matching `prod`/`production`/`live` are unconditionally refused. Seeding runs inside a single PostgreSQL transaction, skips existing records idempotently, and never overwrites or deletes real user accounts (`isDemo: false`).

---

## 6. Payment Lifecycle

ProDrivers prices all bookings server-side in Naira (`NGN`) via `calculateBookingPricing()` (`src/server/pricing.ts`) to prevent client-side price tampering, and orchestrates checkout, verification, webhooks, and refunds through `PaymentLifecycleService` (`src/server/payment-lifecycle.ts`) + `DrizzlePaymentRepository` (`src/server/payment-repository.ts`).

### 6.1 State Transitions

```
[Booking Created (DB Tx)]
        │  status = AWAITING_PAYMENT
        │  locks driver/vehicle availability window
        ▼
[POST /api/payments/initialize]
        │  creates payments row: reference = PSK_<CODE>_<HEX>, status = PENDING
        ├──► NODE_ENV === 'production' & PAYSTACK_SECRET_KEY unset ─► 503 GATEWAY_UNCONFIGURED
        ├──► Non-production & PAYSTACK_SECRET_KEY unset ─► SANDBOX_UNCONFIGURED (dev/test only)
        └──► PAYSTACK_SECRET_KEY set ─► Paystack /transaction/initialize (exact NGN * 100 Kobo, currency: 'NGN')
                                          │
              ┌───────────────────────────┴───────────────────────────┐
              ▼                                                       ▼
  [Customer Redirect Callback]                        [Async Paystack Webhook]
  POST /api/payments/verify                           POST /api/payments/webhook/paystack
  - Rejects sandboxConfirm in prod or if key set      - Verifies 128-hex x-paystack-signature (timingSafeEqual)
  - Calls Paystack /transaction/verify                - Validates exact Kobo & NGN on charge.success
  - Validates status==='success', ref, NGN,           - Marks PENDING -> FAILED on charge.failed
    and exact integer amount === amountNgn * 100      - Reconciles refund.pending / processing / processed / failed
              │                                                       │
              ├── Fail / Mismatch ─► payments.status = FAILED         │
              │                      (booking stays AWAITING_PAYMENT) │
              ▼                                                       ▼
              └──────────────► finalizePaidBooking() ◄────────────────┘
                                 (PostgreSQL Tx with FOR UPDATE row locks)
                                 1. payments.status -> PAID, paidAt = now()
                                 2. bookings.status -> CONFIRMED (if AWAITING_PAYMENT/PENDING)
                                 3. booking_status_logs entry added
                                 4. transactions ledger inserts:
                                    - CUSTOMER_PAYMENT (totalAmountNgn)
                                    - PLATFORM_COMMISSION (platformFeeNgn)
                                 5. Notifications sent to customer, driver, and owner
```

### 6.2 Idempotency & Audit Guarantees

- **Strict Production Sandbox Removal:** `isSandboxPaymentAllowed()` returns `false` whenever `NODE_ENV === 'production'` or `PAYSTACK_SECRET_KEY` is configured; `POST /api/payments/verify` returns `403 SANDBOX_DISABLED` on any unauthorized `sandboxConfirm` attempt.
- **Exact Amount & Currency Enforcement:** `validatePaystackTransactionMatch()` (`src/server/paystack.ts`) rejects underpayments, overpayments, non-integer Kobo values, reference mismatches, or non-`NGN` currencies and marks the `PENDING` payment attempt `FAILED`.
- **Row-Level Locking & Idempotency:** Both `/api/payments/verify` and `/api/payments/webhook/paystack` converge on `DrizzlePaymentRepository.finalizePaidBooking()` using `SELECT ... FOR UPDATE` locks so concurrent callbacks/webhooks never insert duplicate `transactions` ledger rows.
- **Signature Verification:** Raw request bytes (`req.rawBody`) are captured in `express.json({ verify })` and verified with a strict 128-hex HMAC-SHA512 `crypto.timingSafeEqual` check (`verifyPaystackSignature()`).

---

## 7. Refund Lifecycle

### 7.1 Automated Paystack Refund Flow

Paid bookings initiate real Paystack refunds via `PaymentLifecycleService.refundPaidBooking()` across all four operational paths:

1. **Customer Pre-Payment Cancellation (`POST /api/bookings/:id/cancel`):**
   - Allowed for `PENDING` or `AWAITING_PAYMENT`.
   - Transitions booking to `CANCELLED`, frees availability window, writes `booking_status_logs`, notifies customer/driver/owner without calling Paystack `/refund`.
2. **Customer Post-Payment Cancellation (`POST /api/bookings/:id/cancel`):**
   - Allowed when booking is `CONFIRMED` (blocked once `IN_PROGRESS` or `COMPLETED` — customer must open a dispute).
   - Claims an atomic `PAID -> REFUND_PENDING` lock (`claimRefundLock`), calls `POST https://api.paystack.co/refund` with exact `transaction` reference and integer Kobo `amount`, and commits `completeRefundInDb()` (`REFUNDED` + `transactions` `type = 'REFUND'`).
   - If Paystack rejects or times out (`502`), `releaseRefundLock()` rolls the payment cleanly back to `PAID` so the booking remains intact and safe to retry.
3. **Partner Rejection of Paid Bookings (`POST /api/driver/bookings/:id/decision`, `POST /api/owner/bookings/:id/decision`):**
   - When `decision === 'REJECTED'` on an unpaid booking, booking transitions to `CANCELLED`.
   - When `decision === 'REJECTED'` on a paid booking, `refundPaidBooking()` automatically executes the Paystack refund and moves the booking to `REFUNDED` (`driverDecision` / `ownerDecision = 'REJECTED'`).
4. **Admin Refund / Dispute Settlement (`PATCH /api/admin/bookings/:id`, `POST /api/admin/bookings/:id/refund`):**
   - Transitioning a booking to `REFUNDED` or calling `/api/admin/bookings/:id/refund` executes `refundPaidBooking()` against Paystack and records an audit entry in `booking_status_logs`.

### 7.2 Asynchronous Refund Webhook Reconciliation

Paystack refunds frequently return `status: "pending"` or `"processing"` initially before bank settlement:

- `completeRefundInDb()` records the `transactions` (`type: 'REFUND'`) row as `'PROCESSING'` (or `'SETTLED'` if Paystack immediately returns `'processed'`).
- Incoming Paystack webhook events `refund.pending`, `refund.processing`, `refund.processed`, and `refund.failed` call `reconcileRefundWebhook()` (locked via `FOR UPDATE`):
  - **`refund.processed`** transitions the `REFUND` ledger row to `'SETTLED'` and notifies the customer.
  - **`refund.failed`** transitions the `REFUND` ledger row to `'FAILED'`, writes a `booking_status_logs` alert, and notifies the customer so Finance/Operations can intervene.

### 7.3 Finance Reconciliation Query (Failed / Stalled Refunds)

```sql
SELECT b.id AS booking_id, b.booking_code, b.status AS booking_status,
       p.reference AS paystack_reference, p.status AS payment_status,
       p.amount_ngn, t.reference AS refund_ref, t.status AS refund_ledger_status
FROM bookings b
JOIN payments p ON p.booking_id = b.id
LEFT JOIN transactions t ON t.payment_id = p.id AND t.type = 'REFUND'
WHERE p.status IN ('REFUND_PENDING', 'REFUNDED')
  AND (t.status IN ('PROCESSING', 'FAILED') OR t.id IS NULL)
ORDER BY b.updated_at DESC;
```

---

## 8. Backup and Restore Procedures

### 8.1 Automated Cloud SQL Backups (Baseline Policy)

Enable the following on the Cloud SQL PostgreSQL instance in production:
- **Automated Daily Backups:** Minimum 7–30 days retention during low-traffic Lagos window (`02:00 WAT` / `01:00 UTC`).
- **Point-in-Time Recovery (PITR):** Enable write-ahead logging (WAL / binary log retention for >=7 days) so corruptions can be recovered to the exact second prior to an incident.

### 8.2 Manual On-Demand Backup (Pre-Migration / Pre-Release)

**Option A — `pg_dump` (custom compressed format):**
```bash
TIMESTAMP=$(date -u +%Y%m%dT%H%M%SZ)
PGPASSWORD="$SQL_ADMIN_PASSWORD" pg_dump \
  --host="$SQL_HOST" \
  --username="$SQL_ADMIN_USER" \
  --dbname="$SQL_DB_NAME" \
  --format=custom \
  --no-owner \
  --no-privileges \
  --file="prodrivers_backup_${TIMESTAMP}.dump"
```

**Option B — Google Cloud SQL Export to GCS:**
```bash
gcloud sql export sql <CLOUD_SQL_INSTANCE_NAME> \
  "gs://<BACKUP_BUCKET>/prodrivers_${TIMESTAMP}.sql.gz" \
  --database="$SQL_DB_NAME"
```

### 8.3 Restore Procedure

> **Rule:** Always restore into a **new/staging instance or temporary recovery database** first—never overwrite live production blindly.

1. **PITR Clone (Recommended on Cloud SQL):**
   ```bash
   gcloud sql instances clone <SOURCE_INSTANCE> <RESTORE_INSTANCE> \
     --point-in-time="2026-12-08T08:15:00Z"
   ```
2. **Logical `pg_restore` into clean target database:**
   ```bash
   PGPASSWORD="$SQL_ADMIN_PASSWORD" pg_restore \
     --host="$RESTORE_HOST" \
     --username="$SQL_ADMIN_USER" \
     --dbname="$RESTORE_DB_NAME" \
     --clean --if-exists --no-owner --no-privileges \
     prodrivers_backup_20261208T010000Z.dump
   ```

### 8.4 Post-Restore Integrity Verification

Run immediately after any restore before switching application traffic:

```sql
-- 1. Verify core table counts
SELECT 'users' AS tbl, count(*) FROM users
UNION ALL SELECT 'bookings', count(*) FROM bookings
UNION ALL SELECT 'payments', count(*) FROM payments
UNION ALL SELECT 'transactions', count(*) FROM transactions;

-- 2. Verify financial consistency: CONFIRMED/COMPLETED bookings must have a PAID payment
SELECT b.id, b.booking_code, b.status
FROM bookings b
LEFT JOIN payments p ON p.booking_id = b.id AND p.status = 'PAID'
WHERE b.status IN ('CONFIRMED', 'IN_PROGRESS', 'COMPLETED')
  AND p.id IS NULL;

-- 3. Verify SERIAL sequences are synchronized with MAX(id)
SELECT setval(pg_get_serial_sequence('bookings', 'id'), COALESCE(MAX(id), 1)) FROM bookings;
SELECT setval(pg_get_serial_sequence('payments', 'id'), COALESCE(MAX(id), 1)) FROM payments;
SELECT setval(pg_get_serial_sequence('transactions', 'id'), COALESCE(MAX(id), 1)) FROM transactions;
SELECT setval(pg_get_serial_sequence('users', 'id'), COALESCE(MAX(id), 1)) FROM users;
```

---

## 9. Production Deployment Instructions

### 9.1 Prerequisites

- **Runtime:** Node.js **v22.x+** (`npm start` runs `NODE_ENV=production tsx server.ts`).
- **Database:** Neon PostgreSQL reachable via `DATABASE_URL`.
- **Frontend & Backend Split:** Vercel frontend (`https://pro-driversng.vercel.app`) + Render backend (`https://prodriversng-api.onrender.com`).

### 9.2 Step-by-Step Deployment

1. **Install dependencies:**
   ```bash
   npm ci
   ```
2. **Configure secrets & environment variables** (Render backend & Vercel frontend, never committed `.env` files):
   - Backend (Render): Set `NODE_ENV=production`, `RENDER=true`, `FRONTEND_URL=https://pro-driversng.vercel.app`, `CORS_ALLOWED_ORIGINS=https://pro-driversng.vercel.app`, `APP_URL=https://prodriversng-api.onrender.com`, `BETTER_AUTH_URL=https://prodriversng-api.onrender.com`, `DATABASE_URL=<neon-postgres-url>`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `PAYSTACK_SECRET_KEY`, `PAYSTACK_PUBLIC_KEY`.
   - Generate and persist a strong `BETTER_AUTH_SECRET`:
     ```bash
     openssl rand -hex 32
     ```
   - Frontend (Vercel): Set `VITE_API_BASE_URL=https://prodriversng-api.onrender.com` and optional `VITE_GOOGLE_MAPS_API_KEY`.
3. **Run database schema & concurrency constraints:**
   ```bash
   npx drizzle-kit push --config=src/db/drizzle.config.ts
   npm run db:constraints
   ```
4. **Bootstrap initial admin & platform settings (clean production DBs):**
   - Automatic demo seeding is completely removed from the server. Provision your production `ADMIN` user via `ADMIN_EMAILS` (with verified Google Sign-In) or `POST /api/account/admin-bootstrap` with `ADMIN_BOOTSTRAP_TOKEN`. Never run demo seed commands against production.
5. **Run tests, type-check, and build frontend bundle:**
   ```bash
   npm test
   npm run lint
   npm run build
   ```
6. **Start production server:**
   ```bash
   npm start
   ```
7. **Configure external dashboards:**
   - **Paystack Dashboard -> Settings -> API Keys & Webhooks:** Set Webhook URL to `https://prodriversng-api.onrender.com/api/payments/webhook/paystack`.
   - **Google Cloud Console -> APIs & Services -> Credentials (OAuth 2.0 Client):** Add Authorized JavaScript Origin `https://pro-driversng.vercel.app` and Authorized Redirect URI `https://prodriversng-api.onrender.com/api/auth/callback/google`.
8. **Smoke tests:**
   ```bash
   curl -fsS https://prodriversng-api.onrender.com/api/health
   curl -fsS https://prodriversng-api.onrender.com/api/config
   ```

---

## 10. Incident Response Procedures

### Severity Classification

| Severity | Definition | Response Target |
| --- | --- | --- |
| **SEV-1 (Critical)** | Complete outage, DB down, auth broken for all users, or live payment/ledger corruption | Immediate (<15 min) |
| **SEV-2 (High)** | Paystack webhooks failing, Google OAuth blocked on domain, single role dashboard failing | <30 min |
| **SEV-3 (Medium)** | Non-critical UI regression, map embed fallback, single booking dispute needing manual settlement | <4 hours |

---

### Runbook IR-1: Customer Charged on Paystack, Booking Remains `AWAITING_PAYMENT`

- **Symptoms:** Customer reports debit alert or Paystack shows `success`, but `/dashboard` still displays `AWAITING_PAYMENT`.
- **Likely Causes:**
  1. Paystack Webhook URL misconfigured or blocked (401 signature mismatch if wrong `PAYSTACK_SECRET_KEY` is deployed).
  2. `APP_URL` wrong/missing, breaking callback redirect `?verify_ref=...`.
- **Triage & Verification:**
  ```sql
  SELECT b.id, b.booking_code, b.status AS booking_status,
         p.reference, p.status AS payment_status, p.amount_ngn, p.created_at
  FROM bookings b
  JOIN payments p ON p.booking_id = b.id
  WHERE b.booking_code = 'PD-XXXXXX';
  ```
  Verify directly with Paystack:
  ```bash
  curl -s "https://api.paystack.co/transaction/verify/PSK_PD-XXXXXX_YYYYYY" \
    -H "Authorization: Bearer $PAYSTACK_SECRET_KEY"
  ```
- **Remediation:**
  1. If Paystack returns `data.status === "success"`, `data.currency === "NGN"`, and exact `data.amount === amount_ngn * 100`, trigger `POST /api/payments/verify` authenticated as an `ADMIN` (route explicitly allows `booking.customerId` OR `req.authUser.role === 'ADMIN'`):
     ```bash
     curl -X POST https://<APP_URL>/api/payments/verify \
       -H "Authorization: Bearer $ADMIN_TOKEN" \
       -H "Content-Type: application/json" \
       -d '{"reference":"PSK_PD-XXXXXX_YYYYYY"}'
     ```
     This safely invokes `finalizePaidBooking()` under a PostgreSQL row lock without duplicating ledger rows.
  2. Fix `PAYSTACK_SECRET_KEY` / webhook URL / `APP_URL` and redeploy.

---

### Runbook IR-2: Mass `401 Authentication required` Errors

- **Symptoms:** Users suddenly logged out or getting `401` on `/api/account/me` after deployment, restart, or autoscaling.
- **Root Cause:** `BETTER_AUTH_SECRET` was omitted from env vars or rotated across server instances.
- **Remediation:**
  1. Immediately configure a single fixed `BETTER_AUTH_SECRET` across all Render server instances and redeploy.
  2. Notify active users to refresh and sign in again.

---

### Runbook IR-3: Database Connection Failures / Pool Exhaustion

- **Symptoms:** `/api/*` endpoints hang for ~15s and return `500`; server logs show `Unexpected error on idle SQL pool client` or connection timeout.
- **Triage:**
  1. Check Neon database dashboard & active connections (`pg_stat_activity`).
  2. Verify `DATABASE_URL` and `PG_SSL` configuration.
  3. Identify stuck queries holding locks on `bookings` or `payments`.
- **Remediation:** Terminate runaway idle-in-transaction PIDs (`SELECT pg_terminate_backend(<pid>);`), restart unhealthy app instances, or adjust pooler settings.

---

### Runbook IR-4: Google OAuth Sign-In Fails (`redirect_uri_mismatch` or Untrusted Origin)

- **Symptoms:** Google OAuth returns `redirect_uri_mismatch` or Better Auth redirects with `?authError=...`.
- **Triage & Remediation:**
  1. **Redirect URI mismatch:** Verify `BETTER_AUTH_URL=https://prodriversng-api.onrender.com` and confirm Google Cloud Console lists `https://prodriversng-api.onrender.com/api/auth/callback/google`.
  2. **Origin / CORS mismatch:** Verify `FRONTEND_URL=https://pro-driversng.vercel.app` and `CORS_ALLOWED_ORIGINS=https://pro-driversng.vercel.app`.

---

### Runbook IR-5: Failed or Stuck Paystack Refund (`refund.failed` or `REFUND_PENDING`)

- **Symptoms:** Customer or ops reports a delayed refund, or `transactions` shows `type = 'REFUND'` with `status = 'FAILED'` / `'PROCESSING'`, or a payment remains in `REFUND_PENDING`.
- **Triage SQL:**
  ```sql
  SELECT b.id, b.booking_code, b.status, p.reference, p.status AS pay_status,
         p.amount_ngn, t.reference AS refund_ref, t.status AS refund_status
  FROM bookings b
  JOIN payments p ON p.booking_id = b.id
  LEFT JOIN transactions t ON t.payment_id = p.id AND t.type = 'REFUND'
  WHERE p.status = 'REFUND_PENDING' OR t.status = 'FAILED';
  ```
- **Remediation:**
  1. Check the refund status in the Paystack Dashboard (`Transactions -> Refunds`) using `p.reference`.
  2. If `p.status` is stuck in `REFUND_PENDING` after a process crash before Paystack accepted the call, confirm no refund exists on Paystack, reset `payments.status = 'PAID'`, and retry via `POST /api/admin/bookings/:id/refund`.
  3. If Paystack returned `refund.failed` after settlement failure (e.g., expired card or bank rejection), re-issue the payout/refund manually in Paystack and log the manual reference in `booking_status_logs` via `PATCH /api/admin/bookings/:id`.
