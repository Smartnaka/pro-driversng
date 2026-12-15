import type { Request, Response } from 'express';
import type { AuthRequest } from '../middleware/auth.middleware.ts';
import {
  VehicleHttpError,
  vehicleService,
} from '../services/vehicle.service.ts';
import {
  parsePublicVehicleFilters,
  parseVehicleIdParam,
  parseVehicleImageIdParam,
  validateAddVehicleImageBody,
  validateCreateVehicleBody,
  validateUpdateVehicleBody,
} from '../validators/vehicle.validator.ts';

export async function listPublicVehicles(req: Request, res: Response) {
  try {
    const filters = parsePublicVehicleFilters(
      req.query as Record<string, unknown>
    );
    const payload = await vehicleService.listPublicVehicles(filters);
    res.json(payload);
  } catch (err) {
    console.error('List cars error:', err);
    res.status(500).json({ error: 'Unable to load vehicles.' });
  }
}

export async function getPublicVehicleDetails(req: Request, res: Response) {
  try {
    const parsedId = parseVehicleIdParam(req.params.id);
    if (!parsedId.ok) {
      return res.status(parsedId.status).json({ error: parsedId.error });
    }

    const payload = await vehicleService.getPublicVehicleDetails(parsedId.id);
    res.json(payload);
  } catch (err) {
    if (err instanceof VehicleHttpError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error('Get car error:', err);
    res.status(500).json({ error: 'Unable to load vehicle details.' });
  }
}

export async function createOwnerVehicle(req: AuthRequest, res: Response) {
  try {
    const parsed = validateCreateVehicleBody(req.body);
    if (!parsed.ok) {
      return res.status(parsed.status).json({ error: parsed.error });
    }

    const payload = await vehicleService.createOwnerVehicle(
      req.authUser!.id,
      parsed.data
    );
    res.status(201).json(payload);
  } catch (err) {
    if (err instanceof VehicleHttpError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error('Register vehicle error:', err);
    res.status(500).json({ error: 'Unable to register vehicle.' });
  }
}

export async function updateOwnerVehicle(req: AuthRequest, res: Response) {
  try {
    const parsedId = parseVehicleIdParam(req.params.id);
    if (!parsedId.ok) {
      return res.status(parsedId.status).json({ error: parsedId.error });
    }

    const parsedBody = validateUpdateVehicleBody(req.body);
    if (!parsedBody.ok) {
      return res.status(parsedBody.status).json({ error: parsedBody.error });
    }

    const payload = await vehicleService.updateOwnerVehicle(
      parsedId.id,
      req.authUser!,
      parsedBody.data
    );
    res.json(payload);
  } catch (err) {
    if (err instanceof VehicleHttpError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error('Update vehicle error:', err);
    res.status(500).json({ error: 'Unable to update vehicle.' });
  }
}

export async function addOwnerVehicleImage(req: AuthRequest, res: Response) {
  try {
    const parsedId = parseVehicleIdParam(req.params.id);
    if (!parsedId.ok) {
      return res.status(parsedId.status).json({ error: parsedId.error });
    }

    const parsedBody = validateAddVehicleImageBody(req.body);
    if (!parsedBody.ok) {
      return res.status(parsedBody.status).json({ error: parsedBody.error });
    }

    const payload = await vehicleService.addVehicleImage(
      parsedId.id,
      req.authUser!,
      parsedBody.data
    );
    res.status(201).json(payload);
  } catch (err) {
    if (err instanceof VehicleHttpError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error('Add vehicle image error:', err);
    res.status(500).json({ error: 'Unable to add vehicle photo.' });
  }
}

export async function deleteOwnerVehicleImage(req: AuthRequest, res: Response) {
  try {
    const parsedVehicleId = parseVehicleIdParam(req.params.id);
    if (!parsedVehicleId.ok) {
      return res
        .status(parsedVehicleId.status)
        .json({ error: parsedVehicleId.error });
    }

    const parsedImageId = parseVehicleImageIdParam(req.params.imageId);
    if (!parsedImageId.ok) {
      return res
        .status(parsedImageId.status)
        .json({ error: parsedImageId.error });
    }

    const payload = await vehicleService.deleteVehicleImage(
      parsedVehicleId.id,
      parsedImageId.id,
      req.authUser!
    );
    res.json(payload);
  } catch (err) {
    if (err instanceof VehicleHttpError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error('Delete vehicle image error:', err);
    res.status(500).json({ error: 'Unable to remove vehicle photo.' });
  }
}

export async function deleteOwnerVehicle(req: AuthRequest, res: Response) {
  try {
    const parsedId = parseVehicleIdParam(req.params.id);
    if (!parsedId.ok) {
      return res.status(parsedId.status).json({ error: parsedId.error });
    }

    const payload = await vehicleService.deleteOwnerVehicle(
      parsedId.id,
      req.authUser!
    );
    res.json(payload);
  } catch (err) {
    if (err instanceof VehicleHttpError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error('Delete vehicle error:', err);
    res.status(500).json({ error: 'Unable to remove vehicle.' });
  }
}
