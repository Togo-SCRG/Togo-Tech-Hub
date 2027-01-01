/**
 * Reading a time log out of a spreadsheet.
 *
 * The sheets these come from are written for people, not for machines: a merged
 * title row, a subtitle naming the project and the week, then the real header,
 * then the rows, then a TOTAL line and a note about the weekly cap. One workbook
 * holds a sheet per week.
 *
 * So the parser can't assume row 1 is the header or that every row is data. It
 * finds the header, and then takes a row only if it yields **both** a date and a
 * positive duration — which is what separates a real entry from a title, a
 * total, a cap note or a blank spacer, without needing to recognise any of them
 * by name.
 */

export interface SheetGrid {
  name: string;
  /** Raw cells. Strings, numbers, Dates or null, exactly as the sheet had them. */
  rows: unknown[][];
}

export type TimeField = "date" | "hours" | "phase" | "note";

/** Field → column index. -1 means "not mapped". */
export type ColumnMapping = Record<TimeField, number>;

export interface ParsedEntry {
  date: string;
  durationMinutes: number;
  phase: string;
  note: string;
  /** For the preview — which sheet and row this came from. */
  sheet: string;
  rowNumber: number;
}

export interface SkippedRow {
  sheet: string;
  rowNumber: number;
  reason: string;
  preview: string;
}

// ---------------------------------------------------------------- reading

/**
 * `xlsx` is a large library, so it's imported on demand — the same reasoning as
 * exportExcel.ts. This only runs once someone actually picks a file.
 */
export async function readWorkbook(file: File): Promise<SheetGrid[]> {
  const XLSX = await import("xlsx");
  const buffer = await file.arrayBuffer();
  // cellDates so real date cells arrive as Dates rather than serial numbers.
  const workbook = XLSX.read(buffer, { cellDates: true });

  return workbook.SheetNames.map((name) => {
    const sheet = workbook.Sheets[name];
    const rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
      header: 1,
      raw: true,
      defval: null,
      // Blank rows kept: dropping them would shift every row number and make the
      // "row 14 was skipped" messages point at the wrong line in Excel.
      blankrows: true,
    });
    return { name, rows };
  });
}

/** "A", "B", … "AA" — how the column reads in Excel's own header. */
export function excelColumnName(index: number): string {
  let name = "";
  let n = index;
  while (n >= 0) {
    name = String.fromCharCode((n % 26) + 65) + name;
    n = Math.floor(n / 26) - 1;
  }
  return name;
}

/**
 * Minutes in a cell Excel holds as a time of day or a duration — "2:00" typed
 * into a cell becomes one — or null for an ordinary date.
 *
 * Excel stores those as a fraction of a day from its day zero (30 Dec 1899),
 * and the reader turns that into a Date on that day. Measured from the same
 * local day zero, the difference is the duration, including ones over 24 hours
 * in a [h]:mm cell.
 */
export function excelTimeMinutes(cell: Date): number | null {
  const minutes = Math.round((cell.getTime() - new Date(1899, 11, 30).getTime()) / 60000);
  // Up to two days: a duration, not a calendar date that happens to be early.
  return minutes >= 0 && minutes <= 48 * 60 ? minutes : null;
}

export function cellText(cell: unknown): string {
  if (cell === null || cell === undefined) return "";
  if (cell instanceof Date) {
    const minutes = excelTimeMinutes(cell);
    if (minutes !== null) return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}`;
    return cell.toDateString();
  }
  return String(cell).trim();
}

// ---------------------------------------------------------------- detection

const HEADER_HINTS: Record<TimeField, string[]> = {
  date: ["period", "date", "day", "when"],
  hours: ["hours", "hour", "hrs", "duration", "time spent", "time"],
  phase: ["phase", "category", "type", "area", "task type"],
  note: ["work done", "description", "details", "notes", "note", "summary", "task", "work"],
};

function normalise(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * The row that looks like column headings: the one matching the most field
 * hints, needing at least two so a stray "Total hours" line can't win.
 *
 * Only the first 25 rows are considered — a header further down than that means
 * the file isn't the shape this importer is for.
 */
export function detectHeaderRow(rows: unknown[][]): number {
  let best = -1;
  let bestScore = 1;

  for (let i = 0; i < Math.min(rows.length, 25); i++) {
    const cells = (rows[i] || []).map((c) => normalise(cellText(c)));
    if (cells.every((c) => c === "")) continue;

    let score = 0;
    for (const hints of Object.values(HEADER_HINTS)) {
      if (cells.some((cell) => cell !== "" && hints.some((h) => cell.includes(h)))) score++;
    }
    if (score > bestScore) {
      bestScore = score;
      best = i;
    }
  }
  return best;
}

/** Best guess at which column holds which field, by header text. */
export function detectMapping(headerCells: unknown[]): ColumnMapping {
  const normalised = (headerCells || []).map((c) => normalise(cellText(c)));
  const mapping: ColumnMapping = { date: -1, hours: -1, phase: -1, note: -1 };
  const taken = new Set<number>();

  // Longest hint first, so "work done" beats the bare "work", and "duration"
  // isn't claimed by a column actually headed "time spent".
  for (const field of ["hours", "date", "phase", "note"] as TimeField[]) {
    const hints = [...HEADER_HINTS[field]].sort((a, b) => b.length - a.length);
    for (const hint of hints) {
      const index = normalised.findIndex((cell, i) => !taken.has(i) && cell !== "" && cell.includes(hint));
      if (index !== -1) {
        mapping[field] = index;
        taken.add(index);
        break;
      }
    }
  }
  return mapping;
}

/**
 * A year from the rows above the header — the subtitle usually carries one
 * ("Jul 1–3, 2026"), because the date cells themselves often don't.
 */
export function detectYear(rows: unknown[][], headerRowIndex: number): number | null {
  const limit = headerRowIndex >= 0 ? headerRowIndex : Math.min(rows.length, 10);
  for (let i = 0; i < limit; i++) {
    for (const cell of rows[i] || []) {
      const match = cellText(cell).match(/\b(20\d{2})\b/);
      if (match) return Number(match[1]);
    }
  }
  return null;
}

// ---------------------------------------------------------------- cell parsing

/**
 * Month names and abbreviations, English and French — the team writes both.
 * Keys are lowercase with accents removed, so "déc", "Déc." and "dec" all match.
 */
const MONTHS: Record<string, number> = {
  jan: 1, janv: 1, january: 1, janvier: 1,
  feb: 2, fev: 2, fevr: 2, february: 2, fevrier: 2,
  mar: 3, march: 3, mars: 3,
  apr: 4, avr: 4, april: 4, avril: 4,
  may: 5, mai: 5,
  jun: 6, june: 6, juin: 6,
  jul: 7, juil: 7, july: 7, juillet: 7,
  aug: 8, aou: 8, august: 8, aout: 8,
  sep: 9, sept: 9, september: 9, septembre: 9,
  oct: 10, october: 10, octobre: 10,
  nov: 11, november: 11, novembre: 11,
  dec: 12, december: 12, decembre: 12,
};

/** Which way round an all-number date like 3/4/2026 is read. */
export type DateOrder = "mdy" | "dmy";

/** `yyyy-mm-dd`, or null for a day that doesn't exist (Feb 30, month 13…). */
function iso(year: number, month: number, day: number): string | null {
  if (!Number.isInteger(year) || year < 1900 || year > 2100) return null;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCMonth() !== month - 1) return null;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** A two-digit year as 20xx; anything else as written. */
const fullYear = (y: string) => (y.length === 2 ? 2000 + Number(y) : Number(y));

function fromSerial(serial: number): string | null {
  // An Excel serial date, but only in a plausible range — otherwise a bare
  // number in this column is far more likely to be a stray value than a date
  // in 1902. 20000 ≈ 1954, 60000 ≈ 2064.
  if (serial < 20000 || serial > 60000) return null;
  const d = new Date(Date.UTC(1899, 11, 30) + Math.round(serial) * 86400000);
  return iso(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}

function localIso(d: Date) {
  return iso(d.getFullYear(), d.getMonth() + 1, d.getDate());
}

/**
 * Lowercase, accents off, brackets, times and ordinals dropped: what's left is
 * just the date's words and numbers. "Lundi 1er Décembre 2026 (semaine 49), 09:30"
 * becomes "lundi 1 decembre 2026  ".
 */
function cleanDateText(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\([^)]*\)/g, " ")
    .replace(/t?\d{1,2}:\d{2}(:\d{2}(\.\d+)?)?\s*(am|pm|z)?/g, " ")
    .replace(/(\d)(st|nd|rd|th|er|eme|e)\b/g, "$1")
    .trim();
}

/** "d/m/y" and "m/d/y" shapes — two numbers first, optional year. */
const NUMERIC_DATE = /^(\d{1,2})[-/.\s](\d{1,2})(?:[-/.\s](\d{2}|\d{4}))?$/;

/**
 * Whether a column of dates is written day-first or month-first, judged from
 * the ones that can only be one: 14/12 is day-first, 12/14 month-first. Null
 * when nothing in the column settles it.
 */
export function detectDateOrder(cells: unknown[]): DateOrder | null {
  let dmy = 0;
  let mdy = 0;
  for (const cell of cells) {
    if (typeof cell !== "string") continue;
    const m = cleanDateText(cell).match(NUMERIC_DATE);
    if (!m) continue;
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (a > 12 && b <= 12) dmy++;
    else if (b > 12 && a <= 12) mdy++;
  }
  if (dmy === 0 && mdy === 0) return null;
  return dmy >= mdy ? "dmy" : "mdy";
}

/**
 * A date cell to `yyyy-mm-dd`, in whatever form someone typed it.
 *
 * - Real Excel dates, and Excel serial numbers (46370), as numbers or text.
 * - Year first: 2026-12-14, 2026/12/14, 2026.12.14, 20261214, and ISO with a time.
 * - Month names, English or French, either way round, with or without a
 *   weekday, ordinal, punctuation or year: "Dec 14", "14-Dec-26",
 *   "December 14th, 2026", "lundi 14 décembre 2026", "1er déc.".
 * - All numbers: 14/12/2026, 12/14/2026, 14.12.26, 12-14. When the first
 *   number is over 12 it must be the day, and the second over 12 the month.
 *   Only a date that could be either (3/4/2026) is read by `order` — the
 *   importer works that out from the rest of the column; month-first when
 *   nothing says otherwise, matching how the hub shows dates ("Dec 14, 2026").
 * - "today" and "yesterday" (also "aujourd'hui", "hier").
 *
 * `fallbackYear` is for a date written without one ("Jul 1 (Wed)").
 */
export function parseDateCell(cell: unknown, fallbackYear: number, order: DateOrder = "mdy"): string | null {
  if (cell === null || cell === undefined || cell === "") return null;

  if (cell instanceof Date) return Number.isNaN(cell.getTime()) ? null : localIso(cell);
  if (typeof cell === "number") return fromSerial(cell);

  const text = cleanDateText(String(cell));
  if (text === "") return null;

  // Words for relative days.
  if (/^(today|aujourd'?hui)$/.test(text)) return localIso(new Date());
  if (/^(yesterday|hier)$/.test(text)) {
    const d = new Date();
    d.setDate(d.getDate() - 1);
    return localIso(d);
  }

  // A serial number that arrived as text.
  if (/^\d{5}(\.\d+)?$/.test(text)) return fromSerial(Number(text));

  // Year first: 2026-12-14, 2026/12/14, 2026.12.14 (and anything after it).
  const ymd = text.match(/\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b/);
  if (ymd) return iso(Number(ymd[1]), Number(ymd[2]), Number(ymd[3]));
  const compact = text.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (compact) return iso(Number(compact[1]), Number(compact[2]), Number(compact[3]));

  // A month name anywhere: take the day and year from the numbers around it.
  const tokens = text.split(/[^a-z0-9]+/).filter(Boolean);
  // The last month word, not the first: French Tuesday is "mar", which is also
  // March — in "mar 14 déc" the month is the second one.
  const isMonth = (t: string) => /^[a-z]+$/.test(t) && MONTHS[t] !== undefined;
  const monthIndex = tokens.length - 1 - [...tokens].reverse().findIndex(isMonth);
  if (tokens.some(isMonth)) {
    const month = MONTHS[tokens[monthIndex]];
    const numbers = tokens.filter((t) => /^\d+$/.test(t));
    const year4 = numbers.find((n) => n.length === 4);
    const rest = numbers.filter((n) => n !== year4 && n.length <= 2);
    const day = rest[0];
    if (!day) return null;
    const year = year4 ? Number(year4) : rest[1] ? fullYear(rest[1]) : fallbackYear;
    return iso(year, month, Number(day));
  }

  // All numbers: 14/12/2026, 12/14/2026, 14.12.26, 12-14.
  const m = text.match(NUMERIC_DATE);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    const year = m[3] ? fullYear(m[3]) : fallbackYear;
    const dayFirst = a > 12 ? true : b > 12 ? false : order === "dmy";
    return dayFirst ? iso(year, b, a) : iso(year, a, b);
  }

  return null;
}

/** An hours cell to whole minutes. Returns null when it isn't a usable number. */
export function parseHoursCell(cell: unknown): number | null {
  if (cell === null || cell === undefined || cell === "") return null;

  // "2:00" typed into a cell Excel treated as a time.
  if (cell instanceof Date) {
    const minutes = excelTimeMinutes(cell);
    return minutes ? minutes : null;
  }

  if (typeof cell === "number") {
    return cell > 0 ? Math.round(cell * 60) : null;
  }

  const text = String(cell).trim().toLowerCase();
  if (text === "") return null;

  // "1:30" — an hours:minutes duration.
  const clock = text.match(/^(\d+):([0-5]?\d)$/);
  if (clock) {
    const minutes = Number(clock[1]) * 60 + Number(clock[2]);
    return minutes > 0 ? minutes : null;
  }

  // "90m", "90 mins" — already minutes, so don't multiply.
  const mins = text.match(/^(\d+(?:\.\d+)?)\s*(m|min|mins|minute|minutes)$/);
  if (mins) {
    const minutes = Math.round(Number(mins[1]));
    return minutes > 0 ? minutes : null;
  }

  const hours = text.match(/^(\d+(?:\.\d+)?)\s*(h|hr|hrs|hour|hours)?$/);
  if (hours) {
    const minutes = Math.round(Number(hours[1]) * 60);
    return minutes > 0 ? minutes : null;
  }

  return null;
}

// ---------------------------------------------------------------- parsing

export interface ParseResult {
  entries: ParsedEntry[];
  skipped: SkippedRow[];
}

/**
 * Every data row of one sheet.
 *
 * A row is taken only when it has both a date and a positive duration. That one
 * rule is what silently drops the title, the subtitle, the header, blank
 * spacers, the TOTAL line and the cap note — none of which have both.
 *
 * Rows that have *some* of what's needed are reported as skipped with a reason,
 * so a genuine mistake (a typo'd date, hours written as "TBD") is visible rather
 * than quietly dropped.
 */
export function parseSheet(
  grid: SheetGrid,
  headerRowIndex: number,
  mapping: ColumnMapping,
  fallbackYear: number
): ParseResult {
  const entries: ParsedEntry[] = [];
  const skipped: SkippedRow[] = [];

  const start = headerRowIndex >= 0 ? headerRowIndex + 1 : 0;
  // Ambiguous dates (3/4) follow the rest of the column — see detectDateOrder.
  const dateOrder =
    mapping.date >= 0 ? detectDateOrder(grid.rows.slice(start).map((r) => (r || [])[mapping.date])) ?? "mdy" : "mdy";

  for (let i = start; i < grid.rows.length; i++) {
    const row = grid.rows[i] || [];
    // 1-based, like Excel's own row numbers, so a reported row can be found.
    const rowNumber = i + 1;

    const at = (field: TimeField) => (mapping[field] >= 0 ? row[mapping[field]] : null);

    const dateCell = at("date");
    const hoursCell = at("hours");
    const phase = cellText(at("phase"));
    const note = cellText(at("note"));

    const allText = [dateCell, hoursCell, phase, note].map(cellText).join(" ").trim();
    if (allText === "") continue; // blank spacer — not worth reporting

    // Belt and braces: a totals line that somehow carries a date shouldn't
    // become a 18-hour entry.
    if (/^(total|grand total|sum|weekly cap)/i.test(phase) || /^(total|grand total|sum)/i.test(note)) {
      continue;
    }

    const date = parseDateCell(dateCell, fallbackYear, dateOrder);
    const durationMinutes = parseHoursCell(hoursCell);

    if (date && durationMinutes) {
      entries.push({ date, durationMinutes, phase, note, sheet: grid.name, rowNumber });
      continue;
    }

    // Only worth flagging if the row looked like it was trying to be an entry.
    const looksLikeData = !!date || !!durationMinutes || note !== "";
    if (looksLikeData) {
      skipped.push({
        sheet: grid.name,
        rowNumber,
        reason: !date && !durationMinutes ? "No date or hours" : !date ? "Couldn't read the date" : "Couldn't read the hours",
        preview: allText.slice(0, 80),
      });
    }
  }

  return { entries, skipped };
}
