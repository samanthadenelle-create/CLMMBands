import type { RpcCall } from './archiveSource';

type Post = (body: string, signal: AbortSignal) => Promise<{ status: number; body: string }>;

const allowed = new Set([
  'getGenesisHash', 'getSlot', 'getBlockTime', 'getTokenAccountsByOwnerAtSlot', 'getAccountInfo',
]);
const maxChars = 8 * 1024 * 1024;

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Archive request failed');
}

// No transport is bound here. A future transport must enforce wire limits, TLS,
// authentication, redirect refusal, log scrubbing and response media type.
export function createArchiveRpc(post: Post): RpcCall {
  let denied = false;
  let nextId = 1;

  return async (method, params, signal) => {
    try {
      check(!denied && !signal.aborted && allowed.has(method) && Array.isArray(params));
      check(Number.isSafeInteger(nextId));
      const id = nextId++;
      const body = JSON.stringify({ jsonrpc: '2.0', id, method, params }, (_, value: unknown) => {
        // Refuse values that JSON.stringify would silently omit or turn into null.
        check(value === null || typeof value === 'string' || typeof value === 'boolean' ||
          typeof value === 'object' || (typeof value === 'number' && Number.isFinite(value)));
        return value;
      });
      check(body.length <= maxChars && !denied && !signal.aborted);
      const response = await post(body, signal);
      // Even if cancellation wins the read, a denial ends access on this instance.
      const status = response.status;
      if (status === 401 || status === 403) denied = true;
      check(!signal.aborted && !denied && status === 200);
      const raw = response.body;
      check(typeof raw === 'string' && raw.length <= maxChars);
      const envelope: Record<string, unknown> = JSON.parse(raw);
      check(envelope !== null && typeof envelope === 'object' && !Array.isArray(envelope));
      check(envelope.jsonrpc === '2.0' && envelope.id === id);
      check(Object.prototype.hasOwnProperty.call(envelope, 'result') && !('error' in envelope));
      return envelope.result;
    } catch {
      // Neither provider messages nor request data belong in visible failures.
      throw new Error('Archive request failed');
    }
  };
}
