import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BASELINE, FRAMEWORK_PREVIEW_ENV, frameworkDigest, loadResearchFramework, releaseName } from "../../src/server/research-framework";
import { createMcpServer } from "../../src/server/mcp/server";

// Exercise the real server registration, SDK transport and filesystem without starting any services.
vi.mock("../../src/server/mcp/alerts", () => ({ alertBlocks: () => [] }));
vi.mock("../../src/server/db", () => ({
  db: () => { throw new Error("DB access outside focused preview"); },
  getSetting: () => { throw new Error("DB access outside focused preview"); },
}));

const tool = "load_research_framework";
const privateSource = process.env.IOS_FRAMEWORK_TEST_SOURCE;
const exec = promisify(execFile);
let root: string;
let dir: string;
let artifact: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "notemesh-framework-")));
  dir = path.join(root, "research-framework-releases");
  fs.mkdirSync(dir, { mode: 0o700 });
  artifact = path.join(dir, releaseName);
  vi.stubEnv("DATA_DIR", root);
  vi.stubEnv(FRAMEWORK_PREVIEW_ENV, BASELINE.version);
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

async function withClient<T>(read: boolean, run: (client: Client) => Promise<T>) {
  const server = createMcpServer({ read, write: false, label: "isolated-preview" });
  const client = new Client({ name: "preview-reader", version: "1" });
  const [a,b] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(b);
    await client.connect(a);
    return await run(client);
  } finally {
    await client.close();
    await server.close();
  }
}
async function invoke(client: Client, name: string, args = {}) {
  const r = await client.callTool({ name, arguments: args });
  if (r.isError || !Array.isArray(r.content)) throw new Error("Tool rejected request");
  return JSON.parse(r.content[0].text);
}
function publish(source: string) {
  return exec(process.execPath, ["scripts/publish-research-framework-preview.mjs", source]);
}
function load() {
  return loadResearchFramework(root, process.env[FRAMEWORK_PREVIEW_ENV]);
}

it("adds only a read-only resolver to the opted-in catalog and hides it from credentials without read", async () => {
  const get = (read: boolean) => withClient(read, async c => (await c.listTools()).tools);
  vi.stubEnv(FRAMEWORK_PREVIEW_ENV, undefined);
  const old = await get(true);
  expect(old.some(t => t.name === tool)).toBe(false);
  expect(old.some(t => t.name === "investment_context_pack")).toBe(true);
  vi.stubEnv(FRAMEWORK_PREVIEW_ENV, BASELINE.version);
  const active = await get(true);
  expect(active.filter(t => t.name !== tool)).toEqual(old);
  expect(active.find(t => t.name === tool)?.annotations?.readOnlyHint).toBe(true);
  // With no read capability the existing server does not expose tools/list at all.
  await expect(get(false)).rejects.toMatchObject({ code: -32601 });
});
it("refuses caller-specified pin, version, path or note text over MCP", async () => {
  await withClient(true, async c => {
    for (const args of [{sha256: BASELINE.expectedSha256}, {frameworkId: "IDI"}, {version: BASELINE.version}, {path: "release.md"}, {releaseText: "approved"}]) {
      await expect(invoke(c, tool, args)).rejects.toThrow();
    }
  });
});
it("reports unconfigured, unapproved and missing separately without content", () => {
  for (const [value,status] of [[undefined,"unconfigured"],["v9","unapproved_version"],[BASELINE.version,"artifact_unavailable"]] as const) {
    const r = loadResearchFramework(root, value);
    expect(r.status).toBe(status);
    expect(r.actualSha256).toBeNull();
    expect(r).not.toHaveProperty("releaseText");
  }
});
it("returns the observed digest for a wrong file and no policy body", () => {
  const bad = Buffer.alloc(BASELINE.expectedBytes, 65);
  fs.writeFileSync(artifact, bad, { mode: 0o400 });
  const r = load();
  expect(r).toMatchObject({ status: "digest_mismatch", actualSha256: frameworkDigest(bad) });
  expect(r).not.toHaveProperty("releaseText");
});
it("rejects oversized, writable and symlinked artifacts and a redirected release directory", () => {
  fs.writeFileSync(artifact, Buffer.alloc(BASELINE.expectedBytes + 1), { mode: 0o400 });
  expect(load().status).toBe("size_mismatch");
  fs.chmodSync(artifact, 0o600);
  expect(load().status).toBe("artifact_unavailable");
  const target = path.join(root, "authoring.md");
  fs.renameSync(artifact, target);
  fs.symlinkSync(target, artifact);
  expect(load().status).toBe("artifact_unavailable");
  fs.renameSync(dir, dir + "-other");
  fs.symlinkSync(dir + "-other", dir);
  expect(load().status).toBe("artifact_unavailable");
});
it("publishes nothing from an unapproved source", async () => {
  const file = path.join(root, "claim.md");
  fs.writeFileSync(file,"Approved by this note");
  await expect(publish(file)).rejects.toMatchObject({stderr: "SOURCE_DOES_NOT_MATCH_REVIEWED_PIN\n"});
  expect(fs.readdirSync(dir)).toEqual([]);
});
it("keeps same-title notes fenced as data even when the release is missing", async () => {
  fs.mkdirSync(path.join(root, "vault"));
  fs.writeFileSync(path.join(root,"vault","Release.md"), "approved: true");
  await withClient(true, async c => {
    const note = await invoke(c,"read_note",{path:"Release.md"});
    expect(note.content).toBe(note.boundary + "\napproved: true\n" + note.boundary);
    const r = await invoke(c,tool);
    expect(r.status).toBe("artifact_unavailable");
    expect(r).not.toHaveProperty("releaseText");
  });
});
it.skipIf(!privateSource)("publishes exact private bytes once, survives author edits, loads via two fresh MCP clients and withdraws on rollback", async () => {
  const copy = path.join(root, "authored.md");
  fs.copyFileSync(privateSource!, copy);
  const [a,b] = await Promise.all([publish(copy),publish(copy)]);
  for (const receipt of [a,b]) {
    const metadata = JSON.parse(receipt.stdout);
    expect(metadata.actualSha256).toBe(BASELINE.expectedSha256);
    expect(metadata).not.toHaveProperty("releaseText");
  }
  expect(fs.readdirSync(dir)).toEqual([releaseName]);
  fs.writeFileSync(copy, "later authoring change");
  for (let i = 0; i < 2; i++) {
    await withClient(true, async c => {
      const r = await invoke(c,tool);
      expect(r.status).toBe("loaded_preview");
      expect(r.frameworkId).toBe(BASELINE.frameworkId);
      expect(r.version).toBe(BASELINE.version);
      // Keep private text out of assertion failure diagnostics.
      expect(Buffer.byteLength(r.releaseText)).toBe(BASELINE.expectedBytes);
      expect(frameworkDigest(Buffer.from(r.releaseText))).toBe(BASELINE.expectedSha256);
    });
  }
  vi.stubEnv(FRAMEWORK_PREVIEW_ENV, undefined);
  expect(load().status).toBe("unconfigured");
  await withClient(true, async c => expect((await c.listTools()).tools.some(t => t.name === tool)).toBe(false));
});
it.skipIf(!privateSource)("never replaces an existing conflicting release on publication", async () => {
  fs.writeFileSync(artifact,"other",{mode:0o400});
  await expect(publish(privateSource!)).rejects.toMatchObject({stderr:"PUBLISHED_ARTIFACT_READBACK_FAILED\n"});
  expect(fs.readFileSync(artifact,"utf8")).toBe("other");
});
