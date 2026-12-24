import {fetchPositionsForOwner, WhirlpoolDeployment} from '@orca-so/whirlpools';
import {createSolanaRpcFromTransport, address} from '@solana/kit';
import {getTokenDecoder as classicTokenDecoder, getTokenEncoder as classicTokenEncoder} from '@solana-program/token';
import {getTokenDecoder as token2022Decoder, getTokenEncoder as token2022Encoder} from '@solana-program/token-2022';
import {getPositionAddress,getPositionBundleAddress,getPositionDecoder,getPositionBundleDecoder,getPositionDiscriminatorBytes,getPositionBundleDiscriminatorBytes,getPositionSize,getPositionBundleSize} from '@orca-so/whirlpools-client';

const TOKEN_PROGRAMS = new Set(['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA','TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb']);

const addrPattern=/^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const maxCalls=8;
const classicProgram=[...TOKEN_PROGRAMS][0], token2022Program=[...TOKEN_PROGRAMS][1];
function canonicalAccountData(value){
  if(!Array.isArray(value)||value.length!==2||value[1]!=='base64'||typeof value[0]!=='string'||!value[0])throw Error('account data encoding');
  const decoded=Buffer.from(value[0],'base64');
  if(decoded.toString('base64')!==value[0])throw Error('noncanonical base64');
  return decoded;
}
function verifyToken(row,scope,tokenProgram){
  if(!row||!addrPattern.test(row.pubkey||'')||row.account?.owner!==tokenProgram||row.account.executable!==false)throw Error('token account outer identity/program');
  const bytes=canonicalAccountData(row.account.data);
  if(tokenProgram===classicProgram&&bytes.length!==165)throw Error('classic token account length');
  if(tokenProgram===token2022Program&&bytes.length<165)throw Error('Token2022 account length');
  const decoder=tokenProgram===classicProgram?classicTokenDecoder():token2022Decoder();
  const encoder=tokenProgram===classicProgram?classicTokenEncoder():token2022Encoder();
  const decoded=decoder.decode(bytes);
  if(decoded.owner!==scope||!addrPattern.test(decoded.mint)||![1,2].includes(decoded.state)||typeof decoded.amount!=='bigint')throw Error('decoded token account owner/state/mint');
  if(!Buffer.from(encoder.encode(decoded)).equals(bytes))throw Error('token account layout not exactly supported');
  return decoded;
}
export function makeBoundary(scope, post, deployment) {
  address(scope);
  const program=deployment.programId;
  const calls=[], slots=[], seenRows=new Set(), seenMints=new Set(), candidates=new Map(), scanned=new Set(), requestedScans=new Set(), seenRequested=new Set(), decodedPositions=new Map(), bundleSeen=new Set();
  let blocked=false;
  const transport=async ({payload})=>{
    if(blocked) throw Error('fixture transport stopped after error');
    if(!payload || Array.isArray(payload) || payload.jsonrpc!=='2.0' || !Array.isArray(payload.params)) throw Error('unexpected RPC shape');
    const [arg,filter,options]=payload.params;
    if(payload.method==='getTokenAccountsByOwner'){
      if(arg!==scope || !TOKEN_PROGRAMS.has(filter?.programId) || options?.encoding!=='base64') throw Error('scope/scan filter rejected');
      if(requestedScans.has(filter.programId))throw Error('duplicate token program scan');
      requestedScans.add(filter.programId);
    } else if(payload.method==='getMultipleAccounts'){
      if(!Array.isArray(arg)||!arg.length||arg.length>100||arg.some(x=>typeof x!=='string'||!addrPattern.test(x))||filter?.encoding!=='base64') throw Error('account batch rejected');
      if(scanned.size!==2||new Set(arg).size!==arg.length||arg.some(x=>!candidates.has(x)||seenRequested.has(x)))throw Error('candidate scope not established or duplicate batch');
      // Reserve before egress, including concurrent calls, to prevent repeats.
      for(const key of arg)seenRequested.add(key);
    } else throw Error('method not allowlisted');
    if(calls.length>=maxCalls)throw Error('fixture call budget exhausted');
    const record={method:payload.method,id:payload.id,items:payload.method==='getMultipleAccounts'?arg.length:1,program:payload.method==='getTokenAccountsByOwner'?filter.programId:undefined};
    calls.push(record);
    try{
      const r=await post(payload);
      record.http=r.status;
      if(r.status!==200)throw Error('HTTP '+r.status);
      const result=r.body;
      if(result.jsonrpc!=='2.0'||result.id!==payload.id||result.error||!result.result||!Array.isArray(result.result.value))throw Error('invalid or failed RPC response');
      const slot=result.result.context?.slot;if(typeof slot !== 'number'||!Number.isSafeInteger(slot)||slot<0)throw Error('invalid or missing slot');
      slots.push(slot); record.slot=slot; record.rows=result.result.value.length;
      if(payload.method==='getTokenAccountsByOwner'){
        const tokenProgram=filter.programId;
        if(scanned.has(tokenProgram))throw Error('duplicate token program scan');
        record.candidateCount=0;
        for(const row of result.result.value){
          const token=verifyToken(row,scope,tokenProgram);
          if(seenRows.has(row.pubkey)||seenMints.has(token.mint))throw Error('duplicate row/mint, coverage not established');
          seenRows.add(row.pubkey);seenMints.add(token.mint);
          if(token.amount===1n){
            const [position]=await getPositionAddress(token.mint,program);
            const [bundle]=await getPositionBundleAddress(token.mint,program);
            if(candidates.has(position)||candidates.has(bundle))throw Error('duplicate derived PDA');
            candidates.set(position,{mint:token.mint,kind:'position'});
            candidates.set(bundle,{mint:token.mint,kind:'bundle'});
            record.candidateCount++;
          }
        }
        scanned.add(tokenProgram);
      } else {
        if(scanned.size!==2||record.rows!==arg.length)throw Error('incomplete scan or batch');
        for(let i=0;i<arg.length;i++){
          const requested=arg[i], row=result.result.value[i], candidate=candidates.get(requested);
          if(!candidate||!seenRequested.has(requested))throw Error('unreserved candidate PDA');
          if(row===null)continue;
          if(row.owner!==program||row.executable!==false)throw Error('unexpected account program');
          const bytes=canonicalAccountData(row.data);
          const isPosition=candidate.kind==='position';
          const discriminator=isPosition?getPositionDiscriminatorBytes():getPositionBundleDiscriminatorBytes();
          if(bytes.length!==(isPosition?getPositionSize():getPositionBundleSize())||!bytes.subarray(0,8).equals(Buffer.from(discriminator)))throw Error('account discriminator/length mismatch');
          const decoded=isPosition?getPositionDecoder().decode(bytes):getPositionBundleDecoder().decode(bytes);
          if((isPosition?decoded.positionMint:decoded.positionBundleMint)!==candidate.mint)throw Error('position mint mismatch');
          if(isPosition){
            if(decoded.tickLowerIndex>=decoded.tickUpperIndex)throw Error('invalid position tick order');
            decodedPositions.set(requested,{mint:decoded.positionMint,pool:decoded.whirlpool,slot});
          } else {
            bundleSeen.add(requested);
            throw Error('bundle expansion unsupported; coverage unknown');
          }
        }
      }
      return result;
    }catch(e){blocked=true;record.error=String(e.message).slice(0,100);throw Error(record.error);}
  };
  return {transport,calls,slots,scanned,candidates,seenRequested,decodedPositions,bundleSeen};
}
export async function inspect(scope,post,deployment){
  const program=deployment.programId;
  const boundary=makeBoundary(scope,post,deployment);
  try{
    const rpc=createSolanaRpcFromTransport(boundary.transport);
    const positions=await fetchPositionsForOwner(rpc,address(scope),deployment);
    const bundles=positions.filter(row=>row.isPositionBundle===true);
    if(bundles.length)throw Error('bundle present: expansion completeness not independently proven');
    const valid=positions.every(row=>row.programAddress===program && boundary.decodedPositions.get(row.address)?.mint===row.data?.positionMint && boundary.decodedPositions.get(row.address)?.pool===row.data?.whirlpool && row.data?.tickLowerIndex<row.data?.tickUpperIndex);
    if(!valid||new Set(positions.map(row=>row.address)).size!==positions.length||positions.length!==boundary.decodedPositions.size)throw Error('unexpected decoded account provenance/tick');
    const mixedSlots=new Set(boundary.slots).size!==1;
    const coverage=boundary.scanned.size===2&&boundary.seenRequested.size===boundary.candidates.size&&boundary.decodedPositions.size===boundary.candidates.size/2&&boundary.bundleSeen.size===0;
    const complete=!mixedSlots&&coverage;
    return {sdkStatus:'decoded',observedPositions:positions.length,verifiedComplete:complete,reason:mixedSlots?'mixed source slots; do not attest complete':!coverage?'unresolved candidate coverage; do not attest complete':'same slot verified fixture observations only',calls:boundary.calls,slots:boundary.slots,rows:positions.map(p=>({address:p.address,pool:p.data.whirlpool,tickLower:p.data.tickLowerIndex,tickUpper:p.data.tickUpperIndex,positionSlot:boundary.decodedPositions.get(p.address).slot})),shapes:positions.map(p=>({keys:Object.keys(p.data).sort(),lower:p.data.tickLowerIndex,upper:p.data.tickUpperIndex}))};
  }catch(e){return {sdkStatus:'unavailable',verifiedComplete:false,reason:e.message,calls:boundary.calls,slots:boundary.slots};}
}
