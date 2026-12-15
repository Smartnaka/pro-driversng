import type { Response } from 'express';
import { BookingServiceError, mapPostgresBookingError } from '../bookings.ts';
import type { AuthRequest } from '../middleware/auth.middleware.ts';
import { PaymentServiceError } from '../paystack.ts';
import { AdminHttpError, adminService } from '../services/admin.service.ts';
import { getClientIp } from '../utils/http.ts';
import {
  validateAdminApproveVehicleRequest,
  validateAdminRefundBookingRequest,
  validateAdminUpdateBookingRequest,
  validateAdminUpdateUserRequest,
  validateAdminVerifyEntityRequest,
  validateCommissionRateBody,
  validateDeactivateBootstrapBody,
} from '../validators/admin.validator.ts';

export async function getAdminOverview(_req: AuthRequest, res: Response) {
  try {
    const payload = await adminService.getOverview();
    res.json(payload);
  } catch (err) {
    console.error('Admin overview error:', err);
    res.status(500).json({ error: 'Unable to load admin overview.' });
  }
}

export async function verifyAdminDriver(req: AuthRequest, res: Response) {
  try {
    const parsed = validateAdminVerifyEntityRequest(
      req.params.id,
      req.body,
      'driver'
    );
    if (!parsed.ok) {
      return res.status(parsed.status).json({ error: parsed.error });
    }

    const payload = await adminService.verifyDriver(parsed.id, parsed.status);
    res.json(payload);
  } catch (err) {
    if (err instanceof AdminHttpError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error('Admin verify driver error:', err);
    res.status(500).json({ error: 'Unable to update driver verification.' });
  }
}

export async function verifyAdminOwner(req: AuthRequest, res: Response) {
  try {
    const parsed = validateAdminVerifyEntityRequest(
      req.params.id,
      req.body,
      'fleet owner'
    );
    if (!parsed.ok) {
      return res.status(parsed.status).json({ error: parsed.error });
    }

    const payload = await adminService.verifyOwner(parsed.id, parsed.status);
    res.json(payload);
  } catch (err) {
    if (err instanceof AdminHttpError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error('Admin verify owner error:', err);
    res.status(500).json({ error: 'Unable to update fleet owner verification.' });
  }
}

export async function approveAdminVehicle(req: AuthRequest, res: Response) {
  try {
    const parsed = validateAdminApproveVehicleRequest(req.params.id, req.body);
    if (!parsed.ok) {
      return res.status(parsed.status).json({ error: parsed.error });
    }

    const payload = await adminService.approveVehicle(parsed.id, parsed.status);
    res.json(payload);
  } catch (err) {
    if (err instanceof AdminHttpError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error('Admin approve vehicle error:', err);
    res.status(500).json({ error: 'Unable to update vehicle approval.' });
  }
}

export async function updateAdminBooking(req: AuthRequest, res: Response) {
  try {
    const parsed = validateAdminUpdateBookingRequest(req.params.id, req.body);
    if (!parsed.ok) {
      return res.status(parsed.status).json(
        parsed.code
          ? { error: parsed.error, code: parsed.code }
          : { error: parsed.error }
      );
    }

    const payload = await adminService.updateBooking({
      bookingId: parsed.bookingId,
      actorUserId: req.authUser!.id,
      normalizedStatus: parsed.normalizedStatus,
      normalizedDispute: parsed.normalizedDispute,
      note: parsed.note,
    });
    res.json(payload);
  } catch (err) {
    if (err instanceof AdminHttpError) {
      return res.status(err.statusCode).json(
        err.code
          ? { error: err.message, code: err.code }
          : { error: err.message }
      );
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
    console.error('Admin booking update error:', err);
    res.status(500).json({ error: 'Unable to update booking.' });
  }
}

export async function refundAdminBooking(req: AuthRequest, res: Response) {
  try {
    const parsed = validateAdminRefundBookingRequest(req.params.id, req.body);
    if (!parsed.ok) {
      return res.status(parsed.status).json({ error: parsed.error });
    }

    const payload = await adminService.refundBooking({
      bookingId: parsed.bookingId,
      actorUserId: req.authUser!.id,
      reason: parsed.reason,
      resolveDispute: parsed.resolveDispute,
    });
    res.json(payload);
  } catch (err) {
    if (err instanceof AdminHttpError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    if (err instanceof PaymentServiceError) {
      return res
        .status(err.statusCode)
        .json({ error: err.message, code: err.code });
    }
    console.error('Admin refund error:', err);
    res.status(500).json({ error: 'Unable to execute Paystack refund.' });
  }
}

export async function updateAdminUser(req: AuthRequest, res: Response) {
  try {
    const parsed = validateAdminUpdateUserRequest(req.params.id, req.body);
    if (!parsed.ok) {
      return res.status(parsed.status).json({ error: parsed.error });
    }

    const payload = await adminService.updateUser({
      userId: parsed.userId,
      isActive: parsed.isActive,
      role: parsed.role,
      actorUserId: req.authUser!.id,
      actorEmail: req.authUser!.email,
      ipAddress: getClientIp(req),
      userAgent:
        typeof req.headers['user-agent'] === 'string'
          ? req.headers['user-agent']
          : null,
    });
    res.json(payload);
  } catch (err) {
    if (err instanceof AdminHttpError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error('Admin update user error:', err);
    res.status(500).json({ error: 'Unable to update user.' });
  }
}

export async function getAdminBootstrapStatus(
  _req: AuthRequest,
  res: Response
) {
  try {
    const status = await adminService.getBootstrapStatus();
    res.json(status);
  } catch (err) {
    console.error('Get admin bootstrap status error:', err);
    res.status(500).json({ error: 'Unable to inspect bootstrap status.' });
  }
}

export async function deactivateAdminBootstrap(
  req: AuthRequest,
  res: Response
) {
  try {
    const parsed = validateDeactivateBootstrapBody(req.body);
    const payload = await adminService.deactivateBootstrap({
      actorUserId: req.authUser!.id,
      actorEmail: req.authUser!.email,
      reason: parsed.reason,
      ipAddress: getClientIp(req),
      userAgent:
        typeof req.headers['user-agent'] === 'string'
          ? req.headers['user-agent']
          : null,
    });
    res.json(payload);
  } catch (err) {
    console.error('Deactivate admin bootstrap error:', err);
    res
      .status(500)
      .json({ error: 'Unable to deactivate bootstrap provisioning.' });
  }
}

export async function getAdminAuditLogs(_req: AuthRequest, res: Response) {
  try {
    const payload = await adminService.getAuditLogs();
    res.json(payload);
  } catch (err) {
    console.error('Get admin audit logs error:', err);
    res.status(500).json({ error: 'Unable to load admin audit logs.' });
  }
}

export async function updateCommissionSettings(
  req: AuthRequest,
  res: Response
) {
  try {
    const parsed = validateCommissionRateBody(req.body);
    if (!parsed.ok) {
      return res.status(parsed.status).json({ error: parsed.error });
    }

    const payload = await adminService.updateCommissionRate(
      parsed.commissionRatePct
    );
    res.json(payload);
  } catch (err) {
    console.error('Update commission error:', err);
    res.status(500).json({ error: 'Unable to update commission rate.' });
  }
}
