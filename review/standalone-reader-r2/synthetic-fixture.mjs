import {getAddressEncoder} from '@solana/kit';
import {getPositionAddress,getPositionBundleAddress,getPositionEncoder,getPositionBundleEncoder,getWhirlpoolEncoder} from '@orca-so/whirlpools-client';
import {tickIndexToSqrtPrice} from '@orca-so/whirlpools-core';
import {WhirlpoolDeployment} from '@orca-so/whirlpools';
// Fixed public protocol identifiers, no personal wallet, fabricated accounts never queried live.
const PROGRAM=WhirlpoolDeployment.mainnet.programId,owner=WhirlpoolDeployment.mainnet.configAddress;
const SOL='So11111111111111111111111111111111111111112',USDC='EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const {getWhirlpoolAddress}=await import('@orca-so/whirlpools-client');
const [pool,bump]=await getWhirlpoolAddress(SOL,USDC,64,WhirlpoolDeployment.mainnet);
const mint=SOL; const [pos]=await getPositionAddress(mint,PROGRAM),[bundle]=await getPositionBundleAddress(mint,PROGRAM);
const classic='TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const raw=Buffer.alloc(165); Buffer.from(getAddressEncoder().encode(mint)).copy(raw,0);Buffer.from(getAddressEncoder().encode(owner)).copy(raw,32);raw.writeBigUInt64LE(1n,64);raw[108]=1;
const account=(bytes,program)=>({owner:program,executable:false,lamports:1,rentEpoch:0,space:bytes.length,data:[Buffer.from(bytes).toString('base64'),'base64']});
const marker=new WeakSet(); export const isFixture=f=>marker.has(f);
export function fixture({empty=false,hasBundle=false,missingPosition=false,mixedDiscovery=false,poolSlot=100,poolError=0,scanError=0,wrongPool=false,wrongSeed=false,wrongBump=false,wrongSpacing=false,wrongTick=false,missingPool=false,tick=0}={}){
 const position=getPositionEncoder().encode({whirlpool:wrongPool?owner:pool,positionMint:mint,liquidity:1n,tickLowerIndex:-128,tickUpperIndex:128,feeGrowthCheckpointA:0n,feeGrowthCheckpointB:0n,feeOwedA:0n,feeOwedB:0n,rewardInfos:Array.from({length:3},()=>({growthInsideCheckpoint:0n,amountOwed:0n}))});
 const bundleBytes=getPositionBundleEncoder().encode({positionBundleMint:mint,positionBitmap:new Uint8Array(32)});
 const poolBytes=getWhirlpoolEncoder().encode({whirlpoolsConfig:owner,whirlpoolBump:new Uint8Array([wrongBump?(bump+1)%256:bump]),tickSpacing:wrongSpacing?1:64,feeTierIndexSeed:new Uint8Array([wrongSeed?1:64,0]),feeRate:3000,protocolFeeRate:100,liquidity:1n,sqrtPrice:tickIndexToSqrtPrice(tick),tickCurrentIndex:wrongTick?tick+1:tick,protocolFeeOwedA:0n,protocolFeeOwedB:0n,tokenMintA:SOL,tokenVaultA:owner,feeGrowthGlobalA:0n,tokenMintB:USDC,tokenVaultB:owner,feeGrowthGlobalB:0n,rewardLastUpdatedTimestamp:0n,rewardInfos:Array.from({length:3},()=>({mint:owner,vault:owner,extension:new Uint8Array(32),emissionsPerSecondX64:0n,growthGlobalX64:0n}))});
 const obj=Object.freeze({async rpc(p){
 let v=[],slot=100;
 if(p.method==='getTokenAccountsByOwner'){if(scanError)return {status:scanError,retryAfter:8};if(p.params[0]!==owner)throw Error('unexpected fixture scope');if(p.params[1].programId===classic&&!empty)v=[{pubkey:USDC,account:account(raw,classic)}];}
 else if(p.method==='getMultipleAccounts'){if(p.id==='joined-pools'){if(poolError)return {status:poolError,retryAfter:8};slot=poolSlot;v=p.params[0].map(k=>k===pool&&!missingPool?account(poolBytes,PROGRAM):null);}else{slot=mixedDiscovery?101:100;v=p.params[0].map(k=>k===pos&&!missingPosition?account(position,PROGRAM):k===bundle&&hasBundle?account(bundleBytes,PROGRAM):null);}}
 else if(p.method==='getAccountInfo'){if(p.params[0]!==pool)throw Error('unexpected fixture pool');if(poolError)return {status:poolError,retryAfter:8};slot=poolSlot;v=missingPool?null:account(poolBytes,PROGRAM);}
 else throw Error('unexpected fixture method');
 return {status:200,bytes:1024,body:{jsonrpc:'2.0',id:p.id,result:{context:{slot},value:v}}};
 }});
 marker.add(obj);return obj;
}
