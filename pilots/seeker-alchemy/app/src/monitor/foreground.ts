import {getBase58Decoder, getBase64Codec, isAddress} from '@solana/kit';
import {createArchiveSource, type RpcCall} from './archiveSource';
import {range, type Band} from './model';
import {createBudget, createReader, type Result} from './seekerReader';

type Account = {address: string; chains?: readonly string[]};
type Authorization = {auth_token: string; accounts: readonly Account[]};
type Wallet = {
  authorize(args: {identity: {name: string}; chain: 'solana:mainnet'}): Promise<Authorization>;
  deauthorize(args: {auth_token: string}): Promise<unknown>;
};
export type Transact = <T>(
  callback: (wallet: Wallet) => Promise<T>, action?: 'authorize' | 'deauthorize',
) => Promise<T>;
type Options = {
  transact?: Transact;
  watchOnly?: boolean;
  authorizeAccounts?: () => Promise<readonly string[]>;
  request?: RpcCall;
  mockOnly?: boolean;
  now: () => number;
  budget: {reserve(): boolean};
};

function validateAccounts(accounts: readonly Account[]) {
  if (!Array.isArray(accounts) || !accounts.length || accounts.length > 32) throw new Error();
  const base64 = getBase64Codec();
  const base58 = getBase58Decoder();
  const unique = new Set<string>();
  for (const account of accounts) {
    const {address, chains} = account;
    if ('chains' in account) {
      if (!Array.isArray(chains) || chains.length > 32 || !chains.includes('solana:mainnet')) throw new Error();
      for (const chain of chains) {
        if (typeof chain !== 'string' || !chain.trim()) throw new Error();
      }
    }
    if (typeof address !== 'string' || address.length !== 44) throw new Error();
    const bytes = base64.encode(address);
    if (bytes.length !== 32 || base64.decode(bytes) !== address) throw new Error();
    const owner = base58.decode(bytes);
    if (unique.has(owner)) throw new Error();
    unique.add(owner);
  }
  return [...unique];
}

function validate({auth_token, accounts}: Authorization) {
  if (typeof auth_token !== 'string' || auth_token.length > 8192 || !auth_token.trim()) throw new Error();
  return {token: auth_token, accounts: validateAccounts(accounts)};
}

function publicGrant(addresses: readonly string[]) {
  if (!Array.isArray(addresses) || addresses.length < 1 || addresses.length > 32) throw new Error();
  return {accounts: validateAccounts(addresses.map(address => ({address})))};
}

type Kind = Result['kind'] | 'inactive' | 'connecting' | 'denied' | 'select' | 'consent' |
  'ready' | 'reading' | 'disconnecting' | 'unconfirmed';
type Row = Pick<Band, 'address' | 'pool' | 'liquidity' | 'lowerTick' | 'upperTick'> &
  {tick: number; state: ReturnType<typeof range>};
type View = {
  revision: symbol;
  active: boolean;
  accounts: string[];
  selected: string | null;
  consented: boolean;
  busy: boolean;
} & ({kind: Exclude<Kind, 'complete'>; rows: []} |
  {kind: 'complete'; slot: number; observedAt: number; rows: Row[]});

const maxAgeMs = 60_000;

export function createForeground({transact, request, now, budget, mockOnly = false, watchOnly = false, authorizeAccounts}: Options) {
  // Meter individual RPCs separately from the reader's coarser method cap.
  // Never replace this reader on account changes. It owns the per-owner floors.
  // A mock rehearsal cannot create a reader, even with a supplied request.
  const reader = !mockOnly && typeof request === 'function' ? createReader({
    source: createArchiveSource({request, now, budget}),
    budget: createBudget({now, limit: 60, windowMs: 60_000}),
    enabled: true, background: false, now, maxAgeMs,
  }) : null;
  const canWatch = watchOnly && reader !== null;
  const canConnect = canWatch ? typeof authorizeAccounts === 'function'
    : !watchOnly && !!transact && (mockOnly === true || reader !== null);
  const available = canConnect || canWatch;
  const listeners = new Set<() => void>();
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let active = false;
  let grant: {accounts: string[]; token?: string} | undefined;
  let selected: string | null = null;
  let consented = false;
  let kind: Kind = available ? 'disconnected' : 'disabled';
  let generation = 0;
  let revision = Symbol();
  let handoff: {started: number; last: number; paused: boolean} | undefined;
  let authorizing = false;
  // Local cancellation invalidates callbacks immediately. Only settlement of
  // the corresponding SDK transaction releases the wallet for another tap.
  let walletPending = false;
  const busy = () => walletPending || kind === 'reading';

  // Keep the original tap deadline through the result and the first active
  // return, whichever arrives later. Expiry never releases the SDK lock.
  function freshHandoff() {
    if (!handoff) return false;
    try {
      const time = now();
      if (!Number.isSafeInteger(time) || time < handoff.last || time - handoff.started >= 90_000) return false;
      handoff.last = time;
      return true;
    } catch {
      return false;
    }
  }

  function current(): View {
    if (handoff && !freshHandoff()) clearSession();
    const state = {revision, active, accounts: active && grant ? [...grant.accounts] : [],
      selected, consented, busy: busy()};
    if (!active) return {...state, kind: 'inactive', rows: []};
    if (kind !== 'complete') return {...state, kind, rows: []};
    const result = reader!.current();
    if (result.kind !== 'complete') {
      kind = result.kind;
      revision = Symbol();
      return {...state, revision, kind, rows: []};
    }
    const rows = result.rows.map(({id, pool, liquidity, lowerTick, upperTick, tick}) => {
      const band = {address: id, pool, liquidity, lowerTick, upperTick, tick};
      return {...band, state: range(band)};
    });
    return {...state, kind, slot: result.slot, observedAt: result.observedAt, rows};
  }

  // Check for expiry even if its timer has not fired. Identity, rather than
  // account equality, distinguishes two visits to the same selection.
  function matches(rendered: symbol) {
    return rendered === revision && rendered === current().revision;
  }

  // The only view timer invalidates an observation. It never starts a read.
  function scheduleExpiry() {
    clearTimeout(expiry);
    if (!listeners.size || kind !== 'complete') return;
    const result = reader!.current();
    if (result.kind === 'complete') {
      const delay = result.observedAt + maxAgeMs - now();
      expiry = setTimeout(notify, Math.max(1, delay));
    }
  }

  function notify() {
    revision = Symbol();
    scheduleExpiry();
    for (const listener of listeners) listener();
  }

  function subscribe(listener: () => void) {
    listeners.add(listener);
    scheduleExpiry();
    return () => {
      listeners.delete(listener);
      if (!listeners.size) clearTimeout(expiry);
    };
  }

  function clearRead() {
    revision = Symbol();
    generation++;
    consented = false;
    reader?.setOwner(null);
  }

  function clearSession() {
    handoff = undefined;
    authorizing = false;
    grant = undefined;
    selected = null;
    kind = available ? 'disconnected' : 'disabled';
    clearRead();
  }

  function accountChanged() {
    clearSession();
    notify();
  }

  function setActive(value: boolean) {
    if (active === (value === true)) return;
    active = value === true;
    // Only an authorization already started while visible can survive one
    // pause. Returning never restores that allowance, even during cleanup.
    if (!active) {
      if (authorizing && handoff && !handoff.paused && freshHandoff()) handoff.paused = true;
      else clearSession();
    } else if (handoff && !freshHandoff()) clearSession();
    else if (grant) handoff = undefined;
    notify();
  }

  async function connect(rendered: symbol) {
    if (!matches(rendered) || !canConnect || !active || grant || selected || busy()) return;
    const turn = ++generation;
    walletPending = true;
    kind = 'connecting';
    try {
      const started = now();
      if (!Number.isSafeInteger(started) || started < 0) throw new Error();
      handoff = {started, last: started, paused: false};
      notify();
      if (generation !== turn || !active) return;
      let accepted: {accounts: string[]; token?: string};
      if (canWatch && authorizeAccounts) {
        // Android returns public accounts only, after its foreground round trip.
        authorizing = true;
        accepted = publicGrant(await authorizeAccounts());
      } else {
        if (!transact) throw new Error();
        const result = await transact(async wallet => {
          if (generation !== turn || !active || authorizing || kind !== 'connecting' ||
              !freshHandoff()) throw new Error();
          authorizing = true;
          return wallet.authorize({identity: {name: 'CLMMBands Beta'}, chain: 'solana:mainnet'});
        }, 'authorize');
        accepted = validate(result);
      }
      if (turn !== generation) return;
      if (!authorizing || !freshHandoff()) throw new Error();
      grant = mockOnly ? {accounts: accepted.accounts} : accepted;
      if (active) handoff = undefined;
      kind = 'select';
    } catch {
      if (turn !== generation) return;
      handoff = undefined;
      kind = 'denied';
    } finally {
      authorizing = false;
      walletPending = false;
      notify();
    }
  }

  // A watched address is a local selection. It has no wallet grant or token.
  function watch(owner: string, rendered: symbol) {
    if (!matches(rendered) || !active || !canWatch || walletPending) return false;
    clearSession();
    if (typeof owner === 'string' && isAddress(owner)) {
      selected = owner;
      kind = 'consent';
    }
    notify();
    return selected !== null;
  }

  function select(index: number, rendered: symbol) {
    if (!matches(rendered) || !active || !grant) return;
    clearRead();
    selected = Number.isSafeInteger(index) ? grant.accounts[index] ?? null : null;
    kind = selected && reader ? 'consent' : 'select';
    notify();
  }

  function consent(value: boolean, rendered: symbol) {
    if (!matches(rendered) || !active || !selected || !reader || consented === (value === true)) return;
    clearRead();
    consented = value === true;
    if (consented) reader.setOwner(selected);
    kind = consented ? 'ready' : 'consent';
    notify();
  }

  async function refresh(rendered: symbol) {
    if (!matches(rendered) || !reader || !active || !selected || !consented || busy()) return;
    const turn = ++generation;
    kind = 'reading';
    notify();
    if (generation !== turn) return;
    try {
      const result = await reader.read('manual');
      if (turn !== generation) return;
      kind = result.kind;
    } catch {
      if (turn !== generation) return;
      kind = 'failed';
    }
    notify();
  }

  async function disconnect() {
    if (kind === 'disconnecting') return;
    const token = active && grant?.token;
    clearSession();
    if (!token || !transact) return notify();
    const turn = generation;
    walletPending = true;
    kind = 'disconnecting';
    let requested = false;
    const receipt = Symbol();
    try {
      notify();
      if (turn !== generation || !active) return;
      const result = await transact(async wallet => {
        if (turn !== generation || !active || requested || kind !== 'disconnecting') throw new Error();
        requested = true;
        if (await wallet.deauthorize({auth_token: token}) === false) throw new Error();
        return receipt;
      }, 'deauthorize');
      if (turn !== generation) return;
      // A transaction can swallow a rejection or return before its callback.
      // Only a completed callback can supply this attempt's receipt.
      if (result !== receipt) throw new Error();
      kind = 'disconnected';
    } catch {
      if (turn !== generation) return;
      kind = 'unconfirmed';
    } finally {
      walletPending = false;
      notify();
    }
  }

  return {setActive, connect, watch, select, consent, refresh, accountChanged, disconnect, current, subscribe};
}
