import dotenv from 'dotenv';
import fs from 'node:fs';
import path from 'node:path';
import { config, PROJECT_ROOT } from './config';
import { VALID_PLATFORMS, type JobPlatform } from './queue-store';
import {
  formatPhoneNumberVariant,
  generateAccountVariationsDetailed,
} from './caption-templates';

export const GEMINI_MODEL = config.geminiModel || 'gemini-3.5-flash-lite';
export const GEMINI_FALLBACK_MODEL = 'gemini-3.5-flash';
const ENV_FILE_PATH = path.join(PROJECT_ROOT, '.env');
const GEMINI_TIMEOUT_MS = 25_000;

function buildGeminiEndpoint(model: string): string {
  return `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
}

if (fs.existsSync(ENV_FILE_PATH) && !process.env.GEMINI_API_KEY?.trim()) {
  dotenv.config({ path: ENV_FILE_PATH });
}

export interface AiStatus {
  configured: boolean;
  model: string;
}

export interface SmartPostPlatformCaptions {
  facebook_group?: string;
  threads?: string;
  instagram_reels?: string;
}

export interface SmartPostResult {
  caption: string;
  platformCaptions: SmartPostPlatformCaptions;
  suggestedPlatforms: JobPlatform[];
  suggestedScheduledAt: string | null;
  source: 'ai' | 'fallback';
  warning?: string;
}

export interface AiAccountVariationItem {
  index: number;
  profileName: string;
  styleLabel: string;
  caption: string;
}

export interface AiAccountVariationsResult {
  variations: AiAccountVariationItem[];
  source: 'ai' | 'template';
  warning?: string;
}

function getGeminiApiKey(): string {
  return (process.env.GEMINI_API_KEY ?? '').trim();
}

/**
 * Return current Hermes AI readiness without exposing the API key.
 */
export function getAiStatus(): AiStatus {
  return {
    configured: Boolean(getGeminiApiKey()),
    model: GEMINI_MODEL,
  };
}

/**
 * Persist GEMINI_API_KEY into the root .env file and update process.env.
 */
export function saveGeminiApiKey(apiKey: string): AiStatus {
  const cleanKey = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!cleanKey) {
    throw new Error('GEMINI_API_KEY tidak boleh kosong.');
  }
  if (/[\r\n]/.test(cleanKey)) {
    throw new Error('GEMINI_API_KEY tidak boleh mengandung karakter baris baru.');
  }

  if (fs.existsSync(ENV_FILE_PATH)) {
    const raw = fs.readFileSync(ENV_FILE_PATH, 'utf8');
    const eol = raw.includes('\r\n') ? '\r\n' : '\n';
    const lines = raw.split(/\r?\n/);
    let replaced = false;
    const nextLines: string[] = [];

    for (const line of lines) {
      if (/^\s*GEMINI_API_KEY\s*=/.test(line)) {
        if (!replaced) {
          nextLines.push(`GEMINI_API_KEY=${cleanKey}`);
          replaced = true;
        }
        continue;
      }
      nextLines.push(line);
    }

    if (!replaced) {
      if (nextLines.length > 0 && nextLines[nextLines.length - 1] === '') {
        nextLines[nextLines.length - 1] = `GEMINI_API_KEY=${cleanKey}`;
        nextLines.push('');
      } else {
        nextLines.push(`GEMINI_API_KEY=${cleanKey}`);
      }
    }

    fs.writeFileSync(ENV_FILE_PATH, nextLines.join(eol), 'utf8');
  } else {
    fs.writeFileSync(ENV_FILE_PATH, `GEMINI_API_KEY=${cleanKey}\n`, 'utf8');
  }

  process.env.GEMINI_API_KEY = cleanKey;
  return getAiStatus();
}

function formatLocalIsoWithOffset(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const year = date.getFullYear();
  const month = pad(date.getMonth() + 1);
  const day = pad(date.getDate());
  const hours = pad(date.getHours());
  const minutes = pad(date.getMinutes());
  const seconds = pad(date.getSeconds());
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const absOffset = Math.abs(offsetMinutes);
  const offHours = pad(Math.floor(absOffset / 60));
  const offMins = pad(absOffset % 60);
  return `${year}-${month}-${day}T${hours}:${minutes}:${seconds}${sign}${offHours}:${offMins}`;
}

function sanitizeThreadsText(text: string): string {
  return text
    .replace(/\bbursa\b/gi, 'stok')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractNumericTokens(text: string): string[] {
  const matches = text.match(/\d[\d.,-]*/g) ?? [];
  const unique = new Set<string>();
  for (const match of matches) {
    const normalized = match.replace(/[.,-\s]/g, '');
    if (normalized.length >= 2) {
      unique.add(normalized);
    }
  }
  return Array.from(unique);
}

function preservesAllNumbers(sourceText: string, candidateText: string): boolean {
  const tokens = extractNumericTokens(sourceText);
  if (tokens.length === 0) {
    return true;
  }
  const normalizedCandidate = candidateText.replace(/[.,-\s]/g, '');
  return tokens.every((token) => normalizedCandidate.includes(token));
}

function hasBracketPlaceholder(text: string): boolean {
  return /\[[A-Z0-9\s/_-]{2,}\]/.test(text);
}

function extractGeminiResponseText(payload: unknown): string {
  if (!payload || typeof payload !== 'object') {
    throw new Error('Respons Gemini API kosong atau tidak valid.');
  }
  const candidates = (payload as { candidates?: unknown[] }).candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) {
    throw new Error('Gemini API tidak mengembalikan kandidat jawaban.');
  }
  const firstCandidate = candidates[0] as {
    content?: { parts?: Array<{ text?: unknown; thought?: unknown }> };
  };
  const parts = firstCandidate?.content?.parts;
  if (!Array.isArray(parts)) {
    throw new Error('Format konten Gemini API tidak memiliki parts.');
  }
  const textParts: string[] = [];
  for (const part of parts) {
    if (part && part.thought !== true && typeof part.text === 'string') {
      textParts.push(part.text);
    }
  }
  const combined = textParts.join('').trim();
  if (!combined) {
    throw new Error('Gemini API mengembalikan teks kosong.');
  }
  return combined
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
}

interface GeminiJsonCallParams {
  systemInstruction: string;
  userPrompt: string;
  responseSchema: Record<string, unknown>;
  temperature?: number;
  maxOutputTokens?: number;
}

async function requestGeminiModelJson<T>(
  model: string,
  apiKey: string,
  params: GeminiJsonCallParams
): Promise<{ ok: true; data: T } | { ok: false; status: number; detail: string }> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), GEMINI_TIMEOUT_MS);

  try {
    const response = await fetch(buildGeminiEndpoint(model), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        systemInstruction: {
          parts: [{ text: params.systemInstruction }],
        },
        contents: [
          {
            role: 'user',
            parts: [{ text: params.userPrompt }],
          },
        ],
        generationConfig: {
          temperature: params.temperature ?? 0.6,
          maxOutputTokens: params.maxOutputTokens ?? 4096,
          responseMimeType: 'application/json',
          responseSchema: params.responseSchema,
        },
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      let detail = `HTTP ${response.status}`;
      try {
        const errBody = (await response.json()) as { error?: { message?: string } };
        if (errBody?.error?.message) {
          detail = `${detail}: ${errBody.error.message}`;
        }
      } catch {
        // Ignore body parse failure.
      }
      return { ok: false, status: response.status, detail };
    }

    const data: unknown = await response.json();
    const rawJson = extractGeminiResponseText(data);
    return { ok: true, data: JSON.parse(rawJson) as T };
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error('Permintaan Gemini API timeout.');
    }
    throw error;
  } finally {
    clearTimeout(timeoutId);
  }
}

async function callGeminiJson<T>(params: GeminiJsonCallParams): Promise<T> {
  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY belum dikonfigurasi.');
  }

  const first = await requestGeminiModelJson<T>(GEMINI_MODEL, apiKey, params);
  if (first.ok) {
    return first.data;
  }

  if (first.status === 404 && GEMINI_MODEL !== GEMINI_FALLBACK_MODEL) {
    console.warn(
      `[ai-service] Model "${GEMINI_MODEL}" mengembalikan HTTP 404, mencoba ulang dengan "${GEMINI_FALLBACK_MODEL}"...`
    );
    const retry = await requestGeminiModelJson<T>(GEMINI_FALLBACK_MODEL, apiKey, params);
    if (retry.ok) {
      return retry.data;
    }
    throw new Error(`Permintaan Gemini API gagal (${retry.detail}).`);
  }

  throw new Error(`Permintaan Gemini API gagal (${first.detail}).`);
}

function normalizeValidPlatforms(rawPlatforms: readonly string[]): JobPlatform[] {
  const result: JobPlatform[] = [];
  const seen = new Set<JobPlatform>();
  for (const item of rawPlatforms) {
    const clean = typeof item === 'string' ? item.trim() : '';
    if (VALID_PLATFORMS.has(clean as JobPlatform) && !seen.has(clean as JobPlatform)) {
      seen.add(clean as JobPlatform);
      result.push(clean as JobPlatform);
    }
  }
  return result;
}

function detectFallbackPlatforms(promptInput: string): JobPlatform[] {
  const detected: JobPlatform[] = [];
  if (/\b(grup\s*fb|group\s*fb|facebook|fb)\b/i.test(promptInput)) {
    detected.push('facebook_group');
  }
  if (/\bthreads?\b/i.test(promptInput)) {
    detected.push('threads');
  }
  if (/\b(reels?|instagram|\big\b)\b/i.test(promptInput)) {
    detected.push('instagram_reels');
  }
  return detected;
}

function extractBaseDateFromIso(refIso: string): { year: number; month: number; day: number } {
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})/.exec(refIso.trim());
  if (dateMatch) {
    return {
      year: Number.parseInt(dateMatch[1], 10),
      month: Number.parseInt(dateMatch[2], 10),
      day: Number.parseInt(dateMatch[3], 10),
    };
  }
  const now = new Date();
  return {
    year: now.getFullYear(),
    month: now.getMonth() + 1,
    day: now.getDate(),
  };
}

function detectFallbackScheduledAt(promptInput: string, refIso: string): string | null {
  const lower = promptInput.toLowerCase();
  const hasDayKeyword = /\b(hari ini|besok|lusa)\b/i.test(lower);
  const timeMatch = /(?:jam|pukul)\s*(\d{1,2})(?:[:.](\d{2}))?\s*(pagi|siang|sore|malam)?/i.exec(lower);
  const periodOnlyMatch = /\b(besok|lusa|hari ini)\s+(pagi|siang|sore|malam)\b/i.exec(lower);

  if (!timeMatch && !periodOnlyMatch) {
    return null;
  }

  let dayOffset = 0;
  if (/\blusa\b/i.test(lower)) {
    dayOffset = 2;
  } else if (/\bbesok\b/i.test(lower)) {
    dayOffset = 1;
  } else if (!hasDayKeyword && timeMatch) {
    dayOffset = 0;
  }

  let hour = 8;
  let minute = 0;

  if (timeMatch) {
    hour = Number.parseInt(timeMatch[1], 10);
    minute = timeMatch[2] ? Number.parseInt(timeMatch[2], 10) : 0;
    const period = (timeMatch[3] || '').toLowerCase();
    if (period === 'sore' || period === 'malam') {
      if (hour < 12) {
        hour += 12;
      }
    } else if (period === 'siang') {
      if (hour >= 1 && hour <= 5) {
        hour += 12;
      }
    } else if (period === 'pagi' && hour === 12) {
      hour = 0;
    }
    if (hour > 23 || minute > 59) {
      return null;
    }
  } else if (periodOnlyMatch) {
    const period = periodOnlyMatch[2].toLowerCase();
    hour = period === 'siang' ? 12 : period === 'sore' ? 16 : period === 'malam' ? 19 : 8;
  }

  const base = extractBaseDateFromIso(refIso);
  const targetUtc = new Date(Date.UTC(base.year, base.month - 1, base.day + dayOffset));
  const pad = (n: number) => String(n).padStart(2, '0');
  const yyyy = targetUtc.getUTCFullYear();
  const mm = pad(targetUtc.getUTCMonth() + 1);
  const dd = pad(targetUtc.getUTCDate());
  return `${yyyy}-${mm}-${dd}T${pad(hour)}:${pad(minute)}`;
}

function stripScheduleAndPlatformHints(promptInput: string): string {
  const cleaned = promptInput
    .replace(/\b(?:untuk|ke|post(?:ing)?\s+(?:ke|di))\s+(?:grup\s*fb|group\s*fb|facebook|fb|threads?|reels?|instagram|ig)(?:\s*(?:,|&|dan)\s*(?:grup\s*fb|group\s*fb|facebook|fb|threads?|reels?|instagram|ig))*\b/gi, '')
    .replace(/\b(?:hari ini|besok|lusa)?\s*(?:jam|pukul)\s*\d{1,2}(?:[:.]\d{2})?\s*(?:pagi|siang|sore|malam)?\b/gi, '')
    .replace(/\b(?:besok|lusa)\s+(?:pagi|siang|sore|malam)\b/gi, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([,.;])/g, '$1')
    .trim();
  return cleaned || promptInput.trim();
}

function buildFallbackSmartPost(
  promptInput: string,
  selectedPlatforms: JobPlatform[],
  refIso: string,
  warning?: string
): SmartPostResult {
  const suggestedPlatforms = detectFallbackPlatforms(promptInput);
  const suggestedScheduledAt = detectFallbackScheduledAt(promptInput, refIso);
  const coreInfo = stripScheduleAndPlatformHints(promptInput);
  const safeCoreInfo = coreInfo || promptInput.trim();

  const fbCaption = [
    'Ready stok unit siap kerja:',
    safeCoreInfo,
    '',
    'Silakan cek fisik & tes unit langsung di lokasi, nego santai sampai deal. Minat serius langsung hubungi kontak tertera.',
  ].join('\n');

  const threadsCaption = sanitizeThreadsText(
    `Masuk unit terawat siap jalan:\n${safeCoreInfo}\n\nYang mau tanya detail atau janjian cek fisik langsung ke lokasi, langsung kontak nomor di atas ya.`
  );

  const reelsCaption = [
    'Masuk stok truk siap kerja, langsung cek detailnya:',
    safeCoreInfo,
    '',
    'Mau cek fisik & tes unit langsung? Hubungi kontak di atas ya, nego santai di lokasi.',
    '#trukbekas #jualtruk #jualbelitruk #showroomtruk',
  ].join('\n');

  const platformCaptions: SmartPostPlatformCaptions = {
    facebook_group: fbCaption,
    threads: threadsCaption,
    instagram_reels: reelsCaption,
  };

  const activeTargets = suggestedPlatforms.length > 0 ? suggestedPlatforms : selectedPlatforms;
  const primaryPlatform = activeTargets[0] ?? 'facebook_group';
  const caption = platformCaptions[primaryPlatform] ?? fbCaption;

  return {
    caption,
    platformCaptions,
    suggestedPlatforms,
    suggestedScheduledAt,
    source: 'fallback',
    ...(warning ? { warning } : {}),
  };
}

/**
 * Generate structured social captions, optional platform detection, and optional schedule
 * from a short user instruction using Gemini 3.5 Flash Lite (with safe local fallback).
 */
export async function generateSmartPost(
  promptInput: string,
  selectedPlatforms: string[],
  currentDateTimeIso: string
): Promise<SmartPostResult> {
  const trimmedPrompt = typeof promptInput === 'string' ? promptInput.trim() : '';
  if (!trimmedPrompt) {
    throw new Error('Poin unit atau perintah tidak boleh kosong.');
  }

  const validSelectedPlatforms = normalizeValidPlatforms(selectedPlatforms);
  const refIso = currentDateTimeIso?.trim() || formatLocalIsoWithOffset(new Date());

  if (!getGeminiApiKey()) {
    return buildFallbackSmartPost(trimmedPrompt, validSelectedPlatforms, refIso);
  }

  const systemInstruction = [
    'Kamu adalah penjual showroom truk bekas berpengalaman di grup Facebook jual-beli truk Indonesia ("Hermes AI").',
    'Tugasmu meracik caption jual-beli truk bekas yang natural, padat, jujur, luwes, dan enak dibaca seperti penjual showroom sungguhan di grup Facebook—bukan bahasa brosur korporat yang kaku.',
    '',
    'GAYA BAHASA WAJIB:',
    '- Gunakan bahasa lapak truk yang ramah, langsung ke inti unit, dan membumi (contoh nuansa: "Ready stok unit siap kerja...", "Masuk unit terawat siap tarik muatan...", "Monggo yang lagi cari unit siap jalan...", "Silakan cek fisik & tes unit langsung di lokasi, nego santai sampai deal").',
    '- DILARANG KERAS memakai gaya brosur korporat, bahasa iklan terlalu formal/kaku, jargon perusahaan/bisnis, atau kalimat spam/klikbait yang berlebihan.',
    '- DILARANG menyisakan placeholder bertanda kurung siku kosong—cukup tampilkan informasi yang memang ditulis user.',
    '',
    'ATURAN MUTLAK KEAKURATAN DATA:',
    '1. DILARANG KERAS mengubah, membulatkan, menambah, atau mengarang angka tahun, harga, KM/odometer, DP/angsuran, spesifikasi unit, lokasi, maupun nomor telepon/WA dari input user.',
    '2. Semua data asli (tipe/merek truk, tahun, karoseri, harga, lokasi, dan kontak WA) wajib dipertahankan 100% akurat apa adanya.',
    '3. Jangan mengarang klaim palsu (misal "pajak hidup", "kilometer rendah", "tangan pertama") jika tidak tertulis di input user.',
    '',
    'ATURAN GAYA PLATFORM:',
    '- facebook_group: padat, luwes, jujur, mudah dibaca seperti postingan penjual showroom sungguhan di grup jual-beli truk Facebook.',
    '- threads: ringkas, gaya obrolan santai & natural, DILARANG KERAS memakai kata "bursa".',
    '- instagram_reels: hook singkat di baris awal + info unit apa adanya + ajakan cek unit/WA santai + 3 sampai 5 tagar truk bekas yang natural (misal #trukbekas #jualtruk #jualbelitruk #showroomtruk).',
    '',
    'ATURAN DETEKSI PLATFORM & JADWAL:',
    '- suggestedPlatforms: isi HANYA jika user menyebut nama platform secara eksplisit di perintah ("facebook_group", "threads", "instagram_reels"). Jika tidak disebut, kembalikan array kosong [].',
    '- suggestedScheduledAt: jika user menyebut waktu tayang (contoh: "besok jam 8 pagi", "jam 15:30", "lusa sore"), konversi berdasarkan waktu lokal referensi ke format "YYYY-MM-DDTHH:mm" (24 jam, zona waktu lokal yang sama dengan referensi). Jika tidak ada instruksi waktu, kembalikan null.',
  ].join('\n');

  const userPrompt = [
    `Waktu lokal referensi saat ini: ${refIso}`,
    `Platform yang sedang dipilih di UI: ${validSelectedPlatforms.length > 0 ? validSelectedPlatforms.join(', ') : 'facebook_group'}`,
    `Perintah / poin unit dari user:`,
    trimmedPrompt,
  ].join('\n');

  const responseSchema = {
    type: 'OBJECT',
    properties: {
      caption: { type: 'STRING' },
      platformCaptions: {
        type: 'OBJECT',
        properties: {
          facebook_group: { type: 'STRING' },
          threads: { type: 'STRING' },
          instagram_reels: { type: 'STRING' },
        },
        required: ['facebook_group', 'threads', 'instagram_reels'],
      },
      suggestedPlatforms: {
        type: 'ARRAY',
        items: {
          type: 'STRING',
          enum: ['facebook_group', 'threads', 'instagram_reels'],
        },
      },
      suggestedScheduledAt: {
        type: 'STRING',
        nullable: true,
      },
    },
    required: ['caption', 'platformCaptions', 'suggestedPlatforms', 'suggestedScheduledAt'],
  };

  try {
    const rawResult = await callGeminiJson<{
      caption?: string;
      platformCaptions?: {
        facebook_group?: string;
        threads?: string;
        instagram_reels?: string;
      };
      suggestedPlatforms?: string[];
      suggestedScheduledAt?: string | null;
    }>({
      systemInstruction,
      userPrompt,
      responseSchema,
      temperature: 0.5,
    });

    const suggestedPlatforms = normalizeValidPlatforms(
      Array.isArray(rawResult.suggestedPlatforms) ? rawResult.suggestedPlatforms : []
    );

    const rawSchedule =
      typeof rawResult.suggestedScheduledAt === 'string'
        ? rawResult.suggestedScheduledAt.trim()
        : '';
    const suggestedScheduledAt = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(rawSchedule)
      ? rawSchedule
      : null;

    const fbRaw = rawResult.platformCaptions?.facebook_group?.trim() || '';
    const threadsRaw = rawResult.platformCaptions?.threads?.trim() || '';
    const reelsRaw = rawResult.platformCaptions?.instagram_reels?.trim() || '';

    const platformCaptions: SmartPostPlatformCaptions = {
      ...(fbRaw ? { facebook_group: fbRaw } : {}),
      ...(threadsRaw ? { threads: sanitizeThreadsText(threadsRaw) } : {}),
      ...(reelsRaw ? { instagram_reels: reelsRaw } : {}),
    };

    let mainCaption = (rawResult.caption || '').trim();
    if (!mainCaption) {
      mainCaption =
        platformCaptions.facebook_group ||
        platformCaptions.threads ||
        platformCaptions.instagram_reels ||
        '';
    }

    const activeTargets = suggestedPlatforms.length > 0 ? suggestedPlatforms : validSelectedPlatforms;
    if (activeTargets.length === 1 && activeTargets[0] === 'threads') {
      mainCaption = sanitizeThreadsText(mainCaption);
    }

    const unitSourceText = stripScheduleAndPlatformHints(trimmedPrompt);

    if (
      !mainCaption ||
      !preservesAllNumbers(unitSourceText, mainCaption) ||
      hasBracketPlaceholder(mainCaption)
    ) {
      return buildFallbackSmartPost(
        trimmedPrompt,
        validSelectedPlatforms,
        refIso,
        'Hasil AI tidak lolos verifikasi angka/format, menggunakan format lokal aman.'
      );
    }

    // Ensure platform variants preserve numbers and contain no raw placeholders.
    const fallback = buildFallbackSmartPost(trimmedPrompt, validSelectedPlatforms, refIso);
    if (
      !platformCaptions.facebook_group ||
      !preservesAllNumbers(unitSourceText, platformCaptions.facebook_group) ||
      hasBracketPlaceholder(platformCaptions.facebook_group)
    ) {
      platformCaptions.facebook_group = fallback.platformCaptions.facebook_group;
    }
    if (
      !platformCaptions.threads ||
      !preservesAllNumbers(unitSourceText, platformCaptions.threads) ||
      hasBracketPlaceholder(platformCaptions.threads)
    ) {
      platformCaptions.threads = fallback.platformCaptions.threads;
    }
    if (
      !platformCaptions.instagram_reels ||
      !preservesAllNumbers(unitSourceText, platformCaptions.instagram_reels) ||
      hasBracketPlaceholder(platformCaptions.instagram_reels)
    ) {
      platformCaptions.instagram_reels = fallback.platformCaptions.instagram_reels;
    }

    return {
      caption: mainCaption,
      platformCaptions,
      suggestedPlatforms,
      suggestedScheduledAt,
      source: 'ai',
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return buildFallbackSmartPost(
      trimmedPrompt,
      validSelectedPlatforms,
      refIso,
      `Gemini AI gagal (${msg}), menggunakan format lokal.`
    );
  }
}

/**
 * Generate unique per-account caption variations using Gemini 3.5 Flash Lite,
 * preserving 100% of prices, years, specs, and WhatsApp numbers, with safe local template fallback.
 */
export async function generateAiAccountVariations(
  baseCaption: string,
  profiles: string[],
  platform?: string
): Promise<AiAccountVariationsResult> {
  const normalizedBase = baseCaption.replace(/\r\n/g, '\n').trim();
  if (!normalizedBase) {
    throw new Error('Caption utama tidak boleh kosong untuk membuat variasi.');
  }

  const cleanProfiles: string[] = [];
  const seen = new Set<string>();
  for (const profile of profiles) {
    const trimmed = typeof profile === 'string' ? profile.trim() : '';
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      cleanProfiles.push(trimmed);
    }
  }
  if (cleanProfiles.length === 0) {
    throw new Error('Pilih minimal 1 akun marketing.');
  }

  const normalizedPlatform =
    typeof platform === 'string' && VALID_PLATFORMS.has(platform.trim() as JobPlatform)
      ? (platform.trim() as JobPlatform)
      : undefined;

  const buildTemplateFallback = (warning?: string): AiAccountVariationsResult => {
    const detailed = generateAccountVariationsDetailed(normalizedBase, cleanProfiles.length);
    return {
      variations: detailed.map((item, idx) => ({
        index: idx,
        profileName: cleanProfiles[idx],
        styleLabel: item.styleLabel,
        caption:
          normalizedPlatform === 'threads' ? sanitizeThreadsText(item.caption) : item.caption,
      })),
      source: 'template',
      ...(warning ? { warning } : {}),
    };
  };

  if (!getGeminiApiKey()) {
    return buildTemplateFallback();
  }

  const platformGuidance =
    normalizedPlatform === 'threads'
      ? 'Platform target adalah Threads: ringkas, gaya obrolan santai & natural, dan DILARANG KERAS menggunakan kata "bursa".'
      : normalizedPlatform === 'instagram_reels'
        ? 'Platform target adalah Reels IG: pertahankan hook singkat di awal, ajakan cek unit/WA santai, dan 3-5 tagar truk bekas yang natural.'
        : 'Platform target adalah Grup FB jual-beli truk: padat, ramah, luwes, jujur seperti penjual showroom sungguhan.';

  const systemInstruction = [
    'Kamu adalah penjual showroom truk bekas berpengalaman yang mengelola multi-akun pemasaran di grup Facebook jual-beli truk Indonesia.',
    'Tugasmu membuat variasi caption unik untuk setiap akun dengan bahasa jual-beli truk bekas yang natural, padat, dan luwes—bukan bahasa brosur korporat yang kaku—sehingga tiap postingan terasa otentik dan aman dari deteksi spam duplikat.',
    '',
    'ATURAN GAYA & VARIASI:',
    '- Variasikan struktur kalimat pembuka (kombinasikan gaya singkat padat, ramah sopan seperti "Assalamualaikum / Selamat pagi rekan-rekan...", langsung ke spesifikasi, dan ajakan cek fisik), susunan poin kondisi, kalimat ajakan cek unit/WA, serta variasi format nomor WA (misal 085117607688, 0851-1760-7688, 0851 1760 7688, 0851.1760.7688) tanpa mengubah satu digit pun.',
    '- Contoh nuansa natural: "Ready stok unit siap kerja...", "Masuk unit terawat siap tarik muatan...", "Monggo yang lagi cari unit siap jalan...", "Silakan cek fisik & tes unit langsung di lokasi, nego santai sampai deal".',
    '- DILARANG KERAS memakai gaya brosur korporat, bahasa iklan formal/kaku, jargon perusahaan/bisnis, kalimat spam berlebihan, atau menyisakan placeholder bertanda kurung siku.',
    '',
    'ATURAN MUTLAK:',
    '1. Pertahankan 100% identik semua fakta unit: tipe/merek truk, tahun, karoseri, angka harga, KM/odometer, lokasi, dan seluruh digit nomor telepon/WA dari caption asli.',
    '2. Jangan mengarang spesifikasi, status pajak, atau klaim baru yang tidak ada di caption asli.',
    '3. Buat tepat satu variasi untuk setiap profileName yang diminta, masing-masing berbeda pembuka, susunan poin/kalimat, format WA, dan penutupnya.',
    platformGuidance,
  ].join('\n');

  const userPrompt = [
    `Daftar akun (${cleanProfiles.length} akun): ${cleanProfiles.join(', ')}`,
    '',
    'Caption asli:',
    normalizedBase,
  ].join('\n');

  const responseSchema = {
    type: 'OBJECT',
    properties: {
      variations: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            profileName: { type: 'STRING' },
            styleLabel: { type: 'STRING' },
            caption: { type: 'STRING' },
          },
          required: ['profileName', 'styleLabel', 'caption'],
        },
      },
    },
    required: ['variations'],
  };

  try {
    const rawResult = await callGeminiJson<{
      variations?: Array<{
        profileName?: string;
        styleLabel?: string;
        caption?: string;
      }>;
    }>({
      systemInstruction,
      userPrompt,
      responseSchema,
      temperature: 0.75,
    });

    const rawItems = Array.isArray(rawResult.variations) ? rawResult.variations : [];
    if (rawItems.length === 0) {
      return buildTemplateFallback('Gemini AI tidak mengembalikan variasi, menggunakan template lokal.');
    }

    const byProfile = new Map<string, { styleLabel?: string; caption?: string }>();
    for (const item of rawItems) {
      if (item && typeof item.profileName === 'string') {
        byProfile.set(item.profileName.trim(), item);
      }
    }

    const fallbackTemplates = generateAccountVariationsDetailed(
      normalizedBase,
      cleanProfiles.length
    );

    let aiAcceptedCount = 0;
    const finalVariations: AiAccountVariationItem[] = cleanProfiles.map((profileName, idx) => {
      const matched = byProfile.get(profileName) ?? rawItems[idx];
      let candidateCaption = typeof matched?.caption === 'string' ? matched.caption.trim() : '';
      if (normalizedPlatform === 'threads' && candidateCaption) {
        candidateCaption = sanitizeThreadsText(candidateCaption);
      }

      if (
        candidateCaption &&
        preservesAllNumbers(normalizedBase, candidateCaption) &&
        !hasBracketPlaceholder(candidateCaption)
      ) {
        aiAcceptedCount++;
        return {
          index: idx,
          profileName,
          styleLabel:
            typeof matched?.styleLabel === 'string' && matched.styleLabel.trim()
              ? matched.styleLabel.trim()
              : `Variasi AI ${idx + 1}`,
          caption: formatPhoneNumberVariant(candidateCaption, idx),
        };
      }

      const fallbackItem = fallbackTemplates[idx];
      return {
        index: idx,
        profileName,
        styleLabel: fallbackItem.styleLabel,
        caption:
          normalizedPlatform === 'threads'
            ? sanitizeThreadsText(fallbackItem.caption)
            : fallbackItem.caption,
      };
    });

    if (aiAcceptedCount === 0) {
      return buildTemplateFallback('Variasi AI tidak lolos validasi angka, menggunakan template lokal.');
    }

    return {
      variations: finalVariations,
      source: 'ai',
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return buildTemplateFallback(`Gemini AI gagal (${msg}), menggunakan variasi template lokal.`);
  }
}

export interface BulkGroupVariationsResult {
  variations: string[];
  source: 'ai' | 'template';
  warning?: string;
}

/**
 * Generate up to 15 unique sentence & WhatsApp-format variations for mass Facebook group posting
 * in one single Hermes AI call (falling back to local template engine when unavailable).
 */
export async function generateBulkGroupVariations(
  baseCaption: string,
  count = 15,
  platform: JobPlatform = 'facebook_group'
): Promise<BulkGroupVariationsResult> {
  const normalizedBase = baseCaption.replace(/\r\n/g, '\n').trim();
  if (!normalizedBase) {
    throw new Error('Caption utama tidak boleh kosong untuk membuat variasi.');
  }

  const targetCount = Math.min(15, Math.max(1, Math.floor(count)));

  const buildLocalPool = (warning?: string): BulkGroupVariationsResult => {
    const detailed = generateAccountVariationsDetailed(normalizedBase, targetCount);
    const variations = detailed.map((item, idx) => {
      const cleaned =
        platform === 'threads' ? sanitizeThreadsText(item.caption) : item.caption;
      return formatPhoneNumberVariant(cleaned, idx);
    });
    return {
      variations,
      source: 'template',
      ...(warning ? { warning } : {}),
    };
  };

  if (targetCount <= 1 || !getGeminiApiKey()) {
    return buildLocalPool();
  }

  const platformGuidance =
    platform === 'threads'
      ? 'Platform target adalah Threads: ringkas, gaya obrolan santai & natural, dan DILARANG KERAS menggunakan kata "bursa".'
      : platform === 'instagram_reels'
        ? 'Platform target adalah Reels IG: pertahankan hook singkat di awal, ajakan cek unit/WA santai, dan 3-5 tagar truk bekas yang natural.'
        : 'Platform target adalah Grup FB jual-beli truk: padat, ramah, luwes, jujur seperti penjual showroom sungguhan.';

  const systemInstruction = [
    'Kamu adalah penjual showroom truk bekas berpengalaman di grup Facebook jual-beli truk Indonesia.',
    `Tugasmu membuat tepat ${targetCount} variasi caption unik untuk posting ke banyak grup dengan bahasa lapak truk yang natural, padat, dan luwes—bukan bahasa brosur korporat yang kaku—sehingga setiap grup mendapat postingan yang terasa otentik dan aman dari deteksi duplikat.`,
    '',
    'ATURAN GAYA & VARIASI:',
    '- Pastikan setiap variasi punya struktur kalimat pembuka berbeda (kombinasikan gaya singkat padat, ramah sopan seperti "Assalamualaikum / Selamat pagi rekan-rekan...", langsung ke spesifikasi, dan ajakan cek fisik di lokasi), susunan poin kondisi yang bervariasi, kalimat penutup ajakan cek unit/WA yang luwes, serta variasi format nomor WA (misal 085117607688, 0851-1760-7688, 0851 1760 7688, 0851.1760.7688) tanpa mengubah satu digit pun.',
    '- Contoh nuansa natural: "Ready stok unit siap kerja...", "Masuk unit terawat siap tarik muatan...", "Monggo yang lagi cari unit siap jalan...", "Silakan cek fisik & tes unit langsung di lokasi, nego santai sampai deal".',
    '- DILARANG KERAS memakai gaya brosur korporat, bahasa iklan formal/kaku, jargon perusahaan/bisnis, kalimat spam berlebihan, atau menyisakan placeholder bertanda kurung siku.',
    '',
    'ATURAN MUTLAK:',
    '1. DILARANG KERAS mengubah, membulatkan, menambah, atau mengarang fakta unit: tipe/merek truk, tahun, karoseri, angka harga, KM/odometer, lokasi, maupun digit nomor telepon/WA dari caption asli.',
    '2. Jangan mengarang klaim palsu (misal pajak hidup, kilometer rendah, tangan pertama) jika tidak tertulis di caption asli.',
    '3. Buat seluruh variasi benar-benar berbeda gaya pembuka, susunan baris/poin, format nomor WA, dan kalimat penutupnya.',
    platformGuidance,
  ].join('\n');

  const userPrompt = [
    `Buat tepat ${targetCount} variasi caption yang berbeda dari caption berikut:`,
    '',
    normalizedBase,
  ].join('\n');

  const responseSchema = {
    type: 'OBJECT',
    properties: {
      variations: {
        type: 'ARRAY',
        items: { type: 'STRING' },
      },
    },
    required: ['variations'],
  };

  try {
    const rawResult = await callGeminiJson<{ variations?: unknown[] }>({
      systemInstruction,
      userPrompt,
      responseSchema,
      temperature: 0.78,
      maxOutputTokens: 8192,
    });

    const rawItems = Array.isArray(rawResult.variations) ? rawResult.variations : [];
    const fallbackPool = buildLocalPool().variations;

    let aiAcceptedCount = 0;
    const finalVariations: string[] = [];

    for (let i = 0; i < targetCount; i++) {
      const rawItem = rawItems[i];
      let candidate = typeof rawItem === 'string' ? rawItem.trim() : '';
      if (platform === 'threads' && candidate) {
        candidate = sanitizeThreadsText(candidate);
      }

      if (
        candidate &&
        preservesAllNumbers(normalizedBase, candidate) &&
        !hasBracketPlaceholder(candidate)
      ) {
        aiAcceptedCount++;
        finalVariations.push(formatPhoneNumberVariant(candidate, i));
      } else {
        finalVariations.push(fallbackPool[i]);
      }
    }

    if (aiAcceptedCount === 0) {
      return buildLocalPool(
        'Variasi massal AI tidak lolos validasi angka, menggunakan template lokal.'
      );
    }

    return {
      variations: finalVariations,
      source: 'ai',
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return buildLocalPool(
      `Gemini AI gagal (${msg}), menggunakan variasi template lokal.`
    );
  }
}
