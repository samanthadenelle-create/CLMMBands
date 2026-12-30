import type { Session } from './model';

// The only wallet operations this adapter accepts. No RPC or signing requests.
export interface Authorization {
  authorize(args:{identity:{name:string};chain:'solana:devnet'}):Promise<{auth_token:string;accounts:readonly {address:string}[]}>;
  deauthorize(args:{auth_token:string}):Promise<unknown>;
}
export type Transact = <T>(callback:(wallet:Authorization)=>Promise<T>)=>Promise<T>;
export function testWalletSession(transact:Transact):Session {
  let token: string | undefined;
  let connecting: Promise<void> | undefined;
  let disconnecting: Promise<void> | undefined;

  async function authorize() {
    try {
      token = await transact(async wallet => {
        const result = await wallet.authorize({
          identity: {name:'CLMMBands Beta'}, chain:'solana:devnet',
        });
        const address = Array.isArray(result?.accounts) && result.accounts[0]?.address;
        if (typeof address !== 'string' || !address.trim() ||
            typeof result.auth_token !== 'string' || !result.auth_token.trim()) {
          throw new Error('Missing authorization');
        }
        // Keep the account inside this callback. The monitor only gets session status.
        return result.auth_token;
      });
    } catch {
      throw new Error('Wallet authorization unavailable.');
    }
  }

  async function revoke() {
    // If disconnect was requested while the wallet was open, revoke a late grant.
    if (connecting) await connecting.catch(() => undefined);
    const previous = token;
    token = undefined;
    if (!previous) return;
    try {
      await transact(wallet => wallet.deauthorize({auth_token:previous}));
    } catch {
      throw new Error('Local session cleared. Wallet revocation unconfirmed.');
    }
  }

  return {
    connect() {
      if (disconnecting) return Promise.reject(new Error('Wallet disconnect in progress.'));
      if (token) return Promise.resolve();
      return connecting ??= authorize().finally(() => { connecting = undefined; });
    },
    disconnect() {
      return disconnecting ??= revoke().finally(() => { disconnecting = undefined; });
    },
  };
}
