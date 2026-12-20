// Run only in the disposable runtime container. All network calls are local;
// normal OAuth registration, consent and JWT verification are used for status.
import fs from 'node:fs';
import {createHash,randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as wait} from 'node:timers/promises';
const root='/data', url='http://127.0.0.1:3000', mode=process.argv[2];
const runId=process.env.QUAL_RUN_ID, authPath=root+'/.ios576-auth.json', seedPath=root+'/.ios576-seed.json';
const sha=x=>createHash('sha256').update(x).digest('hex');
let current='isolation';
function check(label,p,detail={}) { current=label; console.log(JSON.stringify({stage:mode,case:label,pass:!!p,...detail})); if(!p) throw Error('gate'); }
const req=async(p,init={})=>{const u=new URL(p,url);if(u.origin!==url||u.username||u.password)throw Error('nonlocal');const r=await fetch(u,{...init,redirect:'manual',signal:AbortSignal.timeout(8000)});const body=await r.text();let json=null;try{json=JSON.parse(body)}catch{}return {status:r.status,headers:r.headers,json,body};};
const post=(p,data,headers={})=>req(p,{method:'POST',headers:{'Content-Type':'application/json',Origin:url,...headers},body:JSON.stringify(data)});
const ro=fn=>{const d=new DatabaseSync(root+'/app.sqlite',{readOnly:true});try{d.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=5000');return fn(d)}finally{d.close()}};
const write=(p,x)=>fs.writeFileSync(p,JSON.stringify(x),{flag:'wx',mode:0o600});
async function health(configured){const t=Date.now();let r;while(Date.now()-t<30000){try{r=await req('/api/health');if(r.status===200&&r.json?.ok)break}catch{}await wait(150)}check('health',r?.status===200&&r?.json?.ok===true&&r.json.configured===configured,{readyMs:Date.now()-t,configured:r?.json?.configured});}
async function mcp(token,method,params={}) {const r=await post('/api/safe-edit',{jsonrpc:'2.0',id:1,method,params},{Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-03-26',...(token?{Authorization:'Bearer '+token}:{})});let j=r.json;if(!j){const line=r.body.split('\n').find(l=>l.startsWith('data: '));if(line)j=JSON.parse(line.slice(6))}return {status:r.status,result:j?.result};}
function unpack(r){const b=JSON.parse(r.result.content[0].text);return JSON.parse(b.result.split('\n').slice(1,-1).join('\n'));}
async function sync(a){const r=await post('/api/rpc/getSyncActivity',[],{Cookie:a.cookie});const b=r.json?.result,c=b?.sync,m=c?.activity;check('no sync or remote writes',r.status===200&&c?.kind==='git'&&c.state==='stopped'&&c.startedAt===null&&m?.active===false&&[m?.uploaded,m?.downloaded,m?.deleted].every(k=>k===0)&&b?.logs?.some(l=>l.line==='[git] no remote configured'),{state:c?.state,uploaded:m?.uploaded,downloaded:m?.downloaded,deleted:m?.deleted});}
async function identity(a){const r=await req('/api/auth/get-session',{headers:{Cookie:a.cookie}});check('same genuine synthetic session',r.status===200&&r.json?.user?.id===a.ownerId&&r.json?.session?.id===a.sessionId&&r.json?.session?.userId===a.ownerId);}
async function grant(cookie,ownerId,label){
 const redirect='http://localhost:9999/cb', resource=url+'/api/safe-edit', verifier=randomBytes(32).toString('base64url'), challenge=createHash('sha256').update(verifier).digest('base64url');
 const reg=await post('/api/auth/oauth2/register',{client_name:'IOS576 synthetic '+label,redirect_uris:[redirect],grant_types:['authorization_code'],response_types:['code'],token_endpoint_auth_method:'none'});
 const id=reg.json?.client_id;check('normal local client registration',reg.status>=200&&reg.status<300&&typeof id==='string');
 const q=new URLSearchParams({response_type:'code',client_id:id,redirect_uri:redirect,scope:'vault:read vault:edit',code_challenge:challenge,code_challenge_method:'S256',state:'ios576-'+label,resource});
 const a=await req('/api/auth/oauth2/authorize?'+q,{headers:{Cookie:cookie}}),next=a.headers.get('location')??a.json?.url;
 check('local consent route',!!next&&new URL(next,url).origin===url&&new URL(next,url).pathname==='/oauth/consent');
 const c=await post('/api/auth/oauth2/consent',{accept:true,oauth_query:next.split('?')[1]},{Cookie:cookie});const loc=c.json?.redirectURI??c.json?.url;const code=loc?new URL(loc).searchParams.get('code'):null;
 check('synthetic consent only',!!code&&loc.split('?')[0]===redirect);
 const x=await req('/api/auth/oauth2/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'authorization_code',code,redirect_uri:redirect,client_id:id,code_verifier:verifier,resource})});
 const token=x.json?.access_token;const claims=token?.split('.').length===3?JSON.parse(Buffer.from(token.split('.')[1],'base64url')):{};
 check('signed local grant binding',x.status===200&&(claims.client_id??claims.azp)===id&&claims.sub===ownerId&&[claims.aud].flat().includes(resource)&&claims.iss===url+'/api/auth'&&String(claims.scope).split(' ').sort().join(' ')==='vault:edit vault:read');
 const list=await mcp(token,'tools/list');check('server accepts scoped JWT',list.status===200&&list.result?.tools?.some(t=>t.name==='get_edit_status'));
 return {id,token};
}
try{
 check('isolated nonroot and disabled runtime writers',process.getuid?.()===1000&&/^\d+$/.test(runId)&&process.env.DATA_DIR===root&&fs.readdirSync('/sys/class/net').join(',')==='lo'&&['SAFE_EDIT_ENABLED','SAFE_EDIT_SINGLE_WRITER','CLOUD_INTAKE','MARKET_PRICES_ENABLED','MARKET_PRICES_DRIVE_SINGLE_WRITER','RESET_ADMIN_FLOW'].every(k=>process.env[k]==='0')&&!fs.existsSync(root+'/vault/.git'));
 if(mode==='setup'){
   // DB initialization on the first health request creates the vault directory.
   current='fresh boot health before inspecting vault';
   await health(false);
   current='fresh fixture directory and markers';
   const freshVault=fs.lstatSync(root+'/vault');
   check('fresh fixture',freshVault.isDirectory()&&!freshVault.isSymbolicLink()&&!fs.existsSync(root+'/vault/.git')&&!fs.existsSync(authPath)&&!fs.existsSync(seedPath)&&fs.readdirSync(root+'/vault').length===0);
   const sign=await post('/api/auth/sign-up/email',{email:'ios576@example.com',password:randomBytes(24).toString('hex'),name:'Synthetic only'});
   const cookie=sign.headers.get('set-cookie')?.split(';')[0];check('synthetic admin claim',sign.status>=200&&sign.status<300&&!!cookie);
   const id=await req('/api/auth/get-session',{headers:{Cookie:cookie}});const ownerId=id.json?.user?.id,sessionId=id.json?.session?.id;
   check('synthetic session initialized',id.status===200&&!!ownerId&&!!sessionId&&id.json?.session?.userId===ownerId);
   // Same settings-only fixture pattern as tests/http/harness.ts. No manual
   // authorization, receipt, operation, note journal or token row is inserted.
   const d=new DatabaseSync(root+'/app.sqlite');try{d.exec('PRAGMA busy_timeout=5000');const put=d.prepare('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');for(const [k,v] of Object.entries({sync_backend:'git',obsidian_logged_in:'false',delete_enabled:'false',vault_configured:'true',timezone:'UTC',notifications_acknowledged:'true',vault_name:'Test Vault'}))put.run(k,v);}finally{d.close()}
   await health(true);
   const base={marker:'IOS576_SYNTHETIC_ONLY',runId,operationId:'IOS-MAIN576-'+runId,ownerId,sessionId,cookie};
   await sync(base);
   const owner=await grant(cookie,ownerId,'owner'),other=await grant(cookie,ownerId,'other');
   check('two distinct local clients',owner.id!==other.id);
   write(authPath,{...base,clientId:owner.id,token:owner.token,otherClientId:other.id,otherToken:other.token});
 }else if(mode==='before-restart'||mode==='after-restart'){
   const a=JSON.parse(fs.readFileSync(authPath,'utf8')),s=JSON.parse(fs.readFileSync(seedPath,'utf8'));
   check('real engine seed marker',a.marker==='IOS576_SYNTHETIC_ONLY'&&s.marker==='IOS576_ENGINE_GENERATED'&&a.runId===runId&&s.runId===runId&&a.operationId===s.operationId&&s.actorHash===sha('oauth:'+a.clientId));
   await health(true);await identity(a);await sync(a);
   const args={name:'get_edit_status',arguments:{operationId:s.operationId}};
   const got=await mcp(a.token,'tools/call',args);
   check('actual OAuth owner receipt status',got.status===200&&!got.result?.isError&&!!got.result?.content?.length);
   const receipt=unpack(got);check('exact engine receipt survives and is disclosed',JSON.stringify(receipt)===JSON.stringify(s.status)&&receipt.status==='written'&&receipt.receipt.remoteSync==='unverified',{operationId:s.operationId,receiptHash:s.receiptHash});
   const other=await mcp(a.otherToken,'tools/call',args);check('other authorized client cannot read this receipt',other.status===200&&other.result?.isError===true&&other.result?.content?.[0]?.text?.includes('another OAuth client'));
   const anon=await mcp(null,'tools/call',args);check('anonymous receipt request refused',anon.status===401,{http:anon.status});
   // Negative gate only; runtime SAFE_EDIT flags are off, no valid preview
   // token is retained or replayed. Never perform a second synthetic mutation.
   const denied=await mcp(a.token,'tools/call',{name:'apply_edit',arguments:{operationId:s.operationId,previewToken:'0'.repeat(64),expectedHash:s.beforeHash}});check('runtime apply disabled',denied.status===200&&denied.result?.isError===true&&denied.result?.content?.[0]?.text?.includes('Safe Edit is disabled'));
   const backup=root+'/safe-edit-backups/'+s.operationId;
   let data;
   for(let i=0;i<40;i++){
     data=ro(d=>{const rows=d.prepare('SELECT id,actor,status,before_hash,after_hash,receipt FROM safe_edit_operations').all();const r=rows[0];const events=d.prepare('SELECT event,count(*) n FROM safe_edit_events WHERE operation_id=? GROUP BY event ORDER BY event').all(s.operationId);const indexed=d.prepare('SELECT size FROM notes WHERE path=?').get(s.note),attachment=d.prepare('SELECT size FROM attachments WHERE path=?').get(s.image),fts=d.prepare('SELECT path FROM notes_fts WHERE notes_fts MATCH ?').get('Orchidquartz'),link=d.prepare('SELECT resolved_path p FROM links WHERE source_path=?').get(s.note);return {count:rows.length,operationId:r?.id,actorHash:r?sha(r.actor):null,status:r?.status,beforeHash:r?.before_hash,afterHash:r?.after_hash,receiptHash:r?sha(r.receipt):null,events,integrity:d.prepare('PRAGMA integrity_check').get().integrity_check,foreignKeys:d.prepare('PRAGMA foreign_key_check').all().length,indexed:indexed?.size===fs.statSync(root+'/vault/'+s.note).size,attachment:attachment?.size===fs.statSync(root+'/vault/'+s.image).size,fts:fts?.path===s.note,link:link?.p===s.image}});
     if(data.indexed&&data.attachment&&data.fts&&data.link)break;await wait(250);
   }
   check('durable SQLite row/actor/hash/events and index',data.count===1&&data.operationId===s.operationId&&data.actorHash===s.actorHash&&data.status==='written'&&data.beforeHash===s.beforeHash&&data.afterHash===s.afterHash&&data.receiptHash===s.receiptHash&&JSON.stringify(data.events)===JSON.stringify(s.events)&&data.integrity==='ok'&&data.foreignKeys===0&&data.indexed&&data.attachment&&data.fts&&data.link&&!fs.existsSync(root+'/safe-edit.lock'),data);
   const hashes={note:sha(fs.readFileSync(root+'/vault/'+s.note)),attachment:sha(fs.readFileSync(root+'/vault/'+s.image)),backup:sha(fs.readFileSync(backup+'.md')),manifest:sha(fs.readFileSync(backup+'.json'))};
   check('file and backup bytes intact',hashes.note===s.afterHash&&hashes.attachment===s.attachmentHash&&hashes.backup===s.beforeHash&&hashes.manifest===s.manifestHash,hashes);
   const snapshot={data,hashes};const prior=root+'/.ios576-before-restart.json';
   if(mode==='before-restart')write(prior,snapshot);else check('same logical receipt/file/index snapshot after Docker restart',JSON.stringify(JSON.parse(fs.readFileSync(prior,'utf8')))===JSON.stringify(snapshot));
 }else throw Error('unexpected mode');
}catch(e){const allowedCodes=['ENOENT','EACCES','EPERM','ENOTDIR','EEXIST','EBUSY','SQLITE_BUSY','SQLITE_ERROR','ECONNREFUSED'];const errorCode=allowedCodes.includes(e?.code)?e.code:'UNCLASSIFIED';console.error(JSON.stringify({stage:mode,case:current,pass:false,disposition:'HOLD',errorCode,diagnostic:'raw exception withheld to avoid printing fixture credentials'}));process.exitCode=1}
