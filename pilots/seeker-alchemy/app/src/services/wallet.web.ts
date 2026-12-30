import { getWallets } from '@wallet-standard/app';
import type { Wallet, WalletAccount } from '@wallet-standard/base';
import { StandardConnect, StandardDisconnect, StandardEvents, type StandardConnectFeature, type StandardDisconnectFeature, type StandardEventsFeature } from '@wallet-standard/features';
import { SolanaSignMessage, type SolanaSignMessageFeature } from '@solana/wallet-standard-features';
import nacl from 'tweetnacl';
import bs58 from 'bs58';
import type { WalletIdentity } from './wallet';

type JupiterWallet = Wallet & { features: StandardConnectFeature & StandardEventsFeature & SolanaSignMessageFeature & Partial<StandardDisconnectFeature> };
let activeWallet: JupiterWallet | undefined;
let activeAddress: string | undefined;
let removeEvents: (() => void) | undefined;
const observers = new Set<() => void>();
function resetProof() {
  activeAddress = undefined;
  for (const observer of observers) observer();
}
function compatible(wallet: Wallet): wallet is JupiterWallet {
  return /jupiter/i.test(wallet.name) && StandardConnect in wallet.features && StandardEvents in wallet.features && SolanaSignMessage in wallet.features;
}
function accountFor(wallet: Wallet, accounts: readonly WalletAccount[]): WalletAccount {
  const account = accounts.find(item => item.chains.includes('solana:mainnet') && item.features.includes(SolanaSignMessage));
  if (!account) throw new Error(`${wallet.name} did not authorize a Solana mainnet account with message signing.`);
  return account;
}
function equalBytes(left: ArrayLike<number>, right: ArrayLike<number>): boolean {
  return left.length === right.length && Array.from(left).every((value, index) => value === right[index]);
}
export async function connectAndVerify(): Promise<WalletIdentity> {
  if (!window.isSecureContext) throw new Error('Wallet access requires HTTPS or localhost.');
  const wallet = getWallets().get().find(compatible);
  if (!wallet) throw new Error('Jupiter Wallet Extension was not discovered with Wallet Standard connect and message-signing support. Open this page in Chrome with Jupiter enabled, then reconnect.');
  removeEvents?.();
  activeAddress = undefined;
  activeWallet = wallet;
  removeEvents = wallet.features[StandardEvents].on('change', properties => {
    if (!activeAddress || !properties.accounts) return;
    const account = properties.accounts.find(item => item.chains.includes('solana:mainnet') && item.features.includes(SolanaSignMessage));
    if (account?.address !== activeAddress) resetProof();
  });
  const { accounts } = await wallet.features[StandardConnect].connect();
  const account = accountFor(wallet, accounts);
  const address = account.address;
  if (!equalBytes(bs58.decode(address), account.publicKey)) throw new Error('The wallet address and public key do not match.');
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(24)), byte => byte.toString(16).padStart(2, '0')).join('');
  const issuedAt = new Date();
  const expiresAt = issuedAt.getTime() + 15 * 60 * 1000;
  const message = `${location.host} wants you to sign in with your Solana account:\n${address}\n\nVerify wallet ownership to view your Orca positions. This message does not authorize transactions.\n\nURI: ${location.origin}\nVersion: 1\nChain ID: mainnet\nNonce: ${nonce}\nIssued At: ${issuedAt.toISOString()}\nExpiration Time: ${new Date(expiresAt).toISOString()}`;
  const bytes = new TextEncoder().encode(message);
  const results = await wallet.features[SolanaSignMessage].signMessage({ account, message: bytes });
  const result = results[0];
  if (Date.now() >= expiresAt || activeWallet !== wallet || accountFor(wallet, wallet.accounts).address !== address) throw new Error('Wallet changed or the ownership request expired. Reconnect to continue.');
  if (results.length !== 1 || !result || !equalBytes(result.signedMessage, bytes)) throw new Error('The wallet returned a different ownership message.');
  if (result.signatureType && result.signatureType !== 'ed25519') throw new Error('The wallet returned an unsupported signature type.');
  if (!nacl.sign.detached.verify(bytes, result.signature, Uint8Array.from(account.publicKey))) throw new Error('The wallet signature did not verify.');
  activeAddress = address;
  return { address, verifiedAt: new Date().toISOString(), expiresAt };
}
export async function disconnectWallet(): Promise<void> {
  const wallet = activeWallet;
  removeEvents?.(); removeEvents = undefined;
  activeWallet = undefined;
  resetProof();
  await wallet?.features[StandardDisconnect]?.disconnect();
}
export function watchWallet(clear: () => void): () => void {
  observers.add(clear);
  const registry = getWallets();
  const unregistered = registry.on('unregister', (...wallets) => {
    if (activeWallet && wallets.includes(activeWallet)) { activeWallet = undefined; resetProof(); }
  });
  return () => { observers.delete(clear); unregistered(); };
}
