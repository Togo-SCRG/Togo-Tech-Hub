/**
 * The daily updates spreadsheet: a template to fill in, and the reader that
 * turns a filled-in one back into updates.
 *
 * One row is one update, on whatever date its Date cell says — so a week (or a
 * month) of updates can be written up in Excel and brought in at once, instead
 * of one form per day.
 *
 * The reader matches columns by their heading, not their position, so moving or
 * deleting an optional column doesn't break an import. Only Date, Project / Task
 * and Update are required; everything else falls back to the form's defaults.
 */

import { toDateInputValue } from "@/lib/utils";
import { cellText, detectDateOrder, parseDateCell, parseHoursCell, readWorkbook, type SheetGrid } from "@/lib/importTimeSheet";

export type UpdateField =
  | "date"
  | "member"
  | "type"
  | "name"
  | "update"
  | "whatsLeft"
  | "blockers"
  | "hours";

/** Template headings, in order. Member is only included for people who may log for others. */
const COLUMNS: { field: UpdateField; heading: string; width: number }[] = [
  { field: "date", heading: "Date", width: 12 },
  { field: "member", heading: "Member (optional)", width: 20 },
  { field: "type", heading: "Type", width: 9 },
  { field: "name", heading: "Project / Task", width: 26 },
  { field: "update", heading: "Update", width: 50 },
  { field: "whatsLeft", heading: "What's Left To Do", width: 36 },
  { field: "blockers", heading: "Concerns / Blockers", width: 30 },
  { field: "hours", heading: "Hours", width: 8 },
];

/**
 * What each column's heading may look like in a sheet someone has edited.
 * Longest first when matching, so "project / task" wins over "task".
 */
const HEADING_HINTS: Record<UpdateField, string[]> = {
  date: ["date", "day"],
  member: ["member", "engineer", "person", "name of", "logged by", "who"],
  type: ["type", "kind"],
  name: ["project / task", "project/task", "project", "task"],
  update: ["update", "work done", "what was done", "description"],
  whatsLeft: ["what's left", "whats left", "left to do", "remaining", "next"],
  blockers: ["concerns", "blockers", "blocker", "risks"],
  hours: ["hours", "hrs", "time spent", "duration"],
};

const SHEET_NAME = "Daily Updates";

// ---------------------------------------------------------------- template

/** Rows given the Type dropdown — comfortably more than one import can take (500). */
const TEMPLATE_ROWS = 1000;
const TYPE_CHOICES = ["Project", "Task"];

type ExcelDataValidation = import("exceljs").DataValidation;

export interface TemplateOptions {
  includeMember: boolean;
  projects: string[];
  tasks: string[];
  members: string[];
}

/**
 * Builds the template workbook.
 *
 * Written with ExcelJS rather than SheetJS, which reads every upload: the free
 * SheetJS build can't write data validation, and the Type column is a real
 * Project / Task dropdown. ExcelJS is large, so it's loaded only here, when
 * someone actually downloads the template.
 *
 * The data sheet is left empty below its header on purpose: an example row
 * would be imported along with everything else if nobody deleted it. The
 * example, and the lists of projects and tasks, live on a second sheet instead.
 */
export async function buildDailyUpdateTemplate(options: TemplateOptions): Promise<ArrayBuffer> {
  // ExcelJS is CommonJS: bundlers put it on `.default`, plain Node doesn't.
  const mod = await import("exceljs");
  const ExcelJS = ((mod as unknown as { default?: typeof mod }).default ?? mod) as typeof mod;
  const columns = COLUMNS.filter((c) => c.field !== "member" || options.includeMember);

  const workbook = new ExcelJS.Workbook();
  const data = workbook.addWorksheet(SHEET_NAME, {
    // Keeps the header in view while filling in a long sheet.
    views: [{ state: "frozen", ySplit: 1 }],
  });
  data.columns = columns.map((c) => ({ header: c.heading, key: c.field, width: c.width }));
  const header = data.getRow(1);
  header.font = { bold: true };
  header.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFDBF0FC" } };

  const letter = (field: UpdateField) => {
    const index = columns.findIndex((c) => c.field === field);
    return index === -1 ? null : String.fromCharCode(65 + index);
  };

  // Dates typed in any form Excel recognises display the same way.
  const dateCol = letter("date");
  if (dateCol) data.getColumn(dateCol).numFmt = "yyyy-mm-dd";
  const updateCol = letter("update");
  if (updateCol) data.getColumn(updateCol).alignment = { wrapText: true, vertical: "top" };

  // The Type dropdown. Blank is still allowed — it means Project — but anything
  // typed that isn't one of the two choices is refused by Excel itself.
  const typeCol = letter("type");
  if (typeCol) {
    const validation = {
      type: "list" as const,
      allowBlank: true,
      formulae: [`"${TYPE_CHOICES.join(",")}"`],
      showErrorMessage: true,
      errorStyle: "stop" as const,
      errorTitle: "Project or Task",
      error: "Pick Project or Task from the list, or leave it blank for a project.",
      showInputMessage: true,
      promptTitle: "Type",
      prompt: "Project, or Task for non-project work (meetings, support, admin). Blank = Project.",
    };
    // One validation for the whole range. Setting it cell by cell (the typed
    // API) makes ExcelJS merge the cells itself, and it sorts addresses as text
    // — "B10" before "B2" — so it wrote overlapping ranges, which Excel can
    // reject as a damaged file. The range form is in ExcelJS, just missing from
    // its type definitions.
    const sheetWithRanges = data as unknown as {
      dataValidations: { add(range: string, validation: ExcelDataValidation): void };
    };
    sheetWithRanges.dataValidations.add(`${typeCol}2:${typeCol}${TEMPLATE_ROWS}`, validation);
  }

  // The Project / Task dropdown, which follows the row's Type: the projects
  // for Project (or a blank Type, which means Project), the tasks for Task.
  //
  // The two lists live on a hidden sheet as named ranges, and the dropdown's
  // formula picks between them by the Type cell on the same row. Typing a name
  // that isn't listed is allowed after a warning — that's how a new project
  // gets started, exactly as typing a new name in the Log update form does.
  const nameCol = letter("name");
  if (nameCol && typeCol) {
    const lists = workbook.addWorksheet("Lists", { state: "hidden" });
    lists.getCell("A1").value = "Projects";
    lists.getCell("B1").value = "Tasks";
    options.projects.forEach((p, i) => (lists.getCell(`A${i + 2}`).value = p));
    options.tasks.forEach((t, i) => (lists.getCell(`B${i + 2}`).value = t));
    // At least one row each, so a list with nothing in it is still a valid range.
    workbook.definedNames.add(`Lists!$A$2:$A$${Math.max(options.projects.length, 1) + 1}`, "ProjectList");
    workbook.definedNames.add(`Lists!$B$2:$B$${Math.max(options.tasks.length, 1) + 1}`, "TaskList");

    const sheetWithRanges = data as unknown as {
      dataValidations: { add(range: string, validation: ExcelDataValidation): void };
    };
    sheetWithRanges.dataValidations.add(`${nameCol}2:${nameCol}${TEMPLATE_ROWS}`, {
      type: "list",
      allowBlank: true,
      // Relative row ($C2, not $C$2), so each row's dropdown reads its own Type.
      formulae: [`IF($${typeCol}2="Task",TaskList,ProjectList)`],
      showErrorMessage: true,
      // "information" lets a name that isn't in the list through after a
      // notice, where "stop" would refuse it.
      errorStyle: "information",
      errorTitle: "Not in the list",
      error: "That name isn't an existing project or task. Click OK to use it anyway: a new project name creates a new project.",
      showInputMessage: true,
      promptTitle: "Project / Task",
      prompt: "Pick from the list. It shows projects, or tasks when Type is Task.",
    });
  }

  const today = toDateInputValue(new Date());
  const example: Record<UpdateField, string | number> = {
    date: today,
    member: options.members[0] ?? "",
    type: "Project",
    name: options.projects[0] ?? "Project name",
    update: "Built the import screen; fixed the date picker",
    whatsLeft: "Testing with real sheets",
    blockers: "",
    hours: 2.5,
  };

  const help = workbook.addWorksheet("How to fill");
  help.columns = [{ width: 22 }, { width: 70 }, { width: 26 }, { width: 22 }, { width: 40 }, { width: 30 }, { width: 24 }, { width: 8 }];
  const add = (cells: (string | number)[], bold = false) => {
    const row = help.addRow(cells);
    if (bold) row.font = { bold: true };
    return row;
  };

  add(["How to fill in the Daily Updates sheet"], true);
  add([]);
  add(["One row is one update. Rows can be for any dates, so a whole week or month can be imported at once."]);
  add(["Required: Date, Project / Task and Update. Everything else is optional."]);
  add([]);
  add(["Column", "What to put in it"], true);
  add([
    "Date",
    "The day the work was done, in any common form: 14/12/2026, 12/14/2026, 2026-12-14, Dec 14 2026, 14 déc. 2026, 14-Dec-26… Any date can be used, past or future. For a date like 3/4/2026, the rest of the column decides which is the day: one 14/12 anywhere means day first.",
  ]);
  if (options.includeMember) {
    add(["Member (optional)", "Leave blank for your own update. For a member's update, put their name as it appears in the hub."]);
  }
  add([
    "Type",
    "Pick Project or Task from the dropdown; blank means Project. Use Task for work that isn't a project (meetings, onboarding, support, admin), the same as the Project / Task switch on the Log update form.",
  ]);
  add([
    "Project / Task",
    "Pick from the dropdown: it lists projects, or tasks when Type is Task. You can also type a new name; a new project name creates a new project, as the Log update form does.",
  ]);
  add(["Update", "What was done. For bullet points, start a new line in the cell (Alt+Enter) for each one."]);
  add(["What's Left To Do", "Optional."]);
  add(["Concerns / Blockers", "Optional. Anything written here flags the update as having a blocker."]);
  add(["Hours", "Optional, project rows only. Logged as time on the project, e.g. 2, 2.5 or 1:30."]);
  add([]);
  add(["Example row"], true);
  add(columns.map((c) => c.heading), true);
  add(columns.map((c) => example[c.field]));
  add([]);
  add(["Status isn't filled in here: each update takes the current status of its project (or task)."]);
  add([]);
  add(["Projects", "Tasks", ...(options.includeMember ? ["Members"] : [])], true);
  const listLength = Math.max(options.projects.length, options.tasks.length, options.members.length);
  for (let i = 0; i < listLength; i++) {
    add([
      options.projects[i] ?? "",
      options.tasks[i] ?? "",
      ...(options.includeMember ? [options.members[i] ?? ""] : []),
    ]);
  }
  help.getColumn(2).alignment = { wrapText: true, vertical: "top" };

  return (await workbook.xlsx.writeBuffer()) as ArrayBuffer;
}

/** Builds the template and saves it as daily-updates-template.xlsx. */
export async function downloadDailyUpdateTemplate(options: TemplateOptions) {
  const buffer = await buildDailyUpdateTemplate(options);
  const blob = new Blob([buffer], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "daily-updates-template.xlsx";
  document.body.appendChild(link);
  link.click();
  link.remove();
  // After the click has handed the file to the browser.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ---------------------------------------------------------------- reading

export interface ParsedUpdate {
  date: string;
  /** Resolved member id; the importer's own id when the column is blank or absent. */
  userId: string;
  memberName: string;
  workType: "project" | "task";
  project: string;
  update: string;
  whatsLeft: string;
  blockers: string;
  /** 0 when no hours were given. */
  durationMinutes: number;
  rowNumber: number;
}

export interface SkippedUpdateRow {
  rowNumber: number;
  reason: string;
  preview: string;
}

export interface UpdateSheetResult {
  sheetName: string;
  rows: ParsedUpdate[];
  skipped: SkippedUpdateRow[];
  /** Required headings the sheet doesn't have — nothing can be read without them. */
  missingColumns: string[];
}

function normalise(text: string) {
  return text.toLowerCase().replace(/[’`]/g, "'").replace(/\s+/g, " ").trim();
}

function findColumns(header: unknown[]): Record<UpdateField, number> {
  const cells = header.map((c) => normalise(cellText(c)));
  const mapping = Object.fromEntries(COLUMNS.map((c) => [c.field, -1])) as Record<UpdateField, number>;
  const taken = new Set<number>();

  // Exact heading first, so a template that hasn't been touched maps perfectly…
  for (const col of COLUMNS) {
    const index = cells.findIndex((cell, i) => !taken.has(i) && cell === normalise(col.heading));
    if (index !== -1) {
      mapping[col.field] = index;
      taken.add(index);
    }
  }
  // …then by hint, for a sheet whose headings were renamed.
  for (const col of COLUMNS) {
    if (mapping[col.field] !== -1) continue;
    const hints = [...HEADING_HINTS[col.field]].sort((a, b) => b.length - a.length);
    for (const hint of hints) {
      const index = cells.findIndex((cell, i) => !taken.has(i) && cell !== "" && cell.includes(hint));
      if (index !== -1) {
        mapping[col.field] = index;
        taken.add(index);
        break;
      }
    }
  }
  return mapping;
}

/** The row, within the first 20, that matches the most headings. */
function findHeaderRow(rows: unknown[][]): number {
  let best = -1;
  let bestScore = 1;
  for (let i = 0; i < Math.min(rows.length, 20); i++) {
    const mapping = findColumns(rows[i] || []);
    const score = Object.values(mapping).filter((v) => v !== -1).length;
    if (score > bestScore) {
      best = i;
      bestScore = score;
    }
  }
  return best;
}

/**
 * A multi-line cell (Alt+Enter in Excel) as the form's bullet list: one "• "
 * per line, whether the sheet used "-", "*", "•" or nothing. A single line is
 * left exactly as written, as the form would.
 */
function asBullets(text: string): string {
  const lines = text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length <= 1) return lines[0] ?? "";
  return lines.map((l) => `• ${l.replace(/^([-*•]\s*)/, "")}`).join("\n");
}

/**
 * Reads a filled-in sheet. Picks the "Daily Updates" sheet when there is one
 * (the template's help sheet is never read), otherwise the first sheet.
 */
export async function readDailyUpdateFile(
  file: File,
  options: {
    currentUserId: string;
    currentUserName: string;
    /** People the importer may log for, by name. Empty when they may only log for themselves. */
    members: { id: string; name: string }[];
    canLogOthers: boolean;
  }
): Promise<UpdateSheetResult> {
  const grids = await readWorkbook(file);
  const grid: SheetGrid | undefined =
    grids.find((g) => normalise(g.name) === normalise(SHEET_NAME)) ??
    grids.find((g) => normalise(g.name) !== "how to fill") ??
    grids[0];
  if (!grid) return { sheetName: "", rows: [], skipped: [], missingColumns: ["Date", "Project / Task", "Update"] };

  const headerIndex = findHeaderRow(grid.rows);
  const mapping = findColumns(headerIndex >= 0 ? grid.rows[headerIndex] || [] : []);
  const missingColumns = (
    [
      ["date", "Date"],
      ["name", "Project / Task"],
      ["update", "Update"],
    ] as const
  )
    .filter(([field]) => mapping[field] === -1)
    .map(([, heading]) => heading);

  const result: UpdateSheetResult = { sheetName: grid.name, rows: [], skipped: [], missingColumns };
  if (missingColumns.length > 0) return result;

  const membersByName = new Map(options.members.map((m) => [normalise(m.name), m]));
  // Any date is accepted, future ones included: an import can log planned or
  // scheduled work, unlike the Log update form, which stops at today.
  const thisYear = new Date().getFullYear();
  // Dates like 3/4/2026 are read the way the rest of the column is written:
  // one 14/12/2026 anywhere makes the whole sheet day-first.
  const dateOrder =
    detectDateOrder(grid.rows.slice(headerIndex + 1).map((row) => (row || [])[mapping.date])) ?? "mdy";

  for (let i = headerIndex + 1; i < grid.rows.length; i++) {
    const row = grid.rows[i] || [];
    const rowNumber = i + 1;
    const at = (field: UpdateField) => (mapping[field] >= 0 ? row[mapping[field]] : null);
    const text = (field: UpdateField) => cellText(at(field));

    const allText = COLUMNS.map((c) => text(c.field)).join(" ").trim();
    if (allText === "") continue;
    const skip = (reason: string) => result.skipped.push({ rowNumber, reason, preview: allText.slice(0, 80) });

    const date = parseDateCell(at("date"), thisYear, dateOrder);
    const project = text("name");
    const update = asBullets(text("update"));
    if (!date) {
      skip(text("date") ? "Couldn't read the date" : "No date");
      continue;
    }
    if (!project) {
      skip("No project or task");
      continue;
    }
    if (!update) {
      skip("No update text");
      continue;
    }

    const typeText = normalise(text("type"));
    const workType = typeText.startsWith("task") ? "task" : "project";
    if (typeText && workType === "project" && !typeText.startsWith("project")) {
      skip(`Type must be Project or Task, not “${text("type")}”`);
      continue;
    }

    // Hours are project time only, the same rule as the Log update form.
    let durationMinutes = 0;
    if (text("hours")) {
      const minutes = parseHoursCell(at("hours"));
      if (!minutes) {
        skip(`Couldn't read the hours “${text("hours")}”`);
        continue;
      }
      if (workType === "task") {
        skip("Hours can only be logged on project rows");
        continue;
      }
      durationMinutes = minutes;
    }

    let userId = options.currentUserId;
    let memberName = options.currentUserName;
    const memberText = text("member");
    if (memberText && normalise(memberText) !== normalise(options.currentUserName)) {
      if (!options.canLogOthers) {
        skip("You can only import your own updates");
        continue;
      }
      const member = membersByName.get(normalise(memberText));
      if (!member) {
        skip(`No member called “${memberText}”`);
        continue;
      }
      userId = member.id;
      memberName = member.name;
    }

    result.rows.push({
      date,
      userId,
      memberName,
      workType,
      project,
      update,
      whatsLeft: asBullets(text("whatsLeft")),
      blockers: asBullets(text("blockers")),
      durationMinutes,
      rowNumber,
    });
  }

  return result;
}
