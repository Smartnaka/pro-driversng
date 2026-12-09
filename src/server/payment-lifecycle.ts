import crypto from 'node:crypto';
import {
  createPaystackRefund,
  getPaystackSecretKey,
  initializePaystackTransaction,
  isProductionEnv,
  isSandboxPaymentAllowed,
  PaymentServiceError,
  toKoboExact,
  validatePaystackTransactionMatch,
  verifyPaystackSignature,
  verifyPaystackTransaction,
  type FetchLike,
} from './paystack.ts';

export interface StoredBooking {
  id: number;
  bookingCode: string;
  customerId: number;
  driverId: number | null;
  vehicleId: number | null;
  pickupLocation: string;
  customerEmail: string;
  subtotalNgn: number;
  platformFeeNgn: number;
  totalAmountNgn: number;
  status: string;
  driverDecision: string | null;
  ownerDecision: string | null;
  disputeStatus: string | null;
}

export interface StoredPayment {
  id: number;
  bookingId: number;
  reference: string;
  provider: string;
  amountNgn: number;
  currency: string;
  status: string;
  channel: string | null;
  providerPayload: Record<string, unknown> | null;
  paidAt: Date | null;
  createdAt: Date;
}

export interface BookingRefundOverrides {
  driverDecision?: 'REJECTED';
  ownerDecision?: 'REJECTED';
  disputeStatus?: string;
}

export interface PaymentRepository {
  findBookingById(bookingId: number): Promise<StoredBooking | null>;
  findPaymentByReference(reference: string): Promise<StoredPayment | null>;
  findPaymentsByBookingId(bookingId: number): Promise<StoredPayment[]>;
  createPendingPayment(params: {
    bookingId: number;
    reference: string;
    amountNgn: number;
    currency: string;
  }): Promise<StoredPayment>;
  markPendingPaymentFailed(params: {
    paymentId: number;
    bookingId: number;
    customerId: number;
    bookingCode: string;
    reference: string;
    providerPayload: Record<string, unknown>;
    notifyMessage: string;
  }): Promise<void>;
  finalizePaidBooking(params: {
    reference: string;
    channel: string;
    providerPayload: Record<string, unknown>;
    actorUserId?: number;
  }): Promise<{
    payment: StoredPayment;
    booking: StoredBooking;
    alreadyProcessed: boolean;
  }>;
  claimRefundLock(paymentId: number): Promise<StoredPayment | null>;
  releaseRefundLock(paymentId: number): Promise<void>;
  completeRefundInDb(params: {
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
  }): Promise<StoredBooking>;
  reconcileRefundWebhook(params: {
    transactionReference: string;
    eventType: 'refund.pending' | 'refund.processing' | 'refund.processed' | 'refund.failed';
    gatewayData: Record<string, unknown>;
  }): Promise<{ matched: boolean; statusUpdated: boolean }>;
}

export interface PaymentLifecycleOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
}

export class PaymentLifecycleService {
  private repo: PaymentRepository;
  private env: NodeJS.ProcessEnv;
  private fetchImpl?: FetchLike;

  constructor(repo: PaymentRepository, options: PaymentLifecycleOptions = {}) {
    this.repo = repo;
    this.env = options.env ?? process.env;
    this.fetchImpl = options.fetchImpl;
  }

  async initializePayment(params: {
    bookingId: number;
    userId: number;
    appUrl: string;
  }) {
    if (!Number.isInteger(params.bookingId) || params.bookingId <= 0) {
      throw new PaymentServiceError(400, 'INVALID_BOOKING_ID', 'Valid bookingId is required.');
    }

    const booking = await this.repo.findBookingById(params.bookingId);
    if (!booking || booking.customerId !== params.userId) {
      throw new PaymentServiceError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
    }

    if (booking.status !== 'AWAITING_PAYMENT' && booking.status !== 'PENDING') {
      throw new PaymentServiceError(
        400,
        'BOOKING_NOT_PAYABLE',
        'This booking is no longer awaiting payment.'
      );
    }

    const existingPayments = await this.repo.findPaymentsByBookingId(booking.id);
    if (existingPayments.some((p) => p.status === 'PAID' || p.status === 'REFUND_PENDING')) {
      throw new PaymentServiceError(
        409,
        'ALREADY_PAID',
        'This booking has already been paid for.'
      );
    }

    const paystackKey = getPaystackSecretKey(this.env);
    if (!paystackKey && !isSandboxPaymentAllowed(this.env)) {
      throw new PaymentServiceError(
        503,
        'GATEWAY_UNCONFIGURED',
        'Paystack payment gateway is not configured for this environment.'
      );
    }

    // Validate exact integer Naira amount prior to creating payment attempt
    toKoboExact(booking.totalAmountNgn);

    const reference = `PSK_${booking.bookingCode}_${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

    const pendingPayment = await this.repo.createPendingPayment({
      bookingId: booking.id,
      reference,
      amountNgn: booking.totalAmountNgn,
      currency: 'NGN',
    });

    if (!paystackKey) {
      return {
        mode: 'SANDBOX_UNCONFIGURED' as const,
        reference,
        amountNgn: booking.totalAmountNgn,
        currency: 'NGN',
        message:
          'Non-production sandbox mode active (PAYSTACK_SECRET_KEY unset). Disabled automatically in production.',
      };
    }

    try {
      const initialized = await initializePaystackTransaction({
        secretKey: paystackKey,
        email: booking.customerEmail,
        amountNgn: booking.totalAmountNgn,
        reference,
        currency: 'NGN',
        callbackUrl: `${params.appUrl}/dashboard?verify_ref=${encodeURIComponent(reference)}`,
        metadata: {
          bookingId: booking.id,
          bookingCode: booking.bookingCode,
        },
        fetchImpl: this.fetchImpl,
      });

      return {
        mode: 'PAYSTACK_LIVE_TEST' as const,
        reference: initialized.reference,
        authorizationUrl: initialized.authorizationUrl,
        accessCode: initialized.accessCode,
        amountNgn: booking.totalAmountNgn,
        currency: 'NGN',
      };
    } catch (err) {
      await this.repo.markPendingPaymentFailed({
        paymentId: pendingPayment.id,
        bookingId: booking.id,
        customerId: booking.customerId,
        bookingCode: booking.bookingCode,
        reference,
        providerPayload: {
          error: err instanceof Error ? err.message : 'Initialization failed',
        },
        notifyMessage: `Could not start Paystack checkout for ${booking.bookingCode}. Please try again.`,
      });
      throw err;
    }
  }

  async verifyPayment(params: {
    reference: string;
    sandboxConfirm?: boolean;
    userId: number;
    userRole: string;
  }) {
    const reference = String(params.reference || '').trim();
    if (!reference) {
      throw new PaymentServiceError(400, 'MISSING_REFERENCE', 'Payment reference is required.');
    }

    const payment = await this.repo.findPaymentByReference(reference);
    if (!payment) {
      throw new PaymentServiceError(404, 'PAYMENT_NOT_FOUND', 'Payment reference not found.');
    }

    const booking = await this.repo.findBookingById(payment.bookingId);
    if (
      !booking ||
      (booking.customerId !== params.userId && params.userRole !== 'ADMIN')
    ) {
      throw new PaymentServiceError(
        403,
        'UNAUTHORIZED_PAYMENT_VERIFY',
        'Unauthorized payment verification.'
      );
    }

    const paystackKey = getPaystackSecretKey(this.env);
    const sandboxRequested = Boolean(params.sandboxConfirm);

    if (sandboxRequested && (isProductionEnv(this.env) || Boolean(paystackKey))) {
      throw new PaymentServiceError(
        403,
        'SANDBOX_DISABLED',
        'Sandbox payment confirmation is disabled in this environment.'
      );
    }

    if (!paystackKey) {
      if (isProductionEnv(this.env)) {
        throw new PaymentServiceError(
          503,
          'GATEWAY_UNCONFIGURED',
          'Paystack payment gateway is not configured for production.'
        );
      }
      if (!sandboxRequested) {
        throw new PaymentServiceError(
          400,
          'GATEWAY_UNCONFIGURED',
          'PAYSTACK_SECRET_KEY is not configured for live verification.'
        );
      }
      return await this.repo.finalizePaidBooking({
        reference,
        channel: 'paystack_test_sandbox',
        providerPayload: {
          mode: 'non_production_sandbox',
          verifiedAt: new Date().toISOString(),
        },
        actorUserId: params.userId,
      });
    }

    if (payment.status === 'PAID') {
      return { payment, booking, alreadyProcessed: true };
    }

    if (payment.status === 'REFUNDED' || payment.status === 'REFUND_PENDING') {
      throw new PaymentServiceError(
        409,
        'PAYMENT_ALREADY_REFUNDED',
        'This payment has already been refunded.'
      );
    }

    const verification = await verifyPaystackTransaction({
      secretKey: paystackKey,
      reference,
      fetchImpl: this.fetchImpl,
    });

    const match = verification.ok
      ? validatePaystackTransactionMatch(verification.data, {
          reference: payment.reference,
          amountNgn: payment.amountNgn,
          currency: payment.currency,
        })
      : {
          valid: false,
          reason:
            verification.message ||
            'Paystack transaction verification did not return success.',
        };

    if (!match.valid) {
      await this.repo.markPendingPaymentFailed({
        paymentId: payment.id,
        bookingId: booking.id,
        customerId: booking.customerId,
        bookingCode: booking.bookingCode,
        reference,
        providerPayload: {
          gatewayResponse: verification.data ?? null,
          failureReason: match.reason,
          failedAt: new Date().toISOString(),
        },
        notifyMessage: `Verification failed for reference ${reference}. Please retry checkout from your booking details.`,
      });

      throw new PaymentServiceError(
        400,
        'PAYMENT_VERIFICATION_FAILED',
        match.reason || 'Paystack transaction verification failed.'
      );
    }

    return await this.repo.finalizePaidBooking({
      reference,
      channel: match.channel || 'paystack',
      providerPayload: (verification.data || {}) as Record<string, unknown>,
      actorUserId: params.userId,
    });
  }

  async handleWebhook(params: {
    rawBody: Buffer | undefined;
    signatureHeader: string | string[] | undefined;
    parsedBody: unknown;
  }): Promise<{ status: number; body: Record<string, unknown> }> {
    const paystackKey = getPaystackSecretKey(this.env);
    if (!paystackKey) {
      return {
        status: 503,
        body: { error: 'Paystack secret key not configured.' },
      };
    }

    const validSignature = verifyPaystackSignature({
      secretKey: paystackKey,
      rawBody: params.rawBody,
      signatureHeader: params.signatureHeader,
    });

    if (!validSignature) {
      return {
        status: 401,
        body: { error: 'Invalid or missing Paystack webhook signature.' },
      };
    }

    if (!params.parsedBody || typeof params.parsedBody !== 'object') {
      return {
        status: 400,
        body: { error: 'Invalid webhook JSON payload.' },
      };
    }

    const event = params.parsedBody as {
      event?: unknown;
      data?: unknown;
    };

    if (
      typeof event.event !== 'string' ||
      !event.data ||
      typeof event.data !== 'object'
    ) {
      return {
        status: 400,
        body: { error: 'Malformed Paystack webhook event structure.' },
      };
    }

    const eventType = event.event.trim();
    const data = event.data as Record<string, unknown>;

    if (eventType === 'charge.success') {
      const reference =
        typeof data.reference === 'string' ? data.reference.trim() : '';
      if (!reference) {
        return {
          status: 400,
          body: { error: 'Missing payment reference in charge.success webhook.' },
        };
      }

      const payment = await this.repo.findPaymentByReference(reference);
      if (!payment) {
        return {
          status: 200,
          body: { received: true, ignored: true, reason: 'unknown_reference' },
        };
      }

      if (
        payment.status === 'PAID' ||
        payment.status === 'REFUNDED' ||
        payment.status === 'REFUND_PENDING'
      ) {
        return {
          status: 200,
          body: { received: true, alreadyProcessed: true },
        };
      }

      const match = validatePaystackTransactionMatch(data, {
        reference: payment.reference,
        amountNgn: payment.amountNgn,
        currency: payment.currency,
      });

      if (!match.valid) {
        const booking = await this.repo.findBookingById(payment.bookingId);
        if (booking) {
          await this.repo.markPendingPaymentFailed({
            paymentId: payment.id,
            bookingId: booking.id,
            customerId: booking.customerId,
            bookingCode: booking.bookingCode,
            reference,
            providerPayload: {
              webhookEvent: eventType,
              gatewayData: data,
              failureReason: match.reason,
              rejectedAt: new Date().toISOString(),
            },
            notifyMessage: `Payment ${reference} was rejected due to an amount or currency mismatch. Please retry payment.`,
          });
        }
        return {
          status: 200,
          body: { received: true, rejected: true, reason: match.reason },
        };
      }

      const finalized = await this.repo.finalizePaidBooking({
        reference,
        channel: match.channel || 'paystack_webhook',
        providerPayload: data,
      });

      return {
        status: 200,
        body: {
          received: true,
          alreadyProcessed: finalized.alreadyProcessed,
        },
      };
    }

    if (eventType === 'charge.failed') {
      const reference =
        typeof data.reference === 'string' ? data.reference.trim() : '';
      if (reference) {
        const payment = await this.repo.findPaymentByReference(reference);
        if (payment && payment.status === 'PENDING') {
          const booking = await this.repo.findBookingById(payment.bookingId);
          if (booking) {
            await this.repo.markPendingPaymentFailed({
              paymentId: payment.id,
              bookingId: booking.id,
              customerId: booking.customerId,
              bookingCode: booking.bookingCode,
              reference,
              providerPayload: {
                webhookEvent: eventType,
                gatewayData: data,
                failedAt: new Date().toISOString(),
              },
              notifyMessage: `Payment attempt ${reference} failed on Paystack. You can retry checkout anytime.`,
            });
          }
        }
      }
      return { status: 200, body: { received: true } };
    }

    if (
      eventType === 'refund.pending' ||
      eventType === 'refund.processing' ||
      eventType === 'refund.processed' ||
      eventType === 'refund.failed'
    ) {
      const nestedTx =
        data.transaction && typeof data.transaction === 'object'
          ? (data.transaction as Record<string, unknown>)
          : null;
      const transactionReference =
        (typeof data.transaction_reference === 'string' &&
          data.transaction_reference.trim()) ||
        (nestedTx && typeof nestedTx.reference === 'string'
          ? nestedTx.reference.trim()
          : '');

      if (!transactionReference) {
        return {
          status: 200,
          body: { received: true, ignored: true, reason: 'missing_transaction_reference' },
        };
      }

      const reconciled = await this.repo.reconcileRefundWebhook({
        transactionReference,
        eventType,
        gatewayData: data,
      });

      return {
        status: 200,
        body: { received: true, ...reconciled },
      };
    }

    return {
      status: 200,
      body: { received: true, ignored: true },
    };
  }

  async refundPaidBooking(params: {
    bookingId: number;
    actorUserId: number;
    reason: string;
    overrides?: BookingRefundOverrides;
  }): Promise<{
    booking: StoredBooking;
    refunded: boolean;
    alreadyRefunded?: boolean;
  }> {
    const booking = await this.repo.findBookingById(params.bookingId);
    if (!booking) {
      throw new PaymentServiceError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
    }

    const paymentList = await this.repo.findPaymentsByBookingId(booking.id);
    const paidPayment = paymentList.find((p) => p.status === 'PAID');
    const pendingRefund = paymentList.find((p) => p.status === 'REFUND_PENDING');
    const alreadyRefunded = paymentList.find((p) => p.status === 'REFUNDED');

    if (!paidPayment) {
      if (pendingRefund) {
        throw new PaymentServiceError(
          409,
          'REFUND_IN_PROGRESS',
          'A refund is already in progress for this booking.'
        );
      }
      if (alreadyRefunded && booking.status === 'REFUNDED') {
        return { booking, refunded: true, alreadyRefunded: true };
      }
      return { booking, refunded: false };
    }

    toKoboExact(paidPayment.amountNgn);
    if ((paidPayment.currency || '').toUpperCase() !== 'NGN') {
      throw new PaymentServiceError(
        400,
        'UNSUPPORTED_CURRENCY',
        'Only NGN payments can be refunded through Paystack.'
      );
    }

    const isSandboxPayment = paidPayment.channel === 'paystack_test_sandbox';
    const paystackKey = getPaystackSecretKey(this.env);

    if (isSandboxPayment && isProductionEnv(this.env)) {
      throw new PaymentServiceError(
        403,
        'SANDBOX_REFUND_FORBIDDEN',
        'Sandbox payments cannot be refunded in production.'
      );
    }

    if (!isSandboxPayment && !paystackKey) {
      throw new PaymentServiceError(
        503,
        'GATEWAY_UNCONFIGURED',
        'Paystack secret key is required to execute a real refund.'
      );
    }

    const lockedPayment = await this.repo.claimRefundLock(paidPayment.id);
    if (!lockedPayment) {
      throw new PaymentServiceError(
        409,
        'REFUND_CONFLICT',
        'Payment refund already claimed by another request.'
      );
    }

    let gatewayRefund: {
      refundId: string | number;
      refundReference: string;
      status: string;
      raw: Record<string, unknown>;
    };

    try {
      if (isSandboxPayment && !isProductionEnv(this.env)) {
        gatewayRefund = {
          refundId: `SBX-${booking.bookingCode}`,
          refundReference: `SBX-REF-${booking.bookingCode}`,
          status: 'processed',
          raw: {
            mode: 'non_production_sandbox',
            refundedAt: new Date().toISOString(),
          },
        };
      } else {
        const res = await createPaystackRefund({
          secretKey: paystackKey,
          transactionReference: paidPayment.reference,
          amountNgn: paidPayment.amountNgn,
          currency: paidPayment.currency,
          customerNote: `Refund for ProDrivers booking ${booking.bookingCode}: ${params.reason}`,
          merchantNote: `${params.reason} (booking ${booking.bookingCode})`,
          fetchImpl: this.fetchImpl,
        });
        gatewayRefund = {
          refundId: res.refundId,
          refundReference: res.refundReference,
          status: res.status,
          raw: res.raw,
        };
      }
    } catch (err) {
      await this.repo.releaseRefundLock(paidPayment.id);
      throw err;
    }

    const updatedBooking = await this.repo.completeRefundInDb({
      bookingId: booking.id,
      paymentId: paidPayment.id,
      actorUserId: params.actorUserId,
      reason: params.reason,
      gatewayRefund,
      overrides: params.overrides,
    });

    return { booking: updatedBooking, refunded: true, alreadyRefunded: false };
  }
}
