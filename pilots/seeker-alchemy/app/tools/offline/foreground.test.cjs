'use strict';

// FG-01 v1.2. Synthetic authorizations and raw archive responses only.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const kit = require('@solana/kit');
const orca = require('@orca-so/whirlpools-client');
const {TOKEN_PROGRAM_ADDRESS: classic} = require('@solana-program/token');
const {TOKEN_2022_PROGRAM_ADDRESS: modern} = require('@solana-program/token-2022');

const compile = file => ts.transpileModule(fs.readFileSync(file, 'utf8'), {
  fileName: file,
  compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  },
}).outputText;
require.extensions['.tsx'] = require.extensions['.ts'] = (mod, file) => mod._compile(compile(file), file);
const {createForeground} = require('../../src/monitor/foreground.ts');
const {createArchiveSource} = require('../../src/monitor/archiveSource.ts');
const {createArchiveRpc} = require('../../src/monitor/archiveRpc.ts');

const genesis = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const {programId, configAddress} = orca.WhirlpoolDeployment.mainnet;
const list = 'getTokenAccountsByOwnerAtSlot';
const info = 'getAccountInfo';
const block = 1700000000;
const raw = n => Buffer.alloc(32, n);
const key = n => kit.getAddressDecoder().decode(raw(n));
const b64 = n => raw(n).toString('base64');
const owners = [key(1), key(2)];
const grant = () => ({auth_token: 'synthetic-grant', accounts: [{address: b64(1)}, {address: b64(2)}]});
const denied = () => { throw new Error('synthetic-private-diagnostic'); };
const turn = () => new Promise(resolve => setImmediate(resolve));

function token(owner, program, n, mint, amount = '1', decimals = 0) {
  return {
    pubkey: key(n),
    account: {
      owner: program, executable: false,
      data: {
        program: program === classic ? 'spl-token' : 'spl-token-2022',
        parsed: {type: 'account', info: {
          owner, mint, state: program === classic ? 'initialized' : 'frozen',
          tokenAmount: {amount, decimals},
        }},
      },
    },
  };
}

function account(bytes) {
  return {owner: programId, executable: false, data: [Buffer.from(bytes).toString('base64'), 'base64']};
}

// Encode real Orca layouts, with a fee tier deliberately distinct from tick spacing.
// Index 255 verifies both the final bitmap byte and its highest bit.
async function portfolio() {
  const mint = key(3), other = key(4), bundleMint = key(5);
  const [direct] = await orca.getPositionAddress(mint);
  const [second] = await orca.getPositionAddress(other);
  const [bundle] = await orca.getPositionBundleAddress(bundleMint);
  const [first] = await orca.getBundledPositionAddress(bundleMint, 0);
  const [last] = await orca.getBundledPositionAddress(bundleMint, 255);
  const [pool, bump] = await orca.getWhirlpoolAddress(key(6), key(7), 0x1234);
  const [noDirect] = await orca.getPositionAddress(bundleMint);
  const [noBundle] = await orca.getPositionBundleAddress(mint);
  const [noOtherBundle] = await orca.getPositionBundleAddress(other);
  const amount = (1n << 80n) + 5n;
  const whirlpool = (changes = {}) => account(orca.getWhirlpoolEncoder().encode({
    whirlpoolsConfig: configAddress, whirlpoolBump: Uint8Array.of(bump),
    tickSpacing: 64, feeTierIndexSeed: Uint8Array.of(0x34, 0x12),
    feeRate: 3000, protocolFeeRate: 100, liquidity: amount + 20n, sqrtPrice: 1n << 64n,
    tickCurrentIndex: 0, protocolFeeOwedA: 0, protocolFeeOwedB: 0,
    tokenMintA: key(6), tokenMintB: key(7), tokenVaultA: key(8), tokenVaultB: key(9),
    feeGrowthGlobalA: 0, feeGrowthGlobalB: 0, rewardLastUpdatedTimestamp: block,
    rewardInfos: Array(3).fill({
      mint: key(0), vault: key(0), extension: new Uint8Array(32),
      emissionsPerSecondX64: 0, growthGlobalX64: 0,
    }),
    ...changes,
  }));
  const position = (positionMint, tickLowerIndex, tickUpperIndex, liquidity) =>
    account(orca.getPositionEncoder().encode({
      whirlpool: pool, positionMint, tickLowerIndex, tickUpperIndex, liquidity,
      feeGrowthCheckpointA: 0, feeGrowthCheckpointB: 0, feeOwedA: 0, feeOwedB: 0,
      rewardInfos: Array(3).fill({growthInsideCheckpoint: 0, amountOwed: 0}),
    }));
  const bitmap = new Uint8Array(32);
  bitmap[0] = 1;
  bitmap[31] = 128;
  const bundleAccount = positionBundleMint => account(Buffer.concat([
    orca.getPositionBundleEncoder().encode({positionBundleMint, positionBitmap: bitmap}),
    Buffer.alloc(64), // On-chain reserve following the client's 72-byte layout.
  ]));
  const records = new Map([
    [direct, position(mint, 0, 64, amount)], [second, position(other, -64, 0, 9n)],
    [bundle, bundleAccount(bundleMint)], [first, position(bundleMint, -64, 64, 0n)],
    [last, position(bundleMint, -128, 128, 10n)], [pool, whirlpool()],
    [noBundle, null], [noOtherBundle, null], [noDirect, null],
  ]);
  const row = (address, lowerTick, upperTick, liquidity, state) =>
    ({address, pool, lowerTick, upperTick, liquidity, tick: 0, state});
  return {
    records, direct, bundle, first, last, pool, mint, bundleMint, whirlpool, position, bump, bundleAccount,
    expected: [
      row(direct, 0, 64, String(amount), 'In range'), row(second, -64, 0, '9', 'Out of range'),
      row(first, -64, 64, '0', 'No liquidity'), row(last, -128, 128, '10', 'In range'),
    ],
    page(owner, program, cursor) {
      if (program === modern) return {value: [token(owner, modern, 12, other)], pageKey: null};
      if (cursor === 'next') return {value: [token(owner, classic, 11, bundleMint)], pageKey: null};
      return {
        value: [token(owner, classic, 10, mint), token(owner, classic, 13, key(20), '2'),
          token(owner, classic, 14, key(21), '1', 6)],
        pageKey: 'next',
      };
    },
  };
}

// Record arguments outside the code under test. A swallowed assertion inside a
// rejecting wallet or provider double must never turn a negative test green.
function fixture(t, {data, configured = true, transact, serialized = false} = {}) {
  const f = {
    slot: 700, time: block * 1000 + 500, data, calls: [], walletCalls: [], charges: 0,
    capacity: 1000, authorize: grant, deauthorize: () => ({}), posts: [],
  };
  const now = () => f.time;
  const budget = {reserve() { return ++f.charges <= f.capacity; }};
  f.wallet = Object.freeze({
    async authorize(args) { f.walletCalls.push(['authorize', args]); return f.authorize(); },
    async deauthorize(args) { f.walletCalls.push(['deauthorize', args]); return f.deauthorize(); },
  });
  async function request(method, params, signal) {
    const call = {method, params: structuredClone(params), signal, charges: f.charges};
    f.calls.push(call);
    const context = {slot: f.slot};
    let reply;
    switch (method) {
      case 'getGenesisHash': reply = genesis; break;
      case 'getSlot': reply = f.slot; break;
      case 'getBlockTime': reply = block; break;
      case list: {
        const [owner, {programId}, {pageKey}] = params;
        const page = f.data?.page(owner, programId, pageKey) ?? {value: [], pageKey: null};
        reply = {context, ...page};
        break;
      }
      case info: {
        const [address] = params;
        if (!f.data?.records.has(address)) return denied();
        reply = {context, value: structuredClone(f.data.records.get(address))};
        break;
      }
      default: return denied();
    }
    return f.intercept ? f.intercept(call, reply) : reply;
  }
  async function post(body, signal) {
    f.posts.push({body, signal});
    const {method, params, id} = JSON.parse(body);
    const result = await request(method, params, signal);
    return {status: 200, body: JSON.stringify({jsonrpc: '2.0', id, result})};
  }
  f.options = {request: serialized ? createArchiveRpc(post) : request, now, budget};
  f.app = createForeground({
    now, budget, request: configured ? f.options.request : undefined,
    transact: transact ?? (async fn => fn(f.wallet)),
  });
  t.after(() => f.app.setActive(false));
  return f;
}

function view(f) {
  const state = f.app.current();
  assert.doesNotMatch(JSON.stringify(state), /auth_token|synthetic-grant|synthetic-private-diagnostic/);
  return state;
}

function unavailable(f, label) {
  const state = view(f);
  assert.notEqual(state.kind, 'complete', label);
  assert.deepEqual(state.rows, [], label);
}

function cleared(f) {
  unavailable(f);
  assert.equal(view(f).selected, null);
  assert.equal(view(f).consented, false);
}

async function ready(f, index = 0) {
  f.app.setActive(true);
  await f.app.connect(f.app.current().revision);
  assert.deepEqual(view(f).accounts, owners);
  cleared(f);
  f.app.select(index, f.app.current().revision);
  assert.equal(view(f).selected, owners[index]);
  f.app.consent(true, f.app.current().revision);
  assert.equal(view(f).consented, true);
}

function complete(f) {
  const state = view(f);
  assert.equal(state.kind, 'complete');
  assert.equal(state.busy, false);
  assert.equal(state.slot, f.slot);
  assert.equal(state.observedAt, block * 1000);
  assert.equal(state.rows.length, f.data?.expected.length ?? 0);
  for (const expected of f.data?.expected ?? []) {
    const row = state.rows.find(r => r.address === expected.address);
    assert.ok(row, 'missing position PDA');
    for (const field of Object.keys(expected)) assert.equal(row[field], expected[field], field);
    for (const field of ['value', 'fees', 'price', 'costs']) assert.ok(row[field] == null);
  }
  return state;
}

const methods = f => f.calls.map(c => c.method);
const operations = f => f.walletCalls.map(([operation]) => operation);
const scanArgs = (owner, programId, slot, rest = {}) => [owner, {programId}, {slot, pageLimit: 1000, ...rest}];

test('manual mainnet read decodes both programs and two bundle members at one pinned slot', async t => {
  const data = await portfolio();
  const f = fixture(t, {data});
  await ready(f, 1);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(operations(f), ['authorize']);
  const args = f.walletCalls[0][1];
  assert.deepEqual(Object.keys(args).sort(), ['chain', 'identity']);
  assert.equal(args.chain, 'solana:mainnet');
  assert.ok(args.identity.name.trim());
  await f.app.refresh(f.app.current().revision);
  const state = complete(f);
  assert.deepEqual(operations(f), ['authorize']);
  assert.deepEqual(f.calls.slice(0, 3).map(c => [c.method, c.params]), [
    ['getGenesisHash', []], ['getSlot', [{commitment: 'finalized'}]], ['getBlockTime', [f.slot]],
  ]);
  assert.deepEqual(f.calls.filter(c => c.method === list).map(c => c.params), [
    scanArgs(owners[1], classic, f.slot), scanArgs(owners[1], classic, f.slot, {pageKey: 'next'}),
    scanArgs(owners[1], modern, f.slot),
  ]);
  const lookups = f.calls.filter(c => c.method === info);
  assert.equal(f.calls.length, 6 + data.records.size);
  assert.deepEqual(lookups.map(c => c.params[0]).sort(), [...data.records.keys()].sort());
  for (const {params} of lookups) assert.deepEqual(params, [params[0], {slot: f.slot, encoding: 'base64'}]);
  for (const [index, c] of f.calls.entries()) {
    assert.ok(c.signal instanceof AbortSignal);
    assert.ok(c.charges > (f.calls[index - 1]?.charges ?? 0));
    assert.doesNotMatch(JSON.stringify(c.params), /synthetic-grant/);
    assert.ok(!JSON.stringify(c.params).includes(owners[0]));
  }
  Reflect.set(state.accounts, 1, 'tampered');
  Reflect.set(state.rows[0], 'liquidity', 'tampered');
  assert.deepEqual(complete(f).accounts, owners);
});

test('missing provider or inactive app cannot authorize or read, even after taps', async t => {
  for (const configured of [true, false]) {
    const f = fixture(t, {configured});
    f.app.setActive(!configured);
    await f.app.connect(f.app.current().revision);
    f.app.select(0, f.app.current().revision);
    f.app.consent(true, f.app.current().revision);
    await f.app.refresh(f.app.current().revision);
    await f.app.disconnect();
    cleared(f);
    assert.deepEqual(f.walletCalls, []);
    assert.deepEqual(f.calls, []);
    assert.equal(f.charges, 0);
  }
});

test('selection, provider consent and refresh are three separate manual actions', async t => {
  const f = fixture(t);
  const {app} = f;
  app.setActive(true);
  await app.refresh(app.current().revision);
  assert.deepEqual(f.walletCalls, []);
  await app.connect(app.current().revision);
  for (const invalid of [-1, 2, 0.5, NaN]) {
    app.select(invalid, app.current().revision);
    app.consent(true, app.current().revision);
    await app.refresh(app.current().revision);
    cleared(f);
  }
  app.select(0, app.current().revision);
  await app.refresh(app.current().revision);
  assert.deepEqual(f.calls, []);
  app.consent(true, app.current().revision);
  assert.deepEqual(f.calls, []);
  await app.refresh(app.current().revision);
  complete(f);
  assert.deepEqual(methods(f), ['getGenesisHash', 'getSlot', 'getBlockTime', list, list]);
  assert.deepEqual(f.calls.slice(3).map(c => c.params), [
    scanArgs(owners[0], classic, f.slot), scanArgs(owners[0], modern, f.slot),
  ]);
  app.consent(false, app.current().revision);
  unavailable(f);
  await app.refresh(app.current().revision);
  assert.equal(f.calls.length, 5);
  assert.deepEqual(operations(f), ['authorize']);
});

test('revision is opaque and local, and old connect and selection taps cannot cross resume or sessions', async t => {
  const f = fixture(t), other = fixture(t);
  const {app} = f;
  app.setActive(true);
  other.app.setActive(true);
  const captured = view(f).revision;
  assert.ok(captured && ['symbol', 'object'].includes(typeof captured));
  assert.equal(captured, view(f).revision);
  assert.notEqual(captured, view(other).revision);
  await app.connect();
  await app.connect(view(other).revision);
  app.setActive(false);
  app.setActive(true);
  await app.connect(captured);
  assert.deepEqual(f.walletCalls, []);
  await app.connect(view(f).revision);
  const selection = view(f).revision;
  app.select(0);
  app.select(0, view(other).revision);
  cleared(f);
  app.accountChanged();
  await app.connect(view(f).revision);
  app.select(1, selection);
  cleared(f);
  assert.deepEqual(view(f).accounts, owners);
  assert.deepEqual(operations(f), ['authorize', 'authorize']);
  assert.deepEqual(f.calls, []);
});

test('stale consent and refresh cannot cross A to B to A, withdrawal, or a completed read', async t => {
  const f = fixture(t);
  const {app} = f;
  app.setActive(true);
  await app.connect(view(f).revision);
  app.select(0, view(f).revision);
  const allowA = view(f).revision;
  app.select(1, allowA);
  const allowB = view(f).revision;
  app.consent(true, allowA);
  app.consent(true);
  assert.equal(view(f).consented, false);
  assert.equal(view(f).selected, owners[1]);
  app.select(0, allowB);
  app.consent(true, allowA);
  app.consent(true, allowB);
  app.select(1, allowA);
  assert.equal(view(f).consented, false);
  assert.equal(view(f).selected, owners[0]);
  const fresh = view(f).revision;
  app.consent(true, fresh);
  assert.equal(view(f).consented, true);
  const approved = view(f).revision;
  app.consent(false, approved);
  app.consent(true, fresh);
  assert.equal(view(f).consented, false);
  app.consent(true, view(f).revision);
  assert.equal(view(f).consented, true);
  await app.refresh(approved);
  await app.refresh();
  assert.deepEqual(f.calls, []);
  assert.equal(f.charges, 0);
  const read = view(f).revision;
  await app.refresh(read);
  complete(f);
  const calls = f.calls.length;
  await app.refresh(read);
  assert.equal(f.calls.length, calls);
  complete(f);
  app.select(1, view(f).revision);
  app.consent(true, view(f).revision);
  await app.refresh(read);
  assert.equal(f.calls.length, calls);
  unavailable(f);
  assert.deepEqual(operations(f), ['authorize']);
});

test('reject the whole grant on denial, empty token, duplicates or noncanonical base64', async t => {
  const good = grant();
  const valid = good.accounts[0];
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const alternate = b64(1).slice(0, -2) + alphabet[alphabet.indexOf(b64(1).at(-2)) + 1] + '=';
  assert.deepEqual(Buffer.from(alternate, 'base64'), raw(1));
  for (const response of [
    denied, () => null, () => ({...good, accounts: []}), () => ({...good, auth_token: '  '}),
    () => ({...good, auth_token: 7}), () => ({...good, accounts: [valid, valid]}),
    ...[null, 9, '', 'invalid!', b64(1).slice(0, -1), b64(1) + ' ', alternate,
      Buffer.alloc(31).toString('base64'), Buffer.alloc(33).toString('base64')]
      .map(address => () => ({...good, accounts: [good.accounts[1], {address}]})),
  ]) {
    const f = fixture(t);
    f.authorize = response;
    f.app.setActive(true);
    await f.app.connect(f.app.current().revision);
    assert.deepEqual(view(f).accounts, []);
    assert.equal(view(f).busy, false);
    f.app.select(0, f.app.current().revision);
    f.app.consent(true, f.app.current().revision);
    await f.app.refresh(f.app.current().revision);
    cleared(f);
    assert.deepEqual(f.calls, []);
    assert.deepEqual(operations(f), ['authorize']);
  }
});

test('Android wallet handoff waits for foreground and ignores grants invalidated while away', async t => {
  for (const action of ['return', 'accountChanged', 'disconnect']) {
    const f = fixture(t);
    const pending = Promise.withResolvers();
    f.authorize = () => pending.promise;
    const {app} = f;
    app.setActive(true);
    const first = app.connect(app.current().revision), overlap = app.connect(app.current().revision);
    await turn();
    assert.deepEqual(operations(f), ['authorize']);
    app.setActive(false);
    const invalidation = action !== 'return' ? app[action]() : undefined;
    pending.resolve(grant());
    await turn();
    cleared(f);
    assert.equal(view(f).active, false);
    assert.deepEqual(view(f).accounts, []);
    app.setActive(true);
    await Promise.all([first, overlap, invalidation]);
    cleared(f);
    assert.deepEqual(view(f).accounts, action === 'return' ? owners : []);
    assert.deepEqual(operations(f), ['authorize']);
    assert.deepEqual(f.calls, []);
  }
});

test('chain metadata must be compatible on every account before any provider access', async t => {
  const mainnet = 'solana:mainnet';
  for (const chains of [null, mainnet, [], ['solana:devnet'], [mainnet, 1], [' ' + mainnet]]) {
    const f = fixture(t);
    f.authorize = () => {
      const response = grant();
      response.accounts[1].chains = chains;
      return response;
    };
    f.app.setActive(true);
    await f.app.connect(f.app.current().revision);
    assert.deepEqual(view(f).accounts, []);
    f.app.select(0, f.app.current().revision);
    f.app.consent(true, f.app.current().revision);
    await f.app.refresh(f.app.current().revision);
    cleared(f);
    assert.equal(f.charges, 0);
    assert.deepEqual(f.calls, []);
    assert.deepEqual(operations(f), ['authorize']);
  }
});

test('grant limits are inclusive, one excessive field rejects the whole grant', async t => {
  for (const field of ['valid', 'accounts', 'chains', 'auth_token']) {
    const f = fixture(t);
    const chains = ['solana:mainnet', ...Array.from({length: field === 'chains' ? 32 : 31},
      (_, i) => 'solana:fixture' + i)];
    const accounts = Array.from({length: field === 'accounts' ? 33 : 32},
      (_, i) => ({address: b64(i + 1)}));
    accounts.at(-1).chains = chains;
    f.authorize = () => ({
      accounts, auth_token: 'synthetic-grant'.padEnd(field === 'auth_token' ? 8193 : 8192, 'x'),
    });
    f.app.setActive(true);
    await f.app.connect(view(f).revision);
    const expected = field === 'valid' ? accounts.map((_, i) => key(i + 1)) : [];
    assert.deepEqual(view(f).accounts, expected, field);
    cleared(f);
    assert.deepEqual(operations(f), ['authorize']);
    assert.deepEqual(f.calls, []);
  }
});

test('authorization must finish and first surface before the 90 second handoff deadline', async t => {
  for (const [resultAt, returnAt, accepted] of [
    [89999, null, true], [90000, null, false], [-1, null, false],
    [500, 89999, true], [500, 90000, false], [90000, 90001, false], [500, -1, false], [500, 499, false],
  ]) {
    const f = fixture(t);
    const start = f.time;
    const pending = Promise.withResolvers();
    f.authorize = () => pending.promise;
    f.app.setActive(true);
    const connecting = f.app.connect(view(f).revision);
    await turn();
    if (returnAt !== null) f.app.setActive(false);
    f.time = start + resultAt;
    pending.resolve(grant());
    await turn();
    if (returnAt !== null) {
      cleared(f);
      assert.deepEqual(view(f).accounts, []);
      f.time = start + returnAt;
      f.app.setActive(true);
    }
    await connecting;
    cleared(f);
    assert.deepEqual(view(f).accounts, accepted ? owners : [], String([resultAt, returnAt]));
    assert.deepEqual(operations(f), ['authorize']);
    assert.deepEqual(f.calls, []);
  }
});

test('an expired pending handoff cannot launch a second wallet even after resume', async t => {
  const f = fixture(t);
  const pending = Promise.withResolvers();
  f.authorize = () => pending.promise;
  f.app.setActive(true);
  const first = f.app.connect(view(f).revision);
  await turn();
  f.app.setActive(false);
  f.time += 90000;
  f.app.setActive(true);
  const overlap = f.app.connect(view(f).revision);
  await turn();
  assert.deepEqual(operations(f), ['authorize']);
  pending.resolve(grant());
  await Promise.all([first, overlap]);
  assert.deepEqual(view(f).accounts, []);
  cleared(f);
  assert.deepEqual(operations(f), ['authorize']);
  assert.deepEqual(f.calls, []);
});

test('a callback delayed across background and resume never starts authorization', async t => {
  const gate = Promise.withResolvers();
  let launches = 0;
  const f = fixture(t, {transact: async callback => {
    launches++;
    await gate.promise;
    return callback(f.wallet);
  }});
  f.app.setActive(true);
  const first = f.app.connect(f.app.current().revision);
  await turn();
  assert.equal(launches, 1);
  f.app.setActive(false);
  f.app.setActive(true);
  gate.resolve();
  await first;
  cleared(f);
  assert.deepEqual(view(f).accounts, []);
  assert.deepEqual(operations(f), []);
  assert.deepEqual(f.calls, []);
  await ready(f);
  assert.equal(launches, 2);
  assert.deepEqual(operations(f), ['authorize']);
});

test('local cancellation cannot launch another wallet while an SDK operation is unsettled', async t => {
  for (const action of ['change', 'disconnect', 'revoke']) {
    const gate = Promise.withResolvers();
    let launches = 0;
    const f = fixture(t, {transact: async callback => {
      launches++;
      return callback(f.wallet);
    }});
    f.app.setActive(true);
    let first;
    if (action === 'revoke') {
      await ready(f);
      f.deauthorize = () => gate.promise;
      first = f.app.disconnect();
    } else {
      f.authorize = () => gate.promise;
      first = f.app.connect(f.app.current().revision);
    }
    await turn();
    const expected = action === 'revoke' ? ['authorize', 'deauthorize'] : ['authorize'];
    assert.deepEqual(operations(f), expected);
    const cancelled = action === 'disconnect' ? f.app.disconnect() : f.app.accountChanged();
    cleared(f);
    const overlap = f.app.connect(f.app.current().revision);
    await turn();
    assert.equal(launches, expected.length, action);
    gate.resolve(grant());
    await Promise.all([first, cancelled, overlap]);
    assert.deepEqual(operations(f), expected);
    assert.equal(launches, expected.length);
    assert.deepEqual(view(f).accounts, []);
    assert.deepEqual(f.calls, []);
    f.authorize = grant;
    await ready(f);
    assert.equal(launches, expected.length + 1);
  }
});

test('account switch clears rows and consent, with independent persistent slot floors', async t => {
  const f = fixture(t, {data: await portfolio()});
  const {app} = f;
  await ready(f);
  await app.refresh(app.current().revision);
  complete(f);
  const count = f.calls.length;
  app.select(1, app.current().revision);
  unavailable(f);
  assert.deepEqual(view(f).accounts, owners);
  assert.equal(view(f).selected, owners[1]);
  assert.equal(view(f).consented, false);
  await app.refresh(app.current().revision);
  assert.equal(f.calls.length, count);
  app.consent(true, app.current().revision);
  await app.refresh(app.current().revision);
  complete(f);
  app.accountChanged();
  cleared(f);
  assert.deepEqual(view(f).accounts, []);
  assert.deepEqual(operations(f), ['authorize']);
  await ready(f);
  await app.refresh(app.current().revision); // Same slot as the original owner before the switch.
  unavailable(f);
  f.slot++;
  await app.refresh(app.current().revision);
  complete(f);
  await app.disconnect();
  cleared(f);
  assert.deepEqual(f.walletCalls.at(-1), ['deauthorize', {auth_token: 'synthetic-grant'}]);
  await ready(f);
  await app.refresh(app.current().revision);
  unavailable(f);
  assert.deepEqual(operations(f), ['authorize', 'authorize', 'deauthorize', 'authorize']);
});

test('disconnect clears immediately and never retries a failed local revocation', async t => {
  const f = fixture(t);
  await ready(f);
  const pending = Promise.withResolvers();
  f.deauthorize = () => pending.promise;
  const stop = f.app.disconnect();
  cleared(f);
  assert.deepEqual(view(f).accounts, []);
  await turn();
  assert.deepEqual(operations(f), ['authorize', 'deauthorize']);
  pending.reject(new Error('synthetic-private-diagnostic'));
  await stop;
  await f.app.disconnect();
  cleared(f);
  assert.deepEqual(operations(f), ['authorize', 'deauthorize']);
});

test('late provider results cannot commit or start further calls after invalidation', async t => {
  for (const action of ['select', 'inactive', 'accountChanged', 'disconnect', 'revokeConsent']) {
    const f = fixture(t);
    const {app} = f;
    await ready(f);
    const pending = Promise.withResolvers();
    f.intercept = () => pending.promise;
    const first = app.refresh(app.current().revision), overlap = app.refresh(app.current().revision);
    await turn();
    assert.equal(view(f).busy, true);
    assert.deepEqual(methods(f), ['getGenesisHash']);
    if (action === 'select') app.select(1, app.current().revision);
    else if (action === 'inactive') app.setActive(false);
    else if (action === 'revokeConsent') app.consent(false, app.current().revision);
    else await app[action]();
    assert.equal(f.calls[0].signal.aborted, true, action);
    unavailable(f, action);
    assert.equal(view(f).consented, false);
    if (action === 'inactive') {
      app.setActive(true);
      cleared(f);
    }
    pending.resolve(genesis);
    await Promise.all([first, overlap]);
    await turn();
    unavailable(f, action);
    assert.deepEqual(methods(f), ['getGenesisHash']);
    assert.deepEqual(operations(f), action === 'disconnect' ? ['authorize', 'deauthorize'] : ['authorize']);
  }
});

test('visible rows expire from block time, notify subscribers and never auto-refresh', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const f = fixture(t, {data: await portfolio()});
  await ready(f);
  await f.app.refresh(f.app.current().revision);
  complete(f);
  const count = f.calls.length;
  let notifications = 0;
  const unsubscribe = f.app.subscribe(() => notifications++);
  f.time = block * 1000 + 59999;
  t.mock.timers.tick(59499);
  complete(f);
  const before = notifications;
  f.time++;
  t.mock.timers.tick(1);
  assert.ok(notifications > before);
  unavailable(f);
  unsubscribe();
  const after = notifications;
  t.mock.timers.tick(120000);
  f.app.setActive(false);
  assert.equal(notifications, after);
  assert.equal(f.calls.length, count);
  assert.deepEqual(operations(f), ['authorize']);
});

test('failed reads erase old data and a later complete empty scan replaces it', async t => {
  const f = fixture(t, {data: await portfolio()});
  await ready(f);
  await f.app.refresh(f.app.current().revision);
  complete(f);
  f.slot++;
  f.intercept = (call, reply) => call.params[0] === f.data.pool ? denied() : reply;
  await f.app.refresh(f.app.current().revision);
  unavailable(f);
  assert.equal(f.calls.filter(c => c.params[0] === f.data.pool).length, 2);
  f.data = f.intercept = undefined;
  f.slot++;
  await f.app.refresh(f.app.current().revision);
  complete(f);
  assert.deepEqual(operations(f), ['authorize']);
});

test('bundle identities retain the actual bitmap index and reset on the next classic scan', async t => {
  const data = await portfolio();
  const f = fixture(t, {data});
  const source = createArchiveSource(f.options);
  const signal = new AbortController().signal;
  const {rows} = await source.scan(owners[0], 'classic', signal);
  for (const [pda, index] of [[data.first, 0], [data.last, 255]]) {
    assert.equal(rows.find(row => row.id === pda)?.mint, data.bundleMint + ':' + index);
  }
  await source.scan(owners[0], 'token2022', signal);
  f.data = undefined;
  f.slot++;
  const next = await source.scan(owners[1], 'classic', signal);
  assert.equal(next.slot, f.slot);
  assert.deepEqual(next.rows, []);
  assert.deepEqual(f.calls.map(c => c.charges), f.calls.map((_, i) => i + 1));
});

test('archive charges before each physical attempt, including failed requests, with no fallback', async t => {
  const f = fixture(t);
  f.capacity = 4;
  f.intercept = (call, reply) => call.method === list ? {...reply, pageKey: 'more'} : reply;
  const source = createArchiveSource(f.options);
  const signal = new AbortController().signal;
  await assert.rejects(source.scan(owners[0], 'classic', signal));
  assert.deepEqual(methods(f), ['getGenesisHash', 'getSlot', 'getBlockTime', list]);
  assert.deepEqual(f.calls.map(c => c.charges), [1, 2, 3, 4]);
  assert.equal(f.charges, 5);
  f.capacity = 20;
  f.intercept = denied;
  await assert.rejects(source.scan(owners[0], 'classic', signal));
  assert.equal(f.calls.length, 5);
  assert.equal(f.calls.at(-1).charges, 6);
  assert.equal(f.calls.at(-1).method, 'getGenesisHash');
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(source.scan(owners[0], 'classic', controller.signal));
  assert.equal(f.calls.length, 5);
});

test('provider denial consumes shared foreground allowance across disconnects', async t => {
  const f = fixture(t);
  f.intercept = denied;
  await ready(f);
  await f.app.refresh(f.app.current().revision);
  unavailable(f);
  assert.deepEqual(methods(f), ['getGenesisHash']);
  f.capacity = f.charges;
  await f.app.disconnect();
  await ready(f, 1);
  await f.app.refresh(f.app.current().revision);
  unavailable(f);
  assert.deepEqual(methods(f), ['getGenesisHash']);
});

test('wrong chain, timestamp, slot, cursor, or token metadata cannot produce empty success', async t => {
  const data = await portfolio();
  const malformed = [
    ['wrong chain', 'getGenesisHash', () => 'other'],
    ['unwrapped results only', 'getGenesisHash', () => ({result: genesis})],
    ...[0, -1, 1.5, 2 ** 53, '700'].map(v => ['invalid slot ' + v, 'getSlot', () => v]),
    ...[null, block + 1, block - 60, block + 0.1, String(block)]
      .map(v => ['invalid time ' + v, 'getBlockTime', () => v]),
    ['different scan slot', list, r => ({...r, context: {slot: 701}})],
    ['absent context', list, r => ({...r, context: undefined})],
    ['absent terminal cursor', list, r => ({value: r.value, context: r.context})],
    ['empty cursor', list, r => ({...r, pageKey: ''})],
    ['cursor repeated', list, r => ({...r, pageKey: 'next'})],
    ['same token account', list, r => ({...r, value: [...r.value, r.value[0]]})],
    ['same mint', list, r => ({...r, value: [...r.value, {...r.value[0], pubkey: key(55)}]})],
    ...Object.entries({
      'noncanonical token key': row => { row.pubkey = ' ' + row.pubkey; },
      'wrong program': row => { row.account.owner = modern; },
      'wrong parsed program': row => { row.account.data.program = 'spl-token-2022'; },
      'executable': row => { row.account.executable = true; },
      'non-account': row => { row.account.data.parsed.type = 'mint'; },
      'different owner': (_, parsed) => { parsed.owner = owners[1]; },
      'bad mint': (_, parsed) => { parsed.mint = '00000'; },
      'invalid state': (_, parsed) => { parsed.state = 'uninitialized'; },
      'noncanonical amount': (_, parsed) => { parsed.tokenAmount.amount = '01'; },
      'amount overflow': (_, parsed) => { parsed.tokenAmount.amount = '18446744073709551616'; },
      'invalid decimals': (_, parsed) => { parsed.tokenAmount.decimals = -1; },
    }).map(([name, mutate]) => [name, list, r => {
      const row = r.value[0];
      mutate(row, row.account.data.parsed.info);
      return r;
    }]),
  ];
  for (const [name, method, change] of malformed) {
    const f = fixture(t, {data});
    let changed = false;
    f.intercept = (call, reply) => {
      if (call.method !== method) return reply;
      changed = true;
      return change(reply);
    };
    await ready(f);
    await f.app.refresh(f.app.current().revision);
    assert.ok(changed, name);
    unavailable(f, name);
    assert.ok(f.calls.length < 25, name);
  }
});

test('all positions are withheld if any proof, layout, member, or shared pool is invalid', async t => {
  const d = await portfolio();
  const {direct, bundle, first, pool, mint} = d;
  const edit = transform => reply => {
    reply.value.data[0] = transform(Buffer.from(reply.value.data[0], 'base64')).toString('base64');
    return reply;
  };
  const replace = value => reply => ({...reply, value});
  const bad = [
    ['wrong slot on absent probe', (await orca.getPositionBundleAddress(mint))[0],
      r => ({...r, context: {slot: 699}})],
    ['invalid encoding', direct, r => { r.value.data[1] = 'base58'; return r; }],
    ['noncanonical base64', direct, r => { r.value.data[0] += '!'; return r; }],
    ['wrong direct mint', direct, replace(d.position(key(30), -64, 64, 7n))],
    ['wrong bundle mint', bundle, replace(d.bundleAccount(key(30)))],
    ['conflicting direct and bundle', (await orca.getPositionAddress(d.bundleMint))[0],
      replace(d.position(d.bundleMint, -64, 64, 1n))],
    ['unreserved bundle', bundle, edit(b => b.subarray(0, 72))],
    ['missing member', first, replace(null)],
    ['unrelated member', first, replace(d.position(mint, -64, 64, 1n))],
    ['missing shared pool', pool, replace(null)],
    ['inverted bounds', direct, replace(d.position(mint, 64, -64, 1n))],
    ['off spacing', direct, replace(d.position(mint, -63, 64, 1n))],
    ['wrong deployment', pool, replace(d.whirlpool({whirlpoolsConfig: key(44)}))],
    ['wrong PDA', pool, replace(d.whirlpool({feeTierIndexSeed: Uint8Array.of(0x12, 0x34)}))],
    ['wrong bump', pool, replace(d.whirlpool({whirlpoolBump: Uint8Array.of(d.bump ^ 1)}))],
    ['zero spacing', pool, replace(d.whirlpool({tickSpacing: 0}))],
    ['tick out of bounds', pool, replace(d.whirlpool({tickCurrentIndex: 443637}))],
  ];
  for (const address of [direct, bundle, first, pool]) {
    bad.push(
      ['mismatched context', address, r => ({...r, context: {slot: 701}})],
      ['bad owner', address, r => { r.value.owner = key(32); return r; }],
      ['executable', address, r => { r.value.executable = true; return r; }],
      ['truncated', address, edit(b => b.subarray(0, -1))],
      ['oversize', address, edit(b => Buffer.concat([b, Buffer.alloc(1)]))],
      ['wrong discriminator', address, edit(b => { b[0] ^= 1; return b; })],
    );
  }
  for (const [name, address, change] of bad) {
    const f = fixture(t, {data: d});
    let changed = false;
    f.intercept = (call, reply) => {
      if (call.method !== info || call.params[0] !== address) return reply;
      changed = true;
      return change(reply);
    };
    await ready(f);
    await f.app.refresh(f.app.current().revision);
    assert.ok(changed, name + ' was not exercised at ' + address);
    unavailable(f, name + ' at ' + address);
  }
});

test('Metro isolates the foreground screen behind all Android development flags', () => {
  const root = path.resolve(__dirname, '../..');
  const dashboard = '../components/WalletDashboard';
  function route(platform, env, name = dashboard) {
    const module = {exports: {}};
    vm.runInNewContext(fs.readFileSync(path.join(root, 'metro.config.js'), 'utf8'), {
      module, __dirname: root, process: {env},
      require(id) {
        if (id === 'path' || id === 'node:path') return path;
        assert.equal(id, 'expo/metro-config');
        return {getDefaultConfig: () => ({resolver: {}})};
      },
    });
    return module.exports.resolver.resolveRequest({
      originModulePath: path.join(root, 'src/app/index.tsx'),
      resolveRequest: (_, target, os) => {
        assert.equal(os, platform);
        return target;
      },
    }, name, platform);
  }
  const env = {NODE_ENV: 'development', CLMM_TEST_MWA: '1', CLMM_FOREGROUND_READ: '1'};
  assert.equal(path.resolve(root, 'src/app', route('android', env)).replace(/\.tsx$/, ''),
    path.join(root, 'tools/mwa-device/Foreground'));
  for (const platform of ['web', 'ios']) assert.equal(route(platform, env), dashboard);
  for (const name of Object.keys(env)) {
    assert.equal(route('android', {...env, [name]: undefined}), dashboard);
    assert.equal(route('android', {...env, [name]: name === 'NODE_ENV' ? 'production' : '0'}), dashboard);
  }
  assert.equal(route('web', {...env, CLMM_OFFLINE_APK: '1'}), dashboard + '.android');
  assert.equal(route('android', env, '../other'), '../other');
  assert.equal(route('android', {CLMM_TEST_MWA: '1'}, '../monitor/connection'), '../monitor/mockDevice');
});

// Follow sdk.test.cjs and execute the installed native wrapper without loading a
// native bridge. The SDK sees only the two synthetic wallet functions.
function nativeEntry(dev, os, protocolTransact) {
  const base = path.resolve(__dirname, '../mwa-device');
  const protocol = '@solana-mobile/mobile-wallet-adapter-protocol';
  const wrapper = protocol + '-kit';
  const sdkRoot = path.join(base, 'node_modules', wrapper);
  const pkg = require(path.join(sdkRoot, 'package.json'));
  assert.equal(pkg.version, require('../mwa-device/package.json').dependencies[wrapper]);
  function load(file, imports) {
    const exports = {};
    vm.runInNewContext(compile(file), {
      __DEV__: dev, exports,
      require(id) {
        assert.ok(Object.hasOwn(imports, id), 'Unexpected dependency ' + id);
        return imports[id];
      },
    }, {filename: file});
    return exports;
  }
  const sdk = load(path.join(sdkRoot, pkg.exports['react-native']), {
    [protocol]: {transact: protocolTransact}, [protocol + '/encoding']: {}, '@solana/transactions': {},
  });
  return load(path.join(base, 'Foreground.tsx'), {
    react: {}, 'react/jsx-runtime': {},
    'react-native': {Platform: {OS: os}, StyleSheet: {create: styles => styles}},
    'react-native-safe-area-context': {},
    '../../src/monitor/foreground': {createForeground},
    '../../src/monitor/seekerReader': require('../../src/monitor/seekerReader.ts'),
    [wrapper]: sdk,
  });
}

test('native controller shared across screen lifetimes stays unconfigured and cannot launch the SDK', async () => {
  let launches = 0;
  const entry = nativeEntry(true, 'android', () => { launches++; });
  const app = entry.getForegroundController();
  app.setActive(true);
  const previous = app.current().revision;
  await app.connect(previous);
  app.select(0, app.current().revision);
  app.consent(true, app.current().revision);
  await app.refresh(app.current().revision);
  cleared({app});
  assert.deepEqual(app.current().accounts, []);
  app.setActive(false);
  const next = entry.getForegroundController();
  assert.equal(next, app);
  next.setActive(true);
  assert.notEqual(next.current().revision, previous);
  await next.connect(previous);
  await next.connect(next.current().revision);
  await next.refresh(next.current().revision);
  cleared({app: next});
  assert.equal(launches, 0);
  next.setActive(false);
});

test('native dev adapter narrows installed SDK callback and blocks release and other platforms', async t => {
  for (const [dev, os] of [[false, 'android'], [true, 'ios']]) {
    let calls = 0;
    const {transactMainnet} = nativeEntry(dev, os, () => { calls++; });
    await assert.rejects(async () => transactMainnet(async () => {}, 'authorize'));
    assert.equal(calls, 0);
  }
  let f, protocolCalls = 0;
  const {transactMainnet} = nativeEntry(true, 'android', callback => {
    protocolCalls++;
    return callback(f.wallet);
  });
  const keys = [], hints = [];
  f = fixture(t, {serialized: true, data: await portfolio(), transact: (callback, operation) => {
    hints.push(operation);
    return transactMainnet(wallet => {
      keys.push(Object.keys(wallet).sort());
      return callback(wallet);
    }, operation);
  }});
  f.authorize = () => {
    const response = grant();
    response.accounts[0].chains = ['solana:devnet', 'solana:mainnet'];
    return response;
  };
  await ready(f);
  assert.equal(protocolCalls, 1);
  assert.deepEqual(f.posts, []);
  await f.app.refresh(f.app.current().revision);
  assert.equal(complete(f).rows.length, 4);
  assert.equal(f.posts.length, 6 + f.data.records.size);
  assert.deepEqual(new Set(methods(f)), new Set(['getGenesisHash', 'getSlot', 'getBlockTime', list, info]));
  const ids = new Set();
  for (const [i, {body, signal}] of f.posts.entries()) {
    assert.equal(typeof body, 'string');
    assert.ok(signal instanceof AbortSignal);
    assert.doesNotMatch(body, /synthetic-grant|auth_token/);
    const {id} = JSON.parse(body);
    assert.ok(Number.isSafeInteger(id) && id > 0 && !ids.has(id));
    ids.add(id);
    const {method, params} = f.calls[i];
    assert.deepEqual(JSON.parse(body), {jsonrpc: '2.0', id, method, params});
    if (method === list) assert.equal(params[0], owners[0]);
  }
  await f.app.disconnect();
  cleared(f);
  assert.deepEqual(view(f).accounts, []);
  assert.equal(view(f).kind, 'unconfirmed');
  assert.deepEqual(hints, ['authorize', 'deauthorize']);
  assert.equal(protocolCalls, 1);
  assert.ok(keys.length === 1 || keys.length === 2);
  for (const methods of keys) assert.deepEqual(methods, ['authorize', 'deauthorize']);
  assert.deepEqual(operations(f), ['authorize']);
  assert.equal(f.walletCalls[0][1].chain, 'solana:mainnet');
  // Even a direct attempt on an already opened synthetic callback must refuse locally.
  let invoked = false;
  await assert.rejects(async () => transactMainnet(wallet => {
    invoked = true;
    return wallet.deauthorize({auth_token: grant().auth_token});
  }, 'authorize'));
  assert.equal(invoked, true);
  assert.deepEqual(operations(f), ['authorize']);
});

async function rejectedRpc(action) {
  await assert.rejects(action, error => {
    assert.doesNotMatch(String(error) + JSON.stringify(error), /synthetic-private-diagnostic|synthetic-grant/);
    return true;
  });
}

test('a 401 or 403 stops this transport across later manual attempts', async () => {
  const signal = new AbortController().signal;
  for (const status of [401, 403]) {
    let posts = 0;
    const rpc = createArchiveRpc(async body => {
      posts++;
      const {id} = JSON.parse(body);
      return {status, body: JSON.stringify({jsonrpc: '2.0', id, result: genesis})};
    });
    await rejectedRpc(async () => rpc('getGenesisHash', [], signal));
    assert.equal(posts, 1);
    await rejectedRpc(async () => rpc('getSlot', [{commitment: 'finalized'}], signal));
    assert.equal(posts, 1);
  }
});

test('invalid status, oversized text, malformed envelopes and errors are redacted without retries', async () => {
  const signal = new AbortController().signal;
  const message = 'synthetic-private-diagnostic';
  const response = (value, status = 200) => ({status, body: JSON.stringify(value)});
  const malformed = {
    thrown: denied,
    malformed: () => ({status: 200, body: '{' + message}),
    object: good => ({status: 200, body: good}),
    oversized: good => response({...good, result: 'a'.repeat(8 * 1024 * 1024)}),
    redirect: good => response(good, 302),
    accepted: good => response(good, 202),
    rate: good => response(good, 429),
    failure: good => response(good, 503),
    wrongId: good => response({...good, id: good.id + 1}),
    idType: good => response({...good, id: String(good.id)}),
    version: good => response({...good, jsonrpc: 2}),
    missing: ({id}) => response({jsonrpc: '2.0', id}),
    batch: good => response([good]),
    null: () => response(null),
    error: ({id}) => response({jsonrpc: '2.0', id, error: {code: -32000, message}}),
    ambiguous: good => response({...good, error: {code: -32000, message}}),
    nullError: good => response({...good, error: null}),
  };
  for (const [name, change] of Object.entries(malformed)) {
    let posts = 0;
    const rpc = createArchiveRpc(async body => {
      posts++;
      return change({jsonrpc: '2.0', id: JSON.parse(body).id, result: genesis});
    });
    await rejectedRpc(async () => rpc('getGenesisHash', [], signal));
    assert.equal(posts, 1, name);
  }
});

test('unsupported methods and early aborts cannot post, late success after abort is discarded', async () => {
  const gate = Promise.withResolvers();
  const sent = [];
  const rpc = createArchiveRpc(async (body, signal) => {
    sent.push(signal);
    await gate.promise;
    return {status: 200, body: JSON.stringify({jsonrpc: '2.0', id: JSON.parse(body).id, result: genesis})};
  });
  const early = new AbortController(), late = new AbortController();
  early.abort();
  await rejectedRpc(async () => rpc('getGenesisHash', [], early.signal));
  await rejectedRpc(async () => rpc('getVersion', [], late.signal));
  assert.deepEqual(sent, []);
  const pending = rejectedRpc(async () => rpc('getGenesisHash', [], late.signal));
  await turn();
  assert.equal(sent.length, 1);
  assert.equal(sent[0], late.signal);
  late.abort();
  gate.resolve();
  await pending;
  assert.equal(sent.length, 1);
});

// FG-02 v1. Prepare the exact pages outside the rejecting provider double.
// Keep all valid positions and both token programs in every scenario.
async function identityInput() {
  const d = await portfolio();
  const pages = {
    start: d.page(owners[0], classic),
    next: d.page(owners[0], classic, 'next'),
    modern: d.page(owners[0], modern),
  };
  const served = new Set();
  d.page = (_, program, cursor) => {
    const name = program === modern ? 'modern' : cursor ?? 'start';
    served.add(name);
    return pages[name];
  };
  return {d, pages, served};
}

async function checkIdentity(t, input, {through = 'start', proofs = [], valid = false} = {}) {
  const {d, served} = input;
  const f = fixture(t, {data: d, serialized: true});
  await ready(f);
  const snapshots = [];
  const unsubscribe = f.app.subscribe(() => snapshots.push(JSON.stringify(f.app.current())));
  await f.app.refresh(f.app.current().revision);
  unsubscribe();
  for (const name of ['start', 'next', 'modern']) {
    assert.ok(served.has(name), 'missing page ' + name);
    if (name === through) break;
  }
  const lookups = f.calls.filter(c => c.method === info).map(c => c.params[0]);
  assert.ok(lookups.every(address => d.records.has(address)), 'unexpected provider miss');
  for (const address of proofs) assert.ok(lookups.includes(address), 'missing account proof ' + address);
  assert.deepEqual(operations(f), ['authorize']);
  assert.equal(view(f).busy, false);
  if (valid) return complete(f);
  unavailable(f, 'identity contradiction must withhold the entire snapshot');
  assert.ok(snapshots.length > 0);
  for (const snapshot of snapshots) {
    assert.doesNotMatch(snapshot, /auth_token|synthetic-grant|synthetic-private-diagnostic/);
    const state = JSON.parse(snapshot);
    assert.notEqual(state.kind, 'complete');
    assert.deepEqual(state.rows, []);
  }
}

test('identity guard rejects a token account that is its own mint', async t => {
  const input = await identityInput();
  input.pages.start.value[0].pubkey = input.d.mint;
  await checkIdentity(t, input);
});

for (const through of ['next', 'modern']) {
  test('identity guard rejects an earlier mint as a later token account on ' + through, async t => {
    const input = await identityInput();
    input.pages[through].value[0].pubkey = input.d.mint;
    await checkIdentity(t, input, {through});
  });

  test('identity guard rejects an earlier token account as a later fungible mint on ' + through, async t => {
    const input = await identityInput();
    const program = through === 'modern' ? modern : classic;
    input.pages[through].value.push(token(owners[0], program, 42, input.pages.start.value[0].pubkey, '2', 6));
    await checkIdentity(t, input, {through});
  });
}

for (const role of ['direct', 'bundle', 'last', 'pool']) {
  for (const through of ['start', 'modern']) {
    test('identity guard rejects ' + role + ' as a fungible mint on ' + through, async t => {
      const input = await identityInput();
      const address = input.d[role];
      const program = through === 'modern' ? modern : classic;
      input.pages[through].value.push(token(owners[0], program, 42, address, '2', 6));
      await checkIdentity(t, input, {through, proofs: [address]});
    });
  }
}

for (const [through, mint] of [['start', key(6)], ['modern', key(7)]]) {
  test('identity guard rejects a pool mint used as a token account on ' + through, async t => {
    const input = await identityInput();
    input.pages[through].value[0].pubkey = mint;
    await checkIdentity(t, input, {through, proofs: [input.d.pool]});
  });
}

// Re-derive the pool and update every position. A bad bump or a stale pool
// reference would otherwise cause an unrelated rejection in the old reader.
async function identityPool(d, mint) {
  const encoder = kit.getAddressEncoder();
  const [tokenMintA, tokenMintB] = [key(6), mint].sort((a, b) =>
    Buffer.compare(encoder.encode(a), encoder.encode(b)));
  const [pool, bump] = await orca.getWhirlpoolAddress(tokenMintA, tokenMintB, 0x1234);
  d.records.delete(d.pool);
  d.pool = pool;
  d.records.set(pool, d.whirlpool({tokenMintA, tokenMintB, whirlpoolBump: Uint8Array.of(bump)}));
  for (const row of d.expected) {
    const bytes = Buffer.from(d.records.get(row.address).data[0], 'base64');
    const position = orca.getPositionDecoder().decode(bytes);
    d.records.set(row.address, account(orca.getPositionEncoder().encode({...position, whirlpool: pool})));
    row.pool = pool;
  }
}

for (const role of ['direct', 'last']) {
  test('identity guard rejects a pool mint occupied by the ' + role + ' position', async t => {
    const input = await identityInput();
    const {d} = input;
    await identityPool(d, d[role]);
    await checkIdentity(t, input, {proofs: [d.pool, d[role]]});
  });
}

test('identity guard permits a rederived shared pool with a distinct mint', async t => {
  const input = await identityInput();
  await identityPool(input.d, key(44));
  await checkIdentity(t, input, {through: 'modern', proofs: [input.d.pool], valid: true});
});

for (const role of ['mint', 'bundleMint']) {
  for (const order of ['before', 'after']) {
    for (const amount of ['2', '0']) {
      const valid = amount === '0';
      test('identity guard ' + (valid ? 'allows ' : 'rejects ') + amount + ' ' + order +
        ' the single unit of ' + role, async t => {
        const input = await identityInput();
        const extra = token(owners[0], classic, 42, input.d[role], amount);
        if (order === 'before') input.pages.start.value.unshift(extra);
        else input.pages.next.value.push(extra);
        const through = role === 'mint' && order === 'before' ? 'start' : 'next';
        await checkIdentity(t, input, {through, valid});
      });
    }
  }
}

test('identity guard permits repeated unrelated fungible balances and a pool token holding', async t => {
  const input = await identityInput();
  input.pages.next.value.push(
    token(owners[0], classic, 42, key(20), '3'),
    token(owners[0], classic, 43, key(21), '7', 6),
    token(owners[0], classic, 44, key(6), '2', 6),
  );
  await checkIdentity(t, input, {through: 'modern', valid: true});
});

test('identity guard permits mint addresses with null Orca probes in either order', async t => {
  const input = await identityInput();
  const [absentBundle] = await orca.getPositionBundleAddress(input.d.mint);
  const [absentDirect] = await orca.getPositionAddress(input.d.bundleMint);
  assert.equal(input.d.records.get(absentBundle), null);
  assert.equal(input.d.records.get(absentDirect), null);
  input.pages.start.value.push(token(owners[0], classic, 42, absentBundle, '2', 6));
  input.pages.modern.value.push(token(owners[0], modern, 43, absentDirect, '2', 6));
  await checkIdentity(t, input, {through: 'modern', proofs: [absentBundle, absentDirect], valid: true});
});
