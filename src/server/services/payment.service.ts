import { PaymentLifecycleService } from '../payment-lifecycle.ts';
import {
  DrizzlePaymentRepository,
  paymentHistoryRepository,
  type PaymentHistoryRepository,
} from '../repositories/payment.repository.ts';

export const paymentLifecycle = new PaymentLifecycleService(
  new DrizzlePaymentRepository()
);

export class PaymentService {
  constructor(
    private readonly lifecycle: PaymentLifecycleService = paymentLifecycle,
    private readonly historyRepo: PaymentHistoryRepository = paymentHistoryRepository
  ) {}

  initializePayment(params: {
    bookingId: number;
    userId: number;
    appUrl: string;
  }) {
    return this.lifecycle.initializePayment(params);
  }

  verifyPayment(params: {
    reference: string;
    sandboxConfirm: boolean;
    userId: number;
    userRole: string;
  }) {
    return this.lifecycle.verifyPayment(params);
  }

  handleWebhook(params: {
    rawBody: Buffer | undefined;
    signatureHeader: string | string[] | undefined;
    parsedBody: unknown;
  }) {
    return this.lifecycle.handleWebhook(params);
  }

  async listCustomerPayments(userId: number) {
    const rows = await this.historyRepo.findCustomerPayments(userId);
    return { payments: rows };
  }
}

export const paymentService = new PaymentService();
