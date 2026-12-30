import {useEffect, useReducer, useRef, useState} from 'react';
import {AppState, FlatList, NativeModules, Pressable, StyleSheet, Text, TextInput, View} from 'react-native';
import {SafeAreaView} from 'react-native-safe-area-context';
import {createForeground} from '../../src/monitor/foreground';
import {createBudget} from '../../src/monitor/seekerReader';
import {getPilotTransport} from './alchemyTransport';
import {installPilotDigest} from './pilotDigest';

function createPilot() {
  installPilotDigest(globalThis);
  const transport = getPilotTransport();
  const controller = createForeground({
    watchOnly: true,
    authorizeAccounts: async () => {
      const bridge = NativeModules.ClmmPilotWallet;
      if (typeof bridge?.authorizeAccounts !== 'function') throw new Error('Wallet approval unavailable');
      return await bridge.authorizeAccounts();
    },
    request: transport.request, now: Date.now,
    budget: createBudget({now: Date.now, limit: 60, windowMs: 60_000}),
  });
  return {transport, controller};
}

// Keep the physical request budget, denial state and slot floors across remounts.
let session: ReturnType<typeof createPilot> | undefined;
const getSession = () => session ??= createPilot();

type State = ReturnType<ReturnType<typeof getSession>['controller']['current']>;
const readStatus: Partial<Record<State['kind'], string>> = {
  consent: 'Review access for this account.',
  ready: 'Ready to refresh.',
  reading: 'Reading positions and pools at one finalized slot…',
  busy: 'The previous refresh is still closing.',
  stale: 'The snapshot expired. Refresh to check this account again.',
  unknown: 'The snapshot was incomplete. Positions are unavailable.',
  failed: 'Refresh failed. Verify Alchemy archive access and the session token.',
  budget: 'The request limit was reached. Wait a minute before refreshing.',
};

function Action({title, disabled, onPress}: {title: string; disabled?: boolean; onPress(): void}) {
  return <Pressable accessibilityRole="button" accessibilityState={{disabled: !!disabled}}
    onPress={onPress} disabled={disabled}
    style={({pressed}) => [styles.action, (disabled || pressed) && styles.dim]}>
    <Text style={styles.actionLabel}>{title}</Text>
  </Pressable>;
}

export default function AlchemyPilot() {
  const [{transport, controller}] = useState(getSession);
  const [, render] = useReducer(n => n + 1, 0);
  const [draft, setDraft] = useState('');
  const [inputError, setInputError] = useState(false);
  const [credential, setCredential] = useState<'empty' | 'entering' | 'loaded' | 'unavailable'>('empty');
  const prompt = useRef<symbol | null>(null);
  useEffect(() => {
    const unsubscribe = controller.subscribe(render);
    function update(active: boolean) {
      controller.setActive(active);
      if (!active) {
        prompt.current = null;
        transport.clear();
        setCredential('empty');
        setInputError(false);
        setDraft('');
      }
    }
    const listener = AppState.addEventListener('change', state => update(state === 'active'));
    update(AppState.currentState === 'active');
    return () => {
      listener.remove();
      unsubscribe();
      prompt.current = null;
      // Unmount ends the session, including an MWA handoff awaiting its return.
      controller.accountChanged();
      controller.setActive(false);
      transport.clear();
    };
  }, [controller, transport]);

  const state = controller.current();
  const blocked = transport.blocked();
  const canAct = () => AppState.currentState === 'active' && controller.current().active &&
    controller.current().revision === state.revision;

  async function configure(replace: boolean) {
    if (!canAct() || !state.selected || state.busy || transport.blocked() || prompt.current ||
        replace !== (credential === 'loaded')) return;
    if (replace) {
      // A fresh selection revision invalidates earlier consent and refresh taps,
      // even when the old token had been loaded but consent had not been given.
      if (state.accounts.length) controller.select(state.accounts.indexOf(state.selected), state.revision);
      else if (!controller.watch(state.selected, state.revision)) return;
      clearCredential();
    }
    const selected = controller.current();
    if (!selected.active || selected.selected !== state.selected || selected.consented || selected.busy) return;
    const ticket = Symbol();
    prompt.current = ticket;
    setCredential('entering');
    let loaded = false;
    try {
      loaded = await transport.configure();
    } catch {
      // The native dialog may close when the host loses its activity.
    }
    if (prompt.current !== ticket) return;
    prompt.current = null;
    if (AppState.currentState !== 'active' || controller.current().revision !== selected.revision || transport.blocked()) {
      transport.clear();
      loaded = false;
    }
    setCredential(loaded ? 'loaded' : 'unavailable');
  }

  function clearCredential() {
    prompt.current = null;
    transport.clear();
    setCredential('empty');
  }

  function end() {
    if (!canAct()) return;
    controller.accountChanged();
    clearCredential();
    setDraft('');
    setInputError(false);
  }

  const header = <View style={styles.group}>
    <Text accessibilityRole="header" style={styles.title}>Orca positions</Text>
    <Text style={styles.body}>Seeker private pilot · Solana mainnet</Text>
    <View style={styles.card}>
      <Text style={styles.heading}>Monitored account</Text>
      {state.accounts.length > 0 ? <>
        <Text style={styles.body}>Choose a public account approved by your wallet.</Text>
        {state.accounts.map((account, index) => <Action key={account}
          title={state.selected === account ? 'Selected · ' + account : account}
          onPress={() => {
            if (!canAct() || state.selected === account) return;
            clearCredential();
            controller.select(index, state.revision);
          }}/>)}
        <Action title="Disconnect wallet" onPress={end}/>
        <Text style={styles.body}>Disconnect clears the local session. To revoke wallet access, use your wallet’s settings.</Text>
      </> : state.selected ? <>
        <Text style={styles.body}>Public test account</Text>
        <Text selectable style={styles.address}>{state.selected}</Text>
        <Action title="Change account" onPress={end}/>
      </> : <>
        <Text style={styles.body}>Connect to choose an account from your Solana wallet, or enter a designated test address below.</Text>
        <Action title={state.kind === 'connecting' ? 'Waiting for wallet…' : 'Connect wallet'}
          disabled={!state.active || state.busy} onPress={() => {if (canAct()) void controller.connect(state.revision);}}/>
        {state.kind === 'connecting' && <Action title="Cancel connection" onPress={end}/>}
        {state.kind === 'denied' && <Text accessibilityLiveRegion="polite" style={styles.notice}>
          Wallet approval was canceled or unavailable.
        </Text>}
        <TextInput accessibilityLabel="Public test account address" placeholder="Solana test account address"
          value={draft} onChangeText={text => {setDraft(text); setInputError(false);}} editable={!state.busy}
          autoCorrect={false} spellCheck={false} autoCapitalize="none" autoComplete="off"
          importantForAutofill="no" style={styles.input} placeholderTextColor="#879fa6"/>
        {inputError && <Text accessibilityLiveRegion="polite" style={styles.notice}>Enter a valid Solana public address.</Text>}
        <Action title="Select test account" disabled={!state.active || !draft || state.busy} onPress={() => {
          if (!canAct()) return;
          const selected = controller.watch(draft.trim(), state.revision);
          setInputError(!selected);
          if (selected) setDraft('');
        }}/>
      </>}
    </View>
    {state.selected && <View style={styles.card}>
      <Text style={styles.heading}>Alchemy session</Text>
      {blocked ? <Text accessibilityLiveRegion="polite" style={styles.notice}>
        Alchemy denied access. Refresh is locked for this run. Check the pilot project’s permissions.
      </Text> : credential === 'loaded'
        ? <>
          <Text style={styles.body}>Pilot token loaded for this foreground session.</Text>
          <Action title="Replace pilot token" disabled={!state.active || state.busy}
            onPress={() => {void configure(true);}}/>
        </>
        : <>
          <Text style={styles.body}>Enter the short-lived token issued for the private pilot.</Text>
          {credential === 'unavailable' && <Text accessibilityLiveRegion="polite" style={styles.notice}>
            Token entry was canceled or the token was unavailable.
          </Text>}
          <Action title={credential === 'entering' ? 'Waiting for token…' : 'Enter pilot token'}
            disabled={!state.active || state.busy || credential === 'entering'} onPress={() => {void configure(false);}}/>
        </>}
    </View>}
    {state.selected && credential === 'loaded' && <View style={styles.card}>
      <Text style={styles.heading}>Read permission</Text>
      <Text style={styles.body}>Refresh sends the selected address and related token, position and pool
        addresses to Alchemy. Alchemy sees your IP address and may retain request data.
        Usage is billed to the pilot project.</Text>
      <Action title={state.consented ? 'Withdraw permission' : 'Allow Alchemy for this account'}
        disabled={blocked && !state.consented}
        onPress={() => {if (canAct()) controller.consent(!state.consented, state.revision);}}/>
      <Action title="Refresh positions" disabled={!state.active || !state.consented || state.busy || blocked}
        onPress={() => {if (canAct()) void controller.refresh(state.revision);}}/>
      {!blocked && readStatus[state.kind] && <Text accessibilityLiveRegion="polite" style={styles.notice}>
        {readStatus[state.kind]}
      </Text>}
    </View>}
    {state.kind === 'complete' && <View style={styles.card}>
      <Text accessibilityRole="header" accessibilityLiveRegion="polite" style={styles.heading}>
        {state.rows.length} Orca {state.rows.length === 1 ? 'position' : 'positions'}
      </Text>
      <Text style={styles.body}>Finalized slot {state.slot} · {new Date(state.observedAt).toLocaleTimeString()}</Text>
      {!state.rows.length && <Text style={styles.body}>No positions found in Orca’s default mainnet deployment.</Text>}
    </View>}
  </View>;
  return <SafeAreaView style={styles.screen}>
    <FlatList keyboardShouldPersistTaps="handled" contentContainerStyle={styles.page}
      ListHeaderComponent={header} data={state.rows} keyExtractor={row => row.address}
      renderItem={({item}) => <View style={styles.card}>
        <Text style={styles.heading}>{item.state} · Tick {item.tick}</Text>
        <Text style={styles.body}>Range [{item.lowerTick}, {item.upperTick}) · Liquidity {item.liquidity}</Text>
        <Text selectable style={styles.address}>Position {item.address}</Text>
        <Text selectable style={styles.address}>Pool {item.pool}</Text>
      </View>}/>
  </SafeAreaView>;
}

const styles = StyleSheet.create({
  screen: {flex: 1, backgroundColor: '#021015'},
  page: {padding: 18, gap: 12},
  group: {gap: 12},
  card: {padding: 16, gap: 10, borderRadius: 12, backgroundColor: '#092127'},
  title: {fontSize: 29, fontWeight: '800', color: '#edf9fa'},
  heading: {fontSize: 18, fontWeight: '700', color: '#edf9fa'},
  body: {fontSize: 15, lineHeight: 22, color: '#b9ced1'},
  address: {fontFamily: 'monospace', color: '#b9ced1'},
  notice: {color: '#ffcd82', lineHeight: 22},
  input: {padding: 12, fontFamily: 'monospace', color: '#edf9fa', borderWidth: 1, borderColor: '#597278', borderRadius: 8},
  action: {minHeight: 48, justifyContent: 'center', borderRadius: 8, borderWidth: 1, borderColor: '#358082', padding: 10},
  actionLabel: {fontWeight: '700', fontSize: 16, textAlign: 'center', color: '#6ce4db'},
  dim: {opacity: 0.52},
});
