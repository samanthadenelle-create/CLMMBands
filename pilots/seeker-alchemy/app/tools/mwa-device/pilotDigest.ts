import {sha256} from '@noble/hashes/sha2.js';

type DigestTarget = {crypto?: {subtle?: {digest?: unknown}}};

// Solana Kit's PDA helpers call WebCrypto for SHA-256. Some Hermes builds
// lack digest. Expose just the hash those helpers use in the pilot runtime.
export function installPilotDigest(target: DigestTarget) {
  if (typeof target.crypto?.subtle?.digest === 'function') return;
  const crypto = target.crypto ?? (target.crypto = {});
  const subtle = crypto.subtle ?? (crypto.subtle = {});
  subtle.digest = async (algorithm: string | {name: string}, data: ArrayBuffer | ArrayBufferView) => {
    const name = typeof algorithm === 'string' ? algorithm : algorithm.name;
    if (name.toUpperCase() !== 'SHA-256') throw new Error('Unsupported digest');
    const bytes = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data);
    return sha256(bytes).buffer;
  };
}
