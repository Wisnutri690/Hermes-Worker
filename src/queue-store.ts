import fs from 'node:fs';
import path from 'node:path';

export type JobStatus = 'pending' | 'done' | 'failed' | 'skipped';
export type JobPlatform = 'facebook_group' | 'threads' | 'instagram_reels';

export const VALID_PLATFORMS = new Set<JobPlatform>([
  'facebook_group',
  'threads',
  'instagram_reels',
]);

export interface QueueJob {
  id: string;
  platform?: JobPlatform;
  profileName: string;
  groupUrl?: string;
  caption: string;
  imagesDir: string;
  hasMedia?: boolean;
  mediaFiles?: string[];
  status: JobStatus;
  scheduledAt?: string;
  autoJoinIfNeeded?: boolean;
  autoJoinIfNotJoined?: boolean;
  postedAt?: string;
  createdAt?: string;
  updatedAt?: string;
  errorMessage?: string;
  skipReason?: string;
}

const VALID_STATUSES = new Set<JobStatus>(['pending', 'done', 'failed', 'skipped']);

/**
 * Resolve and validate a job platform string, defaulting to "facebook_group"
 * when omitted for backwards compatibility with legacy jobs.
 */
export function resolveJobPlatform(platform?: string): JobPlatform {
  const trimmed = typeof platform === 'string' ? platform.trim() : '';
  if (!trimmed) {
    return 'facebook_group';
  }
  if (!VALID_PLATFORMS.has(trimmed as JobPlatform)) {
    throw new Error(
      `Platform tidak valid "${trimmed}". Gunakan "facebook_group", "threads", atau "instagram_reels".`
    );
  }
  return trimmed as JobPlatform;
}

/**
 * Check whether a job has a scheduledAt timestamp strictly in the future.
 */
export function isJobScheduledInFuture(
  job: Pick<QueueJob, 'scheduledAt'>,
  nowMs = Date.now()
): boolean {
  if (!job.scheduledAt || !job.scheduledAt.trim()) {
    return false;
  }
  const scheduledMs = new Date(job.scheduledAt).getTime();
  return Number.isFinite(scheduledMs) && scheduledMs > nowMs;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Format a Date into a local YYYY-MM-DD key so daily quotas align with local calendar days.
 */
export function getLocalDateKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Count how many jobs for the given profile already finished ("done") on the current local day.
 */
export function countPostsDoneToday(jobs: QueueJob[], profileName: string, now = new Date()): number {
  const todayKey = getLocalDateKey(now);
  let count = 0;

  for (const job of jobs) {
    if (job.status !== 'done' || job.profileName !== profileName || !job.postedAt) {
      continue;
    }
    const postedDate = new Date(job.postedAt);
    if (Number.isNaN(postedDate.getTime())) {
      continue;
    }
    if (getLocalDateKey(postedDate) === todayKey) {
      count++;
    }
  }

  return count;
}

/**
 * Reorder pending jobs in round-robin order across profiles so accounts take turns
 * instead of posting consecutively when multiple accounts have pending jobs.
 */
export function buildRoundRobinQueue(pendingJobs: QueueJob[]): QueueJob[] {
  const buckets = new Map<string, QueueJob[]>();

  for (const job of pendingJobs) {
    const bucket = buckets.get(job.profileName);
    if (bucket) {
      bucket.push(job);
    } else {
      buckets.set(job.profileName, [job]);
    }
  }

  const rotated: QueueJob[] = [];
  let lastProfile: string | null = null;

  while (rotated.length < pendingJobs.length) {
    let bestProfile: string | null = null;
    let bestBucket: QueueJob[] | null = null;

    // Pick the remaining profile with the highest backlog that differs from lastProfile
    // so uneven multi-account queues avoid avoidable consecutive runs.
    for (const [profileName, bucket] of buckets.entries()) {
      if (bucket.length === 0 || profileName === lastProfile) {
        continue;
      }
      if (!bestBucket || bucket.length > bestBucket.length) {
        bestProfile = profileName;
        bestBucket = bucket;
      }
    }

    // Fallback when only one profile remains in the queue.
    if (!bestBucket) {
      for (const [profileName, bucket] of buckets.entries()) {
        if (bucket.length > 0) {
          bestProfile = profileName;
          bestBucket = bucket;
          break;
        }
      }
    }

    if (!bestBucket || bestProfile === null) {
      break;
    }

    const nextJob = bestBucket.shift();
    if (nextJob) {
      rotated.push(nextJob);
      lastProfile = bestProfile;
    }
  }

  return rotated;
}

/**
 * Load and validate the local job queue from jobs.json.
 */
export function loadJobs(filePath: string): QueueJob[] {
  if (!fs.existsSync(filePath)) {
    throw new Error(
      `File antrean tidak ditemukan: ${filePath}. ` +
        'Silakan salin jobs.example.json menjadi jobs.json terlebih dahulu.'
    );
  }

  const raw = fs.readFileSync(filePath, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Gagal mem-parsing JSON di ${filePath}: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  if (!Array.isArray(parsed)) {
    throw new Error(`Format ${filePath} harus berupa array JSON berisi daftar job.`);
  }

  const seenIds = new Set<string>();
  const jobs: QueueJob[] = [];

  for (let i = 0; i < parsed.length; i++) {
    const item = parsed[i];
    if (!isRecord(item)) {
      throw new Error(`Item job index ${i} di ${filePath} harus berupa object.`);
    }

    if (typeof item.id !== 'string' || !item.id.trim()) {
      throw new Error(`Item job index ${i} tidak memiliki "id" string yang valid.`);
    }
    const id = item.id.trim();
    if (seenIds.has(id)) {
      throw new Error(`Duplikat id job ditemukan di ${filePath}: "${id}".`);
    }
    seenIds.add(id);

    if (item.platform !== undefined && typeof item.platform !== 'string') {
      throw new Error(`Job "${id}" harus memiliki "platform" bertipe string.`);
    }
    let platform: JobPlatform;
    try {
      platform = resolveJobPlatform(typeof item.platform === 'string' ? item.platform : undefined);
    } catch (error) {
      throw new Error(`Job "${id}": ${error instanceof Error ? error.message : String(error)}`);
    }

    if (typeof item.profileName !== 'string' || !item.profileName.trim()) {
      throw new Error(`Job "${id}" tidak memiliki "profileName" string yang valid.`);
    }

    let groupUrl: string | undefined;
    if (platform === 'facebook_group') {
      if (typeof item.groupUrl !== 'string' || !item.groupUrl.trim()) {
        throw new Error(`Job "${id}" tidak memiliki "groupUrl" string yang valid.`);
      }
      groupUrl = item.groupUrl.trim();
    } else if (item.groupUrl !== undefined) {
      if (typeof item.groupUrl !== 'string') {
        throw new Error(`Job "${id}" memiliki "groupUrl" yang bukan string.`);
      }
      const trimmedGroupUrl = item.groupUrl.trim();
      if (trimmedGroupUrl) {
        groupUrl = trimmedGroupUrl;
      }
    }

    if (typeof item.caption !== 'string') {
      throw new Error(`Job "${id}" harus memiliki "caption" bertipe string.`);
    }

    if (typeof item.imagesDir !== 'string') {
      throw new Error(
        `Job "${id}" harus memiliki "imagesDir" bertipe string (gunakan "" jika tanpa foto).`
      );
    }

    if (typeof item.status !== 'string' || !VALID_STATUSES.has(item.status as JobStatus)) {
      throw new Error(
        `Job "${id}" memiliki status tidak valid "${String(item.status)}". Gunakan "pending", "done", "failed", atau "skipped".`
      );
    }

    let scheduledAt: string | undefined;
    if (item.scheduledAt !== undefined) {
      if (typeof item.scheduledAt !== 'string') {
        throw new Error(`Job "${id}" harus memiliki "scheduledAt" bertipe string.`);
      }
      const trimmedScheduled = item.scheduledAt.trim();
      if (trimmedScheduled) {
        const ms = new Date(trimmedScheduled).getTime();
        if (!Number.isFinite(ms)) {
          throw new Error(`Job "${id}" memiliki "scheduledAt" tidak valid: "${trimmedScheduled}".`);
        }
        scheduledAt = trimmedScheduled;
      }
    }

    const job: QueueJob = {
      id,
      platform,
      profileName: item.profileName.trim(),
      ...(groupUrl !== undefined ? { groupUrl } : {}),
      caption: item.caption,
      imagesDir: item.imagesDir.trim(),
      status: item.status as JobStatus,
      ...(scheduledAt !== undefined ? { scheduledAt } : {}),
    };

    if (typeof item.autoJoinIfNeeded === 'boolean') {
      job.autoJoinIfNeeded = item.autoJoinIfNeeded;
    }
    if (typeof item.autoJoinIfNotJoined === 'boolean') {
      job.autoJoinIfNotJoined = item.autoJoinIfNotJoined;
    }
    if (typeof item.hasMedia === 'boolean') {
      job.hasMedia = item.hasMedia;
    }
    if (Array.isArray(item.mediaFiles)) {
      const cleanedMediaFiles = item.mediaFiles
        .filter((entry): entry is string => typeof entry === 'string')
        .map((entry) => entry.trim())
        .filter(Boolean);
      if (cleanedMediaFiles.length > 0) {
        job.mediaFiles = cleanedMediaFiles;
      }
    }
    if (typeof item.postedAt === 'string' && item.postedAt.trim()) {
      job.postedAt = item.postedAt;
    }
    if (typeof item.createdAt === 'string' && item.createdAt.trim()) {
      job.createdAt = item.createdAt;
    }
    if (typeof item.updatedAt === 'string' && item.updatedAt.trim()) {
      job.updatedAt = item.updatedAt;
    }
    if (typeof item.errorMessage === 'string' && item.errorMessage.trim()) {
      job.errorMessage = item.errorMessage;
    }
    if (typeof item.skipReason === 'string' && item.skipReason.trim()) {
      job.skipReason = item.skipReason;
    }

    jobs.push(job);
  }

  return jobs;
}

/**
 * Persist jobs.json atomically after each job so progress is never lost on interruption.
 */
export function saveJobs(filePath: string, jobs: QueueJob[]): void {
  const payload = JSON.stringify(jobs, null, 2) + '\n';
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

/**
 * Load jobs from disk, returning an empty array when jobs.json does not exist yet.
 */
export function loadJobsOrEmpty(filePath: string): QueueJob[] {
  if (!fs.existsSync(filePath)) {
    return [];
  }
  return loadJobs(filePath);
}

/**
 * Generate the next unique sequential job ID (e.g., job-3, job-4) that does not
 * collide with existing jobs or existing folders inside uploadsDir.
 */
export function generateNextJobId(jobs: QueueJob[], uploadsDir?: string): string {
  const existingIds = new Set(jobs.map((job) => job.id));
  let maxNum = 0;

  for (const job of jobs) {
    const match = /^job-(\d+)$/i.exec(job.id.trim());
    if (match) {
      const parsed = Number.parseInt(match[1], 10);
      if (Number.isFinite(parsed) && parsed > maxNum) {
        maxNum = parsed;
      }
    }
  }

  let candidateNum = maxNum + 1;
  while (true) {
    const candidate = `job-${candidateNum}`;
    const hasUploadDir = uploadsDir ? fs.existsSync(path.join(uploadsDir, candidate)) : false;
    if (!existingIds.has(candidate) && !hasUploadDir) {
      return candidate;
    }
    candidateNum++;
  }
}

/**
 * Append a new job to jobs.json and persist atomically.
 */
export function addJob(filePath: string, job: QueueJob): QueueJob[] {
  const jobs = loadJobsOrEmpty(filePath);
  if (jobs.some((existing) => existing.id === job.id)) {
    throw new Error(`Duplikat id job ditemukan: "${job.id}".`);
  }
  jobs.push(job);
  saveJobs(filePath, jobs);
  return jobs;
}

/**
 * Append multiple new jobs to jobs.json in one atomic write.
 */
export function addJobs(filePath: string, newJobs: QueueJob[]): QueueJob[] {
  if (newJobs.length === 0) {
    return loadJobsOrEmpty(filePath);
  }
  const jobs = loadJobsOrEmpty(filePath);
  const existingIds = new Set(jobs.map((existing) => existing.id));
  for (const job of newJobs) {
    if (existingIds.has(job.id)) {
      throw new Error(`Duplikat id job ditemukan: "${job.id}".`);
    }
    existingIds.add(job.id);
    jobs.push(job);
  }
  saveJobs(filePath, jobs);
  return jobs;
}

/**
 * Reset an existing job back to "pending" status and clear execution metadata.
 */
export function resetJobToPending(filePath: string, jobId: string): QueueJob | null {
  const jobs = loadJobsOrEmpty(filePath);
  const target = jobs.find((job) => job.id === jobId);
  if (!target) {
    return null;
  }

  target.status = 'pending';
  target.updatedAt = new Date().toISOString();
  delete target.errorMessage;
  delete target.skipReason;
  delete target.postedAt;
  saveJobs(filePath, jobs);
  return target;
}

/**
 * Remove a job by ID from jobs.json and persist atomically.
 */
export function deleteJobById(filePath: string, jobId: string): QueueJob | null {
  const jobs = loadJobsOrEmpty(filePath);
  const idx = jobs.findIndex((job) => job.id === jobId);
  if (idx === -1) {
    return null;
  }

  const [removed] = jobs.splice(idx, 1);
  saveJobs(filePath, jobs);
  return removed;
}

/**
 * Safely update a single job on disk by reloading jobs.json first so concurrent
 * additions or deletions via the Web UI are preserved.
 */
export function updateJobInFile(
  filePath: string,
  jobId: string,
  updater: (job: QueueJob) => void
): QueueJob | null {
  const jobs = loadJobsOrEmpty(filePath);
  const target = jobs.find((job) => job.id === jobId);
  if (!target) {
    return null;
  }

  updater(target);
  saveJobs(filePath, jobs);
  return target;
}
