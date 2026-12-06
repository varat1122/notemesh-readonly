import {afterEach,beforeEach,expect,it,vi} from "vitest";
import {generateKeyPair,exportJWK,SignJWT} from "jose";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {createHash} from "node:crypto";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {InMemoryTransport} from "@modelcontextprotocol/sdk/inMemory.js";
import type {McpAccess} from "./server";

// Disposable authority tables. Bypass bootstrap only. Execute real withPausedSync,
// real backend setting, MCP registration, SQLite, gate, lock and file writer.
const sync=vi.hoisted(()=>({state:"running",active:false,verified:true,paused:0,beforeWrite:()=>{},afterRun:()=>{}}));
vi.mock("../ob/supervisor",()=>({supervisor:()=>({
  status:()=>({state:sync.state,activity:{active:sync.active}}),
  bidirectionalVerified:()=>sync.verified,
  withPausedForEdit:async(run:()=>unknown)=>{sync.paused++;await Promise.resolve();sync.beforeWrite();
    try{return await run();}finally{sync.afterRun();}
  },
})}));
vi.mock("../auth",()=>({runAuthMigrations:async()=>{},auth:{}}));
const origin="http://localhost:3000";
const opaque="md-fixture-opaque";
let sql:ReturnType<typeof import("../db").db>;
let root:string;
const bytes=Buffer.from("# Synthetic first-party Markdown\n\nAn invented isolated report.\n");
const digest=createHash("sha256").update(bytes).digest("hex");
const good:McpAccess={label:"oauth:synthetic-md-tools",scopes:["vault:read","vault:edit"],read:true,write:false};
beforeEach(async()=>{
  root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"md-mcp-")));
  fs.mkdirSync(path.join(root,"vault"));
  vi.stubEnv("DATA_DIR",root);vi.stubEnv("ENCRYPTION_KEY",Buffer.alloc(32,8).toString("base64"));
  vi.stubEnv("SAFE_EDIT_ENABLED","1");vi.stubEnv("SAFE_EDIT_SINGLE_WRITER","1");vi.stubEnv("CLOUD_INTAKE","1");
  vi.stubEnv("IOS_MD_RETAIN_DERIVED_SHA256",digest);
  Object.assign(sync,{state:"running",active:false,verified:true,paused:0,beforeWrite:()=>{},afterRun:()=>{}});
  vi.stubEnv("BASE_URL",origin);
  vi.resetModules();
  const {db,setSetting}=await import("../db");
  sql=db();setSetting("vault_configured","true");
  sql.exec("CREATE TABLE oauthClient(clientId TEXT PRIMARY KEY,disabled INTEGER,scopes TEXT);"+
    "CREATE TABLE session(id TEXT PRIMARY KEY,expiresAt INTEGER);"+
    "CREATE TABLE oauthAccessToken(token TEXT,clientId TEXT,sessionId TEXT,scopes TEXT,expiresAt INTEGER,revoked INTEGER)");
  resetAuthority();

});
function resetAuthority(){
  sql.exec("DELETE FROM oauthAccessToken;DELETE FROM oauthClient;DELETE FROM session");
  sql.prepare("INSERT INTO oauthClient VALUES(?,0,?)").run("synthetic-md-tools",good.scopes!.join(" "));
  sql.prepare("INSERT INTO session VALUES('md-sid',?)").run(Date.now()+600000);
  sql.prepare("INSERT INTO oauthAccessToken VALUES(?,?,'md-sid',?,?,NULL)").run(
    createHash("sha256").update(opaque).digest("base64"),"synthetic-md-tools",JSON.stringify(good.scopes),Date.now()+600000);
}
afterEach(async()=>{
  vi.useRealTimers();vi.unstubAllGlobals();
  (await import("../db")).db().close();fs.rmSync(root,{recursive:true,force:true});vi.unstubAllEnvs();
});
async function connect(access:McpAccess={...good}) {
  const {createSafeEditMcpServer}=await import("./safe-edit-server");
  const {accessFromOpaqueOAuth}=await import("./auth");
  const server=createSafeEditMcpServer(access,async()=>()=>accessFromOpaqueOAuth(opaque,true)),client=new Client({name:"md-local-fixture",version:"1"});
  const [a,b]=InMemoryTransport.createLinkedPair();await server.connect(b);await client.connect(a);
  return {client,close:async()=>{await client.close();await server.close();}};
}
const args={base64:bytes.toString("base64"),representation:"received-derived-markdown/v1"};
const unpack=(r:any)=>JSON.parse(JSON.parse(r.content[0].text).result.split("\n").slice(1,-1).join("\n"));
it("MD-A2 actual MCP registration, scopes metadata and guarded write/inspect",async()=>{
  const c=await connect();try {
    const list=await c.client.listTools();
    for(const name of ["store_received_markdown","bind_received_markdown","inspect_received_markdown"]) {
      const t=list.tools.find(t=>t.name===name)!;
      expect(t).toBeDefined();expect(t._meta).toMatchObject({securitySchemes:[{type:"oauth2",scopes:["vault:read","vault:edit"]}]});
    }
    const r=await c.client.callTool({name:"store_received_markdown",arguments:args});
    expect(r.isError).not.toBe(true);expect(unpack(r)).toMatchObject({sha256:digest,indexVerified:true});
    expect(sync.paused).toBe(1);
    const inspect=await c.client.callTool({name:"inspect_received_markdown",arguments:{sha256:digest}});
    expect(unpack(inspect)).toMatchObject({sha256:digest,byteReadbackVerified:true});
    expect(JSON.stringify(inspect)).not.toContain(bytes.toString());
  }finally{await c.close();}
});
it.each([
  {label:"apikey:fake",read:true,write:true,scopes:["vault:read","vault:edit"]},
  {label:"oauth:read",read:true,write:true,scopes:["vault:read"]},
  {label:"oauth:edit",read:true,write:true,scopes:["vault:edit"]},
  {label:"oauth:old",read:true,write:true,scopes:["vault:read","inbox:submit"]},
])("MD-A2 refuses actual scope boundary $label",async(access)=>{
  const c=await connect(access);try {
    const r=await c.client.callTool({name:"store_received_markdown",arguments:args});
    expect(r.isError).toBe(true);expect(sync.paused).toBe(0);
    expect(fs.readdirSync(path.join(root,"vault"))).toEqual([]);
  }finally{await c.close();}
});
it.each(["disabled","multiwriter","git","not cloud","stopped","active","not verified"])("MD-A2 real guard refuses %s",async(kind)=>{
  if(kind==="disabled")process.env.SAFE_EDIT_ENABLED="0";
  if(kind==="multiwriter")process.env.SAFE_EDIT_SINGLE_WRITER="0";
  if(kind==="git")(await import("../db")).setSetting("sync_backend","git");
  if(kind==="not cloud")process.env.CLOUD_INTAKE="0";
  if(kind==="stopped")sync.state="stopped";
  if(kind==="active")sync.active=true;
  if(kind==="not verified")sync.verified=false;
  const c=await connect();try {
    const r=await c.client.callTool({name:"store_received_markdown",arguments:args});
    expect(r.isError).toBe(true);expect(sync.paused).toBe(0);
    expect(fs.readdirSync(path.join(root,"vault"))).toEqual([]);
  }finally{await c.close();}
});
it.each(["removed","changed","scope removed","single writer removed"])("MD-A2 recheck %s after Sync await",async(kind)=>{
  const access={...good,scopes:[...good.scopes!]};
  sync.beforeWrite=()=>{
    if(kind==="removed")delete process.env.IOS_MD_RETAIN_DERIVED_SHA256;
    if(kind==="changed")process.env.IOS_MD_RETAIN_DERIVED_SHA256="0".repeat(64);
    if(kind==="scope removed")sql.exec("UPDATE oauthAccessToken SET scopes='vault:read'");
    if(kind==="single writer removed")process.env.SAFE_EDIT_SINGLE_WRITER="0";
  };
  const c=await connect(access);try {
    const r=await c.client.callTool({name:"store_received_markdown",arguments:args});
    expect(r.isError).toBe(true);expect(sync.paused).toBe(1);
    expect(fs.readdirSync(path.join(root,"vault"))).toEqual([]);
  }finally{await c.close();}
});
it("MD-A2 caller booleans/PDF permission do not grant MD retention",async()=>{
  delete process.env.IOS_MD_RETAIN_DERIVED_SHA256;vi.stubEnv("IOS_PDF_RETAIN_ORIGINAL_SHA256",digest);
  const c=await connect();try {
    const r=await c.client.callTool({name:"store_received_markdown",arguments:{...args,rights_ok:true}});
    expect(r.isError).toBe(true);expect(fs.readdirSync(path.join(root,"vault"))).toEqual([]);
  }finally{await c.close();}
});

// Only transport for the local public JWKS is stubbed. The installed resource
// verifier must accept the real signature, issuer, audience and lifetime.
const signingKey=generateKeyPair("ES256");
async function signed(){
  const pair=await signingKey,kid="md-local";
  const jwk={...await exportJWK(pair.publicKey),alg:"ES256",kid};
  vi.stubGlobal("fetch",async(url:Request|string|URL)=>{
    if(String(url instanceof Request?url.url:url)!==origin+"/api/auth/jwks")throw Error("Unexpected URL");
    return Response.json({keys:[jwk]});
  });
  return (scope="vault:read vault:edit",aud="/api/safe-edit",iss="/api/auth",key=pair.privateKey)=>
    new SignJWT({client_id:"synthetic-md-tools",azp:"synthetic-md-tools",scope,sid:"md-sid"})
      .setProtectedHeader({alg:"ES256",kid,typ:"at+jwt"}).setIssuedAt().setExpirationTime("120s")
      .setIssuer(origin+iss).setAudience(origin+aud).sign(key);
}
async function route(token:string,op:string,input:unknown){
  const {handleMcpPost}=await import("./endpoint-route");
  const request=new Request(origin+"/api/safe-edit",{method:"POST",headers:{
    host:"localhost:3000",authorization:"Bearer "+token,"content-type":"application/json",
    accept:"application/json, text/event-stream","mcp-protocol-version":"2025-03-26"},
    body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name:op+"_received_markdown",arguments:input}})});
  const res=await handleMcpPost({request} as Parameters<typeof handleMcpPost>[0],"safe-edit");
  const text=await res.text();
  const data=text.split("\n").find(line=>line.startsWith("data:"))?.slice(5)??text;
  return {status:res.status,result:JSON.parse(data).result};
}
function snapshot(){
  const v=path.join(root,"vault");
  return {files:fs.readdirSync(v,{recursive:true,encoding:"utf8"}).sort().map(rel=>{
    const file=path.join(v,rel);
    return [rel,fs.statSync(file).isFile()?createHash("sha256").update(fs.readFileSync(file)).digest("hex"):null];
  }),index:["notes","notes_fts","links","tags","tasks"].map(table=>sql.prepare("SELECT * FROM "+table).all())};
}
async function source(review=false){
  const v=path.join(root,"vault");
  for(const dir of ["00_Inbox/ChatGPT","01_Companies"])fs.mkdirSync(path.join(v,dir),{recursive:true});
  if(review)fs.mkdirSync(path.join(v,"10_Knowledge/Company Research"),{recursive:true});
  fs.writeFileSync(path.join(v,"01_Companies/SYNTH.md"),"# SYNTH\n");
  (await import("../vault/indexer")).reindexPath("01_Companies/SYNTH.md");
  const {prepareCanonicalWriteback,applyCanonicalWriteback}=await import("./canonical-writeback");
  const input={domain:"company",entities:["SYNTH"],sourceChat:"Synthetic local fixture",inputFormat:"text",
    acquisitionChannel:"user_submitted",sourceKind:"archived_chat",sourceLanguage:"en",topic:"Synthetic MD",
    extractedText:bytes.toString().trim(),...(review?{completedAnalysis:"Synthetic review of a first-party local fixture."}:{captureOnly:true})};
  const plan=prepareCanonicalWriteback(input,good.label);
  const saved=await applyCanonicalWriteback({input,planId:plan.planId,authorizations:plan.previews.map(p=>({
    operationId:p.operationId,previewToken:p.previewToken,expectedHash:p.beforeHash}))},good.label);
  expect(saved.interrupted).toBeNull();
  return {...(review?{reviewPath:plan.steps.find(s=>s.kind==="canonical_review")!.path}:{}),
    sha256:digest,intakeId:plan.planId,representation:args.representation,
    selection:{encoding:"utf8-byte-offset",offset:0,byteLength:bytes.length-1}};
}
it.each(["opaque","JWT"])("F1 %s HTTP store, bind and inspect enforce current authority inside Sync pause",async(kind)=>{
  const token=kind==="opaque"?opaque:await (await signed())();
  const losses:Record<string,string>=kind==="opaque"?{
    revoked:"UPDATE oauthAccessToken SET revoked=1",deleted:"DELETE FROM oauthAccessToken",
    expired:"UPDATE oauthAccessToken SET expiresAt=1",narrowed:"UPDATE oauthAccessToken SET scopes='vault:read'",
    actor:"INSERT INTO oauthClient VALUES('other',0,'');UPDATE oauthAccessToken SET clientId='other'",
  }:{disabled:"UPDATE oauthClient SET disabled=1",removed:"DELETE FROM oauthClient",
    logout:"DELETE FROM session",obsolete:"UPDATE session SET expiresAt=1",expired:""};
  for(const op of ["store","bind","inspect"]){
    const input=op==="store"?args:op==="bind"?await source():{sha256:digest};
    const before=snapshot();
    for(const [loss,stmt] of Object.entries(losses)){
      resetAuthority();
      const paused=sync.paused;
      sync.beforeWrite=()=>{
        if(stmt)sql.exec(stmt);
        else {vi.useFakeTimers({toFake:["Date"]});vi.setSystemTime(Date.now()+180000);}
      };
      const r=await route(token,op,input);
      vi.useRealTimers();
      expect(r.status,op+loss).toBe(200);expect(sync.paused).toBe(paused+1);
      expect(r.result,op+loss).toMatchObject({isError:true,content:[{text:"MD_CURRENT_OAUTH_REQUIRED"}]});
      expect(JSON.stringify(r.result)).not.toMatch(new RegExp(digest+"|07_Sources|IN-|Synthetic"));
      expect(snapshot()).toEqual(before);
    }
    resetAuthority();
    sync.beforeWrite=()=>sql.exec(kind==="JWT"?"UPDATE oauthClient SET scopes='vault:read'":
      op==="bind"?"UPDATE oauthAccessToken SET scopes='vault:read,vault:edit'":"UPDATE oauthAccessToken SET scopes='vault:read vault:edit'");
    const ok=await route(token,op,input);
    expect(ok.result?.isError,JSON.stringify(ok.result)).not.toBe(true);
    expect(unpack(ok.result)).toMatchObject({sha256:digest,status:op==="bind"?"bound_and_index_verified":"stored_readback_index_verified"});
    sync.beforeWrite=()=>{};
  }
},25000);
it("F1 JWT signature, issuer, audience and signed scopes cannot be replaced by registered scopes",async()=>{
  const issue=await signed();
  const wrong=(await generateKeyPair("ES256")).privateKey;
  for(const token of [await issue(undefined,"/api/mcp"),await issue(undefined,undefined,"/other"),
    await issue(undefined,undefined,undefined,wrong)])
    expect((await route(token,"store",args)).status).toBe(401);
  expect((await route(await issue("vault:read"),"store",args)).status).toBe(403);
  expect(sync.paused).toBe(0);expect(snapshot().files).toEqual([]);
});

it("F1 revocation at resume suppresses protected output without erasing an already committed stage",async()=>{
  sync.afterRun=()=>sql.exec("DELETE FROM oauthAccessToken");
  const stored=await route(opaque,"store",args);
  expect(stored.result).toMatchObject({isError:true,content:[{text:"MD_CURRENT_OAUTH_REQUIRED"}]});
  const committed=snapshot();
  expect(committed.files.some(([rel])=>rel?.endsWith(digest+".md"))).toBe(true);
  resetAuthority();
  const inspected=await route(opaque,"inspect",{sha256:digest});
  expect(inspected.result).toMatchObject({isError:true,content:[{text:"MD_CURRENT_OAUTH_REQUIRED"}]});
  expect(JSON.stringify(inspected.result)).not.toContain(digest);
  expect(snapshot()).toEqual(committed);
  resetAuthority();sync.afterRun=()=>{};
  expect(unpack((await route(opaque,"store",args)).result)).toMatchObject({duplicate:true,indexVerified:true});
});

const denial="MD_CURRENT_OAUTH_REQUIRED";
const failure=(text:string)=>({isError:true,content:[{type:"text",text}]});
const credentials=["opaque","JWT"];
const operations=["store","bind","inspect"];
const cases=credentials.flatMap(kind=>operations.map(op=>({kind,op})));
const credential=async(kind:string)=>kind==="opaque"?opaque:await (await signed())();
function revoke(kind:string){
  sql.exec(kind==="opaque"?"DELETE FROM oauthAccessToken":"UPDATE oauthClient SET disabled=1");
}
function persisted(){
  const state=snapshot();
  const receipts=sql.prepare("SELECT 1 FROM sqlite_master WHERE name='safe_edit_operations'").get()
    ?sql.prepare("SELECT id,status,receipt FROM safe_edit_operations ORDER BY id").all():[];
  const files=state.files.map(([rel])=>{
    const st=fs.statSync(path.join(root,"vault",rel!));
    return [rel,st.ino,st.isFile()?st.mtimeMs:null];
  });
  return {state,receipts,files};
}
async function rejectionFixture(token:string,op:string){
  if(op==="store")return {input:{...args,base64:Buffer.from("Unapproved synthetic derived text").toString("base64")},
    diagnostic:"MD_RETENTION_NOT_AUTHORIZED_FOR_EXACT_DERIVED_BYTES"};
  expect(unpack((await route(token,"store",args)).result).indexVerified).toBe(true);
  const binding=await source(true);
  if(op==="bind")return {input:{...binding,selection:{...binding.selection,offset:bytes.length}},diagnostic:"MD_SELECTION_RANGE"};
  const saved=unpack((await route(token,"bind",binding)).result);
  expect(saved.status).toBe("bound_and_index_verified");
  expect(fs.readFileSync(path.join(root,"vault",saved.bindingPath),"utf8")).toContain(binding.reviewPath);
  fs.unlinkSync(path.join(root,"vault",binding.reviewPath!));
  // Only the persisted binding knows which missing Review to open.
  return {input:{sha256:digest,intakeId:binding.intakeId},diagnostic:"MD_REQUIRED_FILE_MISSING"};
}
it.each(cases)("F1 residual rejected callback $kind $op checks authority after finally",async({kind,op})=>{
  const token=await credential(kind),{input,diagnostic}=await rejectionFixture(token,op);
  const before=persisted();
  let resumed=0;
  sync.afterRun=()=>{resumed++;revoke(kind);};
  const denied=await route(token,op,input);
  expect(resumed).toBe(1);expect(denied.status).toBe(200);
  expect(persisted()).toEqual(before);
  expect(denied.result).toEqual(failure(denial));
  resetAuthority();sync.afterRun=()=>{};
  expect((await route(token,op,input)).result).toEqual(failure(diagnostic));
  expect(persisted()).toEqual(before);
  sync.afterRun=()=>{revoke(kind);throw Error("resume exception "+digest);};
  expect((await route(token,op,input)).result).toEqual(failure(denial));
  expect(persisted()).toEqual(before);
});
it.each(cases)("F1 residual committed response $kind $op survives resume loss and failure",async({kind,op})=>{
  const token=await credential(kind);
  if(op!=="store")expect(unpack((await route(token,"store",args)).result).indexVerified).toBe(true);
  const binding=await source(true);
  const inspect={sha256:digest,intakeId:binding.intakeId};
  if(op==="inspect")expect(unpack((await route(token,"bind",binding)).result).linksVerified).toBe(true);
  const input=op==="store"?args:op==="bind"?binding:inspect;
  const before=persisted();
  expect(before.receipts).toHaveLength(2);
  let committed:ReturnType<typeof persisted>|undefined;
  sync.afterRun=()=>{committed=persisted();revoke(kind);throw Error("private Sync failure "+binding.reviewPath);};
  expect((await route(token,op,input)).result).toEqual(failure(denial));
  const after=persisted();
  expect(after).toEqual(committed);expect(after.receipts).toEqual(before.receipts);
  if(op==="inspect")expect(after).toEqual(before);
  else expect(after.state.index[0].length).toBe(before.state.index[0].length+1);
  resetAuthority();sync.afterRun=()=>{revoke(kind);};
  expect((await route(token,op,input)).result).toEqual(failure(denial));
  resetAuthority();sync.afterRun=()=>{throw Error("private Sync failure "+digest);};
  expect((await route(token,op,input)).result).toEqual(failure("MD_SYNC_RESUME_FAILED_CHECK_STATE"));
  sync.afterRun=()=>{};
  const retry=unpack((await route(token,op,input)).result);
  expect(retry).toMatchObject(op==="store"?{duplicate:true,indexVerified:true}:
    {linksVerified:true,...(op==="bind"?{duplicate:true}:{})});
  expect(persisted()).toEqual(after);
});
it.each(credentials)("F1 residual %s final database lookup throws on success and rejection",async(kind)=>{
  const token=await credential(kind);
  expect(unpack((await route(token,"store",args)).result).indexVerified).toBe(true);
  const before=persisted();
  for(const input of [{sha256:digest},{sha256:"d".repeat(64)}]){
    let attempted=false;
    const spy=vi.spyOn(sql,"prepare");
    try{
      sync.afterRun=()=>{spy.mockImplementationOnce(()=>{attempted=true;throw Error("private lookup "+digest);});};
      const r=await route(token,"inspect",input);
      expect(attempted).toBe(true);expect(r.result).toEqual(failure(denial));
    }finally{spy.mockRestore();sync.afterRun=()=>{};}
    expect(persisted()).toEqual(before);
  }
});
it.each(["absent","reject on entry","reject at disclosure"])("F1 residual capability %s fails closed",async(mode)=>{
  const {createSafeEditMcpServer}=await import("./safe-edit-server");
  const {accessFromOpaqueOAuth}=await import("./auth");
  let calls=0;
  const server=createSafeEditMcpServer(good,mode==="absent"?undefined:async()=>{
    if(++calls===(mode==="reject on entry"?1:2))throw Error("sensitive verifier error "+digest);
    return ()=>accessFromOpaqueOAuth(opaque,true);
  });
  const client=new Client({name:"md-authority-fault",version:"1"});
  const [a,b]=InMemoryTransport.createLinkedPair();await server.connect(b);await client.connect(a);
  try{
    const before=persisted();
    const res=await client.callTool({name:"inspect_received_markdown",arguments:{sha256:digest}});
    expect(res).toEqual(failure(denial));expect(persisted()).toEqual(before);
    if(mode==="reject at disclosure")expect(calls).toBe(2);
  }finally{await client.close();await server.close();}
});
