import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { getTableColumns } from 'drizzle-orm';
import { verification } from '../src/db/schema.ts';
import {
  normalizeAuthError,
  validateResetConfirmFields,
  validateResetRequestFields,
} from '../src/lib/auth-errors.ts';
import { auth } from '../src/server/better-auth.ts';
import { EnvMailTransport } from '../src/server/mailer.ts';

test('1. Better Auth configures password reset TTL, session revocation, and verification table', () => {
  const emailPw = auth.options.emailAndPassword;
  assert.ok(emailPw);
  assert.equal(emailPw.enabled, true);
  assert.equal(emailPw.minPasswordLength, 8);
  assert.equal(emailPw.revokeSessionsOnPasswordReset, true);
  assert.equal(emailPw.resetPasswordTokenExpiresIn, 15 * 60);
  assert.equal(typeof emailPw.sendResetPassword, 'function');

  const cols = getTableColumns(verification);
  assert.ok(cols.identifier);
  assert.ok(cols.value);
  assert.ok(cols.expiresAt);
});

test('2. EnvMailTransport delivers Better Auth reset links via configured webhook and fails closed in production when unconfigured', async () => {
  const received: Array<{ to: string; subject: string; text: string; html: string }> = [];
  const webhookServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8');
    });
    req.on('end', () => {
      received.push(JSON.parse(body));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  await new Promise<void>((resolve) => webhookServer.listen(0, '127.0.0.1', resolve));
  const prevEnv = { ...process.env };

  try {
    const { port } = webhookServer.address() as AddressInfo;
    process.env.EMAIL_WEBHOOK_URL = `http://127.0.0.1:${port}/send`;
    delete process.env.RESEND_API_KEY;
    delete process.env.SMTP_HOST;

    const configuredMailer = new EnvMailTransport();
    assert.equal(configuredMailer.isConfigured, true);

    const resetUrl = 'https://pro-driversng.vercel.app/reset-password?token=opaque_token_xyz';
    await configuredMailer.sendPasswordReset({
      to: 'driver@prodrivers.ng',
      fullName: 'Emeka <Driver>',
      resetUrl,
      resetToken: 'opaque_token_xyz',
      expiresInMinutes: 15,
    });

    assert.equal(received.length, 1);
    assert.equal(received[0].to, 'driver@prodrivers.ng');
    assert.ok(received[0].text.includes(resetUrl));
    assert.ok(received[0].text.includes('opaque_token_xyz'));
    assert.ok(received[0].html.includes('Emeka &lt;Driver&gt;'));
    assert.equal(received[0].html.includes('<Driver>'), false);

    // Production without any transport must fail closed
    delete process.env.EMAIL_WEBHOOK_URL;
    process.env.NODE_ENV = 'production';
    const unconfiguredMailer = new EnvMailTransport();
    assert.equal(unconfiguredMailer.isConfigured, false);
    await assert.rejects(
      () =>
        unconfiguredMailer.sendPasswordReset({
          to: 'driver@prodrivers.ng',
          fullName: 'Emeka',
          resetUrl,
          resetToken: 'opaque_token_xyz',
          expiresInMinutes: 15,
        }),
      /No outbound email transport configured/
    );
  } finally {
    process.env = prevEnv;
    await new Promise<void>((resolve) => webhookServer.close(() => resolve()));
  }
});

test('3. Client reset validation and Better Auth token error normalization map cleanly', () => {
  assert.ok(validateResetRequestFields({ email: 'invalid-email' }).email);
  assert.deepEqual(validateResetRequestFields({ email: 'rider@prodrivers.ng' }), {});

  const missingTokenErrs = validateResetConfirmFields({
    token: '   ',
    newPassword: 'ValidPassword1',
    confirmPassword: 'ValidPassword1',
  });
  assert.ok(missingTokenErrs.token);

  const mismatchErrs = validateResetConfirmFields({
    token: 'tok_abc123',
    newPassword: 'ValidPassword1',
    confirmPassword: 'OtherPassword2',
  });
  assert.ok(mismatchErrs.confirmPassword);

  const weakErrs = validateResetConfirmFields({
    token: 'tok_abc123',
    newPassword: 'short',
    confirmPassword: 'short',
  });
  assert.ok(weakErrs.newPassword);

  assert.deepEqual(
    validateResetConfirmFields({
      token: 'tok_abc123',
      newPassword: 'ValidPassword1',
      confirmPassword: 'ValidPassword1',
    }),
    {}
  );

  assert.equal(
    normalizeAuthError({ code: 'INVALID_TOKEN' }).code,
    'INVALID_RESET_TOKEN'
  );
  assert.equal(
    normalizeAuthError({ code: 'TOKEN_EXPIRED' }).code,
    'RESET_TOKEN_EXPIRED'
  );
});
