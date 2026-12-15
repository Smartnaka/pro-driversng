import {
  getPaystackPublicKey,
  isGoogleMapsConfigured,
} from '../config/env.ts';
import {
  getPaystackSecretKey,
  isSandboxPaymentAllowed,
} from '../paystack.ts';
import { getCommissionRatePct } from '../pricing.ts';

export class SystemService {
  getHealthStatus() {
    return {
      status: 'ok' as const,
      service: 'prodrivers-api' as const,
    };
  }

  async getPublicConfig() {
    const commissionRatePct = await getCommissionRatePct();
    return {
      paystackConfigured: Boolean(getPaystackSecretKey()),
      paystackPublicKey: getPaystackPublicKey(),
      sandboxModeEnabled: isSandboxPaymentAllowed(),
      mapsApiKeyConfigured: isGoogleMapsConfigured(),
      commissionRatePct,
      currency: 'NGN' as const,
    };
  }
}

export const systemService = new SystemService();
