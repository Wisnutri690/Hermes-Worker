import fs from 'node:fs';
import path from 'node:path';
import { config } from './config';
import { processAntiDuplicateImage, type SupportedImageExt } from './image-processor';

export interface OfficialVehicleSummary {
  id: string;
  slug: string;
  name: string;
  brand: string | null;
  model: string | null;
  year: number | null;
  category: string | null;
  condition: string | null;
  catalogPrice: number | null;
  primaryImageUrl: string | null;
  mediaCount: number;
}

export interface OfficialVehicleMedia {
  id?: string;
  url: string;
  type: string;
  isPrimary: boolean;
  sortOrder: number;
}

export interface OfficialVehicleDetail extends OfficialVehicleSummary {
  transmission: string | null;
  fuelType: string | null;
  mileage: number | null;
  color: string | null;
  engineCapacity: string | null;
  description: string | null;
  specifications: Record<string, string | number | boolean> | null;
  media: OfficialVehicleMedia[];
}

export interface CachedImageAsset {
  buffer: Buffer;
  ext: string;
}

export interface DownloadedImagesResult {
  imagesDir: string;
  savedFiles: string[];
  failedUrls: string[];
}

const API_FETCH_TIMEOUT_MS = 15_000;
const IMAGE_FETCH_TIMEOUT_MS = 20_000;
const MAX_IMAGES_PER_JOB = 10;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toOptionalString(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  return null;
}

function toOptionalNumber(value: unknown): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) {
      return null;
    }
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function extractVehicleList(payload: unknown): Record<string, unknown>[] {
  if (Array.isArray(payload)) {
    return payload.filter(isPlainObject);
  }
  if (!isPlainObject(payload)) {
    return [];
  }

  if (Array.isArray(payload.data)) {
    return payload.data.filter(isPlainObject);
  }
  if (Array.isArray(payload.items)) {
    return payload.items.filter(isPlainObject);
  }
  if (Array.isArray(payload.vehicles)) {
    return payload.vehicles.filter(isPlainObject);
  }

  if (isPlainObject(payload.data)) {
    if (Array.isArray(payload.data.items)) {
      return payload.data.items.filter(isPlainObject);
    }
    if (Array.isArray(payload.data.vehicles)) {
      return payload.data.vehicles.filter(isPlainObject);
    }
  }

  return [];
}

function extractVehicleObject(payload: unknown): Record<string, unknown> | null {
  if (!isPlainObject(payload)) {
    return null;
  }

  if (isPlainObject(payload.data)) {
    if (isPlainObject(payload.data.vehicle)) {
      return payload.data.vehicle;
    }
    if (isPlainObject(payload.data.item)) {
      return payload.data.item;
    }
    if ('id' in payload.data || 'slug' in payload.data || 'name' in payload.data) {
      return payload.data;
    }
  }
  if (isPlainObject(payload.vehicle)) {
    return payload.vehicle;
  }
  if (isPlainObject(payload.item)) {
    return payload.item;
  }

  if ('id' in payload || 'slug' in payload || 'name' in payload) {
    return payload;
  }

  return null;
}

function resolveMediaUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return '';
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  if (trimmed.startsWith('/')) {
    return `${config.officialApiBaseUrl}${trimmed}`;
  }
  return `${config.officialApiBaseUrl}/${trimmed}`;
}

function normalizeMediaList(
  rawMedia: unknown,
  fallbackPrimaryUrl?: string | null
): OfficialVehicleMedia[] {
  const normalized: OfficialVehicleMedia[] = [];

  if (Array.isArray(rawMedia)) {
    for (const entry of rawMedia) {
      if (!isPlainObject(entry)) {
        continue;
      }

      const rawType = toOptionalString(entry.type) ?? 'IMAGE';
      if (rawType.toUpperCase() !== 'IMAGE') {
        continue;
      }

      const rawUrl = toOptionalString(entry.url);
      if (!rawUrl) {
        continue;
      }
      const resolvedUrl = resolveMediaUrl(rawUrl);
      if (!resolvedUrl) {
        continue;
      }

      const sortOrder =
        typeof entry.sortOrder === 'number' && Number.isFinite(entry.sortOrder)
          ? entry.sortOrder
          : Number.MAX_SAFE_INTEGER;

      const mediaItem: OfficialVehicleMedia = {
        url: resolvedUrl,
        type: 'IMAGE',
        isPrimary: Boolean(entry.isPrimary),
        sortOrder,
      };
      const id = toOptionalString(entry.id);
      if (id) {
        mediaItem.id = id;
      }
      normalized.push(mediaItem);
    }
  }

  normalized.sort((a, b) => {
    const primaryDiff = Number(b.isPrimary) - Number(a.isPrimary);
    if (primaryDiff !== 0) {
      return primaryDiff;
    }
    return a.sortOrder - b.sortOrder;
  });

  const seenUrls = new Set<string>();
  const deduped: OfficialVehicleMedia[] = [];
  for (const item of normalized) {
    if (seenUrls.has(item.url)) {
      continue;
    }
    seenUrls.add(item.url);
    deduped.push(item);
  }

  if (deduped.length === 0 && fallbackPrimaryUrl) {
    const resolvedFallback = resolveMediaUrl(fallbackPrimaryUrl);
    if (resolvedFallback) {
      deduped.push({
        url: resolvedFallback,
        type: 'IMAGE',
        isPrimary: true,
        sortOrder: 0,
      });
    }
  }

  return deduped;
}

function assignSpecificationEntry(
  target: Record<string, string | number | boolean>,
  rawKey: unknown,
  rawValue: unknown
): void {
  const key = toOptionalString(rawKey);
  if (!key || rawValue === null || rawValue === undefined) {
    return;
  }

  if (typeof rawValue === 'string') {
    const trimmed = rawValue.trim();
    if (trimmed) {
      target[key] = trimmed;
    }
    return;
  }

  if (typeof rawValue === 'number') {
    if (Number.isFinite(rawValue)) {
      target[key] = rawValue;
    }
    return;
  }

  if (typeof rawValue === 'boolean') {
    target[key] = rawValue;
  }
}

function normalizeSpecifications(raw: unknown): Record<string, string | number | boolean> | null {
  if (raw === null || raw === undefined) {
    return null;
  }

  let source: unknown = raw;
  if (typeof source === 'string') {
    const trimmed = source.trim();
    if (!trimmed) {
      return null;
    }
    try {
      source = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }

  const result: Record<string, string | number | boolean> = {};

  if (Array.isArray(source)) {
    for (const entry of source) {
      if (!isPlainObject(entry)) {
        continue;
      }
      const key = entry.key ?? entry.label ?? entry.name;
      assignSpecificationEntry(result, key, entry.value);
    }
  } else if (isPlainObject(source)) {
    for (const [key, value] of Object.entries(source)) {
      assignSpecificationEntry(result, key, value);
    }
  }

  return Object.keys(result).length > 0 ? result : null;
}

function normalizeVehicleSummary(raw: Record<string, unknown>): OfficialVehicleSummary {
  const id = toOptionalString(raw.id) ?? toOptionalString(raw.slug) ?? '';
  const slug = toOptionalString(raw.slug) ?? id;
  const name = toOptionalString(raw.name) ?? 'Unit Mustika 88';
  const rawPrimaryUrl = toOptionalString(raw.primaryImageUrl);
  const media = normalizeMediaList(raw.media, rawPrimaryUrl);
  const primaryImageUrl = rawPrimaryUrl ? resolveMediaUrl(rawPrimaryUrl) : (media[0]?.url ?? null);
  const explicitMediaCount = toOptionalNumber(raw.mediaCount);
  const mediaCount =
    explicitMediaCount !== null && explicitMediaCount >= 0
      ? Math.floor(explicitMediaCount)
      : media.length > 0
        ? media.length
        : primaryImageUrl
          ? 1
          : 0;

  return {
    id,
    slug,
    name,
    brand: toOptionalString(raw.brand),
    model: toOptionalString(raw.model),
    year: toOptionalNumber(raw.year),
    category: toOptionalString(raw.category),
    condition: toOptionalString(raw.condition),
    catalogPrice: toOptionalNumber(raw.catalogPrice),
    primaryImageUrl,
    mediaCount,
  };
}

function normalizeVehicleDetail(raw: Record<string, unknown>): OfficialVehicleDetail {
  const summary = normalizeVehicleSummary(raw);
  const media = normalizeMediaList(raw.media, summary.primaryImageUrl);
  const primaryImageUrl = summary.primaryImageUrl ?? media[0]?.url ?? null;
  const mediaCount = media.length > 0 ? media.length : summary.mediaCount;

  return {
    ...summary,
    primaryImageUrl,
    mediaCount,
    transmission: toOptionalString(raw.transmission),
    fuelType: toOptionalString(raw.fuelType),
    mileage: toOptionalNumber(raw.mileage),
    color: toOptionalString(raw.color),
    engineCapacity: toOptionalString(raw.engineCapacity),
    description: toOptionalString(raw.description),
    specifications: normalizeSpecifications(raw.specifications),
    media,
  };
}

async function fetchJsonFromOfficialApi(url: string): Promise<unknown> {
  let response: globalThis.Response;
  try {
    response = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(API_FETCH_TIMEOUT_MS),
    });
  } catch (error) {
    const errObj = error as { name?: string; message?: string };
    if (errObj?.name === 'TimeoutError' || errObj?.name === 'AbortError') {
      throw new Error(
        `Timeout saat menghubungi API Official Mustika 88 (${url}). Periksa koneksi atau status server API.`
      );
    }
    throw new Error(
      `Tidak dapat terhubung ke API Official Mustika 88 (${url}): ${errObj?.message || String(error)}`
    );
  }

  if (!response.ok) {
    let detail = '';
    try {
      const bodyText = (await response.text()).trim();
      if (bodyText) {
        detail = ` — ${bodyText.slice(0, 200)}`;
      }
    } catch {
      // Ignore error body read failures.
    }
    throw new Error(
      `API Official Mustika 88 mengembalikan status HTTP ${response.status} (${url})${detail}`
    );
  }

  try {
    return await response.json();
  } catch (error) {
    throw new Error(
      `Response API Official Mustika 88 bukan JSON yang valid (${url}): ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

/**
 * Fetch all AVAILABLE vehicles from Mustika 88 Official Public REST API.
 */
export async function fetchAvailableOfficialVehicles(): Promise<OfficialVehicleSummary[]> {
  const url = `${config.officialApiBaseUrl}/api/public/vehicles?status=AVAILABLE`;
  const payload = await fetchJsonFromOfficialApi(url);
  const rawList = extractVehicleList(payload);
  return rawList
    .map((item) => normalizeVehicleSummary(item))
    .filter((vehicle) => Boolean(vehicle.id || vehicle.slug));
}

/**
 * Fetch complete verified detail and ordered IMAGE media for a single vehicle by ID or slug.
 */
export async function fetchOfficialVehicleDetail(idOrSlug: string): Promise<OfficialVehicleDetail> {
  const trimmed = idOrSlug.trim();
  if (!trimmed) {
    throw new Error('ID atau slug unit tidak boleh kosong.');
  }

  const url = `${config.officialApiBaseUrl}/api/public/vehicles/${encodeURIComponent(trimmed)}`;
  const payload = await fetchJsonFromOfficialApi(url);
  const rawObj = extractVehicleObject(payload);

  if (!rawObj) {
    throw new Error(`Data detail unit "${trimmed}" dari API Official tidak ditemukan atau formatnya tidak dikenali.`);
  }

  return normalizeVehicleDetail(rawObj);
}

/**
 * Format numeric price into clean Indonesian Rupiah text.
 */
export function formatRupiah(price: number, style: 'full' | 'short' = 'full'): string {
  const rounded = Math.round(price);
  if (style === 'short' && rounded >= 1_000_000 && rounded % 100_000 === 0) {
    const millions = rounded / 1_000_000;
    const formattedMillions = Number.isInteger(millions)
      ? millions.toLocaleString('id-ID')
      : millions.toFixed(1).replace('.', ',');
    return `Rp ${formattedMillions} Juta`;
  }
  return `Rp ${rounded.toLocaleString('id-ID')}`;
}

function formatConditionLabel(condition: string | null): string | null {
  if (!condition) {
    return null;
  }
  const upper = condition.trim().toUpperCase();
  if (upper === 'NEW') {
    return 'Baru';
  }
  if (upper === 'USED') {
    return 'Bekas';
  }
  return condition.trim();
}

function humanizeSpecKey(key: string): string {
  const spaced = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!spaced) {
    return key;
  }
  return spaced.replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function formatSpecValue(value: string | number | boolean): string {
  if (typeof value === 'boolean') {
    return value ? 'Ya' : 'Tidak';
  }
  if (typeof value === 'number') {
    return value.toLocaleString('id-ID');
  }
  return value.trim();
}

interface VerifiedSpecItem {
  label: string;
  value: string;
  priority: number;
}

function collectVerifiedSpecItems(vehicle: OfficialVehicleDetail): VerifiedSpecItem[] {
  const items: VerifiedSpecItem[] = [];
  const seenLabels = new Set<string>();

  const pushItem = (label: string, value: string | null, priority: number) => {
    if (!value) {
      return;
    }
    const normLabel = label.trim().toLowerCase();
    if (seenLabels.has(normLabel)) {
      return;
    }
    seenLabels.add(normLabel);
    items.push({ label, value, priority });
  };

  pushItem('Merek', vehicle.brand, 1);
  pushItem('Model', vehicle.model, 2);
  pushItem('Tahun', vehicle.year !== null ? String(vehicle.year) : null, 3);
  pushItem('Kategori', vehicle.category, 4);
  pushItem('Kondisi', formatConditionLabel(vehicle.condition), 5);
  pushItem(
    'Odometer',
    vehicle.mileage !== null && vehicle.mileage >= 0
      ? `${Math.round(vehicle.mileage).toLocaleString('id-ID')} km`
      : null,
    6
  );
  pushItem('Transmisi', vehicle.transmission, 7);
  pushItem('Bahan Bakar', vehicle.fuelType, 8);
  pushItem('Kapasitas Mesin', vehicle.engineCapacity, 9);
  pushItem('Warna', vehicle.color, 10);

  if (vehicle.specifications) {
    let idx = 11;
    for (const [rawKey, rawVal] of Object.entries(vehicle.specifications)) {
      pushItem(humanizeSpecKey(rawKey), formatSpecValue(rawVal), idx++);
    }
  }

  return items;
}

const OPENING_HOOKS = [
  (title: string) => `Ready stok unit siap kerja — ${title}`,
  (title: string) => `Masuk unit terawat di showroom: ${title}`,
  (title: string) => `Stok tersedia di Mustika 88: ${title}`,
  (title: string) => `Monggo yang lagi cari truk siap jalan: ${title}`,
  (title: string) => `Unit ready siap cek fisik: ${title}`,
  (title: string) => `Stok baru masuk garasi — ${title}`,
];

const CLOSING_CTAS = [
  'Lokasi unit di Showroom Mustika 88, Cileungsi, Bogor. Silakan DM atau komentar kalau mau cek unit langsung.',
  'Monggo cek fisik & tes unit langsung ke Showroom Mustika 88, Cileungsi, Bogor. DM/komentar untuk atur jadwal.',
  'Minat dengan unit ini? Bisa langsung merapat ke Showroom Mustika 88, Cileungsi, Bogor atau kirim pesan dulu.',
  'Showroom Mustika 88 (Cileungsi, Bogor). Silakan komentar atau DM untuk tanya ketersediaan unit.',
  'Unit ready di Showroom Mustika 88, Cileungsi, Bogor. Tanya detail atau janjian cek fisik langsung lewat DM/komentar.',
];

function reorderSpecItems(items: VerifiedSpecItem[], variant: number): VerifiedSpecItem[] {
  if (items.length <= 1) {
    return items;
  }
  const cloned = [...items];
  switch (variant % 5) {
    case 0:
      return cloned;
    case 1: {
      // Put year, category, condition, odometer first
      const preferredOrder = ['Tahun', 'Kondisi', 'Kategori', 'Odometer', 'Transmisi', 'Kapasitas Mesin'];
      return cloned.sort((a, b) => {
        const ai = preferredOrder.indexOf(a.label);
        const bi = preferredOrder.indexOf(b.label);
        if (ai !== -1 && bi !== -1) return ai - bi;
        if (ai !== -1) return -1;
        if (bi !== -1) return 1;
        return a.priority - b.priority;
      });
    }
    case 2: {
      // Put powertrain / specs before brand/model
      const preferredOrder = ['Kategori', 'Merek', 'Model', 'Tahun', 'Kapasitas Mesin', 'Transmisi', 'Bahan Bakar', 'Odometer'];
      return cloned.sort((a, b) => {
        const ai = preferredOrder.indexOf(a.label);
        const bi = preferredOrder.indexOf(b.label);
        if (ai !== -1 && bi !== -1) return ai - bi;
        if (ai !== -1) return -1;
        if (bi !== -1) return 1;
        return a.priority - b.priority;
      });
    }
    case 3:
      return [...cloned.slice(Math.floor(cloned.length / 2)), ...cloned.slice(0, Math.floor(cloned.length / 2))];
    case 4:
    default:
      return [...cloned].reverse();
  }
}

/**
 * Generate N distinct natural Indonesian commercial-truck captions strictly from
 * verified fields on the official API payload (zero fabricated specs or claims).
 */
export function generateVerifiedCaptions(vehicle: OfficialVehicleDetail, count: number): string[] {
  const targetCount = Math.max(1, Math.floor(count));
  const specItems = collectVerifiedSpecItems(vehicle);
  const titleParts = [vehicle.name];
  if (vehicle.year !== null && !vehicle.name.includes(String(vehicle.year))) {
    titleParts.push(String(vehicle.year));
  }
  const displayTitle = titleParts.join(' ');
  const hasPrice = vehicle.catalogPrice !== null && vehicle.catalogPrice > 0;
  const bulletChars = ['•', '-', '▸', '▪', '*'];

  const results: string[] = [];
  const usedCaptions = new Set<string>();

  for (let i = 0; i < targetCount; i++) {
    const hookIdx = i % OPENING_HOOKS.length;
    const layoutIdx = i % 5;
    const ctaIdx = (i * 2) % CLOSING_CTAS.length;
    const bullet = bulletChars[layoutIdx];
    const priceStyle: 'full' | 'short' = i % 2 === 1 ? 'short' : 'full';
    const priceText = hasPrice ? formatRupiah(vehicle.catalogPrice as number, priceStyle) : null;

    const orderedSpecs = reorderSpecItems(specItems, layoutIdx);
    const specLines = orderedSpecs.map((item) => `${bullet} ${item.label}: ${item.value}`);

    const sections: string[] = [];
    sections.push(OPENING_HOOKS[hookIdx](displayTitle));

    if (priceText && (layoutIdx === 0 || layoutIdx === 2)) {
      sections.push(`Harga Katalog: ${priceText}`);
    }

    if (specLines.length > 0) {
      const header =
        layoutIdx === 1
          ? 'Data Spesifikasi Unit:'
          : layoutIdx === 3
            ? 'Detail Unit:'
            : 'Spesifikasi Terverifikasi:';
      sections.push([header, ...specLines].join('\n'));
    }

    if (vehicle.description) {
      sections.push(`Catatan Unit:\n${vehicle.description}`);
    }

    if (priceText && layoutIdx !== 0 && layoutIdx !== 2) {
      sections.push(
        layoutIdx === 4 ? `Harga: ${priceText}` : `Penawaran Harga Katalog: ${priceText}`
      );
    }

    sections.push(CLOSING_CTAS[ctaIdx]);

    let caption = sections.join('\n\n');
    // Guarantee uniqueness even when count exceeds template combinations
    let guard = 1;
    while (usedCaptions.has(caption)) {
      const altHook = OPENING_HOOKS[(hookIdx + guard) % OPENING_HOOKS.length](displayTitle);
      const altCta = CLOSING_CTAS[(ctaIdx + guard) % CLOSING_CTAS.length];
      const altSections = [...sections];
      altSections[0] = altHook;
      altSections[altSections.length - 1] = `${altCta} (Ref #${i + 1})`;
      caption = altSections.join('\n\n');
      guard++;
    }

    usedCaptions.add(caption);
    results.push(caption);
  }

  return results;
}

/**
 * Rotate image URLs by account index so each marketing account gets a different
 * lead photo and ordering (capped at maxPerJob).
 */
export function rotateImageUrlsForAccount(
  imageUrls: string[],
  accountIndex: number,
  maxPerJob = MAX_IMAGES_PER_JOB
): string[] {
  const uniqueUrls = Array.from(new Set(imageUrls.map((u) => u.trim()).filter(Boolean)));
  if (uniqueUrls.length === 0) {
    return [];
  }

  const normalizedIndex = Math.abs(Math.floor(accountIndex)) % uniqueUrls.length;
  const rotated = [...uniqueUrls.slice(normalizedIndex), ...uniqueUrls.slice(0, normalizedIndex)];
  return rotated.slice(0, Math.max(1, maxPerJob));
}

function resolveImageExtensionFromResponse(contentType: string | null, imageUrl: string): string {
  const normalizedType = (contentType || '').split(';')[0].trim().toLowerCase();
  if (normalizedType === 'image/png') {
    return '.png';
  }
  if (normalizedType === 'image/webp') {
    return '.webp';
  }
  if (normalizedType === 'image/jpeg' || normalizedType === 'image/jpg') {
    return '.jpg';
  }

  try {
    const urlPath = new URL(imageUrl).pathname.toLowerCase();
    if (urlPath.endsWith('.png')) return '.png';
    if (urlPath.endsWith('.webp')) return '.webp';
    if (urlPath.endsWith('.jpeg') || urlPath.endsWith('.jpg')) return '.jpg';
  } catch {
    // Ignore URL parsing errors and fallback to .jpg.
  }

  return '.jpg';
}

function isNonImageContentType(contentType: string | null): boolean {
  if (!contentType) {
    return false;
  }
  const normalized = contentType.split(';')[0].trim().toLowerCase();
  return (
    normalized.startsWith('text/') ||
    normalized === 'application/json' ||
    normalized === 'application/xml' ||
    normalized === 'application/xhtml+xml'
  );
}

function validateSafeJobId(jobId: string): string {
  const trimmed = jobId.trim();
  if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) {
    throw new Error(`jobId tidak valid: "${jobId}"`);
  }
  return trimmed;
}

/**
 * Download up to 10 images from Supabase/public URLs into uploads/<jobId>/ as 01.jpg, 02.jpg, etc.
 */
export async function downloadVehicleImagesToJobDir(
  imageUrls: string[],
  jobId: string,
  cache?: Map<string, CachedImageAsset>
): Promise<DownloadedImagesResult> {
  const safeJobId = validateSafeJobId(jobId);
  const targetUrls = imageUrls.map((u) => u.trim()).filter(Boolean).slice(0, MAX_IMAGES_PER_JOB);

  if (targetUrls.length === 0) {
    return {
      imagesDir: '',
      savedFiles: [],
      failedUrls: [],
    };
  }

  const uploadsRoot = path.resolve(config.paths.uploadsDir);
  const targetDir = path.resolve(uploadsRoot, safeJobId);
  if (targetDir === uploadsRoot || !targetDir.startsWith(`${uploadsRoot}${path.sep}`)) {
    throw new Error(`Direktori upload tidak valid untuk jobId "${safeJobId}".`);
  }

  fs.mkdirSync(targetDir, { recursive: true });

  const savedFiles: string[] = [];
  const failedUrls: string[] = [];
  const failureReasons: string[] = [];

  for (const url of targetUrls) {
    try {
      let asset = cache?.get(url);

      if (!asset) {
        const res = await fetch(url, {
          method: 'GET',
          signal: AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS),
        });

        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }

        const contentType = res.headers.get('content-type');
        if (isNonImageContentType(contentType)) {
          throw new Error(`Content-Type bukan gambar (${contentType})`);
        }

        const arrayBuffer = await res.arrayBuffer();
        const buffer = Buffer.from(arrayBuffer);
        if (buffer.length === 0) {
          throw new Error('File gambar kosong (0 byte)');
        }

        const ext = resolveImageExtensionFromResponse(contentType, url);
        asset = { buffer, ext };
        cache?.set(url, asset);
      }

      const seq = String(savedFiles.length + 1).padStart(2, '0');
      const fileName = `${seq}${asset.ext}`;
      const processedBuffer = await processAntiDuplicateImage(
        asset.buffer,
        asset.ext as SupportedImageExt
      );
      fs.writeFileSync(path.join(targetDir, fileName), processedBuffer);
      savedFiles.push(fileName);
    } catch (error) {
      failedUrls.push(url);
      const msg = error instanceof Error ? error.message : String(error);
      failureReasons.push(`${url} (${msg})`);
    }
  }

  if (savedFiles.length === 0) {
    try {
      if (fs.existsSync(targetDir)) {
        fs.rmSync(targetDir, { recursive: true, force: true });
      }
    } catch {
      // Ignore cleanup error.
    }
    throw new Error(
      `Semua foto gagal diunduh untuk job ${safeJobId}: ${failureReasons.join('; ')}`
    );
  }

  return {
    imagesDir: `./uploads/${safeJobId}`,
    savedFiles,
    failedUrls,
  };
}
