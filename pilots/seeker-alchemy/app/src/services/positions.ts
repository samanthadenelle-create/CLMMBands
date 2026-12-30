export type PositionRow = {
  address: string; pool: string; lowerTick: number; upperTick: number;
  liquidity: string; state: 'In range' | 'Out of range' | 'No liquidity' | 'Unknown';
  storedFeeOwedA: string; storedFeeOwedB: string;
  valuationInputs?: Record<string, unknown>;
};
export type PositionPool = {
  address: string; currentTick: number; sqrtPrice: string;
  tokenMintA: string; tokenMintB: string; decimalsA: number; decimalsB: number;
};
export type PositionSnapshot = {
  owner: string; rows: PositionRow[]; observedAt: string; observationSlot: string;
  source: string; cluster: 'mainnet-beta'; coverage: string;
  schemaVersion: 1; readScope: 'orca-owner-default-deployment'; pools: PositionPool[];
};
export const DEFAULT_RPC = process.env.EXPO_PUBLIC_SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
async function readPositions(owner: string, endpoint: string, signal: AbortSignal, includeValuation: boolean): Promise<PositionSnapshot> {
  if (!/^https:\/\//.test(endpoint)) throw new Error('Use an HTTPS Solana mainnet RPC endpoint.');
  const [{ createSolanaRpc, address, getBase64Encoder }, client, token, token2022] = await Promise.all([
    import('@solana/kit'), import('@orca-so/whirlpools-client'), import('@solana-program/token'), import('@solana-program/token-2022'),
  ]);
  const rpc = createSolanaRpc(endpoint);
  const genesis = await rpc.getGenesisHash().send({ abortSignal: signal });
  if (genesis !== '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d') throw new Error('The RPC endpoint is not Solana mainnet. Choose a mainnet endpoint.');
  const slot = await rpc.getSlot({ commitment: 'confirmed' }).send({ abortSignal: signal });
  const programId = client.DEFAULT_WHIRLPOOL_DEPLOYMENT.programId;
  const ownerAddress = address(owner);
  const tokenLists = await Promise.all([token.TOKEN_PROGRAM_ADDRESS, token2022.TOKEN_2022_PROGRAM_ADDRESS].map(programId =>
    rpc.getTokenAccountsByOwner(ownerAddress, { programId }, { encoding: 'base64', commitment: 'confirmed' }).send({ abortSignal: signal })
  ));
  const decodeToken = token.getTokenDecoder();
  const base64 = getBase64Encoder();
  const mintAddresses = [...new Set(tokenLists.flatMap(list => list.value)
    .map(account => {
      if (account.account.owner !== token.TOKEN_PROGRAM_ADDRESS && account.account.owner !== token2022.TOKEN_2022_PROGRAM_ADDRESS) throw new Error('Token account program identity mismatch.');
      const decoded = decodeToken.decode(base64.encode(account.account.data[0]).slice(0, 165));
      if (decoded.owner !== ownerAddress) throw new Error('Token account owner mismatch.');
      return decoded;
    })
    .filter(account => account.amount === 1n).map(account => account.mint))];
  const positions = [];
  for (let offset = 0; offset < mintAddresses.length; offset += 50) {
    const mints = mintAddresses.slice(offset, offset + 50);
    const positionAddresses = await Promise.all(mints.map(mint => client.getPositionAddress(mint, programId).then(result => result[0])));
    const bundleAddresses = await Promise.all(mints.map(mint => client.getPositionBundleAddress(mint, programId).then(result => result[0])));
    const [direct, bundles] = await Promise.all([
      client.fetchAllMaybePosition(rpc, positionAddresses, { abortSignal: signal }),
      client.fetchAllMaybePositionBundle(rpc, bundleAddresses, { abortSignal: signal }),
    ]);
    for (const position of direct) {
      if (!position.exists) continue;
      if (position.programAddress !== programId) throw new Error('Position program identity mismatch.');
      positions.push(position);
    }
    const bundledAddresses = [];
    for (const bundle of bundles) {
      if (!bundle.exists) continue;
      if (bundle.programAddress !== programId) throw new Error('Bundle program identity mismatch.');
      for (let index = 0; index < bundle.data.positionBitmap.length * 8; index++) {
        if (bundle.data.positionBitmap[Math.floor(index / 8)] & (1 << (index % 8))) {
          const [bundledAddress] = await client.getBundledPositionAddress(bundle.data.positionBundleMint, index, programId);
          bundledAddresses.push(bundledAddress);
        }
      }
    }
    for (let index = 0; index < bundledAddresses.length; index += 100) {
      const members = await client.fetchAllPosition(rpc, bundledAddresses.slice(index, index + 100), { abortSignal: signal });
      if (members.some(member => member.programAddress !== programId)) throw new Error('Position program identity mismatch.');
      positions.push(...members);
    }
  }
  if (signal.aborted) throw new DOMException('Request cancelled', 'AbortError');
  const poolAddresses = [...new Set(positions.map(position => position.data.whirlpool))];
  const pools = [];
  for (let index = 0; index < poolAddresses.length; index += 100) {
    pools.push(...await client.fetchAllWhirlpool(rpc, poolAddresses.slice(index, index + 100), { abortSignal: signal }));
  }
  if (pools.some(pool => pool.programAddress !== programId)) throw new Error('Pool program identity mismatch.');
  const tokenMints = [...new Set(pools.flatMap(pool => [pool.data.tokenMintA, pool.data.tokenMintB]))];
  const decimals = new Map<string, number>();
  for (let index = 0; index < tokenMints.length; index += 100) {
    const batch = tokenMints.slice(index, index + 100);
    const accounts = await rpc.getMultipleAccounts(batch, { encoding: 'base64', commitment: 'confirmed' }).send({ abortSignal: signal });
    accounts.value.forEach((account, offset) => {
      if (!account || (account.owner !== token.TOKEN_PROGRAM_ADDRESS && account.owner !== token2022.TOKEN_2022_PROGRAM_ADDRESS)) throw new Error('Pool token mint missing or program identity mismatch.');
      const mint = token.getMintDecoder().decode(base64.encode(account.data[0]).slice(0, 82));
      if (!mint.isInitialized) throw new Error('Pool token mint is not initialized.');
      decimals.set(batch[offset], mint.decimals);
    });
  }
  const poolMap = new Map(pools.map(pool => [pool.address, pool.data]));
  const rows: PositionRow[] = positions.map(position => {
    const data = position.data;
    const pool = poolMap.get(data.whirlpool);
    const state: PositionRow['state'] = data.liquidity === 0n ? 'No liquidity' : !pool ? 'Unknown' : pool.tickCurrentIndex >= data.tickLowerIndex && pool.tickCurrentIndex < data.tickUpperIndex ? 'In range' : 'Out of range';
    return { address: position.address, pool: data.whirlpool, lowerTick: data.tickLowerIndex, upperTick: data.tickUpperIndex, liquidity: data.liquidity.toString(), state, storedFeeOwedA: data.feeOwedA.toString(), storedFeeOwedB: data.feeOwedB.toString() };
  });
  let valuationSlot = slot;
  if (includeValuation && positions.length) {
    const plain = (data: unknown) => JSON.parse(JSON.stringify(data, (_, value) => typeof value === 'bigint' ? value.toString() : value));
    const plans = await Promise.all(positions.map(async position => {
      const pool = poolMap.get(position.data.whirlpool)!;
      const span = pool.tickSpacing * 88;
      const starts = [position.data.tickLowerIndex, position.data.tickUpperIndex].map(tick => Math.floor(tick / span) * span);
      const tickAddresses = position.data.liquidity === 0n ? [] : await Promise.all(starts.map(start => client.getTickArrayAddress(position.data.whirlpool, start, programId).then(pda => pda[0])));
      return { starts, tickAddresses };
    }));
    const addresses = [...new Set(positions.flatMap((p, i) => [p.address, p.data.whirlpool, ...plans[i].tickAddresses]))];
    if (addresses.length > 100) throw new Error('Coherent valuation read exceeds supported batch size.');
    const response = await rpc.getMultipleAccounts(addresses, { encoding: 'base64', commitment: 'confirmed' }).send({ abortSignal: signal });
    valuationSlot = response.context.slot;
    const byAddress = new Map(addresses.map((address, i) => [address, response.value[i]]));
    const bytes = (key: typeof addresses[number]) => {
      const account = byAddress.get(key);
      if (!account || account.owner !== programId) throw new Error('Coherent account missing or wrong program.');
      return base64.encode(account.data[0]);
    };
    for (let i = 0; i < positions.length; i++) {
      const original = positions[i];
      const position = client.getPositionDecoder().decode(bytes(original.address));
      if (position.positionMint !== original.data.positionMint || position.whirlpool !== original.data.whirlpool || position.tickLowerIndex !== original.data.tickLowerIndex || position.tickUpperIndex !== original.data.tickUpperIndex) throw new Error('Position changed during discovery.');
      const pool = client.getWhirlpoolDecoder().decode(bytes(position.whirlpool));
      poolMap.set(position.whirlpool, pool);
      const zero = { feeGrowthOutsideA: '0', feeGrowthOutsideB: '0', rewardGrowthsOutside: ['0','0','0'] };
      const ticks = position.liquidity === 0n ? [zero, zero] : plans[i].tickAddresses.map((key, j) => {
        const account = byAddress.get(key)!;
        const array = client.decodeTickArray({ address: key, programAddress: account.owner, executable: account.executable, lamports: account.lamports, space: BigInt(bytes(key).length), data: new Uint8Array(bytes(key)) }).data;
        if (array.whirlpool !== position.whirlpool || array.startTickIndex !== plans[i].starts[j]) throw new Error('Tick array identity mismatch.');
        const tick = array.ticks[([position.tickLowerIndex, position.tickUpperIndex][j] - array.startTickIndex) / pool.tickSpacing];
        if (!tick || !tick.initialized) throw new Error('Boundary tick unavailable.');
        return tick;
      });
      rows[i] = { address: original.address, pool: position.whirlpool, lowerTick: position.tickLowerIndex, upperTick: position.tickUpperIndex, liquidity: position.liquidity.toString(), state: position.liquidity === 0n ? 'No liquidity' : pool.tickCurrentIndex >= position.tickLowerIndex && pool.tickCurrentIndex < position.tickUpperIndex ? 'In range' : 'Out of range', storedFeeOwedA: position.feeOwedA.toString(), storedFeeOwedB: position.feeOwedB.toString(), valuationInputs: plain({ positionAddress: original.address, slot: valuationSlot.toString(), position, pool, lower: ticks[0], upper: ticks[1] }) };
    }
  }
  if (signal.aborted) throw new DOMException('Request cancelled', 'AbortError');
  return { owner, rows, observedAt: new Date().toISOString(), observationSlot: valuationSlot.toString(), source: new URL(endpoint).host, cluster: 'mainnet-beta', coverage: 'Orca default deployment · standard, Token-2022 and bundled positions', schemaVersion: 1, readScope: 'orca-owner-default-deployment', pools: pools.map(pool => ({ address: pool.address, currentTick: poolMap.get(pool.address)!.tickCurrentIndex, sqrtPrice: poolMap.get(pool.address)!.sqrtPrice.toString(), tokenMintA: poolMap.get(pool.address)!.tokenMintA, tokenMintB: poolMap.get(pool.address)!.tokenMintB, decimalsA: decimals.get(poolMap.get(pool.address)!.tokenMintA)!, decimalsB: decimals.get(poolMap.get(pool.address)!.tokenMintB)! })) };
}

export class PositionReadError extends Error {
  readonly stage = 'position_read';
  readonly code: 'RPC_ACCESS_DENIED' | 'RPC_READ_FAILED';
  readonly httpStatus?: number;
  constructor(code: 'RPC_ACCESS_DENIED' | 'RPC_READ_FAILED', message: string, httpStatus?: number) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
    this.name = 'PositionReadError';
  }
}
export async function fetchPositions(owner: string, endpoint: string, signal: AbortSignal, includeValuation = false): Promise<PositionSnapshot> {
  try { return await readPositions(owner, endpoint, signal, includeValuation); }
  catch (error) {
    if (signal.aborted) throw error;
    const context = error && typeof error === 'object' && 'context' in error ? error.context as { statusCode?: number } : undefined;
    const status = context?.statusCode;
    if (status === 403 || status === 401) throw new PositionReadError('RPC_ACCESS_DENIED', `The RPC refused the position read (HTTP ${status}). No positions were loaded. An HTTP refusal does not establish a browser CORS failure.`, status);
    throw new PositionReadError('RPC_READ_FAILED', error instanceof Error ? error.message : 'The position read failed. Check the RPC configuration and try again.', status);
  }
}
