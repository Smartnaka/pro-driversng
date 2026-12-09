import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express, { type Request, type Response } from 'express';
import {
  PaymentLifecycleService,
  type BookingRefundOverrides,
  type PaymentRepository,
  type StoredBooking,
  type StoredPayment,
} from '../src/server/payment-lifecycle.ts';
import {
  isSandboxPaymentAllowed,
  PaymentServiceError,
  toKoboExact,
  validatePaystackTransactionMatch,
  verifyPaystackSignature,
} from '../src/server/paystack.ts';

interface LedgerEntry {
  paymentId: number;
  bookingId: number;
  userId: number;
  type: 'CUSTOMER_PAYMENT' | 'PLATFORM_COMMISSION' | 'REFUND';
  amountNgn: number;
  status: string;
  reference: string;
  description: string;
}

interface StatusLogEntry {
  bookingId: number;
  fromStatus: string;
  toStatus: string;
  note: string;
}

interface NotificationEntry {
  userId: number;
  title: string;
  message: string;
}

class InMemoryPaymentRepository implements PaymentRepository {
  bookings = new Map<number, StoredBooking>();
  payments = new Map<number, StoredPayment>();
  transactions: LedgerEntry[] = [];
  statusLogs: StatusLogEntry[] = [];
  notifications: NotificationEntry[] = [];
  private nextPaymentId = 1;

  seedBooking(partial: Partial<StoredBooking> & { id: number }): StoredBooking {
    const booking: StoredBooking = {
      id: partial.id,
      bookingCode: partial.bookingCode ?? `PD-TEST${partial.id}`,
      customerId: partial.customerId ?? 101,
      driverId: partial.driverId ?? 1,
      vehicleId: partial.vehicleId ?? null,
      pickupLocation: partial.pickupLocation ?? 'Victoria Island, Lagos',
      customerEmail: partial.customerEmail ?? 'customer@prodrivers.ng',
      subtotalNgn: partial.subtotalNgn ?? 100000,
      platformFeeNgn: partial.platformFeeNgn ?? 10000,
      totalAmountNgn: partial.totalAmountNgn ?? 110000,
      status: partial.status ?? 'AWAITING_PAYMENT',
      driverDecision: partial.driverDecision ?? 'PENDING',
      ownerDecision: partial.ownerDecision ?? 'PENDING',
      disputeStatus: partial.disputeStatus ?? 'NONE',
    };
    this.bookings.set(booking.id, booking);
    return booking;
  }

  seedPayment(
    partial: Partial<StoredPayment> & { bookingId: number; reference: string }
  ): StoredPayment {
    const id = partial.id ?? this.nextPaymentId++;
    if (id >= this.nextPaymentId) this.nextPaymentId = id + 1;
    const payment: StoredPayment = {
      id,
      bookingId: partial.bookingId,
      reference: partial.reference,
      provider: partial.provider ?? 'PAYSTACK',
      amountNgn: partial.amountNgn ?? 110000,
      currency: partial.currency ?? 'NGN',
      status: partial.status ?? 'PENDING',
      channel: partial.channel ?? null,
      providerPayload: partial.providerPayload ?? null,
      paidAt: partial.paidAt ?? null,
      createdAt: partial.createdAt ?? new Date(),
    };
    this.payments.set(payment.id, payment);
    return payment;
  }

  async findBookingById(bookingId: number): Promise<StoredBooking | null> {
    const b = this.bookings.get(bookingId);
    return b ? { ...b } : null;
  }

  async findPaymentByReference(reference: string): Promise<StoredPayment | null> {
    for (const p of this.payments.values()) {
      if (p.reference === reference) return { ...p };
    }
    return null;
  }

  async findPaymentsByBookingId(bookingId: number): Promise<StoredPayment[]> {
    return Array.from(this.payments.values())
      .filter((p) => p.bookingId === bookingId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map((p) => ({ ...p }));
  }

  async createPendingPayment(params: {
    bookingId: number;
    reference: string;
    amountNgn: number;
    currency: string;
  }): Promise<StoredPayment> {
    return this.seedPayment({
      bookingId: params.bookingId,
      reference: params.reference,
      amountNgn: params.amountNgn,
      currency: params.currency,
      status: 'PENDING',
    });
  }

  async markPendingPaymentFailed(params: {
    paymentId: number;
    bookingId: number;
    customerId: number;
    bookingCode: string;
    reference: string;
    providerPayload: Record<string, unknown>;
    notifyMessage: string;
  }): Promise<void> {
    const payment = this.payments.get(params.paymentId);
    if (!payment || payment.status !== 'PENDING') return;
    payment.status = 'FAILED';
    payment.providerPayload = params.providerPayload;
    this.notifications.push({
      userId: params.customerId,
      title: `Payment Failed (${params.bookingCode})`,
      message: params.notifyMessage,
    });
  }

  async finalizePaidBooking(params: {
    reference: string;
    channel: string;
    providerPayload: Record<string, unknown>;
    actorUserId?: number;
  }) {
    const payment = Array.from(this.payments.values()).find(
      (p) => p.reference === params.reference
    );
    if (!payment) {
      throw new PaymentServiceError(404, 'PAYMENT_NOT_FOUND', 'Payment reference not found.');
    }
    const booking = this.bookings.get(payment.bookingId);
    if (!booking) {
      throw new PaymentServiceError(404, 'BOOKING_NOT_FOUND', 'Associated booking not found.');
    }

    if (payment.status === 'PAID') {
      return {
        payment: { ...payment },
        booking: { ...booking },
        alreadyProcessed: true,
      };
    }

    if (payment.status === 'REFUNDED' || payment.status === 'REFUND_PENDING') {
      throw new PaymentServiceError(
        409,
        'PAYMENT_ALREADY_REFUNDED',
        'This payment has already been refunded.'
      );
    }

    if (
      payment.amountNgn !== booking.totalAmountNgn ||
      payment.currency.toUpperCase() !== 'NGN'
    ) {
      throw new PaymentServiceError(
        400,
        'AMOUNT_MISMATCH',
        'Payment amount or currency does not match booking total.'
      );
    }

    payment.status = 'PAID';
    payment.channel = params.channel;
    payment.providerPayload = params.providerPayload;
    payment.paidAt = new Date();

    const prevStatus = booking.status;
    if (booking.status === 'AWAITING_PAYMENT' || booking.status === 'PENDING') {
      booking.status = 'CONFIRMED';
    }

    if (booking.status !== prevStatus) {
      this.statusLogs.push({
        bookingId: booking.id,
        fromStatus: prevStatus,
        toStatus: booking.status,
        note: `Payment verified (${params.reference} via ${params.channel}).`,
      });
    }

    this.transactions.push(
      {
        paymentId: payment.id,
        bookingId: booking.id,
        userId: booking.customerId,
        type: 'CUSTOMER_PAYMENT',
        amountNgn: payment.amountNgn,
        status: 'RECORDED',
        reference: params.reference,
        description: `Booking payment for ${booking.bookingCode}`,
      },
      {
        paymentId: payment.id,
        bookingId: booking.id,
        userId: booking.customerId,
        type: 'PLATFORM_COMMISSION',
        amountNgn: booking.platformFeeNgn,
        status: 'RECORDED',
        reference: params.reference,
        description: `Platform service fee for ${booking.bookingCode}`,
      }
    );

    this.notifications.push({
      userId: booking.customerId,
      title: `Payment Completed (${booking.bookingCode})`,
      message: `Payment ${params.reference} verified.`,
    });

    return {
      payment: { ...payment },
      booking: { ...booking },
      alreadyProcessed: false,
    };
  }

  async claimRefundLock(paymentId: number): Promise<StoredPayment | null> {
    const payment = this.payments.get(paymentId);
    if (!payment || payment.status !== 'PAID') return null;
    payment.status = 'REFUND_PENDING';
    return { ...payment };
  }

  async releaseRefundLock(paymentId: number): Promise<void> {
    const payment = this.payments.get(paymentId);
    if (payment && payment.status === 'REFUND_PENDING') {
      payment.status = 'PAID';
    }
  }

  async completeRefundInDb(params: {
    bookingId: number;
    paymentId: number;
    actorUserId: number;
    reason: string;
    gatewayRefund: {
      refundId: string | number;
      refundReference: string;
      status: string;
      raw: Record<string, unknown>;
    };
    overrides?: BookingRefundOverrides;
  }): Promise<StoredBooking> {
    const booking = this.bookings.get(params.bookingId);
    const payment = this.payments.get(params.paymentId);
    if (!booking || !payment) {
      throw new PaymentServiceError(404, 'NOT_FOUND', 'Booking or payment not found.');
    }

    const prevStatus = booking.status;
    payment.status = 'REFUNDED';
    payment.providerPayload = {
      ...(payment.providerPayload || {}),
      refund: params.gatewayRefund.raw,
      refundId: params.gatewayRefund.refundId,
      refundReference: params.gatewayRefund.refundReference,
      refundStatus: params.gatewayRefund.status,
    };

    booking.status = 'REFUNDED';
    if (params.overrides?.driverDecision) {
      booking.driverDecision = params.overrides.driverDecision;
    }
    if (params.overrides?.ownerDecision) {
      booking.ownerDecision = params.overrides.ownerDecision;
    }
    if (params.overrides?.disputeStatus) {
      booking.disputeStatus = params.overrides.disputeStatus;
    }

    this.statusLogs.push({
      bookingId: booking.id,
      fromStatus: prevStatus,
      toStatus: 'REFUNDED',
      note: `${params.reason} (${params.gatewayRefund.refundReference})`,
    });

    this.transactions.push({
      paymentId: payment.id,
      bookingId: booking.id,
      userId: booking.customerId,
      type: 'REFUND',
      amountNgn: payment.amountNgn,
      status: params.gatewayRefund.status === 'processed' ? 'SETTLED' : 'PROCESSING',
      reference: params.gatewayRefund.refundReference,
      description: `Paystack refund for ${booking.bookingCode}`,
    });

    this.notifications.push({
      userId: booking.customerId,
      title: `Refund Initiated (${booking.bookingCode})`,
      message: `Refund ${params.gatewayRefund.refundReference} submitted.`,
    });

    return { ...booking };
  }

  async reconcileRefundWebhook(params: {
    transactionReference: string;
    eventType: 'refund.pending' | 'refund.processing' | 'refund.processed' | 'refund.failed';
    gatewayData: Record<string, unknown>;
  }): Promise<{ matched: boolean; statusUpdated: boolean }> {
    const payment = Array.from(this.payments.values()).find(
      (p) => p.reference === params.transactionReference
    );
    if (!payment) return { matched: false, statusUpdated: false };

    const booking = this.bookings.get(payment.bookingId);
    if (!booking) return { matched: false, statusUpdated: false };

    const refundTx = [...this.transactions]
      .reverse()
      .find((t) => t.paymentId === payment.id && t.type === 'REFUND');

    let statusUpdated = false;
    if (params.eventType === 'refund.processed') {
      payment.status = 'REFUNDED';
      booking.status = 'REFUNDED';
      if (refundTx && refundTx.status !== 'SETTLED') {
        refundTx.status = 'SETTLED';
        statusUpdated = true;
      } else if (!refundTx) {
        this.transactions.push({
          paymentId: payment.id,
          bookingId: booking.id,
          userId: booking.customerId,
          type: 'REFUND',
          amountNgn: payment.amountNgn,
          status: 'SETTLED',
          reference: `PSK-WH-${booking.bookingCode}`,
          description: `Paystack webhook refund settled for ${booking.bookingCode}`,
        });
        statusUpdated = true;
      }
      if (statusUpdated) {
        this.notifications.push({
          userId: booking.customerId,
          title: `Refund Settled (${booking.bookingCode})`,
          message: `Refund settled via Paystack webhook.`,
        });
      }
    } else if (params.eventType === 'refund.failed') {
      if (refundTx && refundTx.status !== 'FAILED') {
        refundTx.status = 'FAILED';
        statusUpdated = true;
      }
      this.notifications.push({
        userId: booking.customerId,
        title: `Refund Needs Attention (${booking.bookingCode})`,
        message: `Paystack reported refund.failed for ${booking.bookingCode}.`,
      });
    }

    return { matched: true, statusUpdated };
  }
}

function signWebhookPayload(secretKey: string, body: string): string {
  return crypto.createHmac('sha512', secretKey).update(body).digest('hex');
}

function makeJsonResponse(status: number, body: unknown): globalThis.Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function startTestPaymentServer(service: PaymentLifecycleService) {
  const app = express();
  app.use(
    express.json({
      limit: '1mb',
      verify: (req, _res, buf) => {
        (req as Request & { rawBody?: Buffer }).rawBody = buf;
      },
    })
  );
  app.use((err: unknown, _req: Request, res: Response, next: express.NextFunction) => {
    if (
      err instanceof SyntaxError &&
      'status' in err &&
      (err as { status?: number }).status === 400
    ) {
      return res.status(400).json({ error: 'Malformed JSON request body.' });
    }
    return next(err);
  });

  app.post('/api/payments/initialize', async (req, res) => {
    try {
      const result = await service.initializePayment({
        bookingId: Number(req.body?.bookingId),
        userId: Number(req.header('x-test-user-id') || 101),
        appUrl: 'https://prodrivers.ng',
      });
      res.json(result);
    } catch (err) {
      if (err instanceof PaymentServiceError) {
        return res.status(err.statusCode).json({ error: err.message, code: err.code });
      }
      res.status(500).json({ error: 'Unexpected error' });
    }
  });

  app.post('/api/payments/verify', async (req, res) => {
    try {
      const result = await service.verifyPayment({
        reference: String(req.body?.reference || ''),
        sandboxConfirm: Boolean(req.body?.sandboxConfirm),
        userId: Number(req.header('x-test-user-id') || 101),
        userRole: String(req.header('x-test-user-role') || 'CUSTOMER'),
      });
      res.json(result);
    } catch (err) {
      if (err instanceof PaymentServiceError) {
        return res.status(err.statusCode).json({ error: err.message, code: err.code });
      }
      res.status(500).json({ error: 'Unexpected error' });
    }
  });

  app.post('/api/payments/webhook/paystack', async (req, res) => {
    const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
    const outcome = await service.handleWebhook({
      rawBody,
      signatureHeader: req.headers['x-paystack-signature'],
      parsedBody: req.body,
    });
    res.status(outcome.status).json(outcome.body);
  });

  app.post('/api/bookings/:id/cancel', async (req, res) => {
    try {
      const result = await service.refundPaidBooking({
        bookingId: Number(req.params.id),
        actorUserId: Number(req.header('x-test-user-id') || 101),
        reason: 'Cancelled by customer',
      });
      res.json(result);
    } catch (err) {
      if (err instanceof PaymentServiceError) {
        return res.status(err.statusCode).json({ error: err.message, code: err.code });
      }
      res.status(500).json({ error: 'Unexpected error' });
    }
  });

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      ),
  };
}

test('isSandboxPaymentAllowed blocks production and configured Paystack environments', () => {
  assert.equal(isSandboxPaymentAllowed({ NODE_ENV: 'production' }), false);
  assert.equal(
    isSandboxPaymentAllowed({
      NODE_ENV: 'production',
      PAYSTACK_SECRET_KEY: 'sk_live_abc',
    }),
    false
  );
  assert.equal(
    isSandboxPaymentAllowed({
      NODE_ENV: 'development',
      PAYSTACK_SECRET_KEY: 'sk_test_abc',
    }),
    false
  );
  assert.equal(
    isSandboxPaymentAllowed({
      NODE_ENV: 'development',
      PAYSTACK_SECRET_KEY: '   ',
    }),
    true
  );
});

test('toKoboExact enforces positive integer NGN values', () => {
  assert.equal(toKoboExact(358600), 35860000);
  assert.throws(() => toKoboExact(0), PaymentServiceError);
  assert.throws(() => toKoboExact(-500), PaymentServiceError);
  assert.throws(() => toKoboExact(100.5), PaymentServiceError);
  assert.throws(() => toKoboExact(Number.NaN), PaymentServiceError);
});

test('verifyPaystackSignature validates 128-hex HMAC-SHA512 using timingSafeEqual', () => {
  const secret = 'sk_test_secret_123';
  const payload = '{"event":"charge.success","data":{"reference":"PSK_1"}}';
  const rawBody = Buffer.from(payload, 'utf8');
  const validSig = signWebhookPayload(secret, payload);

  assert.equal(
    verifyPaystackSignature({
      secretKey: secret,
      rawBody,
      signatureHeader: validSig,
    }),
    true
  );
  assert.equal(
    verifyPaystackSignature({
      secretKey: secret,
      rawBody,
      signatureHeader: validSig.toUpperCase(),
    }),
    true
  );
  assert.equal(
    verifyPaystackSignature({
      secretKey: secret,
      rawBody,
      signatureHeader: undefined,
    }),
    false
  );
  assert.equal(
    verifyPaystackSignature({
      secretKey: secret,
      rawBody,
      signatureHeader: 'not-hex',
    }),
    false
  );
  assert.equal(
    verifyPaystackSignature({
      secretKey: secret,
      rawBody: Buffer.from(payload + ' ', 'utf8'),
      signatureHeader: validSig,
    }),
    false
  );
});

test('validatePaystackTransactionMatch enforces exact amount, currency, reference, and status', () => {
  const expected = { reference: 'PSK_PD-1_ABC', amountNgn: 110000, currency: 'NGN' };

  const ok = validatePaystackTransactionMatch(
    {
      status: 'success',
      reference: 'PSK_PD-1_ABC',
      currency: 'NGN',
      amount: 11000000,
      channel: 'card',
    },
    expected
  );
  assert.equal(ok.valid, true);
  assert.equal(ok.channel, 'card');

  const underpaid = validatePaystackTransactionMatch(
    {
      status: 'success',
      reference: 'PSK_PD-1_ABC',
      currency: 'NGN',
      amount: 10999999,
    },
    expected
  );
  assert.equal(underpaid.valid, false);
  assert.match(underpaid.reason || '', /Exact payment amount mismatch/);

  const overpaid = validatePaystackTransactionMatch(
    {
      status: 'success',
      reference: 'PSK_PD-1_ABC',
      currency: 'NGN',
      amount: 11000100,
    },
    expected
  );
  assert.equal(overpaid.valid, false);

  const wrongCurrency = validatePaystackTransactionMatch(
    {
      status: 'success',
      reference: 'PSK_PD-1_ABC',
      currency: 'USD',
      amount: 11000000,
    },
    expected
  );
  assert.equal(wrongCurrency.valid, false);
  assert.match(wrongCurrency.reason || '', /currency mismatch/i);

  const wrongRef = validatePaystackTransactionMatch(
    {
      status: 'success',
      reference: 'PSK_OTHER',
      currency: 'NGN',
      amount: 11000000,
    },
    expected
  );
  assert.equal(wrongRef.valid, false);

  const notSuccess = validatePaystackTransactionMatch(
    {
      status: 'abandoned',
      reference: 'PSK_PD-1_ABC',
      currency: 'NGN',
      amount: 11000000,
    },
    expected
  );
  assert.equal(notSuccess.valid, false);
});

test('Production environment removes sandbox confirmation completely', async () => {
  const repo = new InMemoryPaymentRepository();
  repo.seedBooking({ id: 1, customerId: 101, totalAmountNgn: 150000 });
  repo.seedPayment({
    bookingId: 1,
    reference: 'PSK_PD-TEST1_XYZ',
    amountNgn: 150000,
    status: 'PENDING',
  });

  const prodNoKeyService = new PaymentLifecycleService(repo, {
    env: { NODE_ENV: 'production' },
  });

  await assert.rejects(
    () =>
      prodNoKeyService.initializePayment({
        bookingId: 1,
        userId: 101,
        appUrl: 'https://prodrivers.ng',
      }),
    (err: unknown) =>
      err instanceof PaymentServiceError &&
      err.statusCode === 503 &&
      err.code === 'GATEWAY_UNCONFIGURED'
  );

  await assert.rejects(
    () =>
      prodNoKeyService.verifyPayment({
        reference: 'PSK_PD-TEST1_XYZ',
        sandboxConfirm: true,
        userId: 101,
        userRole: 'CUSTOMER',
      }),
    (err: unknown) =>
      err instanceof PaymentServiceError &&
      err.statusCode === 403 &&
      err.code === 'SANDBOX_DISABLED'
  );

  const prodWithKeyService = new PaymentLifecycleService(repo, {
    env: { NODE_ENV: 'production', PAYSTACK_SECRET_KEY: 'sk_live_prod' },
  });
  await assert.rejects(
    () =>
      prodWithKeyService.verifyPayment({
        reference: 'PSK_PD-TEST1_XYZ',
        sandboxConfirm: true,
        userId: 101,
        userRole: 'CUSTOMER',
      }),
    (err: unknown) =>
      err instanceof PaymentServiceError &&
      err.statusCode === 403 &&
      err.code === 'SANDBOX_DISABLED'
  );

  // Even in development, if PAYSTACK_SECRET_KEY is configured, sandboxConfirm is forbidden
  const devWithKeyService = new PaymentLifecycleService(repo, {
    env: { NODE_ENV: 'development', PAYSTACK_SECRET_KEY: 'sk_test_dev' },
  });
  await assert.rejects(
    () =>
      devWithKeyService.verifyPayment({
        reference: 'PSK_PD-TEST1_XYZ',
        sandboxConfirm: true,
        userId: 101,
        userRole: 'CUSTOMER',
      }),
    (err: unknown) =>
      err instanceof PaymentServiceError &&
      err.statusCode === 403 &&
      err.code === 'SANDBOX_DISABLED'
  );
});

test('Exact amount & currency verification marks tampered payments FAILED and settles valid payments idempotently', async () => {
  const repo = new InMemoryPaymentRepository();
  repo.seedBooking({
    id: 10,
    bookingCode: 'PD-10',
    customerId: 101,
    subtotalNgn: 200000,
    platformFeeNgn: 20000,
    totalAmountNgn: 220000,
    status: 'AWAITING_PAYMENT',
  });

  let verifyCalls = 0;
  let nextGatewayAmount = 21999900; // Tampered underpayment (1 NGN short)
  let nextGatewayCurrency = 'NGN';

  const service = new PaymentLifecycleService(repo, {
    env: { NODE_ENV: 'production', PAYSTACK_SECRET_KEY: 'sk_live_exact' },
    fetchImpl: async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/transaction/initialize')) {
        const body = JSON.parse(String(init?.body || '{}'));
        assert.equal(body.amount, 22000000);
        assert.equal(body.currency, 'NGN');
        return makeJsonResponse(200, {
          status: true,
          data: {
            authorization_url: 'https://checkout.paystack.com/test123',
            access_code: 'acc_123',
            reference: body.reference,
          },
        });
      }
      if (urlStr.includes('/transaction/verify/')) {
        verifyCalls++;
        const ref = decodeURIComponent(urlStr.split('/transaction/verify/')[1]);
        return makeJsonResponse(200, {
          status: true,
          data: {
            status: 'success',
            reference: ref,
            amount: nextGatewayAmount,
            currency: nextGatewayCurrency,
            channel: 'bank_transfer',
          },
        });
      }
      throw new Error(`Unexpected fetch URL: ${urlStr}`);
    },
  });

  const init = await service.initializePayment({
    bookingId: 10,
    userId: 101,
    appUrl: 'https://prodrivers.ng',
  });
  assert.equal(init.mode, 'PAYSTACK_LIVE_TEST');

  // Tampered underpayment must fail and mark PENDING payment FAILED
  await assert.rejects(
    () =>
      service.verifyPayment({
        reference: init.reference,
        userId: 101,
        userRole: 'CUSTOMER',
      }),
    (err: unknown) =>
      err instanceof PaymentServiceError &&
      err.statusCode === 400 &&
      err.code === 'PAYMENT_VERIFICATION_FAILED'
  );
  const failedAttempt = await repo.findPaymentByReference(init.reference);
  assert.equal(failedAttempt?.status, 'FAILED');
  assert.equal((await repo.findBookingById(10))?.status, 'AWAITING_PAYMENT');
  assert.equal(repo.transactions.length, 0);

  // New initialization + wrong currency (USD) fails
  const init2 = await service.initializePayment({
    bookingId: 10,
    userId: 101,
    appUrl: 'https://prodrivers.ng',
  });
  nextGatewayAmount = 22000000;
  nextGatewayCurrency = 'USD';
  await assert.rejects(
    () =>
      service.verifyPayment({
        reference: init2.reference,
        userId: 101,
        userRole: 'CUSTOMER',
      }),
    (err: unknown) =>
      err instanceof PaymentServiceError && err.code === 'PAYMENT_VERIFICATION_FAILED'
  );

  // Valid exact amount + NGN settles booking once and is idempotent on replay
  const init3 = await service.initializePayment({
    bookingId: 10,
    userId: 101,
    appUrl: 'https://prodrivers.ng',
  });
  nextGatewayCurrency = 'NGN';
  nextGatewayAmount = 22000000;

  const first = await service.verifyPayment({
    reference: init3.reference,
    userId: 101,
    userRole: 'CUSTOMER',
  });
  assert.equal(first.alreadyProcessed, false);
  assert.equal(first.payment.status, 'PAID');
  assert.equal(first.booking.status, 'CONFIRMED');
  assert.equal(repo.transactions.length, 2);

  const replay = await service.verifyPayment({
    reference: init3.reference,
    userId: 101,
    userRole: 'CUSTOMER',
  });
  assert.equal(replay.alreadyProcessed, true);
  assert.equal(repo.transactions.length, 2);
  assert.equal(verifyCalls, 3);
});

test('HTTP webhook hardening, charge.failed, refund execution, rollback on failure, concurrency, and refund webhooks', async () => {
  const secretKey = 'sk_live_webhook_test_key';
  const repo = new InMemoryPaymentRepository();
  repo.seedBooking({
    id: 20,
    bookingCode: 'PD-20',
    customerId: 101,
    subtotalNgn: 150000,
    platformFeeNgn: 15000,
    totalAmountNgn: 165000,
    status: 'AWAITING_PAYMENT',
  });
  repo.seedPayment({
    bookingId: 20,
    reference: 'PSK_PD-20_MAIN',
    amountNgn: 165000,
    currency: 'NGN',
    status: 'PENDING',
  });
  repo.seedPayment({
    bookingId: 20,
    reference: 'PSK_PD-20_FAIL',
    amountNgn: 165000,
    currency: 'NGN',
    status: 'PENDING',
  });

  // Unpaid booking #21 for testing cancel without Paystack refund call
  repo.seedBooking({
    id: 21,
    bookingCode: 'PD-21',
    customerId: 101,
    totalAmountNgn: 50000,
    status: 'AWAITING_PAYMENT',
  });

  let refundCalls: Array<{ transaction: string; amount: number; currency: string }> = [];
  let refundMode: 'fail_http' | 'fail_network' | 'pending_async' = 'fail_http';

  const service = new PaymentLifecycleService(repo, {
    env: { NODE_ENV: 'production', PAYSTACK_SECRET_KEY: secretKey },
    fetchImpl: async (url, init) => {
      const urlStr = String(url);
      if (urlStr === 'https://api.paystack.co/refund') {
        const body = JSON.parse(String(init?.body || '{}'));
        refundCalls.push({
          transaction: body.transaction,
          amount: body.amount,
          currency: body.currency,
        });
        if (refundMode === 'fail_network') {
          throw new Error('ECONNRESET');
        }
        if (refundMode === 'fail_http') {
          return makeJsonResponse(502, {
            status: false,
            message: 'Paystack refund gateway timeout',
          });
        }
        // Simulate realistic async Paystack refund that starts as 'pending'
        await new Promise((r) => setTimeout(r, 15));
        return makeJsonResponse(200, {
          status: true,
          message: 'Refund queued for processing',
          data: {
            id: 998877,
            refund_reference: 'PSK-REF-998877',
            status: 'pending',
          },
        });
      }
      throw new Error(`Unexpected fetch call: ${urlStr}`);
    },
  });

  const http = await startTestPaymentServer(service);
  try {
    // 1. Missing or invalid HMAC signature -> 401
    const rawSuccessBody = JSON.stringify({
      event: 'charge.success',
      data: {
        status: 'success',
        reference: 'PSK_PD-20_MAIN',
        amount: 16500000,
        currency: 'NGN',
        channel: 'card',
      },
    });
    const badSigRes = await fetch(`${http.baseUrl}/api/payments/webhook/paystack`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-paystack-signature': '0'.repeat(128),
      },
      body: rawSuccessBody,
    });
    assert.equal(badSigRes.status, 401);

    // 2. Malformed JSON -> 400 clean JSON error
    const malformedRes = await fetch(`${http.baseUrl}/api/payments/webhook/paystack`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-paystack-signature': signWebhookPayload(secretKey, '{bad json'),
      },
      body: '{bad json',
    });
    assert.equal(malformedRes.status, 400);

    // 3. Unknown reference -> 200 ignored
    const unknownBody = JSON.stringify({
      event: 'charge.success',
      data: {
        status: 'success',
        reference: 'PSK_UNKNOWN_999',
        amount: 16500000,
        currency: 'NGN',
      },
    });
    const unknownRes = await fetch(`${http.baseUrl}/api/payments/webhook/paystack`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-paystack-signature': signWebhookPayload(secretKey, unknownBody),
      },
      body: unknownBody,
    });
    assert.equal(unknownRes.status, 200);
    assert.equal(((await unknownRes.json()) as { ignored?: boolean }).ignored, true);

    // 4. Signed charge.success with tampered amount -> rejected & payment marked FAILED
    const tamperedBody = JSON.stringify({
      event: 'charge.success',
      data: {
        status: 'success',
        reference: 'PSK_PD-20_FAIL',
        amount: 100000, // 1,000 NGN instead of 165,000 NGN
        currency: 'NGN',
      },
    });
    const tamperedRes = await fetch(`${http.baseUrl}/api/payments/webhook/paystack`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-paystack-signature': signWebhookPayload(secretKey, tamperedBody),
      },
      body: tamperedBody,
    });
    assert.equal(tamperedRes.status, 200);
    assert.equal(((await tamperedRes.json()) as { rejected?: boolean }).rejected, true);
    assert.equal((await repo.findPaymentByReference('PSK_PD-20_FAIL'))?.status, 'FAILED');
    assert.equal((await repo.findBookingById(20))?.status, 'AWAITING_PAYMENT');

    // 5. Valid charge.success -> confirms booking and records ledger
    const validRes = await fetch(`${http.baseUrl}/api/payments/webhook/paystack`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-paystack-signature': signWebhookPayload(secretKey, rawSuccessBody),
      },
      body: rawSuccessBody,
    });
    assert.equal(validRes.status, 200);
    assert.equal((await repo.findBookingById(20))?.status, 'CONFIRMED');
    assert.equal((await repo.findPaymentByReference('PSK_PD-20_MAIN'))?.status, 'PAID');
    assert.equal(repo.transactions.length, 2);

    // 6. Replay charge.success -> idempotent, no duplicate ledger rows
    const replayRes = await fetch(`${http.baseUrl}/api/payments/webhook/paystack`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-paystack-signature': signWebhookPayload(secretKey, rawSuccessBody),
      },
      body: rawSuccessBody,
    });
    assert.equal(replayRes.status, 200);
    assert.equal(((await replayRes.json()) as { alreadyProcessed?: boolean }).alreadyProcessed, true);
    assert.equal(repo.transactions.length, 2);

    // 7. charge.failed on already-PAID reference does NOT downgrade PAID payment
    const chargeFailedPaidBody = JSON.stringify({
      event: 'charge.failed',
      data: { reference: 'PSK_PD-20_MAIN' },
    });
    const cfRes = await fetch(`${http.baseUrl}/api/payments/webhook/paystack`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-paystack-signature': signWebhookPayload(secretKey, chargeFailedPaidBody),
      },
      body: chargeFailedPaidBody,
    });
    assert.equal(cfRes.status, 200);
    assert.equal((await repo.findPaymentByReference('PSK_PD-20_MAIN'))?.status, 'PAID');

    // 8. Cancelling unpaid booking #21 never calls Paystack /refund
    const unpaidCancelRes = await fetch(`${http.baseUrl}/api/bookings/21/cancel`, {
      method: 'POST',
    });
    assert.equal(unpaidCancelRes.status, 200);
    assert.equal(((await unpaidCancelRes.json()) as { refunded: boolean }).refunded, false);
    assert.equal(refundCalls.length, 0);

    // 9. Paystack refund failure (502 + network error) rolls REFUND_PENDING lock back to PAID
    refundMode = 'fail_http';
    const failRefundRes = await fetch(`${http.baseUrl}/api/bookings/20/cancel`, {
      method: 'POST',
    });
    assert.equal(failRefundRes.status, 502);
    assert.equal((await repo.findPaymentByReference('PSK_PD-20_MAIN'))?.status, 'PAID');
    assert.equal((await repo.findBookingById(20))?.status, 'CONFIRMED');

    refundMode = 'fail_network';
    const netFailRes = await fetch(`${http.baseUrl}/api/bookings/20/cancel`, {
      method: 'POST',
    });
    assert.equal(netFailRes.status, 502);
    assert.equal((await repo.findPaymentByReference('PSK_PD-20_MAIN'))?.status, 'PAID');

    // 10. Concurrent refund attempts execute Paystack /refund only ONCE
    refundCalls = [];
    refundMode = 'pending_async';
    const [r1, r2] = await Promise.all([
      fetch(`${http.baseUrl}/api/bookings/20/cancel`, { method: 'POST' }),
      fetch(`${http.baseUrl}/api/bookings/20/cancel`, { method: 'POST' }),
    ]);
    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409]);
    assert.equal(refundCalls.length, 1);
    assert.deepEqual(refundCalls[0], {
      transaction: 'PSK_PD-20_MAIN',
      amount: 16500000,
      currency: 'NGN',
    });
    assert.equal((await repo.findBookingById(20))?.status, 'REFUNDED');
    assert.equal((await repo.findPaymentByReference('PSK_PD-20_MAIN'))?.status, 'REFUNDED');

    const refundLedgerBeforeWebhook = repo.transactions.find((t) => t.type === 'REFUND');
    assert.equal(refundLedgerBeforeWebhook?.status, 'PROCESSING');
    assert.equal(refundLedgerBeforeWebhook?.reference, 'PSK-REF-998877');

    // 11. Paystack refund.processed webhook settles the REFUND ledger row
    const refundProcessedBody = JSON.stringify({
      event: 'refund.processed',
      data: {
        transaction_reference: 'PSK_PD-20_MAIN',
        refund_reference: 'PSK-REF-998877',
        status: 'processed',
      },
    });
    const whRefundRes = await fetch(`${http.baseUrl}/api/payments/webhook/paystack`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-paystack-signature': signWebhookPayload(secretKey, refundProcessedBody),
      },
      body: refundProcessedBody,
    });
    assert.equal(whRefundRes.status, 200);
    const settledLedger = repo.transactions.find((t) => t.type === 'REFUND');
    assert.equal(settledLedger?.status, 'SETTLED');
  } finally {
    await http.close();
  }
});

test('Production blocks refunding legacy sandbox payments and requires secret key for live refunds', async () => {
  const repo = new InMemoryPaymentRepository();
  repo.seedBooking({ id: 30, bookingCode: 'PD-30', customerId: 101, status: 'CONFIRMED', totalAmountNgn: 80000 });
  repo.seedPayment({
    bookingId: 30,
    reference: 'PSK_PD-30_SBX',
    amountNgn: 80000,
    status: 'PAID',
    channel: 'paystack_test_sandbox',
  });

  const prodService = new PaymentLifecycleService(repo, {
    env: { NODE_ENV: 'production', PAYSTACK_SECRET_KEY: 'sk_live_key' },
  });
  await assert.rejects(
    () =>
      prodService.refundPaidBooking({
        bookingId: 30,
        actorUserId: 1,
        reason: 'Admin refund',
      }),
    (err: unknown) =>
      err instanceof PaymentServiceError &&
      err.statusCode === 403 &&
      err.code === 'SANDBOX_REFUND_FORBIDDEN'
  );

  repo.seedBooking({ id: 31, bookingCode: 'PD-31', customerId: 101, status: 'CONFIRMED', totalAmountNgn: 80000 });
  repo.seedPayment({
    bookingId: 31,
    reference: 'PSK_PD-31_LIVE',
    amountNgn: 80000,
    status: 'PAID',
    channel: 'card',
  });

  const missingKeyService = new PaymentLifecycleService(repo, {
    env: { NODE_ENV: 'production' },
  });
  await assert.rejects(
    () =>
      missingKeyService.refundPaidBooking({
        bookingId: 31,
        actorUserId: 1,
        reason: 'Customer cancel',
      }),
    (err: unknown) =>
      err instanceof PaymentServiceError &&
      err.statusCode === 503 &&
      err.code === 'GATEWAY_UNCONFIGURED'
  );
});
