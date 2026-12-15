import fs from 'node:fs';
import path from 'node:path';
import { config, PROJECT_ROOT } from './config';
import { loadJobsOrEmpty, saveJobs, type QueueJob } from './queue-store';

export interface CleanupSummary {
  removedJobs: number;
  removedUploadDirs: number;
  removedScreenshots: number;
}

export interface CleanupOptions {
  activeJobId?: string | null;
  now?: Date;
  jobsFile?: string;
  uploadsDir?: string;
  screenshotsDir?: string;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const SCREENSHOT_EXT_REGEX = /\.(png|jpe?g|webp|gif)$/i;

function sanitizeTagPart(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function safeResolveInside(rootDir: string, childName: string): string | null {
  const cleanChild = childName.trim();
  if (!cleanChild) {
    return null;
  }
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, cleanChild);
  if (resolvedTarget === resolvedRoot || !resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`)) {
    return null;
  }
  return resolvedTarget;
}

function parseTimestampMs(raw?: string): number | null {
  if (!raw || !raw.trim()) {
    return null;
  }
  const ms = new Date(raw).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function getLatestDirectoryMtimeMs(dirPath: string): number | null {
  try {
    const dirStat = fs.statSync(dirPath);
    if (!dirStat.isDirectory()) {
      return null;
    }
    let latestMs = dirStat.mtimeMs;
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const childPath = path.join(dirPath, entry.name);
      try {
        const childStat = fs.statSync(childPath);
        if (childStat.mtimeMs > latestMs) {
          latestMs = childStat.mtimeMs;
        }
      } catch {
        // Ignore unreadable child entry.
      }
    }
    return latestMs;
  } catch {
    return null;
  }
}

function getJobTimestampMs(job: QueueJob, uploadsRoot: string): number | null {
  const explicitMs =
    parseTimestampMs(job.postedAt) ??
    parseTimestampMs(job.updatedAt) ??
    parseTimestampMs(job.createdAt);
  if (explicitMs !== null) {
    return explicitMs;
  }

  const jobUploadDir = safeResolveInside(uploadsRoot, job.id);
  if (jobUploadDir && fs.existsSync(jobUploadDir)) {
    return getLatestDirectoryMtimeMs(jobUploadDir);
  }

  return null;
}

function buildProtectedJobFragment(jobId: string): string {
  return `-${sanitizeTagPart(jobId)}-`;
}

/**
 * Clean up old completed/skipped jobs, their upload directories, orphaned upload directories,
 * and expired screenshots. Pending, in_progress, and failed jobs are never removed.
 */
export function cleanupOldArtifacts(
  retentionDays = 7,
  options: CleanupOptions = {}
): CleanupSummary {
  if (typeof retentionDays !== 'number' || !Number.isFinite(retentionDays) || retentionDays < 0) {
    throw new Error(`Parameter retentionDays harus berupa angka >= 0 (diterima: ${retentionDays}).`);
  }

  const jobsFile = options.jobsFile ?? config.paths.jobsFile;
  const uploadsRoot = path.resolve(options.uploadsDir ?? config.paths.uploadsDir);
  const screenshotsDir = path.resolve(options.screenshotsDir ?? config.paths.screenshotsDir);
  const activeJobId = options.activeJobId?.trim() || null;
  const nowMs = (options.now ?? new Date()).getTime();

  const cutoffMs = nowMs - retentionDays * MS_PER_DAY;
  const orphanCutoffMs = nowMs - MS_PER_DAY;

  // 1. Clean old done/skipped jobs from jobs.json
  const jobs = loadJobsOrEmpty(jobsFile);
  const remainingJobs: QueueJob[] = [];
  const removedJobsList: QueueJob[] = [];

  for (const job of jobs) {
    const rawStatus = job.status as string;
    const isProtectedStatus =
      rawStatus === 'pending' || rawStatus === 'in_progress' || rawStatus === 'failed';
    const isEligibleStatus = rawStatus === 'done' || rawStatus === 'skipped';

    if (isProtectedStatus || !isEligibleStatus || (activeJobId && job.id === activeJobId)) {
      remainingJobs.push(job);
      continue;
    }

    if (retentionDays === 0) {
      removedJobsList.push(job);
      continue;
    }

    const tsMs = getJobTimestampMs(job, uploadsRoot);
    if (tsMs !== null && tsMs < cutoffMs) {
      removedJobsList.push(job);
    } else {
      remainingJobs.push(job);
    }
  }

  if (removedJobsList.length > 0) {
    saveJobs(jobsFile, remainingJobs);
  }

  // 2. Clean uploads/<jobId> for removed jobs + orphaned upload directories older than 1 day
  let removedUploadDirs = 0;
  const removedDirNames = new Set<string>();

  for (const removedJob of removedJobsList) {
    const targetDir = safeResolveInside(uploadsRoot, removedJob.id);
    if (targetDir && fs.existsSync(targetDir)) {
      fs.rmSync(targetDir, { recursive: true, force: true });
      removedUploadDirs++;
      removedDirNames.add(removedJob.id);
    }
  }

  const keptDirNames = new Set<string>(remainingJobs.map((job) => job.id));
  if (activeJobId) {
    keptDirNames.add(activeJobId);
  }
  for (const job of remainingJobs) {
    if (!job.imagesDir) {
      continue;
    }
    const resolvedImagesDir = path.resolve(PROJECT_ROOT, job.imagesDir);
    if (path.dirname(resolvedImagesDir) === uploadsRoot) {
      keptDirNames.add(path.basename(resolvedImagesDir));
    }
  }

  if (fs.existsSync(uploadsRoot)) {
    const uploadEntries = fs.readdirSync(uploadsRoot, { withFileTypes: true });
    for (const entry of uploadEntries) {
      if (!entry.isDirectory()) {
        continue;
      }
      if (keptDirNames.has(entry.name) || removedDirNames.has(entry.name)) {
        continue;
      }
      const dirPath = safeResolveInside(uploadsRoot, entry.name);
      if (!dirPath) {
        continue;
      }
      const latestMtimeMs = getLatestDirectoryMtimeMs(dirPath);
      if (latestMtimeMs !== null && latestMtimeMs < orphanCutoffMs) {
        fs.rmSync(dirPath, { recursive: true, force: true });
        removedUploadDirs++;
      }
    }
  }

  // 3. Clean old screenshots
  let removedScreenshots = 0;
  if (fs.existsSync(screenshotsDir)) {
    const protectedFragments: string[] = [];
    if (retentionDays === 0) {
      for (const job of remainingJobs) {
        protectedFragments.push(buildProtectedJobFragment(job.id));
      }
    }
    if (activeJobId) {
      const activeFragment = buildProtectedJobFragment(activeJobId);
      if (!protectedFragments.includes(activeFragment)) {
        protectedFragments.push(activeFragment);
      }
    }

    const screenshotEntries = fs.readdirSync(screenshotsDir, { withFileTypes: true });
    for (const entry of screenshotEntries) {
      if (!entry.isFile() || !SCREENSHOT_EXT_REGEX.test(entry.name)) {
        continue;
      }
      const filePath = safeResolveInside(screenshotsDir, entry.name);
      if (!filePath) {
        continue;
      }

      if (protectedFragments.some((fragment) => entry.name.includes(fragment))) {
        continue;
      }

      try {
        const stat = fs.statSync(filePath);
        if (retentionDays === 0 || stat.mtimeMs < cutoffMs) {
          fs.unlinkSync(filePath);
          removedScreenshots++;
        }
      } catch {
        // Ignore files that disappeared or cannot be unlinked.
      }
    }
  }

  return {
    removedJobs: removedJobsList.length,
    removedUploadDirs,
    removedScreenshots,
  };
}
