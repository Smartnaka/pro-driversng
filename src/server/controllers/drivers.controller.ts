import type { Request, Response } from 'express';
import { BookingServiceError, mapPostgresBookingError } from '../bookings.ts';
import type { AuthRequest } from '../middleware/auth.middleware.ts';
import { PaymentServiceError } from '../paystack.ts';
import {
  DriverHttpError,
  driverService,
} from '../services/driver.service.ts';
import {
  parseDriverAvailabilityBlockIdParam,
  parseDriverDocumentIdParam,
  parseDriverIdParam,
  parsePublicDriverFilters,
  validateDriverAvailabilityBody,
  validateDriverBookingDecisionRequest,
  validateDriverProfileUpdateBody,
  validateDriverTripStatusRequest,
  validateUploadDriverDocumentBody,
} from '../validators/driver.validator.ts';

export async function listPublicDrivers(req: Request, res: Response) {
  try {
    const filters = parsePublicDriverFilters(
      req.query as Record<string, unknown>
    );
    const payload = await driverService.listPublicDrivers(filters);
    res.json(payload);
  } catch (err) {
    console.error('List drivers error:', err);
    res.status(500).json({ error: 'Unable to load drivers.' });
  }
}

export async function getPublicDriverProfile(req: Request, res: Response) {
  try {
    const parsedId = parseDriverIdParam(req.params.id);
    if (!parsedId.ok) {
      return res.status(parsedId.status).json({ error: parsedId.error });
    }

    const payload = await driverService.getPublicDriverProfile(parsedId.id);
    res.json(payload);
  } catch (err) {
    if (err instanceof DriverHttpError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error('Get driver profile error:', err);
    res.status(500).json({ error: 'Unable to load driver profile.' });
  }
}

export async function getDriverDashboard(req: AuthRequest, res: Response) {
  try {
    const payload = await driverService.getDriverDashboard(req.authUser!);
    res.json(payload);
  } catch (err) {
    if (err instanceof DriverHttpError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error('Driver dashboard error:', err);
    res.status(500).json({ error: 'Unable to load driver dashboard.' });
  }
}

export async function updateDriverProfile(req: AuthRequest, res: Response) {
  try {
    const parsed = validateDriverProfileUpdateBody(req.body);
    if (!parsed.ok) {
      return res.status(parsed.status).json({ error: parsed.error });
    }

    const payload = await driverService.updateDriverProfile(
      req.authUser!,
      parsed.data
    );
    res.json(payload);
  } catch (err) {
    if (err instanceof DriverHttpError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error('Update driver profile error:', err);
    res.status(500).json({ error: 'Unable to update driver profile.' });
  }
}

export async function uploadDriverDocument(req: AuthRequest, res: Response) {
  try {
    const parsed = validateUploadDriverDocumentBody(req.body);
    if (!parsed.ok) {
      return res.status(parsed.status).json({ error: parsed.error });
    }

    const payload = await driverService.uploadDriverDocument(
      req.authUser!.id,
      parsed.data
    );
    res.status(201).json(payload);
  } catch (err) {
    if (err instanceof DriverHttpError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error('Upload driver doc error:', err);
    res.status(500).json({ error: 'Unable to submit verification document.' });
  }
}

export async function getDriverDocumentFile(req: AuthRequest, res: Response) {
  try {
    const parsedId = parseDriverDocumentIdParam(req.params.id);
    if (!parsedId.ok) {
      return res.status(parsedId.status).json({ error: parsedId.error });
    }

    const file = await driverService.getDriverDocumentFile(
      parsedId.id,
      req.authUser!
    );

    res.setHeader('Content-Type', file.mimeType);
    res.setHeader(
      'Content-Disposition',
      `inline; filename="prodrivers-doc-${file.docId}.${file.extension}"`
    );
    res.setHeader(
      'Cache-Control',
      'no-store, no-cache, must-revalidate, private'
    );
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    return res.send(file.buffer);
  } catch (err) {
    if (err instanceof DriverHttpError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error('Get driver document file error:', err);
    return res.status(500).json({ error: 'Unable to load document file.' });
  }
}

export async function createDriverAvailabilityBlock(
  req: AuthRequest,
  res: Response
) {
  try {
    const input = validateDriverAvailabilityBody(req.body);
    const payload = await driverService.createAvailabilityBlock(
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
    console.error('Driver availability block error:', err);
    res.status(500).json({ error: 'Unable to save availability block.' });
  }
}

export async function deleteDriverAvailabilityBlock(
  req: AuthRequest,
  res: Response
) {
  try {
    const parsedId = parseDriverAvailabilityBlockIdParam(req.params.id);
    if (!parsedId.ok) {
      return res.status(parsedId.status).json({ error: parsedId.error });
    }

    const payload = await driverService.deleteAvailabilityBlock(
      req.authUser!.id,
      parsedId.id
    );
    res.json(payload);
  } catch (err) {
    if (err instanceof DriverHttpError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error('Delete driver availability block error:', err);
    res.status(500).json({ error: 'Unable to remove availability block.' });
  }
}

export async function decideDriverBooking(req: AuthRequest, res: Response) {
  try {
    const parsed = validateDriverBookingDecisionRequest(
      req.params.id,
      req.body
    );
    if (!parsed.ok) {
      return res.status(parsed.status).json({ error: parsed.error });
    }

    const payload = await driverService.decideBookingAssignment({
      userId: req.authUser!.id,
      bookingId: parsed.bookingId,
      decision: parsed.decision,
    });
    res.json(payload);
  } catch (err) {
    if (err instanceof DriverHttpError) {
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
    console.error('Driver decision error:', err);
    res.status(500).json({ error: 'Unable to update booking decision.' });
  }
}

export async function updateDriverTripStatus(req: AuthRequest, res: Response) {
  try {
    const parsed = validateDriverTripStatusRequest(req.params.id, req.body);
    if (!parsed.ok) {
      return res.status(parsed.status).json({ error: parsed.error });
    }

    const payload = await driverService.updateTripStatus({
      userId: req.authUser!.id,
      bookingId: parsed.bookingId,
      nextStatus: parsed.nextStatus,
    });
    res.json(payload);
  } catch (err) {
    const bookingErr =
      err instanceof BookingServiceError ? err : mapPostgresBookingError(err);
    if (bookingErr) {
      return res
        .status(bookingErr.statusCode)
        .json({ error: bookingErr.message, code: bookingErr.code });
    }
    console.error('Driver trip status error:', err);
    res.status(500).json({ error: 'Unable to update trip status.' });
  }
}
