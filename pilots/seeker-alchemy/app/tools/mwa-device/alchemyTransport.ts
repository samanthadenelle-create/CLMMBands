import {NativeModules, Platform} from 'react-native';
import {createArchiveRpc} from '../../src/monitor/archiveRpc';
import type {RpcCall} from '../../src/monitor/archiveSource';

type Bridge = {
  configure(): Promise<boolean>;
  clear(): void;
  post(id: number, body: string): Promise<{status: number; body: string}>;
  cancel(id: number): void;
};

function getBridge(): Bridge | undefined {
  return Platform.OS === 'android' ? NativeModules.ClmmAlchemyPilot : undefined;
}

let configured = false;
let denied = false;
let configuring = false;
let revision = 0;
let nextId = 1;

const request: RpcCall = createArchiveRpc(async (body, signal) => {
  const bridge = getBridge();
  if (!bridge || denied || !configured || signal.aborted || !Number.isSafeInteger(nextId)) {
    throw new Error('Pilot read unavailable');
  }
  const id = nextId++;
  const generation = revision;
  const cancel = () => bridge.cancel(id);
  signal.addEventListener('abort', cancel);
  try {
    if (signal.aborted) throw new Error('Pilot read cancelled');
    const response = await bridge.post(id, body);
    if (response.status === 401 || response.status === 403) {
      denied = true;
      configured = false;
      return {status: response.status, body: ''};
    }
    if (revision !== generation || signal.aborted) throw new Error('Pilot read cancelled');
    return response;
  } finally {
    signal.removeEventListener('abort', cancel);
  }
});

async function configure(): Promise<boolean> {
  const bridge = getBridge();
  if (!bridge || denied || configuring) return false;
  configuring = true;
  configured = false;
  const generation = ++revision;
  try {
    const accepted = await bridge.configure();
    if (generation !== revision || denied) return false;
    configured = accepted === true;
    return configured;
  } catch {
    return false;
  } finally {
    configuring = false;
  }
}

function clear(): void {
  revision++;
  configured = false;
  getBridge()?.clear();
}

const pilot = {configure, clear, request, blocked: () => denied};
export const getPilotTransport = () => pilot;
