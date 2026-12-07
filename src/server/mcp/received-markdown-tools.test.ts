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

const policy="ios-private-derived/v1",client="synthetic-md-tools";
const routine={...args,assessment:{policy,document:"doc",version:"1",sha256:digest,byteLength:bytes.length,
  provenance:"test upload",evidence:"fixture review 1",finding:"generic_notice",blocked:[] as string[]}};
async function delegate(operations=["store","bind","inspect"]){
  const {SINGLE_ADMIN_TRIGGER}=await import("../claim");
  sql.exec(`CREATE TABLE user(id TEXT PRIMARY KEY); INSERT INTO user VALUES('owner');
    ${SINGLE_ADMIN_TRIGGER}
    ALTER TABLE oauthClient ADD COLUMN id TEXT DEFAULT 'registration';
    ALTER TABLE session ADD COLUMN userId TEXT DEFAULT 'owner';
    ALTER TABLE oauthAccessToken ADD COLUMN userId TEXT DEFAULT 'owner';
    CREATE TABLE oauthConsent(id TEXT, clientId TEXT, userId TEXT, referenceId TEXT, scopes TEXT);
    INSERT INTO oauthConsent VALUES('consent','synthetic-md-tools','owner',NULL,'vault:read vault:edit');`);
  vi.stubEnv("IOS_MD_RETAIN_DERIVED_SHA256","");
  const {control}=await import("../markdown-admission");
  const admin=(cmd:Record<string,unknown>)=>control("owner","md-sid",{...cmd,expected:control("owner","md-sid",{kind:"status"}).sequence});
  admin({kind:"delegate",client,operations,policy,until:Date.now()+120000});
  return admin;
}
const storeRoutine=(input:unknown=routine)=>route(opaque,"store",input);
async function blockedCall(p:ReturnType<typeof route>){
  const {result}=await p;
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).not.toContain(digest);
}
it("Routine A2 exact digest, length, representation, PDF and non-delegated assertions",async()=>{
  await delegate();
  for(const patch of [{sha256:"b".repeat(64)},{byteLength:1},{policy:"other"},{blocked:["inspect"]}])
    await blockedCall(storeRoutine({...routine,assessment:{...routine.assessment,...patch}}));
  const pdf=Buffer.from("%PDF-1.7\nfixture");
  await blockedCall(storeRoutine({...routine,base64:pdf.toString("base64"),assessment:{...routine.assessment,
    byteLength:pdf.length,sha256:createHash("sha256").update(pdf).digest("hex")}}));
  await blockedCall(storeRoutine({...routine,representation:"original"}));
  await blockedCall(storeRoutine({...args,allow:true}));
  expect(snapshot().files).toHaveLength(0);
});
it.each(["owner","session","client","consent","ambiguous","expired","trigger","instance","registration","token"])(
  "Routine A3 rejects wrong or stale %s",async what=>{
    await delegate();
    const changes:Record<string,string>={
      owner:"UPDATE oauthAccessToken SET userId='other'",session:"UPDATE session SET userId='other'",
      client:"UPDATE oauthClient SET disabled=1",consent:"UPDATE oauthConsent SET scopes='vault:read'",
      ambiguous:"INSERT INTO oauthConsent SELECT * FROM oauthConsent",expired:"UPDATE session SET expiresAt=1",
      trigger:"DROP TRIGGER single_admin",registration:"UPDATE oauthClient SET id='new'",
      token:"UPDATE oauthAccessToken SET sessionId=NULL",instance:"SELECT 1"
    };
    if(what==="instance")vi.stubEnv("BASE_URL","http://localhost:9999");
    sql.exec(changes[what]);
    await blockedCall(storeRoutine());
    expect(snapshot().files).toHaveLength(0);
  });
it("Routine A4 one action only, scope cannot be broadened by caller",async()=>{
  await delegate(["store"]);
  expect(unpack((await storeRoutine()).result).sha256).toBe(digest);
  await blockedCall(route(opaque,"inspect",{sha256:digest}));
  await blockedCall(route(opaque,"bind",{sha256:digest,representation:args.representation,intakeId:"IN-1234567890ABCDEF",
    selection:{encoding:"utf8-byte-offset",offset:0,byteLength:1}}));
});
it("Routine A5 specific restrictions persist and override pilot fallback",async()=>{
  const admin=await delegate();
  vi.stubEnv("IOS_MD_RETAIN_DERIVED_SHA256",digest);
  const restricted={...routine,assessment:{...routine.assessment,finding:"specific_restriction",blocked:["store"]}};
  await blockedCall(storeRoutine(restricted));
  await blockedCall(storeRoutine(args));
  await blockedCall(storeRoutine());
  admin({kind:"revoke"});
  await blockedCall(storeRoutine(args));
  expect(snapshot().files).toHaveLength(0);
});
it("Routine A5 action-specific exception keeps eligible actions",async()=>{
  await delegate();
  const r=await storeRoutine({...routine,assessment:{...routine.assessment,finding:"specific_restriction",blocked:["bind"]}});
  expect(unpack(r.result).sha256).toBe(digest);
  expect(unpack((await route(opaque,"inspect",{sha256:digest})).result).byteReadbackVerified).toBe(true);
  await blockedCall(route(opaque,"bind",{sha256:digest,intakeId:"IN-1234567890ABCDEF",representation:args.representation,
    selection:{encoding:"utf8-byte-offset",offset:0,byteLength:2}}));
});
it.each(["success","error","sync","consent","session"])("Routine A6 %s post-Sync withdrawal conceals result and preserves bytes",async mode=>{
  const admin=await delegate();
  const pre=unpack((await storeRoutine()).result);
  const raw=path.join(root,"vault",pre.path);
  sync.afterRun=()=>{
    if(mode==="consent")sql.exec("DELETE FROM oauthConsent");
    else if(mode==="session")sql.exec("DELETE FROM session");
    else admin({kind:"deny",operations:["store","inspect"],sha256:digest});
    if(mode==="sync")throw Error("private detail");
  };
  const r=mode==="error"?await route(opaque,"inspect",{sha256:digest,intakeId:"IN-1234567890ABCDEF"}):await storeRoutine();
  expect(r.result.isError).toBe(true);
  expect(r.result.content[0].text).toMatch(/^MD_(RETENTION_NOT_AUTHORIZED_FOR_EXACT_DERIVED_BYTES|CURRENT_OAUTH_REQUIRED)$/);
  expect(fs.readFileSync(raw)).toEqual(bytes);
});
it("Routine A7 version separation, retry without overwrite and conflicting revision",async()=>{
  await delegate();
  const first=unpack((await storeRoutine()).result);
  const retry=unpack((await storeRoutine({...routine,filename:"alias.md"})).result);
  expect(retry).toMatchObject({duplicate:true,path:first.path});
  const revision=Buffer.concat([bytes,Buffer.from("v2\n")]);
  const next={...routine,base64:revision.toString("base64"),assessment:{...routine.assessment,version:"2",
    sha256:createHash("sha256").update(revision).digest("hex"),byteLength:revision.length}};
  expect(unpack((await storeRoutine(next)).result).path).not.toBe(first.path);
  const third=Buffer.from("Another revision");
  await blockedCall(storeRoutine({...next,base64:third.toString("base64"),assessment:{...next.assessment,
    sha256:createHash("sha256").update(third).digest("hex"),byteLength:third.length}}));
  expect(fs.readFileSync(path.join(root,"vault",first.path))).toEqual(bytes);
});
it("Routine A8 bind seeded written receipt, continuation, links and tampering without Apply",async()=>{
  await delegate();
  const intakeId="IN-1234567890ABCDEF",operationId="ICW-"+"a".repeat(32);
  const rel="00_Inbox/ChatGPT/Investment Intake - "+intakeId+".md";
  const {producerProof,sha256,status}=await import("../safe-edit/engine");
  const selected=bytes.toString().trim(),h=sha256(selected);
  const content=["---","type: investment_source_intake","intake_id: "+intakeId,"source_text_sha256: "+h,
    "selected_text_sha256: "+h,"---","# Synthetic source","## Preserved source text","","```text",selected,"```","","## Evidence boundary",""].join("\n");
  const file=path.join(root,"vault",rel);
  fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,content);
  (await import("../vault/indexer")).reindexPath(rel);
  try{status(operationId,good.label);}catch{ /* initialize journal */ }
  const beforeHash=sha256(""),afterHash=sha256(content);
  const proof=producerProof({kind:"source_intake",intakeId},good.label,operationId,rel,afterHash);
  const payload={operationId,path:rel,change:{kind:"create",content},canonicalProducer:proof};
  const receipt={operationId,path:rel,beforeHash,afterHash,write:"written",readback:"verified",reindex:"verified",canonicalApplied:proof};
  sql.prepare("INSERT INTO safe_edit_operations VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run(operationId,good.label,
    JSON.stringify(payload),"",content,beforeHash,afterHash,"",0,"written",null,JSON.stringify(receipt));
  const bind={intakeId,sha256:digest,representation:args.representation,selection:{encoding:"utf8-byte-offset",offset:0,byteLength:bytes.length-1}};
  expect(unpack((await storeRoutine()).result).indexVerified).toBe(true);
  for(const duplicate of [false,true]){
    const r=await route(opaque,"bind",bind);
    expect(r.result.isError,JSON.stringify(r.result.content)).not.toBe(true);
    expect(unpack(r.result)).toMatchObject({duplicate,linksVerified:true,sourceReceiptId:operationId});
  }
  expect(unpack((await route(opaque,"inspect",{sha256:digest,intakeId})).result).linksVerified).toBe(true);
  sql.exec("UPDATE safe_edit_operations SET receipt='{}'");
  await blockedCall(route(opaque,"inspect",{sha256:digest,intakeId}));
  expect(fs.readFileSync(file,"utf8")).toBe(content);
});
it("Routine A3 signed JWT with missing or conflicting sub cannot use a valid session",async()=>{
  await delegate();
  const missing=await (await signed())();
  await blockedCall(route(missing,"store",routine));
  const sign=async(sub:string)=>new SignJWT({client_id:client,scope:"vault:read vault:edit",sid:"md-sid",sub})
    .setProtectedHeader({alg:"ES256",kid:"md-local",typ:"at+jwt"}).setIssuedAt().setExpirationTime("120s")
    .setIssuer(origin+"/api/auth").setAudience(origin+"/api/safe-edit").sign((await signingKey).privateKey);
  await blockedCall(route(await sign("another"),"store",routine));
  expect(snapshot().files).toHaveLength(0);
  expect(unpack((await route(await sign("owner"),"store",routine)).result).indexVerified).toBe(true);
});
it("Routine A9 post-write audit fault, restart, retry and rollback refusal retain bytes",async()=>{
  await delegate();
  sql.exec(`CREATE TEMP TRIGGER fail_observation BEFORE INSERT ON settings
    WHEN new.key GLOB 'ios.md.v1/0*' AND json_extract(new.value,'$.kind')='observed'
    BEGIN SELECT RAISE(ABORT,'fault'); END;`);
  await blockedCall(storeRoutine());
  const file=path.join(root,"vault","07_Sources/ChatGPT/Attachments/Markdown",digest+".md");
  const before=fs.statSync(file);
  expect(fs.readFileSync(file)).toEqual(bytes);
  sql.close();vi.resetModules();sql=(await import("../db")).db();
  const retry=unpack((await storeRoutine()).result);
  expect(retry).toMatchObject({duplicate:true,indexVerified:true});
  expect(fs.statSync(file).ino).toBe(before.ino);
  const {control}=await import("../markdown-admission");
  const state=()=>control("owner","md-sid",{kind:"status"});
  control("owner","md-sid",{kind:"revoke",expected:state().sequence});
  expect(state().legacyRollbackSafe).toBe(false);
  vi.stubEnv("IOS_MD_RETAIN_DERIVED_SHA256",digest);
  await blockedCall(storeRoutine(args));
  expect(fs.readFileSync(file)).toEqual(bytes);
});
it("Routine A8 revoke routine only keeps a separate untouched pilot, explicit deny wins",async()=>{
  const admin=await delegate();
  vi.stubEnv("IOS_MD_RETAIN_DERIVED_SHA256",digest);
  admin({kind:"revoke"});
  expect(unpack((await storeRoutine(args)).result).sha256).toBe(digest);
  admin({kind:"deny",operations:["inspect"],sha256:digest});
  await blockedCall(route(opaque,"inspect",{sha256:digest}));
});
it("Routine A6 first commit retained when delegation revoked before success response",async()=>{
  const admin=await delegate();
  sync.afterRun=()=>{admin({kind:"revoke"});};
  await blockedCall(storeRoutine());
  const raw=path.join(root,"vault","07_Sources/ChatGPT/Attachments/Markdown",digest+".md");
  expect(fs.readFileSync(raw)).toEqual(bytes);
  vi.stubEnv("IOS_MD_RETAIN_DERIVED_SHA256",digest);
  sync.afterRun=()=>{};
  await blockedCall(storeRoutine(args));
});
it("Routine A5 conflict remains held on retry even with legacy digest",async()=>{
  await delegate();
  const hold={...routine,assessment:{...routine.assessment,finding:"identity_conflict",blocked:["store","bind","inspect"]}};
  await blockedCall(storeRoutine(hold));
  vi.stubEnv("IOS_MD_RETAIN_DERIVED_SHA256",digest);
  await blockedCall(storeRoutine(args));
  await blockedCall(storeRoutine());
  expect(snapshot().files).toHaveLength(0);
});
it("Routine A3 a newly delegated client cannot inherit stored file authority",async()=>{
  const admin=await delegate();
  expect(unpack((await storeRoutine()).result).sha256).toBe(digest);
  sql.exec("INSERT INTO oauthClient VALUES('another',0,'','another-id');UPDATE oauthAccessToken SET clientId='another';UPDATE oauthConsent SET clientId='another',id='another-consent'");
  admin({kind:"delegate",client:"another",operations:["store","inspect"],policy,until:Date.now()+60000});
  await blockedCall(route(opaque,"inspect",{sha256:digest}));
  await blockedCall(storeRoutine());
});
