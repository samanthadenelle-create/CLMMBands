import type {Transact} from '../../src/monitor/foreground';

export type OfficialBridge = {authorizeMock(): Promise<unknown>};

function unavailable() {
  return new Error('Official mock unavailable.');
}

function exact(value: unknown, ...keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Reflect.ownKeys(value).length === keys.length &&
    keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
}

async function approve(bridge: OfficialBridge, args: unknown) {
  try {
    // These constants identify the existing controller call. Neither is
    // forwarded to Android. Native code independently fixes the test chain.
    if (!exact(args, 'chain', 'identity') || args.chain !== 'solana:mainnet' ||
        !exact(args.identity, 'name') || args.identity.name !== 'CLMMBands Beta') throw unavailable();
    if (await bridge.authorizeMock() !== true) throw unavailable();
    // Local controller fixture only. The placeholder is 32 bytes of 0x01.
    return {auth_token: 'mock-only', accounts: [{address: 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE='}]};
  } catch {
    throw unavailable();
  }
}

export function createOfficialTransact(bridge: OfficialBridge | null | undefined): Transact {
  let pending = false;
  return async (callback, action) => {
    if (pending || action !== 'authorize') throw unavailable();
    pending = true;
    let open = true;
    let approved = false;
    let settled: Promise<void> | undefined;
    try {
      if (!bridge || typeof bridge.authorizeMock !== 'function') throw unavailable();
      const result = callback({
        authorize(args) {
          if (!open) return Promise.reject(unavailable());
          open = false;
          const attempt = approve(bridge, args);
          settled = attempt.then(() => { approved = true; }, () => {});
          return attempt;
        },
        async deauthorize() { throw unavailable(); },
      });
      // The controller must launch directly on the foreground tap. A saved
      // callback cannot open the wallet later.
      open = false;
      const value = await result;
      if (!approved) throw unavailable();
      return value;
    } catch {
      throw unavailable();
    } finally {
      open = false;
      // A callback can throw while its native request is still in flight.
      if (settled) await settled;
      pending = false;
    }
  };
}
