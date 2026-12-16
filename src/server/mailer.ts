import net from 'node:net';
import tls from 'node:tls';

export interface ResetEmailPayload {
  to: string;
  fullName: string;
  resetUrl?: string;
  resetToken?: string;
  resetCode?: string;
  expiresInMinutes: number;
}

export interface MailTransport {
  readonly isConfigured: boolean;
  sendPasswordReset(payload: ResetEmailPayload): Promise<void>;
}

function buildResetEmailContent(payload: ResetEmailPayload) {
  const subject = 'Reset Your ProDrivers Password';
  const resetSecretOrLink = payload.resetUrl || payload.resetToken || payload.resetCode || '';
  const textLines = [
    `Hello ${payload.fullName || 'there'},`,
    '',
    'We received a request to reset your ProDrivers account password.',
  ];

  if (payload.resetUrl) {
    textLines.push(`Open this secure link to set a new password: ${payload.resetUrl}`);
  }
  if (payload.resetToken) {
    textLines.push(`Reset token: ${payload.resetToken}`);
  } else if (payload.resetCode) {
    textLines.push(`Your verification code is: ${payload.resetCode}`);
  }

  textLines.push(
    '',
    `This reset request expires in ${payload.expiresInMinutes} minutes.`,
    'If you did not request a password reset, you can safely ignore this email.'
  );
  const text = textLines.join('\n');

  const html = `
    <div style="font-family: Inter, Arial, sans-serif; max-width: 520px; margin: 0 auto; color: #111315;">
      <h2 style="margin-bottom: 12px;">ProDrivers Password Reset</h2>
      <p>Hello ${escapeHtml(payload.fullName || 'there')},</p>
      <p>We received a request to reset your ProDrivers account password.</p>
      ${
        payload.resetUrl
          ? `<p style="margin: 18px 0;">
               <a href="${escapeHtml(payload.resetUrl)}" style="display: inline-block; padding: 12px 20px; background: #0f4c3a; color: #ffffff; text-decoration: none; border-radius: 8px; font-weight: 600;">
                 Set New Password
               </a>
             </p>
             <p style="font-size: 12px; color: #525866; word-break: break-all;">Or copy this link: ${escapeHtml(payload.resetUrl)}</p>`
          : `<p style="font-family: monospace; font-size: 20px; font-weight: 700; letter-spacing: 0.08em; padding: 14px 18px; background: #F5F6F8; border-radius: 8px; display: inline-block;">
               ${escapeHtml(resetSecretOrLink)}
             </p>`
      }
      <p style="font-size: 13px; color: #525866;">This link expires in ${payload.expiresInMinutes} minutes. If you did not request this change, you can ignore this email.</p>
    </div>
  `.trim();

  return { subject, text, html };
}

function escapeHtml(input: string): string {
  return input
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function readSmtpLine(socket: net.Socket | tls.TLSSocket): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      // Multi-line SMTP responses have '-' at index 3 until final line has ' '
      for (const line of lines) {
        if (/^\d{3} /.test(line)) {
          cleanup();
          resolve(buffer.trim());
          return;
        }
      }
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      socket.off('data', onData);
      socket.off('error', onError);
    };
    socket.on('data', onData);
    socket.on('error', onError);
  });
}

async function sendSmtpCommand(
  socket: net.Socket | tls.TLSSocket,
  command: string,
  expectedPrefix: string
): Promise<string> {
  socket.write(`${command}\r\n`);
  const resp = await readSmtpLine(socket);
  if (!resp.startsWith(expectedPrefix)) {
    throw new Error(`SMTP error after "${command.split(' ')[0]}": ${resp}`);
  }
  return resp;
}

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

async function sendViaSmtp(
  config: {
    host: string;
    port: number;
    secure: boolean;
    user?: string;
    pass?: string;
    from: string;
  },
  to: string,
  subject: string,
  text: string
): Promise<void> {
  const connectTimeoutMs = 10_000;
  let socket: net.Socket | tls.TLSSocket = config.secure
    ? tls.connect({ host: config.host, port: config.port, servername: config.host })
    : net.connect({ host: config.host, port: config.port });

  socket.setTimeout(connectTimeoutMs, () => {
    socket.destroy(new Error('SMTP connection timed out.'));
  });

  try {
    const greeting = await readSmtpLine(socket);
    if (!greeting.startsWith('220')) {
      throw new Error(`Unexpected SMTP greeting: ${greeting}`);
    }

    const ehloResp = await sendSmtpCommand(socket, 'EHLO prodrivers.local', '250');

    if (!config.secure && config.port !== 25 && ehloResp.includes('STARTTLS')) {
      await sendSmtpCommand(socket, 'STARTTLS', '220');
      socket = tls.connect({ socket, servername: config.host });
      socket.setTimeout(connectTimeoutMs, () => {
        socket.destroy(new Error('SMTP TLS connection timed out.'));
      });
      await sendSmtpCommand(socket, 'EHLO prodrivers.local', '250');
    }

    if (config.user && config.pass) {
      await sendSmtpCommand(socket, 'AUTH LOGIN', '334');
      await sendSmtpCommand(
        socket,
        Buffer.from(config.user, 'utf8').toString('base64'),
        '334'
      );
      await sendSmtpCommand(
        socket,
        Buffer.from(config.pass, 'utf8').toString('base64'),
        '235'
      );
    }

    const cleanFrom = sanitizeHeaderValue(config.from);
    const cleanTo = sanitizeHeaderValue(to);
    const cleanSubject = sanitizeHeaderValue(subject);

    await sendSmtpCommand(socket, `MAIL FROM:<${cleanFrom}>`, '250');
    await sendSmtpCommand(socket, `RCPT TO:<${cleanTo}>`, '250');
    await sendSmtpCommand(socket, 'DATA', '354');

    const bodyLines = text
      .split(/\r?\n/)
      .map((line) => (line.startsWith('.') ? `.${line}` : line))
      .join('\r\n');

    const message = [
      `From: ProDrivers <${cleanFrom}>`,
      `To: <${cleanTo}>`,
      `Subject: ${cleanSubject}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      bodyLines,
      '.',
    ].join('\r\n');

    await sendSmtpCommand(socket, message, '250');
    socket.write('QUIT\r\n');
  } finally {
    socket.end();
  }
}

export class EnvMailTransport implements MailTransport {
  private get resendApiKey(): string {
    return process.env.RESEND_API_KEY?.trim() || '';
  }

  private get webhookUrl(): string {
    return process.env.EMAIL_WEBHOOK_URL?.trim() || '';
  }

  private get smtpHost(): string {
    return process.env.SMTP_HOST?.trim() || '';
  }

  private get emailFrom(): string {
    return process.env.EMAIL_FROM?.trim() || 'no-reply@prodrivers.ng';
  }

  get isConfigured(): boolean {
    return Boolean(this.resendApiKey || this.webhookUrl || this.smtpHost);
  }

  async sendPasswordReset(payload: ResetEmailPayload): Promise<void> {
    const { subject, text, html } = buildResetEmailContent(payload);

    if (this.resendApiKey) {
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.resendApiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: this.emailFrom,
          to: [payload.to],
          subject,
          text,
          html,
        }),
      });
      if (!response.ok) {
        const errBody = await response.text().catch(() => '');
        throw new Error(`Email delivery failed (${response.status}): ${errBody}`);
      }
      return;
    }

    if (this.webhookUrl) {
      const response = await fetch(this.webhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(process.env.EMAIL_WEBHOOK_TOKEN
            ? { Authorization: `Bearer ${process.env.EMAIL_WEBHOOK_TOKEN}` }
            : {}),
        },
        body: JSON.stringify({
          type: 'password_reset',
          from: this.emailFrom,
          to: payload.to,
          subject,
          text,
          html,
        }),
      });
      if (!response.ok) {
        throw new Error(`Email webhook delivery failed (${response.status})`);
      }
      return;
    }

    if (this.smtpHost) {
      const port = Number(process.env.SMTP_PORT || 587);
      const secure = process.env.SMTP_SECURE === 'true' || port === 465;
      await sendViaSmtp(
        {
          host: this.smtpHost,
          port,
          secure,
          user: process.env.SMTP_USER?.trim() || undefined,
          pass: process.env.SMTP_PASS || undefined,
          from: this.emailFrom,
        },
        payload.to,
        subject,
        text
      );
      return;
    }

    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        'No outbound email transport configured (set RESEND_API_KEY, EMAIL_WEBHOOK_URL, or SMTP_HOST).'
      );
    }

    // Non-production fallback: never disclose codes over HTTP responses.
    console.warn(
      `[DEV EMAIL] Password reset email transport not configured; suppressed delivery for ${payload.to}. Configure RESEND_API_KEY, EMAIL_WEBHOOK_URL, or SMTP_HOST to send outbound reset codes.`
    );
  }
}
