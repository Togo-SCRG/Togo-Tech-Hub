import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { getAuthUser } from "@/lib/auth";

/** Lists that keep per-person pins and order. */
const LISTS = new Set(["projects"]);
/** Generous, but bounded — these are lists of names, not free text. */
const MAX_ITEMS = 2000;

function cleanNames(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const names = value.filter((v): v is string => typeof v === "string" && v.trim() !== "");
  return [...new Set(names)].slice(0, MAX_ITEMS);
}

/**
 * The signed-in person's pinned rows and custom order for one list.
 *
 * `stored: false` means migration 052 hasn't run, and the caller should keep
 * these in the browser instead — the list still works, it just doesn't follow
 * the person between devices.
 */
export async function GET(req: NextRequest) {
  const supabase = createClient();
  const user = await getAuthUser(supabase);
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const list = new URL(req.url).searchParams.get("list") ?? "";
  if (!LISTS.has(list)) return NextResponse.json({ error: "Unknown list." }, { status: 400 });

  const { data, error } = await supabase
    .from("user_list_prefs")
    .select("pinned, custom_order")
    .eq("user_id", user.id)
    .eq("list", list)
    .maybeSingle();

  if (error) return NextResponse.json({ stored: false, pinned: [], order: [] });

  return NextResponse.json({
    stored: true,
    // null = nothing saved yet, so the caller can bring over what the browser had.
    pinned: data ? data.pinned : null,
    order: data ? data.custom_order : null,
  });
}

/** Saves pins and/or order. Either may be left out to keep what's there. */
export async function PUT(req: NextRequest) {
  const supabase = createClient();
  const user = await getAuthUser(supabase);
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const body = await req.json().catch(() => ({}));
  const list = typeof body.list === "string" ? body.list : "";
  if (!LISTS.has(list)) return NextResponse.json({ error: "Unknown list." }, { status: 400 });

  const pinned = body.pinned === undefined ? undefined : cleanNames(body.pinned);
  const order = body.order === undefined ? undefined : cleanNames(body.order);
  if (pinned === null || order === null) {
    return NextResponse.json({ error: "Expected lists of names." }, { status: 400 });
  }

  const row: Record<string, unknown> = { user_id: user.id, list };
  if (pinned !== undefined) row.pinned = pinned;
  if (order !== undefined) row.custom_order = order;

  const { error } = await supabase.from("user_list_prefs").upsert(row, { onConflict: "user_id,list" });
  if (error) {
    return NextResponse.json({ stored: false, error: "Couldn't save your list preferences." }, { status: 500 });
  }
  return NextResponse.json({ stored: true });
}
