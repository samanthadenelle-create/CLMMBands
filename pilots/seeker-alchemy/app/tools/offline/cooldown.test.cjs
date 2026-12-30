const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');

require.extensions['.ts'] = (mod, file) => mod._compile(ts.transpileModule(
  fs.readFileSync(file, 'utf8'),
  {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022}}
).outputText, file);
const {Monitor} = require('../../src/monitor/viewModel.ts');
const {fixtures} = require('../../src/monitor/fixtures.ts');
const es = require('../../src/monitor/locales/es.json');

const epoch = 1_700_000_000_123; // The deadline must work between whole seconds.
function clock(t) {
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: epoch});
  return t.mock.timers;
}

// By default, the test controls each response independently of its start time.
function monitor(t, {read, gate, locale = 'en'} = {}) {
  const calls = [];
  const reader = {read(scenario) {
    const call = {scenario, at: Date.now() - epoch};
    calls.push(call);
    if (read) return read(scenario);
    return new Promise(resolve => { call.finish = resolve; });
  }};
  const open = async () => { throw new Error('synthetic browser failure'); };
  const vm = new Monitor(reader, open, undefined, locale, gate);
  t.after(() => vm.stop());
  return {vm, calls};
}

test('same-tick taps and pending taps share one request and the original deadline', async t => {
  const time = clock(t);
  const gate = {until: 0};
  const {vm, calls} = monitor(t, {gate});
  assert.equal(vm.get().cooldownSeconds, 0);
  const first = vm.refresh();
  const duplicate = vm.refresh();
  assert.equal(calls.length, 1);
  assert.equal(vm.get().busy, true);
  assert.equal(vm.get().cooldownSeconds, 60);
  assert.equal(gate.until, epoch + 60_000);
  await duplicate;
  time.tick(999);
  assert.equal(vm.get().cooldownSeconds, 60);
  time.tick(1);
  assert.equal(vm.get().cooldownSeconds, 59);
  const pendingTap = vm.refresh();
  assert.equal(calls.length, 1);
  await pendingTap;
  calls[0].finish(await fixtures.read('Bands'));
  await first;
  assert.equal(vm.get().busy, false);
  assert.equal(vm.get().portfolio.kind, 'bands');
  const portfolio = vm.get().portfolio;
  time.tick(58_999);
  assert.equal(vm.get().cooldownSeconds, 1);
  const early = vm.refresh();
  assert.equal(calls.length, 1);
  await early;
  assert.equal(vm.get().portfolio, portfolio);
  assert.equal(gate.until, epoch + 60_000);
  time.tick(1);
  assert.equal(vm.get().cooldownSeconds, 0);
  assert.equal(calls.length, 1);
  const accepted = vm.refresh();
  assert.deepEqual(calls.map(c => c.at), [0, 60_000]);
  assert.equal(vm.get().cooldownSeconds, 60);
  calls[1].finish({kind: 'unavailable'});
  await accepted;
});

test('a slow read stays busy past expiry and a blocked tap does not start another minute', async t => {
  const time = clock(t);
  const {vm, calls} = monitor(t);
  const first = vm.refresh();
  time.tick(61_000);
  assert.equal(vm.get().cooldownSeconds, 0);
  assert.equal(vm.get().busy, true);
  const duplicate = vm.refresh();
  assert.equal(calls.length, 1);
  calls[0].finish({kind: 'unavailable'});
  await Promise.all([first, duplicate]);
  const retry = vm.refresh();
  assert.deepEqual(calls.map(c => c.at), [0, 61_000]);
  calls[1].finish(await fixtures.read('Empty'));
  await retry;
  assert.equal(vm.get().portfolio.kind, 'empty');
});

for (const [reason, read, kind] of [
  ['synchronous throw', () => { throw new Error('synthetic'); }, 'unavailable'],
  ['rejected promise', async () => { throw new Error('synthetic'); }, 'unavailable'],
  ['unavailable result', async () => ({kind: 'unavailable'}), 'unavailable'],
  ['disconnected result', async () => ({kind: 'disconnected'}), 'disconnected'],
]) {
  test(reason + ' consumes a manual minute, preserves errors on ignored retries and schedules no read', async t => {
    const time = clock(t);
    const {vm, calls} = monitor(t, {read, locale: 'es'});
    await vm.refresh();
    assert.equal(vm.get().portfolio.kind, kind);
    assert.equal(vm.get().busy, false);
    await vm.visit(); // Only invokes the local rejecting stub.
    const portfolio = vm.get().portfolio;
    assert.equal(vm.get().error, es['portfolio.openFailed']);
    await vm.refresh();
    time.tick(59_999);
    await vm.refresh();
    assert.equal(calls.length, 1);
    assert.equal(vm.get().portfolio, portfolio);
    assert.equal(vm.get().error, es['portfolio.openFailed']);
    assert.equal(vm.get().cooldownSeconds, 1);
    time.tick(1);
    assert.equal(calls.length, 1);
    await vm.refresh();
    assert.deepEqual(calls.map(c => c.at), [0, 60_000]);
    assert.equal(vm.get().error, '');
    time.tick(120_000);
    assert.equal(calls.length, 2);
    assert.equal(vm.get().cooldownSeconds, 0);
  });
}

test('initial read and taps blocked by initial busy leave an immediate retry on failure', async t => {
  const time = clock(t);
  const {vm, calls} = monitor(t);
  vm.start();
  assert.equal(vm.get().busy, true);
  const blocked = vm.refresh();
  assert.equal(calls.length, 1);
  time.tick(250);
  calls[0].finish({kind: 'unavailable'});
  await blocked;
  assert.equal(vm.get().portfolio.kind, 'unavailable');
  assert.equal(vm.get().cooldownSeconds, 0);
  const retry = vm.refresh();
  assert.deepEqual(calls.map(c => c.at), [0, 250]);
  calls[1].finish(await fixtures.read('Bands'));
  await retry;
  assert.equal(vm.get().cooldownSeconds, 60);
});

test('automatic read follows success by a minute even after blocked taps and while inactive', async t => {
  const time = clock(t);
  const {vm, calls} = monitor(t);
  const first = vm.refresh();
  time.tick(12_500);
  calls[0].finish(await fixtures.read('Bands'));
  await first;
  time.tick(20_000);
  const ignored = vm.refresh();
  assert.equal(calls.length, 1);
  await ignored;
  time.tick(27_500);
  assert.equal(vm.get().cooldownSeconds, 0);
  assert.equal(calls.length, 1);
  vm.setActive(false);
  time.tick(12_499);
  assert.equal(calls.length, 1);
  time.tick(1);
  assert.deepEqual(calls.map(c => c.at), [0, 72_500]);
  calls[1].finish({kind: 'unavailable'});
  await Promise.resolve();
  vm.setActive(true);
  assert.equal(vm.get().portfolio.kind, 'unavailable');
  assert.equal(vm.get().cooldownSeconds, 0);
  const retry = vm.refresh();
  assert.deepEqual(calls.map(c => c.at), [0, 72_500, 72_500]);
  calls[2].finish(await fixtures.read('Bands'));
  await retry;
});

test('tab and scenario changes preserve the gate and supersede stale manual results', async t => {
  const time = clock(t);
  const {vm, calls} = monitor(t);
  vm.choose('Empty');
  calls[0].finish(await fixtures.read('Empty'));
  await Promise.resolve();
  assert.equal(vm.get().cooldownSeconds, 0);
  const first = vm.refresh();
  time.tick(8_000);
  vm.select('Wallet');
  vm.choose('Unavailable');
  assert.deepEqual(calls.map(c => c.scenario), ['Empty', 'Empty', 'Unavailable']);
  calls[2].finish({kind: 'unavailable'});
  calls[1].finish(await fixtures.read('Bands'));
  await first;
  assert.equal(vm.get().portfolio.kind, 'unavailable');
  vm.select('Fees');
  assert.equal(vm.get().cooldownSeconds, 52);
  const ignored = vm.refresh();
  assert.equal(calls.length, 3);
  await ignored;
  time.tick(52_000);
  assert.equal(vm.get().cooldownSeconds, 0);
  const retry = vm.refresh();
  assert.equal(calls[3].scenario, 'Unavailable');
  calls[3].finish({kind: 'unavailable'});
  await retry;
});

test('inactive countdown is silent and resume uses the wall deadline without polling', async t => {
  const time = clock(t);
  const {vm, calls} = monitor(t, {read: async () => ({kind: 'unavailable'})});
  await vm.refresh();
  const updates = [];
  const unsubscribe = vm.subscribe(() => updates.push(vm.get().cooldownSeconds));
  vm.setActive(false);
  updates.length = 0;
  time.tick(12_345);
  assert.deepEqual(updates, []);
  vm.setActive(true);
  assert.equal(vm.get().cooldownSeconds, 48);
  time.tick(1_000);
  assert.equal(vm.get().cooldownSeconds, 47);
  vm.setActive(false);
  updates.length = 0;
  time.tick(120_000);
  assert.deepEqual(updates, []);
  vm.setActive(true);
  assert.equal(vm.get().cooldownSeconds, 0);
  assert.equal(calls.length, 1);
  unsubscribe();
  await vm.refresh();
  assert.equal(calls.length, 2);
});

test('the manual guard checks wall time even when a due timeout has not run yet', async t => {
  const time = clock(t);
  const {vm, calls} = monitor(t, {read: async () => ({kind: 'unavailable'})});
  await vm.refresh();
  time.setTime(epoch + 59_999);
  await vm.refresh();
  assert.equal(calls.length, 1);
  time.setTime(epoch + 60_000);
  await vm.refresh();
  assert.deepEqual(calls.map(c => c.at), [0, 60_000]);
  assert.equal(vm.get().cooldownSeconds, 60);
});

test('stop silences timers and late results, restart reads without resetting the manual deadline', async t => {
  const time = clock(t);
  const {vm, calls} = monitor(t);
  const first = vm.refresh();
  vm.stop();
  let updates = 0;
  const unsubscribe = vm.subscribe(() => updates++);
  calls[0].finish(await fixtures.read('Bands'));
  await first;
  time.tick(17_250);
  assert.equal(updates, 0);
  assert.equal(vm.get().portfolio.kind, 'disconnected');
  vm.start();
  assert.equal(vm.get().cooldownSeconds, 43);
  assert.equal(calls.length, 2);
  calls[1].finish(await fixtures.read('Empty'));
  await Promise.resolve();
  assert.equal(vm.get().portfolio.kind, 'empty');
  const ignored = vm.refresh();
  assert.equal(calls.length, 2);
  await ignored;
  vm.stop();
  updates = 0;
  time.tick(120_000);
  assert.equal(updates, 0);
  assert.equal(calls.length, 2);
  unsubscribe();
});

test('a shared deadline survives a locale remount and default instances remain independent', async t => {
  const time = clock(t);
  const gate = {until: 0};
  const read = async () => ({kind: 'unavailable'});
  const original = monitor(t, {read, gate});
  await original.vm.refresh();
  original.vm.stop();
  time.tick(25_001);
  const draft = monitor(t, {read, gate, locale: 'es-MX'});
  draft.vm.start();
  await Promise.resolve();
  assert.equal(draft.vm.get().portfolio.title, es['portfolio.unavailable']);
  assert.equal(draft.vm.get().cooldownSeconds, 35);
  await draft.vm.refresh();
  assert.equal(draft.calls.length, 1);
  const a = monitor(t, {read});
  const b = monitor(t, {read});
  await a.vm.refresh();
  await b.vm.refresh();
  assert.equal(a.calls.length, 1);
  assert.equal(b.calls.length, 1);
  time.tick(34_999);
  await draft.vm.refresh();
  assert.deepEqual(draft.calls.map(c => c.at), [25_001, 60_000]);
  assert.equal(gate.until, epoch + 120_000);
});
