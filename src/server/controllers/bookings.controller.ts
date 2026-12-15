import type { Request, Response } from 'express';
import { mapPostgresBookingError } from '../bookings.ts';
import type { AuthRequest } from '../middleware/auth.middleware.ts';
import { PaymentServiceError } from '../paystack.ts';
import {
  BookingHttpError,
  bookingService,
  BookingServiceError,
} from '../services/booking.service.ts';
import {
  parseBookingIdParam,
  parseQuoteRequestBody,
  validateCreateBookingBody,
  validateDisputeRequest,
} from '../validators/booking.validator.ts';

export async function calculateQuote(req: Request, res: Response) {
  try {
    const input = parseQuoteRequestBody(req.body);
    const payload = await bookingService.calculateQuote(input);
    res.json(payload);
  } catch (err: unknown) {
    const msg =
      err instanceof Error ? err.message : 'Unable to calculate quote.';
    res.status(400).json({ error: msg });
  }
}

export async function createBooking(req: AuthRequest, res: Response) {
  try {
    const parsed = validateCreateBookingBody(req.body);
    if (!parsed.ok) {
      return res.status(parsed.status).json({
        error: parsed.error,
        code: parsed.code,
      });
    }

    const result = await bookingService.createBooking({
      customerId: req.authUser!.id,
      ...parsed.data,
    });

    res.status(201).json(result);
  } catch (err: unknown) {
    const bookingErr =
      err instanceof BookingServiceError ? err : mapPostgresBookingError(err);
    if (bookingErr) {
      return res.status(bookingErr.statusCode).json({
        error: bookingErr.message,
        code: bookingErr.code,
      });
    }
    const message =
      err instanceof Error ? err.message : 'Failed to create booking.';
    const status =
      message.includes('already') || message.includes('unavailable')
        ? 409
        : 400;
    res.status(status).json({ error: message });
  }
}

export async function listCustomerBookings(req: AuthRequest, res: Response) {
  try {
    const payload = await bookingService.listCustomerBookings(req.authUser!.id);
    res.json(payload);
  } catch (err) {
    console.error('List customer bookings error:', err);
    res.status(500).json({ error: 'Unable to load bookings.' });
  }
}

export async function getBookingDetail(req: AuthRequest, res: Response) {
  try {
    const parsedId = parseBookingIdParam(req.params.id);
    if (!parsedId.ok) {
      return res.status(parsedId.status).json({ error: parsedId.error });
    }

    const payload = await bookingService.getBookingDetail(
      parsedId.id,
      req.authUser!
    );
    res.json(payload);
  } catch (err) {
    if (err instanceof BookingHttpError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error('Get booking detail error:', err);
    res.status(500).json({ error: 'Unable to load booking.' });
  }
}

export async function cancelBooking(req: AuthRequest, res: Response) {
  try {
    const parsedId = parseBookingIdParam(req.params.id);
    if (!parsedId.ok) {
      return res.status(parsedId.status).json({ error: parsedId.error });
    }

    const payload = await bookingService.cancelBooking(
      parsedId.id,
      req.authUser!.id
    );
    res.json(payload);
  } catch (err) {
    if (err instanceof BookingHttpError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    if (
      err instanceof PaymentServiceError ||
      err instanceof BookingServiceError
    ) {
      return res
        .status(err.statusCode)
        .json({ error: err.message, code: err.code });
    }
    console.error('Cancel booking error:', err);
    res.status(500).json({ error: 'Unable to cancel booking.' });
  }
}

export async function openBookingDispute(req: AuthRequest, res: Response) {
  try {
    const validation = validateDisputeRequest(req);
    if (!validation.ok) {
      return res.status(validation.status).json({ error: validation.error });
    }

    const payload = await bookingService.openDispute(
      validation.bookingId,
      req.authUser!.id,
      validation.reason
    );
    res.json(payload);
  } catch (err) {
    if (err instanceof BookingHttpError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error('Open dispute error:', err);
    res.status(500).json({ error: 'Unable to submit dispute.' });
  }
}
