import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import {
  getSessionSecret,
  isConfiguredAdminEmail,
  parseAdminEmails,
  resolveRoleAssignment,
  signSessionToken,
  validateProductionAuthConfig,
  verifyAdminBootstrapToken,
  verifySessionToken,
} from '../src/server/auth.ts';
import {
  canAccessDriverDocument,
  maskDocumentNumber,
  MAX_DOCUMENT_BYTES,
  normalizeStoredDocumentDataUrl,
  parseAndValidateDocumentDataUrl,
  sanitizeDriverDocumentRecord,
} from '../src/server/identity-docs.ts';
import { EnvMailTransport, type MailTransport, type ResetEmailPayload } from '../src/server/mailer.ts';
import {
  GENERIC_RESET_RESPONSE_MESSAGE,
  hashResetCode,
  PasswordResetService,
  RateLimitError,
  ResetRateLimiter,
  ResetValidationError,
  type PasswordResetRepository,
  type ResetTokenRecord,
  type ResetUserRecord,
} from '../src/server/password-reset.ts';
import { InMemoryRateLimitStore } from '../src/server/rate-limit.ts';

class InMemoryResetRepository implements PasswordResetRepository {
  users = new Map<string, ResetUserRecord & { passwordHash: string }>();
  tokens: ResetTokenRecord[] = [];
  private nextTokenId = 1;

  seedUser(user: ResetUserRecord & { passwordHash?: string }) {
    this.users.set(user.email.toLowerCase(), {
      ...user,
      email: user.email.toLowerCase(),
      passwordHash: user.passwordHash ?? 'initial-hash',
    });
  }

  async findUserByEmail(email: string): Promise<ResetUserRecord | null> {
    const u = this.users.get(email.toLowerCase());
    if (!u) return null;
    return {
      id: u.id,
      email: u.email,
      fullName: u.fullName,
      isActive: u.isActive,
    };
  }

  async invalidateUnusedTokensForUser(userId: number, now: Date = new Date()): Promise<void> {
    for (const token of this.tokens) {
      if (token.userId === userId && token.usedAt === null) {
        token.usedAt = now;
      }
    }
  }

  async insertResetToken(params: {
    userId: number;
    tokenHash: string;
    expiresAt: Date;
  }): Promise<ResetTokenRecord> {
    const record: ResetTokenRecord = {
      id: this.nextTokenId++,
      userId: params.userId,
      tokenHash: params.tokenHash,
      attemptCount: 0,
      expiresAt: params.expiresAt,
      usedAt: null,
      createdAt: new Date(),
    };
    this.tokens.push(record);
    return { ...record };
  }

  async findLatestTokenForUser(
    userId: number,
    tokenHash: string
  ): Promise<ResetTokenRecord | null> {
    const matching = this.tokens
      .filter((t) => t.userId === userId && t.tokenHash === tokenHash)
      .sort((a, b) => b.id - a.id);
    return matching[0] ? { ...matching[0] } : null;
  }

  async recordFailedAttemptForUser(params: {
    userId: number;
    maxAttempts: number;
    now?: Date;
  }): Promise<{ attempts: number; invalidated: boolean }> {
    const now = params.now ?? new Date();
    let maxSeen = 0;
    let invalidated = false;
    for (const token of this.tokens) {
      if (
        token.userId === params.userId &&
        token.usedAt === null &&
        token.expiresAt.getTime() > now.getTime()
      ) {
        token.attemptCount = (token.attemptCount ?? 0) + 1;
        if (token.attemptCount >= params.maxAttempts) {
          token.usedAt = now;
          invalidated = true;
        }
        if (token.attemptCount > maxSeen) maxSeen = token.attemptCount;
      }
    }
    return { attempts: maxSeen, invalidated };
  }

  async consumeTokenAndUpdatePassword(params: {
    userId: number;
    tokenId: number;
    passwordHash: string;
    now?: Date;
    maxAttempts?: number;
  }): Promise<boolean> {
    const now = params.now ?? new Date();
    const maxAttempts = params.maxAttempts ?? 5;
    const target = this.tokens.find(
      (t) =>
        t.id === params.tokenId &&
        t.userId === params.userId &&
        t.usedAt === null &&
        t.expiresAt.getTime() > now.getTime() &&
        (t.attemptCount ?? 0) < maxAttempts
    );
    if (!target) return false;
    for (const u of this.users.values()) {
      if (u.id === params.userId) {
        u.passwordHash = params.passwordHash;
      }
    }
    for (const t of this.tokens) {
      if (t.userId === params.userId || t.id === params.tokenId) {
        t.usedAt = now;
      }
    }
    return true;
  }
}

class MemoryMailTransport implements MailTransport {
  readonly isConfigured = true;
  sent: ResetEmailPayload[] = [];

  async sendPasswordReset(payload: ResetEmailPayload): Promise<void> {
    this.sent.push(payload);
  }
}

test('Password reset never discloses codes, rotates tokens, and authenticates confirms', async () => {
  const repo = new InMemoryResetRepository();
  repo.seedUser({
    id: 7,
    email: 'adaeze@prodrivers.ng',
    fullName: 'Adaeze Okafor',
    isActive: true,
  });
  const mailer = new MemoryMailTransport();
  let fakeNow = 1_700_000_000_000;
  const limiter = new ResetRateLimiter({
    store: new InMemoryRateLimitStore(),
    nowFn: () => fakeNow,
  });

  const service = new PasswordResetService({
    repo,
    mailer,
    hashPasswordFn: (pw) => `hashed:${pw}`,
    limiter,
  });

  // Non-existent user and real user return identical generic message and zero preview fields
  const unknownRes = await service.requestReset({
    email: 'nobody@prodrivers.ng',
    clientIp: '192.0.2.10',
  });
  assert.deepEqual(unknownRes, { message: GENERIC_RESET_RESPONSE_MESSAGE });
  assert.equal('previewCode' in unknownRes, false);
  assert.equal('previewResetAvailable' in unknownRes, false);
  assert.equal(mailer.sent.length, 0);

  const realRes1 = await service.requestReset({
    email: 'adaeze@prodrivers.ng',
    clientIp: '192.0.2.10',
  });
  assert.deepEqual(realRes1, { message: GENERIC_RESET_RESPONSE_MESSAGE });
  assert.equal('previewCode' in realRes1, false);
  assert.equal(mailer.sent.length, 1);
  const firstCode = mailer.sent[0].resetCode;
  assert.match(firstCode, /^[0-9A-F]{4}(?:-[0-9A-F]{4}){7}$/);
  assert.equal(repo.tokens[0].tokenHash, hashResetCode(firstCode));
  assert.notEqual(repo.tokens[0].tokenHash, firstCode);

  // Advance clock past 60s email cooldown and request a second code -> invalidates first code
  fakeNow += 65_000;
  await service.requestReset({
    email: 'adaeze@prodrivers.ng',
    clientIp: '192.0.2.10',
  });
  assert.equal(mailer.sent.length, 2);
  const secondCode = mailer.sent[1].resetCode;
  assert.notEqual(secondCode, firstCode);
  assert.notEqual(repo.tokens[0].usedAt, null);
  assert.equal(repo.tokens[1].usedAt, null);

  // Old code must fail
  await assert.rejects(
    () =>
      service.confirmReset({
        email: 'adaeze@prodrivers.ng',
        code: firstCode,
        newPassword: 'NewStrongPassword!1',
        clientIp: '192.0.2.10',
      }),
    (err: unknown) => err instanceof ResetValidationError && err.statusCode === 400
  );

  // Second code (even without dashes/lowercase) updates password and marks token used
  const confirmed = await service.confirmReset({
    email: 'adaeze@prodrivers.ng',
    code: secondCode.replaceAll('-', '').toLowerCase(),
    newPassword: 'NewStrongPassword!1',
    clientIp: '192.0.2.10',
  });
  assert.match(confirmed.message, /Password has been updated/);
  assert.equal(repo.users.get('adaeze@prodrivers.ng')?.passwordHash, 'hashed:NewStrongPassword!1');

  // Replaying used token fails
  await assert.rejects(
    () =>
      service.confirmReset({
        email: 'adaeze@prodrivers.ng',
        code: secondCode,
        newPassword: 'AnotherPassword!2',
        clientIp: '192.0.2.10',
      }),
    (err: unknown) => err instanceof ResetValidationError && err.statusCode === 400
  );
});

test('Password reset throttling enforces per-email cooldown/window, IP floods, and 5-attempt lockout', async () => {
  const repo = new InMemoryResetRepository();
  repo.seedUser({
    id: 9,
    email: 'victim@prodrivers.ng',
    fullName: 'Victim User',
    isActive: true,
  });
  const mailer = new MemoryMailTransport();
  let fakeNow = 1_700_000_000_000;
  const limiter = new ResetRateLimiter({
    store: new InMemoryRateLimitStore(),
    nowFn: () => fakeNow,
  });

  const service = new PasswordResetService({
    repo,
    mailer,
    hashPasswordFn: (pw) => `hashed:${pw}`,
    limiter,
  });

  // Immediate repeat request hits 60s email cooldown
  await service.requestReset({ email: 'victim@prodrivers.ng', clientIp: '198.51.100.1' });
  await assert.rejects(
    () => service.requestReset({ email: 'victim@prodrivers.ng', clientIp: '198.51.100.1' }),
    (err: unknown) => err instanceof RateLimitError && err.statusCode === 429 && err.retryAfterSeconds >= 1
  );

  // 5 wrong confirmation attempts lock out and invalidate active unused reset tokens
  for (let i = 0; i < 4; i++) {
    await assert.rejects(
      () =>
        service.confirmReset({
          email: 'victim@prodrivers.ng',
          code: '0000-0000-0000-0000',
          newPassword: 'Password123!',
          clientIp: '198.51.100.2',
        }),
      (err: unknown) => err instanceof ResetValidationError && err.statusCode === 400
    );
  }
  await assert.rejects(
    () =>
      service.confirmReset({
        email: 'victim@prodrivers.ng',
        code: '0000-0000-0000-0000',
        newPassword: 'Password123!',
        clientIp: '198.51.100.2',
      }),
    (err: unknown) => err instanceof RateLimitError && err.statusCode === 429
  );
  // Active token must now be invalidated so even the real code fails
  assert.notEqual(repo.tokens[0].usedAt, null);

  // IP flood across distinct emails triggers 429 on 13th request
  for (let i = 0; i < 12; i++) {
    await service.requestReset({
      email: `probe${i}@prodrivers.ng`,
      clientIp: '203.0.113.55',
    });
  }
  await assert.rejects(
    () =>
      service.requestReset({
        email: 'probe99@prodrivers.ng',
        clientIp: '203.0.113.55',
      }),
    (err: unknown) => err instanceof RateLimitError && err.statusCode === 429
  );
});

test('EnvMailTransport throws in production if no outbound transport is configured', async () => {
  const prevEnv = { ...process.env };
  try {
    process.env.NODE_ENV = 'production';
    delete process.env.RESEND_API_KEY;
    delete process.env.EMAIL_WEBHOOK_URL;
    delete process.env.SMTP_HOST;

    const mailer = new EnvMailTransport();
    assert.equal(mailer.isConfigured, false);
    await assert.rejects(
      () =>
        mailer.sendPasswordReset({
          to: 'user@prodrivers.ng',
          fullName: 'User',
          resetCode: 'AAAA-BBBB-CCCC-DDDD',
          expiresInMinutes: 15,
        }),
      /No outbound email transport configured/
    );
  } finally {
    process.env = prevEnv;
  }
});

test('Production session secret enforcement fails fast when missing or weak and validates HMAC tokens', () => {
  assert.throws(
    () => getSessionSecret({ NODE_ENV: 'production' }),
    /AUTH_SESSION_SECRET must be set to at least 32 characters/
  );
  assert.throws(
    () => validateProductionAuthConfig({ NODE_ENV: 'production', AUTH_SESSION_SECRET: 'too-short' }),
    /AUTH_SESSION_SECRET/
  );

  const strongSecret = 'prod_secret_at_least_32_characters_long_12345';
  assert.equal(
    getSessionSecret({ NODE_ENV: 'production', AUTH_SESSION_SECRET: strongSecret }),
    strongSecret
  );
  assert.ok(getSessionSecret({ NODE_ENV: 'development' }).length >= 32);

  const token = signSessionToken(
    { id: 42, uid: 'local_42', email: 'driver@prodrivers.ng', role: 'DRIVER' },
    strongSecret
  );
  const verified = verifySessionToken(token, strongSecret);
  assert.equal(verified?.sub, 42);
  assert.equal(verified?.role, 'DRIVER');
  assert.equal(verifySessionToken(token, 'wrong_secret_at_least_32_characters_long'), null);
});

test('Hardcoded admin email is removed; admin elevation requires verified email + ADMIN_EMAILS or bootstrap token', () => {
  // Legacy hardcoded email must NOT auto-elevate
  assert.equal(isConfiguredAdminEmail('adeotiisrael2022@gmail.com', ''), false);
  assert.equal(
    resolveRoleAssignment({
      email: 'adeotiisrael2022@gmail.com',
      emailVerified: true,
      requestedRole: 'CUSTOMER',
      adminEmailsEnv: '',
    }),
    'CUSTOMER'
  );

  // Self-requesting ADMIN must be ignored
  assert.equal(
    resolveRoleAssignment({
      email: 'attacker@example.com',
      emailVerified: true,
      requestedRole: 'ADMIN',
      adminEmailsEnv: 'ops@prodrivers.ng',
    }),
    'CUSTOMER'
  );

  // Configured ADMIN_EMAILS elevates ONLY when emailVerified is true
  const allowlist = 'ops@prodrivers.ng, security@prodrivers.ng';
  assert.equal(parseAdminEmails(allowlist).size, 2);
  assert.equal(
    resolveRoleAssignment({
      email: 'OPS@prodrivers.ng',
      emailVerified: false,
      adminEmailsEnv: allowlist,
    }),
    'CUSTOMER'
  );
  assert.equal(
    resolveRoleAssignment({
      email: 'OPS@prodrivers.ng',
      emailVerified: true,
      adminEmailsEnv: allowlist,
    }),
    'ADMIN'
  );

  // Bootstrap token verification enforces >=24 chars & timing-safe match
  assert.equal(verifyAdminBootstrapToken('short', { ADMIN_BOOTSTRAP_TOKEN: 'short' }), false);
  const bootstrapSecret = 'bootstrap_secret_token_minimum_24_chars';
  assert.equal(
    verifyAdminBootstrapToken(bootstrapSecret, { ADMIN_BOOTSTRAP_TOKEN: bootstrapSecret }),
    true
  );
  assert.equal(
    verifyAdminBootstrapToken('wrong_secret_token_minimum_24_chars!', {
      ADMIN_BOOTSTRAP_TOKEN: bootstrapSecret,
    }),
    false
  );
});

test('Identity document validation enforces magic bytes, MIME types, byte size, masking, and RBAC access', () => {
  const pngBytes = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from('IHDR_FAKE_PNG_CONTENT'),
  ]);
  const pngDataUrl = `data:image/png;base64,${pngBytes.toString('base64')}`;

  const jpegBytes = Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
    Buffer.from('JFIF_DATA_BYTES_OK'),
  ]);
  const jpegDataUrl = `data:image/jpeg;base64,${jpegBytes.toString('base64')}`;

  const webpBytes = Buffer.concat([
    Buffer.from('RIFF', 'ascii'),
    Buffer.from([0x10, 0x00, 0x00, 0x00]),
    Buffer.from('WEBP', 'ascii'),
    Buffer.from('VP8 DATA'),
  ]);
  const webpDataUrl = `data:image/webp;base64,${webpBytes.toString('base64')}`;

  const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n', 'ascii');
  const pdfDataUrl = `data:application/pdf;base64,${pdfBytes.toString('base64')}`;

  assert.equal(parseAndValidateDocumentDataUrl(pngDataUrl)?.extension, 'png');
  assert.equal(parseAndValidateDocumentDataUrl(jpegDataUrl)?.extension, 'jpg');
  assert.equal(parseAndValidateDocumentDataUrl(webpDataUrl)?.extension, 'webp');
  assert.equal(parseAndValidateDocumentDataUrl(pdfDataUrl)?.extension, 'pdf');
  assert.ok(normalizeStoredDocumentDataUrl(pngDataUrl)?.startsWith('data:image/png;base64,'));

  // Reject remote URLs, SVG/HTML, oversized files, and spoofed headers
  assert.equal(parseAndValidateDocumentDataUrl('https://evil.example/doc.png'), null);
  assert.equal(
    parseAndValidateDocumentDataUrl(
      `data:image/svg+xml;base64,${Buffer.from('<svg onload=alert(1)/>').toString('base64')}`
    ),
    null
  );
  // HTML disguised as PNG
  const fakePngHtml = `data:image/png;base64,${Buffer.from('<html><script>alert(1)</script></html>').toString('base64')}`;
  assert.equal(parseAndValidateDocumentDataUrl(fakePngHtml), null);

  // Oversized file > MAX_DOCUMENT_BYTES
  const oversized = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(MAX_DOCUMENT_BYTES + 100, 0x41),
  ]);
  assert.equal(
    parseAndValidateDocumentDataUrl(`data:image/png;base64,${oversized.toString('base64')}`),
    null
  );

  // Masking & sanitization strip raw fileUrl and documentNumber
  assert.equal(maskDocumentNumber('DL-234-8910-LAG'), '•••••••••••-LAG');
  assert.equal(maskDocumentNumber('1234'), '••••');

  const sanitized = sanitizeDriverDocumentRecord({
    id: 12,
    driverId: 4,
    docType: 'DRIVERS_LICENSE',
    documentNumber: 'FRSC-99887766',
    fileUrl: pngDataUrl,
    status: 'PENDING',
    verifiedAt: null,
    createdAt: new Date(),
  });
  assert.equal(sanitized.maskedDocumentNumber, '•••••••••7766');
  assert.equal(sanitized.hasFile, true);
  assert.equal('fileUrl' in sanitized, false);
  assert.equal('documentNumber' in sanitized, false);

  // RBAC access: owning driver + ADMIN allowed; other drivers, customers, fleet owners denied
  assert.equal(
    canAccessDriverDocument({ requesterRole: 'DRIVER', requesterUserId: 50, ownerDriverUserId: 50 }),
    true
  );
  assert.equal(
    canAccessDriverDocument({ requesterRole: 'ADMIN', requesterUserId: 1, ownerDriverUserId: 50 }),
    true
  );
  assert.equal(
    canAccessDriverDocument({ requesterRole: 'DRIVER', requesterUserId: 51, ownerDriverUserId: 50 }),
    false
  );
  assert.equal(
    canAccessDriverDocument({ requesterRole: 'CUSTOMER', requesterUserId: 51, ownerDriverUserId: 50 }),
    false
  );
  assert.equal(
    canAccessDriverDocument({
      requesterRole: 'VEHICLE_OWNER',
      requesterUserId: 52,
      ownerDriverUserId: 50,
    }),
    false
  );
});

test('HTTP security integration: 429 Retry-After headers and RBAC document binary headers', async () => {
  const repo = new InMemoryResetRepository();
  repo.seedUser({
    id: 15,
    email: 'driver@prodrivers.ng',
    fullName: 'Driver One',
    isActive: true,
  });
  const mailer = new MemoryMailTransport();
  const resetService = new PasswordResetService({
    repo,
    mailer,
    hashPasswordFn: (pw) => `hashed:${pw}`,
    limiter: new ResetRateLimiter({ store: new InMemoryRateLimitStore() }),
  });

  const pngBytes = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from('PNG_PAYLOAD_TEST'),
  ]);
  const storedDoc = {
    id: 88,
    ownerDriverUserId: 15,
    fileUrl: `data:image/png;base64,${pngBytes.toString('base64')}`,
  };

  const app = express();
  app.use(express.json());

  app.post('/api/auth/password-reset/request', async (req, res) => {
    try {
      const result = await resetService.requestReset({
        email: String(req.body?.email || ''),
        clientIp: '198.51.100.77',
      });
      res.json(result);
    } catch (err) {
      if (err instanceof RateLimitError) {
        res.setHeader('Retry-After', String(err.retryAfterSeconds));
        return res.status(429).json({ error: err.message });
      }
      if (err instanceof ResetValidationError) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      res.status(500).json({ error: 'Unexpected' });
    }
  });

  app.get('/api/driver-documents/:id/file', (req, res) => {
    const role = req.header('x-test-role');
    const userId = Number(req.header('x-test-user-id') || 0);
    if (!role || !userId) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    if (
      !canAccessDriverDocument({
        requesterRole: role,
        requesterUserId: userId,
        ownerDriverUserId: storedDoc.ownerDriverUserId,
      })
    ) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const parsed = parseAndValidateDocumentDataUrl(storedDoc.fileUrl);
    if (!parsed) return res.status(404).json({ error: 'Not found' });
    res.setHeader('Content-Type', parsed.mimeType);
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    return res.send(parsed.buffer);
  });

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // First reset request succeeds with zero code disclosure
    const r1 = await fetch(`${baseUrl}/api/auth/password-reset/request`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'driver@prodrivers.ng' }),
    });
    assert.equal(r1.status, 200);
    const body1 = (await r1.json()) as Record<string, unknown>;
    assert.equal(body1.previewCode, undefined);
    assert.equal(body1.previewResetAvailable, undefined);

    // Immediate second reset hits 429 + Retry-After
    const r2 = await fetch(`${baseUrl}/api/auth/password-reset/request`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'driver@prodrivers.ng' }),
    });
    assert.equal(r2.status, 429);
    assert.ok(Number(r2.headers.get('retry-after')) >= 1);

    // Document endpoint denies unauthenticated and unrelated users
    const unauthRes = await fetch(`${baseUrl}/api/driver-documents/88/file`);
    assert.equal(unauthRes.status, 401);

    const otherUserRes = await fetch(`${baseUrl}/api/driver-documents/88/file`, {
      headers: { 'x-test-role': 'CUSTOMER', 'x-test-user-id': '999' },
    });
    assert.equal(otherUserRes.status, 403);

    // Owning driver and ADMIN succeed with strict no-store + nosniff + sandbox CSP headers
    const ownerRes = await fetch(`${baseUrl}/api/driver-documents/88/file`, {
      headers: { 'x-test-role': 'DRIVER', 'x-test-user-id': '15' },
    });
    assert.equal(ownerRes.status, 200);
    assert.equal(ownerRes.headers.get('content-type'), 'image/png');
    assert.match(ownerRes.headers.get('cache-control') || '', /no-store/);
    assert.equal(ownerRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(ownerRes.headers.get('content-security-policy'), "default-src 'none'; sandbox");
    const receivedBuf = Buffer.from(await ownerRes.arrayBuffer());
    assert.equal(crypto.timingSafeEqual(receivedBuf, pngBytes), true);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  }
});
