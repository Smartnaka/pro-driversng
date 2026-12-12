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
| **Backend API** | Express 4 (Node.js ESM TypeScript via Node 22+ / `tsx`) | `server.ts`, `src/server/auth.ts`, `src/server/bookings.ts`, `src/server/password-reset.ts`, `src/server/identity-docs.ts`, `src/server/payment-lifecycle.ts` |
| **Database & ORM** | Cloud SQL (PostgreSQL) via `pg` Pool + Drizzle ORM / Drizzle Kit | `src/db/index.ts`, `src/db/schema.ts`, `src/db/drizzle.config.ts`, `src/server/payment-repository.ts` |
| **Authentication** | Firebase Auth (Google Sign-In) + `scrypt` / HMAC-SHA256 email sessions | `src/lib/firebase.ts`, `src/lib/firebase-admin.ts`, `src/server/mailer.ts`, `firebase-applet-config.json` |
| **Payments & Refunds** | Paystack REST API (`/transaction/*`, `/refund`) + HMAC-SHA512 webhook | `src/server/paystack.ts`, `src/server/payment-lifecycle.ts`, `server.ts` (`/api/payments/*`) |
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
| `NODE_ENV` | Server | **Yes** (`production`) | `undefined` (dev mode) | Public | In non-production, Express mounts Vite dev middleware. In `production`, Express serves static files from `dist/`. |
| `APP_URL` | Server | **Yes** | `${req.protocol}://${req.get('host')}` | Public | Canonical HTTPS base URL used to construct Paystack `callback_url` (`${APP_URL}/dashboard?verify_ref=...`). Behind reverse proxies without `trust proxy`, omitting `APP_URL` may generate `http://` or internal hostnames. |
| `SQL_HOST` | Server & CLI | **Yes** | None (throws in Drizzle config) | Internal | PostgreSQL host / Cloud SQL private IP or Auth Proxy host (`127.0.0.1`). |
| `SQL_DB_NAME` | Server & CLI | **Yes** | None | Internal | Target PostgreSQL database name. |
| `SQL_USER` | Server | **Yes** | None | Secret | Least-privilege application runtime DB user used by `pg` `Pool` (`max: 10`, `connectionTimeoutMillis: 15000`). |
| `SQL_PASSWORD` | Server | **Yes** | None | Secret | Password for `SQL_USER`. |
| `SQL_ADMIN_USER` | Migration CLI | Migrations only | None | Secret | Privileged DDL user required exclusively by `src/db/drizzle.config.ts` (`drizzle-kit push` / `migrate`). Never use for runtime app traffic. |
| `SQL_ADMIN_PASSWORD` | Migration CLI | Migrations only | None | Secret | Password for `SQL_ADMIN_USER`. |
| `AUTH_SESSION_SECRET` | Server | **Critical (Yes, >= 32 chars)** | Ephemeral dev-only secret (non-prod only) | Secret | HMAC-SHA256 signing key for `pd.*` email/password bearer tokens (`src/server/auth.ts`). **In `NODE_ENV=production`, `validateProductionAuthConfig()` fails startup immediately if unset or shorter than 32 characters.** |
| `ADMIN_EMAILS` | Server | Optional | `""` | Internal | Comma-separated allowlist of email addresses granted `ADMIN` role automatically when authenticated with `email_verified: true`. Replaces legacy hardcoded admin emails. |
| `ADMIN_BOOTSTRAP_TOKEN` | Server | Optional | `""` | Secret | Minimum 24-character token verified via SHA-256 `crypto.timingSafeEqual` by `POST /api/auth/admin-bootstrap` to promote an authenticated account to `ADMIN`. |
| `SEED_ADMIN_EMAIL` | Seed CLI | Optional (non-prod only) | `admin@demo.prodrivers.ng` | Internal | Demo-only admin email (`@demo.prodrivers.ng` or `.demo.ng`) inserted only when explicitly running `seed:development` or opted-in `seed:preview`. |
| `VERCEL_ENV` | Server / Seed CLI | Platform-set on Vercel | `undefined` | Public | Vercel deployment environment (`production`, `preview`, `development`). Demo seeding refuses `production` and requires opt-in for `preview`. |
| `ALLOW_PREVIEW_DEMO_SEED` | Seed CLI | Optional (Preview only) | `""` | Internal | Must be `"true"` to permit `npm run seed:preview` when `VERCEL_ENV=preview`. |
| `SEED_TARGET_DB_NAME` | Seed CLI | Required for preview/remote | `""` | Internal | Must exactly match `SQL_DB_NAME` when seeding preview or non-local databases; production/live DB names are rejected. |
| `PAYSTACK_SECRET_KEY` | Server | **Yes** (Required in `production`) | Unset (Dev-only `SANDBOX_UNCONFIGURED`) | Secret | Paystack secret key (`sk_live_...` or `sk_test_...`). Used for `/transaction/initialize`, `/transaction/verify`, `/refund`, and HMAC-SHA512 webhook verification. **Sandbox mode is disabled in `NODE_ENV=production` and whenever `PAYSTACK_SECRET_KEY` is set** (missing key in production returns `503`). |
| `PAYSTACK_PUBLIC_KEY` | Server -> Client | Optional | `""` | Public | Exposed via `GET /api/config` (`paystackPublicKey`). |
| `EMAIL_FROM` | Server | Recommended | `no-reply@prodrivers.ng` | Public | Sender address used for outbound password reset emails (`src/server/mailer.ts`). |
| `RESEND_API_KEY` | Server | **Yes** (or Webhook/SMTP) | Unset | Secret | Resend HTTPS API key for password reset email delivery (`https://api.resend.com/emails`). Reset codes are never returned in HTTP responses. |
| `EMAIL_WEBHOOK_URL` | Server | Alternative to Resend/SMTP | Unset | Internal | Outbound HTTPS webhook endpoint for delivering password reset emails (`type: "password_reset"`). Paired with optional Bearer `EMAIL_WEBHOOK_TOKEN`. |
| `EMAIL_WEBHOOK_TOKEN` | Server | Optional | Unset | Secret | Bearer token sent in `Authorization` header when `EMAIL_WEBHOOK_URL` is configured. |
| `SMTP_HOST` | Server | Alternative to Resend/Webhook | Unset | Internal | SMTP server hostname for `STARTTLS`/TLS password reset delivery (`SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`). |
| `SMTP_PORT` | Server | Optional | `587` | Public | SMTP port (`465` enables implicit TLS; `587` upgrades via `STARTTLS` when advertised). |
| `SMTP_SECURE` | Server | Optional | `false` (`true` on port `465`) | Public | Set `true` for implicit TLS SMTP connections. |
| `SMTP_USER` / `SMTP_PASS` | Server | Optional | Unset | Secret | SMTP `AUTH LOGIN` credentials when using authenticated SMTP relays. |
| `VITE_GOOGLE_MAPS_API_KEY` | Client / Server | Optional | `""` | Public (HTTP-referrer restricted) | Embedded by Vite (`import.meta.env`) and checked by `GET /api/config` (`mapsApiKeyConfigured`) for Lagos route/pickup map embeds. Restrict by HTTP referrer in Google Cloud Console. |
| `GEMINI_API_KEY` | Server | Optional | Unset | Secret | Declared in `.env.example` for optional AI integrations; not required by core marketplace booking/payment paths. |

### Static Client/Admin Config (`firebase-applet-config.json`)

Firebase client initialization (`src/lib/firebase.ts`) and Firebase Admin JWT verification (`src/lib/firebase-admin.ts`) read `firebase-applet-config.json` (`projectId`, `apiKey`, `authDomain`, `appId`, `oAuthClientId`). `firebase-admin` initializes with `{ projectId }` only to verify Google/Firebase ID token signatures via Google public JWKs (no service-account private key file is needed for `verifyIdToken`).

---

## 3. Authentication Architecture

ProDrivers implements a **dual-provider bearer authentication architecture** managed in `src/context/AuthContext.tsx` (client) and `src/server/auth.ts` (server).

### 3.1 Token Storage & Transport Security

- **In-Memory Token Storage Only:** Bearer tokens are stored strictly in React/JS memory (`memoryTokenRef` for `pd.*` tokens, or live `firebaseUserRef.current.getIdToken()` for Firebase Google sessions). Tokens are **never** written to `localStorage`, `sessionStorage`, or non-HttpOnly cookies.
- **Request Injection:** `src/lib/api.ts` retrieves the active token via `registerTokenGetter` and attaches `Authorization: Bearer <token>` on every API call.
- **Resolution Precedence (`resolveAuthUserFromHeader`):**
  1. If token starts with `pd.`, verify HMAC-SHA256 signature and 7-day expiry (`exp`), then query `users` by `id` (`sub`) and verify `isActive === true`.
  2. Otherwise, verify token as a Firebase ID JWT via `adminAuth.verifyIdToken(token)` and upsert/load the user in PostgreSQL via `getOrCreateFirebaseUser`.

### 3.2 Authentication Flows

#### Flow A: Email / Password (`pd.*` Session Tokens)
1. **Registration (`POST /api/auth/register`)**:
   - Validates email, full name (>=2 chars), password (>=8 chars), and self-selectable role (`CUSTOMER`, `DRIVER`, `VEHICLE_OWNER`; `ADMIN` cannot be self-assigned).
   - Hashes password with `crypto.scryptSync(password, random16ByteSaltHex, 64)` stored as `<salt>:<derivedHex>`.
   - Atomically creates `users` row (`uid = local_<uuid>`), role-specific profile (`driver_profiles` in `PENDING` verification, or `vehicle_owners`), and welcome `notifications` row.
   - Issues a 7-day HMAC-SHA256 signed `pd.<base64urlPayload>.<signature>` token.
2. **Sign-In (`POST /api/auth/login`)**:
   - Verifies `scrypt` hash using `crypto.timingSafeEqual` and checks `user.isActive`.
   - Returns `{ token, user }`.

#### Flow B: Google Sign-In (Firebase Auth -> PostgreSQL Sync)
1. Client invokes `signInWithPopup(auth, googleAuthProvider)` with `googleLoginInFlightRef` guard to prevent `onAuthStateChanged` from firing a competing sync before role intent is sent.
2. Client obtains Firebase ID token and calls `POST /api/auth/firebase-sync` (optionally passing `{ role: 'DRIVER' | 'VEHICLE_OWNER' }`).
3. Server verifies the Firebase JWT via `adminAuth.verifyIdToken` -> `getOrCreateFirebaseUser`:
   - Looks up existing account by `uid` first; if linking an existing account by email, requires `decodedToken.email_verified === true` (unverified emails fail with `EmailVerificationRequiredError`).
   - **Administrator Provisioning:** No hardcoded admin email exists in source. A user is granted `ADMIN` only if (a) `email_verified === true` and their normalized email matches `ADMIN_EMAILS`, or (b) an authenticated session calls `POST /api/auth/admin-bootstrap` with a valid 24+ char `ADMIN_BOOTSTRAP_TOKEN` checked via `timingSafeEqual`.
   - If `requestedRole` is `DRIVER` or `VEHICLE_OWNER` and the user is currently `CUSTOMER` without a partner profile, `/api/auth/firebase-sync` upgrades `users.role` and creates the partner record (`driver_profiles` and `vehicle_owners` both default to `verificationStatus = 'PENDING'`).

#### Flow C: Password Reset & Account Management
- `POST /api/auth/password-reset/request` (`src/server/password-reset.ts`):
  - Enforces sliding-window throttling unconditionally before database lookup (`12` requests / 15 min per IP; `4` requests / 60 min + 60s cooldown per email) returning `429` + `Retry-After` to prevent brute-force flooding or email enumeration.
  - Generates a 64-bit (`XXXX-XXXX-XXXX-XXXX`) code, invalidates prior unused tokens, stores only its SHA-256 hash in `password_reset_tokens` (15-minute TTL), delivers the code exclusively through `EnvMailTransport` (`RESEND_API_KEY`, `EMAIL_WEBHOOK_URL`, or `SMTP_HOST`), and never returns reset codes in HTTP responses.
- `POST /api/auth/password-reset/confirm`:
  - Locks out after `5` incorrect code attempts per email (`429`, invalidating active unused tokens) or `15` failures per IP within 15 minutes.
  - On valid match, transactionally updates `users.passwordHash` and marks tokens consumed (`usedAt`).
- `POST /api/auth/me/deactivate` requires password confirmation (if `hasPassword`) and sets `users.isActive = false` (disallowed for `ADMIN`). Deactivated accounts fail `requireAuth` immediately with `401` or `403` on login.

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

### 4.2 Authentication

**Register (`POST /api/auth/register`)**
```bash
curl -X POST http://localhost:3000/api/auth/register \
  -H "Content-Type: application/json" \
  -d '{
    "email": "adaeze@example.ng",
    "password": "StrongPassword!2026",
    "fullName": "Adaeze Okafor",
    "phone": "+2348090001122",
    "role": "CUSTOMER"
  }'
```
Response (`201 Created`):
```json
{
  "token": "pd.eyJzdWIiOjExLCJ1aWQiOiJsb2NhbF8uLi4ifQ...",
  "user": {
    "id": 11,
    "uid": "local_9c1e...",
    "email": "adaeze@example.ng",
    "fullName": "Adaeze Okafor",
    "phone": "+2348090001122",
    "role": "CUSTOMER",
    "avatarUrl": null,
    "defaultPickupLocation": null,
    "onboardingCompleted": false,
    "notificationPrefs": {
      "bookingAlerts": true,
      "paymentAlerts": true,
      "marketingEmails": false
    },
    "hasPassword": true,
    "isActive": true
  }
}
```

**Login (`POST /api/auth/login`)**
```bash
curl -X POST http://localhost:3000/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"adaeze@example.ng","password":"StrongPassword!2026"}'
```
Response (`200 OK`): `{ "token": "pd...", "user": { ... } }`  
Error (`401 Unauthorized`): `{ "error": "Invalid email or password." }`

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
| Admin Bootstrap | `POST /api/auth/admin-bootstrap` | `{"bootstrapToken":"<ADMIN_BOOTSTRAP_TOKEN>"}` | Elevates authenticated session when `ADMIN_BOOTSTRAP_TOKEN` (`>= 24` chars) matches |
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

PostgreSQL schema is defined declaratively in `src/db/schema.ts` (15 tables: `users`, `password_reset_tokens`, `driver_profiles`, `driver_documents`, `vehicle_owners`, `vehicles`, `vehicle_images`, `availability_blocks`, `bookings`, `booking_status_logs`, `payments`, `transactions`, `reviews`, `notifications`, `platform_settings`).

### 5.1 Configuration (`src/db/drizzle.config.ts`)

Drizzle Kit requires `SQL_HOST`, `SQL_DB_NAME`, `SQL_ADMIN_USER`, and `SQL_ADMIN_PASSWORD` (separate from runtime `SQL_USER` for least-privilege separation).

> **TLS Note:** `src/db/drizzle.config.ts` currently sets `ssl: false` for local/Cloud SQL Auth Proxy connections. If connecting directly over public/TLS-enforced Cloud SQL networks, configure SSL certificates/options in both `src/db/drizzle.config.ts` and `src/db/index.ts`.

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

- **Runtime:** Node.js **v22.x+** (verified on `v22.23.5`, which executes `server.ts` directly via native TypeScript stripping for `npm start`).
- **Database:** Cloud SQL PostgreSQL reachable by app server via `SQL_HOST`.
- **External Services:** Paystack Live merchant account + Firebase Auth project matching `firebase-applet-config.json`.

### 9.2 Step-by-Step Deployment

1. **Install dependencies:**
   ```bash
   npm ci
   ```
2. **Configure secrets & environment variables** (via Secret Manager / platform env, never committed `.env` files):
   - Set `NODE_ENV=production`, `PORT=3000`, `APP_URL=https://prodrivers.ng` (your production HTTPS origin).
   - Generate and persist a strong `AUTH_SESSION_SECRET`:
     ```bash
     openssl rand -hex 32
     ```
   - Set `SQL_HOST`, `SQL_DB_NAME`, `SQL_USER`, `SQL_PASSWORD`.
   - Set `PAYSTACK_SECRET_KEY` (`sk_live_...`) and `PAYSTACK_PUBLIC_KEY` (`pk_live_...`).
   - Optionally set `VITE_GOOGLE_MAPS_API_KEY` (must be exported at **build time** so Vite injects it into `dist/`).
3. **Run database migrations:**
   ```bash
   npx drizzle-kit migrate --config=src/db/drizzle.config.ts
   # Or for initial fresh schema setup:
   # npx drizzle-kit push --config=src/db/drizzle.config.ts
   ```
4. **Bootstrap initial admin & platform settings (clean production DBs):**
   - Automatic demo seeding is completely removed from the server. Insert your initial `platform_settings` (`commission_rate_pct`) if needed (runtime defaults safely to `10`), and provision your real production `ADMIN` user via `ADMIN_EMAILS` (with verified Google Sign-In) or `POST /api/auth/admin-bootstrap` with `ADMIN_BOOTSTRAP_TOKEN`. Never run demo seed commands against production.
5. **Run tests, type-check, and build frontend bundle:**
   ```bash
   npm test
   npm run lint
   npm run build
   ```
   Verify `dist/index.html` and `dist/src/assets/images/` exist (`vite.config.ts` copies unbundled `src/assets` into `dist/src/assets`).
6. **Start production server:**
   ```bash
   npm start
   # Executes: NODE_ENV=production node server.ts
   ```
   Run behind a TLS-terminating reverse proxy (Cloud Run, Nginx, or Load Balancer) forwarding port `443` -> `3000`.
7. **Configure external dashboards:**
   - **Paystack Dashboard -> Settings -> API Keys & Webhooks:** Set Webhook URL to `https://<APP_URL>/api/payments/webhook/paystack`.
   - **Firebase Console -> Authentication -> Settings -> Authorized Domains:** Add your production domain (`prodrivers.ng` / Cloud Run hostname).
8. **Smoke tests:**
   ```bash
   curl -fsS https://<APP_URL>/api/health
   curl -fsS https://<APP_URL>/api/config
   # Confirm paystackConfigured: true and expected commissionRatePct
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

### Runbook IR-2: Mass `401 Authentication required` Errors for Email/Password Users

- **Symptoms:** All email/password (`pd.*`) users suddenly logged out or getting `401` on `/api/auth/me` after deployment, restart, or autoscaling.
- **Root Cause:** `AUTH_SESSION_SECRET` was omitted from env vars (`src/server/auth.ts` fell back to `crypto.randomBytes(32).toString('hex')` per process) or rotated without warning.
- **Remediation:**
  1. Immediately configure a single fixed `AUTH_SESSION_SECRET` across all server instances/replicas and redeploy.
  2. Notify active users to refresh and sign in again (Google Firebase users recover automatically on next `onAuthStateChanged` token refresh; email/password users re-authenticate once).

---

### Runbook IR-3: Database Connection Failures / Pool Exhaustion

- **Symptoms:** `/api/*` endpoints hang for ~15s and return `500`; server logs show `Unexpected error on idle SQL pool client` or connection timeout (`connectionTimeoutMillis: 15000`, `max: 10`).
- **Triage:**
  1. Check Cloud SQL instance CPU, memory, and active connections:
     ```sql
     SELECT state, count(*), wait_event_type
     FROM pg_stat_activity
     WHERE datname = current_database()
     GROUP BY state, wait_event_type;
     ```
  2. Verify `SQL_HOST`, `SQL_USER`, `SQL_PASSWORD`, and Cloud SQL Auth Proxy / VPC connector health.
  3. Identify stuck queries holding locks on `bookings` or `payments`:
     ```sql
     SELECT pid, now() - query_start AS duration, state, query
     FROM pg_stat_activity
     WHERE state <> 'idle' AND now() - query_start > interval '10 seconds';
     ```
- **Remediation:** Terminate runaway idle-in-transaction PIDs (`SELECT pg_terminate_backend(<pid>);`), restart unhealthy app instances, or scale Cloud SQL / connection pool capacity if legitimate concurrency exceeds `max: 10` per instance.

---

### Runbook IR-4: Google Sign-In Fails (`auth/unauthorized-domain` or Token Verification Failed)

- **Symptoms:** Google popup shows `This domain is not authorized` or `/api/auth/firebase-sync` returns `401`.
- **Triage & Remediation:**
  1. **Domain mismatch:** Add the active hostname to **Firebase Console -> Authentication -> Settings -> Authorized Domains**.
  2. **Token verification mismatch:** Confirm `firebase-applet-config.json` `projectId` matches the Firebase project issuing client tokens, and verify outbound HTTPS access from the backend to Google's JWK endpoints (`googleapis.com`).
  3. **Browser popup blocked:** Client displays a friendly message prompting user to enable popups or use email/password sign-in.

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
