import fs from "node:fs";
import path from "node:path";
import {createHash} from "node:crypto";
import {z} from "zod";
import {db} from "./db";
import {env} from "./env";
import {SINGLE_ADMIN_TRIGGER} from "./claim";
import {markdownIdentity} from "./mcp/auth";
import {canSafeEdit} from "./mcp/endpoint";
import type {McpAccess} from "./mcp/server";
import {legacyMarkdownDigest} from "./markdown-retention";

const action=z.enum(["store","bind","inspect"]);
type Action=z.infer<typeof action>;
const actions=z.array(action).max(3).refine(a=>new Set(a).size===a.length);
const digest=z.string().regex(/^[a-f0-9]{64}$/);
const id=z.string().min(1).max(256).refine(v=>v.trim()===v);
const policy=z.literal("ios-private-derived/v1");
const hash=(s:string)=>createHash("sha256").update(s).digest("hex");
const refuse=():never=>{throw Error("MD_RETENTION_NOT_AUTHORIZED_FOR_EXACT_DERIVED_BYTES");};
export const assessment=z.object({
  policy,sha256:digest,byteLength:z.number().int().positive().max(1000000),
  document:id,version:id,provenance:id,evidence:id,
  finding:z.enum(["ordinary","generic_notice","unknown_clearance","specific_restriction","identity_conflict"]),
  blocked:actions
}).strict().refine(v=>v.finding==="identity_conflict"?v.blocked.length===3:
  v.finding==="specific_restriction"?v.blocked.length>0:v.blocked.length===0);
type Assessment=z.infer<typeof assessment>;
const command=z.discriminatedUnion("kind",[
  z.object({kind:z.literal("delegate"),policy,client:id,operations:actions,until:z.number().int().positive(),expected:z.number().int().nonnegative()}).strict(),
  z.object({kind:z.literal("revoke"),expected:z.number().int().nonnegative()}).strict(),
  z.object({kind:z.literal("deny"),sha256:digest,operations:actions,expected:z.number().int().nonnegative()}).strict(),
  z.object({kind:z.literal("status")}).strict()
]);
type Grant={owner:string;client:string;instance:string;consent:string;registration:string;operations:Action[];until:number;policy:string;generation:number};
type FileDecision={principal:string;document:string;version:string;provenance:string;evidence:string;finding:string;size:number;sha256:string;blocked:Action[]};
type Event={at:number;owner:string;kind:string;grant?:Grant;file?:FileDecision;sha256?:string;operations?:Action[];
  generation?:number;op?:Action;intake?:string;stage?:string};
const prefix="ios.md.v1/";
const headKey=prefix+"head";
const zero="0".repeat(64);
function ledger(){
  const rows=db().prepare("SELECT key,value FROM settings WHERE key GLOB ? ORDER BY key").iterate(prefix+"*") as Iterable<{key:string;value:string}>;
  let seq=0,prev=zero,head=false,grant:Grant|undefined,revoked=false;
  const files=new Map<string,FileDecision>(),denied=new Set<string>(),versions=new Map<string,string>();
  for(const {key,value} of rows){
    if(key===headKey){
      if(!seq || value!==seq+"."+prev)refuse();
      head=true;
      continue;
    }
    if(head || key!==prefix+String(++seq).padStart(12,"0"))refuse();
    const event=JSON.parse(value) as Event;
    prev=hash(prev+value);
    if(event.kind==="delegate"){grant=event.grant;revoked=false;}
    if(event.kind==="revoke"){grant=undefined;revoked=true;}
    if(event.kind==="deny")for(const op of event.operations!)denied.add(event.sha256+":"+op);
    if(event.file){
      const f=event.file;
      for(const op of f.blocked)denied.add(f.sha256+":"+op);
      if(event.kind==="admit"){
        files.set(f.sha256,f);
        versions.set(f.document+f.version,f.sha256);
      }
    }
  }
  if(seq&&!head)refuse();
  return {seq,prev,grant,revoked,files,denied,versions};
}
type State=ReturnType<typeof ledger>;
function append(s:State,e:Event){
  const encoded=JSON.stringify(e);
  const next=s.seq+1,link=hash(s.prev+encoded);
  db().prepare("INSERT INTO settings(key,value,updated_at) VALUES(?,?,unixepoch())")
    .run(prefix+String(next).padStart(12,"0"),encoded);
  db().prepare("INSERT INTO settings(key,value,updated_at) VALUES(?,?,unixepoch()) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at")
    .run(headKey,next+"."+link);
  return next;
}
export function writer<T>(run:()=>T):T {
  const lock=path.join(env.dataDir,"safe-edit.lock");
  fs.mkdirSync(lock,{mode:0o700});
  try{return run();}finally{fs.rmdirSync(lock);}
}
function ownerSession(owner:string,sid:string){
  const d=db();
  const trigger=d.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='single_admin'").pluck().get();
  const users=d.prepare('SELECT id FROM "user" LIMIT 2').pluck().all();
  const expiry=d.prepare("SELECT expiresAt FROM session WHERE id=? AND userId=?").pluck().get(sid,owner);
  if(trigger!==SINGLE_ADMIN_TRIGGER.replace("IF NOT EXISTS ","").replace(/;$/,"") ||
    users.length!==1 || users[0]!==owner ||
    !(new Date(expiry as string|number).getTime()>Date.now()))refuse();
}
function consent(owner:string,client:string){
  const d=db();
  const registration=d.prepare("SELECT id FROM oauthClient WHERE clientId=? AND coalesce(disabled,0)=0").pluck().get(client);
  const list=d.prepare("SELECT id,userId,scopes,referenceId FROM oauthConsent WHERE clientId=? LIMIT 2").all(client) as
    {id:string;userId:string;scopes:string;referenceId:unknown}[];
  const c=list[0];
  if(typeof registration!=="string" || !registration || list.length!==1 || !c.id || c.userId!==owner || c.referenceId!=null)return refuse();
  const scopes:unknown=c.scopes.trim().startsWith("[")?JSON.parse(c.scopes):c.scopes.split(/[\s,]+/);
  if(!Array.isArray(scopes)||!scopes.every(x=>typeof x==="string")||!scopes.includes("vault:read")||!scopes.includes("vault:edit"))refuse();
  return {registration,consent:c.id};
}
// Internal only. The admin boundary supplies the session, never RPC parameters.
export function control(owner:string,sid:string,input:unknown){
  const cmd=command.parse(input);
  return writer(()=>db().transaction(()=>{
    ownerSession(owner,sid);
    const s=ledger(),at=Date.now();
    if(cmd.kind==="status")return {sequence:s.seq,delegated:s.grant?.client,until:s.grant?.until,
      policy:s.grant?.policy,operations:s.grant?.operations,
      revoked:s.revoked,denials:s.denied.size,legacyRollbackSafe:!s.revoked&&!s.denied.size&&!s.grant&&!s.files.size};
    if(s.seq!==cmd.expected)refuse();
    const event:Event={at,owner,kind:cmd.kind};
    if(cmd.kind==="delegate"){
      if(cmd.until<=at || !cmd.operations.length)refuse();
      event.grant={owner,instance:env.baseUrl,client:cmd.client,policy:cmd.policy,until:cmd.until,
        operations:cmd.operations,generation:s.seq+1,...consent(owner,cmd.client)};
    }
    if(cmd.kind==="deny"){
      if(!cmd.operations.length)refuse();
      event.sha256=cmd.sha256;event.operations=cmd.operations;
    }
    return {sequence:append(s,event)};
  }).immediate());
}

export type RoutineAccess=McpAccess & {
  assertCurrent?:()=>void;
  credentials?:()=>[McpAccess,McpAccess];
  finalCheck?:(check:()=>void)=>void;
  admissionCheck?:(digest:string)=>void;
};
function authenticate(a:RoutineAccess,g:Grant,op:Action) {
  const pair=a.credentials?.();
  if(!pair || !g.operations.includes(op) || g.policy!=="ios-private-derived/v1" ||
    g.instance!==env.baseUrl || g.until<=Date.now())return refuse();
  const [entry,current]=pair;
  const p=markdownIdentity(entry),q=markdownIdentity(current);
  if(!p||!q||p.kind!==q.kind||p.sid!==q.sid||p.owner!==q.owner||p.client!==q.client||
    p.issuer!==q.issuer||q.issuer!==g.instance+"/api/auth"||q.owner!==g.owner||q.client!==g.client||
    !canSafeEdit(entry)||!canSafeEdit(current)||a.label!=="oauth:"+g.client)return refuse();
  ownerSession(q.owner,q.sid);
  const c=consent(q.owner,q.client);
  if(c.registration!==g.registration||c.consent!==g.consent)refuse();
}
function principal(g:Grant) {
  return hash(JSON.stringify([g.instance,g.owner,g.client,g.registration,g.policy]));
}
function decision(v:Assessment,g:Grant):FileDecision {
  return {principal:principal(g),sha256:v.sha256,size:v.byteLength,document:hash(v.document),version:hash(v.version),
    provenance:hash(v.provenance),evidence:hash(v.evidence),finding:v.finding,blocked:v.blocked};
}
export function governed<T>(access:RoutineAccess,op:Action,sha:string,
  run:(verified:RoutineAccess)=>T,submission?:{assessment?:Assessment;bytes:Buffer},intake?:string):T {
  access.assertCurrent?.();
  let generation:number|undefined,legacy=false,started=false;
  const v=submission?.assessment;
  const check=(s:State)=>{
    if(s.denied.has(sha+":"+op))refuse();
    if(legacy){
      if(s.files.has(sha)||!legacyMarkdownDigest(sha))refuse();
      return;
    }
    if(!started || !s.grant || s.grant.generation!==generation)return refuse();
    authenticate(access,s.grant,op);
  };
  function safe<R>(fn:()=>R):R {
    try{return fn();}catch{return refuse();}
  }
  // A failed admission must never turn into a fallback to the pilot list.
  access.finalCheck?.(()=>safe(()=>writer(()=>db().transaction(()=>{
    access.assertCurrent?.();
    check(ledger());
  }).immediate())));
  function start(){
    const s=ledger();
    if(s.denied.has(sha+":"+op))return false;
    const prior=s.files.get(sha);
    if(!prior && !v && legacyMarkdownDigest(sha)){legacy=true;return true;}
    const g=s.grant;
    if(g?.generation!==entry.grant?.generation)return false;
    if(!g || !access.finalCheck)return false;
    authenticate(access,g,op);
    if(prior && prior.principal!==principal(g))return false;
    generation=g.generation;
    const e:Event={at:Date.now(),owner:g.owner,kind:"attempt",op,generation,sha256:sha,intake};
    if(submission){
      if(!v || v.sha256!==sha || v.byteLength!==submission.bytes.length ||
        /^\s*%PDF-/.test(submission.bytes.subarray(0,1024).toString("utf8")))return false;
      const file=decision(v,g),known=s.versions.get(file.document+file.version);
      if((known&&known!==sha) || (prior&&(prior.document!==file.document||prior.version!==file.version||
         prior.provenance!==file.provenance||prior.size!==file.size))){
        file.blocked=["store","bind","inspect"];file.finding="identity_conflict";
      }
      e.file=file;
      e.kind=file.blocked.includes("store")?"restriction":"admit";
      append(s,e);
      if(e.kind==="restriction")return false;
    }else{
      if(!prior)return false;
      append(s,e);
    }
    started=true;
    return true;
  }
  // No DB transaction spans filesystem mutation. An interrupted decision is
  // deliberately recoverable by re-reading the same immutable bytes.
  const entry=safe(()=>db().transaction(ledger).deferred());
  if(entry.denied.has(sha+":"+op))refuse();
  if(v||entry.files.has(sha)||!legacyMarkdownDigest(sha)){
    if(!entry.grant)return refuse();
    safe(()=>authenticate(access,entry.grant!,op));
  }
  return writer(()=>{
    access.assertCurrent?.();
    if(!safe(()=>db().transaction(start).immediate()))return refuse();
    const verified:RoutineAccess={...access,admissionCheck:d=>safe(()=>{
      if(d!==sha)refuse();
      if(legacy){if(!legacyMarkdownDigest(sha))refuse();return;}
      // All policy mutations use this same writer lock. Account state may
      // change independently, so check it again at every writer boundary.
      authenticate(access,entry.grant!,op);
    })};

    const result=run(verified);
    if(!legacy)safe(()=>db().transaction(()=>{
      const state=ledger();
      access.assertCurrent?.();
      check(state);
      const stage=(result as {status?:unknown}).status;
      append(state,{at:Date.now(),owner:entry.grant!.owner,kind:"observed",op,generation,
        sha256:sha,intake,stage:typeof stage==="string"?stage:"checked"});
    }).immediate());
    return result;
  });
}
