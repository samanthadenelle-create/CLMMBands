import {inspect} from './sdk-boundary.mjs';
import {WhirlpoolDeployment} from '@orca-so/whirlpools';
import {getWhirlpoolAddress,getWhirlpoolDecoder,getWhirlpoolSize,getWhirlpoolDiscriminatorBytes} from '@orca-so/whirlpools-client';
import {sqrtPriceToTickIndex,tickIndexToSqrtPrice,isPositionInRange} from '@orca-so/whirlpools-core';
import {Budget} from './budget.mjs';
const MAX_CALLS=8, MAX_POOLS=8;
const addr=/^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const unknown=reason=>({state:'unknown',reason});
export async function decodePool(row,requested,slot,DEPLOY){
 if(!Number.isSafeInteger(slot)||slot<0||typeof requested!=='string'||!addr.test(requested)||row?.owner!==DEPLOY.programId||row.executable!==false||!Array.isArray(row.data)||row.data.length!==2||row.data[1]!=='base64'||typeof row.data[0]!=='string')return unknown('pool account/slot envelope invalid');
 try{
 const bytes=Buffer.from(row.data[0],'base64');
 if(bytes.toString('base64')!==row.data[0]||bytes.length!==getWhirlpoolSize()||!bytes.subarray(0,8).equals(Buffer.from(getWhirlpoolDiscriminatorBytes())))throw Error('encoding/discriminator/length');
 const q=getWhirlpoolDecoder().decode(bytes);
 if(q.whirlpoolsConfig!==DEPLOY.configAddress||!Number.isSafeInteger(q.tickSpacing)||q.tickSpacing<=0||!addr.test(q.tokenMintA)||!addr.test(q.tokenMintB)||q.tokenMintA===q.tokenMintB||q.feeTierIndexSeed.length!==2||q.whirlpoolBump.length!==1)throw Error('config/mints/spacing/seed');
 const seed=Buffer.from(q.feeTierIndexSeed).readUInt16LE();
 const [derived,bump]=await getWhirlpoolAddress(q.tokenMintA,q.tokenMintB,seed,DEPLOY);
 if(derived!==requested||bump!==q.whirlpoolBump[0])throw Error('pool PDA/seed/bump');
 if(typeof q.sqrtPrice!=='bigint'||q.sqrtPrice<=0n||!Number.isInteger(q.tickCurrentIndex)||sqrtPriceToTickIndex(q.sqrtPrice)!==q.tickCurrentIndex)throw Error('exact tick/sqrt mismatch');
 return {state:'reported',pool:requested,slot,tick:q.tickCurrentIndex,sqrtQ64:q.sqrtPrice.toString(),spacing:q.tickSpacing,feeTierIndex:seed,mintA:q.tokenMintA,mintB:q.tokenMintB};
 }catch(e){return unknown(e.message);}
}
/** Explicit injected read adapter only; no URL, owner, credentials, timer, or default transport. */
export async function run({scope,network,post,budget,signal,sourceKind}){
 if(!['mainnet','devnet'].includes(network)||typeof scope!=='string'||!addr.test(scope)||typeof post!=='function'||!(budget instanceof Budget)||!signal||!['synthetic','audited-readonly'].includes(sourceKind))throw Error('explicit monitor scope/network/source/budget required');
 const DEPLOY=WhirlpoolDeployment[network];
 let total=0;const attempts=[];
 const read=p=>{if(signal.aborted)throw Error("stopped");if(total>=MAX_CALLS)throw Error('total fixture cap');
 return budget.read(p.method,async()=>{total++;const rec={method:p.method,id:p.id,count:p.method==='getMultipleAccounts'?p.params[0].length:1};attempts.push(rec);const r=await post(p,{signal,timeoutMs:10000,maxBytes:262144});if(!r||!Number.isInteger(r.status)||r.status===200&&(!Number.isSafeInteger(r.bytes)||r.bytes<0||r.bytes>262144))throw Error("bounded reply receipt invalid");if(signal.aborted)throw Error("stopped");rec.http=r.status;rec.bytes=r.bytes??null;return r;});};
 const d=await inspect(scope,read,DEPLOY);
 const report={sourceKind,network,owner:{state:d.sdkStatus,complete:d.verifiedComplete,observedCount:d.observedPositions??null,slots:d.slots,calls:d.calls,reason:d.reason},pools:[],linkedObservations:[],rangeConclusion:'unknown',combinedAtomic:false,attempts};
 if(d.sdkStatus!=='decoded'||!Array.isArray(d.rows)||!d.rows.length)return report;
 // Allowlist from independently validated decoded position rows only; no arbitrary scope or pool input.
 const addresses=[...new Set(d.rows.map(p=>p.pool))];
 if(addresses.length>MAX_POOLS||addresses.some(a=>typeof a!=='string'||!addr.test(a)))return {...report,poolRead:'unknown/cap or address invalid'};
 const req={jsonrpc:'2.0',id:'joined-pools',method:'getMultipleAccounts',params:[addresses,{encoding:'base64',commitment:'finalized'}]};
 let response;
 try{response=await read(req);}catch(e){return {...report,poolRead:'unknown: '+e.message};}
 const b=response?.body,slot=b?.result?.context?.slot,value=b?.result?.value;
 if(response?.status!==200||b?.jsonrpc!=='2.0'||b.id!==req.id||b.error||!Number.isSafeInteger(slot)||slot<0||!Array.isArray(value)||value.length!==addresses.length)return {...report,poolRead:'unknown/malformed or incomplete batch'};
 const pools=new Map();
 for(let i=0;i<addresses.length;i++){const q=await decodePool(value[i],addresses[i],slot,DEPLOY);pools.set(addresses[i],q);report.pools.push({requested:addresses[i],...q});}
 let allSame=d.verifiedComplete&&d.slots.every(s=>s===slot);
 for(const p of d.rows){
 const q=pools.get(p.pool),row={position:p.address,positionSlot:p.positionSlot,pool:p.pool,poolSlot:q?.slot??null,tickLower:p.tickLower,tickUpper:p.tickUpper,range:'unknown'};
 if(q?.state!=='reported'||!Number.isInteger(p.positionSlot)||!Number.isInteger(p.tickLower)||!Number.isInteger(p.tickUpper)||p.tickLower>=p.tickUpper||p.tickLower%q.spacing||p.tickUpper%q.spacing)allSame=false;
 else {row.link='decoded position references decoded pool';if(p.positionSlot!==q.slot)allSame=false;}
 report.linkedObservations.push(row);
 }
 if(allSame){try{
 for(const row of report.linkedObservations){const q=pools.get(row.pool),sqrt=BigInt(q.sqrtQ64),lo=tickIndexToSqrtPrice(row.tickLower),hi=tickIndexToSqrtPrice(row.tickUpper);
 row.range={strictSqrtOpen:isPositionInRange(sqrt,row.tickLower,row.tickUpper),activeTick:q.tick>=row.tickLower&&q.tick<row.tickUpper,boundary:sqrt===lo?'lower':sqrt===hi?'upper':null};}
 report.rangeConclusion='reported same-slot observation only; not atomic';
 }catch{for(const row of report.linkedObservations)row.range='unknown';}}
 return report;
}
