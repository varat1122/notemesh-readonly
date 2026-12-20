import {afterAll, beforeAll, beforeEach, expect, it, vi} from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {InMemoryTransport} from "@modelcontextprotocol/sdk/inMemory.js";
import type {MarkdownAuthority} from "../mcp/auth";
import type {McpAccess} from "../mcp/server";

// Synthetic only. Real local SQLite, indexing, writer lock, backups and MCP.
// The supervisor is not started. Only the Apply Sync boundary is stubbed.
const pause=vi.hoisted(()=>vi.fn(async(run:()=>unknown)=>run()));
vi.mock("./sync",()=>({withPausedSync:pause}));
const root=fs.mkdtempSync(path.join(os.tmpdir(),"pending-replace-"));
const vault=path.join(root,"vault"), folder="10_Knowledge/Company Research";
const note=folder+"/Example.md", file=path.join(vault,note);
const media="07_Sources/ChatGPT/Attachments/example.jpg", asset=path.join(vault,media);
const text="---\ntype: knowledge_note\nstatus: historical_analysis\nsource_type: chatgpt_history\nverification: not_reverified\n---\n# Test\nOld line\n";
const actor="oauth:fixture",access:McpAccess={label:actor,scopes:["vault:read","vault:edit"],read:true,write:false};
const evidence={entity:"Synthetic",event:"Input",period:"Q1",originalSource:"fixture-only",
 classification:"added_detail",delta:"reviewed evidence",independent:false,
 verification:"not_reverified",sourceType:"archived_ai",event_date:null,published_at:null,
 received_at:null,imported_at:null,verified_at:null,relatedPaths:[]};
const authority:MarkdownAuthority=async()=>()=>access;
let engine:typeof import("./engine"), database:ReturnType<typeof import("../db").db>;
let next=0;
beforeAll(async()=>{
  process.env.DATA_DIR=root;process.env.BASE_URL="https://recovery.test";
  process.env.SAFE_EDIT_ENABLED="1";process.env.SAFE_EDIT_SINGLE_WRITER="1";
  fs.mkdirSync(path.dirname(file),{recursive:true});fs.mkdirSync(path.dirname(asset),{recursive:true});
  engine=await import("./engine"); database=(await import("../db")).db();
});
beforeEach(()=>{
  vi.restoreAllMocks();pause.mockClear();
  fs.writeFileSync(file,text);fs.rmSync(asset,{force:true});
  database.exec("DELETE FROM attachments");
});
afterAll(()=>{
  database.close();fs.rmSync(root,{recursive:true,force:true});
  for(const key of ["DATA_DIR","BASE_URL","SAFE_EDIT_ENABLED","SAFE_EDIT_SINGLE_WRITER"]) delete process.env[key];
});
function setup(extra:Record<string,unknown>={}) {
  const request={operationId:"pending-"+(++next),path:note,reason:"Synthetic only",
    change:{kind:"replace",oldText:"Old line",newText:"ใหม่"},...extra};
  const first=engine.preview(request,actor);
  const pins={operationId:first.operationId,path:first.path,expectedBeforeHash:first.beforeHash,expectedAfterHash:first.afterHash};
  const row=()=>database.prepare("SELECT * FROM safe_edit_operations WHERE id=?").get(first.operationId) as Record<string,string>;
  const payload=(patch:object)=>database.prepare("UPDATE safe_edit_operations SET payload=? WHERE id=?")
    .run(JSON.stringify({...JSON.parse(row().payload),...patch}),first.operationId);
  const recover=()=>engine.repreviewPendingReplace(pins,actor,()=>{});
  const reject=()=>{const start=row();expect(recover).toThrow();expect(row()).toEqual(start);};
  return {request,first,pins,row,payload,recover,reject};
}
function args(p:ReturnType<typeof engine.preview>){
  return {operationId:p.operationId,previewToken:p.previewToken,expectedHash:p.beforeHash};
}
it("recomputes an expired preview, clears approval, preserves exact evidence, then requires separate normal Apply",()=>{
  const f=setup({evidence});
  engine.approve(f.first.operationId,"synthetic",f.first.afterHash);
  database.prepare("UPDATE safe_edit_operations SET expires=1 WHERE id=?").run(f.first.operationId);
  const prior=f.row(),fresh=f.recover();
  expect(fresh).toMatchObject({diff:f.first.diff,approved:false,warnings:[],evidenceEventKey:f.first.evidenceEventKey});
  expect(Date.parse(fresh.expiresAt)).toBeGreaterThan(Date.now());
  expect(f.row()).toEqual({...prior,approval:null,expires:Date.parse(fresh.expiresAt),token_hash:engine.sha256(fresh.previewToken)});
  expect(fs.readFileSync(file,"utf8")).toBe(text);
  expect(fs.existsSync(path.join(root,"safe-edit-backups",f.first.operationId+".md"))).toBe(false);
  expect(()=>engine.apply(args(f.first),actor)).toThrow(/token/);
  const second=f.recover();
  expect(()=>engine.apply(args(fresh),actor)).toThrow(/token/);
  expect(()=>engine.apply({...args(second),expectedHash:second.afterHash},actor)).toThrow(/hash/);
  const result=engine.apply(args(second),actor);
  expect(result.receipt).toMatchObject({write:"written",readback:"verified",reindex:"verified",review:evidence,approval:null});
  expect(fs.readFileSync(path.join(root,result.receipt.backup),"utf8")).toBe(text);
  expect(fs.readFileSync(file,"utf8")).toBe(text.replace("Old line","ใหม่"));
  expect(engine.apply(args(second),actor)).toEqual(result);
  f.reject();
});
it("refuses wrong actor, unknown ID, missing pin, changed path/hash and envelope overrides",()=>{
  const f=setup(),prior=f.row();
  for(const override of [{path:folder+"/other.md"},{operationId:"nonexistent-1"},{expectedBeforeHash:"a".repeat(64)},
    {expectedAfterHash:"b".repeat(64)},{expectedAfterHash:undefined},{evidence},{reason:"change"},{change:f.request.change}])
    expect(()=>engine.repreviewPendingReplace({...f.pins,...override},actor,()=>{})).toThrow();
  for(const who of ["oauth:other","api-key","oauth:"])expect(()=>engine.repreviewPendingReplace(f.pins,who,()=>{})).toThrow();
  expect(f.row()).toEqual(prior);
});
it.each(["written","writing","unknown","interrupted"])("blocks lifecycle %s",status=>{
  const f=setup();database.prepare("UPDATE safe_edit_operations SET status=? WHERE id=?").run(status,f.first.operationId);
  f.reject();database.prepare("DELETE FROM safe_edit_operations WHERE id=?").run(f.first.operationId);
});
it.each(["receipt","before_hash","after_hash","before_text","after_text","payload","token_hash"])("refuses inconsistent %s",field=>{
  const f=setup();
  database.prepare("UPDATE safe_edit_operations SET "+field+"=? WHERE id=?").run("invalid",f.first.operationId);
  f.reject();database.prepare("DELETE FROM safe_edit_operations WHERE id=?").run(f.first.operationId);
});
it("rejects canonical flags, mismatched payload IDs/paths, non-replace, altered output and invalid evidence",()=>{
  const f=setup(),original=f.row().payload;
  for(const patch of [{canonicalResumeRequired:false},{canonicalProducer:"private"},{operationId:"different-id"},
    {path:"Elsewhere.md"},{change:{kind:"create",content:"other"}},{change:{kind:"rollback",operationId:"original-id"}},
    {change:{kind:"frontmatter",properties:{updated:null}}},{change:{kind:"append",heading:"Test",content:"new",date:"2025-01-01"}},
    {change:{...f.request.change,newText:"other"}},{change:{...f.request.change,oldText:"historical_analysis"}},
    {evidence:{...evidence,classification:"duplicate"}},{evidence:{...evidence,classification:"confirmation"}},
    {evidence:{...evidence,verification:"verified_against_primary"}},{evidence:{...evidence,relatedPaths:["missing.md"]}},
    {reason:"Contact: synthetic@example.test"}]){
    f.payload(patch);f.reject();
    database.prepare("UPDATE safe_edit_operations SET payload=? WHERE id=?").run(original,f.first.operationId);
  }
});
it("refuses changed bytes, BOM, missing or symlink target and busy writer",()=>{
  const f=setup();
  fs.writeFileSync(file,text+"drift"); f.reject();
  fs.writeFileSync(file,"\uFEFF"+text);f.reject();
  fs.unlinkSync(file);f.reject();
  const other=path.join(vault,"Other.md");fs.writeFileSync(other,text);
  fs.symlinkSync(other,file);f.reject();fs.unlinkSync(file);fs.writeFileSync(file,text);
  const lock=path.join(root,"safe-edit.lock");fs.mkdirSync(lock);
  try{f.reject();expect(fs.existsSync(lock)).toBe(true);}finally{fs.rmdirSync(lock);}
});
it("refuses another interrupted operation on the same path",()=>{
  const a=setup(),b=setup();
  database.prepare("UPDATE safe_edit_operations SET status='writing' WHERE id=?").run(b.first.operationId);
  a.reject();database.prepare("DELETE FROM safe_edit_operations WHERE id=?").run(b.first.operationId);
});
it.each(["05_Thesis/Test.md","08_Daily_Weekly/Company Evolution.md","Example.md",
  folder+"/Investment Review - Example.md",folder+"/Evidence Register.md",folder+"/Decision Ledger.md"])("denies noneligible path %s",p=>{
  const filename=path.join(vault,p);fs.mkdirSync(path.dirname(filename),{recursive:true});fs.writeFileSync(filename,text);
  setup({path:p,evidence:{...evidence,event:p}}).reject();
});
it.each(["user_endorsed: true","protected: true","intake_id: Example","rights_hold: true"])("excludes protected metadata %s",flag=>{
  fs.writeFileSync(file,text.replace("type:",flag+"\ntype:"));setup().reject();
});
it("does not rotate with removed links or malformed tables",()=>{
  fs.writeFileSync(file,text+"[[Old link]]\n");
  setup({change:{kind:"replace",oldText:"[[Old link]]",newText:"gone"}}).reject();
  const f=setup();f.payload({change:{...f.request.change,newText:"|bad"}});
  database.prepare("UPDATE safe_edit_operations SET after_hash=?,after_text=? WHERE id=?")
    .run(engine.sha256(text.replace("Old line","|bad")+"[[Old link]]\n"),text.replace("Old line","|bad")+"[[Old link]]\n",f.first.operationId);
  f.pins.expectedAfterHash=f.row().after_hash;
  database.prepare("UPDATE safe_edit_events SET detail=json_set(detail,'$.afterHash',?) WHERE operation_id=?")
    .run(f.pins.expectedAfterHash,f.first.operationId);
  expect(f.recover).toThrow(/Malformed Markdown table/);f.reject();
});
it("recovers only once exact indexed attachment is safe, rejects missing, stale, symlink and case ambiguity",async()=>{
  const {reindexPath}=await import("../vault/indexer");
  fs.writeFileSync(file,text+"![["+media+"|Caption]]\n");
  const f=setup();f.reject();
  fs.writeFileSync(asset,"fixture");reindexPath(media);
  expect(f.recover().warnings).toEqual([]);
  fs.appendFileSync(asset,"stale");f.reject();
  reindexPath(media);
  database.prepare("INSERT INTO attachments(path,size,mtime) SELECT ?,size,mtime FROM attachments WHERE path=?")
    .run(media.toUpperCase(),media);f.reject();
  database.prepare("DELETE FROM attachments WHERE path=?").run(media.toUpperCase());
  fs.renameSync(asset,asset+".old");fs.symlinkSync(asset+".old",asset);f.reject();
});
it("rolls rotation back on audit insert failure and releases the lock",()=>{
  const f=setup();
  database.exec("CREATE TRIGGER reject_rotation BEFORE INSERT ON safe_edit_events BEGIN SELECT RAISE(ABORT,'blocked'); END");
  try{f.reject();}finally{database.exec("DROP TRIGGER reject_rotation");}
  expect(f.recover().status).toBe("preview");
});
it("an intervening rotation invalidates Apply even across writer lock acquisition",()=>{
  const f=setup(),mkdir=fs.mkdirSync;
  const spy=vi.spyOn(fs,"mkdirSync").mockImplementationOnce(((p:string,opts:fs.MakeDirectoryOptions)=>{
    spy.mockRestore(); f.recover();return mkdir(p,opts);
  }) as typeof fs.mkdirSync);
  expect(()=>engine.apply(args(f.first),actor)).toThrow(/changed/);
  expect(fs.readFileSync(file,"utf8")).toBe(text);
});

const tool="repreview_pending_replace";
async function connect(auth?:MarkdownAuthority,identity=access){
  const {createSafeEditMcpServer}=await import("../mcp/safe-edit-server");
  const server=createSafeEditMcpServer(identity,auth);
  const client=new Client({name:"synthetic-pending",version:"1"});
  const [l,r]=InMemoryTransport.createLinkedPair();await server.connect(r);await client.connect(l);
  return {
    call:async(pins:Record<string,unknown>,name=tool)=>client.callTool({name,arguments:pins}),
    close:async()=>{await client.close();await server.close();}
  };
}
function unpack(result:Awaited<ReturnType<Client["callTool"]>>) {
  const content=result.content as {text:string}[];
  return JSON.parse(JSON.parse(content[0].text).result.split("\n").slice(1,-1).join("\n"));
}
it("MCP rejects unknown fields and only returns a fresh public preview to the verified actor",async()=>{
  const f=setup(),c=await connect(authority);
  try {
    const start=f.row();
    for(const extra of [{reason:"other"},{evidence},{payload:"changed"},{previewToken:"fake"},{operationId:"short"}]){
      const denied=await c.call({...f.pins,...extra});
      expect(denied.isError).toBe(true);expect(f.row()).toEqual(start);
    }
    const result=await c.call(f.pins);
    expect(result.isError).not.toBe(true);
    const fresh=unpack(result);
    expect(fresh).toMatchObject({operationId:f.first.operationId,path:note,beforeHash:f.first.beforeHash,afterHash:f.first.afterHash,
      diff:f.first.diff,status:"preview",warnings:[],approved:false});
    for(const key of ["payload","token_hash","before_text","after_text","approval","actor","evidence"]) expect(fresh).not.toHaveProperty(key);
    expect(JSON.stringify(fresh)).not.toContain(f.first.previewToken);
    expect(pause).not.toHaveBeenCalled();
    const applied=await c.call(args(fresh),"apply_edit");
    expect(pause).toHaveBeenCalledOnce();
    expect(unpack(applied).receipt).toMatchObject({write:"written",readback:"verified",reindex:"verified"});
    expect((await c.call(f.pins)).isError).toBe(true);
  } finally {await c.close();}
});
it("requires current matching authorization and refuses a lost grant before rotation",async()=>{
  const f=setup(),start=f.row();
  let checks=0;
  for(const auth of [undefined,async()=>()=>null,async()=>()=>({...access,scopes:["vault:read"]}),
    async()=>()=>({...access,label:"oauth:changed"}),async()=>()=>++checks===1?access:null,
    async()=>{throw Error("private verifier cause");}]){
    const c=await connect(auth);
    try {
      const out=await c.call(f.pins);
      expect(out.isError).toBe(true);expect(JSON.stringify(out)).toContain("PENDING_REPLACE_HOLD");
      expect(JSON.stringify(out)).not.toContain("private verifier cause");
      expect(f.row()).toEqual(start);
    }finally{await c.close();}
  }
});
it("never discloses a token when authority is lost after rotation",async()=>{
  const f=setup();let checks=0;
  const c=await connect(async()=>()=>{if(++checks>2)throw Error("private verifier cause");return access;});
  try{
    const out=await c.call(f.pins);
    expect(out.isError).toBe(true);expect(JSON.stringify(out)).toContain("PENDING_REPLACE_HOLD");
    expect(JSON.stringify(out)).not.toMatch(/private verifier|previewToken/);
    expect(()=>engine.apply(args(f.first),actor)).toThrow(/token/);
    expect(engine.status(f.first.operationId,actor)).toMatchObject({status:"preview",receipt:null});
    expect(fs.readFileSync(file,"utf8")).toBe(text);
  }finally{await c.close();}
});
it("MCP redacts journal parse failures without rotating",async()=>{
  const f=setup(),c=await connect(authority);
  database.prepare("UPDATE safe_edit_operations SET payload=? WHERE id=?").run("SYNTHETIC_PRIVATE_MARKER",f.first.operationId);
  const start=f.row();
  try {
    const out=await c.call(f.pins);
    expect(out.isError).toBe(true);expect(JSON.stringify(out)).not.toMatch(/SYNTHETIC_PRIVATE_MARKER|previewToken/);
    expect(f.row()).toEqual(start);
  }finally{
    database.prepare("DELETE FROM safe_edit_operations WHERE id=?").run(f.first.operationId);
    await c.close();
  }
});
it("detects a valid-looking reason that conflicts with the original preview event",()=>{
  const f=setup();f.payload({reason:"Different reason"});f.reject();
});
it("never fills in an absent evidence default or silently accepts a duplicate JSON key",()=>{
  const f=setup({evidence:{...evidence,event:"Strict roundtrip"}});const stored=f.row().payload;
  for(const payload of [stored.replace('"independent":false,',''),stored.replace('{"operationId":','{"operationId":"other-id","operationId":')]){
    expect(payload).not.toBe(stored);
    database.prepare("UPDATE safe_edit_operations SET payload=? WHERE id=?").run(payload,f.first.operationId);
    f.reject();
  }
});
it("rechecks current claims before rotation, even when the original request was valid",()=>{
  const f=setup({evidence:{...evidence,delta:"Synthetic pending delta"}});
  database.prepare("INSERT INTO safe_edit_claims VALUES(?,?,?,?,?)").run(
    f.first.evidenceEventKey,engine.sha256("Synthetic pending delta"),note,"not_reverified","separate-write");
  f.reject();
});
it("a changed preimage after recovery still fails normal Apply CAS",()=>{
  const f=setup(),fresh=f.recover();
  fs.appendFileSync(file,"Other edit\n");
  expect(()=>engine.apply(args(fresh),actor)).toThrow(/Version conflict/);
  expect(engine.status(f.first.operationId,actor).receipt).toBeNull();
  expect(fs.readFileSync(file,"utf8")).toBe(text+"Other edit\n");
});
it("requires a current matching principal at the HTTP tool even for an authorized initial caller",async()=>{
  const {serveMcp}=await import("../mcp/http");
  const f=setup();
  const call=async(auth?:MarkdownAuthority)=>{
    const r=await serveMcp(new Request("https://recovery.test/api/safe-edit",{method:"POST",
      headers:{Host:"recovery.test","Content-Type":"application/json",Accept:"application/json, text/event-stream","MCP-Protocol-Version":"2025-03-26"},
      body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name:tool,arguments:f.pins}})}),access,"safe-edit",auth);
    const t=await r.text();expect(r.status).toBe(200);
    return JSON.parse(t.split("\n").find(l=>l.startsWith("data: "))?.slice(6)??t).result;
  };
  const start=f.row();
  expect((await call()).isError).toBe(true);expect(f.row()).toEqual(start);
  expect(unpack(await call(authority))).toMatchObject({operationId:f.first.operationId,status:"preview",approved:false});
  expect(fs.readFileSync(file,"utf8")).toBe(text);
});
