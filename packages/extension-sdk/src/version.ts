import semver from "semver";

export const CORE_EXTENSION_API_VERSION = "1.0.0";

/**
 * Checks whether an extension's declared `coreApiVersion` range is compatible
 * with the running core extension API version.
 */
export function isCompatibleCoreApi(
  requiredRange: string,
  coreVersion: string = CORE_EXTENSION_API_VERSION
): boolean {
  if (!requiredRange || typeof requiredRange !== "string") {
    return false;
  }
  const normalizedRange = semver.validRange(requiredRange);
  if (!normalizedRange) {
    return false;
  }
  return semver.satisfies(coreVersion, normalizedRange);
}
