import fs from "node:fs";
import { searchVault } from "./queries";
import { db } from "../db";
import { readNote } from "./notes";
import { resolveNotePath } from "./paths";
import { extractStructure, splitFrontmatter } from "./markdown";
import { inspectCanonicalKnowledgeMetadata, type SchemaInspection } from "./investment-knowledge-schema";

export type Focus = "earnings" | "broker" | "tam" | "macro" | "thesis" | "general";
export type Role = "rules" | "thesis" | "evidence_register" | "timeline" | "company" | "industry" | "source" | "research" | "archive";
export interface Input { question: string; issuers?: string[]; industry?: string; focus?: Focus; maxNotes?: number; maxChars?: number }
export interface Item { path: string; role: Role; declaredVerification: string|null; declaredEventDate: string|null; declaredPublishedAt: string|null; score: number; excerpt: string; line: number; truncated: boolean; counterEvidenceExcerptIncluded: boolean; schemaCompatibility: SchemaInspection }
export interface Pack { status: "retrieval_only_not_verified"; question: string; issuers: string[]; focus: Focus; industry: string|null; items: Item[]; considered: number; selected: number; excerptChars: number; incomplete: string[]; omitted: string[]; warnings: string[] }

export function roleOf(path: string): Role {
  if (path.includes("Evidence and Update Rules")) return "rules";
  if (/^05_Thesis\/.*Current Thesis/i.test(path)) return "thesis";
  if (/^05_Thesis\/.*Evidence Register/i.test(path)) return "evidence_register";
  if (/Company Evolution - |00_Investment_Evolution_Master/.test(path)) return "timeline";
  if (path.startsWith("01_Companies/")) return "company";
  if (/^02_Industries_Themes\/|^03_Concepts\/|TAM_Vintage|Economic_Transmission/.test(path)) return "industry";
  if (/Primary Evidence - |07_Sources\/Company Filings\/|07_Sources\/Earnings\//.test(path)) return "source";
  if (path.startsWith("07_Sources/ChatGPT/")) return "archive";
  return "research";
}
const base: Record<Role, number> = { rules: 40, thesis: 100, evidence_register: 95, timeline: 85, company: 65, industry: 65, source: 87, research: 35, archive: 8 };
const quota: Partial<Record<Role, number>> = { rules: 1, thesis: 2, evidence_register: 2, timeline: 3, company: 3, industry: 3, source: 4, archive: 1 };
function terms(s: string): string[] {
  return [...new Set((s.match(/[\p{L}\p{N}][\p{L}\p{N}_.-]{1,35}/gu) || []).map(x=>x.toUpperCase()))].slice(0,10);
}
// Scope the candidate set before ranking. A ticker mentioned as a broker
// in somebody else's research is not evidence about the issuer's business.
function namedIssuers(path: string): string[] {
  const file=path.split("/").at(-1)??"";
  if(path.startsWith("01_Companies/")){const t=file.match(/^([A-Z][A-Z0-9.-]{0,11})\.md$/)?.[1];return t?[t]:[];}
  if(path.startsWith("05_Thesis/")){const t=file.match(/^([A-Z][A-Z0-9.-]{0,11}) - (?:Current Thesis|Evidence Register)/)?.[1];return t?[t]:[];}
  const structured=file.match(/^(?:Company Evolution - |Company - |Primary Evidence - )([A-Z][A-Z0-9.-]{0,11})(?:\s|\.md)/)?.[1];
  if(structured)return [structured];
  // Many Company Research titles list the covered issuer before a broker.
  // E.g. "ASML - JPM Q3 Preview" concerns ASML, not the bank JPM.
  // Reject obvious generic metric acronyms and source/vintage IDs; this is a
  // conservative title heuristic, not proof of an issuer's legal identity.
  if(path.startsWith("10_Knowledge/Company Research/")){
    // Archived company research declares its primary company in frontmatter.
    // A title like "CrowdStrike × CLEAR" otherwise returns CLEAR as the first
    // all-caps token and incorrectly excludes the CRWD research event.
    const indexed=db().prepare("SELECT frontmatter FROM notes WHERE path=?").get(path) as
      {frontmatter:string|null}|undefined;
    if(indexed?.frontmatter){
      try {
        const fm=JSON.parse(indexed.frontmatter) as Record<string,unknown>;
        const declared=Array.isArray(fm.company)?fm.company:[fm.company];
        const tagged=declared.filter((v):v is string=>typeof v==="string")
          .map(v=>v.trim().toUpperCase()).filter(v=>/^[A-Z][A-Z0-9.-]{0,11}$/.test(v));
        if(tagged.length)return [...new Set(tagged)];
      }catch{/* Invalid legacy metadata falls back to conservative filename inference. */}
    }
    const codes=[...file.matchAll(/(?:^|[^A-Za-z0-9])([A-Z][A-Z0-9]{1,7})(?=[^A-Za-z0-9]|$)/g)]
      .map(x=>x[1]).filter(x=>!/^(?:P\d+|F\d+|Q\d+|FY\d+|USD|GDP|EPS|FCF|OCF|ROIC|BOM|TAM|GPU|CPU|CPO|NPO|ROI|CEO|CFO|IR|US|AI|DC)$/.test(x));
    return codes.slice(0,1);
  }
  return [];
}
const STOP_SCOPE = new Set(["AND","THE","WITH","FROM","FOR","MARKET","MARKETS","MACRO","ECONOMY","ECONOMIC","INDUSTRY","GLOBAL","FINANCIAL","COMPANY","RESEARCH","STOCK","EQUITY","AND"]);
function topicTerms(s: string): string[] { return terms(s).filter(t=>!STOP_SCOPE.has(t)); }
function issuerTokenInTitle(path: string, issuers: string[]) {
  const name=path.split("/").at(-1)?.toUpperCase()??"";
  return issuers.some(t=>name.split(/[^A-Z0-9]+/).includes(t));
}
// When user asks about a *country*, a casual mention in a Japan/US
// headline is not sufficient relevance for a country-specific macro brief.
// Retain topic-named notes and explicit country-tagged metadata; broader
// regional documents require separate query/review rather than silent mixing.
function explicitMacroScope(path: string, topic: string): boolean {
  const title=(path.split("/").at(-1)||"").normalize("NFC").toUpperCase();
  const t=topic.normalize("NFC").toUpperCase();
  const isBoundary=(c:string|undefined)=>!c||!/[\p{L}\p{N}]/u.test(c);
  for(let at=title.indexOf(t);at>=0;at=title.indexOf(t,at+1)){
    if(isBoundary(title[at-1])&&isBoundary(title[at+t.length]))return true;
  }
  const row=db().prepare("SELECT frontmatter FROM notes WHERE path = ?").get(path) as {frontmatter:string|null}|undefined;
  if(!row?.frontmatter)return false;
  try {
    const fm=JSON.parse(row.frontmatter) as Record<string,unknown>;
    const fields=[fm.country,fm.entity,fm.geography,fm.region].flatMap(x=>Array.isArray(x)?x:[x]);
    return fields.some(x=>typeof x==="string"&&x.trim().normalize("NFC").toUpperCase()===t);
  }catch{return false;}
}
function hasDeclaredMacroPrimary(path:string):boolean {
  const row=db().prepare("SELECT frontmatter FROM notes WHERE path = ?").get(path) as {frontmatter:string|null}|undefined;
  if(!row?.frontmatter)return false;
  try {
    const fm=JSON.parse(row.frontmatter) as Record<string,unknown>;
    const tier=(typeof fm.source_type==="string"?fm.source_type:typeof fm.source_tier==="string"?fm.source_tier:"").toLowerCase();
    const source=[fm.original_source,fm.primary_url,fm.source_url].find(x=>typeof x==="string"&&/^https:\/\//.test(x));
    return tier==="primary"&&typeof source==="string";
  }catch{return false;}
}
function exists(path: string): boolean {
  try { return fs.existsSync(resolveNotePath(path)); } catch { return false; }
}
function selectedLines(raw: string, search: string[], max: number, role: Role) {
  const lines = raw.split(/\r?\n/);
  let index = 0, maxHits = 0;
  for (let i = 0; i < Math.min(lines.length, 1200); i++) {
    const lower = lines[i].toLowerCase();
    const hits = search.filter(t => t.length > 1 && lower.includes(t.toLowerCase())).length;
    if (hits > maxHits) { index = i; maxHits = hits; }
  }
  const start = index > 15 ? Math.max(0,index-2) : 0;
  const firstEnd = Math.min(lines.length,start+12);
  let excerpt = `[Source lines ${start+1}-${firstEnd}]\n` + lines.slice(start,firstEnd).join("\n");
  let counterEvidenceExcerptIncluded = false;
  // Anchor contradictory evidence even when the highest lexical match is in
  // a note's introduction. Source line labels prevent disjoint snippets from
  // appearing to be one continuous quotation.
  if ((role==="thesis" || role==="evidence_register" || role==="source" || role==="research") && max>=700) {
    const counter = lines.findIndex((s,i) => i < 1200 &&
      /^\s*#{1,6}\s+.*(counter[- ]?evidence|contradict|invalidation|ข้อขัดแย้ง|ข้อโต้แย้ง|ความเสี่ยง)/i.test(s));
    if (counter>=0 && (counter<start || counter>=firstEnd)) {
      const secondEnd = Math.min(lines.length,counter+8);
      const addition = `\n\n[Counter-evidence / risk section: source lines ${counter+1}-${secondEnd}]\n` +
        lines.slice(counter,secondEnd).join("\n");
      const space = max-excerpt.length;
      if (space>100) {
        excerpt += addition.slice(0,space);
        counterEvidenceExcerptIncluded = true;
      }
    } else if(counter>=start && counter<firstEnd) {
      counterEvidenceExcerptIncluded = true;
    }
  }
  const clipped=excerpt.slice(0,max);
  return {
    excerpt:clipped,line:start+1,
    truncated:start>0 || firstEnd<lines.length || clipped.length<excerpt.length,
    counterEvidenceExcerptIncluded,
  };
}
function dateOf(v: unknown) { return typeof v==="string" && /^\d{4}-\d{2}-\d{2}/.test(v) ? v : null; }
function declared(raw: string, notePath: string) {
  const f = splitFrontmatter(raw).data as Record<string,unknown>;
  return { declaredVerification:typeof f.verification==="string"?f.verification:null, declaredEventDate:dateOf(f.event_date), declaredPublishedAt:dateOf(f.published_at), schemaCompatibility: inspectCanonicalKnowledgeMetadata(notePath,f) };
}
// ---- KME enhanced read-only coverage (opt-in) ------------------------------
// The MCP research tool opts in. Internal planners (writeback routing, claim
// review, decision packets) keep the legacy selection, score and excerpt
// contract above; enhanced discovery never changes an item's score.
export interface Options { coverage?: "legacy"|"enhanced" }
const INTAKE_SOURCE=/^00_Inbox\/ChatGPT\/Investment Intake - (IN-[A-F0-9]{16})\.md$/;
const ISSUER_REVIEW=/^10_Knowledge\/Company Research\/Investment Review - ([A-Z][A-Z0-9.-]{0,11}) - (IN-[A-F0-9]{16})\.md$/;
const LEGACY_INBOX=/^(00_Inbox\/ChatGPT\/[^/]+)\/[^/]+\.md$/;
const TICKER=/^[A-Z][A-Z0-9.-]{0,11}$/;
const DISCOVERY_LIMIT=24, RESERVED_MIN_CHARS=900, NAVIGATION_CHARS=700;
const GENERIC=new Set(["WHAT","WHICH","WHEN","WHERE","WHY","HOW","IS","ARE","WAS","WERE","THE","AND","OR","OF","TO","IN","ON","AT","BY","AS","IT","ITS","FOR","WITH","FROM","INTO","VERSUS","VS","ACROSS","THAN","THAT","THIS","THESE","DOES","DO","DID","NOT","BE"]);
function isNavigation(path:string){return path.includes("Evidence and Update Rules")||/00_Investment_Evolution_Master|(?:^|\/)Company - [^/]+\.md$/.test(path);}
// Issuers a legacy/inbox note DECLARES (frontmatter or a structured event key
// whose first segment is the issuer). Prose mentions never attribute.
function declaredIssuers(fm:Record<string,unknown>):string[]{
  const values=["company","companies","issuer","issuers","ticker","tickers","entity","entities"]
    .flatMap(k=>Array.isArray(fm[k])?fm[k] as unknown[]:[fm[k]]);
  const out=values.filter((v):v is string=>typeof v==="string").map(v=>v.trim().toUpperCase()).filter(v=>TICKER.test(v));
  if(typeof fm.event_key==="string"){const first=fm.event_key.split("|")[0].trim().toUpperCase();if(TICKER.test(first))out.push(first);}
  return [...new Set(out)];
}
interface Attribution { issuer:string; via:"canonical_review"|"review_source_link"|"linked_from_issuer_review"|"declared_metadata"; family:string; from?:string }
// A canonical Review contradicts its filename subject when it declares other
// issuers, or lists company hubs that exclude the subject's own hub.
function reviewConflict(fm:Record<string,unknown>,t:string):boolean{
  const declared=declaredIssuers(fm);
  if(declared.length&&!declared.includes(t))return true;
  const hubs=Array.isArray(fm.company_hubs)?fm.company_hubs.filter((x):x is string=>typeof x==="string"):[];
  return hubs.length>0&&!hubs.includes(`01_Companies/${t}.md`);
}
type Frontmatter=(path:string)=>Record<string,unknown>|null;
function familyOf(path:string){return INTAKE_SOURCE.exec(path)?.[1]??ISSUER_REVIEW.exec(path)?.[2]??LEGACY_INBOX.exec(path)?.[1]??path;}
// Bounded issuer evidence by structure, not lexical popularity: the issuer's
// canonical Reviews (exact filename subject), their declared same-intake
// Source, Inbox Sources linked from an issuer Review, and legacy Inbox notes
// with a declared issuer. A Source whose own Review names a different issuer
// is never re-attributed by a link. Links from the issuer hub, timeline or a
// primary note carry no relationship type: they are related pointers only.
function discoverIssuerEvidence(issuers:string[],pool:Map<string,number>,fmOf:Frontmatter){
  const attributed=new Map<string,Attribution>(),related=new Map<string,string>(),conflicted=new Set<string>(),notes:string[]=[];
  const subjectsFor=(id:string)=>(db().prepare("SELECT path FROM notes WHERE path GLOB ?")
    .all(`10_Knowledge/Company Research/Investment Review - * - ${id}.md`) as {path:string}[])
    .map(r=>ISSUER_REVIEW.exec(r.path)?.[1]).filter((x):x is string=>!!x);
  const otherIssuerOnly=(path:string,t:string)=>{
    const id=INTAKE_SOURCE.exec(path)?.[1];
    if(id){const subjects=subjectsFor(id);return subjects.length>0&&!subjects.includes(t);}
    const declared=declaredIssuers(fmOf(path)??{});
    return declared.length>0&&!declared.includes(t);
  };
  const attribute=(path:string,a:Attribution,boost:number)=>{
    // A Review's declared same-intake Source is the stronger relationship and
    // replaces an earlier body-link attribution of the same Source.
    const prior=attributed.get(path);
    if(!prior||a.via==="review_source_link"&&prior.via==="linked_from_issuer_review")attributed.set(path,a);
    pool.set(path,Math.max(pool.get(path)||0,boost));
  };
  const inboxLinks=(from:string)=>(db().prepare(
    "SELECT DISTINCT resolved_path AS p FROM links WHERE source_path=? AND resolved_path GLOB '00_Inbox/ChatGPT/*' ORDER BY resolved_path LIMIT ?"
  ).all(from,DISCOVERY_LIMIT) as {p:string}[]).map(r=>r.p).filter(p=>INTAKE_SOURCE.test(p)||LEGACY_INBOX.test(p));
  const bounded=(rows:{path:string}[],what:string,t:string)=>{
    if(rows.length>DISCOVERY_LIMIT)notes.push(`${what} discovery reached its bound (${DISCOVERY_LIMIT}) for ${t}; further notes may exist.`);
    return rows.slice(0,DISCOVERY_LIMIT).map(r=>r.path);
  };
  for(const t of issuers){
    const prefix=`10_Knowledge/Company Research/Investment Review - ${t} - `;
    const reviews=bounded(db().prepare("SELECT path FROM notes WHERE substr(path,1,?)=? ORDER BY path LIMIT ?")
      .all(prefix.length,prefix,DISCOVERY_LIMIT+1) as {path:string}[],"Issuer canonical Review",t).filter(p=>ISSUER_REVIEW.test(p));
    for(const review of reviews){
      const id=ISSUER_REVIEW.exec(review)![2];
      if(reviewConflict(fmOf(review)??{},t)){
        notes.push(`Issuer Review declares a different issuer than its filename subject ${t}: ${review}; not attributed, lineage not used.`);
        conflicted.add(review);continue;
      }
      attribute(review,{issuer:t,via:"canonical_review",family:id},30);
      const declared=fmOf(review)?.original_source_path;
      const sourceId=typeof declared==="string"?INTAKE_SOURCE.exec(declared)?.[1]:undefined;
      if(typeof declared==="string"&&sourceId&&sourceId!==id){
        notes.push(`Intake link mismatch: ${review} declares ${declared} (different intake); lineage from this Review not used.`);
        continue;
      }
      if(typeof declared==="string"&&sourceId){
        if(fmOf(declared)===null)notes.push(`Linked Source not indexed: ${declared} (declared by ${review}).`);
        else attribute(declared,{issuer:t,via:"review_source_link",family:id,from:review},20);
      }
      for(const target of inboxLinks(review))
        if(target!==declared&&!attributed.has(target)&&!otherIssuerOnly(target,t))
          attribute(target,{issuer:t,via:"linked_from_issuer_review",family:familyOf(target),from:review},20);
    }
    const primaryPrefix="08_Daily_Weekly/Research Indexes/Primary Evidence - "+t+" ";
    const issuerNotes=[`01_Companies/${t}.md`,`08_Daily_Weekly/Research Indexes/Company Evolution - ${t}.md`,
      ...(db().prepare("SELECT path FROM notes WHERE substr(path,1,?)=? ORDER BY path DESC LIMIT 12")
        .all(primaryPrefix.length,primaryPrefix) as {path:string}[]).map(r=>r.path)];
    for(const from of issuerNotes)for(const target of inboxLinks(from))
      if(!attributed.has(target)&&!related.has(target)&&!otherIssuerOnly(target,t))related.set(target,from);
    const legacy=bounded(db().prepare(
      "SELECT path FROM notes WHERE path GLOB '00_Inbox/ChatGPT/*/*' AND (instr(frontmatter,?)>0 OR instr(frontmatter,?)>0) ORDER BY path LIMIT ?"
    ).all(`"${t}"`,`"${t}|`,DISCOVERY_LIMIT+1) as {path:string}[],"Legacy Inbox declared-issuer",t);
    for(const path of legacy)if(LEGACY_INBOX.test(path)&&declaredIssuers(fmOf(path)??{}).includes(t))
      attribute(path,{issuer:t,via:"declared_metadata",family:familyOf(path)},25);
  }
  return {attributed,related,conflicted,notes,otherIssuerOnly};
}
// Issuer names only from explicit or curated sources: "Name (TICKER)" in the
// caller's question, the issuer hub's indexed aliases/name fields, or a hub
// heading of the form "Name (TICKER)". Generic corporate suffixes are dropped;
// nothing is inferred from co-mentions and no company is hard-coded.
const CORPORATE=new Set(["INC","INCORPORATED","CORP","CORPORATION","CO","COMPANY","COMPANIES","HOLDINGS","HOLDING","GROUP","LTD","LIMITED","PLC","SA","AG","NV","SE","LLC","THE","TECHNOLOGY","TECHNOLOGIES","TECH"]);
function issuerNames(t:string,question:string,fmOf:Frontmatter):string[][]{
  const esc=t.replace(/[.*+?^${}()|[\]\\-]/g,"\\$&"),names:string[]=[];
  for(const m of question.matchAll(new RegExp(`(\\p{Lu}[\\p{L}\\p{N}&'.-]*(?:\\s+\\p{Lu}[\\p{L}\\p{N}&'.-]*){0,4})\\s*\\(\\s*${esc}\\s*\\)`,"gu")))names.push(m[1]);
  const hubPath=`01_Companies/${t}.md`,hub=fmOf(hubPath)??{};
  for(const k of ["aliases","alias","company_name","name","legal_name"])
    for(const v of Array.isArray(hub[k])?hub[k] as unknown[]:[hub[k]])if(typeof v==="string")names.push(v);
  try{
    const row=db().prepare("SELECT notes_fts.headings AS h FROM notes_fts JOIN notes ON notes.rowid=notes_fts.rowid WHERE notes.path=?").get(hubPath) as {h:string|null}|undefined;
    const heading=new RegExp(`^(.+?)\\s*\\(\\s*${esc}\\s*\\)\\s*$`,"u").exec((row?.h??"").split("\n")[0]?.trim()??"");
    if(heading)names.push(heading[1]);
  }catch{/* optional curated heading */}
  const out=new Map<string,string[]>();
  for(const name of names){
    const tokens=(name.normalize("NFC").match(/[\p{L}\p{N}][\p{L}\p{N}&'.-]*/gu)||[]).map(x=>x.toUpperCase())
      .filter(x=>x!==t&&!CORPORATE.has(x)&&/\p{L}{2}/u.test(x)).slice(0,3);
    if(tokens.length)out.set(tokens.join(" "),tokens);
  }
  return [...out.values()].slice(0,4);
}
const RELATED_LIMIT=40;
// Bounded legacy Inbox search for an issuer: (explicit name OR ticker) AND any
// material question term, scoped to 00_Inbox/ChatGPT/. Results are related
// lexical candidates only, never issuer attribution or selected evidence.
function relatedLegacyInbox(t:string,names:string[][],material:string[],failures:string[],notes:string[]):string[]{
  const q=(x:string)=>`"${x.replace(/"/g,'""')}"`;
  const subject=[...names.map(ts=>"("+ts.map(q).join(" AND ")+")"),q(t)].join(" OR ");
  const expr=material.length?`(${subject}) AND (${material.map(q).join(" OR ")})`:`(${subject})`;
  const prefix="00_Inbox/ChatGPT/";
  try{
    const rows=(db().prepare("SELECT notes.path AS path FROM notes_fts JOIN notes ON notes.rowid=notes_fts.rowid WHERE notes_fts MATCH ? AND substr(notes.path,1,?)=? ORDER BY rank LIMIT ?")
      .all(expr,prefix.length,prefix,RELATED_LIMIT+1) as {path:string}[]).map(r=>r.path);
    if(rows.length>RELATED_LIMIT)notes.push(`Related legacy Inbox search reached its bound (${RELATED_LIMIT}) for ${t}; further related notes may exist.`);
    return rows.slice(0,RELATED_LIMIT).filter(p=>LEGACY_INBOX.test(p));
  }catch{
    failures.push(`Related legacy Inbox search failed for ${t} (operational failure, not a search with no matches); legacy Inbox coverage for ${t} is unknown.`);
    return [];
  }
}
// Distinct query-term matches in the indexed text of each candidate. Bounded
// (<=24 FTS queries over <=~100 known paths); never a semantic judgement.
function termRelevance(paths:string[],terms:string[],failed:string[]):Map<string,number>{
  const out=new Map(paths.map(p=>[p,0]));
  if(!paths.length||!terms.length)return out;
  try{
    const stmt=db().prepare(`SELECT notes.path AS path FROM notes_fts JOIN notes ON notes.rowid=notes_fts.rowid WHERE notes_fts MATCH ? AND notes.path IN (${paths.map(()=>"?").join(",")})`);
    for(const t of terms){
      try{for(const r of stmt.all(`"${t.replace(/"/g,'""')}"`,...paths) as {path:string}[])out.set(r.path,(out.get(r.path)||0)+1);}
      catch{failed.push("relevance:"+t);}
    }
  }catch{failed.push("relevance");}
  return out;
}
const COUNTER_HEADING=/^\s{0,3}#{1,6}\s+.*(counter[- ]?evidence|contradict|invalidation|\brisks?\b|ข้อขัดแย้ง|ข้อโต้แย้ง|ความเสี่ยง)/i;
const NAV_SECTION=/^\s{0,3}#{1,6}\s+.*\b(related|links?|see also|navigation|ingestion safety|evidence boundary)\b/i;
const FIGURE=/[%$€£฿]|\d(?:[.,]\d+)?\s*(?:bn|billion|mn|million|[bmk]|gw|mw|bps|x)\b|\|[^|\n]*\d[^|\n]*\|/i;
const LINK_LINE=/^\s*(?:[-*+]\s+|\d+\.\s+)?(?:\[\[|\[[^\]]*\]\(|https?:\/\/)/;
interface Excerpt { excerpt:string; line:number; truncated:boolean; counterEvidenceExcerptIncluded:boolean }
// Body-only, section-based excerpt with exact source line labels. Chooses
// substantive sections (query terms, figures; link-only/boilerplate sections
// discounted), reserves room for a real counter-evidence section, and sets
// counterEvidenceExcerptIncluded only when its heading AND a body line are
// fully visible. A note body that fits is returned whole.
function substantiveExcerpt(raw:string,search:string[],max:number):Excerpt&{counter:"none"|"included"|"not_visible"|"empty"|"links_only";counterLine:number}{
  const lines=raw.split(/\r?\n/);
  const parsed=splitFrontmatter(raw);
  const bodyStart=parsed.fmOffset>0&&lines.slice(parsed.fmOffset).some(s=>/[\p{L}\p{N}]/u.test(s))?parsed.fmOffset:0;
  const end=Math.min(lines.length,bodyStart+1200);
  const isHeading=(i:number)=>/^\s{0,3}#{1,6}\s/.test(lines[i]);
  const isContent=(i:number)=>!isHeading(i)&&/[\p{L}\p{N}]/u.test(lines[i]);
  // Counter-evidence counts only substantive text: a wiki link, Markdown link
  // (inline, or a reference to a defined label), a link reference definition
  // or a bare URL is a pointer, not visible counter-evidence.
  const label=(s:string)=>s.trim().toLowerCase().replace(/\s+/g," ");
  const REF_DEF=/^ {0,3}\[([^\]]+)\]:\s*\S/;
  const defined=new Set(lines.map(s=>REF_DEF.exec(s)?.[1]).filter((x):x is string=>!!x).map(label));
  const isSubstantive=(i:number)=>isContent(i)&&!REF_DEF.test(lines[i])&&
    (lines[i].replace(/\[\[[^\]]*\]\]|\[[^\]]*\]\([^)]*\)|https?:\/\/\S+/g," ")
      .replace(/\[([^\]]*)\](?:\[([^\]]*)\])?/g,(m,text:string,ref?:string)=>defined.has(label(ref||text))?" ":m)
      .match(/[\p{L}\p{N}]/gu)||[]).length>=8;
  const sections:{start:number;end:number;score:number;counter:boolean}[]=[];
  for(let s=bodyStart,i=bodyStart+1;i<=end;i++){
    if(i<end&&!isHeading(i))continue;
    if(i>s){
      const text=lines.slice(s,i).join("\n").toLowerCase();
      const content=[...Array(i-s).keys()].map(k=>k+s).filter(isContent);
      const hits=search.filter(t=>t.length>1&&text.includes(t.toLowerCase())).length;
      const figures=content.filter(k=>/\d/.test(lines[k])&&FIGURE.test(lines[k])).length;
      const linkShare=content.length?content.filter(k=>LINK_LINE.test(lines[k])).length/content.length:1;
      let score=content.length?(hits+1.5*Math.min(figures,8))*(1-0.75*linkShare):0;
      if(NAV_SECTION.test(lines[s]))score*=0.25;
      sections.push({start:s,end:i,score,counter:COUNTER_HEADING.test(lines[s])});
    }
    s=i;
  }
  const sectionHas=(x:{start:number;end:number},test:(i:number)=>boolean)=>lines.slice(x.start+1,x.end).some((_,k)=>test(x.start+1+k));
  const counterSection=sections.find(x=>x.counter&&sectionHas(x,isSubstantive))??sections.find(x=>x.counter&&sectionHas(x,isContent))??sections.find(x=>x.counter);
  const chosen=new Set<number>();
  let part:{i:number;n:number}|null=null;
  const render=()=>{
    const idx=[...chosen,...(part?[part.i]:[])].sort((a,b)=>a-b),out:string[]=[];
    for(let k=0;k<idx.length;){
      let j=k;while(j+1<idx.length&&idx[j+1]===idx[j]+1)j++;
      const a=idx[k],b=idx[j];
      const counter=counterSection&&a>=counterSection.start&&a<counterSection.end;
      out.push((counter?`[Counter-evidence / risk section: source lines ${a+1}-${b+1}]\n`:`[Source lines ${a+1}-${b+1}]\n`)+
        idx.slice(k,j+1).map(i=>part&&part.i===i?lines[i].slice(0,part.n):lines[i]).join("\n"));
      k=j+1;
    }
    return out.join("\n\n");
  };
  const add=(from:number,to:number,limit:number)=>{
    for(let i=from;i<to;i++){
      if(chosen.has(i))continue;
      chosen.add(i);
      if(render().length<=limit)continue;
      chosen.delete(i);
      if(!part&&lines[i].trim()){part={i,n:0};const room=limit-render().length;if(room>=60)part.n=room;else part=null;}
      return false;
    }
    return true;
  };
  if(lines.slice(bodyStart,end).join("\n").length+40<=max)add(bodyStart,end,max);
  else{
    if(counterSection&&lines.slice(counterSection.start+1,counterSection.end).some(s=>/[\p{L}\p{N}]/u.test(s)))
      add(counterSection.start,counterSection.end,Math.min(max,Math.max(400,Math.floor(max*0.35))));
    for(const sec of [...sections].sort((a,b)=>b.score-a.score||a.start-b.start)){
      if(sec===counterSection)continue;
      if(sec.score<=0||!add(sec.start,sec.end,max))break;
    }
    if(!chosen.size&&!(part as {i:number}|null))add(bodyStart,end,max);
  }
  const excerpt=render().slice(0,max);
  const content=[...Array(end-bodyStart).keys()].map(k=>k+bodyStart).filter(isContent);
  let counter:"none"|"included"|"not_visible"|"empty"|"links_only"="none",counterLine=-1;
  if(counterSection){
    counterLine=counterSection.start+1;
    const body=content.filter(i=>i>counterSection.start&&i<counterSection.end);
    const substantive=body.filter(isSubstantive);
    counter=!body.length?"empty":!substantive.length?"links_only":
      chosen.has(counterSection.start)&&substantive.some(i=>chosen.has(i))?"included":"not_visible";
  }
  const clipped=part as {i:number;n:number}|null; // assigned inside add()
  const first=Math.min(...chosen,clipped?.i??Infinity);
  return {excerpt,line:(Number.isFinite(first)?first:bodyStart)+1,
    truncated:clipped!==null||end<lines.length||content.some(i=>!chosen.has(i)),
    counterEvidenceExcerptIncluded:counter==="included",counter,counterLine};
}
export function buildInvestmentContextPack(req: Input, opts: Options = {}): Pack {
  const enhanced=opts.coverage==="enhanced";
  const question = req.question.trim().slice(0,1200);
  if (question.length<3) throw new Error("Question must contain at least 3 characters");
  const issuers = [...new Set((req.issuers||[]).map(s=>s.trim().toUpperCase()).filter(t=>/^[A-Z][A-Z0-9.-]{0,11}$/.test(t)))].slice(0,6);
  const focus = req.focus||"general";
  const maxNotes = Math.min(16,Math.max(5,req.maxNotes??11));
  const budget = Math.min(18000,Math.max(4500,req.maxChars??12000));
  const pool = new Map<string,number>();
  const macroScope = issuers.length===0 && focus==="macro";
  // Country/topic-only questions do not inherit company-thesis obligations.
  // Prefer the explicitly supplied scope over incidental query terms.
  const primaryTopic=topicTerms(req.industry||question)[0]??null;
  const needed = [
    "10_Knowledge/Research Methods/Investment OS - Evidence and Update Rules.md",
    ...(issuers.length?["08_Daily_Weekly/Research Indexes/00_Investment_Evolution_Master.md"]:[]),
    ...issuers.flatMap(t=>[
      "01_Companies/"+t+".md",
      "08_Daily_Weekly/Research Indexes/Company Evolution - "+t+".md",
      "05_Thesis/"+t+" - Current Thesis.md",
      "05_Thesis/"+t+" - Evidence Register.md",
    ]),
  ];
  const absent: string[] = [];
  for (const p of needed) { if (exists(p)) pool.set(p,120); else absent.push(p); }
  // Historical Company indexes exist in two legacy locations. Neither is a
  // current/approved Thesis, but both provide routes back to dated prior
  // conversations. A missing newer index must not hide the older one or be
  // reported as missing when the other location is present.
  for (const ticker of issuers) {
    const candidates=[
      "08_Daily_Weekly/Research Indexes/Company - "+ticker+".md",
      "10_Knowledge/Indexes/Company - "+ticker+".md"
    ];
    const present=candidates.filter(exists);
    if(present.length) for(const p of present)pool.set(p,120);
    else absent.push("No legacy Company Index found for "+ticker+" (both known locations checked).");
  }
  const linkedIndustryPaths=new Set<string>();
  // Retrieve existing, explicitly resolved Industry Hubs linked from the
  // issuer's canonical Timeline. A generic earnings query may contain no
  // industry search term, but the company already has a curator-reviewed
  // cross-link. Trust only the indexed exact resolved_path (not co-mentions).
  // If the caller explicitly provided industry scope, respect that choice.
  if(issuers.length && !req.industry){
    for(const ticker of issuers){
      const timeline="08_Daily_Weekly/Research Indexes/Company Evolution - "+ticker+".md";
      if(!exists(timeline))continue;
      const rows=db().prepare(
        "SELECT DISTINCT resolved_path FROM links WHERE source_path=? AND resolved_path LIKE ? ORDER BY resolved_path LIMIT 12"
      ).all(timeline,"02_Industries_Themes/%.md") as {resolved_path:string|null}[];
      for(const row of rows){
        const target=row.resolved_path;
        if(target && target.startsWith("02_Industries_Themes/") &&
           roleOf(target)==="industry" && exists(target)){
          pool.set(target,Math.max(pool.get(target)||0,116));
          linkedIndustryPaths.add(target);
        }
      }
    }
  }
  // Explicit issuer-source discovery: a broad "NVDA" lexical query can be
  // flooded by archived chat and miss the actual issuer IR reviews. Never
  // let search-result popularity determine whether primary documents exist.
  for (const ticker of issuers) {
    const prefix = "08_Daily_Weekly/Research Indexes/Primary Evidence - "+ticker+" ";
    const matches = db().prepare("SELECT path FROM notes WHERE substr(path,1,?)=? ORDER BY path DESC LIMIT 12")
      .all(prefix.length,prefix) as {path:string}[];
    for (const note of matches) if(exists(note.path)) pool.set(note.path,115);
  }
  const fmCache=new Map<string,Record<string,unknown>|null>();
  const fmOf:Frontmatter=(path)=>{
    if(!fmCache.has(path)){
      const row=db().prepare("SELECT frontmatter FROM notes WHERE path=?").get(path) as {frontmatter:string|null}|undefined;
      let value:Record<string,unknown>|null=null;
      if(row){try{value=row.frontmatter?JSON.parse(row.frontmatter) as Record<string,unknown>:{};}catch{value={};}}
      fmCache.set(path,value);
    }
    return fmCache.get(path)!;
  };
  const kme=enhanced&&issuers.length?discoverIssuerEvidence(issuers,pool,fmOf):null;
  const saturated:string[]=[];
  const searchTerms = [...new Set([...issuers,...topicTerms(req.industry||""),...terms(question)])].slice(0,12);
  const failed: string[] = [];
  const macroSubjectPaths = new Set<string>();
  if(macroScope && primaryTopic){
    const subject=topicTerms(question).filter(x=>x!==primaryTopic && x.length>=3)
      .filter(x=>!/^(?:WHAT|IS|ARE|THE|HOW|FOR|LATEST|OFFICIAL|THIRD|QUARTER|POLICY|2026|AND|MARKETS)$/.test(x)).slice(0,5);
    for(const word of subject){
      try{
        for(const h of searchVault(primaryTopic+" "+word,{limit:100}).hits)
          if(explicitMacroScope(h.path,primaryTopic))macroSubjectPaths.add(h.path);
      }catch{failed.push(primaryTopic+" "+word);}
    }
    // Direct indexed filename discovery avoids losing relevant country-titled
    // macro notes to the FTS relevance cutoff of the first 30 chat articles.
    const candidatePaths=db().prepare("SELECT path FROM notes WHERE instr(upper(path),?)>0 ORDER BY path DESC LIMIT 150")
      .all(primaryTopic) as {path:string}[];
    for(const r of candidatePaths){
      if((r.path.startsWith("10_Knowledge/Macro and Markets/")||r.path.startsWith("02_Industries_Themes/"))&&
         explicitMacroScope(r.path,primaryTopic) && exists(r.path))
        pool.set(r.path,Math.max(pool.get(r.path)||0,macroSubjectPaths.has(r.path)?60:22));
    }
  }
  const industryMatches = new Set<string>();
  if(issuers.length && req.industry){
    for(const topic of topicTerms(req.industry).slice(0,5)){
      try{const hits=searchVault(topic,{limit:100}).hits;if(enhanced&&hits.length>=100)saturated.push(topic);for(const hit of hits)industryMatches.add(hit.path);}
      catch{failed.push(topic);}
    }
  }
  // A generic term such as "earnings" must not quietly pull another issuer's
  // news into a company-specific pack. First discover exact issuer matches.
  const issuerPaths = new Set<string>();
  for (const ticker of issuers) {
    try {
      const hits=searchVault(ticker,{limit:100}).hits;
      if(enhanced&&hits.length>=100)saturated.push(ticker);
      for (const h of hits) issuerPaths.add(h.path);
    } catch { failed.push(ticker); }
  }
  for (const term of searchTerms) {
    try {
      const hits=searchVault(term,{limit:30}).hits;
      if(enhanced&&hits.length>=30)saturated.push(term);
      for (const [i,h] of hits.entries()) {
        // Enhanced: a legacy Inbox note is admitted only by a DECLARED issuer.
        if(kme&&!pool.has(h.path)&&LEGACY_INBOX.test(h.path)){
          const t=declaredIssuers(fmOf(h.path)??{}).find(x=>issuers.includes(x));
          if(t){kme.attributed.set(h.path,{issuer:t,via:"declared_metadata",family:familyOf(h.path)});pool.set(h.path,0);}
        }
        // Enhanced: a canonical Review is scoped by its filename subject before
        // declared metadata can route it, and must agree with that subject in
        // the index; selection reads every admitted one back (below).
        if(kme){
          const canonical=ISSUER_REVIEW.exec(h.path);
          if(canonical&&!kme.attributed.has(h.path)){
            if(kme.conflicted.has(h.path))continue;
            if(!issuers.includes(canonical[1])){
              if(namedIssuers(h.path).some(t=>issuers.includes(t))){
                kme.conflicted.add(h.path);
                kme.notes.push(`Canonical Review filename subject ${canonical[1]} is outside the requested issuers; its indexed metadata does not route it into scope: ${h.path}; not admitted through lexical search.`);
              }
              continue;
            }
            if(reviewConflict(fmOf(h.path)??{},canonical[1])){
              kme.conflicted.add(h.path);
              kme.notes.push(`Issuer Review declares a different issuer than its filename subject ${canonical[1]}: ${h.path}; not admitted through lexical search.`);
              continue;
            }
          }
        }
        const role=roleOf(h.path);
        const scopedIssuerNames=namedIssuers(h.path);
        if(issuers.length && scopedIssuerNames.length &&
          !scopedIssuerNames.some(t=>issuers.includes(t)))continue;
        if(issuers.length && role==="research" && !pool.has(h.path) &&
          (!h.path.startsWith("10_Knowledge/Company Research/") ||
           (req.industry && !industryMatches.has(h.path) &&
            // Enhanced: an explicit industry hint never silently drops
            // research whose primary issuer is the requested issuer.
            !(enhanced && scopedIssuerNames.some(t=>issuers.includes(t))))))continue;
        if(issuers.length && role==="industry" && req.industry &&
          !industryMatches.has(h.path))continue;
        // For generic company queries, a canonical Industry Hub merely
        // mentioning the issuer is NOT a business linkage. Require either
        // a resolved link from its own Company Timeline or clear title-topic
        // alignment with the user's stated query. This constraint applies
        // to curated 02_Industries hubs; 03_Concepts retain their prior scope.
        if(issuers.length && role==="industry" && !req.industry &&
           h.path.startsWith("02_Industries_Themes/") &&
           !linkedIndustryPaths.has(h.path)){
          const title=(h.path.split("/").at(-1)||"").replace(/\.md$/i,"").toUpperCase();
          const titleWords=new Set(title.split(/[^\p{L}\p{N}]+/u));
          const explicitWords=question.toUpperCase().split(/[^\p{L}\p{N}]+/u)
            .filter(w=>w.length>=4&&!issuers.includes(w));
          if(!explicitWords.some(w=>titleWords.has(w)))continue;
        }
        if(issuers.length && !issuerPaths.has(h.path) &&
          role!=="industry" && role!=="rules" && !pool.has(h.path)) continue;
        if(macroScope){
          // One shared word (e.g. "revenue") must not pull an unrelated issuer.
          if(!primaryTopic || !explicitMacroScope(h.path,primaryTopic))continue;
          if(role==="company"||role==="thesis"||role==="evidence_register"||
            (role==="timeline" && scopedIssuerNames.length>0)||
            h.path.startsWith("10_Knowledge/Company Research/"))continue;
        }
        pool.set(h.path,Math.max(pool.get(h.path)||0, 30-i));
        if (pool.size>200) break;
      }
    } catch { failed.push(term); }
  }
  // Promote same-event research whose headline contains the user's specific
  // subject (e.g. CrowdStrike + CLEAR), not older ticker-only summaries.
  // The ranking is a discovery hint, never a deduplication or source verdict.
  const subjectTerms=topicTerms(question).filter(t=>t.length>=4 && !/^[0-9]/.test(t) &&
    !issuers.includes(t) && !/^(?:HISTORICAL|ARCHIVE|RE-INGEST|UPDATE|LATEST|NEW|EVENT|TEST|VERIFY|SOURCE|CLAIM|NEWS|RESEARCH)$/.test(t));
  const rank = [...pool].map(([path,boost])=>{
    const role=roleOf(path);
    const companyBonus=issuerTokenInTitle(path,issuers)?22:0;
    const title=(path.split("/").at(-1)??"").normalize("NFC").toUpperCase();
    const eventTitleMatches=subjectTerms.filter(term=>title.split(/[^\p{L}\p{N}]+/u).includes(term)).length;
    const specificEventBonus=issuers.length && role==="research"
      ? Math.min(3,eventTitleMatches)*35:0;
    const macroBonus=macroScope && primaryTopic ?
      (explicitMacroScope(path,primaryTopic)?25:0) +
      (path.startsWith("10_Knowledge/Macro and Markets/")?25:0) +
      (macroSubjectPaths.has(path)?32:0) +
      // Ranking priority only: this note DECLARES a primary original URL.
      // It is not an independent or fresh verification of the claim.
      (hasDeclaredMacroPrimary(path)?65:0):0;
    const focusBonus=focus==="tam"&&/TAM|Industries|Concepts/.test(path)?20:
      focus==="broker"&&/Broker|Evolution|Research/.test(path)?17:
      focus==="earnings"&&/Primary Evidence|Event_Lineage/.test(path)?20:0;
    return {path,role,score:base[role]+boost+companyBonus+focusBonus+macroBonus+specificEventBonus-(role==="archive"?45:0)};
  }).sort((a,b)=>b.score-a.score||a.path.localeCompare(b.path));
  const relTerms=[...new Set((question.match(/[\p{L}\p{N}][\p{L}\p{N}_.-]{1,35}/gu)||[]).map(x=>x.toUpperCase()))]
    .filter(t=>!issuers.includes(t)&&!STOP_SCOPE.has(t)&&!GENERIC.has(t)).slice(0,24);
  const excerptTerms=enhanced?[...new Set([...issuers,...topicTerms(req.industry||""),...relTerms])].slice(0,24):searchTerms;
  // Enhanced: reserve 2-3 bounded slots for the most query-relevant issuer
  // evidence families (canonical Review + Source, declared legacy history);
  // declared chronology breaks ties, unknown dates stay unknown (never mtime).
  // Scores are untouched: reservation changes selection order only.
  const reserved=new Set<string>(),overflow:string[]=[];
  if(kme){
    const families=new Map<string,string[]>();
    for(const [path,a] of kme.attributed)if(pool.has(path)){const list=families.get(a.family)??[];list.push(path);families.set(a.family,list);}
    const primaries=[...families.values()].map(ps=>ps.find(p=>ISSUER_REVIEW.test(p))??[...ps].sort().find(p=>LEGACY_INBOX.test(p))??[...ps].sort()[0]);
    const relevance=termRelevance(primaries,relTerms,failed);
    const when=(p:string)=>{const f=fmOf(p)??{};return dateOf(f.event_date)??dateOf(f.published_at)??"";};
    const ordered=primaries.filter(p=>(relevance.get(p)||0)>0).sort((a,b)=>
      (relevance.get(b)||0)-(relevance.get(a)||0)||when(b).localeCompare(when(a))||a.localeCompare(b));
    const slots=maxNotes>=12?3:2;
    for(const p of ordered.slice(0,slots))reserved.add(p);
    overflow.push(...ordered.slice(slots,slots+3));
  }
  const items: Item[] = [];
  // Archived chat excerpts are a last resort and may repeat one issuer event.
  // Prefer current Thesis, original-source review and company evolution unless
  // the question explicitly asks to inspect archival history.
  const archivalRequested=/archiv|chatgpt|historical|ประวัติแชต|ย้อนหลัง|แชตเก่า/i.test(question);
  const substantialNonArchives=rank.filter(r=>!["archive","rules","timeline"].includes(r.role)).length;
  const allowArchived=archivalRequested||substantialNonArchives<2;
  const roleCounts=new Map<Role,number>();
  let remaining=budget;
  const omitted: string[]=[];
  let pending=reserved.size;
  const reservedFamilies=new Map([...reserved].map(p=>[kme?.attributed.get(p)?.family??p,p] as const));
  const readFailed:string[]=[],counterNotes:string[]=[],familyNotes:string[]=[],dynamicWarnings:string[]=[],lineageHolds:string[]=[];
  const heldPaths=new Set<string>(),lateFailures:string[]=[];
  // A lineage-attributed Source is admitted only while its CURRENT linking
  // Review reads back, keeps its filename issuer and still carries the
  // specific relationship (declared same-intake Source or wiki link).
  const reviewState=new Map<string,{raw:string|null;reason:string|null}>();
  // A historical link proves lineage only as a live-text wiki link of the
  // CURRENT Review, read by the vault's structure parser (no code spans, fenced
  // or indented code, or comments; a backslash-escaped bracket is literal
  // text), that the indexer's stored resolution maps to this Source, written
  // as its exact path or as a file name no other indexed file shares.
  let baseCounts:Map<string,number>|null=null;
  const provesLink=(from:string,body:string,target:string)=>{
    const live=extractStructure(body.replace(/\\[\\[]/g,m=>m==="\\["?"  ":m)).links;
    const resolved=db().prepare("SELECT resolved_path AS r FROM links WHERE source_path=? AND target=?");
    return live.some(w=>{
      if((resolved.get(from,w) as {r:string|null}|undefined)?.r!==target)return false;
      const n=w.replace(/\\/g,"/").normalize("NFC").toLowerCase(),t=target.toLowerCase();
      if(n===t||`${n}.md`===t)return true;
      if(n.includes("/"))return false;
      if(!baseCounts){
        baseCounts=new Map();
        for(const {p} of db().prepare("SELECT path AS p FROM notes UNION ALL SELECT path AS p FROM attachments").all() as {p:string}[]){
          const b=p.split("/").pop()!.toLowerCase();baseCounts.set(b,(baseCounts.get(b)||0)+1);
        }
      }
      return (baseCounts.get(n)||0)+(n.endsWith(".md")?0:baseCounts.get(`${n}.md`)||0)===1;
    });
  };
  const linkHold=(a:Attribution,target:string):string|null=>{
    const from=a.from!;
    let state=reviewState.get(from);
    if(!state){
      if(heldPaths.has(from)||readFailed.includes(from))state={raw:null,reason:"failed readback"};
      else try{
        const raw=readNote(from).content,fm=splitFrontmatter(raw).data as Record<string,unknown>;
        state=JSON.stringify(fm)!==JSON.stringify(fmOf(from)??{})?{raw:null,reason:"has indexed/physical metadata mismatch"}:
          reviewConflict(fm,a.issuer)?{raw:null,reason:"declares a different issuer"}:{raw,reason:null};
      }catch{state={raw:null,reason:"is unreadable"};}
      reviewState.set(from,state);
    }
    if(state.reason)return `linking Review ${from} ${state.reason}`;
    if(a.via==="review_source_link")
      return (splitFrontmatter(state.raw!).data as Record<string,unknown>).original_source_path===target?null:`linking Review ${from} no longer declares this Source`;
    return provesLink(from,splitFrontmatter(state.raw!).body,target)?null:
      `linking Review ${from} no longer links this Source (no live-text wiki link resolving unambiguously to it)`;
  };
  const familySelected=new Map<string,string[]>();
  for (const row of rank) {
    const isReserved=reserved.has(row.path);
    // Enhanced: every canonical Review, whatever its discovery route, carries
    // its filename identity into the physical readback below.
    const attribution=kme?.attributed.get(row.path),canonical=kme?ISSUER_REVIEW.exec(row.path):null;
    const identity:Attribution|undefined=attribution??(canonical?{issuer:canonical[1],via:"canonical_review",family:canonical[2]}:undefined);
    if (row.role==="archive" && !allowArchived) {omitted.push(row.path);continue;}
    // One selected item per legacy submission family; the reserved member wins.
    const sibling=attribution&&LEGACY_INBOX.test(row.path)?
      familySelected.get(attribution.family)?.[0]??(isReserved?undefined:reservedFamilies.get(attribution.family)):undefined;
    if(sibling){
      familyNotes.push(`Same submission family as ${sibling} (one origin, not independent; not selected): ${row.path}`);
      if(isReserved)pending--;
      omitted.push(row.path);continue;
    }
    // Non-reserved candidates leave room (notes and characters) for reserved ones.
    const hold=isReserved?0:pending;
    if (items.length+hold>=maxNotes||remaining-hold*RESERVED_MIN_CHARS<250) {if(isReserved)pending--;omitted.push(row.path);continue;}
    const n=roleCounts.get(row.role)||0;
    if(!isReserved&&n>=(quota[row.role]??4)){omitted.push(row.path);continue;}
    try {
      const raw=readNote(row.path).content;
      // Enhanced: attribution is asserted only if the physical note still
      // carries the indexed metadata/lineage it was attributed from.
      if(identity){
        const physical=splitFrontmatter(raw).data as Record<string,unknown>;
        const hold=JSON.stringify(physical)!==JSON.stringify(fmOf(row.path)??{})?"indexed/physical metadata mismatch":
          typeof physical.intake_id==="string"&&identity.family.startsWith("IN-")&&physical.intake_id!==identity.family?"intake id differs from path lineage":
          identity.via==="declared_metadata"&&!declaredIssuers(physical).includes(identity.issuer)?"declared issuer no longer present":
          identity.via==="canonical_review"&&!issuers.includes(identity.issuer)?"filename subject outside the requested issuers":
          identity.via==="canonical_review"&&reviewConflict(physical,identity.issuer)?"declares a different issuer than its filename subject":
          identity.from?linkHold(identity,row.path):null;
        if(hold){heldPaths.add(row.path);lineageHolds.push(`Attribution readback HOLD (${hold}; not selected, issuer identity not asserted): ${row.path}`);if(isReserved)pending--;continue;}
      }
      let excerpt:Excerpt;
      if(enhanced){
        const cap=Math.min(2000,remaining-hold*RESERVED_MIN_CHARS,isNavigation(row.path)?NAVIGATION_CHARS:2000);
        const {counter,counterLine,...visible}=substantiveExcerpt(raw,excerptTerms,cap);
        if(counter==="not_visible")counterNotes.push(`Counter-evidence/risk section present but not fully visible in the bounded excerpt; read full note: ${row.path} (source line ${counterLine})`);
        if(counter==="empty")counterNotes.push(`Counter-evidence/risk heading has no body text (not counted as included): ${row.path} (source line ${counterLine})`);
        if(counter==="links_only")counterNotes.push(`Counter-evidence/risk section contains only links, no substantive text (coverage incomplete; follow the linked notes): ${row.path} (source line ${counterLine})`);
        excerpt=visible;
      }else excerpt=selectedLines(raw,searchTerms,Math.min(2000,remaining),row.role);
      if(!excerpt.excerpt.trim()){if(isReserved)pending--;continue;}
      items.push({path:row.path,role:row.role,...declared(raw,row.path),score:row.score,...excerpt});
      roleCounts.set(row.role,n+1);remaining-=excerpt.excerpt.length;
      if(isReserved)pending--;
      if(attribution)familySelected.set(attribution.family,[...(familySelected.get(attribution.family)??[]),row.path]);
    } catch {
      // Enhanced: an operational read failure is reported, not hidden as a bounded omission.
      if(enhanced){readFailed.push(row.path);if(isReserved)pending--;}
      else omitted.push(row.path);
    }
  }
  const roles=new Set(items.map(x=>x.role));
  const incomplete=[...absent];
  if(issuers.length){
    if(!roles.has("thesis"))incomplete.push("No Current Thesis selected; owner-endorsed thesis is unknown.");
    if(!roles.has("evidence_register"))incomplete.push("No Evidence Register selected; prior claims may be missing.");
    if(!roles.has("source"))incomplete.push("No original issuer/filing source selected; primary claim verification required.");
    if(!roles.has("industry"))incomplete.push("No industry/TAM source selected; supply-chain effects may be incomplete.");
  }else if(macroScope){
    if(!items.some(x=>x.role!=="rules" && x.role!=="timeline"))
      incomplete.push("No country/theme-specific macro evidence selected; research coverage is incomplete.");
    if(!items.some(x=>hasDeclaredMacroPrimary(x.path)))
      incomplete.push("No source-declared primary macro/statistical evidence selected; verify the official data release before analysis.");
  }
  if(!enhanced&&failed.length)incomplete.push("Search failed on terms: "+failed.join(", "));
  if(enhanced){
    const selected=new Set(items.map(x=>x.path));
    const pointerNotes:string[]=[],relatedNotes:string[]=[];
    if(kme){
      const unread=(p:string)=>!selected.has(p)&&!heldPaths.has(p)&&!readFailed.includes(p);
      for(const p of reserved)if(unread(p))pointerNotes.push(`Indexed issuer evidence not selected within bounds (not read; lineage unconfirmed until the full note is read): ${p}`);
      for(const p of overflow)if(unread(p))pointerNotes.push(`Further indexed issuer evidence not selected within bounds (not read; lineage unconfirmed until the full note is read): ${p}`);
      for(const [family,members] of familySelected)
        if(members.length>1)dynamicWarnings.push(`Same source family ${family}: ${members.join(" + ")}. One origin; a Review is AI analysis of its Source, not independent corroboration.`);
      // Only a selected (read-back) Review vouches for its declared same-intake Source.
      for(const [p,a] of kme.attributed)
        if(a.via==="review_source_link"&&a.from&&selected.has(a.from)&&unread(p))
          pointerNotes.push(`Linked Source declared by the selected Review ${a.from} (same intake ${a.family}; Source not read; read for the original text): ${p}`);
      const unattributed=(p:string)=>!kme.attributed.has(p)&&!selected.has(p)&&!issuers.every(t=>kme.otherIssuerOnly(p,t));
      const lexical=[...issuerPaths].filter(p=>p.startsWith("00_Inbox/")&&!LEGACY_INBOX.test(p)&&unattributed(p)).slice(0,3);
      for(const p of lexical)pointerNotes.push(`Inbox issuer-term match, issuer attribution not established (no declared issuer, issuer Review or issuer-note link; not selected as evidence; verify before use): ${p}`);
      for(const [p,from] of [...kme.related].filter(([p])=>unattributed(p)).slice(0,3))
        relatedNotes.push(`Linked from issuer note ${from} (link type unverified; issuer attribution not established; not selected as evidence): ${p}`);
      // Legacy Inbox: ticker-window and explicit-name/topic matches, one pointer
      // per submission family; covered families (attributed/selected) skipped.
      const material=relTerms.filter(x=>!issuers.includes(x));
      const legacyHits=new Map<string,Set<string>>();
      const note=(p:string,how:string)=>{if(LEGACY_INBOX.test(p)&&unattributed(p)){const h=legacyHits.get(p)??new Set();h.add(how);legacyHits.set(p,h);}};
      for(const p of issuerPaths)note(p,"ticker term");
      for(const t of issuers){
        const names=issuerNames(t,question,fmOf);
        const nameTokens=new Set(names.flat());
        for(const p of relatedLegacyInbox(t,names,material.filter(x=>!nameTokens.has(x)),lateFailures,kme.notes))
          note(p,names.length?"issuer name/topic":"ticker/topic");
      }
      const covered=new Set([...kme.attributed.keys(),...selected].map(familyOf));
      const relevance=termRelevance([...legacyHits.keys()],material,failed);
      const families=new Map<string,{score:number;how:Set<string>}>();
      for(const [p,how] of legacyHits){
        const family=familyOf(p);
        if(covered.has(family))continue;
        const f=families.get(family)??{score:0,how:new Set<string>()};
        f.score=Math.max(f.score,relevance.get(p)||0);how.forEach(x=>f.how.add(x));families.set(family,f);
      }
      for(const [family,f] of [...families].sort((a,b)=>b[1].score-a[1].score||a[0].localeCompare(b[0])).slice(0,3)){
        const all=(db().prepare("SELECT path FROM notes WHERE substr(path,1,?)=? ORDER BY path LIMIT 8").all(family.length+1,family+"/") as {path:string}[]).map(r=>r.path);
        // A member that declares only other issuers is not part of this match:
        // neither its name nor its chronology is presented under the requested issuer.
        const members=all.filter(m=>{const d=declaredIssuers(fmOf(m)??{});return !d.length||d.some(t=>issuers.includes(t));});
        const excluded=all.length-members.length;
        const dates=[...new Set(members.map(m=>dateOf((fmOf(m)??{}).event_date)).filter((d):d is string=>!!d))];
        relatedNotes.push(`Related legacy Inbox submission family ${family}/ (${members.map(m=>m.slice(family.length+1)).join(", ")}): ${[...f.how].join(" + ")} lexical match only — issuer attribution not established; one origin, not independent; not selected as evidence; matched ${f.score} question term(s); declared event_date: ${dates.join(", ")||"unknown"}${excluded?`; ${excluded} member(s) declaring another issuer excluded from this pointer`:""}.`);
      }
    }
    const questionTerms=new Set((question.match(/[\p{L}\p{N}][\p{L}\p{N}_.-]{1,35}/gu)||[]).map(x=>x.toUpperCase()));
    if(questionTerms.size>10)incomplete.push(`Ordinary lexical discovery searched only the first 10 question terms (${questionTerms.size} distinct); up to 24 material terms are used only to rank issuer evidence and for the bounded related legacy Inbox search.`);
    if(saturated.length)incomplete.push(`Lexical search window saturated (top-N hits returned) for: ${[...new Set(saturated)].slice(0,8).join(", ")}; unobserved candidates may exist and few or zero selected results do not establish absence.`);
    if(kme)incomplete.push(...kme.notes.slice(0,8));
    if(readFailed.length)incomplete.push(`Read failed (operational failure, not a bounded omission): ${readFailed.slice(0,8).join("; ")}`);
    if(omitted.length>15)incomplete.push(`${omitted.length} candidates were omitted by note/character/quota bounds; omitted lists the first 15.`);
    incomplete.push(...pointerNotes.slice(0,8),...relatedNotes.slice(0,6),...familyNotes.slice(0,4),...lineageHolds.slice(0,6),...counterNotes.slice(0,6));
    // Reported after every query has run, so late discovery/scoring failures are never lost.
    incomplete.push(...lateFailures.slice(0,6));
    if(failed.length)incomplete.push("Search failed on terms: "+[...new Set(failed)].slice(0,12).join(", "));
  }
  return {
    status:"retrieval_only_not_verified",question,issuers,focus,industry:req.industry?.slice(0,140)||null,
    items,considered:rank.length,selected:items.length,excerptChars:budget-remaining,
    incomplete,omitted:omitted.slice(0,15),
    warnings:[
      "Bounded FTS5 lexical discovery, not semantic recall or full Vault coverage. Missing/omitted notes may contain counter-evidence.",
      "Verification fields are note-declared metadata, NOT freshly reverified primary facts. File modified time is NOT event date.",
      "An archived AI repost is not independent corroboration; deduplicate issuer+source+metric+fiscal period.",
      "Use full original notes and current external filings/consensus for investment decisions. This tool is read-only.",
      "Contradiction/risk sections are discoverability hints, not exhaustive counter-evidence verification. Original context must be read in full where material.",
      ...dynamicWarnings,
    ]
  };
}
