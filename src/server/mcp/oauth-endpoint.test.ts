import { beforeEach, expect, it, vi } from "vitest";
import { SignJWT } from "jose";
const state = vi.hoisted(() => ({ revoked: false, rememberIdentity: vi.fn() }));
const origin = "https://jwt-fixture.test";
vi.mock("../env", () => ({ env: { baseUrl: "https://jwt-fixture.test" } }));
vi.mock("@better-auth/oauth-provider/resource-client", () => ({ oauthProviderResourceClient: () => ({
  getActions: () => ({ verifyBearerToken: async (token: string, options: { verifyOptions: Record<string, unknown> }) => {
    // A synthetic signed JWT exercises the real issuer/audience verification
    // with the options supplied by our handler, without a network JWKS server.
    const { jwtVerify } = await import("jose");
    return (await jwtVerify(token, new TextEncoder().encode("synthetic-endpoint-binding-test-key"), options.verifyOptions)).payload;
  } }),
}) }));
vi.mock("./auth", () => ({
  bearerToken: (request: Request) => request.headers.get("authorization")?.slice(7),
  oauthClientExists: () => !state.revoked,
  accessFromScopes: (scopes: string[], label: string) => ({ scopes, label }),
  // Observe the verified side-channel handoff; real identity admission is
  // exercised separately in the provider and Markdown authority tests.
  rememberMarkdownIdentity: state.rememberIdentity,
}));
vi.mock("./http", () => ({ serveMcp: async (_request: Request, access: unknown, endpoint: string) =>
  new Response(JSON.stringify({ access, endpoint })) }));
import { handleMcpWithOAuth } from "./oauth";
async function request(audience: string, identity = false) {
  const token = await new SignJWT({ scope: "vault:read inbox:submit", client_id: "fixture-client",
    ...(identity ? { sub: "fixture-owner", sid: "fixture-session" } : {}) })
    .setProtectedHeader({ alg: "HS256" }).setIssuer(`${origin}/api/auth`)
    .setAudience(audience).setExpirationTime("5m")
    .sign(new TextEncoder().encode("synthetic-endpoint-binding-test-key"));
  return new Request(`${origin}/api/save-analysis`, { headers: { Authorization: `Bearer ${token}` } });
}
beforeEach(() => { state.revoked = false; state.rememberIdentity.mockClear(); });
it("accepts a token for the dedicated save resource", async () => {
  const response = await handleMcpWithOAuth(await request(`${origin}/api/save-analysis`), "save-analysis");
  expect(response?.status).toBe(200);
  expect(await response?.json()).toMatchObject({ endpoint: "save-analysis", access: { scopes: ["vault:read", "inbox:submit"] } });
});
it("rejects a research-audience token at the save endpoint and vice versa", async () => {
  expect((await handleMcpWithOAuth(await request(`${origin}/api/mcp`), "save-analysis"))?.status).toBe(401);
  expect((await handleMcpWithOAuth(await request(`${origin}/api/save-analysis`), "research"))?.status).toBe(401);
});
it("preserves valid research and legacy-origin audiences", async () => {
  expect((await handleMcpWithOAuth(await request(`${origin}/api/mcp`), "research"))?.status).toBe(200);
  expect((await handleMcpWithOAuth(await request(origin), "save-analysis"))?.status).toBe(200);
});
it("refuses a revoked client even with a valid save-audience signature", async () => {
  state.revoked = true;
  expect((await handleMcpWithOAuth(await request(`${origin}/api/save-analysis`), "save-analysis"))?.status).toBe(401);
});

it("Safe Edit requires its exact audience, refusing research/save/legacy origin audiences", async () => {
  for (const aud of [origin, `${origin}/api/mcp`, `${origin}/api/save-analysis`]) {
    expect((await handleMcpWithOAuth(await request(aud), "safe-edit"))?.status).toBe(401);
  }
  expect(state.rememberIdentity).not.toHaveBeenCalled();
  expect((await handleMcpWithOAuth(await request(`${origin}/api/safe-edit`), "safe-edit"))?.status).toBe(200);
  expect(state.rememberIdentity).toHaveBeenCalledTimes(1);
  expect(state.rememberIdentity).toHaveBeenCalledWith(
    { scopes: ["vault:read", "inbox:submit"], label: "oauth:fixture-client" },
    "JWT", undefined, "fixture-client", undefined, `${origin}/api/auth`,
  );
});

it("passes only verified Safe Edit identity claims to the Markdown side channel", async () => {
  expect((await handleMcpWithOAuth(await request(`${origin}/api/mcp`, true), "research"))?.status).toBe(200);
  expect((await handleMcpWithOAuth(await request(`${origin}/api/save-analysis`, true), "safe-edit"))?.status).toBe(401);
  state.revoked = true;
  expect((await handleMcpWithOAuth(await request(`${origin}/api/safe-edit`, true), "safe-edit"))?.status).toBe(401);
  expect(state.rememberIdentity).not.toHaveBeenCalled();
  state.revoked = false;
  expect((await handleMcpWithOAuth(await request(`${origin}/api/safe-edit`, true), "safe-edit"))?.status).toBe(200);
  expect(state.rememberIdentity).toHaveBeenCalledTimes(1);
  expect(state.rememberIdentity).toHaveBeenCalledWith(
    { scopes: ["vault:read", "inbox:submit"], label: "oauth:fixture-client" },
    "JWT", "fixture-owner", "fixture-client", "fixture-session", `${origin}/api/auth`,
  );
});
