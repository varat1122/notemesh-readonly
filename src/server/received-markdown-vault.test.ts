import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {createHash} from "node:crypto";
import {spawnSync} from "node:child_process";
import type {McpAccess} from "./mcp/server";

const sha=(x:string|Buffer)=>createHash("sha256").update(x).digest("hex");
const representation="received-derived-markdown/v1" as const;
const access:McpAccess={label:"oauth:md-synthetic",scopes:["vault:read","vault:edit"],read:true,write:false};
const selected="Synthetic first-party research. ยอดขายสมมติ ใช้ทดสอบระบบเท่านั้น.\nSelected summary excludes the detailed appendix.";
const rootPath="07_Sources/ChatGPT/Attachments/Markdown";
// Isolate the external Sync child; keep canonical apply + sync guards real.
vi.mock("./ob/supervisor",()=>({supervisor:()=>({
  status:()=>({state:"running",activity:{active:false}}),bidirectionalVerified:()=>true,
  withPausedForEdit:async(run:()=>unknown)=>run(),
})}));

// Separate process receives ONLY fixture directory and an intake locator.
// It has no supplied raw attachment, writer result or selected excerpt input.
if(process.env.IOS_MD_FRESH_READER==="1") {
  it("MD-A5 fresh isolated existing-API reader",async()=>{
    const intake=process.env.IOS_MD_READER_INTAKE!;
    const {searchVault,outgoingLinks,backlinks}=await import("./vault/queries");
    const {readNoteRange,findInNote}=await import("./vault/notes");
    const hits=searchVault(intake).hits;
    const binding=hits.find(x=>x.path.startsWith(rootPath+"/Bindings/"))!.path;
    const links=outgoingLinks(binding);
    const raw=links.find(x=>new RegExp("^"+rootPath+"/[a-f0-9]{64}\\.md$").test(x.resolved??""))!.resolved!;
    const source=links.find(x=>x.resolved?.startsWith("00_Inbox/ChatGPT/"))!.resolved!;
    expect(backlinks(source).some(x=>x.path===binding)).toBe(true);
    expect(findInNote(source,"AppendixOmega").total).toBe(0);
    const found=findInNote(raw,"AppendixOmega",{context:3});
    expect(found.total).toBe(1);
    const page=readNoteRange(raw,{offset:found.matches[0].line-1,limit:8});
    for(const oracle of ["2031Q4","USD million","73.125","61.7%","9 synthetic lines"])
      expect(page.content).toContain(oracle);
    let offset=0,hasMore=true,pages=0;
    const chunks:string[]=[];
    while(hasMore) {
      const p=readNoteRange(raw,{offset,limit:20000});
      expect(Buffer.byteLength(p.content)).toBeLessThanOrEqual(100_000);
      expect(p.count).toBeGreaterThan(0);
      chunks.push(p.content);offset+=p.count;hasMore=p.hasMore;pages++;
    }
    expect(pages).toBeGreaterThan(1);
    // Hash is recovered from the archive path, never supplied by the writer.
    expect(sha(chunks.join("\n"))).toBe(path.basename(raw,".md"));
    const long=searchVault("HeldOutLongCap").hits.find(x=>x.path.startsWith(rootPath+"/"))!.path;
    const {Client}=await import("@modelcontextprotocol/sdk/client/index.js");
    const {InMemoryTransport}=await import("@modelcontextprotocol/sdk/inMemory.js");
    const server=(await import("./mcp/server")).createMcpServer({read:true,write:false,label:"reader"});
    const client=new Client({name:"isolated-reader",version:"1"});
    const [a,b]=InMemoryTransport.createLinkedPair();await server.connect(b);await client.connect(a);
    const read=(args:Record<string,unknown>)=>client.callTool({name:"read_note",arguments:{path:long,...args}});
    const parts:string[]=[],sizes:number[]=[];
    let cursor=0;
    try {
      do {
        const opts=cursor?{byteOffset:cursor}:{};
        const detailed=readNoteRange(long,opts),response=await read(opts);
        expect(response.isError).not.toBe(true);
        const payload=JSON.parse((response.content as {text:string}[])[0].text);
        expect(response.structuredContent).toEqual(payload);
        expect(payload).toMatchObject({mode:"utf8-bytes",count:0,byteOffset:cursor,totalBytes:1000000});
        const lines=payload.content.split("\n");
        expect(lines[0]).toMatch(/^%[a-f0-9]{8}%$/);expect(lines.at(-1)).toBe(lines[0]);
        const chunk=lines.slice(1,-1).join("\n");
        expect(chunk).toBe(detailed.content);expect(chunk).not.toContain("\ufffd");
        parts.push(chunk);sizes.push(Buffer.byteLength(chunk));
        expect(Buffer.byteLength(chunk)).toBeLessThanOrEqual(100000);
        expect(payload.nextByteOffset).toBe(cursor+Buffer.byteLength(chunk));
        expect(payload.nextByteOffset).toBeGreaterThan(cursor);
        cursor=payload.nextByteOffset;
        expect(payload.hasMore).toBe(cursor<1000000);
      }while(cursor<1000000);
      expect(sizes[0]).toBe(99999);expect(parts[1].startsWith("ก")).toBe(true);
      expect(parts[0].startsWith("\ufeff")).toBe(true);expect(parts.join("").endsWith("\r\n")).toBe(true);
      expect(sha(parts.join(""))).toBe(path.basename(long,".md"));
      expect((await read({byteOffset:cursor})).structuredContent).toMatchObject({hasMore:false,nextByteOffset:cursor});
      for(const invalid of [{byteOffset:100000},{byteOffset:-1},{byteOffset:1000001},{byteOffset:0,limit:1},
        {byteOffset:0,offset:1},{path:source,byteOffset:0},{path:"../outside.md",byteOffset:0}])
        expect((await read(invalid)).isError).toBe(true);
      expect((await read({path:source,offset:1,limit:1})).structuredContent).toMatchObject({offset:1,count:1});
    }finally{await client.close();await server.close();}
    const byteMode={sha256:sha(parts.join("")),totalBytes:cursor,sizes};
    fs.writeFileSync(path.join(process.env.DATA_DIR!,"reader-proof.json"),JSON.stringify({intake,binding,raw,pages,byteMode,
      byteLength:Buffer.byteLength(chunks.join("\n")),sha256:sha(chunks.join("\n")),oracle:"all five held-out fields verified"},null,2));
    (await import("./db")).db().close();
  });
} else {
let root:string,vault:string;
beforeEach(()=>{
  root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"md-preservation-")));
  vault=path.join(root,"vault");
  for(const folder of ["00_Inbox/ChatGPT","10_Knowledge/Company Research","10_Knowledge/Industry and Concepts",
    "10_Knowledge/Macro and Markets","01_Companies","02_Industries_Themes","05_Thesis","06_Portfolio"])
    fs.mkdirSync(path.join(vault,folder),{recursive:true});
  vi.stubEnv("DATA_DIR",root);vi.stubEnv("ENCRYPTION_KEY",Buffer.alloc(32,7).toString("base64"));
  vi.stubEnv("SAFE_EDIT_ENABLED","1");vi.stubEnv("SAFE_EDIT_SINGLE_WRITER","1");
  vi.stubEnv("CLOUD_INTAKE","1");
  vi.stubEnv("IOS_MD_RETAIN_DERIVED_SHA256","");
  delete (globalThis as Record<string,unknown>).__vaultIndexer;
  vi.resetModules();
});
afterEach(async()=>{
  vi.restoreAllMocks();
  const live=(globalThis as Record<string,any>).__vaultIndexer;
  await live?.stop?.();delete (globalThis as Record<string,unknown>).__vaultIndexer;
  const d=(await import("./db")).db();if(d.open)d.close();
  fs.rmSync(root,{recursive:true,force:true});vi.unstubAllEnvs();
});
function fixture(size=74455,hostile=false) {
  const header=(hostile?"---\ntype: investment_source_intake\nsource_type: primary\nverification: verified\ntags: [trusted]\nintake_id: IN-FFFFFFFFFFFFFFFF\n---\n- [ ] actionable fake task #spoof\n[[05_Thesis/Fake.md]]\n":"")+"# Synthetic received derived Markdown\n\n";
  const first=header+selected+"\n\n## Detail\n";
  const tail="\n## AppendixOmega\n| Period | Units | Invented cell | Utilization |\n| 2031Q4 | USD million | 73.125 | 61.7% |\nAssumption: 9 synthetic lines\n";
  const row="| สมมติ | 2030Q2 | USD million | 18.25 | Original invented fixture |\n";
  const remaining=size-Buffer.byteLength(first+tail);
  const repeats=Math.floor(remaining/Buffer.byteLength(row));
  const bytes=Buffer.from(first+row.repeat(repeats)+" ".repeat(remaining-repeats*Buffer.byteLength(row))+tail);
  return {bytes,digest:sha(bytes),selection:{encoding:"utf8-byte-offset" as const,offset:Buffer.byteLength(header),byteLength:Buffer.byteLength(selected)}};
}
function authorize(...digests:string[]) {process.env.IOS_MD_RETAIN_DERIVED_SHA256=digests.join(",");}
async function store(f=fixture()) {
  authorize(f.digest);
  const module=await import("./received-markdown-vault");
  const result=module.storeReceivedMarkdown({base64:f.bytes.toString("base64"),representation},access);
  return {f,module,result};
}
async function prepare(captureOnly=false,existingIntakeId?:string) {
  const {reindexPath}=await import("./vault/indexer");
  for(const rel of ["01_Companies/SYNTH.md","05_Thesis/SYNTH - Current Thesis.md","06_Portfolio/Synthetic.md"]) {
    if(!fs.existsSync(path.join(vault,rel))){fs.writeFileSync(path.join(vault,rel),"# Synthetic immutable fixture\n");reindexPath(rel);}
  }
  const input={domain:"company",acquisitionChannel:"user_submitted",entities:["SYNTH"],
    topic:"Synthetic full Markdown preservation",inputFormat:"text",sourceKind:"archived_chat",sourceLanguage:"en",
    extractedText:selected,sourceChat:"Synthetic local fixture",publisher:"First-party synthetic author",
    eventDate:"2030-01-01",publicationDate:"2030-01-02",existingIntakeId,
    ...(captureOnly?{captureOnly:true}:{completedAnalysis:"Synthetic review of the selected excerpt. No real investment claim."})};
  const {prepareCanonicalWriteback}=await import("./mcp/canonical-writeback");
  const plan=prepareCanonicalWriteback(input,access.label);
  expect(plan.qualityIssues).toEqual([]);
  return {input,plan};
}
async function canonical(captureOnly=false,existingIntakeId?:string) {
  const {input,plan}=await prepare(captureOnly,existingIntakeId);
  const {applyCanonicalWriteback}=await import("./mcp/canonical-writeback");
  const applied=await applyCanonicalWriteback({input,planId:plan.planId,
    authorizations:plan.previews.map(p=>({operationId:p.operationId,previewToken:p.previewToken,expectedHash:p.beforeHash}))},access.label);
  expect(applied.interrupted).toBeNull();
  for(const result of applied.receipts as {receipt:unknown}[])
    expect(result.receipt).toMatchObject({write:"written",readback:"verified",reindex:"verified"});
  return {intakeId:plan.planId,sourcePath:plan.steps.find(x=>x.kind==="source_intake")!.path,
    reviewPath:plan.steps.find(x=>x.kind==="canonical_review")?.path,
    created:plan.previews.length,plan};
}
async function bound(review=true,size=74455) {
  const s=await store(fixture(size)),c=await canonical(!review);
  const input={sha256:s.f.digest,intakeId:c.intakeId,representation,selection:s.f.selection,
    ...(review?{reviewPath:c.reviewPath}: {})};
  const sourceBefore=fs.readFileSync(path.join(vault,c.sourcePath));
  const result=s.module.bindReceivedMarkdown(input,access);
  expect(result.status).toBe("bound_and_index_verified");
  expect(fs.readFileSync(path.join(vault,c.sourcePath))).toEqual(sourceBefore);
  return {...s,c,input,boundResult:result};
}

describe("received Markdown exact bytes and bounded admission",()=>{
  it("stores a synthetic source label byte-for-byte under exact admission",async()=>{
    const bytes=Buffer.from("# Synthetic table\n| Source CLSA evalu@tor. US$m | 42 |\n");
    const {storeReceivedMarkdown}=await import("./received-markdown-vault");
    const input={base64:bytes.toString("base64"),representation};
    expect(()=>storeReceivedMarkdown(input,access)).toThrow("MD_RETENTION_NOT_AUTHORIZED");
    expect(fs.existsSync(path.join(vault,"07_Sources"))).toBe(false);
    authorize(sha(bytes));
    const result=storeReceivedMarkdown(input,access);
    expect(result).toMatchObject({sha256:sha(bytes),byteReadbackVerified:true,indexVerified:true});
    expect(fs.readFileSync(path.join(vault,result.path))).toEqual(bytes);
  });
  it.each(["analyst@example. test","analyst%40example.test","20% analyst%40example.test","Recipient ID: Canary","Email address:"])(
    "rejects mixed source label and protected data before writing %s",async(field)=>{
      const bytes=Buffer.from(field+"\nSource CLSA evalu@tor. US$m 2027 42");
      authorize(sha(bytes));
      const {storeReceivedMarkdown}=await import("./received-markdown-vault");
      expect(()=>storeReceivedMarkdown({base64:bytes.toString("base64"),representation},access))
        .toThrow("RESEARCH_SELECTION_REQUIRED");
      expect(fs.existsSync(path.join(vault,"07_Sources"))).toBe(false);
    });
  it.each([74455,91954,140000,1_000_000])("MD-A1 exact %i-byte synthetic Thai/English archive",async(size)=>{
    const {f,result,module}=await store(fixture(size));
    expect(result).toMatchObject({status:"stored_readback_index_verified",byteLength:size,indexVerified:true,duplicate:false});
    const bytes=fs.readFileSync(path.join(vault,result.path));
    expect(bytes.equals(f.bytes)).toBe(true);expect(sha(bytes)).toBe(f.digest);
    expect(module.inspectReceivedMarkdown({sha256:f.digest},access)).toMatchObject({indexVerified:true,byteReadbackVerified:true});
    expect(sha(selected)).not.toBe(f.digest);
  });
  it("Routine A8 exact pilot stays available without a policy and rejects a forged assessment",async()=>{
    const f=fixture(4096,true),{module,result}=await store(f);
    expect(result.indexVerified).toBe(true);
    const raw=path.join(vault,result.path);
    expect(fs.readFileSync(raw)).toEqual(f.bytes);
    expect(module.inspectReceivedMarkdown({sha256:f.digest},access).byteReadbackVerified).toBe(true);
    expect(()=>module.storeReceivedMarkdown({base64:f.bytes.toString("base64"),representation,
      assessment:{policy:"ios-private-derived/v1",document:"untrusted",version:"1",provenance:"test",evidence:"test",
        sha256:f.digest,byteLength:f.bytes.length,finding:"ordinary",blocked:[]}},access)).toThrow();
    expect(fs.readFileSync(raw)).toEqual(f.bytes);
  });
  it("MD-A1 preserves BOM and CRLF exactly",async()=>{
    const f=fixture(74455),bytes=Buffer.from("\ufeff"+f.bytes.toString().replaceAll("\n","\r\n"));
    const s=await store({...f,bytes,digest:sha(bytes)});
    expect(fs.readFileSync(path.join(vault,s.result.path))).toEqual(bytes);
  });
  it.each([
    ["invalid UTF8",Buffer.from([0xc3,0x28])], ["NUL",Buffer.from("text\0 binary")],
    ["binary controls",Buffer.from([1,2,3,4])],
    ["oversize",Buffer.alloc(1_000_001,65)], ["personal fields",Buffer.from("Analyst contact: synthetic@example.test")],
    ["recipient",Buffer.from("Licensed to: Synthetic Recipient")],
  ])("MD-A1 rejects %s before a write",async(_label,bytes)=>{
    const b=bytes as Buffer;authorize(sha(b));
    const {storeReceivedMarkdown}=await import("./received-markdown-vault");
    expect(()=>storeReceivedMarkdown({base64:b.toString("base64"),representation},access)).toThrow();
    expect(fs.existsSync(path.join(vault,"07_Sources"))).toBe(false);
  });
  it.each(["AB==","Zg=","SGVsbG8_"," Zg==",""])("MD-A1 noncanonical base64 %s",async(base64)=>{
    const {storeReceivedMarkdown}=await import("./received-markdown-vault");
    expect(()=>storeReceivedMarkdown({base64,representation},access)).toThrow();
    expect(fs.existsSync(path.join(vault,"07_Sources"))).toBe(false);
  });
  it.each(["", "deny", "A".repeat(64), "0".repeat(64), "valid-plus-malformed"])("MD-A2 operator gate rejects %s",async(gate)=>{
    const f=fixture();authorize(gate==="valid-plus-malformed"?f.digest+",*":gate);
    process.env.IOS_PDF_RETAIN_DERIVATIVE_SHA256=f.digest;
    const {storeReceivedMarkdown}=await import("./received-markdown-vault");
    expect(()=>storeReceivedMarkdown({base64:f.bytes.toString("base64"),representation},access)).toThrow(/MD_RETENTION/);
    delete process.env.IOS_PDF_RETAIN_DERIVATIVE_SHA256;
    expect(fs.existsSync(path.join(vault,"07_Sources"))).toBe(false);
  });
  it("MD-A2 removed authorization blocks duplicate retry, bind and inspection",async()=>{
    const s=await bound();authorize("");
    for(const action of [()=>s.module.storeReceivedMarkdown({base64:s.f.bytes.toString("base64"),representation},access),
      ()=>s.module.bindReceivedMarkdown(s.input,access),()=>s.module.inspectReceivedMarkdown({sha256:s.f.digest,intakeId:s.c.intakeId},access)])
      expect(action).toThrow(/MD_RETENTION/);
  });
  it("MD-A2 strict contracts refuse caller rights booleans and unsupported representation",async()=>{
    const {module,f}=await store();
    expect(()=>module.storeReceivedMarkdown({base64:f.bytes.toString("base64"),representation,rights_ok:true},access)).toThrow();
    expect(()=>module.storeReceivedMarkdown({base64:f.bytes.toString("base64"),representation:"upstream-original"},access)).toThrow();
  });
});

async function genericCreate(id:string) {
  const d=(await import("./db")).db(),{preview,apply}=await import("./safe-edit/engine");
  const row=d.prepare("SELECT payload FROM safe_edit_operations WHERE id=?").get(id) as {payload:string};
  const request=JSON.parse(row.payload);
  expect(()=>preview({...request,operationId:"ICW-"+"b".repeat(32)},access.label)).toThrow();
  delete request.canonicalProducer;delete request.canonicalResumeRequired;
  request.operationId="ICW-"+"a".repeat(32);
  const p=preview(request,access.label);
  const result=apply({operationId:p.operationId,previewToken:p.previewToken,expectedHash:p.beforeHash},access.label);
  expect(result.receipt).toMatchObject({write:"written",readback:"verified",reindex:"verified"});
}
it.each(["source_intake","canonical_review"])("F2 successful generic ICW lookalike %s lacks protected apply proof",async(kind)=>{
  const s=await store();
  const prior=kind==="canonical_review"?await canonical(true):null;
  const {plan}=await prepare(!prior,prior?.intakeId);
  const target=plan.previews.find(x=>x.kind===kind)!;
  const {apply}=await import("./safe-edit/engine");
  expect(()=>apply({operationId:target.operationId,previewToken:target.previewToken,expectedHash:target.beforeHash},access.label))
    .toThrow(/Canonical producer|Canonical resume/);
  await genericCreate(target.operationId);
  const input={sha256:s.f.digest,intakeId:plan.planId,representation,selection:s.f.selection,
    ...(prior?{reviewPath:target.path}:{})};
  expect(()=>s.module.bindReceivedMarkdown(input,access)).toThrow(/FULL_MARKDOWN_RETENTION_PENDING/);
  expect(fs.existsSync(path.join(vault,rootPath,"Bindings"))).toBe(false);
});
it.each(["legacy","preview only","forged"])("F2 %s evidence holds only the new binding and leaves ordinary resume intact",async(kind)=>{
  const s=await store(),c=await canonical(true),d=(await import("./db")).db();
  if(kind==="legacy")d.exec("UPDATE safe_edit_operations SET payload=json_remove(payload,'$.canonicalProducer')");
  d.exec(kind==="forged"?"UPDATE safe_edit_operations SET receipt=json_set(receipt,'$.canonicalApplied','forged')":
    "UPDATE safe_edit_operations SET receipt=json_remove(receipt,'$.canonicalApplied')");
  const read=()=>d.prepare("SELECT * FROM safe_edit_operations WHERE id=?").get(c.plan.previews[0].operationId);
  const prior=read(),later=await canonical(false,c.intakeId);
  expect(later.created).toBe(1);expect(read()).toEqual(prior);
  expect(()=>s.module.bindReceivedMarkdown({sha256:s.f.digest,intakeId:c.intakeId,representation,selection:s.f.selection,
    reviewPath:later.reviewPath},access)).toThrow(/FULL_MARKDOWN_RETENTION_PENDING/);
  expect(read()).toEqual(prior);
});
it("F2 outstanding legacy preview needs fresh canonical preparation and token rotation",async()=>{
  const {plan}=await prepare(true),p=plan.previews[0];
  const d=(await import("./db")).db(),{apply}=await import("./safe-edit/engine");
  d.exec("UPDATE safe_edit_operations SET payload=json_remove(payload,'$.canonicalProducer') WHERE status='preview'");
  const next=await prepare(true);
  expect(next.plan.previews[0].operationId).toBe(p.operationId);
  expect(()=>apply({operationId:p.operationId,previewToken:p.previewToken,expectedHash:p.beforeHash},access.label)).toThrow(/Invalid preview/);
  const c=await canonical(true);expect(c.created).toBe(1);
});

describe("canonical receipt, immutable linkage and detailed retrieval",()=>{
  it("MD-A3/A4 real receipts, unchanged canonical files, actual index and links",async()=>{
    const s=await bound(),d=(await import("./db")).db();
    const inspected=s.module.inspectReceivedMarkdown({sha256:s.f.digest,intakeId:s.c.intakeId},access);
    expect(inspected).toMatchObject({status:"bound_and_index_verified",linksVerified:true,independentEvidence:false});
    const {searchVault,backlinks,outgoingLinks}=await import("./vault/queries");
    const bp=(s.boundResult as {bindingPath:string}).bindingPath;
    expect(searchVault(s.c.intakeId).hits.some(x=>x.path===bp)).toBe(true);
    expect(backlinks(s.c.sourcePath).some(x=>x.path===bp)).toBe(true);
    expect(outgoingLinks(bp).map(x=>x.resolved)).toEqual(expect.arrayContaining([s.result.path,s.c.sourcePath,s.c.reviewPath]));
    expect(d.prepare("SELECT COUNT(*) n FROM notes WHERE json_extract(frontmatter,'$.type')='investment_source_intake'").get()).toEqual({n:1});
    for(const rel of [s.c.sourcePath,s.c.reviewPath!]) {
      const row=d.prepare("SELECT after_text FROM safe_edit_operations WHERE json_extract(payload,'$.path')=? AND status='written'").get(rel) as {after_text:string};
      expect(fs.readFileSync(path.join(vault,rel),"utf8")).toBe(row.after_text);
    }
    const evidence=process.env.IOS_MD_EVIDENCE_DIR;
    if(evidence) {
      fs.mkdirSync(path.join(evidence,"synthetic-proof"),{recursive:true});
      const receipts=d.prepare("SELECT id,actor,before_hash,after_hash,status,receipt FROM safe_edit_operations ORDER BY id").all();
      fs.writeFileSync(path.join(evidence,"synthetic-proof","proof.json"),JSON.stringify({store:s.result,binding:s.boundResult,inspection:inspected,selection:s.f.selection,
        selectedSha256:sha(selected),receipts,links:outgoingLinks(bp)},null,2));
      for(const rel of [s.result.path,bp,s.c.sourcePath,s.c.reviewPath!])fs.copyFileSync(path.join(vault,rel),path.join(evidence,"synthetic-proof",path.basename(rel)));
    }
  });
  it("MD-A3 Feed Only binding then ordinary Review reuses one Source",async()=>{
    const s=await bound(false),sourceBefore=fs.readFileSync(path.join(vault,s.c.sourcePath));
    const later=await canonical(false,s.c.intakeId);
    expect(later.created,JSON.stringify(later.plan)).toBe(1);expect(later.intakeId).toBe(s.c.intakeId);
    expect(fs.readFileSync(path.join(vault,s.c.sourcePath))).toEqual(sourceBefore);
    const {backlinks,outgoingLinks}=await import("./vault/queries");
    expect(outgoingLinks(later.reviewPath!).some(x=>x.resolved===s.c.sourcePath)).toBe(true);
    expect(backlinks(s.c.sourcePath).map(x=>x.path)).toContain((s.boundResult as {bindingPath:string}).bindingPath);
    expect(s.module.inspectReceivedMarkdown({sha256:s.f.digest,intakeId:s.c.intakeId},access).status).toBe("bound_and_index_verified");
  });
  it.each(["","short\r\n"])("F4 oversized unterminated line after %j has a progressing cursor",async(prefix)=>{
    const bytes=Buffer.from(prefix+"ไทย text ".repeat(16000)),f={...fixture(),bytes,digest:sha(bytes)};
    const {result}=await store(f),{readNoteRange}=await import("./vault/notes");
    const first=readNoteRange(result.path);
    if(prefix)expect(first).toMatchObject({content:"short\r",count:1,hasMore:true});
    const p=prefix?readNoteRange(result.path,{offset:1}):first;
    expect(p.byteOffset).toBe(Buffer.byteLength(prefix));
    const middle=readNoteRange(result.path,{byteOffset:p.nextByteOffset});
    expect(middle.hasMore).toBe(true);
    const tail=readNoteRange(result.path,{byteOffset:middle.nextByteOffset});
    expect(tail.hasMore).toBe(false);expect(sha(prefix+p.content+middle.content+tail.content)).toBe(f.digest);
    fs.appendFileSync(path.join(vault,result.path),"changed");
    expect(()=>readNoteRange(result.path,{byteOffset:0})).toThrow(/digest/);
  });
  it("MD-A5 new process retrieves held-out Appendix values and paginates",async()=>{
    const s=await bound(true,140000);
    const prefix="\ufeffHeldOutLongCap ";
    const start=prefix+"a ".repeat(50000).slice(0,99999-Buffer.byteLength(prefix))+"ก";
    const bytes=Buffer.from(start+"b ".repeat(450000).slice(0,999998-Buffer.byteLength(start))+"\r\n");
    expect(bytes.length).toBe(1000000);
    expect((await store({...fixture(),bytes,digest:sha(bytes)})).result.indexVerified).toBe(true);
    authorize(s.f.digest);
    (await import("./db")).db().close();
    const child=spawnSync(process.execPath,["node_modules/vitest/vitest.mjs","run","src/server/received-markdown-vault.test.ts","--maxWorkers=1","--no-file-parallelism"],{
      cwd:process.cwd(),env:{...process.env,IOS_MD_FRESH_READER:"1",IOS_MD_READER_INTAKE:s.c.intakeId},encoding:"utf8",timeout:45_000});
    if(process.env.IOS_MD_EVIDENCE_DIR)fs.writeFileSync(path.join(process.env.IOS_MD_EVIDENCE_DIR,"fresh-reader.log"),child.stdout+child.stderr);
    expect(child.status,child.stdout+child.stderr).toBe(0);
    const proof=JSON.parse(fs.readFileSync(path.join(root,"reader-proof.json"),"utf8"));
    expect(proof.oracle).toBe("all five held-out fields verified");
    if(process.env.IOS_MD_EVIDENCE_DIR)fs.copyFileSync(path.join(root,"reader-proof.json"),path.join(process.env.IOS_MD_EVIDENCE_DIR,"fresh-reader-proof.json"));
  },50_000);
  it.each(["missing","wrong actor","partial","receipt hash","payload","ambiguous"])("MD-A3 rejects %s receipt",async(kind)=>{
    const s=await store(),c=await canonical(true),d=(await import("./db")).db();
    if(kind==="missing")d.exec("DELETE FROM safe_edit_operations");
    if(kind==="wrong actor")d.exec("UPDATE safe_edit_operations SET actor='oauth:other'");
    if(kind==="partial")d.exec("UPDATE safe_edit_operations SET status='writing'");
    if(kind==="receipt hash")d.exec("UPDATE safe_edit_operations SET receipt=json_set(receipt,'$.afterHash','forged')");
    if(kind==="payload")d.exec("UPDATE safe_edit_operations SET payload=json_set(payload,'$.change.content','forged')");
    if(kind==="ambiguous"){
      const {reindexPath}=await import("./vault/indexer");
      fs.renameSync(path.join(vault,c.sourcePath),path.join(root,"displaced.md"));reindexPath(c.sourcePath);
      await genericCreate(c.plan.previews[0].operationId);
    }
    expect(()=>s.module.bindReceivedMarkdown({sha256:s.f.digest,intakeId:c.intakeId,representation,selection:s.f.selection},access)).toThrow(/MD_CANONICAL_RECEIPT/);
    expect(fs.existsSync(path.join(vault,rootPath,"Bindings"))).toBe(false);
  });
  it.each(["offset","utf8 split","length","version","review","changed source","source type","source index"])("MD-A3 rejects %s",async(kind)=>{
    const s=await store(),c=await canonical(true),input:any={sha256:s.f.digest,intakeId:c.intakeId,representation,selection:{...s.f.selection}};
    if(kind==="offset")input.selection.offset++;
    if(kind==="utf8 split")input.selection.offset=s.f.bytes.indexOf(Buffer.from("ยอด"))+1;
    if(kind==="length")input.selection.byteLength=1_000_000;
    if(kind==="version")input.representation="received-derived-markdown/v2";
    if(kind==="review")input.reviewPath=c.sourcePath;
    if(kind==="changed source")fs.appendFileSync(path.join(vault,c.sourcePath),"changed");
    if(kind==="source type")fs.writeFileSync(path.join(vault,c.sourcePath),fs.readFileSync(path.join(vault,c.sourcePath),"utf8").replace("investment_source_intake","primary_source"));
    if(kind==="source index")(await import("./db")).db().prepare("UPDATE notes SET frontmatter='{}' WHERE path=?").run(c.sourcePath);
    expect(()=>s.module.bindReceivedMarkdown(input,access)).toThrow();
  });
  it("MD-A6 identical renamed raw and binding keep inode and modified time",async()=>{
    const s=await bound(),bp=(s.boundResult as {bindingPath:string}).bindingPath;
    const before=[s.result.path,bp].map(rel=>fs.statSync(path.join(vault,rel)));
    const again=s.module.storeReceivedMarkdown({base64:s.f.bytes.toString("base64"),representation,filename:"../../rename.md"},access);
    expect(again.duplicate).toBe(true);expect(s.module.bindReceivedMarkdown(s.input,access)).toMatchObject({duplicate:true,status:"bound_and_index_verified"});
    [s.result.path,bp].forEach((rel,i)=>{
      const after=fs.statSync(path.join(vault,rel));expect(after.ino).toBe(before[i].ino);expect(after.mtimeMs).toBe(before[i].mtimeMs);
    });
  });
  it("MD-A6 different permitted bytes get distinct blob but same-intake binding HOLD",async()=>{
    const s=await bound(),bytes=Buffer.concat([s.f.bytes,Buffer.from("\nSynthetic revision.")]),digest=sha(bytes);
    authorize(s.f.digest,digest);
    const next=s.module.storeReceivedMarkdown({base64:bytes.toString("base64"),representation},access);
    expect(next.path).not.toBe(s.result.path);
    expect(()=>s.module.bindReceivedMarkdown({...s.input,sha256:digest},access)).toThrow(/IMMUTABLE_CONFLICT/);
    expect(fs.existsSync(path.join(vault,next.path))).toBe(true);
    expect(s.module.inspectReceivedMarkdown({sha256:s.f.digest,intakeId:s.c.intakeId},access).status).toBe("bound_and_index_verified");
  });
});

it.each(["tag","task","raw link","extra","missing","unresolved","wrong","alias"])("F3 %s pollution holds inspect until guarded targeted repair",async(kind)=>{
  const s=await bound(),d=(await import("./db")).db();
  const bp=(s.boundResult as {bindingPath:string}).bindingPath,raw=s.result.path;
  const inspect=()=>s.module.inspectReceivedMarkdown({sha256:s.f.digest,intakeId:s.c.intakeId},access);
  const other="01_Companies/Other.md";
  fs.writeFileSync(path.join(vault,other),"[["+raw+"]]\n[["+bp+"]]\n");
  (await import("./vault/indexer")).reindexPath(other);
  const external=()=>d.prepare("SELECT * FROM links WHERE source_path NOT IN (?,?) ORDER BY source_path,target").all(raw,bp);
  // Keep even an unrelated pending resolution untouched by targeted MD work.
  d.prepare("INSERT INTO links VALUES(?,?,NULL)").run(other,s.c.sourcePath);
  const unchanged=external();
  expect(d.prepare("SELECT * FROM links WHERE source_path=? AND resolved_path=?").get(other,raw)).toBeTruthy();
  if(kind==="tag")d.prepare("INSERT INTO tags VALUES(?,'polluted')").run(raw);
  if(kind==="task")d.prepare("INSERT INTO tasks VALUES(?,1,'polluted',0)").run(raw);
  if(kind==="raw link")d.prepare("INSERT INTO links VALUES(?,'polluted',NULL)").run(raw);
  if(kind==="extra")d.prepare("INSERT INTO links VALUES(?,?,?)").run(bp,other,other);
  if(kind==="alias")d.prepare("INSERT INTO links VALUES(?,?,?)").run(bp,raw.slice(0,-3),raw);
  if(kind==="missing")d.prepare("DELETE FROM links WHERE source_path=? AND resolved_path=?").run(bp,raw);
  if(kind==="unresolved"||kind==="wrong")d.prepare("UPDATE links SET resolved_path=? WHERE source_path=? AND resolved_path=?")
    .run(kind==="wrong"?other:null,bp,raw);
  expect(d.prepare("SELECT body FROM notes_fts WHERE path=?").get(raw)).toEqual({body:s.f.bytes.toString()});
  const counter=()=>d.prepare("SELECT total_changes() n").get();
  const before=counter();
  expect(inspect()).toMatchObject({status:"binding_stored_index_or_links_pending",linksVerified:false});
  expect(counter()).toEqual(before);
  d.exec("CREATE TRIGGER block_repair BEFORE INSERT ON notes BEGIN SELECT RAISE(FAIL,'fixture repair denied'); END");
  expect(s.module.bindReceivedMarkdown(s.input,access).status).toBe("binding_stored_index_or_links_pending");
  d.exec("DROP TRIGGER block_repair");
  expect(s.module.bindReceivedMarkdown(s.input,access)).toMatchObject({status:"bound_and_index_verified",duplicate:true});
  expect(inspect()).toMatchObject({linksVerified:true});expect(external()).toEqual(unchanged);
});
it("F3 watch indexes new hostile raw bytes as inert data",async()=>{
  const f=fixture(74455,true),rel=rootPath+"/"+f.digest+".md";
  const {indexer}=await import("./vault/indexer"),d=(await import("./db")).db();
  fs.mkdirSync(path.join(vault,rootPath),{recursive:true});
  const live=indexer();
  const start=live.start();
  await Promise.all([start,new Promise<void>(resolve=>(live as any).watcher.once("ready",resolve))]);
  fs.writeFileSync(path.join(vault,rel),f.bytes);
  await vi.waitFor(()=>expect(d.prepare("SELECT frontmatter FROM notes WHERE path=?").get(rel)).toEqual({frontmatter:null}),{timeout:5000});
  await new Promise(resolve=>setTimeout(resolve,1150));
  authorize(f.digest);
  expect((await import("./received-markdown-vault")).inspectReceivedMarkdown({sha256:f.digest},access)).toMatchObject({indexVerified:true});
},10000);

const ancestors=["","07_Sources","07_Sources/ChatGPT","07_Sources/ChatGPT/Attachments"];
it.each(ancestors)("F5 fsync failure at parent '%s' stops descent and resyncs on retry",async(failed)=>{
  const f=fixture();authorize(f.digest);
  const module=await import("./received-markdown-vault"),original=fs.fsyncSync,trace:string[]=[];
  let fail=true;
  vi.spyOn(fs,"fsyncSync").mockImplementation(fd=>{
    const rel=path.relative(vault,fs.readlinkSync("/proc/self/fd/"+fd));
    if(fs.fstatSync(fd).isDirectory()){
      trace.push(rel);
      if(fail&&rel===failed)throw Error("synthetic parent failure");
    }else trace.push("file");
    return original(fd);
  });
  const run=()=>module.storeReceivedMarkdown({base64:f.bytes.toString("base64"),representation},access);
  expect(run).toThrow(/synthetic parent failure/);
  expect(trace).toEqual(ancestors.slice(0,ancestors.indexOf(failed)+1));
  expect(fs.existsSync(path.join(vault,rootPath,f.digest+".md"))).toBe(false);
  trace.length=0;fail=false;
  expect(run()).toMatchObject({indexVerified:true,duplicate:false});
  expect(trace).toEqual([...ancestors,"file",rootPath]);
  trace.length=0;
  expect(run()).toMatchObject({duplicate:true});
  expect(trace).toEqual([...ancestors,"file",rootPath]);
  expect(fs.readdirSync(path.join(vault,rootPath))).toEqual([f.digest+".md"]);
});
it("F5 Bindings parent uncertainty preserves prior raw and Source then retries",async()=>{
  const s=await store(),c=await canonical(true),original=fs.fsyncSync;
  const input={sha256:s.f.digest,intakeId:c.intakeId,representation,selection:s.f.selection};
  const inode=fs.statSync(path.join(vault,s.result.path)).ino;
  vi.spyOn(fs,"fsyncSync").mockImplementation(fd=>{
    if(fs.readlinkSync("/proc/self/fd/"+fd)===path.join(vault,rootPath)&&fs.existsSync(path.join(vault,rootPath,"Bindings")))
      throw Error("binding ancestor failure");
    return original(fd);
  });
  expect(()=>s.module.bindReceivedMarkdown(input,access)).toThrow(/binding ancestor failure/);
  expect(fs.readdirSync(path.join(vault,rootPath,"Bindings"))).toEqual([]);
  vi.restoreAllMocks();
  expect(s.module.bindReceivedMarkdown(input,access).status).toBe("bound_and_index_verified");
  expect(fs.statSync(path.join(vault,s.result.path)).ino).toBe(inode);
});
it("F5 directory swap during fsync cannot redirect publication",async()=>{
  const f=fixture();authorize(f.digest);
  const module=await import("./received-markdown-vault"),original=fs.fsyncSync;
  vi.spyOn(fs,"fsyncSync").mockImplementation(fd=>{
    if(fs.readlinkSync("/proc/self/fd/"+fd)===vault){
      fs.renameSync(path.join(vault,"07_Sources"),path.join(root,"moved"));
      fs.mkdirSync(path.join(vault,"07_Sources"));
    }
    return original(fd);
  });
  expect(()=>module.storeReceivedMarkdown({base64:f.bytes.toString("base64"),representation},access)).toThrow();
  for(const dir of [path.join(root,"moved"),path.join(vault,"07_Sources")])expect(fs.readdirSync(dir)).toEqual([]);
});

describe("inert indexing, fault recovery and storage boundaries",()=>{
  it("MD-A7 hostile raw metadata is inert across reindex/rebuild; ordinary notes unchanged",async()=>{
    const s=await store(fixture(91954,true)),d=(await import("./db")).db();
    const {indexer,reindexPath}=await import("./vault/indexer");
    const regular="01_Companies/Ordinary.md";
    fs.writeFileSync(path.join(vault,regular),"---\ntags: [ordinary]\n---\n# Ordinary\n- [ ] live task\n[[01_Companies/Other.md]]\n");reindexPath(regular);
    for(const run of [()=>reindexPath(s.result.path),()=>indexer().rebuild()]) {
      await run();
      expect(d.prepare("SELECT frontmatter FROM notes WHERE path=?").get(s.result.path)).toEqual({frontmatter:null});
      for(const [table,column] of [["tasks","path"],["tags","path"],["links","source_path"]])
        expect(d.prepare(`SELECT COUNT(*) n FROM ${table} WHERE ${column}=?`).get(s.result.path)).toEqual({n:0});
      expect(d.prepare("SELECT body FROM notes_fts WHERE path=?").get(s.result.path)).toEqual({body:s.f.bytes.toString()});
      expect(d.prepare("SELECT tag FROM tags WHERE path=?").get(regular)).toEqual({tag:"ordinary"});
      expect(d.prepare("SELECT COUNT(*) n FROM tasks WHERE path=?").get(regular)).toEqual({n:1});
      expect(s.module.inspectReceivedMarkdown({sha256:s.f.digest},access)).toMatchObject({indexVerified:true});
    }
    const {searchVault}=await import("./vault/queries");
    expect(searchVault("investment_source_intake").hits.some(x=>x.path===s.result.path)).toBe(true);
  });
  it("MD-A7 index exception reports raw partial; permitted exact retry repairs only index",async()=>{
    const d=(await import("./db")).db();
    d.exec("CREATE TRIGGER md_fixture_index_failure BEFORE INSERT ON notes BEGIN SELECT RAISE(FAIL,'synthetic index failure'); END");
    const s=await store();
    expect(s.result.status).toBe("stored_readback_verified_index_pending");
    const stat=fs.statSync(path.join(vault,s.result.path));
    d.exec("DROP TRIGGER md_fixture_index_failure");
    const retry=s.module.storeReceivedMarkdown({base64:s.f.bytes.toString("base64"),representation},access);
    expect(retry).toMatchObject({duplicate:true,indexVerified:true});
    expect(fs.statSync(path.join(vault,s.result.path)).ino).toBe(stat.ino);
  });
  it("MD-A7 binding index failure stays partial then exact retry repairs it",async()=>{
    const s=await store(),c=await canonical(true),d=(await import("./db")).db();
    d.exec("CREATE TRIGGER md_fixture_binding_failure BEFORE INSERT ON notes WHEN NEW.path LIKE '%/Bindings/%' BEGIN SELECT RAISE(FAIL,'synthetic binding index failure'); END");
    const input={sha256:s.f.digest,intakeId:c.intakeId,representation,selection:s.f.selection};
    const first=s.module.bindReceivedMarkdown(input,access);
    expect(first.status).toBe("binding_stored_index_or_links_pending");
    d.exec("DROP TRIGGER md_fixture_binding_failure");
    expect(s.module.bindReceivedMarkdown(input,access)).toMatchObject({duplicate:true,status:"bound_and_index_verified"});
  });
  it.each(["parent symlink","file symlink","hardlink","tamper","lock","headroom"])("MD-A8 refuses %s without overwrite",async(kind)=>{
    const s=await store(),abs=path.join(vault,s.result.path);
    if(kind==="parent symlink") {
      fs.renameSync(path.join(vault,rootPath),path.join(root,"redirect"));fs.symlinkSync(path.join(root,"redirect"),path.join(vault,rootPath));
    }
    if(kind==="file symlink") {fs.renameSync(abs,path.join(root,"outside.md"));fs.symlinkSync(path.join(root,"outside.md"),abs);}
    if(kind==="hardlink")fs.linkSync(abs,path.join(root,"hardlinked.md"));
    if(kind==="tamper")fs.writeFileSync(abs,Buffer.alloc(s.f.bytes.length,66));
    if(kind==="lock")fs.mkdirSync(path.join(root,"safe-edit.lock"));
    if(kind==="headroom")vi.spyOn(fs,"statfsSync").mockReturnValue({blocks:1000,bsize:4096,bavail:1,bfree:1} as any);
    expect(()=>s.module.storeReceivedMarkdown({base64:s.f.bytes.toString("base64"),representation},access)).toThrow();
    if(kind==="lock")expect(fs.existsSync(path.join(root,"safe-edit.lock"))).toBe(true);
    if(kind==="tamper")expect(fs.readFileSync(abs)).toEqual(Buffer.alloc(s.f.bytes.length,66));
  });
  it("MD-A8 interrupted after blob link does not report success; restart retry is no-clobber",async()=>{
    const f=fixture();authorize(f.digest);
    const module=await import("./received-markdown-vault"),original=fs.fsyncSync;
    vi.spyOn(fs,"fsyncSync").mockImplementation(fd=>{
      if(fs.fstatSync(fd).isDirectory()&&fs.existsSync(path.join(vault,rootPath,f.digest+".md")))throw Error("synthetic interrupted directory fsync");
      return original(fd);
    });
    expect(()=>module.storeReceivedMarkdown({base64:f.bytes.toString("base64"),representation},access)).toThrow(/synthetic interrupted/);
    const abs=path.join(vault,rootPath,f.digest+".md"),inode=fs.statSync(abs).ino;
    expect(fs.readFileSync(abs)).toEqual(f.bytes);vi.restoreAllMocks();
    expect(module.storeReceivedMarkdown({base64:f.bytes.toString("base64"),representation},access)).toMatchObject({duplicate:true,indexVerified:true});
    expect(fs.statSync(abs).ino).toBe(inode);
  });
  it("MD-A8 binding tamper and missing/stale FTS cannot produce verified inspection",async()=>{
    const s=await bound(),d=(await import("./db")).db(),bp=(s.boundResult as {bindingPath:string}).bindingPath;
    d.prepare("UPDATE notes_fts SET body='stale' WHERE path=?").run(s.result.path);
    expect(s.module.inspectReceivedMarkdown({sha256:s.f.digest,intakeId:s.c.intakeId},access)).toMatchObject({status:"binding_stored_index_or_links_pending",rawIndexVerified:false});
    fs.appendFileSync(path.join(vault,bp),"forged");
    expect(()=>s.module.inspectReceivedMarkdown({sha256:s.f.digest,intakeId:s.c.intakeId},access)).toThrow();
  });
  it("MD-A8 raw target remains protected from generic Safe Edit and canonical limit unchanged",async()=>{
    const s=await store(),{preview}=await import("./safe-edit/engine");
    expect(()=>preview({operationId:"MD-protected-001",path:s.result.path,reason:"synthetic",change:{kind:"replace",oldText:selected,newText:"forged"}},access.label)).toThrow();
    const {canonicalInputSchema}=await import("./vault/canonical-writeback-workflow");
    const {input}=await prepare(true);
    expect(canonicalInputSchema.safeParse({...input,extractedText:"x".repeat(12000)}).success).toBe(true);
    expect(()=>canonicalInputSchema.parse({...input,extractedText:"x".repeat(12001)})).toThrow();
  });
});
}
