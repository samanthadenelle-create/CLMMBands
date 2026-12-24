/** Synthetic tests against frozen public reader + durable budget. No transport outside localhost. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import http from 'node:http';
const ROOT=process.env.CLMM_READER_REVIEW_ROOT || fileURLToPath(new URL('../standalone-reader-r2/',import.meta.url));
const ledgerURL=pathToFileURL(join(ROOT,'durable-budget.mjs')).href;
const readerURL=pathToFileURL(join(ROOT,'standalone-readonly-once.mjs')).href;
const {DurableBudget,provisionBudget}=await import(ledgerURL);
const {sampleOnce}=await import(readerURL);
const bucket='synthetic-durable-addendum';
const owner='11111111111111111111111111111111'; // public system-program fixture, not a user
const grant='synthetic-regression-grant-01';
const hash=createHash('sha256').update(grant).digest('hex');
const method='getTokenAccountsByOwner';
function setup(t=Date.now()){
 const dir=realpathSync(mkdtempSync(join(tmpdir(),'durable-addendum-'))),path=join(dir,'ledger.sqlite');
 provisionBudget(path,bucket,t);
 const make=(clock=Date.now)=>new DurableBudget({path,bucket,clock});
 let l=make();l.db.exec('CREATE TABLE consumed_grant (grant_id TEXT PRIMARY KEY, used_at INTEGER NOT NULL);CREATE TABLE grant_active (singleton INTEGER PRIMARY KEY CHECK(singleton=1), grant_id TEXT NOT NULL)');l.close();
 return {path,make,close:()=>rmSync(dir,{recursive:true,force:true})};
}
function child(code,...args){
 const p=spawnSync(process.execPath,['--input-type=module','-e',code,...args],{encoding:'utf8',timeout:10000,env:{PATH:process.env.PATH}});
 assert.equal(p.error,undefined,p.error?.message);assert.equal(p.signal,'SIGKILL',p.stderr||p.stdout);
}
function rows(l){return {consumed:l.db.prepare('SELECT * FROM consumed_grant').all(),active:l.db.prepare('SELECT * FROM grant_active').all(),reservations:l.db.prepare('SELECT * FROM reservation').all()};}
test('public sample acquisition: disposable child crash before COMMIT rolls back; after COMMIT persists both records',async()=>{
 for(const mode of ['before','after']){
  const f=setup();try{
   // Override only the instance transaction hook in disposable test child. Actual
   // public sampleOnce, private acquire and original txn implementation are used.
   // Child kills itself after acquisition inserts but before/after actual COMMIT.
   child(`
    import {DurableBudget} from '${ledgerURL}';
    import {sampleOnce} from '${readerURL}';
    const [path,bucket,mode,owner,grant]=process.argv.slice(1);
    class Interrupted extends DurableBudget{
      txn(fn){
       if(mode==='before')return super.txn(()=>{const x=fn();process.kill(process.pid,'SIGKILL');return x;});
       const x=super.txn(fn);process.kill(process.pid,'SIGKILL');return x;
      }
    }
    const ledger=new Interrupted({path,bucket});
    await sampleOnce({owner,ledger,signal:new AbortController().signal,syntheticEndpoint:'http://127.0.0.1:1/',syntheticGrant:grant});
   `,f.path,bucket,mode,owner,grant);
   const l=f.make();try{
    const r=rows(l);assert.equal(r.reservations.length,0,'crash occurs before any request reservation');
    assert.equal(r.consumed.length,mode==='before'?0:1);assert.equal(r.active.length,mode==='before'?0:1);
    if(mode==='after'){assert.equal(r.consumed[0].grant_id,hash);assert.equal(r.active[0].grant_id,hash);assert.equal(r.active[0].singleton,1);}
   }finally{l.close();}
  }finally{f.close();}
 }
});
test('consumed nonce survives actual rolling-window expiry and reopened database',async()=>{
 const f=setup();let calls=0;
 const server=http.createServer((req,res)=>{let data='';req.on('data',x=>data+=x);req.on('end',()=>{calls++;const p=JSON.parse(data);res.end(JSON.stringify({jsonrpc:'2.0',id:p.id,result:{context:{slot:123},value:[]}}));});});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const endpoint='http://127.0.0.1:'+server.address().port+'/';
 const run=(ledger,id)=>sampleOnce({owner,ledger,signal:new AbortController().signal,syntheticEndpoint:endpoint,syntheticGrant:id});
 let l=f.make();
 try{
  const r=await run(l,grant);assert.match(r.sampleLease,/released/);assert.equal(calls,2);
  const first=rows(l);assert.equal(first.consumed.length,1);assert.equal(first.active.length,0);
  const last=l.inspect().m.last;l.close();l=null;
  await new Promise(r=>setTimeout(r,10100));assert.ok(Date.now()-last>=10000);
  l=f.make();await assert.rejects(run(l,grant),/UNIQUE|constraint/i);assert.equal(calls,2);
  assert.equal(rows(l).consumed.length,1);assert.equal(rows(l).active.length,0);
  // A different grant succeeds and actually purges old completed reservations:
  // this demonstrates replay denial was not just a rolling request-budget denial.
  const second=await run(l,'synthetic-regression-grant-02');assert.match(second.sampleLease,/released/);
  assert.equal(calls,4);assert.equal(rows(l).consumed.length,2);assert.equal(rows(l).reservations.length,2);
 }finally{l?.close();server.closeAllConnections();await new Promise(r=>server.close(r));f.close();}
});
test('six pending reservations survive child crash and rolling window; old pending freezes budget',()=>{
 const t=Date.now(),f=setup(t);try{
  child(`
   import {DurableBudget} from '${ledgerURL}';
   const [path,bucket,stamp,method]=process.argv.slice(1);
   const ledger=new DurableBudget({path,bucket,clock:()=>Number(stamp)});
   for(let i=0;i<6;i++)ledger.reserve(method);
   process.kill(process.pid,'SIGKILL');
  `,f.path,bucket,String(t),method);
  const l=f.make(()=>t+11000);try{
   const r=rows(l);assert.equal(r.reservations.length,6);assert.ok(r.reservations.every(x=>x.pending===1&&x.t===t&&x.method===method));
   assert.throws(()=>l.reserve(method),/rolling budget exhausted/);
   assert.equal(rows(l).reservations.length,6);assert.equal(l.inspect().m.frozen,0);
  }finally{l.close();}
  const again=f.make(()=>t+31000);try{
   assert.throws(()=>again.reserve('getMultipleAccounts'),/unresolved pending request/);
   assert.equal(again.inspect().m.frozen,1);assert.equal(rows(again).reservations.length,6);
   assert.throws(()=>again.reserve(method),/persistent cooldown\/review/);
  }finally{again.close();}
 }finally{f.close();}
});
