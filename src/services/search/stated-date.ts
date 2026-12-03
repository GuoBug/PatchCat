/**
 * @file    src/services/search/stated-date.ts
 * @version 1.0.0
 * @description
 *   Deterministic, zero-dependency, ReDoS-safe parser for extracting document/chunk
 *   stated dates (`stated_date`) to disambiguate historical vs. current specifications.
 *
 *   Extraction priority:
 *     1. Markdown YAML Front Matter (`effective_date`, `stated_date`, `last_updated`, `updated`, `date`)
 *     2. Line-start explicit temporal directives (`As of ...`, `Updated: ...`, `截至 ...`, `更新于：...`)
 *     3. Markdown headings (`#` ~ `###`) containing an explicit calendar date
 *     4. Document filename containing an explicit separated date (`YYYY-MM-DD`, `YYYY_MM_DD`, etc.)
 *
 *   Negative constraint:
 *     Ordinary body prose mentioning historical years or inline dates (e.g.
 *     "早在 2019 年我们曾尝试...", "Back in 2021-03-10 we migrated...") is strictly ignored.
 */

export type StatedDateSource = 'frontmatter' | 'directive' | 'heading' | 'filename';

export interface StatedDateResult {
  /** Standardized ISO calendar date string (YYYY-MM-DD) */
  stated_date?: string;
  /** Provenance indicating which structural tier yielded the date */
  stated_date_source?: StatedDateSource;
}

// Hard bounds to guarantee O(1) bounded execution and prevent ReDoS on pathological inputs
const MAX_FRONTMATTER_LINES = 40;
const MAX_FRONTMATTER_CHARS = 4096;
const MAX_BODY_SCAN_LINES = 80;
const MAX_LINE_CHARS = 300;
const MAX_FILENAME_CHARS = 256;

const MIN_YEAR = 1900;
const MAX_YEAR = 2100;

const ENGLISH_MONTHS: Readonly<Record<string, number>> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

// Frontmatter key priority (lower index = higher precedence)
const FRONTMATTER_KEY_PRIORITY: readonly string[] = [
  'effective_date',
  'effective-date',
  'stated_date',
  'stated-date',
  'last_updated',
  'last-updated',
  'updated',
  'date',
];

const FRONTMATTER_KEY_SET: ReadonlySet<string> = new Set(FRONTMATTER_KEY_PRIORITY);

// Simple linear-time date patterns (no nested quantifiers, bounded character classes)
const ISO_OR_SLASH_DATE_RE = /(?:^|[^0-9])(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?=$|[^0-9])/;
const CJK_DATE_RE = /(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日?/;
const EN_MONTH_DAY_YEAR_RE =
  /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(\d{1,2}),?\s+(\d{4})\b/i;

// Filename date pattern requires explicit separator (-, _, .) or CJK 年月日 to avoid matching bare numeric IDs
const FILENAME_SEP_DATE_RE = /(?:^|[^0-9])(\d{4})[-_.](\d{1,2})[-_.](\d{1,2})(?:$|[^0-9])/;

// Frontmatter key: value line (single line, bounded key)
const FRONTMATTER_KV_RE = /^\s*([a-zA-Z_-]{1,32})\s*:\s*(.{1,120})$/;

// Line-start explicit temporal directive prefixes (English + Chinese)
const DIRECTIVE_LINE_RE =
  /^(?:as\s+of|last\s+updated|updated|effective\s+date|effective|revised|published|version\s+date|date|截至日期|截至|截止日期|截止|最后更新|更新于|更新日期|生效日期|生效于|发布于|发布日期|修订日期|文档日期)\s*(?:[:：]|(?=\d|\s+[A-Za-z]))\s*(.{4,80})$/i;

// Markdown heading (# to ###)
const HEADING_LINE_RE = /^#{1,3}\s+(.{1,250})$/;

/**
 * Validates and formats a calendar date into strict `YYYY-MM-DD`.
 * Rejects impossible dates such as 2026-02-30 or out-of-range years.
 */
function normalizeCalendarDate(year: number, month: number, day: number): string | undefined {
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    year < MIN_YEAR ||
    year > MAX_YEAR ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    return undefined;
  }

  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return undefined;
  }

  const mm = String(month).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  return `${year}-${mm}-${dd}`;
}

/**
 * Extracts the first valid calendar date from a short bounded text fragment.
 */
function parseDateFromFragment(fragment: string): string | undefined {
  if (!fragment) return undefined;
  const bounded = fragment.slice(0, 120).trim();
  if (!bounded) return undefined;

  const isoMatch = ISO_OR_SLASH_DATE_RE.exec(bounded);
  if (isoMatch) {
    const normalized = normalizeCalendarDate(
      Number(isoMatch[1]),
      Number(isoMatch[2]),
      Number(isoMatch[3]),
    );
    if (normalized) return normalized;
  }

  const cjkMatch = CJK_DATE_RE.exec(bounded);
  if (cjkMatch) {
    const normalized = normalizeCalendarDate(
      Number(cjkMatch[1]),
      Number(cjkMatch[2]),
      Number(cjkMatch[3]),
    );
    if (normalized) return normalized;
  }

  const enMatch = EN_MONTH_DAY_YEAR_RE.exec(bounded);
  if (enMatch) {
    const monthKey = (enMatch[1] || '').toLowerCase();
    const monthNum = ENGLISH_MONTHS[monthKey];
    if (monthNum) {
      const normalized = normalizeCalendarDate(Number(enMatch[3]), monthNum, Number(enMatch[2]));
      if (normalized) return normalized;
    }
  }

  return undefined;
}

/**
 * Tier 1: Extract date from Markdown YAML Front Matter.
 */
function extractFromFrontmatter(lines: string[]): { date?: string; bodyStartIndex: number } {
  if (lines.length === 0) return { bodyStartIndex: 0 };

  // Allow optional BOM or blank lines before opening ---
  let startIdx = 0;
  while (startIdx < Math.min(lines.length, 3)) {
    const cleaned = (lines[startIdx] || '').replace(/^\uFEFF/, '').trim();
    if (cleaned === '') {
      startIdx++;
      continue;
    }
    break;
  }

  const firstLine = (lines[startIdx] || '').replace(/^\uFEFF/, '').trim();
  if (firstLine !== '---') {
    return { bodyStartIndex: 0 };
  }

  let endIdx = -1;
  let scannedChars = 0;
  const maxIdx = Math.min(lines.length, startIdx + MAX_FRONTMATTER_LINES + 2);
  for (let i = startIdx + 1; i < maxIdx; i++) {
    const rawLine = lines[i] || '';
    scannedChars += rawLine.length;
    if (scannedChars > MAX_FRONTMATTER_CHARS) break;
    const trimmed = rawLine.trim();
    if (trimmed === '---' || trimmed === '...') {
      endIdx = i;
      break;
    }
  }

  if (endIdx === -1) {
    return { bodyStartIndex: 0 };
  }

  const foundByKey = new Map<string, string>();
  for (let i = startIdx + 1; i < endIdx; i++) {
    const line = (lines[i] || '').slice(0, MAX_LINE_CHARS);
    const kvMatch = FRONTMATTER_KV_RE.exec(line);
    if (!kvMatch) continue;
    const key = (kvMatch[1] || '').toLowerCase();
    if (!FRONTMATTER_KEY_SET.has(key)) continue;

    // Strip surrounding quotes and optional YAML inline comments
    const rawVal = (kvMatch[2] || '').trim().replace(/^['"]|['"]$/g, '');
    const parsed = parseDateFromFragment(rawVal);
    if (parsed && !foundByKey.has(key)) {
      foundByKey.set(key, parsed);
    }
  }

  for (const key of FRONTMATTER_KEY_PRIORITY) {
    const date = foundByKey.get(key);
    if (date) {
      return { date, bodyStartIndex: endIdx + 1 };
    }
  }

  return { bodyStartIndex: endIdx + 1 };
}

/**
 * Strips leading Markdown blockquote / list / emphasis markers from a single line
 * without backtracking risk.
 */
function stripLeadingMarkdownDecorators(line: string): string {
  let s = line.trim();
  // Strip up to 3 leading blockquote/list prefixes
  for (let i = 0; i < 3; i++) {
    if (s.startsWith('>')) {
      s = s.slice(1).trimStart();
    } else if (s.startsWith('- ') || s.startsWith('* ') || s.startsWith('+ ')) {
      s = s.slice(2).trimStart();
    } else {
      break;
    }
  }
  // Strip leading emphasis markers (**, *, __, _)
  while (s.startsWith('**') || s.startsWith('__')) {
    s = s.slice(2).trimStart();
  }
  while (s.startsWith('*') || s.startsWith('_')) {
    s = s.slice(1).trimStart();
  }
  // Also strip wrapping bold markers around the directive label (e.g. "Updated**: 2026-10-15")
  return s.replace(/\*\*/g, '').replace(/__/g, '').trim();
}

/**
 * Tier 4: Extract explicit date from a document filename.
 */
export function extractStatedDateFromFilename(filename?: string): string | undefined {
  if (!filename || typeof filename !== 'string') return undefined;
  const bounded = filename.slice(0, MAX_FILENAME_CHARS);

  const sepMatch = FILENAME_SEP_DATE_RE.exec(bounded);
  if (sepMatch) {
    const normalized = normalizeCalendarDate(
      Number(sepMatch[1]),
      Number(sepMatch[2]),
      Number(sepMatch[3]),
    );
    if (normalized) return normalized;
  }

  const cjkMatch = CJK_DATE_RE.exec(bounded);
  if (cjkMatch) {
    const normalized = normalizeCalendarDate(
      Number(cjkMatch[1]),
      Number(cjkMatch[2]),
      Number(cjkMatch[3]),
    );
    if (normalized) return normalized;
  }

  return undefined;
}

/**
 * Extracts deterministic `stated_date` (YYYY-MM-DD) and its provenance source
 * from document/chunk content and optional filename.
 *
 * Returns `{}` when no explicit stated date is found (never guesses from body prose).
 */
export function extractStatedDate(content?: string, filename?: string): StatedDateResult {
  const safeContent = typeof content === 'string' ? content : '';

  if (safeContent.length > 0) {
    // Only split a bounded prefix of the content to stay O(1) on multi-megabyte strings
    const prefix = safeContent.slice(0, 24_576);
    const lines = prefix.split(/\r?\n/);

    // Tier 1: YAML Front Matter
    const fm = extractFromFrontmatter(lines);
    if (fm.date) {
      return {
        stated_date: fm.date,
        stated_date_source: 'frontmatter',
      };
    }

    // Tier 2 (Line-start Directives) & Tier 3 (Markdown Headings)
    // Scan body lines while skipping fenced code blocks
    let directiveDate: string | undefined;
    let headingDate: string | undefined;
    let inCodeFence = false;
    const scanLimit = Math.min(lines.length, fm.bodyStartIndex + MAX_BODY_SCAN_LINES);

    for (let i = fm.bodyStartIndex; i < scanLimit; i++) {
      const rawLine = (lines[i] || '').slice(0, MAX_LINE_CHARS);
      const trimmed = rawLine.trim();

      if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
        inCodeFence = !inCodeFence;
        continue;
      }
      if (inCodeFence || !trimmed) continue;

      // Tier 2: Line-start directive
      if (!directiveDate) {
        const cleaned = stripLeadingMarkdownDecorators(trimmed);
        const dirMatch = DIRECTIVE_LINE_RE.exec(cleaned);
        if (dirMatch) {
          const parsed = parseDateFromFragment(dirMatch[1] || '');
          if (parsed) {
            directiveDate = parsed;
            break; // Directive has higher priority than heading; short-circuit immediately
          }
        }
      }

      // Tier 3: Markdown heading (# ~ ###)
      if (!headingDate) {
        const headingMatch = HEADING_LINE_RE.exec(trimmed);
        if (headingMatch) {
          const parsed = parseDateFromFragment(headingMatch[1] || '');
          if (parsed) {
            headingDate = parsed;
          }
        }
      }
    }

    if (directiveDate) {
      return {
        stated_date: directiveDate,
        stated_date_source: 'directive',
      };
    }

    if (headingDate) {
      return {
        stated_date: headingDate,
        stated_date_source: 'heading',
      };
    }
  }

  // Tier 4: Filename
  const filenameDate = extractStatedDateFromFilename(filename);
  if (filenameDate) {
    return {
      stated_date: filenameDate,
      stated_date_source: 'filename',
    };
  }

  return {};
}
