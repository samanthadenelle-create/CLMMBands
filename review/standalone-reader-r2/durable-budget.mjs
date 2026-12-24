/** Local single-host durable budget. Explicit shared provisioned DB; never stores owner/endpoint. */
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {dirname} from 'node:path';
import {existsSync,realpathSync,statSync,lstatSync,openSync,closeSync,chmodSync} from 'node:fs';
const METHODS=new Set(['getTokenAccountsByOwner','getMultipleAccounts']);
const BUCKET=/^[A-Za-z0-9_-]{16,80}$/;
const safeTime=t=>typeof t==='number'&&Number.isSafeInteger(t)&&t>=0;
const SCHEMA="CREATE TABLE meta (bucket TEXT PRIMARY KEY, last INTEGER NOT NULL, blocked INTEGER NOT NULL, frozen INTEGER NOT NULL, version INTEGER NOT NULL); CREATE TABLE reservation (id TEXT PRIMARY KEY, bucket TEXT NOT NULL, method TEXT NOT NULL, t INTEGER NOT NULL, pending INTEGER NOT NULL);";
function secureParent(path){
 const dir=dirname(path),st=lstatSync(dir);
 if(realpathSync(dir)!==dir||!st.isDirectory()||st.uid!==process.getuid()||(st.mode&0o077)!==0)throw Error('private authoritative ledger directory required');
}
function secureFile(path){
 secureParent(path);
 const st=lstatSync(path);
 if(!st.isFile()||st.nlink!==1||st.uid!==process.getuid()||(st.mode&0o077)!==0||realpathSync(path)!==path)throw Error('private single-link authoritative ledger required');
 return st;
}
export function provisionBudget(path,bucket,t){
 if(typeof path!=='string'||!path.startsWith('/')||!BUCKET.test(bucket)||!safeTime(t)||existsSync(path))throw Error('explicit fresh ledger provisioning required');
 secureParent(path);const fd=openSync(path,'wx',0o600);closeSync(fd);
 const db=new DatabaseSync(path);
 try{db.exec(SCHEMA);db.prepare("INSERT INTO meta VALUES(?,?,0,0,1)").run(bucket,t);}
 finally{db.close();}
}
export class DurableBudget{
 constructor({path,bucket,clock=Date.now,limit=12,perMethod=6,windowMs=10000}){
  if(typeof path!=='string'||!path.startsWith('/')||!existsSync(path)||realpathSync(path)!==path||!statSync(path).isFile()||!BUCKET.test(bucket)||
   ![limit,perMethod,windowMs].every(x=>Number.isSafeInteger(x)&&x>0)||limit!==12||perMethod!==6||windowMs!==10000)throw Error('existing authoritative local ledger and fixed policy required');
  this.identity=secureFile(path);this.path=path;
  this.db=new DatabaseSync(path);this.db.exec('PRAGMA busy_timeout=1500; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;');
  this.bucket=bucket;this.clock=clock;this.limit=limit;this.perMethod=perMethod;this.window=windowMs;
  this.attempts=[];this.operatorReview=false;
  try{this.inspect();}catch(e){this.db.close();throw e;}
 }
 close(){this.db.close();}
 txn(fn){this.db.exec('BEGIN IMMEDIATE');try{const x=fn();this.db.exec('COMMIT');return x;}catch(e){this.db.exec('ROLLBACK');throw e;}}
 inspect(){
  const identity=secureFile(this.path);if(identity.dev!==this.identity.dev||identity.ino!==this.identity.ino)throw Error('ledger identity changed');
  const expected={meta:['bucket','last','blocked','frozen','version'],reservation:['id','bucket','method','t','pending']};
  for(const [table,cols] of Object.entries(expected)){if(this.db.prepare('PRAGMA table_info('+table+')').all().map(x=>x.name).join(',')!==cols.join(','))throw Error('ledger schema malformed');}
  const metas=this.db.prepare('SELECT * FROM meta').all();
  if(metas.length!==1||metas[0].bucket!==this.bucket)throw Error('ledger bucket mismatch');
  const m=metas[0];
  if(!safeTime(m.last)||!safeTime(m.blocked)||![0,1].includes(m.frozen)||m.version!==1)throw Error('ledger state malformed');
  const rows=this.db.prepare('SELECT * FROM reservation').all();
  if(rows.some(r=>typeof r.id!=='string'||r.bucket!==this.bucket||!METHODS.has(r.method)||!safeTime(r.t)||r.t>m.last||![0,1].includes(r.pending)))throw Error('ledger reservation malformed');
  return {m,rows};
 }
 reserve(method){
  if(!METHODS.has(method))throw Error('method not budgeted');
  const r=this.txn(()=>{
   const {m,rows}=this.inspect(),now=this.clock();
   if(!safeTime(now)||now<m.last){this.db.prepare('UPDATE meta SET frozen=1 WHERE bucket=?').run(this.bucket);return {error:'clock regression; operator review'};}
   this.db.prepare('UPDATE meta SET last=? WHERE bucket=?').run(now,this.bucket);
   if(m.frozen||now<m.blocked)return {error:'persistent cooldown/review'};
   // Crash or abandoned request is conservative: frozen pending until explicit
   // reconciliation, no silent window expiry/restart bypass.
   if(rows.some(x=>x.pending===1&&now-x.t>=30000)){
    this.db.prepare('UPDATE meta SET frozen=1 WHERE bucket=?').run(this.bucket);return {error:'unresolved pending request; review'};
   }
   const recent=rows.filter(x=>now-x.t<this.window||x.pending===1);
   if(recent.length>=this.limit||recent.filter(x=>x.method===method).length>=this.perMethod)return {error:'durable rolling budget exhausted'};
   this.db.prepare('DELETE FROM reservation WHERE pending=0 AND t<=?').run(now-this.window);
   const id=randomUUID();this.db.prepare('INSERT INTO reservation VALUES(?,?,?,?,1)').run(id,this.bucket,method,now);
   return {id,now};
  });
  if(r.error)throw Error(r.error);
  this.attempts.push({method,time:r.now});return r.id;
 }
 complete(id,outcome){
  const r=this.txn(()=>{
   const {m,rows}=this.inspect(),now=this.clock();
   if(!safeTime(now)||now<m.last){this.db.prepare('UPDATE meta SET frozen=1 WHERE bucket=?').run(this.bucket);return {error:'clock regression; operator review'};}
   const row=rows.find(x=>x.id===id&&x.pending===1);
   if(!row)throw Error('unreserved completion');
   let block=m.blocked,frozen=m.frozen;
   if(outcome?.status===429){const delay=outcome.retryAfterMs;
    if(!safeTime(delay)||delay>60000)frozen=1;
    else block=Math.max(block,now+Math.max(delay,5000));
   }else if(outcome?.status!==200)block=Math.max(block,now+5000);
   if(!safeTime(block))frozen=1;
   this.db.prepare('UPDATE meta SET last=?,blocked=?,frozen=? WHERE bucket=?').run(now,safeTime(block)?block:m.blocked,frozen,this.bucket);
   this.db.prepare('UPDATE reservation SET pending=0 WHERE id=?').run(id);
   return {};
  });
  if(r.error)throw Error(r.error);
 }
 async read(method,fn,receipt={}){const id=this.reserve(method);if(this.attempts.length)Object.assign(this.attempts[this.attempts.length-1],receipt);let result;
  try{result=await fn();}catch(e){this.complete(id,{status:0});throw e;}
  this.complete(id,result);return result;
 }
}
