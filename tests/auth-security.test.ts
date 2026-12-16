import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { hashPassword, verifyPassword } from 'better-auth/crypto';
import express from 'express';
import { app as liveApp } from '../src/server/app.ts';
import {
  getBetterAuthSecret,
  isConfiguredAdminEmail,
  parseAdminEmails,
  resolveRoleAssignment,
  validateProductionAuthConfig,
  verifyAdminBootstrapToken,
} from '../src/server/auth.ts';
import {
  canAccessDriverDocument,
  maskDocumentNumber,
  MAX_DOCUMENT_BYTES,
  normalizeStoredDocumentDataUrl,
  parseAndValidateDocumentDataUrl,
  sanitizeDriverDocumentRecord,
} from '../src/server/identity-docs.ts';
import { EnvMailTransport } from '../src/server/mailer.ts';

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
          resetUrl: 'https://pro-driversng.vercel.app/reset-password?token=tok_123',
          resetToken: 'tok_123',
          expiresInMinutes: 15,
        }),
      /No outbound email transport configured/
    );
  } finally {
    process.env = prevEnv;
  }
});

test('Production BETTER_AUTH_SECRET enforcement fails fast when missing or weak', async () => {
  assert.throws(
    () => getBetterAuthSecret({ NODE_ENV: 'production' }),
    /BETTER_AUTH_SECRET must be set to at least 32 characters/
  );
  assert.throws(
    () =>
      validateProductionAuthConfig({
        NODE_ENV: 'production',
        BETTER_AUTH_SECRET: 'too-short',
      }),
    /BETTER_AUTH_SECRET/
  );
  assert.throws(
    () =>
      validateProductionAuthConfig({
        VERCEL_ENV: 'production',
        BETTER_AUTH_SECRET: '',
      }),
    /BETTER_AUTH_SECRET/
  );

  const strongSecret = 'prod_secret_at_least_32_characters_long_12345';
  assert.equal(
    getBetterAuthSecret({
      NODE_ENV: 'production',
      BETTER_AUTH_SECRET: strongSecret,
    }),
    strongSecret
  );
  assert.ok(getBetterAuthSecret({ NODE_ENV: 'development' }).length >= 32);

  const hash = await hashPassword('DriverSecret!2026');
  assert.equal(await verifyPassword({ hash, password: 'DriverSecret!2026' }), true);
  assert.equal(await verifyPassword({ hash, password: 'WrongSecret!2026' }), false);
});

test('Hardcoded admin email is removed; admin elevation requires verified email + ADMIN_EMAILS or bootstrap token', () => {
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

  // Bootstrap token verification enforces >=32 chars & timing-safe match
  assert.equal(verifyAdminBootstrapToken('short', { ADMIN_BOOTSTRAP_TOKEN: 'short' }), false);
  const bootstrapSecret = 'bootstrap_secret_token_minimum_32_chars_ok';
  assert.equal(
    verifyAdminBootstrapToken(bootstrapSecret, { ADMIN_BOOTSTRAP_TOKEN: bootstrapSecret }),
    true
  );
  assert.equal(
    verifyAdminBootstrapToken('wrong_secret_token_minimum_32_chars_ok!!!!', {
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
  const fakePngHtml = `data:image/png;base64,${Buffer.from('<html><script>alert(1)</script></html>').toString('base64')}`;
  assert.equal(parseAndValidateDocumentDataUrl(fakePngHtml), null);

  const oversized = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(MAX_DOCUMENT_BYTES + 100, 0x41),
  ]);
  assert.equal(
    parseAndValidateDocumentDataUrl(`data:image/png;base64,${oversized.toString('base64')}`),
    null
  );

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

test('HTTP security integration: Better Auth blocks ADMIN signup and RBAC document binary headers stay strict', async () => {
  const pngBytes = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from('PNG_PAYLOAD_TEST'),
  ]);
  const storedDoc = {
    id: 88,
    ownerDriverUserId: 15,
    fileUrl: `data:image/png;base64,${pngBytes.toString('base64')}`,
  };

  const docApp = express();
  docApp.get('/api/driver-documents/:id/file', (req, res) => {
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

  const liveServer = await new Promise<ReturnType<typeof liveApp.listen>>((resolve) => {
    const s = liveApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  const docServer = await new Promise<ReturnType<typeof docApp.listen>>((resolve) => {
    const s = docApp.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const liveBase = `http://127.0.0.1:${(liveServer.address() as AddressInfo).port}`;
    const docBase = `http://127.0.0.1:${(docServer.address() as AddressInfo).port}`;

    // Better Auth rejects ADMIN role on signup before hitting the database
    const adminSignupRes = await fetch(`${liveBase}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'hacker@prodrivers.ng',
        password: 'StrongPassword!123',
        name: 'Hacker',
        role: 'ADMIN',
      }),
    });
    assert.equal(adminSignupRes.status, 403);

    // Better Auth rejects role updates on /update-user
    const roleUpdateRes = await fetch(`${liveBase}/api/auth/update-user`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'ADMIN' }),
    });
    assert.equal(roleUpdateRes.status === 401 || roleUpdateRes.status === 403, true);

    // Document endpoint denies unauthenticated and unrelated users
    const unauthRes = await fetch(`${docBase}/api/driver-documents/88/file`);
    assert.equal(unauthRes.status, 401);

    const otherUserRes = await fetch(`${docBase}/api/driver-documents/88/file`, {
      headers: { 'x-test-role': 'CUSTOMER', 'x-test-user-id': '999' },
    });
    assert.equal(otherUserRes.status, 403);

    const ownerRes = await fetch(`${docBase}/api/driver-documents/88/file`, {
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
      liveServer.close((err) => (err ? reject(err) : resolve()))
    );
    await new Promise<void>((resolve, reject) =>
      docServer.close((err) => (err ? reject(err) : resolve()))
    );
  }
});
