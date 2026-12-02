import {afterAll,beforeAll,describe,expect,it,vi} from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {createHash} from "node:crypto";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {InMemoryTransport} from "@modelcontextprotocol/sdk/inMemory.js";
import type {McpAccess} from "./server";

// Adapted from PR187 FIX A at bca00ea9f01dcb53119be998b84fa8733fbf81c9.
// Real M5.3/M5.4 MCP schemas, planner, SQLite receipts, filesystem, hash, index
// and links. Only cloud Sync is stubbed; transports/actors and all data are
// synthetic. No OAuth server, external service or real Vault is exercised.
vi.mock("../safe-edit/sync",()=>({withPausedSync:async(run:()=>unknown)=>run()}));
const root=fs.mkdtempSync(path.join(os.tmpdir(),"sam-p0-provenance-"));
const vault=path.join(root,"vault");
process.env.DATA_DIR=root;
process.env.BASE_URL="https://sam-p0-fixture.test";
process.env.SAFE_EDIT_ENABLED="1";
process.env.SAFE_EDIT_SINGLE_WRITER="1";
process.env.M55_REQUIRE_TYPED_REVIEW="1";
process.env.ENCRYPTION_KEY??=Buffer.alloc(32,5).toString("base64");
const readAccess:McpAccess={read:true,write:false,label:"oauth:p0-read",scopes:["vault:read"]};
const editAccess:McpAccess={read:true,write:false,label:"oauth:p0-edit",scopes:["vault:read","vault:edit"]};
const sha=(s:string|Buffer)=>createHash("sha256").update(s).digest("hex");
const protectedPaths=["05_Thesis/AMAT - Current Thesis.md","06_Portfolio/Holdings.md"];
const review={headlineTh:"ข้อมูลสมมติสำหรับตรวจที่มาของข้อมูล",translationTh:"ข้อความทดสอบที่สังเคราะห์ขึ้น ไม่มีข้อมูลจริง",
  whatChangedTh:"ตรวจการระบุที่มาเท่านั้น",mechanismTh:"ยังไม่วิเคราะห์ผลต่อกำไรจริง",
  thesisImplicationTh:"ไม่เปลี่ยน Thesis",counterEvidenceTh:"ข้อมูลไม่มีต้นฉบับจริง",
  requiredEvidenceTh:"ต้องตรวจเอกสารจริงก่อนใช้ลงทุน"};
const base={domain:"company",entities:["AMAT"],topic:"Synthetic acquisition test",inputFormat:"text",
  sourceKind:"issuer_release",sourceLanguage:"en",publisher:"Synthetic issuer attribution",
  contentTypes:["reported_fact"],entityRoles:[{entity:"AMAT",role:"primary_subject"}],
  sourceChannel:"issuer_ir_website",originalDocumentAccess:"excerpt_only",researchReview:review,
  sourceChat:"Synthetic P0 intake",contentRepresentation:"verbatim_excerpt"};
let n=0;
const own=(tag:string)=>{n++;const day=String(n).padStart(2,"0");return {...base,
  extractedText:`Synthetic only (${tag}): AMAT revenue observation, no verified investment claim.`,
  sourceUrl:`https://example.invalid/sam-p0/${tag.replace(/\W+/g,"-")}`,
  eventDate:`2026-10-${day}`,publicationDate:`2026-10-${day}`};};
function researchResult(r:any){expect(r.isError,JSON.stringify(r.content)).not.toBe(true);return JSON.parse(r.content[0].text);}
function safeResult(r:any){const v=researchResult(r);return JSON.parse(v.result.split("\n").slice(1,-1).join("\n"));}
async function connect(server:any){
  const client=new Client({name:"sam-p0-integration",version:"1"});
  const [a,b]=InMemoryTransport.createLinkedPair();await server.connect(b);await client.connect(a);
  return {client,close:async()=>{await client.close();await server.close();}};
}
let research:Awaited<ReturnType<typeof connect>>,safe:Awaited<ReturnType<typeof connect>>,protectedBefore:string[];
const disk=(p:string)=>fs.readFileSync(path.join(vault,p),"utf8");
async function seed(p:string,body:string){
  fs.mkdirSync(path.dirname(path.join(vault,p)),{recursive:true});fs.writeFileSync(path.join(vault,p),body);
  (await import("../vault/indexer")).reindexPath(p);
}
// M5.3 intentionally retains its existing freeform contract. Compare the Source
// to M5.4 typed input, without porting the unrelated typed-M5.3 stack from PR187.
async function plan(input:any){
  const {researchReview:_review,...rest}=input;void _review;
  return researchResult(await research.client.callTool({name:"plan_investment_writeback",arguments:{...rest,
    ...(input.captureOnly?{}:{completedAnalysis:"Synthetic analyst interpretation; not an approved thesis."})}}));
}
const prepare=async(input:any)=>safeResult(await safe.client.callTool({name:"prepare_canonical_writeback",arguments:input}));
const authorizations=(p:any)=>p.previews.map((v:any)=>({operationId:v.operationId,previewToken:v.previewToken,expectedHash:v.beforeHash}));
const apply=async(input:any,p:any)=>safeResult(await safe.client.callTool({name:"apply_canonical_writeback",arguments:{input,planId:p.planId,authorizations:authorizations(p)}}));
const sourceStep=(p:any)=>p.safeEditWorkflow.steps.find((v:any)=>v.kind==="source_intake");
const sourceText=(p:any)=>sourceStep(p).safeEditRequest.change.content as string;
const generatedHeader=(s:string)=>s.split("## Preserved source text")[0];

beforeAll(async()=>{
  for(const rel of ["00_Inbox/ChatGPT","01_Companies","02_Industries_Themes","10_Knowledge/Company Research",
    "10_Knowledge/Industry and Concepts","10_Knowledge/Macro and Markets","05_Thesis","06_Portfolio"])
    fs.mkdirSync(path.join(vault,rel),{recursive:true});
  await seed("01_Companies/AMAT.md","# AMAT synthetic hub\n");
  await seed("01_Companies/NVDA.md","# NVDA synthetic hub\n");
  for(const p of protectedPaths)await seed(p,"# Protected synthetic record\n");
  protectedBefore=protectedPaths.map(p=>sha(disk(p)));
  research=await connect((await import("./server")).createMcpServer(readAccess));
  safe=await connect((await import("./safe-edit-server")).createSafeEditMcpServer(editAccess));
});
afterAll(async()=>{
  await research?.close();await safe?.close();(await import("../db")).db().close();
  fs.rmSync(root,{recursive:true,force:true});
  for(const k of ["DATA_DIR","BASE_URL","SAFE_EDIT_ENABLED","SAFE_EDIT_SINGLE_WRITER","M55_REQUIRE_TYPED_REVIEW"])delete process.env[k];
});

describe("SAM P0: reuse RQ2 acquisition contract without implicit user provenance",()=>{
  it.each(["user_submitted","assistant_retrieved","connected_provider","historical_archive"])("%s stays declared/unverified across actual planner and Safe Edit adapters",async acquisitionChannel=>{
    const input={...own(acquisitionChannel),acquisitionChannel};
    const first=await plan(input),p=await prepare(input),source=sourceText(first);
    expect(p.planId).toBe(first.planId);
    expect(p.steps[0].expectedSha256).toBe(sourceStep(first).expectedSha256);
    expect(p.previews).toHaveLength(2);
    expect(source).toContain(`acquisition_channel: "${acquisitionChannel}"`);
    expect(source).toContain('content_representation: "verbatim_excerpt"');
    expect(source).toContain('document_coverage: "excerpt_only"');
    expect(source).toContain('source_kind: "issuer_release"');
    expect(source).toContain('attributed_publisher: "Synthetic issuer attribution"');
    expect(source).toContain("verification: not_reverified");
    expect(source).toContain("provenance_basis: caller_declared_not_independently_verified");
    expect(source).not.toContain("verified_by_receipt:");
    if(acquisitionChannel!=="user_submitted"){
      expect(generatedHeader(source)).not.toMatch(/user_supplied|Attributed User Source|user_input_not_publisher_verified/);
      expect(source).toContain("source_type: attributed");
    }else expect(source).toContain("source_type: user_supplied");
    const saved=await apply(input,p);
    expect(saved).toMatchObject({status:"saved_verified",readyForNextNews:true,protectedNotesTouched:false,perDeviceSync:"unverified"});
    expect(saved.receipts).toHaveLength(2);
    for(const r of saved.receipts)expect(r.receipt).toMatchObject({write:"written",readback:"verified",reindex:"verified"});
    expect(sha(disk(p.steps[0].path))).toBe(p.steps[0].expectedSha256);
    expect(disk(p.steps[1].path)).toContain(`acquisition_channel: "${acquisitionChannel}"`);
    const retry=await prepare(input);expect(retry.previews).toEqual([]);
    expect((await apply(input,retry)).receipts).toEqual([]);
    const found=researchResult(await research.client.callTool({name:"search_vault",arguments:{query:"InvestmentIntake"+p.planId.slice(3),limit:20}}));
    expect(found.items.map((x:any)=>x.path)).toEqual(expect.arrayContaining(p.steps.map((x:any)=>x.path)));
    const links=researchResult(await research.client.callTool({name:"get_links",arguments:{path:p.steps[1].path,direction:"outgoing",limit:30}}));
    expect(links.items.some((x:any)=>x.resolved===p.steps[0].path)).toBe(true);
  });

  it.each([undefined,"unknown"])("fresh %s acquisition permits accurate Source capture and never authorizes a new Review",async acquisitionChannel=>{
    // No dated URL here: isolate acquisition eligibility from the independent
    // existing same-source/event reconciliation gate after Source-only capture.
    const input={...own("unknown-"+String(acquisitionChannel)),sourceUrl:null,eventDate:null,publicationDate:null,acquisitionChannel};
    const first=await plan(input),p=await prepare(input);
    expect(sourceText(first)).toContain('acquisition_channel: "unknown"');
    expect(sourceText(first)).toContain(`provenance_basis: ${acquisitionChannel===undefined?"acquisition_not_declared":"caller_declared_not_independently_verified"}`);
    expect(generatedHeader(sourceText(first))).not.toMatch(/user_supplied|Attributed User Source/);
    expect(first.safeEditWorkflow.qualityIssues).toContain("source_acquisition_unknown");
    expect(p.qualityIssues).toContain("source_acquisition_unknown");
    expect(p.previews.map((x:any)=>x.kind)).toEqual(["source_intake"]);
    const saved=await apply(input,p);
    expect(saved).toMatchObject({status:"hold_research_quality",readyForNextNews:false,outcome:"pending_or_blocked"});
    expect(saved.receipts).toHaveLength(1);
    expect(fs.existsSync(path.join(vault,p.steps[1].path))).toBe(false);
    expect((await prepare(input)).previews).toHaveLength(0);
    const feed={...input,researchReview:undefined,captureOnly:true};
    expect((await apply(feed,await prepare(feed))).status).toBe("source_saved_analysis_pending");
    // Unknown is not a contradictory known origin. A later explicit declaration
    // belongs to the new Review, while the captured Source remains unchanged.
    const before=disk(p.steps[0].path),known={...input,acquisitionChannel:"assistant_retrieved"};
    const continuation=await prepare(known);
    expect(continuation.previews.map((v:any)=>v.kind)).toEqual(["canonical_review"]);
    expect((await apply(known,continuation)).status).toBe("saved_verified");
    expect(disk(p.steps[0].path)).toBe(before);
    expect(disk(continuation.steps[1].path)).toContain('captured_source_acquisition_channel: "unknown"');
    expect(disk(continuation.steps[1].path)).toContain('acquisition_channel: "assistant_retrieved"');
  });

  it("TCBS-like assistant paraphrase has accurate representation but retains unresolved subject/industry HOLD",async()=>{
    const input={...own("broker-paraphrase"),domain:"industry",entities:["Vietnam Banking"],entityRoles:[],
      sourceKind:"broker_research",publisher:"Synthetic TCBS-like broker",sourceChannel:"broker_website",
      acquisitionChannel:"assistant_retrieved",contentRepresentation:"paraphrase",
      extractedText:"Synthetic assistant paraphrase of a broker's banking outlook; this is not verbatim publisher text."};
    const first=await plan(input),p=await prepare(input),src=sourceText(first);
    expect(src).toContain('content_representation: "paraphrase"');
    expect(src).toContain(input.extractedText);
    expect(src).not.toContain('content_representation: "verbatim_excerpt"');
    expect(generatedHeader(src)).not.toMatch(/Selected user-supplied|User-supplied original|source_type: primary/);
    expect(p.previews.map((x:any)=>x.kind)).toEqual(["source_intake"]);
    expect(p.qualityIssues).toEqual(expect.arrayContaining(["classification_primary_subject_unresolved","industry_hub_unresolved","primary_theme_not_resolved"]));
    expect(first.sourceCapture.originalSourceVerified).toBe(false);
  });

  it("acquisition and representation do not split identity; stale declarations cannot reuse authorization",async()=>{
    const input={...own("binding"),acquisitionChannel:"assistant_retrieved"};
    const first=await plan(input),p=await prepare(input);
    for(const change of [{acquisitionChannel:"user_submitted"},{contentRepresentation:"paraphrase"}]){
      const changed={...input,...change};expect((await plan(changed)).planId).toBe(first.planId);
      const refused=await safe.client.callTool({name:"apply_canonical_writeback",arguments:{input:changed,planId:p.planId,authorizations:authorizations(p)}});
      expect(refused.isError).toBe(true);
      for(const s of p.steps)expect(fs.existsSync(path.join(vault,s.path))).toBe(false);
    }
    expect((await apply(input,p)).status).toBe("saved_verified");
  });

  it("saved capture and receipt stay exact when the next declaration conflicts",async()=>{
    const input={...own("immutable"),sourceUrl:null,eventDate:null,publicationDate:null,acquisitionChannel:"assistant_retrieved"};
    const feed={...input,researchReview:undefined,captureOnly:true},p=await prepare(feed);
    await apply(feed,p);const before=disk(p.steps[0].path);
    const {status}=await import("../safe-edit/engine");
    const receipt=status(p.previews[0].operationId,editAccess.label);
    for(const change of [{acquisitionChannel:"connected_provider"},{contentRepresentation:"paraphrase"}]){
      const held=await prepare({...input,...change});
      expect(held.planId).toBe(p.planId);
      expect(held.previews).toEqual([]);
      expect(held.steps.map((s:any)=>s.state)).toEqual(["verified_existing","hold_quality_gate"]);
      expect(held.qualityIssues.some((x:string)=>x.endsWith("conflict_correction_required"))).toBe(true);
    }
    expect(disk(p.steps[0].path)).toBe(before);
    expect(status(p.previews[0].operationId,editAccess.label)).toEqual(receipt);
    expect((await apply(input,await prepare(input))).status).toBe("saved_verified");
  });

  it("invalid enum cannot upgrade provenance in either MCP schema or a direct planner call",async()=>{
    const input=own("invalid");
    for(const field of ["acquisitionChannel","contentRepresentation","originalDocumentAccess"]){
      for(const [client,name] of [[research.client,"plan_investment_writeback"],[safe.client,"prepare_canonical_writeback"]] as const){
        const refused=await client.callTool({name,arguments:{...input,[field]:"verified_primary"}});
        expect(refused.isError).toBe(true);
      }
      const {planInvestmentWriteback}=await import("../vault/investment-writeback-router");
      expect(()=>planInvestmentWriteback({...input,[field]:"verified_primary"} as never)).toThrow("Invalid "+field);
    }
  });

  it("PR194 selected Source/Review replay needs real receipt binding, never mere file existence",async()=>{
    const {default:fixture}=await import("./p0-pr194.fixture.json");
    const {preview,apply:write,status}=await import("../safe-edit/engine");
    const {db}=await import("../db");
    // Exact files/index alone are deliberately insufficient for the exception.
    for(const note of fixture.notes)await seed(note.path,note.content);
    const unreceipted=await prepare(fixture.input);
    expect(unreceipted.previews).toEqual([]);
    expect(unreceipted.workflowStatus).toBe("hold_research_quality");
    expect(unreceipted.qualityIssues).toContain("source_acquisition_unknown");
    for(const note of fixture.notes){
      fs.unlinkSync(path.join(vault,note.path));(await import("../vault/indexer")).reindexPath(note.path);
      // A prior M5.3 preview for the same bytes is not the durable M5.4 receipt.
      const kind=note.path.startsWith("00_Inbox/")?"source_intake":"canonical_review";
      const hashOnlyId="ICW-"+sha([kind,note.path,note.sha256].join("\n")).slice(0,32);
      expect(hashOnlyId).not.toBe(note.operationId);
      preview({operationId:hashOnlyId,path:note.path,reason:"Abandoned synthetic M5.3 preview",
        change:{kind:"create",content:note.content}},editAccess.label);
      const p=preview({operationId:note.operationId,path:note.path,reason:"Pinned PR194 synthetic fixture",
        change:{kind:"create",content:note.content}},editAccess.label);
      expect(p.afterHash).toBe(note.sha256);
      write({operationId:note.operationId,previewToken:p.previewToken,expectedHash:p.beforeHash},editAccess.label);
    }
    const p=await prepare(fixture.input);
    expect(p.steps.map((s:any)=>s.expectedSha256)).toEqual(fixture.notes.map(x=>x.sha256));
    expect(p.steps.map((s:any)=>s.receiptKey)).toEqual(fixture.notes.map(x=>x.operationId));
    expect(p.previews).toEqual([]);
    expect((await apply(fixture.input,p))).toMatchObject({status:"saved_verified",receipts:[]});
    const row=fixture.notes[1],receipt=status(row.operationId,editAccess.label).receipt;
    db().prepare("UPDATE safe_edit_operations SET receipt=? WHERE id=?").run(JSON.stringify({...receipt,afterHash:"0".repeat(64)}),row.operationId);
    expect((await prepare(fixture.input)).workflowStatus).toBe("hold_research_quality");
    db().prepare("UPDATE safe_edit_operations SET receipt=? WHERE id=?").run(JSON.stringify(receipt),row.operationId);
    const changed=await prepare({...fixture.input,researchReview:{...fixture.input.researchReview,mechanismTh:"เปลี่ยนข้อวิเคราะห์จริง"}});
    expect(changed.steps[1].state).toBe("hold_conflict");
    for(const note of fixture.notes)expect(sha(disk(note.path))).toBe(note.sha256);
  });

  it("retains protected bytes and truthful source-only status",()=>{
    expect(protectedPaths.map(p=>sha(disk(p)))).toEqual(protectedBefore);
  });
});
