'use strict';

// AP-01 tests the production watch path against an independent frozen portfolio.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const {owners, expected, pool, classic, modern, blockTime, scan, info, proofAddresses,
  resultFor} = require('./alchemyFixture.cjs');

const root = path.resolve(__dirname, '../..');
function compile(file) {
  return ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    fileName: file, compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX},
  }).outputText;
}

require.extensions['.ts'] = (mod, file) => mod._compile(compile(file), file);
const {createForeground} = require('../../src/monitor/foreground.ts');
const {createBudget} = require('../../src/monitor/seekerReader.ts');

function pilotTransport(bridge, os = 'android') {
  const Module = require('node:module');
  const file = require.resolve('../mwa-device/alchemyTransport.ts');
  const entry = new Module(file, module);
  entry.filename = file;
  entry.paths = module.paths;
  const inherited = entry.require.bind(entry);
  entry.require = id => id === 'react-native' ? {
    Platform: {OS: os}, NativeModules: {ClmmAlchemyPilot: bridge},
  } : inherited(id);
  entry._compile(compile(file), file);
  return entry.exports.getPilotTransport();
}

// This stand-in occupies the credential/TLS boundary. Only the production JS
// adapter, archive codec, reader and foreground model execute in these tests.
function pilot(t, {watchOnly = true, limit = 60, authorizeAccounts} = {}) {
  const f = {
    calls: [], unexpected: [], cancelled: [], walletCalls: 0, configured: false,
    slot: 700, time: blockTime * 1000 + 500, status: 200, poolSlot: null, empty: false,
    pauseAt: null, reached: Promise.withResolvers(), release: Promise.withResolvers(),
  };
  const bridge = {
    async configure() { f.configured = true; return true; },
    clear() { f.configured = false; },
    cancel(id) { f.cancelled.push(id); },
    async post(id, body) {
      const msg = JSON.parse(body);
      f.calls.push({...msg, transportId: id});
      if (!f.configured) {
        f.unexpected.push('posted without a credential');
        throw new Error('synthetic credential unavailable');
      }
      if (f.pauseAt === msg.method) {
        f.reached.resolve();
        await f.release.promise;
      }
      if (f.status !== 200) return {status: f.status, body: 'private synthetic diagnostic'};
      let result;
      try {
        result = resultFor(msg.method, msg.params, f);
      } catch (error) {
        f.unexpected.push({method: msg.method, params: msg.params});
        throw error;
      }
      return {status: 200, body: JSON.stringify({jsonrpc: '2.0', id: msg.id, result})};
    },
  };
  f.transport = pilotTransport(bridge);
  f.app = createForeground({
    watchOnly, authorizeAccounts, request: f.transport.request, now: () => f.time,
    budget: createBudget({now: () => f.time, limit, windowMs: 60000}),
    transact() { f.walletCalls++; throw new Error('watch mode launched a wallet'); },
  });
  f.view = () => f.app.current();
  f.watch = (n = 0) => f.app.watch(owners[n], f.view().revision);
  f.allow = () => f.app.consent(true, f.view().revision);
  f.refresh = () => f.app.refresh(f.view().revision);
  t.after(() => {
    f.release.resolve();
    f.app.setActive(false);
    f.transport.clear();
    assert.equal(f.walletCalls, 0);
    assert.deepEqual(f.unexpected, []);
  });
  return f;
}

async function ready(f) {
  assert.equal(await f.transport.configure(), true);
  f.app.setActive(true);
  f.watch();
  assert.equal(f.view().selected, owners[0]);
  assert.equal(f.view().consented, false);
  f.allow();
  assert.equal(f.view().consented, true);
  assert.deepEqual(f.calls, []);
}

function assertHidden(f) {
  assert.deepEqual(f.view().rows, []);
  assert.notEqual(f.view().kind, 'complete');
}

test('AP-01 manual watch reads two direct and two bundled positions from one finalized fixture slot', async t => {
  const f = pilot(t);
  await ready(f);
  await f.app.connect(f.view().revision); // Watch accounts never acquire a wallet session.
  await f.refresh();
  const state = f.view();
  assert.equal(state.kind, 'complete');
  assert.equal(state.selected, owners[0]);
  assert.equal(state.slot, 700);
  assert.equal(state.observedAt, blockTime * 1000);
  const ordered = rows => [...rows].sort((a, b) => a.address.localeCompare(b.address));
  assert.deepEqual(ordered(state.rows), ordered(expected));
  assert.equal(f.calls.length, 15);
  assert.equal(new Set(f.calls.map(c => c.transportId)).size, 15);
  assert.equal(new Set(f.calls.map(c => c.id)).size, 15);
  assert.ok(f.calls.every(c => c.jsonrpc === '2.0'));
  assert.deepEqual(f.calls.slice(0, 3).map(c => [c.method, c.params]), [
    ['getGenesisHash', []], ['getSlot', [{commitment: 'finalized'}]], ['getBlockTime', [700]],
  ]);
  assert.deepEqual(f.calls.filter(c => c.method === scan).map(c => c.params), [
    [owners[0], {programId: classic}, {slot: 700, pageLimit: 1000}],
    [owners[0], {programId: classic}, {slot: 700, pageLimit: 1000, pageKey: 'next'}],
    [owners[0], {programId: modern}, {slot: 700, pageLimit: 1000}],
  ]);
  const proofs = f.calls.filter(c => c.method === info).map(c => c.params);
  assert.deepEqual(proofs.map(p => p[0]).sort(), [...proofAddresses].sort());
  for (const [address, options] of proofs) assert.deepEqual(options, {slot: state.slot, encoding: 'base64'}, address);
  await f.app.disconnect();
  assertHidden(f);
  assert.equal(f.view().selected, null);
});

test('AP-01 watch selection is foreground-only, revision-bound and isolated from the wallet path', async t => {
  const wallet = pilot(t, {watchOnly: false});
  wallet.app.setActive(true);
  wallet.watch();
  assert.equal(wallet.view().selected, null);

  const f = pilot(t);
  f.watch(); // inactive
  assert.equal(f.view().selected, null);
  f.app.setActive(true);
  await f.app.connect(f.view().revision);
  for (const invalid of ['', '0'.repeat(32), '1'.repeat(31), '🟥'.repeat(40), 7]) {
    f.app.watch(invalid, f.view().revision);
    assert.equal(f.view().selected, null);
  }
  f.watch();
  const previous = f.view().revision;
  f.watch(1);
  f.app.consent(true, previous);
  await f.app.refresh(previous);
  assert.equal(f.view().selected, owners[1]);
  assert.equal(f.view().consented, false);
  f.allow(); // changing on-screen input must invalidate old actions
  const approved = f.view().revision;
  f.app.watch('invalid', approved);
  await f.app.refresh(approved);
  assert.equal(f.view().selected, null);
  assert.equal(f.view().consented, false);
  assert.deepEqual(f.calls, []);
});

test('AP-01 a backgrounded pending watch aborts native IO and cannot publish after resuming', async t => {
  const f = pilot(t);
  await ready(f);
  f.pauseAt = scan;
  const reading = f.refresh();
  // Timeout gives an actionable failure when an earlier part of the path never reaches enumeration.
  await Promise.race([f.reached.promise, reading.then(() => { throw new Error('No pending owner scan'); })]);
  const old = f.view().revision, inFlight = f.calls.at(-1).transportId;
  f.app.setActive(false);
  f.app.setActive(true);
  f.release.resolve();
  await reading;
  assert.deepEqual(f.cancelled, [inFlight]);
  assertHidden(f);
  assert.equal(f.view().selected, null);
  assert.equal(f.view().consented, false);
  await f.app.refresh(old);
  assert.equal(f.calls.length, 4);
});

test('AP-01 replacement, same-slot proof disagreement and expiration each clear superseded rows', async t => {
  const f = pilot(t);
  await ready(f);
  await f.refresh();
  assert.equal(f.view().rows.length, 4);
  f.slot++;
  f.poolSlot = f.slot - 1;
  await f.refresh();
  assert.equal(f.calls.at(-1).params[0], pool);
  assertHidden(f);
  f.poolSlot = null;
  f.slot++;
  f.empty = true;
  await f.refresh();
  assert.equal(f.view().kind, 'complete');
  assert.deepEqual(f.view().rows, []);
  assert.equal(f.view().slot, f.slot);
  const calls = f.calls.length;
  f.time = (blockTime + 60) * 1000;
  assert.equal(f.view().kind, 'stale');
  assertHidden(f);
  assert.equal(f.calls.length, calls);
});

test('AP-01 account changes share the physical request allowance', async t => {
  const f = pilot(t, {limit: 15});
  await ready(f);
  await f.refresh();
  assert.equal(f.view().rows.length, 4);
  f.watch(1);
  assert.equal(f.view().selected, owners[1]);
  assert.equal(f.view().consented, false);
  assertHidden(f);
  f.allow();
  await f.refresh();
  assertHidden(f);
  assert.equal(f.calls.length, 15);
});

for (const denial of [401, 403]) {
  test('AP-01 synthetic HTTP ' + denial + ' latches the transport across local cleanup', async t => {
    const f = pilot(t);
    await ready(f);
    f.status = denial;
    await f.refresh();
    assertHidden(f);
    assert.equal(f.calls.length, 1);
    assert.doesNotMatch(JSON.stringify(f.view()), /private synthetic diagnostic/);
    assert.equal(f.transport.blocked(), true);
    f.transport.clear();
    assert.equal(await f.transport.configure(), false);
    await f.refresh();
    assert.equal(f.calls.length, 1);
  });
}

test('AP-01 routes the Android dashboard and links its provider only for a dedicated pilot build', () => {
  const dashboard = '../components/WalletDashboard';
  function config(file, env) {
    const module = {exports: {}};
    vm.runInNewContext(fs.readFileSync(path.join(root, file), 'utf8'), {
      module, __dirname: root, process: {env}, require(name) {
        if (name === 'node:path' || name === 'path') return path;
        assert.equal(name, 'expo/metro-config');
        return {getDefaultConfig: () => ({resolver: {}})};
      },
    });
    return module.exports;
  }
  function route(env, os) {
    return config('metro.config.js', env).resolver.resolveRequest({
      originModulePath: path.join(root, 'src/app/index.tsx'), resolveRequest: (_, name) => name,
    }, dashboard, os);
  }
  function packages(env) {
    return Object.values(config('react-native.config.js', env).dependencies || {})
      .map(entry => entry.root);
  }
  const only = {NODE_ENV: 'production', CLMM_ALCHEMY_PILOT: '1'};
  assert.match(route(only, 'android'), /\/AlchemyPilot(?:\.tsx)?$/);
  assert.deepEqual(packages(only), [path.join(root, 'tools/mwa-device/alchemy-bridge')]);
  for (const os of ['web', 'ios']) assert.equal(route(only, os), dashboard);
  for (const flag of ['CLMM_TEST_MWA', 'CLMM_FOREGROUND_READ', 'CLMM_VERIFY_OFFICIAL',
    'CLMM_MWA_MOCK_ONLY', 'CLMM_OFFLINE_APK']) {
    for (const value of ['0', '1']) {
      const clash = {...only, [flag]: value};
      assert.equal(route(clash, 'android'), dashboard, flag);
      assert.deepEqual(packages(clash), [], flag);
    }
  }
  for (const env of [{}, {CLMM_ALCHEMY_PILOT: '0'}]) {
    assert.equal(route(env, 'android'), dashboard);
    assert.deepEqual(packages(env), []);
  }
});

test('AP-01 unconfigured, expired dialog, wrong platform and unsupported method cannot dispatch', async () => {
  const waiting = Promise.withResolvers();
  const counts = {prompts: 0, clears: 0, posts: 0};
  const bridge = {
    configure() { counts.prompts++; return waiting.promise; },
    clear() { counts.clears++; }, cancel() {},
    post() { counts.posts++; throw new Error('unexpected'); },
  };
  const transport = pilotTransport(bridge);
  const signal = new AbortController().signal;
  await assert.rejects(transport.request('getGenesisHash', [], signal));
  const configuring = transport.configure();
  assert.equal(await transport.configure(), false);
  transport.clear();
  waiting.resolve(true);
  assert.equal(await configuring, false);
  await assert.rejects(transport.request('getGenesisHash', [], signal));
  assert.equal(await transport.configure(), true);
  await assert.rejects(transport.request('getVersion', [], signal));
  const early = new AbortController();
  early.abort();
  await assert.rejects(transport.request('getGenesisHash', [], early.signal));
  for (const os of ['web', 'ios']) {
    const other = pilotTransport(bridge, os);
    assert.equal(await other.configure(), false);
    await assert.rejects(other.request('getGenesisHash', [], signal));
    other.clear();
  }
  assert.deepEqual(counts, {prompts: 2, clears: 1, posts: 0});
});

test('AP-01 Android digest compatibility handles typed array slices and preserves an available digest', async () => {
  const {installPilotDigest} = require('../mwa-device/pilotDigest.ts');
  const target = {};
  installPilotDigest(target);
  const {subtle} = target.crypto;
  const bytes = Uint8Array.from([0, 97, 98, 99, 0]);
  const hash = await subtle.digest('SHA-256', bytes.subarray(1, 4));
  assert.equal(Buffer.from(hash).toString('hex'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  await assert.rejects(subtle.digest('SHA-512', bytes));
  const supplied = {crypto: {subtle: {digest: async () => 'system digest'}}};
  const saved = supplied.crypto.subtle.digest;
  installPilotDigest(supplied);
  assert.equal(supplied.crypto.subtle.digest, saved);
});

const encodedAccounts = [1, 2].map(value => Buffer.alloc(32, value).toString('base64'));

test('AP-01 MWA approves once before provider setup, and selection requires its own Alchemy grant and tap', async t => {
  const wallet = [];
  const f = pilot(t, {authorizeAccounts: async (...args) => {
    wallet.push(args);
    return encodedAccounts;
  }});
  await f.app.connect(f.view().revision);
  assert.deepEqual(wallet, []); // inactive
  f.app.setActive(true);
  await f.app.connect(f.view().revision);
  assert.deepEqual(wallet, [[]]);
  assert.deepEqual(f.view().accounts, owners);
  assert.equal(f.view().selected, null);
  assert.equal(f.view().consented, false);
  assert.equal(f.configured, false);
  await f.refresh();
  assert.deepEqual(f.calls, []);

  f.app.select(1, f.view().revision);
  const obsolete = f.view().revision;
  f.app.select(0, obsolete);
  f.app.consent(true, obsolete);
  await f.refresh();
  assert.equal(f.view().selected, owners[0]);
  assert.equal(f.view().consented, false);
  assert.deepEqual(f.calls, []);
  assert.equal(await f.transport.configure(), true);
  f.allow();
  assert.deepEqual(f.calls, []);
  await f.refresh();
  assert.equal(f.view().kind, 'complete');
  assert.equal(f.view().rows.length, 4);
  assert.equal(f.calls.length, 15);
  await f.app.disconnect();
  assert.equal(f.view().selected, null);
  assert.deepEqual(f.view().accounts, []);
  assertHidden(f);
  assert.deepEqual(wallet, [[]]);
});

test('AP-01 denied, malformed or duplicated MWA accounts disclose no addresses and retain no partial grant', async t => {
  for (const response of [
    new Error('synthetic-private-wallet-detail'), null, [],
    {auth_token: 'synthetic-private-token', accounts: encodedAccounts},
    [encodedAccounts[0], encodedAccounts[0]], [encodedAccounts[0], ''],
    [Buffer.alloc(31).toString('base64')], [encodedAccounts[0] + ' '], ['0'.repeat(44)],
  ]) {
    let attempts = 0;
    const f = pilot(t, {authorizeAccounts: async () => {
      attempts++;
      if (response instanceof Error) throw response;
      return response;
    }});
    f.app.setActive(true);
    await f.app.connect(f.view().revision);
    f.app.select(0, f.view().revision);
    f.allow();
    await f.refresh();
    assert.equal(attempts, 1);
    assert.deepEqual(f.view().accounts, []);
    assert.deepEqual(f.calls, []);
    assert.equal(f.view().selected, null);
    assert.equal(f.view().consented, false);
    assert.doesNotMatch(JSON.stringify(f.view()), /synthetic-private|auth_token/);
    assertHidden(f);
  }
});

test('AP-01 wallet-return pause may complete once while another pause or local disconnect invalidates late accounts', async t => {
  for (const action of ['return', 'second pause', 'disconnect']) {
    const response = Promise.withResolvers();
    let attempts = 0;
    const f = pilot(t, {authorizeAccounts: () => {
      attempts++;
      return response.promise;
    }});
    f.app.setActive(true);
    const revision = f.view().revision;
    const pending = f.app.connect(revision);
    await f.app.connect(revision);
    assert.equal(attempts, 1);
    f.app.setActive(false);
    assert.equal(f.view().active, false);
    assert.deepEqual(f.view().accounts, []);
    f.app.setActive(true);
    if (action === 'second pause') {
      f.app.setActive(false);
      f.app.setActive(true);
    }
    if (action === 'disconnect') await f.app.disconnect();
    response.resolve(encodedAccounts);
    await pending;
    assert.deepEqual(f.view().accounts, action === 'return' ? owners : []);
    assert.equal(f.view().selected, null);
    assert.equal(f.view().consented, false);
    assert.equal(f.configured, false);
    assert.deepEqual(f.calls, []);
  }
});

// Render the pilot component's controls with synchronous hook storage. Execute
// its real effects and handlers against the production foreground controller.
function panelHarness() {
  let hooks = [], cursor = 0, effect, cleanup, component;
  const wallet = Promise.withResolvers();
  const h = {prompts: 0, reads: 0, walletCalls: 0};
  function state(initial) {
    const index = cursor++;
    if (!(index in hooks)) hooks[index] = typeof initial === 'function' ? initial() : initial;
    return [hooks[index], value => { hooks[index] = value; }];
  }
  const jsx = (type, props) => ({type, props});
  const transport = {
    blocked: () => false, clear() {},
    configure: async () => { h.prompts++; return true; },
    request: async () => { h.reads++; throw new Error('synthetic expired credential'); },
  };
  const imports = {
    react: {useState: state, useReducer: (_, initial) => state(initial),
      useRef: value => state(() => ({current: value}))[0],
      useEffect: cb => { if (!cleanup) effect = cb; }},
    'react/jsx-runtime': {jsx, jsxs: jsx, Fragment: 'Fragment'},
    'react-native': {
      AppState: {currentState: 'active', addEventListener: () => ({remove() {}})},
      StyleSheet: {create: value => value},
      NativeModules: {ClmmPilotWallet: {authorizeAccounts: () => { h.walletCalls++; return wallet.promise; }}},
      FlatList: 'FlatList', Pressable: 'Pressable', Text: 'Text', TextInput: 'TextInput', View: 'View',
    },
    'react-native-safe-area-context': {SafeAreaView: 'SafeAreaView'},
    '../../src/monitor/foreground': {createForeground: options => (h.controller = createForeground(options))},
    '../../src/monitor/seekerReader': {createBudget}, './alchemyTransport': {getPilotTransport: () => transport},
    './pilotDigest': {installPilotDigest() {}},
  };
  const file = path.join(root, 'tools/mwa-device/AlchemyPilot.tsx');
  const exports = {};
  vm.runInNewContext(compile(file), {exports, require(name) {
    assert.ok(Object.hasOwn(imports, name), 'unexpected panel module ' + name);
    return imports[name];
  }}, {filename: file});
  component = exports.default;
  function render() { cursor = 0; return component(); }
  function nodes() {
    const result = [];
    function visit(el) {
      if (Array.isArray(el)) { el.forEach(visit); return; }
      if (!el?.props) return;
      result.push(el.props);
      visit(el.props.children);
      visit(el.props.ListHeaderComponent);
    }
    visit(render());
    return result;
  }
  h.mount = () => { hooks = []; render(); cleanup = effect(); };
  h.unmount = () => { cleanup(); cleanup = null; };
  h.control = label => nodes().find(p => p.title === label || p.accessibilityLabel === label);
  h.tap = async label => {
    const button = h.control(label);
    assert.ok(button, 'missing control ' + label);
    assert.ok(!button.disabled, 'disabled control ' + label);
    await button.onPress();
    await new Promise(resolve => setImmediate(resolve));
  };
  h.wallet = wallet;
  return h;
}

test('AP-01 unmount invalidates pending native approval before a new screen can consume its result', async () => {
  const h = panelHarness();
  h.mount();
  await h.tap('Connect wallet');
  assert.equal(h.walletCalls, 1);
  assert.equal(h.controller.current().busy, true);
  h.unmount();
  h.mount();
  h.wallet.resolve(encodedAccounts);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.controller.current().accounts, []);
  assert.equal(h.controller.current().selected, null);
  assert.equal(h.prompts, 0);
  assert.equal(h.reads, 0);
  h.unmount();
});

test('AP-01 replacing an expired token retains the account and requires new consent before any refresh', async () => {
  const h = panelHarness();
  h.mount();
  await h.tap('Connect wallet');
  h.wallet.resolve(encodedAccounts);
  await new Promise(resolve => setImmediate(resolve));
  await h.tap(owners[0]);
  await h.tap('Enter pilot token');
  await h.tap('Allow Alchemy for this account');
  await h.tap('Refresh positions');
  assert.equal(h.reads, 1); // the stand-in rejects the first request as an expired session.
  const obsoleteRefresh = h.control('Refresh positions');
  await h.tap('Replace pilot token');
  assert.equal(h.prompts, 2);
  assert.equal(h.walletCalls, 1);
  assert.equal(h.controller.current().selected, owners[0]);
  assert.equal(h.controller.current().consented, false);
  assert.equal(h.control('Refresh positions').disabled, true);
  assert.deepEqual(h.controller.current().rows, []);
  await obsoleteRefresh.onPress();
  assert.equal(h.reads, 1);
  await h.tap('Allow Alchemy for this account');
  assert.equal(h.reads, 1);
  await h.tap('Refresh positions');
  assert.equal(h.reads, 2);
  h.unmount();
});
