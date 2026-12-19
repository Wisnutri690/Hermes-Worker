import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type BrowserContext, type Page } from 'playwright';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PROJECT_ROOT = path.resolve(__dirname, '..');

export const DEFAULT_PROFILE_SLOTS = ['akun-1', 'akun-2', 'akun-3', 'akun-4', 'akun-5'] as const;

export interface ProxyConfig {
  server: string;
  username?: string;
  password?: string;
}

interface ProfileSettings {
  label?: string;
  displayName?: string;
  email?: string;
  proxy?: ProxyConfig | null;
}

export interface ProfileConfigEntry {
  name: string;
  label: string;
  email: string | null;
  proxy: ProxyConfig | null;
  hasProfileDir: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (!raw) {
    return fallback;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return fallback;
  }
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function normalizeApiBaseUrl(raw: string | undefined, fallback: string): string {
  const trimmed = raw?.trim() || '';
  const selected = trimmed || fallback;
  return selected.replace(/\/+$/, '');
}

/**
 * Validate a profile directory name to prevent empty names or path traversal.
 */
export function validateProfileName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) {
    throw new Error(
      `Nama profil tidak valid: "${name}". Gunakan nama folder sederhana tanpa "/", "\\", atau "..".`
    );
  }
  return trimmed;
}

const profileName = validateProfileName(process.env.PROFILE_NAME?.trim() || 'akun-1');
const targetGroupUrl = process.env.TARGET_GROUP_URL?.trim() || '';
const dryRun = (process.env.DRY_RUN ?? 'true').trim().toLowerCase() !== 'false';
const browserExecutablePath = process.env.BROWSER_EXECUTABLE_PATH?.trim() || '';
const keepBrowserOpenRaw = process.env.KEEP_BROWSER_OPEN?.trim().toLowerCase();
const keepBrowserOpen = keepBrowserOpenRaw ? keepBrowserOpenRaw === 'true' : true;
const minDelaySec = parsePositiveIntEnv(process.env.MIN_DELAY_SEC, 35);
const maxDelaySecRaw = parsePositiveIntEnv(process.env.MAX_DELAY_SEC, 75);
const maxDelaySec = Math.max(minDelaySec, maxDelaySecRaw);
const maxPostsPerAccountPerDay = parsePositiveIntEnv(process.env.MAX_POSTS_PER_ACCOUNT_PER_DAY, 150);
const officialApiBaseUrl = normalizeApiBaseUrl(
  process.env.OFFICIAL_API_BASE_URL,
  'https://mustika88.web.id'
);
const geminiModel = process.env.GEMINI_MODEL?.trim() || 'gemini-3.5-flash-lite';

export const config = {
  profileName,
  targetGroupUrl,
  dryRun,
  browserExecutablePath,
  keepBrowserOpen,
  minDelaySec,
  maxDelaySec,
  maxPostsPerAccountPerDay,
  officialApiBaseUrl,
  geminiModel,
  paths: {
    profilesDir: path.join(PROJECT_ROOT, 'profiles'),
    profilePath: path.join(PROJECT_ROOT, 'profiles', profileName),
    profilesConfigFile: path.join(PROJECT_ROOT, 'profiles.json'),
    samplesDir: path.join(PROJECT_ROOT, 'samples'),
    screenshotsDir: path.join(PROJECT_ROOT, 'screenshots'),
    uploadsDir: path.join(PROJECT_ROOT, 'uploads'),
    jobsFile: path.join(PROJECT_ROOT, 'jobs.json'),
    groupsFile: path.join(PROJECT_ROOT, 'groups.json'),
    accountsStateFile: path.join(PROJECT_ROOT, 'accounts-state.json'),
  },
} as const;

/**
 * Resolve the persistent Brave profile directory for a given profile name.
 */
export function getProfilePath(name: string): string {
  return path.join(config.paths.profilesDir, validateProfileName(name));
}

function normalizeProxyConfig(proxy: ProxyConfig | null | undefined): ProxyConfig | undefined {
  if (!proxy) {
    return undefined;
  }

  const server = proxy.server.trim();
  if (!server) {
    return undefined;
  }

  const normalized: ProxyConfig = { server };
  const username = typeof proxy.username === 'string' ? proxy.username.trim() : '';
  if (username) {
    normalized.username = username;
  }

  if (typeof proxy.password === 'string' && proxy.password.length > 0) {
    normalized.password = proxy.password;
  }

  return normalized;
}

function parseProfileProxy(
  entry: Record<string, unknown>,
  profileName: string,
  configPath: string
): ProxyConfig | undefined {
  const profileEntry = entry as ProfileSettings;
  if (profileEntry.proxy === undefined || profileEntry.proxy === null) {
    return undefined;
  }

  if (!isPlainObject(profileEntry.proxy)) {
    throw new Error(
      `Field "proxy" untuk profil "${profileName}" di ${configPath} harus berupa object atau null.`
    );
  }

  const rawProxy = profileEntry.proxy as Record<string, unknown>;
  if (typeof rawProxy.server !== 'string' || !rawProxy.server.trim()) {
    throw new Error(
      `Field "proxy.server" untuk profil "${profileName}" di ${configPath} harus berupa string URL proxy yang valid.`
    );
  }

  if (rawProxy.username !== undefined && typeof rawProxy.username !== 'string') {
    throw new Error(
      `Field "proxy.username" untuk profil "${profileName}" di ${configPath} harus berupa string.`
    );
  }

  if (rawProxy.password !== undefined && typeof rawProxy.password !== 'string') {
    throw new Error(
      `Field "proxy.password" untuk profil "${profileName}" di ${configPath} harus berupa string.`
    );
  }

  return normalizeProxyConfig({
    server: rawProxy.server,
    username: rawProxy.username,
    password: rawProxy.password,
  });
}

function readProfilesJsonMap(): Record<string, Record<string, unknown>> {
  const configPath = config.paths.profilesConfigFile;
  if (!fs.existsSync(configPath)) {
    return {};
  }

  const raw = fs.readFileSync(configPath, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Gagal mem-parsing JSON di ${configPath}: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  if (!isPlainObject(parsed)) {
    throw new Error(
      `Format ${configPath} harus berupa object JSON yang memetakan nama profil ke konfigurasinya.`
    );
  }

  const result: Record<string, Record<string, unknown>> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (value === undefined || value === null) {
      result[key] = {};
      continue;
    }
    if (!isPlainObject(value)) {
      throw new Error(`Konfigurasi profil "${key}" di ${configPath} harus berupa object.`);
    }
    result[key] = value;
  }

  return result;
}

/**
 * Persist profiles.json atomically without touching existing profile directories.
 */
function saveProfilesJsonMap(map: Record<string, Record<string, unknown>>): void {
  const filePath = config.paths.profilesConfigFile;
  const payload = JSON.stringify(map, null, 2) + '\n';
  const tmpPath = `${filePath}.tmp`;

  try {
    fs.writeFileSync(tmpPath, payload, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // Ignore cleanup error for temp file.
    }
    fs.writeFileSync(filePath, payload, 'utf8');
  }
}

function readRemovedProfilesSet(): Set<string> {
  const filePath = config.paths.accountsStateFile;
  if (!fs.existsSync(filePath)) {
    return new Set<string>();
  }

  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (!raw) {
      return new Set<string>();
    }
    const parsed = JSON.parse(raw) as unknown;
    if (!isPlainObject(parsed) || !Array.isArray(parsed.removedProfiles)) {
      return new Set<string>();
    }

    const removed = new Set<string>();
    for (const item of parsed.removedProfiles) {
      if (typeof item === 'string' && item.trim()) {
        removed.add(item.trim().toLowerCase());
      }
    }
    return removed;
  } catch {
    return new Set<string>();
  }
}

export class ProfileRegistrationError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'ProfileRegistrationError';
    this.statusCode = statusCode;
  }
}

function parseProxyUrlString(rawUrl: string): ProxyConfig {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ProfileRegistrationError(
      'Format proxy tidak valid. Gunakan format seperti http://user:pass@host:port.',
      400
    );
  }

  const allowedProtocols = new Set(['http:', 'https:', 'socks4:', 'socks5:']);
  if (!allowedProtocols.has(parsed.protocol.toLowerCase()) || !parsed.hostname) {
    throw new ProfileRegistrationError(
      'Format proxy tidak valid. Gunakan format seperti http://user:pass@host:port.',
      400
    );
  }

  const server = `${parsed.protocol.toLowerCase()}//${parsed.host}`;
  const username = parsed.username ? decodeURIComponent(parsed.username) : undefined;
  const password = parsed.password ? decodeURIComponent(parsed.password) : undefined;

  return (
    normalizeProxyConfig({
      server,
      username,
      password,
    }) ?? { server }
  );
}

/**
 * Parse an optional proxy input (URL string or { server, username?, password? } object).
 */
export function parseProxyInput(raw: unknown): ProxyConfig | null {
  if (raw === undefined || raw === null) {
    return null;
  }

  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) {
      return null;
    }
    return parseProxyUrlString(trimmed);
  }

  if (isPlainObject(raw)) {
    const rawServer = typeof raw.server === 'string' ? raw.server.trim() : '';
    if (!rawServer) {
      return null;
    }
    const parsedFromServer = parseProxyUrlString(rawServer);
    const username =
      typeof raw.username === 'string' && raw.username.trim()
        ? raw.username.trim()
        : parsedFromServer.username;
    const password =
      typeof raw.password === 'string' && raw.password.length > 0
        ? raw.password
        : parsedFromServer.password;
    return (
      normalizeProxyConfig({
        server: parsedFromServer.server,
        username,
        password,
      }) ?? null
    );
  }

  throw new ProfileRegistrationError(
    'Format proxy tidak valid. Gunakan format seperti http://user:pass@host:port.',
    400
  );
}

/**
 * Register a new persistent profile entry in profiles.json, create its ./profiles/<id> folder,
 * and register it as standby in accounts-state.json without touching existing profiles.
 */
export function registerAccountProfile(input: {
  id: string;
  email?: string;
  label?: string;
  proxy?: unknown;
}): {
  name: string;
  label: string;
  email: string | null;
  proxy: ProxyConfig | null;
} {
  const rawId = typeof input.id === 'string' ? input.id : '';
  const normalizedId = rawId.trim().toLowerCase();

  if (!normalizedId) {
    throw new ProfileRegistrationError('ID profil wajib diisi.', 400);
  }

  if (!/^[a-z0-9-]+$/i.test(normalizedId)) {
    throw new ProfileRegistrationError(
      'ID profil tidak valid. Gunakan hanya huruf, angka, dan tanda hubung (-), contoh: akun-6.',
      400
    );
  }

  try {
    validateProfileName(normalizedId);
  } catch (error) {
    throw new ProfileRegistrationError(
      error instanceof Error ? error.message : 'ID profil tidak valid.',
      400
    );
  }

  const profilesMap = readProfilesJsonMap();
  const removedSet = readRemovedProfilesSet();
  const profileKeysLower = new Set(Object.keys(profilesMap).map((key) => key.toLowerCase()));
  const existingNames = new Set<string>();

  for (const name of DEFAULT_PROFILE_SLOTS) {
    const lower = name.toLowerCase();
    if (!removedSet.has(lower) || profileKeysLower.has(lower)) {
      existingNames.add(lower);
    }
  }
  for (const key of profileKeysLower) {
    existingNames.add(key);
  }

  if (fs.existsSync(config.paths.profilesDir)) {
    try {
      const entries = fs.readdirSync(config.paths.profilesDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) {
          const lower = entry.name.toLowerCase();
          if (!removedSet.has(lower) || profileKeysLower.has(lower)) {
            existingNames.add(lower);
          }
        }
      }
    } catch {
      // Ignore profile directory scan errors.
    }
  }

  const currentAccountsState = loadAccountsState();
  for (const key of Object.keys(currentAccountsState.accountStatuses)) {
    const lower = key.toLowerCase();
    if (!removedSet.has(lower) || profileKeysLower.has(lower)) {
      existingNames.add(lower);
    }
  }

  if (existingNames.has(normalizedId)) {
    throw new ProfileRegistrationError('ID akun sudah terdaftar', 409);
  }

  const cleanEmail =
    typeof input.email === 'string' && input.email.trim() ? input.email.trim() : undefined;
  const cleanLabel =
    typeof input.label === 'string' && input.label.trim() ? input.label.trim() : undefined;
  const parsedProxy = parseProxyInput(input.proxy);

  profilesMap[normalizedId] = {
    ...(cleanLabel ? { label: cleanLabel } : {}),
    ...(cleanEmail ? { email: cleanEmail } : {}),
    proxy: parsedProxy,
  };
  saveProfilesJsonMap(profilesMap);

  const profileDir = getProfilePath(normalizedId);
  fs.mkdirSync(profileDir, { recursive: true });

  const nextState = loadAccountsState([normalizedId]);
  nextState.accountStatuses[normalizedId] = {
    status: 'standby',
    updatedAt: new Date().toISOString(),
  };
  if (Array.isArray(nextState.removedProfiles)) {
    const filteredRemoved = nextState.removedProfiles.filter(
      (name) => name.toLowerCase() !== normalizedId
    );
    if (filteredRemoved.length > 0) {
      nextState.removedProfiles = filteredRemoved;
    } else {
      delete nextState.removedProfiles;
    }
  }
  saveAccountsState(nextState);

  return {
    name: normalizedId,
    label: cleanLabel ?? normalizedId,
    email: cleanEmail ?? null,
    proxy: parsedProxy,
  };
}

/**
 * Resolve optional per-profile proxy configuration from profiles.json.
 * Returns undefined when profiles.json does not exist or proxy is null.
 */
export function getProfileProxy(profileName: string): ProxyConfig | undefined {
  const validName = validateProfileName(profileName);
  const configPath = config.paths.profilesConfigFile;
  const profilesMap = readProfilesJsonMap();
  const entry = profilesMap[validName];
  if (!entry) {
    return undefined;
  }

  return parseProfileProxy(entry, validName, configPath);
}

/**
 * Discover configured and local persistent profiles (from profiles.json, ./profiles/*,
 * and optional extraProfileNames such as those referenced by jobs.json).
 */
export function loadProfilesMetadata(extraProfileNames: string[] = []): ProfileConfigEntry[] {
  const configPath = config.paths.profilesConfigFile;
  const profilesMap = readProfilesJsonMap();
  const removedSet = readRemovedProfilesSet();
  const profileKeysLower = new Set(Object.keys(profilesMap).map((key) => key.toLowerCase()));
  const discoveredNames = new Set<string>();

  for (const name of DEFAULT_PROFILE_SLOTS) {
    const lower = name.toLowerCase();
    if (!removedSet.has(lower) || profileKeysLower.has(lower)) {
      discoveredNames.add(name);
    }
  }

  for (const key of Object.keys(profilesMap)) {
    discoveredNames.add(key);
  }

  if (fs.existsSync(config.paths.profilesDir)) {
    const entries = fs.readdirSync(config.paths.profilesDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const lower = entry.name.toLowerCase();
        if (!removedSet.has(lower) || profileKeysLower.has(lower)) {
          discoveredNames.add(entry.name);
        }
      }
    }
  }

  for (const name of extraProfileNames) {
    const trimmed = name.trim();
    if (trimmed) {
      const lower = trimmed.toLowerCase();
      if (!removedSet.has(lower) || profileKeysLower.has(lower)) {
        discoveredNames.add(trimmed);
      }
    }
  }

  const result: ProfileConfigEntry[] = [];
  const sortedNames = Array.from(discoveredNames).sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
  );

  for (const rawName of sortedNames) {
    let validName: string;
    try {
      validName = validateProfileName(rawName);
    } catch {
      continue;
    }

    const entry = profilesMap[validName];
    const labelRaw =
      typeof entry?.label === 'string' && entry.label.trim()
        ? entry.label.trim()
        : typeof entry?.displayName === 'string' && entry.displayName.trim()
          ? entry.displayName.trim()
          : validName;
    const emailRaw =
      typeof entry?.email === 'string' && entry.email.trim() ? entry.email.trim() : null;

    const proxy = entry ? (parseProfileProxy(entry, validName, configPath) ?? null) : null;
    const profileDir = getProfilePath(validName);
    let hasProfileDir = false;
    try {
      hasProfileDir =
        fs.existsSync(profileDir) &&
        fs.statSync(profileDir).isDirectory() &&
        fs.readdirSync(profileDir).length > 0;
    } catch {
      hasProfileDir = false;
    }

    result.push({
      name: validName,
      label: labelRaw,
      email: emailRaw,
      proxy,
      hasProfileDir,
    });
  }

  return result;
}

/**
 * Ensure required local worker directories exist before launching Playwright.
 */
export function ensureProjectDirs(targetProfileName?: string): void {
  const targetProfilePath = getProfilePath(targetProfileName ?? config.profileName);
  const dirs = [
    config.paths.profilesDir,
    targetProfilePath,
    config.paths.samplesDir,
    config.paths.screenshotsDir,
  ];

  for (const dir of dirs) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

/**
 * Resolve the Brave Browser executable path from BROWSER_EXECUTABLE_PATH or
 * standard Windows installation directories.
 */
export function resolveBraveExecutablePath(): string {
  if (config.browserExecutablePath) {
    if (!fs.existsSync(config.browserExecutablePath)) {
      throw new Error(
        `BROWSER_EXECUTABLE_PATH di .env tidak ditemukan: "${config.browserExecutablePath}". ` +
          'Periksa kembali path brave.exe di file .env.'
      );
    }
    return config.browserExecutablePath;
  }

  const candidatePaths = [
    'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
    'C:\\Program Files (x86)\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
  ];

  if (process.env.LOCALAPPDATA) {
    candidatePaths.push(
      path.join(process.env.LOCALAPPDATA, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')
    );
  }

  for (const candidatePath of candidatePaths) {
    if (fs.existsSync(candidatePath)) {
      return candidatePath;
    }
  }

  throw new Error(
    'Executable Brave Browser (brave.exe) tidak ditemukan di lokasi default Windows:\n' +
      candidatePaths.map((p) => `- ${p}`).join('\n') +
      '\nSilakan isi BROWSER_EXECUTABLE_PATH secara manual di file .env.'
  );
}

const activeBrowserContexts = new Set<BrowserContext>();

/**
 * Close all currently tracked persistent browser contexts gracefully.
 */
export async function closeAllActiveBrowserContexts(): Promise<void> {
  const contexts = Array.from(activeBrowserContexts);
  if (contexts.length === 0) {
    return;
  }
  await Promise.allSettled(contexts.map((ctx) => ctx.close().catch(() => {})));
}

/**
 * Launch Brave Browser with a persistent user data directory so cookies and login state persist.
 */
export async function launchPersistentBrowser(
  profilePath: string,
  proxy?: ProxyConfig,
  options?: { keepExtraPages?: boolean }
): Promise<{ context: BrowserContext; page: Page }> {
  fs.mkdirSync(profilePath, { recursive: true });
  const executablePath = resolveBraveExecutablePath();
  const normalizedProxy = normalizeProxyConfig(proxy);
  console.log(`[browser] Menggunakan Brave Browser: ${executablePath}`);
  if (normalizedProxy) {
    console.log(
      `[browser] Menggunakan proxy: ${normalizedProxy.server}${normalizedProxy.username ? ' (authenticated)' : ''}`
    );
  } else {
    console.log('[browser] Tanpa proxy (koneksi langsung).');
  }

  const context = await chromium.launchPersistentContext(profilePath, {
    executablePath,
    headless: false,
    viewport: { width: 1280, height: 800 },
    ignoreDefaultArgs: ['--enable-automation'],
    args: [
      '--disable-blink-features=AutomationControlled',
      '--disable-notifications',
      '--disable-gpu',
      '--disable-session-crashed-bubble',
      '--hide-crash-restore-bubble',
      '--no-first-run',
      '--no-default-browser-check',
    ],
    ...(normalizedProxy ? { proxy: normalizedProxy } : {}),
  });

  activeBrowserContexts.add(context);
  context.once('close', () => {
    activeBrowserContexts.delete(context);
  });

  try {
    const pages = context.pages();
    const page = pages[0] ?? (await context.newPage());

    if (!options?.keepExtraPages) {
      const onStartupExtraPage = (extraPage: Page) => {
        if (extraPage !== page) {
          console.log(
            `[browser] Menutup tab ekstra startup (${extraPage.url() || 'about:blank'})...`
          );
          void extraPage.close().catch(() => {});
        }
      };
      context.on('page', onStartupExtraPage);
      const startupGuardTimer = setTimeout(() => {
        context.off('page', onStartupExtraPage);
      }, 3_000);
      startupGuardTimer.unref?.();
      context.once('close', () => {
        clearTimeout(startupGuardTimer);
        context.off('page', onStartupExtraPage);
      });
    }

    if (pages.length > 1) {
      console.log(
        `[browser] Menutup ${pages.length - 1} tab sisa sesi lama agar hanya 1 tab aktif...`
      );
      for (let i = 1; i < pages.length; i++) {
        await pages[i].close().catch(() => {});
      }
    }

    await page.bringToFront();
    return { context, page };
  } catch (error) {
    await context.close().catch(() => {});
    throw error;
  }
}

export type AccountStandbyStatus = 'active' | 'standby' | 'cooling' | 'banned' | 'limit';

export interface AccountStatusEntry {
  status: AccountStandbyStatus;
  reason?: string;
  updatedAt?: string;
  cooldownUntil?: string;
  shiftStartedAt?: string;
  shiftPostCount?: number;
}

export interface AccountsPacingConfig {
  dailyLimitPerAccount: number;
  minDelaySeconds: number;
  maxDelaySeconds: number;
  batchSize: number;
  batchCooldownMinutes: number;
  nonRelayBatchCooldownMinutes: number;
  relayEnabled: boolean;
  shiftMaxMinutes: number;
  shiftMaxPosts: number;
}

export interface AccountsState extends AccountsPacingConfig {
  activeProfile: string;
  accountStatuses: Record<string, AccountStatusEntry>;
  removedProfiles?: string[];
}

export const DEFAULT_ACCOUNTS_PACING: AccountsPacingConfig = {
  dailyLimitPerAccount: 150,
  minDelaySeconds: 35,
  maxDelaySeconds: 75,
  batchSize: 20,
  batchCooldownMinutes: 60,
  nonRelayBatchCooldownMinutes: 10,
  relayEnabled: true,
  shiftMaxMinutes: 60,
  shiftMaxPosts: 45,
};

function sortProfileNames(names: Iterable<string>): string[] {
  return Array.from(names).sort((a, b) => {
    const aSlotIdx = DEFAULT_PROFILE_SLOTS.indexOf(a as (typeof DEFAULT_PROFILE_SLOTS)[number]);
    const bSlotIdx = DEFAULT_PROFILE_SLOTS.indexOf(b as (typeof DEFAULT_PROFILE_SLOTS)[number]);
    if (aSlotIdx !== -1 && bSlotIdx !== -1) {
      return aSlotIdx - bSlotIdx;
    }
    if (aSlotIdx !== -1) {
      return -1;
    }
    if (bSlotIdx !== -1) {
      return 1;
    }
    return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
  });
}

function buildDefaultAccountsState(extraProfileNames: string[] = []): AccountsState {
  const nowIso = new Date().toISOString();
  const names = new Set<string>([...DEFAULT_PROFILE_SLOTS]);
  try {
    const profilesMap = readProfilesJsonMap();
    for (const key of Object.keys(profilesMap)) {
      names.add(key);
    }
  } catch {
    // Ignore profiles.json parse errors here.
  }
  for (const raw of extraProfileNames) {
    try {
      names.add(validateProfileName(raw));
    } catch {
      // Ignore invalid profile names.
    }
  }

  const orderedNames = sortProfileNames(names);
  const activeProfile = orderedNames.includes('akun-1') ? 'akun-1' : (orderedNames[0] ?? 'akun-1');
  const accountStatuses: Record<string, AccountStatusEntry> = {};

  for (const name of orderedNames) {
    accountStatuses[name] = {
      status: name === activeProfile ? 'active' : 'standby',
      updatedAt: nowIso,
    };
  }

  return {
    activeProfile,
    accountStatuses,
    ...DEFAULT_ACCOUNTS_PACING,
  };
}

function normalizeNonNegativeInt(raw: unknown, fallback: number, min: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return fallback;
  }
  const rounded = Math.floor(raw);
  return rounded >= min ? rounded : fallback;
}

function parseAccountStatusEntry(raw: unknown): AccountStatusEntry {
  if (!isPlainObject(raw)) {
    return { status: 'standby' };
  }
  const rawStatus = typeof raw.status === 'string' ? raw.status.trim() : '';
  const status: AccountStandbyStatus =
    rawStatus === 'active' ||
    rawStatus === 'standby' ||
    rawStatus === 'cooling' ||
    rawStatus === 'banned' ||
    rawStatus === 'limit'
      ? rawStatus
      : 'standby';

  const entry: AccountStatusEntry = { status };
  if (typeof raw.reason === 'string' && raw.reason.trim()) {
    entry.reason = raw.reason.trim();
  }
  if (typeof raw.updatedAt === 'string' && raw.updatedAt.trim()) {
    entry.updatedAt = raw.updatedAt.trim();
  }
  if (
    typeof raw.cooldownUntil === 'string' &&
    raw.cooldownUntil.trim() &&
    Number.isFinite(Date.parse(raw.cooldownUntil.trim()))
  ) {
    entry.cooldownUntil = raw.cooldownUntil.trim();
  }
  if (
    typeof raw.shiftStartedAt === 'string' &&
    raw.shiftStartedAt.trim() &&
    Number.isFinite(Date.parse(raw.shiftStartedAt.trim()))
  ) {
    entry.shiftStartedAt = raw.shiftStartedAt.trim();
  }
  if (
    typeof raw.shiftPostCount === 'number' &&
    Number.isFinite(raw.shiftPostCount) &&
    raw.shiftPostCount >= 0
  ) {
    entry.shiftPostCount = Math.floor(raw.shiftPostCount);
  }
  return entry;
}

/**
 * Persist accounts-state.json atomically.
 */
export function saveAccountsState(state: AccountsState): AccountsState {
  const filePath = config.paths.accountsStateFile;
  const payload = JSON.stringify(state, null, 2) + '\n';
  const tmpPath = `${filePath}.tmp`;

  try {
    fs.writeFileSync(tmpPath, payload, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // Ignore cleanup error for temp file.
    }
    fs.writeFileSync(filePath, payload, 'utf8');
  }

  return state;
}

/**
 * Wake up any 'cooling' accounts whose cooldownUntil timestamp has passed, returning them to 'standby'.
 */
export function autoWakeCooledAccounts(state: AccountsState, nowMs = Date.now()): string[] {
  const wokenProfiles: string[] = [];
  const nowIso = new Date(nowMs).toISOString();

  for (const [name, entry] of Object.entries(state.accountStatuses)) {
    if (entry.status !== 'cooling') {
      continue;
    }
    const wakeAtMs = entry.cooldownUntil ? Date.parse(entry.cooldownUntil) : Number.NaN;
    if (!entry.cooldownUntil || !Number.isFinite(wakeAtMs) || wakeAtMs <= nowMs) {
      state.accountStatuses[name] = {
        status: 'standby',
        updatedAt: nowIso,
      };
      wokenProfiles.push(name);
    }
  }

  return wokenProfiles;
}

/**
 * Find the earliest waking 'cooling' account in the state, if any.
 */
export function getEarliestCoolingWakeAt(
  state: AccountsState
): { profileName: string; wakeAtIso: string; wakeAtMs: number } | null {
  let earliest: { profileName: string; wakeAtIso: string; wakeAtMs: number } | null = null;
  for (const [profileName, entry] of Object.entries(state.accountStatuses)) {
    if (entry.status !== 'cooling' || !entry.cooldownUntil) {
      continue;
    }
    const wakeAtMs = Date.parse(entry.cooldownUntil);
    if (!Number.isFinite(wakeAtMs)) {
      continue;
    }
    if (!earliest || wakeAtMs < earliest.wakeAtMs) {
      earliest = {
        profileName,
        wakeAtIso: entry.cooldownUntil,
        wakeAtMs,
      };
    }
  }
  return earliest;
}

/**
 * Load persistent single-active-account & relay/standby state from accounts-state.json,
 * initializing defaults when missing or normalizing malformed entries.
 */
export function loadAccountsState(
  extraProfileNames: string[] = [],
  options: { autoWake?: boolean } = {}
): AccountsState {
  const filePath = config.paths.accountsStateFile;

  if (!fs.existsSync(filePath)) {
    const initial = buildDefaultAccountsState(extraProfileNames);
    return saveAccountsState(initial);
  }

  let parsed: unknown;
  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (!raw) {
      const initial = buildDefaultAccountsState(extraProfileNames);
      return saveAccountsState(initial);
    }
    parsed = JSON.parse(raw);
  } catch {
    const initial = buildDefaultAccountsState(extraProfileNames);
    return saveAccountsState(initial);
  }

  if (!isPlainObject(parsed)) {
    const initial = buildDefaultAccountsState(extraProfileNames);
    return saveAccountsState(initial);
  }

  const dailyLimitPerAccount = normalizeNonNegativeInt(
    parsed.dailyLimitPerAccount,
    DEFAULT_ACCOUNTS_PACING.dailyLimitPerAccount,
    1
  );
  const minDelaySeconds = normalizeNonNegativeInt(
    parsed.minDelaySeconds,
    DEFAULT_ACCOUNTS_PACING.minDelaySeconds,
    0
  );
  const maxDelaySecondsRaw = normalizeNonNegativeInt(
    parsed.maxDelaySeconds,
    DEFAULT_ACCOUNTS_PACING.maxDelaySeconds,
    0
  );
  const maxDelaySeconds = Math.max(minDelaySeconds, maxDelaySecondsRaw);
  const batchSize = normalizeNonNegativeInt(
    parsed.batchSize,
    DEFAULT_ACCOUNTS_PACING.batchSize,
    1
  );
  const batchCooldownMinutes = normalizeNonNegativeInt(
    parsed.batchCooldownMinutes,
    DEFAULT_ACCOUNTS_PACING.batchCooldownMinutes,
    0
  );
  const nonRelayBatchCooldownMinutes = normalizeNonNegativeInt(
    parsed.nonRelayBatchCooldownMinutes,
    DEFAULT_ACCOUNTS_PACING.nonRelayBatchCooldownMinutes,
    0
  );
  const relayEnabled =
    typeof parsed.relayEnabled === 'boolean'
      ? parsed.relayEnabled
      : DEFAULT_ACCOUNTS_PACING.relayEnabled;
  const shiftMaxMinutes = normalizeNonNegativeInt(
    parsed.shiftMaxMinutes,
    DEFAULT_ACCOUNTS_PACING.shiftMaxMinutes,
    1
  );
  const shiftMaxPosts = normalizeNonNegativeInt(
    parsed.shiftMaxPosts,
    DEFAULT_ACCOUNTS_PACING.shiftMaxPosts,
    1
  );

  let profilesMap: Record<string, Record<string, unknown>> = {};
  try {
    profilesMap = readProfilesJsonMap();
  } catch {
    // Ignore profiles.json parse errors here so accounts-state loading remains resilient.
  }
  const profileKeysLower = new Set(Object.keys(profilesMap).map((key) => key.toLowerCase()));

  const cleanedRemovedProfiles: string[] = [];
  const removedSet = new Set<string>();
  if (Array.isArray(parsed.removedProfiles)) {
    for (const item of parsed.removedProfiles) {
      if (typeof item !== 'string') {
        continue;
      }
      const trimmed = item.trim();
      if (!trimmed) {
        continue;
      }
      const lower = trimmed.toLowerCase();
      if (profileKeysLower.has(lower) || removedSet.has(lower)) {
        continue;
      }
      removedSet.add(lower);
      cleanedRemovedProfiles.push(trimmed);
    }
  }

  const rawStatuses = isPlainObject(parsed.accountStatuses) ? parsed.accountStatuses : {};
  const knownNames = new Set<string>();

  for (const name of DEFAULT_PROFILE_SLOTS) {
    const lower = name.toLowerCase();
    if (!removedSet.has(lower) || profileKeysLower.has(lower)) {
      knownNames.add(name);
    }
  }
  for (const key of Object.keys(rawStatuses)) {
    const lower = key.toLowerCase();
    if (!removedSet.has(lower) || profileKeysLower.has(lower)) {
      knownNames.add(key);
    }
  }
  for (const name of extraProfileNames) {
    const lower = name.trim().toLowerCase();
    if (lower && (!removedSet.has(lower) || profileKeysLower.has(lower))) {
      knownNames.add(name);
    }
  }
  for (const key of Object.keys(profilesMap)) {
    knownNames.add(key);
  }

  if (fs.existsSync(config.paths.profilesDir)) {
    try {
      const entries = fs.readdirSync(config.paths.profilesDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) {
          const lower = entry.name.toLowerCase();
          if (!removedSet.has(lower) || profileKeysLower.has(lower)) {
            knownNames.add(entry.name);
          }
        }
      }
    } catch {
      // Ignore profile directory scan errors.
    }
  }

  const validNames: string[] = [];
  for (const candidate of sortProfileNames(knownNames)) {
    try {
      validNames.push(validateProfileName(candidate));
    } catch {
      // Skip invalid names.
    }
  }

  const accountStatuses: Record<string, AccountStatusEntry> = {};
  for (const name of validNames) {
    accountStatuses[name] = parseAccountStatusEntry(rawStatuses[name]);
  }

  let activeProfile = '';
  const requestedActive = typeof parsed.activeProfile === 'string' ? parsed.activeProfile.trim() : '';
  if (
    requestedActive &&
    accountStatuses[requestedActive] &&
    accountStatuses[requestedActive].status === 'active'
  ) {
    activeProfile = requestedActive;
  } else {
    const activeEntry = validNames.find((name) => accountStatuses[name]?.status === 'active');
    if (activeEntry) {
      activeProfile = activeEntry;
    }
  }

  // Enforce at most 1 active profile at a time.
  for (const name of validNames) {
    if (accountStatuses[name].status === 'active' && name !== activeProfile) {
      accountStatuses[name] = {
        status: 'standby',
        updatedAt: accountStatuses[name].updatedAt,
      };
    }
  }

  const state: AccountsState = {
    activeProfile,
    accountStatuses,
    ...(cleanedRemovedProfiles.length > 0 ? { removedProfiles: cleanedRemovedProfiles } : {}),
    dailyLimitPerAccount,
    minDelaySeconds,
    maxDelaySeconds,
    batchSize,
    batchCooldownMinutes,
    nonRelayBatchCooldownMinutes,
    relayEnabled,
    shiftMaxMinutes,
    shiftMaxPosts,
  };

  if (options.autoWake !== false) {
    const woken = autoWakeCooledAccounts(state);
    if (woken.length > 0) {
      saveAccountsState(state);
    }
  }

  return state;
}

/**
 * Validate and persist pacing, relay shift, & daily limit configuration to accounts-state.json.
 */
export function updateAccountsPacingConfig(patch: Partial<AccountsPacingConfig>): AccountsState {
  const state = loadAccountsState();

  const validateInt = (value: unknown, label: string, min: number): number => {
    if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
      throw new Error(`Field "${label}" harus berupa bilangan bulat yang valid.`);
    }
    if (value < min) {
      throw new Error(`Field "${label}" minimal bernilai ${min}.`);
    }
    return value;
  };

  const validateDelaySec = (value: unknown, label: string): number => {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error(`Field "${label}" harus berupa angka yang valid.`);
    }
    return Math.max(0, Math.floor(value));
  };

  const nextDailyLimit =
    patch.dailyLimitPerAccount !== undefined
      ? validateInt(patch.dailyLimitPerAccount, 'dailyLimitPerAccount', 1)
      : state.dailyLimitPerAccount;
  const nextMinDelay =
    patch.minDelaySeconds !== undefined
      ? validateDelaySec(patch.minDelaySeconds, 'minDelaySeconds')
      : state.minDelaySeconds;
  const nextMaxDelay =
    patch.maxDelaySeconds !== undefined
      ? validateDelaySec(patch.maxDelaySeconds, 'maxDelaySeconds')
      : state.maxDelaySeconds;
  const nextBatchSize =
    patch.batchSize !== undefined
      ? validateInt(patch.batchSize, 'batchSize', 1)
      : state.batchSize;
  const nextBatchCooldown =
    patch.batchCooldownMinutes !== undefined
      ? validateInt(patch.batchCooldownMinutes, 'batchCooldownMinutes', 0)
      : state.batchCooldownMinutes;
  const nextNonRelayBatchCooldown =
    patch.nonRelayBatchCooldownMinutes !== undefined
      ? validateInt(patch.nonRelayBatchCooldownMinutes, 'nonRelayBatchCooldownMinutes', 0)
      : state.nonRelayBatchCooldownMinutes;
  const nextRelayEnabled =
    patch.relayEnabled !== undefined
      ? (() => {
          if (typeof patch.relayEnabled !== 'boolean') {
            throw new Error('Field "relayEnabled" harus berupa boolean.');
          }
          return patch.relayEnabled;
        })()
      : state.relayEnabled;
  const nextShiftMaxMinutes =
    patch.shiftMaxMinutes !== undefined
      ? validateInt(patch.shiftMaxMinutes, 'shiftMaxMinutes', 1)
      : state.shiftMaxMinutes;
  const nextShiftMaxPosts =
    patch.shiftMaxPosts !== undefined
      ? validateInt(patch.shiftMaxPosts, 'shiftMaxPosts', 1)
      : state.shiftMaxPosts;

  const finalMaxDelay = nextMaxDelay < nextMinDelay ? nextMinDelay : nextMaxDelay;

  const nextState: AccountsState = {
    ...state,
    dailyLimitPerAccount: nextDailyLimit,
    minDelaySeconds: nextMinDelay,
    maxDelaySeconds: finalMaxDelay,
    batchSize: nextBatchSize,
    batchCooldownMinutes: nextBatchCooldown,
    nonRelayBatchCooldownMinutes: nextNonRelayBatchCooldown,
    relayEnabled: nextRelayEnabled,
    shiftMaxMinutes: nextShiftMaxMinutes,
    shiftMaxPosts: nextShiftMaxPosts,
  };

  return saveAccountsState(nextState);
}

/**
 * Promote a specific profile to be the single activeProfile (demoting any previous active profile to standby).
 */
export function activateAccountProfile(profileName: string): AccountsState {
  const validName = validateProfileName(profileName);
  const state = loadAccountsState([validName]);
  const nowIso = new Date().toISOString();

  for (const [name, entry] of Object.entries(state.accountStatuses)) {
    if (name !== validName && entry.status === 'active') {
      state.accountStatuses[name] = {
        status: 'standby',
        updatedAt: nowIso,
      };
    }
  }

  state.accountStatuses[validName] = {
    status: 'active',
    updatedAt: nowIso,
  };
  state.activeProfile = validName;

  return saveAccountsState(state);
}

/**
 * Reset a cooling/banned/limit profile back to standby (or active if no active profile currently exists).
 */
export function resetAccountProfileStatus(profileName: string): AccountsState {
  const validName = validateProfileName(profileName);
  const state = loadAccountsState([validName]);
  const nowIso = new Date().toISOString();

  const hasOtherActive = Object.entries(state.accountStatuses).some(
    ([name, entry]) => name !== validName && entry.status === 'active'
  );

  if (!hasOtherActive) {
    state.accountStatuses[validName] = {
      status: 'active',
      updatedAt: nowIso,
    };
    state.activeProfile = validName;
  } else {
    state.accountStatuses[validName] = {
      status: 'standby',
      updatedAt: nowIso,
    };
    if (state.activeProfile === validName) {
      const nextActive = Object.entries(state.accountStatuses).find(
        ([, entry]) => entry.status === 'active'
      );
      state.activeProfile = nextActive ? nextActive[0] : '';
    }
  }

  return saveAccountsState(state);
}

/**
 * Record shift start timestamp and optionally increment shiftPostCount on the active profile.
 */
export function recordShiftPostProgress(
  profileName: string,
  options: { incrementPostCount?: boolean; nowMs?: number } = {}
): AccountsState {
  const validName = validateProfileName(profileName);
  const state = loadAccountsState([validName]);
  const nowMs = options.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const current = state.accountStatuses[validName] ?? { status: 'active' };

  state.accountStatuses[validName] = {
    ...current,
    shiftStartedAt: current.shiftStartedAt || nowIso,
    shiftPostCount: (current.shiftPostCount ?? 0) + (options.incrementPostCount ? 1 : 0),
    updatedAt: nowIso,
  };

  return saveAccountsState(state);
}

export interface RotateRelayResult {
  state: AccountsState;
  previousProfile: string;
  nextProfile: string | null;
  cooldownUntil: string;
  earliestWakeAt: string | null;
  wokenProfiles: string[];
}

/**
 * Move the current activeProfile to 'cooling' for batchCooldownMinutes and rotate sequentially
 * to the next available 'standby' account.
 */
export function rotateRelayAccount(
  state: AccountsState,
  nowMs = Date.now()
): RotateRelayResult {
  const wokenProfiles = autoWakeCooledAccounts(state, nowMs);
  const nowIso = new Date(nowMs).toISOString();

  const previousProfile =
    state.activeProfile ||
    Object.entries(state.accountStatuses).find(([, entry]) => entry.status === 'active')?.[0] ||
    '';

  const cooldownMs = Math.max(0, state.batchCooldownMinutes) * 60_000;
  const cooldownUntil = new Date(nowMs + cooldownMs).toISOString();

  if (previousProfile) {
    if (cooldownMs > 0) {
      state.accountStatuses[previousProfile] = {
        status: 'cooling',
        cooldownUntil,
        updatedAt: nowIso,
      };
    } else {
      state.accountStatuses[previousProfile] = {
        status: 'standby',
        updatedAt: nowIso,
      };
    }
  }

  for (const [name, entry] of Object.entries(state.accountStatuses)) {
    if (name !== previousProfile && entry.status === 'active') {
      state.accountStatuses[name] = {
        status: 'standby',
        updatedAt: nowIso,
      };
    }
  }

  const orderedNames = sortProfileNames(Object.keys(state.accountStatuses));
  const prevIdx = previousProfile ? orderedNames.indexOf(previousProfile) : -1;
  const searchOrder =
    prevIdx >= 0
      ? [
          ...orderedNames.slice(prevIdx + 1),
          ...orderedNames.slice(0, prevIdx),
          ...(cooldownMs === 0 ? [previousProfile] : []),
        ]
      : orderedNames;

  const nextProfile =
    searchOrder.find((name) => state.accountStatuses[name]?.status === 'standby') ?? null;

  let earliestWakeAt: string | null = null;
  if (nextProfile) {
    state.accountStatuses[nextProfile] = {
      status: 'active',
      updatedAt: nowIso,
      shiftPostCount: 0,
    };
    state.activeProfile = nextProfile;
  } else {
    state.activeProfile = '';
    earliestWakeAt = getEarliestCoolingWakeAt(state)?.wakeAtIso ?? null;
  }

  saveAccountsState(state);
  return {
    state,
    previousProfile,
    nextProfile,
    cooldownUntil,
    earliestWakeAt,
    wokenProfiles,
  };
}

/**
 * Find the next available cold standby account in priority order (akun-1 .. akun-5, then extras).
 */
export function findNextStandbyAccount(state: AccountsState): string | null {
  const orderedNames = sortProfileNames(Object.keys(state.accountStatuses));
  for (const name of orderedNames) {
    if (state.accountStatuses[name]?.status === 'standby') {
      return name;
    }
  }
  return null;
}

/**
 * Remove a profile entry from profiles.json and accounts-state.json cleanly so it is not
 * resurrected by directory or default-slot scans when its browser folder is retained.
 */
export function deleteAccountProfile(
  profileName: string,
  options: { folderDeleted?: boolean } = {}
): { deletedId: string; accountsState: AccountsState } {
  const validId = validateProfileName(profileName);
  const validLower = validId.toLowerCase();

  const profilesMap = readProfilesJsonMap();
  let profilesChanged = false;
  for (const key of Object.keys(profilesMap)) {
    if (key === validId || key.toLowerCase() === validLower) {
      delete profilesMap[key];
      profilesChanged = true;
    }
  }
  if (profilesChanged || fs.existsSync(config.paths.profilesConfigFile)) {
    saveProfilesJsonMap(profilesMap);
  }

  const accountsState = loadAccountsState([], { autoWake: false });
  for (const key of Object.keys(accountsState.accountStatuses)) {
    if (key === validId || key.toLowerCase() === validLower) {
      delete accountsState.accountStatuses[key];
    }
  }

  const remainingRemoved = (accountsState.removedProfiles ?? []).filter(
    (name) => name.toLowerCase() !== validLower
  );
  const isDefaultSlot = DEFAULT_PROFILE_SLOTS.some(
    (slot) => slot.toLowerCase() === validLower
  );
  const folderStillExists = fs.existsSync(getProfilePath(validId));
  if (!options.folderDeleted || folderStillExists || isDefaultSlot) {
    remainingRemoved.push(validId);
  }

  if (remainingRemoved.length > 0) {
    accountsState.removedProfiles = remainingRemoved;
  } else {
    delete accountsState.removedProfiles;
  }

  saveAccountsState(accountsState);
  return { deletedId: validId, accountsState };
}

/**
 * Mark the current active profile as banned/limit and automatically promote the next standby profile.
 */
export function failoverToNextStandby(
  currentProfile: string,
  failureStatus: 'banned' | 'limit',
  reason: string
): { state: AccountsState; nextProfile: string | null } {
  const validCurrent = validateProfileName(currentProfile);
  const state = loadAccountsState([validCurrent]);
  autoWakeCooledAccounts(state);
  const nowIso = new Date().toISOString();

  state.accountStatuses[validCurrent] = {
    status: failureStatus,
    reason: reason.trim() || (failureStatus === 'limit' ? 'Kuota harian tercapai' : 'Akun terkena banned/checkpoint'),
    updatedAt: nowIso,
  };

  for (const [name, entry] of Object.entries(state.accountStatuses)) {
    if (name !== validCurrent && entry.status === 'active') {
      state.accountStatuses[name] = {
        status: 'standby',
        updatedAt: nowIso,
      };
    }
  }

  const nextProfile = findNextStandbyAccount(state);
  if (nextProfile) {
    state.accountStatuses[nextProfile] = {
      status: 'active',
      updatedAt: nowIso,
      shiftPostCount: 0,
    };
    state.activeProfile = nextProfile;
  } else {
    state.activeProfile = '';
  }

  saveAccountsState(state);
  return { state, nextProfile };
}

/**
 * Format local timestamp as YYYYMMDD-HHmmss for screenshot filenames.
 */
export function formatTimestamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const year = date.getFullYear();
  const month = pad(date.getMonth() + 1);
  const day = pad(date.getDate());
  const hours = pad(date.getHours());
  const minutes = pad(date.getMinutes());
  const seconds = pad(date.getSeconds());
  return `${year}${month}${day}-${hours}${minutes}${seconds}`;
}
