import { afterAll, beforeEach, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createPortfolioMcpServer } from "./portfolio-server";
import { serveMcp } from "./http";
import { ledger } from "../portfolio/store";
import type { McpAccess } from "./server";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "portfolio-mcp-"));
process.env.DATA_DIR = root;
process.env.BASE_URL = "https://portfolio-fixture.test";
const owner: McpAccess = { read: false, write: false, label: "oauth:owner", scopes: ["portfolio:read", "portfolio:write"] };
const source = { kind: "synthetic" };
const cash = [{ currency: "THB", settled: "1000", receivable: "0", payable: "0", liability: "0", lineAvailable: null }];
const start = (mode: string) => [{ type: "portfolio", label: "Synthetic", baseCurrency: "THB", mode }, { type: "account", accountId: "A", label: "A" }];
const opening = [...start("DEMO"), { type: "snapshot", date: "2026-11-01", source, accountId: "A", positions: [], cash }];
const deposit = (amount: string) => [{ type: "cash", date: "2026-11-02", source, accountId: "A", currency: "THB", kind: "deposit", amount }];
beforeEach(() => { delete process.env.PORTFOLIO_REAL_ENABLED; });
afterAll(() => { ledger().close(); fs.rmSync(root, { recursive: true, force: true }); for (const k of ["DATA_DIR", "BASE_URL", "PORTFOLIO_REAL_ENABLED"]) delete process.env[k]; });

async function call(name: string, args: object, access = owner): Promise<any> {
  const server = createPortfolioMcpServer(access), client = new Client({ name: "test", version: "1" });
  const [l, r] = InMemoryTransport.createLinkedPair();
  await server.connect(r); await client.connect(l);
  try {
    const result = await client.callTool({ name, arguments: args as Record<string, unknown> }) as any;
    try { return JSON.parse(result.content[0].text); } catch { return { refused: result.content[0].text, meta: result._meta }; }
  } finally { await client.close(); await server.close(); }
}
let n = 0;
const prepare = (portfolioId: string, entries: unknown[], idempotencyKey = `key-${String(++n).padStart(6, "0")}`, access = owner) => call("portfolio_prepare", { portfolioId, idempotencyKey, entries }, access);
const commit = (p: any, access = owner) => call("portfolio_commit", { operationId: p.operationId, payloadHash: p.payloadHash, expectedRevision: p.expectedRevision }, access);

it("records only on commit, once, and reads the same values back", async () => {
  const p = await prepare("main", opening, "opening-0001");
  expect(p).toMatchObject({ state: "prepared", expectedRevision: 0, before: null, after: { totals: { nav: "1000" } } });
  expect((await call("portfolio_list", {})).portfolios).toEqual([]);
  const receipt = await commit(p);
  expect(receipt).toMatchObject({ revisionBefore: 0, revisionAfter: 3, recorded: 3 });
  // A lost response: repeating commit, prepare or asking for status all find the one save.
  expect(await commit(p)).toEqual(receipt);
  expect(await prepare("main", opening, "opening-0001")).toMatchObject({ state: "committed", receipt });
  expect(await call("portfolio_operation", { operationId: p.operationId })).toMatchObject({ state: "committed", receipt });
  expect(await prepare("main", deposit("1"), "opening-0001")).toMatchObject({ error: { code: "idempotency_key_reused_with_different_entries" } });
  ledger().close(); // Restart: the next call opens the file again.
  expect(await call("portfolio_view", { portfolioId: "main", asOf: "2026-11-01" })).toMatchObject({ revision: 3, mode: "DEMO", totals: { nav: "1000" } });
  const page = await call("portfolio_entries", { portfolioId: "main", limit: 2 });
  expect(page).toMatchObject({ nextAfterSeq: 2, revision: 3 });
  expect(page.entries[0]).toMatchObject({ seq: 1, actor: "oauth:owner", operationId: p.operationId });
  expect((await call("portfolio_entries", { portfolioId: "main", afterSeq: 2 })).nextAfterSeq).toBeNull();
});

it("lets one of two concurrent changes through", async () => {
  const a = await prepare("main", deposit("10")), b = await prepare("main", deposit("20"), "second-writer");
  expect(await commit(a)).toMatchObject({ revisionAfter: 4 });
  expect(await commit(b)).toMatchObject({ error: { code: "revision_conflict" } });
  expect(await commit({ ...b, expectedRevision: 4 })).toMatchObject({ error: { code: "revision_conflict" } });
  expect(await commit({ ...a, payloadHash: "0".repeat(64) })).toMatchObject({ error: { code: "payload_hash_mismatch" } });
  const again = await prepare("main", deposit("20"), "second-writer");
  expect(again).toMatchObject({ operationId: b.operationId, expectedRevision: 4, after: { totals: { nav: "1030" } } });
  expect(await commit(again)).toMatchObject({ revisionAfter: 5 });
});

it("cannot change or remove a recorded entry", () => {
  expect(() => ledger().prepare("UPDATE entries SET entry = '{}'").run()).toThrow("append-only");
  expect(() => ledger().prepare("DELETE FROM entries").run()).toThrow("append-only");
});

it("records real holdings only when the owner has enabled it", async () => {
  expect(await prepare("real", start("REAL"))).toMatchObject({ error: { code: "real_portfolio_not_enabled" } });
  process.env.PORTFOLIO_REAL_ENABLED = "1";
  const p = await prepare("real", start("REAL"));
  delete process.env.PORTFOLIO_REAL_ENABLED;
  expect(await commit(p)).toMatchObject({ error: { code: "real_portfolio_not_enabled" } });
});

it("checks price references against the listing", async () => {
  const instrument = { type: "instrument", instrumentId: "DR", name: "DR", assetType: "dr", currency: "THB", priceRef: { market: "US", symbol: "NVDA" } };
  expect(await prepare("main", [instrument])).toMatchObject({ error: { code: "price_reference_currency_mismatch" } });
});

it("enforces scopes in the handler and at the door, and keeps vault and portfolio grants apart", async () => {
  const reader = { ...owner, scopes: ["portfolio:read"] };
  expect(await call("portfolio_view", { portfolioId: "main", asOf: "2026-11-01" }, reader)).toMatchObject({ revision: 5 });
  expect(JSON.stringify((await prepare("main", deposit("1"), undefined, reader)).meta)).toContain("insufficient_scope");
  const post = (access: McpAccess, endpoint: "portfolio" | "research") => serveMcp(new Request("https://portfolio-fixture.test/api", { method: "POST" }), access, endpoint);
  for (const access of [{ ...owner, read: true, scopes: ["vault:read", "vault:edit"] }, { ...owner, label: "api-key:general" }, { ...owner, scopes: undefined }]) {
    const r = await post(access, "portfolio");
    expect(r.status).toBe(403);
    expect(r.headers.get("WWW-Authenticate")).toContain('scope="portfolio:read portfolio:write"');
  }
  expect((await post(owner, "research")).status).toBe(403);
  // Another connection cannot commit or inspect this one's operation.
  const p = await prepare("main", deposit("1"));
  expect(await commit(p, { ...owner, label: "oauth:other" })).toMatchObject({ error: { code: "operation_not_found" } });
});
