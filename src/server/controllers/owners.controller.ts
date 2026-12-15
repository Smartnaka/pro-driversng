import type { Response } from 'express';
import { BookingServiceError, mapPostgresBookingError } from '../bookings.ts';
import type { AuthRequest } from '../middleware/auth.middleware.ts';
import { PaymentServiceError } from '../paystack.ts';
import { OwnerHttpError, ownerService } from '../services/owner.service.ts';
import {
  validateOwnerAvailabilityBody,
  validateOwnerBookingDecisionRequest,
  validateOwnerProfileUpdateBody,
} from '../validators/owner.validator.ts';

export async function getOwnerDashboard(req: AuthRequest, res: Response) {
  try {
    const payload = await ownerService.getOwnerDashboard(req.authUser!.id);
    res.json(payload);
  } catch (err) {
    if (err instanceof OwnerHttpError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error('Owner dashboard error:', err);
    res.status(500).json({ error: 'Unable to load owner dashboard.' });
  }
}

export async function updateOwnerProfile(req: AuthRequest, res: Response) {
  try {
    const input = validateOwnerProfileUpdateBody(req.body);
    const payload = await ownerService.updateOwnerProfile(
      req.authUser!.id,
      input
    );
    res.json(payload);
  } catch (err) {
    if (err instanceof OwnerHttpError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error('Update owner profile error:', err);
    res.status(500).json({ error: 'Unable to update fleet owner profile.' });
  }
}

export async function createOwnerAvailabilityBlock(
  req: AuthRequest,
  res: Response
) {
  try {
    const input = validateOwnerAvailabilityBody(req.body);
    const payload = await ownerService.createAvailabilityBlock(
      req.authUser!.id,
      input
    );
    res.status(201).json(payload);
  } catch (err) {
    const bookingErr =
      err instanceof BookingServiceError ? err : mapPostgresBookingError(err);
    if (bookingErr) {
      return res
        .status(bookingErr.statusCode)
        .json({ error: bookingErr.message, code: bookingErr.code });
    }
    console.error('Owner availability block error:', err);
    res.status(500).json({ error: 'Unable to save availability block.' });
  }
}

export async function decideOwnerBooking(req: AuthRequest, res: Response) {
  try {
    const parsed = validateOwnerBookingDecisionRequest(
      req.params.id,
      req.body
    );
    if (!parsed.ok) {
      return res.status(parsed.status).json({ error: parsed.error });
    }

    const payload = await ownerService.decideBookingRental({
      userId: req.authUser!.id,
      bookingId: parsed.bookingId,
      decision: parsed.decision,
    });
    res.json(payload);
  } catch (err) {
    if (err instanceof OwnerHttpError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    if (err instanceof PaymentServiceError) {
      return res
        .status(err.statusCode)
        .json({ error: err.message, code: err.code });
    }
    const bookingErr =
      err instanceof BookingServiceError ? err : mapPostgresBookingError(err);
    if (bookingErr) {
      return res
        .status(bookingErr.statusCode)
        .json({ error: bookingErr.message, code: bookingErr.code });
    }
    console.error('Owner booking decision error:', err);
    res.status(500).json({ error: 'Unable to update rental decision.' });
  }
}
