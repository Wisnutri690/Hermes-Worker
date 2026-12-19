import fs from 'node:fs';
import path from 'node:path';
import { config, PROJECT_ROOT } from './config';

export type GroupMembershipStatus = 'joined' | 'pending_approval' | 'not_joined';

export interface SavedGroup {
  id: string;
  name: string;
  url: string;
  createdAt: string;
  joinedProfiles?: string[];
  pendingProfiles?: string[];
  notJoinedProfiles?: string[];
  restrictedReason?: string;
  lastErrorReason?: string;
  lastFailedAt?: string;
}

/**
 * Return true if the group currently has a recorded restriction or posting failure reason.
 */
export function hasGroupFailure(
  group: Pick<SavedGroup, 'restrictedReason' | 'lastErrorReason'>
): boolean {
  return Boolean(group.restrictedReason?.trim() || group.lastErrorReason?.trim());
}

const VALID_FB_GROUP_URL_REGEX =
  /^https?:\/\/(www\.|m\.|web\.)?facebook\.com\/groups\/[^/\s?#]+/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sortProfileNames(names: Iterable<string>): string[] {
  return Array.from(names).sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
  );
}

function parseProfileList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed) {
        seen.add(trimmed);
      }
    }
  }
  return seen.size > 0 ? sortProfileNames(seen) : undefined;
}

/**
 * Validate whether a URL points to a Facebook group page.
 */
export function isValidFacebookGroupUrl(url: string): boolean {
  return VALID_FB_GROUP_URL_REGEX.test(url.trim());
}

/**
 * Clean tracking query parameters (?ref=..., ?mibextid=..., etc.) and fragments from
 * a Facebook group URL, returning a canonical https://www.facebook.com/groups/<id> URL
 * or null if invalid.
 */
export function cleanFacebookGroupUrl(rawUrl: string): string | null {
  let candidate = rawUrl.trim().replace(/[.,;)\]}'">]+$/g, '').trim();
  if (!candidate) {
    return null;
  }
  if (/^(?:www\.|m\.|web\.)?facebook\.com\/groups\//i.test(candidate)) {
    candidate = `https://${candidate}`;
  }
  if (!isValidFacebookGroupUrl(candidate)) {
    return null;
  }
  try {
    const parsed = new URL(candidate);
    if (!/^(www\.|m\.|web\.)?facebook\.com$/i.test(parsed.hostname)) {
      return null;
    }
    const groupMatch = /^\/groups\/([^/\s?#]+)/i.exec(parsed.pathname);
    if (!groupMatch || !groupMatch[1]) {
      return null;
    }
    return `https://www.facebook.com/groups/${groupMatch[1]}`;
  } catch {
    return null;
  }
}

/**
 * Normalize Facebook group URLs for reliable duplicate detection while keeping scheme/host clean.
 */
export function normalizeFacebookGroupUrl(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, '');
  try {
    const parsed = new URL(trimmed);
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    const normalizedHost = parsed.hostname.replace(/^(www\.|m\.|web\.)/i, '').toLowerCase();
    return `${normalizedHost}${cleanPath.toLowerCase()}`;
  } catch {
    return trimmed.toLowerCase();
  }
}

function deriveDefaultGroupName(url: string, fallbackIndex: number): string {
  const match = /facebook\.com\/groups\/([^/\s?#]+)/i.exec(url.trim());
  if (match && match[1]) {
    const segment = decodeURIComponent(match[1]).replace(/[-_]+/g, ' ').trim();
    if (segment) {
      return `Grup ${segment}`;
    }
  }
  return `Grup ${fallbackIndex}`;
}

function generateNextGroupId(groups: SavedGroup[]): string {
  const existing = new Set(groups.map((g) => g.id));
  let maxNum = 0;
  for (const group of groups) {
    const match = /^grp-(\d+)$/i.exec(group.id.trim());
    if (match) {
      const n = Number.parseInt(match[1], 10);
      if (Number.isFinite(n) && n > maxNum) {
        maxNum = n;
      }
    }
  }
  let candidate = maxNum + 1;
  while (existing.has(`grp-${candidate}`)) {
    candidate++;
  }
  return `grp-${candidate}`;
}

function seedGroupsFromLegacyTxt(filePath: string): SavedGroup[] {
  const legacyTxtPath = path.join(PROJECT_ROOT, 'url-grup.txt');
  if (!fs.existsSync(legacyTxtPath)) {
    return [];
  }

  let content: string;
  try {
    content = fs.readFileSync(legacyTxtPath, 'utf8');
  } catch {
    return [];
  }

  const seeded: SavedGroup[] = [];
  const seenNormalized = new Set<string>();
  const lines = content.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }

    const urlMatch = /(https?:\/\/[^\s]+)/i.exec(line);
    if (!urlMatch) {
      continue;
    }

    const candidateUrl = urlMatch[1].trim().replace(/\/+$/, '');
    if (!isValidFacebookGroupUrl(candidateUrl)) {
      continue;
    }

    const norm = normalizeFacebookGroupUrl(candidateUrl);
    if (seenNormalized.has(norm)) {
      continue;
    }
    seenNormalized.add(norm);

    const prefix = line.slice(0, urlMatch.index).replace(/[:\-–|]+\s*$/, '').trim();
    const id = `grp-${seeded.length + 1}`;
    const name = prefix || deriveDefaultGroupName(candidateUrl, seeded.length + 1);

    seeded.push({
      id,
      name,
      url: candidateUrl,
      createdAt: new Date().toISOString(),
    });
  }

  if (seeded.length > 0) {
    saveGroups(filePath, seeded);
  }

  return seeded;
}

/**
 * Persist groups.json atomically.
 */
export function saveGroups(filePath: string, groups: SavedGroup[]): void {
  const payload = JSON.stringify(groups, null, 2) + '\n';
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
 * Load saved Facebook groups from groups.json (auto-seeding from url-grup.txt on first run if present).
 */
export function loadGroups(filePath: string): SavedGroup[] {
  if (!fs.existsSync(filePath)) {
    return seedGroupsFromLegacyTxt(filePath);
  }

  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Gagal mem-parsing JSON di ${filePath}: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  if (!Array.isArray(parsed)) {
    throw new Error(`Format ${filePath} harus berupa array JSON berisi daftar grup.`);
  }

  const groups: SavedGroup[] = [];
  const seenIds = new Set<string>();

  for (let i = 0; i < parsed.length; i++) {
    const item = parsed[i];
    if (!isRecord(item)) {
      throw new Error(`Item grup index ${i} di ${filePath} harus berupa object.`);
    }

    const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `grp-${i + 1}`;
    if (seenIds.has(id)) {
      continue;
    }
    seenIds.add(id);

    const url = typeof item.url === 'string' ? item.url.trim() : '';
    if (!url || !isValidFacebookGroupUrl(url)) {
      continue;
    }

    const name =
      typeof item.name === 'string' && item.name.trim()
        ? item.name.trim()
        : deriveDefaultGroupName(url, groups.length + 1);

    const createdAt =
      typeof item.createdAt === 'string' && item.createdAt.trim()
        ? item.createdAt.trim()
        : new Date().toISOString();

    const joinedProfiles = parseProfileList(item.joinedProfiles);
    const pendingProfiles = parseProfileList(item.pendingProfiles);
    const notJoinedProfiles = parseProfileList(item.notJoinedProfiles);
    const restrictedReason =
      typeof item.restrictedReason === 'string' && item.restrictedReason.trim()
        ? item.restrictedReason.trim()
        : undefined;
    const lastErrorReason =
      typeof item.lastErrorReason === 'string' && item.lastErrorReason.trim()
        ? item.lastErrorReason.trim()
        : undefined;
    const lastFailedAt =
      typeof item.lastFailedAt === 'string' && item.lastFailedAt.trim()
        ? item.lastFailedAt.trim()
        : undefined;

    const group: SavedGroup = { id, name, url, createdAt };
    if (joinedProfiles) {
      group.joinedProfiles = joinedProfiles;
    }
    if (pendingProfiles) {
      group.pendingProfiles = pendingProfiles;
    }
    if (notJoinedProfiles) {
      group.notJoinedProfiles = notJoinedProfiles;
    }
    if (restrictedReason) {
      group.restrictedReason = restrictedReason;
    }
    if (lastErrorReason) {
      group.lastErrorReason = lastErrorReason;
    }
    if (lastFailedAt) {
      group.lastFailedAt = lastFailedAt;
    }

    groups.push(group);
  }

  return groups;
}

/**
 * Validate and append a new permanent Facebook group preset to groups.json.
 */
export function addGroup(
  filePath: string,
  input: { name?: string; url: string }
): { group: SavedGroup; groups: SavedGroup[] } {
  const cleanUrl = cleanFacebookGroupUrl(input.url || '');
  if (!cleanUrl) {
    throw new Error(
      'URL grup Facebook tidak valid. Gunakan format https://www.facebook.com/groups/...'
    );
  }

  const groups = loadGroups(filePath);
  const incomingNorm = normalizeFacebookGroupUrl(cleanUrl);
  if (groups.some((existing) => normalizeFacebookGroupUrl(existing.url) === incomingNorm)) {
    throw new Error('Grup dengan URL ini sudah tersimpan.');
  }

  const id = generateNextGroupId(groups);
  const cleanName = (input.name || '').trim() || deriveDefaultGroupName(cleanUrl, groups.length + 1);
  const group: SavedGroup = {
    id,
    name: cleanName,
    url: cleanUrl,
    createdAt: new Date().toISOString(),
  };

  groups.push(group);
  saveGroups(filePath, groups);
  return { group, groups };
}

export interface BulkAddGroupsResult {
  addedCount: number;
  duplicateCount: number;
  invalidCount: number;
  addedGroups: SavedGroup[];
  groups: SavedGroup[];
}

/**
 * Extract all facebook.com/groups/... URLs from multi-line text, strip tracking query params,
 * skip duplicates against existing groups.json and within the batch, and persist once.
 */
export function bulkAddGroups(
  rawText: string,
  filePath: string = config.paths.groupsFile
): BulkAddGroupsResult {
  const text = typeof rawText === 'string' ? rawText : '';
  const groups = loadGroups(filePath);
  const seenNormalized = new Set<string>(
    groups.map((existing) => normalizeFacebookGroupUrl(existing.url))
  );

  let addedCount = 0;
  let duplicateCount = 0;
  let invalidCount = 0;
  const addedGroups: SavedGroup[] = [];

  const urlRegex = /(?:https?:\/\/)?(?:www\.|m\.|web\.)?facebook\.com\/groups\/[^\s"'<>]+/gi;
  const lines = text.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }

    const matches = Array.from(line.matchAll(urlRegex));
    if (matches.length === 0) {
      invalidCount++;
      continue;
    }

    for (let i = 0; i < matches.length; i++) {
      const match = matches[i];
      const cleanedUrl = cleanFacebookGroupUrl(match[0]);
      if (!cleanedUrl) {
        invalidCount++;
        continue;
      }

      const norm = normalizeFacebookGroupUrl(cleanedUrl);
      if (seenNormalized.has(norm)) {
        duplicateCount++;
        continue;
      }
      seenNormalized.add(norm);

      let customName = '';
      if (matches.length === 1 && typeof match.index === 'number') {
        const prefix = line.slice(0, match.index).replace(/[:\-–|]+\s*$/, '').trim();
        if (prefix && !/^https?:\/\//i.test(prefix)) {
          customName = prefix;
        }
      }

      const id = generateNextGroupId(groups);
      const name = customName || deriveDefaultGroupName(cleanedUrl, groups.length + 1);
      const newGroup: SavedGroup = {
        id,
        name,
        url: cleanedUrl,
        createdAt: new Date().toISOString(),
      };

      groups.push(newGroup);
      addedGroups.push(newGroup);
      addedCount++;
    }
  }

  if (addedCount > 0) {
    saveGroups(filePath, groups);
  }

  return {
    addedCount,
    duplicateCount,
    invalidCount,
    addedGroups,
    groups,
  };
}

/**
 * Delete a saved group by ID from groups.json.
 */
export function deleteGroupById(
  filePath: string,
  id: string
): { removed: SavedGroup; groups: SavedGroup[] } | null {
  const cleanId = id.trim();
  if (!cleanId) {
    return null;
  }

  const groups = loadGroups(filePath);
  const idx = groups.findIndex((g) => g.id === cleanId);
  if (idx === -1) {
    return null;
  }

  const [removed] = groups.splice(idx, 1);
  saveGroups(filePath, groups);
  return { removed, groups };
}

/**
 * Delete a saved group by ID from groups.json and return whether it existed.
 */
export function deleteGroup(
  id: string,
  filePath: string = config.paths.groupsFile
): boolean {
  return deleteGroupById(filePath, id) !== null;
}

export interface BulkDeleteGroupsOptions {
  ids?: string[];
  clearAll?: boolean;
  onlyFailedOrRestricted?: boolean;
}

export interface BulkDeleteGroupsResult {
  deletedCount: number;
  remainingCount: number;
}

/**
 * Bulk-delete saved groups by IDs, failed/restricted status, or clear all saved groups in groups.json.
 */
export function bulkDeleteGroups(
  options: BulkDeleteGroupsOptions,
  filePath: string = config.paths.groupsFile
): BulkDeleteGroupsResult {
  const groups = loadGroups(filePath);

  if (options.clearAll === true) {
    const deletedCount = groups.length;
    saveGroups(filePath, []);
    return {
      deletedCount,
      remainingCount: 0,
    };
  }

  if (options.onlyFailedOrRestricted === true) {
    const remaining = groups.filter((group) => !hasGroupFailure(group));
    const deletedCount = groups.length - remaining.length;

    if (deletedCount > 0) {
      saveGroups(filePath, remaining);
    }

    return {
      deletedCount,
      remainingCount: remaining.length,
    };
  }

  const idSet = new Set<string>();
  if (Array.isArray(options.ids)) {
    for (const rawId of options.ids) {
      if (typeof rawId === 'string') {
        const trimmed = rawId.trim();
        if (trimmed) {
          idSet.add(trimmed);
        }
      }
    }
  }

  if (idSet.size === 0) {
    return {
      deletedCount: 0,
      remainingCount: groups.length,
    };
  }

  const remaining = groups.filter((group) => !idSet.has(group.id));
  const deletedCount = groups.length - remaining.length;

  if (deletedCount > 0) {
    saveGroups(filePath, remaining);
  }

  return {
    deletedCount,
    remainingCount: remaining.length,
  };
}

/**
 * Record whether a profile is joined, pending approval, or not joined in a saved group,
 * updating groups.json atomically.
 */
export function recordGroupMembership(
  groupUrl: string,
  profile: string,
  membership: boolean | GroupMembershipStatus,
  filePath: string = config.paths.groupsFile
): SavedGroup | null {
  const cleanProfile = profile.trim();
  if (!cleanProfile) {
    return null;
  }

  const targetNorm = normalizeFacebookGroupUrl(groupUrl);
  if (!targetNorm) {
    return null;
  }

  const groups = loadGroups(filePath);
  const target = groups.find((g) => normalizeFacebookGroupUrl(g.url) === targetNorm);
  if (!target) {
    return null;
  }

  const status: GroupMembershipStatus =
    typeof membership === 'boolean' ? (membership ? 'joined' : 'not_joined') : membership;

  const joinedSet = new Set<string>(target.joinedProfiles ?? []);
  const pendingSet = new Set<string>(target.pendingProfiles ?? []);
  const notJoinedSet = new Set<string>(target.notJoinedProfiles ?? []);

  if (status === 'joined') {
    joinedSet.add(cleanProfile);
    pendingSet.delete(cleanProfile);
    notJoinedSet.delete(cleanProfile);
    delete target.restrictedReason;
    delete target.lastErrorReason;
    delete target.lastFailedAt;
  } else if (status === 'pending_approval') {
    pendingSet.add(cleanProfile);
    joinedSet.delete(cleanProfile);
    notJoinedSet.delete(cleanProfile);
  } else {
    notJoinedSet.add(cleanProfile);
    joinedSet.delete(cleanProfile);
    pendingSet.delete(cleanProfile);
  }

  if (joinedSet.size > 0) {
    target.joinedProfiles = sortProfileNames(joinedSet);
  } else {
    delete target.joinedProfiles;
  }

  if (pendingSet.size > 0) {
    target.pendingProfiles = sortProfileNames(pendingSet);
  } else {
    delete target.pendingProfiles;
  }

  if (notJoinedSet.size > 0) {
    target.notJoinedProfiles = sortProfileNames(notJoinedSet);
  } else {
    delete target.notJoinedProfiles;
  }

  saveGroups(filePath, groups);
  return target;
}

/**
 * Record that a saved group cannot be posted to (restricted/paused/unavailable), updating groups.json atomically.
 */
export function recordGroupRestricted(
  groupUrl: string,
  reason: string,
  filePath: string = config.paths.groupsFile
): SavedGroup | null {
  const targetNorm = normalizeFacebookGroupUrl(groupUrl);
  if (!targetNorm) {
    return null;
  }

  const groups = loadGroups(filePath);
  const target = groups.find((g) => normalizeFacebookGroupUrl(g.url) === targetNorm);
  if (!target) {
    return null;
  }

  target.restrictedReason = reason.trim() || 'Beranda grup tidak dimuat / dibatasi admin';
  target.lastFailedAt = new Date().toISOString();
  delete target.lastErrorReason;
  saveGroups(filePath, groups);
  return target;
}

/**
 * Record that posting to a saved group failed with an error reason, updating groups.json atomically.
 */
export function recordGroupFailed(
  groupUrl: string,
  reason: string,
  filePath: string = config.paths.groupsFile
): SavedGroup | null {
  const targetNorm = normalizeFacebookGroupUrl(groupUrl);
  if (!targetNorm) {
    return null;
  }

  const groups = loadGroups(filePath);
  const target = groups.find((g) => normalizeFacebookGroupUrl(g.url) === targetNorm);
  if (!target) {
    return null;
  }

  target.lastErrorReason = reason.trim() || 'Gagal memposting ke grup';
  target.lastFailedAt = new Date().toISOString();
  saveGroups(filePath, groups);
  return target;
}

/**
 * Clear recorded restriction and error metadata for a saved group by URL.
 */
export function clearGroupFailure(
  groupUrl: string,
  filePath: string = config.paths.groupsFile
): SavedGroup | null {
  const targetNorm = normalizeFacebookGroupUrl(groupUrl);
  if (!targetNorm) {
    return null;
  }

  const groups = loadGroups(filePath);
  const target = groups.find((g) => normalizeFacebookGroupUrl(g.url) === targetNorm);
  if (!target) {
    return null;
  }

  const hadFailure = Boolean(target.restrictedReason || target.lastErrorReason || target.lastFailedAt);
  delete target.restrictedReason;
  delete target.lastErrorReason;
  delete target.lastFailedAt;
  if (hadFailure) {
    saveGroups(filePath, groups);
  }
  return target;
}

/**
 * Clear recorded joined/notJoined profile lists and restriction state for a saved group so all accounts can be rechecked.
 */
export function resetGroupMembership(
  id: string,
  filePath: string = config.paths.groupsFile
): { group: SavedGroup; groups: SavedGroup[] } | null {
  const cleanId = id.trim();
  if (!cleanId) {
    return null;
  }

  const groups = loadGroups(filePath);
  const target = groups.find((g) => g.id === cleanId);
  if (!target) {
    return null;
  }

  delete target.joinedProfiles;
  delete target.pendingProfiles;
  delete target.notJoinedProfiles;
  delete target.restrictedReason;
  delete target.lastErrorReason;
  delete target.lastFailedAt;
  saveGroups(filePath, groups);
  return { group: target, groups };
}
