'use strict';

// MH-01. Pipe MockSessionTest trace into this file. This is a host replay.
// The installed JS packages run in VMs. No RN runtime or Android Activity runs.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const device = path.resolve(__dirname, '..');
const root = path.resolve(device, '../..');
const protocol = '@solana-mobile/mobile-wallet-adapter-protocol';
const wrapper = protocol + '-kit';
const appKit = require('node:module').createRequire(path.join(root, 'package.json'))('@solana/kit');
const bytes = n => Buffer.alloc(32, n);
const owners = [1, 2].map(n => appKit.getAddressDecoder().decode(bytes(n)));
const params = {chain: 'solana:mainnet', identity: {name: 'CLMMBands Beta'}};

function readTrace() {
  const lines = fs.readFileSync(0, 'utf8').trimEnd().split(/\r?\n/);
  assert.equal(lines.length, 12, 'expected approval and decline host traces');
  const used = new Set();
  return [true, false].map(approval => {
    const [prepare, launch, pause, finish, replay, end] = lines.splice(0, 6);
    const ticket = /^authorize ([1-9][0-9]*)$/.exec(launch)?.[1];
    assert.ok(ticket && Number(ticket) <= 2147483647 && !used.has(ticket), 'invalid or repeated ticket');
    used.add(ticket);
    assert.equal(prepare, 'prepare true');
    assert.equal(pause, 'pause');
    assert.equal(finish, ['complete', ticket, approval, approval].join(' '));
    assert.equal(replay, 'replay ' + ticket + ' false');
    assert.equal(end, 'end');
    return {prepared: prepare === 'prepare true', pause, accepted: finish.endsWith(' true')};
  });
}

function load(file, imports) {
  const exports = {};
  const {outputText} = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    fileName: file,
    compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022},
  });
  vm.runInNewContext(outputText, {
    __DEV__: true, exports, clearTimeout,
    require(id) {
      assert.ok(Object.hasOwn(imports, id), 'unexpected VM import ' + id);
      return imports[id];
    },
  }, {filename: file});
  return exports;
}

function installed(name, imports) {
  const base = path.join(device, 'node_modules', name);
  const pkg = require(path.join(base, 'package.json'));
  assert.equal(pkg.name, name);
  assert.equal(pkg.version, require('../package.json').dependencies[name]);
  assert.equal(pkg.version, '3.0.3');
  return load(path.join(base, 'lib/esm/index.native.js'), imports);
}

function sdk(native) {
  const registrations = [];
  const entry = installed(protocol, {
    'react-native': {
      AppRegistry: {registerHeadlessTask(name) { registrations.push(name); }},
      Platform: {OS: 'android'},
      TurboModuleRegistry: {getEnforcing(name) { registrations.push(name); return native; }},
    },
    '@noble/curves/secp256k1.js': {}, '@noble/hashes/sha2.js': {}, '@noble/hashes/utils.js': {},
    './chunks/base58Utils.native.js': {}, '@solana/wallet-standard-util': {},
  });
  assert.deepEqual(registrations, ['SolanaMobileWalletAdapter', 'SolanaMobileWalletAdapterSessionBackgroundTask']);
  return installed(wrapper, {
    [protocol]: entry, [protocol + '/encoding']: {}, '@solana/transactions': {},
  }).transact;
}

const {createForeground} = load(path.join(root, 'src/monitor/foreground.ts'), {
  '@solana/kit': {getBase58Decoder: appKit.getBase58Decoder, getBase64Codec: appKit.getBase64Codec},
  './archiveSource': {}, './seekerReader': {}, './model': {},
});
const {createMockTransact} = load(path.join(device, 'mockSession.ts'), {});

async function scenario(route, trace) {
  const events = [], calls = [], states = [];
  const control = route === 'upstream';
  let charges = 0;
  function pause() {
    events.push('pause');
    controller.setActive(false);
  }
  const native = Object.freeze({
    async startSession(...args) {
      calls.push(['startSession', ...structuredClone(args)]);
      events.push('start');
      if (control) pause(); // Inject the historical launch before the SDK callback.
      else if (!trace.prepared) throw new Error();
      return {protocol_version: 'v1'};
    },
    async invoke(...args) {
      calls.push(['invoke', ...structuredClone(args)]);
      events.push('invoke');
      if (control) throw new Error();
      if (trace.pause === 'pause') pause();
      events.push(trace.accepted ? 'approved' : 'declined');
      if (!trace.accepted) throw new Error();
      return {auth_token: 'mock-only', accounts: [1, 2].map(n => ({address: bytes(n).toString('base64')}))};
    },
    async endSession(...args) {
      calls.push(['endSession', ...structuredClone(args)]);
      events.push('end');
      return true;
    },
  });
  const useSdk = route !== 'mock';
  const transact = useSdk ? sdk(native) : createMockTransact(native);
  const controller = createForeground({
    now: () => 1000, budget: {reserve() { charges++; return false; }}, mockOnly: true,
    transact: (callback, action) => {
      events.push(action);
      const observed = wallet => {
        events.push('callback');
        return callback(wallet);
      };
      return transact(observed, useSdk ? null : action);
    },
  });
  const unsubscribe = controller.subscribe(() => states.push(controller.current()));
  controller.setActive(true);
  const tap = controller.current().revision;
  assert.deepEqual(calls, []);
  await controller.connect(tap);
  assert.equal(controller.current().active, false);
  assert.equal(controller.current().busy, false);
  assert.equal(controller.current().accounts.length, 0);
  events.push('resume');
  controller.setActive(true);
  const view = controller.current();
  assert.equal(view.selected, null);
  if (!control && trace.accepted) {
    assert.equal(view.kind, 'select');
    assert.deepEqual(Array.from(view.accounts), owners);
    controller.select(0, tap);
    assert.equal(controller.current().selected, null);
    controller.select(1, view.revision);
    assert.equal(controller.current().selected, owners[1]);
    events.push('selected');
  } else {
    assert.equal(view.accounts.length, 0);
    controller.select(0, view.revision);
    assert.equal(controller.current().selected, null);
  }
  controller.consent(true, controller.current().revision);
  await controller.refresh(controller.current().revision);
  await controller.disconnect();
  unsubscribe();
  assert.equal(controller.current().accounts.length, 0);
  assert.equal(charges, 0);
  assert.ok(states.length > 0);
  for (const state of states) {
    assert.equal(state.consented, false);
    assert.equal(state.rows.length, 0);
    if (!state.active || control || !trace.accepted) assert.equal(state.accounts.length, 0);
    assert.doesNotMatch(JSON.stringify(state), /auth_token|mock-only/);
  }
  assert.deepEqual(calls, [
    ['startSession', null], ...(control ? [] : [['invoke', 'authorize', params]]), ['endSession'],
  ]);
  assert.deepEqual(events, control
    ? ['authorize', 'start', 'pause', 'callback', 'end', 'resume']
    : ['authorize', 'start', 'callback', 'invoke', 'pause', trace.accepted ? 'approved' : 'declined',
      'end', 'resume', ...(trace.accepted ? ['selected'] : [])]);
  console.log('PASS simulated ' + route + ' host events | ' + events.join(' -> '));
}

async function main() {
  const [approval, decline] = readTrace();
  await scenario('upstream', null);
  for (const route of ['sdk', 'mock']) {
    await scenario(route, approval);
    await scenario(route, decline);
  }
}

// A promise that never settles must not count as a successful replay.
process.exitCode = 1;
main().then(() => { process.exitCode = 0; }, error => { console.error(error); });
