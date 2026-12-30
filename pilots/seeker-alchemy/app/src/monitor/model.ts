import type { PositionRow } from '../services/positions';

export type Band = Pick<PositionRow, 'address'|'pool'|'liquidity'|'lowerTick'|'upperTick'> & {
  pair: string; tick: number|null; price: number|null; low: number; high: number;
  value: number|null; fees: number|null; costs: number|null;
};
export type Portfolio = {kind:'complete'; rows: Band[]; observed: number} |
  {kind:'unavailable'|'disconnected'};
export type Scenario = 'Bands'|'Empty'|'Unavailable'|'Disconnected';
export interface Reader { read(scenario:Scenario):Promise<Portfolio> }
export interface Session {connect():Promise<void>; disconnect():Promise<void>}

export function range(b: Pick<Band, 'liquidity'|'tick'|'lowerTick'|'upperTick'>): PositionRow['state'] {
  if (b.liquidity==='0') return 'No liquidity';
  if (b.tick===null || !Number.isInteger(b.tick) || b.lowerTick>=b.upperTick ||
    !Number.isInteger(b.lowerTick) || !Number.isInteger(b.upperTick) || !/^[1-9]\d*$/.test(b.liquidity)) return 'Unknown';
  return b.tick>=b.lowerTick && b.tick<b.upperTick ? 'In range':'Out of range';
}
export function total(numbers:(number|null)[]) {
  return numbers.every(n=>n!==null && Number.isFinite(n)) ? numbers.reduce<number>((a,b)=>a+(b??0),0) : null;
}
export const portfolioURL='https://www.orca.so/portfolio';
