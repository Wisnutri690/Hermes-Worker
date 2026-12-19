import express, { type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import multer from 'multer';
import type { BrowserContext, Page } from 'playwright';
import {
  activateAccountProfile,
  closeAllActiveBrowserContexts,
  config,
  deleteAccountProfile,
  findNextStandbyAccount,
  getProfilePath,
  loadAccountsState,
  loadProfilesMetadata,
  ProfileRegistrationError,
  PROJECT_ROOT,
  registerAccountProfile,
  resetAccountProfileStatus,
  updateAccountsPacingConfig,
  validateProfileName,
} from './config';
import {
  FACEBOOK_LOGIN_URL,
  LOGIN_GOTO_OPTIONS,
  launchProfileLoginBrowser,
} from './login';
import {
  addJob,
  addJobs,
  deleteJobById,
  generateNextJobId,
  isJobScheduledInFuture,
  loadJobsOrEmpty,
  resetJobToPending,
  resolveJobPlatform,
  VALID_PLATFORMS,
  type JobPlatform,
  type QueueJob,
} from './queue-store';
import { runQueue } from './run-queue';
import {
  downloadVehicleImagesToJobDir,
  fetchAvailableOfficialVehicles,
  fetchOfficialVehicleDetail,
  generateVerifiedCaptions,
  rotateImageUrlsForAccount,
  type CachedImageAsset,
  type OfficialVehicleDetail,
} from './official-stock';
import {
  CAPTION_TEMPLATES,
  formatPhoneNumberVariant,
  generateAccountVariations,
  generateAccountVariationsDetailed,
} from './caption-templates';
import {
  addGroup,
  bulkAddGroups,
  bulkDeleteGroups,
  cleanFacebookGroupUrl,
  deleteGroup,
  isValidFacebookGroupUrl,
  loadGroups,
  normalizeFacebookGroupUrl,
  resetGroupMembership,
  type SavedGroup,
} from './group-store';
import {
  processAntiDuplicateImage,
  rotateItemsForAccount,
  saveAntiDuplicateImagesToJobDir,
  type SupportedImageExt,
} from './image-processor';
import { cleanupOldArtifacts } from './cleanup';
import {
  generateAiAccountVariations,
  generateBulkGroupVariations,
  generateSmartPost,
  getAiStatus,
  saveGeminiApiKey,
} from './ai-service';
import {
  formatUiErrorMessage,
  stripAnsiCodes,
  uiState,
  type LogEntry,
  type UiStateSnapshot,
} from './ui-state';

const PORT = Number(process.env.UI_PORT) || 3888;
const PUBLIC_DIR = path.join(PROJECT_ROOT, 'public');

const app = express();
app.use(express.json());

fs.mkdirSync(config.paths.screenshotsDir, { recursive: true });
fs.mkdirSync(config.paths.uploadsDir, { recursive: true });
app.use((req, res, next) => {
  if (req.path === '/' || req.path === '/index.html') {
    res.setHeader('Cache-Control', 'no-cache');
  }
  next();
});
app.use('/screenshots', express.static(config.paths.screenshotsDir));
app.use(express.static(PUBLIC_DIR));

interface UiSavedGroup extends SavedGroup {
  errorSummary?: string | null;
  errorDetail?: string | null;
}

function sanitizeGroupForUi(group: SavedGroup): UiSavedGroup {
  const cleanRestricted =
    typeof group.restrictedReason === 'string'
      ? stripAnsiCodes(group.restrictedReason).trim()
      : undefined;
  const cleanLastError =
    typeof group.lastErrorReason === 'string'
      ? stripAnsiCodes(group.lastErrorReason).trim()
      : undefined;
  const formatted = formatUiErrorMessage(cleanRestricted || cleanLastError || null);

  return {
    ...group,
    ...(cleanRestricted ? { restrictedReason: cleanRestricted } : {}),
    ...(cleanLastError ? { lastErrorReason: cleanLastError } : {}),
    errorSummary: formatted?.summary ?? null,
    errorDetail: formatted?.detail ?? null,
  };
}

function sanitizeGroupsForUi(groups: SavedGroup[]): UiSavedGroup[] {
  return groups.map(sanitizeGroupForUi);
}

const ALLOWED_IMAGE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/pjpeg',
  'image/jfif',
  'image/png',
  'image/webp',
]);
const ALLOWED_IMAGE_EXT_REGEX = /\.(jpe?g|png|webp|jfif)$/i;
const ALLOWED_VIDEO_MIME_TYPES = new Set([
  'video/mp4',
  'video/quicktime',
  'video/webm',
  'video/x-m4v',
  'video/m4v',
]);
const ALLOWED_VIDEO_EXT_REGEX = /\.(mp4|mov|webm|m4v)$/i;
const MAX_UPLOAD_FILES = 10;
const MAX_IMAGE_FILE_SIZE_BYTES = 15 * 1024 * 1024;
const MAX_VIDEO_FILE_SIZE_BYTES = 100 * 1024 * 1024;
type SupportedVideoExt = '.mp4' | '.mov' | '.webm' | '.m4v';

function isVideoFile(file: Express.Multer.File): boolean {
  const mime = (file.mimetype || '').toLowerCase();
  return ALLOWED_VIDEO_MIME_TYPES.has(mime) || ALLOWED_VIDEO_EXT_REGEX.test(file.originalname || '');
}

function isImageFile(file: Express.Multer.File): boolean {
  const mime = (file.mimetype || '').toLowerCase();
  return ALLOWED_IMAGE_MIME_TYPES.has(mime) || ALLOWED_IMAGE_EXT_REGEX.test(file.originalname || '');
}

const uploadMediaMiddleware = multer({
  storage: multer.memoryStorage(),
  limits: {
    files: MAX_UPLOAD_FILES,
    fileSize: MAX_VIDEO_FILE_SIZE_BYTES,
  },
  fileFilter: (_req, file, cb) => {
    if (isImageFile(file) || isVideoFile(file)) {
      cb(null, true);
      return;
    }
    cb(new Error('Format media harus gambar (.jpg/.jpeg/.png/.webp/.jfif) atau video (.mp4/.mov/.webm/.m4v).'));
  },
}).fields([
  { name: 'images', maxCount: MAX_UPLOAD_FILES },
  { name: 'media', maxCount: MAX_UPLOAD_FILES },
]);

function runMediaUpload(req: Request, res: Response): Promise<void> {
  return new Promise((resolve, reject) => {
    uploadMediaMiddleware(req, res, (err: unknown) => {
      if (!err) {
        resolve();
        return;
      }
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_COUNT') {
          reject(new Error(`Maksimal ${MAX_UPLOAD_FILES} file media per job.`));
          return;
        }
        if (err.code === 'LIMIT_FILE_SIZE') {
          reject(new Error('Ukuran maksimal file video adalah 100 MB.'));
          return;
        }
        reject(new Error(`Gagal memproses upload media: ${err.message}`));
        return;
      }
      reject(err instanceof Error ? err : new Error(String(err)));
    });
  });
}

function extractUploadedMediaFiles(req: Request): Express.Multer.File[] {
  const raw = req.files;
  if (Array.isArray(raw)) {
    return raw;
  }
  if (!raw || typeof raw !== 'object') {
    return [];
  }
  const fields = raw as Record<string, Express.Multer.File[]>;
  return [...(fields.images ?? []), ...(fields.media ?? [])];
}

function resolveImageExtension(file: Express.Multer.File): SupportedImageExt {
  const mime = file.mimetype.toLowerCase();
  if (mime === 'image/jpeg' || mime === 'image/jpg' || mime === 'image/pjpeg' || mime === 'image/jfif') {
    return '.jpg';
  }
  if (mime === 'image/png') {
    return '.png';
  }
  if (mime === 'image/webp') {
    return '.webp';
  }
  const extMatch = ALLOWED_IMAGE_EXT_REGEX.exec(file.originalname || '');
  if (extMatch) {
    const normalized = extMatch[0].toLowerCase();
    return (normalized === '.jpeg' || normalized === '.jfif' ? '.jpg' : normalized) as SupportedImageExt;
  }
  return '.jpg';
}

function resolveVideoExtension(file: Express.Multer.File): SupportedVideoExt {
  const extMatch = ALLOWED_VIDEO_EXT_REGEX.exec(file.originalname || '');
  if (extMatch) {
    return extMatch[0].toLowerCase() as SupportedVideoExt;
  }
  const mime = file.mimetype.toLowerCase();
  if (mime === 'video/quicktime') {
    return '.mov';
  }
  if (mime === 'video/webm') {
    return '.webm';
  }
  if (mime === 'video/x-m4v' || mime === 'video/m4v') {
    return '.m4v';
  }
  return '.mp4';
}

function saveDirectVideosToJobDir(params: {
  videos: ReadonlyArray<{ buffer: Buffer; baseName: string; ext: SupportedVideoExt }>;
  jobId: string;
  uploadsDir: string;
}): { imagesDir: string; savedFiles: string[] } {
  const { videos, jobId, uploadsDir } = params;
  const cleanJobId = jobId.trim();
  if (
    !cleanJobId ||
    cleanJobId.includes('/') ||
    cleanJobId.includes('\\') ||
    cleanJobId.includes('..')
  ) {
    throw new Error(`jobId tidak valid: "${jobId}"`);
  }
  if (videos.length === 0) {
    return { imagesDir: '', savedFiles: [] };
  }

  const uploadsRoot = path.resolve(uploadsDir);
  const jobUploadDir = path.resolve(uploadsRoot, cleanJobId);
  if (jobUploadDir === uploadsRoot || !jobUploadDir.startsWith(`${uploadsRoot}${path.sep}`)) {
    throw new Error(`Direktori upload tidak valid untuk jobId "${cleanJobId}".`);
  }

  fs.mkdirSync(jobUploadDir, { recursive: true });
  const savedFiles: string[] = [];
  for (let idx = 0; idx < videos.length; idx++) {
    const video = videos[idx];
    const indexPrefix = String(idx + 1).padStart(2, '0');
    const fileName = `video-${indexPrefix}-${video.baseName}${video.ext}`;
    fs.writeFileSync(path.join(jobUploadDir, fileName), video.buffer);
    savedFiles.push(fileName);
  }

  return {
    imagesDir: `./uploads/${cleanJobId}`,
    savedFiles,
  };
}

function parseStringListField(rawValue: unknown, splitByNewline = false): string[] {
  if (Array.isArray(rawValue)) {
    return rawValue
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean);
  }
  if (typeof rawValue !== 'string') {
    return [];
  }
  const trimmed = rawValue.trim();
  if (!trimmed) {
    return [];
  }
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim())
          .filter(Boolean);
      }
    } catch {
      // Fall through to delimiter parsing.
    }
  }
  const delimiter = splitByNewline ? /[\r\n,]+/ : /,+/;
  return trimmed
    .split(delimiter)
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseAccountCaptionsMap(rawValue: unknown): Record<string, string> {
  let source: unknown = rawValue;
  if (typeof rawValue === 'string') {
    const trimmed = rawValue.trim();
    if (!trimmed) {
      return {};
    }
    try {
      source = JSON.parse(trimmed);
    } catch {
      return {};
    }
  }
  if (typeof source !== 'object' || source === null || Array.isArray(source)) {
    return {};
  }
  const result: Record<string, string> = {};
  for (const [key, val] of Object.entries(source)) {
    if (typeof val === 'string') {
      const cleanKey = key.trim();
      const cleanVal = val.replace(/\r\n/g, '\n').trim();
      if (cleanKey && cleanVal) {
        result[cleanKey] = cleanVal;
      }
    }
  }
  return result;
}

function sanitizeFileBaseName(originalName: string): string {
  const withoutExt = path.basename(originalName || 'image', path.extname(originalName || ''));
  const sanitized = withoutExt.replace(/[^a-zA-Z0-9_-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  return (sanitized || 'image').slice(0, 48);
}

function safeRemoveJobUploadsDir(jobId: string): void {
  const uploadsRoot = path.resolve(config.paths.uploadsDir);
  const targetDir = path.resolve(uploadsRoot, jobId);
  if (targetDir === uploadsRoot || !targetDir.startsWith(`${uploadsRoot}${path.sep}`)) {
    return;
  }
  if (fs.existsSync(targetDir)) {
    fs.rmSync(targetDir, { recursive: true, force: true });
  }
}

function getSingleParam(value: string | string[] | undefined): string {
  if (Array.isArray(value)) {
    return (value[0] ?? '').trim();
  }
  return (value ?? '').trim();
}

let activeAbortController: AbortController | null = null;
let stopRequested = false;
const openLoginSessions = new Map<string, { context: BrowserContext; page: Page }>();

function writeSseEvent(res: Response, eventName: string, data: unknown): void {
  res.write(`event: ${eventName}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

app.get('/api/state', (_req: Request, res: Response) => {
  res.json(uiState.getSnapshot());
});

app.get('/api/events', (req: Request, res: Response) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  writeSseEvent(res, 'snapshot', uiState.getSnapshot(true));

  const onState = (snapshot: UiStateSnapshot) => {
    writeSseEvent(res, 'state', snapshot);
  };
  const onCooldown = (snapshot: UiStateSnapshot) => {
    writeSseEvent(res, 'cooldown', snapshot);
  };
  const onLog = (entry: LogEntry) => {
    writeSseEvent(res, 'log', entry);
  };
  const onLogsCleared = () => {
    writeSseEvent(res, 'logs_cleared', { clearedAt: new Date().toISOString() });
  };

  uiState.on('state', onState);
  uiState.on('cooldown', onCooldown);
  uiState.on('log', onLog);
  uiState.on('logs_cleared', onLogsCleared);

  const keepAlive = setInterval(() => {
    res.write(': keepalive\n\n');
  }, 25_000);

  req.on('close', () => {
    clearInterval(keepAlive);
    uiState.off('state', onState);
    uiState.off('cooldown', onCooldown);
    uiState.off('log', onLog);
    uiState.off('logs_cleared', onLogsCleared);
  });
});

function startQueue(triggerSource: 'ui' | 'scheduler' = 'ui'): { started: boolean; dryRun: boolean } {
  if (uiState.isRunning()) {
    return { started: false, dryRun: uiState.getDryRun() };
  }

  const dryRun = uiState.getDryRun();
  const controller = new AbortController();
  activeAbortController = controller;
  stopRequested = false;

  const sourceLabel = triggerSource === 'scheduler' ? 'Scheduler Otomatis' : 'Web UI';
  uiState.addLog(
    'INFO',
    triggerSource === 'scheduler' ? 'scheduler' : 'server',
    `Memulai antrean dari ${sourceLabel} (DRY_RUN=${dryRun ? 'true' : 'false'})...`
  );

  void runQueue({
    dryRun,
    signal: controller.signal,
    isStopRequested: () => stopRequested,
  })
    .catch((error) => {
      const msg = stripAnsiCodes(error instanceof Error ? error.message : String(error));
      uiState.addLog('ERROR', 'server', `Error tak terduga saat menjalankan antrean: ${msg}`);
      uiState.setLastError({ message: msg, reason: 'error' });
      uiState.setPhase('ERROR');
      uiState.setRunning(false);
    })
    .finally(() => {
      if (activeAbortController === controller) {
        activeAbortController = null;
      }
      stopRequested = false;
    });

  return { started: true, dryRun };
}

app.post('/api/queue/start', (_req: Request, res: Response) => {
  const result = startQueue('ui');
  if (!result.started) {
    res.status(409).json({ error: 'Worker sedang berjalan.' });
    return;
  }

  res.status(202).json({ ok: true, dryRun: result.dryRun });
});

app.post('/api/scheduler/toggle', (req: Request, res: Response) => {
  const rawEnabled = req.body?.enabled;
  if (rawEnabled !== undefined && typeof rawEnabled !== 'boolean') {
    res.status(400).json({ error: 'Field "enabled" harus berupa boolean.' });
    return;
  }

  const nextEnabled =
    typeof rawEnabled === 'boolean' ? rawEnabled : !uiState.isSchedulerEnabled();
  uiState.setSchedulerEnabled(nextEnabled);
  uiState.addLog(
    'INFO',
    'scheduler',
    `Auto-Jadwal ${nextEnabled ? 'diaktifkan' : 'dinonaktifkan'}.`
  );
  res.json({
    ok: true,
    schedulerEnabled: nextEnabled,
    state: uiState.getSnapshot(false),
  });
});

app.post('/api/queue/stop', (_req: Request, res: Response) => {
  if (!uiState.isRunning()) {
    res.status(409).json({ error: 'Worker tidak sedang berjalan.' });
    return;
  }

  stopRequested = true;
  uiState.setStopRequested(true);
  uiState.addLog(
    'WARN',
    'server',
    'Permintaan berhenti diterima: antrean akan berhenti setelah job aktif selesai.'
  );

  if (uiState.getPhase() === 'COOLDOWN') {
    activeAbortController?.abort();
  }

  res.json({ ok: true });
});

app.post('/api/config/dry-run', (req: Request, res: Response) => {
  const dryRun = req.body?.dryRun;
  if (typeof dryRun !== 'boolean') {
    res.status(400).json({ error: 'Field "dryRun" harus berupa boolean.' });
    return;
  }

  uiState.setDryRun(dryRun);
  res.json({ ok: true, dryRun: uiState.getDryRun() });
});

app.post('/api/refresh', (_req: Request, res: Response) => {
  const state = uiState.refreshFromDisk();
  uiState.addLog('INFO', 'server', 'Data jobs.json & profiles.json dimuat ulang.');
  res.json({ ok: true, state });
});

app.post('/api/accounts/config', (req: Request, res: Response) => {
  try {
    const body = req.body ?? {};
    const parseOptNum = (val: unknown): number | undefined => {
      if (val === undefined || val === null || val === '') {
        return undefined;
      }
      const parsed = Number(val);
      return parsed;
    };
    const parseOptBool = (val: unknown): boolean | undefined => {
      if (val === undefined || val === null || val === '') {
        return undefined;
      }
      if (typeof val === 'boolean') {
        return val;
      }
      if (typeof val === 'string') {
        const lower = val.trim().toLowerCase();
        if (lower === 'true') return true;
        if (lower === 'false') return false;
      }
      throw new Error('Field "relayEnabled" harus berupa boolean.');
    };

    const rawMinDelay = parseOptNum(body.minDelaySeconds);
    const rawMaxDelay = parseOptNum(body.maxDelaySeconds);

    let minDelaySeconds: number | undefined;
    if (rawMinDelay !== undefined) {
      if (!Number.isFinite(rawMinDelay)) {
        throw new Error('Field "minDelaySeconds" harus berupa angka yang valid.');
      }
      minDelaySeconds = Math.max(0, Math.floor(rawMinDelay));
    }

    let maxDelaySeconds: number | undefined;
    if (rawMaxDelay !== undefined) {
      if (!Number.isFinite(rawMaxDelay)) {
        throw new Error('Field "maxDelaySeconds" harus berupa angka yang valid.');
      }
      maxDelaySeconds = Math.max(0, Math.floor(rawMaxDelay));
    }

    if (
      minDelaySeconds !== undefined &&
      maxDelaySeconds !== undefined &&
      maxDelaySeconds < minDelaySeconds
    ) {
      maxDelaySeconds = minDelaySeconds;
    }

    const updated = updateAccountsPacingConfig({
      dailyLimitPerAccount: parseOptNum(body.dailyLimitPerAccount),
      minDelaySeconds,
      maxDelaySeconds,
      batchSize: parseOptNum(body.batchSize),
      batchCooldownMinutes: parseOptNum(body.batchCooldownMinutes),
      nonRelayBatchCooldownMinutes: parseOptNum(body.nonRelayBatchCooldownMinutes),
      relayEnabled: parseOptBool(body.relayEnabled),
      shiftMaxMinutes: parseOptNum(body.shiftMaxMinutes),
      shiftMaxPosts: parseOptNum(body.shiftMaxPosts),
    });

    const state = uiState.refreshFromDisk();
    uiState.addLog(
      'INFO',
      'config',
      `Setelan diperbarui: estafet=${updated.relayEnabled ? 'ON' : 'OFF'}, shift=${updated.shiftMaxMinutes}m/${updated.shiftMaxPosts} grup, istirahat=${updated.batchCooldownMinutes}m, kloter non-estafet=${updated.batchSize} grup/${updated.nonRelayBatchCooldownMinutes}m, jeda ${updated.minDelaySeconds}-${updated.maxDelaySeconds}s, limit ${updated.dailyLimitPerAccount}/hari.`
    );
    res.json({
      ok: true,
      accountsState: updated,
      state,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    res.status(400).json({ error: msg });
  }
});

app.post('/api/accounts/:profile/activate', (req: Request, res: Response) => {
  const profileParam = getSingleParam(req.params.profile);
  if (!profileParam) {
    res.status(400).json({ error: 'Nama profil tidak valid.' });
    return;
  }

  try {
    const updated = activateAccountProfile(profileParam);
    uiState.clearProfileAuthError(updated.activeProfile);
    const state = uiState.refreshFromDisk();
    uiState.addLog(
      'INFO',
      'accounts',
      `Akun utama aktif diubah menjadi "${updated.activeProfile}".`
    );
    res.json({
      ok: true,
      activeProfile: updated.activeProfile,
      accountsState: updated,
      state,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    res.status(400).json({ error: msg });
  }
});

app.post('/api/accounts/:profile/reset', (req: Request, res: Response) => {
  const profileParam = getSingleParam(req.params.profile);
  if (!profileParam) {
    res.status(400).json({ error: 'Nama profil tidak valid.' });
    return;
  }

  try {
    const validName = validateProfileName(profileParam);
    const updated = resetAccountProfileStatus(validName);
    uiState.clearProfileAuthError(validName);
    const state = uiState.refreshFromDisk();
    const statusLabel = updated.accountStatuses[validName]?.status ?? 'standby';
    uiState.addLog(
      'INFO',
      'accounts',
      `Status akun "${validName}" direset menjadi "${statusLabel}".`
    );
    res.json({
      ok: true,
      activeProfile: updated.activeProfile,
      accountsState: updated,
      state,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    res.status(400).json({ error: msg });
  }
});

app.get('/api/profiles', (_req: Request, res: Response) => {
  try {
    const snapshot = uiState.getSnapshot(false);
    res.json({
      ok: true,
      activeProfile: snapshot.activeProfile,
      profiles: snapshot.profiles,
    });
  } catch (error) {
    const rawMsg =
      error instanceof Error && error.message.trim()
        ? error.message.trim()
        : 'Gagal memuat daftar profil.';
    res.status(500).json({ ok: false, error: stripAnsiCodes(rawMsg) });
  }
});

app.post('/api/profiles', (req: Request, res: Response) => {
  try {
    const created = registerAccountProfile({
      id: typeof req.body?.id === 'string' ? req.body.id : '',
      email: typeof req.body?.email === 'string' ? req.body.email : undefined,
      label: typeof req.body?.label === 'string' ? req.body.label : undefined,
      proxy: req.body?.proxy,
    });

    const state = uiState.refreshFromDisk();
    const profile = state.profiles.find((p) => p.name === created.name) ?? null;

    uiState.addLog(
      'INFO',
      'accounts',
      `Akun baru "${created.name}" ditambahkan ke daftar cadangan.`
    );

    res.status(201).json({
      ok: true,
      profile,
      profiles: state.profiles,
      state,
    });
  } catch (error) {
    if (error instanceof ProfileRegistrationError) {
      res.status(error.statusCode).json({
        ok: false,
        error: stripAnsiCodes(error.message),
      });
      return;
    }
    const rawMsg =
      error instanceof Error && error.message.trim()
        ? error.message.trim()
        : 'Gagal menyimpan akun baru.';
    res.status(500).json({
      ok: false,
      error: stripAnsiCodes(rawMsg),
    });
  }
});

app.post('/api/profiles/:id/open-login', async (req: Request, res: Response) => {
  const profileParam = getSingleParam(req.params.id);
  if (!profileParam) {
    res.status(400).json({ ok: false, error: 'ID profil tidak valid.' });
    return;
  }

  let validName: string;
  try {
    validName = validateProfileName(profileParam);
  } catch (error) {
    const msg = error instanceof Error && error.message.trim() ? error.message.trim() : 'ID profil tidak valid.';
    res.status(400).json({ ok: false, error: stripAnsiCodes(msg) });
    return;
  }

  try {
    const existingProfiles = loadProfilesMetadata();
    const matchedProfile = existingProfiles.find((p) => p.name === validName);
    if (!matchedProfile) {
      res.status(404).json({ ok: false, error: `Profil "${validName}" tidak ditemukan.` });
      return;
    }

    const currentSnapshot = uiState.getSnapshot(false);
    if (currentSnapshot.activeJob?.profileName === validName) {
      res.status(409).json({
        ok: false,
        error: `Profil "${validName}" sedang dipakai worker. Tunggu selesai atau hentikan antrean terlebih dahulu.`,
      });
      return;
    }

    const existingSession = openLoginSessions.get(validName);
    if (existingSession) {
      if (!existingSession.page.isClosed()) {
        await existingSession.page.bringToFront().catch(() => {});
        res.json({
          ok: true,
          profileId: validName,
          alreadyOpen: true,
          message: `Jendela Brave untuk ${validName} sudah terbuka.`,
          state: uiState.getSnapshot(false),
        });
        return;
      }
      openLoginSessions.delete(validName);
    }

    const { context, page } = await launchProfileLoginBrowser(validName);
    openLoginSessions.set(validName, { context, page });

    context.once('close', () => {
      openLoginSessions.delete(validName);
      uiState.addLog('INFO', 'accounts', `Jendela login Brave untuk "${validName}" ditutup.`);
      uiState.refreshFromDisk();
    });

    try {
      await page.goto(FACEBOOK_LOGIN_URL, LOGIN_GOTO_OPTIONS);
    } catch (navError) {
      const navMsg = stripAnsiCodes(navError instanceof Error ? navError.message : String(navError));
      uiState.addLog(
        'WARN',
        'accounts',
        `Peringatan saat memuat Facebook untuk "${validName}": ${navMsg}`
      );
    }

    await page.bringToFront().catch(() => {});

    const state = uiState.refreshFromDisk();
    uiState.addLog(
      'INFO',
      'accounts',
      `Membuka jendela login Brave untuk profil "${validName}"...`
    );

    res.json({
      ok: true,
      profileId: validName,
      url: FACEBOOK_LOGIN_URL,
      message: `Jendela Brave dibuka untuk ${validName}`,
      state,
    });
  } catch (error) {
    const rawMsg =
      error instanceof Error && error.message.trim()
        ? error.message.trim()
        : 'Gagal membuka jendela login Brave.';
    res.status(500).json({
      ok: false,
      error: stripAnsiCodes(rawMsg),
    });
  }
});

function parseBooleanFlag(value: unknown): boolean {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    return normalized === 'true' || normalized === '1';
  }
  return false;
}

app.delete('/api/profiles/:id', async (req: Request, res: Response) => {
  try {
    const profileParam = getSingleParam(req.params.id);
    if (!profileParam) {
      res.status(400).json({ ok: false, error: 'ID profil tidak valid.' });
      return;
    }

    let validId: string;
    try {
      validId = validateProfileName(profileParam);
    } catch (error) {
      const msg =
        error instanceof Error && error.message.trim()
          ? error.message.trim()
          : 'ID profil tidak valid.';
      res.status(400).json({ ok: false, error: stripAnsiCodes(msg) });
      return;
    }

    const existingProfiles = loadProfilesMetadata();
    const matchedProfile = existingProfiles.find((p) => p.name === validId);
    if (!matchedProfile) {
      res.status(404).json({ ok: false, error: 'Akun tidak ditemukan' });
      return;
    }

    const accountsState = loadAccountsState([], { autoWake: false });
    const isActive =
      accountsState.activeProfile === validId ||
      accountsState.accountStatuses[validId]?.status === 'active';
    if (isActive || existingProfiles.length <= 1) {
      res.status(400).json({
        ok: false,
        error: 'Tidak bisa menghapus akun yang sedang aktif. Jadikan akun lain aktif terlebih dahulu.',
      });
      return;
    }

    const currentSnapshot = uiState.getSnapshot(false);
    if (currentSnapshot.activeJob?.profileName === validId) {
      res.status(409).json({
        ok: false,
        error: `Profil "${validId}" sedang dipakai oleh job antrean yang berjalan. Tunggu selesai atau hentikan antrean terlebih dahulu.`,
      });
      return;
    }

    const rawDeleteFolder =
      req.body?.deleteFolder !== undefined ? req.body.deleteFolder : req.query?.deleteFolder;
    const deleteFolder = parseBooleanFlag(rawDeleteFolder);

    const existingSession = openLoginSessions.get(validId);
    if (existingSession) {
      openLoginSessions.delete(validId);
      await existingSession.context.close().catch(() => {});
      if (deleteFolder) {
        await new Promise((resolve) => setTimeout(resolve, 350));
      }
    }

    let deletedFolder = false;
    if (deleteFolder) {
      const profilesRoot = path.resolve(config.paths.profilesDir);
      const targetProfilePath = path.resolve(getProfilePath(validId));
      if (
        targetProfilePath === profilesRoot ||
        !targetProfilePath.startsWith(`${profilesRoot}${path.sep}`)
      ) {
        res.status(400).json({ ok: false, error: 'Path folder profil tidak valid.' });
        return;
      }

      const folderExisted = fs.existsSync(targetProfilePath);
      try {
        await fs.promises.rm(targetProfilePath, {
          recursive: true,
          force: true,
          maxRetries: 3,
          retryDelay: 250,
        });
      } catch (rmError) {
        const errMsg = stripAnsiCodes(
          rmError instanceof Error && rmError.message.trim()
            ? rmError.message.trim()
            : String(rmError)
        );
        res.status(409).json({
          ok: false,
          error: `Daftar akun atau folder profil gagal dihapus (tutup jendela Brave akun tersebut dulu): ${errMsg}`,
        });
        return;
      }
      deletedFolder = folderExisted && !fs.existsSync(targetProfilePath);
    }

    deleteAccountProfile(validId, { folderDeleted: deletedFolder });
    uiState.clearProfileAuthError(validId);
    const state = uiState.refreshFromDisk();
    uiState.addLog(
      'INFO',
      'accounts',
      deletedFolder
        ? `Akun "${validId}" dan folder data login Brave dihapus.`
        : `Akun "${validId}" dihapus dari daftar.`
    );

    res.json({
      ok: true,
      deletedId: validId,
      deletedFolder,
      profiles: state.profiles,
      state,
    });
  } catch (error) {
    const rawMsg =
      error instanceof Error && error.message.trim()
        ? error.message.trim()
        : 'Gagal menghapus akun.';
    res.status(500).json({
      ok: false,
      error: stripAnsiCodes(rawMsg) || 'Gagal menghapus akun.',
    });
  }
});

app.post('/api/logs/clear', (_req: Request, res: Response) => {
  uiState.clearLogs();
  res.json({ ok: true });
});

app.get('/api/official/vehicles', async (_req: Request, res: Response) => {
  try {
    const vehicles = await fetchAvailableOfficialVehicles();
    res.json({
      ok: true,
      apiBaseUrl: config.officialApiBaseUrl,
      vehicles,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    uiState.addLog('WARN', 'official-api', `Gagal memuat stok Official Mustika 88: ${msg}`);
    res.status(502).json({
      ok: false,
      apiBaseUrl: config.officialApiBaseUrl,
      error: msg,
    });
  }
});

app.post('/api/official/import-jobs', async (req: Request, res: Response) => {
  const vehicleIdOrSlug =
    typeof req.body?.vehicleIdOrSlug === 'string' ? req.body.vehicleIdOrSlug.trim() : '';
  const groupUrl = typeof req.body?.groupUrl === 'string' ? req.body.groupUrl.trim() : '';
  const rawProfiles: unknown[] = Array.isArray(req.body?.profiles) ? req.body.profiles : [];

  if (!vehicleIdOrSlug) {
    res.status(400).json({ error: 'Field "vehicleIdOrSlug" wajib diisi.' });
    return;
  }

  if (!groupUrl || !isValidFacebookGroupUrl(groupUrl)) {
    res.status(400).json({
      error: 'URL grup Facebook tidak valid. Gunakan format https://www.facebook.com/groups/...',
    });
    return;
  }

  if (rawProfiles.length === 0) {
    const accountsState = loadAccountsState();
    const fallbackProfile =
      accountsState.activeProfile || findNextStandbyAccount(accountsState) || 'akun-1';
    rawProfiles.push(fallbackProfile);
  }

  const validProfiles: string[] = [];
  const seenProfiles = new Set<string>();
  for (const rawProfile of rawProfiles) {
    if (typeof rawProfile !== 'string') {
      res.status(400).json({ error: 'Setiap item di field "profiles" harus berupa string.' });
      return;
    }
    let validated: string;
    try {
      validated = validateProfileName(rawProfile);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      res.status(400).json({ error: msg });
      return;
    }
    if (!seenProfiles.has(validated)) {
      seenProfiles.add(validated);
      validProfiles.push(validated);
    }
  }

  if (validProfiles.length === 0) {
    res.status(400).json({ error: 'Pilih minimal 1 akun marketing yang valid.' });
    return;
  }

  let vehicle: OfficialVehicleDetail;
  try {
    vehicle = await fetchOfficialVehicleDetail(vehicleIdOrSlug);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    uiState.addLog('WARN', 'official-api', `Gagal mengambil detail unit "${vehicleIdOrSlug}": ${msg}`);
    const statusCode = /HTTP\s+404\b|tidak ditemukan/i.test(msg) ? 404 : 502;
    res.status(statusCode).json({ error: msg });
    return;
  }

  const captions = generateVerifiedCaptions(vehicle, validProfiles.length);
  const orderedImageUrls = vehicle.media.map((m) => m.url);
  const imageCache = new Map<string, CachedImageAsset>();
  const createdResults: Array<{
    job: QueueJob;
    imagesCount: number;
    failedImagesCount: number;
  }> = [];

  for (let i = 0; i < validProfiles.length; i++) {
    const profileName = validProfiles[i];
    const existingJobs = loadJobsOrEmpty(config.paths.jobsFile);
    const jobId = generateNextJobId(existingJobs, config.paths.uploadsDir);
    const rotatedUrls = rotateImageUrlsForAccount(orderedImageUrls, i, MAX_UPLOAD_FILES);

    let imagesDir = '';
    let imagesCount = 0;
    let failedImagesCount = 0;
    let savedMediaFiles: string[] = [];

    if (rotatedUrls.length > 0) {
      try {
        const downloadResult = await downloadVehicleImagesToJobDir(rotatedUrls, jobId, imageCache);
        imagesDir = downloadResult.imagesDir;
        imagesCount = downloadResult.savedFiles.length;
        failedImagesCount = downloadResult.failedUrls.length;
        savedMediaFiles = downloadResult.savedFiles;
      } catch (error) {
        safeRemoveJobUploadsDir(jobId);
        if (createdResults.length > 0) {
          uiState.refreshFromDisk();
        }
        const msg = error instanceof Error ? error.message : String(error);
        uiState.addLog(
          'ERROR',
          'official-import',
          `Gagal mengunduh foto unit "${vehicle.name}" untuk ${profileName}: ${msg}`
        );
        res.status(502).json({ error: msg });
        return;
      }
    }

    const nowIso = new Date().toISOString();
    const newJob: QueueJob = {
      id: jobId,
      profileName,
      groupUrl,
      caption: captions[i],
      imagesDir,
      ...(savedMediaFiles.length > 0 ? { hasMedia: true, mediaFiles: savedMediaFiles } : {}),
      status: 'pending',
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    try {
      addJob(config.paths.jobsFile, newJob);
    } catch (error) {
      safeRemoveJobUploadsDir(jobId);
      if (createdResults.length > 0) {
        uiState.refreshFromDisk();
      }
      const msg = error instanceof Error ? error.message : String(error);
      res.status(500).json({ error: `Gagal menyimpan job ke jobs.json: ${msg}` });
      return;
    }

    createdResults.push({
      job: newJob,
      imagesCount,
      failedImagesCount,
    });
  }

  const state = uiState.refreshFromDisk();
  uiState.addLog(
    'INFO',
    'official-import',
    `Import unit "${vehicle.name}" selesai: ${createdResults.length} job ditambahkan (${validProfiles.join(', ')}).`
  );

  res.status(201).json({
    ok: true,
    vehicle: {
      id: vehicle.id,
      slug: vehicle.slug,
      name: vehicle.name,
    },
    jobs: createdResults,
    totalJobsCreated: createdResults.length,
    state,
  });
});

app.get('/api/templates', (_req: Request, res: Response) => {
  res.json({
    ok: true,
    templates: CAPTION_TEMPLATES,
  });
});

app.post('/api/templates/variations', (req: Request, res: Response) => {
  const baseCaption = typeof req.body?.baseCaption === 'string' ? req.body.baseCaption.trim() : '';
  if (!baseCaption) {
    res.status(400).json({ error: 'Caption utama tidak boleh kosong untuk membuat variasi.' });
    return;
  }

  const rawProfiles: unknown[] = Array.isArray(req.body?.profiles) ? req.body.profiles : [];
  const validProfiles: string[] = [];
  const seenProfiles = new Set<string>();
  for (const item of rawProfiles) {
    if (typeof item !== 'string') {
      res.status(400).json({ error: 'Setiap item di "profiles" harus berupa string.' });
      return;
    }
    try {
      const validated = validateProfileName(item);
      if (!seenProfiles.has(validated)) {
        seenProfiles.add(validated);
        validProfiles.push(validated);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      res.status(400).json({ error: msg });
      return;
    }
  }

  const requestedCount =
    validProfiles.length > 0
      ? validProfiles.length
      : Math.max(1, Math.min(20, Math.floor(Number(req.body?.accountCount) || 1)));

  const detailed = generateAccountVariationsDetailed(baseCaption, requestedCount);
  res.json({
    ok: true,
    variations: detailed.map((item, idx) => ({
      ...item,
      profileName: validProfiles[idx] ?? null,
    })),
  });
});

app.get('/api/ai/status', (_req: Request, res: Response) => {
  res.json({
    ok: true,
    ...getAiStatus(),
  });
});

app.post('/api/ai/key', (req: Request, res: Response) => {
  const apiKey = typeof req.body?.apiKey === 'string' ? req.body.apiKey.trim() : '';
  if (!apiKey) {
    res.status(400).json({ error: 'GEMINI_API_KEY tidak boleh kosong.' });
    return;
  }

  try {
    const status = saveGeminiApiKey(apiKey);
    uiState.addLog('INFO', 'hermes-ai', 'GEMINI_API_KEY disimpan ke .env.');
    res.json({
      ok: true,
      ...status,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    res.status(400).json({ error: msg });
  }
});

app.post('/api/ai/generate', async (req: Request, res: Response) => {
  const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';
  if (!prompt) {
    res.status(400).json({ error: 'Poin unit atau perintah tidak boleh kosong.' });
    return;
  }

  const rawPlatforms = parseStringListField(req.body?.platforms);
  const validPlatforms: JobPlatform[] = [];
  const seenPlatforms = new Set<JobPlatform>();
  for (const rawPlatform of rawPlatforms) {
    if (VALID_PLATFORMS.has(rawPlatform as JobPlatform) && !seenPlatforms.has(rawPlatform as JobPlatform)) {
      seenPlatforms.add(rawPlatform as JobPlatform);
      validPlatforms.push(rawPlatform as JobPlatform);
    }
  }

  const nowIso = typeof req.body?.nowIso === 'string' ? req.body.nowIso.trim() : '';

  try {
    const result = await generateSmartPost(prompt, validPlatforms, nowIso);
    uiState.addLog(
      'INFO',
      'hermes-ai',
      `Racik caption (${result.source === 'ai' ? 'Gemini AI' : 'Fallback lokal'}${result.suggestedPlatforms.length > 0 ? ` · ${result.suggestedPlatforms.join(', ')}` : ''}${result.suggestedScheduledAt ? ` · jadwal=${result.suggestedScheduledAt}` : ''}).`
    );
    res.json({
      ok: true,
      ...result,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    res.status(400).json({ error: msg });
  }
});

app.post('/api/ai/variations', async (req: Request, res: Response) => {
  const rawCaption =
    typeof req.body?.caption === 'string'
      ? req.body.caption
      : typeof req.body?.baseCaption === 'string'
        ? req.body.baseCaption
        : '';
  const caption = rawCaption.trim();
  if (!caption) {
    res.status(400).json({ error: 'Caption tidak boleh kosong untuk membuat variasi.' });
    return;
  }

  const rawProfiles: unknown[] = Array.isArray(req.body?.profiles) ? req.body.profiles : [];
  const validProfiles: string[] = [];
  const seenProfiles = new Set<string>();
  for (const item of rawProfiles) {
    if (typeof item !== 'string') {
      res.status(400).json({ error: 'Setiap item di "profiles" harus berupa string.' });
      return;
    }
    try {
      const validated = validateProfileName(item);
      if (!seenProfiles.has(validated)) {
        seenProfiles.add(validated);
        validProfiles.push(validated);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      res.status(400).json({ error: msg });
      return;
    }
  }

  let platform: JobPlatform | undefined;
  if (typeof req.body?.platform === 'string' && req.body.platform.trim()) {
    try {
      platform = resolveJobPlatform(req.body.platform);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      res.status(400).json({ error: msg });
      return;
    }
  }

  const rawCount = Number(req.body?.count);
  const requestedCount = Number.isFinite(rawCount)
    ? Math.max(1, Math.min(15, Math.floor(rawCount)))
    : 0;

  if (validProfiles.length <= 1 && requestedCount > 1) {
    try {
      const activeProfile =
        validProfiles[0] ||
        loadAccountsState().activeProfile ||
        'akun-1';
      const bulk = await generateBulkGroupVariations(
        caption,
        requestedCount,
        platform ?? 'facebook_group'
      );
      res.json({
        ok: true,
        variations: bulk.variations.map((varCaption, idx) => ({
          index: idx,
          profileName: `${activeProfile} #${idx + 1}`,
          styleLabel: `Variasi Grup ${idx + 1}`,
          caption: varCaption,
        })),
        source: bulk.source,
        ...(bulk.warning ? { warning: bulk.warning } : {}),
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      res.status(400).json({ error: msg });
    }
    return;
  }

  if (validProfiles.length === 0) {
    const accountsState = loadAccountsState();
    validProfiles.push(accountsState.activeProfile || 'akun-1');
  }

  try {
    const result = await generateAiAccountVariations(caption, validProfiles, platform);
    res.json({
      ok: true,
      variations: result.variations,
      source: result.source,
      ...(result.warning ? { warning: result.warning } : {}),
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    res.status(400).json({ error: msg });
  }
});

app.get('/api/groups', (_req: Request, res: Response) => {
  try {
    const groups = loadGroups(config.paths.groupsFile);
    res.json({ ok: true, groups: sanitizeGroupsForUi(groups) });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    res.status(500).json({ error: msg });
  }
});

app.post('/api/groups', (req: Request, res: Response) => {
  const url = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';

  try {
    const result = addGroup(config.paths.groupsFile, { name, url });
    uiState.addLog('INFO', 'server', `Grup permanen ditambahkan: "${result.group.name}" (${result.group.url}).`);
    res.status(201).json({
      ok: true,
      group: sanitizeGroupForUi(result.group),
      groups: sanitizeGroupsForUi(result.groups),
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    res.status(400).json({ error: msg });
  }
});

app.post('/api/groups/bulk', (req: Request, res: Response) => {
  const rawText =
    typeof req.body?.rawText === 'string'
      ? req.body.rawText
      : typeof req.body?.text === 'string'
        ? req.body.text
        : '';

  if (!rawText.trim()) {
    res.status(400).json({ error: 'Daftar URL grup tidak boleh kosong.' });
    return;
  }

  try {
    const result = bulkAddGroups(rawText, config.paths.groupsFile);
    uiState.addLog(
      'INFO',
      'groups',
      `Import massal grup: ${result.addedCount} ditambahkan, ${result.duplicateCount} duplikat, ${result.invalidCount} tidak valid.`
    );
    res.status(result.addedCount > 0 ? 201 : 200).json({
      ok: true,
      addedCount: result.addedCount,
      duplicateCount: result.duplicateCount,
      invalidCount: result.invalidCount,
      addedGroups: sanitizeGroupsForUi(result.addedGroups),
      groups: sanitizeGroupsForUi(result.groups),
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    res.status(400).json({ error: msg });
  }
});

app.post('/api/groups/bulk-delete', (req: Request, res: Response) => {
  const clearAll = req.body?.clearAll === true;
  const onlyFailedOrRestricted = req.body?.onlyFailedOrRestricted === true;
  const rawIds = req.body?.ids;
  const cleanIds: string[] = Array.isArray(rawIds)
    ? rawIds
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter(Boolean)
    : [];

  if (!clearAll && !onlyFailedOrRestricted && (!Array.isArray(rawIds) || cleanIds.length === 0)) {
    res.status(400).json({
      error:
        'Masukkan minimal 1 ID grup di "ids", set "onlyFailedOrRestricted": true, atau set "clearAll": true.',
    });
    return;
  }

  try {
    const result = bulkDeleteGroups(
      { ids: cleanIds, clearAll, onlyFailedOrRestricted },
      config.paths.groupsFile
    );
    const groups = loadGroups(config.paths.groupsFile);
    uiState.addLog(
      'INFO',
      'groups',
      clearAll
        ? `Hapus semua grup: ${result.deletedCount} grup dihapus.`
        : onlyFailedOrRestricted
          ? `Hapus grup gagal/dibatasi: ${result.deletedCount} grup dihapus, tersisa ${result.remainingCount} grup.`
          : `Hapus massal grup: ${result.deletedCount} grup dihapus, tersisa ${result.remainingCount} grup.`
    );
    res.json({
      ok: true,
      deletedCount: result.deletedCount,
      remainingCount: result.remainingCount,
      groups: sanitizeGroupsForUi(groups),
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    res.status(500).json({ error: msg });
  }
});

app.delete('/api/groups/:id', (req: Request, res: Response) => {
  const groupId = getSingleParam(req.params.id);
  if (!groupId) {
    res.status(400).json({ error: 'ID grup tidak valid.' });
    return;
  }

  try {
    const deleted = deleteGroup(groupId, config.paths.groupsFile);
    if (!deleted) {
      res.status(404).json({ error: `Grup "${groupId}" tidak ditemukan.` });
      return;
    }
    const groups = loadGroups(config.paths.groupsFile);
    uiState.addLog('INFO', 'server', `Grup permanen dihapus (${groupId}).`);
    res.json({
      ok: true,
      deletedId: groupId,
      groups: sanitizeGroupsForUi(groups),
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    res.status(500).json({ error: msg });
  }
});

app.post('/api/groups/:id/reset-membership', (req: Request, res: Response) => {
  const groupId = getSingleParam(req.params.id);
  if (!groupId) {
    res.status(400).json({ error: 'ID grup tidak valid.' });
    return;
  }

  try {
    const result = resetGroupMembership(groupId, config.paths.groupsFile);
    if (!result) {
      res.status(404).json({ error: `Grup "${groupId}" tidak ditemukan.` });
      return;
    }
    uiState.addLog(
      'INFO',
      'server',
      `Status join grup "${result.group.name}" (${result.group.id}) direset.`
    );
    res.json({
      ok: true,
      group: sanitizeGroupForUi(result.group),
      groups: sanitizeGroupsForUi(result.groups),
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    res.status(500).json({ error: msg });
  }
});

app.post('/api/jobs', async (req: Request, res: Response) => {
  const createdJobs: QueueJob[] = [];
  let jobsPersisted = false;

  try {
    try {
      await runMediaUpload(req, res);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      res.status(400).json({ error: msg });
      return;
    }

  const rawPlatforms = parseStringListField(req.body?.platforms);
  if (rawPlatforms.length === 0 && typeof req.body?.platform === 'string' && req.body.platform.trim()) {
    rawPlatforms.push(req.body.platform.trim());
  }
  const platformCandidates = rawPlatforms.length > 0 ? rawPlatforms : ['facebook_group'];
  const validPlatforms: JobPlatform[] = [];
  const seenPlatforms = new Set<JobPlatform>();
  for (const rawPlatform of platformCandidates) {
    try {
      const resolved = resolveJobPlatform(rawPlatform);
      if (!seenPlatforms.has(resolved)) {
        seenPlatforms.add(resolved);
        validPlatforms.push(resolved);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      res.status(400).json({ error: msg });
      return;
    }
  }

  let scheduledAtIso: string | undefined;
  if (typeof req.body?.scheduledAt === 'string' && req.body.scheduledAt.trim()) {
    const rawScheduledAt = req.body.scheduledAt.trim();
    const parsedDate = new Date(rawScheduledAt);
    if (!Number.isFinite(parsedDate.getTime())) {
      res.status(400).json({ error: `Format jadwal "scheduledAt" tidak valid: "${rawScheduledAt}".` });
      return;
    }
    scheduledAtIso = parsedDate.toISOString();
  }

  const rawProfiles = parseStringListField(req.body?.profiles);
  if (rawProfiles.length === 0) {
    const singleProfile =
      typeof req.body?.profile === 'string'
        ? req.body.profile
        : typeof req.body?.profileName === 'string'
          ? req.body.profileName
          : '';
    if (singleProfile.trim()) {
      rawProfiles.push(singleProfile.trim());
    }
  }

  const validProfiles: string[] = [];
  const seenProfiles = new Set<string>();
  for (const rawProfile of rawProfiles) {
    try {
      const validated = validateProfileName(rawProfile);
      if (!seenProfiles.has(validated)) {
        seenProfiles.add(validated);
        validProfiles.push(validated);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      res.status(400).json({ error: msg });
      return;
    }
  }

  if (validProfiles.length === 0) {
    const accountsState = loadAccountsState();
    const fallbackProfile =
      accountsState.activeProfile || findNextStandbyAccount(accountsState) || 'akun-1';
    validProfiles.push(validateProfileName(fallbackProfile));
  }

  const needsFbGroups = validPlatforms.includes('facebook_group');
  const rawGroupUrls = parseStringListField(req.body?.groupUrls, true);
  if (rawGroupUrls.length === 0 && typeof req.body?.groupUrl === 'string' && req.body.groupUrl.trim()) {
    rawGroupUrls.push(req.body.groupUrl.trim());
  }

  const validGroupUrls: string[] = [];
  const seenGroups = new Set<string>();
  for (const rawUrl of rawGroupUrls) {
    const trimmedUrl = rawUrl.trim();
    const cleanedUrl = cleanFacebookGroupUrl(trimmedUrl) ?? trimmedUrl;
    if (!isValidFacebookGroupUrl(cleanedUrl)) {
      res.status(400).json({
        error: `URL grup Facebook tidak valid: "${trimmedUrl}". Gunakan format https://www.facebook.com/groups/...`,
      });
      return;
    }
    const norm = normalizeFacebookGroupUrl(cleanedUrl);
    if (!seenGroups.has(norm)) {
      seenGroups.add(norm);
      validGroupUrls.push(cleanedUrl);
    }
  }

  if (needsFbGroups && validGroupUrls.length === 0) {
    res.status(400).json({
      error: 'Pilih atau masukkan minimal 1 URL grup Facebook target.',
    });
    return;
  }

  const baseCaption =
    typeof req.body?.caption === 'string' ? req.body.caption.replace(/\r\n/g, '\n').trim() : '';
  const autoVaryCaptions =
    String(req.body?.autoVaryCaptions ?? 'true').trim().toLowerCase() !== 'false';
  const parseBooleanFlag = (value: unknown): boolean =>
    value === true || String(value ?? 'false').trim().toLowerCase() === 'true';
  const autoJoinIfNotJoined =
    parseBooleanFlag(req.body?.autoJoinIfNotJoined) ||
    parseBooleanFlag(req.body?.autoJoinIfNeeded);
  const accountCaptions = parseAccountCaptionsMap(req.body?.accountCaptions);

  const allProfilesHaveCustomCaption = validProfiles.every((p) => Boolean(accountCaptions[p]));
  if (!baseCaption && !allProfilesHaveCustomCaption) {
    res.status(400).json({ error: 'Caption promo tidak boleh kosong.' });
    return;
  }

  const files = extractUploadedMediaFiles(req);
  if (files.length > MAX_UPLOAD_FILES) {
    res.status(400).json({ error: `Maksimal ${MAX_UPLOAD_FILES} file media per job.` });
    return;
  }

  const preparedImages: Array<{ buffer: Buffer; baseName: string; ext: SupportedImageExt }> = [];
  const preparedVideos: Array<{ buffer: Buffer; baseName: string; ext: SupportedVideoExt }> = [];

  for (const file of files) {
    if (!file.buffer || file.buffer.length === 0) {
      res.status(400).json({ error: `File "${file.originalname || 'media'}" kosong (0 byte).` });
      return;
    }
    if (isVideoFile(file)) {
      if (file.size > MAX_VIDEO_FILE_SIZE_BYTES) {
        res.status(400).json({ error: 'Ukuran maksimal setiap video adalah 100 MB.' });
        return;
      }
      preparedVideos.push({
        buffer: file.buffer,
        baseName: sanitizeFileBaseName(file.originalname),
        ext: resolveVideoExtension(file),
      });
    } else {
      if (file.size > MAX_IMAGE_FILE_SIZE_BYTES) {
        res.status(400).json({ error: 'Ukuran maksimal setiap foto adalah 15 MB.' });
        return;
      }
      preparedImages.push({
        buffer: file.buffer,
        baseName: sanitizeFileBaseName(file.originalname),
        ext: resolveImageExtension(file),
      });
    }
  }

  if (validPlatforms.includes('instagram_reels') && preparedVideos.length === 0) {
    res.status(400).json({ error: 'Reels IG membutuhkan file video (.mp4, .mov, .webm, atau .m4v).' });
    return;
  }

  const autoVariations =
    validProfiles.length > 1 && autoVaryCaptions && baseCaption
      ? generateAccountVariations(baseCaption, validProfiles.length)
      : [];

  let bulkGroupCaptions: string[] = [];
  if (
    needsFbGroups &&
    validGroupUrls.length > 1 &&
    autoVaryCaptions &&
    baseCaption
  ) {
    const poolResult = await generateBulkGroupVariations(
      baseCaption,
      Math.min(15, validGroupUrls.length),
      'facebook_group'
    );
    bulkGroupCaptions = poolResult.variations;
    uiState.addLog(
      'INFO',
      'hermes-ai',
      `Menyiapkan ${bulkGroupCaptions.length} variasi caption unik (${poolResult.source === 'ai' ? 'Hermes AI' : 'Template lokal'}) untuk ${validGroupUrls.length} grup.`
    );
  }

  let savedGroups: SavedGroup[] = [];
  if (needsFbGroups) {
    try {
      savedGroups = loadGroups(config.paths.groupsFile);
    } catch {
      savedGroups = [];
    }
  }
  const groupByNormUrl = new Map<string, SavedGroup>();
  for (const group of savedGroups) {
    groupByNormUrl.set(normalizeFacebookGroupUrl(group.url), group);
  }

  const existingJobsAtStart = loadJobsOrEmpty(config.paths.jobsFile);
  const firstCandidateId = generateNextJobId(existingJobsAtStart, config.paths.uploadsDir);
  let nextJobNumber = Number.parseInt(firstCandidateId.replace(/^job-/i, ''), 10) || 1;
  const existingJobIds = new Set(existingJobsAtStart.map((j) => j.id));
  const allocateNextJobId = (): string => {
    while (true) {
      const candidate = `job-${nextJobNumber}`;
      nextJobNumber++;
      const hasUploadDir = fs.existsSync(path.join(config.paths.uploadsDir, candidate));
      if (!existingJobIds.has(candidate) && !hasUploadDir) {
        existingJobIds.add(candidate);
        return candidate;
      }
    }
  };

  // Pre-build up to 15 sharp-processed anti-duplicate image variants when submitting large batches
  // so creating 100-300 group jobs finishes quickly without hitting request timeouts.
  const totalEstimatedImageJobs =
    validProfiles.length *
    validPlatforms.reduce(
      (acc, p) => acc + (p === 'instagram_reels' ? 0 : p === 'facebook_group' ? validGroupUrls.length : 1),
      0
    );
  const IMAGE_POOL_CAP = 15;
  const preProcessedImagePool: Array<Array<{ fileName: string; buffer: Buffer }>> = [];
  if (preparedImages.length > 0 && totalEstimatedImageJobs > IMAGE_POOL_CAP) {
    for (let variantIdx = 0; variantIdx < IMAGE_POOL_CAP; variantIdx++) {
      const rotatedFiles = rotateItemsForAccount(preparedImages, variantIdx, MAX_UPLOAD_FILES);
      const variantFiles: Array<{ fileName: string; buffer: Buffer }> = [];
      for (let imgIdx = 0; imgIdx < rotatedFiles.length; imgIdx++) {
        const file = rotatedFiles[imgIdx];
        const processedBuffer = await processAntiDuplicateImage(file.buffer, file.ext);
        const indexPrefix = String(imgIdx + 1).padStart(2, '0');
        variantFiles.push({
          fileName: `${indexPrefix}-${file.baseName}${file.ext}`,
          buffer: processedBuffer,
        });
      }
      preProcessedImagePool.push(variantFiles);
    }
  }

  const skippedPairs: Array<{
    profileName: string;
    groupUrl: string;
    groupName: string;
    reason: string;
  }> = [];

  let globalGroupJobIndex = 0;

  for (let accountIdx = 0; accountIdx < validProfiles.length; accountIdx++) {
    const profileName = validProfiles[accountIdx];
    const resolvedAccountCaption =
      accountCaptions[profileName] ?? autoVariations[accountIdx] ?? baseCaption;

    for (const platform of validPlatforms) {
      const targetGroupUrls: Array<string | undefined> =
        platform === 'facebook_group' ? validGroupUrls : [undefined];

      for (const groupUrl of targetGroupUrls) {
        if (platform === 'facebook_group' && groupUrl) {
          const savedGroup = groupByNormUrl.get(normalizeFacebookGroupUrl(groupUrl));
          const restrictedReason = savedGroup?.restrictedReason?.trim();
          if (restrictedReason) {
            skippedPairs.push({
              profileName,
              groupUrl,
              groupName: savedGroup?.name || groupUrl,
              reason: restrictedReason,
            });
            continue;
          }
          if (
            !autoJoinIfNotJoined &&
            (savedGroup?.notJoinedProfiles?.includes(profileName) ||
              savedGroup?.pendingProfiles?.includes(profileName))
          ) {
            skippedPairs.push({
              profileName,
              groupUrl,
              groupName: savedGroup.name,
              reason: 'Akun tercatat belum bergabung / menunggu ACC di grup ini',
            });
            continue;
          }
        }

        const jobId = allocateNextJobId();
        let imagesDir = '';
        let savedMediaFiles: string[] = [];
        let resolvedCaption = resolvedAccountCaption;

        if (
          platform === 'facebook_group' &&
          !accountCaptions[profileName] &&
          bulkGroupCaptions.length > 0
        ) {
          const baseVariant =
            bulkGroupCaptions[globalGroupJobIndex % bulkGroupCaptions.length];
          resolvedCaption = formatPhoneNumberVariant(baseVariant, globalGroupJobIndex);
          globalGroupJobIndex++;
        } else if (platform === 'facebook_group' && autoVaryCaptions && validGroupUrls.length > 1) {
          resolvedCaption = formatPhoneNumberVariant(resolvedCaption, globalGroupJobIndex);
          globalGroupJobIndex++;
        }

        try {
          if (platform === 'instagram_reels') {
            const savedVideos = saveDirectVideosToJobDir({
              videos: [preparedVideos[0]],
              jobId,
              uploadsDir: config.paths.uploadsDir,
            });
            imagesDir = savedVideos.imagesDir;
            savedMediaFiles.push(...savedVideos.savedFiles);
          } else {
            if (preparedImages.length > 0) {
              if (preProcessedImagePool.length > 0) {
                const poolVariant =
                  preProcessedImagePool[createdJobs.length % preProcessedImagePool.length];
                const jobUploadDir = path.resolve(config.paths.uploadsDir, jobId);
                fs.mkdirSync(jobUploadDir, { recursive: true });
                for (const item of poolVariant) {
                  fs.writeFileSync(path.join(jobUploadDir, item.fileName), item.buffer);
                }
                imagesDir = `./uploads/${jobId}`;
                savedMediaFiles.push(...poolVariant.map((item) => item.fileName));
              } else {
                const savedImages = await saveAntiDuplicateImagesToJobDir({
                  files: preparedImages,
                  jobId,
                  uploadsDir: config.paths.uploadsDir,
                  accountIndex: accountIdx + createdJobs.length,
                  maxImages: MAX_UPLOAD_FILES,
                });
                imagesDir = savedImages.imagesDir;
                savedMediaFiles.push(...savedImages.savedFiles);
              }
            }
            if (preparedVideos.length > 0) {
              const videosToSave =
                platform === 'threads' ? [preparedVideos[0]] : preparedVideos;
              const savedVideos = saveDirectVideosToJobDir({
                videos: videosToSave,
                jobId,
                uploadsDir: config.paths.uploadsDir,
              });
              if (!imagesDir) {
                imagesDir = savedVideos.imagesDir;
              }
              savedMediaFiles.push(...savedVideos.savedFiles);
            }
          }
        } catch (error) {
          console.error('[POST /api/jobs] Gagal memproses media:', error);
          safeRemoveJobUploadsDir(jobId);
          for (const created of createdJobs) {
            safeRemoveJobUploadsDir(created.id);
          }
          const msg = error instanceof Error ? error.message : String(error);
          res.status(500).json({ ok: false, error: `Gagal memproses dan menyimpan media: ${msg}` });
          return;
        }

        const nowIso = new Date().toISOString();
        const newJob: QueueJob = {
          id: jobId,
          platform,
          profileName,
          ...(groupUrl ? { groupUrl } : {}),
          caption: resolvedCaption,
          imagesDir,
          ...(savedMediaFiles.length > 0 ? { hasMedia: true, mediaFiles: savedMediaFiles } : {}),
          status: 'pending',
          ...(scheduledAtIso ? { scheduledAt: scheduledAtIso } : {}),
          createdAt: nowIso,
          updatedAt: nowIso,
          ...(platform === 'facebook_group' && autoJoinIfNotJoined
            ? { autoJoinIfNeeded: true, autoJoinIfNotJoined: true }
            : {}),
        };

        createdJobs.push(newJob);
      }
    }
  }

  try {
    addJobs(config.paths.jobsFile, createdJobs);
    jobsPersisted = true;
  } catch (error) {
    console.error('[POST /api/jobs] Gagal menyimpan jobs.json:', error);
    for (const created of createdJobs) {
      safeRemoveJobUploadsDir(created.id);
    }
    const msg = error instanceof Error ? error.message : String(error);
    res.status(500).json({ ok: false, error: `Gagal menyimpan job ke jobs.json: ${msg}` });
    return;
  }

  const state = uiState.refreshFromDisk();
  const skippedSummaryText =
    skippedPairs.length > 0 ? `, ${skippedPairs.length} pasangan dilewati (belum join / dibatasi admin)` : '';
  const scheduleSummaryText = scheduledAtIso ? `, jadwal=${scheduledAtIso}` : '';
  uiState.addLog(
    'INFO',
    'server',
    `${createdJobs.length} job ditambahkan (${validProfiles.join(', ')} · ${validPlatforms.join(', ')}, ${preparedImages.length} foto, ${preparedVideos.length} video${scheduleSummaryText}${skippedSummaryText}).`
  );

    res.status(createdJobs.length > 0 ? 201 : 200).json({
      ok: true,
      job: createdJobs[0] ?? null,
      jobs: createdJobs,
      totalJobsCreated: createdJobs.length,
      skippedPairs,
      skippedCount: skippedPairs.length,
      imagesCount: preparedImages.length,
      videosCount: preparedVideos.length,
      state,
    });
  } catch (error) {
    console.error('[POST /api/jobs] Unexpected error:', error);
    if (!jobsPersisted && createdJobs.length > 0) {
      for (const created of createdJobs) {
        try {
          safeRemoveJobUploadsDir(created.id);
        } catch {
          // Best-effort cleanup of upload directories.
        }
      }
    }
    const rawMsg =
      error instanceof Error && error.message.trim()
        ? error.message.trim()
        : String(error || 'Terjadi kesalahan internal pada server.');
    const msg = stripAnsiCodes(rawMsg);
    uiState.addLog('ERROR', 'server', `Gagal membuat antrean (/api/jobs): ${msg}`);
    if (!res.headersSent) {
      res.status(500).json({ ok: false, error: msg });
    }
  }
});

app.post('/api/jobs/:id/reset', (req: Request, res: Response) => {
  const jobId = getSingleParam(req.params.id);
  if (!jobId) {
    res.status(400).json({ error: 'ID job tidak valid.' });
    return;
  }

  if (uiState.getActiveJobId() === jobId) {
    res.status(409).json({ error: 'Job sedang aktif diproses worker, tunggu hingga selesai.' });
    return;
  }

  const updated = resetJobToPending(config.paths.jobsFile, jobId);
  if (!updated) {
    res.status(404).json({ error: `Job "${jobId}" tidak ditemukan.` });
    return;
  }

  uiState.clearJobOverlay(jobId);
  const state = uiState.refreshFromDisk();
  uiState.addLog('INFO', 'server', `Job "${jobId}" di-reset kembali ke status pending.`);

  res.json({ ok: true, job: updated, state });
});

app.delete('/api/jobs/:id', (req: Request, res: Response) => {
  const jobId = getSingleParam(req.params.id);
  if (!jobId) {
    res.status(400).json({ error: 'ID job tidak valid.' });
    return;
  }

  if (uiState.getActiveJobId() === jobId) {
    res.status(409).json({ error: 'Job sedang aktif diproses worker, tidak dapat dihapus.' });
    return;
  }

  const removed = deleteJobById(config.paths.jobsFile, jobId);
  if (!removed) {
    res.status(404).json({ error: `Job "${jobId}" tidak ditemukan.` });
    return;
  }

  safeRemoveJobUploadsDir(jobId);
  uiState.clearJobOverlay(jobId);
  const state = uiState.refreshFromDisk();
  uiState.addLog('INFO', 'server', `Job "${jobId}" (${removed.profileName}) dihapus dari antrean.`);

  res.json({ ok: true, deletedId: jobId, state });
});

app.post('/api/maintenance/cleanup', (req: Request, res: Response) => {
  const rawDays = req.body?.days;
  const days = rawDays === undefined || rawDays === null ? 7 : Number(rawDays);
  if (!Number.isFinite(days) || days < 0) {
    res.status(400).json({ error: 'Field "days" harus berupa angka >= 0.' });
    return;
  }

  try {
    const summary = cleanupOldArtifacts(days, {
      activeJobId: uiState.getActiveJobId(),
    });
    const state = uiState.refreshFromDisk();
    uiState.addLog(
      'INFO',
      'cleanup',
      `Cleanup (days=${days}): ${summary.removedJobs} job, ${summary.removedUploadDirs} folder upload, ${summary.removedScreenshots} screenshot dihapus.`
    );
    res.json({
      ok: true,
      days,
      ...summary,
      state,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    res.status(500).json({ error: msg });
  }
});

try {
  const startupCleanup = cleanupOldArtifacts(7);
  if (
    startupCleanup.removedJobs > 0 ||
    startupCleanup.removedUploadDirs > 0 ||
    startupCleanup.removedScreenshots > 0
  ) {
    const cleanupMsg = `Auto-cleanup startup: ${startupCleanup.removedJobs} job lama, ${startupCleanup.removedUploadDirs} folder upload, ${startupCleanup.removedScreenshots} screenshot dihapus.`;
    console.log(`[cleanup] ${cleanupMsg}`);
    uiState.addLog('INFO', 'cleanup', cleanupMsg);
  }
} catch (error) {
  const msg = error instanceof Error ? error.message : String(error);
  console.warn(`[cleanup] Gagal menjalankan auto-cleanup startup: ${msg}`);
}

uiState.refreshFromDisk();
uiState.addLog('INFO', 'server', `UI Server siap. Menunggu perintah di http://localhost:${PORT}`);

const server = app.listen(PORT, () => {
  console.log(`[ui] Hermes FB Worker Dashboard berjalan di http://localhost:${PORT}`);
});

const SCHEDULER_INTERVAL_MS = 30_000;

function runSchedulerTick(): void {
  if (!uiState.isSchedulerEnabled() || uiState.isRunning() || uiState.getPhase() !== 'IDLE') {
    return;
  }

  try {
    const jobs = loadJobsOrEmpty(config.paths.jobsFile);
    const nowMs = Date.now();
    const dueScheduledJobs = jobs.filter(
      (job) =>
        job.status === 'pending' &&
        Boolean(job.scheduledAt?.trim()) &&
        !isJobScheduledInFuture(job, nowMs)
    );

    if (dueScheduledJobs.length > 0) {
      uiState.addLog(
        'INFO',
        'scheduler',
        `Ditemukan ${dueScheduledJobs.length} job terjadwal yang sudah waktunya tayang. Memulai antrean...`
      );
      startQueue('scheduler');
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    uiState.addLog('WARN', 'scheduler', `Gagal memeriksa jadwal posting: ${msg}`);
  }
}

const schedulerTimer = setInterval(runSchedulerTick, SCHEDULER_INTERVAL_MS);
schedulerTimer.unref?.();

let shuttingDown = false;

async function shutdown(signalName: string): Promise<void> {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  clearInterval(schedulerTimer);
  console.log(`\n[ui] Menerima ${signalName}, menutup server monitoring...`);
  stopRequested = true;
  activeAbortController?.abort();

  const forceExitTimer = setTimeout(() => process.exit(0), 4_000);
  forceExitTimer.unref?.();

  await closeAllActiveBrowserContexts().catch(() => {});

  server.close(() => {
    clearTimeout(forceExitTimer);
    process.exit(0);
  });
}

process.on('SIGINT', () => {
  void shutdown('SIGINT');
});
process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});
