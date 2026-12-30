'use strict';

// MH-01. Synthetic fixtures only. No device, provider or real wallet module.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const kit = require('@solana/kit');

const root = path.resolve(__dirname, '../..');
const compile = file => ts.transpileModule(fs.readFileSync(file, 'utf8'), {
  fileName: file,
  compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX},
}).outputText;
require.extensions['.ts'] = (mod, file) => mod._compile(compile(file), file);
const {createForeground} = require('../../src/monitor/foreground.ts');

function load(file, imports, globals = {}) {
  const filename = path.join(root, file);
  const module = {exports: {}};
  vm.runInNewContext(file.endsWith('.js') ? fs.readFileSync(filename, 'utf8') : compile(filename), {
    module, exports: module.exports, __dirname: path.dirname(filename), __DEV__: true, ...globals,
    require(id) {
      if (!Object.hasOwn(imports, id)) {
        unexpected.push(id);
        throw new Error('unexpected import');
      }
      return imports[id];
    },
  }, {filename});
  return module.exports;
}

const unexpected = [];
const {createMockTransact} = load('tools/mwa-device/mockSession.ts', {});
const turn = () => new Promise(resolve => setImmediate(resolve));
const bytes = n => Buffer.alloc(32, n);
const owners = [1, 2].map(n => kit.getAddressDecoder().decode(bytes(n)));
const grant = () => ({
  auth_token: 'mock-only', accounts: [1, 2].map(n => ({address: bytes(n).toString('base64')})),
});
const args = () => ({chain: 'solana:mainnet', identity: {name: 'CLMMBands Beta'}});
const start = ['startSession', null];
const invoke = ['invoke', 'authorize', args()];
const end = ['endSession'];
const privateData = /mock-only|auth_token|private-fixture/;
const decline = () => { throw new Error('private-fixture'); };

function bridge() {
  const calls = [];
  const f = {calls, prepare: () => ({protocol_version: 'v1'}), approve: grant, close: () => true};
  f.native = Object.freeze({
    async startSession(...values) {
      calls.push(['startSession', ...structuredClone(values)]);
      return f.prepare();
    },
    async invoke(...values) {
      calls.push(['invoke', ...structuredClone(values)]);
      return f.approve();
    },
    async endSession(...values) {
      calls.push(['endSession', ...structuredClone(values)]);
      return f.close();
    },
  });
  return f;
}

function fixture(t, request = false) {
  const f = bridge();
  const operations = [], states = [];
  const transact = createMockTransact(f.native);
  f.now = 100;
  const app = createForeground({
    mockOnly: true, now: () => f.now, transact,
    budget: {reserve() { operations.push('budget'); return false; }},
    request: request ? async () => { operations.push('provider'); return decline(); } : undefined,
  });
  const unsubscribe = app.subscribe(() => states.push(app.current()));
  t.after(() => {
    unsubscribe();
    app.setActive(false);
    assert.deepEqual(unexpected, []);
    assert.deepEqual(operations, []);
    assert.ok(states.length > 0);
    for (const state of states) {
      assert.doesNotMatch(JSON.stringify(state), privateData);
      assert.equal(state.consented, false);
      assert.deepEqual(state.rows, []);
      if (!state.active) assert.deepEqual(state.accounts, []);
    }
  });
  app.setActive(true);
  return {calls: f.calls, app, bridge: f, states, clock: value => { f.now = value; }};
}

function empty(app) {
  const state = app.current();
  assert.equal(state.selected, null);
  assert.deepEqual(state.accounts, []);
  assert.equal(state.consented, false);
  assert.deepEqual(state.rows, []);
}

async function rejects(action) {
  await assert.rejects(async () => action(), error => {
    assert.doesNotMatch(String(error) + JSON.stringify(error) + String(error?.cause), privateData);
    return true;
  });
}

test('mock-only handoff allows one explicit choice and local disconnect, even with an injected provider', async t => {
  for (const request of [false, true]) {
    const {app, calls} = fixture(t, request);
    const stale = app.current().revision;
    app.setActive(false);
    await app.connect(app.current().revision);
    app.setActive(true);
    await app.connect(stale);
    assert.deepEqual(calls, []);
    await app.connect(app.current().revision);
    assert.deepEqual(calls, [start, invoke, end]);
    const accountList = app.current();
    assert.deepEqual(accountList.accounts, owners);
    assert.equal(accountList.selected, null);
    app.select(0, accountList.revision);
    app.select(1, accountList.revision);
    assert.equal(app.current().selected, owners[0]);
    app.select(1, app.current().revision);
    assert.equal(app.current().selected, owners[1]);
    app.consent(true, app.current().revision);
    assert.equal(app.current().consented, false);
    await app.refresh(app.current().revision);
    await app.disconnect();
    empty(app);
    assert.deepEqual(calls, [start, invoke, end]);
  }
});

test('lost foreground during preparation invalidates the callback across resume', async t => {
  const {app, calls, bridge} = fixture(t);
  const gate = Promise.withResolvers();
  bridge.prepare = () => gate.promise;
  const pending = app.connect(app.current().revision);
  await turn();
  assert.deepEqual(calls, [start]);
  app.setActive(false);
  app.setActive(true);
  await app.connect(app.current().revision);
  gate.resolve({protocol_version: 'v1'});
  await pending;
  empty(app);
  assert.equal(app.current().busy, false);
  assert.deepEqual(calls, [start, end]);
});

test('only an already launched prompt survives a timely return with no invalidation', async t => {
  for (const mode of ['return', 'resume-first', 'disconnect', 'accountChanged', 'deadline', 'rollback']) {
    const {app, calls, bridge, clock} = fixture(t);
    const gate = Promise.withResolvers();
    bridge.approve = () => gate.promise;
    const pending = app.connect(app.current().revision);
    await turn();
    assert.deepEqual(calls, [start, invoke]);
    app.setActive(false);
    if (mode === 'disconnect') await app.disconnect();
    if (mode === 'accountChanged') app.accountChanged();
    if (mode === 'resume-first') app.setActive(true);
    await app.connect(app.current().revision);
    clock(150);
    gate.resolve(grant());
    await pending;
    if (mode !== 'resume-first') empty(app);
    clock(mode === 'deadline' ? 90_100 : mode === 'rollback' ? 149 : 90_099);
    app.setActive(true);
    if (mode === 'return' || mode === 'resume-first') {
      assert.deepEqual(app.current().accounts, owners);
      assert.equal(app.current().selected, null);
      app.setActive(false);
      app.setActive(true);
    }
    empty(app);
    assert.equal(app.current().busy, false);
    assert.deepEqual(calls, [start, invoke, end]);
  }
});

// MH-01 v1.1. A return spends the only permitted absence even if the
// authorization result has not crossed the asynchronous cleanup boundary.
for (const blocked of ['approval', 'cleanup']) {
  for (const resume of ['before', 'after']) {
    test('second pause during ' + blocked + ', resume ' + resume + ' settlement discards the grant', async t => {
      const {app, calls, bridge, states} = fixture(t);
      const approval = Promise.withResolvers();
      const closing = Promise.withResolvers();
      bridge.approve = () => approval.promise;
      bridge.close = () => closing.promise;
      const pending = app.connect(app.current().revision);
      await turn();
      assert.deepEqual(calls, [start, invoke]);
      app.setActive(false);
      app.setActive(true);
      const firstReturn = app.current().revision;
      if (blocked === 'cleanup') {
        approval.resolve(grant());
        await turn();
        assert.deepEqual(calls, [start, invoke, end]);
      }
      app.setActive(false);
      if (resume === 'before') app.setActive(true);
      assert.equal(app.current().busy, true);
      const retry = app.connect(app.current().revision);
      await turn();
      assert.deepEqual(calls, blocked === 'approval' ? [start, invoke] : [start, invoke, end]);
      if (blocked === 'approval') {
        approval.resolve(grant());
        await turn();
        assert.deepEqual(calls, [start, invoke, end]);
      }
      assert.equal(app.current().busy, true);
      closing.resolve(true);
      await Promise.all([pending, retry]);
      if (resume === 'after') app.setActive(true);
      assert.equal(app.current().busy, false);
      empty(app);
      app.select(0, firstReturn);
      app.select(1, app.current().revision);
      empty(app);
      assert.ok(states.every(s => !s.accounts.length && s.selected === null));
      assert.deepEqual(calls, [start, invoke, end]);

      // A fresh tap can start a new session. Stale selection cannot cross it.
      await app.connect(app.current().revision);
      assert.deepEqual(app.current().accounts, owners);
      app.select(0, firstReturn);
      assert.equal(app.current().selected, null);
      app.select(1, app.current().revision);
      assert.equal(app.current().selected, owners[1]);
      assert.deepEqual(calls, [start, invoke, end, start, invoke, end]);
    });
  }
}

test('duplicate inactive notifications count as one wallet absence', async t => {
  for (const resumeFirst of [true, false]) {
    const {app, calls, bridge} = fixture(t);
    const approval = Promise.withResolvers();
    bridge.approve = () => approval.promise;
    const pending = app.connect(app.current().revision);
    await turn();
    assert.deepEqual(calls, [start, invoke]);
    app.setActive(false);
    app.setActive(false);
    if (resumeFirst) {
      app.setActive(true);
      app.setActive(true);
    }
    approval.resolve(grant());
    await pending;
    if (!resumeFirst) {
      empty(app);
      app.setActive(true);
    }
    assert.deepEqual(app.current().accounts, owners);
    assert.equal(app.current().selected, null);
    assert.deepEqual(calls, [start, invoke, end]);
  }
});

test('decline, wrong sentinel, extra fields, substituted accounts and failed cleanup yield no grant', async t => {
  const good = grant();
  for (const approve of [
    decline, () => null, () => ({...good, auth_token: 'private-fixture'}),
    () => ({...good, diagnostic: 'private-fixture'}),
    () => ({...good, accounts: good.accounts.slice(1)}),
    () => ({...good, accounts: [...good.accounts].reverse()}),
    () => ({...good, accounts: [good.accounts[0], {address: bytes(3).toString('base64')}]}),
    () => ({...good, accounts: [good.accounts[0], {...good.accounts[1], label: 'private-fixture'}]}),
    grant,
  ]) {
    const {app, calls, bridge, states} = fixture(t);
    bridge.approve = approve;
    if (approve === grant) bridge.close = decline;
    await app.connect(app.current().revision);
    empty(app);
    assert.equal(app.current().busy, false);
    assert.ok(states.every(state => state.accounts.length === 0));
    assert.deepEqual(calls, [start, invoke, end]);
  }
});

test('a malformed session cannot reach invoke and a refused close withholds approval', async t => {
  for (const version of [null, {protocol_version: 'legacy'}, {protocol_version: 'v1', extra: 'private-fixture'}]) {
    const {app, calls, bridge} = fixture(t);
    bridge.prepare = () => version;
    await app.connect(app.current().revision);
    empty(app);
    assert.deepEqual(calls, [start, end]);
  }
  const {app, calls, bridge} = fixture(t);
  bridge.close = () => false;
  await app.connect(app.current().revision);
  empty(app);
  assert.deepEqual(calls, [start, invoke, end]);
});

test('the bridge narrows the operation and never forwards unsupported parameters or raw errors', async () => {
  for (const params of [
    {...args(), auth_token: 'private-fixture'}, {...args(), chain: 'solana:devnet'},
    {...args(), identity: {name: 'substitute'}}, {...args(), identity: {...args().identity, uri: 'private-fixture'}},
  ]) {
    const f = bridge();
    const transact = createMockTransact(f.native);
    await rejects(() => transact(wallet => wallet.authorize(params), 'authorize'));
    assert.deepEqual(f.calls, [start, end]);
  }
  for (const step of ['prepare', 'approve', 'close']) {
    const f = bridge();
    f[step] = decline;
    await rejects(() => createMockTransact(f.native)(wallet => wallet.authorize(args()), 'authorize'));
    assert.deepEqual(f.calls, step === 'prepare' ? [start] : [start, invoke, end]);
  }
  const f = bridge();
  const transact = createMockTransact(f.native);
  await rejects(() => transact(wallet => wallet.deauthorize({auth_token: 'private-fixture'}), 'deauthorize'));
  assert.deepEqual(f.calls, []);
  await rejects(() => transact(wallet => wallet.deauthorize({auth_token: 'private-fixture'}), 'authorize'));
  assert.deepEqual(f.calls, [start, end]);
  assert.deepEqual(unexpected, []);
});

test('authorization is one-shot and a saved unused callback cannot launch after end', async () => {
  const f = bridge();
  const transact = createMockTransact(f.native);
  let first, saved;
  await rejects(() => transact(async wallet => {
    first = await wallet.authorize(args());
    return wallet.authorize(args());
  }, 'authorize'));
  assert.deepEqual(structuredClone(first), grant());
  assert.deepEqual(f.calls, [start, invoke, end]);
  await rejects(() => transact(async wallet => {
    saved = wallet;
    decline();
  }, 'authorize'));
  assert.equal(typeof saved.authorize, 'function');
  await rejects(() => saved.authorize(args()));
  assert.deepEqual(f.calls, [start, invoke, end, start, end]);
});

test('a swallowed or unfinished deauthorization is never reported as confirmed', async () => {
  for (const mode of ['swallow', 'unfinished', 'success']) {
    const gate = Promise.withResolvers();
    const calls = [];
    const app = createForeground({
      now: () => 100, request: async () => { calls.push('unexpected'); throw new Error(); },
      budget: {reserve: () => false},
      async transact(callback, action) {
        calls.push(action);
        if (action === 'authorize') return callback({authorize: async () => grant()});
        const operation = callback({async deauthorize() {
          calls.push('called');
          if (mode === 'swallow') decline();
          if (mode === 'unfinished') await gate.promise;
        }});
        if (mode === 'unfinished') {
          void operation.catch(() => {});
          return;
        }
        return operation.catch(() => {});
      },
    });
    app.setActive(true);
    await app.connect(app.current().revision);
    assert.deepEqual(app.current().accounts, owners);
    let settled = false;
    const pending = app.disconnect().then(() => { settled = true; });
    await turn();
    empty(app);
    assert.deepEqual(calls, ['authorize', 'deauthorize', 'called']);
    const waiting = mode === 'unfinished' && !settled;
    if (waiting) assert.equal(app.current().kind, 'disconnecting');
    else assert.equal(app.current().kind, mode === 'success' ? 'disconnected' : 'unconfirmed');
    gate.resolve();
    await pending;
    await turn();
    if (waiting) assert.ok(['disconnected', 'unconfirmed'].includes(app.current().kind));
    else assert.equal(app.current().kind, mode === 'success' ? 'disconnected' : 'unconfirmed');
    app.setActive(false);
  }
});

test('Metro and native registration agree and mock mode always excludes the stock wallet', () => {
  const flags = {NODE_ENV: 'development', CLMM_MWA_MOCK_ONLY: '1'};
  const stock = {CLMM_TEST_MWA: '1', CLMM_FOREGROUND_READ: '1'};
  const dashboard = '../components/WalletDashboard';
  const mock = '../../tools/mwa-device/MockHandoff';
  const bridge = 'clmm-mock-wallet';
  function config(env) {
    const imports = {
      path, 'node:path': path, 'expo/metro-config': {getDefaultConfig: () => ({resolver: {}})},
    };
    const globals = {process: {env}};
    const resolver = load('metro.config.js', imports, globals).resolver;
    const dependencies = load('react-native.config.js', imports, globals).dependencies;
    function route(os, name = dashboard) {
      return resolver.resolveRequest({
        originModulePath: path.join(root, 'src/app/index.tsx'),
        resolveRequest: (_, target, platform) => {
          assert.equal(platform, os);
          return target.replace(/\.tsx?$/, '');
        },
      }, name, os);
    }
    return {route, dependencies};
  }
  for (const env of [{}, {NODE_ENV: 'development'}, {...flags, CLMM_MWA_MOCK_ONLY: 'true'},
    {CLMM_MWA_MOCK_ONLY: '1'}, {...flags, NODE_ENV: 'production'}, {...flags, ...stock, NODE_ENV: 'production'}]) {
    const {route, dependencies} = config(env);
    assert.equal(route('android'), dashboard);
    assert.deepEqual(Object.keys(dependencies), []);
    if (env.CLMM_MWA_MOCK_ONLY === '1') assert.equal(route('android', '../monitor/connection'), '../monitor/connection');
  }
  for (const env of [flags, {...flags, ...stock}]) {
    const {route, dependencies} = config(env);
    assert.equal(route('ios'), dashboard);
    assert.equal(route('web'), dashboard);
    assert.equal(route('android', '../monitor/connection'), '../monitor/connection');
    assert.equal(route('android', '../other'), '../other');
    assert.equal(route('android'), mock);
    assert.deepEqual(Object.keys(dependencies), [bridge]);
    assert.equal(dependencies[bridge].root, path.join(root, 'tools/mwa-device/mock-bridge'));
    assert.equal(dependencies[bridge].platforms.ios, null);
  }
  assert.deepEqual(unexpected, []);
});

// Minimal hook and JSX host. Render the first interactive panel and exercise
// one tap. This checks module resolution and handlers, not visual appearance.
function panel(dev, platform, native) {
  const lookups = [], effects = [], cleanups = [], slots = [];
  const listeners = new Set();
  const lookup = name => {
    lookups.push(name);
    return name === 'ClmmMockWallet' ? native : undefined;
  };
  const rn = {
    Platform: {OS: platform}, StyleSheet: {create: x => x},
    NativeModules: new Proxy({}, {get: (_, key) => lookup(key)}),
    TurboModuleRegistry: {get: lookup, getEnforcing: lookup},
    AppState: {currentState: 'active', addEventListener(type, fn) {
      listeners.add(fn);
      return {remove: () => listeners.delete(fn)};
    }},
    Pressable: 'pressable', Button: 'button', Text: 'text', View: 'view', ScrollView: 'scroll',
    TouchableOpacity: 'touchable',
  };
  let cursor, mounted = false;
  function useState(init) {
    const at = cursor++;
    if (!(at in slots)) slots[at] = typeof init === 'function' ? init() : init;
    return [slots[at], x => { slots[at] = typeof x === 'function' ? x(slots[at]) : x; }];
  }
  function useEffect(fn) {
    if (!mounted) effects.push(fn);
  }
  const react = {
    useState, useEffect, useLayoutEffect: useEffect,
    useReducer: (_, value) => [value, () => {}],
    useMemo: fn => useState(fn)[0], useRef: current => useState({current})[0],
    useCallback: callback => callback,
    useSyncExternalStore: (_, get) => get(),
  };
  const jsx = (type, props) => ({type, props});
  const controllers = [];
  const screen = load('tools/mwa-device/MockHandoff.tsx', {
    react, 'react/jsx-runtime': {jsx, jsxs: jsx, Fragment: 'fragment'},
    'react-native': rn, 'react-native-safe-area-context': {SafeAreaView: 'safe'},
    './mockSession': {createMockTransact},
    '../../src/monitor/seekerReader': require('../../src/monitor/seekerReader.ts'),
    '../../src/monitor/foreground': {createForeground(options) {
      controllers.push(options);
      return createForeground(options);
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
      const label = visit(props.children) || props.title || props.accessibilityLabel || '';
      if (props.onPress && !props.disabled) buttons.push({label, press: props.onPress});
      return label;
    }
    const label = visit(screen.default());
    for (const effect of effects.splice(0)) {
      const cleanup = effect();
      if (cleanup) cleanups.push(cleanup);
    }
    mounted = true;
    return {label, buttons};
  }
  render();
  return {render, controllers, lookups, close() {
    for (const cleanup of cleanups) cleanup();
    assert.equal(listeners.size, 0);
  }};
}

test('inert panel permits an explicit mock tap only on Android development and never falls back', async () => {
  for (const [dev, os, present] of [
    [false, 'android', true], [true, 'ios', true], [true, 'android', false], [true, 'android', true],
  ]) {
    const f = bridge();
    const host = panel(dev, os, present ? f.native : undefined);
    const allowed = dev && os === 'android' && present;
    const {buttons, label} = host.render();
    await turn();
    assert.deepEqual(f.calls, []);
    if (allowed) {
      assert.match(label, /mock|synthetic/i);
      assert.ok(buttons.length > 0);
      assert.ok(host.controllers.length > 0);
      assert.ok(host.controllers.every(o => o.mockOnly === true && !o.request));
    }
    if (buttons.length) {
      const action = buttons.find(b => /connect|authorize|launch|open|start/i.test(b.label)) ?? buttons[0];
      await action.press();
      await turn();
    }
    assert.deepEqual(f.calls, allowed ? [start, invoke, end] : []);
    const after = host.render();
    assert.doesNotMatch(after.label, privateData);
    assert.ok(after.buttons.every(b => !/refresh|allow provider|alchemy/i.test(b.label)));
    if (allowed) assert.ok(after.buttons.length >= 3, 'two account choices and local disconnect expected');
    host.close();
    assert.ok(host.lookups.every(name => name === 'ClmmMockWallet'));
    assert.deepEqual(unexpected, []);
  }
});
