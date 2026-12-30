/** Unapplied software-only one-shot draft; no external activation. */
import http from 'node:http';
import https from 'node:https';
import {randomUUID,createHash} from 'node:crypto';
import {address} from '@solana/kit';
import {run} from './monitor-join.mjs';
import {Budget} from './budget.mjs';
import {DurableBudget} from './durable-budget.mjs';
import {reviewedActivation} from './review-activation.mjs';
import {createInterface} from 'node:readline/promises';
import {pathToFileURL} from 'node:url';
export const OFFICIAL='https://api.mainnet-beta.solana.com/';
const ADDR=/^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const PROGS=new Set(['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA','TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb']);
const METHODS=new Set(['getTokenAccountsByOwner','getMultipleAccounts']);
const keys=(x,allowed)=>x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).every(k=>allowed.includes(k));
function endpointUrl(raw,testLoopback){
 if(typeof raw!=='string'||raw.trim()!==raw||!raw)throw Error('explicit endpoint required');
 const u=new URL(raw);
 if(u.username||u.password||u.search||u.hash||u.pathname!=='/')throw Error('URL path/auth/query/fragment forbidden');
 if(testLoopback===true){
  if(u.protocol!=='http:'||u.hostname!=='127.0.0.1'||!u.port||!/^http:\/\/127\.0\.0\.1:\d+\/$/.test(raw))throw Error('literal loopback only');
 }else if(u.protocol!=='https:'||u.port&&u.port!=='443'||u.hostname==='localhost'||u.hostname==='127.0.0.1'||u.hostname==='[::1]')throw Error('reviewed HTTPS host required');
 return u;
}
function exactRequest(intent,scope,commitment,permit){
 if(!keys(intent,['jsonrpc','id','method','params'])||intent.jsonrpc!=='2.0'||typeof intent.id!=='string'||!/^[a-zA-Z0-9-]{1,64}$/.test(intent.id)||!METHODS.has(intent.method)||!Array.isArray(intent.params)||typeof scope!=='string'||!ADDR.test(scope)||!['finalized','confirmed'].includes(commitment))throw Error('invalid SDK intent');
 const [target,filter,opts]=intent.params;
 let params;
 if(intent.method==='getTokenAccountsByOwner'){
  if(intent.params.length!==3||target!==scope||!keys(filter,['programId'])||!PROGS.has(filter.programId)||!keys(opts,['encoding','commitment'])||opts.encoding!=='base64'||(opts.commitment!==undefined&&!['confirmed','finalized'].includes(opts.commitment)))throw Error('owner intent rejected');
  params=[scope,{programId:filter.programId},{encoding:'base64',commitment}];
 }else{
  if(intent.params.length!==2||!Array.isArray(target)||target.length<1||target.length>100||new Set(target).size!==target.length||
    target.some(x=>typeof x!=='string'||!ADDR.test(x))||!keys(filter,['encoding','commitment'])||filter.encoding!=='base64'||(filter.commitment!==undefined&&!['confirmed','finalized'].includes(filter.commitment)))throw Error('PDA intent rejected');
  params=[[...target],{encoding:'base64',commitment}];
 }
 if(permit(intent)!==true)throw Error('scope permit rejected');
 return {jsonrpc:'2.0',id:randomUUID(),method:intent.method,params};
}
function retryAfter(value,now){
 if(typeof value!=='string')return 5000;
 if(/^\d+$/.test(value)){const n=Number(value)*1000;return Number.isSafeInteger(n)?n:null;}
 const when=Date.parse(value);return Number.isSafeInteger(when)?Math.max(0,when-now):null;
}
// Singleton lease + consumed hash, in same authoritative durable DB.
// Neither the CLI nor transport creates grant tables or reconciles them.
const digest=id=>createHash('sha256').update(id).digest('hex');
function acquire(ledger,id,now){
 if(!(ledger instanceof DurableBudget)||typeof id!=='string'||!/^[A-Za-z0-9_-]{16,100}$/.test(id)||!Number.isSafeInteger(now)||now<0)throw Error('invalid explicit grant');
 const hashed=digest(id);
 ledger.txn(()=>{
  const {m}=ledger.inspect();
  if(now<m.last||m.frozen||now<m.blocked)throw Error('ledger unavailable/cooldown');
  const cols=ledger.db.prepare('PRAGMA table_info(consumed_grant)').all(),lease=ledger.db.prepare('PRAGMA table_info(grant_active)').all();
  if(cols.map(c=>c.name).join(',')!=='grant_id,used_at'||cols[0]?.pk!==1||lease.map(c=>c.name).join(',')!=='singleton,grant_id'||lease[0]?.pk!==1)throw Error('grant ledger not provisioned');
  if(ledger.db.prepare('SELECT grant_id,used_at FROM consumed_grant').all().some(r=>typeof r.grant_id!=='string'||!/^[a-f0-9]{64}$/.test(r.grant_id)||!Number.isSafeInteger(r.used_at)||r.used_at<0))throw Error('grant ledger malformed');
  if(ledger.db.prepare('SELECT * FROM grant_active').all().length)throw Error('unresolved active sample; independent reconciliation required');
  ledger.db.prepare('INSERT INTO consumed_grant VALUES(?,?)').run(hashed,now);
  ledger.db.prepare('INSERT INTO grant_active VALUES(1,?)').run(hashed);
 });
 // capability is never returned to caller. Factory not exported.
 return {ledger,hashed,active:true};
}
function assertLease(cap){
 if(!cap.active)throw Error('inactive sample lease');
 cap.ledger.inspect();
 const rows=cap.ledger.db.prepare('SELECT * FROM grant_active').all();
 if(rows.length!==1||rows[0].singleton!==1||rows[0].grant_id!==cap.hashed)throw Error('sample lease identity mismatch');
}
function release(cap){
 cap.ledger.txn(()=>{assertLease(cap);cap.ledger.db.prepare('DELETE FROM grant_active WHERE singleton=1').run();});
 cap.active=false;
}
// Private socket factory: invoked only with acquired singleton capability.
// A complete, correlated response PLUS native request close is required for a
// terminal local observation. Abort/error/malformed/deadline retain lease even
// if socket subsequently closes. No assertion of remote execution termination.
function privateTransport({url,owner,cap,permit,testLoopback,timeoutMs,onAttempt}){
 return (intent,{signal})=>{
  assertLease(cap);
  if(!signal||signal.aborted)throw Error('cancelled before reservation');
  if(!testLoopback&&(!reviewedActivation||Date.now()>=reviewedActivation.expiresAt))throw Error('reviewed approval expired');
  const request=exactRequest(intent,owner,'finalized',permit),body=Buffer.from(JSON.stringify(request));
  if(body.length>65536)throw Error('request cap');
  return cap.ledger.read(request.method,()=>new Promise((resolve,reject)=>{
   // mark unresolved before invoking the actual network call, including any synchronous exception.
   const operation=onAttempt(request.id);
   let finished=false,closed=false,socketClosed=false,responseDone=false,validResult=null,req,timer;
   const finish=(err)=>{
    if(finished)return;
    finished=true;clearTimeout(timer);signal.removeEventListener('abort',abort);
    if(err){req?.destroy();reject(Error(err));}
    else {operation.terminal=true;resolve(validResult);}
   };
   const maybe=()=>{if(closed&&socketClosed&&responseDone&&validResult&&!signal.aborted)finish(null);};
   const abort=()=>finish('cancelled');
   signal.addEventListener('abort',abort,{once:true});
   if(signal.aborted){abort();return;}
   timer=setTimeout(()=>finish('transport timeout'),timeoutMs);
   try{
    const client=url.protocol==='https:'?https:http;
    req=client.request(url,{method:'POST',agent:false,rejectUnauthorized:true,minVersion:'TLSv1.2',headers:{'Content-Type':'application/json','Content-Length':body.length,'Connection':'close'}},res=>{
     if(finished){res.destroy();return;}
     if(Number(res.headers['content-length'])>262144){res.destroy();finish('response cap');return;}
     let n=0,chunks=[];
     res.on('data',chunk=>{if(finished)return;n+=chunk.length;if(n>262144){res.destroy();finish('response cap');return;}chunks.push(chunk);});
     res.on('end',()=>{
      if(finished)return;
      try{
       if(!res.complete||!Number.isInteger(res.statusCode)||res.statusCode<200||res.statusCode>599)throw Error();
       if(res.statusCode!==200)validResult={status:res.statusCode,retryAfterMs:retryAfter(res.headers['retry-after'],Date.now())};
       else {
        const j=JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if(!keys(j,['jsonrpc','id','result','error'])||j.jsonrpc!=='2.0'||j.id!==request.id||('error' in j)===('result' in j))throw Error();
        if('error' in j)validResult={status:502,errorClass:'JSON_RPC_ERROR'};
        else {
         if(!j.result||typeof j.result!=='object'||!j.result.context||!Number.isSafeInteger(j.result.context.slot)||j.result.context.slot<0||!Array.isArray(j.result.value)||request.method==='getMultipleAccounts'&&j.result.value.length!==request.params[0].length)throw Error();
         validResult={status:200,body:{jsonrpc:'2.0',id:intent.id,result:j.result},bytes:n};
        }
       }
       responseDone=true;maybe();
      }catch{finish('invalid correlated RPC envelope');}
     });
     res.on('error',()=>finish('response failure'));res.on('aborted',()=>finish('response aborted'));
    });
    req.on('socket',sock=>sock.once('close',()=>{socketClosed=true;maybe();}));
    req.on('error',()=>finish('transport failure'));
    req.on('close',()=>{closed=true;if(!responseDone)finish('request closed before complete response');else maybe();});
    req.end(body);
   }catch{finish('transport failure');}
  }),{count:request.method==='getMultipleAccounts'?request.params[0].length:1});
 };
}
export async function sampleOnce({owner,ledger,signal,syntheticEndpoint,syntheticGrant,syntheticTimeoutMs}){
 if(typeof owner!=='string'||address(owner)!==owner||!(ledger instanceof DurableBudget)||!signal||signal.aborted)throw Error('explicit canonical owner, authoritative budget and cancellation required');
 const testLoopback=syntheticEndpoint!==undefined;
 if(!testLoopback){
  if(!reviewedActivation||reviewedActivation.owner!==owner||reviewedActivation.kind!=='approved-software-only-one-shot'||reviewedActivation.ledgerPath!==ledger.path||reviewedActivation.bucket!==ledger.bucket||
     reviewedActivation.ledgerDev!==ledger.identity.dev||reviewedActivation.ledgerIno!==ledger.identity.ino||!Number.isSafeInteger(reviewedActivation.expiresAt)||Date.now()>=reviewedActivation.expiresAt||
     syntheticGrant!==undefined||syntheticTimeoutMs!==undefined)throw Error('external activation unapproved');
  if(Object.keys(process.env).some(k=>/^(https?_proxy|all_proxy|no_proxy)$/i.test(k)&&process.env[k]))throw Error('proxy environment refused');
 }
 const timeoutMs=testLoopback?(syntheticTimeoutMs??10000):10000;
 if(!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>10000)throw Error('invalid timeout');
 const url=endpointUrl(testLoopback?syntheticEndpoint:OFFICIAL,testLoopback);
 const grantId=testLoopback?syntheticGrant:reviewedActivation.sampleId;
 const cap=acquire(ledger,grantId,Date.now());
 let authorized=null,tail=Promise.resolve(),failed=false;
 const operations=[];
 const transport=privateTransport({url,owner,cap,permit:p=>{if(p!==authorized)return false;authorized=null;return true;},testLoopback,timeoutMs,onAttempt:id=>{const op={id,terminal:false};operations.push(op);return op;}});
 const before=ledger.attempts.length;
 const ctl=new AbortController();const cancel=()=>ctl.abort();signal.addEventListener('abort',cancel,{once:true});
 if(signal.aborted)ctl.abort();const deadline=setTimeout(cancel,30000);
 let result,runError;
 try{
 const budget=new Budget(()=>performance.now()/1000,{limit:8,perMethod:6,window:10});
 result=await run({scope:owner,network:'mainnet',sourceKind:testLoopback?'synthetic':'audited-readonly',signal:ctl.signal,budget,post:(p,opts)=>{
  const next=tail.then(async()=>{
   if(failed||ctl.signal.aborted)throw Error('earlier failure/cancelled; no next request');
   authorized=p;
   const reply=await transport(p,opts);
   if(reply.status!==200)failed=true;
   return reply;
  });
  tail=next.catch(()=>{failed=true;});
  return next;
 }});
 }catch(e){runError=e;}
 finally{
  await tail;
  clearTimeout(deadline);signal.removeEventListener('abort',cancel);
 }
 // Conservative: timeout/cancel is unresolved even when no network call was
 // started after lease acquisition. Crash leaves durable lease by construction.
 const terminal=!ctl.signal.aborted&&!runError&&operations.every(op=>op.terminal);
 if(terminal)release(cap);
 if(runError)throw runError;
 result.requestIntents=result.attempts;result.attempts=ledger.attempts.slice(before);
 if(!terminal){result.rangeConclusion='unknown';result.linkedObservations=[];result.owner.complete=false;}
 result.sourceKind=testLoopback?'synthetic':'software-only-readonly';
 result.containment=testLoopback?'synthetic local fixture only':'software-only fixed read boundary, not OS egress isolation';
 result.sampleLease=terminal?'released: terminal local observations':'unresolved: independent reconciliation required';
 return result;
}
async function main(){
 if(!reviewedActivation)throw Error('UNAPPROVED DRAFT: no external requests; new risk review and owner approval required');
 if(process.argv.length!==2)throw Error('no CLI provider/owner/credential arguments accepted');
 const rl=createInterface({input:process.stdin,output:process.stderr});
 try{
  process.stderr.write('Official Solana mainnet RPC: '+OFFICIAL+'\nProvider sees owner public address, derived account addresses, source IP and metadata; can link holdings. Software-only containment, not OS isolation. One read-only sample, max 8 requests, no retry.\n');
  const owner=await rl.question('Enter approved public owner address: ');
  if(address(owner)!==owner||owner!==reviewedActivation.owner)throw Error('owner does not match reviewed scope');
  if(await rl.question('Type ONE READ-ONLY SAMPLE to confirm: ')!=='ONE READ-ONLY SAMPLE')throw Error('one-sample acknowledgment required');
  const ledger=new DurableBudget({path:reviewedActivation.ledgerPath,bucket:reviewedActivation.bucket});
  const ctl=new AbortController(),abort=()=>ctl.abort();process.once('SIGINT',abort);
  try{const result=await sampleOnce({owner,ledger,signal:ctl.signal});console.log(JSON.stringify(result,null,2));}
  finally{ledger.close();process.removeListener('SIGINT',abort);}
 }finally{rl.close();}
}
if(import.meta.url===pathToFileURL(process.argv[1]??'').href)await main();
