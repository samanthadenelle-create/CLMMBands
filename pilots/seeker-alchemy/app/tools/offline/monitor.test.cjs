const {test}=require('node:test');
const assert=require('node:assert/strict');
const ts=require('typescript');
const fs=require('node:fs');
// Run only local domain and view model code without React Native, network or devices.
require.extensions['.ts']=(mod,file)=>mod._compile(ts.transpileModule(fs.readFileSync(file,'utf8'),
  {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,file);
const {Monitor,present}=require('../../src/monitor/viewModel.ts');
const {range}=require('../../src/monitor/model.ts');
const {fixtures}=require('../../src/monitor/fixtures.ts');
const {testWalletSession}=require('../../src/monitor/session.ts');

test('lower included, upper excluded, absent tick and empty liquidity distinct',async()=>{
 const {rows:[b]}=await fixtures.read('Bands');
 assert.equal(range({...b,tick:b.lowerTick}),'In range');
 assert.equal(range({...b,tick:b.upperTick}),'Out of range');
 assert.equal(range({...b,tick:null}),'Unknown');
 assert.equal(range({...b,liquidity:'0'}),'No liquidity');
});
test('list keeps every band and never invents missing amounts or a price marker',async()=>{
 const p=await fixtures.read('Bands');
 const view=present({...p,rows:Array.from({length:105},(_,i)=>({...p.rows[i%3],address:String(i)}))});
 assert.equal(view.rows.length,105);
 assert.equal(view.rows[2].net,'Unknown');assert.equal(view.rows[2].percent,null);
 assert.equal(view.active,'Unknown');assert.equal(view.rows[1].percent,100);
 assert.equal(view.rows[0].net,'$60.74');
});
test('confirmed empty, unknown and disconnected have distinct views',async()=>{
 for(const scenario of ['Empty','Unavailable','Disconnected'])
   assert.equal(present(await fixtures.read(scenario)).kind,scenario.toLowerCase());
 const vm=new Monitor({read:async()=>{throw new Error('403')}},assert.fail);
 await vm.refresh();assert.equal(vm.get().portfolio.kind,'unavailable');vm.stop();
});
test('refresh rejects overlap and late results, timer follows successful reads',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout']});
 const tasks=[];const vm=new Monitor({read:()=>new Promise(done=>tasks.push(done))},assert.fail);
 const first=vm.refresh();await vm.refresh();assert.equal(tasks.length,1);
 t.mock.timers.tick(10000); // Next manual call is 60s after the first and 50s after choose.
 vm.choose('Empty');tasks[1](await fixtures.read('Empty'));tasks[0](await fixtures.read('Bands'));await first;
 assert.equal(vm.get().portfolio.kind,'empty');
 t.mock.timers.tick(50000);const manual=vm.refresh();tasks[2](await fixtures.read('Bands'));await manual;
 t.mock.timers.tick(10000);assert.equal(tasks.length,3);
 t.mock.timers.tick(50000);assert.equal(tasks.length,4);
 vm.stop();tasks[3](await fixtures.read('Empty'));await Promise.resolve();assert.equal(vm.get().portfolio.kind,'bands');
});
test('guide has no external action, venue gets the fixed portfolio link only',async()=>{
 const urls=[];const vm=new Monitor(fixtures,async url=>urls.push(url));
 vm.select('Learn');vm.next();vm.next();vm.next();
 assert.equal(vm.get().tab,'Bands');assert.deepEqual(urls,[]);
 await vm.visit();assert.deepEqual(urls,['https://www.orca.so/portfolio']);
});
test('injected authorization double only, no signing, revokes once',async()=>{
 const calls=[];
 const session=testWalletSession(async fn=>fn({
   authorize:async arg=>{calls.push(arg);return {accounts:[{address:'fixture'}],auth_token:'synthetic'}},
   deauthorize:async arg=>calls.push(arg)
 }));
 const vm=new Monitor(fixtures,assert.fail,session);
 await vm.walletIntent();assert.equal(vm.get().connected,true);
 await vm.walletIntent();assert.equal(vm.get().connected,false);await session.disconnect();
 assert.deepEqual(calls,[{chain:'solana:devnet',identity:{name:'CLMMBands Beta'}},{auth_token:'synthetic'}]);
});
test('missing wallet and declined authorization stay disconnected',async()=>{
 const vm=new Monitor(fixtures,assert.fail);await vm.walletIntent();assert.equal(vm.get().connected,false);
 const denied=new Monitor(fixtures,assert.fail,testWalletSession(async()=>{throw new Error('declined')}));
 await denied.walletIntent();assert.equal(denied.get().connected,false);assert.ok(denied.get().error);
});
