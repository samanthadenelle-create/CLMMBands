import {useEffect, useReducer, useState} from 'react';
import {
  AppState, Platform, Pressable, ScrollView, StyleSheet, Text, TurboModuleRegistry, type TurboModule,
} from 'react-native';
import {SafeAreaView} from 'react-native-safe-area-context';
import {createForeground, type Transact} from '../../src/monitor/foreground';
import {createMockTransact, type MockBridge} from './mockSession';

// Resolve only the private bridge, and only on a visible tap. A missing
// registration must leave this screen unable to open any wallet.
const transact: Transact = async (callback, action) => {
  if (!__DEV__ || Platform.OS !== 'android' || AppState.currentState !== 'active' ||
      action !== 'authorize') throw new Error();
  const bridge = TurboModuleRegistry.get<MockBridge & TurboModule>('ClmmMockWallet');
  return createMockTransact(bridge)(callback, action);
};

type Controller = ReturnType<typeof createForeground>;
let controller: Controller | undefined;
function getController() {
  // Keep the pending operation lock through remounts. No reads are allowed.
  return controller ??= createForeground({
    mockOnly: true, transact, now: Date.now, budget: {reserve: () => false},
  });
}

function message(state: ReturnType<Controller['current']>) {
  if (!state.active) return 'Paused';
  if (state.kind === 'connecting') return 'Waiting for mock approval…';
  if (state.busy) return 'Closing the previous session…';
  if (state.kind === 'denied') return 'The mock wallet declined or was unavailable.';
  if (state.selected) return 'Account selected for this session only.';
  if (state.accounts.length) return 'Choose a synthetic account.';
  return 'Open the mock wallet to approve or decline a test connection.';
}

function Action({label, onPress, disabled = false, selected}: {
  label: string; onPress: () => void; disabled?: boolean; selected?: boolean;
}) {
  return <Pressable accessibilityRole="button" accessibilityState={{disabled, selected}}
    disabled={disabled} onPress={onPress}
    style={({pressed}) => [s.action, selected && s.selected, (pressed || disabled) && s.dim]}>
    <Text style={s.label}>{label}</Text>
  </Pressable>;
}

function Panel() {
  const [app] = useState(getController);
  const [, render] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    const unsubscribe = app.subscribe(render);
    let focused = true;
    const change = AppState.addEventListener('change', next => app.setActive(focused && next === 'active'));
    const blur = AppState.addEventListener('blur', () => {
      focused = false;
      app.setActive(false);
    });
    const focus = AppState.addEventListener('focus', () => {
      focused = true;
      app.setActive(AppState.currentState === 'active');
    });
    app.setActive(AppState.currentState === 'active');
    return () => {
      change.remove();
      blur.remove();
      focus.remove();
      unsubscribe();
      app.setActive(false);
      app.accountChanged();
    };
  }, [app]);

  const state = app.current();
  return <SafeAreaView style={s.screen}>
    <ScrollView contentContainerStyle={s.page}>
      <Text style={s.eyebrow}>CLMM BANDS   /   ANDROID DEV</Text>
      <Text accessibilityRole="header" style={s.title}>Offline mock wallet</Text>
      <Text style={s.body}>Synthetic accounts only. Real wallets and RPC are disabled.</Text>
      <Text accessibilityLiveRegion="polite" style={s.notice}>{message(state)}</Text>
      {state.accounts.map((account, index) => <Action key={account}
        label={(state.selected === account ? 'Selected · ' : '') + 'Mock account ' + (index + 1)}
        selected={state.selected === account} onPress={() => app.select(index, state.revision)}/>)}
      {state.accounts.length || state.kind === 'connecting' ?
        <Action label={state.kind === 'connecting' ? 'Cancel connection' : 'Disconnect locally'}
          onPress={() => {
            if (state.revision === app.current().revision) void app.disconnect();
          }}/> :
        <Action label="Open mock wallet" disabled={!state.active || state.busy}
          onPress={() => app.connect(state.revision)}/>}
    </ScrollView>
  </SafeAreaView>;
}

export default function MockHandoff() {
  return __DEV__ && Platform.OS === 'android' ? <Panel/> : null;
}

const s = StyleSheet.create({
  screen: {flex: 1, backgroundColor: '#021015'},
  page: {padding: 20, gap: 14},
  eyebrow: {fontSize: 12, color: '#29f4e1', fontWeight: '800', letterSpacing: 1.5},
  title: {color: '#f3fffe', fontSize: 32, fontWeight: '800'},
  body: {color: '#aec9cd', fontSize: 15, lineHeight: 22},
  notice: {color: '#ffce85', fontSize: 16, lineHeight: 22},
  action: {borderWidth: 1, borderColor: '#23656b', borderRadius: 10, padding: 12,
    justifyContent: 'center', minHeight: 48},
  label: {color: '#29f4e1', textAlign: 'center', fontSize: 16, fontWeight: '700'},
  selected: {borderColor: '#29f4e1', backgroundColor: '#0e3438'},
  dim: {opacity: 0.6},
});
