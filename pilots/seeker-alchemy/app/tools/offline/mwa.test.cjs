const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const app = path.resolve(__dirname,'../..');
const wrapper = '@solana-mobile/mobile-wallet-adapter-protocol-kit';

// Exercise the actual adapter entry points without loading any installed wallet or reader.
function loadEntry(dev,transact) {
  function load(file) {
    const source = fs.readFileSync(path.join(app,file),'utf8');
    const {outputText} = ts.transpileModule(source,{
      compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022},
    });
    const exports = {};
    vm.runInNewContext(outputText,{
      __DEV__:dev, exports,
      require(name) {
        assert.ok(dev,'Release entry loaded a development dependency');
        if (name === '../../tools/mwa-device/adapter') return load('tools/mwa-device/adapter.js');
        if (name === '../../src/monitor/session') return load('src/monitor/session.ts');
        if (name === wrapper) return {transact};
        assert.fail('Unexpected dependency: '+name);
      },
    },{filename:file});
    return exports;
  }
  return load('src/monitor/mockDevice.js').connection;
}

const approved = {accounts:[{address:'synthetic-address'}],auth_token:'synthetic-grant'};
function session(authorize, deauthorize=assert.fail) {
  // Deliberately provide only these capabilities. No private keys, provider or RPC.
  return loadEntry(true,callback=>callback(Object.freeze({authorize,deauthorize})));
}

test('release entry cannot load even the mock wrapper',()=>{
  assert.equal(loadEntry(false,assert.fail),undefined);
});
test('Kit 8 declaration stays outside the parent Kit 5 dependency tree',()=>{
  const parent=require('../../package.json');
  const scope=require('../mwa-device/package.json');
  assert.equal(scope.private,true);
  assert.equal(scope.dependencies[wrapper],'3.0.3');
  assert.match(scope.dependencies['@solana/kit'],/^8\./);
  assert.match(parent.dependencies['@solana/kit'],/^\^5\./);
  assert.ok(!Object.keys({...parent.dependencies,...parent.devDependencies}).some(k=>k.startsWith('@solana-mobile/')));
});
test('malformed grant never creates a usable session',async()=>{
  for (const result of [null,{}, {...approved,accounts:[]},{...approved,accounts:[{address:' '}]},
    {...approved,accounts:[{address:123}]},{...approved,auth_token:' '},{...approved,auth_token:1}]) {
    const s=session(async()=>result);
    await assert.rejects(s.connect(),/authorization unavailable/);
    await s.disconnect();
  }
});
test('simultaneous taps share one authorization and revoke a late grant exactly once',async()=>{
  const pending=Promise.withResolvers();
  let approvals=0;
  const revoked=[];
  const s=session(async args=>{
    approvals++;
    assert.equal(args.chain,'solana:devnet');
    assert.deepEqual(Object.keys(args).sort(),['chain','identity']);
    return pending.promise;
  },async args=>revoked.push(args.auth_token));
  const first=s.connect(),second=s.connect();
  const stop=s.disconnect(),again=s.disconnect();
  await assert.rejects(s.connect(),/disconnect in progress/);
  pending.resolve(approved);
  assert.deepEqual(await Promise.all([first,second,stop,again]),[undefined,undefined,undefined,undefined]);
  assert.equal(approvals,1);
  assert.deepEqual(revoked,['synthetic-grant']);
});
test('failed revoke clears local state, hides provider errors and never reuses the token',async()=>{
  let n=0;
  const attempted=[];
  const s=session(async()=>({...approved,auth_token:'grant-'+(++n)}),async args=>{
    attempted.push(args.auth_token);
    if(attempted.length===1) throw new Error('private diagnostic '+args.auth_token);
  });
  await s.connect();await s.connect();
  await assert.rejects(s.disconnect(),{message:'Local session cleared. Wallet revocation unconfirmed.'});
  await s.disconnect();
  await s.connect();await s.disconnect();
  assert.deepEqual(attempted,['grant-1','grant-2']);
});
test('decline during disconnect causes no deauthorization or retry',async()=>{
  const pending=Promise.withResolvers();
  let attempts=0;
  const s=session(()=>{attempts++;return pending.promise});
  const attempt=s.connect();
  const stop=s.disconnect();
  pending.reject(new Error('synthetic provider error'));
  await assert.rejects(attempt,{message:'Wallet authorization unavailable.'});
  await stop;
  assert.equal(attempts,1);
});
