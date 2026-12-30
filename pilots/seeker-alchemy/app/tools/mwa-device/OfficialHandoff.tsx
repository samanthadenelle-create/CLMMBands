import {useEffect, useReducer, useState} from 'react';
import {
  AppState, Platform, Pressable, ScrollView, StyleSheet, Text, TurboModuleRegistry, type TurboModule,
} from 'react-native';
import {SafeAreaView} from 'react-native-safe-area-context';
import {createForeground} from '../../src/monitor/foreground';
import {createOfficialTransact, type OfficialBridge} from './officialSession';

function lookupBridge() {
  try {
    const bridge = TurboModuleRegistry.get<OfficialBridge & TurboModule>('ClmmOfficialWallet');
    return typeof bridge?.authorizeMock === 'function' ? bridge : null;
  } catch {
    return null;
  }
}

function createSession() {
  const bridge = lookupBridge();
  const transact = createOfficialTransact(bridge);
  const app = createForeground({
    mockOnly: true, now: Date.now, budget: {reserve: () => false},
    async transact(callback, action) {
      if (!__DEV__ || Platform.OS !== 'android' || AppState.currentState !== 'active') throw new Error();
      return transact(callback, action);
    },
  });
  return {app, registered: bridge !== null};
}

// Preserve the controller and native operation lock across remounts.
type Session = ReturnType<typeof createSession>;
let session: Session | undefined;
function getSession() {
  return session ??= createSession();
}

function message(state: ReturnType<Session['app']['current']>) {
  if (!state.active) return 'Paused';
  if (state.kind === 'connecting') return 'Waiting for mock approval…';
  if (state.busy) return 'Closing the previous session…';
  if (state.kind === 'denied') return 'The mock wallet declined or was unavailable.';
  if (state.selected) return 'Mock account 1 selected for this session.';
  if (state.accounts.length) return 'Approved. Select the local placeholder.';
  return 'Open the official mock wallet to approve or decline.';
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
  const [{app, registered}] = useState(getSession);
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
      <Text accessibilityRole="header" style={s.title}>Official mock wallet</Text>
      <Text style={s.body}>{registered ? 'Bridge registered' : 'Bridge unavailable'}</Text>
      <Text style={s.body}>Approval creates one local placeholder account. Real wallets and RPC are disabled.</Text>
      {registered && <Text accessibilityLiveRegion="polite" style={s.notice}>{message(state)}</Text>}
      {state.accounts.length > 0 && <Action label="Mock account 1" selected={state.selected !== null}
        onPress={() => app.select(0, state.revision)}/>}
      {state.accounts.length || state.kind === 'connecting' ?
        <Action label={state.kind === 'connecting' ? 'Cancel connection' : 'Disconnect locally'}
          onPress={() => {
            if (state.revision === app.current().revision) void app.disconnect();
          }}/> :
        <Action label="Open official mock" disabled={!registered || !state.active || state.busy}
          onPress={() => app.connect(state.revision)}/>}
    </ScrollView>
  </SafeAreaView>;
}

export default function OfficialHandoff() {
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
