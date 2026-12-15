import type { Express, Response } from 'express';
import {
  and,
  count,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  isNull,
  lte,
  or,
  sql,
} from 'drizzle-orm';
import { db } from '../../db/index.ts';
import {
  availabilityBlocks,
  bookings,
  bookingStatusLogs,
  driverDocuments,
  driverProfiles,
  payments,
  platformSettings,
  reviews,
  transactions,
  users,
  vehicleImages,
  vehicleOwners,
  vehicles,
} from '../../db/schema.ts';
import {
  isSafeImageInput,
  sessionService,
} from '../auth.ts';
import {
  requireAuth,
  requireRole,
  type AuthRequest,
} from '../middleware/auth.middleware.ts';
import {
  adminIpFloodRateLimit,
  adminMutationRateLimit,
  adminReadRateLimit,
  adminSensitiveRateLimit,
} from '../middleware/rate-limit.middleware.ts';
import {
  ACTIVE_BOOKING_STATUSES,
  assertDriverCanUpdateTripStatus,
  assertValidBookingTransition,
  BookingConflictError,
  BookingServiceError,
  BookingValidationError,
  checkAvailabilityConflicts,
  createAvailabilityBlockTransactional,
  createNotification,
  DISPUTE_STATUSES,
  isActiveBookingStatus,
  isValidBookingStatus,
  mapPostgresBookingError,
} from '../bookings.ts';
import {
  canAccessDriverDocument,
  normalizeStoredDocumentDataUrl,
  parseAndValidateDocumentDataUrl,
  sanitizeDriverDocumentRecord,
} from '../identity-docs.ts';
import { PaymentServiceError } from '../paystack.ts';
import { getCommissionRatePct } from '../pricing.ts';
import { adminBootstrapService } from '../services/auth.service.ts';
import { paymentLifecycle } from '../services/payment.service.ts';
import { getClientIp } from '../utils/http.ts';

export function registerLegacyApiRoutes(app: Express): void {
  // ---------------- PUBLIC MARKETPLACE: DRIVERS ----------------
  

  
  app.get('/api/drivers', async (req, res) => {
    try {
      const q = String(req.query.q || '').trim();
      const location = String(req.query.location || '').trim();
      const availability = String(req.query.availability || '').trim();
      const minExp = Number(req.query.minExp || 0);
      const maxPrice = Number(req.query.maxPrice || 0);
      const category = String(req.query.category || '').trim();
  
      const conditions = [eq(driverProfiles.verificationStatus, 'VERIFIED')];
  
      if (q) {
        conditions.push(
          or(
            ilike(driverProfiles.fullName, `%${q}%`),
            ilike(driverProfiles.location, `%${q}%`),
            ilike(driverProfiles.bio, `%${q}%`)
          )!
        );
      }
      if (location && location !== 'ALL') {
        conditions.push(ilike(driverProfiles.location, `%${location}%`));
      }
      if (availability && availability !== 'ALL') {
        conditions.push(eq(driverProfiles.availabilityStatus, availability));
      }
      if (minExp > 0) {
        conditions.push(gte(driverProfiles.yearsExperience, minExp));
      }
      if (maxPrice > 0) {
        conditions.push(lte(driverProfiles.dailyRateNgn, maxPrice));
      }
  
      let rows = await db
        .select()
        .from(driverProfiles)
        .where(and(...conditions))
        .orderBy(desc(driverProfiles.ratingAvg));
  
      if (category && category !== 'ALL') {
        rows = rows.filter((d) =>
          d.categories.some((c) => c.toLowerCase().includes(category.toLowerCase()))
        );
      }
  
      res.json({ drivers: rows });
    } catch (err) {
      console.error('List drivers error:', err);
      res.status(500).json({ error: 'Unable to load drivers.' });
    }
  });
  
  app.get('/api/drivers/:id', async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ error: 'Invalid driver ID.' });
      }
  
      const [driver] = await db
        .select()
        .from(driverProfiles)
        .where(eq(driverProfiles.id, id))
        .limit(1);
  
      if (!driver || driver.verificationStatus !== 'VERIFIED') {
        return res.status(404).json({ error: 'Driver profile not found.' });
      }
  
      const docs = await db
        .select({
          id: driverDocuments.id,
          docType: driverDocuments.docType,
          status: driverDocuments.status,
          verifiedAt: driverDocuments.verifiedAt,
        })
        .from(driverDocuments)
        .where(
          and(
            eq(driverDocuments.driverId, driver.id),
            eq(driverDocuments.status, 'VERIFIED')
          )
        );
  
      const driverReviews = await db
        .select({
          id: reviews.id,
          rating: reviews.rating,
          comment: reviews.comment,
          isDemo: reviews.isDemo,
          createdAt: reviews.createdAt,
          customerName: users.fullName,
        })
        .from(reviews)
        .innerJoin(users, eq(reviews.customerId, users.id))
        .where(eq(reviews.driverId, driver.id))
        .orderBy(desc(reviews.createdAt));
  
      const bookedRanges = await db
        .select({
          startDate: bookings.startDate,
          endDate: bookings.endDate,
          status: bookings.status,
        })
        .from(bookings)
        .where(
          and(
            eq(bookings.driverId, driver.id),
            inArray(bookings.status, [...ACTIVE_BOOKING_STATUSES])
          )
        );
  
      const blockedRanges = await db
        .select({
          startDate: availabilityBlocks.startDate,
          endDate: availabilityBlocks.endDate,
          reason: availabilityBlocks.reason,
        })
        .from(availabilityBlocks)
        .where(
          and(
            eq(availabilityBlocks.targetType, 'DRIVER'),
            eq(availabilityBlocks.targetId, driver.id)
          )
        );
  
      res.json({
        driver,
        verifiedDocuments: docs,
        reviews: driverReviews,
        unavailableWindows: [...bookedRanges, ...blockedRanges],
      });
    } catch (err) {
      console.error('Get driver profile error:', err);
      res.status(500).json({ error: 'Unable to load driver profile.' });
    }
  });
  
  // ---------------- PUBLIC MARKETPLACE: VEHICLES ----------------
  
  app.get('/api/cars', async (req, res) => {
    try {
      const q = String(req.query.q || '').trim();
      const location = String(req.query.location || '').trim();
      const category = String(req.query.category || '').trim();
      const transmission = String(req.query.transmission || '').trim();
      const minSeats = Number(req.query.minSeats || 0);
      const maxPrice = Number(req.query.maxPrice || 0);
      const rentalOption = String(req.query.rentalOption || '').trim();
  
      const conditions = [
        eq(vehicles.approvalStatus, 'APPROVED'),
        eq(vehicleOwners.verificationStatus, 'VERIFIED'),
      ];
  
      if (q) {
        conditions.push(
          or(
            ilike(vehicles.make, `%${q}%`),
            ilike(vehicles.model, `%${q}%`),
            ilike(vehicles.location, `%${q}%`)
          )!
        );
      }
      if (location && location !== 'ALL') {
        conditions.push(ilike(vehicles.location, `%${location}%`));
      }
      if (category && category !== 'ALL') {
        conditions.push(eq(vehicles.category, category.toUpperCase()));
      }
      if (transmission && transmission !== 'ALL') {
        conditions.push(eq(vehicles.transmission, transmission.toUpperCase()));
      }
      if (minSeats > 0) {
        conditions.push(gte(vehicles.seats, minSeats));
      }
      if (maxPrice > 0) {
        conditions.push(lte(vehicles.dailyRateNgn, maxPrice));
      }
      if (rentalOption === 'SELF_DRIVE') {
        conditions.push(eq(vehicles.allowsSelfDrive, true));
      } else if (rentalOption === 'CHAUFFEUR') {
        conditions.push(eq(vehicles.allowsChauffeur, true));
      }
  
      const rows = await db
        .select({
          vehicle: vehicles,
          ownerCompany: vehicleOwners.companyName,
        })
        .from(vehicles)
        .innerJoin(vehicleOwners, eq(vehicles.ownerId, vehicleOwners.id))
        .where(and(...conditions))
        .orderBy(desc(vehicles.createdAt));
  
      res.json({
        cars: rows.map((r) => ({
          ...r.vehicle,
          ownerCompany: r.ownerCompany,
        })),
      });
    } catch (err) {
      console.error('List cars error:', err);
      res.status(500).json({ error: 'Unable to load vehicles.' });
    }
  });
  
  app.get('/api/cars/:id', async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ error: 'Invalid vehicle ID.' });
      }
  
      const rows = await db
        .select({
          vehicle: vehicles,
          ownerCompany: vehicleOwners.companyName,
          ownerLocation: vehicleOwners.location,
          ownerVerificationStatus: vehicleOwners.verificationStatus,
        })
        .from(vehicles)
        .innerJoin(vehicleOwners, eq(vehicles.ownerId, vehicleOwners.id))
        .where(eq(vehicles.id, id))
        .limit(1);
  
      if (
        rows.length === 0 ||
        rows[0].vehicle.approvalStatus !== 'APPROVED' ||
        rows[0].ownerVerificationStatus !== 'VERIFIED'
      ) {
        return res.status(404).json({ error: 'Vehicle listing not found.' });
      }
  
      const gallery = await db
        .select()
        .from(vehicleImages)
        .where(eq(vehicleImages.vehicleId, id));
  
      const carReviews = await db
        .select({
          id: reviews.id,
          rating: reviews.rating,
          comment: reviews.comment,
          isDemo: reviews.isDemo,
          createdAt: reviews.createdAt,
          customerName: users.fullName,
        })
        .from(reviews)
        .innerJoin(users, eq(reviews.customerId, users.id))
        .where(eq(reviews.vehicleId, id))
        .orderBy(desc(reviews.createdAt));
  
      const bookedRanges = await db
        .select({
          startDate: bookings.startDate,
          endDate: bookings.endDate,
          status: bookings.status,
        })
        .from(bookings)
        .where(
          and(
            eq(bookings.vehicleId, id),
            inArray(bookings.status, [...ACTIVE_BOOKING_STATUSES])
          )
        );
  
      const blockedRanges = await db
        .select({
          startDate: availabilityBlocks.startDate,
          endDate: availabilityBlocks.endDate,
          reason: availabilityBlocks.reason,
        })
        .from(availabilityBlocks)
        .where(
          and(
            eq(availabilityBlocks.targetType, 'VEHICLE'),
            eq(availabilityBlocks.targetId, id)
          )
        );
  
      res.json({
        car: {
          ...rows[0].vehicle,
          ownerCompany: rows[0].ownerCompany,
          ownerLocation: rows[0].ownerLocation,
        },
        images: gallery,
        reviews: carReviews,
        unavailableWindows: [...bookedRanges, ...blockedRanges],
      });
    } catch (err) {
      console.error('Get car error:', err);
      res.status(500).json({ error: 'Unable to load vehicle details.' });
    }
  });
  
  // ---------------- DRIVER DASHBOARD ----------------
  
  app.get(
    '/api/driver/me',
    requireAuth,
    requireRole('DRIVER', 'ADMIN'),
    async (req: AuthRequest, res) => {
      try {
        const [profile] = await db
          .select()
          .from(driverProfiles)
          .where(eq(driverProfiles.userId, req.authUser!.id))
          .limit(1);
  
        if (!profile) {
          return res.status(404).json({ error: 'Driver profile not found.' });
        }
  
        const docs = await db
          .select()
          .from(driverDocuments)
          .where(eq(driverDocuments.driverId, profile.id))
          .orderBy(desc(driverDocuments.createdAt));
  
        const bookingRows = await db
          .select({
            booking: bookings,
            vehicleMake: vehicles.make,
            vehicleModel: vehicles.model,
            vehicleYear: vehicles.year,
          })
          .from(bookings)
          .leftJoin(vehicles, eq(bookings.vehicleId, vehicles.id))
          .where(eq(bookings.driverId, profile.id))
          .orderBy(desc(bookings.createdAt));
  
        const driverBookings = bookingRows.map((r) => ({
          ...r.booking,
          customerEmail: '',
          customerPhone: ['CONFIRMED', 'IN_PROGRESS', 'COMPLETED'].includes(
            r.booking.status
          )
            ? r.booking.customerPhone
            : 'Shared on confirmation',
          vehicleName: r.vehicleMake
            ? `${r.vehicleYear} ${r.vehicleMake} ${r.vehicleModel}`
            : null,
        }));
  
        const bookingIds = driverBookings.map((b) => b.id);
        const paidPayments =
          bookingIds.length > 0
            ? await db
                .select({
                  bookingId: payments.bookingId,
                  reference: payments.reference,
                  status: payments.status,
                  paidAt: payments.paidAt,
                })
                .from(payments)
                .where(
                  and(
                    inArray(payments.bookingId, bookingIds),
                    eq(payments.status, 'PAID')
                  )
                )
            : [];
  
        const paidByBooking = new Map(paidPayments.map((p) => [p.bookingId, p]));
  
        const blocks = await db
          .select()
          .from(availabilityBlocks)
          .where(
            and(
              eq(availabilityBlocks.targetType, 'DRIVER'),
              eq(availabilityBlocks.targetId, profile.id)
            )
          )
          .orderBy(desc(availabilityBlocks.startDate));
  
        const computeDriverShare = (b: typeof bookings.$inferSelect) => {
          if (!b.vehicleId) return b.subtotalNgn;
          const unitRate =
            b.durationUnit === 'HOURLY'
              ? profile.hourlyRateNgn
              : b.durationUnit === 'WEEKLY'
                ? profile.weeklyRateNgn
                : b.durationUnit === 'MONTHLY'
                  ? profile.monthlyRateNgn
                  : profile.dailyRateNgn;
          return Math.min(b.subtotalNgn, unitRate * b.durationCount);
        };
  
        const earningsLedger = driverBookings
          .filter(
            (b) =>
              ['CONFIRMED', 'IN_PROGRESS', 'COMPLETED'].includes(b.status) &&
              paidByBooking.has(b.id)
          )
          .map((b) => {
            const pay = paidByBooking.get(b.id)!;
            const driverShareNgn = computeDriverShare(b);
            return {
              bookingId: b.id,
              bookingCode: b.bookingCode,
              serviceType: b.serviceType,
              status: b.status,
              reference: pay.reference,
              paidAt: pay.paidAt || b.createdAt,
              grossSubtotalNgn: b.subtotalNgn,
              platformFeeNgn: b.platformFeeNgn,
              driverShareNgn,
            };
          });
  
        const completedEarningsNgn = earningsLedger
          .filter((e) => e.status === 'COMPLETED')
          .reduce((sum, e) => sum + e.driverShareNgn, 0);
  
        const pendingEarningsNgn = earningsLedger
          .filter((e) => e.status === 'CONFIRMED' || e.status === 'IN_PROGRESS')
          .reduce((sum, e) => sum + e.driverShareNgn, 0);
  
        const completedJobsCount = driverBookings.filter(
          (b) => b.status === 'COMPLETED'
        ).length;
  
        res.json({
          profile: {
            ...profile,
            phone: req.authUser!.phone,
          },
          documents: docs.map(sanitizeDriverDocumentRecord),
          bookings: driverBookings,
          availabilityBlocks: blocks,
          earningsNgn: completedEarningsNgn,
          completedEarningsNgn,
          pendingEarningsNgn,
          completedJobsCount,
          earningsLedger,
        });
      } catch (err) {
        console.error('Driver dashboard error:', err);
        res.status(500).json({ error: 'Unable to load driver dashboard.' });
      }
    }
  );
  
  app.patch(
    '/api/driver/profile',
    requireAuth,
    requireRole('DRIVER', 'ADMIN'),
    async (req: AuthRequest, res) => {
      try {
        const [profile] = await db
          .select()
          .from(driverProfiles)
          .where(eq(driverProfiles.userId, req.authUser!.id))
          .limit(1);
  
        if (!profile) {
          return res.status(404).json({ error: 'Driver profile not found.' });
        }
  
        const {
          fullName,
          phone,
          photoUrl,
          yearsExperience,
          bio,
          location,
          serviceAreas,
          categories,
          languages,
          hourlyRateNgn,
          dailyRateNgn,
          weeklyRateNgn,
          monthlyRateNgn,
          availabilityStatus,
        } = req.body ?? {};
  
        let nextPhotoUrl = profile.photoUrl;
        if (photoUrl !== undefined && photoUrl !== null && photoUrl !== '') {
          if (!isSafeImageInput(photoUrl)) {
            return res.status(400).json({
              error: 'Profile photo must be a valid HTTPS URL, preset asset, or PNG/JPEG/WEBP upload under 650KB.',
            });
          }
          nextPhotoUrl = photoUrl.trim();
        }
  
        const nextName =
          typeof fullName === 'string' && fullName.trim().length >= 2
            ? fullName.trim()
            : profile.fullName;
  
        const updated = await db.transaction(async (tx) => {
          const [driverRow] = await tx
            .update(driverProfiles)
            .set({
              fullName: nextName,
              photoUrl: nextPhotoUrl,
              yearsExperience:
                Number(yearsExperience) >= 1 && Number(yearsExperience) <= 50
                  ? Math.floor(Number(yearsExperience))
                  : profile.yearsExperience,
              bio: typeof bio === 'string' && bio.trim() ? bio.trim() : profile.bio,
              location:
                typeof location === 'string' && location.trim()
                  ? location.trim()
                  : profile.location,
              serviceAreas: Array.isArray(serviceAreas)
                ? serviceAreas.map((s) => String(s).trim()).filter(Boolean)
                : profile.serviceAreas,
              categories: Array.isArray(categories)
                ? categories.map((s) => String(s).trim()).filter(Boolean)
                : profile.categories,
              languages: Array.isArray(languages)
                ? languages.map((s) => String(s).trim()).filter(Boolean)
                : profile.languages,
              hourlyRateNgn:
                Number(hourlyRateNgn) >= 1000
                  ? Math.round(Number(hourlyRateNgn))
                  : profile.hourlyRateNgn,
              dailyRateNgn:
                Number(dailyRateNgn) >= 5000
                  ? Math.round(Number(dailyRateNgn))
                  : profile.dailyRateNgn,
              weeklyRateNgn:
                Number(weeklyRateNgn) >= 20000
                  ? Math.round(Number(weeklyRateNgn))
                  : profile.weeklyRateNgn,
              monthlyRateNgn:
                Number(monthlyRateNgn) >= 80000
                  ? Math.round(Number(monthlyRateNgn))
                  : profile.monthlyRateNgn,
              availabilityStatus: ['AVAILABLE', 'BUSY', 'OFFLINE'].includes(
                availabilityStatus
              )
                ? availabilityStatus
                : profile.availabilityStatus,
            })
            .where(eq(driverProfiles.id, profile.id))
            .returning();
  
          await tx
            .update(users)
            .set({
              fullName: nextName,
              phone:
                typeof phone === 'string' ? phone.trim() : req.authUser!.phone,
            })
            .where(eq(users.id, req.authUser!.id));
  
          return driverRow;
        });
  
        res.json({ profile: updated });
      } catch (err) {
        console.error('Update driver profile error:', err);
        res.status(500).json({ error: 'Unable to update driver profile.' });
      }
    }
  );
  
  app.post(
    '/api/driver/documents',
    requireAuth,
    requireRole('DRIVER', 'ADMIN'),
    async (req: AuthRequest, res) => {
      try {
        const [profile] = await db
          .select()
          .from(driverProfiles)
          .where(eq(driverProfiles.userId, req.authUser!.id))
          .limit(1);
  
        if (!profile) {
          return res.status(404).json({ error: 'Driver profile not found.' });
        }
  
        const { docType, documentNumber, fileUrl } = req.body ?? {};
        const allowedTypes = [
          'DRIVERS_LICENSE',
          'LASDRI_CERT',
          'NIN_ID',
          'BACKGROUND_CHECK',
        ];
        if (
          !allowedTypes.includes(String(docType)) ||
          !documentNumber ||
          String(documentNumber).trim().length < 4
        ) {
          return res
            .status(400)
            .json({ error: 'Valid document type and document number are required.' });
        }
  
        let safeFileUrl: string | null = null;
        if (fileUrl !== undefined && fileUrl !== null && fileUrl !== '') {
          safeFileUrl = normalizeStoredDocumentDataUrl(fileUrl);
          if (!safeFileUrl) {
            return res.status(400).json({
              error:
                'Document scan must be a verified PNG, JPEG, WEBP, or PDF upload under 650KB.',
            });
          }
        }
  
        const [doc] = await db
          .insert(driverDocuments)
          .values({
            driverId: profile.id,
            docType: String(docType),
            documentNumber: String(documentNumber).trim(),
            fileUrl: safeFileUrl,
            status: 'PENDING',
          })
          .returning();
  
        res.status(201).json({ document: sanitizeDriverDocumentRecord(doc) });
      } catch (err) {
        console.error('Upload driver doc error:', err);
        res.status(500).json({ error: 'Unable to submit verification document.' });
      }
    }
  );
  
  app.get(
    '/api/driver-documents/:id/file',
    requireAuth,
    async (req: AuthRequest, res) => {
      try {
        const docId = Number(req.params.id);
        if (!Number.isInteger(docId) || docId <= 0) {
          return res.status(400).json({ error: 'Invalid document ID.' });
        }
  
        const [row] = await db
          .select({
            doc: driverDocuments,
            ownerUserId: driverProfiles.userId,
          })
          .from(driverDocuments)
          .innerJoin(driverProfiles, eq(driverDocuments.driverId, driverProfiles.id))
          .where(eq(driverDocuments.id, docId))
          .limit(1);
  
        if (!row) {
          return res.status(404).json({ error: 'Document not found.' });
        }
  
        if (
          !canAccessDriverDocument({
            requesterRole: req.authUser!.role,
            requesterUserId: req.authUser!.id,
            ownerDriverUserId: row.ownerUserId,
          })
        ) {
          return res
            .status(403)
            .json({ error: 'You do not have permission to access this document.' });
        }
  
        const parsed = parseAndValidateDocumentDataUrl(row.doc.fileUrl);
        if (!parsed) {
          return res.status(404).json({ error: 'Document scan file not available.' });
        }
  
        res.setHeader('Content-Type', parsed.mimeType);
        res.setHeader(
          'Content-Disposition',
          `inline; filename="prodrivers-doc-${row.doc.id}.${parsed.extension}"`
        );
        res.setHeader(
          'Cache-Control',
          'no-store, no-cache, must-revalidate, private'
        );
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader(
          'Content-Security-Policy',
          "default-src 'none'; sandbox"
        );
        return res.send(parsed.buffer);
      } catch (err) {
        console.error('Get driver document file error:', err);
        return res.status(500).json({ error: 'Unable to load document file.' });
      }
    }
  );
  
  app.post(
    '/api/driver/availability',
    requireAuth,
    requireRole('DRIVER', 'ADMIN'),
    async (req: AuthRequest, res) => {
      try {
        const { startDate, endDate, reason = 'Personal Unavailable' } = req.body ?? {};
        const block = await createAvailabilityBlockTransactional({
          targetType: 'DRIVER',
          actorUserId: req.authUser!.id,
          startDateInput: startDate,
          endDateInput: endDate,
          reason,
        });
  
        res.status(201).json({ block });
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
  );
  
  app.delete(
    '/api/driver/availability/:id',
    requireAuth,
    requireRole('DRIVER', 'ADMIN'),
    async (req: AuthRequest, res) => {
      try {
        const blockId = Number(req.params.id);
        const [profile] = await db
          .select()
          .from(driverProfiles)
          .where(eq(driverProfiles.userId, req.authUser!.id))
          .limit(1);
  
        if (!profile) {
          return res.status(404).json({ error: 'Driver profile not found.' });
        }
  
        const [deleted] = await db
          .delete(availabilityBlocks)
          .where(
            and(
              eq(availabilityBlocks.id, blockId),
              eq(availabilityBlocks.targetType, 'DRIVER'),
              eq(availabilityBlocks.targetId, profile.id)
            )
          )
          .returning();
  
        if (!deleted) {
          return res.status(404).json({ error: 'Availability block not found.' });
        }
  
        res.json({ deleted: true });
      } catch (err) {
        console.error('Delete driver availability block error:', err);
        res.status(500).json({ error: 'Unable to remove availability block.' });
      }
    }
  );
  
  app.post(
    '/api/driver/bookings/:id/decision',
    requireAuth,
    requireRole('DRIVER', 'ADMIN'),
    async (req: AuthRequest, res) => {
      try {
        const bookingId = Number(req.params.id);
        if (!Number.isInteger(bookingId) || bookingId <= 0) {
          return res.status(400).json({ error: 'Invalid booking ID.' });
        }
        const decision = String(req.body?.decision || '').toUpperCase();
        if (!['ACCEPTED', 'REJECTED'].includes(decision)) {
          return res.status(400).json({ error: 'Decision must be ACCEPTED or REJECTED.' });
        }
  
        const [profile] = await db
          .select()
          .from(driverProfiles)
          .where(eq(driverProfiles.userId, req.authUser!.id))
          .limit(1);
  
        if (!profile) {
          return res.status(404).json({ error: 'Driver profile not found.' });
        }
  
        if (decision === 'ACCEPTED' && profile.verificationStatus !== 'VERIFIED') {
          return res.status(403).json({
            error: 'Only verified drivers can accept confirmed bookings.',
          });
        }
  
        const [initialBooking] = await db
          .select()
          .from(bookings)
          .where(eq(bookings.id, bookingId))
          .limit(1);
  
        if (!initialBooking || initialBooking.driverId !== profile.id) {
          return res.status(404).json({ error: 'Booking not found.' });
        }
  
        if (!['PENDING', 'AWAITING_PAYMENT', 'CONFIRMED'].includes(initialBooking.status)) {
          return res.status(400).json({
            error: `Cannot update assignment for a ${initialBooking.status.toLowerCase()} booking.`,
          });
        }
  
        if (initialBooking.driverDecision !== 'PENDING') {
          return res.status(409).json({
            error: `Assignment has already been ${initialBooking.driverDecision?.toLowerCase()}.`,
          });
        }
  
        if (decision === 'REJECTED') {
          const refundResult = await paymentLifecycle.refundPaidBooking({
            bookingId: initialBooking.id,
            actorUserId: req.authUser!.id,
            reason: `Driver ${profile.fullName} rejected booking assignment`,
            overrides: { driverDecision: 'REJECTED' },
          });
          if (refundResult.refunded) {
            return res.json({ booking: refundResult.booking });
          }
        }
  
        const updated = await db.transaction(async (tx) => {
          const [lockedProfile] = await tx
            .select()
            .from(driverProfiles)
            .where(eq(driverProfiles.id, profile.id))
            .for('update')
            .limit(1);
  
          if (!lockedProfile) {
            throw new BookingServiceError(404, 'DRIVER_NOT_FOUND', 'Driver profile not found.');
          }
  
          if (decision === 'ACCEPTED' && lockedProfile.verificationStatus !== 'VERIFIED') {
            throw new BookingServiceError(
              403,
              'DRIVER_NOT_VERIFIED',
              'Only verified drivers can accept confirmed bookings.'
            );
          }
  
          const [booking] = await tx
            .select()
            .from(bookings)
            .where(eq(bookings.id, bookingId))
            .for('update')
            .limit(1);
  
          if (!booking || booking.driverId !== lockedProfile.id) {
            throw new BookingServiceError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
          }
  
          if (!['PENDING', 'AWAITING_PAYMENT', 'CONFIRMED'].includes(booking.status)) {
            throw new BookingValidationError(
              `Cannot update assignment for a ${booking.status.toLowerCase()} booking.`,
              'INVALID_STATUS_TRANSITION'
            );
          }
  
          if (booking.driverDecision !== 'PENDING') {
            throw new BookingConflictError(
              `Assignment has already been ${booking.driverDecision?.toLowerCase()}.`,
              'DECISION_ALREADY_RECORDED'
            );
          }
  
          if (decision === 'ACCEPTED') {
            const conflict = await checkAvailabilityConflicts(
              {
                driverId: lockedProfile.id,
                startDate: booking.startDate,
                endDate: booking.endDate,
                excludeBookingId: booking.id,
                lockRows: true,
              },
              tx as unknown as typeof db
            );
            if (conflict) {
              throw new BookingConflictError(conflict, 'DRIVER_UNAVAILABLE');
            }
          } else {
            const [paidCheck] = await tx
              .select({ id: payments.id })
              .from(payments)
              .where(
                and(
                  eq(payments.bookingId, booking.id),
                  inArray(payments.status, ['PAID', 'REFUND_PENDING'])
                )
              )
              .for('update')
              .limit(1);
            if (paidCheck) {
              throw new BookingConflictError(
                'Payment was finalized concurrently. Please retry declining so the customer refund can be processed.',
                'PAYMENT_CONCURRENCY_CONFLICT'
              );
            }
            assertValidBookingTransition(booking.status, 'CANCELLED');
          }
  
          const nextStatus = decision === 'REJECTED' ? 'CANCELLED' : booking.status;
  
          const [row] = await tx
            .update(bookings)
            .set({
              driverDecision: decision,
              status: nextStatus,
              updatedAt: new Date(),
            })
            .where(eq(bookings.id, booking.id))
            .returning();
  
          await tx.insert(bookingStatusLogs).values({
            bookingId: booking.id,
            fromStatus: booking.status,
            toStatus: nextStatus,
            changedByUserId: req.authUser!.id,
            note: `Driver ${decision.toLowerCase()} booking request.`,
          });
  
          await createNotification(
            {
              userId: booking.customerId,
              type: 'BOOKING',
              title:
                decision === 'ACCEPTED'
                  ? `Driver Accepted (${booking.bookingCode})`
                  : `Driver Declined (${booking.bookingCode})`,
              message:
                decision === 'ACCEPTED'
                  ? `${lockedProfile.fullName} accepted your assignment for ${booking.bookingCode}.`
                  : `${lockedProfile.fullName} declined assignment ${booking.bookingCode}. Booking has been cancelled.`,
              linkUrl: `/dashboard/bookings/${booking.id}`,
            },
            tx as unknown as typeof db
          );
  
          return row;
        });
  
        res.json({ booking: updated });
      } catch (err) {
        if (err instanceof PaymentServiceError) {
          return res.status(err.statusCode).json({ error: err.message, code: err.code });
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
  );
  
  app.post(
    '/api/driver/bookings/:id/status',
    requireAuth,
    requireRole('DRIVER', 'ADMIN'),
    async (req: AuthRequest, res) => {
      try {
        const bookingId = Number(req.params.id);
        if (!Number.isInteger(bookingId) || bookingId <= 0) {
          return res.status(400).json({ error: 'Invalid booking ID.' });
        }
        const nextStatus = String(req.body?.status || '').toUpperCase();
        if (!['IN_PROGRESS', 'COMPLETED'].includes(nextStatus)) {
          return res
            .status(400)
            .json({ error: 'Driver can transition trips to IN_PROGRESS or COMPLETED.' });
        }
  
        const [updated] = await db.transaction(async (tx) => {
          const [profile] = await tx
            .select()
            .from(driverProfiles)
            .where(eq(driverProfiles.userId, req.authUser!.id))
            .for('update')
            .limit(1);
  
          if (!profile) {
            throw new BookingServiceError(
              404,
              'DRIVER_NOT_FOUND',
              'Driver profile not found.'
            );
          }
  
          const [booking] = await tx
            .select()
            .from(bookings)
            .where(eq(bookings.id, bookingId))
            .for('update')
            .limit(1);
  
          if (!booking || booking.driverId !== profile.id) {
            throw new BookingServiceError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
          }
  
          const validatedStatus = assertDriverCanUpdateTripStatus(booking, nextStatus);
  
          const rows = await tx
            .update(bookings)
            .set({ status: validatedStatus, updatedAt: new Date() })
            .where(eq(bookings.id, booking.id))
            .returning();
  
          await tx.insert(bookingStatusLogs).values({
            bookingId: booking.id,
            fromStatus: booking.status,
            toStatus: validatedStatus,
            changedByUserId: req.authUser!.id,
            note: `Trip marked ${validatedStatus} by driver.`,
          });
  
          if (validatedStatus === 'COMPLETED') {
            await tx
              .update(driverProfiles)
              .set({ totalTrips: sql`${driverProfiles.totalTrips} + 1` })
              .where(eq(driverProfiles.id, profile.id));
          }
  
          await createNotification(
            {
              userId: booking.customerId,
              type: 'BOOKING',
              title:
                nextStatus === 'IN_PROGRESS'
                  ? `Trip Started (${booking.bookingCode})`
                  : `Trip Completed (${booking.bookingCode})`,
              message:
                nextStatus === 'IN_PROGRESS'
                  ? `${profile.fullName} marked booking ${booking.bookingCode} as in progress.`
                  : `Your trip ${booking.bookingCode} with ${profile.fullName} is complete. You can now leave a review.`,
              linkUrl: `/dashboard/bookings/${booking.id}`,
            },
            tx as unknown as typeof db
          );
  
          return rows;
        });
  
        res.json({ booking: updated });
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
  );
  
  // ---------------- VEHICLE OWNER DASHBOARD ----------------
  
  app.get(
    '/api/owner/me',
    requireAuth,
    requireRole('VEHICLE_OWNER', 'ADMIN'),
    async (req: AuthRequest, res) => {
      try {
        const [owner] = await db
          .select()
          .from(vehicleOwners)
          .where(eq(vehicleOwners.userId, req.authUser!.id))
          .limit(1);
  
        if (!owner) {
          return res.status(404).json({ error: 'Vehicle owner profile not found.' });
        }
  
        const ownerVehicles = await db
          .select()
          .from(vehicles)
          .where(eq(vehicles.ownerId, owner.id))
          .orderBy(desc(vehicles.createdAt));
  
        const vehicleIds = ownerVehicles.map((v) => v.id);
  
        const galleryRows =
          vehicleIds.length > 0
            ? await db
                .select()
                .from(vehicleImages)
                .where(inArray(vehicleImages.vehicleId, vehicleIds))
                .orderBy(vehicleImages.sortOrder)
            : [];
  
        const imagesByVehicle = new Map<number, typeof galleryRows>();
        for (const img of galleryRows) {
          const list = imagesByVehicle.get(img.vehicleId) || [];
          list.push(img);
          imagesByVehicle.set(img.vehicleId, list);
        }
  
        const enrichedVehicles = ownerVehicles.map((v) => ({
          ...v,
          images: imagesByVehicle.get(v.id) || [],
        }));
  
        const bookingRows =
          vehicleIds.length > 0
            ? await db
                .select({
                  booking: bookings,
                  driverName: driverProfiles.fullName,
                })
                .from(bookings)
                .leftJoin(driverProfiles, eq(bookings.driverId, driverProfiles.id))
                .where(inArray(bookings.vehicleId, vehicleIds))
                .orderBy(desc(bookings.createdAt))
            : [];
  
        const vehicleMap = new Map(ownerVehicles.map((v) => [v.id, v]));
        const ownerBookings = bookingRows.map((r) => {
          const v = r.booking.vehicleId ? vehicleMap.get(r.booking.vehicleId) : null;
          return {
            ...r.booking,
            customerEmail: '',
            customerPhone: ['CONFIRMED', 'IN_PROGRESS', 'COMPLETED'].includes(
              r.booking.status
            )
              ? r.booking.customerPhone
              : 'Shared on confirmation',
            driverName: r.driverName,
            vehicleName: v ? `${v.year} ${v.make} ${v.model}` : null,
          };
        });
  
        const bookingIds = ownerBookings.map((b) => b.id);
        const paidPayments =
          bookingIds.length > 0
            ? await db
                .select({
                  bookingId: payments.bookingId,
                  reference: payments.reference,
                  status: payments.status,
                  paidAt: payments.paidAt,
                })
                .from(payments)
                .where(
                  and(
                    inArray(payments.bookingId, bookingIds),
                    eq(payments.status, 'PAID')
                  )
                )
            : [];
        const paidByBooking = new Map(paidPayments.map((p) => [p.bookingId, p]));
  
        const computeOwnerShare = (b: typeof bookings.$inferSelect) => {
          if (!b.driverId) return b.subtotalNgn;
          const v = b.vehicleId ? vehicleMap.get(b.vehicleId) : null;
          if (!v) return b.subtotalNgn;
          const unitRate =
            b.durationUnit === 'WEEKLY'
              ? v.weeklyRateNgn
              : b.durationUnit === 'MONTHLY'
                ? v.monthlyRateNgn
                : v.dailyRateNgn;
          return Math.min(b.subtotalNgn, unitRate * b.durationCount);
        };
  
        const earningsLedger = ownerBookings
          .filter(
            (b) =>
              ['CONFIRMED', 'IN_PROGRESS', 'COMPLETED'].includes(b.status) &&
              paidByBooking.has(b.id)
          )
          .map((b) => {
            const pay = paidByBooking.get(b.id)!;
            const ownerShareNgn = computeOwnerShare(b);
            return {
              bookingId: b.id,
              bookingCode: b.bookingCode,
              vehicleName: b.vehicleName,
              serviceType: b.serviceType,
              status: b.status,
              reference: pay.reference,
              paidAt: pay.paidAt || b.createdAt,
              grossSubtotalNgn: b.subtotalNgn,
              platformFeeNgn: b.platformFeeNgn,
              ownerShareNgn,
            };
          });
  
        const completedEarningsNgn = earningsLedger
          .filter((e) => e.status === 'COMPLETED')
          .reduce((sum, e) => sum + e.ownerShareNgn, 0);
  
        const pendingEarningsNgn = earningsLedger
          .filter((e) => e.status === 'CONFIRMED' || e.status === 'IN_PROGRESS')
          .reduce((sum, e) => sum + e.ownerShareNgn, 0);
  
        const completedRentalsCount = ownerBookings.filter(
          (b) => b.status === 'COMPLETED'
        ).length;
  
        res.json({
          owner,
          vehicles: enrichedVehicles,
          bookings: ownerBookings,
          earningsNgn: completedEarningsNgn,
          completedEarningsNgn,
          pendingEarningsNgn,
          completedRentalsCount,
          earningsLedger,
        });
      } catch (err) {
        console.error('Owner dashboard error:', err);
        res.status(500).json({ error: 'Unable to load owner dashboard.' });
      }
    }
  );
  
  app.patch(
    '/api/owner/profile',
    requireAuth,
    requireRole('VEHICLE_OWNER', 'ADMIN'),
    async (req: AuthRequest, res) => {
      try {
        const [owner] = await db
          .select()
          .from(vehicleOwners)
          .where(eq(vehicleOwners.userId, req.authUser!.id))
          .limit(1);
  
        if (!owner) {
          return res.status(404).json({ error: 'Vehicle owner profile not found.' });
        }
  
        const { companyName, location, contactPhone } = req.body ?? {};
  
        const [updated] = await db
          .update(vehicleOwners)
          .set({
            companyName:
              typeof companyName === 'string' && companyName.trim().length >= 2
                ? companyName.trim()
                : owner.companyName,
            location:
              typeof location === 'string' && location.trim()
                ? location.trim()
                : owner.location,
            contactPhone:
              typeof contactPhone === 'string' && contactPhone.trim().length >= 6
                ? contactPhone.trim()
                : owner.contactPhone,
          })
          .where(eq(vehicleOwners.id, owner.id))
          .returning();
  
        res.json({ owner: updated });
      } catch (err) {
        console.error('Update owner profile error:', err);
        res.status(500).json({ error: 'Unable to update fleet owner profile.' });
      }
    }
  );
  
  app.post(
    '/api/owner/vehicles',
    requireAuth,
    requireRole('VEHICLE_OWNER', 'ADMIN'),
    async (req: AuthRequest, res) => {
      try {
        const [owner] = await db
          .select()
          .from(vehicleOwners)
          .where(eq(vehicleOwners.userId, req.authUser!.id))
          .limit(1);
  
        if (!owner) {
          return res.status(404).json({ error: 'Vehicle owner profile not found.' });
        }
  
        const {
          make,
          model,
          year,
          category = 'SEDAN',
          transmission = 'AUTOMATIC',
          fuelType = 'Petrol',
          seats = 5,
          location,
          plateNumber,
          description,
          features,
          dailyRateNgn,
          weeklyRateNgn,
          monthlyRateNgn,
          allowsSelfDrive = true,
          allowsChauffeur = true,
          primaryImageUrl = '/src/assets/images/vehicle_exec_sedan_1795309126661.jpg',
        } = req.body ?? {};
  
        if (!make || !model || !location || !plateNumber || !dailyRateNgn) {
          return res
            .status(400)
            .json({ error: 'Make, model, location, plate number, and daily rate are required.' });
        }
  
        const safeImageUrl = isSafeImageInput(primaryImageUrl)
          ? primaryImageUrl.trim()
          : '/src/assets/images/vehicle_exec_sedan_1795309126661.jpg';
  
        const parsedFeatures = Array.isArray(features) && features.length > 0
          ? features.map((f) => String(f).trim()).filter(Boolean)
          : ['Full AC', 'Comprehensive Insurance'];
  
        const [vehicle] = await db.transaction(async (tx) => {
          const [v] = await tx
            .insert(vehicles)
            .values({
              ownerId: owner.id,
              make: String(make).trim(),
              model: String(model).trim(),
              year: Math.max(1995, Math.min(2028, Number(year) || 2023)),
              category: String(category).toUpperCase(),
              transmission: String(transmission).toUpperCase(),
              fuelType: String(fuelType),
              seats: Math.max(2, Number(seats) || 5),
              location: String(location).trim(),
              plateNumber: String(plateNumber).trim().toUpperCase(),
              description:
                String(description || '').trim() ||
                `${year || 2023} ${make} ${model} available in ${location}.`,
              features: parsedFeatures,
              requirements: ['Valid ID required at pickup'],
              dailyRateNgn: Math.max(5000, Number(dailyRateNgn)),
              weeklyRateNgn: Math.max(
                25000,
                Number(weeklyRateNgn) || Number(dailyRateNgn) * 6
              ),
              monthlyRateNgn: Math.max(
                100000,
                Number(monthlyRateNgn) || Number(dailyRateNgn) * 22
              ),
              allowsSelfDrive: Boolean(allowsSelfDrive),
              allowsChauffeur: Boolean(allowsChauffeur),
              approvalStatus: 'PENDING',
              availabilityStatus: 'AVAILABLE',
              primaryImageUrl: safeImageUrl,
            })
            .returning();
  
          await tx.insert(vehicleImages).values({
            vehicleId: v.id,
            imageUrl: safeImageUrl,
            caption: `${v.year} ${v.make} ${v.model}`,
            sortOrder: 0,
          });
  
          return [v];
        });
  
        res.status(201).json({ vehicle });
      } catch (err) {
        console.error('Register vehicle error:', err);
        res.status(500).json({ error: 'Unable to register vehicle.' });
      }
    }
  );
  
  app.patch(
    '/api/owner/vehicles/:id',
    requireAuth,
    requireRole('VEHICLE_OWNER', 'ADMIN'),
    async (req: AuthRequest, res) => {
      try {
        const vehicleId = Number(req.params.id);
        const [owner] = await db
          .select()
          .from(vehicleOwners)
          .where(eq(vehicleOwners.userId, req.authUser!.id))
          .limit(1);
  
        const [vehicle] = await db
          .select()
          .from(vehicles)
          .where(eq(vehicles.id, vehicleId))
          .limit(1);
  
        if (
          !vehicle ||
          (!owner && req.authUser!.role !== 'ADMIN') ||
          (owner && vehicle.ownerId !== owner.id && req.authUser!.role !== 'ADMIN')
        ) {
          return res.status(404).json({ error: 'Vehicle not found.' });
        }
  
        const {
          make,
          model,
          year,
          category,
          transmission,
          fuelType,
          seats,
          location,
          plateNumber,
          description,
          features,
          dailyRateNgn,
          weeklyRateNgn,
          monthlyRateNgn,
          allowsSelfDrive,
          allowsChauffeur,
          availabilityStatus,
          primaryImageUrl,
        } = req.body ?? {};
  
        let nextPrimaryImage = vehicle.primaryImageUrl;
        if (primaryImageUrl !== undefined && primaryImageUrl !== null && primaryImageUrl !== '') {
          if (!isSafeImageInput(primaryImageUrl)) {
            return res.status(400).json({
              error: 'Vehicle photo must be a valid HTTPS URL, preset asset, or PNG/JPEG/WEBP upload.',
            });
          }
          nextPrimaryImage = primaryImageUrl.trim();
        }
  
        const [updated] = await db
          .update(vehicles)
          .set({
            make: typeof make === 'string' && make.trim() ? make.trim() : vehicle.make,
            model: typeof model === 'string' && model.trim() ? model.trim() : vehicle.model,
            year:
              Number(year) >= 1995 && Number(year) <= 2028
                ? Math.floor(Number(year))
                : vehicle.year,
            category:
              typeof category === 'string' && category.trim()
                ? category.toUpperCase()
                : vehicle.category,
            transmission:
              typeof transmission === 'string' && ['AUTOMATIC', 'MANUAL'].includes(transmission.toUpperCase())
                ? transmission.toUpperCase()
                : vehicle.transmission,
            fuelType:
              typeof fuelType === 'string' && fuelType.trim()
                ? fuelType.trim()
                : vehicle.fuelType,
            seats:
              Number(seats) >= 2 && Number(seats) <= 50
                ? Math.floor(Number(seats))
                : vehicle.seats,
            location:
              typeof location === 'string' && location.trim()
                ? location.trim()
                : vehicle.location,
            plateNumber:
              typeof plateNumber === 'string' && plateNumber.trim()
                ? plateNumber.trim().toUpperCase()
                : vehicle.plateNumber,
            description:
              typeof description === 'string' && description.trim()
                ? description.trim()
                : vehicle.description,
            features: Array.isArray(features)
              ? features.map((f) => String(f).trim()).filter(Boolean)
              : vehicle.features,
            dailyRateNgn:
              Number(dailyRateNgn) >= 5000
                ? Math.round(Number(dailyRateNgn))
                : vehicle.dailyRateNgn,
            weeklyRateNgn:
              Number(weeklyRateNgn) >= 10000
                ? Math.round(Number(weeklyRateNgn))
                : vehicle.weeklyRateNgn,
            monthlyRateNgn:
              Number(monthlyRateNgn) >= 50000
                ? Math.round(Number(monthlyRateNgn))
                : vehicle.monthlyRateNgn,
            allowsSelfDrive:
              typeof allowsSelfDrive === 'boolean'
                ? allowsSelfDrive
                : vehicle.allowsSelfDrive,
            allowsChauffeur:
              typeof allowsChauffeur === 'boolean'
                ? allowsChauffeur
                : vehicle.allowsChauffeur,
            availabilityStatus: ['AVAILABLE', 'RENTED', 'MAINTENANCE'].includes(
              availabilityStatus
            )
              ? availabilityStatus
              : vehicle.availabilityStatus,
            primaryImageUrl: nextPrimaryImage,
          })
          .where(eq(vehicles.id, vehicle.id))
          .returning();
  
        res.json({ vehicle: updated });
      } catch (err) {
        console.error('Update vehicle error:', err);
        res.status(500).json({ error: 'Unable to update vehicle.' });
      }
    }
  );
  
  app.post(
    '/api/owner/vehicles/:id/images',
    requireAuth,
    requireRole('VEHICLE_OWNER', 'ADMIN'),
    async (req: AuthRequest, res) => {
      try {
        const vehicleId = Number(req.params.id);
        const { imageUrl, caption, setAsPrimary } = req.body ?? {};
        if (!isSafeImageInput(imageUrl)) {
          return res.status(400).json({
            error: 'Image must be an HTTPS URL, preset asset, or PNG/JPEG/WEBP image under 650KB.',
          });
        }
  
        const [owner] = await db
          .select()
          .from(vehicleOwners)
          .where(eq(vehicleOwners.userId, req.authUser!.id))
          .limit(1);
  
        const [vehicle] = await db
          .select()
          .from(vehicles)
          .where(eq(vehicles.id, vehicleId))
          .limit(1);
  
        if (
          !vehicle ||
          (!owner && req.authUser!.role !== 'ADMIN') ||
          (owner && vehicle.ownerId !== owner.id && req.authUser!.role !== 'ADMIN')
        ) {
          return res.status(404).json({ error: 'Vehicle not found.' });
        }
  
        const cleanUrl = imageUrl.trim();
        const [createdImage] = await db.transaction(async (tx) => {
          const rows = await tx
            .insert(vehicleImages)
            .values({
              vehicleId: vehicle.id,
              imageUrl: cleanUrl,
              caption: caption ? String(caption).trim() : null,
              sortOrder: 1,
            })
            .returning();
  
          if (setAsPrimary) {
            await tx
              .update(vehicles)
              .set({ primaryImageUrl: cleanUrl })
              .where(eq(vehicles.id, vehicle.id));
          }
  
          return rows;
        });
  
        res.status(201).json({ image: createdImage });
      } catch (err) {
        console.error('Add vehicle image error:', err);
        res.status(500).json({ error: 'Unable to add vehicle photo.' });
      }
    }
  );
  
  app.delete(
    '/api/owner/vehicles/:id/images/:imageId',
    requireAuth,
    requireRole('VEHICLE_OWNER', 'ADMIN'),
    async (req: AuthRequest, res) => {
      try {
        const vehicleId = Number(req.params.id);
        const imageId = Number(req.params.imageId);
        const [owner] = await db
          .select()
          .from(vehicleOwners)
          .where(eq(vehicleOwners.userId, req.authUser!.id))
          .limit(1);
  
        const [vehicle] = await db
          .select()
          .from(vehicles)
          .where(eq(vehicles.id, vehicleId))
          .limit(1);
  
        if (
          !vehicle ||
          (!owner && req.authUser!.role !== 'ADMIN') ||
          (owner && vehicle.ownerId !== owner.id && req.authUser!.role !== 'ADMIN')
        ) {
          return res.status(404).json({ error: 'Vehicle not found.' });
        }
  
        await db
          .delete(vehicleImages)
          .where(
            and(
              eq(vehicleImages.id, imageId),
              eq(vehicleImages.vehicleId, vehicle.id)
            )
          );
  
        res.json({ deleted: true });
      } catch (err) {
        console.error('Delete vehicle image error:', err);
        res.status(500).json({ error: 'Unable to remove vehicle photo.' });
      }
    }
  );
  
  app.delete(
    '/api/owner/vehicles/:id',
    requireAuth,
    requireRole('VEHICLE_OWNER', 'ADMIN'),
    async (req: AuthRequest, res) => {
      try {
        const vehicleId = Number(req.params.id);
        const [owner] = await db
          .select()
          .from(vehicleOwners)
          .where(eq(vehicleOwners.userId, req.authUser!.id))
          .limit(1);
  
        const [vehicle] = await db
          .select()
          .from(vehicles)
          .where(eq(vehicles.id, vehicleId))
          .limit(1);
  
        if (
          !vehicle ||
          (!owner && req.authUser!.role !== 'ADMIN') ||
          (owner && vehicle.ownerId !== owner.id && req.authUser!.role !== 'ADMIN')
        ) {
          return res.status(404).json({ error: 'Vehicle not found.' });
        }
  
        const activeBookings = await db
          .select({ id: bookings.id })
          .from(bookings)
          .where(
            and(
              eq(bookings.vehicleId, vehicle.id),
              inArray(bookings.status, [
                'PENDING',
                'AWAITING_PAYMENT',
                'CONFIRMED',
                'IN_PROGRESS',
              ])
            )
          )
          .limit(1);
  
        if (activeBookings.length > 0) {
          return res.status(409).json({
            error: 'Cannot remove a vehicle with active or upcoming bookings. Set status to Maintenance instead.',
          });
        }
  
        await db.delete(vehicles).where(eq(vehicles.id, vehicle.id));
        res.json({ deleted: true });
      } catch (err) {
        console.error('Delete vehicle error:', err);
        res.status(500).json({ error: 'Unable to remove vehicle.' });
      }
    }
  );
  
  app.post(
    '/api/owner/availability',
    requireAuth,
    requireRole('VEHICLE_OWNER', 'ADMIN'),
    async (req: AuthRequest, res) => {
      try {
        const { vehicleId, startDate, endDate, reason = 'Scheduled Maintenance' } =
          req.body ?? {};
        const block = await createAvailabilityBlockTransactional({
          targetType: 'VEHICLE',
          actorUserId: req.authUser!.id,
          vehicleId: Number(vehicleId),
          startDateInput: startDate,
          endDateInput: endDate,
          reason,
        });
  
        res.status(201).json({ block });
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
  );
  
  app.post(
    '/api/owner/bookings/:id/decision',
    requireAuth,
    requireRole('VEHICLE_OWNER', 'ADMIN'),
    async (req: AuthRequest, res) => {
      try {
        const bookingId = Number(req.params.id);
        if (!Number.isInteger(bookingId) || bookingId <= 0) {
          return res.status(400).json({ error: 'Invalid booking ID.' });
        }
        const decision = String(req.body?.decision || '').toUpperCase();
        if (!['ACCEPTED', 'REJECTED'].includes(decision)) {
          return res.status(400).json({ error: 'Decision must be ACCEPTED or REJECTED.' });
        }
  
        const [owner] = await db
          .select()
          .from(vehicleOwners)
          .where(eq(vehicleOwners.userId, req.authUser!.id))
          .limit(1);
  
        const [initialBooking] = await db
          .select()
          .from(bookings)
          .where(eq(bookings.id, bookingId))
          .limit(1);
  
        if (!initialBooking || !initialBooking.vehicleId || !owner) {
          return res.status(404).json({ error: 'Rental booking not found.' });
        }
  
        if (decision === 'ACCEPTED' && owner.verificationStatus !== 'VERIFIED') {
          return res.status(403).json({
            error: 'Only verified fleet owners can accept rental bookings.',
          });
        }
  
        const [initialVehicle] = await db
          .select()
          .from(vehicles)
          .where(eq(vehicles.id, initialBooking.vehicleId))
          .limit(1);
  
        if (!initialVehicle || initialVehicle.ownerId !== owner.id) {
          return res.status(403).json({ error: 'Unauthorized.' });
        }
  
        if (!['PENDING', 'AWAITING_PAYMENT', 'CONFIRMED'].includes(initialBooking.status)) {
          return res.status(400).json({
            error: `Cannot update decision for a ${initialBooking.status.toLowerCase()} booking.`,
          });
        }
  
        if (initialBooking.ownerDecision !== 'PENDING') {
          return res.status(409).json({
            error: `Rental request was already ${initialBooking.ownerDecision?.toLowerCase()}.`,
          });
        }
  
        if (decision === 'REJECTED') {
          const refundResult = await paymentLifecycle.refundPaidBooking({
            bookingId: initialBooking.id,
            actorUserId: req.authUser!.id,
            reason: `Vehicle owner rejected rental for ${initialVehicle.year} ${initialVehicle.make} ${initialVehicle.model}`,
            overrides: { ownerDecision: 'REJECTED' },
          });
          if (refundResult.refunded) {
            return res.json({ booking: refundResult.booking });
          }
        }
  
        const updated = await db.transaction(async (tx) => {
          const [vehicle] = await tx
            .select()
            .from(vehicles)
            .where(eq(vehicles.id, initialVehicle.id))
            .for('update')
            .limit(1);
  
          if (!vehicle || vehicle.ownerId !== owner.id) {
            throw new BookingServiceError(403, 'FORBIDDEN', 'Unauthorized.');
          }
  
          const [booking] = await tx
            .select()
            .from(bookings)
            .where(eq(bookings.id, bookingId))
            .for('update')
            .limit(1);
  
          if (!booking || booking.vehicleId !== vehicle.id) {
            throw new BookingServiceError(
              404,
              'BOOKING_NOT_FOUND',
              'Rental booking not found.'
            );
          }
  
          if (!['PENDING', 'AWAITING_PAYMENT', 'CONFIRMED'].includes(booking.status)) {
            throw new BookingValidationError(
              `Cannot update decision for a ${booking.status.toLowerCase()} booking.`,
              'INVALID_STATUS_TRANSITION'
            );
          }
  
          if (booking.ownerDecision !== 'PENDING') {
            throw new BookingConflictError(
              `Rental request was already ${booking.ownerDecision?.toLowerCase()}.`,
              'DECISION_ALREADY_RECORDED'
            );
          }
  
          if (decision === 'ACCEPTED') {
            const conflict = await checkAvailabilityConflicts(
              {
                vehicleId: vehicle.id,
                startDate: booking.startDate,
                endDate: booking.endDate,
                excludeBookingId: booking.id,
                lockRows: true,
              },
              tx as unknown as typeof db
            );
            if (conflict) {
              throw new BookingConflictError(conflict, 'VEHICLE_UNAVAILABLE');
            }
          } else {
            const [paidCheck] = await tx
              .select({ id: payments.id })
              .from(payments)
              .where(
                and(
                  eq(payments.bookingId, booking.id),
                  inArray(payments.status, ['PAID', 'REFUND_PENDING'])
                )
              )
              .for('update')
              .limit(1);
            if (paidCheck) {
              throw new BookingConflictError(
                'Payment was finalized concurrently. Please retry declining so the customer refund can be processed.',
                'PAYMENT_CONCURRENCY_CONFLICT'
              );
            }
            assertValidBookingTransition(booking.status, 'CANCELLED');
          }
  
          const nextStatus = decision === 'REJECTED' ? 'CANCELLED' : booking.status;
  
          const [row] = await tx
            .update(bookings)
            .set({
              ownerDecision: decision,
              status: nextStatus,
              updatedAt: new Date(),
            })
            .where(eq(bookings.id, booking.id))
            .returning();
  
          await tx.insert(bookingStatusLogs).values({
            bookingId: booking.id,
            fromStatus: booking.status,
            toStatus: nextStatus,
            changedByUserId: req.authUser!.id,
            note: `Vehicle owner ${decision.toLowerCase()} rental request.`,
          });
  
          await createNotification(
            {
              userId: booking.customerId,
              type: 'BOOKING',
              title:
                decision === 'ACCEPTED'
                  ? `Rental Approved (${booking.bookingCode})`
                  : `Rental Declined (${booking.bookingCode})`,
              message:
                decision === 'ACCEPTED'
                  ? `${vehicle.year} ${vehicle.make} ${vehicle.model} reservation ${booking.bookingCode} has been approved by the owner.`
                  : `Owner declined reservation ${booking.bookingCode} for ${vehicle.year} ${vehicle.make} ${vehicle.model}.`,
              linkUrl: `/dashboard/bookings/${booking.id}`,
            },
            tx as unknown as typeof db
          );
  
          return row;
        });
  
        res.json({ booking: updated });
      } catch (err) {
        if (err instanceof PaymentServiceError) {
          return res.status(err.statusCode).json({ error: err.message, code: err.code });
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
  );
  
  
  app.use('/api/admin', adminIpFloodRateLimit);
  
  app.get(
    '/api/admin/overview',
    requireAuth,
    requireRole('ADMIN'),
    adminReadRateLimit,
    async (_req: AuthRequest, res) => {
      try {
        const [customerCount] = await db
          .select({ total: count() })
          .from(users)
          .where(eq(users.role, 'CUSTOMER'));
        const [driverCount] = await db.select({ total: count() }).from(driverProfiles);
        const [vehicleCount] = await db.select({ total: count() }).from(vehicles);
        const [bookingCount] = await db.select({ total: count() }).from(bookings);
        const [revenueAgg] = await db
          .select({
            grossVolume: sql<number>`coalesce(sum(${payments.amountNgn}), 0)`,
          })
          .from(payments)
          .where(eq(payments.status, 'PAID'));
  
        const pendingDrivers = await db
          .select()
          .from(driverProfiles)
          .where(eq(driverProfiles.verificationStatus, 'PENDING'));
  
        const allDrivers = await db
          .select()
          .from(driverProfiles)
          .orderBy(desc(driverProfiles.createdAt));
  
        const driverDocRows = await db
          .select()
          .from(driverDocuments)
          .orderBy(desc(driverDocuments.createdAt));
  
        const docsByDriverId = new Map<
          number,
          ReturnType<typeof sanitizeDriverDocumentRecord>[]
        >();
        for (const doc of driverDocRows) {
          const list = docsByDriverId.get(doc.driverId) || [];
          list.push(sanitizeDriverDocumentRecord(doc));
          docsByDriverId.set(doc.driverId, list);
        }
  
        const enrichDriverWithDocs = (d: typeof driverProfiles.$inferSelect) => ({
          ...d,
          documents: docsByDriverId.get(d.id) || [],
        });
  
        const allOwners = await db
          .select({
            id: vehicleOwners.id,
            userId: vehicleOwners.userId,
            companyName: vehicleOwners.companyName,
            location: vehicleOwners.location,
            contactPhone: vehicleOwners.contactPhone,
            verificationStatus: vehicleOwners.verificationStatus,
            createdAt: vehicleOwners.createdAt,
            ownerEmail: users.email,
            ownerFullName: users.fullName,
          })
          .from(vehicleOwners)
          .innerJoin(users, eq(vehicleOwners.userId, users.id))
          .orderBy(desc(vehicleOwners.createdAt));
  
        const pendingOwners = allOwners.filter(
          (o) => o.verificationStatus === 'PENDING'
        );
  
        const pendingVehicles = await db
          .select()
          .from(vehicles)
          .where(eq(vehicles.approvalStatus, 'PENDING'));
  
        const allVehicles = await db
          .select()
          .from(vehicles)
          .orderBy(desc(vehicles.createdAt));
  
        const allBookings = await db
          .select()
          .from(bookings)
          .orderBy(desc(bookings.createdAt))
          .limit(50);
  
        const allUsers = await db
          .select({
            id: users.id,
            email: users.email,
            fullName: users.fullName,
            phone: users.phone,
            role: users.role,
            isActive: users.isActive,
            isDemo: users.isDemo,
            createdAt: users.createdAt,
          })
          .from(users)
          .orderBy(desc(users.createdAt));
  
        const commissionRatePct = await getCommissionRatePct();
  
        res.json({
          stats: {
            totalCustomers: Number(customerCount?.total ?? 0),
            registeredDrivers: Number(driverCount?.total ?? 0),
            registeredOwners: allOwners.length,
            registeredVehicles: Number(vehicleCount?.total ?? 0),
            totalBookings: Number(bookingCount?.total ?? 0),
            grossRevenueNgn: Number(revenueAgg?.grossVolume ?? 0),
            commissionRatePct,
          },
          pendingDrivers: pendingDrivers.map(enrichDriverWithDocs),
          allDrivers: allDrivers.map(enrichDriverWithDocs),
          pendingOwners,
          allOwners,
          pendingVehicles,
          allVehicles,
          bookings: allBookings,
          users: allUsers,
        });
      } catch (err) {
        console.error('Admin overview error:', err);
        res.status(500).json({ error: 'Unable to load admin overview.' });
      }
    }
  );
  
  app.post(
    '/api/admin/drivers/:id/verify',
    requireAuth,
    requireRole('ADMIN'),
    adminMutationRateLimit,
    async (req: AuthRequest, res) => {
      try {
        const driverId = Number(req.params.id);
        const status = String(req.body?.status || '').toUpperCase();
        if (!['VERIFIED', 'REJECTED', 'PENDING'].includes(status)) {
          return res.status(400).json({ error: 'Invalid verification status.' });
        }
  
        const [updated] = await db.transaction(async (tx) => {
          const rows = await tx
            .update(driverProfiles)
            .set({ verificationStatus: status })
            .where(eq(driverProfiles.id, driverId))
            .returning();
  
          if (status === 'VERIFIED') {
            await tx
              .update(driverDocuments)
              .set({ status: 'VERIFIED', verifiedAt: new Date() })
              .where(eq(driverDocuments.driverId, driverId));
          }
  
          if (rows[0]) {
            await createNotification(
              {
                userId: rows[0].userId,
                type: 'VERIFICATION',
                title: `Driver Verification ${status === 'VERIFIED' ? 'Approved' : status === 'REJECTED' ? 'Rejected' : 'Updated'}`,
                message:
                  status === 'VERIFIED'
                    ? 'Your driver profile is now verified and visible on the ProDrivers marketplace.'
                    : status === 'REJECTED'
                      ? 'Your driver verification documents require attention. Review and resubmit from your dashboard.'
                      : 'Your driver verification status is pending administrative review.',
                linkUrl: '/dashboard/driver',
              },
              tx as unknown as typeof db
            );
          }
  
          return rows;
        });
  
        if (!updated) {
          return res.status(404).json({ error: 'Driver not found.' });
        }
  
        res.json({ driver: updated });
      } catch (err) {
        console.error('Admin verify driver error:', err);
        res.status(500).json({ error: 'Unable to update driver verification.' });
      }
    }
  );
  
  app.post(
    '/api/admin/owners/:id/verify',
    requireAuth,
    requireRole('ADMIN'),
    adminMutationRateLimit,
    async (req: AuthRequest, res) => {
      try {
        const ownerId = Number(req.params.id);
        const status = String(req.body?.status || '').toUpperCase();
        if (!['VERIFIED', 'REJECTED', 'PENDING'].includes(status)) {
          return res.status(400).json({ error: 'Invalid verification status.' });
        }
  
        const [updated] = await db.transaction(async (tx) => {
          const rows = await tx
            .update(vehicleOwners)
            .set({ verificationStatus: status })
            .where(eq(vehicleOwners.id, ownerId))
            .returning();
  
          if (rows[0]) {
            await createNotification(
              {
                userId: rows[0].userId,
                type: 'VERIFICATION',
                title: `Fleet Owner Verification ${status === 'VERIFIED' ? 'Approved' : status === 'REJECTED' ? 'Rejected' : 'Updated'}`,
                message:
                  status === 'VERIFIED'
                    ? 'Your fleet partner account is now verified. Approved vehicles can go live in the marketplace.'
                    : status === 'REJECTED'
                      ? 'Your fleet verification requires updates. Review your company details in your Owner Dashboard.'
                      : 'Your fleet owner verification is pending administrative review.',
                linkUrl: '/dashboard/owner',
              },
              tx as unknown as typeof db
            );
          }
  
          return rows;
        });
  
        if (!updated) {
          return res.status(404).json({ error: 'Fleet owner not found.' });
        }
  
        res.json({ owner: updated });
      } catch (err) {
        console.error('Admin verify owner error:', err);
        res.status(500).json({ error: 'Unable to update fleet owner verification.' });
      }
    }
  );
  
  app.post(
    '/api/admin/vehicles/:id/approve',
    requireAuth,
    requireRole('ADMIN'),
    adminMutationRateLimit,
    async (req: AuthRequest, res) => {
      try {
        const vehicleId = Number(req.params.id);
        const status = String(req.body?.status || '').toUpperCase();
        if (!['APPROVED', 'REJECTED', 'PENDING'].includes(status)) {
          return res.status(400).json({ error: 'Invalid approval status.' });
        }
  
        const [existingVehicle] = await db
          .select()
          .from(vehicles)
          .where(eq(vehicles.id, vehicleId))
          .limit(1);
  
        if (!existingVehicle) {
          return res.status(404).json({ error: 'Vehicle not found.' });
        }
  
        const [owner] = await db
          .select()
          .from(vehicleOwners)
          .where(eq(vehicleOwners.id, existingVehicle.ownerId))
          .limit(1);
  
        if (status === 'APPROVED' && (!owner || owner.verificationStatus !== 'VERIFIED')) {
          return res.status(400).json({
            error:
              'Fleet owner must be verified before their vehicle listings can be approved.',
          });
        }
  
        const [updated] = await db.transaction(async (tx) => {
          const rows = await tx
            .update(vehicles)
            .set({ approvalStatus: status })
            .where(eq(vehicles.id, vehicleId))
            .returning();
  
          if (rows[0] && owner) {
            await createNotification(
              {
                userId: owner.userId,
                type: 'VERIFICATION',
                title: `Vehicle Listing ${status === 'APPROVED' ? 'Approved' : status === 'REJECTED' ? 'Rejected' : 'Pending'}`,
                message: `${rows[0].year} ${rows[0].make} ${rows[0].model} (${rows[0].plateNumber}) approval status is now ${status}.`,
                linkUrl: '/dashboard/owner',
              },
              tx as unknown as typeof db
            );
          }
  
          return rows;
        });
  
        res.json({ vehicle: updated });
      } catch (err) {
        console.error('Admin approve vehicle error:', err);
        res.status(500).json({ error: 'Unable to update vehicle approval.' });
      }
    }
  );
  
  app.patch(
    '/api/admin/bookings/:id',
    requireAuth,
    requireRole('ADMIN'),
    adminMutationRateLimit,
    async (req: AuthRequest, res) => {
      try {
        const bookingId = Number(req.params.id);
        if (!Number.isInteger(bookingId) || bookingId <= 0) {
          return res.status(400).json({ error: 'Invalid booking ID.' });
        }
        const { status, disputeStatus, note } = req.body ?? {};
  
        const normalizedStatus =
          status !== undefined && status !== null && String(status).trim() !== ''
            ? String(status).trim().toUpperCase()
            : undefined;
        if (normalizedStatus !== undefined && !isValidBookingStatus(normalizedStatus)) {
          return res.status(400).json({
            error: `Invalid booking status "${status}".`,
            code: 'INVALID_BOOKING_STATUS',
          });
        }
  
        const normalizedDispute =
          disputeStatus !== undefined &&
          disputeStatus !== null &&
          String(disputeStatus).trim() !== ''
            ? String(disputeStatus).trim().toUpperCase()
            : undefined;
        if (
          normalizedDispute !== undefined &&
          !(DISPUTE_STATUSES as readonly string[]).includes(normalizedDispute)
        ) {
          return res.status(400).json({
            error: `Invalid dispute status "${disputeStatus}".`,
            code: 'INVALID_DISPUTE_STATUS',
          });
        }
  
        const [existing] = await db
          .select()
          .from(bookings)
          .where(eq(bookings.id, bookingId))
          .limit(1);
  
        if (!existing) {
          return res.status(404).json({ error: 'Booking not found.' });
        }
  
        const nextStatus = normalizedStatus ?? existing.status;
        const nextDispute = normalizedDispute ?? existing.disputeStatus;
  
        if (nextStatus !== existing.status) {
          assertValidBookingTransition(existing.status, nextStatus);
        }
  
        if (nextStatus === 'REFUNDED' && existing.status !== 'REFUNDED') {
          const refundResult = await paymentLifecycle.refundPaidBooking({
            bookingId: existing.id,
            actorUserId: req.authUser!.id,
            reason:
              typeof note === 'string' && note.trim()
                ? note.trim()
                : 'Admin initiated refund',
            overrides:
              nextDispute && nextDispute !== existing.disputeStatus
                ? { disputeStatus: String(nextDispute) }
                : undefined,
          });
  
          if (!refundResult.refunded) {
            return res.status(400).json({
              error:
                'Booking has no paid transaction to refund. Mark as CANCELLED instead.',
            });
          }
  
          return res.json({ booking: refundResult.booking });
        }
  
        const [updated] = await db.transaction(async (tx) => {
          if (isActiveBookingStatus(nextStatus) && !isActiveBookingStatus(existing.status)) {
            if (existing.driverId) {
              await tx
                .select({ id: driverProfiles.id })
                .from(driverProfiles)
                .where(eq(driverProfiles.id, existing.driverId))
                .for('update')
                .limit(1);
            }
            if (existing.vehicleId) {
              await tx
                .select({ id: vehicles.id })
                .from(vehicles)
                .where(eq(vehicles.id, existing.vehicleId))
                .for('update')
                .limit(1);
            }
          }
  
          const [locked] = await tx
            .select()
            .from(bookings)
            .where(eq(bookings.id, bookingId))
            .for('update')
            .limit(1);
  
          if (!locked) {
            throw new BookingServiceError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
          }
  
          const lockedNextStatus = normalizedStatus ?? locked.status;
          const lockedNextDispute = normalizedDispute ?? locked.disputeStatus;
  
          if (lockedNextStatus !== locked.status) {
            assertValidBookingTransition(locked.status, lockedNextStatus);
            if (isActiveBookingStatus(lockedNextStatus) && !isActiveBookingStatus(locked.status)) {
              const conflict = await checkAvailabilityConflicts(
                {
                  driverId: locked.driverId,
                  vehicleId: locked.vehicleId,
                  startDate: locked.startDate,
                  endDate: locked.endDate,
                  excludeBookingId: locked.id,
                  lockRows: true,
                },
                tx as unknown as typeof db
              );
              if (conflict) {
                throw new BookingConflictError(conflict, 'BOOKING_CONFLICT');
              }
            }
          }
  
          const rows = await tx
            .update(bookings)
            .set({
              status: lockedNextStatus,
              disputeStatus: lockedNextDispute,
              updatedAt: new Date(),
            })
            .where(eq(bookings.id, bookingId))
            .returning();
  
          if (lockedNextStatus !== locked.status) {
            await tx.insert(bookingStatusLogs).values({
              bookingId,
              fromStatus: locked.status,
              toStatus: lockedNextStatus,
              changedByUserId: req.authUser!.id,
              note:
                typeof note === 'string' && note.trim()
                  ? note.trim()
                  : `Admin updated booking status to ${lockedNextStatus}.`,
            });
          }
  
          return rows;
        });
  
        res.json({ booking: updated });
      } catch (err) {
        if (err instanceof PaymentServiceError) {
          return res.status(err.statusCode).json({ error: err.message, code: err.code });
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
  );
  
  app.post(
    '/api/admin/bookings/:id/refund',
    requireAuth,
    requireRole('ADMIN'),
    adminSensitiveRateLimit,
    async (req: AuthRequest, res) => {
      try {
        const bookingId = Number(req.params.id);
        const { reason, resolveDispute } = req.body ?? {};
  
        const refundResult = await paymentLifecycle.refundPaidBooking({
          bookingId,
          actorUserId: req.authUser!.id,
          reason:
            typeof reason === 'string' && reason.trim()
              ? reason.trim()
              : 'Admin refund',
          overrides: resolveDispute ? { disputeStatus: 'RESOLVED' } : undefined,
        });
  
        if (!refundResult.refunded) {
          return res.status(400).json({
            error: 'No verified paid transaction exists for this booking.',
          });
        }
  
        res.json({
          booking: refundResult.booking,
          alreadyRefunded: Boolean(refundResult.alreadyRefunded),
        });
      } catch (err) {
        if (err instanceof PaymentServiceError) {
          return res.status(err.statusCode).json({ error: err.message, code: err.code });
        }
        console.error('Admin refund error:', err);
        res.status(500).json({ error: 'Unable to execute Paystack refund.' });
      }
    }
  );
  
  app.patch(
    '/api/admin/users/:id',
    requireAuth,
    requireRole('ADMIN'),
    adminSensitiveRateLimit,
    async (req: AuthRequest, res) => {
      try {
        const userId = Number(req.params.id);
        const { isActive, role } = req.body ?? {};
  
        const [existing] = await db
          .select()
          .from(users)
          .where(eq(users.id, userId))
          .limit(1);
  
        if (!existing) {
          return res.status(404).json({ error: 'User not found.' });
        }
  
        const [updated] = await db
          .update(users)
          .set({
            isActive: typeof isActive === 'boolean' ? isActive : existing.isActive,
            role: ['CUSTOMER', 'DRIVER', 'VEHICLE_OWNER', 'ADMIN'].includes(role)
              ? role
              : existing.role,
          })
          .where(eq(users.id, userId))
          .returning({
            id: users.id,
            email: users.email,
            fullName: users.fullName,
            role: users.role,
            isActive: users.isActive,
          });
  
        if (updated.isActive === false || updated.role !== existing.role) {
          await sessionService.revokeAllUserSessions(
            userId,
            updated.isActive ? 'ADMIN_ROLE_CHANGED' : 'ADMIN_DEACTIVATED'
          );
        }
  
        if (updated.role !== existing.role) {
          await adminBootstrapService.recordAdminRoleChange({
            actorUserId: req.authUser!.id,
            actorEmail: req.authUser!.email,
            targetUserId: updated.id,
            targetEmail: updated.email,
            fromRole: existing.role,
            toRole: updated.role,
            ipAddress: getClientIp(req),
            userAgent:
              typeof req.headers['user-agent'] === 'string'
                ? req.headers['user-agent']
                : null,
          });
        }
  
        res.json({ user: updated });
      } catch (err) {
        console.error('Admin update user error:', err);
        res.status(500).json({ error: 'Unable to update user.' });
      }
    }
  );
  
  app.get(
    '/api/admin/bootstrap/status',
    requireAuth,
    requireRole('ADMIN'),
    adminSensitiveRateLimit,
    async (_req: AuthRequest, res) => {
      try {
        const status = await adminBootstrapService.getStatus();
        res.json(status);
      } catch (err) {
        console.error('Get admin bootstrap status error:', err);
        res.status(500).json({ error: 'Unable to inspect bootstrap status.' });
      }
    }
  );
  
  app.post(
    '/api/admin/bootstrap/deactivate',
    requireAuth,
    requireRole('ADMIN'),
    adminSensitiveRateLimit,
    async (req: AuthRequest, res) => {
      try {
        const result = await adminBootstrapService.deactivateBootstrap({
          actorUserId: req.authUser!.id,
          actorEmail: req.authUser!.email,
          reason:
            typeof req.body?.reason === 'string' ? req.body.reason : undefined,
          ipAddress: getClientIp(req),
          userAgent:
            typeof req.headers['user-agent'] === 'string'
              ? req.headers['user-agent']
              : null,
        });
        res.json({ success: true, ...result });
      } catch (err) {
        console.error('Deactivate admin bootstrap error:', err);
        res.status(500).json({ error: 'Unable to deactivate bootstrap provisioning.' });
      }
    }
  );
  
  app.get(
    '/api/admin/audit-logs',
    requireAuth,
    requireRole('ADMIN'),
    adminSensitiveRateLimit,
    async (_req: AuthRequest, res) => {
      try {
        const status = await adminBootstrapService.getStatus();
        res.json({ logs: status.recentAuditLogs });
      } catch (err) {
        console.error('Get admin audit logs error:', err);
        res.status(500).json({ error: 'Unable to load admin audit logs.' });
      }
    }
  );
  
  app.patch(
    '/api/admin/settings/commission',
    requireAuth,
    requireRole('ADMIN'),
    adminSensitiveRateLimit,
    async (req: AuthRequest, res) => {
      try {
        const rate = Number(req.body?.commissionRatePct);
        if (Number.isNaN(rate) || rate < 0 || rate > 40) {
          return res
            .status(400)
            .json({ error: 'Commission rate must be between 0% and 40%.' });
        }
  
        await db
          .insert(platformSettings)
          .values({ key: 'commission_rate_pct', value: String(rate) })
          .onConflictDoUpdate({
            target: platformSettings.key,
            set: { value: String(rate), updatedAt: new Date() },
          });
  
        res.json({ commissionRatePct: rate });
      } catch (err) {
        console.error('Update commission error:', err);
        res.status(500).json({ error: 'Unable to update commission rate.' });
      }
    }
  );
}
