/**
 * M5.3: deterministic, add-only Safe Edit recipe for a completed research item.
 * This is NOT a writer. The authenticated Safe Edit tools must preview and
 * apply each proposed operation, followed by a fresh readback/search check.
 */
import { createHash } from "node:crypto";
import { db } from "../db";
import { splitFrontmatter } from "./markdown";
import { readNote } from "./notes";
import { resolveNotePath, withVaultFile } from "./paths";
import { searchVault } from "./queries";
import type { WritebackInput, WritebackPlan } from "./investment-writeback-router";
import {renderThaiResearchM55,validateResearchM55} from "./research-quality-m55";
import { z } from "zod";
import { exclusionRanges, selectedWriteback } from "../research-minimization";

// Shared canonical contract. Keep the existing field order and validation:
// the serialized selected input is part of already-issued operation IDs.
export const acquisitionChannels = ["user_submitted","assistant_retrieved","connected_provider","historical_archive","unknown"] as const;
export const contentRepresentations = ["verbatim_text","verbatim_excerpt","transcription","paraphrase","unknown"] as const;
export const originalDocumentAccesses = ["full_original","excerpt_only","text_transcription","not_obtained"] as const;

const nonempty = z.string().min(1);
const canonicalBaseSchema = z.object({
  domain: z.enum(["company", "industry", "macro", "asset"]),
  entities: z.array(z.string().min(1).max(120)).min(1).max(6),
  topic: nonempty.max(250),
  inputFormat: z.enum(["text", "screenshot", "pdf", "mixed"]),
  sourceKind: z.enum(["broker_research", "issuer_release", "regulatory_filing", "news_media",
    "user_commentary", "archived_chat", "social_repost", "industry_research", "official_macro", "unknown"]),
  excludedRanges: exclusionRanges.optional(),
  extractedText: nonempty.max(12000),
  sourceChat: nonempty.max(120),
  existingIntakeId:z.string().regex(/^IN-[A-F0-9]{16}$/).optional(),
  completedAnalysis: nonempty.max(30000).optional(),
  researchReview: z.object({
    headlineTh:nonempty.max(500),translationTh:z.string().max(30000).optional(),
    whatChangedTh:nonempty.max(6000),mechanismTh:nonempty.max(6000),
    thesisImplicationTh:nonempty.max(6000),counterEvidenceTh:nonempty.max(6000),
    requiredEvidenceTh:nonempty.max(6000)
  }).strict().optional(),
  sourceChannel:z.string().max(80).optional(),
  attributedOrigin:z.string().max(160).optional(),
  originalDocumentAccess:z.enum(originalDocumentAccesses).optional(),
  acquisitionChannel:z.enum(acquisitionChannels).optional().describe("How the selected text was acquired; omission is unknown, never inferred from publisher or genre. Declared, not verified."),
  contentRepresentation:z.enum(contentRepresentations).optional().describe("Representation of selected text, separate from document access; paraphrase is not a verbatim publisher extract. Declared, not certified."),
  captureOnly: z.boolean().optional(),
  sourceLanguage: z.string().max(35).nullable().optional(),
  sourceUrl: z.string().max(1000).nullable().optional(),
  publisher: z.string().max(160).nullable().optional(),
  eventDate: z.string().nullable().optional(),
  publicationDate: z.string().nullable().optional(),
  rawAttachmentPath: z.string().max(600).nullable().optional(),
  rawAttachmentSha256: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional(),
  rawAttachmentContentType: z.enum(["image/jpeg", "image/png", "image/webp", "application/pdf"]).nullable().optional(),
  focus: z.enum(["earnings", "broker", "tam", "macro", "thesis", "general"]).optional(),
  claim: z.object({metric: nonempty.max(140), period: nonempty.max(120), statement: z.string().min(8).max(2500),
    value: z.string().max(150).optional(), unit: z.string().max(80).optional()}).optional(),
  contentTypes: z.array(z.enum(["reported_fact", "earnings", "guidance", "industry_data", "macro_data",
    "policy", "broker_rating", "broker_price_target", "broker_estimate", "analyst_opinion",
    "market_commentary", "portfolio_snapshot", "other"])).max(12).optional(),
  entityRoles: z.array(z.object({entity: nonempty.max(120),
    role: z.enum(["primary_subject", "covered_company", "supplier", "customer", "competitor", "mentioned"])})).max(12).optional(),
  themes: z.array(nonempty.max(120)).max(12).optional(),
  brokerUpdate: z.object({
    bank: nonempty.max(120), reportDate: z.string().max(10).optional(),
    priorBank: z.string().max(120).optional(), priorReportDate: z.string().max(10).optional(),
    rating: z.string().max(80).optional(), priorRating: z.string().max(80).optional(),
    targetPrice: z.string().max(80).optional(), priorTargetPrice: z.string().max(80).optional(),
    currency: z.string().max(20).optional(), priorCurrency: z.string().max(20).optional(),
    targetHorizon: z.string().max(80).optional(), priorTargetHorizon: z.string().max(80).optional(),
    estimateChanges: z.array(z.object({metric: nonempty.max(120),period: nonempty.max(120),
      oldValue:z.string().max(80),newValue:z.string().max(80),unit:z.string().max(60)})).max(12).optional(),
  }).optional(),
}).strict();
export const canonicalInputShape = canonicalBaseSchema.shape;
export const canonicalInputSchema = canonicalBaseSchema.superRefine((v,ctx)=>{
  if(v.captureOnly===true && (v.completedAnalysis!==undefined||v.researchReview!==undefined))
    ctx.addIssue({code:"custom",message:"Feed Only cannot include analysis or researchReview"});
  if(v.captureOnly!==true && !v.completedAnalysis&&!v.researchReview)
    ctx.addIssue({code:"custom",message:"Completed analysis or typed researchReview is required outside Feed Only"});
});

const sha=(s:string)=>createHash("sha256").update(s,"utf8").digest("hex");
export function canonicalInputBinding(input:unknown):string {
  return sha(JSON.stringify(selectedWriteback(canonicalInputSchema.parse(input))));
}
export function resumeReviewOperationKey(recipeKey:string,binding:string,createReceipt:string,sourceHash:string):string {
  return "ICW-"+sha(JSON.stringify(["same-intake-resume-v2",recipeKey,binding,createReceipt,sourceHash])).slice(0,32);
}
const yaml=(s:string|null|undefined)=>s==null?"null":JSON.stringify(s);
const unique=<T>(items:T[])=>[...new Set(items)];
const wiki=(path:string)=>`[[${path.slice(0,-3)}]]`;
function safeSubject(s:string){
  return s.normalize("NFC").replace(/[^\p{L}\p{N} ._-]/gu," ")
    .replace(/\s+/g," ").replace(/^\.+|\.+$/g,"").trim().slice(0,66)||"Cross Theme";
}
function originalFence(original:string){
  const max=Math.max(2,...[...(original.match(/`+/g)??[])].map(x=>x.length));
  const fence="`".repeat(max+1);
  return `${fence}text\n${original}${original.endsWith("\n")?"":"\n"}${fence}\n`;
}
export interface CanonicalSafeEditStep {
  kind:"source_intake"|"canonical_review";
  path:string;
  expectedSha256:string;
  receiptKey:string;
  state:"needs_create"|"verified_existing"|"hold_conflict"|"hold_event_review"|"hold_index_repair"|"hold_quality_gate";
  readbackVerified:boolean;
  indexed:boolean;
  searchable:boolean;
  safeEditRequest:{
    operationId:string;path:string;reason:string;
    change:{kind:"create";content:string};
  }|null;
}
export interface CanonicalSafeEditWorkflow {
  version:"M5.3-recipe";
  status:"pending_safe_edit"|"saved_verified"|"pending_source_capture"|
    "source_saved_analysis_pending"|"hold_source_event_review"|
    "hold_conflict_or_index"|"hold_research_quality";
  sourceChat:string;
  steps:CanonicalSafeEditStep[];
  readyForNextNews:boolean;
  analysisComplete:boolean;
  writesPerformedByPlanner:false;
  protectedNotesTouched:false;
  sourcePreservation:"text_input"|"text_only_binary_not_verified"|"text_plus_verified_user_attachment";
  perDeviceSync:"unverified";
  instructions:string[];
  qualityIssues:string[];
}

function inspect(path:string,content:string,tag:string){
  const indexed=Boolean(db().prepare("SELECT 1 FROM notes WHERE path=? LIMIT 1").get(path));
  const fts=Boolean(db().prepare("SELECT 1 FROM notes_fts WHERE path=? LIMIT 1").get(path));
  let existing:string|null=null;
  try {existing=readNote(path).content;}catch{/* Not written or cannot be read. */}
  const hashOK=existing!==null&&sha(existing)===sha(content);
  let searchable=false;
  if(indexed&&fts){
    try {searchable=searchVault(tag,{limit:50}).hits.some(x=>x.path===path);}catch{/* Fail closed. */}
  }
  return {exists:existing!==null,indexed:indexed&&fts,hashOK,searchable};
}
function toStep(kind:CanonicalSafeEditStep["kind"],path:string,content:string,tag:string,
  hold:boolean):CanonicalSafeEditStep{
  const check=inspect(path,content,tag),digest=sha(content);
  const state:CanonicalSafeEditStep["state"]=check.exists?
    !check.hashOK?"hold_conflict":!check.indexed||!check.searchable?"hold_index_repair":"verified_existing":
    hold?"hold_event_review":"needs_create";
  // Operation IDs are deterministic across model retries but never reused for
  // changed content. A changed existing note is a conflict, not an overwrite.
  const operationId="ICW-"+sha([kind,path,digest].join("\n")).slice(0,32);
  return {kind,path,expectedSha256:digest,receiptKey:operationId,state,
    readbackVerified:check.hashOK,indexed:check.indexed,searchable:check.searchable,
    safeEditRequest:state==="needs_create"?{operationId,path,
      reason:"M5.3 attributed investment source/review: add-only; no Thesis, Evidence Register, Portfolio or automatic Company Timeline edits",
      change:{kind:"create",content}}:null};
}

// Older canonical creates used the path and exact rendered digest as the ID.
function legacyCreateReceipt(step: CanonicalSafeEditStep, allowBoundId = false): "absent" | "verified" | "conflict" {
  // SQL/JSON lookup failure is conflicting evidence, never proof of absence.
  try {
  const journal = db();
  if (!journal.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='safe_edit_operations'").get())
    return "absent";
  const columns = `SELECT status, after_hash, receipt, id, json_extract(payload,'$.path') AS path,
    json_extract(payload,'$.change.kind') AS kind FROM safe_edit_operations`;
  // A leftover hash-only preview must not shadow an actual written M5.4
  // input-bound receipt. Keep the historical strict lookup unchanged below.
  const row = (allowBoundId ? journal.prepare(`${columns}
    WHERE status='written' AND after_hash=? AND json_extract(payload,'$.path')=?
    AND json_extract(payload,'$.change.kind')='create' ORDER BY rowid DESC LIMIT 1`)
    .get(step.expectedSha256,step.path) : journal.prepare(`SELECT status, after_hash, receipt, id, json_extract(payload,'$.path') AS path,
    json_extract(payload,'$.change.kind') AS kind
    FROM safe_edit_operations WHERE id=? OR (json_extract(payload,'$.path')=?
    AND json_extract(payload,'$.change.kind')='create' AND status='written')
    ORDER BY (id=?) DESC LIMIT 1`).get(step.receiptKey,step.path,step.receiptKey)) as
    {status:string;after_hash:string;receipt:string|null;id:string;path:string;kind:string} | undefined;
  if (!row) return "absent";
    const r = JSON.parse(row.receipt ?? "null");
    if (row.status === "written" && row.kind === "create" && (allowBoundId || row.id === step.receiptKey) && row.path === step.path &&
        row.after_hash === step.expectedSha256 && r?.operationId === row.id && r.path === row.path &&
        r.beforeHash === sha("") && r.afterHash === row.after_hash && r.write === "written" && r.readback === "verified" && r.reindex === "verified")
      return "verified";
  } catch { /* Unreadable journal or receipt cannot prove a previous write. */ }
  return "conflict";
}

// Internal witness: never serialized as caller-supplied plan authority.
const resumeCreateReceipts=new WeakMap<CanonicalSafeEditStep,string>();
const completedResumeReviewReceipts=new WeakMap<CanonicalSafeEditStep,string>();
export function boundResumeSourceCreateReceipt(step:CanonicalSafeEditStep):string|undefined {
  return resumeCreateReceipts.get(step);
}
export function boundCompletedResumeReviewReceipt(step:CanonicalSafeEditStep):string|undefined {
  return completedResumeReviewReceipts.get(step);
}
// Inspect every completed pair, regardless of the caller's identity mode.
// A marked create is a durable distinction from an older unmarked replay,
// never permission to create another Review. Multiple markers are ambiguous.
// Find by path independently of after_hash: a damaged hash must not hide a
// known marked operation behind the historical compatibility branch.
function markedCompletedReview(step:CanonicalSafeEditStep):{id:string;actor:string}|"conflict"|undefined {
  const journal=db();
  if(!journal.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='safe_edit_operations'").get())
    return undefined;
  const rows=journal.prepare(`SELECT id,actor FROM safe_edit_operations
    WHERE status IN ('written','writing') AND json_extract(payload,'$.path')=?
    AND json_extract(payload,'$.change.kind')='create'
    AND json_extract(payload,'$.canonicalResumeRequired')=1 LIMIT 2`)
    .all(step.path) as {id:string;actor:string}[];
  return rows.length>1?"conflict":rows[0];
}
// Classify the dated explicit TEXT continuation independently of match count:
// zero matches from an incomplete scan are not evidence that a Review is new.
export function requiresDatedSourceResume(plan:WritebackPlan):boolean {
  return plan.inputFormat==="text" && plan.sourceIdentity.mode==="explicit_existing" &&
    plan.sourceEventReview.status!=="insufficient_identity";
}
function physicalSourceMatches(step:CanonicalSafeEditStep,content:string):boolean {
  try {
    const expected=Buffer.from(content,"utf8");
    return withVaultFile(resolveNotePath(step.path),({stat,read})=>{
      if(stat.nlink!==1 || stat.size!==expected.length)return false;
      const bytes=read();
      return bytes.equals(expected) && !bytes.includes(0) &&
        createHash("sha256").update(bytes).digest("hex")===step.expectedSha256 &&
        new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes)===content;
    });
  }catch{return false;}
}

// A missing Review can resume only from a real actor-bound create of the
// exact server-rendered Source. A caller's intake ID, file or claimed receipt
// is not authority. Keep legacy completed-replay handling separate.
function actorBoundSourceCreate(step:CanonicalSafeEditStep,content:string,actor:string):string|undefined {
  const journal=db();
  if (!journal.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='safe_edit_operations'").get())
    return undefined;
  const rows=journal.prepare(`SELECT id,actor,payload,before_text,after_text,before_hash,after_hash,receipt
    FROM safe_edit_operations WHERE status='written' AND actor=? AND after_hash=?
    AND json_extract(payload,'$.path')=? AND json_extract(payload,'$.change.kind')='create'
    ORDER BY rowid DESC LIMIT 2`).all(actor,step.expectedSha256,step.path) as
    {id:string;actor:string;payload:string;before_text:string;after_text:string;before_hash:string;after_hash:string;receipt:string|null}[];
  if(rows.length!==1)return undefined;
  const row=rows[0];
  try {
    const request=JSON.parse(row.payload);
    const receipt=JSON.parse(row.receipt??"null");
    const valid=/^ICW-[a-f0-9]{32}$/.test(row.id) && row.actor===actor &&
      request.operationId===row.id && request.path===step.path && request.change?.kind==="create" &&
      request.change.content===content && row.before_text==="" && row.before_hash===sha("") &&
      row.after_text===content && row.after_hash===step.expectedSha256 && sha(content)===row.after_hash &&
      receipt?.operationId===row.id && receipt.path===step.path &&
      receipt.beforeHash===row.before_hash && receipt.afterHash===row.after_hash &&
      receipt.write==="written" && receipt.readback==="verified" && receipt.reindex==="verified";
    return valid?row.id:undefined;
  }catch{return undefined;}
}

export function buildCanonicalSafeEditWorkflow(
  input:WritebackInput,plan:WritebackPlan,actor?:string
):CanonicalSafeEditWorkflow{
  const analysis=input.completedAnalysis?.trim();
  const sourceChat=input.sourceChat?.trim();
  const captureOnly=input.captureOnly===true;
  if((!analysis&&!input.researchReview&&!captureOnly)||(analysis&&analysis.length>30000)||!sourceChat||sourceChat.length>120)
    throw Error("M5.3 requires sourceChat and either captureOnly or completedAnalysis before a Safe Edit recipe");
  const rawPath=plan.routes.find(x=>x.kind==="raw_input")?.path;
  if(!rawPath)throw Error("A deterministic source path is required");
  // Stable from explicit caller scope, not from mutable index/search results.
  const subject=input.researchReview?plan.routingV2.preferredReviewSubject:plan.domain==="industry"?input.themes?.[0]??"Cross Theme":
    plan.domain==="company"&&input.entities.length===1?input.entities[0]:
    plan.domain==="macro"?input.entities[0]:
    plan.domain==="asset"?"Asset Research":"Cross Theme";
  // M5.5 typed contracts route by the resolved *primary* subject role, not
  // by the count of incidental company mentions. Preserve the legacy freeform
  // path algorithm for compatibility with already-issued historical receipts.
  const folder=plan.domain==="macro"?"10_Knowledge/Macro and Markets":
    plan.domain==="company"&&(input.researchReview?
      plan.routingV2.reviewScope==="company":input.entities.length===1)?"10_Knowledge/Company Research":
      "10_Knowledge/Industry and Concepts";
  const reviewPath=`${folder}/Investment Review - ${safeSubject(subject)} - ${plan.planId}.md`;
  const tag="InvestmentIntake"+plan.planId.slice(3);
  const event=plan.chronology.eventDate,published=plan.chronology.publicationDate;
  const attachment=plan.sourceCapture.attachmentVerified?"hash_readback_verified_user_bytes":"not_verified";
  // RQ-2 FIX A, adapted to PR194: missing acquisition is honestly unknown for
  // new captures. Neither genre, URL nor prose in sourceChat establishes origin.
  const acquisition=input.acquisitionChannel??"unknown";
  const representation=input.contentRepresentation??"unknown";
  const coverage=input.originalDocumentAccess??"not_obtained";
  const userSubmitted=acquisition==="user_submitted";
  const provenanceBasis=input.acquisitionChannel===undefined?"acquisition_not_declared":"caller_declared_not_independently_verified";
  const proposedSourceContent=[
    "---","type: investment_source_intake",`source_type: ${userSubmitted?"user_supplied":"attributed"}`,
    "verification: not_reverified",`status: ${userSubmitted?"user_input":"attributed_source"}_not_publisher_verified`,
    `acquisition_channel: ${yaml(acquisition)}`,`document_coverage: ${yaml(coverage)}`,
    `content_representation: ${yaml(representation)}`,
    `provenance_basis: ${provenanceBasis}`,
    `intake_id: ${yaml(plan.planId)}`,`source_chat: ${yaml(sourceChat)}`,
    `source_kind: ${yaml(plan.sourceKind)}`,`input_format: ${yaml(plan.inputFormat)}`,
    `source_language: ${yaml(plan.sourceLanguage)}`,`attributed_publisher: ${yaml(input.publisher)}`,
    `source_url: ${yaml(input.sourceUrl)}`,`event_date: ${yaml(event)}`,
    `published_at: ${yaml(published)}`,`attachment_status: ${yaml(attachment)}`,
    `attachment_path: ${yaml(plan.sourceCapture.rawAttachmentPath)}`,
    `selected_text_sha256: ${plan.sourceCapture.selectedTextSha256}`,
    `verified_original_byte_sha256: ${yaml(plan.sourceCapture.verifiedOriginalByteSha256)}`,
    `source_text_sha256: ${sha(input.extractedText)}`,"---","",
    `# Attributed ${userSubmitted?"User ":""}Source — ${plan.planId}`,"",
    `Source token: ${tag}`,"",
    "## Acquisition and coverage","",
    `- Acquisition channel: ${acquisition} (${input.acquisitionChannel===undefined?"not declared":"caller-declared, not independently verified"})`,
    `- Document coverage: ${coverage}; selected text representation: ${representation}`,
    "- Access, representation and publisher attribution are separate declarations. A URL or primary-source genre does not verify any of them.","",
    "## Preserved source text","",
    originalFence(input.extractedText),
    "## Evidence boundary","",
    "The text hashes identify the selected captured text, not an original publisher file. Paraphrase and transcription are not authenticated originals. Persistence requires a separate actual write receipt; acquisition, publisher authenticity and claim truth remain unverified.",""
  ].join("\n");
  // M5.6: a proven prior Source receipt is immutable. Do not regenerate it
  // with today's publisher label, sourceChat or classification and then call
  // the changed whole-note hash a conflict; link its exact readback bytes.
  let sourceContent=proposedSourceContent;
  let capturedAcquisition:string=acquisition;
  const provenanceIssues:string[]=[];
  if(plan.sourceIdentity.existingSourcePath){
    if(plan.sourceIdentity.existingSourcePath!==rawPath)throw Error("M56_SOURCE_PATH_MISMATCH");
    sourceContent=readNote(rawPath).content;
    if(sha(sourceContent)!==plan.sourceIdentity.existingSourceSha256)
      throw Error("M56_SOURCE_CHANGED_DURING_PLAN");
    const fm=splitFrontmatter(sourceContent).data;
    capturedAcquisition=typeof fm.acquisition_channel==="string"?fm.acquisition_channel:"unknown";
    // A legacy user_supplied label was produced by the faulty renderer. It is
    // not evidence that the channel was user_submitted. An explicit matching
    // declaration may support a new Review; an incompatible one needs correction.
    if(input.acquisitionChannel!==undefined && (
      (typeof fm.acquisition_channel==="string" && fm.acquisition_channel!=="unknown" && fm.acquisition_channel!==acquisition) ||
      (fm.acquisition_channel===undefined && fm.source_type==="user_supplied" && acquisition!=="user_submitted")
    )) provenanceIssues.push("existing_source_acquisition_conflict_correction_required");
    if(input.contentRepresentation!==undefined && typeof fm.content_representation==="string" &&
      fm.content_representation!=="unknown" && fm.content_representation!==representation)
      provenanceIssues.push("existing_source_representation_conflict_correction_required");
  }
  const companyLinks=plan.routingV2.companyHubs.map(x=>`- ${wiki(x.path)} — ${x.role??"mentioned"}, caller-declared`);
  const themeLinks=plan.routingV2.industryHubs.map(x=>`- ${wiki(x.path)} — existing industry context`);
  const qualityIssues=input.researchReview?validateResearchM55({
    domain:plan.domain,subject,contentTypes:input.contentTypes??[],
    resolvedSubjectPath:plan.routingV2.reviewScope==="industry"?plan.routingV2.industryHubs[0]?.path:
      plan.routingV2.reviewScope==="company"?plan.routingV2.companyHubs[0]?.path:undefined,
    companyHubPaths:plan.routingV2.companyHubs.map(x=>x.path),
    industryHubPaths:plan.routingV2.industryHubs.map(x=>x.path),
    sourceChannel:input.sourceChannel??"",
    attributedOrigin:input.attributedOrigin,
    originalDocumentAccess:input.originalDocumentAccess,sourceLanguage:plan.sourceLanguage
  },input.researchReview):[];
  const broker=input.brokerUpdate;
  const brokerLines=broker?[
    "## Attributed broker version (not independently verified)","",
    `- Bank: ${broker.bank}; report: ${broker.reportDate??"unknown"}; prior bank: ${broker.priorBank??"unknown"}; prior report: ${broker.priorReportDate??"unknown"}`,
    `- Rating: ${broker.priorRating??"unknown"} → ${broker.rating??"unknown"}`,
    `- PT: ${broker.priorTargetPrice??"unknown"} ${broker.priorCurrency??""} → ${broker.targetPrice??"unknown"} ${broker.currency??""}; version classification: ${plan.routingV2.brokerRevision.status}`,
    ...plan.routingV2.brokerRevision.estimateRows.map(row=>
      `- ${row.metric} ${row.period}: ${row.oldValue} → ${row.newValue} ${row.unit} (attributed vintages)`),
    ""
  ]:[];
  const sourceProvenanceLine = `- Selected source record: ${wiki(rawPath)}`;
  const renderReview=(includeProvenance:boolean)=>[
    "---","type: investment_research_review","source_type: chatgpt_analysis",
    "verification: not_reverified","status: analyst_review_not_user_endorsed",
    `intake_id: ${yaml(plan.planId)}`,`source_chat: ${yaml(sourceChat)}`,
    `source_kind: ${yaml(plan.sourceKind)}`,`attributed_publisher: ${yaml(input.publisher)}`,
    ...(includeProvenance && (input.acquisitionChannel!==undefined || input.contentRepresentation!==undefined)?[
      `acquisition_channel: ${yaml(acquisition)}`,`document_coverage: ${yaml(coverage)}`,
      `content_representation: ${yaml(representation)}`,
      `captured_source_acquisition_channel: ${yaml(capturedAcquisition)}`,
      `provenance_basis: ${provenanceBasis}`
    ]:[]),
    ...(input.researchReview?[
      `source_channel: ${yaml(input.sourceChannel??plan.sourceKind)}`,
      `attributed_origin: ${yaml(input.attributedOrigin??input.publisher)}`,
      `original_document_access: ${yaml(input.originalDocumentAccess??"not_obtained")}`
    ]:[]),
    `event_date: ${yaml(event)}`,`published_at: ${yaml(published)}`,
    `review_scope: ${yaml(plan.routingV2.reviewScope)}`,
    `content_types: ${JSON.stringify(unique(input.contentTypes??[]))}`,
    ...(input.researchReview?[
      `company_hubs: ${JSON.stringify(plan.routingV2.companyHubs.map(x=>x.path))}`,
      `industry_hubs: ${JSON.stringify(plan.routingV2.industryHubs.map(x=>x.path))}`
    ]:[]),
    `original_source_path: ${yaml(rawPath)}`,"---","",
    `# Investment Review — ${safeSubject(subject)} — ${plan.planId}`,"",
    `Source token: ${tag}`,"",
    "## Source provenance","",
    sourceProvenanceLine,
    `- Original publication/source authentication: not verified by this workflow`,
    `- Event date: ${event??"unknown"}; publication date: ${published??"unknown"}`,
    "","## Research analysis (AI interpretation; not approved Thesis)","",
    input.researchReview?renderThaiResearchM55(input.researchReview):analysis??"Analysis pending.","",
    ...brokerLines,
    "## Canonical knowledge links","",
    ...companyLinks,...themeLinks,
    ...(companyLinks.length||themeLinks.length?[]:["- No existing Company/Industry Hub was resolved; owner review of entity mapping required."]),
    "","## Ingestion safety","",
    "- Linked companies are not independent new events or verified customer/supplier relationships.",
    "- This note does not change Current Thesis, Evidence Register, Portfolio or Company Evolution Timeline.",
    "- Duplicate, pricing, market expectation and broker versions still require original-source adjudication.",""
  ].join("\n");
  const reviewContent=renderReview(true),legacyReviewContent=renderReview(false);
  const sourceStep=toStep("source_intake",rawPath,sourceContent,tag,false);
  const sameEvent=plan.sourceEventReview.status==="possible_same_source_event_candidates";
  const datedResume=!captureOnly && requiresDatedSourceResume(plan);
  // The ordinary reader decodes with replacement; a decoded hash cannot
  // establish the physical Source bytes for this receipt-backed admission.
  if(datedResume && sourceStep.state==="verified_existing" && !physicalSourceMatches(sourceStep,sourceContent)){
    sourceStep.state="hold_conflict";
    sourceStep.readbackVerified=false;
  }
  // Completion evidence is required for dated TEXT pairs regardless of
  // identity resolution. Keep explicit-only write admission unchanged.
  const datedCompletion=!captureOnly && plan.inputFormat==="text" &&
    plan.sourceEventReview.status!=="insufficient_identity";
  // Source-create evidence and permission to create a Review are distinct.
  // The same verified create must remain identifiable after the new Review
  // is indexed as a second event candidate. This is NOT an admission waiver.
  const eligibleSourceIdentity=datedResume && typeof actor==="string" && actor.length>0 &&
    !plan.sourceCapture.attachmentVerified && !plan.sourceCapture.rawAttachmentPath &&
    !plan.sourceCapture.verifiedOriginalByteSha256 &&
    input.existingIntakeId===plan.planId && plan.sourceIdentity.mode==="explicit_existing" &&
    plan.sourceIdentity.existingSourcePath===rawPath && plan.sourceIdentity.existingSourceSha256===sourceStep.expectedSha256 &&
    sourceStep.state==="verified_existing" && sourceContent===proposedSourceContent;
  let createReceipt:string|undefined;
  try{
    createReceipt=eligibleSourceIdentity && actor?actorBoundSourceCreate(sourceStep,sourceContent,actor):undefined;
  }catch{
    // A malformed payload can fail SQL before JSON receipt validation.
    // Return a blocked recipe, not an exception from Prepare, and never
    // substitute a generic operation or authorize a Review on this evidence.
    sourceStep.state="hold_conflict";
    sourceStep.safeEditRequest=null;
    provenanceIssues.push("same_intake_source_create_verification_unavailable");
  }
  if(createReceipt)resumeCreateReceipts.set(sourceStep,createReceipt);
  // Keep the previously accepted admission conditions intact: a verified
  // Source create alone cannot waive incomplete scans or other candidates.
  const ownSourceOnly=Boolean(createReceipt) && sameEvent &&
    plan.sourceEventReview.scanTruncated===false && plan.sourceEventReview.scanIncomplete===false &&
    plan.sourceEventReview.candidatePaths.length===1 && plan.sourceEventReview.candidatePaths[0]===rawPath;
  const hasSourceMatch=((sameEvent||datedResume)&&!ownSourceOnly)||plan.exactClaimReview.classification==="duplicate_candidate";
  // A previously imported generic review with the same intake ID must be
  // reconciled before adding a second canonically located review.
  const legacy=plan.routes.find(x=>x.kind==="research_review")?.path;
  const otherCanonical=db().prepare(`SELECT path FROM notes WHERE json_valid(frontmatter)=1
    AND json_extract(frontmatter,'$.intake_id')=? AND path<>? AND path<>? LIMIT 1`)
    .get(plan.planId,rawPath,reviewPath) as {path:string}|undefined;
  const legacyConflict=Boolean(legacy&&legacy!==reviewPath&&
    db().prepare("SELECT 1 FROM notes WHERE path=? LIMIT 1").get(legacy))||Boolean(otherCanonical);
  let reviewStep=captureOnly?null:toStep("canonical_review",reviewPath,reviewContent,tag,hasSourceMatch||legacyConflict);
  // New declarations never rewrite a completed historical Review. Only an
  // exact old rendering AND independently persisted create receipts may reuse
  // those bytes. M5.4 IDs can be bound to the selected input, not just the hash.
  if(plan.sourceIdentity.existingSourcePath && sourceStep.state==="verified_existing" &&
    reviewStep?.state==="hold_conflict" && legacyCreateReceipt(sourceStep,true)==="verified"){
    const historical=toStep("canonical_review",reviewPath,legacyReviewContent,tag,true);
    if(historical.state==="verified_existing" && legacyCreateReceipt(historical,true)==="verified")
      reviewStep=historical;
  }
  if (plan.sourceIdentity.existingSourcePath &&
      !Object.hasOwn(splitFrontmatter(sourceContent).data,"selected_text_sha256")) {
    const sourceReceipt = legacyCreateReceipt(sourceStep);
    if (sourceReceipt === "conflict") {
      sourceStep.state = "hold_conflict";
      if (reviewStep) {reviewStep.state = "hold_conflict";reviewStep.safeEditRequest = null;}
    } else if (sourceReceipt === "verified" && sourceStep.state === "verified_existing" && reviewStep?.state === "hold_conflict") {
      // Only the server-generated provenance line differed in that renderer.
      // Retain every byte of the freshly rendered analysis, metadata and links.
      const legacyContent = legacyReviewContent.replace("\n" + sourceProvenanceLine + "\n",
        `\n- Exact user-supplied source: ${wiki(rawPath)}\n`);
      const historical = toStep("canonical_review",reviewPath,legacyContent,tag,true);
      if (historical.readbackVerified && legacyCreateReceipt(historical) === "verified")
        reviewStep = historical;
    }
  }
  // An omitted field on a receipt-backed completed replay is not new capture
  // or reclassification. Never use file existence alone to grant this exception.
  const completedPair=sourceStep.state==="verified_existing" && reviewStep?.state==="verified_existing";
  let completedReplay=false;
  // The same completion invariant runs for every planner caller before a
  // saved_verified result, not just authenticated explicit Apply. Resolve
  // marked receipt lineage independently of current event match count and
  // independently of whether the caller supplied an existingIntakeId.
  if(completedPair && reviewStep){
    let valid=false;
    let issue="same_intake_completed_receipt_lineage_unverified";
    try{
      completedReplay=legacyCreateReceipt(sourceStep,true)==="verified" &&
        legacyCreateReceipt(reviewStep,true)==="verified";
      const marked=markedCompletedReview(reviewStep);
      if(marked==="conflict")valid=false;
      else if(!marked){
        // Absence of a marker does not establish historical completion.
        // Both positive create receipts are mandatory for a dated TEXT pair,
        // even when a linked caller omits the existing intake ID. Preserve
        // historical undated/non-TEXT compatibility outside this scope.
        valid=!datedCompletion || completedReplay;
      }else{
        const principal=actor??marked.actor;
        const existingMode=plan.sourceIdentity.mode==="explicit_existing" || plan.sourceIdentity.mode==="linked_existing";
        const exactSource=completedReplay && existingMode && plan.inputFormat==="text" &&
          plan.sourceEventReview.status!=="insufficient_identity" &&
          !plan.sourceCapture.attachmentVerified && !plan.sourceCapture.rawAttachmentPath &&
          !plan.sourceCapture.verifiedOriginalByteSha256 &&
          plan.sourceIdentity.existingSourcePath===rawPath &&
          plan.sourceIdentity.existingSourceSha256===sourceStep.expectedSha256 &&
          sourceContent===proposedSourceContent && physicalSourceMatches(sourceStep,sourceContent);
        const sourceCreate=exactSource && principal===marked.actor?
          actorBoundSourceCreate(sourceStep,sourceContent,principal):undefined;
        const reviewCreate=sourceCreate?actorBoundSourceCreate(reviewStep,reviewContent,principal):undefined;
        if(sourceCreate && reviewCreate===marked.id){
          // Normalize through the same canonical schema/selected input used
          // when issuing the original marked operation. A linked-only replay
          // may reconstruct the *server-resolved* explicit ID for proof, not
          // for admission, and may not alter any other bound field.
          const binding=canonicalInputBinding({...input,existingIntakeId:plan.planId});
          valid=marked.id===resumeReviewOperationKey(
            reviewStep.receiptKey,binding,sourceCreate,sourceStep.expectedSha256);
          if(valid){
            resumeCreateReceipts.set(sourceStep,sourceCreate);
            completedResumeReviewReceipts.set(reviewStep,marked.id);
            sourceStep.receiptKey=sourceCreate;
            reviewStep.receiptKey=marked.id;
          }else issue="same_intake_completed_receipt_binding_changed";
        }
      }
    }catch{/* Unavailable or malformed journal/binding evidence cannot certify completion. */}
    if(!valid){
      completedReplay=false;
      sourceStep.state="hold_conflict";
      sourceStep.safeEditRequest=null;
      provenanceIssues.push(issue);
    }
  }
  if(acquisition==="unknown" && !(input.acquisitionChannel===undefined && input.contentRepresentation===undefined && completedReplay))
    provenanceIssues.push("source_acquisition_unknown");
  qualityIssues.push(...provenanceIssues);
  // Preserve stronger conflict/index/event failures; provenance never masks them.
  if(reviewStep&&qualityIssues.length && ["needs_create","verified_existing"].includes(reviewStep.state)){
    reviewStep.state="hold_quality_gate";
    reviewStep.safeEditRequest=null;
  }
  const steps=reviewStep?[sourceStep,reviewStep]:[sourceStep];
  const saved=steps.every(x=>x.state==="verified_existing");
  const blocked=steps.some(x=>x.state==="hold_conflict"||x.state==="hold_index_repair");
  const reviewHeld=reviewStep?.state==="hold_event_review";
  const qualityHeld=reviewStep?.state==="hold_quality_gate";
  return {
    version:"M5.3-recipe",status:blocked?"hold_conflict_or_index":
      captureOnly?(saved?"source_saved_analysis_pending":"pending_source_capture"):
      qualityHeld?"hold_research_quality":
      saved?"saved_verified":
      reviewHeld?"hold_source_event_review":"pending_safe_edit",
    sourceChat,steps,readyForNextNews:saved&&!qualityHeld,analysisComplete:!captureOnly&&saved&&!qualityHeld,writesPerformedByPlanner:false,
    qualityIssues,
    protectedNotesTouched:false,
    sourcePreservation:plan.inputFormat==="text"?"text_input":
      plan.sourceCapture.attachmentVerified?"text_plus_verified_user_attachment":"text_only_binary_not_verified",
    perDeviceSync:"unverified",
    instructions:[
      "For each needs_create step, call the existing Safe Edit preview_edit tool with the exact safeEditRequest, then apply_edit using its token and beforeHash, in source-then-review order; never assume this read-only recipe wrote anything.",
      "For captureOnly, save and verify just the attributed raw Source. Return source_saved_analysis_pending, not a completed Research Review. Later retry the SAME source with completedAnalysis to create the linked review without duplicating the Source.",
      "After each apply, require receipt.write/readback/reindex all verified. Retry by re-running this planner and checking hashes; never overwrite a changed note.",
      "If hold_event_review, reconcile original economic event/source and old broker vintage before a new canonical review. Keep the selected Source independently traceable.",
      "Run this planner again after writes: only saved_verified and readyForNextNews=true prove server file/readback/search index for both required notes. For screenshot/PDF without a hash-verified attachment this is TEXT-ONLY preservation; per-device Obsidian Sync still unverified.",
      "Existing Company/Industry Hub links are bidirectional Obsidian backlinks; this workflow does not imply a material Company Timeline update or revise protected files."
    ]
  };
}
