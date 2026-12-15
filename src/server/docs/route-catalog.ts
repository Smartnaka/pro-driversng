export type HttpMethod = 'get' | 'post' | 'patch' | 'put' | 'delete';

export interface OpenApiParameter {
  name: string;
  in: 'path' | 'query' | 'header';
  required?: boolean;
  description?: string;
  schema: Record<string, unknown>;
}

export interface OpenApiOperationMetadata {
  tags: string[];
  summary: string;
  description?: string;
  security?: Array<Record<string, string[]>>;
  parameters?: OpenApiParameter[];
  requestBody?: {
    required?: boolean;
    description?: string;
    content: {
      'application/json': {
        schema: Record<string, unknown>;
      };
    };
  };
  responses?: Record<string, unknown>;
}

const AUTH_SECURITY: Array<Record<string, string[]>> = [
  { cookieAuth: [] },
  { bearerAuth: [] },
];

function jsonBody(
  schema: Record<string, unknown>,
  required = true,
  description?: string
): OpenApiOperationMetadata['requestBody'] {
  return {
    required,
    ...(description ? { description } : {}),
    content: {
      'application/json': { schema },
    },
  };
}

function refSchema(name: string): Record<string, unknown> {
  return { $ref: `#/components/schemas/${name}` };
}

function idPathParam(name = 'id', description = 'Positive integer resource ID'): OpenApiParameter {
  return {
    name,
    in: 'path',
    required: true,
    description,
    schema: { type: 'integer', minimum: 1 },
  };
}

export const OPENAPI_COMPONENTS_SCHEMAS: Record<string, unknown> = {
  ErrorResponse: {
    type: 'object',
    properties: {
      error: { type: 'string', example: 'Validation error.' },
      code: { type: 'string', example: 'VALIDATION_ERROR' },
    },
  },
  AuthErrorResponse: {
    type: 'object',
    properties: {
      success: { type: 'boolean', example: false },
      error: {
        type: 'object',
        properties: {
          code: { type: 'string', example: 'INVALID_CREDENTIALS' },
          message: { type: 'string' },
          fieldErrors: {
            type: 'object',
            additionalProperties: { type: 'string' },
          },
        },
      },
    },
  },
  AuthUser: {
    type: 'object',
    properties: {
      id: { type: 'integer' },
      uid: { type: 'string' },
      email: { type: 'string', format: 'email' },
      fullName: { type: 'string' },
      phone: { type: 'string', nullable: true },
      role: {
        type: 'string',
        enum: ['CUSTOMER', 'DRIVER', 'VEHICLE_OWNER', 'ADMIN'],
      },
      avatarUrl: { type: 'string', nullable: true },
      defaultPickupLocation: { type: 'string', nullable: true },
      onboardingCompleted: { type: 'boolean' },
      isActive: { type: 'boolean' },
    },
  },
  PricingQuote: {
    type: 'object',
    properties: {
      driverFeeNgn: { type: 'integer' },
      vehicleFeeNgn: { type: 'integer' },
      serviceSurchargeNgn: { type: 'integer' },
      subtotalNgn: { type: 'integer' },
      platformFeeNgn: { type: 'integer' },
      commissionRatePct: { type: 'number' },
      totalNgn: { type: 'integer' },
      currency: { type: 'string', example: 'NGN' },
    },
  },
  BookingSummary: {
    type: 'object',
    properties: {
      id: { type: 'integer' },
      bookingCode: { type: 'string', example: 'PD-2026-1001' },
      status: {
        type: 'string',
        enum: [
          'AWAITING_PAYMENT',
          'PENDING_ACCEPTANCE',
          'CONFIRMED',
          'IN_PROGRESS',
          'COMPLETED',
          'CANCELLED',
          'REFUNDED',
        ],
      },
      serviceType: {
        type: 'string',
        enum: ['DRIVER_HIRE', 'CAR_RENTAL', 'DRIVER_AND_CAR'],
      },
      rentalOption: {
        type: 'string',
        enum: ['CHAUFFEUR', 'SELF_DRIVE'],
      },
      durationUnit: {
        type: 'string',
        enum: ['HOURLY', 'DAILY', 'WEEKLY', 'MONTHLY'],
      },
      durationCount: { type: 'integer' },
      startDate: { type: 'string', format: 'date-time' },
      endDate: { type: 'string', format: 'date-time' },
      pickupLocation: { type: 'string' },
      destination: { type: 'string', nullable: true },
      subtotalNgn: { type: 'integer' },
      platformFeeNgn: { type: 'integer' },
      totalNgn: { type: 'integer' },
    },
  },
};

export const ROUTE_CATALOG: Record<string, OpenApiOperationMetadata> = {
  // ---------------- SYSTEM ----------------
  'GET /api/health': {
    tags: ['System'],
    summary: 'Service health check',
    description: 'Liveness endpoint used by Render and Vercel deployments.',
    responses: {
      '200': {
        description: 'Service is healthy',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                status: { type: 'string', example: 'ok' },
                service: { type: 'string', example: 'prodrivers-api' },
              },
            },
          },
        },
      },
    },
  },
  'GET /api/config': {
    tags: ['System'],
    summary: 'Public runtime configuration',
    description: 'Returns public payment, map, currency, and commission configuration.',
    responses: {
      '200': {
        description: 'Public configuration',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                paystackConfigured: { type: 'boolean' },
                paystackPublicKey: { type: 'string' },
                sandboxModeEnabled: { type: 'boolean' },
                mapsApiKeyConfigured: { type: 'boolean' },
                commissionRatePct: { type: 'number' },
                currency: { type: 'string', example: 'NGN' },
              },
            },
          },
        },
      },
    },
  },

  // ---------------- AUTHENTICATION ----------------
  'POST /api/auth/register': {
    tags: ['Authentication'],
    summary: 'Register a customer, driver, or vehicle owner account',
    requestBody: jsonBody({
      type: 'object',
      required: ['email', 'password', 'confirmPassword', 'fullName', 'phone'],
      properties: {
        email: { type: 'string', format: 'email' },
        password: { type: 'string', format: 'password', minLength: 8 },
        confirmPassword: { type: 'string', format: 'password' },
        fullName: { type: 'string' },
        phone: { type: 'string' },
        role: { type: 'string', enum: ['CUSTOMER', 'DRIVER', 'VEHICLE_OWNER'] },
        location: { type: 'string' },
        companyName: { type: 'string' },
        yearsExperience: { type: 'integer', minimum: 0 },
      },
    }),
    responses: {
      '201': { description: 'User registered and session cookie issued' },
      '400': { description: 'Validation error', content: { 'application/json': { schema: refSchema('AuthErrorResponse') } } },
      '403': { description: 'Privileged role assignment forbidden' },
      '409': { description: 'Email already registered' },
      '429': { description: 'Rate limit exceeded' },
    },
  },
  'POST /api/auth/login': {
    tags: ['Authentication'],
    summary: 'Authenticate with email and password',
    requestBody: jsonBody({
      type: 'object',
      required: ['email', 'password'],
      properties: {
        email: { type: 'string', format: 'email' },
        password: { type: 'string', format: 'password' },
      },
    }),
    responses: {
      '200': { description: 'Authenticated user with HTTP-only session cookie' },
      '401': { description: 'Invalid credentials' },
      '429': { description: 'Too many failed attempts' },
    },
  },
  'POST /api/auth/firebase-sync': {
    tags: ['Authentication'],
    summary: 'Sync verified Firebase Google user with PostgreSQL session',
    security: [{ bearerAuth: [] }],
    requestBody: jsonBody(
      {
        type: 'object',
        properties: {
          role: { type: 'string', enum: ['CUSTOMER', 'DRIVER', 'VEHICLE_OWNER'] },
        },
      },
      false
    ),
    responses: {
      '200': { description: 'Session synchronized' },
      '401': { description: 'Invalid or missing Firebase Bearer token' },
    },
  },
  'POST /api/auth/admin-bootstrap': {
    tags: ['Authentication'],
    summary: 'One-time restricted admin provisioning',
    security: AUTH_SECURITY,
    requestBody: jsonBody(
      {
        type: 'object',
        properties: {
          bootstrapToken: { type: 'string' },
        },
      },
      false
    ),
    responses: {
      '200': { description: 'Approved user promoted to ADMIN' },
      '401': { description: 'Authentication required' },
      '403': { description: 'Bootstrap disabled, already used, or unauthorized identity' },
    },
  },
  'POST /api/auth/password-reset/request': {
    tags: ['Authentication'],
    summary: 'Request a password reset code',
    requestBody: jsonBody({
      type: 'object',
      required: ['email'],
      properties: {
        email: { type: 'string', format: 'email' },
      },
    }),
    responses: {
      '200': { description: 'Generic reset acknowledgment (anti-enumeration)' },
      '429': { description: 'Rate limit exceeded' },
    },
  },
  'POST /api/auth/password-reset/confirm': {
    tags: ['Authentication'],
    summary: 'Confirm password reset using emailed token/code',
    requestBody: jsonBody({
      type: 'object',
      required: ['email', 'code', 'newPassword', 'confirmPassword'],
      properties: {
        email: { type: 'string', format: 'email' },
        code: { type: 'string' },
        newPassword: { type: 'string', format: 'password' },
        confirmPassword: { type: 'string', format: 'password' },
      },
    }),
    responses: {
      '200': { description: 'Password updated and existing sessions revoked' },
      '400': { description: 'Invalid, expired, or exhausted reset token' },
    },
  },
  'GET /api/auth/me': {
    tags: ['Authentication'],
    summary: 'Get authenticated user profile and partner state',
    security: AUTH_SECURITY,
    responses: {
      '200': { description: 'Current authenticated user profile' },
      '401': { description: 'Unauthenticated' },
    },
  },
  'POST /api/auth/logout': {
    tags: ['Authentication'],
    summary: 'Revoke current session and clear session cookie',
    responses: {
      '200': { description: 'Session logged out' },
    },
  },
  'POST /api/auth/logout-all': {
    tags: ['Authentication'],
    summary: 'Revoke all active sessions for current user',
    security: AUTH_SECURITY,
    responses: {
      '200': { description: 'All user sessions revoked' },
      '401': { description: 'Unauthenticated' },
    },
  },
  'POST /api/auth/session/rotate': {
    tags: ['Authentication'],
    summary: 'Rotate current session token',
    security: AUTH_SECURITY,
    responses: {
      '200': { description: 'Session rotated' },
      '401': { description: 'Unauthenticated' },
    },
  },
  'PATCH /api/auth/me': {
    tags: ['Authentication'],
    summary: 'Update authenticated account profile',
    security: AUTH_SECURITY,
    requestBody: jsonBody(
      {
        type: 'object',
        properties: {
          fullName: { type: 'string' },
          phone: { type: 'string' },
          email: { type: 'string', format: 'email' },
          avatarUrl: { type: 'string', nullable: true },
          defaultPickupLocation: { type: 'string', nullable: true },
          onboardingCompleted: { type: 'boolean' },
          notificationPrefs: { type: 'object', additionalProperties: true },
        },
      },
      false
    ),
    responses: {
      '200': { description: 'Updated profile' },
      '400': { description: 'Validation error' },
      '401': { description: 'Unauthenticated' },
    },
  },
  'POST /api/auth/me/password': {
    tags: ['Authentication'],
    summary: 'Change current user password',
    security: AUTH_SECURITY,
    requestBody: jsonBody({
      type: 'object',
      required: ['currentPassword', 'newPassword', 'confirmPassword'],
      properties: {
        currentPassword: { type: 'string', format: 'password' },
        newPassword: { type: 'string', format: 'password' },
        confirmPassword: { type: 'string', format: 'password' },
      },
    }),
    responses: {
      '200': { description: 'Password updated' },
      '400': { description: 'Validation error' },
      '401': { description: 'Invalid current password' },
    },
  },
  'POST /api/auth/me/deactivate': {
    tags: ['Authentication'],
    summary: 'Deactivate current user account',
    security: AUTH_SECURITY,
    requestBody: jsonBody(
      {
        type: 'object',
        properties: {
          password: { type: 'string', format: 'password' },
        },
      },
      false
    ),
    responses: {
      '200': { description: 'Account deactivated and sessions revoked' },
      '401': { description: 'Unauthenticated or password verification failed' },
    },
  },

  // ---------------- NOTIFICATIONS ----------------
  'GET /api/notifications': {
    tags: ['Notifications'],
    summary: 'List notifications for current user',
    security: AUTH_SECURITY,
    responses: {
      '200': { description: 'Notification list' },
    },
  },
  'PATCH /api/notifications/{id}/read': {
    tags: ['Notifications'],
    summary: 'Mark a notification as read',
    security: AUTH_SECURITY,
    parameters: [idPathParam('id', 'Notification ID')],
    responses: {
      '200': { description: 'Notification marked as read' },
      '404': { description: 'Notification not found' },
    },
  },
  'POST /api/notifications/read-all': {
    tags: ['Notifications'],
    summary: 'Mark all notifications as read',
    security: AUTH_SECURITY,
    responses: {
      '200': { description: 'All notifications marked as read' },
    },
  },

  // ---------------- PUBLIC DRIVERS & VEHICLES ----------------
  'GET /api/drivers': {
    tags: ['Drivers'],
    summary: 'Search verified public drivers',
    parameters: [
      { name: 'q', in: 'query', schema: { type: 'string' }, description: 'Search keyword' },
      { name: 'location', in: 'query', schema: { type: 'string' } },
      { name: 'availability', in: 'query', schema: { type: 'string' } },
      { name: 'minExp', in: 'query', schema: { type: 'integer', minimum: 0 } },
      { name: 'maxPrice', in: 'query', schema: { type: 'number', minimum: 0 } },
      { name: 'category', in: 'query', schema: { type: 'string' } },
    ],
    responses: {
      '200': { description: 'List of public driver profiles' },
    },
  },
  'GET /api/drivers/{id}': {
    tags: ['Drivers'],
    summary: 'Get public driver profile details, availability, and reviews',
    parameters: [idPathParam('id', 'Driver profile ID')],
    responses: {
      '200': { description: 'Driver profile details' },
      '404': { description: 'Driver not found' },
    },
  },
  'GET /api/cars': {
    tags: ['Vehicles'],
    summary: 'Search approved rental vehicles',
    parameters: [
      { name: 'q', in: 'query', schema: { type: 'string' } },
      { name: 'location', in: 'query', schema: { type: 'string' } },
      { name: 'category', in: 'query', schema: { type: 'string' } },
      { name: 'transmission', in: 'query', schema: { type: 'string', enum: ['AUTOMATIC', 'MANUAL'] } },
      { name: 'minSeats', in: 'query', schema: { type: 'integer', minimum: 1 } },
      { name: 'maxPrice', in: 'query', schema: { type: 'number', minimum: 0 } },
      { name: 'rentalOption', in: 'query', schema: { type: 'string', enum: ['CHAUFFEUR', 'SELF_DRIVE'] } },
    ],
    responses: {
      '200': { description: 'List of approved vehicles' },
    },
  },
  'GET /api/cars/{id}': {
    tags: ['Vehicles'],
    summary: 'Get vehicle listing details, gallery images, and availability',
    parameters: [idPathParam('id', 'Vehicle ID')],
    responses: {
      '200': { description: 'Vehicle details' },
      '404': { description: 'Vehicle not found' },
    },
  },

  // ---------------- REVIEWS ----------------
  'GET /api/reviews/public': {
    tags: ['Reviews'],
    summary: 'List recent public customer reviews',
    responses: {
      '200': { description: 'Public reviews feed' },
    },
  },
  'POST /api/bookings/{id}/review': {
    tags: ['Reviews'],
    summary: 'Submit a review for a completed booking',
    security: AUTH_SECURITY,
    parameters: [idPathParam('id', 'Booking ID')],
    requestBody: jsonBody({
      type: 'object',
      required: ['rating'],
      properties: {
        rating: { type: 'integer', minimum: 1, maximum: 5 },
        comment: { type: 'string' },
      },
    }),
    responses: {
      '201': { description: 'Review submitted' },
      '400': { description: 'Booking not eligible for review' },
      '404': { description: 'Booking not found' },
    },
  },

  // ---------------- PRICING & BOOKINGS ----------------
  'POST /api/pricing/quote': {
    tags: ['Pricing & Bookings'],
    summary: 'Calculate transparent NGN booking quote',
    requestBody: jsonBody({
      type: 'object',
      properties: {
        driverId: { type: 'integer', nullable: true },
        vehicleId: { type: 'integer', nullable: true },
        serviceType: { type: 'string', enum: ['DRIVER_HIRE', 'CAR_RENTAL', 'DRIVER_AND_CAR'] },
        rentalOption: { type: 'string', enum: ['CHAUFFEUR', 'SELF_DRIVE'] },
        durationUnit: { type: 'string', enum: ['HOURLY', 'DAILY', 'WEEKLY', 'MONTHLY'] },
        durationCount: { type: 'integer', minimum: 1 },
      },
    }),
    responses: {
      '200': {
        description: 'Calculated booking pricing breakdown',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                quote: refSchema('PricingQuote'),
              },
            },
          },
        },
      },
      '400': { description: 'Invalid pricing parameters' },
    },
  },
  'POST /api/bookings': {
    tags: ['Pricing & Bookings'],
    summary: 'Create a booking with transactional availability locks',
    security: AUTH_SECURITY,
    requestBody: jsonBody({
      type: 'object',
      required: ['startDateIso', 'pickupLocation', 'customerName', 'customerPhone', 'customerEmail'],
      properties: {
        driverId: { type: 'integer', nullable: true },
        vehicleId: { type: 'integer', nullable: true },
        serviceType: { type: 'string', enum: ['DRIVER_HIRE', 'CAR_RENTAL', 'DRIVER_AND_CAR'] },
        rentalOption: { type: 'string', enum: ['CHAUFFEUR', 'SELF_DRIVE'] },
        durationUnit: { type: 'string', enum: ['HOURLY', 'DAILY', 'WEEKLY', 'MONTHLY'] },
        durationCount: { type: 'integer', minimum: 1 },
        startDateIso: { type: 'string', format: 'date-time' },
        pickupLocation: { type: 'string' },
        destination: { type: 'string' },
        customerName: { type: 'string' },
        customerPhone: { type: 'string' },
        customerEmail: { type: 'string', format: 'email' },
        notes: { type: 'string' },
      },
    }),
    responses: {
      '201': { description: 'Booking created in AWAITING_PAYMENT status' },
      '400': { description: 'Validation error' },
      '401': { description: 'Authentication required' },
      '409': { description: 'Overlapping driver or vehicle schedule conflict' },
    },
  },
  'GET /api/bookings': {
    tags: ['Pricing & Bookings'],
    summary: 'List bookings belonging to current authenticated customer',
    security: AUTH_SECURITY,
    responses: {
      '200': { description: 'Customer booking list' },
    },
  },
  'GET /api/bookings/{id}': {
    tags: ['Pricing & Bookings'],
    summary: 'Get full booking details, status timeline, and payment records',
    security: AUTH_SECURITY,
    parameters: [idPathParam('id', 'Booking ID')],
    responses: {
      '200': { description: 'Booking details' },
      '403': { description: 'Access denied' },
      '404': { description: 'Booking not found' },
    },
  },
  'POST /api/bookings/{id}/cancel': {
    tags: ['Pricing & Bookings'],
    summary: 'Cancel booking and trigger Paystack refund when eligible',
    security: AUTH_SECURITY,
    parameters: [idPathParam('id', 'Booking ID')],
    requestBody: jsonBody(
      {
        type: 'object',
        properties: {
          reason: { type: 'string' },
        },
      },
      false
    ),
    responses: {
      '200': { description: 'Booking cancelled / refunded' },
      '400': { description: 'Invalid cancellation transition' },
    },
  },
  'POST /api/bookings/{id}/dispute': {
    tags: ['Pricing & Bookings'],
    summary: 'Open a dispute on a booking',
    security: AUTH_SECURITY,
    parameters: [idPathParam('id', 'Booking ID')],
    requestBody: jsonBody({
      type: 'object',
      required: ['reason'],
      properties: {
        reason: { type: 'string' },
      },
    }),
    responses: {
      '200': { description: 'Dispute opened' },
      '400': { description: 'Invalid dispute request' },
    },
  },

  // ---------------- PAYMENTS ----------------
  'POST /api/payments/initialize': {
    tags: ['Payments'],
    summary: 'Initialize Paystack checkout for a booking',
    security: AUTH_SECURITY,
    requestBody: jsonBody({
      type: 'object',
      required: ['bookingId'],
      properties: {
        bookingId: { type: 'integer', minimum: 1 },
      },
    }),
    responses: {
      '200': { description: 'Paystack authorization URL & reference returned' },
      '400': { description: 'Invalid booking or payment state' },
    },
  },
  'POST /api/payments/verify': {
    tags: ['Payments'],
    summary: 'Verify a Paystack payment reference',
    security: AUTH_SECURITY,
    requestBody: jsonBody({
      type: 'object',
      required: ['reference'],
      properties: {
        reference: { type: 'string' },
        sandboxConfirm: { type: 'boolean', description: 'Non-production sandbox flag only' },
      },
    }),
    responses: {
      '200': { description: 'Verified payment and confirmed booking state' },
      '400': { description: 'Verification failed or amount mismatch' },
    },
  },
  'POST /api/payments/webhook/paystack': {
    tags: ['Payments'],
    summary: 'Receive Paystack HMAC-SHA512 webhook events',
    security: [{ paystackSignature: [] }],
    requestBody: jsonBody({
      type: 'object',
      additionalProperties: true,
    }),
    responses: {
      '200': { description: 'Webhook processed' },
      '401': { description: 'Invalid Paystack HMAC signature' },
    },
  },
  'GET /api/payments/my': {
    tags: ['Payments'],
    summary: 'List payments made by current user',
    security: AUTH_SECURITY,
    responses: {
      '200': { description: 'Payment records' },
    },
  },

  // ---------------- DRIVER PORTAL ----------------
  'GET /api/driver/me': {
    tags: ['Driver Portal'],
    summary: 'Get authenticated driver dashboard profile, docs, bookings, and earnings',
    security: AUTH_SECURITY,
    responses: {
      '200': { description: 'Driver portal payload' },
      '403': { description: 'DRIVER or ADMIN role required' },
    },
  },
  'PATCH /api/driver/profile': {
    tags: ['Driver Portal'],
    summary: 'Update driver profile, rates, service areas, and availability status',
    security: AUTH_SECURITY,
    requestBody: jsonBody(
      {
        type: 'object',
        properties: {
          fullName: { type: 'string' },
          phone: { type: 'string' },
          photoUrl: { type: 'string' },
          yearsExperience: { type: 'integer', minimum: 0 },
          bio: { type: 'string' },
          location: { type: 'string' },
          serviceAreas: { type: 'array', items: { type: 'string' } },
          categories: { type: 'array', items: { type: 'string' } },
          languages: { type: 'array', items: { type: 'string' } },
          hourlyRateNgn: { type: 'integer', minimum: 0 },
          dailyRateNgn: { type: 'integer', minimum: 0 },
          weeklyRateNgn: { type: 'integer', minimum: 0 },
          monthlyRateNgn: { type: 'integer', minimum: 0 },
          availabilityStatus: { type: 'string', enum: ['AVAILABLE', 'UNAVAILABLE', 'ON_TRIP'] },
        },
      },
      false
    ),
    responses: {
      '200': { description: 'Updated driver profile' },
    },
  },
  'POST /api/driver/documents': {
    tags: ['Driver Portal'],
    summary: 'Upload driver verification document',
    security: AUTH_SECURITY,
    requestBody: jsonBody({
      type: 'object',
      required: ['docType', 'documentNumber', 'fileUrl'],
      properties: {
        docType: { type: 'string' },
        documentNumber: { type: 'string' },
        fileUrl: { type: 'string' },
      },
    }),
    responses: {
      '201': { description: 'Document uploaded (sanitized metadata returned)' },
      '400': { description: 'Invalid file format or size' },
    },
  },
  'GET /api/driver-documents/{id}/file': {
    tags: ['Driver Portal'],
    summary: 'Retrieve authorized driver document file',
    security: AUTH_SECURITY,
    parameters: [idPathParam('id', 'Driver document ID')],
    responses: {
      '200': { description: 'Authorized document payload' },
      '403': { description: 'Forbidden' },
      '404': { description: 'Document not found' },
    },
  },
  'POST /api/driver/availability': {
    tags: ['Driver Portal'],
    summary: 'Create driver unavailability block',
    security: AUTH_SECURITY,
    requestBody: jsonBody({
      type: 'object',
      required: ['startDate', 'endDate'],
      properties: {
        startDate: { type: 'string', format: 'date-time' },
        endDate: { type: 'string', format: 'date-time' },
        reason: { type: 'string' },
      },
    }),
    responses: {
      '201': { description: 'Availability block created' },
      '409': { description: 'Overlaps existing active booking' },
    },
  },
  'DELETE /api/driver/availability/{id}': {
    tags: ['Driver Portal'],
    summary: 'Remove driver availability block',
    security: AUTH_SECURITY,
    parameters: [idPathParam('id', 'Availability block ID')],
    responses: {
      '200': { description: 'Availability block removed' },
      '404': { description: 'Block not found' },
    },
  },
  'POST /api/driver/bookings/{id}/decision': {
    tags: ['Driver Portal'],
    summary: 'Accept or decline an assigned booking',
    security: AUTH_SECURITY,
    parameters: [idPathParam('id', 'Booking ID')],
    requestBody: jsonBody({
      type: 'object',
      required: ['decision'],
      properties: {
        decision: { type: 'string', enum: ['ACCEPTED', 'REJECTED'] },
      },
    }),
    responses: {
      '200': { description: 'Booking decision applied' },
    },
  },
  'POST /api/driver/bookings/{id}/status': {
    tags: ['Driver Portal'],
    summary: 'Advance assigned trip status (IN_PROGRESS / COMPLETED)',
    security: AUTH_SECURITY,
    parameters: [idPathParam('id', 'Booking ID')],
    requestBody: jsonBody({
      type: 'object',
      required: ['status'],
      properties: {
        status: { type: 'string', enum: ['IN_PROGRESS', 'COMPLETED'] },
      },
    }),
    responses: {
      '200': { description: 'Booking status updated' },
    },
  },

  // ---------------- OWNER PORTAL & FLEET ----------------
  'GET /api/owner/me': {
    tags: ['Owner Portal'],
    summary: 'Get authenticated vehicle owner dashboard data, fleet, bookings, and earnings',
    security: AUTH_SECURITY,
    responses: {
      '200': { description: 'Owner dashboard payload' },
    },
  },
  'PATCH /api/owner/profile': {
    tags: ['Owner Portal'],
    summary: 'Update fleet owner profile',
    security: AUTH_SECURITY,
    requestBody: jsonBody(
      {
        type: 'object',
        properties: {
          companyName: { type: 'string' },
          location: { type: 'string' },
          contactPhone: { type: 'string' },
        },
      },
      false
    ),
    responses: {
      '200': { description: 'Owner profile updated' },
    },
  },
  'POST /api/owner/vehicles': {
    tags: ['Vehicles'],
    summary: 'Create a new rental vehicle listing',
    security: AUTH_SECURITY,
    requestBody: jsonBody({
      type: 'object',
      required: ['make', 'model', 'location', 'plateNumber', 'dailyRateNgn'],
      properties: {
        make: { type: 'string' },
        model: { type: 'string' },
        year: { type: 'integer' },
        category: { type: 'string' },
        transmission: { type: 'string', enum: ['AUTOMATIC', 'MANUAL'] },
        fuelType: { type: 'string' },
        seats: { type: 'integer', minimum: 1 },
        location: { type: 'string' },
        plateNumber: { type: 'string' },
        description: { type: 'string' },
        features: { type: 'array', items: { type: 'string' } },
        dailyRateNgn: { type: 'integer', minimum: 1 },
        weeklyRateNgn: { type: 'integer' },
        monthlyRateNgn: { type: 'integer' },
        allowsSelfDrive: { type: 'boolean' },
        allowsChauffeur: { type: 'boolean' },
        primaryImageUrl: { type: 'string' },
      },
    }),
    responses: {
      '201': { description: 'Vehicle submitted for approval' },
    },
  },
  'PATCH /api/owner/vehicles/{id}': {
    tags: ['Vehicles'],
    summary: 'Update an owned vehicle listing',
    security: AUTH_SECURITY,
    parameters: [idPathParam('id', 'Vehicle ID')],
    requestBody: jsonBody(
      {
        type: 'object',
        additionalProperties: true,
      },
      false
    ),
    responses: {
      '200': { description: 'Vehicle updated' },
    },
  },
  'POST /api/owner/vehicles/{id}/images': {
    tags: ['Vehicles'],
    summary: 'Add an image to an owned vehicle gallery',
    security: AUTH_SECURITY,
    parameters: [idPathParam('id', 'Vehicle ID')],
    requestBody: jsonBody({
      type: 'object',
      required: ['imageUrl'],
      properties: {
        imageUrl: { type: 'string' },
        caption: { type: 'string' },
        setAsPrimary: { type: 'boolean' },
      },
    }),
    responses: {
      '201': { description: 'Vehicle image added' },
    },
  },
  'DELETE /api/owner/vehicles/{id}/images/{imageId}': {
    tags: ['Vehicles'],
    summary: 'Delete an image from an owned vehicle gallery',
    security: AUTH_SECURITY,
    parameters: [
      idPathParam('id', 'Vehicle ID'),
      idPathParam('imageId', 'Vehicle image ID'),
    ],
    responses: {
      '200': { description: 'Image deleted' },
    },
  },
  'DELETE /api/owner/vehicles/{id}': {
    tags: ['Vehicles'],
    summary: 'Delete an owned vehicle listing',
    security: AUTH_SECURITY,
    parameters: [idPathParam('id', 'Vehicle ID')],
    responses: {
      '200': { description: 'Vehicle deleted' },
      '409': { description: 'Vehicle has active bookings' },
    },
  },
  'POST /api/owner/availability': {
    tags: ['Owner Portal'],
    summary: 'Block vehicle maintenance dates',
    security: AUTH_SECURITY,
    requestBody: jsonBody({
      type: 'object',
      required: ['vehicleId', 'startDate', 'endDate'],
      properties: {
        vehicleId: { type: 'integer', minimum: 1 },
        startDate: { type: 'string', format: 'date-time' },
        endDate: { type: 'string', format: 'date-time' },
        reason: { type: 'string' },
      },
    }),
    responses: {
      '201': { description: 'Maintenance block created' },
    },
  },
  'POST /api/owner/bookings/{id}/decision': {
    tags: ['Owner Portal'],
    summary: 'Accept or decline a vehicle rental booking',
    security: AUTH_SECURITY,
    parameters: [idPathParam('id', 'Booking ID')],
    requestBody: jsonBody({
      type: 'object',
      required: ['decision'],
      properties: {
        decision: { type: 'string', enum: ['ACCEPTED', 'REJECTED'] },
      },
    }),
    responses: {
      '200': { description: 'Owner decision recorded' },
    },
  },

  // ---------------- ADMIN ----------------
  'GET /api/admin/overview': {
    tags: ['Admin'],
    summary: 'Load admin operations overview (users, drivers, owners, vehicles, bookings, payments)',
    security: AUTH_SECURITY,
    responses: {
      '200': { description: 'Admin overview dataset' },
    },
  },
  'POST /api/admin/drivers/{id}/verify': {
    tags: ['Admin'],
    summary: 'Approve or reject driver verification status',
    security: AUTH_SECURITY,
    parameters: [idPathParam('id', 'Driver profile ID')],
    requestBody: jsonBody({
      type: 'object',
      required: ['status'],
      properties: {
        status: { type: 'string', enum: ['VERIFIED', 'REJECTED', 'PENDING'] },
      },
    }),
    responses: {
      '200': { description: 'Driver verification updated' },
    },
  },
  'POST /api/admin/owners/{id}/verify': {
    tags: ['Admin'],
    summary: 'Approve or reject fleet owner verification status',
    security: AUTH_SECURITY,
    parameters: [idPathParam('id', 'Vehicle owner ID')],
    requestBody: jsonBody({
      type: 'object',
      required: ['status'],
      properties: {
        status: { type: 'string', enum: ['VERIFIED', 'REJECTED', 'PENDING'] },
      },
    }),
    responses: {
      '200': { description: 'Owner verification updated' },
    },
  },
  'POST /api/admin/vehicles/{id}/approve': {
    tags: ['Admin'],
    summary: 'Approve or reject vehicle listing',
    security: AUTH_SECURITY,
    parameters: [idPathParam('id', 'Vehicle ID')],
    requestBody: jsonBody({
      type: 'object',
      required: ['status'],
      properties: {
        status: { type: 'string', enum: ['APPROVED', 'REJECTED', 'PENDING'] },
      },
    }),
    responses: {
      '200': { description: 'Vehicle approval updated' },
    },
  },
  'PATCH /api/admin/bookings/{id}': {
    tags: ['Admin'],
    summary: 'Update booking status or dispute state as admin',
    security: AUTH_SECURITY,
    parameters: [idPathParam('id', 'Booking ID')],
    requestBody: jsonBody(
      {
        type: 'object',
        properties: {
          status: { type: 'string' },
          disputeStatus: { type: 'string' },
          note: { type: 'string' },
        },
      },
      false
    ),
    responses: {
      '200': { description: 'Booking updated' },
    },
  },
  'POST /api/admin/bookings/{id}/refund': {
    tags: ['Admin'],
    summary: 'Issue Paystack refund for a booking as admin',
    security: AUTH_SECURITY,
    parameters: [idPathParam('id', 'Booking ID')],
    requestBody: jsonBody(
      {
        type: 'object',
        properties: {
          reason: { type: 'string' },
          resolveDispute: { type: 'boolean' },
        },
      },
      false
    ),
    responses: {
      '200': { description: 'Refund executed' },
    },
  },
  'PATCH /api/admin/users/{id}': {
    tags: ['Admin'],
    summary: 'Update user active status or role',
    security: AUTH_SECURITY,
    parameters: [idPathParam('id', 'User ID')],
    requestBody: jsonBody(
      {
        type: 'object',
        properties: {
          isActive: { type: 'boolean' },
          role: { type: 'string', enum: ['CUSTOMER', 'DRIVER', 'VEHICLE_OWNER', 'ADMIN'] },
        },
      },
      false
    ),
    responses: {
      '200': { description: 'User updated' },
    },
  },
  'GET /api/admin/bootstrap/status': {
    tags: ['Admin'],
    summary: 'Inspect admin bootstrap state and recent audit logs',
    security: AUTH_SECURITY,
    responses: {
      '200': { description: 'Bootstrap status' },
    },
  },
  'POST /api/admin/bootstrap/deactivate': {
    tags: ['Admin'],
    summary: 'Permanently deactivate admin bootstrap capability',
    security: AUTH_SECURITY,
    requestBody: jsonBody(
      {
        type: 'object',
        properties: {
          reason: { type: 'string' },
        },
      },
      false
    ),
    responses: {
      '200': { description: 'Bootstrap deactivated' },
    },
  },
  'GET /api/admin/audit-logs': {
    tags: ['Admin'],
    summary: 'List recent admin audit log entries',
    security: AUTH_SECURITY,
    responses: {
      '200': { description: 'Audit log entries' },
    },
  },
  'PATCH /api/admin/settings/commission': {
    tags: ['Admin'],
    summary: 'Update platform commission rate percentage (0-40%)',
    security: AUTH_SECURITY,
    requestBody: jsonBody({
      type: 'object',
      required: ['commissionRatePct'],
      properties: {
        commissionRatePct: { type: 'number', minimum: 0, maximum: 40 },
      },
    }),
    responses: {
      '200': { description: 'Commission rate updated' },
    },
  },
};
