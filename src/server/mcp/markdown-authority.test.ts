import { beforeAll, afterAll, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { decodeJwt } from "jose";

const adminEvent=vi.hoisted(()=>({request:undefined as Request|undefined}));
vi.mock("solid-js/web",async original=>({...await original<typeof import("solid-js/web")>(),getRequestEvent:()=>adminEvent}));
vi.mock("@solidjs/router",()=>({json:Response.json.bind(Response),redirect:(url:string)=>new Response(url,{status:302})}));
const root = fs.mkdtempSync(path.join(os.tmpdir(), "md-status-"));
const origin = "http://localhost:19874";
process.env.DATA_DIR = root;
process.env.BASE_URL = origin;
process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString("base64");
let auth: typeof import("../auth")["auth"];
let cookie: string;
let fixtureClient:string;
beforeAll(async () => {
  const module = await import("../auth"); auth = module.auth; await module.runAuthMigrations();
  const res = await auth.handler(new Request(`${origin}/api/auth/sign-up/email`, {
    method:"POST", headers:{"Content-Type":"application/json", Origin:origin},
    body:JSON.stringify({email:"synthetic@example.com", password:"synthetic-fixture-passphrase", name:"Fixture"}),
  }));
  expect(res.status).toBe(200);
  const local = await import("../db");
  sql=local.db(); local.setSetting("vault_configured","true");
  vi.stubGlobal("fetch",async (url:Request|string|URL)=>{
    if (String(url instanceof Request ? url.url : url)!==origin+"/api/auth/jwks") throw Error("Unexpected request");
    return auth.handler(new Request(origin+"/api/auth/jwks"));
  });
  cookie = res.headers.getSetCookie().map(c => c.split(";")[0]).join("; ");
  fixtureClient=(await connect(scopes,origin+"/api/safe-edit")).clientId;
}, 30000);
afterAll(async () => { vi.unstubAllGlobals(); (await import("../db")).db().close(); fs.rmSync(root,{recursive:true,force:true}); delete process.env.DATA_DIR; delete process.env.BASE_URL; delete process.env.ENCRYPTION_KEY; });

async function post(endpoint: string, body: Record<string, unknown>, form = false) {
  return auth.handler(new Request(`${origin}/api/auth/oauth2/${endpoint}`, {
    method:"POST", headers:{"Content-Type":form ? "application/x-www-form-urlencoded" : "application/json", Origin:origin, Cookie:cookie},
    body:form ? new URLSearchParams(body as Record<string,string>) : JSON.stringify(body),
  }));
}
async function connect(scopes: string, resource: string) {
  const reg = await (await post("register", {client_name:"synthetic-refresh-test", redirect_uris:["https://example.com/cb"], grant_types:["authorization_code","refresh_token"], response_types:["code"], token_endpoint_auth_method:"none"})).json();
  expect(typeof reg.client_id).toBe("string");
  const params = new URLSearchParams({client_id:reg.client_id, response_type:"code", redirect_uri:"https://example.com/cb", scope:scopes, ...(resource ? {resource} : {}), code_challenge:"E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", code_challenge_method:"S256", state:"synthetic-test"});
  const res = await auth.handler(new Request(`${origin}/api/auth/oauth2/authorize?${params}`, {headers:{Cookie:cookie}}));
  const dest = res.headers.get("location") ?? (await res.json()).url;
  expect(dest.includes("/oauth/consent")).toBe(true);
  const consent = await (await post("consent", {accept:true, oauth_query:dest.split("?")[1]})).json();
  const code = new URL(consent.url ?? consent.redirectURI).searchParams.get("code");
  expect(Boolean(code)).toBe(true);
  const token = await (await post("token", {grant_type:"authorization_code", client_id:reg.client_id, code, redirect_uri:"https://example.com/cb", code_verifier:"dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk", ...(resource ? {resource} : {})}, true)).json();
  expect(typeof token.refresh_token).toBe("string");
  return {clientId:reg.client_id as string, refreshToken:token.refresh_token as string, accessToken:token.access_token as string};
}

import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {InMemoryTransport} from "@modelcontextprotocol/sdk/inMemory.js";
import type {MarkdownAuthority,AuthorityObserver} from "./auth";
const pause=vi.hoisted(()=>vi.fn(async(run:()=>unknown)=>run()));
vi.mock("../safe-edit/sync",()=>({withPausedSync:pause}));
let sql:ReturnType<typeof import("../db").db>;
const operationId="ICW-"+"a".repeat(32);
const scopes="openid email offline_access vault:read vault:edit";
const opt={operationId,diagnoseMarkdownAuthority:true};
const access={label:"oauth:local",read:true,write:false,scopes:scopes.split(" ")};
const unpack=(r:any)=>JSON.parse(JSON.parse(r.content[0].text).result.split("\n").slice(1,-1).join("\n"));
const refusal={isError:true,content:[{type:"text",text:"MD_DIAGNOSTIC_REFUSED"}]};
async function seed(actor:string,review=false){
  const {sha256,producerProof}=await import("../safe-edit/engine");
  const intakeId="IN-1234567890ABCDEF";
  const path=(review?"10_Knowledge/Macro and Markets/Investment Review - Fixture":"00_Inbox/ChatGPT/Investment Intake")+" - "+intakeId+".md";
  const content="private synthetic text",beforeHash=sha256(""),afterHash=sha256(content);
  const proof=producerProof({intakeId,kind:review?"canonical_review":"source_intake"},actor,operationId,path,afterHash);
  const payload={operationId,path,change:{kind:"create",content},canonicalProducer:proof};
  const receipt={operationId,path,beforeHash,afterHash,write:"written",readback:"verified",reindex:"verified",canonicalApplied:proof};
  sql.exec("DROP TABLE IF EXISTS safe_edit_operations");
  try { (await import("../safe-edit/engine")).status(operationId,actor); } catch { /* initialize only */ }
  sql.prepare("INSERT INTO safe_edit_operations VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run(operationId,actor,
    JSON.stringify(payload),"",content,beforeHash,afterHash,"",0,"written",null,JSON.stringify(receipt));
}
async function route(token:string){
  const {handleMcpPost}=await import("./endpoint-route");
  const request=new Request(origin+"/api/safe-edit",{method:"POST",headers:{
    host:new URL(origin).host,authorization:"Bearer "+token,"content-type":"application/json",
    accept:"application/json, text/event-stream","mcp-protocol-version":"2025-03-26"},
    body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"get_edit_status",arguments:opt}})});
  const res=await handleMcpPost({request} as Parameters<typeof handleMcpPost>[0],"safe-edit");
  expect(res.status).toBe(200);
  const text=await res.text();
  const data=text.split("\n").find(line=>line.startsWith("data:"))?.slice(5)??text;
  return unpack(JSON.parse(data).result);
}
const expected=(credential:string,firstFailure="NONE",session="UNKNOWN")=>({
  credential,firstFailure,session,outcome:firstFailure==="NONE"?"PASS":"HOLD",receiptActorMatch:true
});
it.each(["JWT","OPAQUE"])("provider 1.7.16 %s healthy, disabled, refreshed stale session",async kind=>{
  const resource=kind==="JWT"?origin+"/api/safe-edit":"";
  const c=await connect(scopes,resource);
  await seed("oauth:"+c.clientId);
  expect(c.accessToken.split(".").length===3).toBe(kind==="JWT");
  const session=sql.prepare("SELECT id,expiresAt FROM session LIMIT 1").get() as {id:string;expiresAt:string};
  expect(typeof session.expiresAt).toBe("string");
  expect(await route(c.accessToken)).toEqual(expected(kind,"NONE","VALID"));
  sql.exec("SAVEPOINT missing_session");
  try {
    sql.prepare("DELETE FROM session WHERE id=?").run(session.id);
    if (kind==="JWT") {
      expect(await route(c.accessToken)).toEqual(expected(kind,"SESSION_MISSING","MISSING"));
    } else {
      // The provider FK sets a deleted session reference to NULL on opaque rows.
      const row=sql.prepare("SELECT sessionId IS NULL AS absent FROM oauthAccessToken WHERE clientId=?").get(c.clientId) as {absent:number};
      expect(row.absent).toBe(1);
      expect(await route(c.accessToken)).toEqual(expected(kind,"NONE","ABSENT"));
    }
  } finally { sql.exec("ROLLBACK TO missing_session; RELEASE missing_session"); }
  sql.prepare("UPDATE oauthClient SET disabled=1 WHERE clientId=?").run(c.clientId);
  expect(await route(c.accessToken)).toEqual(expected(kind,"CLIENT_DISABLED_OR_INVALID"));
  sql.prepare("UPDATE oauthClient SET disabled=0 WHERE clientId=?").run(c.clientId);
  try {
    sql.prepare("UPDATE session SET expiresAt=? WHERE id=?").run(new Date(1).toISOString(),session.id);
    const res=await post("token",{grant_type:"refresh_token",client_id:c.clientId,
      refresh_token:c.refreshToken,scope:scopes,...(resource?{resource}:{})},true);
    expect(res.status).toBe(200);
    const token=(await res.json()).access_token;
    expect(token.split(".").length===3).toBe(kind==="JWT");
    const sid=kind==="JWT"?decodeJwt(token).sid:(sql.prepare(
      "SELECT sessionId FROM oauthAccessToken WHERE clientId=? AND revoked IS NULL AND token IN (?,?,?)")
      .get(c.clientId,...["base64","base64url","base64"].map((enc,i)=>{
        const digest=crypto.createHash("sha256").update(token).digest(enc as "base64"|"base64url");
        return i===2?digest.replace(/=+$/,""):digest;
      })) as {sessionId:string}).sessionId;
    expect(sid===session.id).toBe(true);
    expect(await route(token)).toEqual(expected(kind,"SESSION_EXPIRED","EXPIRED"));
    if (kind==="OPAQUE") {
      sql.prepare("UPDATE oauthAccessToken SET revoked=? WHERE clientId=?").run(new Date().toISOString(),c.clientId);
      expect(await route(token)).toEqual(expected(kind,"TOKEN_REVOKED"));
    }
  } finally { sql.prepare("UPDATE session SET expiresAt=? WHERE id=?").run(session.expiresAt,session.id); }
  expect(pause).not.toHaveBeenCalled();
},30000);

async function call(authority?:MarkdownAuthority,args:Record<string,unknown>=opt,initial=access,
    name="get_edit_status"){
  const {createSafeEditMcpServer}=await import("./safe-edit-server");
  const server=createSafeEditMcpServer(initial,authority),client=new Client({name:"local",version:"1"});
  const [a,b]=InMemoryTransport.createLinkedPair();
  await server.connect(b);await client.connect(a);
  try { return await client.callTool({name,arguments:args}); }
  finally { await client.close();await server.close(); }
}
it("absent and false preserve ordinary status including receipt, no verifier call",async()=>{
  await seed(access.label);
  const auth=vi.fn(async()=>()=>access);
  const normal=(await import("../safe-edit/engine")).status(operationId,access.label);
  for (const args of [{operationId},{operationId,diagnoseMarkdownAuthority:false}]) {
    expect(unpack(await call(auth,args))).toEqual(normal);
  }
  expect(auth).not.toHaveBeenCalled();
});
it.each(["missing","owner","writing","no proof","bad receipt","tampered","noncreate","bad JSON","no table"])(
  "same fixed refusal before callback for %s",async mode=>{
    await seed(mode==="owner"?"oauth:someone-else":access.label);
    const edits:Record<string,string>={
      missing:"DELETE FROM safe_edit_operations",owner:"SELECT 1",writing:"UPDATE safe_edit_operations SET status='writing'",
      "no proof":"UPDATE safe_edit_operations SET payload=json_remove(payload,'$.canonicalProducer')",
      "bad receipt":"UPDATE safe_edit_operations SET receipt=json_remove(receipt,'$.canonicalApplied')",
      tampered:"UPDATE safe_edit_operations SET after_text='private'",
      noncreate:"UPDATE safe_edit_operations SET payload=json_set(payload,'$.change.kind','replace')",
      "bad JSON":"UPDATE safe_edit_operations SET receipt='invalid sensitive text'",
      "no table":"DROP TABLE safe_edit_operations"
    };
    sql.exec(edits[mode]);
    const auth=vi.fn(async()=>()=>access);
    sql.pragma("query_only=ON");
    try { expect(await call(auth)).toEqual(refusal); }
    finally { sql.pragma("query_only=OFF"); }
    expect(auth).not.toHaveBeenCalled();
    if(mode==="no table")expect(sql.prepare("SELECT 1 FROM sqlite_master WHERE name='safe_edit_operations'").get()).toBeUndefined();
  });
it("read-only diagnostic accepts owned canonical review, no SQLite, file or Sync mutation",async()=>{
  await seed(access.label,true);
  const snapshot=()=>({
    files:fs.readdirSync(root,{recursive:true,encoding:"utf8"}).sort().map(p=>{
      const file=path.join(root,p);
      return [p,fs.statSync(file).isFile()?crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex"):null];
    }),
    changes:sql.prepare("SELECT total_changes() AS changes").get()
  });
  sql.pragma("query_only=ON");
  try {
    // Establish SQLite WAL reader marks before the byte-for-byte comparison.
    sql.prepare("SELECT 1 FROM safe_edit_operations LIMIT 1").get();
    const before=snapshot();
    const r=await call(async()=>()=>access);
    expect(unpack(r)).toEqual(expected("UNKNOWN"));
    expect(snapshot()).toEqual(before);
    expect(pause).not.toHaveBeenCalled();
  } finally { sql.pragma("query_only=OFF"); }
});
it.each(["api-key","no edit","no read"])("initial gate rejects %s before callback",async mode=>{
  await seed(access.label);
  const auth=vi.fn(async()=>()=>access);
  const r=await call(auth,opt,mode==="api-key"?{...access,label:"api-key:local"}:
    {...access,scopes:[mode==="no edit"?"vault:read":"vault:edit"]});
  expect(r.isError).toBe(true);
  expect(auth).not.toHaveBeenCalled();
});
const faults:[string,MarkdownAuthority|undefined][]=[
  ["CALLBACK_ABSENT",undefined],
  ["ACQUIRE_FAILED",async()=>{throw Error("private token and path");}],
  ["CURRENT_CHECK_ERROR",async()=>()=>{throw Error("private SQL and path");}],
  ["CURRENT_UNAVAILABLE",async()=>()=>null],
  ["ACTOR_MISMATCH",async()=>()=>({...access,label:"oauth:private"})],
  ["SCOPES_REQUIRED",async()=>()=>({...access,scopes:["vault:read"]})]
];
it.each(faults)("bounded failure %s without exception or journal disclosure",async (reason,authority)=>{
  await seed(access.label);
  const r=await call(authority);
  expect(unpack(r)).toEqual(expected("UNKNOWN",reason));
  expect(JSON.stringify(r)).not.toMatch(/private|ICW-|oauth:|\.md|sessionId|clientId|canonicalApplied/);
});
it.each(["missing","invalid","malformed","valid","absent","disabled","expired","no client"])(
  "principal %s agrees with original predicate, observed and unobserved",async mode=>{
    const {currentMarkdownPrincipal}=await import("./auth");
    const client=fixtureClient;
    const sid=(sql.prepare("SELECT id FROM session LIMIT 1").get() as {id:string}).id;
    const ref=mode==="absent"?null:mode==="missing"?"unknown":mode==="invalid"?42:sid;
    const id=mode==="no client"?"unregistered":client;
    const seen:AuthorityObserver={actor:"oauth:"+id};
    sql.exec("SAVEPOINT principal");
    try {
      if(mode==="disabled")sql.prepare("UPDATE oauthClient SET disabled=1 WHERE clientId=?").run(id);
      if(mode==="malformed"||mode==="expired")sql.prepare("UPDATE session SET expiresAt=? WHERE id=?").run(mode==="malformed"?"not-a-date":new Date(1).toISOString(),sid);
      const pass=["valid","absent"].includes(mode);
      expect(currentMarkdownPrincipal(id,ref)).toBe(pass);
      expect(currentMarkdownPrincipal(id,ref,seen)).toBe(pass);
      expect(seen.failure).toBe(({
        missing:"SESSION_MISSING",invalid:"SESSION_INVALID",malformed:"SESSION_PARSE_ERROR",
        disabled:"CLIENT_DISABLED_OR_INVALID",expired:"SESSION_EXPIRED","no client":"CLIENT_MISSING"
      } as Record<string,string>)[mode]);
    } finally {sql.exec("ROLLBACK TO principal; RELEASE principal");}
  });
it.each(["bind","inspect"])("%s keeps the lost latch even when the final verifier succeeds",async op=>{
  let calls=0;
  const authority=async()=>++calls===1?()=>null:()=>access;
  const sha256="a".repeat(64);
  const args=op==="inspect"?{sha256}:{sha256,representation:"received-derived-markdown/v1",
    intakeId:"IN-1234567890ABCDEF",selection:{encoding:"utf8-byte-offset",offset:0,byteLength:1}};
  expect(await call(authority,args,access,op+"_received_markdown")).toEqual({
    isError:true,content:[{type:"text",text:"MD_CURRENT_OAUTH_REQUIRED"}]
  });
  expect(calls).toBe(2);
  pause.mockClear();
});
it("opaque missing, ambiguous, expired and malformed rows fail closed with bounded outcomes",async()=>{
  const {accessFromOpaqueOAuth}=await import("./auth");
  const token="synthetic-opaque";
  const digest=crypto.createHash("sha256").update(token).digest("base64url");
  const clientId=fixtureClient;
  sql.exec("SAVEPOINT fault");
  try {
    // Faults not issuable under normal provider constraints, inside a rolled-back fixture.
    sql.exec("CREATE TEMP TABLE oauthAccessToken(token,clientId,scopes,expiresAt,revoked,sessionId)");
    const insert=sql.prepare("INSERT INTO oauthAccessToken VALUES(?,?,?,?,NULL,NULL)");
    const check=(reason:string)=>{
      const seen:AuthorityObserver={actor:"oauth:"+clientId};
      expect(accessFromOpaqueOAuth(token,true,seen)).toBeNull();
      expect(accessFromOpaqueOAuth(token,true)).toBeNull();
      expect(seen.failure).toBe(reason);
    };
    check("TOKEN_MISSING");
    insert.run(digest,clientId,scopes,"bad");
    check("EXPIRY_INVALID");
    sql.exec("UPDATE oauthAccessToken SET expiresAt=1");
    check("TOKEN_EXPIRED");
    insert.run(digest,clientId,scopes,Date.now()+60000);
    check("TOKEN_AMBIGUOUS");
  } finally {sql.exec("ROLLBACK TO fault; RELEASE fault");}
});
it("provider schema exception is masked and never eligible for PASS",async()=>{
  const {currentMarkdownPrincipal}=await import("./auth");
  await seed("oauth:"+fixtureClient);
  const initial={...access,label:"oauth:"+fixtureClient};
  sql.exec("SAVEPOINT schema_fault");
  try {
    sql.exec("CREATE TEMP TABLE oauthClient(clientId TEXT)");
    const r=await call(async seen=>()=>currentMarkdownPrincipal(fixtureClient,null,seen)?initial:null,opt,initial);
    expect(unpack(r)).toEqual(expected("UNKNOWN","CURRENT_CHECK_ERROR"));
    expect(JSON.stringify(r)).not.toMatch(/SQLITE|disabled|oauthClient|column|ICW-/);
  } finally {sql.exec("ROLLBACK TO schema_fault; RELEASE schema_fault");}
});

it.each(["JWT","OPAQUE"])("Routine A1 A3 provider %s delegates one existing principal and rejects removed consent",async kind=>{
  const c=await connect(scopes,kind==="JWT"?origin+"/api/safe-edit":"");
  const {control}=await import("../markdown-admission");
  const {handleMcpPost}=await import("./endpoint-route");
  const session=sql.prepare("SELECT id,userId FROM session LIMIT 1").get() as {id:string;userId:string};
  const admin=(input:unknown)=>control(session.userId,session.id,input);
  const raw=Buffer.from("# Private report "+kind+"\nSynthetic text.\n");
  const sha256=crypto.createHash("sha256").update(raw).digest("hex");
  const policy="ios-private-derived/v1";
  const assessment={sha256,byteLength:raw.length,document:"doc"+kind,version:"1",policy,
    provenance:"local attachment",evidence:"review-1",finding:"unknown_clearance",blocked:[]};
  const input={representation:"received-derived-markdown/v1",base64:raw.toString("base64"),assessment};
  const send=async()=>{
    const request=new Request(origin+"/api/safe-edit",{method:"POST",headers:{
      host:new URL(origin).host,authorization:"Bearer "+c.accessToken,"content-type":"application/json",
      accept:"application/json, text/event-stream","mcp-protocol-version":"2025-03-26"},
      body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"store_received_markdown",arguments:input}})});
    const res=await handleMcpPost({request} as Parameters<typeof handleMcpPost>[0],"safe-edit");
    const text=await res.text();
    return JSON.parse(text.split("\n").find(l=>l.startsWith("data:"))?.slice(5)??text).result;
  };
  vi.stubEnv("SAFE_EDIT_ENABLED","1");vi.stubEnv("SAFE_EDIT_SINGLE_WRITER","1");
  vi.stubEnv("IOS_MD_RETAIN_DERIVED_SHA256","");
  fs.mkdirSync(path.join(root,"vault"),{recursive:true});
  try{
    expect((await send()).isError).toBe(true);
    admin({kind:"delegate",client:c.clientId,policy,operations:["store","bind","inspect"],
      until:Date.now()+60000,expected:admin({kind:"status"}).sequence});
    const ok=await send();
    expect(ok.isError,JSON.stringify(ok.content)).not.toBe(true);
    expect(unpack(ok)).toMatchObject({sha256,duplicate:false,indexVerified:true});
    sql.prepare("DELETE FROM oauthConsent WHERE clientId=?").run(c.clientId);
    expect((await send()).isError).toBe(true);
  }finally{vi.unstubAllEnvs();}
});
it("Routine A4 real admin cookie and origin required for delegation RPC",async()=>{
  const MARKDOWN_OWNER_RPC="manageMarkdownAdmission";
  const {POST}=await import("../../routes/api/rpc/[fn]");
  const rpc=async(session:string,from:string,command:unknown)=>{
    const request=new Request(origin+"/api/rpc/"+MARKDOWN_OWNER_RPC,{method:"POST",headers:{
      cookie:session,origin:from,"content-type":"application/json","x-ios-markdown-control":"1"},
      body:JSON.stringify([command])});
    adminEvent.request=request;
    return POST({request,params:{fn:MARKDOWN_OWNER_RPC}} as unknown as Parameters<typeof POST>[0]);
  };
  const query={kind:"status"};
  expect((await rpc("",origin,query)).status).toBe(401);
  expect((await rpc(cookie,"https://another.invalid",query)).status).toBe(403);
  const state=await rpc(cookie,origin,query);
  expect(state.status).toBe(200);
  const {sequence}= (await state.json()).result;
  const cmd={kind:"delegate",client:fixtureClient,policy:"ios-private-derived/v1",operations:["store"],until:Date.now()+60000,expected:sequence};
  expect((await rpc(cookie,origin,{...cmd,owner:"other"})).status).toBe(409);
  const res=await rpc(cookie,origin,cmd);
  expect(res.status).toBe(200);
  expect((await res.json()).result.sequence).toBe(sequence+1);
  expect((await rpc(cookie,origin,{kind:"revoke",expected:sequence+1})).status).toBe(200);
});
