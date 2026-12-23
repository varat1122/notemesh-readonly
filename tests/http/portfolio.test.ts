import { afterAll, beforeAll, expect, it } from "vitest";
import { claimAdmin, markConfigured, startServer, type Server } from "./harness";

/** The portfolio endpoint end to end: off by default, and reachable only with its own OAuth grant when on. */
let off: Server, on: Server, cookie: string;
beforeAll(async () => {
  [off, on] = [await startServer(), await startServer({ PORTFOLIO_ENABLED: "1" })];
  cookie = await claimAdmin(on);
  await markConfigured(on);
}, 60_000);
afterAll(async () => { await off.stop(); await on.stop(); });

const REDIRECT = "http://localhost:9999/cb";
const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const metadata = "/.well-known/oauth-protected-resource/api/portfolio";
const scopes = async (s: Server) => (await (await fetch(`${s.url}/.well-known/oauth-authorization-server`)).json()).scopes_supported as string[];

async function token(scope: string, path: string): Promise<string> {
  const headers = { "Content-Type": "application/json", Origin: on.url }, resource = on.url + path;
  const reg = await (await fetch(`${on.url}/api/auth/oauth2/register`, { method: "POST", headers, body: JSON.stringify({ client_name: "portfolio-test",
    redirect_uris: [REDIRECT], grant_types: ["authorization_code"], response_types: ["code"], token_endpoint_auth_method: "none" }) })).json();
  const query = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: REDIRECT, scope, resource, state: "test",
    code_challenge: CHALLENGE, code_challenge_method: "S256" });
  const authorize = await fetch(`${on.url}/api/auth/oauth2/authorize?${query}`, { headers: { cookie }, redirect: "manual" });
  const consentUrl = authorize.headers.get("location") ?? (await authorize.json()).url as string;
  const consent = await (await fetch(`${on.url}/api/auth/oauth2/consent`, { method: "POST", headers: { ...headers, cookie },
    body: JSON.stringify({ accept: true, oauth_query: consentUrl.split("?")[1] }) })).json();
  const code = new URL(consent.redirectURI ?? consent.url).searchParams.get("code")!;
  const issued = await (await fetch(`${on.url}/api/auth/oauth2/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: reg.client_id, code_verifier: VERIFIER, resource }) })).json();
  expect(issued.access_token, JSON.stringify(issued)).toBeTruthy();
  return issued.access_token;
}
const rpc = (path: string, bearer: string | null, method: string, params: object = {}) => fetch(on.url + path, { method: "POST",
  headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
const message = async (r: Response) => JSON.parse((await r.text()).split("\n").find(l => l.startsWith("data:"))!.slice(5));

it("offers nothing new until it is enabled", async () => {
  expect((await fetch(`${off.url}/api/portfolio`, { method: "POST" })).status).toBe(404);
  expect((await fetch(off.url + metadata)).status).toBe(404);
  expect((await scopes(off)).filter(s => s.startsWith("portfolio"))).toEqual([]);
});

it("challenges an anonymous client for the portfolio scopes", async () => {
  const r = await rpc("/api/portfolio", null, "tools/list");
  expect(r.status).toBe(401);
  expect(r.headers.get("WWW-Authenticate")).toContain('scope="portfolio:read portfolio:write"');
  expect(await (await fetch(on.url + metadata)).json()).toMatchObject({ resource: `${on.url}/api/portfolio`, scopes_supported: ["portfolio:read", "portfolio:write"] });
  expect(await scopes(on)).toEqual(expect.arrayContaining(["portfolio:read", "portfolio:write"]));
});

it("serves a portfolio grant, and neither grant opens the other endpoint", async () => {
  const portfolio = await token("portfolio:read portfolio:write", "/api/portfolio"), research = await token("vault:read", "/api/mcp");
  const listed = await message(await rpc("/api/portfolio", portfolio, "tools/list"));
  expect(listed.result.tools.map((t: { name: string }) => t.name)).toEqual(["portfolio_list", "portfolio_view", "portfolio_performance", "portfolio_entries",
    "portfolio_operation", "portfolio_prepare", "portfolio_commit"]);
  const call = await message(await rpc("/api/portfolio", portfolio, "tools/call", { name: "portfolio_list", arguments: {} }));
  expect(JSON.parse(call.result.content[0].text)).toEqual({ portfolios: [] });
  expect((await rpc("/api/portfolio", research, "tools/list")).status).toBe(401);
  expect((await rpc("/api/mcp", portfolio, "tools/list")).status).toBe(401);
});
