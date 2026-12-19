import fs from 'node:fs';
import path from 'node:path';
import type { BrowserContext, Locator, Page } from 'playwright';
import { config, formatTimestamp, PROJECT_ROOT } from './config';

const IMAGE_EXTENSIONS = /\.(jpe?g|png|webp|jfif)$/i;
const VIDEO_EXTENSIONS = /\.(mp4|mov|webm|m4v)$/i;

const VIDEO_PREVIEW_APPEAR_TIMEOUT_MS = 30_000;
const VIDEO_UPLOAD_READY_TIMEOUT_MS = 120_000;
const VIDEO_POST_DETACH_REMAINING_TIMEOUT_MS = 40_000;
const IMAGE_POST_DETACH_REMAINING_TIMEOUT_MS = 22_500;

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function randomInt(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function sanitizeTagPart(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function buildArtifactTag(profileName: string, jobId?: string): string {
  const safeProfile = sanitizeTagPart(profileName);
  if (jobId) {
    return `${sanitizeTagPart(jobId)}-${safeProfile}`;
  }
  return safeProfile;
}

/**
 * Error thrown when a Facebook profile is logged out or blocked by a checkpoint / 2FA challenge.
 */
export class AuthSessionError extends Error {
  readonly reason: 'checkpoint' | 'logged_out';
  readonly profileName: string;
  readonly screenshotPath?: string;

  constructor(
    message: string,
    reason: 'checkpoint' | 'logged_out',
    profileName: string,
    screenshotPath?: string
  ) {
    super(message);
    this.name = 'AuthSessionError';
    this.reason = reason;
    this.profileName = profileName;
    this.screenshotPath = screenshotPath;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Error thrown when a job expects media or has unreadable/unsupported files in its upload directory,
 * preventing accidental text-only posts.
 */
export class MediaMissingError extends Error {
  readonly mediaDir: string;
  readonly jobId?: string;

  constructor(message: string, mediaDir: string, jobId?: string) {
    super(message);
    this.name = 'MediaMissingError';
    this.mediaDir = mediaDir;
    this.jobId = jobId;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Error thrown when posting fails after opening a browser page, carrying an optional
 * diagnostic screenshot path for UI inspection.
 */
export class PostExecutionError extends Error {
  readonly screenshotPath?: string;

  constructor(message: string, screenshotPath?: string, cause?: unknown) {
    super(message);
    this.name = 'PostExecutionError';
    this.screenshotPath = screenshotPath;
    if (cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = cause;
    }
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export type PostStepKey =
  | 'check_session'
  | 'open_group'
  | 'open_platform'
  | 'check_membership'
  | 'warmup_group'
  | 'open_composer'
  | 'upload_images'
  | 'upload_media'
  | 'prepare_reel'
  | 'fill_caption'
  | 'capture_before'
  | 'submit_post'
  | 'capture_after';

export interface PostStepInfo {
  step: PostStepKey;
  label: string;
  stepIndex: number;
  totalSteps: number;
  detail?: string;
}

export interface PostToGroupOptions {
  profileName: string;
  groupUrl: string;
  caption: string;
  imagesDir?: string;
  expectMedia?: boolean;
  dryRun: boolean;
  autoJoinIfNeeded?: boolean;
  autoJoinIfNotJoined?: boolean;
  skipInitialSessionCheck?: boolean;
  onSessionVerified?: () => void;
  jobId?: string;
  logPrefix?: string;
  onStep?: (info: PostStepInfo) => void;
}

export interface PostToPlatformOptions {
  profileName: string;
  caption: string;
  imagesDir?: string;
  expectMedia?: boolean;
  dryRun: boolean;
  jobId?: string;
  logPrefix?: string;
  onStep?: (info: PostStepInfo) => void;
}

export interface JobMediaInspection {
  exists: boolean;
  resolvedDir: string;
  allFiles: string[];
  images: string[];
  videos: string[];
  unsupportedFiles: string[];
}

export interface ValidatedJobMedia {
  images: string[];
  videos: string[];
  allMedia: string[];
  unsupportedFiles: string[];
  hasVideo: boolean;
  mediaDir: string;
}

interface UploadedMediaSummary {
  uploadedCount: number;
  imagesCount: number;
  videosCount: number;
  hasVideo: boolean;
  sawProgressBar: boolean;
}

function formatDisplayMediaDir(trimmedDir: string, jobId?: string): string {
  if (trimmedDir) {
    return trimmedDir.replace(/\\/g, '/').replace(/^\.\//, '');
  }
  if (jobId?.trim()) {
    return `uploads/${jobId.trim()}`;
  }
  return '(tanpa folder)';
}

/**
 * Inspect a job media directory and categorize regular files into images, videos, and unsupported files.
 */
export function inspectJobMediaDir(imagesDir?: string): JobMediaInspection {
  const trimmedDir = imagesDir?.trim();
  if (!trimmedDir) {
    return {
      exists: false,
      resolvedDir: '',
      allFiles: [],
      images: [],
      videos: [],
      unsupportedFiles: [],
    };
  }

  const resolvedDir = path.resolve(PROJECT_ROOT, trimmedDir);
  if (!fs.existsSync(resolvedDir) || !fs.statSync(resolvedDir).isDirectory()) {
    return {
      exists: false,
      resolvedDir,
      allFiles: [],
      images: [],
      videos: [],
      unsupportedFiles: [],
    };
  }

  const fileNames = fs
    .readdirSync(resolvedDir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const images: string[] = [];
  const videos: string[] = [];
  const unsupportedFiles: string[] = [];

  for (const fileName of fileNames) {
    const fullPath = path.join(resolvedDir, fileName);
    if (IMAGE_EXTENSIONS.test(fileName)) {
      images.push(fullPath);
    } else if (VIDEO_EXTENSIONS.test(fileName)) {
      videos.push(fullPath);
    } else {
      unsupportedFiles.push(fileName);
    }
  }

  return {
    exists: true,
    resolvedDir,
    allFiles: fileNames,
    images,
    videos,
    unsupportedFiles,
  };
}

/**
 * Scan a job media directory and return absolute paths for images and videos, sorted deterministically.
 */
export function scanJobMediaFiles(imagesDir?: string): { images: string[]; videos: string[] } {
  const inspection = inspectJobMediaDir(imagesDir);
  return { images: inspection.images, videos: inspection.videos };
}

/**
 * Validate job media directory contents and throw MediaMissingError if expected media is missing,
 * the directory contains only unsupported files, or a required video is absent.
 */
export function validateJobMediaOrThrow(params: {
  imagesDir?: string;
  expectMedia?: boolean;
  jobId?: string;
  requireVideo?: boolean;
}): ValidatedJobMedia {
  const trimmedDir = (params.imagesDir ?? '').trim();
  const displayDir = formatDisplayMediaDir(trimmedDir, params.jobId);

  if (!trimmedDir) {
    if (params.expectMedia || params.requireVideo) {
      throw new MediaMissingError(
        `Media tidak terbaca/kosong di ${displayDir} — posting dibatalkan`,
        trimmedDir,
        params.jobId
      );
    }

    if (params.jobId?.trim()) {
      const fallbackDir = path.resolve(config.paths.uploadsDir, params.jobId.trim());
      if (fs.existsSync(fallbackDir) && fs.statSync(fallbackDir).isDirectory()) {
        const fallbackInspection = inspectJobMediaDir(fallbackDir);
        if (
          fallbackInspection.allFiles.length > 0 &&
          fallbackInspection.images.length === 0 &&
          fallbackInspection.videos.length === 0
        ) {
          throw new MediaMissingError(
            `Media tidak terbaca/kosong di ${displayDir} (ditemukan ${fallbackInspection.unsupportedFiles.length} file tidak didukung: ${fallbackInspection.unsupportedFiles.slice(0, 3).join(', ')}) — posting dibatalkan`,
            fallbackDir,
            params.jobId
          );
        }
      }
    }

    return {
      images: [],
      videos: [],
      allMedia: [],
      unsupportedFiles: [],
      hasVideo: false,
      mediaDir: '',
    };
  }

  const inspection = inspectJobMediaDir(trimmedDir);
  if (!inspection.exists) {
    throw new MediaMissingError(
      `Media tidak terbaca/kosong di ${displayDir} (folder tidak ditemukan) — posting dibatalkan`,
      trimmedDir,
      params.jobId
    );
  }

  if (inspection.images.length === 0 && inspection.videos.length === 0) {
    if (inspection.unsupportedFiles.length > 0) {
      throw new MediaMissingError(
        `Media tidak terbaca/kosong di ${displayDir} (ditemukan ${inspection.unsupportedFiles.length} file tidak didukung: ${inspection.unsupportedFiles.slice(0, 3).join(', ')}) — posting dibatalkan`,
        trimmedDir,
        params.jobId
      );
    }
    throw new MediaMissingError(
      `Media tidak terbaca/kosong di ${displayDir} (folder kosong) — posting dibatalkan`,
      trimmedDir,
      params.jobId
    );
  }

  if (params.requireVideo && inspection.videos.length === 0) {
    throw new MediaMissingError(
      `Media video tidak terbaca/kosong di ${displayDir} (Reels IG membutuhkan file video) — posting dibatalkan`,
      trimmedDir,
      params.jobId
    );
  }

  return {
    images: inspection.images,
    videos: inspection.videos,
    allMedia: [...inspection.images, ...inspection.videos],
    unsupportedFiles: inspection.unsupportedFiles,
    hasVideo: inspection.videos.length > 0,
    mediaDir: trimmedDir,
  };
}

/**
 * Return true when the given job media directory contains at least one supported video file.
 */
export function hasVideoFileInDir(imagesDir?: string): boolean {
  return scanJobMediaFiles(imagesDir).videos.length > 0;
}

async function closeStrayTabs(context: BrowserContext, activePage: Page): Promise<void> {
  for (const extraPage of context.pages()) {
    if (extraPage !== activePage) {
      await extraPage.close().catch(() => {});
    }
  }
}

export interface PostToGroupSuccessResult {
  status: 'posted';
  dryRun: boolean;
  postedAt: string;
  beforeScreenshotPath?: string;
  afterScreenshotPath?: string;
  uploadedImagesCount: number;
  dryRunNote?: string;
  joinedNow?: boolean;
}

export interface PostToGroupNotJoinedResult {
  status: 'not_joined';
  reason: string;
  joinRequested: boolean;
  membershipState: 'pending_approval' | 'not_joined';
}

export interface PostToGroupRestrictedResult {
  status: 'restricted';
  reason: string;
}

export interface AccountBanCheckResult {
  banned: boolean;
  reason?: string;
}

export interface PostToGroupAccountBannedResult {
  status: 'account_banned';
  reason: string;
  screenshotPath?: string;
}

export type PostToGroupResult =
  | PostToGroupSuccessResult
  | PostToGroupNotJoinedResult
  | PostToGroupRestrictedResult
  | PostToGroupAccountBannedResult;

const PARTICIPANT_REVIEW_MANUAL_REQUIRED_REASON =
  'Grup meminta jawaban pertanyaan admin manual (Tinjauan Peserta)';

interface ParticipantReviewModalResult {
  handled: boolean;
  blocked: boolean;
  reason?: string;
}

type OpenGroupComposerResult =
  | { status: 'open'; modal: Locator }
  | { status: 'restricted'; reason: string };

async function readComposerText(locator: Locator): Promise<string> {
  return locator
    .evaluate((el) => {
      if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
        return (el.value || '').trim();
      }
      return ((el as HTMLElement).innerText || el.textContent || '')
        .replace(/\u200B/g, '')
        .trim();
    })
    .catch(() => '');
}

/**
 * Fill a composer input (`contenteditable` or `textarea`) instantaneously via clipboard paste,
 * falling back to Playwright CDP `insertText` and finally `locator.type` with minimal delay.
 */
export async function fillComposerTextFast(
  page: Page,
  locator: Locator,
  text: string
): Promise<void> {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  await locator.waitFor({ state: 'visible', timeout: 10_000 });
  await locator.scrollIntoViewIfNeeded().catch(() => {});
  await locator.click();
  await locator.focus().catch(() => {});

  if (!normalized) {
    return;
  }

  const beforeText = await readComposerText(locator);
  const hasInserted = (after: string): boolean =>
    Boolean(after) && (!beforeText || after !== beforeText);

  try {
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  } catch {
    // Ignore if clipboard permissions are unsupported in this context.
  }

  let copiedToClipboard = false;
  try {
    copiedToClipboard = await page.evaluate(async (value) => {
      if (!navigator.clipboard?.writeText) {
        return false;
      }
      await navigator.clipboard.writeText(value);
      return true;
    }, normalized);
  } catch {
    copiedToClipboard = false;
  }

  if (copiedToClipboard) {
    await locator.focus().catch(() => {});
    const pasteShortcut = process.platform === 'darwin' ? 'Meta+V' : 'Control+V';
    await page.keyboard.press(pasteShortcut).catch(() => {});
    await sleep(120);
    if (hasInserted(await readComposerText(locator))) {
      return;
    }
  }

  await locator.click().catch(() => {});
  await locator.focus().catch(() => {});
  await page.keyboard.insertText(normalized);
  await sleep(120);
  if (hasInserted(await readComposerText(locator))) {
    return;
  }

  await locator.click().catch(() => {});
  await locator.focus().catch(() => {});
  await locator.type(normalized, { delay: 5 });
}

async function waitForButtonEnabled(button: Locator, maxWaitMs = 1_500): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs;
  while (true) {
    const ariaDisabled = await button.getAttribute('aria-disabled').catch(() => null);
    const propDisabled = await button.isDisabled().catch(() => false);
    if (ariaDisabled !== 'true' && !propDisabled) {
      return true;
    }
    if (Date.now() >= deadline) {
      return false;
    }
    await sleep(100);
  }
}

/**
 * Verify the persistent profile has an active Facebook session and is not on a
 * login or checkpoint/2FA challenge page.
 */
export async function assertAuthenticated(
  context: BrowserContext,
  page: Page,
  profileName: string,
  tag?: string
): Promise<void> {
  const currentUrl = page.url().toLowerCase();
  const artifactTag = tag ? sanitizeTagPart(tag) : sanitizeTagPart(profileName);

  const isCheckpointUrl =
    currentUrl.includes('/checkpoint') ||
    currentUrl.includes('/two_step_verification') ||
    currentUrl.includes('/authentication');

  if (isCheckpointUrl) {
    const screenshotPath = path.join(
      config.paths.screenshotsDir,
      `error-checkpoint-${artifactTag}-${formatTimestamp()}.png`
    );
    await page.screenshot({ path: screenshotPath }).catch(() => {});
    throw new AuthSessionError(
      `Facebook meminta checkpoint / verifikasi keamanan untuk profil "${profileName}" (${page.url()}). ` +
        `Screenshot disimpan di ${screenshotPath}. Jalankan "npm run login -- ${profileName}" untuk menyelesaikan verifikasi secara manual.`,
      'checkpoint',
      profileName,
      screenshotPath
    );
  }

  const isLoginUrl =
    currentUrl.includes('/login') ||
    currentUrl.includes('login.php') ||
    currentUrl.includes('/recover');

  const cookies = await context.cookies('https://www.facebook.com');
  const hasUserCookie = cookies.some((cookie) => cookie.name === 'c_user' && Boolean(cookie.value));

  const emailVisible = await page
    .locator('input[name="email"]')
    .first()
    .isVisible()
    .catch(() => false);
  const passVisible = await page
    .locator('input[name="pass"]')
    .first()
    .isVisible()
    .catch(() => false);

  if (isLoginUrl || !hasUserCookie || (emailVisible && passVisible)) {
    const screenshotPath = path.join(
      config.paths.screenshotsDir,
      `error-not-logged-in-${artifactTag}-${formatTimestamp()}.png`
    );
    await page.screenshot({ path: screenshotPath }).catch(() => {});
    throw new AuthSessionError(
      `Session Facebook untuk profil "${profileName}" tidak aktif atau sudah logout (URL: ${page.url()}, c_user=${hasUserCookie}). ` +
        `Screenshot disimpan di ${screenshotPath}. Jalankan "npm run login -- ${profileName}" terlebih dahulu.`,
      'logged_out',
      profileName,
      screenshotPath
    );
  }
}

async function isLoginOrCheckpointDetected(page: Page): Promise<boolean> {
  const currentUrl = page.url().toLowerCase();
  if (
    currentUrl.includes('/login') ||
    currentUrl.includes('login.php') ||
    currentUrl.includes('/checkpoint') ||
    currentUrl.includes('/two_step_verification') ||
    currentUrl.includes('/authentication') ||
    currentUrl.includes('/recover')
  ) {
    return true;
  }
  const emailVisible = await page
    .locator('input[name="email"]')
    .first()
    .isVisible()
    .catch(() => false);
  const passVisible = await page
    .locator('input[name="pass"]')
    .first()
    .isVisible()
    .catch(() => false);
  return emailVisible && passVisible;
}

/**
 * Find and click the group post composer trigger using flexible EN & ID selectors,
 * retrying up to 2 times if the composer modal does not appear promptly.
 */
async function openGroupComposerModal(
  page: Page,
  logPrefix: string
): Promise<OpenGroupComposerResult> {
  const standardTriggers: Array<{ label: string; locator: Locator }> = [
    {
      label: 'role=button (EN/ID)',
      locator: page
        .getByRole('button', {
          name: /write something|tulis sesuatu|create a public post|buat postingan publik/i,
        })
        .first(),
    },
    {
      label: 'div[role="button"] hasText (EN/ID)',
      locator: page
        .locator('div[role="button"]')
        .filter({
          hasText: /write something|tulis sesuatu|create a public post|buat postingan/i,
        })
        .first(),
    },
    {
      label: 'span exact placeholder (EN/ID)',
      locator: page
        .locator('span')
        .filter({
          hasText:
            /^(Write something\.\.\.|Tulis sesuatu\.\.\.|Create a public post\.\.\.|Buat postingan publik\.\.\.)$/i,
        })
        .first(),
    },
  ];

  const photoVideoTriggers: Array<{ label: string; locator: Locator }> = [
    {
      label: 'role=button Foto/video',
      locator: page.getByRole('button', { name: /foto\/video|photo\/video/i }).first(),
    },
    {
      label: 'div[role="button"] Foto/video',
      locator: page
        .locator('div[role="button"]')
        .filter({ hasText: /^(Foto\/video|Photo\/video)$/i })
        .first(),
    },
  ];

  const modal = page
    .locator('div[role="dialog"]')
    .filter({ has: page.locator('div[role="textbox"][contenteditable="true"]') })
    .first();

  const MAX_RETRIES = 2;
  let extraReviewRetryUsed = false;
  let skipAttemptWarning = false;

  for (let attempt = 0; attempt <= MAX_RETRIES + (extraReviewRetryUsed ? 1 : 0); attempt++) {
    const preClickReview = await handleParticipantReviewModal(page, logPrefix);
    if (preClickReview.blocked) {
      return {
        status: 'restricted',
        reason: preClickReview.reason ?? PARTICIPANT_REVIEW_MANUAL_REQUIRED_REASON,
      };
    }

    if (attempt > 0) {
      if (await modal.isVisible().catch(() => false)) {
        return { status: 'open', modal };
      }
      if (!skipAttemptWarning) {
        console.warn(
          `${logPrefix} Modal composer belum muncul, scroll ke atas dan coba ulang (${attempt}/${MAX_RETRIES})...`
        );
      }
      skipAttemptWarning = false;
      await page.evaluate(() => window.scrollTo(0, 0));
      await sleep(600);
    }

    const candidates =
      attempt < MAX_RETRIES
        ? [...standardTriggers, ...photoVideoTriggers]
        : [...photoVideoTriggers, ...standardTriggers];

    let clickedTrigger = false;

    for (const candidate of candidates) {
      try {
        if (!(await candidate.locator.isVisible().catch(() => false))) {
          continue;
        }
        await candidate.locator.scrollIntoViewIfNeeded({ timeout: 4_000 }).catch(() => {});
        await candidate.locator.click({ timeout: 5_000 });
        console.log(
          `${logPrefix} Kotak composer diklik via selector: ${candidate.label} (instan, percobaan ${attempt + 1}/${MAX_RETRIES + 1})`
        );
        clickedTrigger = true;
        break;
      } catch {
        // Continue to fallback waitFor loop.
      }
    }

    if (!clickedTrigger) {
      for (const [idx, candidate] of candidates.entries()) {
        const triggerTimeoutMs = attempt === 0 ? (idx === 0 ? 4_500 : 2_500) : 2_500;
        try {
          await candidate.locator.waitFor({ state: 'visible', timeout: triggerTimeoutMs });
          await candidate.locator.scrollIntoViewIfNeeded({ timeout: 4_000 }).catch(() => {});
          await candidate.locator.click({ timeout: 5_000 });
          console.log(
            `${logPrefix} Kotak composer diklik via selector: ${candidate.label} (percobaan ${attempt + 1}/${MAX_RETRIES + 1})`
          );
          clickedTrigger = true;
          break;
        } catch {
          // Try the next selector candidate.
        }
      }
    }

    if (!clickedTrigger) {
      const postClickFailReview = await handleParticipantReviewModal(page, logPrefix);
      if (postClickFailReview.blocked) {
        return {
          status: 'restricted',
          reason: postClickFailReview.reason ?? PARTICIPANT_REVIEW_MANUAL_REQUIRED_REASON,
        };
      }
      if (postClickFailReview.handled) {
        skipAttemptWarning = true;
        if (attempt >= MAX_RETRIES && !extraReviewRetryUsed) {
          extraReviewRetryUsed = true;
        }
        continue;
      }
      if (attempt < MAX_RETRIES) {
        continue;
      }
      throw new Error(
        'Gagal menemukan kotak "Write something..." / "Tulis sesuatu..." / "Foto/video" di halaman grup. ' +
          'Pastikan URL grup valid dan akun sudah bergabung serta memiliki izin posting.'
      );
    }

    const modalTimeoutMs = attempt < MAX_RETRIES ? 8_000 : 15_000;
    const deadline = Date.now() + modalTimeoutMs;
    let shouldReclickComposer = false;

    while (Date.now() < deadline) {
      if (await modal.isVisible().catch(() => false)) {
        return { status: 'open', modal };
      }

      const review = await handleParticipantReviewModal(page, logPrefix);
      if (review.blocked) {
        return {
          status: 'restricted',
          reason: review.reason ?? PARTICIPANT_REVIEW_MANUAL_REQUIRED_REASON,
        };
      }
      if (review.handled) {
        await sleep(1_000);
        if (await modal.isVisible().catch(() => false)) {
          return { status: 'open', modal };
        }
        console.log(
          `${logPrefix} Modal Tinjauan Peserta selesai; mengulang klik pemicu composer grup...`
        );
        shouldReclickComposer = true;
        skipAttemptWarning = true;
        if (attempt >= MAX_RETRIES && !extraReviewRetryUsed) {
          extraReviewRetryUsed = true;
        }
        break;
      }

      await sleep(350);
    }

    if (await modal.isVisible().catch(() => false)) {
      return { status: 'open', modal };
    }

    if (!shouldReclickComposer && attempt >= MAX_RETRIES + (extraReviewRetryUsed ? 1 : 0)) {
      throw new Error(
        `Modal composer div[role="dialog"] gagal terbuka setelah ${MAX_RETRIES}x retry (timeout ${modalTimeoutMs}ms).`
      );
    }
  }

  throw new Error('Modal composer div[role="dialog"] gagal terbuka.');
}

async function findComposerFileInput(
  modal: Locator,
  requiresVideo: boolean
): Promise<{ locator: Locator; accept: string } | null> {
  const inputs = modal.locator('input[type="file"]');
  const count = await inputs.count().catch(() => 0);
  if (count === 0) {
    return null;
  }

  let fallbackGeneral: { locator: Locator; accept: string } | null = null;
  let fallbackAny: { locator: Locator; accept: string } | null = null;

  for (let i = 0; i < count; i++) {
    const candidate = inputs.nth(i);
    const rawAccept = ((await candidate.getAttribute('accept').catch(() => null)) ?? '').trim();
    const lowerAccept = rawAccept.toLowerCase();
    const entry = { locator: candidate, accept: rawAccept || '(kosong/semua)' };

    if (!fallbackAny) {
      fallbackAny = entry;
    }

    if (requiresVideo) {
      if (
        lowerAccept.includes('video') ||
        lowerAccept.includes('.mp4') ||
        lowerAccept.includes('.mov') ||
        lowerAccept.includes('.m4v') ||
        lowerAccept.includes('*/*')
      ) {
        return entry;
      }
      if (!rawAccept && !fallbackGeneral) {
        fallbackGeneral = entry;
      }
    } else {
      if (lowerAccept.includes('image') || lowerAccept.includes('*/*')) {
        return entry;
      }
      if (!rawAccept && !fallbackGeneral) {
        fallbackGeneral = entry;
      }
    }
  }

  if (requiresVideo) {
    return fallbackGeneral;
  }

  return fallbackGeneral ?? fallbackAny;
}

async function hasVisibleProgressBar(modal: Locator): Promise<boolean> {
  const bars = modal.locator('[role="progressbar"]');
  const count = await bars.count().catch(() => 0);
  for (let i = 0; i < count; i++) {
    if (await bars.nth(i).isVisible().catch(() => false)) {
      return true;
    }
  }
  return false;
}

async function hasVisibleVideoPreview(modal: Locator): Promise<boolean> {
  const previewSelectors = [
    'video',
    'canvas',
    'img[src^="blob:"]',
    'img[src^="data:"]',
    '[aria-label*="Edit video" i]',
    '[aria-label*="Video options" i]',
    '[aria-label*="Opsi video" i]',
    '[aria-label*="Edit all" i]',
    '[aria-label*="Edit semua" i]',
    '[aria-label*="Remove video" i]',
    '[aria-label*="Hapus video" i]',
    '[aria-label*="Remove photo" i]',
    '[aria-label*="Hapus foto" i]',
    '[aria-label*="Add photos/videos" i]',
    '[aria-label*="Tambahkan foto/video" i]',
  ];
  const combined = modal.locator(previewSelectors.join(', '));
  const count = await combined.count().catch(() => 0);
  for (let i = 0; i < count; i++) {
    if (await combined.nth(i).isVisible().catch(() => false)) {
      return true;
    }
  }
  return false;
}

async function findPostButtonFast(modal: Locator): Promise<Locator | null> {
  const primary = modal.getByRole('button', { name: /^(post|posting|kirim)$/i }).first();
  if (await primary.isVisible().catch(() => false)) {
    return primary;
  }
  const fallback = modal
    .locator(
      '[aria-label="Post"], [aria-label="Posting"], div[role="button"]:has-text("Post"), div[role="button"]:has-text("Posting")'
    )
    .last();
  if (await fallback.isVisible().catch(() => false)) {
    return fallback;
  }
  return null;
}

async function isButtonCurrentlyEnabled(button: Locator): Promise<boolean> {
  const ariaDisabled = await button.getAttribute('aria-disabled').catch(() => null);
  const propDisabled = await button.isDisabled().catch(() => false);
  return ariaDisabled !== 'true' && !propDisabled;
}

/**
 * Scan imagesDir for supported images and videos, validate against missing/unsupported media,
 * and upload them into the composer modal.
 */
async function uploadMediaToComposer(
  page: Page,
  modal: Locator,
  options: { imagesDir?: string; expectMedia?: boolean; jobId?: string },
  logPrefix: string
): Promise<UploadedMediaSummary> {
  const validated = validateJobMediaOrThrow({
    imagesDir: options.imagesDir,
    expectMedia: options.expectMedia,
    jobId: options.jobId,
  });

  if (validated.allMedia.length === 0) {
    return {
      uploadedCount: 0,
      imagesCount: 0,
      videosCount: 0,
      hasVideo: false,
      sawProgressBar: false,
    };
  }

  const imageNames = validated.images.map((p) => path.basename(p));
  const videoNames = validated.videos.map((p) => path.basename(p));

  if (imageNames.length > 0) {
    console.log(
      `${logPrefix} Ditemukan ${imageNames.length} gambar di ${validated.mediaDir}: ${imageNames.join(', ')}`
    );
  }
  if (videoNames.length > 0) {
    console.log(
      `${logPrefix} Ditemukan ${videoNames.length} video di ${validated.mediaDir}: ${videoNames.join(', ')}`
    );
  }
  if (validated.unsupportedFiles.length > 0) {
    console.warn(
      `${logPrefix} Peringatan: Mengabaikan ${validated.unsupportedFiles.length} file tidak didukung di ${validated.mediaDir}: ${validated.unsupportedFiles.join(', ')}`
    );
  }

  let matchedInput = await findComposerFileInput(modal, validated.hasVideo);

  if (!matchedInput) {
    const photoVideoButton = modal
      .locator(
        '[aria-label*="Photo/video" i], [aria-label*="Foto/video" i], [aria-label*="Photo" i], [aria-label*="Foto" i]'
      )
      .first();

    if ((await photoVideoButton.count()) > 0) {
      await photoVideoButton.click().catch(() => {});
      await modal
        .locator('input[type="file"]')
        .first()
        .waitFor({ state: 'attached', timeout: 5_000 })
        .catch(() => {});
      await sleep(500);
      matchedInput = await findComposerFileInput(modal, validated.hasVideo);
    }
  }

  if (matchedInput) {
    console.log(
      `${logPrefix} Mengunggah ${validated.allMedia.length} file media ke input[type="file"] (accept=${matchedInput.accept})...`
    );
    await matchedInput.locator.setInputFiles(validated.allMedia);
  } else {
    const addPhotosTrigger = modal
      .locator(
        '[aria-label*="Add photos/videos" i], [aria-label*="Tambahkan foto/video" i], div[role="button"]:has-text("Add photos"), div[role="button"]:has-text("Tambahkan foto")'
      )
      .first();

    if ((await addPhotosTrigger.count()) > 0) {
      console.log(`${logPrefix} Membuka filechooser melalui tombol Tambah foto/video...`);
      const [fileChooser] = await Promise.all([
        page.waitForEvent('filechooser', { timeout: 10_000 }),
        addPhotosTrigger.click(),
      ]);
      await fileChooser.setFiles(validated.allMedia);
    } else {
      const anyFileInput = modal.locator('input[type="file"]').last();
      if ((await anyFileInput.count()) > 0) {
        const rawAccept = ((await anyFileInput.getAttribute('accept').catch(() => null)) ?? '').trim();
        console.warn(
          `${logPrefix} Input video spesifik tidak ditemukan; menggunakan fallback input[type="file"] terakhir (accept=${rawAccept || '(kosong/semua)'}).`
        );
        await anyFileInput.setInputFiles(validated.allMedia);
      } else {
        throw new Error(
          `Gagal menemukan input[type="file"] atau tombol Photo/video di modal composer untuk mengunggah ${validated.allMedia.length} file media.`
        );
      }
    }
  }

  if (validated.hasVideo) {
    await sleep(1_500);
    const appearDeadline = Date.now() + VIDEO_PREVIEW_APPEAR_TIMEOUT_MS;
    let sawProgressBar = false;
    let sawPreview = false;

    while (Date.now() < appearDeadline) {
      if (!(await modal.isVisible().catch(() => false))) {
        throw new Error('Modal composer tertutup secara tak terduga saat memulai unggah video.');
      }
      if (await hasVisibleProgressBar(modal)) {
        sawProgressBar = true;
        break;
      }
      if (await hasVisibleVideoPreview(modal)) {
        sawPreview = true;
        break;
      }
      await sleep(500);
    }

    if (sawProgressBar) {
      console.log(
        `${logPrefix} Indikator upload video terdeteksi — menunggu hingga proses upload selesai (maks ${Math.round(VIDEO_UPLOAD_READY_TIMEOUT_MS / 1_000)} detik)...`
      );
      const progressStart = Date.now();
      const progressDeadline = progressStart + VIDEO_UPLOAD_READY_TIMEOUT_MS;
      let lastLogAt = progressStart;

      while (true) {
        if (!(await modal.isVisible().catch(() => false))) {
          throw new Error('Modal composer tertutup secara tak terduga saat video sedang diunggah.');
        }
        const stillUploading = await hasVisibleProgressBar(modal);
        if (!stillUploading) {
          break;
        }
        const now = Date.now();
        if (now >= progressDeadline) {
          throw new Error(
            `Proses upload video belum selesai setelah ${Math.round(VIDEO_UPLOAD_READY_TIMEOUT_MS / 1_000)} detik.`
          );
        }
        if (now - lastLogAt >= 10_000) {
          const elapsedSec = Math.round((now - progressStart) / 1_000);
          console.log(`${logPrefix} Masih mengunggah video ke Facebook... (${elapsedSec}s)`);
          lastLogAt = now;
        }
        await sleep(1_000);
      }
    } else if (!sawPreview) {
      console.warn(
        `${logPrefix} Pratinjau atau progressbar video belum terdeteksi dalam ${Math.round(VIDEO_PREVIEW_APPEAR_TIMEOUT_MS / 1_000)}s; verifikasi ulang akan dilakukan sebelum klik Post.`
      );
    }

    await sleep(1_500);
    console.log(
      `${logPrefix} Media video (${validated.videos.length} video${validated.images.length > 0 ? `, ${validated.images.length} gambar` : ''}) selesai diunggah ke modal composer.`
    );

    return {
      uploadedCount: validated.allMedia.length,
      imagesCount: validated.images.length,
      videosCount: validated.videos.length,
      hasVideo: true,
      sawProgressBar,
    };
  }

  // Wait for upload progress indicators (if any) and image preview rendering to settle.
  const progressBar = modal.locator('[role="progressbar"]').first();
  if ((await progressBar.count()) > 0) {
    await progressBar.waitFor({ state: 'detached', timeout: 30_000 }).catch(() => {});
  }
  await sleep(4_000);
  console.log(`${logPrefix} Gambar berhasil diunggah ke modal composer.`);
  return {
    uploadedCount: validated.allMedia.length,
    imagesCount: validated.images.length,
    videosCount: 0,
    hasVideo: false,
    sawProgressBar: false,
  };
}

/**
 * Wait until Facebook finishes processing the uploaded video inside the composer modal,
 * preview/upload indicator is confirmed, and the Post button remains enabled across two checks.
 */
async function waitForVideoPostReady(
  modal: Locator,
  logPrefix: string,
  sawProgressBarInitially: boolean,
  timeoutMs = VIDEO_UPLOAD_READY_TIMEOUT_MS
): Promise<void> {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  let lastLogAt = startedAt;
  let sawProgressBar = sawProgressBarInitially;
  let consecutiveReady = 0;

  console.log(
    `${logPrefix} Memastikan video siap diposting & tombol Post aktif (timeout ${Math.round(timeoutMs / 1_000)} detik)...`
  );

  while (true) {
    if (!(await modal.isVisible().catch(() => false))) {
      throw new Error('Modal composer tertutup secara tak terduga saat menunggu kesiapan video.');
    }

    const uploading = await hasVisibleProgressBar(modal);
    if (uploading) {
      sawProgressBar = true;
      consecutiveReady = 0;
    } else {
      const previewReady = (await hasVisibleVideoPreview(modal)) || sawProgressBar;
      const postBtn = await findPostButtonFast(modal);
      const postEnabled = postBtn ? await isButtonCurrentlyEnabled(postBtn) : false;

      if (previewReady && postEnabled) {
        consecutiveReady++;
        if (consecutiveReady >= 2) {
          const elapsedSec = ((Date.now() - startedAt) / 1_000).toFixed(1);
          console.log(
            `${logPrefix} Video siap diposting & tombol Post aktif (selesai dalam ${elapsedSec}s).`
          );
          return;
        }
        await sleep(1_500);
        continue;
      }
      consecutiveReady = 0;
    }

    const now = Date.now();
    if (now >= deadline) {
      const previewState = await hasVisibleVideoPreview(modal);
      const progressState = await hasVisibleProgressBar(modal);
      const postBtn = await findPostButtonFast(modal);
      const postEnabled = postBtn ? await isButtonCurrentlyEnabled(postBtn) : false;
      throw new Error(
        `Timeout ${Math.round(timeoutMs / 1_000)} detik menunggu upload video siap diposting ` +
          `(preview=${previewState}, uploading=${progressState}, postEnabled=${postEnabled}).`
      );
    }

    if (now - lastLogAt >= 10_000) {
      const elapsedSec = Math.round((now - startedAt) / 1_000);
      console.log(
        `${logPrefix} Menunggu video selesai diproses & tombol Post aktif... (${elapsedSec}s)`
      );
      lastLogAt = now;
    }

    await sleep(1_000);
  }
}

/**
 * Locate the submit (Post/Posting) button inside the composer modal.
 */
async function findPostButton(modal: Locator): Promise<Locator> {
  const primary = modal.getByRole('button', { name: /^(post|posting|kirim)$/i }).first();
  try {
    await primary.waitFor({ state: 'visible', timeout: 10_000 });
    return primary;
  } catch {
    const fallback = modal
      .locator(
        '[aria-label="Post"], [aria-label="Posting"], div[role="button"]:has-text("Post"), div[role="button"]:has-text("Posting")'
      )
      .last();
    await fallback.waitFor({ state: 'visible', timeout: 10_000 });
    return fallback;
  }
}

/**
 * Check whether the current page appears stuck on about:blank or Facebook's white splash screen.
 */
async function isPageStuckBlank(
  page: Page
): Promise<{ stuck: boolean; url: string; textLength: number }> {
  const url = page.url();
  if (!url || url === 'about:blank') {
    return { stuck: true, url: url || 'about:blank', textLength: 0 };
  }

  const textLength = await page
    .evaluate(() => (document.body?.innerText ?? '').trim().length)
    .catch(() => 0);

  return {
    stuck: textLength < 40,
    url,
    textLength,
  };
}

/**
 * Navigate to a target URL, wait 4 seconds, and retry navigation once if the page
 * remains stuck on about:blank or a blank white splash screen.
 */
async function navigateWithBlankRecovery(
  page: Page,
  targetUrl: string,
  logPrefix: string,
  waitForGroupContent = false
): Promise<void> {
  await page.goto(targetUrl, {
    waitUntil: 'domcontentloaded',
    timeout: 45_000,
  });
  await page.bringToFront().catch(() => {});
  await page
    .waitForFunction(() => (document.body?.innerText ?? '').trim().length >= 40, {
      timeout: 4_000,
    })
    .catch(() => {});

  const initialCheck = await isPageStuckBlank(page);
  if (initialCheck.stuck) {
    console.warn(
      `${logPrefix} Halaman terdeteksi blank/splash putih (url=${initialCheck.url}, textLen=${initialCheck.textLength}). Melakukan auto-reload (retry 1/1) ke ${targetUrl}...`
    );
    await page.goto(targetUrl, {
      waitUntil: 'domcontentloaded',
      timeout: 45_000,
    });
    await page.bringToFront().catch(() => {});
    await page.waitForLoadState('load', { timeout: 10_000 }).catch(() => {});
    await page
      .waitForFunction(() => (document.body?.innerText ?? '').trim().length >= 40, {
        timeout: 15_000,
      })
      .catch(() => {});

    const afterRetryCheck = await isPageStuckBlank(page);
    if (afterRetryCheck.stuck) {
      console.warn(
        `${logPrefix} Halaman masih tampak minim teks setelah retry (url=${afterRetryCheck.url}, textLen=${afterRetryCheck.textLength}).`
      );
    } else {
      console.log(
        `${logPrefix} Pemulihan blank putih berhasil (textLen=${afterRetryCheck.textLength}).`
      );
    }
  } else if (waitForGroupContent) {
    await page.waitForLoadState('load', { timeout: 4_000 }).catch(() => {});
  }
}

const GROUP_ACTION_BUTTON_SELECTOR = 'div[role="button"], button, a[role="button"]';
const JOIN_BUTTON_TEXT_REGEX =
  /^(gabung(\s+ke)?\s+grup|gabung|join(\s+this)?\s+group|join|bergabung\s+dengan\s+grup)$/i;
const JOIN_BUTTON_ARIA_REGEX = /(gabung(\s+ke)?\s+grup|join(\s+this)?\s+group)/i;
const PENDING_BUTTON_TEXT_REGEX =
  /^(batalkan permintaan|cancel request|menunggu persetujuan|pending|requested|diminta)$/i;
const PENDING_BUTTON_ARIA_REGEX =
  /(batalkan permintaan|cancel request|menunggu persetujuan|\bpending\b)/i;
const JOINED_BUTTON_TEXT_REGEX = /^(bergabung|joined)$/i;

async function scrollToTop(page: Page): Promise<void> {
  await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
  await sleep(250);
}

interface HeaderButtonSearchOptions {
  textRegex: RegExp;
  ariaRegex?: RegExp;
  excludeTextRegexes?: RegExp[];
  extraSelector?: string;
  labelPrefix: string;
}

async function findHeaderActionButton(
  page: Page,
  options: HeaderButtonSearchOptions
): Promise<{ locator: Locator; label: string } | null> {
  const mainCount = await page.locator('[role="main"]').count().catch(() => 0);
  const scopes: Array<{ name: string; root: Page | Locator }> =
    mainCount > 0
      ? [
          { name: 'main', root: page.locator('[role="main"]').first() },
          { name: 'page', root: page },
        ]
      : [{ name: 'page', root: page }];

  const selector = options.extraSelector
    ? `${GROUP_ACTION_BUTTON_SELECTOR}, ${options.extraSelector}`
    : GROUP_ACTION_BUTTON_SELECTOR;

  const textSource = options.textRegex.source;
  const textFlags = options.textRegex.flags.replace(/g/g, '');
  const ariaSource = options.ariaRegex?.source ?? null;
  const ariaFlags = options.ariaRegex ? options.ariaRegex.flags.replace(/g/g, '') : '';
  const excludePatterns = (options.excludeTextRegexes ?? []).map((re) => ({
    source: re.source,
    flags: re.flags.replace(/g/g, ''),
  }));

  for (const scope of scopes) {
    const candidates = scope.root.locator(selector);
    const total = Math.min(await candidates.count().catch(() => 0), 25);
    let bestCandidate: { index: number; top: number; matchedVia: string } | null = null;

    for (let i = 0; i < total; i++) {
      const candidate = candidates.nth(i);
      const visible = await candidate.isVisible().catch(() => false);
      if (!visible) {
        continue;
      }

      const inspection = await candidate
        .evaluate(
          (el, params) => {
            if (el.closest('[role="dialog"]')) {
              return null;
            }
            if (el.closest('[role="navigation"], [role="complementary"], [role="feed"]')) {
              return null;
            }
            const rect = el.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0 || rect.top < -20 || rect.top > 1400) {
              return null;
            }
            const normalizedText = ((el as HTMLElement).innerText || el.textContent || '')
              .replace(/\s+/g, ' ')
              .trim();
            const ariaLabel = (el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();

            for (const ex of params.excludePatterns) {
              if (normalizedText && new RegExp(ex.source, ex.flags).test(normalizedText)) {
                return null;
              }
            }

            const textRe = new RegExp(params.textSource, params.textFlags);
            if (normalizedText && textRe.test(normalizedText)) {
              return { top: rect.top, matchedVia: `text:${normalizedText}` };
            }

            if (params.ariaSource && ariaLabel) {
              const ariaRe = new RegExp(params.ariaSource, params.ariaFlags);
              if (ariaRe.test(ariaLabel)) {
                return { top: rect.top, matchedVia: `aria:${ariaLabel}` };
              }
            }

            return null;
          },
          { textSource, textFlags, ariaSource, ariaFlags, excludePatterns }
        )
        .catch(() => null);

      if (!inspection) {
        continue;
      }

      if (!bestCandidate || inspection.top < bestCandidate.top) {
        bestCandidate = {
          index: i,
          top: inspection.top,
          matchedVia: inspection.matchedVia,
        };
      }
    }

    if (bestCandidate) {
      return {
        locator: candidates.nth(bestCandidate.index),
        label: `${options.labelPrefix} (${scope.name}, ${bestCandidate.matchedVia})`,
      };
    }
  }

  return null;
}

async function findVisibleJoinedButton(
  page: Page
): Promise<{ locator: Locator; label: string } | null> {
  return findHeaderActionButton(page, {
    textRegex: JOINED_BUTTON_TEXT_REGEX,
    ariaRegex: JOINED_BUTTON_TEXT_REGEX,
    labelPrefix: 'Joined/Bergabung',
  });
}

async function findVisiblePendingIndicator(
  page: Page
): Promise<{ locator: Locator; label: string } | null> {
  const buttonMatch = await findHeaderActionButton(page, {
    textRegex: PENDING_BUTTON_TEXT_REGEX,
    ariaRegex: PENDING_BUTTON_ARIA_REGEX,
    extraSelector:
      '[aria-label*="Batalkan permintaan" i], [aria-label*="Cancel request" i], [aria-label*="Menunggu persetujuan" i], [aria-label="Pending" i]',
    labelPrefix: 'pending/cancel request',
  });
  if (buttonMatch) {
    return buttonMatch;
  }

  const mainCount = await page.locator('[role="main"]').count().catch(() => 0);
  const scope = mainCount > 0 ? page.locator('[role="main"]').first() : page;
  const bannerCandidates = scope.getByText(
    /^(menunggu persetujuan|pending approval|your request to join is pending|permintaan bergabung.*ditinjau|permintaan.*bergabung.*menunggu)/i
  );
  const total = Math.min(await bannerCandidates.count().catch(() => 0), 10);
  for (let i = 0; i < total; i++) {
    const candidate = bannerCandidates.nth(i);
    if (!(await candidate.isVisible().catch(() => false))) {
      continue;
    }
    const outsideDialog = await candidate
      .evaluate((el) => !el.closest('[role="dialog"]'))
      .catch(() => false);
    if (outsideDialog) {
      return { locator: candidate, label: 'banner text pending approval' };
    }
  }

  return null;
}

async function findVisibleJoinButton(
  page: Page
): Promise<{ locator: Locator; label: string } | null> {
  return findHeaderActionButton(page, {
    textRegex: JOIN_BUTTON_TEXT_REGEX,
    ariaRegex: JOIN_BUTTON_ARIA_REGEX,
    excludeTextRegexes: [JOINED_BUTTON_TEXT_REGEX, PENDING_BUTTON_TEXT_REGEX],
    extraSelector:
      '[aria-label*="Gabung ke grup" i], [aria-label*="Gabung grup" i], [aria-label*="Join group" i]',
    labelPrefix: 'Gabung/Join',
  });
}

/**
 * Dismiss a membership question / group rules modal if Facebook opens one after clicking Join,
 * without forcing answers. Returns true when a membership question dialog was visible and dismissed.
 */
async function dismissMembershipQuestionDialog(page: Page, logPrefix: string): Promise<boolean> {
  const dialogs = page.locator('div[role="dialog"]');
  const dialogCount = Math.min(await dialogs.count().catch(() => 0), 10);

  let questionDialogDetected = false;

  for (let i = 0; i < dialogCount; i++) {
    const dialog = dialogs.nth(i);
    if (!(await dialog.isVisible().catch(() => false))) {
      continue;
    }

    const hasQuestionInputs = await dialog
      .evaluate((el) => {
        const formField = el.querySelector(
          'textarea, input[type="text"], input[type="radio"], input[type="checkbox"], [role="radio"], [role="checkbox"]'
        );
        if (formField) {
          return true;
        }

        const textbox = el.querySelector('[role="textbox"]');
        if (textbox) {
          const text = ((el as HTMLElement).innerText || el.textContent || '')
            .replace(/\s+/g, ' ')
            .toLowerCase();
          return /pertanyaan|question|aturan|rules|setuju|agree|gabung|join|kirim|submit|persetujuan/i.test(
            text
          );
        }

        return false;
      })
      .catch(() => false);

    if (hasQuestionInputs) {
      questionDialogDetected = true;
      break;
    }
  }

  if (!questionDialogDetected) {
    return false;
  }

  console.log(
    `${logPrefix} Dialog pertanyaan keanggotaan/aturan grup terdeteksi setelah klik Gabung; menutup dialog dengan Escape.`
  );

  await page.keyboard.press('Escape').catch(() => {});
  await sleep(400);

  const remainingDialogs = page.locator('div[role="dialog"]');
  const remainingCount = Math.min(await remainingDialogs.count().catch(() => 0), 10);
  for (let i = 0; i < remainingCount; i++) {
    const secondaryDialog = remainingDialogs.nth(i);
    if (!(await secondaryDialog.isVisible().catch(() => false))) {
      continue;
    }
    const isRelevantDialog = await secondaryDialog
      .evaluate((el) => {
        if (
          el.querySelector(
            'textarea, input[type="text"], input[type="radio"], input[type="checkbox"], [role="radio"], [role="checkbox"]'
          )
        ) {
          return true;
        }
        const text = ((el as HTMLElement).innerText || el.textContent || '').toLowerCase();
        return /pertanyaan|question|aturan|rules|keluar|leave|discard|buang/i.test(text);
      })
      .catch(() => false);

    if (!isRelevantDialog) {
      continue;
    }

    const exitButton = secondaryDialog
      .getByRole('button', { name: /^(leave|keluar|exit|discard|buang|tutup|close)$/i })
      .first();
    if (await exitButton.isVisible().catch(() => false)) {
      await exitButton.click().catch(() => {});
    } else {
      await page.keyboard.press('Escape').catch(() => {});
    }
    await sleep(300);
    break;
  }

  return true;
}

/**
 * Safely close a `Tinjauan Peserta` / membership review modal and any discard confirmation dialog.
 */
async function closeParticipantReviewDialog(page: Page, dialog: Locator): Promise<void> {
  const closeAriaCandidates = dialog.locator('[aria-label*="Tutup" i], [aria-label*="Close" i]');
  const closeAriaCount = Math.min(await closeAriaCandidates.count().catch(() => 0), 5);
  let closedViaButton = false;

  for (let i = 0; i < closeAriaCount; i++) {
    const closeBtn = closeAriaCandidates.nth(i);
    if (await closeBtn.isVisible().catch(() => false)) {
      await closeBtn.click().catch(() => {});
      await sleep(400);
      closedViaButton = true;
      break;
    }
  }

  if (!closedViaButton) {
    const roleCloseBtn = dialog
      .getByRole('button', { name: /^(tutup|close|batal|cancel|x|×)$/i })
      .first();
    if (await roleCloseBtn.isVisible().catch(() => false)) {
      await roleCloseBtn.click().catch(() => {});
      await sleep(400);
    }
  }

  if (await dialog.isVisible().catch(() => false)) {
    await page.keyboard.press('Escape').catch(() => {});
    await sleep(400);
  }

  const remainingDialogs = page.locator('div[role="dialog"]');
  const remainingCount = Math.min(await remainingDialogs.count().catch(() => 0), 10);
  for (let i = 0; i < remainingCount; i++) {
    const secondaryDialog = remainingDialogs.nth(i);
    if (!(await secondaryDialog.isVisible().catch(() => false))) {
      continue;
    }
    const isRelevantDialog = await secondaryDialog
      .evaluate((el) => {
        if (
          el.querySelector(
            'textarea, input[type="text"], input[type="radio"], input[type="checkbox"], [role="radio"], [role="checkbox"]'
          )
        ) {
          return true;
        }
        const text = ((el as HTMLElement).innerText || el.textContent || '').toLowerCase();
        return /tinjauan peserta|participant|aturan|rules|keluar|leave|discard|buang/i.test(text);
      })
      .catch(() => false);

    if (!isRelevantDialog) {
      continue;
    }

    const exitButton = secondaryDialog
      .getByRole('button', { name: /^(keluar|leave|exit|buang|discard|tutup|close)$/i })
      .first();
    if (await exitButton.isVisible().catch(() => false)) {
      await exitButton.click().catch(() => {});
    } else {
      await page.keyboard.press('Escape').catch(() => {});
    }
    await sleep(300);
    break;
  }
}

/**
 * Detect and handle Facebook's `Tinjauan Peserta` / `Aturan Grup` modal when it appears after
 * joining a group or before opening the composer: check the group rules agreement checkbox and
 * click `Kirim` when enabled; if `Kirim` stays disabled (manual admin questions required), close
 * the modal safely and return `blocked: true` so the job is marked `restricted`.
 */
async function handleParticipantReviewModal(
  page: Page,
  logPrefix: string
): Promise<ParticipantReviewModalResult> {
  const dialogs = page.locator('div[role="dialog"]');
  const dialogCount = Math.min(await dialogs.count().catch(() => 0), 10);

  let targetDialog: Locator | null = null;

  for (let i = 0; i < dialogCount; i++) {
    const dialog = dialogs.nth(i);
    if (!(await dialog.isVisible().catch(() => false))) {
      continue;
    }

    const isReviewModal = await dialog
      .evaluate((el) => {
        const normalize = (value: string): string =>
          value.replace(/\s+/g, ' ').trim().toLowerCase();
        const headingEls = el.querySelectorAll('h1, h2, h3, [role="heading"]');
        const headingText = Array.from(headingEls)
          .map((h) => normalize((h as HTMLElement).innerText || h.textContent || ''))
          .filter(Boolean)
          .join(' ');
        const fullText = normalize((el as HTMLElement).innerText || el.textContent || '');

        const reviewHeadingRegex =
          /tinjauan peserta|participant (approval|review)|persetujuan peserta|aturan grup|group rules|aturan dari admin|rules from the admins|pertanyaan keanggotaan|membership questions/i;
        const composerHeadingRegex =
          /^(buat postingan|create post|buat postingan publik|create public post)$/i;
        const hasReviewKeyword =
          /tinjauan peserta|participant (approval|review)|persetujuan peserta/i.test(fullText);

        if (composerHeadingRegex.test(headingText) && !hasReviewKeyword) {
          return false;
        }

        if (reviewHeadingRegex.test(headingText)) {
          return true;
        }

        const reviewBodyRegex =
          /tinjauan peserta|participant (approval|review)|persetujuan peserta|saya menyetujui aturan grup|i agree to the group rules|setujui aturan grup|agree to the group rules|aturan dari admin|rules from the admins/i;
        if (!reviewBodyRegex.test(fullText)) {
          return false;
        }

        const hasInteractiveControls = Boolean(
          el.querySelector(
            'input[type="checkbox"], [role="checkbox"], input[type="radio"], [role="radio"], textarea, input[type="text"]'
          )
        );
        if (hasInteractiveControls) {
          return true;
        }

        const buttons = Array.from(el.querySelectorAll('button, div[role="button"]'));
        return buttons.some((btn) =>
          /^(kirim|submit)$/i.test(normalize((btn as HTMLElement).innerText || btn.textContent || ''))
        );
      })
      .catch(() => false);

    if (isReviewModal) {
      targetDialog = dialog;
      break;
    }
  }

  if (!targetDialog) {
    return { handled: false, blocked: false };
  }

  console.log(
    `${logPrefix} Modal Tinjauan Peserta / Aturan Grup terdeteksi. Mencoba menyetujui aturan grup...`
  );

  // Scroll scrollable containers inside the modal so rules checkboxes and Kirim button are reachable.
  await targetDialog
    .evaluate((el) => {
      const candidates = [el, ...Array.from(el.querySelectorAll('*'))];
      for (const node of candidates) {
        const htmlEl = node as HTMLElement;
        if (htmlEl.scrollHeight > htmlEl.clientHeight + 20) {
          htmlEl.scrollTop = htmlEl.scrollHeight;
        }
      }
    })
    .catch(() => {});
  await sleep(300);

  const checkboxes = targetDialog.locator('input[type="checkbox"], [role="checkbox"]');
  const checkboxCount = Math.min(await checkboxes.count().catch(() => 0), 10);

  const hasNonRulesInputs = await targetDialog
    .evaluate((el) =>
      Boolean(
        el.querySelector('textarea, input[type="text"], input[type="radio"], [role="radio"]')
      )
    )
    .catch(() => false);

  const agreementLabel = targetDialog
    .locator('label, span, div')
    .filter({
      hasText:
        /saya menyetujui aturan grup|setujui aturan grup|i agree to the group rules|agree to the group rules/i,
    })
    .last();

  for (let i = 0; i < checkboxCount; i++) {
    const checkbox = checkboxes.nth(i);
    const meta = await checkbox
      .evaluate(
        (el, ctx) => {
          const aria = (el.getAttribute('aria-label') || '').trim();
          const name = (el.getAttribute('name') || '').trim();
          let containerText = '';
          let curr: HTMLElement | null = el.parentElement;
          for (let step = 0; step < 4 && curr; step++) {
            const text = (curr.innerText || curr.textContent || '').replace(/\s+/g, ' ').trim();
            if (text) {
              containerText = text;
            }
            if (curr.getAttribute('role') === 'dialog') {
              break;
            }
            curr = curr.parentElement;
          }
          const combined = `${aria} ${name} ${containerText}`.toLowerCase();
          const isRules =
            /setuju|menyetujui|agree|aturan|rules/i.test(combined) ||
            (ctx.total === 1 && !ctx.hasOtherInputs && /aturan|rules|setuju|agree/i.test(containerText));
          const checked =
            el instanceof HTMLInputElement
              ? el.checked
              : el.getAttribute('aria-checked') === 'true';
          return { isRules, checked };
        },
        { total: checkboxCount, hasOtherInputs: hasNonRulesInputs }
      )
      .catch(() => ({ isRules: false, checked: false }));

    if (!meta.isRules || meta.checked) {
      continue;
    }

    await checkbox.scrollIntoViewIfNeeded().catch(() => {});
    try {
      await checkbox.click({ timeout: 3_000 });
    } catch {
      await checkbox.click({ force: true, timeout: 3_000 }).catch(() => {});
    }
    await sleep(300);

    const isCheckedAfter = await checkbox
      .evaluate((el) =>
        el instanceof HTMLInputElement
          ? el.checked
          : el.getAttribute('aria-checked') === 'true'
      )
      .catch(() => false);

    if (!isCheckedAfter && (await agreementLabel.isVisible().catch(() => false))) {
      await agreementLabel.scrollIntoViewIfNeeded().catch(() => {});
      await agreementLabel.click({ force: true }).catch(() => {});
      await sleep(300);
    }
  }

  if (checkboxCount === 0 && (await agreementLabel.isVisible().catch(() => false))) {
    await agreementLabel.scrollIntoViewIfNeeded().catch(() => {});
    await agreementLabel.click({ force: true }).catch(() => {});
    await sleep(300);
  }

  const submitCandidates: Locator[] = [
    targetDialog.getByRole('button', { name: /^(kirim|submit)$/i }).first(),
    targetDialog
      .locator('div[role="button"], button')
      .filter({ hasText: /^(kirim|submit)$/i })
      .last(),
  ];

  let submitButton: Locator | null = null;
  for (const candidate of submitCandidates) {
    if (await candidate.isVisible().catch(() => false)) {
      submitButton = candidate;
      break;
    }
  }

  const submitEnabled = submitButton ? await waitForButtonEnabled(submitButton, 1_500) : false;

  if (submitButton && submitEnabled) {
    console.log(
      `${logPrefix} Aturan grup disetujui, mengeklik tombol Kirim pada modal Tinjauan Peserta...`
    );
    await submitButton.scrollIntoViewIfNeeded().catch(() => {});
    await submitButton.click();
    await targetDialog.waitFor({ state: 'detached', timeout: 6_000 }).catch(() => {});
    await sleep(1_000);

    if (await targetDialog.isVisible().catch(() => false)) {
      console.warn(
        `${logPrefix} Modal Tinjauan Peserta tetap terbuka setelah klik Kirim (membutuhkan jawaban manual). Menutup modal secara aman...`
      );
      await closeParticipantReviewDialog(page, targetDialog);
      return {
        handled: false,
        blocked: true,
        reason: PARTICIPANT_REVIEW_MANUAL_REQUIRED_REASON,
      };
    }

    console.log(`${logPrefix} Modal Tinjauan Peserta berhasil diselesaikan.`);
    return { handled: true, blocked: false };
  }

  console.warn(
    `${logPrefix} Tombol Kirim pada modal Tinjauan Peserta masih nonaktif (butuh jawaban pertanyaan admin manual). Menutup modal secara aman...`
  );
  await closeParticipantReviewDialog(page, targetDialog);
  return {
    handled: false,
    blocked: true,
    reason: PARTICIPANT_REVIEW_MANUAL_REQUIRED_REASON,
  };
}

/**
 * Detect whether the active profile has already joined the group, is waiting for admin approval,
 * has not joined yet (exposing the Join button locator), or has no visible Join button.
 */
async function detectGroupMembership(
  page: Page,
  logPrefix: string
): Promise<
  | { state: 'joined' }
  | { state: 'pending_approval' }
  | { state: 'not_joined'; joinButton: Locator }
  | { state: 'join_button_not_found' }
> {
  await scrollToTop(page);

  const joined = await findVisibleJoinedButton(page);
  if (joined) {
    console.log(`${logPrefix} Status keanggotaan grup: sudah bergabung (${joined.label}).`);
    return { state: 'joined' };
  }

  const pending = await findVisiblePendingIndicator(page);
  if (pending) {
    console.log(`${logPrefix} Status keanggotaan grup: pending approval (${pending.label}).`);
    return { state: 'pending_approval' };
  }

  const joinBtn = await findVisibleJoinButton(page);
  if (joinBtn) {
    console.log(`${logPrefix} Status keanggotaan grup: belum join (${joinBtn.label}).`);
    return { state: 'not_joined', joinButton: joinBtn.locator };
  }

  if (await hasVisibleGroupComposerTrigger(page)) {
    console.log(`${logPrefix} Status keanggotaan grup: sudah bergabung (kotak composer terlihat).`);
    return { state: 'joined' };
  }

  if (await findMarketplaceSellTrigger(page)) {
    console.log(
      `${logPrefix} Status keanggotaan grup: sudah bergabung (tombol jual/Marketplace terlihat).`
    );
    return { state: 'joined' };
  }

  console.warn(`${logPrefix} Tombol gabung grup maupun indikator keanggotaan tidak ditemukan di header.`);
  return { state: 'join_button_not_found' };
}

/**
 * Inspect the group page right after clicking Join without assuming joined when indicators are absent.
 */
async function detectPostJoinState(
  page: Page,
  logPrefix: string
): Promise<'pending_approval' | 'joined' | 'not_joined' | 'unknown'> {
  const pending = await findVisiblePendingIndicator(page);
  if (pending) {
    console.log(`${logPrefix} Respons setelah klik Gabung: ${pending.label}.`);
    return 'pending_approval';
  }

  const joined = await findVisibleJoinedButton(page);
  if (joined) {
    console.log(`${logPrefix} Respons setelah klik Gabung: ${joined.label}.`);
    return 'joined';
  }

  if (await hasVisibleGroupComposerTrigger(page)) {
    console.log(`${logPrefix} Respons setelah klik Gabung: kotak composer grup langsung muncul.`);
    return 'joined';
  }

  if (await findMarketplaceSellTrigger(page)) {
    console.log(
      `${logPrefix} Respons setelah klik Gabung: tombol jual/Marketplace grup langsung muncul.`
    );
    return 'joined';
  }

  const joinBtn = await findVisibleJoinButton(page);
  if (joinBtn) {
    console.log(
      `${logPrefix} Respons setelah klik Gabung: tombol Join masih terlihat (${joinBtn.label}).`
    );
    return 'not_joined';
  }

  return 'unknown';
}

const GROUP_UNAVAILABLE_TEXT_PATTERNS: string[] = [
  'konten ini tidak tersedia',
  "this content isn't available",
  'this content is not available',
  'halaman ini tidak tersedia',
  "this page isn't available",
  'this page is not available',
  'tautan ini mungkin rusak',
  'this link may be broken',
  'grup ini telah dihapus',
  'this group has been removed',
];

const GROUP_RESTRICTED_TEXT_PATTERNS: Array<{ pattern: string; reason: string }> = [
  { pattern: 'grup dijeda', reason: 'Grup dijeda oleh admin' },
  { pattern: 'grup ini dijeda', reason: 'Grup dijeda oleh admin' },
  { pattern: 'group paused', reason: 'Grup dijeda oleh admin' },
  { pattern: 'this group is paused', reason: 'Grup dijeda oleh admin' },
  { pattern: 'hanya admin yang dapat memposting', reason: 'Hanya admin yang dapat memposting' },
  { pattern: 'hanya admin yang bisa memposting', reason: 'Hanya admin yang dapat memposting' },
  {
    pattern: 'hanya admin dan moderator yang dapat memposting',
    reason: 'Hanya admin yang dapat memposting',
  },
  { pattern: 'only admins can post', reason: 'Hanya admin yang dapat memposting' },
  {
    pattern: 'only admins and moderators can post',
    reason: 'Hanya admin yang dapat memposting',
  },
  { pattern: 'anda tidak dapat memposting', reason: 'Anda tidak dapat memposting di grup ini' },
  { pattern: 'anda tidak bisa memposting', reason: 'Anda tidak dapat memposting di grup ini' },
  { pattern: "you can't post", reason: 'Anda tidak dapat memposting di grup ini' },
  { pattern: 'you cannot post', reason: 'Anda tidak dapat memposting di grup ini' },
];

async function matchGroupRestrictedText(page: Page): Promise<string | null> {
  const normalizedText = await page
    .evaluate(() => {
      const collectVisibleNonFeedText = (root: Element | null): string => {
        if (!root) {
          return '';
        }
        const chunks: string[] = [];
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        let current = walker.nextNode();
        while (current) {
          const parent = current.parentElement;
          if (parent) {
            const insideExcluded = parent.closest(
              '[role="feed"], script, style, noscript, [aria-hidden="true"]'
            );
            if (!insideExcluded) {
              const rect = parent.getBoundingClientRect();
              if (rect.width > 0 && rect.height > 0) {
                const value = (current.textContent || '').trim();
                if (value) {
                  chunks.push(value);
                }
              }
            }
          }
          current = walker.nextNode();
        }
        return chunks.join(' ');
      };

      const parts: string[] = [];
      const main = document.querySelector('[role="main"]');
      const mainText = collectVisibleNonFeedText(main ?? document.body);
      if (mainText) {
        parts.push(mainText);
      }

      const overlays = document.querySelectorAll('[role="alert"], [role="dialog"]');
      overlays.forEach((node) => {
        if (node.closest('[role="feed"]')) {
          return;
        }
        const overlayText = collectVisibleNonFeedText(node);
        if (overlayText) {
          parts.push(overlayText);
        }
      });

      return parts.join('\n').replace(/\s+/g, ' ').replace(/’/g, "'").toLowerCase();
    })
    .catch(() => '');

  if (!normalizedText) {
    return null;
  }

  for (const entry of GROUP_RESTRICTED_TEXT_PATTERNS) {
    if (normalizedText.includes(entry.pattern)) {
      return entry.reason;
    }
  }

  return null;
}

async function inspectGroupUnavailablePage(page: Page): Promise<{
  isHeadingEmptyOrError: boolean;
  headingHasError: boolean;
  nonFeedHasUnavailableText: boolean;
}> {
  return page
    .evaluate((patterns: string[]) => {
      const normalize = (value: string): string =>
        value.replace(/\s+/g, ' ').replace(/’/g, "'").trim().toLowerCase();

      const isVisible = (el: Element): boolean => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };

      const main = document.querySelector('[role="main"]');
      let headingText = '';

      if (main) {
        const mainHeadings = Array.from(main.querySelectorAll('h1'));
        for (const h1 of mainHeadings) {
          if (h1.closest('[role="feed"], [role="dialog"]')) {
            continue;
          }
          if (!isVisible(h1)) {
            continue;
          }
          const text = normalize((h1 as HTMLElement).innerText || h1.textContent || '');
          if (text) {
            headingText = text;
            break;
          }
        }
      }

      if (!headingText) {
        const docHeadings = Array.from(document.querySelectorAll('h1'));
        for (const h1 of docHeadings) {
          if (
            h1.closest('[role="feed"], [role="dialog"], [role="navigation"], [role="banner"]')
          ) {
            continue;
          }
          if (!isVisible(h1)) {
            continue;
          }
          const text = normalize((h1 as HTMLElement).innerText || h1.textContent || '');
          if (text) {
            headingText = text;
            break;
          }
        }
      }

      const headingHasError = patterns.some((pattern) => headingText.includes(pattern));
      const isHeadingEmptyOrError =
        !headingText || headingHasError || headingText === 'facebook';

      const nonFeedChunks: string[] = [];
      const textRoot = main ?? document.body;
      if (textRoot) {
        const walker = document.createTreeWalker(textRoot, NodeFilter.SHOW_TEXT);
        let current = walker.nextNode();
        while (current) {
          const parent = current.parentElement;
          if (parent) {
            const excluded = parent.closest(
              '[role="feed"], [role="navigation"], [role="complementary"], script, style, noscript, [aria-hidden="true"]'
            );
            if (!excluded && isVisible(parent)) {
              const value = (current.textContent || '').trim();
              if (value) {
                nonFeedChunks.push(value);
              }
            }
          }
          current = walker.nextNode();
        }
      }

      const nonFeedText = normalize(nonFeedChunks.join(' '));
      const nonFeedHasUnavailableText = patterns.some((pattern) =>
        nonFeedText.includes(pattern)
      );

      return {
        isHeadingEmptyOrError,
        headingHasError,
        nonFeedHasUnavailableText,
      };
    }, GROUP_UNAVAILABLE_TEXT_PATTERNS)
    .catch(() => ({
      isHeadingEmptyOrError: false,
      headingHasError: false,
      nonFeedHasUnavailableText: false,
    }));
}

async function hasVisibleGroupComposerTrigger(page: Page): Promise<boolean> {
  const mainCount = await page.locator('[role="main"]').count().catch(() => 0);
  const scope = mainCount > 0 ? page.locator('[role="main"]').first() : page;

  const candidates: Locator[] = [
    scope
      .getByRole('button', {
        name: /write something|tulis sesuatu|create a public post|buat postingan publik|buat postingan/i,
      })
      .first(),
    scope
      .locator('div[role="button"]')
      .filter({
        hasText: /write something|tulis sesuatu|create a public post|buat postingan/i,
      })
      .first(),
    scope
      .locator('span')
      .filter({
        hasText:
          /^(Write something\.\.\.|Tulis sesuatu\.\.\.|Create a public post\.\.\.|Buat postingan publik\.\.\.)$/i,
      })
      .first(),
    scope.getByRole('button', { name: /^(foto\/video|photo\/video)$/i }).first(),
  ];

  for (const locator of candidates) {
    if (await locator.isVisible().catch(() => false)) {
      return true;
    }
  }

  return false;
}

interface MarketplaceSellTrigger {
  locator: Locator;
  label: string;
  kind: 'vehicle' | 'general';
}

async function isOutsideDialogAndFeed(locator: Locator): Promise<boolean> {
  return locator
    .evaluate((el) => el.closest('[role="dialog"], [role="feed"]') === null)
    .catch(() => false);
}

/**
 * Find a visible group Marketplace composer trigger ("Tawarkan kendaraan Anda" / "Sell a vehicle"
 * or "Jual sesuatu" / "Sell something") outside dialogs and feed cards.
 */
async function findMarketplaceSellTrigger(page: Page): Promise<MarketplaceSellTrigger | null> {
  const mainCount = await page.locator('[role="main"]').count().catch(() => 0);
  const scope = mainCount > 0 ? page.locator('[role="main"]').first() : page;

  const candidates: Array<{ label: string; kind: 'vehicle' | 'general'; locator: Locator }> = [
    {
      label: 'role=button Tawarkan kendaraan',
      kind: 'vehicle',
      locator: scope.getByRole('button', {
        name: /tawarkan kendaraan anda|tawarkan kendaraan|sell a vehicle/i,
      }),
    },
    {
      label: 'button/role=button Tawarkan kendaraan',
      kind: 'vehicle',
      locator: scope
        .locator('div[role="button"], a[role="button"], button')
        .filter({ hasText: /tawarkan kendaraan anda|tawarkan kendaraan|sell a vehicle/i }),
    },
    {
      label: 'span Tawarkan kendaraan Anda',
      kind: 'vehicle',
      locator: scope
        .locator('span')
        .filter({ hasText: /^(tawarkan kendaraan anda|sell a vehicle)$/i }),
    },
    {
      label: 'role=button Jual sesuatu',
      kind: 'general',
      locator: scope.getByRole('button', { name: /jual sesuatu|sell something/i }),
    },
    {
      label: 'button/role=button Jual sesuatu',
      kind: 'general',
      locator: scope
        .locator('div[role="button"], a[role="button"], button')
        .filter({ hasText: /jual sesuatu|sell something/i }),
    },
    {
      label: 'span Jual sesuatu',
      kind: 'general',
      locator: scope.locator('span').filter({ hasText: /^(jual sesuatu|sell something)$/i }),
    },
  ];

  for (const candidate of candidates) {
    const count = Math.min(await candidate.locator.count().catch(() => 0), 5);
    for (let i = 0; i < count; i++) {
      const item = candidate.locator.nth(i);
      if (!(await item.isVisible().catch(() => false))) {
        continue;
      }
      if (!(await isOutsideDialogAndFeed(item))) {
        continue;
      }
      return { locator: item, label: candidate.label, kind: candidate.kind };
    }
  }

  return null;
}

/**
 * Priority 1 for Marketplace-formatted groups: try clicking "Mulai diskusi" / "Start discussion"
 * or switching to the group's "Diskusi" / "Discussion" tab to expose the standard status composer.
 */
async function trySwitchToDiscussionMode(
  page: Page,
  logPrefix: string
): Promise<
  | { mode: 'standard_ready' }
  | { mode: 'modal_open'; modal: Locator }
  | { mode: 'restricted'; reason: string }
  | { mode: 'none'; switchedTab: boolean }
> {
  const mainCount = await page.locator('[role="main"]').count().catch(() => 0);
  const scope = mainCount > 0 ? page.locator('[role="main"]').first() : page;

  const discussionButtonCandidates: Array<{ label: string; locator: Locator }> = [
    {
      label: 'role=button Mulai diskusi',
      locator: scope.getByRole('button', { name: /mulai diskusi|start discussion/i }),
    },
    {
      label: 'button/role=button Mulai diskusi',
      locator: scope
        .locator('div[role="button"], a[role="button"], button')
        .filter({ hasText: /mulai diskusi|start discussion/i }),
    },
    {
      label: 'span Mulai diskusi',
      locator: scope.locator('span').filter({ hasText: /^(mulai diskusi|start discussion)$/i }),
    },
  ];

  const standardModal = page
    .locator('div[role="dialog"]')
    .filter({ has: page.locator('div[role="textbox"][contenteditable="true"]') })
    .first();

  for (const candidate of discussionButtonCandidates) {
    const count = Math.min(await candidate.locator.count().catch(() => 0), 5);
    for (let i = 0; i < count; i++) {
      const btn = candidate.locator.nth(i);
      if (!(await btn.isVisible().catch(() => false))) {
        continue;
      }
      if (!(await isOutsideDialogAndFeed(btn))) {
        continue;
      }

      console.log(`${logPrefix} Menemukan tombol diskusi (${candidate.label}), mencoba klik...`);
      await btn.scrollIntoViewIfNeeded().catch(() => {});
      await btn.click({ timeout: 5_000 }).catch(() => {});
      await sleep(1_200);

      const review = await handleParticipantReviewModal(page, logPrefix);
      if (review.blocked) {
        return {
          mode: 'restricted',
          reason: review.reason ?? PARTICIPANT_REVIEW_MANUAL_REQUIRED_REASON,
        };
      }
      if (review.handled) {
        await sleep(1_000);
        if (await standardModal.isVisible().catch(() => false)) {
          console.log(
            `${logPrefix} Modal composer standar terbuka setelah menyelesaikan Tinjauan Peserta.`
          );
          return { mode: 'modal_open', modal: standardModal };
        }
        await btn.scrollIntoViewIfNeeded().catch(() => {});
        await btn.click({ timeout: 5_000 }).catch(() => {});
        await sleep(1_200);
      }

      if (await standardModal.isVisible().catch(() => false)) {
        console.log(`${logPrefix} Modal composer standar terbuka setelah klik "${candidate.label}".`);
        return { mode: 'modal_open', modal: standardModal };
      }

      if (await hasVisibleGroupComposerTrigger(page)) {
        console.log(`${logPrefix} Kotak status standar muncul setelah klik "${candidate.label}".`);
        return { mode: 'standard_ready' };
      }
      break;
    }
  }

  const tabCandidates: Array<{ label: string; locator: Locator }> = [
    {
      label: '[role="tab"] Diskusi/Discussion',
      locator: page.locator('[role="tab"]').filter({ hasText: /^(diskusi|discussion)$/i }),
    },
    {
      label: 'a[href*="/discussion"] text',
      locator: page
        .locator('a[href*="/discussion"]')
        .filter({ hasText: /^(diskusi|discussion)$/i }),
    },
    {
      label: 'a[href*="/discussion"]',
      locator: page.locator('a[href*="/discussion"]'),
    },
  ];

  let switchedTab = false;
  for (const candidate of tabCandidates) {
    const count = Math.min(await candidate.locator.count().catch(() => 0), 5);
    for (let i = 0; i < count; i++) {
      const tab = candidate.locator.nth(i);
      if (!(await tab.isVisible().catch(() => false))) {
        continue;
      }
      if (!(await isOutsideDialogAndFeed(tab))) {
        continue;
      }

      console.log(`${logPrefix} Mencoba pindah ke tab Diskusi via ${candidate.label}...`);
      await tab.scrollIntoViewIfNeeded().catch(() => {});
      await tab.click({ timeout: 5_000 }).catch(() => {});
      switchedTab = true;
      await sleep(1_200);

      if (await hasVisibleGroupComposerTrigger(page)) {
        console.log(`${logPrefix} Kotak status standar muncul di tab Diskusi.`);
        return { mode: 'standard_ready' };
      }
      break;
    }
    if (switchedTab) {
      break;
    }
  }

  return { mode: 'none', switchedTab };
}

async function detectGroupUnpostableOrRestricted(
  page: Page,
  logPrefix: string,
  timeoutMs = 8_000
): Promise<
  | { restricted: false; marketplaceTrigger?: MarketplaceSellTrigger }
  | { restricted: true; reason: string; source: 'text' | 'timeout' }
> {
  const effectiveTimeoutMs = Math.max(timeoutMs, 8_000);
  const startTime = Date.now();
  const deadline = startTime + effectiveTimeoutMs;

  while (true) {
    if (await hasVisibleGroupComposerTrigger(page)) {
      return { restricted: false };
    }

    const textReason = await matchGroupRestrictedText(page);
    if (textReason) {
      console.warn(
        `${logPrefix} Terdeteksi indikator pembatasan grup pada halaman: ${textReason}`
      );
      return { restricted: true, reason: textReason, source: 'text' };
    }

    if (Date.now() - startTime >= 1_500) {
      const marketplaceTrigger = await findMarketplaceSellTrigger(page);
      if (marketplaceTrigger) {
        console.log(
          `${logPrefix} Terdeteksi grup format Marketplace (${marketplaceTrigger.label}).`
        );
        return { restricted: false, marketplaceTrigger };
      }
    }

    if (Date.now() >= deadline) {
      break;
    }

    await sleep(400);
  }

  if (await hasVisibleGroupComposerTrigger(page)) {
    return { restricted: false };
  }

  const finalMarketplaceTrigger = await findMarketplaceSellTrigger(page);
  if (finalMarketplaceTrigger) {
    console.log(
      `${logPrefix} Terdeteksi grup format Marketplace (${finalMarketplaceTrigger.label}).`
    );
    return { restricted: false, marketplaceTrigger: finalMarketplaceTrigger };
  }

  const unavailable = await inspectGroupUnavailablePage(page);
  if (
    unavailable.isHeadingEmptyOrError &&
    (unavailable.headingHasError || unavailable.nonFeedHasUnavailableText)
  ) {
    console.warn(
      `${logPrefix} Terdeteksi halaman grup tidak tersedia (heading kosong/error dan composer tidak muncul).`
    );
    return { restricted: true, reason: 'Konten grup tidak tersedia', source: 'text' };
  }

  const hasFeed = await page
    .locator('div[role="feed"]')
    .first()
    .isVisible()
    .catch(() => false);
  const timeoutReason = hasFeed
    ? 'Kotak composer tidak muncul / dibatasi admin'
    : 'Beranda grup tidak dimuat / dibatasi admin';

  return { restricted: true, reason: timeoutReason, source: 'timeout' };
}

type NonJoinedMembershipOutcome =
  | { action: 'return'; result: PostToGroupResult }
  | { action: 'continue_as_joined'; joinedNow: true };

async function autoJoinIfNotJoined(
  page: Page,
  membership:
    | { state: 'pending_approval' }
    | { state: 'not_joined'; joinButton: Locator }
    | { state: 'join_button_not_found' },
  autoJoinEnabled: boolean,
  dryRun: boolean,
  logPrefix: string
): Promise<NonJoinedMembershipOutcome> {
  if (membership.state === 'join_button_not_found') {
    console.warn(`${logPrefix} Tombol gabung grup tidak ditemukan di halaman.`);
    return {
      action: 'return',
      result: {
        status: 'not_joined',
        reason: 'Tombol gabung grup tidak ditemukan',
        joinRequested: false,
        membershipState: 'not_joined',
      },
    };
  }

  if (membership.state === 'pending_approval') {
    console.log(
      `${logPrefix} Akun masih menunggu persetujuan admin grup. Menghentikan job tanpa menunggu composer.`
    );
    return {
      action: 'return',
      result: {
        status: 'not_joined',
        reason: 'Menunggu persetujuan admin grup',
        joinRequested: false,
        membershipState: 'pending_approval',
      },
    };
  }

  if (autoJoinEnabled) {
    console.log(
      `${logPrefix} Opsi autoJoin aktif${dryRun ? ' (tetap dieksekusi saat Dry Run)' : ''}. Mengeklik tombol Gabung grup...`
    );
    await membership.joinButton.scrollIntoViewIfNeeded().catch(() => {});
    await membership.joinButton.click();
    await sleep(3_500);

    for (let checkAttempt = 0; checkAttempt < 2; checkAttempt++) {
      if (checkAttempt > 0) {
        await sleep(1_000);
      }

      const prePostStateReview = await handleParticipantReviewModal(page, logPrefix);
      if (prePostStateReview.blocked) {
        return {
          action: 'return',
          result: {
            status: 'restricted',
            reason: prePostStateReview.reason ?? PARTICIPANT_REVIEW_MANUAL_REQUIRED_REASON,
          },
        };
      }

      if (await dismissMembershipQuestionDialog(page, logPrefix)) {
        return {
          action: 'return',
          result: {
            status: 'not_joined',
            reason: 'Grup butuh jawaban pertanyaan masuk',
            joinRequested: false,
            membershipState: 'not_joined',
          },
        };
      }

      const postState = await detectPostJoinState(page, logPrefix);
      if (postState === 'pending_approval') {
        return {
          action: 'return',
          result: {
            status: 'not_joined',
            reason: 'Permintaan gabung dikirim (menunggu ACC admin)',
            joinRequested: true,
            membershipState: 'pending_approval',
          },
        };
      }

      if (postState === 'joined') {
        await sleep(1_000);
        const postJoinReview = await handleParticipantReviewModal(page, logPrefix);
        if (postJoinReview.blocked) {
          return {
            action: 'return',
            result: {
              status: 'restricted',
              reason: postJoinReview.reason ?? PARTICIPANT_REVIEW_MANUAL_REQUIRED_REASON,
            },
          };
        }

        const isJoined = true;
        if (isJoined && dryRun) {
          console.log(
            `${logPrefix} Akun langsung bergabung ke grup publik. Mode Dry Run aktif: skip membuka composer/posting.`
          );
          return {
            action: 'return',
            result: {
              status: 'posted',
              dryRun: true,
              postedAt: new Date().toISOString(),
              uploadedImagesCount: 0,
              dryRunNote: 'Berhasil join grup (Dry Run: skip posting)',
              joinedNow: true,
            },
          };
        }

        console.log(
          `${logPrefix} Akun langsung bergabung ke grup publik! Melanjutkan ke proses posting...`
        );
        return { action: 'continue_as_joined', joinedNow: true };
      }

      if (postState === 'not_joined' && checkAttempt === 1) {
        console.warn(
          `${logPrefix} Tombol Gabung masih muncul setelah diklik (kemungkinan gagal atau dibatasi).`
        );
        return {
          action: 'return',
          result: {
            status: 'not_joined',
            reason: 'Akun belum bergabung di grup ini',
            joinRequested: false,
            membershipState: 'not_joined',
          },
        };
      }
    }

    return {
      action: 'return',
      result: {
        status: 'not_joined',
        reason: 'Permintaan gabung dikirim (menunggu ACC admin)',
        joinRequested: true,
        membershipState: 'pending_approval',
      },
    };
  }

  console.log(`${logPrefix} Akun belum bergabung di grup ini dan autoJoinIfNeeded nonaktif.`);
  return {
    action: 'return',
    result: {
      status: 'not_joined',
      reason: 'Akun belum bergabung di grup ini',
      joinRequested: false,
      membershipState: 'not_joined',
    },
  };
}

/**
 * Simulate human reading behavior on a Facebook group page before opening the composer:
 * smooth scroll down 200-350px, brief read pause 300-500ms, then scroll slightly back up.
 */
export async function simulateHumanGroupWarmup(page: Page, logPrefix = '[poster]'): Promise<void> {
  const scrollDownPx = randomInt(200, 350);
  console.log(`${logPrefix} Simulasi baca grup: scroll turun ${scrollDownPx}px...`);
  await page
    .evaluate((distance) => {
      window.scrollBy({ top: distance, behavior: 'smooth' });
    }, scrollDownPx)
    .catch(() => {});

  const pauseMs = randomInt(300, 500);
  await sleep(pauseMs);

  const scrollUpPx = randomInt(60, Math.min(150, scrollDownPx));
  await page
    .evaluate((distance) => {
      window.scrollBy({ top: -distance, behavior: 'smooth' });
    }, scrollUpPx)
    .catch(() => {});

  await sleep(randomInt(150, 250));
}

const BAN_OR_RESTRICTION_PATTERNS: string[] = [
  'anda diblokir sementara',
  "you're temporarily blocked",
  'you’re temporarily blocked',
  'you are temporarily blocked',
  'membatasi seberapa sering anda dapat memposting',
  'limit how often you can post',
  'akun anda telah dinonaktifkan',
  'your account has been disabled',
  'kami menangguhkan akun anda',
  'we suspended your account',
  'fitur ini tidak tersedia untuk anda saat ini',
  "this feature isn't available",
  'this feature isn’t available',
  'akun anda dikunci',
  'your account has been locked',
];

/**
 * Inspect current URL and visible page/modal text for Facebook checkpoints, forced logouts,
 * temporary posting blocks, or account bans/suspensions.
 */
export async function detectAccountBanOrRestriction(page: Page): Promise<AccountBanCheckResult> {
  const currentUrl = page.url().toLowerCase();
  if (
    currentUrl.includes('/checkpoint/') ||
    currentUrl.includes('/checkpoint') ||
    currentUrl.includes('/login/') ||
    currentUrl.includes('login.php') ||
    currentUrl.includes('/disabled/') ||
    currentUrl.includes('/disabled') ||
    currentUrl.includes('/locked/') ||
    currentUrl.includes('/locked') ||
    currentUrl.includes('/two_step_verification') ||
    currentUrl.includes('/authentication') ||
    currentUrl.includes('/recover') ||
    currentUrl.includes('accountscenter')
  ) {
    return {
      banned: true,
      reason: 'Akun terkena checkpoint atau sesi logout',
    };
  }

  const pageText = await page
    .evaluate(() => {
      const parts: string[] = [];
      if (document.body?.innerText) {
        parts.push(document.body.innerText);
      }
      const overlays = document.querySelectorAll('[role="dialog"], [role="alert"]');
      overlays.forEach((node) => {
        const text = (node as HTMLElement).innerText;
        if (text) {
          parts.push(text);
        }
      });
      return parts.join('\n').replace(/\s+/g, ' ').toLowerCase();
    })
    .catch(() => '');

  if (pageText) {
    for (const pattern of BAN_OR_RESTRICTION_PATTERNS) {
      if (pageText.includes(pattern)) {
        return {
          banned: true,
          reason: `Terdeteksi pembatasan/banned Facebook: "${pattern}"`,
        };
      }
    }
  }

  return { banned: false };
}

async function captureBanScreenshot(page: Page, artifactTag: string): Promise<string | undefined> {
  const screenshotPath = path.join(
    config.paths.screenshotsDir,
    `error-banned-${artifactTag}-${formatTimestamp()}.png`
  );
  try {
    fs.mkdirSync(config.paths.screenshotsDir, { recursive: true });
    await page.screenshot({ path: screenshotPath });
    return screenshotPath;
  } catch {
    return undefined;
  }
}

/**
 * Scroll the group feed to center the newly submitted post (and its attached photos)
 * before capturing the `After` screenshot, or scroll past header banners if moderated.
 */
async function scrollToNewlySubmittedGroupPost(
  page: Page,
  caption: string,
  logPrefix: string
): Promise<void> {
  const normalizeText = (value: string): string =>
    value.replace(/\u200B/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

  const firstNonEmptyLine =
    caption
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? '';

  const candidateSnippets = [
    normalizeText(firstNonEmptyLine).slice(0, 36),
    normalizeText(firstNonEmptyLine.replace(/^[^a-z0-9]+/i, '')).slice(0, 32),
    normalizeText(caption).slice(0, 36),
  ];

  const snippets: string[] = [];
  for (const snippet of candidateSnippets) {
    if (snippet.length >= 6 && !snippets.includes(snippet)) {
      snippets.push(snippet);
    }
  }

  const scrollResult = await page
    .evaluate(
      ({ snippets: targetSnippets }) => {
        const normalize = (value: string): string =>
          value.replace(/\u200B/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

        const feed = document.querySelector('div[role="feed"]');
        let matched: Element | null = null;
        let matchedBy = '';

        if (feed) {
          const rawCandidates = Array.from(
            feed.querySelectorAll('[role="article"], [data-pagelet*="FeedUnit"]')
          );
          const cards = rawCandidates.filter((el) => {
            if (el.matches('[role="article"]') && el.parentElement?.closest('[role="article"]')) {
              return false;
            }
            if (!el.matches('[role="article"]') && el.querySelector('[role="article"]')) {
              return false;
            }
            const rect = el.getBoundingClientRect();
            return rect.width >= 120 && rect.height >= 60;
          });

          const inspectLimit = Math.min(cards.length, 12);

          if (targetSnippets.length > 0) {
            for (let i = 0; i < inspectLimit; i++) {
              const card = cards[i];
              const cardText = normalize((card as HTMLElement).innerText || card.textContent || '');
              if (cardText && targetSnippets.some((snippet) => cardText.includes(snippet))) {
                matched = card;
                matchedBy = 'caption';
                break;
              }
            }
          }

          if (!matched) {
            for (let i = 0; i < inspectLimit; i++) {
              const card = cards[i];
              const cardText = normalize((card as HTMLElement).innerText || card.textContent || '');
              const hasTimestampText = /(?:^|\s|·)(baru saja|just now)(?:\s|·|$)/i.test(cardText);
              const hasTimestampEl = Array.from(card.querySelectorAll('a, span')).some((node) => {
                const aria = normalize(node.getAttribute('aria-label') || '');
                const txt = normalize((node as HTMLElement).innerText || node.textContent || '');
                return /^(baru saja|just now)$/i.test(aria) || /^(baru saja|just now)$/i.test(txt);
              });
              if (hasTimestampText || hasTimestampEl) {
                matched = card;
                matchedBy = 'timestamp';
                break;
              }
            }
          }
        }

        if (matched) {
          matched.scrollIntoView({ behavior: 'instant', block: 'center' });
          const rect = matched.getBoundingClientRect();
          const safeTopOffset = 72;
          if (rect.top < safeTopOffset) {
            window.scrollBy(0, Math.round(rect.top - safeTopOffset));
          } else {
            const shiftY = Math.min(90, Math.max(0, Math.round(rect.top - safeTopOffset)));
            if (shiftY > 0) {
              window.scrollBy(0, shiftY);
            }
          }
          return { found: true, matchedBy, scrollY: Math.round(window.scrollY) };
        }

        window.scrollTo(0, 340);
        return { found: false, matchedBy: 'fallback', scrollY: Math.round(window.scrollY) };
      },
      { snippets }
    )
    .catch(() => null);

  if (scrollResult?.found) {
    console.log(
      `${logPrefix} Scroll ke postingan baru (${scrollResult.matchedBy}) pada scrollY=${scrollResult.scrollY}.`
    );
  } else {
    console.log(
      `${logPrefix} Postingan baru belum terlihat di feed (kemungkinan moderasi), scroll ke area status (${scrollResult?.scrollY ?? 340}px).`
    );
  }
}

async function waitForPostSubmitConfirmation(
  page: Page,
  logPrefix: string,
  maxWaitMs = 4_000
): Promise<AccountBanCheckResult> {
  const deadline = Date.now() + maxWaitMs;
  await sleep(500);

  const initialBanCheck = await detectAccountBanOrRestriction(page);
  if (initialBanCheck.banned) {
    return initialBanCheck;
  }

  const toastOrModerationLocator = page
    .locator('[role="alert"], [role="status"]')
    .filter({
      hasText:
        /postingan anda|your post|menunggu persetujuan|pending approval|terkirim|submitted|diposting|posted|sedang ditinjau|being reviewed|terima kasih|thank you/i,
    })
    .first();

  const remainingForToast = Math.min(1_500, Math.max(0, deadline - Date.now()));
  if (remainingForToast > 0) {
    const alreadyVisible = await toastOrModerationLocator.isVisible().catch(() => false);
    if (!alreadyVisible) {
      await toastOrModerationLocator
        .waitFor({ state: 'visible', timeout: remainingForToast })
        .catch(() => {});
    }
  }

  if (await toastOrModerationLocator.isVisible().catch(() => false)) {
    const toastText = await toastOrModerationLocator
      .evaluate((el) =>
        ((el as HTMLElement).innerText || el.textContent || '').replace(/\s+/g, ' ').trim()
      )
      .catch(() => '');
    if (toastText) {
      console.log(
        `${logPrefix} Konfirmasi/toast pasca-Post terdeteksi: "${toastText.slice(0, 120)}"`
      );
    }
    const postToastBanCheck = await detectAccountBanOrRestriction(page);
    if (postToastBanCheck.banned) {
      return postToastBanCheck;
    }
    const briefSettle = Math.min(250, Math.max(0, deadline - Date.now()));
    if (briefSettle > 0) {
      await sleep(briefSettle);
    }
    return { banned: false };
  }

  return detectAccountBanOrRestriction(page);
}

const MARKETPLACE_MANUAL_REQUIRED_REASON =
  'Grup format Marketplace (Tawarkan kendaraan) butuh input manual';

interface ParsedVehicleListingFields {
  year: string | null;
  make: string;
  model: string;
  price: string;
  description: string;
}

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeVehicleMake(rawMake: string): string {
  const lower = rawMake.trim().toLowerCase().replace(/\s+/g, ' ');
  if (lower.startsWith('ud')) return 'UD Trucks';
  if (lower.startsWith('mercedes')) return 'Mercedes';
  if (lower === 'mitsubishi') return 'Mitsubishi';
  if (lower === 'fuso') return 'Fuso';
  if (lower === 'isuzu') return 'Isuzu';
  if (lower === 'hino') return 'Hino';
  return 'Hino';
}

/**
 * Extract structured vehicle listing fields (year, make, model, price, description)
 * from a job caption for Facebook Marketplace vehicle group forms.
 */
function parseVehicleListingFields(caption: string): ParsedVehicleListingFields {
  const description = caption.trim();

  const yearExplicitMatch = description.match(/\b(?:tahun|thn|th\.?)\s*(20\d{2})\b/i);
  const yearFallbackMatch = description.match(/\b(20[0-3]\d)\b/);
  const year = yearExplicitMatch?.[1] ?? yearFallbackMatch?.[1] ?? null;

  const makeRegex = /\b(ud\s+trucks|mercedes(?:-benz)?|mitsubishi|fuso|isuzu|hino)\b/i;
  const makeMatch = description.match(makeRegex);
  const make = makeMatch ? normalizeVehicleMake(makeMatch[1]) : 'Hino';

  const sentences = description
    .split(/[.!?\r\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const primarySentence =
    (makeMatch ? sentences.find((s) => makeRegex.test(s)) : undefined) ?? sentences[0] ?? '';

  let rawModel = '';
  if (primarySentence) {
    const sentenceMakeMatch = primarySentence.match(makeRegex);
    if (sentenceMakeMatch && sentenceMakeMatch.index !== undefined) {
      rawModel = primarySentence.slice(sentenceMakeMatch.index + sentenceMakeMatch[0].length);
    } else {
      rawModel = primarySentence;
    }

    const stopMatch = rawModel.match(
      /(?:[,;:|()]|\b(?:tahun|thn|th\.?|20\d{2}|ready|tersedia|siap|silakan|monggo|minat|wa|telp|hubungi|harga|rp|nego|index|kontak)\b)/i
    );
    if (stopMatch && stopMatch.index !== undefined) {
      rawModel = rawModel.slice(0, stopMatch.index);
    }
    rawModel = rawModel.replace(/^[\s:,\-–—]+|[\s:,\-–—]+$/g, '').trim();
  }

  if (rawModel.length < 2) {
    const fallbackText = (sentences[0] ?? description)
      .replace(/\b(?:tahun|thn|th\.?)\s*20\d{2}\b/gi, '')
      .replace(/\b20\d{2}\b/g, '')
      .replace(/\b(?:ready|stok|unit|siap|kerja|jalan|juragan|bosku|assalamualaikum)\b/gi, '')
      .replace(/\s+/g, ' ')
      .replace(/^[\s:,\-–—]+|[\s:,\-–—]+$/g, '')
      .trim();
    rawModel = fallbackText.slice(0, 40).trim();
  }

  const model = (rawModel || 'Truk Komersial').slice(0, 50).trim();

  let price = '0';
  const jutaMatch = description.match(
    /(?:harga|rp\.?)\s*:?\s*(?:rp\.?\s*)?(\d+(?:[.,]\d+)?)\s*(jt|juta)\b/i
  );
  const miliarMatch = description.match(
    /(?:harga|rp\.?)\s*:?\s*(?:rp\.?\s*)?(\d+(?:[.,]\d+)?)\s*(m|miliar|milyar)\b/i
  );
  const formattedRpMatch = description.match(/(?:rp\.?\s*)(\d{1,3}(?:[.,]\d{3}){2,})\b/i);
  const plainPriceMatch = description.match(/\bharga\s*:?\s*(?:rp\.?\s*)?(\d{6,11})\b/i);

  if (jutaMatch) {
    const numeric = Number.parseFloat(jutaMatch[1].replace(',', '.'));
    if (Number.isFinite(numeric) && numeric > 0) {
      price = String(Math.round(numeric * 1_000_000));
    }
  } else if (miliarMatch) {
    const numeric = Number.parseFloat(miliarMatch[1].replace(',', '.'));
    if (Number.isFinite(numeric) && numeric > 0) {
      price = String(Math.round(numeric * 1_000_000_000));
    }
  } else if (formattedRpMatch) {
    const digits = formattedRpMatch[1].replace(/[.,]/g, '');
    if (digits) {
      price = digits;
    }
  } else if (plainPriceMatch) {
    price = plainPriceMatch[1];
  }

  return { year, make, model, price, description };
}

async function closeMarketplaceModalSafely(page: Page, logPrefix: string): Promise<void> {
  console.log(`${logPrefix} Menutup modal Marketplace dengan Escape...`);
  await page.keyboard.press('Escape').catch(() => {});
  await sleep(400);

  const dialogs = page.locator('div[role="dialog"]');
  const count = Math.min(await dialogs.count().catch(() => 0), 6);
  for (let i = 0; i < count; i++) {
    const dialog = dialogs.nth(i);
    if (!(await dialog.isVisible().catch(() => false))) {
      continue;
    }
    const discardBtn = dialog
      .getByRole('button', { name: /^(buang|keluar|leave|discard|tutup|close)$/i })
      .first();
    if (await discardBtn.isVisible().catch(() => false)) {
      await discardBtn.click().catch(() => {});
      await sleep(300);
      break;
    }
  }
}

async function selectMarketplaceDropdown(
  page: Page,
  modal: Locator,
  labelRegex: RegExp,
  optionPatterns: RegExp[],
  logPrefix: string,
  fieldName: string
): Promise<boolean> {
  const triggerCandidates: Locator[] = [
    modal.getByRole('combobox', { name: labelRegex }).first(),
    modal.locator('label').filter({ hasText: labelRegex }).first(),
    modal.getByRole('button', { name: labelRegex }).first(),
  ];

  let activeTrigger: Locator | null = null;
  for (const candidate of triggerCandidates) {
    if (await candidate.isVisible().catch(() => false)) {
      activeTrigger = candidate;
      break;
    }
  }

  if (!activeTrigger) {
    console.warn(`${logPrefix} Dropdown "${fieldName}" tidak ditemukan di modal Marketplace.`);
    return false;
  }

  await activeTrigger.scrollIntoViewIfNeeded().catch(() => {});
  await activeTrigger.click().catch(() => {});
  await sleep(500);

  const optionLocator = page.locator(
    '[role="option"], [role="menuitem"], [role="menuitemradio"]'
  );
  const optionCount = Math.min(await optionLocator.count().catch(() => 0), 150);

  for (const pattern of optionPatterns) {
    for (let i = 0; i < optionCount; i++) {
      const option = optionLocator.nth(i);
      if (!(await option.isVisible().catch(() => false))) {
        continue;
      }
      const optionText = await option
        .evaluate((el) => ((el as HTMLElement).innerText || el.textContent || '').trim())
        .catch(() => '');
      if (!optionText || !pattern.test(optionText)) {
        continue;
      }
      await option.scrollIntoViewIfNeeded().catch(() => {});
      await option.click().catch(() => {});
      await sleep(350);
      console.log(`${logPrefix} Dropdown "${fieldName}" dipilih: "${optionText}".`);
      return true;
    }
  }

  const listboxOpen = await page
    .locator('[role="listbox"]')
    .first()
    .isVisible()
    .catch(() => false);
  if (listboxOpen) {
    await activeTrigger.click().catch(() => {});
    await sleep(200);
  }

  console.warn(`${logPrefix} Tidak ada opsi cocok untuk dropdown "${fieldName}".`);
  return false;
}

async function fillMarketplaceInput(
  page: Page,
  modal: Locator,
  labelRegex: RegExp,
  value: string,
  logPrefix: string,
  fieldName: string,
  allowDropdownFallback = false
): Promise<boolean> {
  if (!value) {
    return false;
  }

  const inputCandidates: Locator[] = [
    modal.locator('label').filter({ hasText: labelRegex }).locator('input, textarea').first(),
    modal.getByLabel(labelRegex).first(),
  ];

  let targetInput: Locator | null = null;
  for (const candidate of inputCandidates) {
    if (!(await candidate.isVisible().catch(() => false))) {
      continue;
    }
    const tagName = await candidate
      .evaluate((el) => el.tagName.toUpperCase())
      .catch(() => '');
    if (tagName === 'INPUT' || tagName === 'TEXTAREA') {
      targetInput = candidate;
      break;
    }
    const nested = candidate.locator('input, textarea').first();
    if (await nested.isVisible().catch(() => false)) {
      targetInput = nested;
      break;
    }
  }

  if (!targetInput) {
    const allInputs = modal.locator('input, textarea');
    const totalInputs = Math.min(await allInputs.count().catch(() => 0), 30);
    for (let i = 0; i < totalInputs; i++) {
      const inp = allInputs.nth(i);
      if (!(await inp.isVisible().catch(() => false))) {
        continue;
      }
      const attrs = await inp
        .evaluate((el) => `${el.getAttribute('aria-label') || ''} ${el.getAttribute('placeholder') || ''}`)
        .catch(() => '');
      if (labelRegex.test(attrs)) {
        targetInput = inp;
        break;
      }
    }
  }

  if (targetInput) {
    await targetInput.scrollIntoViewIfNeeded().catch(() => {});
    await targetInput.click().catch(() => {});
    await targetInput.fill(value).catch(() => {});
    await sleep(250);

    if (allowDropdownFallback) {
      const escaped = escapeRegexLiteral(value);
      const exactRe = new RegExp(`^${escaped}$`, 'i');
      const partialRe = new RegExp(escaped, 'i');
      const suggestions = page.locator('[role="option"]');
      const sugCount = Math.min(await suggestions.count().catch(() => 0), 20);
      for (const pat of [exactRe, partialRe]) {
        let matchedSuggestion = false;
        for (let i = 0; i < sugCount; i++) {
          const sug = suggestions.nth(i);
          if (!(await sug.isVisible().catch(() => false))) {
            continue;
          }
          const txt = await sug
            .evaluate((el) => ((el as HTMLElement).innerText || el.textContent || '').trim())
            .catch(() => '');
          if (txt && pat.test(txt)) {
            await sug.click().catch(() => {});
            await sleep(250);
            matchedSuggestion = true;
            break;
          }
        }
        if (matchedSuggestion) {
          break;
        }
      }
    }

    console.log(`${logPrefix} Kolom "${fieldName}" diisi: "${value}".`);
    return true;
  }

  if (allowDropdownFallback) {
    const escaped = escapeRegexLiteral(value);
    return selectMarketplaceDropdown(
      page,
      modal,
      labelRegex,
      [new RegExp(`^${escaped}$`, 'i'), new RegExp(escaped, 'i'), /lainnya|other/i],
      logPrefix,
      fieldName
    );
  }

  console.warn(`${logPrefix} Kolom input "${fieldName}" tidak ditemukan di modal Marketplace.`);
  return false;
}

async function fillMarketplaceDescription(
  page: Page,
  modal: Locator,
  caption: string,
  logPrefix: string
): Promise<boolean> {
  const descRegex = /keterangan|deskripsi|description/i;
  const candidates: Locator[] = [
    modal
      .locator('label')
      .filter({ hasText: descRegex })
      .locator('textarea, div[role="textbox"][contenteditable="true"]')
      .first(),
    modal.getByLabel(descRegex).first(),
    modal.locator('div[role="textbox"][contenteditable="true"]').last(),
    modal.locator('textarea').last(),
  ];

  for (const candidate of candidates) {
    if (!(await candidate.isVisible().catch(() => false))) {
      continue;
    }

    const isField = await candidate
      .evaluate(
        (el) =>
          el.tagName === 'TEXTAREA' ||
          el.tagName === 'INPUT' ||
          el.getAttribute('role') === 'textbox'
      )
      .catch(() => false);
    const target = isField
      ? candidate
      : candidate.locator('textarea, div[role="textbox"][contenteditable="true"]').first();

    if (!(await target.isVisible().catch(() => false))) {
      continue;
    }

    await fillComposerTextFast(page, target, caption);
    const current = await readComposerText(target);
    if (!current) {
      await target.fill(caption).catch(() => {});
    }
    console.log(`${logPrefix} Keterangan/Description Marketplace berhasil diisi.`);
    return true;
  }

  console.warn(`${logPrefix} Kolom Keterangan/Description tidak ditemukan di modal Marketplace.`);
  return false;
}

/**
 * Priority 2 for Marketplace-formatted groups: open the "Tawarkan kendaraan Anda" / "Sell a vehicle"
 * modal, auto-fill all vehicle listing fields, upload photos, and publish unless manual input is required.
 */
async function postToMarketplaceVehicleModal(
  page: Page,
  vehicleTrigger: Locator,
  options: PostToGroupOptions,
  artifactTag: string,
  logPrefix: string,
  emitStep: (step: PostStepKey, label: string, stepIndex: number, detail?: string) => void,
  joinedNow: boolean
): Promise<PostToGroupResult> {
  emitStep('open_composer', 'Membuka form Marketplace (Tawarkan kendaraan)', 5);
  await vehicleTrigger.scrollIntoViewIfNeeded().catch(() => {});
  await vehicleTrigger.click();

  const vehicleDialog = page
    .locator('div[role="dialog"]')
    .filter({
      has: page.locator('input[type="file"]'),
    })
    .first();
  const namedDialog = page
    .locator('div[role="dialog"]')
    .filter({
      hasText: /tawarkan kendaraan|sell a vehicle|jenis kendaraan|vehicle type|harga|price/i,
    })
    .first();
  const anyDialog = page.locator('div[role="dialog"]').last();

  await Promise.race([
    vehicleDialog.waitFor({ state: 'visible', timeout: 12_000 }),
    namedDialog.waitFor({ state: 'visible', timeout: 12_000 }),
    anyDialog.waitFor({ state: 'visible', timeout: 12_000 }),
  ]).catch(() => {});

  const vehicleReview = await handleParticipantReviewModal(page, logPrefix);
  if (vehicleReview.blocked) {
    return {
      status: 'restricted',
      reason: vehicleReview.reason ?? PARTICIPANT_REVIEW_MANUAL_REQUIRED_REASON,
    };
  }
  if (vehicleReview.handled) {
    await sleep(1_000);
    await vehicleTrigger.scrollIntoViewIfNeeded().catch(() => {});
    await vehicleTrigger.click().catch(() => {});
    await Promise.race([
      vehicleDialog.waitFor({ state: 'visible', timeout: 12_000 }),
      namedDialog.waitFor({ state: 'visible', timeout: 12_000 }),
      anyDialog.waitFor({ state: 'visible', timeout: 12_000 }),
    ]).catch(() => {});
  }

  let modal: Locator | null = null;
  for (const candidate of [vehicleDialog, namedDialog, anyDialog]) {
    if (await candidate.isVisible().catch(() => false)) {
      modal = candidate;
      break;
    }
  }

  if (!modal) {
    console.warn(`${logPrefix} Modal form "Tawarkan kendaraan Anda" tidak muncul setelah diklik.`);
    return { status: 'restricted', reason: MARKETPLACE_MANUAL_REQUIRED_REASON };
  }

  await sleep(1_000);
  console.log(`${logPrefix} Modal form Marketplace kendaraan terbuka.`);

  emitStep('upload_images', 'Mengunggah media unit ke form Marketplace', 6, options.imagesDir);
  const uploadResult = await uploadMediaToComposer(
    page,
    modal,
    { imagesDir: options.imagesDir, expectMedia: options.expectMedia, jobId: options.jobId },
    logPrefix
  );
  const uploadedImagesCount = uploadResult.uploadedCount;

  emitStep('fill_caption', 'Mengisi detail kendaraan & keterangan Marketplace', 7);
  const parsed = parseVehicleListingFields(options.caption);
  console.log(
    `${logPrefix} Hasil ekstraksi kendaraan: jenis=Truk/Komersial, tahun=${parsed.year ?? '-'}, merek=${parsed.make}, model="${parsed.model}", harga=${parsed.price}.`
  );

  await selectMarketplaceDropdown(
    page,
    modal,
    /jenis kendaraan|vehicle type/i,
    [/truk|truck|komersial|commercial/i, /lainnya|other/i],
    logPrefix,
    'Jenis kendaraan'
  );
  await sleep(700);

  if (parsed.year) {
    const yearSelected = await selectMarketplaceDropdown(
      page,
      modal,
      /\btahun\b|\byear\b/i,
      [new RegExp(`^${parsed.year}$`), new RegExp(`\\b${parsed.year}\\b`)],
      logPrefix,
      'Tahun'
    );
    if (!yearSelected) {
      await fillMarketplaceInput(page, modal, /\btahun\b|\byear\b/i, parsed.year, logPrefix, 'Tahun');
    }
  }

  await fillMarketplaceInput(page, modal, /\bmerek\b|\bmake\b/i, parsed.make, logPrefix, 'Merek', true);
  await fillMarketplaceInput(page, modal, /\bmodel\b/i, parsed.model, logPrefix, 'Model', true);
  await fillMarketplaceInput(
    page,
    modal,
    /\bharga\b|\bprice\b/i,
    parsed.price,
    logPrefix,
    'Harga',
    false
  );
  await fillMarketplaceDescription(page, modal, options.caption, logPrefix);

  emitStep('capture_before', 'Mengambil screenshot sebelum terbitkan listing', 8);
  await sleep(350);
  const beforeScreenshotPath = path.join(
    config.paths.screenshotsDir,
    `before-post-${artifactTag}-${formatTimestamp()}.png`
  );
  await page.screenshot({ path: beforeScreenshotPath });
  console.log(`${logPrefix} Screenshot sebelum Terbitkan disimpan: ${beforeScreenshotPath}`);

  emitStep(
    'submit_post',
    options.dryRun
      ? 'Simulasi DRY_RUN Marketplace (menahan modal)'
      : 'Mengirim listing Marketplace',
    9
  );

  const getActiveDialog = async (): Promise<Locator> => {
    if (await modal.isVisible().catch(() => false)) {
      return modal;
    }
    return page.locator('div[role="dialog"]').last();
  };

  if (options.dryRun) {
    const activeDialog = await getActiveDialog();
    const nextBtn = activeDialog.getByRole('button', { name: /^(selanjutnya|next)$/i }).last();
    const publishBtn = activeDialog
      .getByRole('button', { name: /^(terbitkan|post|posting|publish|kirim)$/i })
      .last();

    const targetBtn = (await nextBtn.isVisible().catch(() => false))
      ? nextBtn
      : (await publishBtn.isVisible().catch(() => false))
        ? publishBtn
        : null;

    if (!targetBtn || !(await waitForButtonEnabled(targetBtn, uploadResult.hasVideo ? 60_000 : 1_500))) {
      await closeMarketplaceModalSafely(page, logPrefix);
      return { status: 'restricted', reason: MARKETPLACE_MANUAL_REQUIRED_REASON };
    }

    console.log(
      `${logPrefix} Mode DRY_RUN=true aktif. Menahan modal Marketplace 4 detik untuk inspeksi...`
    );
    await sleep(4_000);
    return {
      status: 'posted',
      dryRun: true,
      postedAt: new Date().toISOString(),
      beforeScreenshotPath,
      uploadedImagesCount,
      ...(joinedNow ? { joinedNow: true } : {}),
    };
  }

  for (let stepIdx = 0; stepIdx < 2; stepIdx++) {
    const activeDialog = await getActiveDialog();
    const publishBtn = activeDialog
      .getByRole('button', { name: /^(terbitkan|post|posting|publish|kirim)$/i })
      .last();
    if (await publishBtn.isVisible().catch(() => false)) {
      break;
    }

    const nextBtn = activeDialog.getByRole('button', { name: /^(selanjutnya|next)$/i }).last();
    if (!(await nextBtn.isVisible().catch(() => false))) {
      break;
    }

    if (!(await waitForButtonEnabled(nextBtn, uploadResult.hasVideo ? 60_000 : 2_000))) {
      console.warn(`${logPrefix} Tombol "Selanjutnya/Next" tetap nonaktif pada form Marketplace.`);
      await closeMarketplaceModalSafely(page, logPrefix);
      return { status: 'restricted', reason: MARKETPLACE_MANUAL_REQUIRED_REASON };
    }

    console.log(`${logPrefix} Mengeklik tombol "Selanjutnya/Next" Marketplace...`);
    await nextBtn.click();
    await sleep(1_500);
  }

  const finalDialog = await getActiveDialog();
  const publishBtn = finalDialog
    .getByRole('button', { name: /^(terbitkan|post|posting|publish|kirim)$/i })
    .last();

  if (
    !(await publishBtn.isVisible().catch(() => false)) ||
    !(await waitForButtonEnabled(publishBtn, uploadResult.hasVideo ? 60_000 : 2_500))
  ) {
    console.warn(
      `${logPrefix} Tombol Terbitkan/Post tidak tersedia atau tetap nonaktif pada form Marketplace.`
    );
    await closeMarketplaceModalSafely(page, logPrefix);
    return { status: 'restricted', reason: MARKETPLACE_MANUAL_REQUIRED_REASON };
  }

  console.log(`${logPrefix} Mengeklik tombol Terbitkan/Post Marketplace...`);
  await publishBtn.click();

  let detachedEarly = false;
  try {
    await finalDialog.waitFor({ state: 'detached', timeout: 2_500 });
    detachedEarly = true;
  } catch {
    const immediateBanCheck = await detectAccountBanOrRestriction(page);
    if (immediateBanCheck.banned) {
      const screenshotPath = await captureBanScreenshot(page, artifactTag);
      return {
        status: 'account_banned',
        reason: immediateBanCheck.reason ?? 'Akun terkena pembatasan/banned setelah klik Terbitkan',
        screenshotPath,
      };
    }
  }

  if (!detachedEarly) {
    try {
      await finalDialog.waitFor({
        state: 'detached',
        timeout: uploadResult.hasVideo
          ? VIDEO_POST_DETACH_REMAINING_TIMEOUT_MS
          : IMAGE_POST_DETACH_REMAINING_TIMEOUT_MS,
      });
    } catch {
      const timeoutBanCheck = await detectAccountBanOrRestriction(page);
      if (timeoutBanCheck.banned) {
        const screenshotPath = await captureBanScreenshot(page, artifactTag);
        return {
          status: 'account_banned',
          reason:
            timeoutBanCheck.reason ?? 'Akun terkena pembatasan/banned saat mengirim listing Marketplace',
          screenshotPath,
        };
      }

      console.warn(
        `${logPrefix} Modal Marketplace belum tertutup setelah klik Terbitkan (butuh input wajib khusus).`
      );
      await closeMarketplaceModalSafely(page, logPrefix);
      return { status: 'restricted', reason: MARKETPLACE_MANUAL_REQUIRED_REASON };
    }
  }

  const postDetachBanCheck = await waitForPostSubmitConfirmation(page, logPrefix, 4_000);
  if (postDetachBanCheck.banned) {
    const screenshotPath = await captureBanScreenshot(page, artifactTag);
    return {
      status: 'account_banned',
      reason: postDetachBanCheck.reason ?? 'Akun terkena pembatasan/banned setelah terbitkan listing',
      screenshotPath,
    };
  }

  emitStep('capture_after', 'Mengambil screenshot bukti setelah terbitkan listing', 10);
  await scrollToNewlySubmittedGroupPost(page, options.caption, logPrefix);
  await sleep(250);
  const afterScreenshotPath = path.join(
    config.paths.screenshotsDir,
    `after-post-${artifactTag}-${formatTimestamp()}.png`
  );
  await page.screenshot({ path: afterScreenshotPath, fullPage: false });
  console.log(`${logPrefix} Screenshot bukti setelah Terbitkan disimpan: ${afterScreenshotPath}`);
  console.log(`${logPrefix} Posting Marketplace grup selesai!`);

  return {
    status: 'posted',
    dryRun: false,
    postedAt: new Date().toISOString(),
    beforeScreenshotPath,
    afterScreenshotPath,
    uploadedImagesCount,
    ...(joinedNow ? { joinedNow: true } : {}),
  };
}

/**
 * Verify Facebook session, open a target group's composer, upload images, type caption,
 * capture screenshots, and submit the post unless dryRun is enabled.
 */
export async function postToFacebookGroup(
  context: BrowserContext,
  page: Page,
  options: PostToGroupOptions
): Promise<PostToGroupResult> {
  const groupUrl = options.groupUrl.trim();
  if (!groupUrl || !groupUrl.toLowerCase().includes('facebook.com')) {
    throw new Error(`URL grup Facebook tidak valid: "${options.groupUrl}"`);
  }

  const logPrefix = options.logPrefix ?? `[poster][${options.profileName}]`;
  const artifactTag = buildArtifactTag(options.profileName, options.jobId);
  const prevalidatedMedia = validateJobMediaOrThrow({
    imagesDir: options.imagesDir,
    expectMedia: options.expectMedia,
    jobId: options.jobId,
  });
  const totalSteps = options.dryRun ? 9 : 10;
  const emitStep = (step: PostStepKey, label: string, stepIndex: number, detail?: string) => {
    options.onStep?.({ step, label, stepIndex, totalSteps, detail });
  };

  try {
    await closeStrayTabs(context, page);

    const runInitialSessionVerification = async (): Promise<PostToGroupAccountBannedResult | null> => {
      emitStep('check_session', 'Memeriksa sesi login Facebook', 1);
      console.log(`${logPrefix} Memeriksa status login di https://www.facebook.com/ ...`);
      await navigateWithBlankRecovery(page, 'https://www.facebook.com/', logPrefix, false);
      const homeBanCheck = await detectAccountBanOrRestriction(page);
      if (homeBanCheck.banned) {
        const screenshotPath = await captureBanScreenshot(page, artifactTag);
        return {
          status: 'account_banned',
          reason: homeBanCheck.reason ?? 'Akun terkena checkpoint atau sesi logout',
          screenshotPath,
        };
      }
      await assertAuthenticated(context, page, options.profileName, artifactTag);
      console.log(`${logPrefix} Session login valid.`);
      options.onSessionVerified?.();
      return null;
    };

    // Step A: Verify active Facebook session (once per shift unless redirected to login/checkpoint)
    if (!options.skipInitialSessionCheck) {
      const bannedResult = await runInitialSessionVerification();
      if (bannedResult) {
        return bannedResult;
      }
    } else {
      console.log(
        `${logPrefix} Sesi shift aktif (keep-alive): langsung menuju grup target tanpa singgah ke beranda Facebook.`
      );
    }

    // Step B: Navigate to Target Group
    emitStep('open_group', 'Membuka halaman grup target', 2, groupUrl);
    console.log(`${logPrefix} Navigasi ke grup target: ${groupUrl}`);
    await navigateWithBlankRecovery(page, groupUrl, logPrefix, true);

    if (options.skipInitialSessionCheck && (await isLoginOrCheckpointDetected(page))) {
      console.warn(
        `${logPrefix} Halaman grup terdeteksi mengarah ke login/checkpoint (${page.url()}). Mengulang verifikasi sesi...`
      );
      const bannedResult = await runInitialSessionVerification();
      if (bannedResult) {
        return bannedResult;
      }
      console.log(`${logPrefix} Navigasi ulang ke grup target: ${groupUrl}`);
      await navigateWithBlankRecovery(page, groupUrl, logPrefix, true);
    }

    const stabilizationMs = randomInt(800, 1_200);
    console.log(`${logPrefix} Menunggu stabilisasi render halaman grup (${stabilizationMs}ms)...`);
    await sleep(stabilizationMs);

    const groupReadyLocator = page
      .locator('[role="main"] h1, [role="main"] div[role="button"], div[role="feed"], input[name="email"]')
      .first();
    if (!(await groupReadyLocator.isVisible().catch(() => false))) {
      await groupReadyLocator.waitFor({ state: 'visible', timeout: 3_500 }).catch(() => {});
    }

    const groupBanCheck = await detectAccountBanOrRestriction(page);
    if (groupBanCheck.banned) {
      const screenshotPath = await captureBanScreenshot(page, artifactTag);
      return {
        status: 'account_banned',
        reason: groupBanCheck.reason ?? 'Akun terkena pembatasan/checkpoint di halaman grup',
        screenshotPath,
      };
    }
    await assertAuthenticated(context, page, options.profileName, artifactTag);

    // Step B2: Check group membership status before searching for the composer
    emitStep('check_membership', 'Memeriksa status keanggotaan grup', 3);
    const autoJoinEnabled = Boolean(options.autoJoinIfNeeded || options.autoJoinIfNotJoined);
    let joinedNow = false;
    const membership = await detectGroupMembership(page, logPrefix);
    if (membership.state === 'pending_approval' || membership.state === 'not_joined') {
      const outcome = await autoJoinIfNotJoined(
        page,
        membership,
        autoJoinEnabled,
        options.dryRun,
        logPrefix
      );
      if (outcome.action === 'return') {
        return outcome.result;
      }
      joinedNow = outcome.joinedNow;
    }

    // Fast check: detect locked/paused/admin-only/unavailable group pages before 2x composer retries
    let restrictionCheck = await detectGroupUnpostableOrRestricted(page, logPrefix, 8_000);
    if (restrictionCheck.restricted && restrictionCheck.source === 'timeout') {
      const recheckedMembership = await detectGroupMembership(page, logPrefix);
      if (
        recheckedMembership.state === 'pending_approval' ||
        recheckedMembership.state === 'not_joined' ||
        (recheckedMembership.state === 'join_button_not_found' && autoJoinEnabled)
      ) {
        const outcome = await autoJoinIfNotJoined(
          page,
          recheckedMembership,
          autoJoinEnabled,
          options.dryRun,
          logPrefix
        );
        if (outcome.action === 'return') {
          return outcome.result;
        }
        joinedNow = outcome.joinedNow;
        restrictionCheck = await detectGroupUnpostableOrRestricted(page, logPrefix, 8_000);
      }
    }
    if (restrictionCheck.restricted) {
      console.warn(
        `${logPrefix} Grup tidak dapat diposting (${restrictionCheck.reason}). Langsung dilewati tanpa retry composer.`
      );
      return {
        status: 'restricted',
        reason: restrictionCheck.reason,
      };
    }

    // Step B3: Human reading warmup before opening composer
    emitStep('warmup_group', 'Simulasi baca halaman grup (ritme manusia)', 4);
    await simulateHumanGroupWarmup(page, logPrefix);

    const preComposerReview = await handleParticipantReviewModal(page, logPrefix);
    if (preComposerReview.blocked) {
      return {
        status: 'restricted',
        reason: preComposerReview.reason ?? PARTICIPANT_REVIEW_MANUAL_REQUIRED_REASON,
      };
    }

    let modal: Locator | null = null;
    const isStandardReady = await hasVisibleGroupComposerTrigger(page);
    if (restrictionCheck.marketplaceTrigger || !isStandardReady) {
      await scrollToTop(page);
      // Priority 1: try "Mulai diskusi" / "Start discussion" or the "Diskusi" / "Discussion" tab
      const discussionResult = await trySwitchToDiscussionMode(page, logPrefix);
      if (discussionResult.mode === 'restricted') {
        return {
          status: 'restricted',
          reason: discussionResult.reason,
        };
      }
      if (discussionResult.mode === 'modal_open') {
        modal = discussionResult.modal;
      } else if (discussionResult.mode === 'none') {
        // Priority 2: auto-fill "Tawarkan kendaraan Anda" / "Sell a vehicle" modal
        let sellTrigger = await findMarketplaceSellTrigger(page);
        if (
          (!sellTrigger || sellTrigger.kind !== 'vehicle') &&
          discussionResult.switchedTab &&
          restrictionCheck.marketplaceTrigger?.kind === 'vehicle'
        ) {
          console.log(
            `${logPrefix} Tombol kendaraan tidak ada di tab Diskusi, kembali ke halaman awal grup...`
          );
          await navigateWithBlankRecovery(page, groupUrl, logPrefix, true);
          await sleep(1_200);
          sellTrigger = await findMarketplaceSellTrigger(page);
        }

        if (sellTrigger && sellTrigger.kind === 'vehicle') {
          return await postToMarketplaceVehicleModal(
            page,
            sellTrigger.locator,
            options,
            artifactTag,
            logPrefix,
            emitStep,
            joinedNow
          );
        }

        if (sellTrigger || restrictionCheck.marketplaceTrigger) {
          console.warn(
            `${logPrefix} Grup format Marketplace tanpa tab Diskusi / form kendaraan yang dapat diisi otomatis.`
          );
          return {
            status: 'restricted',
            reason: MARKETPLACE_MANUAL_REQUIRED_REASON,
          };
        }
      }
    }

    // Step C: Open Group Composer Modal
    if (!modal) {
      emitStep('open_composer', 'Membuka kotak composer grup', 5);
      const composerResult = await openGroupComposerModal(page, logPrefix);
      if (composerResult.status === 'restricted') {
        return {
          status: 'restricted',
          reason: composerResult.reason,
        };
      }
      modal = composerResult.modal;
      console.log(`${logPrefix} Modal buat postingan terbuka.`);
    }

    // Step D: Upload images / videos (if present)
    emitStep(
      'upload_images',
      prevalidatedMedia.hasVideo ? 'Mengunggah video & media unit' : 'Mengunggah foto unit',
      6,
      options.imagesDir
    );
    const uploadResult = await uploadMediaToComposer(
      page,
      modal,
      { imagesDir: options.imagesDir, expectMedia: options.expectMedia, jobId: options.jobId },
      logPrefix
    );
    const uploadedImagesCount = uploadResult.uploadedCount;

    // Step E: Fill caption instantaneously
    emitStep('fill_caption', 'Mengisi caption secara instan', 7);
    const textbox = modal.locator('div[role="textbox"][contenteditable="true"]').first();

    console.log(`${logPrefix} Mengisi caption secara instan...`);
    await fillComposerTextFast(page, textbox, options.caption);

    if (uploadResult.hasVideo) {
      await waitForVideoPostReady(
        modal,
        logPrefix,
        uploadResult.sawProgressBar,
        VIDEO_UPLOAD_READY_TIMEOUT_MS
      );
    }

    // Step F: Screenshot before clicking Post
    emitStep('capture_before', 'Mengambil screenshot sebelum posting', 8);
    await sleep(350);
    const beforeScreenshotPath = path.join(
      config.paths.screenshotsDir,
      `before-post-${artifactTag}-${formatTimestamp()}.png`
    );
    await page.screenshot({ path: beforeScreenshotPath });
    console.log(`${logPrefix} Screenshot sebelum Post disimpan: ${beforeScreenshotPath}`);

    // Step G: Locate Post button & handle DRY_RUN
    emitStep(
      'submit_post',
      options.dryRun ? 'Simulasi DRY_RUN (menahan modal)' : 'Mengeklik tombol Post',
      9
    );
    const postButton = await findPostButton(modal);
    const isEnabled = await waitForButtonEnabled(
      postButton,
      uploadResult.hasVideo ? 15_000 : 1_500
    );
    const isDisabled = !isEnabled;
    console.log(`${logPrefix} Tombol Post ditemukan (disabled=${isDisabled}).`);

    if (options.dryRun) {
      console.log(`${logPrefix} Mode DRY_RUN=true aktif. Menahan modal 4 detik untuk inspeksi...`);
      await sleep(4_000);
      console.log(`${logPrefix} DRY RUN selesai (tombol Post tidak diklik).`);
      return {
        status: 'posted',
        dryRun: true,
        postedAt: new Date().toISOString(),
        beforeScreenshotPath,
        uploadedImagesCount,
        ...(joinedNow ? { joinedNow: true } : {}),
      };
    }

    if (uploadResult.hasVideo && (await hasVisibleProgressBar(modal))) {
      throw new Error(
        'Proses upload video di modal composer masih berlangsung; tombol Post tidak diklik.'
      );
    }

    if (isDisabled) {
      throw new Error(
        'Tombol Post dalam keadaan disabled (aria-disabled="true"), tidak dapat mengirim postingan.'
      );
    }

    console.log(`${logPrefix} Mengeklik tombol Post...`);
    await postButton.click();

    let detachedEarly = false;
    try {
      await modal.waitFor({ state: 'detached', timeout: 2_500 });
      detachedEarly = true;
    } catch {
      const immediateBanCheck = await detectAccountBanOrRestriction(page);
      if (immediateBanCheck.banned) {
        const screenshotPath = await captureBanScreenshot(page, artifactTag);
        return {
          status: 'account_banned',
          reason: immediateBanCheck.reason ?? 'Akun terkena pembatasan/banned setelah klik Post',
          screenshotPath,
        };
      }
    }

    if (!detachedEarly) {
      try {
        const detachTimeoutMs = uploadResult.hasVideo
          ? VIDEO_POST_DETACH_REMAINING_TIMEOUT_MS
          : IMAGE_POST_DETACH_REMAINING_TIMEOUT_MS;
        await modal.waitFor({ state: 'detached', timeout: detachTimeoutMs });
      } catch (waitErr) {
        const timeoutBanCheck = await detectAccountBanOrRestriction(page);
        if (timeoutBanCheck.banned) {
          const screenshotPath = await captureBanScreenshot(page, artifactTag);
          return {
            status: 'account_banned',
            reason: timeoutBanCheck.reason ?? 'Akun terkena pembatasan/banned saat mengirim postingan',
            screenshotPath,
          };
        }
        throw waitErr;
      }
    }

    const postDetachBanCheck = await waitForPostSubmitConfirmation(page, logPrefix, 4_000);
    if (postDetachBanCheck.banned) {
      const screenshotPath = await captureBanScreenshot(page, artifactTag);
      return {
        status: 'account_banned',
        reason: postDetachBanCheck.reason ?? 'Akun terkena pembatasan/banned setelah posting',
        screenshotPath,
      };
    }

    emitStep('capture_after', 'Mengambil screenshot bukti setelah posting', 10);
    await scrollToNewlySubmittedGroupPost(page, options.caption, logPrefix);
    await sleep(250);
    const afterScreenshotPath = path.join(
      config.paths.screenshotsDir,
      `after-post-${artifactTag}-${formatTimestamp()}.png`
    );
    await page.screenshot({ path: afterScreenshotPath, fullPage: false });
    console.log(`${logPrefix} Screenshot bukti setelah Post disimpan: ${afterScreenshotPath}`);
    console.log(`${logPrefix} Posting selesai!`);

    return {
      status: 'posted',
      dryRun: false,
      postedAt: new Date().toISOString(),
      beforeScreenshotPath,
      afterScreenshotPath,
      uploadedImagesCount,
      ...(joinedNow ? { joinedNow: true } : {}),
    };
  } catch (error) {
    if (error instanceof AuthSessionError || error instanceof MediaMissingError) {
      throw error;
    }

    let savedScreenshotPath: string | undefined;
    const errorScreenshotPath = path.join(
      config.paths.screenshotsDir,
      `error-${artifactTag}-${formatTimestamp()}.png`
    );
    try {
      fs.mkdirSync(config.paths.screenshotsDir, { recursive: true });
      await page.screenshot({ path: errorScreenshotPath });
      savedScreenshotPath = errorScreenshotPath;
      console.error(`${logPrefix} Screenshot diagnostik error disimpan: ${errorScreenshotPath}`);
    } catch {
      // Ignore screenshot failure if browser/page is already closed.
    }

    const originalMessage = error instanceof Error ? error.message : String(error);
    throw new PostExecutionError(originalMessage, savedScreenshotPath, error);
  }
}

async function assertThreadsAuthenticated(
  context: BrowserContext,
  page: Page,
  profileName: string,
  artifactTag: string
): Promise<void> {
  const currentUrl = page.url().toLowerCase();

  if (
    currentUrl.includes('/challenge') ||
    currentUrl.includes('/checkpoint') ||
    currentUrl.includes('/two_factor')
  ) {
    const screenshotPath = path.join(
      config.paths.screenshotsDir,
      `error-checkpoint-${artifactTag}-${formatTimestamp()}.png`
    );
    await page.screenshot({ path: screenshotPath }).catch(() => {});
    throw new AuthSessionError(
      `Threads meminta verifikasi keamanan/checkpoint untuk profil "${profileName}" (${page.url()}).`,
      'checkpoint',
      profileName,
      screenshotPath
    );
  }

  const cookies = await context
    .cookies(['https://www.threads.net', 'https://www.threads.com'])
    .catch(() => []);
  const hasSessionCookie = cookies.some(
    (cookie) =>
      (cookie.name === 'sessionid' || cookie.name === 'ds_user_id') && Boolean(cookie.value)
  );

  const isLoginUrl =
    currentUrl.includes('/login') ||
    currentUrl.includes('/accounts/login') ||
    currentUrl.includes('/accounts/emailsignup');

  const usernameVisible = await page
    .locator('input[name="username"], input[autocomplete="username"]')
    .first()
    .isVisible()
    .catch(() => false);
  const passwordVisible = await page
    .locator('input[name="password"], input[type="password"]')
    .first()
    .isVisible()
    .catch(() => false);

  if (isLoginUrl || (usernameVisible && passwordVisible) || !hasSessionCookie) {
    const screenshotPath = path.join(
      config.paths.screenshotsDir,
      `error-not-logged-in-${artifactTag}-${formatTimestamp()}.png`
    );
    await page.screenshot({ path: screenshotPath }).catch(() => {});
    throw new AuthSessionError(
      `Session Threads untuk profil "${profileName}" tidak aktif atau sudah logout (URL: ${page.url()}, session=${hasSessionCookie}). Silakan login Threads terlebih dahulu di profil Brave "${profileName}".`,
      'logged_out',
      profileName,
      screenshotPath
    );
  }
}

async function openThreadsComposer(page: Page, logPrefix: string): Promise<Locator> {
  const triggers: Array<{ label: string; locator: Locator }> = [
    {
      label: 'composer text placeholder',
      locator: page
        .getByText(/start a thread\.\.\.|mulai utas\.\.\.|what's new\?|apa yang baru\?/i)
        .first(),
    },
    {
      label: 'button Start a thread / Post',
      locator: page
        .getByRole('button', {
          name: /start a thread|mulai utas|new thread|utas baru|create|buat/i,
        })
        .first(),
    },
    {
      label: 'aria-label Create / New thread / + icon',
      locator: page
        .locator(
          '[aria-label*="Create" i], [aria-label*="Buat" i], [aria-label*="New thread" i], [aria-label*="Utas baru" i], svg[aria-label="Create" i], svg[aria-label="Buat" i]'
        )
        .first(),
    },
  ];

  const dialogTextbox = page
    .locator('div[role="dialog"] div[role="textbox"][contenteditable="true"]')
    .first();
  const anyTextbox = page.locator('div[role="textbox"][contenteditable="true"]').first();

  for (const candidate of triggers) {
    try {
      await candidate.locator.waitFor({ state: 'visible', timeout: 5_000 });
      await candidate.locator.scrollIntoViewIfNeeded().catch(() => {});
      await candidate.locator.click();
      console.log(`${logPrefix} Composer Threads diklik via: ${candidate.label}`);

      await Promise.race([
        dialogTextbox.waitFor({ state: 'visible', timeout: 8_000 }),
        anyTextbox.waitFor({ state: 'visible', timeout: 8_000 }),
      ]);

      if (await dialogTextbox.isVisible().catch(() => false)) {
        return page
          .locator('div[role="dialog"]')
          .filter({ has: page.locator('div[role="textbox"][contenteditable="true"]') })
          .first();
      }
      if (await anyTextbox.isVisible().catch(() => false)) {
        return page.locator('body');
      }
    } catch {
      // Try next candidate
    }
  }

  throw new Error(
    'Gagal membuka composer Threads ("Start a thread..." / "Mulai utas..." / tombol "+").'
  );
}

/**
 * Verify Threads session, open the composer, optionally upload images or 1 video,
 * type caption, capture screenshots, and submit the thread unless dryRun is enabled.
 */
export async function postToThreads(
  context: BrowserContext,
  page: Page,
  options: PostToPlatformOptions
): Promise<PostToGroupSuccessResult> {
  const logPrefix = options.logPrefix ?? `[threads][${options.profileName}]`;
  const artifactTag = buildArtifactTag(options.profileName, options.jobId);
  const prevalidatedMedia = validateJobMediaOrThrow({
    imagesDir: options.imagesDir,
    expectMedia: options.expectMedia,
    jobId: options.jobId,
  });
  const totalSteps = options.dryRun ? 6 : 7;
  const emitStep = (step: PostStepKey, label: string, stepIndex: number, detail?: string) => {
    options.onStep?.({ step, label, stepIndex, totalSteps, detail });
  };

  try {
    await closeStrayTabs(context, page);

    emitStep('check_session', 'Membuka Threads & memeriksa sesi login', 1);
    console.log(`${logPrefix} Membuka https://www.threads.net ...`);
    await navigateWithBlankRecovery(page, 'https://www.threads.net', logPrefix, true);
    await sleep(randomInt(1_500, 2_500));
    await assertThreadsAuthenticated(context, page, options.profileName, artifactTag);
    console.log(`${logPrefix} Session Threads valid (${page.url()}).`);

    emitStep('open_composer', 'Membuka kotak composer Threads', 2);
    const scope = await openThreadsComposer(page, logPrefix);

    emitStep('upload_media', 'Mengunggah media (jika ada)', 3, options.imagesDir);
    const { images, videos } = prevalidatedMedia;
    let mediaPaths: string[] = [];
    let isVideoUpload = false;

    if (images.length > 0) {
      mediaPaths = images.slice(0, 10);
    } else if (videos.length > 0) {
      mediaPaths = [videos[0]];
      isVideoUpload = true;
    }

    if (mediaPaths.length > 0) {
      const fileInput = scope.locator('input[type="file"]').first();
      if ((await fileInput.count()) > 0) {
        await fileInput.setInputFiles(mediaPaths);
      } else {
        const attachBtn = scope
          .locator(
            '[aria-label*="Attach media" i], [aria-label*="Lampirkan media" i], [aria-label*="Add media" i], [aria-label*="Tambahkan media" i], svg[aria-label*="Attach" i]'
          )
          .first();
        const [fileChooser] = await Promise.all([
          page.waitForEvent('filechooser', { timeout: 10_000 }),
          attachBtn.click(),
        ]);
        await fileChooser.setFiles(mediaPaths);
      }

      const progressBar = scope.locator('[role="progressbar"]').first();
      if ((await progressBar.count()) > 0) {
        await progressBar.waitFor({ state: 'detached', timeout: 45_000 }).catch(() => {});
      }

      const previewMedia = scope
        .locator('img[src^="blob:"], img[src^="data:"], video[src^="blob:"], video')
        .first();
      await previewMedia.waitFor({ state: 'visible', timeout: 20_000 }).catch(() => {});
      await sleep(isVideoUpload ? 5_000 : 3_000);
      console.log(
        `${logPrefix} ${mediaPaths.length} file media berhasil dimuat ke composer Threads.`
      );
    }

    emitStep('fill_caption', 'Mengisi caption Threads secara instan', 4);
    const textbox = scope.locator('div[role="textbox"][contenteditable="true"]').first();
    await fillComposerTextFast(page, textbox, options.caption);

    emitStep('capture_before', 'Mengambil screenshot sebelum posting Threads', 5);
    await sleep(350);
    const beforeScreenshotPath = path.join(
      config.paths.screenshotsDir,
      `before-post-${artifactTag}-${formatTimestamp()}.png`
    );
    await page.screenshot({ path: beforeScreenshotPath });

    emitStep(
      'submit_post',
      options.dryRun ? 'Simulasi DRY_RUN Threads' : 'Mengeklik tombol Post Threads',
      6
    );
    const postButton = scope
      .getByRole('button', { name: /^(post|posting|kirim)$/i })
      .last();
    await postButton.waitFor({ state: 'visible', timeout: 10_000 });
    const isEnabled = await waitForButtonEnabled(postButton, 1_500);
    const isDisabled = !isEnabled;

    if (options.dryRun) {
      console.log(`${logPrefix} DRY_RUN=true aktif. Menahan composer Threads 4 detik...`);
      await sleep(4_000);
      return {
        status: 'posted',
        dryRun: true,
        postedAt: new Date().toISOString(),
        beforeScreenshotPath,
        uploadedImagesCount: mediaPaths.length,
      };
    }

    if (isDisabled) {
      throw new Error('Tombol Post Threads dalam keadaan nonaktif, tidak dapat mengirim.');
    }

    await postButton.click();

    const dialogLocator = page.locator('div[role="dialog"]').first();
    const toastConfirmation = page
      .getByText(/^(posted|diposting|terkirim|your thread was posted|view)$/i)
      .first();

    await Promise.race([
      dialogLocator.waitFor({ state: 'detached', timeout: 35_000 }),
      toastConfirmation.waitFor({ state: 'visible', timeout: 35_000 }),
    ]).catch(() => {});
    await sleep(3_000);

    emitStep('capture_after', 'Mengambil screenshot bukti setelah posting Threads', 7);
    const afterScreenshotPath = path.join(
      config.paths.screenshotsDir,
      `after-post-${artifactTag}-${formatTimestamp()}.png`
    );
    await page.screenshot({ path: afterScreenshotPath });
    console.log(`${logPrefix} Posting Threads selesai!`);

    return {
      status: 'posted',
      dryRun: false,
      postedAt: new Date().toISOString(),
      beforeScreenshotPath,
      afterScreenshotPath,
      uploadedImagesCount: mediaPaths.length,
    };
  } catch (error) {
    if (error instanceof AuthSessionError || error instanceof MediaMissingError) {
      throw error;
    }

    let savedScreenshotPath: string | undefined;
    const errorScreenshotPath = path.join(
      config.paths.screenshotsDir,
      `error-${artifactTag}-${formatTimestamp()}.png`
    );
    try {
      fs.mkdirSync(config.paths.screenshotsDir, { recursive: true });
      await page.screenshot({ path: errorScreenshotPath });
      savedScreenshotPath = errorScreenshotPath;
    } catch {
      // Ignore screenshot failure if page is already closed.
    }

    const originalMessage = error instanceof Error ? error.message : String(error);
    throw new PostExecutionError(originalMessage, savedScreenshotPath, error);
  }
}

async function assertInstagramAuthenticated(
  context: BrowserContext,
  page: Page,
  profileName: string,
  artifactTag: string
): Promise<void> {
  const currentUrl = page.url().toLowerCase();

  if (
    currentUrl.includes('/challenge') ||
    currentUrl.includes('/checkpoint') ||
    currentUrl.includes('/two_factor')
  ) {
    const screenshotPath = path.join(
      config.paths.screenshotsDir,
      `error-checkpoint-${artifactTag}-${formatTimestamp()}.png`
    );
    await page.screenshot({ path: screenshotPath }).catch(() => {});
    throw new AuthSessionError(
      `Instagram meminta verifikasi keamanan/checkpoint untuk profil "${profileName}" (${page.url()}).`,
      'checkpoint',
      profileName,
      screenshotPath
    );
  }

  const cookies = await context.cookies('https://www.instagram.com').catch(() => []);
  const hasSessionCookie = cookies.some(
    (cookie) =>
      (cookie.name === 'sessionid' || cookie.name === 'ds_user_id') && Boolean(cookie.value)
  );

  const isLoginUrl =
    currentUrl.includes('/accounts/login') || currentUrl.includes('/accounts/emailsignup');
  const usernameVisible = await page
    .locator('input[name="username"]')
    .first()
    .isVisible()
    .catch(() => false);
  const passwordVisible = await page
    .locator('input[name="password"]')
    .first()
    .isVisible()
    .catch(() => false);

  if (isLoginUrl || (usernameVisible && passwordVisible) || !hasSessionCookie) {
    const screenshotPath = path.join(
      config.paths.screenshotsDir,
      `error-not-logged-in-${artifactTag}-${formatTimestamp()}.png`
    );
    await page.screenshot({ path: screenshotPath }).catch(() => {});
    throw new AuthSessionError(
      `Session Instagram untuk profil "${profileName}" tidak aktif atau sudah logout (URL: ${page.url()}, session=${hasSessionCookie}). Silakan login Instagram terlebih dahulu di profil Brave "${profileName}".`,
      'logged_out',
      profileName,
      screenshotPath
    );
  }
}

async function dismissInstagramNotificationsModal(page: Page): Promise<void> {
  const notNowBtn = page
    .locator('div[role="dialog"]')
    .getByRole('button', { name: /^(not now|lain kali|nanti saja)$/i })
    .first();
  if (await notNowBtn.isVisible().catch(() => false)) {
    await notNowBtn.click().catch(() => {});
    await sleep(500);
  }
}

async function dismissInstagramReelsInfoPopup(page: Page, logPrefix: string): Promise<void> {
  const infoText = page
    .getByText(
      /video posts are now shared as reels|postingan video sekarang dibagikan sebagai reels/i
    )
    .first();
  if (await infoText.isVisible().catch(() => false)) {
    const okBtn = page
      .locator('div[role="dialog"]')
      .getByRole('button', { name: /^(ok|oke)$/i })
      .first();
    if (await okBtn.isVisible().catch(() => false)) {
      console.log(`${logPrefix} Menutup popup info Reels ("OK")...`);
      await okBtn.click().catch(() => {});
      await sleep(800);
    }
  }
}

async function openInstagramCreateModal(page: Page, logPrefix: string): Promise<Locator> {
  const triggers: Array<{ label: string; locator: Locator }> = [
    {
      label: 'svg[aria-label="New post / Postingan baru"]',
      locator: page
        .locator('svg[aria-label="New post" i], svg[aria-label="Postingan baru" i]')
        .first(),
    },
    {
      label: 'link/button Create / Buat',
      locator: page
        .locator(
          'a[role="link"]:has-text("Create"), a[role="link"]:has-text("Buat"), div[role="button"]:has-text("Create"), div[role="button"]:has-text("Buat")'
        )
        .first(),
    },
    {
      label: 'role=button Create / New post',
      locator: page
        .getByRole('button', { name: /create|buat|new post|postingan baru/i })
        .first(),
    },
  ];

  const dialog = page.locator('div[role="dialog"]').first();

  for (const candidate of triggers) {
    try {
      await candidate.locator.waitFor({ state: 'visible', timeout: 5_000 });
      await candidate.locator.click();
      console.log(`${logPrefix} Tombol Create/Buat IG diklik via: ${candidate.label}`);
      await sleep(800);

      // Some IG layouts show a Create dropdown ("Post" / "Postingan", "Live video") before opening the dialog.
      const subMenuPost = page
        .locator('a[role="menuitem"], div[role="menuitem"], span')
        .filter({ hasText: /^(post|postingan)$/i })
        .first();
      if (!(await dialog.isVisible().catch(() => false))) {
        if (await subMenuPost.isVisible().catch(() => false)) {
          await subMenuPost.click().catch(() => {});
        }
      }

      await dialog.waitFor({ state: 'visible', timeout: 10_000 });
      return dialog;
    } catch {
      // Try next trigger
    }
  }

  throw new Error('Gagal membuka dialog Create / Postingan baru di Instagram.');
}

/**
 * Verify Instagram session, upload a video file, advance through crop/edit stages to Reels caption,
 * capture screenshots, and submit the Reel unless dryRun is enabled.
 */
export async function postToInstagramReels(
  context: BrowserContext,
  page: Page,
  options: PostToPlatformOptions
): Promise<PostToGroupSuccessResult> {
  const { videos } = validateJobMediaOrThrow({
    imagesDir: options.imagesDir,
    expectMedia: true,
    jobId: options.jobId,
    requireVideo: true,
  });

  const videoPath = videos[0];
  const logPrefix = options.logPrefix ?? `[ig-reels][${options.profileName}]`;
  const artifactTag = buildArtifactTag(options.profileName, options.jobId);
  const totalSteps = options.dryRun ? 7 : 8;
  const emitStep = (step: PostStepKey, label: string, stepIndex: number, detail?: string) => {
    options.onStep?.({ step, label, stepIndex, totalSteps, detail });
  };

  try {
    await closeStrayTabs(context, page);

    emitStep('check_session', 'Membuka Instagram & memeriksa sesi login', 1);
    console.log(`${logPrefix} Membuka https://www.instagram.com/ ...`);
    await navigateWithBlankRecovery(page, 'https://www.instagram.com/', logPrefix, true);
    await sleep(randomInt(1_500, 2_500));
    await assertInstagramAuthenticated(context, page, options.profileName, artifactTag);
    await dismissInstagramNotificationsModal(page);
    console.log(`${logPrefix} Session Instagram valid.`);

    emitStep('open_composer', 'Membuka modal upload Instagram', 2);
    const dialog = await openInstagramCreateModal(page, logPrefix);

    emitStep('upload_media', 'Mengunggah video Reels IG', 3, path.basename(videoPath));
    const fileInput = dialog.locator('input[type="file"]').first();
    if ((await fileInput.count()) > 0) {
      await fileInput.setInputFiles(videoPath);
    } else {
      const pageFileInput = page.locator('input[type="file"]').first();
      if ((await pageFileInput.count()) > 0) {
        await pageFileInput.setInputFiles(videoPath);
      } else {
        const selectBtn = dialog
          .getByRole('button', { name: /select from computer|pilih dari komputer/i })
          .first();
        const [fileChooser] = await Promise.all([
          page.waitForEvent('filechooser', { timeout: 10_000 }),
          selectBtn.click(),
        ]);
        await fileChooser.setFiles(videoPath);
      }
    }

    await sleep(3_000);
    await dismissInstagramReelsInfoPopup(page, logPrefix);

    emitStep('prepare_reel', 'Melewati tahap rasio & edit Reels', 4);
    const captionSelector =
      'div[role="textbox"][contenteditable="true"], div[aria-label*="Write a caption" i], div[aria-label*="Tulis keterangan" i], textarea[aria-label*="caption" i], textarea[aria-label*="keterangan" i]';

    for (let stepIdx = 0; stepIdx < 3; stepIdx++) {
      await dismissInstagramReelsInfoPopup(page, logPrefix);
      const captionVisible = await dialog
        .locator(captionSelector)
        .first()
        .isVisible()
        .catch(() => false);
      if (captionVisible) {
        break;
      }

      const nextBtn = dialog
        .getByRole('button', { name: /^(next|selanjutnya)$/i })
        .first();
      if (await nextBtn.isVisible().catch(() => false)) {
        await nextBtn.click();
        console.log(`${logPrefix} Tombol Next/Selanjutnya diklik (tahap ${stepIdx + 1}).`);
        await sleep(1_800);
      } else {
        await sleep(1_000);
      }
    }

    emitStep('fill_caption', 'Mengisi caption Reels IG secara instan', 5);
    const captionBox = dialog.locator(captionSelector).first();
    await captionBox.waitFor({ state: 'visible', timeout: 15_000 });
    await fillComposerTextFast(page, captionBox, options.caption);

    emitStep('capture_before', 'Mengambil screenshot sebelum Share Reels', 6);
    await sleep(350);
    const beforeScreenshotPath = path.join(
      config.paths.screenshotsDir,
      `before-post-${artifactTag}-${formatTimestamp()}.png`
    );
    await page.screenshot({ path: beforeScreenshotPath });

    emitStep(
      'submit_post',
      options.dryRun ? 'Simulasi DRY_RUN Reels IG' : 'Mengeklik tombol Share Reels',
      7
    );
    const shareButton = dialog
      .getByRole('button', { name: /^(share|bagikan)$/i })
      .first();
    await shareButton.waitFor({ state: 'visible', timeout: 10_000 });

    if (options.dryRun) {
      console.log(`${logPrefix} DRY_RUN=true aktif. Menahan dialog Reels 4 detik...`);
      await sleep(4_000);
      return {
        status: 'posted',
        dryRun: true,
        postedAt: new Date().toISOString(),
        beforeScreenshotPath,
        uploadedImagesCount: 1,
      };
    }

    const isEnabled = await waitForButtonEnabled(shareButton, 1_500);
    if (!isEnabled) {
      throw new Error('Tombol Share/Bagikan Reels IG dalam keadaan nonaktif.');
    }

    await shareButton.click();

    const sharedBanner = page
      .getByText(
        /your reel has been shared|reels anda telah dibagikan|your post has been shared|postingan anda telah dibagikan/i
      )
      .first();

    await Promise.race([
      sharedBanner.waitFor({ state: 'visible', timeout: 120_000 }),
      dialog.waitFor({ state: 'detached', timeout: 120_000 }),
    ]);
    await sleep(3_000);

    emitStep('capture_after', 'Mengambil screenshot bukti setelah Share Reels', 8);
    const afterScreenshotPath = path.join(
      config.paths.screenshotsDir,
      `after-post-${artifactTag}-${formatTimestamp()}.png`
    );
    await page.screenshot({ path: afterScreenshotPath });
    console.log(`${logPrefix} Posting Reels IG selesai!`);

    return {
      status: 'posted',
      dryRun: false,
      postedAt: new Date().toISOString(),
      beforeScreenshotPath,
      afterScreenshotPath,
      uploadedImagesCount: 1,
    };
  } catch (error) {
    if (error instanceof AuthSessionError || error instanceof MediaMissingError) {
      throw error;
    }

    let savedScreenshotPath: string | undefined;
    const errorScreenshotPath = path.join(
      config.paths.screenshotsDir,
      `error-${artifactTag}-${formatTimestamp()}.png`
    );
    try {
      fs.mkdirSync(config.paths.screenshotsDir, { recursive: true });
      await page.screenshot({ path: errorScreenshotPath });
      savedScreenshotPath = errorScreenshotPath;
    } catch {
      // Ignore screenshot failure if page is already closed.
    }

    const originalMessage = error instanceof Error ? error.message : String(error);
    throw new PostExecutionError(originalMessage, savedScreenshotPath, error);
  }
}
