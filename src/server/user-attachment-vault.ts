/**
 * Content-addressed, additive user-supplied screenshot/PDF preservation.
 * Original bytes are stored as untrusted ATTACHMENTS in the Obsidian Vault,
 * not in primary issuer source archives. This never authenticates a broker,
 * proves source claims, performs OCR, or changes protected investment views.
 *
 * Call store via the dedicated Safe Edit OAuth server AND withPausedSync.
 * All filenames are derived from the byte hash, never an input filename.
 */
import { assertPdfRetention, type PdfRepresentation } from "./pdf-retention";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { env } from "./env";
import { assertHeadroom } from "./vault/disk";
import { resolveNotePath, assertDescriptorInVault, openNoFollow } from "./vault/paths";
import { recordLocalModification } from "./vault/modified";
import { reindexPath } from "./vault/indexer";
import { assertEnabled } from "./safe-edit/engine";

export type AttachmentType="image/jpeg"|"image/png"|"image/webp"|"application/pdf";
const ext:Record<AttachmentType,string>={
  "image/jpeg":"jpg","image/png":"png","image/webp":"webp","application/pdf":"pdf"
};
const allowed=new Set<AttachmentType>(Object.keys(ext) as AttachmentType[]);
export const MAX_USER_ATTACHMENT_BYTES=4*1024*1024;
const base="07_Sources/ChatGPT/Attachments";
const sha=(bytes:Buffer)=>crypto.createHash("sha256").update(bytes).digest("hex");
const validDigest=(s:string)=>/^[a-f0-9]{64}$/.test(s);

function verifyFileType(b:Buffer,mime:AttachmentType){
  if(mime==="image/jpeg"&&b.length>=4&&b[0]===0xff&&b[1]===0xd8&&b[2]===0xff)return;
  if(mime==="image/png"&&b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return;
  if(mime==="image/webp"&&b.subarray(0,4).toString("ascii")==="RIFF"&&b.subarray(8,12).toString("ascii")==="WEBP")return;
  if(mime==="application/pdf"&&b.subarray(0,5).toString("ascii")==="%PDF-")return;
  throw Error("attachment_content_type_magic_mismatch");
}
function decode(base64:string){
  if(base64.length>Math.ceil(MAX_USER_ATTACHMENT_BYTES/3)*4+4||
    base64.length%4!==0||!/^[A-Za-z0-9+/]+={0,2}$/.test(base64))throw Error("attachment_base64_invalid_or_too_large");
  const b=Buffer.from(base64,"base64");
  if(b.length<16||b.length>MAX_USER_ATTACHMENT_BYTES||b.toString("base64")!==base64)
    throw Error("attachment_base64_invalid_or_too_large");
  return b;
}
function checkedPath(digest:string,mime:AttachmentType,representation:PdfRepresentation){
  if(representation==="redacted_derivative" && mime!=="application/pdf") throw Error("derivative_requires_pdf");
  if(!validDigest(digest)||!allowed.has(mime))throw Error("invalid_attachment_identity");
  const rel=base+"/"+(representation==="redacted_derivative"?"Redacted/":"")+digest+"."+ext[mime];
  const abs=resolveNotePath(rel,{allowMissingExt:true});
  return {rel,abs,dir:path.dirname(abs)};
}
function ensureDirectory(representation:PdfRepresentation,beforeWrite:()=>void=()=>{}){
  // Folder names are constant and no user-controlled path component exists.
  // Reject symlinked parents at every level. Never write under a redirected path.
  for(const rel of ["07_Sources","07_Sources/ChatGPT",base,...(representation==="redacted_derivative"?[base+"/Redacted"]:[])]){
    const dir=resolveNotePath(rel,{allowMissingExt:true});
    if(!fs.existsSync(dir)){beforeWrite();fs.mkdirSync(dir,{mode:0o700});}
    const st=fs.lstatSync(dir);
    if(!st.isDirectory()||st.isSymbolicLink())throw Error("unsafe_attachment_directory");
    const real=fs.realpathSync(dir),vault=fs.realpathSync(env.vaultDir);
    if(!real.startsWith(vault+path.sep))throw Error("unsafe_attachment_parent");
  }
}
function readAndVerify(abs:string,digest:string,minBytes=16,maxBytes=MAX_USER_ATTACHMENT_BYTES):{byteLength:number;verified:boolean}{
  let fd:number;
  try{fd=openNoFollow(abs);}catch(e){
    if((e as NodeJS.ErrnoException).code==="ENOENT")return {byteLength:0,verified:false};
    throw e;
  }
  try{
    const st=fs.fstatSync(fd);
    if(!st.isFile()||st.nlink!==1||st.size<minBytes||st.size>maxBytes)
      throw Error("attachment_existing_file_unsafe");
    const bytes=fs.readFileSync(fd);
    return {byteLength:bytes.length,verified:sha(bytes)===digest};
  }finally{fs.closeSync(fd);}
}
export function inspectUserAttachment({sha256,contentType,representation="original"}:{sha256:string;contentType:AttachmentType;representation?:PdfRepresentation}){
  const {rel,abs}=checkedPath(sha256,contentType,representation);
  const file=readAndVerify(abs,sha256);
  return {status:file.verified?"stored_and_readback_verified":"missing_or_hash_mismatch",
    path:rel,sha256,contentType,representation,byteLength:file.byteLength,
    byteReadbackVerified:file.verified,publisherVerified:false,ocrVerified:false,
    claimVerified:false,remoteSyncVerified:false,mobileSyncVerified:false};
}
export function storeUserAttachment({base64,contentType,representation="original"}:{
  base64:string;contentType:AttachmentType;representation?:PdfRepresentation;
}){
  assertEnabled();
  if(!allowed.has(contentType))throw Error("unsupported_attachment_content_type");
  const bytes=decode(base64);
  verifyFileType(bytes,contentType);
  const digest=sha(bytes);
  if(contentType==="application/pdf") assertPdfRetention(digest,representation);
  const {rel,abs,dir}=checkedPath(digest,contentType,representation);
  ensureDirectory(representation);
  const check=readAndVerify(abs,digest);
  if(check.byteLength){
    if(!check.verified)throw Error("attachment_existing_path_hash_conflict");
    return {...inspectUserAttachment({sha256:digest,contentType,representation}),duplicate:true};
  }
  assertHeadroom(bytes.length*2+64_000);
  persistNoClobber(bytes,digest,abs,dir,()=>readAndVerify(abs,digest));
  recordLocalModification(rel);reindexPath(rel);
  return {...inspectUserAttachment({sha256:digest,contentType,representation}),duplicate:false};
}

// Internal primitive shared by binary attachments and the fixed MD namespace.
// A caller must already have checked identity, permission, directory and headroom.
function persistNoClobber(bytes:Buffer,digest:string,abs:string,dir:string,
  verify:()=>{byteLength:number;verified:boolean},beforeWrite:()=>void=()=>{},anchoredDirFd?:number) {
  const tmp=path.join(dir,digest+"."+crypto.randomBytes(12).toString("hex")+".tmp");
  let created=false;
  try{
    beforeWrite();
    const fd=fs.openSync(tmp,fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_WRONLY|fs.constants.O_NOFOLLOW,0o600);
    created=true;
    try{
      assertDescriptorInVault(fd);
      beforeWrite();
      fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);
    }finally{fs.closeSync(fd);}
    beforeWrite();
    try{fs.linkSync(tmp,abs);}catch(e){
      if((e as NodeJS.ErrnoException).code!=="EEXIST")throw e;
      const already=verify();
      if(!already.verified)throw Error("attachment_existing_path_hash_conflict");
    }
    // A temporary hardlink gives the target inode nlink=2 until unlinked.
    // Release the temporary name before enforcing the final nlink=1 invariant.
    fs.unlinkSync(tmp);created=false;
    // Immutable add-only blob is in the Vault; recompute from stored bytes.
    const verified=verify();
    if(!verified.verified||verified.byteLength!==bytes.length)
      throw Error("attachment_readback_failed");
    const dirFd=anchoredDirFd??fs.openSync(dir,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);
    try{fs.fsyncSync(dirFd);}finally{if(anchoredDirFd===undefined)fs.closeSync(dirFd);}
  }finally{if(created)try{fs.unlinkSync(tmp);}catch{/* Temp may already have been removed. */}}
}

/** Internal archive writer; no caller path, only two constant MD namespaces.
 * Caller owns the existing Safe Edit lock and paused Sync. Linux directory
 * descriptor anchors both names during link/unlink, including a parent swap.
 * This does not issue a canonical receipt or claim index success. */
export function storeReceivedMarkdownBytes(bytes:Buffer,
  identity:{kind:"raw";sha256:string}|{kind:"binding";intakeId:string},beforeWrite:()=>void) {
  assertEnabled();beforeWrite();
  if(bytes.length<1||bytes.length>1_000_000)throw Error("MD_ARCHIVE_SIZE");
  const digest=sha(bytes);
  if(identity.kind==="raw"? !validDigest(identity.sha256)||identity.sha256!==digest :
    !/^IN-[A-F0-9]{16}$/.test(identity.intakeId))throw Error("MD_ARCHIVE_IDENTITY");
  const folder=base+"/Markdown"+(identity.kind==="binding"?"/Bindings":"");
  const name=(identity.kind==="raw"?digest:identity.intakeId)+".md";
  const rel=folder+"/"+name;
  assertHeadroom(bytes.length*2+64_000);
  const flags=fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW;
  const dir=path.join(env.vaultDir,folder);
  let fd=fs.openSync(env.vaultDir,flags);
  try {
    // Re-sync even existing ancestors. An interrupted attempt may have created
    // an entry without completing its parent fsync. Walk only fixed names.
    let current=env.vaultDir;
    const sameDirectory=(handle:number,expected:string)=>{
      assertDescriptorInVault(handle);
      const actual=fs.fstatSync(handle),now=fs.lstatSync(expected);
      if(!now.isDirectory()||actual.dev!==now.dev||actual.ino!==now.ino||
         fs.readlinkSync(`/proc/self/fd/${handle}`)!==expected)throw Error("MD_ARCHIVE_PARENT_CHANGED");
    };
    for(const component of folder.split("/")) {
      beforeWrite();sameDirectory(fd,current);
      const entry=`/proc/self/fd/${fd}/${component}`;
      try{fs.mkdirSync(entry,{mode:0o700});}catch(e){
        if((e as NodeJS.ErrnoException).code!=="EEXIST")throw e;
      }
      const child=fs.openSync(entry,flags);
      try {
        sameDirectory(child,path.join(current,component));
        fs.fsyncSync(fd);
        sameDirectory(fd,current);
      } catch(e){fs.closeSync(child);throw e;}
      fs.closeSync(fd);fd=child;current=path.join(current,component);
    }
    sameDirectory(fd,dir);
    const anchor=`/proc/self/fd/${fd}`,abs=anchor+"/"+name;
    const boundary=()=>{
      beforeWrite();sameDirectory(fd,dir);
      const current=path.dirname(resolveNotePath(rel));
      const original=fs.fstatSync(fd),now=fs.statSync(current);
      if(original.dev!==now.dev||original.ino!==now.ino)throw Error("MD_ARCHIVE_PARENT_CHANGED");
    };
    const check=()=>readAndVerify(abs,digest,1,1_000_000);
    boundary();
    const prior=check();
    if(prior.byteLength) {
      if(!prior.verified)throw Error("MD_ARCHIVE_IMMUTABLE_CONFLICT");
      // A preceding process may have died after link but before fsync. Reuse
      // the bytes, while completing that uncertain durability step on retry.
      const existing=openNoFollow(abs);
      try{boundary();fs.fsyncSync(existing);fs.fsyncSync(fd);}finally{fs.closeSync(existing);}
      boundary();
      if(!check().verified)throw Error("MD_ARCHIVE_IMMUTABLE_CONFLICT");
      return {path:rel,duplicate:true};
    }
    persistNoClobber(bytes,digest,abs,anchor,check,boundary,fd);
    boundary();
    // Do not claim success if the anchored directory ceased to be the target.
    if(fs.realpathSync(`/proc/self/fd/${fd}`)!==fs.realpathSync(dir))throw Error("MD_ARCHIVE_PARENT_CHANGED");
    recordLocalModification(rel);
    return {path:rel,duplicate:false};
  } finally {fs.closeSync(fd);}
}
