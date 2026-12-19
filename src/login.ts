import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import type { BrowserContext, Page } from 'playwright';
import {
  config,
  ensureProjectDirs,
  getProfilePath,
  getProfileProxy,
  launchPersistentBrowser,
  validateProfileName,
} from './config';

export interface FacebookAccountInfo {
  fbName: string | null;
  username: string | null;
  profileUrl: string | null;
  email: string | null;
  updatedAt: string;
}

const ACCOUNT_INFO_FILENAME = 'account-info.json';

const NON_PROFILE_FB_SEGMENTS = new Set([
  'me',
  'login',
  'login.php',
  'home.php',
  'checkpoint',
  'two_step_verification',
  'recover',
  'help',
  'pages',
  'groups',
  'watch',
  'marketplace',
  'gaming',
  'bookmarks',
  'notifications',
  'messages',
  'settings',
  'friends',
  'stories',
  'reel',
  'reels',
  'photo',
  'video',
]);

const GENERIC_FB_TITLES = new Set([
  'facebook',
  'log in to facebook',
  'log into facebook',
  'masuk ke facebook',
  'facebook - masuk atau daftar',
  'facebook – log in or sign up',
  'error',
  'konten tidak ditemukan',
  'content not found',
  'meta',
  'accounts center',
  'pusat akun',
]);

const GENERIC_FB_HEADINGS = new Set([
  'facebook',
  'notifications',
  'notifikasi',
  'beranda',
  'home',
  'chats',
  'obrolan',
  'menu',
]);

export function isFacebookLoginOrAuthUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed === 'about:blank') {
    return true;
  }

  try {
    const parsed = new URL(trimmed);
    const hostname = parsed.hostname.toLowerCase();
    if (!hostname.endsWith('facebook.com')) {
      return true;
    }
    return /^\/(login|login\.php|checkpoint|two_step_verification|recover|r\.php)/i.test(
      parsed.pathname
    );
  } catch {
    return true;
  }
}

export function extractUsernameFromProfileUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (segments.length === 0) {
      return null;
    }

    const first = segments[0].toLowerCase();
    if (first === 'profile.php') {
      const id = parsed.searchParams.get('id')?.trim();
      return id || null;
    }

    if (first === 'people') {
      const candidate = segments[2] || segments[1];
      return candidate?.trim() || null;
    }

    if (NON_PROFILE_FB_SEGMENTS.has(first)) {
      return null;
    }

    return segments[0].trim() || null;
  } catch {
    return null;
  }
}

export function cleanFacebookTitle(rawTitle: string): string | null {
  const cleaned = rawTitle
    .replace(/^\(\d+\+?\)\s*/, '')
    .replace(/\s*[|\-–—]\s*Facebook\s*$/i, '')
    .trim();

  if (!cleaned || GENERIC_FB_TITLES.has(cleaned.toLowerCase())) {
    return null;
  }
  return cleaned;
}

export function extractContactFromText(bodyText: string): string | null {
  if (!bodyText) {
    return null;
  }

  const emailMatches = bodyText.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) ?? [];
  const seenEmails = new Set<string>();
  const validEmails: string[] = [];

  for (const match of emailMatches) {
    const lower = match.toLowerCase();
    if (lower.endsWith('@example.com') || lower.endsWith('@example.org')) {
      continue;
    }
    if (!seenEmails.has(lower)) {
      seenEmails.add(lower);
      validEmails.push(match);
    }
  }

  if (validEmails.length > 0) {
    return validEmails[0];
  }

  const phoneMatches =
    bodyText.match(/(?:\+\d[\d\s\-()]{7,18}\d|\b0\d[\d\s\-]{7,14}\d\b)/g) ?? [];
  for (const rawPhone of phoneMatches) {
    const digits = rawPhone.replace(/\D/g, '');
    if (digits.length >= 9 && digits.length <= 15) {
      return rawPhone.trim();
    }
  }

  return null;
}

export async function detectFacebookAccountInfo(
  context: BrowserContext
): Promise<FacebookAccountInfo> {
  let fbName: string | null = null;
  let username: string | null = null;
  let profileUrl: string | null = null;
  let email: string | null = null;
  let confirmedLoggedOut = false;

  const checkPage = await context.newPage();
  try {
    try {
      await checkPage.goto('https://www.facebook.com/me', {
        waitUntil: 'domcontentloaded',
        timeout: 30_000,
      });
      await checkPage.waitForTimeout(2500);

      const currentUrl = checkPage.url();
      const hasLoginForm = await checkPage
        .evaluate(() =>
          Boolean(
            document.querySelector('input[name="email"]') &&
              document.querySelector('input[name="pass"]')
          )
        )
        .catch(() => false);

      if (isFacebookLoginOrAuthUrl(currentUrl) || hasLoginForm) {
        confirmedLoggedOut = true;
      } else {
        profileUrl = currentUrl;
        username = extractUsernameFromProfileUrl(currentUrl);

        const headingText = await checkPage
          .evaluate((genericList) => {
            const genericSet = new Set(genericList);
            const mainHeadings = Array.from(document.querySelectorAll('div[role="main"] h1'));
            const fallbackHeadings = Array.from(document.querySelectorAll('h1'));
            const candidates = mainHeadings.length > 0 ? mainHeadings : fallbackHeadings;

            for (const heading of candidates) {
              const rect = heading.getBoundingClientRect();
              if (rect.width <= 0 || rect.height <= 0) {
                continue;
              }
              const rawText = (heading as HTMLElement).innerText || heading.textContent || '';
              const firstLine =
                rawText
                  .split(/\r?\n/)
                  .map((line) => line.trim())
                  .find(Boolean) ?? '';
              if (!firstLine) {
                continue;
              }
              if (genericSet.has(firstLine.toLowerCase())) {
                continue;
              }
              return firstLine;
            }
            return null;
          }, Array.from(GENERIC_FB_HEADINGS))
          .catch(() => null);

        if (headingText) {
          fbName = headingText;
        } else {
          const title = await checkPage.title().catch(() => '');
          fbName = cleanFacebookTitle(title);
        }
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.warn(`[login] Peringatan saat mengecek profil FB: ${msg}`);
    }

    if (!confirmedLoggedOut) {
      try {
        await checkPage.goto('https://accountscenter.facebook.com/personal_info/contact_points/', {
          waitUntil: 'domcontentloaded',
          timeout: 30_000,
        });
        await checkPage.waitForTimeout(3000);

        if (!isFacebookLoginOrAuthUrl(checkPage.url())) {
          const bodyText = await checkPage
            .evaluate(() => document.body?.innerText || '')
            .catch(() => '');
          email = extractContactFromText(bodyText);
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        console.warn(`[login] Peringatan saat mengecek kontak akun FB: ${msg}`);
      }
    }
  } finally {
    await checkPage.close().catch(() => {});
  }

  return {
    fbName,
    username,
    profileUrl,
    email,
    updatedAt: new Date().toISOString(),
  };
}

function readExistingAccountInfo(filePath: string): FacebookAccountInfo | null {
  if (!fs.existsSync(filePath)) {
    return null;
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    const strOrNull = (val: unknown): string | null =>
      typeof val === 'string' && val.trim() ? val.trim() : null;
    return {
      fbName: strOrNull(obj.fbName),
      username: strOrNull(obj.username),
      profileUrl: strOrNull(obj.profileUrl),
      email: strOrNull(obj.email),
      updatedAt: strOrNull(obj.updatedAt) ?? new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export function saveProfileAccountInfo(profilePath: string, info: FacebookAccountInfo): void {
  if (!info.fbName && !info.username && !info.profileUrl && !info.email) {
    return;
  }

  const filePath = path.join(profilePath, ACCOUNT_INFO_FILENAME);
  const existing = readExistingAccountInfo(filePath);
  const sameProfile =
    existing !== null &&
    ((Boolean(existing.profileUrl) && existing.profileUrl === info.profileUrl) ||
      (Boolean(existing.username) && existing.username === info.username));

  const merged: FacebookAccountInfo = sameProfile
    ? {
        fbName: info.fbName ?? existing.fbName,
        username: info.username ?? existing.username,
        profileUrl: info.profileUrl ?? existing.profileUrl,
        email: info.email ?? existing.email,
        updatedAt: info.updatedAt,
      }
    : info;

  fs.mkdirSync(profilePath, { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
}

export function printFacebookIdentitySummary(
  profileName: string,
  info: FacebookAccountInfo
): void {
  let usernameOrUrl = '-';
  if (info.username && info.profileUrl) {
    usernameOrUrl = `${info.username} (${info.profileUrl})`;
  } else if (info.profileUrl) {
    usernameOrUrl = info.profileUrl;
  } else if (info.username) {
    usernameOrUrl = info.username;
  }

  console.log('');
  console.log('==================================================');
  console.log(`IDENTITAS PROFIL : ${profileName}`);
  console.log(`- Nama FB        : ${info.fbName ?? 'Belum login FB'}`);
  console.log(`- Username / URL : ${usernameOrUrl}`);
  console.log(`- Email Tertaut  : ${info.email ?? 'Tidak terdeteksi (cek tab FB)'}`);
  console.log('==================================================');
}

interface LoginTarget {
  key: 'facebook' | 'instagram' | 'threads';
  label: string;
  url: string;
}

export const FACEBOOK_LOGIN_URL = 'https://www.facebook.com/';

export const LOGIN_GOTO_OPTIONS = {
  waitUntil: 'domcontentloaded' as const,
  timeout: 60_000,
};

export async function launchProfileLoginBrowser(rawProfileName: string): Promise<{
  profileName: string;
  profilePath: string;
  context: BrowserContext;
  page: Page;
}> {
  const profileName = validateProfileName(rawProfileName);
  ensureProjectDirs(profileName);
  const profilePath = getProfilePath(profileName);
  const proxy = getProfileProxy(profileName);
  const { context, page } = await launchPersistentBrowser(profilePath, proxy, {
    keepExtraPages: true,
  });
  return { profileName, profilePath, context, page };
}

const LOGIN_TARGETS: Record<LoginTarget['key'], LoginTarget> = {
  facebook: {
    key: 'facebook',
    label: 'Facebook',
    url: FACEBOOK_LOGIN_URL,
  },
  instagram: {
    key: 'instagram',
    label: 'Instagram',
    url: 'https://www.instagram.com/',
  },
  threads: {
    key: 'threads',
    label: 'Threads',
    url: 'https://www.threads.net/',
  },
};

function resolveLoginTargets(rawPlatform?: string): {
  normalizedPlatform: string;
  targets: LoginTarget[];
} {
  const normalized = (rawPlatform ?? '').trim().toLowerCase() || 'all';

  switch (normalized) {
    case 'all':
      return {
        normalizedPlatform: 'all',
        targets: [LOGIN_TARGETS.facebook, LOGIN_TARGETS.instagram, LOGIN_TARGETS.threads],
      };
    case 'fb':
    case 'facebook':
      return {
        normalizedPlatform: 'facebook',
        targets: [LOGIN_TARGETS.facebook],
      };
    case 'ig':
    case 'instagram':
      return {
        normalizedPlatform: 'instagram',
        targets: [LOGIN_TARGETS.instagram],
      };
    case 'threads':
      return {
        normalizedPlatform: 'threads',
        targets: [LOGIN_TARGETS.threads],
      };
    default:
      throw new Error(
        `Platform tidak dikenal: "${rawPlatform}". ` +
          'Gunakan salah satu dari: all, fb, facebook, ig, instagram, threads.\n' +
          'Contoh: npm run login -- akun-1 all'
      );
  }
}

async function main(): Promise<void> {
  const cliArgs = process.argv.slice(2).filter((arg) => arg !== '--');
  const profileName = validateProfileName(cliArgs[0]?.trim() || config.profileName);
  const { normalizedPlatform, targets } = resolveLoginTargets(cliArgs[1]);

  console.log(
    `[login] Membuka Brave Browser dengan persistent profile: ./profiles/${profileName} (platform=${normalizedPlatform})`
  );
  const { profilePath, context, page } = await launchProfileLoginBrowser(profileName);

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  const abortController = new AbortController();
  let browserClosed = false;
  let sigIntAborted = false;

  const onContextClose = () => {
    browserClosed = true;
    abortController.abort();
  };

  const onSigInt = () => {
    sigIntAborted = true;
    console.log('\n[login] Dibatalkan (SIGINT). Menutup browser dengan rapi...');
    abortController.abort();
  };

  context.on('close', onContextClose);
  process.once('SIGINT', onSigInt);

  try {
    console.log(`[login] Mendeteksi identitas akun Facebook pada profil "${profileName}"...`);
    const fbInfo = await detectFacebookAccountInfo(context);
    saveProfileAccountInfo(profilePath, fbInfo);

    for (let i = 0; i < targets.length; i++) {
      const target = targets[i];
      const targetPage = i === 0 ? page : await context.newPage();
      console.log(`[login] Membuka tab ${target.label}: ${target.url} ...`);
      try {
        await targetPage.goto(target.url, LOGIN_GOTO_OPTIONS);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        console.warn(`[login] Peringatan saat membuka ${target.label} (${target.url}): ${msg}`);
      }
    }

    await page.bringToFront().catch(() => {});

    printFacebookIdentitySummary(profileName, fbInfo);

    console.log('');
    console.log('==============================================================');
    console.log(`Profil aktif : ./profiles/${profileName}`);
    console.log(`Tab terbuka  : ${targets.map((t) => `${t.label} (${t.url})`).join(', ')}`);
    console.log('');
    console.log(
      'Silakan login di jendela Brave yang terbuka. Setelah selesai, tekan ENTER di terminal ini (atau tutup jendela Brave) untuk menyimpan sesi.'
    );
    console.log('Selesaikan 2FA / checkpoint jika diminta sebelum menekan ENTER.');
    console.log('==============================================================');
    console.log('');

    try {
      await rl.question('Tekan ENTER setelah login selesai... ', {
        signal: abortController.signal,
      });
    } catch (error) {
      const isAbort = error instanceof Error && error.name === 'AbortError';
      if (!isAbort) {
        throw error;
      }
    }

    if (!browserClosed && !sigIntAborted && (!fbInfo.fbName || !fbInfo.email)) {
      console.log('[login] Memperbarui deteksi identitas akun Facebook sebelum menutup browser...');
      const refreshedInfo = await detectFacebookAccountInfo(context);
      if (
        refreshedInfo.fbName ||
        refreshedInfo.username ||
        refreshedInfo.profileUrl ||
        refreshedInfo.email
      ) {
        saveProfileAccountInfo(profilePath, refreshedInfo);
        printFacebookIdentitySummary(profileName, refreshedInfo);
      }
    }

    if (browserClosed) {
      console.log('[login] Jendela browser ditutup. Session yang sempat tersimpan dipertahankan.');
    } else {
      console.log('[login] Menyimpan session & cookies dan menutup browser...');
    }
  } finally {
    context.off('close', onContextClose);
    process.removeListener('SIGINT', onSigInt);
    rl.close();
    await context.close().catch(() => {});
  }

  console.log(`[login] Selesai. Profile tersimpan di: ./profiles/${profileName}`);
}

const isEntryModule =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntryModule) {
  main().catch((error) => {
    console.error('[login] Terjadi error:', error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
