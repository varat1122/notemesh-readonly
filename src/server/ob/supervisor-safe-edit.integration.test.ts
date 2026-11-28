import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db";
import { serveMcp } from "../mcp/http";
import { supervisor } from "./supervisor";

const access = { read: true, write: false, label: "oauth:isolated-lifecycle", scopes: ["vault:read", "vault:edit"] };
const require = createRequire(import.meta.url);
const scripts = fileURLToPath(new URL("../../../scripts/", import.meta.url));

type ToolResponse = { isError?: boolean; content: { text: string }[] };

async function call(name: string, args: Record<string, unknown>): Promise<ToolResponse> {
  const response = await serveMcp(new Request("http://localhost/api/safe-edit", {
    method: "POST",
    headers: {
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-03-26",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  }), access, "safe-edit");
  const body = await response.text();
  expect(response.status, body).toBe(200);
  return JSON.parse(body.split("\n").find(line => line.startsWith("data: "))?.slice(6) ?? body).result;
}

function unpack<T>(response: ToolResponse): T {
  expect(response.isError, response.content[0].text).not.toBe(true);
  const { result } = JSON.parse(response.content[0].text);
  return JSON.parse(result.split("\n").slice(1, -1).join("\n"));
}

describe.skipIf(process.platform !== "linux")("Safe Edit with the locked Obsidian CLI and real wrapper", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "notemesh-lifecycle-")));
  const vault = path.join(root, "vault");
  const note = path.join(vault, "Synthetic.md");
  const lock = path.join(vault, ".obsidian", ".sync.lock");
  const cliConfig = path.join(root, "xdg", "obsidian-headless", "sync", "offline");
  const cliLog = path.join(cliConfig, "sync.log");
  const ledger = path.join(root, "daemons");
  const oneShot = path.join(root, "one-shot");
  const original = "# Synthetic\nOriginal text\n";
  let heldCli: number | undefined;
  let heldWrapper: number | undefined;
  let orphanedCli: number | undefined;

  function daemonPids(): number[] {
    return fs.readFileSync(ledger, "utf8").split("\n").filter(Boolean).map(Number);
  }

  function send(pid: number, signal: NodeJS.Signals) {
    try {
      process.kill(pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }

  async function waitForDaemon(count: number) {
    const sup = supervisor();
    await vi.waitFor(() => {
      expect(daemonPids()).toHaveLength(count);
      expect(fs.readFileSync(cliLog, "utf8").match(/Starting sync:/g)).toHaveLength(count);
      expect(fs.existsSync(lock)).toBe(true);
      expect(sup.bidirectionalVerified()).toBe(true);
      expect(sup.status().activity.active).toBe(false);
    }, { timeout: 12_000 });
  }

  async function preview(operationId: string, oldText: string, newText: string) {
    const result = unpack<{ previewToken: string; beforeHash: string }>(await call("preview_edit", {
      operationId, path: "Synthetic.md", reason: "Isolated lifecycle test",
      change: { kind: "replace", oldText, newText },
    }));
    return { operationId, previewToken: result.previewToken, expectedHash: result.beforeHash };
  }

  async function expectPreviewOnly(operationId: string) {
    expect(fs.readFileSync(note, "utf8")).toBe(original);
    const status = unpack(await call("get_edit_status", { operationId }));
    expect(status).toMatchObject({ status: "preview", receipt: null });
  }

  beforeEach(() => {
    fs.mkdirSync(cliConfig, { recursive: true });
    fs.mkdirSync(vault, { recursive: true });
    fs.mkdirSync(path.join(root, "home"), { recursive: true });
    fs.writeFileSync(note, original);
    fs.writeFileSync(ledger, "");
    fs.rmSync(cliLog, { force: true });
    fs.rmSync(oneShot, { force: true });
    fs.writeFileSync(path.join(root, "cloud-sync-preflight.json"), "{}");
    fs.writeFileSync(path.join(cliConfig, "config.json"), JSON.stringify({
      vaultId: "offline", vaultName: "Offline fixture", vaultPath: vault, host: "127.0.0.1:1",
      syncMode: "bidirectional", conflictStrategy: "merge",
      encryptionVersion: 0, encryptionKey: Buffer.alloc(32).toString("base64"), encryptionSalt: "offline",
    }));
    for (const file of ["ob-readonly.mjs", "cloud-sync-preflight.mjs"]) {
      fs.copyFileSync(path.join(scripts, file), path.join(root, file));
    }
    fs.chmodSync(path.join(root, "ob-readonly.mjs"), 0o755);
    // Record the native CLI PID before exec. The CLI itself serves every command.
    fs.writeFileSync(path.join(root, "ob"), `#!/bin/sh
if [ "$1" = sync ]; then
  if [ "$2" = --continuous ]; then
    printf '%s\\n' "$$" >> "$DATA_DIR/daemons"
    if [ "$SILENCE_TEST_CLI" = 1 ]; then exec >/dev/null 2>&1; fi
  else
    touch "$DATA_DIR/one-shot"
  fi
fi
exec "$TEST_NODE" "$TEST_OB_CLI" "$@"
`, { mode: 0o755 });
    vi.stubEnv("PATH", `${root}:${process.env.PATH}`);
    vi.stubEnv("TEST_NODE", process.execPath);
    vi.stubEnv("TEST_OB_CLI", require.resolve("obsidian-headless"));
    vi.stubEnv("XDG_CONFIG_HOME", path.join(root, "xdg"));
    vi.stubEnv("DATA_DIR", root);
    vi.stubEnv("OBSIDIAN_AUTH_TOKEN", "offline-placeholder");
    vi.stubEnv("OB_BIN", path.join(root, "ob-readonly.mjs"));
    vi.stubEnv("BASE_URL", "http://localhost");
    vi.stubEnv("CLOUD_INTAKE", "1");
    vi.stubEnv("SAFE_EDIT_ENABLED", "1");
    vi.stubEnv("SAFE_EDIT_SINGLE_WRITER", "1");
    heldCli = undefined;
    heldWrapper = undefined;
    orphanedCli = undefined;
    delete (globalThis as Record<string, unknown>).__notemeshSupervisor;
  });

  afterEach(async () => {
    const sup = supervisor();
    sup.stop();
    if (heldCli !== undefined) send(heldCli, "SIGCONT");
    if (heldWrapper !== undefined) send(heldWrapper, "SIGCONT");
    if (orphanedCli !== undefined) send(orphanedCli, "SIGTERM");
    await vi.waitFor(() => {
      expect(sup.state).toBe("stopped");
      expect(fs.existsSync(lock)).toBe(false);
    }, { timeout: 5_000 });
    vi.unstubAllEnvs();
  });

  afterAll(() => {
    vi.stubEnv("DATA_DIR", root);
    db().close();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("writes and verifies two consecutive edits, including a stop slower than Execa's default", async () => {
    const sup = supervisor();
    sup.start();
    let oldText = "Original text";
    for (const [index, newText] of ["First write", "Second write"].entries()) {
      await waitForDaemon(index + 1);
      const cli = daemonPids().at(-1)!;
      const args = await preview(`isolated-cycle-0${index + 1}`, oldText, newText);
      if (index === 0) {
        heldCli = cli;
        send(cli, "SIGSTOP");
      }
      const pending = call("apply_edit", args);
      if (index === 0) {
        await vi.waitFor(() => expect(sup.getLogs().some(({ line }) => line.includes("safe-edit pause requested"))).toBe(true));
        await delay(6_000);
        send(cli, "SIGCONT");
      }
      const applied = unpack(await pending);
      const bytes = fs.readFileSync(note);
      expect(bytes.toString()).toBe(`# Synthetic\n${newText}\n`);
      expect(applied).toMatchObject({
        receipt: { readback: "verified", afterHash: createHash("sha256").update(bytes).digest("hex") },
      });
      expect(unpack(await call("get_edit_status", args))).toMatchObject({ status: "written" });
      expect(() => process.kill(cli, 0)).toThrow(/ESRCH/);
      heldCli = undefined;
      oldText = newText;
    }
    await waitForDaemon(3);
    expect(new Set(daemonPids()).size).toBe(3);
    expect(fs.existsSync(oneShot)).toBe(false);
  }, 45_000);

  it("times out with zero writes, blocks competing Sync, and resumes after the same CLI exits late", async () => {
    const sup = supervisor();
    sup.start();
    await waitForDaemon(1);
    heldCli = daemonPids()[0];
    send(heldCli, "SIGSTOP");
    const args = await preview("isolated-late-01", "Original text", "Must never be written");
    const started = performance.now();
    const applied = await call("apply_edit", args);
    expect(applied).toMatchObject({ isError: true, content: [{ text: "Sync did not stop; no edit applied" }] });
    expect(performance.now() - started).toBeGreaterThanOrEqual(10_000);
    expect(fs.existsSync(lock)).toBe(true);
    sup.start();
    sup.resetAndStart();
    expect(await sup.syncNow()).toMatchObject({ ok: false });
    expect(daemonPids()).toHaveLength(1);
    await expectPreviewOnly(args.operationId);

    send(heldCli, "SIGCONT");
    await waitForDaemon(2);
    expect(() => process.kill(heldCli!, 0)).toThrow(/ESRCH/);
    heldCli = undefined;
    await expectPreviewOnly(args.operationId);
    expect(fs.existsSync(oneShot)).toBe(false);
  }, 30_000);

  it("refuses an edit after abnormal wrapper exit even when the live CLI has closed its pipes", async () => {
    vi.stubEnv("SILENCE_TEST_CLI", "1");
    const sup = supervisor();
    sup.start();
    await waitForDaemon(1);
    const cli = daemonPids()[0];
    const parent = fs.readFileSync(`/proc/${cli}/status`, "utf8").match(/^PPid:\s+(\d+)$/m);
    expect(parent).not.toBeNull();
    heldWrapper = Number(parent![1]);
    // Suspend the wrapper before it can forward the pause signal. The orphan
    // stays alive and keeps the real Vault lock after the wrapper has exited.
    send(heldWrapper, "SIGSTOP");
    const args = await preview("isolated-abnormal-01", "Original text", "Must never be written");
    const pending = call("apply_edit", args);
    await vi.waitFor(() => expect(sup.getLogs().some(({ line }) => line.includes(`safe-edit pause requested pid=${heldWrapper}`))).toBe(true));
    send(heldWrapper, "SIGKILL");
    heldWrapper = undefined;
    orphanedCli = cli;
    expect(await pending).toMatchObject({ isError: true, content: [{ text: "Sync exit was not confirmed; no edit applied" }] });
    expect(process.kill(cli, 0)).toBe(true);
    expect(fs.existsSync(lock)).toBe(true);
    expect(sup.getLogs().some(({ line }) => line.includes("process group is still present"))).toBe(true);
    sup.start();
    sup.resetAndStart();
    expect(await sup.syncNow()).toMatchObject({ ok: false, output: "Previous Sync process group is still present" });
    await expectPreviewOnly(args.operationId);
    expect(daemonPids()).toHaveLength(1);
    expect(fs.existsSync(oneShot)).toBe(false);
  }, 15_000);
});
