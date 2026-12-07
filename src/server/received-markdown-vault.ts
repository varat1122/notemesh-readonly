/** Received derived Markdown only. No canonical creation, privilege or claim upgrade.
 * Public MCP entrypoints run within existing withPausedSync; all operations
 * use the existing Safe Edit lock and validate the current local digest gate.
 * Raw bytes, index and immutable relation are separately recoverable stages. */
import fs from "node:fs";
import {assessment,governed,type RoutineAccess} from "./markdown-admission";
import {z} from "zod";

import {db} from "./db";
import {assertEnabled,sha256,producerProof,type Producer} from "./safe-edit/engine";
import {assertMarkdownRetention} from "./markdown-retention";
import {assertResearchSelection} from "./research-minimization";
import {storeReceivedMarkdownBytes} from "./user-attachment-vault";
import {MAX_INDEX_BYTES,openNoFollow,resolveNotePath} from "./vault/paths";
import {parseNote,reindexPath} from "./vault/indexer";
import {splitFrontmatter} from "./vault/markdown";
import {canSafeEdit} from "./mcp/endpoint";
import type {McpAccess} from "./mcp/server";

export const MAX_RECEIVED_MARKDOWN_BYTES=MAX_INDEX_BYTES;
const root="07_Sources/ChatGPT/Attachments/Markdown";
const digestSchema=z.string().regex(/^[a-f0-9]{64}$/);
const intakeSchema=z.string().regex(/^IN-[A-F0-9]{16}$/);
const representation=z.literal("received-derived-markdown/v1");
export const markdownStoreSchema=z.object({
  assessment:assessment.optional(),
  base64:z.string().min(4).max(Math.ceil(MAX_INDEX_BYTES/3)*4),
  representation,
  // Display-only; neither persisted nor used in identity, paths or permissions.
  filename:z.string().max(240).optional(),
}).strict();
export const markdownBindSchema=z.object({
  sha256:digestSchema,intakeId:intakeSchema,representation,
  selection:z.object({encoding:z.literal("utf8-byte-offset"),
    offset:z.number().int().nonnegative().max(MAX_INDEX_BYTES),
    byteLength:z.number().int().positive().max(MAX_INDEX_BYTES)}).strict(),
  reviewPath:z.string().max(240).optional(),
}).strict();
export const markdownInspectSchema=z.object({sha256:digestSchema,intakeId:intakeSchema.optional()}).strict();
type BindingInput=z.infer<typeof markdownBindSchema>;
const rawPath=(digest:string)=>`${root}/${digestSchema.parse(digest)}.md`;
const bindingPath=(id:string)=>`${root}/Bindings/${intakeSchema.parse(id)}.md`;
const sourcePath=(id:string)=>`00_Inbox/ChatGPT/Investment Intake - ${intakeSchema.parse(id)}.md`;

function guard(access:RoutineAccess,digest:string) {
  access.assertCurrent?.();
  assertEnabled();
  if(!canSafeEdit(access))throw Error("MD_REQUIRES_VERIFIED_READ_EDIT_OAUTH");
  if(access.admissionCheck)access.admissionCheck(digest);
  else assertMarkdownRetention(digest);
}
function decodeUtf8(bytes:Buffer):string {
  if(bytes.length<1||bytes.length>MAX_INDEX_BYTES||bytes.includes(0))throw Error("MD_INVALID_TEXT_OR_SIZE");
  // ignoreBOM=true means INCLUDE the BOM in the decoded text; never strip it.
  let text:string;
  try{text=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes);}catch{throw Error("MD_INVALID_UTF8");}
  // UTF-8 validity alone does not make control-byte binary data Markdown.
  // eslint-disable-next-line no-control-regex -- explicit binary control-byte rejection
  if(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text))throw Error("MD_BINARY_CONTROL_BYTES");
  if(!Buffer.from(text,"utf8").equals(bytes))throw Error("MD_UTF8_ROUNDTRIP");
  // Refuse, never redact, otherwise the purported exact file would be changed.
  assertResearchSelection(text);
  return text;
}
function decodeBase64(value:string):Buffer {
  if(value.length%4!==0||!/^[A-Za-z0-9+/]+={0,2}$/.test(value))throw Error("MD_INVALID_BASE64");
  const bytes=Buffer.from(value,"base64");
  if(bytes.toString("base64")!==value)throw Error("MD_INVALID_BASE64");
  decodeUtf8(bytes);return bytes;
}
function readBytes(rel:string):Buffer {
  const fd=openNoFollow(resolveNotePath(rel));
  try {
    const stat=fs.fstatSync(fd);
    if(!stat.isFile()||stat.nlink!==1||stat.size<1||stat.size>MAX_INDEX_BYTES)throw Error("MD_UNSAFE_FILE");
    const bytes=fs.readFileSync(fd);
    decodeUtf8(bytes);return bytes;
  }finally{fs.closeSync(fd);}
}
function actualRaw(digest:string) {
  const rel=rawPath(digest),bytes=readBytes(rel);
  if(sha256(bytes)!==digest)throw Error("MD_RAW_HASH_CONFLICT");
  return {rel,bytes,text:decodeUtf8(bytes)};
}

// The indexer catches its own errors. Compare real notes + FTS contents AND
// a rowid-scoped MATCH, not only mtime/size or the fact reindex was invoked.
function indexVerified(rel:string,text:string):boolean {
  try {
    const parsed=parseNote(rel,text),stat=fs.statSync(resolveNotePath(rel));
    const row=db().prepare(`SELECT n.rowid,n.size,n.mtime,n.frontmatter,f.path,f.title,f.headings,f.body
      FROM notes n JOIN notes_fts f ON f.rowid=n.rowid WHERE n.path=?`).get(rel) as
      {rowid:number;size:number;mtime:number;frontmatter:string|null;path:string;title:string;headings:string;body:string}|undefined;
    if(!row||row.path!==rel||row.size!==Buffer.byteLength(text)||row.mtime!==Math.round(stat.mtimeMs)||
      row.title!==parsed.title||row.headings!==parsed.headings.join("\n")||row.body!==parsed.body||
      JSON.stringify(JSON.parse(row.frontmatter??"{}"))!==JSON.stringify(parsed.frontmatter))return false;
    if(rel.startsWith(root+"/")) {
      // Raw data has no active structure. Relations have only the explicit
      // server-rendered links, including their exact parser target spelling.
      const edges=db().prepare("SELECT target,resolved_path FROM links WHERE source_path=?").all(rel) as
        {target:string;resolved_path:string|null}[];
      const expected=new Set(parsed.links);
      if(edges.length!==expected.size || edges.some(e=>!expected.delete(e.target)||e.resolved_path!==e.target) ||
         db().prepare("SELECT 1 FROM tags WHERE path=? UNION ALL SELECT 1 FROM tasks WHERE path=? LIMIT 1").get(rel,rel))
        return false;
    }
    return Boolean(db().prepare("SELECT rowid FROM notes_fts WHERE rowid=? AND notes_fts MATCH ?")
      .get(row.rowid,'"'+parsed.title.replaceAll('"','""')+'"'));
  }catch{return false;}
}
function ensureIndex(rel:string,text:string,access:McpAccess,digest:string):boolean {
  if(indexVerified(rel,text))return true;
  guard(access,digest);reindexPath(rel,true);
  guard(access,digest);
  return indexVerified(rel,text);
}
function actualCreate(rel:string,actor:string,producer:Producer) {
  const bytes=readBytes(rel),text=decodeUtf8(bytes),hash=sha256(bytes);
  if(!indexVerified(rel,text))throw Error("MD_CANONICAL_INDEX_NOT_VERIFIED");
  if(!db().prepare("SELECT 1 FROM sqlite_master WHERE name='safe_edit_operations' AND type='table'").get())
    throw Error("MD_CANONICAL_RECEIPT_MISSING");
  // Do not hide conflicting actors, writing states or hashes behind filters.
  const rows=db().prepare(`SELECT id,actor,payload,before_text,after_text,before_hash,after_hash,status,receipt
    FROM safe_edit_operations WHERE json_valid(payload)=1 AND json_extract(payload,'$.path')=?
    AND json_extract(payload,'$.change.kind')='create' AND status IN ('written','writing') LIMIT 2`).all(rel) as
    {id:string;actor:string;payload:string;before_text:string;after_text:string;before_hash:string;
      after_hash:string;status:string;receipt:string|null}[];
  if(rows.length!==1)throw Error("MD_CANONICAL_RECEIPT_MISSING_OR_AMBIGUOUS");
  const row=rows[0];
  try {
    const request=JSON.parse(row.payload),receipt=JSON.parse(row.receipt??"null");
    if(!/^ICW-[a-f0-9]{32}$/.test(row.id)||row.actor!==actor||row.status!=="written"||
      request.operationId!==row.id||request.path!==rel||request.change?.kind!=="create"||
      request.change.content!==text||row.before_text!==""||row.before_hash!==sha256("")||
      row.after_text!==text||row.after_hash!==hash||receipt?.operationId!==row.id||receipt.path!==rel||
      receipt.beforeHash!==row.before_hash||receipt.afterHash!==hash||receipt.write!=="written"||
      receipt.readback!=="verified"||receipt.reindex!=="verified")throw Error();
  }catch{throw Error("MD_CANONICAL_RECEIPT_INVALID");}
  const expected=producerProof(producer,actor,row.id,rel,hash);
  if(JSON.parse(row.payload).canonicalProducer!==expected || JSON.parse(row.receipt!).canonicalApplied!==expected)
    throw Error("FULL_MARKDOWN_RETENTION_PENDING: canonical producer provenance unavailable");
  const fm=splitFrontmatter(text);
  if(fm.invalid)throw Error("MD_CANONICAL_METADATA_INVALID");
  return {path:rel,text,sha256:hash,operationId:row.id,metadata:fm.data};
}
function sourceFence(text:string) {
  const fence="`".repeat(Math.max(2,...(text.match(/`+/g)??[]).map(x=>x.length))+1);
  return `${fence}text\n${text}${text.endsWith("\n")?"":"\n"}${fence}\n`;
}
function proof(input:BindingInput,access:McpAccess) {
  guard(access,input.sha256);
  const raw=actualRaw(input.sha256),source=actualCreate(sourcePath(input.intakeId),access.label,{kind:"source_intake",intakeId:input.intakeId});
  const {offset,byteLength}=input.selection;
  if(offset+byteLength>raw.bytes.length)throw Error("MD_SELECTION_RANGE");
  const selected=decodeUtf8(raw.bytes.subarray(offset,offset+byteLength));
  const selectedHash=sha256(selected),fm=source.metadata;
  if(selected.length>12_000||fm.type!=="investment_source_intake"||fm.intake_id!==input.intakeId||
    fm.source_text_sha256!==selectedHash||fm.selected_text_sha256!==selectedHash||
    !source.text.includes("\n## Preserved source text\n\n"+sourceFence(selected)+"\n## Evidence boundary\n"))
    throw Error("MD_SOURCE_SELECTION_MISMATCH");
  let review:ReturnType<typeof actualCreate>|undefined;
  if(input.reviewPath!==undefined) {
    const safe=/^10_Knowledge\/(?:Company Research|Industry and Concepts|Macro and Markets)\/Investment Review - [\p{L}\p{N} ._-]{1,66} - IN-[A-F0-9]{16}\.md$/u;
    if(!safe.test(input.reviewPath)||!input.reviewPath.endsWith(` - ${input.intakeId}.md`))throw Error("MD_REVIEW_PATH_INVALID");
    review=actualCreate(input.reviewPath,access.label,{kind:"canonical_review",intakeId:input.intakeId});
    if(review.metadata.type!=="investment_research_review"||review.metadata.intake_id!==input.intakeId||
      review.metadata.original_source_path!==source.path||!linksVerified(review.path,[source.path]))
      throw Error("MD_REVIEW_LINK_INVALID");
  }
  const attributed=(value:unknown)=>typeof value==="string"?value:null;
  return {input,raw,source,review,record:{
    representation:input.representation,intakeId:input.intakeId,
    raw:{path:raw.rel,sha256:input.sha256,byteLength:raw.bytes.length},
    selection:{...input.selection,sha256:selectedHash},
    source:{path:source.path,sha256:source.sha256,operationId:source.operationId},
    review:review?{path:review.path,sha256:review.sha256,operationId:review.operationId}:null,
    attributedPublisher:attributed(fm.attributed_publisher),publicationDate:attributed(fm.published_at),
    purpose:"private research retrieval of received derived representation",
    verification:"receipt_and_byte_binding_only",independentEvidence:false,
    publisherVerified:false,upstreamOriginalVerified:false,
  }};
}
type Proof=ReturnType<typeof proof>;
function bindingText(p:Proof):string {
  return ["---","type: received_markdown_binding","source_type: derived_representation",
    // The canonical planner reserves intake_id for Source/Review identities.
    // A relation must not become a duplicate canonical note in its lookup.
    "verification: not_reverified",`bound_intake_id: ${p.input.intakeId}`,"---","",
    `# Received Markdown relation — ${p.input.intakeId}`,"",
    "Receipt and byte relation only; not an independent Source or rights proof.","",
    `[[${p.raw.rel}]]`,`[[${p.source.path}]]`,...(p.review?[`[[${p.review.path}]]`]:[]),"",
    "```json",JSON.stringify(p.record,null,2),"```",""].join("\n");
}
function linksVerified(rel:string,targets:string[]):boolean {
  try {
    return targets.every(target=>Boolean(db().prepare("SELECT 1 FROM links WHERE source_path=? AND (target=? OR target=?) AND resolved_path=?")
      .get(rel,target,target.endsWith(".md")?target.slice(0,-3):target,target)));
  }catch{return false;}
}
function bindingState(p:Proof) {
  const rel=bindingPath(p.input.intakeId),text=bindingText(p);
  if(!readBytes(rel).equals(Buffer.from(text)))throw Error("MD_BINDING_CONFLICT");
  const indexed=indexVerified(rel,text),rawIndexed=indexVerified(p.raw.rel,p.raw.text);
  const links=indexed&&rawIndexed&&linksVerified(rel,[p.raw.rel,p.source.path,...(p.review?[p.review.path]:[])]);
  return {status:links?"bound_and_index_verified":"binding_stored_index_or_links_pending",
    bindingPath:rel,bindingSha256:sha256(text),bindingReadbackVerified:true,
    rawIndexVerified:rawIndexed,bindingIndexVerified:indexed,linksVerified:links,
    sourceReceiptId:p.source.operationId,sourcePath:p.source.path,
    reviewPath:p.review?.path??null,reviewReceiptId:p.review?.operationId??null};
}
const limits={representation:"received-derived-markdown/v1",publisherVerified:false,claimVerified:false,
  upstreamOriginalVerified:false,remoteSyncVerified:false,mobileSyncVerified:false,independentEvidence:false};

export function storeReceivedMarkdown(input:unknown,access:McpAccess) {
  const args=markdownStoreSchema.parse(input),bytes=decodeBase64(args.base64),digest=sha256(bytes);
  assertEnabled();
  return governed(access,"store",digest,access=>{
    const saved=storeReceivedMarkdownBytes(bytes,{kind:"raw",sha256:digest},()=>guard(access,digest));
    guard(access,digest);
    const raw=actualRaw(digest),indexed=ensureIndex(raw.rel,raw.text,access,digest);
    return {...limits,status:indexed?"stored_readback_index_verified":"stored_readback_verified_index_pending",
      path:raw.rel,sha256:digest,byteLength:raw.bytes.length,byteReadbackVerified:true,indexVerified:indexed,
      duplicate:saved.duplicate,binding:"not_requested"};
  },{assessment:args.assessment,bytes});
}
export function bindReceivedMarkdown(input:unknown,access:McpAccess) {
  const args=markdownBindSchema.parse(input);assertEnabled();
  return governed(access,"bind",args.sha256,access=>{
    // Reopen raw + immutable canonical receipt/bytes within the shared lock.
    const p=proof(args,access),text=bindingText(p);
    if(!ensureIndex(p.raw.rel,p.raw.text,access,args.sha256)){
      if(fs.existsSync(resolveNotePath(bindingPath(args.intakeId))))
        return {...limits,sha256:args.sha256,...bindingState(p)};
      return {...limits,status:"raw_index_pending_binding_not_written",sha256:args.sha256,bindingWritten:false};
    }
    const saved=storeReceivedMarkdownBytes(Buffer.from(text),{kind:"binding",intakeId:args.intakeId},()=>{
      guard(access,args.sha256);
      if(bindingText(proof(args,access))!==text)throw Error("MD_BINDING_PRECONDITION_CHANGED");
    });
    ensureIndex(saved.path,text,access,args.sha256);
    return {...limits,sha256:args.sha256,byteLength:p.raw.bytes.length,duplicate:saved.duplicate,
      ...bindingState(proof(args,access))};
  },undefined,args.intakeId);
}
export function inspectReceivedMarkdown(input:unknown,access:McpAccess) {
  const args=markdownInspectSchema.parse(input);assertEnabled();
  return governed(access,"inspect",args.sha256,access=>{
    guard(access,args.sha256);
    const raw=actualRaw(args.sha256);
    const base={...limits,path:raw.rel,sha256:args.sha256,byteLength:raw.bytes.length,
      byteReadbackVerified:true,indexVerified:indexVerified(raw.rel,raw.text)};
    guard(access,args.sha256);
    if(!args.intakeId)return {...base,status:base.indexVerified?"stored_readback_index_verified":"stored_readback_verified_index_pending",binding:"not_requested"};
    const text=decodeUtf8(readBytes(bindingPath(args.intakeId)));
    // Parse a relation only as a hint, then independently rebuild every proof.
    const json=/\n```json\n([\s\S]*)\n```\n$/.exec(text);
    if(!json)throw Error("MD_BINDING_INVALID");
    let record;
    try{record=JSON.parse(json[1]);}catch{throw Error("MD_BINDING_INVALID");}
    const selected=record?.selection;
    const p=proof(markdownBindSchema.parse({sha256:args.sha256,intakeId:args.intakeId,
      representation:record?.representation,selection:{encoding:selected?.encoding,offset:selected?.offset,byteLength:selected?.byteLength},
      ...(record?.review?{reviewPath:record.review.path}:{})}),access);
    const state=bindingState(p);
    guard(access,args.sha256);
    return {...base,...state};
  },undefined,args.intakeId);
}
