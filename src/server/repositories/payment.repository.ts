import { desc, eq } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import { bookings, payments } from '../../db/schema.ts';
import { DrizzlePaymentRepository } from '../payment-repository.ts';

export { DrizzlePaymentRepository };

export class PaymentHistoryRepository {
  async findCustomerPayments(userId: number) {
    return db
      .select({
        id: payments.id,
        bookingId: payments.bookingId,
        reference: payments.reference,
        provider: payments.provider,
        amountNgn: payments.amountNgn,
        currency: payments.currency,
        status: payments.status,
        channel: payments.channel,
        paidAt: payments.paidAt,
        createdAt: payments.createdAt,
        bookingCode: bookings.bookingCode,
        serviceType: bookings.serviceType,
        pickupLocation: bookings.pickupLocation,
      })
      .from(payments)
      .innerJoin(bookings, eq(payments.bookingId, bookings.id))
      .where(eq(bookings.customerId, userId))
      .orderBy(desc(payments.createdAt));
  }
}

export const paymentHistoryRepository = new PaymentHistoryRepository();
