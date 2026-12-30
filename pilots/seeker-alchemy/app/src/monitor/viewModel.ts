import type { Band, Portfolio, Reader, Scenario, Session } from './model';
import { range, total, portfolioURL } from './model';
import { createTranslator } from './i18n';

export const tabs=['Bands','Capital','Fees','Learn','Wallet'] as const;
export const scenarios:Scenario[]=['Bands','Empty','Unavailable','Disconnected'];
const lessons=[
  ['guide.band.title','guide.band.body'],
  ['guide.outside.title','guide.outside.body'],
  ['guide.monitor.title','guide.monitor.body'],
] as const;
type Translate = ReturnType<typeof createTranslator>;
const finite = (value: number | null): value is number => Number.isFinite(value);
const states = ['In range', 'Out of range', 'Unknown', 'No liquidity'] as const;
const priority = {'Out of range': 0, 'In range': 1, Unknown: 2, 'No liquidity': 3};

// Add cent-denominated amounts as integers. Preserve any sub-cent inputs
// until presentation, and never let overflow become a displayed amount.
function sumUSD(values: (number | null)[]) {
  if (!values.every(finite)) return null;
  const cents = values.map(n => Math.round(n * 100));
  const sum = total(cents);
  if (sum !== null && Number.isSafeInteger(sum) &&
      cents.every((n, i) => Number.isSafeInteger(n) && n / 100 === values[i])) {
    return sum / 100;
  }
  const raw = total(values);
  return finite(raw) ? raw : null;
}

export function usd(value: number | null, t: Translate) {
  return finite(value)
    ? '$' + value.toLocaleString('en-US', {minimumFractionDigits: 2, maximumFractionDigits: 2})
    : t('value.unknown');
}

function groupPools(bands: Band[]) {
  const pools = new Map<string, Band[]>();
  for (const band of bands) {
    const members = pools.get(band.pool);
    if (members) members.push(band);
    else pools.set(band.pool, [band]);
  }
  return Array.from(pools, ([pool, members]) => {
    const price = members[0].price;
    const common = finite(price) && members.every(b => b.price === price);
    members.sort((a, b) => priority[range(a)] - priority[range(b)]);
    return {pool, ids: members.map(b => b.address), price: common ? price : null};
  });
}

function feeCoverage(bands: Band[]) {
  const complete = bands.filter(b => finite(b.fees) && finite(b.costs));
  const count = complete.length;
  const fees = count ? sumUSD(complete.map(b => b.fees)) : null;
  const costs = count ? sumUSD(complete.map(b => b.costs)) : null;
  const net = fees === null || costs === null ? null : sumUSD([fees, -costs]);
  return {count, fees, costs, net};
}

function edgeGap(b: Band, t: Translate) {
  if (!finite(b.price) || !finite(b.low) || !finite(b.high) || b.low >= b.high) return null;
  const high = Math.abs(b.price - b.high) <= Math.abs(b.price - b.low);
  const gap = b.price - (high ? b.high : b.low);
  if (!finite(gap)) return null;
  if (gap === 0) return t(high ? 'band.atHigh' : 'band.atLow');
  const key = high ? (gap > 0 ? 'band.aboveHigh' : 'band.belowHigh')
    : (gap > 0 ? 'band.aboveLow' : 'band.belowLow');
  return t(key, {gap: Math.abs(gap).toFixed(2)});
}

export function present(data: Portfolio, t = createTranslator('en')) {
  if (data.kind !== 'complete') return {
    kind: data.kind, rows: [],
    title: t(data.kind === 'disconnected' ? 'wallet.disconnected' : 'portfolio.unavailable'),
    note: t(data.kind === 'disconnected' ? 'portfolio.disconnected' : 'portfolio.failed'),
  };
  const observed = new Date(data.observed);
  const time = finite(observed.getTime())
    ? observed.toLocaleTimeString(undefined, {hour: 'numeric', minute: '2-digit'}) : null;
  if (!data.rows.length) return {
    kind: 'empty' as const, rows: [], time, title: t('portfolio.empty'), note: t('portfolio.emptyNote'),
  };

  const price = (n: number | null) => finite(n) ? n.toFixed(2) : t('value.unknown');
  const rows = data.rows.map((b, index) => {
    const state = range(b);
    const number = index + 1;
    const net = finite(b.fees) && finite(b.costs) ? sumUSD([b.fees, -b.costs]) : null;
    const fraction = finite(b.price) && finite(b.low) && finite(b.high) && b.high > b.low
      ? (b.price - b.low) / (b.high - b.low) : null;
    const [base, quote] = b.pair.split('/').map(symbol => symbol.trim());
    return {
      id: b.address, label: t('band.label', {number, pair: b.pair}), state,
      number, pair: b.pair, base, quote,
      lower: b.low, upper: b.high, low: price(b.low), high: price(b.high),
      price: price(b.price), hasPrice: finite(b.price), gap: edgeGap(b, t),
      below: b.tick !== null && b.tick < b.lowerTick, missingTick: b.tick === null,
      amount: usd(b.value, t), fees: usd(b.fees, t), costs: usd(b.costs, t), net: usd(net, t),
      netValue: net, hasFees: finite(b.fees), hasCosts: finite(b.costs),
      percent: finite(fraction) ? Math.min(100, Math.max(0, 100 * fraction)) : null,
    };
  });
  const reported = sumUSD(data.rows.map(b => b.value));
  const buckets = states.flatMap(state => {
    const members = data.rows.filter((_, i) => rows[i].state === state);
    if (!members.length) return [];
    const value = sumUSD(members.map(b => b.value));
    const share = reported !== null && reported > 0 && value !== null && value >= 0 && value <= reported
      ? value / reported * 100 : null;
    return [{state, count: members.length, value, share}];
  });
  const inside = buckets.find(b => b.state === 'In range');
  const active = buckets.some(b => b.state === 'Unknown') ? null : inside ? inside.value : 0;
  return {
    kind: 'bands' as const, rows, time,
    title: t(rows.length === 1 ? 'portfolio.summaryOne' : 'portfolio.summary',
      {count: rows.length, inRange: inside?.count ?? 0}),
    note: t('portfolio.refreshed', {time: observed.toLocaleTimeString()}),
    capital: usd(reported, t), active: usd(active, t),
    metrics: {groups: groupPools(data.rows), buckets, knownFees: feeCoverage(data.rows)},
  };
}

export const manualCooldownSeconds = 60;

function secondsLeft(remainingMs: number) {
  return Math.max(0, Math.min(manualCooldownSeconds, Math.ceil(remainingMs / 1000)));
}

export class Monitor {
  private generation=0;
  private automatic?: ReturnType<typeof setTimeout>;
  private countdown?: ReturnType<typeof setTimeout>;
  private active = true;
  private stopped = false;
  private listeners=new Set<()=>void>();
  readonly t:ReturnType<typeof createTranslator>;
  private current;
  constructor(private reader:Reader,private open:(url:string)=>Promise<unknown>,private wallet?:Session,locale='en',
    private gate: {until: number} = {until: 0}){
    this.t=createTranslator(locale);
    this.current={portfolio:present({kind:'disconnected'},this.t), scenario:'Bands' as Scenario, busy:false, motion:false,
      cooldownSeconds: secondsLeft(gate.until - Date.now()),
      tab:tabs[0] as typeof tabs[number],step:0,walletStatus:this.t(wallet?'wallet.connect':'wallet.unavailable'),connected:false,walletBusy:false,error:''};
  }
  get=()=>this.current;
  subscribe=(listener:()=>void)=>{this.listeners.add(listener);return ()=>{this.listeners.delete(listener)}};
  private update(change:Partial<typeof this.current>){
    this.current={...this.current,...change};
    this.listeners.forEach(f=>f());
  }
  // The clock updates the display only. A late tick or a foreground resume
  // needs just one calculation, even if many seconds have elapsed.
  private syncCountdown = () => {
    clearTimeout(this.countdown);
    if (this.stopped || !this.active) return;
    const remaining = this.gate.until - Date.now();
    const cooldownSeconds = secondsLeft(remaining);
    if (remaining > 0) {
      this.countdown = setTimeout(this.syncCountdown, remaining % 1000 || 1000);
    }
    if (cooldownSeconds !== this.current.cooldownSeconds) this.update({cooldownSeconds});
  };
  setActive = (active: boolean) => {
    this.active = active;
    this.syncCountdown();
  };
  start = () => {
    this.stopped = false;
    this.syncCountdown();
    void this.read(false);
    return this.stop;
  };
  stop = () => {
    this.stopped = true;
    clearTimeout(this.automatic);
    clearTimeout(this.countdown);
    this.generation++;
    this.current = {...this.current, busy: false};
  };
  refresh = () => this.read(true);
  private async read(manual: boolean) {
    if (this.stopped || this.current.busy) return;
    const now = Date.now();
    if (manual && now < this.gate.until) return;
    // Reserve the whole minute before notifying listeners or awaiting a read.
    // A failure, new scenario or remounted preview never refunds it.
    if (manual) this.gate.until = now + manualCooldownSeconds * 1000;
    const id = ++this.generation;
    clearTimeout(this.automatic);
    this.update({busy: true, error: '', cooldownSeconds: secondsLeft(this.gate.until - now)});
    if (id !== this.generation) return;
    if (manual) this.syncCountdown();
    let data: Portfolio;
    try { data = await this.reader.read(this.current.scenario); }
    catch { data = {kind: 'unavailable'}; }
    if (id !== this.generation) return;
    // Auto cadence still starts at a complete response, independently of taps.
    if (data.kind === 'complete') this.automatic = setTimeout(() => void this.read(false), 60000);
    this.update({portfolio: present(data, this.t), busy: false});
  }
  choose = (scenario: Scenario) => {
    this.stop();
    this.update({scenario, tab: 'Bands', portfolio: present({kind: 'disconnected'}, this.t)});
    this.start();
  };
  toggle=()=>this.update({motion:!this.current.motion});
  select=(tab:typeof tabs[number])=>this.update({tab,step:0});
  get lessonCount(){return lessons.length}
  get lesson(){const [title,body]=lessons[this.current.step];return [this.t(title),this.t(body)]}
  get nextLabel(){return this.t(this.current.step===lessons.length-1?'guide.back':'guide.next')}
  next=()=>this.current.step===lessons.length-1?this.select('Bands'):this.update({step:this.current.step+1});
  visit=async()=>{try{await this.open(portfolioURL)}catch{this.update({error:this.t('portfolio.openFailed')})}};
  get walletAvailable(){return !!this.wallet}
  walletIntent=async()=>{
    if(!this.wallet||this.current.walletBusy)return;
    this.update({walletBusy:true});
    const disconnect=this.current.connected;
    try{
      if(disconnect)await this.wallet.disconnect();else await this.wallet.connect();
      this.update({connected:!disconnect,walletStatus:this.t(disconnect?'wallet.connect':'wallet.disconnect'),error:''});
    }catch{this.update({connected:false,walletStatus:this.t('wallet.connect'),error:this.t(disconnect?'wallet.revokeFailed':'wallet.authFailed')})}
    finally{this.update({walletBusy:false})}
  };
}
