// Offline operator command. No publication tool is exposed over MCP.
import { chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { BASELINE, FRAMEWORK_PREVIEW_ENV, checkedReleaseDir, frameworkDigest,
  loadResearchFramework, readFrameworkBytes, releaseName } from "../src/server/research-framework.ts";

function publish() {
  const dataDir = process.env.DATA_DIR;
  const version = process.env[FRAMEWORK_PREVIEW_ENV];
  if (version !== BASELINE.version || !dataDir || !path.isAbsolute(dataDir) || process.argv.length !== 3)
    throw new Error("EXPLICIT_PREVIEW_PIN_DATA_DIR_AND_SOURCE_REQUIRED");
  const bytes = readFrameworkBytes(process.argv[2], false);
  if (bytes.length !== BASELINE.expectedBytes || frameworkDigest(bytes) !== BASELINE.expectedSha256)
    throw new Error("SOURCE_DOES_NOT_MATCH_REVIEWED_PIN");

  const parent = realpathSync(dataDir);
  mkdirSync(path.join(parent, "research-framework-releases"), { recursive: true, mode: 0o700 });
  const dir = checkedReleaseDir(parent);
  const stage = mkdtempSync(path.join(dir, ".publish-"));
  try {
    const tmp = path.join(stage, "release");
    writeFileSync(tmp, bytes, { mode: 0o600, flag: "wx" });
    chmodSync(tmp, 0o400);
    try {
      // Link the completed file once. Concurrent publishers never replace a release.
      linkSync(tmp, path.join(dir, releaseName));
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    const { releaseText, ...receipt } = loadResearchFramework(parent, version);
    if (releaseText === undefined) throw new Error("PUBLISHED_ARTIFACT_READBACK_FAILED");
    return receipt;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

try {
  console.log(JSON.stringify(publish()));
} catch (error) {
  // OS errors can contain private paths. Return only our bounded diagnostic or OS code.
  const code = error.code ?? error.message;
  console.error(/^[A-Z_0-9]+$/.test(code) ? code : "PUBLICATION_FAILED");
  process.exitCode = 1;
}
