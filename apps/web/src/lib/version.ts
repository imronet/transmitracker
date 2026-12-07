export type ReleaseStage = "alpha" | "beta" | "rc" | "stable";

export const APP_NAME = "TransMiTracker";
export const WEB_VERSION = "0.5.0-alpha.1";
export const WEB_VERSION_LABEL = `v${WEB_VERSION}`;

/**
 * Parses a SemVer 2.0.0 version string into its release stage.
 */
export function parseReleaseStage(version: string): ReleaseStage {
  const withoutBuild = version.split("+")[0] ?? version;
  const dashIndex = withoutBuild.indexOf("-");
  if (dashIndex === -1) {
    return "stable";
  }

  const prerelease = withoutBuild.slice(dashIndex + 1).toLowerCase();
  const leadIdentifier = prerelease.split(".")[0] ?? "";

  if (leadIdentifier === "alpha" || leadIdentifier.startsWith("alpha")) {
    return "alpha";
  }
  if (leadIdentifier === "beta" || leadIdentifier.startsWith("beta")) {
    return "beta";
  }
  if (leadIdentifier === "rc" || leadIdentifier.startsWith("rc")) {
    return "rc";
  }

  return "alpha";
}

export const RELEASE_STAGE: ReleaseStage = parseReleaseStage(WEB_VERSION);
export const RELEASE_STAGE_LABEL: string | null =
  RELEASE_STAGE === "stable" ? null : RELEASE_STAGE.toUpperCase();
