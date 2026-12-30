export type WalletIdentity = { address: string; verifiedAt: string; expiresAt: number };
export async function connectAndVerify(): Promise<WalletIdentity> {
  throw new Error('Open this prototype in Chrome with Jupiter Wallet Extension installed. Native wallet integration is pending device selection.');
}
export async function disconnectWallet(): Promise<void> {}
export function watchWallet(_clear: () => void): () => void { return () => {}; }
