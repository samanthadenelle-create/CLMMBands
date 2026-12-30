'use strict';

// OM-01 v1. Synthetic JS boundary tests. Native registration and wallet
// behavior on Android require separate evidence from the authorized runner.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const {getAddressDecoder} = require('@solana/kit');

const root = path.resolve(__dirname, '../..');
const compile = file => ts.transpileModule(fs.readFileSync(file, 'utf8'), {
  fileName: file,
  compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX},
}).outputText;
require.extensions['.ts'] = (mod, file) => mod._compile(compile(file), file);
const {createForeground} = require('../../src/monitor/foreground.ts');

// Stub the platform and fail even on caught attempts at unexpected imports,
// logging, requests or other routes. Record operation names only.
const forbidden = [];
function block(name) {
  forbidden.push(name);
  throw new Error('Forbidden operation');
}
function load(file, imports = {}, globals = {}) {
  const filename = path.join(root, file);
  const module = {exports: {}};
  vm.runInNewContext(file.endsWith('.js') ? fs.readFileSync(filename, 'utf8') : compile(filename), {
    module, exports: module.exports, __dirname: path.dirname(filename), ...globals,
    console: new Proxy({}, {get: () => () => block('console')}),
    fetch: () => block('fetch'),
    require(id) {
      if (!Object.hasOwn(imports, id)) block('unexpected import');
      return imports[id];
    },
  }, {filename});
  return module.exports;
}
test.afterEach(() => assert.deepEqual(forbidden.splice(0), []));

const {createOfficialTransact} = load('tools/mwa-device/officialSession.ts');
const turn = () => new Promise(resolve => setImmediate(resolve));
const placeholder = Buffer.alloc(32, 1);
const owner = getAddressDecoder().decode(placeholder);
const privateMarker = /synthetic-private|auth_token/i;
const fail = () => { throw new Error('synthetic-private'); };
// These are the existing controller's internal arguments. The native method
// must receive none of them, including the controller's chain value.
const args = () => ({chain: 'solana:mainnet', identity: {name: 'CLMMBands Beta'}});
const authorize = wallet => wallet.authorize(args());
function bridge(reply = () => true) {
  const calls = [];
  const native = Object.freeze({
    async authorizeMock(...values) {
      calls.push(values.length);
      return reply();
    },
  });
  return {calls, native, transact: createOfficialTransact(native)};
}
async function rejected(fn) {
  await assert.rejects(async () => fn(), error => {
    assert.doesNotMatch(String(error) + JSON.stringify(error) + String(error?.cause), privateMarker);
    return true;
  });
}

test('official registration and Metro route require all flags, take precedence and fail closed', () => {
  const dashboard = '../components/WalletDashboard';
  const connection = '../monitor/connection';
  const old = {CLMM_TEST_MWA: '1', CLMM_FOREGROUND_READ: '1'};
  const dev = {NODE_ENV: 'development'};
  const ready = {...dev, CLMM_VERIFY_OFFICIAL: '1', CLMM_MWA_MOCK_ONLY: '1'};
  const official = 'clmm-official-wallet';
  function config(env) {
    const imports = {path, 'node:path': path, 'expo/metro-config': {getDefaultConfig: () => ({resolver: {}})}};
    const globals = {process: {env: Object.freeze({...env})}};
    const {resolver} = load('metro.config.js', imports, globals);
    const {dependencies} = load('react-native.config.js', imports, globals);
    function route(platform, name = dashboard) {
      return resolver.resolveRequest({
        originModulePath: path.join(root, 'src/app/index.tsx'),
        resolveRequest(_, target, os) {
          assert.equal(os, platform);
          return target.replace(/\.tsx?$/, '');
        },
      }, name, platform);
    }
    return {route, dependencies};
  }
  for (const env of [ready, {...ready, ...old}]) {
    const {route, dependencies} = config(env);
    assert.equal(route('android'), '../../tools/mwa-device/OfficialHandoff');
    assert.equal(route('android', connection), connection);
    assert.equal(route('android', '../other'), '../other');
    for (const os of ['web', 'ios']) assert.equal(route(os), dashboard);
    assert.deepEqual(Object.keys(dependencies), [official]);
    const entry = dependencies[official];
    assert.equal(entry.root, path.join(root, 'tools/mwa-device/official-bridge'));
    assert.equal(entry.platforms.ios, null);
    assert.equal(entry.platforms.android.packageImportPath, 'import app.clmmbands.official.OfficialMockPackage;');
    assert.equal(entry.platforms.android.packageInstance, 'new OfficialMockPackage()');
  }
  const offline = config({...ready, CLMM_OFFLINE_APK: '1'});
  assert.equal(offline.route('web'), '../components/WalletDashboard.android');
  for (const env of [
    {CLMM_VERIFY_OFFICIAL: '1'}, {...dev, CLMM_VERIFY_OFFICIAL: '1'},
    {CLMM_MWA_MOCK_ONLY: '1', CLMM_VERIFY_OFFICIAL: '1'},
    {...ready, NODE_ENV: 'production'}, {...ready, NODE_ENV: 'test'},
    {...ready, CLMM_MWA_MOCK_ONLY: 'true'},
    ...['', '0', 'true'].map(value => ({...ready, CLMM_VERIFY_OFFICIAL: value})),
  ]) {
    for (const flags of [env, {...env, ...old}]) {
      const {route, dependencies} = config(flags);
      assert.equal(route('android'), dashboard);
      assert.equal(route('android', connection), connection);
      assert.deepEqual(Object.keys(dependencies), []);
    }
  }
  const mock = config({...dev, ...old, CLMM_MWA_MOCK_ONLY: '1'});
  assert.equal(mock.route('android'), '../../tools/mwa-device/MockHandoff');
  assert.deepEqual(Object.keys(mock.dependencies), ['clmm-mock-wallet']);
  const prior = config({...dev, ...old});
  assert.equal(prior.route('android'), '../../tools/mwa-device/Foreground');
  assert.equal(prior.route('android', connection), '../monitor/mockDevice');
  assert.deepEqual(Object.keys(prior.dependencies), ['@solana-mobile/mobile-wallet-adapter-protocol']);
});

test('only explicit authorize with exact controller arguments can launch', async () => {
  for (const missing of [null, undefined, {}, {authorizeMock: 1}]) {
    await rejected(() => createOfficialTransact(missing)(authorize, 'authorize'));
  }
  const {transact, calls} = bridge();
  for (const bad of [
    null, {}, {...args(), chain: 'solana:devnet'}, {...args(), identity: {name: 'other'}},
    {...args(), identity: {...args().identity, uri: 'synthetic-private'}},
    {...args(), auth_token: 'synthetic-private'}, {...args(), sign_in_payload: {}},
    {...args(), [Symbol()]: true},
  ]) {
    await rejected(() => transact(wallet => wallet.authorize(bad), 'authorize'));
  }
  for (const action of [undefined, 'deauthorize', 'signTransactions']) {
    await rejected(() => transact(authorize, action));
  }
  await rejected(() => transact(wallet => wallet.deauthorize({auth_token: 'synthetic-private'}), 'authorize'));
  await rejected(() => transact(wallet => wallet.signMessages({}), 'authorize'));
  assert.deepEqual(calls, []);
});

test('one in-flight authorization, no second invocation or callback reuse, fixed placeholder only', async () => {
  const gate = Promise.withResolvers();
  const {transact, calls} = bridge(() => gate.promise);
  let saved;
  const first = transact(wallet => {
    saved = wallet;
    return authorize(wallet);
  }, 'authorize');
  await turn();
  assert.deepEqual(calls, [0]);
  const overlapping = rejected(() => transact(authorize, 'authorize'));
  const second = rejected(() => authorize(saved));
  gate.resolve(true);
  const [grant] = await Promise.all([first, overlapping, second]);
  assert.deepEqual(structuredClone(grant.accounts), [{address: placeholder.toString('base64')}]);
  await rejected(() => authorize(saved));
  saved = undefined;
  await rejected(() => transact(async wallet => { saved = wallet; fail(); }, 'authorize'));
  assert.equal(typeof saved?.authorize, 'function');
  await rejected(() => authorize(saved));
  assert.deepEqual(calls, [0]);
  await transact(authorize, 'authorize');
  assert.deepEqual(calls, [0, 0]);
});

function fixture(t, reply) {
  const {calls, transact} = bridge(reply);
  let now = 100;
  const actions = [], states = [];
  const app = createForeground({
    mockOnly: true, now: () => now,
    transact(callback, action) { actions.push(action); return transact(callback, action); },
    budget: {reserve: () => block('budget')},
    request: async () => block('provider'),
  });
  const unsubscribe = app.subscribe(() => states.push(app.current()));
  app.setActive(true);
  t.after(() => {
    app.setActive(false);
    unsubscribe();
    assert.ok(actions.every(action => action === 'authorize'));
    assert.equal(actions.length, calls.length);
    for (const state of states) {
      assert.doesNotMatch(JSON.stringify(state), privateMarker);
      assert.doesNotMatch(JSON.stringify(state), /mock-only/);
      assert.equal(state.consented, false);
      assert.deepEqual(state.rows, []);
      if (!state.active) empty(state);
      if (state.accounts.length) assert.deepEqual(state.accounts, [owner]);
    }
  });
  return {app, calls, states, clock: value => { now = value; }, connect: () => app.connect(app.current().revision)};
}
function empty(state) {
  assert.deepEqual(state.accounts, []);
  assert.equal(state.selected, null);
}

test('no implicit connection, provider, stale selection or wallet revocation on local disconnect', async t => {
  const {app, calls, connect} = fixture(t);
  const stale = app.current().revision;
  app.setActive(false);
  await connect();
  app.setActive(true);
  await app.connect(stale);
  assert.deepEqual(calls, []);
  await connect();
  const choice = app.current();
  assert.deepEqual(choice.accounts, [owner]);
  assert.equal(choice.selected, null);
  app.select(0, choice.revision);
  assert.equal(app.current().selected, owner);
  app.consent(true, app.current().revision);
  await app.refresh(app.current().revision);
  await app.disconnect();
  empty(app.current());
  assert.equal(app.current().kind, 'disconnected');
  assert.deepEqual(calls, [0]);
  await connect();
  app.select(0, choice.revision);
  assert.equal(app.current().selected, null);
  app.setActive(false);
  app.setActive(true);
  empty(app.current());
  assert.deepEqual(calls, [0, 0]);
});

test('decline, native errors and every non-true reply fail without publishing private fields', async t => {
  const substituted = {auth_token: 'synthetic-private', accounts: [{address: placeholder.toString('base64')}]};
  for (const reply of [fail, ...[false, null, undefined, 1, 'true', [true], {approved: true}, substituted].map(x => () => x)]) {
    const {transact, calls: direct} = bridge(reply);
    await rejected(() => transact(authorize, 'authorize'));
    assert.deepEqual(direct, [0]);
    const {app, calls, states, connect} = fixture(t, reply);
    await connect();
    assert.equal(app.current().kind, 'denied');
    assert.equal(app.current().busy, false);
    states.forEach(empty);
    assert.deepEqual(calls, [0]);
  }
});

for (const mode of ['early-result', 'early-resume', 'second-pause', 'second-resume', 'cancel', 'changed',
  'late-result', 'late-resume', 'clock-reversed']) {
  test('pending official reply with ' + mode, async t => {
    const gate = Promise.withResolvers();
    const {app, calls, states, clock, connect} = fixture(t, () => gate.promise);
    const pending = connect();
    await turn();
    assert.deepEqual(calls, [0]);
    app.setActive(false);
    app.setActive(false); // duplicate blur/background pair
    clock(150);
    if (mode === 'early-resume' || mode.startsWith('second-')) app.setActive(true);
    if (mode.startsWith('second-')) app.setActive(false);
    if (mode === 'second-resume') app.setActive(true);
    if (mode === 'cancel') await app.disconnect();
    if (mode === 'changed') app.accountChanged();
    const retry = connect();
    await turn();
    assert.equal(app.current().busy, true);
    assert.deepEqual(calls, [0]);
    if (mode === 'late-result') clock(90_100);
    gate.resolve(true);
    await Promise.all([pending, retry]);
    if (!app.current().active) empty(app.current());
    clock(mode === 'late-resume' ? 90_100 : mode === 'clock-reversed' ? 149 : mode === 'late-result' ? 90_101 : 90_099);
    app.setActive(true);
    assert.equal(app.current().busy, false);
    if (mode.startsWith('early-')) {
      assert.deepEqual(app.current().accounts, [owner]);
      assert.equal(app.current().selected, null);
    } else {
      states.forEach(empty);
      empty(app.current());
    }
    assert.deepEqual(calls, [0]);
  });
}

// Minimal synchronous JSX host following the MH-01 harness. Manually render
// after effects and taps, with AppState controlled independently of JS events.
function panel(t, {dev = true, os = 'android', native, activity = 'active'}) {
  const lookups = [], controllers = [], effects = [], cleanups = [], slots = [];
  const listeners = new Map();
  const AppState = {
    currentState: activity,
    addEventListener(type, fn) {
      listeners.set(fn, type);
      return {remove: () => listeners.delete(fn)};
    },
  };
  const rn = {
    AppState, Platform: {OS: os}, StyleSheet: {create: styles => styles},
    TurboModuleRegistry: {
      get(name) {
        lookups.push(name);
        if (name !== 'ClmmOfficialWallet') block('another wallet');
        return native;
      },
      getEnforcing: () => block('enforcing lookup'),
    },
    NativeModules: new Proxy({}, {get: () => block('NativeModules')}),
    Pressable: 'pressable', Button: 'button', Text: 'text', View: 'view', ScrollView: 'scroll',
    TouchableOpacity: 'touchable',
  };
  let cursor, mounted = false;
  function useState(init) {
    const at = cursor++;
    if (!(at in slots)) slots[at] = typeof init === 'function' ? init() : init;
    return [slots[at], next => { slots[at] = typeof next === 'function' ? next(slots[at]) : next; }];
  }
  function useEffect(fn) {
    if (!mounted) effects.push(fn);
  }
  const react = {
    useState, useEffect, useLayoutEffect: useEffect,
    useReducer: (_, value) => [value, () => {}],
    useMemo: fn => useState(fn)[0], useRef: current => useState({current})[0],
    useCallback: callback => callback, useSyncExternalStore: (_, get) => get(),
  };
  const jsx = (type, props) => ({type, props});
  const screen = load('tools/mwa-device/OfficialHandoff.tsx', {
    react, 'react/jsx-runtime': {jsx, jsxs: jsx, Fragment: 'fragment'},
    'react-native': rn, 'react-native-safe-area-context': {SafeAreaView: 'safe'},
    './officialSession': {createOfficialTransact},
    '../../src/monitor/foreground': {createForeground(options) {
      if (options.mockOnly !== true || options.request) block('data path');
      const app = createForeground(options);
      controllers.push(app);
      return app;
    }},
  }, {__DEV__: dev});
  function render() {
    cursor = 0;
    const buttons = [];
    function visit(node) {
      if (node == null || typeof node === 'boolean') return '';
      if (typeof node !== 'object') return String(node);
      if (Array.isArray(node)) return node.map(visit).join(' ');
      const {type, props} = node;
      if (typeof type === 'function') return visit(type(props));
      const label = (visit(props.children) || props.title || props.accessibilityLabel || '').replace(/\s+/g, ' ').trim();
      if (props.onPress && !props.disabled) buttons.push({label, press: props.onPress});
      return label;
    }
    const label = visit(screen.default()).replace(/\s+/g, ' ');
    for (const effect of effects.splice(0)) {
      const cleanup = effect();
      if (cleanup) cleanups.push(cleanup);
    }
    mounted = true;
    assert.doesNotMatch(label, privateMarker);
    assert.ok(!label.includes(owner) && !label.includes(placeholder.toString('base64')));
    assert.ok(buttons.every(b => !/refresh|provider|alchemy|sign transaction|revoke/i.test(b.label)));
    return {label, buttons};
  }
  t.after(() => {
    for (const cleanup of cleanups) cleanup();
    assert.equal(listeners.size, 0);
  });
  render();
  return {render, lookups, controllers, AppState, emit(type, value) {
    if (type === 'change') AppState.currentState = value;
    for (const [fn, name] of listeners) if (name === type) fn(value);
  }};
}

const open = /^Open official mock$/i;
function button(view, pattern) {
  const found = view.buttons.filter(b => pattern.test(b.label));
  assert.equal(found.length, 1);
  return found[0].press;
}

test('no launch outside Android development or active foreground, unavailable bridge never falls back', async t => {
  for (const options of [{dev: false}, {os: 'ios'}, {os: 'web'}, {native: null}, {activity: 'background'}]) {
    const {native, calls} = bridge();
    const host = panel(t, {native, ...options});
    const view = host.render();
    if (options.native === null) {
      assert.match(view.label, /Bridge unavailable/i);
      assert.ok(host.lookups.length > 0);
    }
    for (const action of view.buttons) await action.press();
    await turn();
    assert.deepEqual(calls, []);
    assert.doesNotMatch(host.render().label, /Mock account 1/i);
  }
});

test('visible registration opens only by tap and never renders an address, including after selection', async t => {
  const {native, calls} = bridge();
  const host = panel(t, {native});
  const initial = host.render();
  assert.match(initial.label, /Bridge registered/i);
  assert.ok(host.lookups.length > 0);
  await turn();
  assert.deepEqual(calls, []);
  const tap = button(initial, open);
  host.AppState.currentState = 'background'; // change event not yet delivered
  await tap();
  await turn();
  assert.deepEqual(calls, []);
  host.emit('change', 'active');
  await button(host.render(), open)();
  await turn();
  assert.deepEqual(calls, [0]);
  const choice = host.render();
  assert.match(choice.label, /placeholder|synthetic/i);
  await button(choice, /Mock account 1/i)();
  await turn();
  assert.ok(host.controllers.some(app => app.current().selected === owner));
  await button(host.render(), /^Disconnect locally$/i)();
  await turn();
  host.controllers.forEach(app => empty(app.current()));
  button(host.render(), open);
  assert.deepEqual(calls, [0]);
});

test('declined UI tap discloses no bridge error and a fresh tap is possible', async t => {
  const {native, calls} = bridge(fail);
  const host = panel(t, {native});
  await button(host.render(), open)();
  await turn();
  const view = host.render();
  assert.doesNotMatch(view.label, /Mock account 1/i);
  button(view, open);
  assert.deepEqual(calls, [0]);
});
