'use strict';

// SR-01 v1. Entirely fictional decoded snapshots. No SDK or live source.
const test = require('node:test');
const assert = require('node:assert/strict');
const {createBudget, createReader} = require('../../src/monitor/seekerReader.ts');

const owner = 'owner-A';
const secret = 'synthetic-source-only';
const maxLiquidity = '340282366920938463463374607431768211455';
const phases = ['classic', 'token2022', 'positions', 'pools'];
const pos = (id = 'p', pool = 'pool', changes = {}) => ({
  id, mint: 'mint-' + id, pool, lowerTick: -3, upperTick: 7, liquidity: '10', ...changes
});
const key = ({id, mint}) => ({id, mint});
const steps = f => f.calls.map(call => call.phase);

function seed(f, positions, split = positions.length) {
  f.positions = positions;
  f.classic = positions.slice(0, split).map(key);
  f.token2022 = positions.slice(split).map(key);
  f.pools = [...new Set(positions.map(p => p.pool))].map(id => ({id, tick: 0}));
}

function fixture(options = {enabled: true}, clock = {ms: 100000}) {
  const now = () => clock.ms;
  const budget = createBudget({now, limit: 1000, windowMs: 60000});
  const f = {clock, slot: 42, calls: [], active: 0, peak: 0};
  seed(f, [pos()]);
  async function send(phase, arg, signal) {
    f.calls.push({phase, arg: Array.isArray(arg) ? [...arg] : arg, signal});
    f.peak = Math.max(++f.active, f.peak);
    try {
      const rows = Array.isArray(arg) ? f[phase].filter(r => arg.includes(r.id)) : f[phase];
      const reply = {complete: true, observedAt: now(), slot: f.slot, rows};
      return f.change ? await f.change(phase, reply) : reply;
    } finally {
      f.active--;
    }
  }
  const source = {
    scan: (who, program, signal) => send(program, who, signal),
    positions: (ids, signal) => send('positions', ids, signal),
    pools: (ids, signal) => send('pools', ids, signal)
  };
  f.reader = createReader({source, budget, now, ...options});
  f.reader.setOwner(owner);
  return f;
}

function check(result, kind) {
  if (kind !== undefined) assert.equal(result.kind, kind);
  assert.doesNotMatch(JSON.stringify(result), /owner-[AB]|synthetic-source-only/);
  assert.equal(result.eligible, kind === 'complete');
  if (kind !== 'complete') assert.deepEqual(result.rows, []);
  return result;
}

async function one(f, baseline = true) {
  const result = check(await f.reader.read('manual'), 'complete');
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].baseline, baseline);
  return result;
}

test('reject invalid numeric configuration before dispatch', () => {
  const common = {now: () => 0, limit: 1, windowMs: 1};
  for (const value of [0, -1, 1.5, NaN, Infinity, 2 ** 53]) {
    for (const field of ['limit', 'windowMs']) {
      assert.throws(() => createBudget({...common, [field]: value}), field + '=' + value);
    }
    for (const field of ['maxAgeMs', 'timeoutMs', 'batchSize']) {
      assert.throws(() => fixture({enabled: true, [field]: value}), field + '=' + value);
    }
  }
  assert.throws(() => fixture({enabled: true, batchSize: 101}));
});

test('manual and background gates are independent, owner is required', async () => {
  for (const options of [{}, {enabled: false, background: true}]) {
    const f = fixture(options);
    check(await f.reader.read('manual'), 'disabled');
    check(await f.reader.read('background'), 'disabled');
    assert.deepEqual(f.calls, []);
  }
  const f = fixture();
  check(f.reader.current());
  for (const who of [null, '', '  ']) {
    f.reader.setOwner(who);
    check(f.reader.current(), 'disconnected');
    check(await f.reader.read('manual'), 'disconnected');
  }
  f.reader.setOwner(owner);
  check(await f.reader.read('background'), 'disabled');
  assert.deepEqual(f.calls, []);
  const result = await one(f);
  check(await f.reader.read('background'), 'disabled');
  assert.deepEqual(f.reader.current(), result);
  assert.deepEqual(steps(f), phases);
});

test('empty needs both complete scans, token2022 alone can hold a position', async () => {
  const f = fixture();
  seed(f, []);
  assert.deepEqual(await f.reader.read('manual'), {
    kind: 'complete', slot: 42, observedAt: f.clock.ms, rows: [], eligible: true
  });
  assert.deepEqual(steps(f), phases.slice(0, 2));
  f.slot++;
  f.change = (phase, reply) => phase === 'token2022' ? {...reply, complete: false} : reply;
  check(await f.reader.read('manual'), 'unknown');
  check(f.reader.current());
  f.change = undefined;
  seed(f, [pos()], 0);
  await one(f);
});

test('ordered joins across programs, reversed replies, separate deduplicated pool batches and exact output', async () => {
  const f = fixture({enabled: true, batchSize: 2});
  const positions = [
    pos('d', 'y', {lowerTick: -443636, upperTick: 443636, liquidity: maxLiquidity}),
    pos('b', 'x'), pos('a', 'y', {liquidity: '0'}), pos('e', 'w'), pos('c', 'z')
  ];
  seed(f, positions, 3);
  const ticks = {y: -443636, x: 7, w: -4, z: 443636};
  const states = ['in', 'out', 'inactive', 'out', 'out'];
  f.pools = f.pools.map(({id}) => ({id, tick: ticks[id]}));
  f.change = (phase, reply) => {
    const rows = reply.rows.map(r => ({...r, private: secret}));
    if (phase === 'positions' || phase === 'pools') rows.reverse();
    return {...reply, private: secret, observedAt: f.clock.ms - (f.calls.length === 4 ? 4000 : 100), rows};
  };
  const result = check(await f.reader.read('manual'), 'complete');
  assert.deepEqual(result, {
    kind: 'complete', slot: 42, observedAt: 96000, eligible: true,
    rows: positions.map((p, i) => ({...p, tick: ticks[p.pool], state: states[i], baseline: true}))
  });
  assert.deepEqual(f.calls.map(({phase, arg}) => [phase, arg]), [
    ['classic', owner], ['token2022', owner],
    ['positions', ['d', 'b']], ['positions', ['a', 'e']], ['positions', ['c']],
    ['pools', ['y', 'x']], ['pools', ['w', 'z']]
  ]);
  assert.equal(f.peak, 1);
  for (const call of f.calls) assert.ok(call.signal instanceof AbortSignal);
});

test('default chunks stop at 100 in both joins', async () => {
  const f = fixture();
  seed(f, Array.from({length: 101}, (_, i) => pos('p' + i, 'q' + i)));
  const result = check(await f.reader.read('manual'), 'complete');
  assert.equal(result.rows.length, 101);
  assert.deepEqual(f.calls.slice(2).map(c => [c.phase, c.arg.length]), [
    ['positions', 100], ['positions', 1], ['pools', 100], ['pools', 1]
  ]);
});

test('returned values, current values and source objects cannot mutate each other', async () => {
  const f = fixture();
  const first = await one(f);
  const expected = structuredClone(first);
  for (const snapshot of [first, f.reader.current()]) {
    // Frozen results and defensive copies are both acceptable.
    Reflect.set(snapshot.rows[0], 'pool', 'tampered');
    Reflect.set(snapshot.rows, 'length', 0);
    Reflect.set(snapshot, 'observedAt', 0);
    assert.deepEqual(f.reader.current(), expected);
  }
  f.pools[0].tick = 77;
  f.positions[0].lowerTick = -40;
  f.classic[0].id = 'other';
  assert.deepEqual(f.reader.current(), expected);
  seed(f, [pos()]);
  f.slot++;
  await one(f, false);
});

// Each corruption follows a valid read. A failed join must never leave it eligible.
async function invalid(phase, corrupt, prepare) {
  const f = fixture();
  if (prepare) prepare(f);
  check(await f.reader.read('manual'), 'complete');
  f.slot++;
  f.calls.length = 0;
  f.change = (stage, reply) => stage === phase ? corrupt(reply) : reply;
  check(await f.reader.read('manual'), 'unknown');
  check(f.reader.current());
  assert.deepEqual(steps(f), phases.slice(0, phases.indexOf(phase) + 1));
}

for (const phase of phases) {
  test(phase + ' rejects malformed envelopes, future time, invalid slots and incomplete data', async () => {
    for (const patch of [
      {complete: false}, {complete: undefined}, {complete: 1},
      {slot: 0}, {slot: -1}, {slot: 0.5}, {slot: 2 ** 53},
      {observedAt: -1}, {observedAt: 0.5}, {observedAt: NaN}, {observedAt: 100001},
      {rows: {}}, {rows: [null]}
    ]) await invalid(phase, reply => ({...reply, ...patch}));
    await invalid(phase, () => null);
    if (phase !== 'classic') await invalid(phase, reply => ({...reply, slot: reply.slot + 1}));
  });

  test(phase + ' exceptions stop the read, redact details, and reset continuity', async () => {
    const f = fixture();
    await one(f);
    f.slot++;
    f.calls.length = 0;
    f.change = (stage, reply) => {
      if (stage === phase) throw new Error(secret + ' ' + owner);
      return reply;
    };
    check(await f.reader.read('manual'), 'failed');
    check(f.reader.current());
    assert.deepEqual(steps(f), phases.slice(0, phases.indexOf(phase) + 1));
    f.change = undefined;
    await one(f);
  });
}

test('reject duplicate or conflicting scan IDs and mints within and across programs', async () => {
  for (const other of [key(pos()), {id: 'p', mint: 'other'}, {id: 'other', mint: 'mint-p'}]) {
    for (const phase of ['classic', 'token2022']) {
      await invalid(phase, reply => ({...reply, rows: [...reply.rows, other]}));
    }
  }
  for (const patch of [{id: ' '}, {id: 1}, {mint: ''}, {mint: null}]) {
    await invalid('classic', reply => ({...reply, rows: [{...key(pos()), ...patch}]}));
  }
});

for (const phase of ['positions', 'pools']) {
  test(phase + ' rejects missing, extra, duplicated, foreign and blank keys', async () => {
    const two = f => seed(f, [pos(), pos('b', 'q')]);
    for (const alter of [
      ([a]) => [a],
      ([a, b]) => [a, b, {...b, id: 'extra'}],
      ([a]) => [a, a],
      ([a, b]) => [a, {...b, id: 'foreign'}],
      ([a, b]) => [a, {...b, id: '  '}]
    ]) await invalid(phase, reply => ({...reply, rows: alter(reply.rows)}), two);
  });

  test(phase + ' cannot return a key from the next batch', async () => {
    const f = fixture({enabled: true, batchSize: 1});
    seed(f, [pos(), pos('b', 'q')]);
    f.change = (stage, reply) => stage === phase ? {...reply, rows: [f[phase][1]]} : reply;
    check(await f.reader.read('manual'), 'unknown');
    assert.equal(steps(f).filter(stage => stage === phase).length, 1);
    assert.equal(steps(f).at(-1), phase);
  });
}

test('validate mint binding, pool identity, bounds and canonical u128 decimal strings', async () => {
  const bad = [
    {mint: 'wrong'}, {pool: '  '}, {pool: 2}, {lowerTick: -443637}, {upperTick: 443637},
    {lowerTick: -0.5}, {upperTick: NaN}, {lowerTick: 7}, {lowerTick: 8}, {upperTick: '7'},
    ...[0, null, '', '00', '01', '-1', '+1', '1.0', '1e3', '1 ', '1\n',
      '340282366920938463463374607431768211456'].map(liquidity => ({liquidity}))
  ];
  for (const patch of bad) {
    await invalid('positions', reply => ({...reply, rows: [{...pos(), ...patch}]}));
  }
  for (const tick of [-443637, 443637, 0.5, '0', NaN, null]) {
    await invalid('pools', reply => ({...reply, rows: [{id: 'pool', tick}]}));
  }
});

test('final pool batch cannot advance the snapshot slot or refresh an old scan', async () => {
  const f = fixture({enabled: true, batchSize: 1, maxAgeMs: 20});
  seed(f, [pos(), pos('b', 'q')]);
  f.change = (phase, reply) => f.calls.length === 6 ? {...reply, slot: 43} : reply;
  check(await f.reader.read('manual'), 'unknown');
  f.change = (phase, reply) => {
    if (phase === 'pools' && reply.rows[0].id === 'q') f.clock.ms += 20;
    return {...reply, observedAt: f.clock.ms};
  };
  check(await f.reader.read('manual'), 'stale');
  check(f.reader.current());
});

test('oldest source time drives default age, expiry resets baseline, clock rollback invalidates', async () => {
  const f = fixture();
  f.change = (phase, reply) => phase === 'token2022' ? {...reply, observedAt: 40001} : reply;
  assert.equal((await one(f)).observedAt, 40001);
  check(f.reader.current(), 'complete');
  f.clock.ms++;
  check(f.reader.current(), 'stale');
  check(await f.reader.read('manual'), 'stale');
  f.change = undefined;
  f.slot++;
  await one(f);
  f.clock.ms--;
  check(f.reader.current(), 'stale');
});

test('a sample that expired between reads is no longer a baseline, including without a current() call', async () => {
  const f = fixture({enabled: true, maxAgeMs: 10});
  await one(f);
  f.clock.ms += 9;
  f.slot++;
  await one(f, false);
  f.clock.ms += 10;
  f.slot++;
  await one(f);
});

test('slot cannot regress for the same owner, and history does not cross owners', async () => {
  const f = fixture();
  await one(f);
  f.slot--;
  check(await f.reader.read('manual'), 'unknown');
  check(f.reader.current());
  check(await f.reader.read('manual'), 'unknown');
  f.reader.setOwner('owner-B');
  check(f.reader.current());
  await one(f);
  assert.equal(f.calls.at(-4).arg, 'owner-B');
});

// AND-SEC v1. A rejected snapshot breaks continuity but cannot change either floor.
async function rejectSnapshot(f, mode = 'manual') {
  check(await f.reader.read(mode), 'unknown');
  check(f.reader.current());
}

test('an identical replay breaks continuity even at the same time', async () => {
  const f = fixture();
  await one(f);
  f.slot++;
  await one(f, false);
  await rejectSnapshot(f);
  f.slot++;
  await one(f);
  f.slot++;
  await one(f, false);
});

test('a refreshed slot with changed rows cannot create a transition or renew an expired sample', async () => {
  const f = fixture({enabled: true, background: true, maxAgeMs: 30}, {ms: 1000});
  f.slot = 50;
  assert.equal((await one(f)).rows[0].state, 'in');
  f.pools[0].tick = 7;
  f.clock.ms = 1029;
  await rejectSnapshot(f, 'background');
  f.clock.ms = 1031;
  await rejectSnapshot(f);
  // Neither rejected timestamp advances the floor. This is a fresh baseline.
  f.clock.ms = 1032;
  f.slot = 51;
  f.change = (phase, reply) => ({...reply, observedAt: 1020});
  assert.equal((await one(f)).rows[0].state, 'out');
  f.change = undefined;
  f.clock.ms = 1050;
  check(f.reader.current(), 'stale');
  await rejectSnapshot(f);
  f.slot++;
  await one(f);
});

const samples = ['classic', 'token2022', 'first positions', 'last positions', 'first pools', 'last pools'];
for (const [index, sample] of samples.entries()) {
  test('a higher slot cannot hide an older observation in ' + sample, async () => {
    const f = fixture({enabled: true, batchSize: 1, maxAgeMs: 30}, {ms: 1000});
    seed(f, [pos(), pos('b', 'q')], 1);
    check(await f.reader.read('manual'), 'complete');
    f.clock.ms = 1007;
    f.slot++;
    // One older response determines the accepted time, even if other calls are newer.
    let oldest = 1005;
    f.calls.length = 0;
    f.change = (phase, reply) => f.calls.length === index + 1 ? {...reply, observedAt: oldest} : reply;
    const accepted = check(await f.reader.read('manual'), 'complete');
    assert.equal(accepted.observedAt, 1005);
    assert.deepEqual(accepted.rows.map(r => r.baseline), [false, false]);
    f.slot++;
    f.clock.ms = 1008;
    f.pools[0].tick = 7;
    oldest = 1004;
    for (let attempt = 0; attempt < 2; attempt++) {
      f.calls.length = 0;
      await rejectSnapshot(f);
    }
    // The same higher slot is still available and the time boundary is inclusive.
    f.calls.length = 0;
    oldest = 1005;
    const recovered = check(await f.reader.read('manual'), 'complete');
    assert.equal(recovered.observedAt, 1005);
    assert.deepEqual(recovered.rows.map(r => r.baseline), [true, true]);
  });
}

test('empty snapshots both respect and establish the slot and time floors', async () => {
  const f = fixture();
  await one(f);
  seed(f, []);
  await rejectSnapshot(f);
  f.slot++;
  f.change = (phase, reply) => ({...reply, observedAt: f.clock.ms - 1});
  await rejectSnapshot(f);
  f.change = undefined;
  f.clock.ms++;
  assert.deepEqual(check(await f.reader.read('manual'), 'complete').rows, []);
  await rejectSnapshot(f);
  seed(f, [pos()]);
  await rejectSnapshot(f);
  f.slot++;
  f.change = (phase, reply) => ({...reply, observedAt: f.clock.ms - 1});
  await rejectSnapshot(f);
  f.change = undefined;
  await one(f);
});

test('a failed read preserves the last accepted slot and time without consuming a higher slot', async () => {
  const f = fixture();
  await one(f);
  f.slot = 90;
  f.clock.ms++;
  f.change = (phase, reply) => {
    if (phase === 'pools') throw new Error(secret);
    return reply;
  };
  check(await f.reader.read('manual'), 'failed');
  f.change = undefined;
  f.slot = 42;
  await rejectSnapshot(f);
  f.slot = 43;
  f.change = (phase, reply) => ({...reply, observedAt: 99999});
  await rejectSnapshot(f);
  f.change = (phase, reply) => ({...reply, observedAt: 100000});
  await one(f);
});

test('each owner retains independent slot and time floors across switches and disconnects', async () => {
  const f = fixture({enabled: true}, {ms: 1000});
  await one(f);
  f.reader.setOwner('owner-B');
  f.slot = 40;
  f.change = (phase, reply) => ({...reply, observedAt: 980});
  await one(f);
  f.reader.setOwner(owner);
  f.slot = 42;
  f.change = undefined;
  await rejectSnapshot(f);
  f.slot++;
  f.change = (phase, reply) => ({...reply, observedAt: 999});
  await rejectSnapshot(f);
  f.change = undefined;
  await one(f);
  f.reader.setOwner(null);
  f.reader.setOwner('owner-B');
  f.slot = 40;
  await rejectSnapshot(f);
  f.slot++;
  f.change = (phase, reply) => ({...reply, observedAt: 979});
  await rejectSnapshot(f);
  f.change = (phase, reply) => ({...reply, observedAt: 980});
  await one(f);
});

test('consecutive complete reads track identity, changed terms, disappearance and invalidation', async () => {
  const f = fixture();
  await one(f);
  f.slot++;
  f.pools[0].tick = 7;
  f.positions[0].liquidity = '4';
  assert.equal((await one(f, false)).rows[0].state, 'out');
  let position = f.positions[0];
  for (const changes of [
    {id: 'new'}, {mint: 'replacement'}, {pool: 'replacement-pool'}, {lowerTick: -4}, {upperTick: 8}
  ]) {
    position = {...position, ...changes};
    seed(f, [position]);
    f.slot++;
    await one(f);
    f.slot++;
    await one(f, false);
  }
  seed(f, [pos('added', 'q'), position]);
  f.slot++;
  const both = check(await f.reader.read('manual'), 'complete');
  assert.deepEqual(both.rows.map(row => row.baseline), [true, false]);
  seed(f, []);
  f.slot++;
  check(await f.reader.read('manual'), 'complete');
  seed(f, [position]);
  f.slot++;
  await one(f);
  f.slot++;
  f.change = (phase, reply) => ({...reply, complete: false});
  check(await f.reader.read('manual'), 'unknown');
  f.change = undefined;
  await one(f);
  f.reader.setOwner(null);
  check(f.reader.current(), 'disconnected');
  f.reader.setOwner(owner);
  f.slot++;
  await one(f);
});

function shared(limit) {
  const clock = {ms: 1000};
  const budget = createBudget({now: () => clock.ms, limit, windowMs: 10});
  const make = () => fixture({enabled: true, background: true, budget}, clock);
  return {clock, a: make(), b: make()};
}

test('manual and background readers share a rolling window with exact-boundary expiry', async () => {
  const {clock, a, b} = shared(6);
  seed(b, []);
  await one(a); // Four attempts at 1000.
  clock.ms = 1002;
  check(await b.reader.read('background'), 'complete'); // Two attempts at 1002.
  clock.ms = 1009;
  check(await a.reader.read('manual'), 'budget');
  check(a.reader.current());
  assert.deepEqual(steps(a), phases);
  clock.ms = 1010;
  a.slot++;
  await one(a); // Only the first four attempts have expired.
  clock.ms = 1011;
  check(await b.reader.read('background'), 'budget');
  assert.deepEqual(steps(b), ['classic', 'token2022']);
  clock.ms = 1012;
  b.slot++;
  check(await b.reader.read('background'), 'complete');
});

test('failure consumes its reservation, exhaustion between stages dispatches no additional work', async () => {
  const {a, b} = shared(5);
  a.change = (phase, reply) => {
    if (phase === 'positions') throw new Error(secret);
    return reply;
  };
  check(await a.reader.read('manual'), 'failed');
  check(await b.reader.read('background'), 'budget');
  assert.deepEqual(steps(a), ['classic', 'token2022', 'positions']);
  assert.deepEqual(steps(b), ['classic', 'token2022']);
  check(b.reader.current());
});

test('each chunk consumes capacity, no partial result on last pool exhaustion', async () => {
  const clock = {ms: 10};
  const budget = createBudget({now: () => clock.ms, limit: 5, windowMs: 1000});
  const f = fixture({enabled: true, batchSize: 1, budget}, clock);
  seed(f, [pos(), pos('b', 'q')]);
  check(await f.reader.read('manual'), 'budget');
  assert.deepEqual(steps(f), ['classic', 'token2022', 'positions', 'positions', 'pools']);
  check(f.reader.current());
});

function hold(f, target = 'classic') {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.change = async (phase, reply) => {
    if (phase === target) {
      entered.resolve();
      await release.promise; // Deliberately insensitive to abort.
    }
    return reply;
  };
  return {entered: entered.promise, release: release.resolve, reject: release.reject};
}

test('reserve before dispatch even while a second reader competes', async () => {
  const {a, b} = shared(2);
  const blocker = hold(a);
  const pending = a.reader.read('manual');
  await blocker.entered;
  const competing = await b.reader.read('background');
  blocker.release();
  check(competing, 'budget');
  check(await pending, 'budget');
  assert.deepEqual(steps(a), ['classic']);
  assert.deepEqual(steps(b), ['classic']);
});

test('busy and disabled background requests leave the manual read intact', async () => {
  const f = fixture();
  await one(f);
  f.slot++;
  f.calls.length = 0;
  const blocker = hold(f);
  const pending = f.reader.read('manual');
  await blocker.entered;
  check(await f.reader.read('manual'), 'busy');
  check(await f.reader.read('background'), 'disabled');
  blocker.release();
  const result = check(await pending, 'complete');
  assert.equal(result.rows[0].baseline, false);
  assert.deepEqual(f.reader.current(), result);
  assert.deepEqual(steps(f), phases);
});

for (const next of [null, 'owner-B']) {
  test('owner transition to ' + next + ' aborts work and rejects late completion', async () => {
    const f = fixture();
    await one(f);
    f.slot++;
    f.calls.length = 0;
    const blocker = hold(f, 'positions');
    const pending = f.reader.read('manual');
    await blocker.entered;
    const signal = f.calls.at(-1).signal;
    f.reader.setOwner(next);
    assert.equal(signal.aborted, true);
    check(f.reader.current(), next === null ? 'disconnected' : undefined);
    const overlap = next !== null ? f.reader.read('manual') : null;
    blocker.release();
    if (overlap) check(await overlap, 'busy');
    const late = check(await pending);
    assert.ok(['disconnected', 'unknown'].includes(late.kind));
    check(f.reader.current());
    assert.deepEqual(steps(f), ['classic', 'token2022', 'positions']);
    f.change = undefined;
    if (next === null) f.reader.setOwner(owner);
    await one(f);
  });
}

test('timeout settles without waiting for abort cooperation and a late reply remains ineligible',
  {timeout: 3000}, async () => {
    const f = fixture({enabled: true, timeoutMs: 50});
    await one(f);
    f.slot++;
    f.calls.length = 0;
    const blocker = hold(f, 'token2022');
    const pending = f.reader.read('manual');
    await blocker.entered;
    check(await pending, 'failed');
    check(f.reader.current());
    blocker.release();
    await new Promise(resolve => process.nextTick(resolve));
    assert.deepEqual(steps(f), ['classic', 'token2022']);
    check(f.reader.current());
    f.change = undefined;
    await one(f);
  });

test('default 8000 ms deadline spans all stages, even when individual calls finish in time', async () => {
  const f = fixture();
  f.change = (phase, reply) => {
    f.clock.ms += {classic: 3999, token2022: 4000, positions: 2, pools: 1}[phase];
    return reply;
  };
  check(await f.reader.read('manual'), 'failed');
  assert.deepEqual(steps(f), ['classic', 'token2022', 'positions']);
  check(f.reader.current());
});

// SR-01 v1.1. Keep the source pending even after the caller receives a result.
for (const cause of ['timeout', 'owner switch', 'disconnect and reconnect']) {
  for (const settlement of ['fulfillment', 'rejection']) {
    test('single flight after ' + cause + ' until late source ' + settlement, {timeout: 3000}, async () => {
      const clock = {ms: 1000};
      // Exactly four requests each for the initial snapshot, interrupted read and recovery.
      const budget = createBudget({now: () => clock.ms, limit: 12, windowMs: 60000});
      const f = fixture({enabled: true, background: true, timeoutMs: 50, budget}, clock);
      await one(f);
      f.slot++;
      f.calls.length = 0;
      const blocker = hold(f, 'pools');
      const interrupted = f.reader.read('manual');
      await blocker.entered;
      // Only the outstanding call is held. Any erroneous new dispatch can run to completion.
      f.change = undefined;
      try {
        if (cause === 'timeout') {
          check(await interrupted, 'failed');
        } else {
          f.reader.setOwner(cause === 'owner switch' ? 'owner-B' : null);
          const cancelled = check(await interrupted);
          assert.ok(['unknown', 'disconnected'].includes(cancelled.kind));
          assert.equal(f.calls.at(-1).signal.aborted, true);
          if (cause === 'disconnect and reconnect') {
            check(await f.reader.read('manual'), 'disconnected');
            f.reader.setOwner(owner);
          }
        }
        check(f.reader.current());
        assert.equal(f.active, 1);
        check(await f.reader.read('manual'), 'busy');
        check(await f.reader.read('background'), 'busy');
        assert.deepEqual(steps(f), phases);
        assert.equal(f.peak, 1);
        check(f.reader.current());
      } finally {
        if (settlement === 'rejection') blocker.reject(new Error(secret));
        else blocker.release();
        await new Promise(resolve => process.nextTick(resolve));
      }
      assert.equal(f.active, 0);
      assert.deepEqual(steps(f), phases);
      check(f.reader.current());
      f.pools[0] = {id: 'pool', tick: 6};
      const recovered = await one(f, true);
      assert.equal(recovered.rows[0].tick, 6);
      assert.equal(f.calls.at(-4).arg, cause === 'owner switch' ? 'owner-B' : owner);
      assert.deepEqual(f.reader.current(), recovered);
      check(await f.reader.read('background'), 'budget');
      assert.deepEqual(steps(f), [...phases, ...phases]);
      assert.equal(f.peak, 1);
    });
  }
}
