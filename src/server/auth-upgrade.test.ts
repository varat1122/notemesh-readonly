import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "notemesh-authupgrade-"));
  process.env.DATA_DIR = root;
  process.env.ENCRYPTION_KEY ??= Buffer.alloc(32, 12).toString("base64");
});

afterEach(async () => {
  (await import("./db")).db().close();
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
  delete process.env.DATA_DIR;
});

async function boot() {
  vi.resetModules();
  const { auth, runAuthMigrations } = await import("./auth");
  await runAuthMigrations();
  return auth;
}

/** Turn a fresh 1.7 account table into the shape 1.6 left behind. */
async function reshapeTo16() {
  const { db } = await import("./db");
  const d = db();
  d.exec(`
    CREATE TABLE account_16 AS SELECT id, accountId, providerId, userId, accessToken, refreshToken, idToken,
      accessTokenExpiresAt, refreshTokenExpiresAt, scope, password, createdAt, updatedAt FROM account;
    DROP TABLE account;
    ALTER TABLE account_16 RENAME TO account;
  `);
  const columns = (d.prepare("PRAGMA table_info(account)").all() as { name: string }[]).map((c) => c.name);
  expect(columns).not.toContain("issuer");
  d.close();
}

describe("Better Auth 1.7.16 account compatibility", () => {
  it("accepts a claimed 1.6-style database without issuer and preserves admin sign-in", async () => {
    const auth = await boot();
    await auth.api.signUpEmail({
      body: { email: "admin@example.com", password: "the-original-password", name: "Admin" },
    });
    await reshapeTo16();
    const upgraded = await boot();
    const d = (await import("./db")).db();
    const cols = (d.prepare("PRAGMA table_info(account)").all() as { name: string }[]).map(c => c.name);
    expect(cols).not.toContain("issuer");
    const res = await upgraded.api.signInEmail({
      body: { email: "admin@example.com", password: "the-original-password" },
    });
    expect(res.user.email).toBe("admin@example.com");
  });

  it.each(["fresh 1.7.2", "backfilled 1.6"])("preserves the %s legacy schema and existing credential", async shape => {
    await legacyFixture({ staticDefault: shape === "backfilled 1.6" });
    const before = await accountSnapshot();
    (await import("./db")).db().close();

    const auth = await boot();
    expect(await accountSnapshot()).toEqual(before);
    const session = await auth.api.signInEmail({
      body: { email, password },
      asResponse: true,
    });
    expect(session.status).toBe(200);
    const headers = new Headers({ cookie: session.headers.get("set-cookie")!.split(";")[0] });
    expect(await auth.api.getSession({ headers })).toMatchObject({ user: { email } });
    const accounts = await auth.api.listUserAccounts({ headers });
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).not.toHaveProperty("issuer");
    expect(accounts[0]).not.toHaveProperty("legacyIssuer");
    expect(await accountSnapshot()).toEqual(before);
  });

  it("writes a server-owned credential through the no-default legacy column", async () => {
    await legacyFixture({ claimed: false });
    (await import("./db")).db().close();
    const auth = await boot();
    const response = await auth.handler(new Request(new URL("/api/auth/sign-up/email", auth.options.baseURL as string), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password, name: "Admin", issuer: "caller-value", legacyIssuer: "caller-value" }),
    }));
    expect(response.status).toBe(200);
    const { user } = await response.json();
    expect(user).not.toHaveProperty("issuer");
    expect(user).not.toHaveProperty("legacyIssuer");
    const d = (await import("./db")).db();
    expect(d.prepare("SELECT issuer, providerId, accountId, userId FROM account").all()).toEqual([
      { issuer: "local:credential", providerId: "credential", accountId: user.id, userId: user.id },
    ]);
    const headers = new Headers({ cookie: response.headers.get("set-cookie")!.split(";")[0] });
    const newPassword = "a-different-synthetic-password";
    await auth.api.changePassword({ headers, body: { currentPassword: password, newPassword } });
    expect(d.prepare("SELECT issuer FROM account").all()).toEqual([{ issuer: "local:credential" }]);
    expect(await auth.api.signInEmail({ body: { email, password: newPassword } })).toMatchObject({ user: { email } });
  });

  it.each([
    ["unexpected issuer/accountId index", `
      DROP INDEX account_issuer_accountId_uidx;
      CREATE UNIQUE INDEX account_issuer_accountId_uidx ON account(accountId, issuer);
    `],
    ["unexpected issuer column definition", `
      DROP INDEX account_issuer_accountId_uidx;
      ALTER TABLE account DROP COLUMN issuer;
      ALTER TABLE account ADD COLUMN issuer TEXT;
      CREATE UNIQUE INDEX account_issuer_accountId_uidx ON account(issuer, accountId);
    `],
    ["unsupported account trigger or issuer view", `
      CREATE TRIGGER unsupported_account_trigger AFTER UPDATE ON account BEGIN SELECT 1; END;
    `],
    ["non-credential accounts are present", "UPDATE account SET providerId = 'other'"],
    ["duplicate provider/account IDs", `
      INSERT INTO account (id, issuer, accountId, providerId, userId, createdAt, updatedAt)
      SELECT 'duplicate', 'other:credential', accountId, providerId, userId, createdAt, updatedAt FROM account;
    `],
    ["unexpected credential issuer or account ID", "UPDATE account SET issuer = 'other:credential'"],
    ["unexpected credential issuer or account ID", "UPDATE account SET accountId = 'other-account-id'"],
  ])("holds a legacy instance with %s", async (reason, sql) => {
    await legacyFixture();
    const { db } = await import("./db");
    db().exec(sql);
    const before = await accountSnapshot();
    db().close();
    await expect(boot()).rejects.toThrow(reason);
    expect(await accountSnapshot()).toEqual(before);
  });
});

const email = "admin@example.com";
const password = "the-original-password";

async function legacyFixture({ claimed = true, staticDefault = false } = {}) {
  const auth = await boot();
  if (claimed) await auth.api.signUpEmail({ body: { email, password, name: "Admin" } });
  const d = (await import("./db")).db();
  // 1.7.2 DDL and indexes, including the NOT NULL issuer with no SQL default.
  d.exec(`
    ALTER TABLE account RENAME TO account_modern;
    CREATE TABLE "account" (
      "id" text not null primary key, "issuer" text not null ${staticDefault ? "DEFAULT 'local:credential'" : ""},
      "accountId" text not null, "providerId" text not null,
      "userId" text not null references "user" ("id") on delete cascade,
      "accessToken" text, "refreshToken" text, "idToken" text,
      "accessTokenExpiresAt" date, "refreshTokenExpiresAt" date, "scope" text,
      "password" text, "createdAt" date not null, "updatedAt" date not null
    );
    INSERT INTO account SELECT id, 'local:credential', accountId, providerId, userId,
      accessToken, refreshToken, idToken, accessTokenExpiresAt, refreshTokenExpiresAt,
      scope, password, createdAt, updatedAt FROM account_modern;
    DROP TABLE account_modern;
    CREATE INDEX account_userId_idx ON account(userId);
    CREATE UNIQUE INDEX account_issuer_accountId_uidx ON account(issuer, accountId);
  `);
}

async function accountSnapshot() {
  const d = (await import("./db")).db();
  return {
    schema: d.prepare("SELECT name, sql, rootpage FROM sqlite_schema WHERE tbl_name = 'account' ORDER BY name").all(),
    rows: d.prepare("SELECT * FROM account ORDER BY id").all(),
  };
}
