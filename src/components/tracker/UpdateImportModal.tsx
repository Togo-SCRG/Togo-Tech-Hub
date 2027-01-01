"use client";

import { useMemo, useState } from "react";
import { AlertTriangle, Download, FileSpreadsheet, Upload } from "lucide-react";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { useToast } from "@/components/ui/Toast";
import { cn, formatDateShort, formatMinutes } from "@/lib/utils";
import {
  downloadDailyUpdateTemplate,
  readDailyUpdateFile,
  type UpdateSheetResult,
} from "@/lib/dailyUpdateSheet";
import type { CurrentUser, MemberItem } from "@/types";

/**
 * Import daily updates from the Daily Updates spreadsheet — any number of rows,
 * on any number of dates.
 *
 * Pick the file → check the preview (and any rows that couldn't be read, with
 * why) → import. The template can be downloaded from here too, so the two steps
 * sit together.
 */
export function UpdateImportModal({
  open,
  onClose,
  onImported,
  currentUser,
  members,
  canLogOthers,
  projects,
  tasks,
}: {
  open: boolean;
  onClose: () => void;
  /** Called with the first and last imported dates, so the page can show them. */
  onImported: (range: { from: string; to: string }) => void;
  currentUser: CurrentUser;
  members: MemberItem[];
  canLogOthers: boolean;
  projects: string[];
  tasks: string[];
}) {
  const toast = useToast();
  const [fileName, setFileName] = useState("");
  const [result, setResult] = useState<UpdateSheetResult | null>(null);
  const [reading, setReading] = useState(false);
  const [importing, setImporting] = useState(false);

  function reset() {
    setFileName("");
    setResult(null);
  }

  function close() {
    if (importing) return;
    reset();
    onClose();
  }

  async function handleFile(file: File) {
    setReading(true);
    try {
      const parsed = await readDailyUpdateFile(file, {
        currentUserId: currentUser.id,
        currentUserName: currentUser.name,
        members: canLogOthers ? members.map((m) => ({ id: m.id, name: m.name })) : [],
        canLogOthers,
      });
      setFileName(file.name);
      setResult(parsed);
    } catch {
      toast.error("Couldn't read that file. Is it a .xlsx, .xls or .csv?");
    } finally {
      setReading(false);
    }
  }

  async function handleTemplate() {
    await downloadDailyUpdateTemplate({
      includeMember: canLogOthers,
      projects,
      tasks,
      members: members.map((m) => m.name),
    });
  }

  const rows = useMemo(() => result?.rows ?? [], [result]);
  const summary = useMemo(() => {
    const dates = new Set(rows.map((r) => r.date));
    const minutes = rows.reduce((sum, r) => sum + r.durationMinutes, 0);
    const sorted = [...dates].sort();
    return { dates: dates.size, minutes, first: sorted[0], last: sorted[sorted.length - 1] };
  }, [rows]);
  const showMember = rows.some((r) => r.userId !== currentUser.id);

  async function handleImport() {
    setImporting(true);
    const res = await fetch("/api/updates/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        rows: rows.map((r) => ({
          date: r.date,
          userId: r.userId,
          workType: r.workType,
          project: r.project,
          update: r.update,
          whatsLeft: r.whatsLeft,
          blockers: r.blockers,
          durationMinutes: r.durationMinutes,
        })),
      }),
    });
    const data = await res.json().catch(() => ({}));
    setImporting(false);

    if (!res.ok) {
      toast.error(data.error || "Couldn't import those updates. Please try again.");
      return;
    }

    const count = `${data.imported} ${data.imported === 1 ? "update" : "updates"}`;
    const across = data.dates > 1 ? ` across ${data.dates} days` : "";
    if (data.warning) toast.error(`Imported ${count}${across}. ${data.warning}`);
    else toast.success(`Imported ${count}${across}${data.timeEntries ? `, with ${formatMinutes(summary.minutes)} of time` : ""}.`);
    onImported({ from: summary.first, to: summary.last });
    reset();
    onClose();
  }

  return (
    <Modal open={open} onClose={close} title="Import daily updates" className="max-w-3xl">
      <div className="space-y-4">
        {!result ? (
          <>
            <p className="text-xs leading-relaxed text-togo-muted">
              Fill in the template, one row per update, on as many dates as you like, then choose the file here.
              {canLogOthers
                ? " The Member column is optional: leave it blank for your own update, or put a member's name to log it for them."
                : " Every row is logged as you."}
            </p>

            <div className="flex items-center justify-between gap-3 rounded-md border border-togo-border bg-togo-surface-2/40 px-3 py-2.5">
              <div className="min-w-0">
                <p className="text-xs font-semibold text-togo-white">Need the template?</p>
                <p className="text-[11px] text-togo-faint">
                  Excel file with the right columns, plus a sheet listing projects and tasks.
                </p>
              </div>
              <Button size="sm" variant="secondary" onClick={handleTemplate}>
                <Download size={14} /> Download template
              </Button>
            </div>

            <label
              className={cn(
                "flex cursor-pointer flex-col items-center justify-center gap-2 rounded-md border-2 border-dashed border-togo-border px-4 py-10 text-center transition-colors hover:border-togo-blue",
                reading && "pointer-events-none opacity-60"
              )}
            >
              <FileSpreadsheet size={22} className="text-togo-faint" />
              <span className="text-sm text-togo-white">{reading ? "Reading…" : "Choose the filled-in spreadsheet"}</span>
              <span className="text-[11px] text-togo-faint">.xlsx, .xls or .csv</span>
              <input
                type="file"
                accept=".xlsx,.xls,.csv"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) handleFile(file);
                  e.target.value = "";
                }}
              />
            </label>
          </>
        ) : (
          <>
            <div className="flex items-center gap-2 rounded-md border border-togo-border bg-togo-surface-2/40 px-3 py-2">
              <FileSpreadsheet size={14} className="shrink-0 text-togo-blue" />
              <span className="min-w-0 flex-1 truncate text-xs text-togo-white">
                {fileName}
                {result.sheetName && <span className="text-togo-faint"> · sheet “{result.sheetName}”</span>}
              </span>
              <button
                type="button"
                onClick={reset}
                disabled={importing}
                className="shrink-0 text-[11px] text-togo-faint transition-colors hover:text-togo-blue"
              >
                Choose another
              </button>
            </div>

            {result.missingColumns.length > 0 ? (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-md border border-[var(--status-blocked-border)] bg-[var(--status-blocked-bg)] px-3 py-2.5 text-xs text-[var(--status-blocked-fg)]"
              >
                <AlertTriangle size={14} className="mt-0.5 shrink-0" />
                <span>
                  This sheet has no {result.missingColumns.join(", ")} column. Use the template&apos;s headings —{" "}
                  <button type="button" onClick={handleTemplate} className="font-semibold underline">
                    download it here
                  </button>
                  .
                </span>
              </div>
            ) : (
              <div>
                <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-2">
                  <span className="text-xs font-semibold text-togo-white">Preview</span>
                  {rows.length > 0 && (
                    <span className="tnum text-[11px] text-togo-faint">
                      {rows.length} {rows.length === 1 ? "update" : "updates"} · {summary.dates}{" "}
                      {summary.dates === 1 ? "day" : "days"}
                      {summary.dates > 1 && ` (${formatDateShort(summary.first)} – ${formatDateShort(summary.last)})`}
                      {summary.minutes > 0 && ` · ${formatMinutes(summary.minutes)}`}
                    </span>
                  )}
                </div>
                {rows.length === 0 ? (
                  <p className="rounded-md border border-togo-border px-3 py-4 text-center text-xs italic text-togo-faint">
                    No updates could be read from this sheet.
                  </p>
                ) : (
                  <div className="max-h-64 overflow-auto rounded-md border border-togo-border">
                    <table className="w-full min-w-[620px] text-xs">
                      <thead className="sticky top-0 bg-togo-surface-2">
                        <tr className="text-left text-[10px] uppercase tracking-wider text-togo-faint">
                          <th className="px-3 py-2">Date</th>
                          {showMember && <th className="px-3 py-2">Member</th>}
                          <th className="px-3 py-2">Project / Task</th>
                          <th className="px-3 py-2">Update</th>
                          <th className="px-3 py-2">Hours</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-togo-border">
                        {rows.slice(0, 100).map((r) => (
                          <tr key={r.rowNumber} className="align-top">
                            <td className="tnum whitespace-nowrap px-3 py-1.5 text-togo-muted">{formatDateShort(r.date)}</td>
                            {showMember && (
                              <td className="whitespace-nowrap px-3 py-1.5 text-togo-muted">{r.memberName}</td>
                            )}
                            <td className="px-3 py-1.5 text-togo-white">
                              {r.project}
                              {r.workType === "task" && (
                                <span className="ml-1.5 rounded bg-togo-surface-2 px-1 py-0.5 text-[9px] uppercase text-togo-faint">
                                  Task
                                </span>
                              )}
                            </td>
                            <td className="max-w-[260px] px-3 py-1.5 text-togo-muted">
                              <span className="line-clamp-2 whitespace-pre-line" title={r.update}>
                                {r.update}
                              </span>
                            </td>
                            <td className="tnum whitespace-nowrap px-3 py-1.5 font-semibold text-togo-blue">
                              {r.durationMinutes > 0 ? formatMinutes(r.durationMinutes) : <span className="text-togo-faint">—</span>}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {rows.length > 100 && (
                      <p className="border-t border-togo-border px-3 py-1.5 text-[10px] text-togo-faint">
                        Showing the first 100 of {rows.length}. All of them will be imported.
                      </p>
                    )}
                  </div>
                )}
                {rows.length > 0 && (
                  <p className="mt-1.5 text-[11px] text-togo-faint">
                    Each update takes the current status of its project or task. Importing doesn&apos;t change it.
                  </p>
                )}
              </div>
            )}

            {/* Rows that couldn't be read are listed with the reason, not
                dropped quietly. A typo'd date is a mistake worth fixing. */}
            {result.skipped.length > 0 && (
              <details
                open={rows.length === 0}
                className="rounded-md border border-[var(--status-hold-border)] bg-[var(--status-hold-bg)] px-3 py-2"
              >
                <summary className="flex cursor-pointer items-center gap-1.5 text-xs text-[var(--status-hold-fg)]">
                  <AlertTriangle size={12} className="shrink-0" />
                  {result.skipped.length} {result.skipped.length === 1 ? "row" : "rows"} will be skipped
                </summary>
                <ul className="mt-2 max-h-28 space-y-1 overflow-y-auto text-[11px] text-togo-muted">
                  {result.skipped.slice(0, 50).map((s) => (
                    <li key={s.rowNumber}>
                      <span className="text-togo-faint">Row {s.rowNumber}:</span> {s.reason} —{" "}
                      <span className="italic">{s.preview}</span>
                    </li>
                  ))}
                </ul>
              </details>
            )}

            <div className="flex items-center gap-3 border-t border-togo-border pt-3">
              <Button onClick={handleImport} disabled={rows.length === 0 || importing}>
                <Upload size={14} />
                {importing ? "Importing…" : `Import ${rows.length} ${rows.length === 1 ? "update" : "updates"}`}
              </Button>
              <button
                type="button"
                onClick={close}
                disabled={importing}
                className="text-xs text-togo-faint transition-colors hover:text-togo-muted disabled:opacity-50"
              >
                Cancel
              </button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
