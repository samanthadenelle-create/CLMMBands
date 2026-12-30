// Keep the optional Kit 8 import in this private dependency scope.
// The existing web reader resolves Kit 5 from the app root.
import { transact } from '@solana-mobile/mobile-wallet-adapter-protocol-kit';
import { testWalletSession } from '../../src/monitor/session';

// The SDK declares Promise<TReturn> even for async callbacks. Await the
// flattened result and expose only the two session operations to the monitor.
export const connection = testWalletSession(async callback =>
  await transact(wallet => callback({
    authorize: args => wallet.authorize(args),
    deauthorize: args => wallet.deauthorize(args),
  }))
);
