import type { Band, Reader } from './model';

// V9 concept prices. Tick offsets are synthetic and only simulate the boundary rule.
const rows:Band[] = [
  {address:'sample-1',pool:'sample-sol',pair:'SOL / USDC',price:56.32,low:55.8,high:56.8,
   liquidity:'100',tick:0,lowerTick:-93,upperTick:85,value:1800,fees:64.1,costs:3.36},
  {address:'sample-2',pool:'sample-sol',pair:'SOL / USDC',price:56.32,low:54.8,high:55.6,
   liquidity:'100',tick:0,lowerTick:-274,upperTick:-129,value:1000,fees:32.32,costs:3.52},
  {address:'sample-3',pool:'sample-alt',pair:'ORCA / USDC',price:null,low:1.87,high:2.19,
   liquidity:'100',tick:null,lowerTick:-830,upperTick:750,value:1200,fees:null,costs:null},
];
export const fixtures:Reader={async read(scenario) {
  if(scenario==='Disconnected') return {kind:'disconnected'};
  if(scenario==='Unavailable') return {kind:'unavailable'};
  return {kind:'complete',rows:scenario==='Empty'?[]:rows,observed:Date.now()};
}};
