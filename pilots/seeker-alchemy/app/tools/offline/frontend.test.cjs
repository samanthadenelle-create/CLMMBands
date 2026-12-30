const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');

// Match the offline monitor tests. No app, device, provider or network needed.
require.extensions['.ts'] = (mod, file) => mod._compile(ts.transpileModule(
  fs.readFileSync(file, 'utf8'),
  {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022}}
).outputText, file);
const {Monitor, present, tabs} = require('../../src/monitor/viewModel.ts');
const {fixtures} = require('../../src/monitor/fixtures.ts');
const {createTranslator} = require('../../src/monitor/i18n.ts');
const en = require('../../src/monitor/locales/en.json');
const es = require('../../src/monitor/locales/es.json');

function band(address, changes = {}) {
  return Object.freeze({
    address, pool: 'first', pair: 'ABC / USD', liquidity: '5',
    lowerTick: -1, upperTick: 1, tick: 0, low: 10, high: 20, price: 15,
    value: 10, fees: 2, costs: 1, ...changes,
  });
}

function portfolio(...rows) {
  return Object.freeze({kind: 'complete', observed: 0, rows: Object.freeze(rows)});
}

function near(actual, expected) {
  assert.ok(Number.isFinite(actual) && Math.abs(actual - expected) < 1e-9,
    'Expected ' + expected + ', received ' + actual);
}

// The contract specifies which states occur, without prescribing bucket order.
function buckets(view, expected) {
  const list = view.metrics.buckets;
  assert.equal(list.length, Object.keys(expected).length);
  for (const [state, [count, value, share]] of Object.entries(expected)) {
    const found = list.find(item => item.state === state);
    assert.ok(found, 'Missing bucket for ' + state);
    assert.equal(found.count, count, state);
    assert.equal(found.value, value, state);
    if (share === null) assert.equal(found.share, null, state);
    else near(found.share, share);
  }
}

test('the sample reports all capital, separate pool prices and only two complete fee records', async () => {
  const sample = await fixtures.read('Bands');
  const view = present(sample);
  assert.equal(view.capital, '$4,000.00');
  assert.equal(view.active, 'Unknown');
  assert.deepEqual(view.rows.map(r => r.id), ['sample-1', 'sample-2', 'sample-3']);
  assert.deepEqual(view.rows.map(r => r.net), ['$60.74', '$28.80', 'Unknown']);
  near(view.rows[0].percent, 52);
  assert.equal(view.rows[1].percent, 100);
  assert.equal(view.rows[2].percent, null);
  assert.deepEqual(view.metrics.groups, [
    {pool: 'sample-sol', ids: ['sample-2', 'sample-1'], price: 56.32},
    {pool: 'sample-alt', ids: ['sample-3'], price: null},
  ]);
  buckets(view, {'In range': [1, 1800, 45], 'Out of range': [1, 1000, 25], Unknown: [1, 1200, 30]});
  const totals = view.metrics.knownFees;
  assert.equal(totals.count, 2);
  near(totals.fees, 96.42);
  near(totals.costs, 6.88);
  near(totals.net, 89.54);
  assert.deepEqual(present(sample, createTranslator('es-MX')).metrics, view.metrics);
});

test('pools keep encounter order and stable priority within a pool without renumbering rows', () => {
  const data = portfolio(
    band('zero', {liquidity: '0', tick: null}),
    band('other', {pool: 'also-ABC', price: 150, low: 110, high: 180}),
    band('z-in', {tick: -1}), band('unknown', {tick: null}),
    band('z-out', {tick: 1}), band('a-out', {tick: -2}), band('a-in'),
    band('other-out', {pool: 'also-ABC', price: 150, low: 100, high: 200, tick: 1})
  );
  const view = present(data);
  assert.deepEqual(view.rows.map(r => r.id), data.rows.map(r => r.address));
  assert.deepEqual(view.rows.map(r => r.label), data.rows.map((r, i) => '#' + (i + 1) + '  ' + r.pair));
  assert.deepEqual(view.metrics.groups, [
    {pool: 'first', ids: ['z-out', 'a-out', 'z-in', 'a-in', 'unknown', 'zero'], price: 15},
    {pool: 'also-ABC', ids: ['other-out', 'other'], price: 150},
  ]);
  buckets(view, {
    'In range': [3, 30, 37.5], 'Out of range': [3, 30, 37.5],
    Unknown: [1, 10, 12.5], 'No liquidity': [1, 10, 12.5],
  });
  assert.equal(view.active, 'Unknown');
});

test('missing, nonfinite and conflicting quotes invalidate only their own pool price', () => {
  for (const price of [null, NaN, Infinity, -Infinity, 16]) {
    const view = present(portfolio(
      band('a'), band('b', {price}), band('c', {pool: 'second', price: 9})
    ));
    assert.deepEqual(view.metrics.groups, [
      {pool: 'first', ids: ['a', 'b'], price: null},
      {pool: 'second', ids: ['c'], price: 9},
    ]);
    assert.equal(view.active, '$30.00');
    assert.equal(view.rows[2].percent, 0);
    if (!Number.isFinite(price)) {
      assert.equal(view.rows[1].price, 'Unknown');
      assert.equal(view.rows[1].percent, null);
    }
  }
  for (const changes of [{high: 10}, {low: 25}, {low: NaN}, {high: Infinity}]) {
    const [row] = present(portfolio(band('bad-axis', changes))).rows;
    assert.equal(row.percent, null);
    assert.equal(row.state, 'In range');
  }
});

test('zero value is reported and zero liquidity contributes no active capital', () => {
  const idle = band('idle', {liquidity: '0', tick: null, value: 30});
  const out = band('out', {tick: 1, value: 0});
  const view = present(portfolio(idle, out, band('active')));
  assert.equal(view.capital, '$40.00');
  assert.equal(view.active, '$10.00');
  buckets(view, {'No liquidity': [1, 30, 75], 'Out of range': [1, 0, 0], 'In range': [1, 10, 25]});
  const zero = present(portfolio(out, band('in', {value: 0})));
  assert.equal(zero.capital, '$0.00');
  assert.equal(zero.active, '$0.00');
  buckets(zero, {'In range': [1, 0, null], 'Out of range': [1, 0, null]});
});

test('a missing amount invalidates its bucket and denominator while preserving known amounts', () => {
  for (const value of [null, NaN, Infinity, -Infinity]) {
    const view = present(portfolio(band('a'), band('b', {value}), band('c', {tick: 1})),
      createTranslator('es'));
    assert.equal(view.rows[1].amount, es['value.unknown']);
    assert.equal(view.capital, es['value.unknown']);
    assert.equal(view.active, es['value.unknown']);
    buckets(view, {'In range': [2, null, null], 'Out of range': [1, 10, null]});
    const outside = present(portfolio(band('in'), band('out', {value, tick: 1})));
    assert.equal(outside.active, '$10.00');
    buckets(outside, {'In range': [1, 10, null], 'Out of range': [1, null, null]});
  }
});

test('fees and costs need a complete pair on the same row, including zero and negative net', () => {
  const incomplete = [
    band('a', {fees: null}), band('b', {costs: null}),
    band('c', {fees: Infinity}), band('d', {costs: NaN}),
  ];
  const none = present(portfolio(...incomplete));
  assert.deepEqual(none.metrics.knownFees, {count: 0, fees: null, costs: null, net: null});
  assert.equal(none.rows[2].fees, 'Unknown');
  assert.equal(none.rows[3].costs, 'Unknown');
  for (const row of none.rows) assert.equal(row.net, 'Unknown');
  const mixed = present(portfolio(...incomplete,
    band('free', {fees: 0, costs: 0}), band('loss', {fees: 1.25, costs: 2.5})));
  assert.deepEqual(mixed.metrics.knownFees, {count: 2, fees: 1.25, costs: 2.5, net: -1.25});
  assert.equal(mixed.rows[4].net, '$0.00');
});

test('empty, disconnected and unsuccessful reads omit metrics, including after a good read', async t => {
  for (const scenario of ['Empty', 'Disconnected', 'Unavailable']) {
    const view = present(await fixtures.read(scenario));
    assert.equal(view.kind, scenario.toLowerCase());
    assert.deepEqual(view.rows, []);
    assert.equal('metrics' in view, false);
  }
  const sample = await fixtures.read('Bands');
  let fail = false;
  const vm = new Monitor({async read() {
    if (fail) throw new Error('synthetic read failure');
    return sample;
  }}, assert.fail);
  t.after(() => vm.stop());
  vm.start();
  await Promise.resolve(); // Let the initial synthetic read settle before manual refresh.
  assert.ok(vm.get().portfolio.metrics);
  fail = true;
  const refresh = vm.refresh();
  assert.equal(vm.get().busy, true);
  await refresh;
  assert.equal(vm.get().busy, false);
  assert.equal(vm.get().portfolio.kind, 'unavailable');
  assert.equal('metrics' in vm.get().portfolio, false);
});

test('all five tabs use catalog labels and navigation has no external effect', async () => {
  const calls = [];
  const vm = new Monitor(fixtures, async url => {
    calls.push(url);
    throw new Error('synthetic browser failure');
  }, undefined, 'es');
  assert.deepEqual(tabs, ['Bands', 'Capital', 'Fees', 'Learn', 'Wallet']);
  for (const tab of tabs) {
    vm.select(tab);
    assert.equal(vm.get().tab, tab);
    const key = 'tab.' + tab.toLowerCase();
    assert.ok(en[key]?.trim() && es[key]?.trim(), key);
    assert.equal(vm.t(key), es[key]);
  }
  assert.equal(vm.walletAvailable, false);
  assert.equal(vm.get().walletStatus, es['wallet.unavailable']);
  assert.equal(vm.get().connected, false);
  assert.deepEqual(calls, []);
  await vm.visit();
  assert.deepEqual(calls, ['https://www.orca.so/portfolio']);
  assert.equal(vm.get().error, es['portfolio.openFailed']);
});

test('expanded labels and long literal substitutions leave metrics and row identities intact', () => {
  for (const catalog of [en, es]) {
    for (const [key, text] of Object.entries(catalog)) assert.doesNotMatch(text, /[\r\n]/, key);
  }
  const prefix = 'Descripción de la posición '.repeat(6);
  const pair = 'ABCD'.repeat(32) + ' / $& {number}';
  const data = portfolio(band('original', {pair}), band('second', {tick: 1}));
  const expanded = createTranslator('es', {
    'band.label': prefix + '{pair} · {number}',
    'portfolio.summary': prefix + '{inRange} de {count}',
  });
  const view = present(data, expanded);
  assert.equal(view.title, prefix + '1 de 2');
  assert.equal(view.rows[0].id, 'original');
  assert.equal(view.rows[0].label, prefix + pair + ' · 1');
  assert.deepEqual(view.metrics, present(data).metrics);
});
