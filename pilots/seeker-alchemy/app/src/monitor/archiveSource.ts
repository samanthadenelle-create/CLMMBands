import {
  DEFAULT_WHIRLPOOL_DEPLOYMENT, POSITION_BUNDLE_DISCRIMINATOR, POSITION_DISCRIMINATOR,
  WHIRLPOOL_DISCRIMINATOR, getPositionAddress, getPositionBundleAddress,
  getPositionBundleDecoder, getPositionDecoder, getWhirlpoolAddress, getWhirlpoolDecoder,
} from '@orca-so/whirlpools-client';
import { TOKEN_PROGRAM_ADDRESS } from '@solana-program/token';
import { TOKEN_2022_PROGRAM_ADDRESS } from '@solana-program/token-2022';
import {
  getAddressEncoder, getBase64Decoder, getBase64Encoder, getProgramDerivedAddress, isAddress,
  type Address, type ReadonlyUint8Array,
} from '@solana/kit';
import type { Source } from './seekerReader';

// The caller supplies only the result of a successful JSON-RPC response.
export type RpcCall = (method: string, params: unknown[], signal: AbortSignal) => Promise<unknown>;

const deployment = DEFAULT_WHIRLPOOL_DEPLOYMENT;
const genesis = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const programs = {
  classic: { programId: TOKEN_PROGRAM_ADDRESS, label: 'spl-token' },
  token2022: { programId: TOKEN_2022_PROGRAM_ADDRESS, label: 'spl-token-2022' },
};
const positionLayout = { size: 216, discriminator: POSITION_DISCRIMINATOR };
// On chain, the 72-byte client layout is followed by 64 reserved bytes.
const bundleLayout = { size: 136, discriminator: POSITION_BUNDLE_DISCRIMINATOR };
const poolLayout = { size: 653, discriminator: WHIRLPOOL_DISCRIMINATOR };
const pageLimit = 1000;
const maxPages = 32;
const maxCandidates = 1000;
const maxPositions = 4096;
const maxTick = 443636;

type Position = {
  id: Address; mint: string; pool: Address; liquidity: string; lowerTick: number; upperTick: number;
};
type Snapshot = {
  owner: Address;
  slot: number;
  observedAt: number;
  signal: AbortSignal;
  scanned: boolean;
  // Duplicate lookup checks include null probes. Only present accounts claim a role.
  accounts: Set<Address>;
  roles: Map<Address, 'account' | 'mint'>;
  tokens: Map<Address, { programId: Address; decimals: number; positive: boolean }>;
  candidates: Set<Address>;
  positions: Map<string, Position>;
  members: Map<string, Position[]>;
};

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Archive read incomplete');
}

function fields(value: unknown): Record<string, unknown> {
  check(value !== null && typeof value === 'object' && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function key(value: unknown): Address {
  check(typeof value === 'string' && isAddress(value));
  return value;
}

function recordRole(snapshot: Snapshot, id: Address, role: 'account' | 'mint') {
  const previous = snapshot.roles.get(id);
  check(!previous || previous === role);
  snapshot.roles.set(id, role);
}

function tokenMint(snapshot: Snapshot, raw: unknown, program: keyof typeof programs) {
  const { programId, label } = programs[program];
  const entry = fields(raw);
  const id = key(entry.pubkey);
  check(!snapshot.accounts.has(id));
  snapshot.accounts.add(id);
  recordRole(snapshot, id, 'account');
  const account = fields(entry.account);
  check(account.owner === programId && account.executable === false);
  const data = fields(account.data);
  const parsed = fields(data.parsed);
  check(data.program === label && parsed.type === 'account');
  const info = fields(parsed.info);
  check(info.owner === snapshot.owner && (info.state === 'initialized' || info.state === 'frozen'));
  const mint = key(info.mint);
  recordRole(snapshot, mint, 'mint');
  const { amount, decimals } = fields(info.tokenAmount);
  check(typeof amount === 'string' && amount.length <= 20 && /^(0|[1-9][0-9]*)$/.test(amount));
  check(amount.length < 20 || amount <= '18446744073709551615');
  check(typeof decimals === 'number' && Number.isInteger(decimals) && decimals >= 0 && decimals <= 255);
  const previous = snapshot.tokens.get(mint);
  check(!previous || (previous.programId === programId && previous.decimals === decimals));
  // A zero account cannot erase an earlier balance, even across page boundaries.
  const candidate = amount === '1' && decimals === 0;
  if (candidate) check(!previous?.positive && snapshot.candidates.size < maxCandidates);
  else if (amount !== '0') check(!snapshot.candidates.has(mint));
  snapshot.tokens.set(mint, { programId, decimals, positive: amount !== '0' || previous?.positive === true });
  if (!candidate) return null;
  snapshot.candidates.add(mint);
  return mint;
}

function addPosition(snapshot: Snapshot, id: Address, bytes: ReadonlyUint8Array, mint: Address, index?: number) {
  const { positionMint, whirlpool, liquidity, tickLowerIndex, tickUpperIndex } = getPositionDecoder().decode(bytes);
  check(positionMint === mint && tickLowerIndex >= -maxTick && tickUpperIndex <= maxTick &&
    tickLowerIndex < tickUpperIndex);
  check(snapshot.positions.size < maxPositions && !snapshot.positions.has(id));
  // The reader requires one unique mint identity per position, including siblings.
  const identity = index === undefined ? mint : mint + ':' + index;
  const position = {
    id, mint: identity, pool: whirlpool, liquidity: liquidity.toString(),
    lowerTick: tickLowerIndex, upperTick: tickUpperIndex,
  };
  snapshot.positions.set(id, position);
  const members = snapshot.members.get(whirlpool) ?? [];
  members.push(position);
  snapshot.members.set(whirlpool, members);
  return { id, mint: identity };
}

export function createArchiveSource({ request, now, budget }: {
  request: RpcCall; now: () => number; budget: { reserve(): boolean };
}): Source {
  // One reader flight uses one signal. Drop abandoned scans on the next classic
  // scan, and never reuse a partial cache after a rejection or cancellation.
  let pending = new WeakMap<AbortSignal, Snapshot>();

  function live(snapshot: Snapshot) {
    const time = now();
    check(!snapshot.signal.aborted && Number.isSafeInteger(time) &&
      time >= snapshot.observedAt && time - snapshot.observedAt < 60000);
  }

  function take(signal: AbortSignal) {
    const snapshot = pending.get(signal);
    pending.delete(signal);
    check(snapshot);
    live(snapshot);
    return snapshot;
  }

  async function call(signal: AbortSignal, method: string, params: unknown[]) {
    check(!signal.aborted && budget.reserve() === true && !signal.aborted);
    try {
      return await request(method, params, signal);
    } finally {
      check(!signal.aborted);
    }
  }

  async function begin(owner: Address, signal: AbortSignal): Promise<Snapshot> {
    check(await call(signal, 'getGenesisHash', []) === genesis);
    const slot = await call(signal, 'getSlot', [{ commitment: 'finalized' }]);
    check(typeof slot === 'number' && Number.isSafeInteger(slot) && slot > 0);
    const seconds = await call(signal, 'getBlockTime', [slot]);
    check(typeof seconds === 'number' && Number.isSafeInteger(seconds) && seconds >= 0);
    const observedAt = seconds * 1000;
    check(Number.isSafeInteger(observedAt));
    return {
      signal, owner, slot, observedAt, scanned: false, accounts: new Set(), roles: new Map(), tokens: new Map(),
      candidates: new Set(), positions: new Map(), members: new Map(),
    };
  }

  async function pinned(snapshot: Snapshot, method: string, params: unknown[]) {
    live(snapshot);
    const response = fields(await call(snapshot.signal, method, params));
    live(snapshot);
    check(fields(response.context).slot === snapshot.slot);
    return response;
  }

  async function scanMints(snapshot: Snapshot, program: keyof typeof programs) {
    const { programId } = programs[program];
    const mints: Address[] = [];
    const keys = new Set<string>();
    let pageKey: string | undefined;
    for (let page = 0; page < maxPages; page++) {
      const options = { slot: snapshot.slot, pageLimit, ...(pageKey === undefined ? {} : { pageKey }) };
      const response = await pinned(snapshot, 'getTokenAccountsByOwnerAtSlot', [
        snapshot.owner, { programId }, options,
      ]);
      check(Array.isArray(response.value) && response.value.length <= pageLimit);
      for (const entry of response.value) {
        const mint = tokenMint(snapshot, entry, program);
        if (mint) mints.push(mint);
      }
      const next = response.pageKey;
      if (next === null) return mints;
      check(typeof next === 'string' && next.length <= 4096 && next.trim().length > 0 && !keys.has(next));
      keys.add(next);
      pageKey = next;
    }
    throw new Error('Archive page limit reached');
  }

  async function account(snapshot: Snapshot, id: Address, layout: typeof positionLayout) {
    check(!snapshot.accounts.has(id));
    snapshot.accounts.add(id);
    const { value } = await pinned(snapshot, 'getAccountInfo', [id, { slot: snapshot.slot, encoding: 'base64' }]);
    if (value === null) return null;
    const { owner, executable, data } = fields(value);
    check(owner === deployment.programId && executable === false);
    check(Array.isArray(data) && data.length === 2 && data[1] === 'base64');
    const encoded = data[0];
    check(typeof encoded === 'string' && encoded.length === 4 * Math.ceil(layout.size / 3));
    const bytes = getBase64Encoder().encode(encoded);
    check(bytes.length === layout.size && getBase64Decoder().decode(bytes) === encoded);
    check(layout.discriminator.every((byte, index) => bytes[index] === byte));
    recordRole(snapshot, id, 'account');
    return bytes;
  }

  async function discover(snapshot: Snapshot, mint: Address) {
    live(snapshot);
    const [id] = await getPositionAddress(mint, deployment.programId);
    const direct = await account(snapshot, id, positionLayout);
    live(snapshot);
    const [bundleId] = await getPositionBundleAddress(mint, deployment.programId);
    const bundle = await account(snapshot, bundleId, bundleLayout);
    check(!direct || !bundle);
    if (direct) return [addPosition(snapshot, id, direct, mint)];
    if (!bundle) return [];
    const { positionBundleMint, positionBitmap } = getPositionBundleDecoder().decode(bundle.slice(0, 72));
    check(positionBundleMint === mint);
    const rows = [];
    for (let index = 0; index < 256; index++) {
      if (!(positionBitmap[index >> 3]! & (1 << (index % 8)))) continue;
      live(snapshot);
      // Orca seeds this PDA with the bundle mint and the decimal index.
      // Kit encodes the index string without the client's Node Buffer dependency.
      const [member] = await getProgramDerivedAddress({
        programAddress: deployment.programId,
        seeds: ['bundled_position', getAddressEncoder().encode(mint), String(index)],
      });
      const bytes = await account(snapshot, member, positionLayout);
      check(bytes);
      rows.push(addPosition(snapshot, member, bytes, mint, index));
    }
    return rows;
  }

  async function readPool(snapshot: Snapshot, id: Address) {
    const members = snapshot.members.get(id);
    check(members);
    const bytes = await account(snapshot, id, poolLayout);
    check(bytes);
    const pool = getWhirlpoolDecoder().decode(bytes);
    const { whirlpoolsConfig, tokenMintA, tokenMintB, tickCurrentIndex, tickSpacing, feeTierIndexSeed } = pool;
    check(whirlpoolsConfig === deployment.configAddress && tokenMintA !== tokenMintB);
    recordRole(snapshot, tokenMintA, 'mint');
    recordRole(snapshot, tokenMintB, 'mint');
    check(Math.abs(tickCurrentIndex) <= maxTick && tickSpacing > 0);
    check(members.every(({ lowerTick, upperTick }) => lowerTick % tickSpacing === 0 && upperTick % tickSpacing === 0));
    const tier = feeTierIndexSeed[0]! | (feeTierIndexSeed[1]! << 8);
    live(snapshot);
    const [expected, bump] = await getWhirlpoolAddress(tokenMintA, tokenMintB, tier, deployment);
    live(snapshot);
    check(id === expected && pool.whirlpoolBump[0] === bump);
    snapshot.members.delete(id);
    return { id, tick: tickCurrentIndex };
  }

  function batch(snapshot: Snapshot, rows: unknown[]) {
    live(snapshot);
    if (!snapshot.scanned || snapshot.members.size) pending.set(snapshot.signal, snapshot);
    return { slot: snapshot.slot, observedAt: snapshot.observedAt, complete: true, rows };
  }

  return {
    async scan(owner, program, signal) {
      if (program === 'classic') pending = new WeakMap();
      const snapshot = program === 'classic' ? await begin(key(owner), signal) : take(signal);
      check(!snapshot.scanned && snapshot.owner === owner && (program === 'classic' || program === 'token2022'));
      const rows = [];
      for (const mint of await scanMints(snapshot, program)) rows.push(...await discover(snapshot, mint));
      snapshot.scanned = program === 'token2022';
      return batch(snapshot, rows);
    },
    async positions(ids, signal) {
      const snapshot = take(signal);
      check(snapshot.scanned && ids.length > 0 && ids.length <= 100);
      const rows = ids.map(id => {
        const position = snapshot.positions.get(id);
        check(position);
        snapshot.positions.delete(id);
        return { ...position };
      });
      return batch(snapshot, rows);
    },
    async pools(ids, signal) {
      const snapshot = take(signal);
      check(snapshot.scanned && !snapshot.positions.size && ids.length > 0 && ids.length <= 100);
      const rows = [];
      for (const id of ids) rows.push(await readPool(snapshot, key(id)));
      return batch(snapshot, rows);
    },
  };
}
