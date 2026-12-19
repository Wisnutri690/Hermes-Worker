import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {
  config,
  getProfilePath,
  loadAccountsState,
  loadProfilesMetadata,
  type AccountsPacingConfig,
  type AccountsState,
  type AccountStandbyStatus,
  type AccountStatusEntry,
  type ProfileConfigEntry,
} from './config';
import type { PostStepKey } from './poster';
import {
  countPostsDoneToday,
  isJobScheduledInFuture,
  loadJobs,
  resolveJobPlatform,
  type JobPlatform,
  type JobStatus,
  type QueueJob,
} from './queue-store';

export type WorkerPhase = 'IDLE' | 'POSTING' | 'COOLDOWN' | 'PAUSED' | 'ERROR';
export type LogLevel = 'INFO' | 'WARN' | 'ERROR';
export type UiJobStatus = 'QUEUED' | 'IN_PROGRESS' | 'SUCCESS' | 'FAILED' | 'SKIPPED';
export type UiJobDisplayStatus =
  | 'QUEUED'
  | 'IN_PROGRESS'
  | 'SUCCESS'
  | 'FAILED'
  | 'SKIPPED'
  | 'NOT_JOINED';
export type ProfileSessionStatus =
  | 'READY'
  | 'NOT_LOGGED_IN'
  | 'POSTING'
  | 'COOLING'
  | 'AUTH_EXPIRED'
  | 'CHECKPOINT'
  | 'QUOTA_FULL';

export interface FormattedUiError {
  summary: string;
  detail: string | null;
}

/**
 * Remove terminal ANSI/OSC/CSI escape sequences (including orphaned SGR codes like [2m / [22m).
 */
export function stripAnsiCodes(value: string): string {
  return String(value ?? '')
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/(?:\u001b)?\[(?:[0-9]{1,3}(?:;[0-9]{1,3})*)m/g, '');
}

/**
 * Produce a concise, user-readable error summary plus optional ANSI-free technical detail log
 * for verbose Playwright/HTML errors.
 */
export function formatUiErrorMessage(
  rawMessage: string | null | undefined
): FormattedUiError | null {
  if (!rawMessage) {
    return null;
  }
  const clean = stripAnsiCodes(rawMessage).replace(/\r\n/g, '\n').trim();
  if (!clean) {
    return null;
  }

  const isVerbose =
    /call log:/i.test(clean) ||
    /locator resolved to/i.test(clean) ||
    /waiting for locator\(/i.test(clean) ||
    /strict mode violation/i.test(clean) ||
    /<[a-z][a-z0-9-]*\s+[^>]{16,}>/i.test(clean) ||
    clean.includes('\n') ||
    clean.length > 220;

  if (!isVerbose) {
    return {
      summary: clean,
      detail: null,
    };
  }

  const timeoutMatch = /Timeout\s+(\d+\s*ms)/i.exec(clean);
  const timeoutLabel = timeoutMatch ? `Timeout ${timeoutMatch[1]}` : 'Timeout';
  const lower = clean.toLowerCase();

  let summary = '';
  if (lower.includes('to be detached') && (lower.includes('dialog') || lower.includes('textbox'))) {
    summary = `Dialog posting Facebook tidak tertutup setelah dikirim (${timeoutLabel}). Cek apakah postingan tertahan validasi atau moderasi grup.`;
  } else if (
    (lower.includes('timeout') || lower.includes('waiting for')) &&
    (lower.includes('textbox') || lower.includes('contenteditable'))
  ) {
    summary = `Kotak tulis postingan grup tidak ditemukan atau belum siap (${timeoutLabel}).`;
  } else if (
    (lower.includes('timeout') || lower.includes('waiting for')) &&
    (lower.includes('input[type="file"]') || lower.includes('file'))
  ) {
    summary = `Input unggah foto/video tidak merespons (${timeoutLabel}).`;
  } else if (
    (lower.includes('timeout') || lower.includes('waiting for')) &&
    lower.includes('dialog')
  ) {
    summary = `Dialog Facebook tidak merespons sesuai batas waktu (${timeoutLabel}).`;
  } else if (lower.includes('strict mode violation')) {
    summary = 'Elemen target tidak unik pada halaman Facebook (strict mode violation).';
  } else if (lower.includes('target page, context or browser has been closed')) {
    summary = 'Halaman atau browser tertutup sebelum proses posting selesai.';
  } else if (lower.includes('net::err_') || lower.includes('page.goto')) {
    summary = 'Gagal memuat halaman target (gangguan jaringan atau halaman tidak merespons).';
  } else {
    const beforeCallLog = clean.split(/call log:/i)[0] ?? clean;
    const firstLine =
      beforeCallLog
        .split('\n')
        .map((line) => line.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())
        .find(Boolean) ?? clean.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    summary = firstLine.length > 160 ? `${firstLine.slice(0, 157)}...` : firstLine;
  }

  return {
    summary,
    detail: clean,
  };
}

/**
 * Distinguish "Belum Join" skipped jobs from other skipped reasons (restricted, anti-consecutive, etc.).
 */
export function classifyJobDisplayStatus(
  uiStatus: UiJobStatus,
  skipReason?: string | null,
  errorMessage?: string | null
): UiJobDisplayStatus {
  if (uiStatus !== 'SKIPPED') {
    return uiStatus;
  }
  const combined = `${skipReason ?? ''} ${errorMessage ?? ''}`;
  if (
    /belum\s+(?:bergabung|join)|pertanyaan\s+masuk|permintaan\s+gabung|menunggu\s+acc|not[\s_-]?joined|pending[\s_-]?approval/i.test(
      combined
    )
  ) {
    return 'NOT_JOINED';
  }
  return 'SKIPPED';
}

export interface LogEntry {
  id: number;
  timestamp: string;
  level: LogLevel;
  source: string;
  message: string;
}

export interface ActiveJobState {
  jobId: string;
  platform: JobPlatform;
  profileName: string;
  profileLabel: string;
  groupUrl: string;
  captionPreview: string;
  step: PostStepKey | 'launching_browser';
  stepLabel: string;
  stepIndex: number;
  totalSteps: number;
  startedAt: string;
}

export interface CooldownState {
  remainingSec: number;
  totalSec: number;
  nextJobId: string;
  nextProfileName: string;
  nextProfileLabel: string;
  kind?: 'delay' | 'batch_cooldown' | 'relay_wait';
  message?: string;
}

export interface WorkerErrorState {
  message: string;
  summary?: string;
  detail?: string | null;
  profileName?: string;
  jobId?: string;
  reason?: 'checkpoint' | 'logged_out' | 'error';
  screenshotUrl?: string;
  timestamp: string;
}

export interface ProfileAccountInfo {
  fbName: string | null;
  username: string | null;
  profileUrl: string | null;
  email: string | null;
  updatedAt: string | null;
}

export interface ProfileView {
  name: string;
  label: string;
  email: string | null;
  status: ProfileSessionStatus;
  statusMessage: string | null;
  accountStatus: AccountStandbyStatus;
  accountStatusReason: string | null;
  cooldownUntil: string | null;
  shiftStartedAt: string | null;
  shiftPostCount: number;
  isActiveProfile: boolean;
  proxyServer: string | null;
  hasProxyAuth: boolean;
  postsToday: number;
  maxPostsPerDay: number;
  hasProfileDir: boolean;
  fbName: string | null;
  fbUsername: string | null;
  fbProfileUrl: string | null;
  fbEmail: string | null;
  accountInfoUpdatedAt: string | null;
}

export interface JobView {
  id: string;
  platform: JobPlatform;
  profileName: string;
  profileLabel: string;
  groupUrl: string;
  caption: string;
  imagesDir: string;
  rawStatus: JobStatus;
  uiStatus: UiJobStatus;
  displayStatus: UiJobDisplayStatus;
  queueOrder: number | null;
  scheduledAt: string | null;
  skipReason: string | null;
  postedAt: string | null;
  errorMessage: string | null;
  errorSummary: string | null;
  errorDetail: string | null;
  beforeScreenshot: string | null;
  afterScreenshot: string | null;
  errorScreenshot: string | null;
}

export interface QueueSummaryView {
  total: number;
  queued: number;
  inProgress: number;
  success: number;
  failed: number;
  skipped: number;
  notJoined: number;
}

export interface UiStateSnapshot {
  phase: WorkerPhase;
  isRunning: boolean;
  stopRequested: boolean;
  dryRun: boolean;
  schedulerEnabled: boolean;
  activeProfile: string;
  accountStatuses: Record<string, AccountStatusEntry>;
  pacing: AccountsPacingConfig;
  config: {
    minDelaySec: number;
    maxDelaySec: number;
    maxPostsPerAccountPerDay: number;
    batchSize: number;
    batchCooldownMinutes: number;
    nonRelayBatchCooldownMinutes: number;
    relayEnabled: boolean;
    shiftMaxMinutes: number;
    shiftMaxPosts: number;
    officialApiBaseUrl: string;
  };
  activeJob: ActiveJobState | null;
  cooldown: CooldownState | null;
  lastError: WorkerErrorState | null;
  summary: QueueSummaryView;
  profiles: ProfileView[];
  jobs: JobView[];
  updatedAt: string;
  logs?: LogEntry[];
}

interface RuntimeJobOverlay {
  uiStatus?: UiJobStatus;
  skipReason?: string | null;
  postedAt?: string | null;
  errorMessage?: string | null;
  beforeScreenshot?: string | null;
  afterScreenshot?: string | null;
  errorScreenshot?: string | null;
}

interface DiscoveredScreenshots {
  beforeScreenshot: string | null;
  afterScreenshot: string | null;
  errorScreenshot: string | null;
}

const MAX_LOG_BUFFER = 200;

function sanitizeTagPart(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function buildCaptionPreview(caption: string): string {
  const singleLine = caption.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= 120) {
    return singleLine;
  }
  return `${singleLine.slice(0, 117)}...`;
}

function readProfileAccountInfo(profileName: string): ProfileAccountInfo | null {
  let filePath: string;
  try {
    filePath = path.join(getProfilePath(profileName), 'account-info.json');
  } catch {
    return null;
  }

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

    const info: ProfileAccountInfo = {
      fbName: strOrNull(obj.fbName),
      username: strOrNull(obj.username),
      profileUrl: strOrNull(obj.profileUrl),
      email: strOrNull(obj.email),
      updatedAt: strOrNull(obj.updatedAt),
    };

    if (!info.fbName && !info.username && !info.profileUrl && !info.email) {
      return null;
    }

    return info;
  } catch {
    return null;
  }
}

function toScreenshotUrl(filePath?: string | null): string | null {
  if (!filePath) {
    return null;
  }
  const base = path.basename(filePath);
  return base ? `/screenshots/${encodeURIComponent(base)}` : null;
}

function detectAuthReasonFromErrorMessage(message?: string): 'checkpoint' | 'logged_out' | null {
  if (!message) {
    return null;
  }
  const lower = message.toLowerCase();
  if (lower.includes('checkpoint') || lower.includes('two_step_verification')) {
    return 'checkpoint';
  }
  if (lower.includes('logout') || lower.includes('tidak aktif') || lower.includes('c_user=')) {
    return 'logged_out';
  }
  return null;
}

/**
 * Scan screenshots/ once and index latest before, after, and error screenshots per tag (<jobId>-<profileName>).
 */
function scanScreenshotsByTag(screenshotsDir: string): Map<string, DiscoveredScreenshots> {
  const map = new Map<string, DiscoveredScreenshots>();
  if (!fs.existsSync(screenshotsDir)) {
    return map;
  }

  let files: string[];
  try {
    files = fs
      .readdirSync(screenshotsDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.(png|jpe?g|webp)$/i.test(entry.name))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return map;
  }

  const ensureEntry = (tag: string): DiscoveredScreenshots => {
    const existing = map.get(tag);
    if (existing) {
      return existing;
    }
    const created: DiscoveredScreenshots = {
      beforeScreenshot: null,
      afterScreenshot: null,
      errorScreenshot: null,
    };
    map.set(tag, created);
    return created;
  };

  for (const fileName of files) {
    const beforeMatch = /^before-post-(.+)-(\d{8}-\d{6})\.(png|jpe?g|webp)$/i.exec(fileName);
    if (beforeMatch) {
      ensureEntry(beforeMatch[1]).beforeScreenshot = `/screenshots/${encodeURIComponent(fileName)}`;
      continue;
    }

    const afterMatch = /^after-post-(.+)-(\d{8}-\d{6})\.(png|jpe?g|webp)$/i.exec(fileName);
    if (afterMatch) {
      ensureEntry(afterMatch[1]).afterScreenshot = `/screenshots/${encodeURIComponent(fileName)}`;
      continue;
    }

    const errorMatch =
      /^error-(?:(?:checkpoint|not-logged-in)-)?(.+)-(\d{8}-\d{6})\.(png|jpe?g|webp)$/i.exec(
        fileName
      );
    if (errorMatch) {
      ensureEntry(errorMatch[1]).errorScreenshot = `/screenshots/${encodeURIComponent(fileName)}`;
    }
  }

  return map;
}

export class WorkerUiState extends EventEmitter {
  private phase: WorkerPhase = 'IDLE';
  private running = false;
  private stopRequested = false;
  private dryRun: boolean = config.dryRun;
  private schedulerEnabled = true;
  private activeJob: ActiveJobState | null = null;
  private cooldown: CooldownState | null = null;
  private lastError: WorkerErrorState | null = null;

  private rawJobs: QueueJob[] = [];
  private profileEntries: ProfileConfigEntry[] = [];
  private accountsState: AccountsState = loadAccountsState();
  private profileLabels = new Map<string, string>();
  private profileAccountInfos = new Map<string, ProfileAccountInfo>();
  private screenshotsByTag = new Map<string, DiscoveredScreenshots>();

  private runtimeJobOverlays = new Map<string, RuntimeJobOverlay>();
  private runtimeProfileAuthErrors = new Map<
    string,
    { reason: 'checkpoint' | 'logged_out'; message: string }
  >();

  private logs: LogEntry[] = [];
  private nextLogId = 1;

  isRunning(): boolean {
    return this.running;
  }

  getPhase(): WorkerPhase {
    return this.phase;
  }

  getDryRun(): boolean {
    return this.dryRun;
  }

  isSchedulerEnabled(): boolean {
    return this.schedulerEnabled;
  }

  setSchedulerEnabled(enabled: boolean): void {
    this.schedulerEnabled = enabled;
    this.emitState();
  }

  getActiveJobId(): string | null {
    return this.activeJob?.jobId ?? null;
  }

  clearJobOverlay(jobId: string): void {
    this.runtimeJobOverlays.delete(jobId);
  }

  getProfileLabel(profileName: string): string {
    return this.profileLabels.get(profileName) ?? profileName;
  }

  /**
   * Reload jobs.json, profiles.json / ./profiles/*, and screenshots/ from disk.
   */
  refreshFromDisk(options: { resetRuntimeOverlays?: boolean } = {}): UiStateSnapshot {
    if (options.resetRuntimeOverlays) {
      this.runtimeJobOverlays.clear();
      this.runtimeProfileAuthErrors.clear();
      this.lastError = null;
    }

    let loadedJobs: QueueJob[] = [];
    try {
      if (fs.existsSync(config.paths.jobsFile)) {
        loadedJobs = loadJobs(config.paths.jobsFile);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.addLog('ERROR', 'ui-state', `Gagal membaca jobs.json: ${msg}`);
    }

    let loadedProfiles: ProfileConfigEntry[] = [];
    try {
      const pendingJobProfileNames = loadedJobs
        .filter((job) => job.status === 'pending')
        .map((job) => job.profileName);
      loadedProfiles = loadProfilesMetadata(pendingJobProfileNames);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.addLog('ERROR', 'ui-state', `Gagal membaca profiles.json: ${msg}`);
    }

    try {
      this.accountsState = loadAccountsState(loadedProfiles.map((p) => p.name));
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.addLog('ERROR', 'ui-state', `Gagal membaca accounts-state.json: ${msg}`);
    }

    this.rawJobs = loadedJobs;
    this.profileEntries = loadedProfiles;
    this.profileLabels.clear();
    this.profileAccountInfos.clear();
    for (const entry of loadedProfiles) {
      this.profileLabels.set(entry.name, entry.label);
      const accountInfo = readProfileAccountInfo(entry.name);
      if (accountInfo) {
        this.profileAccountInfos.set(entry.name, accountInfo);
      }
    }
    this.screenshotsByTag = scanScreenshotsByTag(config.paths.screenshotsDir);

    const snapshot = this.getSnapshot(false);
    this.emit('state', snapshot);
    return snapshot;
  }

  setDryRun(value: boolean): void {
    this.dryRun = value;
    this.addLog(
      'INFO',
      'config',
      `Mode DRY_RUN diubah ke ${value ? 'true (Simulasi Aman)' : 'false (Posting Nyata)'}.`
    );
    this.emitState();
  }

  setRunning(running: boolean): void {
    this.running = running;
    if (!running) {
      this.stopRequested = false;
    }
    this.emitState();
  }

  setStopRequested(requested: boolean): void {
    this.stopRequested = requested;
    this.emitState();
  }

  setPhase(phase: WorkerPhase): void {
    this.phase = phase;
    this.emitState();
  }

  resetRuntimeSession(): void {
    this.runtimeJobOverlays.clear();
    this.runtimeProfileAuthErrors.clear();
    this.activeJob = null;
    this.cooldown = null;
    this.lastError = null;
  }

  setActiveJob(job: QueueJob, step: PostStepKey | 'launching_browser', stepLabel: string): void {
    this.phase = 'POSTING';
    this.cooldown = null;
    const platform = resolveJobPlatform(job.platform);
    const totalSteps =
      platform === 'threads'
        ? this.dryRun
          ? 6
          : 7
        : platform === 'instagram_reels'
          ? this.dryRun
            ? 7
            : 8
          : this.dryRun
            ? 9
            : 10;
    this.activeJob = {
      jobId: job.id,
      platform,
      profileName: job.profileName,
      profileLabel: this.getProfileLabel(job.profileName),
      groupUrl: job.groupUrl ?? '',
      captionPreview: buildCaptionPreview(job.caption),
      step,
      stepLabel,
      stepIndex: 0,
      totalSteps,
      startedAt: new Date().toISOString(),
    };
    this.setJobOverlay(job.id, {
      uiStatus: 'IN_PROGRESS',
      skipReason: null,
      errorMessage: null,
    });
    this.emitState();
  }

  updateActiveJobStep(
    step: PostStepKey,
    stepLabel: string,
    stepIndex: number,
    totalSteps: number
  ): void {
    if (!this.activeJob) {
      return;
    }
    this.activeJob = {
      ...this.activeJob,
      step,
      stepLabel,
      stepIndex,
      totalSteps,
    };
    this.emitState();
  }

  clearActiveJob(): void {
    this.activeJob = null;
    this.emitState();
  }

  setCooldown(
    remainingSec: number,
    totalSec: number,
    nextJob: QueueJob,
    options?: { kind?: 'delay' | 'batch_cooldown' | 'relay_wait'; message?: string }
  ): void {
    this.phase = 'COOLDOWN';
    this.activeJob = null;
    this.cooldown = {
      remainingSec,
      totalSec,
      nextJobId: nextJob.id,
      nextProfileName: nextJob.profileName,
      nextProfileLabel: this.getProfileLabel(nextJob.profileName),
      kind: options?.kind ?? 'delay',
      ...(options?.message ? { message: options.message } : {}),
    };
    this.emit('cooldown', this.getSnapshot(false));
  }

  clearCooldown(): void {
    if (this.cooldown !== null) {
      this.cooldown = null;
      this.emitState();
    }
  }

  setLastError(error: Omit<WorkerErrorState, 'timestamp'>): void {
    const cleanMessage = stripAnsiCodes(error.message);
    const formatted = formatUiErrorMessage(cleanMessage);
    this.lastError = {
      ...error,
      message: cleanMessage,
      summary: formatted?.summary ?? cleanMessage,
      detail: formatted?.detail ?? null,
      screenshotUrl: error.screenshotUrl ?? undefined,
      timestamp: new Date().toISOString(),
    };
    this.emitState();
  }

  markProfileAuthError(profileName: string, reason: 'checkpoint' | 'logged_out', message: string): void {
    this.runtimeProfileAuthErrors.set(profileName, {
      reason,
      message: stripAnsiCodes(message),
    });
    this.emitState();
  }

  clearProfileAuthError(profileName: string): void {
    if (this.runtimeProfileAuthErrors.delete(profileName)) {
      this.emitState();
    }
  }

  markJobSuccess(
    jobId: string,
    details: {
      dryRun: boolean;
      postedAt: string;
      beforeScreenshotPath?: string;
      afterScreenshotPath?: string;
      dryRunNote?: string;
    }
  ): void {
    this.setJobOverlay(jobId, {
      uiStatus: 'SUCCESS',
      skipReason: details.dryRun ? (details.dryRunNote || 'DRY_RUN (simulasi aman)') : null,
      postedAt: details.postedAt,
      errorMessage: null,
      beforeScreenshot: toScreenshotUrl(details.beforeScreenshotPath),
      afterScreenshot: toScreenshotUrl(details.afterScreenshotPath),
    });
    this.emitState();
  }

  markJobFailed(
    jobId: string,
    errorMessage: string,
    errorScreenshotPath?: string
  ): void {
    this.setJobOverlay(jobId, {
      uiStatus: 'FAILED',
      skipReason: null,
      errorMessage: stripAnsiCodes(errorMessage),
      errorScreenshot: toScreenshotUrl(errorScreenshotPath),
    });
    this.emitState();
  }

  markJobSkipped(jobId: string, skipReason: string, errorMessage?: string): void {
    this.setJobOverlay(jobId, {
      uiStatus: 'SKIPPED',
      skipReason: stripAnsiCodes(skipReason),
      errorMessage: errorMessage !== undefined ? stripAnsiCodes(errorMessage) : null,
    });
    this.emitState();
  }

  addLog(level: LogLevel, source: string, message: string): LogEntry {
    const entry: LogEntry = {
      id: this.nextLogId++,
      timestamp: new Date().toISOString(),
      level,
      source,
      message: stripAnsiCodes(message),
    };

    this.logs.push(entry);
    if (this.logs.length > MAX_LOG_BUFFER) {
      this.logs.splice(0, this.logs.length - MAX_LOG_BUFFER);
    }

    this.emit('log', entry);
    return entry;
  }

  clearLogs(): void {
    this.logs = [];
    this.emit('logs_cleared');
  }

  getSnapshot(includeLogs = true): UiStateSnapshot {
    const jobs = this.buildJobViews();
    const profiles = this.buildProfileViews();
    const summary: QueueSummaryView = {
      total: jobs.length,
      queued: 0,
      inProgress: 0,
      success: 0,
      failed: 0,
      skipped: 0,
      notJoined: 0,
    };

    for (const job of jobs) {
      switch (job.uiStatus) {
        case 'QUEUED':
          summary.queued++;
          break;
        case 'IN_PROGRESS':
          summary.inProgress++;
          break;
        case 'SUCCESS':
          summary.success++;
          break;
        case 'FAILED':
          summary.failed++;
          break;
        case 'SKIPPED':
          summary.skipped++;
          if (job.displayStatus === 'NOT_JOINED') {
            summary.notJoined++;
          }
          break;
      }
    }

    const snapshot: UiStateSnapshot = {
      phase: this.phase,
      isRunning: this.running,
      stopRequested: this.stopRequested,
      dryRun: this.dryRun,
      schedulerEnabled: this.schedulerEnabled,
      activeProfile: this.accountsState.activeProfile,
      accountStatuses: { ...this.accountsState.accountStatuses },
      pacing: {
        dailyLimitPerAccount: this.accountsState.dailyLimitPerAccount,
        minDelaySeconds: this.accountsState.minDelaySeconds,
        maxDelaySeconds: this.accountsState.maxDelaySeconds,
        batchSize: this.accountsState.batchSize,
        batchCooldownMinutes: this.accountsState.batchCooldownMinutes,
        nonRelayBatchCooldownMinutes: this.accountsState.nonRelayBatchCooldownMinutes,
        relayEnabled: this.accountsState.relayEnabled,
        shiftMaxMinutes: this.accountsState.shiftMaxMinutes,
        shiftMaxPosts: this.accountsState.shiftMaxPosts,
      },
      config: {
        minDelaySec: this.accountsState.minDelaySeconds,
        maxDelaySec: this.accountsState.maxDelaySeconds,
        maxPostsPerAccountPerDay: this.accountsState.dailyLimitPerAccount,
        batchSize: this.accountsState.batchSize,
        batchCooldownMinutes: this.accountsState.batchCooldownMinutes,
        nonRelayBatchCooldownMinutes: this.accountsState.nonRelayBatchCooldownMinutes,
        relayEnabled: this.accountsState.relayEnabled,
        shiftMaxMinutes: this.accountsState.shiftMaxMinutes,
        shiftMaxPosts: this.accountsState.shiftMaxPosts,
        officialApiBaseUrl: config.officialApiBaseUrl,
      },
      activeJob: this.activeJob,
      cooldown: this.cooldown,
      lastError: this.lastError,
      summary,
      profiles,
      jobs,
      updatedAt: new Date().toISOString(),
    };

    if (includeLogs) {
      snapshot.logs = [...this.logs];
    }

    return snapshot;
  }

  private setJobOverlay(jobId: string, patch: RuntimeJobOverlay): void {
    const prev = this.runtimeJobOverlays.get(jobId) ?? {};
    this.runtimeJobOverlays.set(jobId, { ...prev, ...patch });
  }

  private emitState(): void {
    this.emit('state', this.getSnapshot(false));
  }

  private buildProfileViews(): ProfileView[] {
    // Infer historical auth error from latest failed job per profile if not overridden in runtime
    const diskAuthStatus = new Map<
      string,
      { reason: 'checkpoint' | 'logged_out'; message: string }
    >();
    for (const job of this.rawJobs) {
      if (job.status === 'done') {
        diskAuthStatus.delete(job.profileName);
        continue;
      }
      if (job.status === 'failed' && job.errorMessage) {
        const reason = detectAuthReasonFromErrorMessage(job.errorMessage);
        if (reason) {
          diskAuthStatus.set(job.profileName, { reason, message: job.errorMessage });
        }
      }
    }

    const dailyLimit = this.accountsState.dailyLimitPerAccount;

    return this.profileEntries.map((entry) => {
      const postsToday = countPostsDoneToday(this.rawJobs, entry.name);
      const runtimeAuth = this.runtimeProfileAuthErrors.get(entry.name);
      const inferredAuth = runtimeAuth ?? diskAuthStatus.get(entry.name) ?? null;
      const statusEntry = this.accountsState.accountStatuses[entry.name] ?? { status: 'standby' };
      const isActiveProfile =
        this.accountsState.activeProfile === entry.name && statusEntry.status === 'active';

      let status: ProfileSessionStatus = 'READY';
      let statusMessage: string | null = null;

      if (this.activeJob && this.activeJob.profileName === entry.name) {
        status = 'POSTING';
        statusMessage = this.activeJob.stepLabel;
      } else if (statusEntry.status === 'banned') {
        status = 'CHECKPOINT';
        statusMessage = statusEntry.reason ?? 'Akun terkena banned/checkpoint';
      } else if (statusEntry.status === 'limit') {
        status = 'QUOTA_FULL';
        statusMessage = statusEntry.reason ?? `Kuota harian tercapai (${postsToday}/${dailyLimit})`;
      } else if (statusEntry.status === 'cooling') {
        status = 'COOLING';
        if (statusEntry.cooldownUntil) {
          const wakeDate = new Date(statusEntry.cooldownUntil);
          const wakeTime = Number.isFinite(wakeDate.getTime())
            ? wakeDate.toLocaleTimeString('id-ID', {
                hour: '2-digit',
                minute: '2-digit',
                hour12: false,
              })
            : '';
          statusMessage = wakeTime ? `Istirahat s/d ${wakeTime}` : 'Sedang istirahat';
        } else {
          statusMessage = 'Sedang istirahat';
        }
      } else if (!entry.hasProfileDir) {
        status = 'NOT_LOGGED_IN';
        statusMessage = null;
      } else if (inferredAuth) {
        status = inferredAuth.reason === 'checkpoint' ? 'CHECKPOINT' : 'AUTH_EXPIRED';
        statusMessage = inferredAuth.message;
      } else if (postsToday >= dailyLimit) {
        status = 'QUOTA_FULL';
        statusMessage = `Kuota harian tercapai (${postsToday}/${dailyLimit})`;
      }

      const accountInfo = this.profileAccountInfos.get(entry.name);

      const cleanStatusMessage = statusMessage !== null ? stripAnsiCodes(statusMessage) : null;
      const cleanAccountStatusReason = statusEntry.reason
        ? stripAnsiCodes(statusEntry.reason)
        : null;

      return {
        name: entry.name,
        label: entry.label,
        email: accountInfo?.email ?? entry.email ?? null,
        status,
        statusMessage: cleanStatusMessage,
        accountStatus: statusEntry.status,
        accountStatusReason: cleanAccountStatusReason,
        cooldownUntil: statusEntry.cooldownUntil ?? null,
        shiftStartedAt: statusEntry.shiftStartedAt ?? null,
        shiftPostCount: statusEntry.shiftPostCount ?? 0,
        isActiveProfile,
        proxyServer: entry.proxy?.server ?? null,
        hasProxyAuth: Boolean(entry.proxy?.username),
        postsToday,
        maxPostsPerDay: dailyLimit,
        hasProfileDir: entry.hasProfileDir,
        fbName: accountInfo?.fbName ?? null,
        fbUsername: accountInfo?.username ?? null,
        fbProfileUrl: accountInfo?.profileUrl ?? null,
        fbEmail: accountInfo?.email ?? entry.email ?? null,
        accountInfoUpdatedAt: accountInfo?.updatedAt ?? null,
      };
    });
  }

  private buildJobViews(): JobView[] {
    const nowMs = Date.now();
    const pendingJobs = this.rawJobs.filter((job) => job.status === 'pending');
    const readyPendingJobs = pendingJobs.filter((job) => !isJobScheduledInFuture(job, nowMs));
    const futurePendingJobs = pendingJobs
      .filter((job) => isJobScheduledInFuture(job, nowMs))
      .sort((a, b) => new Date(a.scheduledAt!).getTime() - new Date(b.scheduledAt!).getTime());

    const queuePosition = new Map<string, number>();
    readyPendingJobs.forEach((job, idx) => {
      queuePosition.set(job.id, idx + 1);
    });
    futurePendingJobs.forEach((job, idx) => {
      queuePosition.set(job.id, readyPendingJobs.length + idx + 1);
    });

    const views: JobView[] = this.rawJobs.map((job) => {
      const overlay = this.runtimeJobOverlays.get(job.id);
      const tag = `${sanitizeTagPart(job.id)}-${sanitizeTagPart(job.profileName)}`;
      const discovered = this.screenshotsByTag.get(tag);
      const platform = resolveJobPlatform(job.platform);

      let uiStatus: UiJobStatus;
      if (overlay?.uiStatus) {
        uiStatus = overlay.uiStatus;
      } else if (job.status === 'done') {
        uiStatus = 'SUCCESS';
      } else if (job.status === 'failed') {
        uiStatus = 'FAILED';
      } else if (job.status === 'skipped') {
        uiStatus = 'SKIPPED';
      } else {
        uiStatus = 'QUEUED';
      }

      const rawSkipReason = overlay?.skipReason ?? job.skipReason ?? null;
      const rawErrorMessage = overlay?.errorMessage ?? job.errorMessage ?? null;
      const cleanSkipReason = rawSkipReason !== null ? stripAnsiCodes(rawSkipReason) : null;
      const cleanErrorMessage = rawErrorMessage !== null ? stripAnsiCodes(rawErrorMessage) : null;
      const displayStatus = classifyJobDisplayStatus(uiStatus, cleanSkipReason, cleanErrorMessage);
      const formattedNote =
        uiStatus === 'SUCCESS'
          ? cleanSkipReason
            ? { summary: cleanSkipReason, detail: null }
            : null
          : formatUiErrorMessage(cleanErrorMessage || cleanSkipReason);

      return {
        id: job.id,
        platform,
        profileName: job.profileName,
        profileLabel: this.getProfileLabel(job.profileName),
        groupUrl: job.groupUrl ?? '',
        caption: job.caption,
        imagesDir: job.imagesDir,
        rawStatus: job.status,
        uiStatus,
        displayStatus,
        queueOrder: queuePosition.get(job.id) ?? null,
        scheduledAt: job.scheduledAt ?? null,
        skipReason: cleanSkipReason,
        postedAt: overlay?.postedAt ?? job.postedAt ?? null,
        errorMessage: cleanErrorMessage,
        errorSummary: formattedNote?.summary ?? null,
        errorDetail: formattedNote?.detail ?? null,
        beforeScreenshot: overlay?.beforeScreenshot ?? discovered?.beforeScreenshot ?? null,
        afterScreenshot: overlay?.afterScreenshot ?? discovered?.afterScreenshot ?? null,
        errorScreenshot: overlay?.errorScreenshot ?? discovered?.errorScreenshot ?? null,
      };
    });

    // Sort queued round-robin jobs first in execution order, followed by non-pending jobs in original order
    views.sort((a, b) => {
      const aOrder = a.queueOrder ?? Number.MAX_SAFE_INTEGER;
      const bOrder = b.queueOrder ?? Number.MAX_SAFE_INTEGER;
      if (aOrder !== bOrder) {
        return aOrder - bOrder;
      }
      return 0;
    });

    return views;
  }
}

export const uiState = new WorkerUiState();
