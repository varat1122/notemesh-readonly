import {afterEach,beforeEach,expect,it,vi} from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import {spawnSync} from "node:child_process";
import type {McpAccess} from "./mcp/server";
vi.mock("./auth",()=>({auth:{},runAuthMigrations:async()=>{}}));
vi.mock("@solidjs/router",()=>({json:Response.json.bind(Response)}));
let root:string,sql:ReturnType<typeof import("./db").db>;
let md:typeof import("./markdown-admission");
const base="https://fixture.invalid",sha="a".repeat(64),policy="ios-private-derived/v1" as const;
const input={kind:"delegate",client:"chat",operations:["store","inspect"],policy,expected:0};
const control=(cmd:unknown)=>md.control("u","s",cmd);
const status=()=>control({kind:"status"});
const grant=()=>control({...input,until:Date.now()+60000});
beforeEach(async()=>{
  root=fs.mkdtempSync(path.join(os.tmpdir(),"ios-delegation-"));
  vi.stubEnv("DATA_DIR",root);vi.stubEnv("BASE_URL",base);vi.stubEnv("ENCRYPTION_KEY",Buffer.alloc(32,5).toString("base64"));
  vi.stubEnv("IOS_MD_RETAIN_DERIVED_SHA256",sha);vi.resetModules();
  sql=(await import("./db")).db();
  const {SINGLE_ADMIN_TRIGGER}=await import("./claim");
  sql.exec(`CREATE TABLE user(id TEXT); INSERT INTO user VALUES('u'); ${SINGLE_ADMIN_TRIGGER}
    CREATE TABLE session(id TEXT,userId TEXT,expiresAt INTEGER); INSERT INTO session VALUES('s','u',4102444800000);
    CREATE TABLE oauthClient(id TEXT,clientId TEXT,disabled INTEGER);INSERT INTO oauthClient VALUES('r','chat',0);
    CREATE TABLE oauthConsent(id TEXT,clientId TEXT,userId TEXT,referenceId TEXT,scopes TEXT);
    INSERT INTO oauthConsent VALUES('c','chat','u',NULL,'vault:read,vault:edit');`);
  md=await import("./markdown-admission");
});
afterEach(()=>{if(sql.open)sql.close();vi.unstubAllEnvs();vi.restoreAllMocks();fs.rmSync(root,{recursive:true,force:true});});
it("Routine A4 denies non-owner, expired grant, stale CAS, client with no consent and arbitrary settings",()=>{
  const cmd={...input,until:Date.now()+60000};
  expect(()=>md.control("x","s",cmd)).toThrow();
  expect(()=>md.control("u","other",cmd)).toThrow();
  expect(()=>control({...cmd,until:1})).toThrow();
  expect(()=>control({...cmd,client:"other"})).toThrow();
  expect(()=>control({...cmd,key:"timezone"})).toThrow();
  grant();expect(grant).toThrow();expect(status().sequence).toBe(1);
});
it("Routine A4 dedicated RPC is classified and rejects bearer or missing control header",async()=>{
  const MARKDOWN_OWNER_RPC="manageMarkdownAdmission";
  const {HANDLER_NAMES,POST}=await import("../routes/api/rpc/[fn]");
  expect(HANDLER_NAMES.filter(n=>n===MARKDOWN_OWNER_RPC)).toEqual(["manageMarkdownAdmission"]);
  for(const h of [{},{"x-ios-markdown-control":"1",authorization:"Bearer synthetic"}]){
    const request=new Request(base+"/api/rpc/"+MARKDOWN_OWNER_RPC,{method:"POST",headers:new Headers(h as Record<string,string>)});
    const response=await POST({request,params:{fn:MARKDOWN_OWNER_RPC}} as unknown as Parameters<typeof POST>[0]);
    expect(response.status).toBe(403);
  }
  expect(status().sequence).toBe(0);
});
it.each(["head","gap","mutate"])("Routine A5 %s corruption refuses even exact legacy lookup",mode=>{
  grant();control({kind:"deny",operations:["store"],sha256:sha,expected:1});
  sql.exec(mode==="head"?"DELETE FROM settings WHERE key='ios.md.v1/head'":mode==="gap"?
    "DELETE FROM settings WHERE key='ios.md.v1/000000000002'":"UPDATE settings SET value='{}' WHERE key='ios.md.v1/000000000002'");
  expect(status).toThrow();
  expect(()=>md.governed({label:"oauth:chat",read:true,write:false},"store",sha,()=>true)).toThrow();
});
it("Routine A9 contention with another process and stale delegation cannot overtake revoke",()=>{
  grant();
  md.writer(()=>{
    const result=spawnSync(process.execPath,["-e","try{require('fs').mkdirSync(process.argv[1])}catch(e){process.exit(e.code==='EEXIST'?23:1)}",path.join(root,"safe-edit.lock")]);
    expect(result.status).toBe(23);
    expect(()=>control({kind:"revoke",expected:1})).toThrow();
  });
  control({kind:"revoke",expected:1});
  expect(()=>control({...input,expected:1,until:Date.now()+60000})).toThrow();
  expect(status()).toMatchObject({sequence:2,revoked:true,legacyRollbackSafe:false});
});
it("Routine A9 interruption between event and head rolls back both, deny survives reopen",async()=>{
  expect(status().legacyRollbackSafe).toBe(true);grant();
  sql.exec("CREATE TEMP TRIGGER fail_head BEFORE UPDATE ON settings WHEN new.key='ios.md.v1/head' BEGIN SELECT RAISE(ABORT,'fault'); END;");
  const deny={kind:"deny",operations:["store"],sha256:sha,expected:1};
  expect(()=>control(deny)).toThrow(/fault/);
  expect(status()).toMatchObject({sequence:1,denials:0});
  sql.exec("DROP TRIGGER fail_head");control(deny);
  sql.close();vi.resetModules();md=await import("./markdown-admission");sql=(await import("./db")).db();
  expect(status()).toMatchObject({sequence:2,denials:1,legacyRollbackSafe:false});
  expect(()=>md.governed({label:"oauth:chat",read:true,write:false},"store",sha,()=>true)).toThrow();
});
it.each(["entry missing","fresh missing","fresh mismatch","wrong issuer","wrong client","expired grant","session changed","copied label"])(
  "Routine A3 verified identity %s refuses before callback",async mode=>{
    grant();
    const {rememberMarkdownIdentity}=await import("./mcp/auth");
    function identity(entry:boolean):McpAccess{
      const client=mode==="wrong client"?"other":"chat";
      const a={label:"oauth:"+client,read:true,write:false,scopes:["vault:read","vault:edit"]};
      const sub=mode===(entry?"entry missing":"fresh missing")?undefined:!entry&&mode==="fresh mismatch"?"x":"u";
      rememberMarkdownIdentity(a,"JWT",sub,client,!entry&&mode==="session changed"?"t":"s",
        mode==="wrong issuer"?"wrong":base+"/api/auth");
      return mode==="copied label"?{...a}:a;
    }
    const a=identity(true),b=identity(false);
    if(mode==="expired grant")vi.spyOn(Date,"now").mockReturnValue(Date.now()+70000);
    const called=vi.fn();
    expect(()=>md.governed({...a,credentials:()=>[a,b],finalCheck:()=>{}},"store",sha,called,
      {bytes:Buffer.from("x"),assessment:{policy,sha256:sha,byteLength:1,document:"d",version:"v",provenance:"p",evidence:"e",finding:"ordinary",blocked:[]}})).toThrow();
    expect(called).not.toHaveBeenCalled();
  });
it("Routine A9 abrupt child exit cannot commit a partial ledger or reclaim a held writer lock",()=>{
  grant();
  const child=spawnSync(process.execPath,["-e",`
    const d=new(require("better-sqlite3"))(process.argv[1]);
    require("fs").mkdirSync(process.argv[2]);
    d.exec("BEGIN IMMEDIATE; DELETE FROM settings WHERE key='ios.md.v1/head'");
    process.kill(process.pid,"SIGKILL");
  `,sql.name,path.join(root,"safe-edit.lock")]);
  expect(child.signal).toBe("SIGKILL");
  expect(status).toThrow();
  // The crashed synthetic process is dead. Only the fixture operator clears its lock.
  fs.rmdirSync(path.join(root,"safe-edit.lock"));
  expect(status()).toMatchObject({sequence:1,delegated:"chat"});
});
