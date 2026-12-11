import sharp from 'sharp';
import type { PreparedFile } from './providers/types.js';

export const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
const MAX_IMAGE_EDGE = 2000;

export class UserInputError extends Error {}

/** Αναγνώριση τύπου από τα πρώτα bytes, όχι από την κατάληξη ή το Content-Type του browser. */
export function sniffType(buf: Buffer): 'pdf' | 'jpeg' | 'png' | null {
  if (buf.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  return null;
}

/**
 * PDF: πάει όπως είναι (και οι δύο πάροχοι διαβάζουν PDF απευθείας, κάθε σελίδα ως εικόνα).
 * Φωτογραφία: διόρθωση προσανατολισμού από EXIF και σμίκρυνση στα 2000px, για λιγότερα tokens
 * χωρίς να χαθεί η ανάγνωση των μικρών γραμμάτων.
 */
export async function prepareFile(buf: Buffer): Promise<PreparedFile> {
  if (buf.length === 0) throw new UserInputError('Το αρχείο είναι κενό.');
  if (buf.length > MAX_UPLOAD_BYTES) throw new UserInputError('Το αρχείο είναι πάνω από 15MB.');
  const type = sniffType(buf);
  if (!type) throw new UserInputError('Δεκτά αρχεία: PDF, JPG, PNG.');

  if (type === 'pdf') return { mimeType: 'application/pdf', base64: buf.toString('base64') };

  const img = await sharp(buf, { failOn: 'error' })
    .rotate()
    .resize({ width: MAX_IMAGE_EDGE, height: MAX_IMAGE_EDGE, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 88 })
    .toBuffer();
  return { mimeType: 'image/jpeg', base64: img.toString('base64') };
}
