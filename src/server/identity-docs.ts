export const MAX_DOCUMENT_BYTES = 650_000;

export const ALLOWED_DOCUMENT_MIMES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'application/pdf',
] as const;

export type AllowedDocumentMime = (typeof ALLOWED_DOCUMENT_MIMES)[number];

export interface ParsedIdentityDocument {
  mimeType: AllowedDocumentMime;
  buffer: Buffer;
  extension: 'png' | 'jpg' | 'webp' | 'pdf';
}

function matchesMagicBytes(mimeType: AllowedDocumentMime, buffer: Buffer): boolean {
  if (buffer.length < 8) return false;

  switch (mimeType) {
    case 'image/png':
      return (
        buffer[0] === 0x89 &&
        buffer[1] === 0x50 &&
        buffer[2] === 0x4e &&
        buffer[3] === 0x47 &&
        buffer[4] === 0x0d &&
        buffer[5] === 0x0a &&
        buffer[6] === 0x1a &&
        buffer[7] === 0x0a
      );
    case 'image/jpeg':
      return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    case 'image/webp':
      return (
        buffer.length >= 12 &&
        buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
        buffer.subarray(8, 12).toString('ascii') === 'WEBP'
      );
    case 'application/pdf':
      return buffer.subarray(0, 5).toString('ascii') === '%PDF-';
  }
}

function extensionForMime(mimeType: AllowedDocumentMime): ParsedIdentityDocument['extension'] {
  switch (mimeType) {
    case 'image/png':
      return 'png';
    case 'image/jpeg':
      return 'jpg';
    case 'image/webp':
      return 'webp';
    case 'application/pdf':
      return 'pdf';
  }
}

/**
 * Strictly validates an uploaded identity document data URL (PNG, JPEG, WEBP, or PDF).
 * Rejects arbitrary external URLs, HTML/SVG payloads, oversized files, and spoofed headers.
 */
export function parseAndValidateDocumentDataUrl(
  raw: unknown
): ParsedIdentityDocument | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = trimmed.match(
    /^data:(image\/png|image\/jpeg|image\/jpg|image\/webp|application\/pdf);base64,([A-Za-z0-9+/=]+)$/i
  );
  if (!match) return null;

  const rawMime = match[1].toLowerCase();
  const mimeType: AllowedDocumentMime =
    rawMime === 'image/jpg' ? 'image/jpeg' : (rawMime as AllowedDocumentMime);

  const base64Body = match[2];
  // Quick upper-bound check before allocating large buffers
  if (base64Body.length > Math.ceil((MAX_DOCUMENT_BYTES * 4) / 3) + 16) {
    return null;
  }

  const buffer = Buffer.from(base64Body, 'base64');
  if (buffer.length === 0 || buffer.length > MAX_DOCUMENT_BYTES) {
    return null;
  }

  if (!matchesMagicBytes(mimeType, buffer)) {
    return null;
  }

  return {
    mimeType,
    buffer,
    extension: extensionForMime(mimeType),
  };
}

export function normalizeStoredDocumentDataUrl(raw: unknown): string | null {
  const parsed = parseAndValidateDocumentDataUrl(raw);
  if (!parsed) return null;
  return `data:${parsed.mimeType};base64,${parsed.buffer.toString('base64')}`;
}

export function maskDocumentNumber(value: string): string {
  const clean = String(value || '').trim();
  if (!clean) return '••••';
  if (clean.length <= 4) {
    return '•'.repeat(clean.length);
  }
  const visible = clean.slice(-4);
  return `${'•'.repeat(Math.min(clean.length - 4, 12))}${visible}`;
}

export interface SanitizedDriverDocument {
  id: number;
  driverId: number;
  docType: string;
  maskedDocumentNumber: string;
  hasFile: boolean;
  status: string;
  verifiedAt: Date | null;
  createdAt: Date;
}

export function sanitizeDriverDocumentRecord(doc: {
  id: number;
  driverId: number;
  docType: string;
  documentNumber: string;
  fileUrl: string | null;
  status: string;
  verifiedAt: Date | null;
  createdAt: Date;
}): SanitizedDriverDocument {
  return {
    id: doc.id,
    driverId: doc.driverId,
    docType: doc.docType,
    maskedDocumentNumber: maskDocumentNumber(doc.documentNumber),
    hasFile: Boolean(doc.fileUrl && parseAndValidateDocumentDataUrl(doc.fileUrl)),
    status: doc.status,
    verifiedAt: doc.verifiedAt,
    createdAt: doc.createdAt,
  };
}

export function canAccessDriverDocument(params: {
  requesterRole: string;
  requesterUserId: number;
  ownerDriverUserId: number;
}): boolean {
  if (params.requesterRole === 'ADMIN') return true;
  return params.requesterUserId === params.ownerDriverUserId;
}
