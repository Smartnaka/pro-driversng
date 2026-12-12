import { and, desc, eq } from 'drizzle-orm';
import { db } from '../db/index.ts';
import {
  bookings,
  bookingStatusLogs,
  driverProfiles,
  payments,
  transactions,
  vehicleOwners,
  vehicles,
} from '../db/schema.ts';
import {
  createNotification,
  isValidBookingStatus,
  isValidBookingTransition,
} from './bookings.ts';
import {
  type BookingRefundOverrides,
  type PaymentRepository,
  type StoredBooking,
  type StoredPayment,
} from './payment-lifecycle.ts';
import { PaymentServiceError } from './paystack.ts';

function mapPaymentRow(row: typeof payments.$inferSelect): StoredPayment {
  return {
    id: row.id,
    bookingId: row.bookingId,
    reference: row.reference,
    provider: row.provider,
    amountNgn: row.amountNgn,
    currency: row.currency,
    status: row.status,
    channel: row.channel ?? null,
    providerPayload:
      row.providerPayload && typeof row.providerPayload === 'object'
        ? (row.providerPayload as Record<string, unknown>)
        : null,
    paidAt: row.paidAt ?? null,
    createdAt: row.createdAt,
  };
}

function mapBookingRow(row: typeof bookings.$inferSelect): StoredBooking {
  return {
    id: row.id,
    bookingCode: row.bookingCode,
    customerId: row.customerId,
    driverId: row.driverId ?? null,
    vehicleId: row.vehicleId ?? null,
    pickupLocation: row.pickupLocation,
    customerEmail: row.customerEmail,
    subtotalNgn: row.subtotalNgn,
    platformFeeNgn: row.platformFeeNgn,
    totalAmountNgn: row.totalAmountNgn,
    status: row.status,
    driverDecision: row.driverDecision ?? null,
    ownerDecision: row.ownerDecision ?? null,
    disputeStatus: row.disputeStatus ?? null,
  };
}

export class DrizzlePaymentRepository implements PaymentRepository {
  async findBookingById(bookingId: number): Promise<StoredBooking | null> {
    const [row] = await db
      .select()
      .from(bookings)
      .where(eq(bookings.id, bookingId))
      .limit(1);
    return row ? mapBookingRow(row) : null;
  }

  async findPaymentByReference(reference: string): Promise<StoredPayment | null> {
    const [row] = await db
      .select()
      .from(payments)
      .where(eq(payments.reference, reference))
      .limit(1);
    return row ? mapPaymentRow(row) : null;
  }

  async findPaymentsByBookingId(bookingId: number): Promise<StoredPayment[]> {
    const rows = await db
      .select()
      .from(payments)
      .where(eq(payments.bookingId, bookingId))
      .orderBy(desc(payments.createdAt));
    return rows.map(mapPaymentRow);
  }

  async createPendingPayment(params: {
    bookingId: number;
    reference: string;
    amountNgn: number;
    currency: string;
  }): Promise<StoredPayment> {
    const [created] = await db
      .insert(payments)
      .values({
        bookingId: params.bookingId,
        reference: params.reference,
        provider: 'PAYSTACK',
        amountNgn: params.amountNgn,
        currency: params.currency,
        status: 'PENDING',
      })
      .returning();
    return mapPaymentRow(created);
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
    const [updated] = await db
      .update(payments)
      .set({
        status: 'FAILED',
        providerPayload: params.providerPayload,
      })
      .where(and(eq(payments.id, params.paymentId), eq(payments.status, 'PENDING')))
      .returning({ id: payments.id });

    if (!updated) return;

    await createNotification({
      userId: params.customerId,
      type: 'PAYMENT',
      title: `Payment Failed (${params.bookingCode})`,
      message: params.notifyMessage,
      linkUrl: `/dashboard/bookings/${params.bookingId}`,
    });
  }

  async finalizePaidBooking(params: {
    reference: string;
    channel: string;
    providerPayload: Record<string, unknown>;
    actorUserId?: number;
  }) {
    return await db.transaction(async (tx) => {
      const [payment] = await tx
        .select()
        .from(payments)
        .where(eq(payments.reference, params.reference))
        .for('update')
        .limit(1);

      if (!payment) {
        throw new PaymentServiceError(
          404,
          'PAYMENT_NOT_FOUND',
          'Payment reference not found.'
        );
      }

      const [booking] = await tx
        .select()
        .from(bookings)
        .where(eq(bookings.id, payment.bookingId))
        .for('update')
        .limit(1);

      if (!booking) {
        throw new PaymentServiceError(
          404,
          'BOOKING_NOT_FOUND',
          'Associated booking not found.'
        );
      }

      if (payment.status === 'PAID') {
        return {
          payment: mapPaymentRow(payment),
          booking: mapBookingRow(booking),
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
        (payment.currency || '').toUpperCase() !== 'NGN'
      ) {
        throw new PaymentServiceError(
          400,
          'AMOUNT_MISMATCH',
          'Payment amount or currency does not match booking total.'
        );
      }

      const now = new Date();
      const [updatedPayment] = await tx
        .update(payments)
        .set({
          status: 'PAID',
          channel: params.channel,
          providerPayload: params.providerPayload,
          paidAt: now,
        })
        .where(eq(payments.id, payment.id))
        .returning();

      const nextStatus =
        isValidBookingStatus(booking.status) &&
        isValidBookingTransition(booking.status, 'CONFIRMED')
          ? 'CONFIRMED'
          : booking.status;

      const [updatedBooking] = await tx
        .update(bookings)
        .set({
          status: nextStatus,
          updatedAt: now,
        })
        .where(eq(bookings.id, booking.id))
        .returning();

      if (nextStatus !== booking.status) {
        await tx.insert(bookingStatusLogs).values({
          bookingId: booking.id,
          fromStatus: booking.status,
          toStatus: nextStatus,
          changedByUserId: params.actorUserId ?? booking.customerId,
          note: `Payment verified (${params.reference} via ${params.channel}).`,
        });
      } else if (booking.status === 'CANCELLED') {
        await tx.insert(bookingStatusLogs).values({
          bookingId: booking.id,
          fromStatus: booking.status,
          toStatus: booking.status,
          changedByUserId: params.actorUserId ?? booking.customerId,
          note: `Late payment verified (${params.reference} via ${params.channel}) on already-cancelled booking; refund review required.`,
        });
      }

      await tx.insert(transactions).values([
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
        },
      ]);

      await createNotification(
        {
          userId: booking.customerId,
          type: 'PAYMENT',
          title: `Payment Completed (${booking.bookingCode})`,
          message: `Payment ${params.reference} for ₦${payment.amountNgn.toLocaleString('en-NG')} has been verified. Your booking is confirmed.`,
          linkUrl: `/dashboard/bookings/${booking.id}`,
        },
        tx as unknown as typeof db
      );

      if (booking.driverId) {
        const [driverRow] = await tx
          .select({ userId: driverProfiles.userId })
          .from(driverProfiles)
          .where(eq(driverProfiles.id, booking.driverId))
          .limit(1);
        if (driverRow) {
          await createNotification(
            {
              userId: driverRow.userId,
              type: 'BOOKING',
              title: `Booking Confirmed & Paid (${booking.bookingCode})`,
              message: `Customer payment has been verified for your trip starting at ${booking.pickupLocation}.`,
              linkUrl: `/dashboard/bookings/${booking.id}`,
            },
            tx as unknown as typeof db
          );
        }
      }

      if (booking.vehicleId) {
        const [ownerRow] = await tx
          .select({ userId: vehicleOwners.userId })
          .from(vehicles)
          .innerJoin(vehicleOwners, eq(vehicles.ownerId, vehicleOwners.id))
          .where(eq(vehicles.id, booking.vehicleId))
          .limit(1);
        if (ownerRow) {
          await createNotification(
            {
              userId: ownerRow.userId,
              type: 'BOOKING',
              title: `Rental Payment Confirmed (${booking.bookingCode})`,
              message: `Payment for booking ${booking.bookingCode} has been verified via ${params.channel}.`,
              linkUrl: `/dashboard/bookings/${booking.id}`,
            },
            tx as unknown as typeof db
          );
        }
      }

      return {
        payment: mapPaymentRow(updatedPayment),
        booking: mapBookingRow(updatedBooking),
        alreadyProcessed: false,
      };
    });
  }

  async claimRefundLock(paymentId: number): Promise<StoredPayment | null> {
    const [locked] = await db
      .update(payments)
      .set({ status: 'REFUND_PENDING' })
      .where(and(eq(payments.id, paymentId), eq(payments.status, 'PAID')))
      .returning();
    return locked ? mapPaymentRow(locked) : null;
  }

  async releaseRefundLock(paymentId: number): Promise<void> {
    await db
      .update(payments)
      .set({ status: 'PAID' })
      .where(and(eq(payments.id, paymentId), eq(payments.status, 'REFUND_PENDING')));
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
    return await db.transaction(async (tx) => {
      const [booking] = await tx
        .select()
        .from(bookings)
        .where(eq(bookings.id, params.bookingId))
        .for('update')
        .limit(1);

      if (!booking) {
        throw new PaymentServiceError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
      }

      const [payment] = await tx
        .select()
        .from(payments)
        .where(eq(payments.id, params.paymentId))
        .for('update')
        .limit(1);

      if (!payment) {
        throw new PaymentServiceError(404, 'PAYMENT_NOT_FOUND', 'Payment not found.');
      }

      const existingPayload =
        payment.providerPayload && typeof payment.providerPayload === 'object'
          ? (payment.providerPayload as Record<string, unknown>)
          : {};

      await tx
        .update(payments)
        .set({
          status: 'REFUNDED',
          providerPayload: {
            ...existingPayload,
            refund: params.gatewayRefund.raw,
            refundId: params.gatewayRefund.refundId,
            refundReference: params.gatewayRefund.refundReference,
            refundStatus: params.gatewayRefund.status,
          },
        })
        .where(eq(payments.id, payment.id));

      const [updatedBooking] = await tx
        .update(bookings)
        .set({
          status: 'REFUNDED',
          ...(params.overrides?.driverDecision
            ? { driverDecision: params.overrides.driverDecision }
            : {}),
          ...(params.overrides?.ownerDecision
            ? { ownerDecision: params.overrides.ownerDecision }
            : {}),
          ...(params.overrides?.disputeStatus
            ? { disputeStatus: params.overrides.disputeStatus }
            : {}),
          updatedAt: new Date(),
        })
        .where(eq(bookings.id, booking.id))
        .returning();

      await tx.insert(bookingStatusLogs).values({
        bookingId: booking.id,
        fromStatus: booking.status,
        toStatus: 'REFUNDED',
        changedByUserId: params.actorUserId,
        note: `${params.reason} (Paystack refund ${params.gatewayRefund.refundReference}, status: ${params.gatewayRefund.status}).`,
      });

      const txStatus =
        params.gatewayRefund.status === 'processed' ? 'SETTLED' : 'PROCESSING';

      await tx.insert(transactions).values({
        paymentId: payment.id,
        bookingId: booking.id,
        userId: booking.customerId,
        type: 'REFUND',
        amountNgn: payment.amountNgn,
        status: txStatus,
        reference: params.gatewayRefund.refundReference,
        description: `Paystack refund for ${booking.bookingCode} (${params.reason})`,
      });

      await createNotification(
        {
          userId: booking.customerId,
          type: 'PAYMENT',
          title: `Refund Initiated (${booking.bookingCode})`,
          message: `A refund of ₦${payment.amountNgn.toLocaleString('en-NG')} (Ref: ${params.gatewayRefund.refundReference}) has been submitted to Paystack for booking ${booking.bookingCode}.`,
          linkUrl: `/dashboard/bookings/${booking.id}`,
        },
        tx as unknown as typeof db
      );

      if (booking.driverId) {
        const [drv] = await tx
          .select({ userId: driverProfiles.userId })
          .from(driverProfiles)
          .where(eq(driverProfiles.id, booking.driverId))
          .limit(1);
        if (drv) {
          await createNotification(
            {
              userId: drv.userId,
              type: 'BOOKING',
              title: `Booking Refunded (${booking.bookingCode})`,
              message: `Booking ${booking.bookingCode} has been cancelled and refunded. Your calendar slot is open.`,
              linkUrl: `/dashboard/bookings/${booking.id}`,
            },
            tx as unknown as typeof db
          );
        }
      }

      if (booking.vehicleId) {
        const [veh] = await tx
          .select({ ownerUserId: vehicleOwners.userId })
          .from(vehicles)
          .innerJoin(vehicleOwners, eq(vehicles.ownerId, vehicleOwners.id))
          .where(eq(vehicles.id, booking.vehicleId))
          .limit(1);
        if (veh) {
          await createNotification(
            {
              userId: veh.ownerUserId,
              type: 'BOOKING',
              title: `Rental Refunded (${booking.bookingCode})`,
              message: `Rental ${booking.bookingCode} has been cancelled and refunded. Vehicle slot has been released.`,
              linkUrl: `/dashboard/bookings/${booking.id}`,
            },
            tx as unknown as typeof db
          );
        }
      }

      return mapBookingRow(updatedBooking);
    });
  }

  async reconcileRefundWebhook(params: {
    transactionReference: string;
    eventType:
      | 'refund.pending'
      | 'refund.processing'
      | 'refund.processed'
      | 'refund.failed';
    gatewayData: Record<string, unknown>;
  }): Promise<{ matched: boolean; statusUpdated: boolean }> {
    return await db.transaction(async (tx) => {
      const [payment] = await tx
        .select()
        .from(payments)
        .where(eq(payments.reference, params.transactionReference))
        .for('update')
        .limit(1);

      if (!payment) {
        return { matched: false, statusUpdated: false };
      }

      const [booking] = await tx
        .select()
        .from(bookings)
        .where(eq(bookings.id, payment.bookingId))
        .for('update')
        .limit(1);

      if (!booking) {
        return { matched: false, statusUpdated: false };
      }

      const [refundTx] = await tx
        .select()
        .from(transactions)
        .where(
          and(
            eq(transactions.paymentId, payment.id),
            eq(transactions.type, 'REFUND')
          )
        )
        .orderBy(desc(transactions.createdAt))
        .for('update')
        .limit(1);

      const existingPayload =
        payment.providerPayload && typeof payment.providerPayload === 'object'
          ? (payment.providerPayload as Record<string, unknown>)
          : {};

      let statusUpdated = false;

      if (params.eventType === 'refund.processed') {
        if (payment.status !== 'REFUNDED') {
          await tx
            .update(payments)
            .set({
              status: 'REFUNDED',
              providerPayload: {
                ...existingPayload,
                refundWebhook: params.gatewayData,
                refundStatus: 'processed',
              },
            })
            .where(eq(payments.id, payment.id));
        } else {
          await tx
            .update(payments)
            .set({
              providerPayload: {
                ...existingPayload,
                refundWebhook: params.gatewayData,
                refundStatus: 'processed',
              },
            })
            .where(eq(payments.id, payment.id));
        }

        if (booking.status !== 'REFUNDED') {
          await tx
            .update(bookings)
            .set({ status: 'REFUNDED', updatedAt: new Date() })
            .where(eq(bookings.id, booking.id));
        }

        if (refundTx && refundTx.status !== 'SETTLED') {
          await tx
            .update(transactions)
            .set({ status: 'SETTLED' })
            .where(eq(transactions.id, refundTx.id));
          statusUpdated = true;
        } else if (!refundTx) {
          await tx.insert(transactions).values({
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
          await tx.insert(bookingStatusLogs).values({
            bookingId: booking.id,
            fromStatus: booking.status,
            toStatus: 'REFUNDED',
            note: `Paystack confirmed refund settled via webhook (${params.transactionReference}).`,
          });

          await createNotification(
            {
              userId: booking.customerId,
              type: 'PAYMENT',
              title: `Refund Settled (${booking.bookingCode})`,
              message: `Your ₦${payment.amountNgn.toLocaleString('en-NG')} refund for ${booking.bookingCode} has been processed by Paystack.`,
              linkUrl: `/dashboard/bookings/${booking.id}`,
            },
            tx as unknown as typeof db
          );
        }
      } else if (params.eventType === 'refund.failed') {
        await tx
          .update(payments)
          .set({
            providerPayload: {
              ...existingPayload,
              refundWebhook: params.gatewayData,
              refundStatus: 'failed',
            },
          })
          .where(eq(payments.id, payment.id));

        if (refundTx && refundTx.status !== 'FAILED') {
          await tx
            .update(transactions)
            .set({ status: 'FAILED' })
            .where(eq(transactions.id, refundTx.id));
          statusUpdated = true;
        }

        await tx.insert(bookingStatusLogs).values({
          bookingId: booking.id,
          fromStatus: booking.status,
          toStatus: booking.status,
          note: `Paystack refund.failed webhook received for ${params.transactionReference}; manual follow-up required.`,
        });

        await createNotification(
          {
            userId: booking.customerId,
            type: 'PAYMENT',
            title: `Refund Needs Attention (${booking.bookingCode})`,
            message: `Paystack reported a delay/failure processing your refund for ${booking.bookingCode}. ProDrivers support has logged this for review.`,
            linkUrl: `/dashboard/bookings/${booking.id}`,
          },
          tx as unknown as typeof db
        );
      } else {
        await tx
          .update(payments)
          .set({
            providerPayload: {
              ...existingPayload,
              refundWebhook: params.gatewayData,
              refundStatus: params.eventType.replace('refund.', ''),
            },
          })
          .where(eq(payments.id, payment.id));
      }

      return { matched: true, statusUpdated };
    });
  }
}
