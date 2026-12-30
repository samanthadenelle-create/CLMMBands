// Offline port only. Its caller must supply a trusted, decoded, complete snapshot.
// Chain, ownership, mint derivation and bundle membership are upstream checks.
type Program = 'classic' | 'token2022';
type Clock = () => number;

export interface Source {
  scan(owner: string, program: Program, signal: AbortSignal): Promise<unknown>;
  positions(ids: string[], signal: AbortSignal): Promise<unknown>;
  pools(ids: string[], signal: AbortSignal): Promise<unknown>;
}

type Position = {
  id: string;
  mint: string;
  pool: string;
  lowerTick: number;
  upperTick: number;
  liquidity: string;
};

type Row = Position & { tick: number; state: 'in' | 'out' | 'inactive'; baseline: boolean };
type Missing = 'disabled' | 'disconnected' | 'unknown' | 'stale' | 'failed' | 'budget' | 'busy';
export type Result =
  | { kind: 'complete'; eligible: true; observedAt: number; slot: number; rows: Row[] }
  | { kind: Missing; eligible: false; rows: [] };

function empty(kind: Missing): Result {
  return { kind, eligible: false, rows: [] };
}

function copy(result: Result): Result {
  return result.kind === 'complete'
    ? { ...result, rows: result.rows.map(row => ({ ...row })) }
    : empty(result.kind);
}

class Stop extends Error {
  readonly kind: Missing;
  constructor(kind: Missing) {
    super();
    this.kind = kind;
  }
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function timestamp(value: unknown): value is number {
  return value === 0 || positive(value);
}

// Hold the high-water mark on rollback so neither old data nor spent capacity revives.
function checkedClock(now: Clock): Clock {
  let last = now();
  if (!timestamp(last)) throw new RangeError('Invalid initial clock');
  return () => {
    const time = now();
    if (!timestamp(time) || time < last) throw new Stop('stale');
    last = time;
    return time;
  };
}

// Share one instance across triggers and readers. One reservation covers exactly
// one source method here. A real provider must meter each underlying request.
export function createBudget({ now, limit, windowMs }: {
  now: Clock; limit: number; windowMs: number;
}) {
  if (!positive(limit) || !positive(windowMs)) throw new RangeError('Invalid budget');
  const clock = checkedClock(now);
  const attempts: number[] = [];
  return {
    reserve(): boolean {
      const time = clock();
      while (attempts.length && time - attempts[0]! >= windowMs) attempts.shift();
      if (attempts.length >= limit) return false;
      attempts.push(time);
      return true;
    },
  };
}

function requireData(condition: unknown): asserts condition {
  if (!condition) throw new Stop('unknown');
}

function fields(raw: unknown): Record<string, unknown> {
  requireData(typeof raw === 'object' && raw !== null && !Array.isArray(raw));
  return raw as Record<string, unknown>;
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isTick(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && Math.abs(value) <= 443636;
}

const maxU128 = '340282366920938463463374607431768211455';
function unsignedLiquidity(value: unknown): value is string {
  return typeof value === 'string' && value.length <= maxU128.length &&
    /^(0|[1-9][0-9]*)$/.test(value) && (value.length < maxU128.length || value <= maxU128);
}

function decodePosition(raw: unknown, mints: Map<string, string>): Position {
  const { id, mint, pool, lowerTick, upperTick, liquidity } = fields(raw);
  requireData(identifier(id) && identifier(mint) && mints.get(id) === mint && identifier(pool));
  requireData(isTick(lowerTick) && isTick(upperTick) && lowerTick < upperTick);
  requireData(unsignedLiquidity(liquidity));
  return { id, mint, pool, lowerTick, upperTick, liquidity };
}

function decodePool(raw: unknown) {
  const { id, tick } = fields(raw);
  requireData(identifier(id) && isTick(tick));
  return { id, tick };
}

// Require a bijection per batch, then restore request order. The source gets
// a separate array so mutating its arguments cannot change the expected keys.
async function orderedBatches<T extends { id: string }>(
  ids: string[], size: number, fetch: (ids: string[]) => Promise<unknown[]>,
  decode: (raw: unknown) => T,
): Promise<T[]> {
  const all: T[] = [];
  for (let offset = 0; offset < ids.length; offset += size) {
    const keys = ids.slice(offset, offset + size);
    const raw = await fetch(keys.slice());
    requireData(raw.length === keys.length);
    const missing = new Set(keys);
    const byId = new Map<string, T>();
    for (const value of raw) {
      const row = decode(value);
      requireData(missing.delete(row.id));
      byId.set(row.id, row);
    }
    requireData(missing.size === 0);
    for (const key of keys) all.push(byId.get(key)!);
  }
  return all;
}

// A single deadline spans all calls. Wake the reader even when a source ignores
// the signal. No later resolution of that promise can commit or start more work.
function startFlight(timeoutMs: number) {
  const controller = new AbortController();
  let wake!: () => void;
  const interrupted = new Promise<void>(resolve => { wake = resolve; });
  let reason: Missing | undefined;
  function cancel(kind: Missing) {
    if (reason) return;
    reason = kind;
    wake();
    controller.abort();
  }

  let timer: ReturnType<typeof setTimeout>;
  function arm(remaining: number) {
    // Avoid signed 32-bit timer overflow for long but valid durations.
    const delay = Math.min(remaining, 2147483647);
    timer = setTimeout(() => {
      if (remaining > delay) arm(remaining - delay);
      else cancel('failed');
    }, delay);
  }
  arm(timeoutMs);
  return {
    signal: controller.signal, interrupted, cancel,
    check() { if (reason) throw new Stop(reason); },
    close() { clearTimeout(timer); },
  };
}

type Options = {
  source: Source;
  budget: ReturnType<typeof createBudget>;
  now: Clock;
  enabled?: boolean;
  background?: boolean;
  maxAgeMs?: number;
  batchSize?: number;
  timeoutMs?: number;
};

export function createReader({
  source, budget, now, enabled = false, background = false,
  maxAgeMs = 60000, batchSize = 100, timeoutMs = 8000,
}: Options) {
  if (!positive(maxAgeMs) || !positive(timeoutMs) || !positive(batchSize) || batchSize > 100) {
    throw new RangeError('Invalid reader configuration');
  }
  const clock = checkedClock(now);
  // Only the per-owner slot and oldest observation time survive session changes
  // in this reader's memory. Rows and continuity belong to the current session.
  const acceptedByOwner = new Map<string, { slot: number; observedAt: number }>();
  let session: { owner: string } | null = null;
  let active: ReturnType<typeof startFlight> | undefined;
  // An interrupted public read can finish before its source honors cancellation.
  let sourcePending = false;
  let last = empty('disconnected');

  function setOwner(value: string | null): void {
    const owner = identifier(value) ? value : null;
    if (owner === (session?.owner ?? null)) return;
    session = owner === null ? null : { owner };
    last = empty(session ? 'unknown' : 'disconnected');
    active?.cancel('unknown');
  }

  function current(): Result {
    if (!session) return empty('disconnected');
    if (enabled !== true) return empty('disabled');
    try {
      const time = clock();
      if (last.kind === 'complete' && time - last.observedAt >= maxAgeMs) last = empty('stale');
    } catch {
      last = empty('stale');
      active?.cancel('stale');
    }
    return copy(last);
  }

  async function read(trigger: 'manual' | 'background'): Promise<Result> {
    if (enabled !== true || (trigger !== 'manual' && !(trigger === 'background' && background === true))) {
      return empty('disabled');
    }
    if (active) return empty('busy');
    if (!session) return empty('disconnected');
    if (sourcePending) return empty('busy');

    const initial = session;
    const accepted = acceptedByOwner.get(initial.owner);
    const flight = startFlight(timeoutMs);
    active = flight;
    const { signal } = flight;
    try {
      const started = clock();
      let slot = 0;
      let oldest = Number.MAX_SAFE_INTEGER;
      function check() {
        flight.check();
        const time = clock();
        if (time - started >= timeoutMs) {
          flight.cancel('failed');
          throw new Stop('failed');
        }
        if (time - oldest >= maxAgeMs) throw new Stop('stale');
        return time;
      }

      async function request(send: () => Promise<unknown>): Promise<unknown[]> {
        check();
        if (!budget.reserve()) throw new Stop('budget');
        const sent = Promise.resolve(send());
        sourcePending = true;
        // Only the source's own settlement may release this guard. Neither
        // outcome can publish data after the interruption wins the race.
        const release = () => { sourcePending = false; };
        void sent.then(release, release);
        const raw = await Promise.race([sent, flight.interrupted]);
        const time = check();
        const { rows, complete, observedAt, slot: received } = fields(raw);
        requireData(complete === true && Array.isArray(rows));
        requireData(positive(received) && (slot === 0 || slot === received));
        requireData(received >= (accepted?.slot ?? 0));
        requireData(timestamp(observedAt) && observedAt <= time);
        slot = received;
        oldest = Math.min(oldest, observedAt);
        if (time - oldest >= maxAgeMs) throw new Stop('stale');
        return rows;
      }

      const mints = new Map<string, string>();
      const seen = new Set<string>();
      for (const program of ['classic', 'token2022'] as const) {
        const rows = await request(() => source.scan(initial.owner, program, signal));
        for (const raw of rows) {
          const { id, mint } = fields(raw);
          requireData(identifier(id) && identifier(mint) && !mints.has(id) && !seen.has(mint));
          mints.set(id, mint);
          seen.add(mint);
        }
      }

      const positions = await orderedBatches(
        [...mints.keys()], batchSize, ids => request(() => source.positions(ids, signal)),
        raw => decodePosition(raw, mints),
      );
      const pools = await orderedBatches(
        [...new Set(positions.map(row => row.pool))], batchSize,
        ids => request(() => source.pools(ids, signal)), decodePool,
      );
      const ticks = new Map(pools.map(pool => [pool.id, pool.tick]));
      const prior = new Map<string, Row>();
      if (last.kind === 'complete') {
        for (const row of last.rows) prior.set(row.id, row);
      }
      const rows = positions.map((position): Row => {
        const { id, mint, pool, lowerTick, upperTick, liquidity } = position;
        const tick = ticks.get(pool)!;
        const previous = prior.get(id);
        const baseline = !previous || previous.mint !== mint || previous.pool !== pool ||
          previous.lowerTick !== lowerTick || previous.upperTick !== upperTick;
        const state = liquidity === '0' ? 'inactive' : tick >= lowerTick && tick < upperTick ? 'in' : 'out';
        return { ...position, tick, state, baseline };
      });

      // A previous sample can expire while this read is in progress.
      const finished = check();
      if (last.kind === 'complete' && finished - last.observedAt >= maxAgeMs) {
        for (const row of rows) row.baseline = true;
      }
      // Check replays after the usual validation, freshness and deadline checks.
      // A new slot may share the same timestamp, but cannot move it backwards.
      requireData(!accepted || (slot > accepted.slot && oldest >= accepted.observedAt));
      acceptedByOwner.set(initial.owner, { slot, observedAt: oldest });
      last = { kind: 'complete', eligible: true, observedAt: oldest, slot, rows };
      return copy(last);
    } catch (error) {
      if (session !== initial) return empty(session ? 'unknown' : 'disconnected');
      last = empty(error instanceof Stop ? error.kind : 'failed');
      return copy(last);
    } finally {
      flight.close();
      active = undefined;
    }
  }

  return { setOwner, read, current };
}
