import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BrowserContext, Page } from 'playwright';
import {
  activateAccountProfile,
  autoWakeCooledAccounts,
  config,
  ensureProjectDirs,
  failoverToNextStandby,
  findNextStandbyAccount,
  getEarliestCoolingWakeAt,
  getProfilePath,
  getProfileProxy,
  launchPersistentBrowser,
  loadAccountsState,
  recordShiftPostProgress,
  rotateRelayAccount,
  saveAccountsState,
  validateProfileName,
  type AccountsState,
} from './config';
import {
  AuthSessionError,
  MediaMissingError,
  PostExecutionError,
  postToFacebookGroup,
  postToInstagramReels,
  postToThreads,
  randomInt,
  sleep,
  validateJobMediaOrThrow,
  type PostStepInfo,
  type PostToGroupResult,
} from './poster';
import { recordGroupFailed, recordGroupMembership, recordGroupRestricted } from './group-store';
import {
  buildRoundRobinQueue,
  countPostsDoneToday,
  isJobScheduledInFuture,
  loadJobs,
  loadJobsOrEmpty,
  resolveJobPlatform,
  saveJobs,
  updateJobInFile,
  type JobStatus,
  type QueueJob,
} from './queue-store';
import { uiState } from './ui-state';

export { buildRoundRobinQueue, countPostsDoneToday, loadJobs, saveJobs };
export type { JobStatus, QueueJob };

export interface RunQueueOptions {
  dryRun?: boolean;
  autoJoinIfNeeded?: boolean;
  autoJoinIfNotJoined?: boolean;
  maxJoinRequestsPerSession?: number;
  signal?: AbortSignal;
  isStopRequested?: () => boolean;
}

export interface RunQueueSummary {
  doneCount: number;
  failedCount: number;
  dryRunCount: number;
  skippedQuotaCount: number;
  skippedBlockedCount: number;
  skippedNotJoinedCount: number;
  skippedRestrictedCount: number;
  failoverCount: number;
  relayCount: number;
  allAccountsExhausted: boolean;
  stoppedByUser: boolean;
  stoppedByMediaErrors: boolean;
}

const MAX_JOIN_REQUESTS_PER_ACCOUNT_PER_SESSION = 0; // 0 = tanpa batas
const MAX_CONSECUTIVE_MEDIA_ERRORS = 3;

function logInfo(source: string, message: string): void {
  console.log(message);
  uiState.addLog('INFO', source, message);
}

function logWarn(source: string, message: string): void {
  console.warn(message);
  uiState.addLog('WARN', source, message);
}

function logError(source: string, message: string): void {
  console.error(message);
  uiState.addLog('ERROR', source, message);
}

async function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) {
    return;
  }

  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);

    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve();
    };

    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Wait for a delay in seconds with a live terminal countdown and per-second UI state ticks,
 * cancelling early on AbortSignal.
 */
async function waitWithCountdown(
  seconds: number,
  signal: AbortSignal | undefined,
  logLabel: string,
  onTick?: (remaining: number, total: number) => void
): Promise<void> {
  if (seconds <= 0 || signal?.aborted) {
    return;
  }

  const isTTY = Boolean(process.stdout.isTTY);
  for (let remaining = seconds; remaining >= 1; remaining--) {
    if (signal?.aborted) {
      break;
    }

    onTick?.(remaining, seconds);

    const message = `[run-queue] ${logLabel}: menunggu ${remaining} detik...`;
    if (isTTY) {
      process.stdout.write(`\r${message}   `);
    } else if (remaining === seconds || remaining % 10 === 0 || remaining <= 5) {
      console.log(message);
    }

    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, 1_000);

      const onAbort = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };

      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  if (isTTY) {
    process.stdout.write('\n');
  }
}

function formatLocalHm(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) {
    return iso;
  }
  return d.toLocaleTimeString('id-ID', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function wakeCooledAccountsAndLog(): AccountsState {
  const state = loadAccountsState([], { autoWake: false });
  const woken = autoWakeCooledAccounts(state);
  if (woken.length > 0) {
    saveAccountsState(state);
    logInfo(
      'estafet',
      `[estafet] Masa istirahat selesai -> akun kembali siaga: ${woken.join(', ')}`
    );
    uiState.refreshFromDisk();
  }
  return state;
}

function hasShiftReachedLimit(
  state: AccountsState,
  profileName: string,
  nowMs = Date.now()
): boolean {
  if (!state.relayEnabled) {
    return false;
  }
  const entry = state.accountStatuses[profileName];
  if (!entry) {
    return false;
  }
  const shiftPosts = entry.shiftPostCount ?? 0;
  if (state.shiftMaxPosts > 0 && shiftPosts >= state.shiftMaxPosts) {
    return true;
  }
  if (state.shiftMaxMinutes > 0 && entry.shiftStartedAt) {
    const startedMs = Date.parse(entry.shiftStartedAt);
    if (Number.isFinite(startedMs)) {
      const elapsedMin = (nowMs - startedMs) / 60_000;
      if (elapsedMin >= state.shiftMaxMinutes) {
        return true;
      }
    }
  }
  return false;
}

function ensureActiveOrStandbyProfile(): { activeProfile: string | null; promotedFromStandby: boolean } {
  const state = loadAccountsState();
  if (
    state.activeProfile &&
    state.accountStatuses[state.activeProfile]?.status === 'active'
  ) {
    return { activeProfile: state.activeProfile, promotedFromStandby: false };
  }

  const standby = findNextStandbyAccount(state);
  if (!standby) {
    return { activeProfile: null, promotedFromStandby: false };
  }

  const updated = activateAccountProfile(standby);
  uiState.refreshFromDisk();
  return { activeProfile: updated.activeProfile, promotedFromStandby: true };
}

interface ShiftBrowserSession {
  profileName: string;
  context: BrowserContext;
  page: Page;
  fbSessionVerified: boolean;
  closed: boolean;
}

function isBrowserFatalError(error: unknown): boolean {
  const messages: string[] = [];
  if (error instanceof Error) {
    messages.push(error.message);
    const cause = (error as Error & { cause?: unknown }).cause;
    if (cause instanceof Error) {
      messages.push(cause.message);
    } else if (typeof cause === 'string') {
      messages.push(cause);
    }
  } else {
    messages.push(String(error));
  }
  const combined = messages.join(' ').toLowerCase();
  return (
    combined.includes('target page, context or browser has been closed') ||
    combined.includes('target closed') ||
    combined.includes('browser has been closed') ||
    combined.includes('context has been closed') ||
    combined.includes('session closed') ||
    combined.includes('page crashed') ||
    combined.includes('crashed') ||
    combined.includes('connection closed') ||
    combined.includes('browser disconnected')
  );
}

/**
 * Execute pending jobs using the single active primary account with human pacing,
 * batch cooldown breaks, and automatic cold-standby failover on ban or daily limit.
 */
export async function runQueue(options: RunQueueOptions = {}): Promise<RunQueueSummary> {
  const dryRun = options.dryRun ?? config.dryRun;
  const signal = options.signal;
  const isStopRequested = () => Boolean(options.isStopRequested?.() || signal?.aborted);

  uiState.resetRuntimeSession();
  uiState.setDryRun(dryRun);
  uiState.refreshFromDisk();
  uiState.setRunning(true);
  uiState.setStopRequested(false);

  let doneCount = 0;
  let failedCount = 0;
  let dryRunCount = 0;
  let skippedQuotaCount = 0;
  let skippedBlockedCount = 0;
  let skippedNotJoinedCount = 0;
  let skippedRestrictedCount = 0;
  let failoverCount = 0;
  let relayCount = 0;
  let allAccountsExhausted = false;
  let stoppedByUser = false;
  let stoppedByMediaErrors = false;
  let consecutiveMediaErrors = 0;
  let sessionSuccessSinceBreak = 0;
  const joinRequestsThisSession = new Map<string, number>();
  let shiftSession: ShiftBrowserSession | null = null;

  const closeShiftBrowser = async (reason: string): Promise<void> => {
    if (!shiftSession) {
      return;
    }
    const current = shiftSession;
    shiftSession = null;
    logInfo(
      'browser',
      `[run-queue] Menutup context Brave Browser profil "${current.profileName}" (${reason})...`
    );
    await current.context.close().catch(() => {});
    // Give Brave on Windows a brief moment to release profile lock files cleanly.
    await sleep(1_000);
  };

  const isShiftSessionClosed = (): boolean =>
    Boolean(shiftSession && (shiftSession.closed || shiftSession.page.isClosed()));

  const ensureShiftBrowser = async (
    validProfile: string,
    jobHeader: string,
    job: QueueJob
  ): Promise<ShiftBrowserSession> => {
    if (shiftSession && shiftSession.profileName !== validProfile) {
      await closeShiftBrowser(`estafet/pergantian akun ke ${validProfile}`);
    }

    if (shiftSession) {
      if (shiftSession.closed) {
        await closeShiftBrowser('context Brave sudah tertutup');
      } else {
        if (shiftSession.page.isClosed()) {
          try {
            const openPage = shiftSession.context.pages().find((p) => !p.isClosed());
            shiftSession.page = openPage ?? (await shiftSession.context.newPage());
          } catch {
            await closeShiftBrowser('tab aktif tertutup / crash');
          }
        }

        if (shiftSession) {
          const alive = await shiftSession.page
            .evaluate(() => true)
            .then(() => true)
            .catch(() => false);
          if (!alive) {
            await closeShiftBrowser('context/page tidak merespons (Target closed)');
          }
        }
      }
    }

    if (shiftSession) {
      for (const extraPage of shiftSession.context.pages()) {
        if (extraPage !== shiftSession.page) {
          await extraPage.close().catch(() => {});
        }
      }
      await shiftSession.page.bringToFront().catch(() => {});
      uiState.setActiveJob(job, 'open_group', 'Menggunakan ulang sesi Brave aktif...');
      logInfo(
        'browser',
        `${jobHeader} Menggunakan ulang sesi Brave aktif (keep-alive) untuk profil "${validProfile}"...`
      );
      return shiftSession;
    }

    ensureProjectDirs(validProfile);
    const profilePath = getProfilePath(validProfile);
    const proxy = getProfileProxy(validProfile);

    uiState.setActiveJob(job, 'launching_browser', 'Membuka Brave Browser...');
    logInfo('browser', `${jobHeader} Membuka Brave Browser untuk profil "${validProfile}"...`);

    const launched = await launchPersistentBrowser(profilePath, proxy);
    const created: ShiftBrowserSession = {
      profileName: validProfile,
      context: launched.context,
      page: launched.page,
      fbSessionVerified: false,
      closed: false,
    };
    launched.context.once('close', () => {
      created.closed = true;
    });
    shiftSession = created;
    return created;
  };

  try {
    const jobs = loadJobs(config.paths.jobsFile);
    const nowMs = Date.now();
    const allPendingJobs = jobs.filter((job) => job.status === 'pending');
    const pendingJobs = allPendingJobs.filter((job) => !isJobScheduledInFuture(job, nowMs));
    const futureScheduledCount = allPendingJobs.length - pendingJobs.length;

    wakeCooledAccountsAndLog();
    const initialSelection = ensureActiveOrStandbyProfile();
    const initialAccountsState = loadAccountsState([], { autoWake: false });
    const initialEarliestCooling = getEarliestCoolingWakeAt(initialAccountsState);

    console.log('==============================================================');
    logInfo('run-queue', `[run-queue] Total job di jobs.json  : ${jobs.length}`);
    logInfo('run-queue', `[run-queue] Job siap dijalankan       : ${pendingJobs.length}`);
    if (futureScheduledCount > 0) {
      logInfo(
        'run-queue',
        `[run-queue] Job terjadwal nanti     : ${futureScheduledCount} (menunggu waktu jadwal)`
      );
    }
    logInfo('run-queue', `[run-queue] DRY_RUN                  : ${dryRun}`);
    logInfo(
      'run-queue',
      `[run-queue] Akun Utama Aktif         : ${initialSelection.activeProfile || '(menunggu estafet / belum ada)'}`
    );
    logInfo(
      'run-queue',
      `[run-queue] Batas kuota harian/akun  : ${initialAccountsState.dailyLimitPerAccount} post/hari`
    );
    const delaySummaryText =
      initialAccountsState.minDelaySeconds === 0 && initialAccountsState.maxDelaySeconds === 0
        ? '0 detik (tanpa jeda)'
        : `${initialAccountsState.minDelaySeconds}–${initialAccountsState.maxDelaySeconds} detik`;
    logInfo(
      'run-queue',
      `[run-queue] Jeda manusia antar-grup  : ${delaySummaryText}`
    );
    if (initialAccountsState.relayEnabled) {
      logInfo(
        'run-queue',
        `[run-queue] Mode Estafet             : AKTIF (shift ${initialAccountsState.shiftMaxMinutes} menit / ${initialAccountsState.shiftMaxPosts} grup, istirahat ${initialAccountsState.batchCooldownMinutes} menit/akun)`
      );
    } else {
      logInfo(
        'run-queue',
        `[run-queue] Mode Estafet             : NONAKTIF (istirahat kloter ${initialAccountsState.nonRelayBatchCooldownMinutes} menit tiap ${initialAccountsState.batchSize} posting sukses)`
      );
    }
    console.log('==============================================================');

    if (pendingJobs.length === 0) {
      logInfo('run-queue', '[run-queue] Tidak ada job dengan status "pending". Selesai.');
      return {
        doneCount,
        failedCount,
        dryRunCount,
        skippedQuotaCount,
        skippedBlockedCount,
        skippedNotJoinedCount,
        skippedRestrictedCount,
        failoverCount,
        relayCount,
        allAccountsExhausted,
        stoppedByUser,
        stoppedByMediaErrors,
      };
    }

    if (!initialSelection.activeProfile && !initialEarliestCooling) {
      allAccountsExhausted = true;
      const exhaustedMsg =
        'Seluruh akun cadangan habis (banned/limit). Reset status akun atau aktifkan salah satu akun sebelum menjalankan antrean.';
      logError('failover', `[failover] ${exhaustedMsg}`);
      uiState.setLastError({
        message: exhaustedMsg,
        reason: 'error',
      });
      return {
        doneCount,
        failedCount,
        dryRunCount,
        skippedQuotaCount,
        skippedBlockedCount,
        skippedNotJoinedCount,
        skippedRestrictedCount,
        failoverCount,
        relayCount,
        allAccountsExhausted,
        stoppedByUser,
        stoppedByMediaErrors,
      };
    }

    if (initialSelection.promotedFromStandby) {
      logInfo(
        'failover',
        `[failover] Tidak ada akun aktif sebelumnya -> otomatis mengaktifkan akun cadangan ${initialSelection.activeProfile}`
      );
    }

    const remainingQueue = [...pendingJobs];
    const totalQueued = pendingJobs.length;
    let processedCount = 0;

    while (remainingQueue.length > 0) {
      if (isStopRequested()) {
        stoppedByUser = true;
        logWarn(
          'run-queue',
          '[run-queue] Antrean dihentikan oleh pengguna sebelum memulai job berikutnya.'
        );
        break;
      }

      wakeCooledAccountsAndLog();
      const activeCheck = ensureActiveOrStandbyProfile();
      if (!activeCheck.activeProfile) {
        const currentState = loadAccountsState([], { autoWake: false });
        const earliest = getEarliestCoolingWakeAt(currentState);
        if (earliest) {
          await closeShiftBrowser('semua akun sedang istirahat');
          const waitSec = Math.max(1, Math.ceil((earliest.wakeAtMs - Date.now()) / 1000));
          const wakeClock = formatLocalHm(earliest.wakeAtIso);
          logWarn(
            'estafet',
            `[estafet] Semua akun sedang istirahat, menunggu ${earliest.profileName} bangun pukul ${wakeClock} (${waitSec} detik)...`
          );
          await waitWithCountdown(waitSec, signal, 'Menunggu estafet akun', (remaining, total) => {
            uiState.setCooldown(remaining, total, remainingQueue[0], {
              kind: 'relay_wait',
              message: `Semua akun sedang istirahat · ${earliest.profileName} bangun pukul ${wakeClock}`,
            });
          });
          uiState.clearCooldown();
          if (isStopRequested()) {
            stoppedByUser = true;
            logWarn(
              'run-queue',
              '[run-queue] Antrean dihentikan saat menunggu akun istirahat selesai.'
            );
            break;
          }
          wakeCooledAccountsAndLog();
          continue;
        }

        await closeShiftBrowser('seluruh akun habis');
        allAccountsExhausted = true;
        const exhaustedMsg =
          'Seluruh akun cadangan habis (banned/limit). Antrean dihentikan otomatis.';
        logError('failover', `[failover] ${exhaustedMsg}`);
        uiState.setLastError({
          message: exhaustedMsg,
          reason: 'error',
        });
        break;
      }

      const activeProfile = activeCheck.activeProfile;
      const accountsState = loadAccountsState();
      const job = remainingQueue.shift()!;
      const latestJobs = loadJobsOrEmpty(config.paths.jobsFile);
      const todayDoneCount = countPostsDoneToday(latestJobs, activeProfile);

      if (todayDoneCount >= accountsState.dailyLimitPerAccount) {
        const limitReason = `Kuota harian tercapai (${todayDoneCount}/${accountsState.dailyLimitPerAccount})`;
        await closeShiftBrowser(`${activeProfile} mencapai batas kuota harian`);
        const failover = failoverToNextStandby(activeProfile, 'limit', limitReason);
        skippedQuotaCount++;
        uiState.refreshFromDisk();

        if (failover.nextProfile) {
          failoverCount++;
          sessionSuccessSinceBreak = 0;
          logWarn(
            'failover',
            `[failover] ${activeProfile} terkena limit/banned (${limitReason}) -> otomatis beralih ke ${failover.nextProfile}`
          );
          remainingQueue.unshift(job);
          continue;
        }

        const earliestAfterLimit = getEarliestCoolingWakeAt(failover.state);
        if (earliestAfterLimit) {
          sessionSuccessSinceBreak = 0;
          logWarn(
            'estafet',
            `[estafet] ${activeProfile} mencapai limit (${limitReason}). Menunggu ${earliestAfterLimit.profileName} bangun pukul ${formatLocalHm(earliestAfterLimit.wakeAtIso)}...`
          );
          remainingQueue.unshift(job);
          continue;
        }

        allAccountsExhausted = true;
        const exhaustedMsg = `Seluruh akun cadangan habis setelah ${activeProfile} mencapai limit (${limitReason}). Antrean dihentikan.`;
        logError('failover', `[failover] ${exhaustedMsg}`);
        uiState.setLastError({
          message: exhaustedMsg,
          profileName: activeProfile,
          jobId: job.id,
          reason: 'error',
        });
        break;
      }

      if (hasShiftReachedLimit(accountsState, activeProfile)) {
        await closeShiftBrowser(`${activeProfile} selesai shift estafet`);
        const rotated = rotateRelayAccount(accountsState);
        uiState.refreshFromDisk();
        sessionSuccessSinceBreak = 0;
        if (rotated.nextProfile) {
          relayCount++;
          logInfo(
            'estafet',
            `[estafet] ${activeProfile} selesai shift -> istirahat ${accountsState.batchCooldownMinutes} menit, estafet lanjut ke ${rotated.nextProfile}`
          );
        } else if (rotated.earliestWakeAt) {
          logWarn(
            'estafet',
            `[estafet] ${activeProfile} selesai shift -> istirahat ${accountsState.batchCooldownMinutes} menit. Semua akun sedang istirahat s/d ${formatLocalHm(rotated.earliestWakeAt)}.`
          );
        }
        remainingQueue.unshift(job);
        continue;
      }

      recordShiftPostProgress(activeProfile, { incrementPostCount: false });
      uiState.refreshFromDisk();

      // Assign the job to the current active primary account.
      if (job.profileName !== activeProfile) {
        const nowIso = new Date().toISOString();
        job.profileName = activeProfile;
        job.updatedAt = nowIso;
        updateJobInFile(config.paths.jobsFile, job.id, (target) => {
          target.profileName = activeProfile;
          target.updatedAt = nowIso;
        });
        uiState.refreshFromDisk();
      }

      processedCount++;
      const jobHeader = `[run-queue][${processedCount}/${totalQueued}][${job.id}][${activeProfile}]`;
      const jobActiveStartedAtMs = Date.now();
      console.log('');

      const platform = resolveJobPlatform(job.platform);
      const targetLabel =
        platform === 'threads'
          ? 'Threads'
          : platform === 'instagram_reels'
            ? 'Instagram Reels'
            : `grup ${job.groupUrl ?? ''}`;
      logInfo('run-queue', `${jobHeader} Memulai job (${platform}) untuk ${targetLabel}`);

      let skipLongCooldown = false;
      let didPerformRealJoinClick = false;
      let shouldRequeueForFailover = false;
      let failoverInfo:
        | {
            reason: string;
            errorReason: 'checkpoint' | 'logged_out';
            screenshotPath?: string;
          }
        | null = null;

      try {
        const expectMedia = Boolean(
          job.hasMedia ||
          (Array.isArray(job.mediaFiles) && job.mediaFiles.length > 0) ||
          Boolean(job.imagesDir?.trim())
        );

        validateJobMediaOrThrow({
          imagesDir: job.imagesDir,
          expectMedia,
          jobId: job.id,
          requireVideo: platform === 'instagram_reels',
        });

        const validProfile = validateProfileName(activeProfile);
        const session = await ensureShiftBrowser(validProfile, jobHeader, job);

        if (isStopRequested()) {
          stoppedByUser = true;
          logWarn(
            'run-queue',
            `${jobHeader} Antrean dihentikan oleh pengguna sebelum posting dimulai.`
          );
          break;
        }

        const onStep = (stepInfo: PostStepInfo) => {
          uiState.updateActiveJobStep(
            stepInfo.step,
            stepInfo.label,
            stepInfo.stepIndex,
            stepInfo.totalSteps
          );
          uiState.addLog(
            'INFO',
            'poster',
            `${jobHeader} [${stepInfo.stepIndex}/${stepInfo.totalSteps}] ${stepInfo.label}`
          );
        };

        let result: PostToGroupResult;
        if (platform === 'threads') {
          result = await postToThreads(session.context, session.page, {
            profileName: validProfile,
            caption: job.caption,
            imagesDir: job.imagesDir,
            expectMedia,
            dryRun,
            jobId: job.id,
            logPrefix: `[run-queue][${job.id}][${validProfile}][threads]`,
            onStep,
          });
        } else if (platform === 'instagram_reels') {
          result = await postToInstagramReels(session.context, session.page, {
            profileName: validProfile,
            caption: job.caption,
            imagesDir: job.imagesDir,
            expectMedia: true,
            dryRun,
            jobId: job.id,
            logPrefix: `[run-queue][${job.id}][${validProfile}][ig-reels]`,
            onStep,
          });
        } else {
          const wantAutoJoin = Boolean(
            job.autoJoinIfNotJoined ||
              job.autoJoinIfNeeded ||
              options.autoJoinIfNotJoined ||
              options.autoJoinIfNeeded
          );
          const usedJoins = joinRequestsThisSession.get(validProfile) ?? 0;
          const rawJoinLimit =
            options.maxJoinRequestsPerSession ?? MAX_JOIN_REQUESTS_PER_ACCOUNT_PER_SESSION;
          const hasJoinLimit = Number.isFinite(rawJoinLimit) && rawJoinLimit > 0;
          const effectiveJoinLimit = hasJoinLimit ? Math.floor(rawJoinLimit) : 0;
          const allowAutoJoin = wantAutoJoin && (!hasJoinLimit || usedJoins < effectiveJoinLimit);
          if (wantAutoJoin && !allowAutoJoin) {
            logWarn(
              'run-queue',
              `${jobHeader} Batas maksimal ${effectiveJoinLimit} permintaan gabung/sesi untuk profil "${validProfile}" sudah tercapai. Auto-join dinonaktifkan untuk job ini.`
            );
          }

          result = await postToFacebookGroup(session.context, session.page, {
            profileName: validProfile,
            groupUrl: job.groupUrl ?? '',
            caption: job.caption,
            imagesDir: job.imagesDir,
            expectMedia,
            dryRun,
            autoJoinIfNeeded: allowAutoJoin,
            autoJoinIfNotJoined: allowAutoJoin,
            skipInitialSessionCheck: session.fbSessionVerified,
            onSessionVerified: () => {
              if (shiftSession && shiftSession.profileName === validProfile) {
                shiftSession.fbSessionVerified = true;
              }
            },
            jobId: job.id,
            logPrefix: `[run-queue][${job.id}][${validProfile}]`,
            onStep,
          });

          if (
            (result.status === 'not_joined' && result.joinRequested === true) ||
            (result.status === 'posted' && result.joinedNow === true)
          ) {
            joinRequestsThisSession.set(validProfile, usedJoins + 1);
            didPerformRealJoinClick = true;
          }
        }

        if (result.status === 'account_banned') {
          skipLongCooldown = true;
          shouldRequeueForFailover = true;
          failoverInfo = {
            reason: result.reason,
            errorReason: 'checkpoint',
            screenshotPath: result.screenshotPath,
          };
        } else if (result.status === 'not_joined') {
          consecutiveMediaErrors = 0;
          uiState.clearProfileAuthError(validProfile);
          skipLongCooldown = true;
          skippedNotJoinedCount++;

          const reasonText = result.reason?.trim() || 'Akun belum bergabung di grup ini';
          const nowIso = new Date().toISOString();
          job.status = 'skipped';
          job.errorMessage = reasonText;
          job.skipReason = reasonText;
          job.updatedAt = nowIso;
          delete job.postedAt;

          updateJobInFile(config.paths.jobsFile, job.id, (target) => {
            target.status = 'skipped';
            target.errorMessage = reasonText;
            target.skipReason = reasonText;
            target.updatedAt = nowIso;
            delete target.postedAt;
          });

          if (job.groupUrl) {
            try {
              const membershipStatus =
                result.membershipState === 'pending_approval' || result.joinRequested
                  ? 'pending_approval'
                  : 'not_joined';
              recordGroupMembership(job.groupUrl, validProfile, membershipStatus);
            } catch (syncError) {
              logWarn(
                'run-queue',
                `${jobHeader} Gagal memperbarui groups.json (not_joined): ${syncError instanceof Error ? syncError.message : String(syncError)}`
              );
            }
          }

          uiState.markJobSkipped(job.id, reasonText, reasonText);
          uiState.refreshFromDisk();
          logWarn(
            'run-queue',
            `${jobHeader} Dilewati (${reasonText}). Status job -> "skipped", tidak dihitung kuota harian, lanjut ke job berikutnya.`
          );
        } else if (result.status === 'restricted') {
          consecutiveMediaErrors = 0;
          uiState.clearProfileAuthError(validProfile);
          skipLongCooldown = true;
          skippedRestrictedCount++;

          const nowIso = new Date().toISOString();
          job.status = 'skipped';
          job.errorMessage = result.reason;
          job.skipReason = result.reason;
          job.updatedAt = nowIso;
          delete job.postedAt;

          updateJobInFile(config.paths.jobsFile, job.id, (target) => {
            target.status = 'skipped';
            target.errorMessage = result.reason;
            target.skipReason = result.reason;
            target.updatedAt = nowIso;
            delete target.postedAt;
          });

          if (job.groupUrl) {
            try {
              recordGroupRestricted(job.groupUrl, result.reason);
            } catch (syncError) {
              logWarn(
                'run-queue',
                `${jobHeader} Gagal memperbarui groups.json (restricted): ${syncError instanceof Error ? syncError.message : String(syncError)}`
              );
            }
          }

          uiState.markJobSkipped(job.id, result.reason, result.reason);
          uiState.refreshFromDisk();
          logWarn(
            'run-queue',
            `${jobHeader} Dilewati (${result.reason}). Status job -> "skipped", tidak dihitung kuota harian, lanjut ke job berikutnya.`
          );
        } else {
          consecutiveMediaErrors = 0;
          uiState.clearProfileAuthError(validProfile);

          if (platform === 'facebook_group' && job.groupUrl) {
            try {
              recordGroupMembership(job.groupUrl, validProfile, 'joined');
            } catch (syncError) {
              logWarn(
                'run-queue',
                `${jobHeader} Gagal memperbarui groups.json (joined): ${syncError instanceof Error ? syncError.message : String(syncError)}`
              );
            }
          }

          sessionSuccessSinceBreak++;
          recordShiftPostProgress(activeProfile, { incrementPostCount: true });

          if (result.dryRun) {
            dryRunCount++;
            uiState.markJobSuccess(job.id, {
              dryRun: true,
              postedAt: result.postedAt,
              beforeScreenshotPath: result.beforeScreenshotPath,
              dryRunNote: result.dryRunNote,
            });
            uiState.refreshFromDisk();
            logInfo(
              'run-queue',
              `${jobHeader} DRY_RUN=true selesai${result.dryRunNote ? ` (${result.dryRunNote})` : ''}. Status di jobs.json tetap "pending" agar siap dijalankan saat DRY_RUN=false.`
            );
          } else {
            const nowIso = new Date().toISOString();
            job.status = 'done';
            job.postedAt = result.postedAt;
            job.updatedAt = nowIso;
            delete job.errorMessage;
            delete job.skipReason;
            updateJobInFile(config.paths.jobsFile, job.id, (target) => {
              target.status = 'done';
              target.postedAt = result.postedAt;
              target.updatedAt = nowIso;
              delete target.errorMessage;
              delete target.skipReason;
            });
            doneCount++;
            uiState.markJobSuccess(job.id, {
              dryRun: false,
              postedAt: result.postedAt,
              beforeScreenshotPath: result.beforeScreenshotPath,
              afterScreenshotPath: result.afterScreenshotPath,
            });
            uiState.refreshFromDisk();
            logInfo('run-queue', `${jobHeader} Berhasil! Status di jobs.json diperbarui ke "done".`);
          }
        }
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);

        if (error instanceof AuthSessionError) {
          skipLongCooldown = true;
          shouldRequeueForFailover = true;
          failoverInfo = {
            reason: errorMessage,
            errorReason: error.reason,
            screenshotPath: error.screenshotPath,
          };
        } else {
          const isMediaError = error instanceof MediaMissingError;
          const nowIso = new Date().toISOString();
          job.status = 'failed';
          job.errorMessage = errorMessage;
          job.updatedAt = nowIso;
          delete job.postedAt;
          delete job.skipReason;
          updateJobInFile(config.paths.jobsFile, job.id, (target) => {
            target.status = 'failed';
            target.errorMessage = errorMessage;
            target.updatedAt = nowIso;
            delete target.postedAt;
            delete target.skipReason;
          });
          failedCount++;
          logError('run-queue', `${jobHeader} GAGAL: ${errorMessage}`);

          if (platform === 'facebook_group' && job.groupUrl && !isMediaError) {
            try {
              recordGroupFailed(job.groupUrl, errorMessage);
            } catch (syncError) {
              logWarn(
                'run-queue',
                `${jobHeader} Gagal memperbarui groups.json (failed): ${syncError instanceof Error ? syncError.message : String(syncError)}`
              );
            }
          }

          const errorScreenshot =
            error instanceof PostExecutionError ? error.screenshotPath : undefined;
          const errorScreenshotUrl = errorScreenshot
            ? `/screenshots/${encodeURIComponent(path.basename(errorScreenshot))}`
            : undefined;

          uiState.markJobFailed(job.id, errorMessage, errorScreenshot);
          uiState.refreshFromDisk();
          uiState.setLastError({
            message: errorMessage,
            profileName: activeProfile,
            jobId: job.id,
            reason: 'error',
            screenshotUrl: errorScreenshotUrl,
          });

          if (isMediaError) {
            skipLongCooldown = true;
            consecutiveMediaErrors++;
            if (consecutiveMediaErrors >= MAX_CONSECUTIVE_MEDIA_ERRORS) {
              stoppedByMediaErrors = true;
              const autoStopMsg = `Antrean dihentikan otomatis: ${consecutiveMediaErrors} job beruntun gagal karena media kosong/tidak terbaca.`;
              logError('run-queue', `[run-queue] ${autoStopMsg}`);
              uiState.setLastError({
                message: autoStopMsg,
                profileName: activeProfile,
                jobId: job.id,
                reason: 'error',
              });
            }
          } else {
            consecutiveMediaErrors = 0;
          }

          if (isBrowserFatalError(error) || isShiftSessionClosed()) {
            logWarn(
              'browser',
              `${jobHeader} Error fatal browser terdeteksi (${errorMessage}). Mereset session Brave untuk dibuka ulang pada job berikutnya.`
            );
            await closeShiftBrowser('error fatal browser (Target closed / crash)');
          }
        }
      } finally {
        uiState.clearActiveJob();
      }

      const jobActiveDurationSec = (Date.now() - jobActiveStartedAtMs) / 1_000;
      const logJobPerf = (pauseSec: number) => {
        logInfo(
          'run-queue',
          `${jobHeader} Durasi aktif: ${jobActiveDurationSec.toFixed(1)}s | Jeda: ${pauseSec}s`
        );
      };

      if (stoppedByMediaErrors) {
        logJobPerf(0);
        break;
      }

      if (shouldRequeueForFailover && failoverInfo) {
        logJobPerf(0);
        await closeShiftBrowser(`${activeProfile} terkena ${failoverInfo.errorReason}`);
        skippedBlockedCount++;
        const failover = failoverToNextStandby(activeProfile, 'banned', failoverInfo.reason);
        const nowIso = new Date().toISOString();
        const reassignedProfile = failover.nextProfile ?? activeProfile;

        job.status = 'pending';
        job.profileName = reassignedProfile;
        job.updatedAt = nowIso;
        delete job.errorMessage;
        delete job.skipReason;
        delete job.postedAt;

        updateJobInFile(config.paths.jobsFile, job.id, (target) => {
          target.status = 'pending';
          target.profileName = reassignedProfile;
          target.updatedAt = nowIso;
          delete target.errorMessage;
          delete target.skipReason;
          delete target.postedAt;
        });

        uiState.clearJobOverlay(job.id);
        uiState.markProfileAuthError(activeProfile, failoverInfo.errorReason, failoverInfo.reason);
        uiState.refreshFromDisk();

        const errorScreenshotUrl = failoverInfo.screenshotPath
          ? `/screenshots/${encodeURIComponent(path.basename(failoverInfo.screenshotPath))}`
          : undefined;

        if (failover.nextProfile) {
          failoverCount++;
          sessionSuccessSinceBreak = 0;
          logWarn(
            'failover',
            `[failover] ${activeProfile} terkena limit/banned (${failoverInfo.reason}) -> otomatis beralih ke ${failover.nextProfile}`
          );
          remainingQueue.unshift(job);
          processedCount = Math.max(0, processedCount - 1);
          continue;
        }

        const earliestAfterBan = getEarliestCoolingWakeAt(failover.state);
        if (earliestAfterBan) {
          sessionSuccessSinceBreak = 0;
          logWarn(
            'estafet',
            `[estafet] ${activeProfile} terkena limit/banned (${failoverInfo.reason}). Menunggu ${earliestAfterBan.profileName} bangun pukul ${formatLocalHm(earliestAfterBan.wakeAtIso)}...`
          );
          remainingQueue.unshift(job);
          processedCount = Math.max(0, processedCount - 1);
          continue;
        }

        allAccountsExhausted = true;
        const exhaustedMsg = `Seluruh akun cadangan habis. Terakhir ${activeProfile}: ${failoverInfo.reason}`;
        logError('failover', `[failover] ${exhaustedMsg}`);
        uiState.setLastError({
          message: exhaustedMsg,
          profileName: activeProfile,
          jobId: job.id,
          reason: failoverInfo.errorReason,
          screenshotUrl: errorScreenshotUrl,
        });
        break;
      }

      if (isStopRequested()) {
        logJobPerf(0);
        stoppedByUser = true;
        logWarn('run-queue', '[run-queue] Antrean dihentikan setelah menyelesaikan job saat ini.');
        break;
      }

      if (remainingQueue.length === 0) {
        logJobPerf(0);
        continue;
      }

      const nextJob = remainingQueue[0];
      type PlannedCooldown =
        | { kind: 'none'; waitSec: 0 }
        | { kind: 'limit_switch'; waitSec: 0 }
        | { kind: 'relay_rotate'; waitSec: 0 }
        | { kind: 'relay_wait'; waitSec: number; wakeClock: string; cooldownMinutes: number }
        | { kind: 'batch_cooldown'; waitSec: number; breakMsg: string }
        | { kind: 'human_delay'; waitSec: number };

      let plannedCooldown: PlannedCooldown = { kind: 'none', waitSec: 0 };

      if (!dryRun && !skipLongCooldown) {
        const latestAccountsState = loadAccountsState();
        const postTodayAfter = countPostsDoneToday(
          loadJobsOrEmpty(config.paths.jobsFile),
          activeProfile
        );

        // If the active account just hit its daily limit, skip the sleep and let the next iteration failover right away.
        if (postTodayAfter >= latestAccountsState.dailyLimitPerAccount) {
          plannedCooldown = { kind: 'limit_switch', waitSec: 0 };
        } else if (latestAccountsState.relayEnabled) {
          if (hasShiftReachedLimit(latestAccountsState, activeProfile)) {
            await closeShiftBrowser(`${activeProfile} selesai shift estafet`);
            const rotated = rotateRelayAccount(latestAccountsState);
            uiState.refreshFromDisk();
            sessionSuccessSinceBreak = 0;

            if (rotated.nextProfile) {
              relayCount++;
              logInfo(
                'estafet',
                `[estafet] ${activeProfile} selesai shift -> istirahat ${latestAccountsState.batchCooldownMinutes} menit, estafet lanjut ke ${rotated.nextProfile}`
              );
              plannedCooldown = { kind: 'relay_rotate', waitSec: 0 };
            } else if (rotated.earliestWakeAt) {
              const waitSec = Math.max(
                1,
                Math.ceil((new Date(rotated.earliestWakeAt).getTime() - Date.now()) / 1000)
              );
              const wakeClock = formatLocalHm(rotated.earliestWakeAt);
              plannedCooldown = {
                kind: 'relay_wait',
                waitSec,
                wakeClock,
                cooldownMinutes: latestAccountsState.batchCooldownMinutes,
              };
            }
          } else {
            const minSec = Math.max(0, latestAccountsState.minDelaySeconds);
            const maxSec = Math.max(minSec, latestAccountsState.maxDelaySeconds);
            if (!(minSec === 0 && maxSec === 0)) {
              const delaySec = randomInt(minSec, maxSec);
              if (delaySec > 0) {
                plannedCooldown = { kind: 'human_delay', waitSec: delaySec };
              }
            }
          }
        } else {
          const nonRelayCooldownMinutes = latestAccountsState.nonRelayBatchCooldownMinutes;
          const shouldTakeBatchBreak =
            latestAccountsState.batchSize > 0 &&
            nonRelayCooldownMinutes > 0 &&
            sessionSuccessSinceBreak > 0 &&
            sessionSuccessSinceBreak % latestAccountsState.batchSize === 0;

          if (shouldTakeBatchBreak) {
            const cooldownSec = nonRelayCooldownMinutes * 60;
            const breakMsg = `Istirahat kloter (${sessionSuccessSinceBreak} posting sukses) · jeda ${nonRelayCooldownMinutes} menit`;
            plannedCooldown = { kind: 'batch_cooldown', waitSec: cooldownSec, breakMsg };
          } else {
            const minSec = Math.max(0, latestAccountsState.minDelaySeconds);
            const maxSec = Math.max(minSec, latestAccountsState.maxDelaySeconds);
            if (!(minSec === 0 && maxSec === 0)) {
              const delaySec = randomInt(minSec, maxSec);
              if (delaySec > 0) {
                plannedCooldown = { kind: 'human_delay', waitSec: delaySec };
              }
            }
          }
        }
      }

      const shouldRunJoinPause =
        didPerformRealJoinClick &&
        plannedCooldown.waitSec < 8 &&
        plannedCooldown.kind !== 'limit_switch' &&
        plannedCooldown.kind !== 'relay_rotate';

      const joinPauseMs = shouldRunJoinPause ? randomInt(3_000, 5_000) : 0;
      const joinPauseSec = joinPauseMs > 0 ? Math.ceil(joinPauseMs / 1_000) : 0;
      const totalPlannedPauseSec = plannedCooldown.waitSec + joinPauseSec;

      logJobPerf(totalPlannedPauseSec);

      if (didPerformRealJoinClick && !shouldRunJoinPause && plannedCooldown.waitSec >= 8) {
        logInfo(
          'cooldown',
          `[run-queue] Jeda ekstra pasca-Join dilewati karena sudah tercakup jeda berikutnya (${plannedCooldown.waitSec}s >= 8s).`
        );
      }

      if (shouldRunJoinPause) {
        logInfo(
          'cooldown',
          `[run-queue] Jeda anti-rate-limit setelah klik Join (${joinPauseMs}ms) sebelum membuka grup berikutnya (${nextJob.id})...`
        );
        uiState.setCooldown(joinPauseSec, joinPauseSec, nextJob, {
          kind: 'delay',
          message: `Jeda stabilisasi setelah klik Join (${joinPauseMs}ms)`,
        });
        await sleepAbortable(joinPauseMs, signal);
        uiState.clearCooldown();

        if (isStopRequested()) {
          stoppedByUser = true;
          logWarn(
            'run-queue',
            '[run-queue] Antrean dihentikan saat jeda stabilisasi setelah klik Join.'
          );
          break;
        }
      }

      if (plannedCooldown.kind === 'limit_switch') {
        await closeShiftBrowser(`${activeProfile} mencapai batas kuota harian`);
        continue;
      }

      if (plannedCooldown.kind === 'relay_rotate') {
        continue;
      }

      if (plannedCooldown.kind === 'relay_wait') {
        logWarn(
          'estafet',
          `[estafet] ${activeProfile} selesai shift -> istirahat ${plannedCooldown.cooldownMinutes} menit. Semua akun istirahat, menunggu bangun pukul ${plannedCooldown.wakeClock}...`
        );
        await waitWithCountdown(
          plannedCooldown.waitSec,
          signal,
          'Menunggu estafet akun',
          (remaining, total) => {
            uiState.setCooldown(remaining, total, nextJob, {
              kind: 'relay_wait',
              message: `Semua akun istirahat · lanjut pukul ${plannedCooldown.wakeClock}`,
            });
          }
        );
        uiState.clearCooldown();
        if (!isStopRequested()) {
          wakeCooledAccountsAndLog();
        }
        continue;
      }

      if (plannedCooldown.kind === 'batch_cooldown') {
        logInfo('cooldown', `[batch-cooldown] ${plannedCooldown.breakMsg}...`);
        await waitWithCountdown(
          plannedCooldown.waitSec,
          signal,
          'Istirahat kloter',
          (remaining, total) => {
            uiState.setCooldown(remaining, total, nextJob, {
              kind: 'batch_cooldown',
              message: plannedCooldown.breakMsg,
            });
          }
        );
        uiState.clearCooldown();
      } else if (plannedCooldown.kind === 'human_delay') {
        logInfo(
          'cooldown',
          `[run-queue] Jeda manusia ${plannedCooldown.waitSec} detik sebelum memproses ${nextJob.id} (${activeProfile})...`
        );
        await waitWithCountdown(
          plannedCooldown.waitSec,
          signal,
          'Jeda manusia',
          (remaining, total) => {
            uiState.setCooldown(remaining, total, nextJob, { kind: 'delay' });
          }
        );
        uiState.clearCooldown();
      }
    }

    if (isStopRequested() && !stoppedByUser) {
      stoppedByUser = true;
    }

    console.log('');
    console.log('==============================================================');
    logInfo('run-queue', '[run-queue] Ringkasan eksekusi:');
    logInfo('run-queue', `  - Done                  : ${doneCount}`);
    logInfo('run-queue', `  - Failed                : ${failedCount}`);
    if (dryRunCount > 0) {
      logInfo('run-queue', `  - Dry Run               : ${dryRunCount} (status tetap "pending")`);
    }
    if (relayCount > 0) {
      logInfo('run-queue', `  - Estafet Shift         : ${relayCount}x pergantian shift`);
    }
    if (failoverCount > 0) {
      logInfo('run-queue', `  - Auto-Failover         : ${failoverCount}x pergantian akun`);
    }
    if (skippedQuotaCount > 0) {
      logInfo(
        'run-queue',
        `  - Skipped (kuota)       : ${skippedQuotaCount} (failover / status tetap "pending")`
      );
    }
    if (skippedBlockedCount > 0) {
      logInfo(
        'run-queue',
        `  - Banned/Checkpoint     : ${skippedBlockedCount} (dialihkan ke cadangan)`
      );
    }
    if (skippedNotJoinedCount > 0) {
      logInfo(
        'run-queue',
        `  - Skipped (belum join)  : ${skippedNotJoinedCount} (status diperbarui ke "skipped")`
      );
    }
    if (skippedRestrictedCount > 0) {
      logInfo(
        'run-queue',
        `  - Skipped (dibatasi)    : ${skippedRestrictedCount} (status diperbarui ke "skipped")`
      );
    }
    if (stoppedByMediaErrors) {
      logError(
        'run-queue',
        `  - Auto-Stop (media)     : Dihentikan setelah ${MAX_CONSECUTIVE_MEDIA_ERRORS}x gagal media beruntun`
      );
    }
    console.log('==============================================================');

    return {
      doneCount,
      failedCount,
      dryRunCount,
      skippedQuotaCount,
      skippedBlockedCount,
      skippedNotJoinedCount,
      skippedRestrictedCount,
      failoverCount,
      relayCount,
      allAccountsExhausted,
      stoppedByUser,
      stoppedByMediaErrors,
    };
  } finally {
    await closeShiftBrowser(stoppedByUser ? 'dihentikan pengguna' : 'antrean selesai');
    uiState.clearActiveJob();
    uiState.clearCooldown();
    uiState.setRunning(false);

    if (stoppedByUser) {
      uiState.setPhase('PAUSED');
    } else if (allAccountsExhausted || failedCount > 0) {
      uiState.setPhase('ERROR');
    } else {
      uiState.setPhase('IDLE');
    }

    uiState.refreshFromDisk();
  }
}

async function runCli(): Promise<void> {
  const abortController = new AbortController();
  let stopRequested = false;

  const onSigInt = () => {
    if (!stopRequested) {
      stopRequested = true;
      abortController.abort();
      console.log(
        '\n[run-queue] SIGINT diterima. Menghentikan antrean dengan rapi setelah langkah saat ini...'
      );
    }
  };
  process.on('SIGINT', onSigInt);

  try {
    const summary = await runQueue({
      signal: abortController.signal,
      isStopRequested: () => stopRequested,
    });
    if (summary.failedCount > 0 || summary.allAccountsExhausted) {
      process.exitCode = 1;
    }
  } finally {
    process.removeListener('SIGINT', onSigInt);
  }
}

const isDirectRun =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();

if (isDirectRun) {
  runCli().catch((error) => {
    console.error('[run-queue] ERROR:', error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
