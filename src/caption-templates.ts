export type CaptionTemplateStyleId =
  | 'lapangan'
  | 'forum'
  | 'detail'
  | 'nego'
  | 'ringkas_wa';

export interface CaptionTemplateItem {
  id: CaptionTemplateStyleId;
  name: string;
  shortLabel: string;
  description: string;
  template: string;
}

export interface CaptionVariationItem {
  index: number;
  styleId: CaptionTemplateStyleId;
  styleLabel: string;
  caption: string;
}

export const CAPTION_TEMPLATES: CaptionTemplateItem[] = [
  {
    id: 'lapangan',
    name: 'Singkat Padat Lapangan',
    shortLabel: 'Singkat Padat',
    description:
      'Langsung ke inti unit, tahun, karoseri, kondisi, harga, lokasi, dan kontak WA.',
    template: `Ready stok unit siap kerja:
Tipe / Tahun: 
Karoseri: 
Kondisi: 
Harga: 
Lokasi: 

Silakan cek fisik & tes unit langsung di lokasi, nego santai sampai deal.
Info & janji cek unit hubungi WA: `,
  },
  {
    id: 'forum',
    name: 'Ramah Sopan Grup FB',
    shortLabel: 'Ramah Grup FB',
    description:
      'Sapaan akrab khas grup jual-beli truk Facebook, menonjolkan kesiapan cek fisik dan tes jalan langsung.',
    template: `Assalamualaikum / selamat pagi rekan-rekan, izin share stok masuk unit terawat siap tarik muatan.

Unit: 
Tahun: 
Karoseri: 
Kondisi: 
Harga: 
Lokasi: 

Monggo yang lagi cari unit siap jalan, silakan cek fisik & tes jalan langsung di lokasi biar sama-sama mantap.
Minat serius langsung japri WA: `,
  },
  {
    id: 'detail',
    name: 'Langsung ke Spesifikasi',
    shortLabel: 'Langsung Spek',
    description:
      'Susunan poin spesifikasi lengkap dan rapi langsung ke detail truk.',
    template: `Ready stok truk siap pakai, berikut detail unitnya:
• Merek / Tipe: 
• Tahun: 
• Karoseri: 
• Transmisi: 
• Kondisi / KM: 
• Surat-surat: 

Harga buka: 
Lokasi cek unit: 
Kontak WA: `,
  },
  {
    id: 'nego',
    name: 'Ajakan Cek Fisik & Nego',
    shortLabel: 'Cek Fisik & Nego',
    description:
      'Mengajak calon pembeli cek fisik, cek mesin, dan tes jalan langsung lalu nego santai di tempat.',
    template: `Masuk unit terawat siap jalan, silakan dipantau dulu speknya:
Unit / Tahun: 
Karoseri: 
Kondisi: 
Harga: 
Lokasi: 

Silakan cek fisik, cek mesin, dan tes jalan langsung di lokasi. Harga nego santai di tempat sampai deal.
Hubungi WA untuk janjian cek unit: `,
  },
  {
    id: 'ringkas_wa',
    name: 'Ringkas Cepat + WA',
    shortLabel: 'Ringkas WA',
    description:
      'Format pendek untuk pembaca cepat di HP dengan ajakan langsung telepon atau WhatsApp.',
    template: `Ready stok unit siap kerja: 
Karoseri / Kondisi: 
Harga & Lokasi: 
Yang serius mau cek unit langsung ke lokasi, langsung telepon / WA: `,
  },
];

const VARIATION_STYLES: Array<{
  styleId: CaptionTemplateStyleId;
  styleLabel: string;
  bullet: string;
}> = [
  { styleId: 'lapangan', styleLabel: 'Singkat Padat', bullet: '•' },
  { styleId: 'forum', styleLabel: 'Ramah Grup FB', bullet: '-' },
  { styleId: 'detail', styleLabel: 'Langsung Spek', bullet: '▸' },
  { styleId: 'nego', styleLabel: 'Cek Fisik & Nego', bullet: '▪' },
  { styleId: 'ringkas_wa', styleLabel: 'Ringkas WA', bullet: '*' },
];

// Natural Indonesian used-truck showroom openers (zero fabricated specs, tax status, or locations).
export const NEUTRAL_OPENERS: string[] = [
  'Ready stok unit siap kerja:',
  'Masuk unit terawat siap tarik muatan:',
  'Ready di showroom, unit siap jalan:',
  'Stok baru masuk hari ini, langsung cek detailnya:',
  'Assalamualaikum / selamat pagi rekan-rekan, izin share stok truk siap kerja:',
  'Assalamualaikum rekan-rekan grup, masuk lagi unit terawat siap jalan:',
  'Halo rekan-rekan, monggo yang lagi cari unit siap kerja:',
  'Monggo yang lagi cari unit siap jalan, ada stok masuk hari ini:',
  'Langsung ke detail unit yang ready hari ini:',
  'Berikut rincian truk yang tersedia saat ini:',
  'Cek spesifikasi unit siap pakai berikut ini:',
  'Detail lengkap unit yang baru masuk garasi:',
  'Unit sudah standby di lokasi, silakan dipantau detailnya:',
  'Siap cek fisik dan tes mesin langsung di lokasi, berikut infonya:',
  'Yang cari truk bisa langsung cek fisik di tempat, ini unitnya:',
];

// Short factually neutral showroom connector lines (no invented claims).
export const NEUTRAL_CONNECTORS: string[] = [
  'Silakan disimak dulu detail unitnya di atas ya.',
  'Unit bisa langsung dipantau fisiknya di lokasi.',
  'Bisa ajak mekanik kepercayaan biar makin yakin saat cek unit.',
  'Kondisi bisa langsung dicek dan dites bareng di tempat.',
  'Harga masih bisa dibicarakan santai setelah lihat unitnya.',
  'Biar sama-sama enak, paling mantap langsung lihat fisik di lokasi.',
  'Tanya-tanya detail dulu juga boleh sebelum merapat.',
  'Unit standby, kapan saja siap dijadwalkan untuk cek langsung.',
  'Datang langsung lihat unit, cocok baru kita obrolin harga.',
  'Silakan cek mesin dan kelengkapan langsung di tempat.',
];

// Natural Indonesian used-truck showroom closing CTAs (no new numbers or fabricated claims).
export const NEUTRAL_CLOSERS: string[] = [
  'Silakan cek fisik & tes unit langsung di lokasi, nego santai sampai deal.',
  'Yang mau pantau fisik atau tes mesin langsung di lokasi, silakan hubungi nomor di atas.',
  'Minat serius langsung WA atau telepon kontak tertera, nego santai di tempat.',
  'Monggo janjian cek unit langsung ke lokasi biar sama-sama mantap, hubungi kontak di atas ya.',
  'Bisa bawa mekanik sendiri buat cek kondisi langsung di tempat. Info lanjut langsung WA nomor tertera.',
  'Silakan tanya-tanya dulu lewat WA di atas, cocok langsung merapat cek unit di lokasi.',
  'Cek fisik dan tes jalan dulu di lokasi, soal harga santai bisa nego setelah lihat unitnya.',
  'Untuk jadwal cek lokasi atau tanya detail lebih lanjut, langsung hubungi kontak di atas.',
  'Langsung japri nomor WA tertera buat atur jadwal cek unit di tempat.',
  'Silakan merapat cek unit langsung di lokasi, minat serius hubungi kontak yang tertera di atas.',
  'Yang lagi cari unit siap jalan, langsung kontak WA di atas biar bisa janjian cek fisik.',
  'Info ketersediaan unit dan janji cek fisik langsung, hubungi nomor di atas ya rekan-rekan.',
];

const BULLET_PREFIX_REGEX = /^([•\-\*▸▪✅🔹]+)\s+(.+)$/;
const SPEC_LINE_REGEX = /^[^:\n]{2,36}:\s+\S+/;

export function getCaptionTemplateById(id: string): CaptionTemplateItem | undefined {
  return CAPTION_TEMPLATES.find((item) => item.id === id);
}

export function getRandomCaptionTemplate(excludeId?: string): CaptionTemplateItem {
  const pool = excludeId
    ? CAPTION_TEMPLATES.filter((item) => item.id !== excludeId)
    : CAPTION_TEMPLATES;
  const candidates = pool.length > 0 ? pool : CAPTION_TEMPLATES;
  const idx = Math.floor(Math.random() * candidates.length);
  return candidates[idx];
}

function reorderArray<T>(items: readonly T[], variantIndex: number): T[] {
  if (items.length <= 1) {
    return [...items];
  }
  const cloned = [...items];
  switch (variantIndex % 5) {
    case 0:
      return cloned;
    case 1:
      return [...cloned.slice(1), cloned[0]];
    case 2: {
      if (cloned.length === 2) {
        return [cloned[1], cloned[0]];
      }
      const shift = 2 % cloned.length;
      return [...cloned.slice(shift), ...cloned.slice(0, shift)];
    }
    case 3:
      return [...cloned].reverse();
    case 4:
    default: {
      const evens: T[] = [];
      const odds: T[] = [];
      cloned.forEach((item, idx) => {
        if (idx % 2 === 0) {
          evens.push(item);
        } else {
          odds.push(item);
        }
      });
      return [...evens, ...odds];
    }
  }
}

interface ParsedParagraph {
  kind: 'list' | 'text';
  headerLines: string[];
  listItems: Array<{ rawLine: string; bodyText: string; hadBullet: boolean }>;
  rawText: string;
}

function parseParagraph(paragraph: string): ParsedParagraph {
  const lines = paragraph.split('\n');
  const parsedLines = lines.map((line) => {
    const trimmed = line.trim();
    const bulletMatch = BULLET_PREFIX_REGEX.exec(trimmed);
    if (bulletMatch) {
      return {
        rawLine: line,
        bodyText: bulletMatch[2],
        hadBullet: true,
        isListCandidate: true,
      };
    }
    return {
      rawLine: line,
      bodyText: trimmed,
      hadBullet: false,
      isListCandidate: SPEC_LINE_REGEX.test(trimmed),
    };
  });

  // Find a contiguous trailing or standalone block of >= 2 list candidate lines
  let firstListIdx = -1;
  let lastListIdx = -1;
  for (let i = 0; i < parsedLines.length; i++) {
    if (parsedLines[i].isListCandidate) {
      if (firstListIdx === -1) {
        firstListIdx = i;
      }
      lastListIdx = i;
    } else if (firstListIdx !== -1 && lastListIdx - firstListIdx + 1 < 2) {
      firstListIdx = -1;
      lastListIdx = -1;
    }
  }

  // Only treat as a list block if the candidate items are contiguous from firstListIdx to the end
  if (firstListIdx !== -1 && lastListIdx === parsedLines.length - 1) {
    const listSlice = parsedLines.slice(firstListIdx);
    if (listSlice.length >= 2 && listSlice.every((item) => item.isListCandidate)) {
      return {
        kind: 'list',
        headerLines: parsedLines.slice(0, firstListIdx).map((l) => l.rawLine),
        listItems: listSlice.map((item) => ({
          rawLine: item.rawLine,
          bodyText: item.bodyText,
          hadBullet: item.hadBullet,
        })),
        rawText: paragraph,
      };
    }
  }

  return {
    kind: 'text',
    headerLines: [],
    listItems: [],
    rawText: paragraph,
  };
}

function renderParagraphVariant(
  parsed: ParsedParagraph,
  variantIndex: number,
  bulletChar: string
): string {
  if (parsed.kind !== 'list') {
    return parsed.rawText;
  }

  const reorderedItems = reorderArray(parsed.listItems, variantIndex);
  const formattedLines = reorderedItems.map((item) => {
    if (variantIndex % 5 === 0) {
      return item.rawLine;
    }
    if (item.hadBullet || variantIndex % 5 !== 4) {
      return `${bulletChar} ${item.bodyText}`;
    }
    return item.bodyText;
  });

  return [...parsed.headerLines, ...formattedLines].join('\n');
}

function reorderMiddleParagraphs(paragraphs: string[], variantIndex: number): string[] {
  if (paragraphs.length < 3) {
    return [...paragraphs];
  }
  const first = paragraphs[0];
  const last = paragraphs[paragraphs.length - 1];
  const middle = paragraphs.slice(1, -1);
  if (middle.length <= 1) {
    return [...paragraphs];
  }
  return [first, ...reorderArray(middle, variantIndex), last];
}

function startsWithLine(text: string, prefixLine: string): boolean {
  const firstLine = text.split('\n')[0]?.trim().toLowerCase() ?? '';
  return firstLine === prefixLine.trim().toLowerCase();
}

function endsWithLine(text: string, suffixLine: string): boolean {
  const lines = text.split('\n').filter((l) => l.trim().length > 0);
  const lastLine = lines[lines.length - 1]?.trim().toLowerCase() ?? '';
  return lastLine === suffixLine.trim().toLowerCase();
}

/**
 * Generate N distinct caption variations from a marketing-authored base caption,
 * varying openers, list/paragraph ordering, bullet styles, and neutral closing CTAs
 * while keeping 100% of prices, years, specs, and WhatsApp numbers intact.
 */
export function generateAccountVariationsDetailed(
  baseCaption: string,
  accountCount: number
): CaptionVariationItem[] {
  const normalizedBase = baseCaption.replace(/\r\n/g, '\n').trim();
  const targetCount = Math.max(1, Math.floor(accountCount));

  if (!normalizedBase) {
    return Array.from({ length: targetCount }, (_, i) => {
      const style = VARIATION_STYLES[i % VARIATION_STYLES.length];
      return {
        index: i,
        styleId: style.styleId,
        styleLabel: style.styleLabel,
        caption: '',
      };
    });
  }

  if (targetCount === 1) {
    return [
      {
        index: 0,
        styleId: VARIATION_STYLES[0].styleId,
        styleLabel: VARIATION_STYLES[0].styleLabel,
        caption: normalizedBase,
      },
    ];
  }

  const rawParagraphs = normalizedBase
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  const parsedParagraphs = rawParagraphs.map(parseParagraph);

  const results: CaptionVariationItem[] = [];
  const usedCaptions = new Set<string>();

  for (let i = 0; i < targetCount; i++) {
    const style = VARIATION_STYLES[i % VARIATION_STYLES.length];

    if (i === 0) {
      usedCaptions.add(normalizedBase);
      results.push({
        index: 0,
        styleId: style.styleId,
        styleLabel: style.styleLabel,
        caption: normalizedBase,
      });
      continue;
    }

    const renderedParagraphs = parsedParagraphs.map((parsed) =>
      renderParagraphVariant(parsed, i, style.bullet)
    );
    const reorderedParagraphs = reorderMiddleParagraphs(renderedParagraphs, i);
    const coreBody = reorderedParagraphs.join('\n\n');

    const openerOffset = (i - 1) % NEUTRAL_OPENERS.length;
    const connectorOffset = (i - 1) % NEUTRAL_CONNECTORS.length;
    const closerOffset = (i - 1) % NEUTRAL_CLOSERS.length;
    const includeConnector = i % 3 === 0;

    const buildCandidate = (openerIdx: number, closerIdx: number, connectorIdx: number): string => {
      const parts: string[] = [];
      const opener = NEUTRAL_OPENERS[openerIdx % NEUTRAL_OPENERS.length];
      if (!startsWithLine(coreBody, opener)) {
        parts.push(opener);
      }
      parts.push(coreBody);
      if (includeConnector) {
        const connector = NEUTRAL_CONNECTORS[connectorIdx % NEUTRAL_CONNECTORS.length];
        if (!coreBody.toLowerCase().includes(connector.toLowerCase())) {
          parts.push(connector);
        }
      }
      const closer = NEUTRAL_CLOSERS[closerIdx % NEUTRAL_CLOSERS.length];
      if (!endsWithLine(coreBody, closer)) {
        parts.push(closer);
      }
      return formatPhoneNumberVariant(parts.join('\n\n'), i);
    };

    let candidate = buildCandidate(openerOffset, closerOffset, connectorOffset);
    let guard = 0;
    const maxAttempts = NEUTRAL_OPENERS.length * NEUTRAL_CLOSERS.length;

    while (usedCaptions.has(candidate) && guard < maxAttempts) {
      guard++;
      const nextOpenerIdx = (openerOffset + guard) % NEUTRAL_OPENERS.length;
      const nextConnectorIdx = (connectorOffset + guard) % NEUTRAL_CONNECTORS.length;
      const nextCloserIdx =
        (closerOffset + Math.floor(guard / NEUTRAL_OPENERS.length) + guard) %
        NEUTRAL_CLOSERS.length;
      candidate = buildCandidate(nextOpenerIdx, nextCloserIdx, nextConnectorIdx);
    }

    usedCaptions.add(candidate);
    results.push({
      index: i,
      styleId: style.styleId,
      styleLabel: style.styleLabel,
      caption: candidate,
    });
  }

  return results;
}

export function generateAccountVariations(baseCaption: string, accountCount: number): string[] {
  return generateAccountVariationsDetailed(baseCaption, accountCount).map((item) => item.caption);
}

const INDONESIAN_MOBILE_REGEX =
  /(?<!\d)(\+?62[\s.-]?8\d(?:[\s.-]?\d){7,11}|08\d(?:[\s.-]?\d){7,11})(?!\d)/g;

/**
 * Format Indonesian mobile/WhatsApp numbers into distinct separator styles (dashes, spaces, dots, plain)
 * without ever altering a single digit.
 */
export function formatPhoneNumberVariant(text: string, variantIndex: number): string {
  const mode = Math.abs(Math.floor(variantIndex)) % 6;
  return text.replace(INDONESIAN_MOBILE_REGEX, (rawMatch) => {
    const hasPlus = rawMatch.trim().startsWith('+');
    const digits = rawMatch.replace(/\D/g, '');
    if (digits.length < 10 || digits.length > 14) {
      return rawMatch;
    }

    if (digits.startsWith('62')) {
      const prefix = hasPlus ? '+62' : '62';
      const rest = digits.slice(2);
      const p1 = rest.slice(0, 3);
      const p2 = rest.slice(3, 7);
      const p3 = rest.slice(7);
      switch (mode) {
        case 0:
          return p3 ? `${prefix}-${p1}-${p2}-${p3}` : `${prefix}-${p1}-${p2}`;
        case 1:
          return p3 ? `${prefix} ${p1} ${p2} ${p3}` : `${prefix} ${p1} ${p2}`;
        case 2:
          return `${prefix}${rest}`;
        case 3:
          return p3 ? `${prefix}.${p1}.${p2}.${p3}` : `${prefix}.${p1}.${p2}`;
        case 4:
          return `${prefix} ${rest.slice(0, 3)}-${rest.slice(3)}`;
        case 5:
        default:
          return `${prefix}-${rest.slice(0, 4)}-${rest.slice(4)}`;
      }
    }

    const p1 = digits.slice(0, 4);
    const p2 = digits.slice(4, 8);
    const p3 = digits.slice(8);
    switch (mode) {
      case 0:
        return p3 ? `${p1}-${p2}-${p3}` : `${p1}-${p2}`;
      case 1:
        return p3 ? `${p1} ${p2} ${p3}` : `${p1} ${p2}`;
      case 2:
        return digits;
      case 3:
        return p3 ? `${p1}.${p2}.${p3}` : `${p1}.${p2}`;
      case 4: {
        const s2 = digits.slice(4, 7);
        const s3 = digits.slice(7);
        return s3 ? `${p1}-${s2}-${s3}` : `${p1}-${s2}`;
      }
      case 5:
      default: {
        const s2 = digits.slice(4, 7);
        const s3 = digits.slice(7);
        return s3 ? `${p1} ${s2} ${s3}` : `${p1} ${s2}`;
      }
    }
  });
}
