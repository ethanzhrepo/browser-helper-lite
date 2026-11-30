import type { MessageImage } from '../shared/types';
import { regionSize } from './region';

/** Maximum pictures one message can carry (uploaded, pasted, dropped or marked from a page). */
export const MAX_MESSAGE_IMAGES = 10;

/** Largest raw image file accepted before decoding (20 MB). */
export const MAX_IMAGE_FILE_BYTES = 20 * 1024 * 1024;

const RASTER_EXTENSION = /\.(png|jpe?g|webp|gif|bmp|avif)$/i;
const SVG_MIME = /^image\/svg\+xml$/i;

export type ImageImportErrorReason = 'unsupported' | 'tooLarge' | 'decode';

export class ImageImportError extends Error {
  constructor(public readonly reason: ImageImportErrorReason) {
    super(reason);
  }
}

/** True for raster image files that Chrome can safely decode into a bitmap. */
export function isSupportedImageFile(file: Pick<File, 'type' | 'name'>): boolean {
  if (file.type) return file.type.startsWith('image/') && !SVG_MIME.test(file.type);
  return RASTER_EXTENSION.test(file.name);
}

/** Extracts files from a clipboard or drag-and-drop DataTransfer. */
export function extractFiles(data: DataTransfer | null | undefined): File[] {
  if (!data) return [];
  const fromItems: File[] = [];
  if (data.items) {
    for (const item of Array.from(data.items)) {
      if (item.kind !== 'file') continue;
      const file = item.getAsFile();
      if (file) fromItems.push(file);
    }
  }
  if (fromItems.length > 0) return fromItems;
  return data.files ? Array.from(data.files) : [];
}

/** Extracts only image files from a clipboard DataTransfer (ignoring plain text/HTML). */
export function extractPastedImages(data: DataTransfer | null | undefined): File[] {
  return extractFiles(data).filter((file) => file.type.startsWith('image/') || isSupportedImageFile(file));
}

/**
 * Decodes a user-supplied image file, scales it down to fit the model's longest
 * edge, paints over a white background (so transparent PNGs don't turn black),
 * and encodes it as a JPEG MessageImage.
 */
export async function fileToMessageImage(file: File): Promise<MessageImage> {
  if (!isSupportedImageFile(file)) throw new ImageImportError('unsupported');
  if (file.size === 0) throw new ImageImportError('decode');
  if (file.size > MAX_IMAGE_FILE_BYTES) throw new ImageImportError('tooLarge');
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new ImageImportError('decode');
  }
  try {
    const size = regionSize({ width: bitmap.width, height: bitmap.height });
    const canvas = document.createElement('canvas');
    canvas.width = size.width;
    canvas.height = size.height;
    const context = canvas.getContext('2d');
    if (!context) throw new ImageImportError('decode');
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, size.width, size.height);
    context.drawImage(bitmap, 0, 0, size.width, size.height);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
    const comma = dataUrl.indexOf(',');
    if (comma < 0) throw new ImageImportError('decode');
    const title = file.name?.trim().slice(0, 120) || undefined;
    return {
      data: dataUrl.slice(comma + 1),
      mediaType: 'image/jpeg',
      width: size.width,
      height: size.height,
      ...(title ? { title } : {}),
    };
  } finally {
    bitmap.close();
  }
}

export interface ImageBatchResult {
  images: MessageImage[];
  limitReached: boolean;
  unsupported: number;
  tooLarge: number;
  failed: number;
}

/**
 * Converts up to `availableSlots` valid image files from a selection, paste, or drop,
 * reporting skipped files (limit exceeded, unsupported type, oversized, or unreadable).
 */
export async function importImageFiles(
  files: readonly File[],
  availableSlots: number,
  convert: (file: File) => Promise<MessageImage> = fileToMessageImage,
): Promise<ImageBatchResult> {
  const images: MessageImage[] = [];
  let limitReached = false;
  let unsupported = 0;
  let tooLarge = 0;
  let failed = 0;
  const slots = Math.max(0, availableSlots);

  for (const file of files) {
    if (!isSupportedImageFile(file)) {
      unsupported++;
      continue;
    }
    if (images.length >= slots) {
      limitReached = true;
      continue;
    }
    try {
      images.push(await convert(file));
    } catch (error) {
      if (error instanceof ImageImportError) {
        if (error.reason === 'unsupported') unsupported++;
        else if (error.reason === 'tooLarge') tooLarge++;
        else failed++;
      } else {
        failed++;
      }
    }
  }

  return { images, limitReached, unsupported, tooLarge, failed };
}
