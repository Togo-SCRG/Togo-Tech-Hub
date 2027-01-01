"use client";

import { useEffect, useRef, useState } from "react";
import { MoreHorizontal, type LucideIcon } from "lucide-react";
import { PopoverPortal } from "@/components/ui/PopoverPortal";
import { cn } from "@/lib/utils";

export interface MoreMenuItem {
  label: string;
  /** A second, quieter line under the label. */
  description?: string;
  icon?: LucideIcon;
  onSelect: () => void;
}

const WIDTH = 248;

/**
 * A "⋯" button that opens a short list of actions — for things used now and
 * then, which would crowd a toolbar as buttons of their own.
 */
export function MoreMenu({ items, label = "More actions" }: { items: MoreMenuItem[]; label?: string }) {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);

  useEffect(() => {
    if (!open) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setOpen(false);
        buttonRef.current?.focus();
      }
    }
    document.addEventListener("keydown", onKey);
    // Keyboard users land on the first action, as in a native menu.
    requestAnimationFrame(() => itemRefs.current[0]?.focus());
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  function moveFocus(from: number, step: number) {
    const next = (from + step + items.length) % items.length;
    itemRefs.current[next]?.focus();
  }

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        title={label}
        className={cn(
          // Stretches to the height of the buttons beside it in a toolbar row,
          // rather than guessing a fixed size that won't quite line up.
          "flex min-h-[30px] w-8 shrink-0 items-center justify-center self-stretch rounded-md border transition-colors",
          open
            ? "border-togo-blue text-togo-blue"
            : "border-togo-border text-togo-muted hover:border-togo-blue hover:text-togo-white"
        )}
      >
        <MoreHorizontal size={16} />
      </button>

      <PopoverPortal
        anchorRef={buttonRef}
        open={open}
        onClose={() => setOpen(false)}
        width={WIDTH}
        height={items.length * 52 + 12}
        align="right"
      >
        <div
          role="menu"
          aria-label={label}
          style={{ width: WIDTH }}
          className="rounded-md border border-togo-border bg-togo-surface p-1.5 shadow-[var(--shadow-modal)]"
        >
          {items.map((item, i) => {
            const Icon = item.icon;
            return (
              <button
                key={item.label}
                ref={(el) => {
                  itemRefs.current[i] = el;
                }}
                type="button"
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  item.onSelect();
                }}
                onKeyDown={(e) => {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    moveFocus(i, 1);
                  } else if (e.key === "ArrowUp") {
                    e.preventDefault();
                    moveFocus(i, -1);
                  }
                }}
                className="flex w-full items-start gap-2.5 rounded px-2.5 py-2 text-left outline-none transition-colors hover:bg-[var(--togo-hover)] focus-visible:bg-[var(--togo-hover)]"
              >
                {Icon && <Icon size={15} className="mt-0.5 shrink-0 text-togo-blue" />}
                <span className="min-w-0">
                  <span className="block text-sm font-medium text-togo-white">{item.label}</span>
                  {item.description && (
                    <span className="block text-[11px] leading-snug text-togo-faint">{item.description}</span>
                  )}
                </span>
              </button>
            );
          })}
        </div>
      </PopoverPortal>
    </>
  );
}
