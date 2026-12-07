import type { Config } from "tailwindcss";

const config: Config = {
  content: ["./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        canvas: "var(--bg-canvas)",
        surface: "var(--bg-surface)",
        subtle: "var(--bg-subtle)",
        elevated: "var(--bg-elevated)",
        nav: "var(--bg-nav)",
        line: "var(--border-default)",
        "line-subtle": "var(--border-subtle)",
        "line-strong": "var(--border-strong)",
        "ink-strong": "var(--ink-strong)",
        ink: "var(--ink-primary)",
        muted: "var(--ink-muted)",
        faint: "var(--ink-faint)",
        "cta-bg": "var(--cta-bg)",
        "cta-hover": "var(--cta-bg-hover)",
        "cta-ink": "var(--cta-ink)",
        crimson: {
          DEFAULT: "var(--tm-crimson)",
          bg: "var(--tm-crimson-bg)",
          border: "var(--tm-crimson-border)",
          ink: "var(--tm-crimson-ink)"
        },
        emerald: {
          signal: "var(--tl-emerald)",
          bg: "var(--tl-emerald-bg)",
          border: "var(--tl-emerald-border)",
          ink: "var(--tl-emerald-ink)"
        },
        amber: {
          signal: "var(--sig-amber)",
          bg: "var(--sig-amber-bg)",
          border: "var(--sig-amber-border)",
          ink: "var(--sig-amber-ink)"
        },
        info: {
          bg: "var(--sig-info-bg)",
          border: "var(--sig-info-border)",
          ink: "var(--sig-info-ink)"
        },
        dual: {
          bg: "var(--sig-dual-bg)",
          border: "var(--sig-dual-border)",
          ink: "var(--sig-dual-ink)"
        },
        cable: {
          bg: "var(--sig-cable-bg)",
          border: "var(--sig-cable-border)",
          ink: "var(--sig-cable-ink)"
        }
      }
    }
  },
  plugins: []
};

export default config;
