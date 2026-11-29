const fs=require('fs'),p=require('path'),nodeCrypto=require('crypto');
const {assertResearchSelection} = require('./research-selection.cjs');
const ROOT=__dirname;
const hash=x=>nodeCrypto.createHash('sha256').update(x).digest('hex');
// eslint-disable-next-line no-control-regex -- reject control characters in untrusted paths
function guard(root,rel){if(!rel||p.isAbsolute(rel)||/[\x00-\x1f<>:"|?*[\]#]/.test(rel)||rel.includes('\\'))throw Error('Invalid relative path');const parts=rel.split('/');if(parts.some(x=>!x||x.startsWith('.')||/[. ]$/.test(x)||Buffer.byteLength(x)>240))throw Error('Unsafe path');const base=p.resolve(root);let f=base;if(fs.lstatSync(base).isSymbolicLink())throw Error('Symlink root');for(const x of parts){f=p.join(f,x);if(fs.existsSync(f)&&fs.lstatSync(f).isSymbolicLink())throw Error('Symlink rejected');}return f;}
function validate(item){if(!/^[a-f0-9]{64}$/.test(item?.id)||hash(JSON.stringify(item.payload))!==item.id)throw Error('Invalid package digest');const q=item.payload;if(!q||typeof q.sourceChat!=='string'||q.sourceChat.length>120||!Array.isArray(q.notes)||q.notes.length<1||q.notes.length>20||Buffer.byteLength(JSON.stringify(q))>300000)throw Error('Invalid package');if(!Number.isFinite(Date.parse(item.created)))throw Error('Invalid timestamp');for(const n of q.notes){for(const key of ['title','userInput','analysis'])if(typeof n[key]!=='string'||!n[key]||n[key].length>(key==='title'?160:30000))throw Error('Invalid note');if(n.eventDate!==null&&!/^\d{4}-\d{2}-\d{2}$/.test(n.eventDate))throw Error('Invalid date');if(!Array.isArray(n.relatedNotes)||n.relatedNotes.length>30||n.relatedNotes.some(x=>typeof x!=='string'||x.length>350))throw Error('Invalid links');}return q;}
function importItem(item,vault,archive= p.join(ROOT,'intake-archive')){
  const q=validate(item);
  // A receiver can be invoked independently of the API. Only the validated
  // envelope enters the replay archive, including for packages predating selection.
  assertResearchSelection(q);
  const onlyKeys = (record, keys) => Object.keys(record).every(key => keys.includes(key));
  if (!onlyKeys(q, ['sourceChat','sourceUrl','notes']) ||
      q.notes.some(note => !onlyKeys(note, ['title','eventDate','userInput','analysis','relatedNotes']))) {
    throw Error('Unsupported research intake fields; submit the selected payload');
  }
  item={id:item.id,created:new Date(item.created).toISOString(),payload:q};
  const day=new Date(item.created).toISOString().slice(0,10),folder=`00_Inbox/ChatGPT/${day}-${item.id.slice(0,20)}`;
  fs.mkdirSync(archive,{recursive:true});const backup=guard(archive,item.id);fs.mkdirSync(backup,{recursive:true});const bundleFile=p.join(backup,'package.json');if(!fs.existsSync(bundleFile))fs.writeFileSync(bundleFile,JSON.stringify(item,null,2),{flag:'wx'});
  const files=q.notes.map((n,i)=>{const related=n.relatedNotes.map(x=>{const rel=x.endsWith('.md')?x:x+'.md';if(!fs.existsSync(guard(vault,rel)))throw Error('Related note not found: '+x);return rel;});const name=`N${String(i+1).padStart(2,'0')}.md`,rel=folder+'/'+name;const body=`---\ntype: investment_review\nstatus: imported_analysis_not_reverified\nsource_type: chatgpt_analysis\nsource_chat: ${JSON.stringify(q.sourceChat)}\nsource_url: ${JSON.stringify(q.sourceUrl??null)}\nevent_date: ${JSON.stringify(n.eventDate)}\nsubmitted_at: ${JSON.stringify(item.created)}\nsubmission_id: ${item.id}\n---\n\n# ${n.title.replace(/[\r\n]/g,' ')}\n\n## User-provided information\n${n.userInput}\n\n## Analysis — model interpretation\n${n.analysis}\n\n## Related Notes\n${related.map(x=>'[['+x.slice(0,-3)+']]').join('\n')}\n\n## Provenance\n[[${folder}/Submission]] — Imported analysis; facts are not independently reverified by the receiver.\n`;return {rel,body};});
  files.push({rel:folder+'/Submission.md',body:`---\ntype: intake_receipt\nsubmission_id: ${item.id}\nsource_chat: ${JSON.stringify(q.sourceChat)}\n---\n# ${q.sourceChat.replace(/[\r\n]/g,' ')} — saved analysis\n\nSubmitted: ${item.created}\n\n${files.map((f,i)=>`- [[${f.rel.slice(0,-3)}|${q.notes[i].title.replace(/[[\]|\r\n]/g,' ')}]]`).join('\n')}\n\nThis is a saved analysis batch, not a verified factual update or an automatic replacement of Current Thesis.\n`});
  // Validate every destination before any vault write. Existing identical files make retries safe.
  for(const f of files){const dest=guard(vault,f.rel);if(fs.existsSync(dest)&&hash(fs.readFileSync(dest))!==hash(f.body))throw Error('Destination changed; stopped without overwrite');}
  const journal={id:item.id,vault,paths:files.map(f=>({path:f.rel,sha256:hash(f.body)})),state:'prepared'};fs.writeFileSync(p.join(backup,'receipt.json'),JSON.stringify(journal,null,2));
  for(const f of files){const dest=guard(vault,f.rel);fs.mkdirSync(p.dirname(dest),{recursive:true});if(!fs.existsSync(dest))fs.writeFileSync(dest,f.body,{flag:'wx'});if(hash(fs.readFileSync(dest))!==hash(f.body))throw Error('Write verification failed');}
  journal.state='written';fs.writeFileSync(p.join(backup,'receipt.json'),JSON.stringify(journal,null,2));return files.map(x=>x.rel);
}

module.exports={importItem,validate,guard};
