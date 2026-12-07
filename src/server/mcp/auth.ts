import { env } from "../env";
import crypto from "node:crypto";
import { db } from "../db";
import type { McpAccess } from "./server";

// A JWT has exactly two dots and three base64url segments.
export function looksLikeJwt(token: string): boolean {
  const parts = token.split(".");
  return parts.length === 3 && parts.every((p) => p.length > 0);
}

// Clients that send an RFC 8707 `resource` parameter (Codex, MCP Inspector) get
// an audience-bound JWT we can verify against our own JWKS. Clients that omit
// it (Claude Code) get an OPAQUE access token instead — there's no audience to
// bind, so the provider issues a random string. We are the authorization
// server, so validate those locally against the token table, which stores
// base64(sha256(token)).
/**
 * Does this client still exist?
 *
 * Revoking a connector deletes its row, its tokens, its refresh tokens and its
 * consent. That ends access immediately for an opaque token, which is looked up
 * below — but a JWT is verified against our JWKS with no database involved, so
 * one already issued stays cryptographically valid for the rest of its hour no
 * matter what the admin UI was told to do.
 *
 * This is the check that closes that. One indexed lookup on a request that
 * already opens SQLite for everything else, in exchange for a Revoke button
 * that revokes.
 */
export function oauthClientExists(clientId: string): boolean {
  const row = db()
    .prepare('SELECT 1 AS ok FROM "oauthClient" WHERE clientId = ? LIMIT 1')
    .get(clientId) as { ok: number } | undefined;
  return Boolean(row);
}

export function accessFromOpaqueOAuth(token: string, currentMarkdown = false, observe?: AuthorityObserver): McpAccess | null {
  const digest = crypto.createHash("sha256").update(token).digest();
  // Try both base64 alphabets/paddings the provider might use.
  const candidates = [
    digest.toString("base64"),
    digest.toString("base64").replace(/=+$/, ""),
    digest.toString("base64url"),
    digest.toString("base64url").replace(/=+$/, ""),
  ];
  const placeholders = candidates.map(() => "?").join(",");
  // Read identity and scope in the same snapshot. Old tables without a
  // user relation can still serve legacy requests, never routine admission.
  const columns=db().prepare("PRAGMA table_info(oauthAccessToken)").all() as {name:string}[];
  const bound=["userId","sessionId","revoked"].every(k=>columns.some(c=>c.name===k));
  const rows = db().prepare(
    `SELECT clientId, scopes, expiresAt ${bound?", userId, sessionId, revoked":currentMarkdown?", revoked, sessionId":""}
     FROM "oauthAccessToken" WHERE token IN (${placeholders}) LIMIT 2`,
  ).all(...candidates) as { clientId: string; scopes: string; expiresAt: string | number;
    revoked?: unknown; sessionId?: string | null;userId?:string }[];
  const unique=rows.length===1;
  if(!currentMarkdown && rows.length>1)rows.length=1; // preserve ordinary non-MD behavior
  if (rows.length !== 1) return refuse(observe, rows.length ? "TOKEN_AMBIGUOUS" : "TOKEN_MISSING");
  const row = rows[0];
  if (currentMarkdown) {
    if (observe && observe.actor !== `oauth:${row.clientId}`) return refuse(observe, "ACTOR_MISMATCH");
    if (row.revoked != null) return refuse(observe, "TOKEN_REVOKED");
    if (!currentMarkdownPrincipal(row.clientId, row.sessionId, observe)) return null;
  }

  const expiresAt =
    typeof row.expiresAt === "number" ? row.expiresAt : new Date(row.expiresAt).getTime();
  if (!Number.isFinite(expiresAt)) return refuse(observe, "EXPIRY_INVALID");
  if (expiresAt <= Date.now()) return refuse(observe, "TOKEN_EXPIRED");

  let scopes: string[] = [];
  try {
    const parsed = JSON.parse(row.scopes);
    if (Array.isArray(parsed)) scopes = parsed.filter((s) => typeof s === "string");
  } catch {
    scopes = String(row.scopes).split(/[\s,]+/).filter(Boolean);
  }
  const access=accessFromScopes(scopes, `oauth:${row.clientId}`);
  if(unique && bound && row.revoked==null)
    rememberMarkdownIdentity(access,"opaque",row.userId,row.clientId,row.sessionId,env.baseUrl+"/api/auth");
  return access;
}

// Resolve MCP request credentials: an API key (Authorization: Bearer or
// x-api-key header) or an OAuth access token (JWT from the oauth-provider
// plugin, validated in the route via mcpHandler).
export async function accessFromApiKey(request: Request): Promise<McpAccess | null> {
  const headerKey =
    request.headers.get("x-api-key") ??
    bearerToken(request);
  if (!headerKey) return null;
  try {
    // Keep verified identity helpers independent of provider initialization.
    const { auth } = await import("../auth");
    const res = await auth.api.verifyApiKey({ body: { key: headerKey } });
    if (res.valid && res.key) {
      return { read: true, write: false, label: `api-key:${res.key.name ?? res.key.id}` };
    }
  } catch {
    // fall through — not a valid API key; may be an OAuth JWT instead
  }
  return null;
}

export function bearerToken(request: Request): string | null {
  const h = request.headers.get("authorization");
  if (!h) return null;
  const m = h.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

export function accessFromScopes(scopes: string[], label: string): McpAccess {
  return {
    scopes: [...scopes],
    read: scopes.includes("vault:read") || scopes.includes("vault:write"),
    write: false,
    intake: scopes.includes("inbox:submit"),
    label,
  };
}

// Reverify asynchronously while Sync is paused, then use the returned synchronous
// authority check inside the writer lock and immediately before publication.
// Optional per-call observations only. No request data is serialized.
export type AuthorityFailure = "TOKEN_AMBIGUOUS" | "TOKEN_MISSING" | "TOKEN_REVOKED" |
  "ACTOR_MISMATCH" | "EXPIRY_INVALID" | "TOKEN_EXPIRED" | "VERIFY_FAILED" |
  "CLAIM_CONFLICT" | "CLIENT_MISSING" | "CLIENT_DISABLED_OR_INVALID" |
  "SESSION_INVALID" | "SESSION_MISSING" | "SESSION_PARSE_ERROR" | "SESSION_EXPIRED";
export type AuthorityObserver = {
  readonly actor: string;
  kind?: "JWT" | "OPAQUE";
  session?: "ABSENT" | "VALID";
  failure?: AuthorityFailure;
};
export function refuse(observe: AuthorityObserver | undefined, reason: AuthorityFailure): null {
  if (observe) observe.failure ??= reason;
  return null;
}
export type MarkdownAuthority = (observe?: AuthorityObserver) => Promise<() => McpAccess | null>;

export function currentMarkdownPrincipal(clientId: string, sessionId?: unknown, observe?: AuthorityObserver): boolean {
  const fail = (reason: AuthorityFailure) => { refuse(observe, reason); return false; };
  if (!clientId) return fail("CLIENT_MISSING");
  if (!db().prepare('SELECT 1 FROM "oauthClient" WHERE clientId=? AND coalesce(disabled,0)=0').get(clientId)) {
    return fail(observe && oauthClientExists(clientId) ? "CLIENT_DISABLED_OR_INVALID" : "CLIENT_MISSING");
  }
  if (sessionId == null) {
    if (observe) observe.session = "ABSENT";
    return true;
  }
  if (typeof sessionId !== "string" || !sessionId) return fail("SESSION_INVALID");
  const session = db().prepare('SELECT expiresAt FROM "session" WHERE id=?').get(sessionId) as
    { expiresAt: string | number } | undefined;
  if (!session) return fail("SESSION_MISSING");
  const expiry = new Date(session.expiresAt).getTime();
  if (!Number.isFinite(expiry)) return fail("SESSION_PARSE_ERROR");
  if (!(expiry > Date.now())) return fail("SESSION_EXPIRED");
  if (observe) observe.session = "VALID";
  return true;
}

// Only the verified credential paths populate this side channel. Object spreads,
// RPC arguments and MCP inputs cannot copy it into an authenticated request.
type Identity = Readonly<{kind:"JWT"|"opaque"; owner:string; client:string; sid:string; issuer:string}>;
const principals = new WeakMap<McpAccess,Identity>();
export function rememberMarkdownIdentity(access:McpAccess,kind:Identity["kind"],owner:unknown,
  client:string,sid:unknown,issuer:unknown) {
  if(typeof owner==="string" && owner && typeof sid==="string" && sid &&
    typeof issuer==="string" && issuer && client && access.label==="oauth:"+client)
    principals.set(access,Object.freeze({kind,owner,client,sid,issuer}));
  return access;
}
export function markdownIdentity(access:McpAccess) { return principals.get(access); }
