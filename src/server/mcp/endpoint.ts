import { env } from "../env";
import type { McpAccess } from "./server";

export type McpEndpoint = "research" | "save-analysis" | "safe-edit" | "portfolio";
export const EDIT_SCOPES = ["vault:read", "vault:edit"] as const;
export const SAVE_SCOPES = ["vault:read", "inbox:submit"] as const;
export const PORTFOLIO_SCOPES = ["portfolio:read", "portfolio:write"] as const;
const endpointScopes = (endpoint: McpEndpoint): readonly string[] =>
  endpoint === "safe-edit" ? EDIT_SCOPES : endpoint === "portfolio" ? PORTFOLIO_SCOPES : SAVE_SCOPES;

export function mcpResourceUrl(endpoint: McpEndpoint): string {
  return `${env.baseUrl}/api/${endpoint === "research" ? "mcp" : endpoint}`;
}

export function resourceMetadataUrl(endpoint: McpEndpoint): string {
  return `${env.baseUrl}/.well-known/oauth-protected-resource${endpoint === "research" ? "" : `/api/${endpoint}`}`;
}

export function protectedResourceMetadata(endpoint: McpEndpoint) {
  return {
    resource: mcpResourceUrl(endpoint),
    authorization_servers: [`${env.baseUrl}/api/auth`],
    scopes_supported: [...endpointScopes(endpoint)],
    bearer_methods_supported: ["header"],
  };
}

export function oauthChallenge(endpoint: McpEndpoint, insufficientScope = false): string {
  return `Bearer resource_metadata="${resourceMetadataUrl(endpoint)}", ` +
    (insufficientScope ? 'error="insufficient_scope", ' : "") +
    `scope="${endpointScopes(endpoint).join(" ")}"`;
}

// Do not derive this from approved consent, a client's registered scopes, or
// convenience flags. Only scopes carried by the verified OAuth access token
// authorize a submission. API keys never authorize this endpoint.
export function canSaveAnalysis(access: McpAccess): boolean {
  return access.label.startsWith("oauth:") &&
    SAVE_SCOPES.every((scope) => access.scopes?.includes(scope));
}

export function saveScopeRequired(): Response {
  return new Response(JSON.stringify({
    jsonrpc: "2.0", id: null,
    error: { code: -32004, message: "Saving analysis requires the vault:read and inbox:submit OAuth scopes." },
  }), {
    status: 403,
    headers: {
      "Content-Type": "application/json",
      "WWW-Authenticate": oauthChallenge("save-analysis", true),
    },
  });
}

export function canSafeEdit(access: McpAccess): boolean {
  return access.label.startsWith("oauth:") && EDIT_SCOPES.every(s => access.scopes?.includes(s));
}
export function editScopeRequired(): Response {
  return new Response(JSON.stringify({error:"New vault:read vault:edit OAuth consent required"}),{status:403,headers:{"Content-Type":"application/json","WWW-Authenticate":oauthChallenge("safe-edit",true)}});
}

// Portfolio grants stand alone: no vault scope implies them and they imply none.
export function canPortfolio(access: McpAccess, write = false): boolean {
  return access.label.startsWith("oauth:") && !!access.scopes?.includes("portfolio:read") && (!write || access.scopes.includes("portfolio:write"));
}
export function portfolioScopeRequired(): Response {
  return new Response(JSON.stringify({ error: "portfolio:read OAuth consent required" }), { status: 403,
    headers: { "Content-Type": "application/json", "WWW-Authenticate": oauthChallenge("portfolio", true) } });
}
