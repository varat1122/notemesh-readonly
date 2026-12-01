import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import path from "node:path";

// Reviewed identity only. Bytes are published privately by the operator, outside the Vault.
export const BASELINE = Object.freeze({
  frameworkId: "IOS-RESEARCH-BASELINE",
  version: "v0.1.0-preview",
  expectedSha256: "1a6e561c35025f0f76eaa0c9b5465a83348487a3357dc03eaa3d65f55f213998",
  expectedBytes: 20390,
});
export const FRAMEWORK_PREVIEW_ENV = "IOS_RESEARCH_FRAMEWORK_PREVIEW";
export const releaseName = BASELINE.expectedSha256 + ".md";

export function checkedReleaseDir(dataDir: string): string {
  const dir = path.join(realpathSync(dataDir), "research-framework-releases");
  const st = lstatSync(dir);
  if (!st.isDirectory() || (st.mode & 0o077) !== 0) throw new Error("PRIVATE_RELEASE_DIRECTORY_REQUIRED");
  return dir;
}

// Bound reads even if a file changes after opening. Hash and decode the same buffer.
export function readFrameworkBytes(file: string, sealed: boolean): Buffer {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || (sealed && (st.mode & 0o377) !== 0)) throw new Error("PRIVATE_READ_ONLY_FILE_REQUIRED");
    const bytes = Buffer.alloc(BASELINE.expectedBytes + 1);
    let used = 0;
    while (used < bytes.length) {
      const n = readSync(fd, bytes, used, bytes.length - used, null);
      if (n === 0) return bytes.subarray(0, used);
      used += n;
    }
    throw new Error("RELEASE_SIZE_EXCEEDED");
  } finally {
    closeSync(fd);
  }
}

export function frameworkDigest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function loadResearchFramework(dataDir: string, configuredVersion: string | undefined) {
  const identity = { ...BASELINE, origin: "operator_pinned_preview_release", grantsWriteAccess: false } as const;
  if (configuredVersion !== BASELINE.version)
    return { ...identity, status: configuredVersion === undefined ? "unconfigured" : "unapproved_version", actualSha256: null } as const;

  try {
    const bytes = readFrameworkBytes(path.join(checkedReleaseDir(dataDir), releaseName), true);
    const actualSha256 = frameworkDigest(bytes);
    if (actualSha256 !== BASELINE.expectedSha256 || bytes.length !== BASELINE.expectedBytes)
      return { ...identity, status: "digest_mismatch", actualSha256 } as const;
    return { ...identity, status: "loaded_preview", actualSha256, releaseText: bytes.toString("utf8") } as const;
  } catch (error) {
    const status = error instanceof Error && error.message === "RELEASE_SIZE_EXCEEDED"
      ? "size_mismatch" : "artifact_unavailable";
    return { ...identity, status, actualSha256: null } as const;
  }
}
