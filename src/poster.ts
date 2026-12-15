import fs from 'node:fs';
import path from 'node:path';
import type { BrowserContext, Locator, Page } from 'playwright';
import { config, formatTimestamp, PROJECT_ROOT } from './config';

const IMAGE_EXTENSIONS = /\.(jpe?g|png|webp)$/i;
const VIDEO_EXTENSIONS = /\.(mp4|mov|webm)$/i;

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
  dryRun: boolean;
  autoJoinIfNeeded?: boolean;
  autoJoinIfNotJoined?: boolean;
  jobId?: string;
  logPrefix?: string;
  onStep?: (info: PostStepInfo) => void;
}

export interface PostToPlatformOptions {
  profileName: string;
  caption: string;
  imagesDir?: string;
  dryRun: boolean;
  jobId?: string;
  logPrefix?: string;
  onStep?: (info: PostStepInfo) => void;
}

/**
 * Scan a job media directory and return absolute paths for images and videos, sorted deterministically.
 */
export function scanJobMediaFiles(imagesDir?: string): { images: string[]; videos: string[] } {
  const trimmedDir = imagesDir?.trim();
  if (!trimmedDir) {
    return { images: [], videos: [] };
  }

  const resolvedDir = path.resolve(PROJECT_ROOT, trimmedDir);
  if (!fs.existsSync(resolvedDir) || !fs.statSync(resolvedDir).isDirectory()) {
    return { images: [], videos: [] };
  }

  const fileNames = fs
    .readdirSync(resolvedDir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const images: string[] = [];
  const videos: string[] = [];

  for (const fileName of fileNames) {
    const fullPath = path.join(resolvedDir, fileName);
    if (IMAGE_EXTENSIONS.test(fileName)) {
      images.push(fullPath);
    } else if (VIDEO_EXTENSIONS.test(fileName)) {
      videos.push(fullPath);
    }
  }

  return { images, videos };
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

/**
 * Find and click the group post composer trigger using flexible EN & ID selectors,
 * retrying up to 2 times if the composer modal does not appear promptly.
 */
async function openGroupComposerModal(page: Page, logPrefix: string): Promise<Locator> {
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

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (attempt > 0) {
      if (await modal.isVisible().catch(() => false)) {
        return modal;
      }
      console.warn(
        `${logPrefix} Modal composer belum muncul dalam 10 detik, scroll ke atas dan coba ulang (${attempt}/${MAX_RETRIES})...`
      );
      await page.evaluate(() => window.scrollTo(0, 0));
      await sleep(1_000);
    }

    const candidates =
      attempt < MAX_RETRIES
        ? [...standardTriggers, ...photoVideoTriggers]
        : [...photoVideoTriggers, ...standardTriggers];

    let clickedTrigger = false;
    const triggerTimeoutMs = attempt === 0 ? 10_000 : 5_000;

    for (const candidate of candidates) {
      try {
        await candidate.locator.waitFor({ state: 'visible', timeout: triggerTimeoutMs });
        await candidate.locator.scrollIntoViewIfNeeded();
        await candidate.locator.click();
        console.log(
          `${logPrefix} Kotak composer diklik via selector: ${candidate.label} (percobaan ${attempt + 1}/${MAX_RETRIES + 1})`
        );
        clickedTrigger = true;
        break;
      } catch {
        // Try the next selector candidate.
      }
    }

    if (!clickedTrigger) {
      if (attempt < MAX_RETRIES) {
        continue;
      }
      throw new Error(
        'Gagal menemukan kotak "Write something..." / "Tulis sesuatu..." / "Foto/video" di halaman grup. ' +
          'Pastikan URL grup valid dan akun sudah bergabung serta memiliki izin posting.'
      );
    }

    const modalTimeoutMs = attempt < MAX_RETRIES ? 10_000 : 25_000;
    try {
      await modal.waitFor({ state: 'visible', timeout: modalTimeoutMs });
      return modal;
    } catch {
      if (attempt === MAX_RETRIES) {
        throw new Error(
          `Modal composer div[role="dialog"] gagal terbuka setelah ${MAX_RETRIES}x retry (timeout ${modalTimeoutMs}ms).`
        );
      }
    }
  }

  throw new Error('Modal composer div[role="dialog"] gagal terbuka.');
}

/**
 * Scan imagesDir for supported images and upload them into the composer modal.
 */
async function uploadImages(
  page: Page,
  modal: Locator,
  imagesDir: string | undefined,
  logPrefix: string
): Promise<number> {
  const trimmedDir = imagesDir?.trim();
  if (!trimmedDir) {
    return 0;
  }

  const resolvedDir = path.resolve(PROJECT_ROOT, trimmedDir);
  if (!fs.existsSync(resolvedDir) || !fs.statSync(resolvedDir).isDirectory()) {
    throw new Error(`Folder imagesDir tidak ditemukan: ${resolvedDir}`);
  }

  const imageFiles = fs
    .readdirSync(resolvedDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && IMAGE_EXTENSIONS.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  if (imageFiles.length === 0) {
    console.warn(
      `${logPrefix} Peringatan: Tidak ada file gambar (.jpg/.jpeg/.png/.webp) di ${resolvedDir}. Melanjutkan dengan caption teks saja.`
    );
    return 0;
  }

  const imagePaths = imageFiles.map((fileName) => path.join(resolvedDir, fileName));
  console.log(
    `${logPrefix} Ditemukan ${imageFiles.length} gambar di ${trimmedDir}: ${imageFiles.join(', ')}`
  );

  const fileInput = modal
    .locator('input[type="file"][accept*="image"], input[type="file"]')
    .first();

  if ((await fileInput.count()) === 0) {
    const photoButton = modal
      .locator(
        '[aria-label*="Photo/video" i], [aria-label*="Foto/video" i], [aria-label*="Photo" i], [aria-label*="Foto" i]'
      )
      .first();

    if ((await photoButton.count()) > 0) {
      await photoButton.click();
      await fileInput.waitFor({ state: 'attached', timeout: 5_000 }).catch(() => {});
    }
  }

  if ((await fileInput.count()) > 0) {
    await fileInput.setInputFiles(imagePaths);
  } else {
    const addPhotosTrigger = modal
      .locator(
        '[aria-label*="Add photos/videos" i], [aria-label*="Tambahkan foto/video" i], div[role="button"]:has-text("Add photos"), div[role="button"]:has-text("Tambahkan foto")'
      )
      .first();

    const [fileChooser] = await Promise.all([
      page.waitForEvent('filechooser', { timeout: 10_000 }),
      addPhotosTrigger.click(),
    ]);
    await fileChooser.setFiles(imagePaths);
  }

  // Wait for upload progress indicators (if any) and image preview rendering to settle.
  const progressBar = modal.locator('[role="progressbar"]').first();
  if ((await progressBar.count()) > 0) {
    await progressBar.waitFor({ state: 'detached', timeout: 30_000 }).catch(() => {});
  }
  await sleep(4_000);
  console.log(`${logPrefix} Gambar berhasil diunggah ke modal composer.`);
  return imagePaths.length;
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
  await sleep(4_000);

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
    await page.waitForLoadState('load', { timeout: 10_000 }).catch(() => {});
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

async function detectGroupUnpostableOrRestricted(
  page: Page,
  logPrefix: string,
  timeoutMs = 8_000
): Promise<
  { restricted: false } | { restricted: true; reason: string; source: 'text' | 'timeout' }
> {
  const effectiveTimeoutMs = Math.max(timeoutMs, 8_000);
  const deadline = Date.now() + effectiveTimeoutMs;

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

    if (Date.now() >= deadline) {
      break;
    }

    await sleep(400);
  }

  if (await hasVisibleGroupComposerTrigger(page)) {
    return { restricted: false };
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
        await sleep(1_000);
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
 * smooth scroll down 250-650px, pause 1.5-3s, then scroll slightly back up.
 */
export async function simulateHumanGroupWarmup(page: Page, logPrefix = '[poster]'): Promise<void> {
  const scrollDownPx = randomInt(250, 650);
  console.log(`${logPrefix} Simulasi baca grup: scroll turun ${scrollDownPx}px...`);
  await page
    .evaluate((distance) => {
      window.scrollBy({ top: distance, behavior: 'smooth' });
    }, scrollDownPx)
    .catch(() => {});

  const pauseMs = randomInt(1_500, 3_000);
  await sleep(pauseMs);

  const scrollUpPx = randomInt(80, Math.min(240, scrollDownPx));
  await page
    .evaluate((distance) => {
      window.scrollBy({ top: -distance, behavior: 'smooth' });
    }, scrollUpPx)
    .catch(() => {});

  await sleep(randomInt(400, 900));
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
  const totalSteps = options.dryRun ? 9 : 10;
  const emitStep = (step: PostStepKey, label: string, stepIndex: number, detail?: string) => {
    options.onStep?.({ step, label, stepIndex, totalSteps, detail });
  };

  try {
    await closeStrayTabs(context, page);

    // Step A: Verify active Facebook session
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

    // Step B: Navigate to Target Group
    emitStep('open_group', 'Membuka halaman grup target', 2, groupUrl);
    console.log(`${logPrefix} Navigasi ke grup target: ${groupUrl}`);
    await navigateWithBlankRecovery(page, groupUrl, logPrefix, true);
    const stabilizationMs = randomInt(1_500, 2_500);
    console.log(`${logPrefix} Menunggu stabilisasi render halaman grup (${stabilizationMs}ms)...`);
    await sleep(stabilizationMs);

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

    // Step C: Open Group Composer Modal
    emitStep('open_composer', 'Membuka kotak composer grup', 5);
    const modal = await openGroupComposerModal(page, logPrefix);
    console.log(`${logPrefix} Modal buat postingan terbuka.`);

    // Step D: Upload images (if present)
    emitStep('upload_images', 'Mengunggah foto unit', 6, options.imagesDir);
    const uploadedImagesCount = await uploadImages(page, modal, options.imagesDir, logPrefix);

    // Step E: Fill caption instantaneously
    emitStep('fill_caption', 'Mengisi caption secara instan', 7);
    const textbox = modal.locator('div[role="textbox"][contenteditable="true"]').first();

    console.log(`${logPrefix} Mengisi caption secara instan...`);
    await fillComposerTextFast(page, textbox, options.caption);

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
    const isEnabled = await waitForButtonEnabled(postButton, 1_500);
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

    if (isDisabled) {
      throw new Error(
        'Tombol Post dalam keadaan disabled (aria-disabled="true"), tidak dapat mengirim postingan.'
      );
    }

    console.log(`${logPrefix} Mengeklik tombol Post...`);
    await postButton.click();

    await sleep(2_500);
    const immediateBanCheck = await detectAccountBanOrRestriction(page);
    if (immediateBanCheck.banned) {
      const screenshotPath = await captureBanScreenshot(page, artifactTag);
      return {
        status: 'account_banned',
        reason: immediateBanCheck.reason ?? 'Akun terkena pembatasan/banned setelah klik Post',
        screenshotPath,
      };
    }

    try {
      await modal.waitFor({ state: 'detached', timeout: 25_000 });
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

    await sleep(3_000);
    const postDetachBanCheck = await detectAccountBanOrRestriction(page);
    if (postDetachBanCheck.banned) {
      const screenshotPath = await captureBanScreenshot(page, artifactTag);
      return {
        status: 'account_banned',
        reason: postDetachBanCheck.reason ?? 'Akun terkena pembatasan/banned setelah posting',
        screenshotPath,
      };
    }

    emitStep('capture_after', 'Mengambil screenshot bukti setelah posting', 10);
    await sleep(randomInt(800, 1_200));
    await scrollToNewlySubmittedGroupPost(page, options.caption, logPrefix);
    await sleep(400);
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
    if (error instanceof AuthSessionError) {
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
    const { images, videos } = scanJobMediaFiles(options.imagesDir);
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
    if (error instanceof AuthSessionError) {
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
  const { videos } = scanJobMediaFiles(options.imagesDir);
  if (videos.length === 0) {
    throw new Error('Reels IG membutuhkan file video');
  }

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
    if (error instanceof AuthSessionError) {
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
