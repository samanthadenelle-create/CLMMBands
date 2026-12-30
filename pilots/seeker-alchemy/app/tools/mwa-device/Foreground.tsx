import {useEffect, useReducer, useState} from 'react';
import {AppState, Platform, Pressable, ScrollView, StyleSheet, Text, View} from 'react-native';
import {SafeAreaView} from 'react-native-safe-area-context';
import {createForeground, type Transact} from '../../src/monitor/foreground';
import {createBudget} from '../../src/monitor/seekerReader';

// The installed Android bridge logs request parameters. Never launch it for
// revocation or pass a token to the SDK, even through an existing callback.
async function refuseRevocation(): Promise<never> {
  throw new Error('Remote revocation unavailable.');
}

// Only this private package resolves Kit 8. Loading the SDK checks for a
// native bridge, so defer even that check until an explicit wallet action.
export const transactMainnet: Transact = async (callback, action) => {
  if (!__DEV__ || Platform.OS !== 'android') throw new Error();
  if (action === 'deauthorize') return refuseRevocation();
  const {transact} = require('@solana-mobile/mobile-wallet-adapter-protocol-kit') as
    typeof import('@solana-mobile/mobile-wallet-adapter-protocol-kit');
  return await transact(wallet => callback({
    authorize: ({identity}) => wallet.authorize({identity: {name: identity.name}, chain: 'solana:mainnet'}),
    deauthorize: refuseRevocation,
  }));
};

type Controller = ReturnType<typeof createForeground>;
type State = ReturnType<Controller['current']>;
const status: Record<State['kind'], string> = {
  inactive: 'Paused while the app is in the background.',
  disabled: 'No provider configured. Wallet access and refresh are disabled.',
  disconnected: 'Connect a wallet to choose a mainnet account.',
  connecting: 'Waiting for wallet approval…',
  denied: 'Wallet authorization unavailable.',
  select: 'Choose an account to monitor.',
  consent: 'Review the provider details before allowing a read.',
  ready: 'Ready for a manual refresh.',
  reading: 'Checking positions at one finalized slot…',
  stale: 'This snapshot expired. Refresh to check again.',
  unknown: 'Could not verify a complete snapshot.',
  failed: 'Read unavailable. Try again later.',
  budget: 'Read limit reached. Try again later.',
  busy: 'The previous request is still closing.',
  complete: 'All reads used the same finalized slot.',
  disconnecting: 'Local session cleared.',
  unconfirmed: 'Local session cleared. Wallet revocation unconfirmed.',
};

function Action({label, onPress, disabled = false, selected}: {
  label: string; onPress: () => void; disabled?: boolean; selected?: boolean;
}) {
  return <Pressable accessibilityRole="button" accessibilityState={{disabled, selected}}
    disabled={disabled} onPress={onPress}
    style={({pressed}) => [s.action, selected && s.selected, pressed && s.pressed]}>
    <Text style={[s.actionText, disabled && s.body]}>{label}</Text>
  </Pressable>;
}

function Positions({state}: {state: Extract<State, {kind: 'complete'}>}) {
  return <View style={s.panel}>
    <Text style={s.heading}>Orca positions · {state.rows.length}</Text>
    <Text style={s.body}>Slot {state.slot} · {new Date(state.observedAt).toLocaleTimeString()}</Text>
    {state.rows.length === 0 && <Text style={s.body}>No positions in the default deployment.</Text>}
    {state.rows.map(row => <View key={row.address} style={s.position}>
      <Text style={s.heading}>{row.state} · Tick {row.tick}</Text>
      <Text style={s.body}>Lower {row.lowerTick} inclusive · Upper {row.upperTick} exclusive</Text>
      <Text style={s.body}>Liquidity units {row.liquidity}</Text>
      <Text style={s.address}>Position {row.address}</Text>
      <Text style={s.address}>Pool {row.pool}</Text>
    </View>)}
  </View>;
}

// A remount ends the session without replacing the request budget or the
// reader's slot floors during this JS lifetime.
let singleton: Controller | undefined;
export function getForegroundController(): Controller {
  // Intentionally no request binding. Neither wallet nor RPC can run in this build.
  return singleton ??= createForeground({
    transact: transactMainnet, now: Date.now,
    budget: createBudget({now: Date.now, limit: 60, windowMs: 60_000}),
  });
}

function Panel() {
  const [controller] = useState(getForegroundController);
  const [, render] = useReducer((version: number) => version + 1, 0);
  useEffect(() => {
    const unsubscribe = controller.subscribe(render);
    const change = AppState.addEventListener('change', next => controller.setActive(next === 'active'));
    controller.setActive(AppState.currentState === 'active');
    return () => {
      change.remove();
      unsubscribe();
      controller.setActive(false);
      controller.accountChanged();
    };
  }, [controller]);
  const state = controller.current();
  const disabled = !state.active || state.kind === 'disabled';
  return <SafeAreaView style={s.screen}>
    <ScrollView contentContainerStyle={s.page}>
      <Text style={s.eyebrow}>CLMM BANDS   /   ANDROID DEV</Text>
      <Text accessibilityRole="header" style={s.title}>Orca monitor</Text>
      <Text style={s.body}>Solana mainnet · Read only · Manual refresh</Text>
      <Text accessibilityLiveRegion="polite" style={s.notice}>{status[state.kind]}</Text>
      <View style={s.panel}>
        <Text style={s.heading}>Wallet account</Text>
        <Text style={s.body}>Disconnect clears this app’s session. You may also need to
          remove access in your wallet.</Text>
        {state.accounts.map((account, index) => <Action key={account}
          label={(account === state.selected ? 'Selected · ' : '') + account}
          selected={account === state.selected} onPress={() => controller.select(index, state.revision)}/>)}
        {state.accounts.length || state.kind === 'connecting' ?
          <Action label={state.kind === 'connecting' ? 'Cancel connection' : 'Disconnect'}
            onPress={controller.disconnect}/> :
          <Action label="Connect wallet" disabled={disabled || state.busy}
            onPress={() => controller.connect(state.revision)}/>}
      </View>
      <View style={s.panel}>
        <Text style={s.heading}>Read through Alchemy</Text>
        <Text style={s.body}>Each refresh shares the selected public address and related token,
          position and pool addresses with Alchemy. Alchemy can see your IP address and may
          log and retain these requests.</Text>
        <Action label={state.consented ? 'Withdraw permission' : 'Allow Alchemy for this account'}
          disabled={disabled || !state.selected}
          onPress={() => controller.consent(!state.consented, state.revision)}/>
        <Action label="Refresh positions" disabled={disabled || !state.consented || state.busy}
          onPress={() => controller.refresh(state.revision)}/>
      </View>
      {state.kind === 'complete' && <Positions state={state}/>}
    </ScrollView>
  </SafeAreaView>;
}

export default function Foreground() {
  return __DEV__ && Platform.OS === 'android' ? <Panel/> : null;
}

const s = StyleSheet.create({
  screen: {flex: 1, backgroundColor: '#021015'},
  page: {padding: 20, gap: 14},
  eyebrow: {fontSize: 12, color: '#29f4e1', fontWeight: '800', letterSpacing: 1.5},
  title: {color: '#f3fffe', fontSize: 32, fontWeight: '800'},
  heading: {color: '#f3fffe', fontSize: 18, fontWeight: '700'},
  notice: {color: '#ffce85', fontSize: 16, lineHeight: 22},
  body: {color: '#aec9cd', lineHeight: 22, fontSize: 15},
  address: {fontFamily: 'monospace', color: '#aec9cd', fontSize: 13},
  panel: {backgroundColor: '#05191e', padding: 16, borderRadius: 14, gap: 12},
  position: {borderTopWidth: 1, borderColor: '#17454a', paddingTop: 12, gap: 7},
  action: {borderWidth: 1, borderColor: '#23656b', borderRadius: 10, padding: 12,
    justifyContent: 'center', minHeight: 48},
  actionText: {color: '#29f4e1', textAlign: 'center', fontSize: 16, fontWeight: '700'},
  selected: {borderColor: '#29f4e1', backgroundColor: '#0e3438'},
  pressed: {opacity: 0.7},
});
