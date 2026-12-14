"use client";

import { useCallback, useEffect, useRef, useState } from "react";

function readLocal(key: string): string[] | null {
  try {
    const raw = window.localStorage.getItem(key);
    const parsed = raw ? JSON.parse(raw) : null;
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === "string") : null;
  } catch {
    return null;
  }
}

function writeLocal(key: string, value: string[]) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage blocked — still applied for this visit.
  }
}

/**
 * One person's pinned rows and custom row order for a list, kept on their
 * account (migration 052) so they follow them between browsers and devices.
 *
 * Before 052 has run — or for nobody signed in — both live in this browser
 * only, which is how the custom order always worked. The browser copy is also
 * what gets carried over to the account the first time it's available, so
 * nobody loses an order they'd already set up.
 */
export function useListPrefs(list: string, userId: string | null | undefined) {
  const [pinned, setPinnedState] = useState<string[]>([]);
  const [order, setOrderState] = useState<string[]>([]);
  const stored = useRef(false);

  const pinKey = `${list}-pins:${userId ?? "anon"}`;
  // The key the old browser-only drag order used, so it isn't lost.
  const orderKey = `${list}-order:${userId ?? "anon"}`;

  useEffect(() => {
    const localPins = readLocal(pinKey) ?? [];
    const localOrder = readLocal(orderKey) ?? [];
    setPinnedState(localPins);
    setOrderState(localOrder);
    stored.current = false;
    if (!userId) return;

    let cancelled = false;
    fetch(`/api/list-prefs?list=${encodeURIComponent(list)}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled || !data?.stored) return;
        stored.current = true;
        if (data.pinned === null && data.order === null) {
          // Nothing on the account yet: bring over what this browser had.
          if (localPins.length || localOrder.length) {
            fetch("/api/list-prefs", {
              method: "PUT",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ list, pinned: localPins, order: localOrder }),
            }).catch(() => {});
          }
          return;
        }
        const serverPins = (data.pinned ?? []) as string[];
        const serverOrder = (data.order ?? []) as string[];
        setPinnedState(serverPins);
        setOrderState(serverOrder);
        writeLocal(pinKey, serverPins);
        writeLocal(orderKey, serverOrder);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [list, userId, pinKey, orderKey]);

  const save = useCallback(
    (patch: { pinned?: string[]; order?: string[] }) => {
      if (!stored.current) return;
      fetch("/api/list-prefs", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ list, ...patch }),
      }).catch(() => {});
    },
    [list]
  );

  const togglePin = useCallback(
    (id: string) => {
      const next = pinned.includes(id) ? pinned.filter((p) => p !== id) : [id, ...pinned];
      setPinnedState(next);
      writeLocal(pinKey, next);
      save({ pinned: next });
    },
    [pinned, pinKey, save]
  );

  const setOrder = useCallback(
    (next: string[]) => {
      setOrderState(next);
      writeLocal(orderKey, next);
      save({ order: next });
    },
    [orderKey, save]
  );

  return { pinned, order, togglePin, setOrder };
}

/** Items in a saved order; any not in it keep their incoming order, after. */
export function applyOrder<T>(items: T[], getId: (item: T) => string, order: string[]): T[] {
  const byId = new Map(items.map((item) => [getId(item), item]));
  const result: T[] = [];
  for (const id of order) {
    const item = byId.get(id);
    if (item) {
      result.push(item);
      byId.delete(id);
    }
  }
  for (const item of items) if (byId.has(getId(item))) result.push(item);
  return result;
}

/** Pinned items first (in their current relative order), then the rest. */
export function pinnedFirst<T>(items: T[], getId: (item: T) => string, pinned: string[]): T[] {
  if (pinned.length === 0) return items;
  const set = new Set(pinned);
  return [...items.filter((i) => set.has(getId(i))), ...items.filter((i) => !set.has(getId(i)))];
}

/**
 * The full saved order after moving `fromId` to `toId`'s place among the rows
 * on screen. Rows hidden by a filter keep their positions; the visible ones are
 * written back into the slots the visible ones held.
 */
export function moveInOrder(allIds: string[], savedOrder: string[], visibleIds: string[], fromId: string, toId: string) {
  const moved = visibleIds.filter((id) => id !== fromId);
  const target = moved.indexOf(toId);
  if (target === -1 || fromId === toId) return null;
  // Dropping onto a row below puts the dragged row after it; above, before it.
  const fromIndex = visibleIds.indexOf(fromId);
  const toIndex = visibleIds.indexOf(toId);
  moved.splice(fromIndex < toIndex ? target + 1 : target, 0, fromId);

  const full = applyOrder(allIds, (id) => id, savedOrder);
  const visible = new Set(visibleIds);
  let i = 0;
  return full.map((id) => (visible.has(id) ? moved[i++] : id));
}
