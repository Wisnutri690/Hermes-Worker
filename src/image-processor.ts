import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

export type SupportedImageExt = '.jpg' | '.png' | '.webp';

function randomBetween(min: number, max: number): number {
  return min + Math.random() * (max - min);
}

/**
 * Rotate an array of items by accountIndex so each account gets a distinct cover photo
 * and ordering (capped at maxItems).
 */
export function rotateItemsForAccount<T>(
  items: readonly T[],
  accountIndex: number,
  maxItems = 10
): T[] {
  if (items.length === 0) {
    return [];
  }
  const shift = Math.abs(Math.floor(accountIndex)) % items.length;
  const rotated = [...items.slice(shift), ...items.slice(0, shift)];
  return rotated.slice(0, Math.max(1, maxItems));
}

/**
 * Apply subtle anti-duplicate transformations via sharp:
 * - Bake EXIF orientation into pixels before cropping
 * - Random micro-crop (1%–4%)
 * - Random width resize (1180px–1360px)
 * - Subtle brightness & saturation jitter (±2%)
 * - Strip EXIF/metadata by default on re-encode
 */
export async function processAntiDuplicateImage(
  inputBuffer: Buffer,
  ext: SupportedImageExt
): Promise<Buffer> {
  // Bake EXIF orientation first so extract() operates on true displayed dimensions.
  const oriented = await sharp(inputBuffer).rotate().toBuffer({ resolveWithObject: true });
  const width = oriented.info.width ?? 0;
  const height = oriented.info.height ?? 0;

  let pipeline = sharp(oriented.data);

  if (width >= 40 && height >= 40) {
    const cropRatioW = randomBetween(0.01, 0.04);
    const cropRatioH = randomBetween(0.01, 0.04);
    const cropW = Math.max(1, Math.floor(width * cropRatioW));
    const cropH = Math.max(1, Math.floor(height * cropRatioH));
    const left = Math.floor(Math.random() * (cropW + 1));
    const top = Math.floor(Math.random() * (cropH + 1));
    const extractWidth = Math.max(1, width - cropW);
    const extractHeight = Math.max(1, height - cropH);

    pipeline = pipeline.extract({
      left,
      top,
      width: extractWidth,
      height: extractHeight,
    });
  }

  const targetWidth = Math.floor(1180 + Math.random() * (1360 - 1180 + 1));
  pipeline = pipeline.resize({
    width: targetWidth,
    withoutEnlargement: false,
  });

  const brightness = Number((1 + randomBetween(-0.02, 0.02)).toFixed(4));
  const saturation = Number((1 + randomBetween(-0.02, 0.02)).toFixed(4));
  pipeline = pipeline.modulate({
    brightness,
    saturation,
  });

  const quality = Math.floor(86 + Math.random() * 7);
  if (ext === '.png') {
    return pipeline.png({ compressionLevel: 8 }).toBuffer();
  }
  if (ext === '.webp') {
    return pipeline.webp({ quality }).toBuffer();
  }
  return pipeline.jpeg({ quality }).toBuffer();
}

export interface AntiDuplicateImageInput {
  buffer: Buffer;
  baseName: string;
  ext: SupportedImageExt;
}

/**
 * Rotate photo order for an account, process every image via sharp to guarantee
 * unique file hashes and stripped EXIF, and write to uploads/<jobId>/.
 */
export async function saveAntiDuplicateImagesToJobDir(params: {
  files: readonly AntiDuplicateImageInput[];
  jobId: string;
  uploadsDir: string;
  accountIndex: number;
  maxImages?: number;
}): Promise<{ imagesDir: string; savedFiles: string[] }> {
  const { files, jobId, uploadsDir, accountIndex, maxImages = 10 } = params;
  const cleanJobId = jobId.trim();
  if (
    !cleanJobId ||
    cleanJobId.includes('/') ||
    cleanJobId.includes('\\') ||
    cleanJobId.includes('..')
  ) {
    throw new Error(`jobId tidak valid: "${jobId}"`);
  }

  const rotatedFiles = rotateItemsForAccount(files, accountIndex, maxImages);
  if (rotatedFiles.length === 0) {
    return { imagesDir: '', savedFiles: [] };
  }

  const uploadsRoot = path.resolve(uploadsDir);
  const jobUploadDir = path.resolve(uploadsRoot, cleanJobId);
  if (jobUploadDir === uploadsRoot || !jobUploadDir.startsWith(`${uploadsRoot}${path.sep}`)) {
    throw new Error(`Direktori upload tidak valid untuk jobId "${cleanJobId}".`);
  }

  fs.mkdirSync(jobUploadDir, { recursive: true });

  const savedFiles: string[] = [];
  for (let idx = 0; idx < rotatedFiles.length; idx++) {
    const file = rotatedFiles[idx];
    const processedBuffer = await processAntiDuplicateImage(file.buffer, file.ext);
    const indexPrefix = String(idx + 1).padStart(2, '0');
    const fileName = `${indexPrefix}-${file.baseName}${file.ext}`;
    fs.writeFileSync(path.join(jobUploadDir, fileName), processedBuffer);
    savedFiles.push(fileName);
  }

  return {
    imagesDir: `./uploads/${cleanJobId}`,
    savedFiles,
  };
}
