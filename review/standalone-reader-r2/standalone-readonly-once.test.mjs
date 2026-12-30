import test from 'node:test';import assert from 'node:assert/strict';import http from 'node:http';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
import * as reader from './standalone-readonly-once.mjs';
import {DurableBudget,provisionBudget} from './durable-budget.mjs';
import {WhirlpoolDeployment} from '@orca-so/whirlpools';
import {fixture} from './synthetic-fixture.mjs';
import {getWhirlpoolAddress} from '@orca-so/whirlpools-client';
const {sampleOnce}=reader;
const owner=WhirlpoolDeployment.mainnet.configAddress,bucket='synthetic-reader-test-ledger';
const [pool]=await getWhirlpoolAddress('So11111111111111111111111111111111111111112','EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',64,WhirlpoolDeployment.mainnet);
async function setup(opts={},mode='ok'){
 const dir=realpathSync(mkdtempSync(join(tmpdir(),'one-reader-fixture-'))),path=join(dir,'ledger.sqlite');
 provisionBudget(path,bucket,Date.now());let ledger=new DurableBudget({path,bucket});ledger.db.exec('CREATE TABLE consumed_grant (grant_id TEXT PRIMARY KEY, used_at INTEGER NOT NULL);CREATE TABLE grant_active (singleton INTEGER PRIMARY KEY, grant_id TEXT NOT NULL)');
 const f=fixture(opts);let calls=0;
 const server=http.createServer((req,res)=>{let body='';req.on('data',c=>body+=c);req.on('end',async()=>{calls++;const p=JSON.parse(body);
 assert.equal(p.params.at(-1).commitment,'finalized');assert.match(p.id,/^[a-f0-9-]{36}$/);
 if(mode==='redirect'){res.statusCode=302;res.setHeader('Location','http://127.0.0.1:1/');res.end();return;}
 if(mode==='rpc-error'){res.end(JSON.stringify({jsonrpc:'2.0',id:p.id,error:{code:-32602}}));return;}
 if(mode==='delay'){setTimeout(()=>{if(!res.destroyed)res.end('{}')},100);return;}
 if(mode==='wrong-id'){res.end(JSON.stringify({jsonrpc:'2.0',id:'wrong',result:{context:{slot:1},value:[]}}));return;}
 const x=await f.rpc({...p,id:p.method==='getMultipleAccounts'&&p.params[0].includes(pool)?'joined-pools':p.id});
 res.statusCode=x.status;if(x.retryAfter)res.setHeader('Retry-After',String(x.retryAfter));res.end(x.body?JSON.stringify({...x.body,id:p.id}):'');
 });});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 return {get ledger(){return ledger},restart:()=>{ledger.close();ledger=new DurableBudget({path,bucket});},calls:()=>calls,endpoint:'http://127.0.0.1:'+server.address().port+'/',close:()=>{ledger.close();server.closeAllConnections();server.close();rmSync(dir,{recursive:true,force:true});}};
}
let seq=0;const run=(f,opts={})=>sampleOnce({owner,ledger:f.ledger,signal:new AbortController().signal,syntheticEndpoint:f.endpoint,syntheticGrant:'synthetic-sample-'+(++seq).toString().padStart(8,'0'),...opts});
test('frozen draft rejects live input before reservation and invalid owner',async()=>{const f=await setup();try{
 await assert.rejects(sampleOnce({owner,ledger:f.ledger,signal:new AbortController().signal}),/unapproved/);
 await assert.rejects(run(f,{owner:'bad'}));assert.equal(f.calls(),0);assert.equal(f.ledger.attempts.length,0);
 }finally{f.close();}});
test('actual SDK synthetic nonempty joins five fixed finalized reads',async()=>{const f=await setup();try{const r=await run(f);assert.equal(r.sourceKind,'synthetic');assert.equal(r.owner.complete,true);assert.equal(r.linkedObservations.length,1);assert.equal(f.calls(),5);assert.equal(r.attempts.length,5);}finally{f.close();}});
test('empty and mixed/bundle distinctions',async()=>{for(const opts of [{empty:true},{mixedDiscovery:true},{hasBundle:true}]){const f=await setup(opts);try{const r=await run(f);if(opts.empty){assert.equal(r.owner.observedCount,0);assert.equal(f.calls(),2);}else{assert.equal(r.rangeConclusion,'unknown');assert.equal(r.owner.complete,false);}}finally{f.close();}}});
test('HTTP redirect, RPC error and wrong wire ID no range and failure cooldown',async()=>{for(const mode of ['redirect','rpc-error','wrong-id']){const f=await setup({},mode);try{const r=await run(f);assert.equal(r.rangeConclusion,'unknown');assert.equal(r.owner.complete,false);assert.ok(f.calls()<=2);const n=f.calls();await assert.rejects(run(f));assert.equal(f.calls(),n);}finally{f.close();}}});
test('cancel before calls and strict local endpoints',async()=>{const f=await setup();try{const c=new AbortController();c.abort();await assert.rejects(run(f,{signal:c.signal}),/cancellation/);await assert.rejects(run(f,{syntheticEndpoint:'https://api.mainnet-beta.solana.com/'}));assert.equal(f.calls(),0);}finally{f.close();}});

test('private factory not exported, grant required, durable replay across restart',async()=>{const f=await setup();try{
 assert.equal(reader.createMainnetTransport,undefined);assert.equal(reader.privateTransport,undefined);assert.equal(reader.acquire,undefined);
 await assert.rejects(run(f,{syntheticGrant:undefined}),/grant/);
 const id='synthetic-reader-once-0001';const result=await run(f,{syntheticGrant:id});assert.match(result.sampleLease,/released/);const n=f.calls();
 f.restart();await assert.rejects(run(f,{syntheticGrant:id}),/UNIQUE|constraint/i);assert.equal(f.calls(),n);
 }finally{f.close();}});
test('concurrent other grant blocked before second request; cancel retains lease across restart',async()=>{const f=await setup({},'delay');try{
 const ctl=new AbortController(),a=run(f,{signal:ctl.signal});
 while(f.calls()<1)await new Promise(r=>setTimeout(r,2));
 await assert.rejects(run(f),/unresolved active/);ctl.abort();
 const r=await a;assert.equal(r.sampleLease,'unresolved: independent reconciliation required');assert.equal(r.owner.complete,false);assert.equal(f.calls(),1);
 f.restart();await assert.rejects(run(f),/cooldown|unresolved/);assert.equal(f.calls(),1);
 }finally{f.close();}});
test('deadline and late response retain lease; no next egress',async()=>{const f=await setup({},'delay');try{
 const r=await run(f,{syntheticTimeoutMs:20});assert.match(r.sampleLease,/unresolved/);assert.equal(r.rangeConclusion,'unknown');assert.equal(f.calls(),1);
 await new Promise(r=>setTimeout(r,120));assert.equal(f.calls(),1);
 f.restart();await assert.rejects(run(f),/cooldown|unresolved/);await new Promise(r=>setTimeout(r,5100));await assert.rejects(run(f),/unresolved active/);assert.ok(f.ledger.db.prepare('SELECT * FROM grant_active').get());assert.equal(f.calls(),1);
 }finally{f.close();}});
test('malformed correlation retains lease, validated terminal response clears',async()=>{for(const mode of ['wrong-id','rpc-error','redirect']){const f=await setup({},mode);try{
 const r=await run(f);assert.equal(r.owner.complete,false);assert.equal(f.calls(),1);assert.equal(Boolean(f.ledger.db.prepare('SELECT * FROM grant_active').get()),mode==='wrong-id');
 f.restart();assert.equal(Boolean(f.ledger.db.prepare('SELECT * FROM grant_active').get()),mode==='wrong-id');assert.equal(f.calls(),1);
 }finally{f.close();}}});
test('pre-existing crash marker blocks new sample across restart',async()=>{const f=await setup();try{f.ledger.db.prepare('INSERT INTO grant_active VALUES(1,?)').run('a'.repeat(64));f.restart();await assert.rejects(run(f),/unresolved active/);assert.equal(f.calls(),0);}finally{f.close();}});
