export class Budget {
  constructor(clock,{limit=12,perMethod=6,window=10}={}){
    if(![limit,perMethod,window].every(x=>Number.isInteger(x)&&x>0))throw Error('invalid budget');
    this.clock=clock;this.limit=limit;this.perMethod=perMethod;this.window=window;this.calls=[];this.block=0;this.attempts=[];this.operatorReview=false;this.lastClock=-Infinity;
  }
  currentTime(){
    const t=this.clock();
    if(typeof t!=="number"||!Number.isFinite(t)||t<0||t<this.lastClock){
      this.operatorReview=true;throw Error("invalid/nonmonotonic clock; operator review");
    }
    this.lastClock=t;return t;
  }
  async read(method,fn){
    const now=this.currentTime();
    this.calls=this.calls.filter(c=>now-c.time<this.window);
    if(this.operatorReview||now<this.block||this.calls.length>=this.limit||this.calls.filter(c=>c.method===method).length>=this.perMethod)
      throw Error('deferred: request budget/backoff');
    this.calls.push({time:now,method});this.attempts.push({time:now,method});
    try{
      const res=await fn();
      const completed=this.currentTime();
      if(res?.status===429){const raw=res.retryAfter, delay=typeof raw==='number'&&Number.isFinite(raw)&&raw>=0?raw:5;
        if(delay>60)this.operatorReview=true;
        else this.block=Math.max(this.block,completed+Math.max(5,delay));}
      else if(res?.status!==200)this.block=Math.max(this.block,completed+5);
      return res;
    }catch(e){if(!this.operatorReview)this.block=Math.max(this.block,this.currentTime()+5);throw e;}
  }
}
