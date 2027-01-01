import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { getAuthUser, getCurrentUser } from "@/lib/auth";
import { ensureMemberProject } from "@/lib/memberProjects";
import { syncProjectStatus } from "@/lib/syncProjectStatus";
import { notify } from "@/lib/notifications";
import { hasWorkType } from "@/lib/schemaSupport";

/** One import is one spreadsheet; a sanity bound on the payload. */
const MAX_ROWS = 500;

interface IncomingRow {
  date?: unknown;
  userId?: unknown;
  workType?: unknown;
  project?: unknown;
  update?: unknown;
  whatsLeft?: unknown;
  blockers?: unknown;
  durationMinutes?: unknown;
}

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** What an update gets when its project or task has no status anywhere yet. */
const DEFAULT_STATUS = "In Progress";

/**
 * Creates many daily updates at once, across any number of dates, from the
 * Daily Updates spreadsheet — each with its time entry when it carries hours.
 *
 * Who may import is who may log: `work.update.log` for your own rows, and
 * `work.update.others` for anyone else's —
 * and then only for the super admin. Checked here for a clear message, and
 * enforced again by the same RLS policies the Log update form goes through.
 *
 * Everything the single-update route does afterwards happens here too, once per
 * project rather than once per row: the authors join the project, and a project
 * nobody had used before is announced.
 *
 * The sheet has no Status column. Each update takes the **current** status of
 * its project (or task), so importing a backlog of updates never moves a
 * project's status — that's changed from the project, or the Log update form.
 * A brand-new project starts In Progress, as it would from the form.
 */
export async function POST(req: NextRequest) {
  const supabase = createClient();

  const user = await getAuthUser(supabase);
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const viewer = await getCurrentUser();
  const canLog = !!viewer?.capabilities.includes("work.update.log");
  // Importing for someone else is the super admin's alone — narrower than the
  // Log member update form, by design. Everyone else imports their own.
  const canLogOthers = canLog && !!viewer?.isSuperAdmin && !!viewer?.capabilities.includes("work.update.others");
  if (!canLog) {
    return NextResponse.json({ error: "You don't have permission to log updates." }, { status: 403 });
  }

  const body = await req.json().catch(() => ({}));
  const rows: IncomingRow[] = Array.isArray(body.rows) ? body.rows : [];
  if (rows.length === 0) return NextResponse.json({ error: "There are no rows to import." }, { status: 400 });
  if (rows.length > MAX_ROWS) {
    return NextResponse.json(
      { error: `That's ${rows.length} rows — ${MAX_ROWS} is the most one import can take.` },
      { status: 400 }
    );
  }

  const workTypeReady = await hasWorkType(supabase);

  // Re-validated here: the browser parsed and checked the sheet, but nothing
  // stops a request arriving without having done that.
  const prepared = [];
  for (const [index, row] of rows.entries()) {
    const label = `Row ${index + 1}`;
    const date = str(row.date);
    const project = str(row.project);
    const update = str(row.update);
    const userId = str(row.userId) || user.id;
    const workType = row.workType === "task" ? "task" : "project";
    const minutes = Math.round(Number(row.durationMinutes) || 0);

    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return NextResponse.json({ error: `${label} has an invalid date. Expected YYYY-MM-DD.` }, { status: 400 });
    }
    if (!project || !update) {
      return NextResponse.json({ error: `${label} needs a project or task and an update.` }, { status: 400 });
    }
    if (userId !== user.id && !canLogOthers) {
      return NextResponse.json({ error: "You can only import your own updates." }, { status: 403 });
    }
    if (workType === "task" && !workTypeReady) {
      return NextResponse.json({ error: "Tasks aren't set up yet — run migration 040 in Supabase." }, { status: 400 });
    }
    if (minutes < 0 || (minutes > 0 && workType === "task")) {
      return NextResponse.json({ error: `${label} has hours that can't be logged.` }, { status: 400 });
    }

    prepared.push({ date, project, update, userId, workType, minutes, whatsLeft: str(row.whatsLeft), blockers: str(row.blockers) });
  }

  // Which projects are new, checked before anything is written — afterwards,
  // every one of them would look like it already existed.
  const projectNames = [...new Set(prepared.filter((r) => r.workType === "project").map((r) => r.project))];
  const existing = new Set<string>();
  if (projectNames.length > 0) {
    const tables = ["project_settings", "daily_updates", "time_entries", "member_projects"] as const;
    const found = await Promise.all(
      tables.map((t) => supabase.from(t).select("project").in("project", projectNames))
    );
    for (const r of found) for (const row of r.data ?? []) existing.add(row.project as string);
  }

  const statusOf = await currentStatuses(
    supabase,
    projectNames,
    [...new Set(prepared.filter((r) => r.workType === "task").map((r) => r.project))],
    workTypeReady
  );
  const statusFor = (r: { workType: string; project: string }) =>
    statusOf.get(`${r.workType}|${r.project}`) ?? DEFAULT_STATUS;

  // One statement, so a failed import leaves nothing half-written.
  const { data: inserted, error } = await supabase
    .from("daily_updates")
    .insert(
      prepared.map((r) => ({
        user_id: r.userId,
        date: r.date,
        project: r.project,
        ...(workTypeReady ? { work_type: r.workType } : {}),
        update: r.update,
        whats_left: r.whatsLeft,
        timeline: "",
        blockers: r.blockers,
        status: statusFor(r),
      }))
    )
    .select("id");

  if (error) {
    return NextResponse.json(
      { error: error.code === "42501" ? "You don't have permission to log one or more of those updates." : error.message },
      { status: error.code === "42501" ? 403 : 400 }
    );
  }

  // Time goes in after the updates, with the update text as its note — the same
  // pairing the Log update form makes, so history shows each update and its
  // hours as one row, and Edit Update finds the hours to change.
  const timed = prepared.filter((r) => r.minutes > 0);
  let timeError: string | null = null;
  if (timed.length > 0) {
    const { error: entriesError } = await supabase.from("time_entries").insert(
      timed.map((r) => ({
        user_id: r.userId,
        project: r.project,
        ...(workTypeReady ? { work_type: "project" } : {}),
        phase: "",
        date: r.date,
        duration_minutes: r.minutes,
        note: r.update,
      }))
    );
    if (entriesError) timeError = "The updates were imported, but the hours weren't. Add them from each project's time tracker.";
  }

  // Project bookkeeping, as the single-update route does it — but once per
  // project (and per author) rather than once per row.
  const projectRows = prepared.filter((r) => r.workType === "project");
  const authorPairs = new Map<string, { userId: string; project: string }>();
  for (const r of projectRows) authorPairs.set(`${r.userId}|${r.project}`, { userId: r.userId, project: r.project });
  for (const { userId, project } of authorPairs.values()) {
    await ensureMemberProject(supabase, userId, project, statusFor({ workType: "project", project }));
  }

  const newProjects = projectNames.filter((p) => !existing.has(p));
  // A project this import created gets a status of its own, as the form would
  // give it. Existing projects keep theirs: that's the point of not having a
  // Status column.
  for (const project of newProjects) {
    await syncProjectStatus(supabase, project, DEFAULT_STATUS);
  }
  if (newProjects.length > 0) {
    const { data: everyone } = await supabase.from("profiles").select("id");
    for (const project of newProjects) {
      await notify(supabase, {
        userIds: (everyone || []).map((p) => p.id as string),
        actorId: user.id,
        type: "project_created",
        project,
      });
    }
  }

  return NextResponse.json({
    ok: true,
    imported: inserted?.length ?? 0,
    timeEntries: timeError ? 0 : timed.length,
    dates: new Set(prepared.map((r) => r.date)).size,
    warning: timeError,
  });
}

/**
 * The current status of each project and task, keyed `project|name` or
 * `task|name`.
 *
 * A project's is its settings row — what the project page and the projects
 * list show — falling back to its most recent update for a project that has
 * never had one. A task has no settings row, so its status is always its most
 * recent update's, the same rule the Tasks list uses.
 */
async function currentStatuses(
  supabase: ReturnType<typeof createClient>,
  projects: string[],
  tasks: string[],
  workTypeReady: boolean
): Promise<Map<string, string>> {
  const result = new Map<string, string>();

  if (projects.length > 0) {
    const { data: settings } = await supabase
      .from("project_settings")
      .select("project, status")
      .in("project", projects);
    for (const s of settings ?? []) {
      if (s.status) result.set(`project|${s.project}`, s.status as string);
    }
  }

  const latestFrom = async (kind: "project" | "task", names: string[]) => {
    const missing = names.filter((n) => !result.has(`${kind}|${n}`));
    if (missing.length === 0) return;
    let query = supabase
      .from("daily_updates")
      .select("project, status")
      .in("project", missing)
      .order("date", { ascending: false })
      .order("created_at", { ascending: false });
    if (workTypeReady) query = query.eq("work_type", kind);
    const { data } = await query;
    // Newest first, so the first row seen for each name is its current status.
    for (const u of data ?? []) {
      const key = `${kind}|${u.project}`;
      if (!result.has(key) && u.status) result.set(key, u.status as string);
    }
  };

  await latestFrom("project", projects);
  if (tasks.length > 0) await latestFrom("task", tasks);

  return result;
}
