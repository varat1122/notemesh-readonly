import { assertResearchSelection, isResearchPath } from "../research-minimization";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseDocument } from "yaml";
import { db } from "../db";
import { env } from "../env";
import { assertHeadroom } from "../vault/disk";
import { resolveNotePath, toVaultRelative, openNoFollow, assertDescriptorInVault } from "../vault/paths";
import { reindexPath } from "../vault/indexer";
import { forgetModification, recordLocalModification } from "../vault/modified";
import { splitFrontmatter, extractStructure } from "../vault/markdown";
import { audit } from "../audit";
import { pendingReplaceSchema, previewSchema, applySchema, operationId as idSchema, type PreviewInput } from "./schema";

export const sha256 = (s:string|Buffer) => crypto.createHash("sha256").update(s).digest("hex");
const MAX_BYTES = 100_000;
const TTL = 30 * 60_000;
export function assertEnabled() {
  if (process.env.SAFE_EDIT_ENABLED !== "1") throw Error("Safe Edit is disabled; administrator deployment review required");
  if (process.env.SAFE_EDIT_SINGLE_WRITER !== "1") throw Error("Safe Edit requires a single replica and an exclusive server vault writer");
  if (process.platform !== "linux") throw Error("Safe Edit requires Linux descriptor-anchored atomic writes");
}
interface RecordRow {
  id:string; actor:string; payload:string; before_text:string; after_text:string;
  before_hash:string; after_hash:string; token_hash:string; expires:number;
  status:string; approval:string|null; receipt:string|null;
}
function store() {
  const d=db();
  d.exec(`CREATE TABLE IF NOT EXISTS safe_edit_operations (
    id TEXT PRIMARY KEY, actor TEXT NOT NULL, payload TEXT NOT NULL,
    before_text TEXT NOT NULL, after_text TEXT NOT NULL, before_hash TEXT NOT NULL,
    after_hash TEXT NOT NULL, token_hash TEXT NOT NULL, expires INTEGER NOT NULL,
    status TEXT NOT NULL, approval TEXT, receipt TEXT);
    CREATE TABLE IF NOT EXISTS safe_edit_events (
      at TEXT NOT NULL, operation_id TEXT NOT NULL, actor TEXT NOT NULL,
      event TEXT NOT NULL, detail TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS safe_edit_claims (
      event_key TEXT NOT NULL, delta_hash TEXT NOT NULL, path TEXT NOT NULL, verification TEXT NOT NULL,
      operation_id TEXT NOT NULL, PRIMARY KEY(event_key,delta_hash,path));`);
  return d;
}
function log(id:string, actor:string, event:string, detail:Record<string,unknown>={}) {
  store().prepare("INSERT INTO safe_edit_events VALUES(?,?,?,?,?)").run(new Date().toISOString(),id,actor,event,JSON.stringify(detail));
  audit(`safe_edit_${event}`,{operationId:id,actor,scopes:["vault:read","vault:edit"],...detail});
}
function row(id:string) {
  const r=store().prepare("SELECT * FROM safe_edit_operations WHERE id=?").get(idSchema.parse(id)) as RecordRow|undefined;
  if(!r) throw Error("Unknown operation");
  return r;
}
function owned(id:string, actor:string) {
  const r=row(id); if(r.actor!==actor) throw Error("Operation belongs to another OAuth client"); return r;
}
function target(p:string) {
  // Reject traversal before normalization, including paths that stay in root.
  if(p.split(/[\\/]/).includes("..")) throw Error("Traversal is not allowed");
  const abs=resolveNotePath(p), rel=toVaultRelative(abs);
  if(!rel.endsWith(".md")) throw Error("Only Markdown notes can be edited");
  if(/^(07_Sources|06_Portfolio)(\/|$)/i.test(rel)) throw Error("Source archives and portfolio records are protected; save a separate correction/review");
  if(!fs.statSync(path.dirname(abs)).isDirectory()) throw Error("Parent folder must already exist");
  return {abs,rel};
}
function read(abs:string, preserveBom=false):string|null {
  let fd:number;
  try{fd=openNoFollow(abs);}catch(e){if((e as NodeJS.ErrnoException).code==="ENOENT") return null;throw e;}
  try {
    const stat=fs.fstatSync(fd); if(!stat.isFile()||stat.nlink!==1||stat.size>MAX_BYTES) throw Error("Note must be a regular unlinked Markdown file of at most 100 KB");
    const bytes=fs.readFileSync(fd);
    if(bytes.length>MAX_BYTES||bytes.includes(0)) throw Error("Invalid note size or binary content");
    return new TextDecoder("utf-8",{fatal:true,ignoreBOM:preserveBom}).decode(bytes);
  } finally {fs.closeSync(fd);}
}
function document(s:string) {
  if(Buffer.byteLength(s)>MAX_BYTES||s.includes("\0")||Buffer.from(s,"utf8").toString("utf8")!==s) throw Error("Content must be valid UTF-8 Markdown of at most 100 KB");
  if(s.startsWith("\uFEFF")) throw Error("UTF-8 BOM requires manual normalization before editing");
  const match=/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(s);
  if(/^---\r?\n/.test(s)&&!match) throw Error("Unclosed YAML frontmatter");
  if(match) {
    const parsed=parseDocument(match[1],{uniqueKeys:true});
    if(parsed.errors.length) throw Error("Invalid or duplicate YAML frontmatter keys");
    const value=parsed.toJS({maxAliasCount:20});
    const fm=splitFrontmatter(s); if(fm.invalid) throw Error("Invalid YAML mapping");
    if(Array.isArray(value) || typeof value!=="object" || value===null) throw Error("Frontmatter must be a mapping");
  }
  return splitFrontmatter(s);
}
function eventKey(e:NonNullable<PreviewInput["evidence"]>) {
  return sha256(JSON.stringify([e.entity,e.event,e.period,e.originalSource].map(x=>x.trim().normalize("NFC").toLowerCase())));
}
function checkEvidence(input:PreviewInput,before:string) {
  const e=input.evidence;
  if(input.path.startsWith("05_Thesis/")&&!e&&input.change.kind!=="rollback") throw Error("Thesis edits require a structured evidence review");
  if(!e) return;
  if(e.classification==="duplicate") throw Error("Duplicate evidence cannot mutate living knowledge");
  if(e.classification==="confirmation"&&(!e.independent||e.sourceType==="archived_ai")) throw Error("Confirmation requires independent evidence; archived AI is not independent");
  if(e.verification==="verified_against_primary"&&(!e.primaryUrl||!e.verified_at||e.sourceType!=="primary")) throw Error("Primary verification requires a dated primary source actually reviewed");
  if(e.sourceType==="archived_ai"&&e.verification==="verified_against_primary") throw Error("Archived AI cannot be upgraded to verified fact");
  const previous=store().prepare("SELECT verification,delta_hash FROM safe_edit_claims WHERE event_key=? AND path=?").all(eventKey(e),input.path) as {verification:string;delta_hash:string}[];
  if(previous.some(r=>r.delta_hash===sha256(e.delta.trim()))) throw Error("Duplicate event and delta already recorded");
  if(previous.length&&e.classification==="new_event") throw Error("Known event: classify as added_detail, correction, contradiction or unresolved");
  const fm=splitFrontmatter(before).data;
  if(fm.verification==="not_reverified"&&input.change.kind==="frontmatter"&&input.change.properties.verification==="verified_against_primary"&&e.verification!=="verified_against_primary") throw Error("Not-reverified evidence cannot be promoted without primary verification");
  for(const rel of e.relatedPaths) {
    const resolved=resolveNotePath(rel);
    if(!fs.existsSync(resolved)) throw Error("Related evidence path does not exist");
  }
  if(/Current Thesis\.md$/.test(input.path)&&input.change.kind!=="rollback") {
    const stem=input.path.replace(/Current Thesis\.md$/,"");
    for(const suffix of ["Evidence Register.md","Change Log.md"]) {
      const p=stem+suffix;
      if(!e.relatedPaths.includes(p)) throw Error("Current Thesis requires linked Evidence Register and Change Log");
      const content=read(resolveNotePath(p));
      if(!content?.includes(eventKey(e))) throw Error("Record this event key in Evidence Register and Change Log before updating Current Thesis");
    }
  }
}
function exactReplace(before:string,oldText:string,newText:string) {
  const at=before.indexOf(oldText);
  if(at<0||before.indexOf(oldText,at+1)>=0) throw Error("Exact text must match once; missing or ambiguous match");
  const bodyStart=before.length-document(before).body.length;
  if(at<bodyStart) throw Error("Use update_frontmatter for metadata; body replacement cannot change YAML");
  return before.slice(0,at)+newText+before.slice(at+oldText.length);
}
function frontmatter(before:string,props:Record<string,unknown>) {
  document(before);
  const m=/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(before);
  const doc=parseDocument(m?.[1]??"",{uniqueKeys:true});
  for(const [key,value] of Object.entries(props)) doc.set(key,value);
  // YAML CST retains comments and unknown keys; only allowlisted properties enter.
  return `---\n${doc.toString()}---\n${m?before.slice(m[0].length):before}`;
}
// True when the target must not exist yet: a new note, or a deleted note coming back.
function startsAbsent(p:PreviewInput,actor:string) {
  if(p.change.kind==="create") return true;
  return p.change.kind==="rollback"&&(JSON.parse(owned(p.change.operationId,actor).payload) as PreviewInput).change.kind==="delete";
}
function calculate(input:PreviewInput,before:string,actor:string):string {
  const c=input.change;
  if(c.kind==="delete") {
    if(input.path.startsWith("05_Thesis/")) throw Error("Thesis notes cannot be deleted");
    return "";
  }
  if(c.kind==="replace") return exactReplace(before,c.oldText,c.newText);
  if(c.kind==="frontmatter") {
    const current=document(before).data.verification;
    if(c.properties.verification==="verified_against_primary"&&current!=="verified_against_primary"&&input.evidence?.verification!=="verified_against_primary") throw Error("Verification upgrade requires primary evidence review");
    return frontmatter(before,c.properties);
  }
  if(c.kind==="create") return c.content;
  if(c.kind==="rollback") {
    const old=owned(c.operationId,actor), previous=JSON.parse(old.payload) as PreviewInput;
    if(old.status!=="written"||previous.path!==input.path||old.after_hash!==sha256(before)) throw Error("Rollback version conflict or wrong target");
    if(previous.change.kind==="create") throw Error("Rollback never deletes a created note; use a correction");
    const saved=fs.readFileSync(backupPath(old.id));
    if(sha256(saved)!==old.before_hash) throw Error("Backup checksum mismatch");
    return new TextDecoder("utf-8",{fatal:true}).decode(saved);
  }
  const structure=extractStructure(document(before).body);
  const headings=structure.headings.filter(h=>h.text===c.heading);
  if(headings.length!==1) throw Error("Section heading must match exactly once outside code fences");
  const lines=document(before).body.split("\n"), h=headings[0];
  const next=structure.headings.find(n=>n.line>h.line&&n.level<=h.level);
  const index=next?next.line-1:lines.length;
  const review=input.evidence ? `\n<!-- evidence-event-key:${eventKey(input.evidence)} -->\n\n`+"```json\n"+JSON.stringify(input.evidence,null,2)+"\n```\n" : "";
  const append=`\n### ${c.date} · ${input.operationId}\n\n${c.content}\n${review}\n<!-- safe-edit:${input.operationId} -->\n`;
  if(before.includes(`<!-- safe-edit:${input.operationId} -->`)) throw Error("Operation already appended");
  const prefix=before.slice(0,before.length-document(before).body.length);
  lines.splice(index,0,append);
  return prefix+lines.join("\n");
}
// A complete, lossless diff (including final newline via JSON strings). The UI
// renders text, never HTML from notes. Exact before/after hashes bind approval.
function diff(before:string,after:string) {
  const a=before.split("\n"),b=after.split("\n");let start=0,end=0;
  while(start<a.length&&start<b.length&&a[start]===b[start]) start++;
  while(end<a.length-start&&end<b.length-start&&a[a.length-1-end]===b[b.length-1-end]) end++;
  return {startLine:start+1,removed:a.slice(start,a.length-end),added:b.slice(start,b.length-end),
    beforeEndsWithNewline:before.endsWith("\n"),afterEndsWithNewline:after.endsWith("\n")};
}
type AttachmentRow = { path:string; size:number; mtime:number };

// Indexer resolution folds case and can pick the first basename. A Safe Edit
// preview needs an exact qualified target, with no competing folded spelling.
function attachmentPaths(links:string[]) {
  const requested=new Set(links.map(t=>t.normalize("NFC").toLowerCase()));
  const entries=new Map<string,AttachmentRow|null>();
  const rows=store().prepare("SELECT path,size,mtime FROM attachments").iterate() as Iterable<AttachmentRow>;
  for(const row of rows) {
    const key=row.path.normalize("NFC").toLowerCase();
    if(requested.has(key)) entries.set(key,entries.has(key)?null:row);
  }
  return entries;
}
function currentAttachment(target:string,row:AttachmentRow|null|undefined) {
  if(!row || row.path!==target || target.includes("\\") ||
    target.split("/").some(part=>!part || part.startsWith("."))) return false;
  try {
    const abs=resolveNotePath(target,{allowMissingExt:true});
    if(toVaultRelative(abs)!==target) return false;
    const stat=fs.lstatSync(abs);
    return stat.isFile() && stat.nlink===1 && stat.size===row.size && Math.round(stat.mtimeMs)===row.mtime;
  } catch {
    return false; // Stale index, inaccessible path or rejected by the vault guard.
  }
}
function warnings(before:string,after:string) {
  const a=extractStructure(document(before).body),b=extractStructure(document(after).body);
  const warnings:string[]=[];
  let attachments:ReturnType<typeof attachmentPaths>|undefined;
  for(const link of b.links) {
    const target=link.split("#")[0]; if(!target) continue;
    const ext=path.posix.extname(target).toLowerCase();
    if(target.includes("/") && ext && ext!==".md") {
      attachments??=attachmentPaths(b.links);
      const key=target.normalize("NFC").toLowerCase(),row=attachments.get(key);
      // A missing archive object must not fall through to a lookalike .md
      // or a SQL LIKE wildcard. Preserve ordinary dotted note titles elsewhere.
      const archiveMedia=key.startsWith("07_sources/chatgpt/attachments/") && /^\.(?:jpe?g|png|webp|pdf)$/.test(ext);
      if(row!==undefined || archiveMedia) {
        if(!currentAttachment(target,row)) warnings.push(`Unresolved wikilink: ${target}`);
        continue;
      }
    }
    const exists=store().prepare("SELECT 1 FROM notes WHERE path=? OR path LIKE ? LIMIT 1").get(target.endsWith(".md")?target:`${target}.md`,`%/${target}.md`);
    if(!exists) warnings.push(`Unresolved wikilink: ${target}`);
  }
  for(const link of a.links) if(!b.links.some(x=>x===link)) warnings.push(`Removed wikilink: ${link}`);
  for(const line of after.split("\n")) if(line.trim().startsWith("|")&&line.split("|").length<3) throw Error("Malformed Markdown table row");
  if(warnings.length>100) throw Error("Too many link warnings; split or repair note");
  return [...new Set(warnings)];
}
// Links inside a deleted note go with it; what matters is who still points at it.
function inboundLinks(rel:string) {
  const rows=store().prepare("SELECT DISTINCT source_path FROM links WHERE resolved_path=? AND source_path<>? ORDER BY source_path").all(rel,rel) as {source_path:string}[];
  const listed=rows.slice(0,20).map(x=>`Link will break in: ${x.source_path}`);
  return rows.length>20?[...listed,`Links will break in ${rows.length-20} more notes`]:listed;
}
function publicPreview(r:RecordRow) {
  const input=JSON.parse(r.payload) as PreviewInput;
  return {operationId:r.id,path:input.path,reason:input.reason,status:r.status,
    beforeHash:r.before_hash,afterHash:r.after_hash,expiresAt:new Date(r.expires).toISOString(),
    diff:diff(r.before_text,r.after_text),warnings:input.change.kind==="delete"?inboundLinks(input.path):warnings(r.before_text,r.after_text),
    evidenceEventKey:input.evidence?eventKey(input.evidence):null,
    requiresAdminApproval:requiresApproval(r),approved:Boolean(r.approval),
    approvalUrl:`${env.baseUrl}/api/safe-edit-approval?id=${r.id}`};
}
function requiresApproval(r:RecordRow) {
  const p=JSON.parse(r.payload) as PreviewInput;
  // Protect all thesis changes, including first creation and rollback; never
  // infer investment approval from an OAuth grant or model-supplied boolean.
  return p.path.startsWith("05_Thesis/") || [r.before_text,r.after_text].some(text=>{
    const data=document(text).data;
    return data.user_endorsed===true || data.user_endorsed==="true" || data.status==="user_endorsed";
  });
}
// This internal argument never comes from the public Safe Edit schemas.
export type Producer = {intakeId:string;kind:"source_intake"|"canonical_review"};
export function producerProof(producer:Producer,actor:string,id:string,path:string,afterHash:string) {
  return sha256(JSON.stringify(["canonical-writeback/v1",producer.intakeId,producer.kind,actor,id,path,afterHash]));
}
function validateChange(p:PreviewInput,before:string|null,actor:string) {
  document(before??"");checkEvidence(p,before??"");
  const after=calculate(p,before??"",actor);
  if(isResearchPath(p.path)) assertResearchSelection(after);
  const afterMetadata=document(after).data,beforeMetadata=document(before??"").data;
  if(afterMetadata.verification==="verified_against_primary"&&beforeMetadata.verification!=="verified_against_primary") {
    if(p.evidence?.verification!=="verified_against_primary" || ["archived_ai","chatgpt_analysis"].includes(String(afterMetadata.source_type))) throw Error("Primary verification cannot be asserted by note content without a primary evidence review");
  }
  if(p.change.kind==="delete") return after;
  warnings(before??"",after);
  // Body operations cannot silently introduce metadata or rewrite provenance.
  if(p.change.kind==="replace"||p.change.kind==="append") {
    if(JSON.stringify(document(before??"").data)!==JSON.stringify(document(after).data)) throw Error("Body edit changed metadata");
  }
  if(after===before) throw Error("No change");
  return after;
}
export function preview(input:unknown,actor:string,canonicalResumeRequired=false,producer?:Producer) {
  assertEnabled();
  // Replaying a journal payload under the same actor after removing its
  // resume flag is still an ID collision. Never accept the private field.
  if(input && typeof input==="object" && "canonicalProducer" in input && "operationId" in input &&
     typeof input.operationId==="string" && idSchema.safeParse(input.operationId).success &&
     store().prepare("SELECT 1 FROM safe_edit_operations WHERE id=? AND actor=?").get(input.operationId,actor))
    throw Error("Operation ID reused with reserved canonical producer metadata");
  const p=previewSchema.parse(input);const t=target(p.path);p.path=t.rel;
  // The marker is server-only journal metadata, not part of the public schema.
  // It prevents a canonical resume token from being consumed through generic Apply.
  const payload=canonicalResumeRequired?{...p,canonicalResumeRequired:true}:p;
  if(producer && p.change.kind!=="create")throw Error("Canonical producer requires create");
  const storedPayload=JSON.stringify(producer && p.change.kind==="create" ? {...payload,
    canonicalProducer:producerProof(producer,actor,p.operationId,p.path,sha256(p.change.content))}:payload);
  if(store().prepare("SELECT 1 FROM safe_edit_operations WHERE json_extract(payload,'$.path')=? AND status='writing' LIMIT 1").get(p.path)) throw Error("This path has an interrupted operation; administrator recovery required");
  const before=read(t.abs);
  if(isResearchPath(p.path)) assertResearchSelection([p,before]);
  if(startsAbsent(p,actor)?before!==null:before===null) throw Error("Create never overwrites; other edits require an existing note");
  const existing=store().prepare("SELECT * FROM safe_edit_operations WHERE id=?").get(p.operationId) as RecordRow|undefined;
  if(existing) {
    // An outstanding pre-upgrade preview can only be replaced by a fresh
    // canonical prepare of the identical request, rotating the token atomically.
    const rotateLegacy=producer && existing.status==="preview" && existing.payload===JSON.stringify(payload);
    if(existing.actor!==actor||(existing.payload!==storedPayload&&!rotateLegacy)) throw Error("Operation ID reused for different input or actor");
    if(existing.status==="preview") {
      // A lost response must not strand a canonical source forever. Rotate the
      // one-use token for the SAME actor and payload; invalidate prior tokens
      // and any approval so the exact diff must be reviewed again. Never
      // refresh a written/interrupted operation or a changed on-disk target.
      if(sha256(before??"")!==existing.before_hash) throw Error("Preview version changed; operator reconciliation required");
      const nextToken=crypto.randomBytes(32).toString("hex");
      store().prepare("UPDATE safe_edit_operations SET payload=?,token_hash=?,expires=?,approval=NULL WHERE id=? AND status='preview'")
        .run(storedPayload,sha256(nextToken),Date.now()+TTL,existing.id);
      log(existing.id,actor,"preview_token_rotated",{path:p.path});
      return {...publicPreview(row(existing.id)),previewToken:nextToken,retry:"token_rotated_previous_token_invalid"};
    }
    return {...publicPreview(existing),previewToken:null,retry:"Operation is no longer in preview; inspect durable status"};
  }
  const size=store().prepare("SELECT count(*) AS n,coalesce(sum(length(CAST(before_text||after_text AS BLOB))),0) AS bytes FROM safe_edit_operations").get() as {n:number;bytes:number};
  if(size.n>=1000||size.bytes+200_000>20_000_000) throw Error("Safe Edit journal quota reached; administrator archival required");
  const after=validateChange(p,before,actor);
  if(p.change.kind==="create") {
    const match=store().prepare("SELECT path FROM notes WHERE lower(title)=lower(?) LIMIT 1").get(path.basename(p.path,".md"));
    if(match) throw Error("An existing note has the same title; inspect before creating");
    const paths=store().prepare("SELECT path FROM notes WHERE size=?").all(Buffer.byteLength(after)) as {path:string}[];
    for(const item of paths) if(read(resolveNotePath(item.path))===after) throw Error("Identical note content already exists");
  }
  assertHeadroom(Buffer.byteLength(after)+Buffer.byteLength(before??"")*3+32_000);
  const token=crypto.randomBytes(32).toString("hex"),expires=Date.now()+TTL;
  store().prepare("INSERT INTO safe_edit_operations VALUES(?,?,?,?,?,?,?,?,?,'preview',NULL,NULL)").run(p.operationId,actor,storedPayload,before??"",after,sha256(before??""),sha256(after),sha256(token),expires);
  log(p.operationId,actor,"preview",{path:p.path,beforeHash:sha256(before??""),afterHash:sha256(after),reason:p.reason});
  return {...publicPreview(row(p.operationId)),previewToken:token};
}
// Only ordinary historical body replacements can use this path. A normal
// preview retry requires the full original envelope and has different rules.
export function repreviewPendingReplace(input:unknown,actor:string,assertCurrent:()=>void) {
  assertEnabled();
  const args=pendingReplaceSchema.parse(input);
  const refuse=():never=>{throw Error("Pending replacement requires reconciliation");};
  if(!/^oauth:.+/.test(actor)) refuse();
  assertCurrent();
  const lock=path.join(env.dataDir,"safe-edit.lock");
  fs.mkdirSync(lock,{mode:0o700});
  try {
    const d=store();
    return d.transaction(()=>{
      const r=owned(args.operationId,actor);
      if(r.id!==args.operationId || r.status!=="preview" || r.receipt!==null ||
         r.before_hash!==args.expectedBeforeHash || r.after_hash!==args.expectedAfterHash ||
         typeof r.before_text!=="string" || typeof r.after_text!=="string" ||
         sha256(r.before_text)!==r.before_hash || sha256(r.after_text)!==r.after_hash ||
         typeof r.token_hash!=="string" || !/^[a-f0-9]{64}$/.test(r.token_hash) || !Number.isSafeInteger(r.expires) || r.expires<=0 ||
         (r.approval!==null && !/^admin:.+/.test(r.approval))) refuse();

      // Same strict schema and serialization as preview(). No dropped fields,
      // implicit defaults, canonical markers, duplicate keys or client overrides.
      const p=previewSchema.parse(JSON.parse(r.payload));
      if(JSON.stringify(p)!==r.payload || p.change.kind!=="replace" ||
         p.operationId!==r.id || p.path!==args.path || r.id.startsWith("ICW-")) refuse();
      // The initial preview audit can contradict a well-formed but inconsistent
      // reason or path. It never substitutes for the private request or evidence.
      const events=d.prepare("SELECT actor,detail FROM safe_edit_events WHERE operation_id=? AND event='preview' LIMIT 2")
        .all(r.id) as {actor:string;detail:string}[];
      if(events.length>1) refuse();
      if(events.length) {
        const pin=JSON.parse(events[0].detail);
        if(events[0].actor!==actor || pin.path!==p.path || pin.reason!==p.reason ||
           pin.beforeHash!==r.before_hash || pin.afterHash!==r.after_hash) refuse();
      }
      const t=target(p.path);
      if(t.rel!==p.path || !/^10_Knowledge\/(Company Research|Industry and Concepts|Macro and Markets)\/[^/]+\.md$/.test(t.rel) ||
         /investment review - |current thesis|evidence register|company evolution|decision ledger|portfolio|trade records/i.test(path.basename(t.rel)) ||
         d.prepare("SELECT 1 FROM safe_edit_operations WHERE status='writing' AND json_extract(payload,'$.path')=?").get(t.rel)) refuse();
      // Compare exact UTF-8 bytes, including any newly introduced BOM.
      if(read(t.abs,true)!==r.before_text) refuse();
      const fm=document(r.before_text).data;
      if(fm.type!=="knowledge_note" || fm.status!=="historical_analysis" ||
         fm.source_type!=="chatgpt_history" || fm.verification!=="not_reverified" ||
         ["protected","restricted","rights_hold","intake_id","bound_intake_id","canonicalProducer","canonicalResumeRequired"].some(k=>Object.hasOwn(fm,k)) ||
         requiresApproval(r)) refuse();
      assertResearchSelection([p,r.before_text]);
      if(validateChange(p,r.before_text,actor)!==r.after_text) refuse();
      assertHeadroom(Buffer.byteLength(r.after_text)+Buffer.byteLength(r.before_text)*3+32_000);

      const expires=Date.now()+TTL;
      const reviewed=publicPreview({...r,expires,approval:null});
      if(reviewed.warnings.length || read(t.abs,true)!==r.before_text) refuse();
      assertCurrent();
      const token=crypto.randomBytes(32).toString("hex");
      const result=d.prepare(`UPDATE safe_edit_operations SET token_hash=?,expires=?,approval=NULL
        WHERE id=? AND actor=? AND status='preview' AND receipt IS NULL
          AND before_hash=? AND after_hash=? AND payload=? AND token_hash=?`)
        .run(sha256(token),expires,r.id,actor,r.before_hash,r.after_hash,r.payload,r.token_hash);
      if(result.changes!==1) refuse();
      log(r.id,actor,"preview_token_rotated",{path:t.rel,source:"pending_replace"});
      return {...reviewed,previewToken:token,retry:"token_rotated_previous_token_invalid"};
    }).immediate();
  } finally {fs.rmdirSync(lock);}
}

export function adminPreview(id:string) { assertEnabled();return publicPreview(row(id)); }
export function approve(id:string,adminId:string,afterHash:string) {
  assertEnabled();const r=row(id);
  if(r.status!=="preview"||Date.now()>r.expires||afterHash!==r.after_hash) throw Error("Approval expired or does not match the reviewed diff");
  store().prepare("UPDATE safe_edit_operations SET approval=? WHERE id=? AND status='preview'").run(`admin:${adminId}`,id);
  log(id,`admin:${adminId}`,"approved",{afterHash});return {approved:true};
}
function backupDir() {
  const dir=path.join(env.dataDir,"safe-edit-backups");
  try{fs.mkdirSync(dir,{mode:0o700});}catch(e){if((e as NodeJS.ErrnoException).code!=="EEXIST") throw e;}
  const stat=fs.lstatSync(dir);if(stat.isSymbolicLink()||!stat.isDirectory()) throw Error("Unsafe backup directory");
  return dir;
}
function backupPath(id:string) {return path.join(backupDir(),`${idSchema.parse(id)}.md`);}
function durable(file:string,content:string) {
  const fd=fs.openSync(file,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);
  try{fs.writeFileSync(fd,content);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
}
function syncDir(dir:string) {const fd=fs.openSync(dir,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}}
function backup(r:RecordRow,p:PreviewInput) {
  const name=backupPath(r.id);
  if(fs.existsSync(name)) {if(sha256(fs.readFileSync(name))!==r.before_hash) throw Error("Existing backup checksum mismatch");}
  else durable(name,r.before_text);
  const manifest=path.join(backupDir(),`${r.id}.json`);
  const value=JSON.stringify({operationId:r.id,path:p.path,actor:r.actor,scopes:["vault:read","vault:edit"],at:new Date().toISOString(),beforeHash:r.before_hash,afterHash:r.after_hash,reason:p.reason});
  if(!fs.existsSync(manifest)) durable(manifest,value);
  syncDir(backupDir());
}
// All names used after opening the directory are anchored to that descriptor,
// not a re-resolved ancestor. create uses link(2) for no-clobber publication.
function atomic(r:RecordRow,p:PreviewInput) {
  const {abs}=target(p.path),dir=path.dirname(abs);
  const fd=fs.openSync(dir,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);
  let temp="";
  try {
    assertDescriptorInVault(fd);
    const anchored=`/proc/self/fd/${fd}`,dest=path.join(anchored,path.basename(abs));
    const absent=startsAbsent(p,r.actor);
    if(sha256(read(abs)??"")!==r.before_hash||(absent&&fs.existsSync(dest))) throw Error("Version conflict before atomic write");
    if(p.change.kind==="delete") {
      const current=fs.statSync(dir),opened=fs.fstatSync(fd);
      if(current.ino!==opened.ino||current.dev!==opened.dev) throw Error("Parent folder changed during edit");
      fs.unlinkSync(dest);fs.fsyncSync(fd);return;
    }
    temp=path.join(anchored,`.safe-edit-${r.id}-${crypto.randomBytes(8).toString("hex")}.tmp`);
    durable(temp,r.after_text);
    if(sha256(read(abs)??"")!==r.before_hash) throw Error("Version conflict before publish");
    const current=fs.statSync(dir),opened=fs.fstatSync(fd);
    if(current.ino!==opened.ino||current.dev!==opened.dev) throw Error("Parent folder changed during edit");
    if(absent) fs.linkSync(temp,dest);
    else fs.renameSync(temp,dest);
    fs.fsyncSync(fd);
  } finally {if(temp) fs.rmSync(temp,{force:true});fs.closeSync(fd);}
}
/** Recover the actual actor-bound journal receipt when later analysis reuses an immutable Source. */
export function writtenOperationFor(path: string, afterHash: string, actor: string): string | undefined {
  const record = store().prepare(`SELECT id FROM safe_edit_operations
    WHERE status='written' AND actor=? AND after_hash=? AND json_extract(payload,'$.path')=?
    ORDER BY rowid DESC LIMIT 1`).get(actor, afterHash, path) as {id:string} | undefined;
  return record?.id;
}

// Diagnostic eligibility is journal-only. Do not call store()/owned() here:
// their lazy DDL is appropriate for ordinary status, never for this probe.
export function ownsCanonicalCreate(id:string, actor:string):boolean {
  if (!/^ICW-[a-f0-9]{32}$/.test(id)) return false;
  try {
    const r=db().prepare(`SELECT id,payload,before_text,before_hash,after_text,after_hash,receipt
      FROM safe_edit_operations WHERE id=? AND actor=? AND status='written'`).get(id,actor) as RecordRow|undefined;
    if (!r || r.id!==id || !r.receipt || r.before_text!=="" || r.before_hash!==sha256("") ||
        typeof r.after_text!=="string" || sha256(r.after_text)!==r.after_hash) return false;
    const p=JSON.parse(r.payload), a=JSON.parse(r.receipt);
    if (p.operationId!==id || typeof p.path!=="string" || p.change?.kind!=="create" ||
        p.change.content!==r.after_text || a.operationId!==id || a.path!==p.path ||
        a.beforeHash!==r.before_hash || a.afterHash!==r.after_hash || a.write!=="written" ||
        a.readback!=="verified" || a.reindex!=="verified") return false;
    const source=/^00_Inbox\/ChatGPT\/Investment Intake - (IN-[A-F0-9]{16})\.md$/.exec(p.path);
    const review=/^10_Knowledge\/(?:Company Research|Industry and Concepts|Macro and Markets)\/Investment Review - [^/]+ - (IN-[A-F0-9]{16})\.md$/.exec(p.path);
    const intakeId=source?.[1] ?? review?.[1];
    if (!intakeId) return false;
    const proof=producerProof({intakeId,kind:source?"source_intake":"canonical_review"},actor,id,p.path,r.after_hash);
    return p.canonicalProducer===proof && a.canonicalApplied===proof;
  } catch { return false; }
}

export function status(id:string,actor:string) {
  const r=owned(id,actor);
  return {operationId:id,status:r.status,path:(JSON.parse(r.payload) as PreviewInput).path,
    beforeHash:r.before_hash,afterHash:r.after_hash,receipt:r.receipt?JSON.parse(r.receipt):null};
}
// Server-only synchronous precondition, evaluated inside the writer lock.
// Never expose this as a tool input or use it to relax existing CAS checks.
export function apply(input:unknown,actor:string,revalidateBeforeWrite?:()=>void,producer?:Producer) {
  assertEnabled();const args=applySchema.parse(input),r=owned(args.operationId,actor);
  if(!crypto.timingSafeEqual(Buffer.from(sha256(args.previewToken),"hex"),Buffer.from(r.token_hash,"hex"))||args.expectedHash!==r.before_hash) throw Error("Invalid preview token or expected hash");
  if(r.status==="written") return status(r.id,actor);
  if(Date.now()>r.expires) throw Error("Preview expired; review a fresh diff");
  if(requiresApproval(r)&&!r.approval) throw Error("Explicit admin approval of this exact thesis diff is required; open approvalUrl");
  const p=JSON.parse(r.payload) as PreviewInput & {canonicalResumeRequired?:boolean;canonicalProducer?:string};
  if(p.canonicalResumeRequired===true && !revalidateBeforeWrite)
    throw Error("Canonical resume token requires canonical apply and locked revalidation");
  if(revalidateBeforeWrite && p.canonicalResumeRequired!==true)
    throw Error("Canonical resume requires a fresh marked preview");
  const proof=producer && producerProof(producer,actor,r.id,p.path,r.after_hash);
  if(p.canonicalProducer!==proof || (producer && (p.change.kind!=="create" || p.change.content!==r.after_text ||
      sha256(r.after_text)!==r.after_hash || p.operationId!==r.id)))
    throw Error("Canonical producer requires matching canonical prepare and apply");
  if(isResearchPath(p.path)) assertResearchSelection([p,r.before_text,r.after_text]);
  if(r.status==="writing") throw Error("Interrupted write: inspect receipt and backup; do not replay without recovery review");
  // Cross-process lock deliberately has no stale timeout. A crash requires
  // administrator recovery, rather than silently racing an unknown writer.
  const lock=path.join(env.dataDir,"safe-edit.lock");
  fs.mkdirSync(lock,{mode:0o700});
  try {
    // A rotation can finish between the initial token check and lock acquisition.
    // Do not consume a superseded token or a cleared approval from that snapshot.
    const locked=owned(r.id,actor);
    if(locked.token_hash!==r.token_hash || locked.status!==r.status || locked.approval!==r.approval ||
       locked.expires!==r.expires || Date.now()>locked.expires) throw Error("Preview changed or expired before write");
    const {abs}=target(p.path),current=read(abs);
    if((startsAbsent(p,actor)?current!==null:current===null)||sha256(current??"")!==r.before_hash) throw Error("Version conflict: re-preview; another writer changed this note");
    revalidateBeforeWrite?.();
    checkEvidence(p,current??"");
    document(r.after_text);assertHeadroom(Buffer.byteLength(r.before_text)*2+Buffer.byteLength(r.after_text)+64_000);
    backup(r,p);
    const receipt={operationId:r.id,path:p.path,beforeHash:r.before_hash,afterHash:r.after_hash,
      writtenAt:null as string|null,write:"pending",readback:"pending",reindex:"pending",
      sync:"unverified",remoteSync:"unverified",mobileSync:"unverified",backup:`safe-edit-backups/${r.id}.md`,
      approval:r.approval,review:p.evidence??null};
    store().prepare("UPDATE safe_edit_operations SET status='writing',receipt=? WHERE id=?").run(JSON.stringify(receipt),r.id);
    log(r.id,actor,"write_started",{path:p.path,beforeHash:r.before_hash,afterHash:r.after_hash});
    const landed=()=>{const now=read(abs);return p.change.kind==="delete"?now===null:now!==null&&sha256(now)===r.after_hash;};
    try {
      atomic(r,p);
      receipt.write="written";receipt.writtenAt=new Date().toISOString();
      if(!landed()) throw Error("Readback hash mismatch; backup retained");
      receipt.readback="verified";
      if(p.change.kind==="delete") forgetModification(p.path);else recordLocalModification(p.path);
      reindexPath(p.path);
      const indexed=store().prepare("SELECT mtime,size FROM notes WHERE path=?").get(p.path) as {mtime:number;size:number}|undefined;
      if(p.change.kind==="delete") receipt.reindex=indexed?"unverified":"verified";
      else receipt.reindex=indexed?.size===Buffer.byteLength(r.after_text)&&indexed.mtime===Math.round(fs.statSync(abs).mtimeMs)?"verified":"unverified";
      store().transaction(()=>{
        // Only a completed canonical apply can attest the producer. Never
        // include the attestation in an interrupted or preview receipt.
        const completed=proof?{...receipt,canonicalApplied:proof}:receipt;
        if(p.evidence) store().prepare("INSERT OR IGNORE INTO safe_edit_claims VALUES(?,?,?,?,?)").run(eventKey(p.evidence),sha256(p.evidence.delta.trim()),p.path,p.evidence.verification,r.id);
        store().prepare("UPDATE safe_edit_operations SET status='written',receipt=? WHERE id=?").run(JSON.stringify(completed),r.id);
        log(r.id,actor,"written",{path:p.path,beforeHash:r.before_hash,afterHash:r.after_hash});
      })();
    } catch(e) {
      // A rename may have happened even when fsync/readback/index fails.
      // Persist truthful stages; never roll over a concurrent device edit.
      if(landed()) {receipt.write="written";receipt.writtenAt??=new Date().toISOString();}
      store().prepare("UPDATE safe_edit_operations SET receipt=? WHERE id=?").run(JSON.stringify(receipt),r.id);
      log(r.id,actor,"interrupted",{path:p.path,write:receipt.write});throw e;
    }
    return status(r.id,actor);
  } catch(e) {log(r.id,actor,"refused",{path:p.path});throw e;}
  finally {fs.rmdirSync(lock);}
}
