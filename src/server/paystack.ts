import crypto from 'node:crypto';

export class PaymentServiceError extends Error {
  statusCode: number;
  code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'PaymentServiceError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function isProductionEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === 'production';
}

export function getPaystackSecretKey(env: NodeJS.ProcessEnv = process.env): string {
  return typeof env.PAYSTACK_SECRET_KEY === 'string'
    ? env.PAYSTACK_SECRET_KEY.trim()
    : '';
}

/**
 * Sandbox confirmation is strictly forbidden in production and whenever a real
 * Paystack secret key is configured. It is only allowed in local dev/test
 * environments when PAYSTACK_SECRET_KEY is unset.
 */
export function isSandboxPaymentAllowed(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (isProductionEnv(env)) return false;
  if (getPaystackSecretKey(env)) return false;
  return true;
}

export function toKoboExact(amountNgn: number): number {
  if (!Number.isSafeInteger(amountNgn) || amountNgn <= 0) {
    throw new PaymentServiceError(
      400,
      'INVALID_AMOUNT',
      'Payment amount must be a positive integer in NGN.'
    );
  }
  const kobo = amountNgn * 100;
  if (!Number.isSafeInteger(kobo)) {
    throw new PaymentServiceError(
      400,
      'INVALID_AMOUNT',
      'Payment amount exceeds safe integer precision.'
    );
  }
  return kobo;
}

export function verifyPaystackSignature(params: {
  secretKey: string;
  rawBody: Buffer | undefined;
  signatureHeader: string | string[] | undefined;
}): boolean {
  const { secretKey, rawBody, signatureHeader } = params;
  if (!secretKey || !rawBody || rawBody.length === 0) return false;
  if (typeof signatureHeader !== 'string') return false;

  const normalizedSig = signatureHeader.trim().toLowerCase();
  if (!/^[a-f0-9]{128}$/.test(normalizedSig)) return false;

  const expectedHex = crypto
    .createHmac('sha512', secretKey)
    .update(rawBody)
    .digest('hex');

  const sigBuf = Buffer.from(normalizedSig, 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (sigBuf.length !== expectedBuf.length) return false;

  return crypto.timingSafeEqual(sigBuf, expectedBuf);
}

export interface PaystackTransactionValidationResult {
  valid: boolean;
  reason?: string;
  channel?: string;
  amountKobo?: number;
  currency?: string;
  reference?: string;
}

export function validatePaystackTransactionMatch(
  gatewayData: unknown,
  expected: {
    reference: string;
    amountNgn: number;
    currency: string;
  }
): PaystackTransactionValidationResult {
  if (!gatewayData || typeof gatewayData !== 'object') {
    return { valid: false, reason: 'Missing Paystack transaction payload.' };
  }

  const data = gatewayData as Record<string, unknown>;
  const status = typeof data.status === 'string' ? data.status.toLowerCase() : '';
  if (status !== 'success') {
    return {
      valid: false,
      reason: `Paystack transaction status is "${status || 'unknown'}", expected "success".`,
    };
  }

  const ref = typeof data.reference === 'string' ? data.reference.trim() : '';
  if (!ref || ref !== expected.reference) {
    return {
      valid: false,
      reason: `Payment reference mismatch (received "${ref}", expected "${expected.reference}").`,
    };
  }

  const expectedCurrency = (expected.currency || 'NGN').trim().toUpperCase();
  const actualCurrency =
    typeof data.currency === 'string' ? data.currency.trim().toUpperCase() : '';
  if (!actualCurrency || actualCurrency !== expectedCurrency) {
    return {
      valid: false,
      reason: `Payment currency mismatch (received "${actualCurrency || 'none'}", expected "${expectedCurrency}").`,
    };
  }

  const expectedKobo = toKoboExact(expected.amountNgn);
  const actualAmount = data.amount;
  if (
    typeof actualAmount !== 'number' ||
    !Number.isSafeInteger(actualAmount) ||
    actualAmount !== expectedKobo
  ) {
    return {
      valid: false,
      reason: `Exact payment amount mismatch (received ${String(actualAmount)} kobo, expected ${expectedKobo} kobo).`,
    };
  }

  return {
    valid: true,
    channel: typeof data.channel === 'string' && data.channel ? data.channel : 'paystack',
    amountKobo: actualAmount,
    currency: actualCurrency,
    reference: ref,
  };
}

export type FetchLike = typeof fetch;

export async function initializePaystackTransaction(params: {
  secretKey: string;
  email: string;
  amountNgn: number;
  reference: string;
  currency: string;
  callbackUrl: string;
  metadata: Record<string, unknown>;
  fetchImpl?: FetchLike;
}) {
  const fetchFn = params.fetchImpl ?? fetch;
  const amountKobo = toKoboExact(params.amountNgn);
  const currency = (params.currency || 'NGN').trim().toUpperCase();

  let paystackRes: globalThis.Response;
  try {
    paystackRes = await fetchFn('https://api.paystack.co/transaction/initialize', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${params.secretKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        email: params.email,
        amount: amountKobo,
        reference: params.reference,
        currency,
        callback_url: params.callbackUrl,
        metadata: params.metadata,
      }),
    });
  } catch {
    throw new PaymentServiceError(
      502,
      'PAYSTACK_NETWORK_ERROR',
      'Unable to reach Paystack checkout service.'
    );
  }

  const data = (await paystackRes.json().catch(() => ({}))) as {
    status?: boolean;
    message?: string;
    data?: {
      authorization_url?: string;
      access_code?: string;
      reference?: string;
    };
  };

  if (!paystackRes.ok || !data.status || !data.data?.authorization_url) {
    throw new PaymentServiceError(
      502,
      'PAYSTACK_INIT_FAILED',
      data.message || 'Paystack initialization failed.'
    );
  }

  return {
    authorizationUrl: data.data.authorization_url,
    accessCode: data.data.access_code || '',
    reference: data.data.reference || params.reference,
  };
}

export async function verifyPaystackTransaction(params: {
  secretKey: string;
  reference: string;
  fetchImpl?: FetchLike;
}) {
  const fetchFn = params.fetchImpl ?? fetch;
  let verifyRes: globalThis.Response;
  try {
    verifyRes = await fetchFn(
      `https://api.paystack.co/transaction/verify/${encodeURIComponent(params.reference)}`,
      {
        headers: {
          Authorization: `Bearer ${params.secretKey}`,
        },
      }
    );
  } catch {
    throw new PaymentServiceError(
      502,
      'PAYSTACK_NETWORK_ERROR',
      'Unable to reach Paystack verification service.'
    );
  }

  const payload = (await verifyRes.json().catch(() => ({}))) as {
    status?: boolean;
    message?: string;
    data?: Record<string, unknown>;
  };

  return {
    ok: verifyRes.ok && Boolean(payload.status),
    message: payload.message,
    data: payload.data,
  };
}

export interface PaystackRefundResult {
  refundId: string | number;
  refundReference: string;
  status: string;
  amountKobo: number;
  currency: string;
  raw: Record<string, unknown>;
}

export async function createPaystackRefund(params: {
  secretKey: string;
  transactionReference: string;
  amountNgn: number;
  currency: string;
  customerNote: string;
  merchantNote: string;
  fetchImpl?: FetchLike;
}): Promise<PaystackRefundResult> {
  const fetchFn = params.fetchImpl ?? fetch;
  const amountKobo = toKoboExact(params.amountNgn);
  const currency = (params.currency || 'NGN').trim().toUpperCase();

  let refundRes: globalThis.Response;
  try {
    refundRes = await fetchFn('https://api.paystack.co/refund', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${params.secretKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        transaction: params.transactionReference,
        amount: amountKobo,
        currency,
        customer_note: params.customerNote,
        merchant_note: params.merchantNote,
      }),
    });
  } catch {
    throw new PaymentServiceError(
      502,
      'PAYSTACK_REFUND_NETWORK_ERROR',
      'Unable to reach Paystack refund service. Booking payment remains intact; please retry.'
    );
  }

  const payload = (await refundRes.json().catch(() => ({}))) as {
    status?: boolean;
    message?: string;
    data?: Record<string, unknown>;
  };

  if (!refundRes.ok || !payload.status || !payload.data) {
    throw new PaymentServiceError(
      502,
      'PAYSTACK_REFUND_FAILED',
      payload.message || 'Paystack refund could not be completed.'
    );
  }

  const refundId =
    typeof payload.data.id === 'number' || typeof payload.data.id === 'string'
      ? payload.data.id
      : params.transactionReference;
  const refundReference =
    typeof payload.data.refund_reference === 'string' && payload.data.refund_reference
      ? payload.data.refund_reference
      : `PSK-REF-${String(refundId)}`;
  const refundStatus =
    typeof payload.data.status === 'string' && payload.data.status
      ? payload.data.status.toLowerCase()
      : 'pending';

  return {
    refundId,
    refundReference,
    status: refundStatus,
    amountKobo,
    currency,
    raw: payload.data,
  };
}
