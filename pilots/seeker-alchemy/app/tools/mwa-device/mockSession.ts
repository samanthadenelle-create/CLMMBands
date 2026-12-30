import type {Transact} from '../../src/monitor/foreground';

export type MockBridge = {
  startSession(config: null): Promise<unknown>;
  invoke(method: 'authorize', params: {
    chain: 'solana:mainnet'; identity: {name: 'CLMMBands Beta'};
  }): Promise<unknown>;
  endSession(): Promise<unknown>;
};

const addresses = [
  'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=',
  'AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI=',
];

function unavailable(): never {
  throw new Error('Mock wallet unavailable.');
}

function exact(value: unknown, ...keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Reflect.ownKeys(value).length === keys.length &&
    keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
}

function approved(reply: unknown) {
  if (!exact(reply, 'auth_token', 'accounts') || reply.auth_token !== 'mock-only') unavailable();
  const accounts = reply.accounts;
  if (!Array.isArray(accounts) || accounts.length !== addresses.length ||
      Reflect.ownKeys(accounts).length !== addresses.length + 1) unavailable();
  for (const [index, address] of addresses.entries()) {
    const account: unknown = accounts[index];
    if (!exact(account, 'address') || account.address !== address) unavailable();
  }
  // Never forward native objects or arbitrary strings across this boundary.
  return {auth_token: 'mock-only', accounts: addresses.map(address => ({address}))};
}

export function createMockTransact(bridge: MockBridge | null | undefined): Transact {
  let pending = false;
  return async (callback, action) => {
    if (pending || action !== 'authorize') unavailable();
    pending = true;
    try {
      if (!bridge || typeof bridge.startSession !== 'function' ||
          typeof bridge.invoke !== 'function' || typeof bridge.endSession !== 'function') unavailable();
      // Preparation opens no Activity. The controller checks its tap revision,
      // app state and deadline again before calling authorize.
      const session = await bridge.startSession(null);
      let open = true;
      let completed = false;
      try {
        if (!exact(session, 'protocol_version') || session.protocol_version !== 'v1') unavailable();
        const result = await callback({
          async authorize(args) {
            if (!open) unavailable();
            open = false;
            try {
              if (!exact(args, 'chain', 'identity') || args.chain !== 'solana:mainnet' ||
                  !exact(args.identity, 'name') || args.identity.name !== 'CLMMBands Beta') unavailable();
              const grant = approved(await bridge.invoke('authorize', {
                chain: 'solana:mainnet', identity: {name: 'CLMMBands Beta'},
              }));
              completed = true;
              return grant;
            } catch {
              unavailable();
            }
          },
          async deauthorize() { unavailable(); },
        });
        if (!completed) unavailable();
        return result;
      } finally {
        open = false;
        if (await bridge.endSession() !== true) unavailable();
      }
    } catch {
      unavailable();
    } finally {
      pending = false;
    }
  };
}
