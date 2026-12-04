/**
 * M5.4: one scoped Safe Edit handoff for a complete canonical intake.
 * Preview is read-only to the Vault. Apply uses the existing per-note Safe Edit
 * CAS journal, OAuth actor, lock, backup, sync pause, and SHA verification.
 * A pair is intentionally recoverable, not falsely advertised as atomic:
 * a failed review never rolls back or overwrites a successfully saved source.
 */
import { createHash } from "node:crypto";
import { exclusionRanges, selectedWriteback } from "../research-minimization";
import { z } from "zod";
import { planInvestmentWriteback, acquisitionChannels, contentRepresentations, originalDocumentAccesses } from "../vault/investment-writeback-router";
import { apply, preview, status, writtenOperationFor } from "../safe-edit/engine";
import { withPausedSync } from "../safe-edit/sync";
import { boundResumeSourceCreateReceipt, boundCompletedResumeReviewReceipt, requiresDatedSourceResume, type CanonicalSafeEditWorkflow, type CanonicalSafeEditStep } from "../vault/canonical-writeback-workflow";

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

export const canonicalAuthorizationSchema = z.object({
  operationId: z.string().regex(/^[A-Za-z0-9_-]{8,80}$/),
  previewToken: z.string().regex(/^[a-f0-9]{64}$/),
  expectedHash: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export const canonicalApplySchema = z.object({
  input: canonicalInputSchema,
  planId: z.string().regex(/^IN-[A-F0-9]{16}$/),
  authorizations: z.array(canonicalAuthorizationSchema).max(2),
}).strict();

function resumeReviewOperationKey(recipeKey:string,binding:string,createReceipt:string,sourceHash:string) {
  return "ICW-"+createHash("sha256").update(
    JSON.stringify(["same-intake-resume-v2",recipeKey,binding,createReceipt,sourceHash])
  ).digest("hex").slice(0,32);
}

function planned(input: z.infer<typeof canonicalInputSchema>,actor:string) {
  const plan = planInvestmentWriteback(input,actor);
  const workflow = plan.safeEditWorkflow;
  if(!workflow) throw Error("No canonical Safe Edit recipe; sourceChat and analysis/capture mode are required");
  // M5.5 applies to every canonical Safe Edit Review, including older callers
  // that still submit only completedAnalysis. Preserve Source capture; never
  // issue a review preview for an untyped analysis. M5.3 read-only planning
  // remains available for migration/diagnostics, not as a bypass in M5.4.
  // Deploy in compatibility mode first, update the linked caller, then set
  // M55_REQUIRE_TYPED_REVIEW=1 for a verified production cutover. Typed payloads
  // are always quality-gated regardless of the flag. Never silently switch an
  // old active caller to Source-only during the initial code deployment.
  if(process.env.M55_REQUIRE_TYPED_REVIEW==="1"&&input.captureOnly!==true&&!input.researchReview){
    const review=workflow.steps.find(s=>s.kind==="canonical_review");
    if(review){review.state="hold_quality_gate";review.safeEditRequest=null;}
    workflow.status="hold_research_quality";
    workflow.qualityIssues=[...new Set([...workflow.qualityIssues,"typed_research_review_required"])];
    workflow.readyForNextNews=false;
    workflow.analysisComplete=false;
  }
  // Bind canonical tokens to every validated, selected input field, even a
  // claim which changed no rendered note. The schema supplies stable key order.
  const binding=createHash("sha256").update(JSON.stringify(input)).digest("hex");
  const source=workflow.steps.find(s=>s.kind==="source_intake");
  const createReceipt=source?boundResumeSourceCreateReceipt(source):undefined;
  const review=workflow.steps.find(s=>s.kind==="canonical_review");
  const completedMarkedReceipt=review?boundCompletedResumeReviewReceipt(review):undefined;
  // The existing operation key already binds the validated Source create ID.
  // Check it on completed replay too, before substituting any generic receipt.
  if(completedMarkedReceipt && source && review &&
    (!createReceipt || completedMarkedReceipt!==resumeReviewOperationKey(
      review.receiptKey,binding,createReceipt,source.expectedSha256))){
    source.state="hold_conflict";
    source.safeEditRequest=null;
    workflow.status="hold_conflict_or_index";
    workflow.readyForNextNews=false;
    workflow.analysisComplete=false;
    workflow.qualityIssues.push("same_intake_completed_receipt_binding_changed");
  }
  if(requiresDatedSourceResume(plan) && workflow.steps.some(s=>s.kind==="canonical_review"&&s.state==="needs_create") &&
    !ownSourceResume(plan,workflow))
    throw Error("Dated same-intake Review requires a verified Source create and complete discovery");
  for(const step of workflow.steps){
    if (step.safeEditRequest) {
      // Bind the resume preview to the exact validated Source create, not
      // merely the selected input or the latest same-hash journal operation.
      const key=step.kind==="canonical_review"&&createReceipt&&source?
        resumeReviewOperationKey(step.receiptKey,binding,createReceipt,source.expectedSha256):
        "ICW-"+createHash("sha256").update(step.receiptKey+binding).digest("hex").slice(0,32);
      step.receiptKey=key;
      step.safeEditRequest.operationId=key;
    } else if (step.state==="verified_existing") {
      step.receiptKey=boundResumeSourceCreateReceipt(step) ?? boundCompletedResumeReviewReceipt(step) ??
        writtenOperationFor(step.path,step.expectedSha256,actor) ?? step.receiptKey;
    }
    const allowed = step.kind === "source_intake" ? /^00_Inbox\/ChatGPT\/Investment Intake - IN-[A-F0-9]{16}\.md$/ :
      /^10_Knowledge\/(Company Research|Industry and Concepts|Macro and Markets)\/Investment Review - [^/]+\.md$/;
    if(!allowed.test(step.path) || (step.safeEditRequest &&
      (step.safeEditRequest.path !== step.path || step.safeEditRequest.change.kind !== "create")))
      throw Error("Canonical recipe attempted an out-of-scope edit");
  }
  return {plan,workflow};
}

function ownSourceResume(plan:ReturnType<typeof planInvestmentWriteback>,workflow:NonNullable<ReturnType<typeof planInvestmentWriteback>["safeEditWorkflow"]>) {
  const pending=workflow.steps.filter(s=>s.state==="needs_create");
  const source=workflow.steps.find(s=>s.kind==="source_intake");
  const event=plan.sourceEventReview;
  return requiresDatedSourceResume(plan) &&
    source?.state==="verified_existing" && Boolean(boundResumeSourceCreateReceipt(source)) &&
    event.status==="possible_same_source_event_candidates" &&
    event.scanTruncated===false && event.scanIncomplete===false &&
    event.candidatePaths.length===1 && event.candidatePaths[0]===source.path &&
    pending.length===1 && pending[0].kind==="canonical_review";
}

export function prepareCanonicalWriteback(raw:unknown,actor:string) {
  const submitted=canonicalInputSchema.parse(raw);
  const input=selectedWriteback(submitted);
  const {plan,workflow}=planned(input,actor);
  const previews=[];
  for(const step of workflow.steps) {
    if(step.state!=="needs_create")continue;
    if(!step.safeEditRequest) throw Error("Missing add-only recipe");
    const p=preview(step.safeEditRequest,actor,ownSourceResume(plan,workflow));
    if(!p.previewToken) throw Error("Safe Edit did not issue a fresh preview token");
    previews.push({kind:step.kind,expectedSha256:step.expectedSha256,...p});
  }
  return {...(submitted.excludedRanges ? {preparedInput:input} : {}),phase:"preview_only",planId:plan.planId,workflowStatus:workflow.status,
    qualityIssues:workflow.qualityIssues,
    steps:workflow.steps.map(({kind,path,state,expectedSha256,receiptKey})=>({kind,path,state,expectedSha256,receiptKey})),
    previews,protectedNotesTouched:false,perDeviceSync:"unverified",writesPerformed:false,
    next:"Review exact diffs and authorize apply_canonical_writeback with these tokens; no Vault notes have been written."};
}

// Failure to obtain a fresh plan cannot erase a completed engine receipt.
// The step identities below are pre-write witnesses, NOT fresh verification.
function heldApplyResult(planId:string,receipts:unknown[],interrupted:string|null,steps:CanonicalSafeEditStep[]=[]){
  return {phase:"apply_verified_or_pending",planId,status:"hold_conflict_or_index",readyForNextNews:false,
    qualityIssues:["same_intake_fresh_verification_unavailable"],
    steps:steps.map(({kind,path,receiptKey})=>({kind,path,receiptKey,state:"hold_conflict",
      readbackVerified:false,indexed:false,searchable:false})),
    receipts,interrupted,protectedNotesTouched:false,perDeviceSync:"unverified",
    outcome:"pending_or_blocked",
    note:"Fresh verification is unavailable. Retain actual returned receipts; inspect durable status and reverify the original intake before continuing. No successful verification or additional write is implied."};
}

export async function applyCanonicalWriteback(raw:unknown,actor:string) {
  const args=canonicalApplySchema.parse(raw);
  if(args.input.excludedRanges) throw Error("Apply requires the exact selected preparedInput; review a fresh preview for changes");
  selectedWriteback(args.input);
  // A replay carries no new write authority. If its exact requested dated
  // intake cannot be planned, return an unverified HOLD, not a success.
  const isDatedReplay=args.authorizations.length===0 && args.input.captureOnly!==true &&
    args.input.inputFormat==="text" && Boolean(args.input.sourceUrl&&args.input.eventDate) &&
    args.input.existingIntakeId===args.planId;
  let initial:ReturnType<typeof planned>;
  try{initial=planned(args.input,actor);}
  catch(e){
    if(!isDatedReplay)throw e;
    return heldApplyResult(args.planId,[],"Same-intake replay could not be reverified; inspect durable receipts");
  }
  const {plan,workflow}=initial;
  if(plan.planId!==args.planId) throw Error("Plan identity mismatch; original source or chronology changed");
  const pending=workflow.steps.filter(s=>s.state==="needs_create");
  const ids=pending.map(s=>s.receiptKey);
  if(new Set(args.authorizations.map(a=>a.operationId)).size!==args.authorizations.length||
    args.authorizations.length!==ids.length||
    args.authorizations.some(a=>!ids.includes(a.operationId)))
    throw Error("Authorization must exactly match the pending canonical steps; no partial or extra operation authorization");
  // Check every authorization and immutable after hash before writing the first
  // note. Tokens are checked by the Safe Edit engine again at apply time.
  for(const step of pending){
    const r=status(step.receiptKey,actor);
    if(r.path!==step.path||r.afterHash!==step.expectedSha256||r.status!=="preview")
      throw Error("Stale or mismatched canonical preview; prepare again and inspect the new diff");
  }
  const receipts:unknown[]=[];
  let interrupted:string|null=null;
  const savedSource=workflow.steps.find(s=>s.kind==="source_intake");
  const resumingOwnSource=ownSourceResume(plan,workflow);
  const lockedSourceWitness:{source?:typeof savedSource}={};
  if(pending.length) {
    try {
      await withPausedSync(()=>{
        for(const step of pending) {
          const a=args.authorizations.find(x=>x.operationId===step.receiptKey)!;
          try {
            // Recheck the exact exception after Sync pause, while the existing
            // Safe Edit writer lock is held. Never reuse a stale own-source
            // exemption if receipt, source, candidates or Review bytes change.
            const revalidate=resumingOwnSource?()=>{
              const fresh=planned(args.input,actor);
              const source=fresh.workflow.steps.find(s=>s.kind==="source_intake");
              const next=fresh.workflow.steps.find(s=>s.kind==="canonical_review");
              const event=fresh.plan.sourceEventReview;
              if(!ownSourceResume(fresh.plan,fresh.workflow) || fresh.plan.planId!==plan.planId ||
                fresh.plan.sourceIdentity.mode!=="explicit_existing" ||
                event.status!=="possible_same_source_event_candidates" || event.scanTruncated || event.scanIncomplete!==false ||
                event.candidatePaths.length!==1 || event.candidatePaths[0]!==savedSource?.path ||
                source?.state!=="verified_existing" || source.path!==savedSource?.path ||
                source.expectedSha256!==savedSource?.expectedSha256 || source.receiptKey!==savedSource?.receiptKey ||
                next?.state!=="needs_create" || next.path!==step.path ||
                next.expectedSha256!==step.expectedSha256 || next.receiptKey!==step.receiptKey)
                throw Error("Same-intake continuation changed; prepare again");
              lockedSourceWitness.source=source;
            }:undefined;
            receipts.push(apply(a,actor,revalidate));
          }
          catch(e) {interrupted=e instanceof Error?e.message:"Safe Edit operation failed";break;}
        }
      });
    } catch(e) {interrupted=e instanceof Error?e.message:"Sync guard refused write";}
  }
  // Re-plan from the unchanged source input; trust disk hash/FTS readback, not
  // mere Safe Edit success or a stale pre-write plan.
  let after:CanonicalSafeEditWorkflow;
  try{after=planned(args.input,actor).workflow;}
  catch(e){
    // Before any completed write, keep the ordinary rejection semantics
    // except for a no-authority replay or the scoped dated continuation.
    if(receipts.length===0 && !resumingOwnSource && !isDatedReplay)throw e;
    return heldApplyResult(plan.planId,receipts,[interrupted,
      "Final verification could not be completed; inspect durable receipts"].filter(Boolean).join("; "),workflow.steps);
  }
  // The final discovery can now legitimately include the just-written Review.
  // Reverify the Source create identity separately, and never substitute a
  // same-hash rollback or a new create for the witness used to authorize it.
  if(resumingOwnSource && receipts.length>0 && savedSource){
    const locked=lockedSourceWitness.source;
    const current=after.steps.find(s=>s.kind==="source_intake");
    if(!locked || !current || current.state!=="verified_existing" ||
      current.path!==locked.path || current.expectedSha256!==locked.expectedSha256 ||
      boundResumeSourceCreateReceipt(current)!==locked.receiptKey ||
      current.receiptKey!==locked.receiptKey){
      // A Review may already exist. Retain its actual receipt and mark the
      // lineage unresolved; the returned Source ID is the original witness,
      // not a newly verified receipt or a claim that no write occurred.
      if(current){
        current.state="hold_conflict";
        current.safeEditRequest=null;
        current.receiptKey=savedSource.receiptKey;
        if(current.path!==savedSource.path || current.expectedSha256!==savedSource.expectedSha256)
          current.readbackVerified=false;
      }
      after.status="hold_conflict_or_index";
      after.readyForNextNews=false;
      after.analysisComplete=false;
      interrupted=[interrupted,"Same-intake Source create receipt could not be reverified after write; inspect durable receipts"].filter(Boolean).join("; ");
    }
  }
  return {phase:"apply_verified_or_pending",planId:plan.planId,
    status:after.status,readyForNextNews:after.readyForNextNews,
    qualityIssues:after.qualityIssues,
    steps:after.steps.map(({kind,path,state,receiptKey,readbackVerified,indexed,searchable})=>
      ({kind,path,state,receiptKey,readbackVerified,indexed,searchable})),
    receipts,interrupted,protectedNotesTouched:false,perDeviceSync:"unverified",
    outcome:after.status==="saved_verified"?"saved_verified":
      after.status==="source_saved_analysis_pending"?"source_saved_analysis_pending":"pending_or_blocked",
    note:"Partial source writes are retained and independently verifiable; retry only pending steps after a fresh preview. Device Sync is not proven."};
}
