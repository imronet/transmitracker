export const DEFAULT_REDIRECT_PATH = "/";

const CONTROL_OR_BACKSLASH_PATTERN = /[\u0000-\u001f\u007f\\]/;

/**
 * Validates and normalizes a post-login redirect target so it can ONLY point to
 * a same-origin relative path, blocking open redirects (absolute URLs,
 * protocol-relative URLs like "//evil.com", backslash paths, or control chars).
 */
export function sanitizeNextPath(
  raw: string | null | undefined,
  fallback: string = DEFAULT_REDIRECT_PATH
): string {
  if (!raw) {
    return fallback;
  }

  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return fallback;
  }

  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.startsWith("/\\")) {
    return fallback;
  }

  if (CONTROL_OR_BACKSLASH_PATTERN.test(trimmed)) {
    return fallback;
  }

  try {
    const parsed = new URL(trimmed, "http://transmitracker.local");
    if (parsed.origin !== "http://transmitracker.local") {
      return fallback;
    }
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return fallback;
  }
}
