// Run explicitly after installing this private scope. Never load native transport.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const protocol = '@solana-mobile/mobile-wallet-adapter-protocol';
const wrapper = protocol + '-kit';

function load(file, imports) {
  const source = fs.readFileSync(path.join(__dirname, file), 'utf8');
  const {outputText} = ts.transpileModule(source, {
    compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022},
  });
  const exports = {};
  vm.runInNewContext(outputText, {exports, require(id) {
    assert.ok(Object.hasOwn(imports, id), 'Unexpected import ' + id);
    return imports[id];
  }}, {filename: file});
  return exports;
}

test('installed native Kit wrapper uses only synthetic authorization and revocation', async () => {
  const calls = [];
  const wallet = Object.freeze({
    async authorize(args) {
      assert.equal(args.chain, 'solana:devnet');
      assert.deepEqual(Object.keys(args).sort(), ['chain', 'identity']);
      calls.push('authorize');
      return {accounts: [{address: 'fixture'}], auth_token: 'fixture'};
    },
    async deauthorize(args) {
      assert.equal(args.auth_token, 'fixture');
      calls.push('deauthorize');
    },
  });
  const pkg = require('./node_modules/' + wrapper + '/package.json');
  assert.equal(pkg.version, require('./package.json').dependencies[wrapper]);
  const sdk = load(path.join('node_modules', wrapper, pkg.exports['react-native']), {
    [protocol]: {transact: async cb => cb(wallet)},
    [protocol + '/encoding']: {},
    '@solana/transactions': {},
  });
  const {connection} = load('adapter.js', {
    [wrapper]: sdk,
    '../../src/monitor/session': load('../../src/monitor/session.ts', {}),
  });
  assert.deepEqual(Object.keys(connection).sort(), ['connect', 'disconnect']);
  await connection.connect();
  await connection.disconnect();
  assert.deepEqual(calls, ['authorize', 'deauthorize']);
});
