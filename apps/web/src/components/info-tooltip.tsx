"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useLocale } from "@/lib/i18n/locale-context";

interface InfoTooltipProps {
  label: string;
  content: string;
  className?: string;
}

export function InfoTooltip({ label, content, className = "" }: InfoTooltipProps) {
  const { t } = useLocale();
  const tooltipId = useId();
  const containerRef = useRef<HTMLSpanElement | null>(null);
  const popoverRef = useRef<HTMLSpanElement | null>(null);
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [horizontalShift, setHorizontalShift] = useState(0);

  const isVisible = open || pinned;

  // Close on outside pointer down or Escape key
  useEffect(() => {
    if (!isVisible) {
      return;
    }

    function handlePointerDown(event: PointerEvent) {
      const target = event.target as Node | null;
      if (containerRef.current && target && !containerRef.current.contains(target)) {
        setOpen(false);
        setPinned(false);
      }
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setOpen(false);
        setPinned(false);
      }
    }

    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [isVisible]);

  // Smart viewport clamping so narrow mobile viewports (<640px) never overflow
  useEffect(() => {
    if (!isVisible) {
      setHorizontalShift(0);
      return;
    }

    function adjustPosition() {
      const el = popoverRef.current;
      if (!el || typeof window === "undefined") {
        return;
      }
      const margin = 12;
      const rect = el.getBoundingClientRect();
      let delta = 0;
      if (rect.left < margin) {
        delta = margin - rect.left;
      } else if (rect.right > window.innerWidth - margin) {
        delta = window.innerWidth - margin - rect.right;
      }
      if (delta !== 0) {
        setHorizontalShift((prev) => prev + delta);
      }
    }

    const frame = window.requestAnimationFrame(adjustPosition);
    window.addEventListener("resize", adjustPosition);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("resize", adjustPosition);
    };
  }, [isVisible]);

  return (
    <span
      ref={containerRef}
      className={`relative inline-flex items-center align-middle ${className}`}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <button
        type="button"
        aria-label={t("common.moreInfo", { label })}
        aria-expanded={isVisible}
        aria-describedby={isVisible ? tooltipId : undefined}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          setPinned((prev) => {
            const next = !prev;
            setOpen(next);
            return next;
          });
        }}
        onFocus={() => setOpen(true)}
        onBlur={(event) => {
          const nextTarget = event.relatedTarget as Node | null;
          if (!containerRef.current?.contains(nextTarget)) {
            setOpen(false);
            setPinned(false);
          }
        }}
        className="relative inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-line-strong bg-surface font-mono text-[10px] font-semibold leading-none text-muted transition after:absolute after:-inset-3 after:content-[''] hover:border-emerald-border hover:bg-elevated hover:text-ink-strong focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-emerald-signal md:after:-inset-1"
      >
        ?
      </button>

      {isVisible ? (
        <span
          ref={popoverRef}
          id={tooltipId}
          role="tooltip"
          style={{
            transform: `translateX(calc(-50% + ${horizontalShift}px))`
          }}
          className="absolute bottom-full left-1/2 z-50 mb-2 w-64 max-w-[calc(100vw-24px)] rounded-lg border border-line-strong bg-elevated px-3 py-2 text-left font-sans text-[11px] font-normal normal-case tracking-normal leading-relaxed text-ink shadow-lg"
        >
          {content}
        </span>
      ) : null}
    </span>
  );
}
