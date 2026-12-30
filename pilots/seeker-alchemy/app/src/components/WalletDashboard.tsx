import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { connectAndVerify, disconnectWallet, watchWallet, type WalletIdentity } from '../services/wallet';
import { DEFAULT_RPC, fetchPositions, PositionReadError, type PositionSnapshot } from '../services/positions';

const short = (value: string) => `${value.slice(0, 6)}…${value.slice(-6)}`;
function walletErrorMessage(cause: unknown): string {
  const message = cause instanceof Error ? cause.message : 'Wallet connection was declined.';
  return message.includes('extensions is not supported in Owl') ? `${message} Open http://localhost:8081 in Google Chrome with Jupiter Wallet Extension enabled, then connect there.` : message;
}
export default function WalletDashboard() {
  const [identity, setIdentity] = useState<WalletIdentity | null>(null);
  const [snapshot, setSnapshot] = useState<PositionSnapshot | null>(null);
  const [rpc, setRpc] = useState(DEFAULT_RPC);
  const [watchAddress, setWatchAddress] = useState('');
  const [phase, setPhase] = useState<'idle' | 'connecting' | 'loading'>('idle');
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  const generation = useRef(0);
  const clear = useCallback(() => { generation.current++; request.current?.abort(); setIdentity(null); setSnapshot(null); setPhase('idle'); }, []);
  useEffect(() => { const unwatch = watchWallet(clear); const version = generation; const pending = request; return () => { unwatch(); version.current++; pending.current?.abort(); }; }, [clear]);
  useEffect(() => { if (!identity) return; const timer = setTimeout(clear, Math.max(0, identity.expiresAt - Date.now())); return () => clearTimeout(timer); }, [identity, clear]);
  const load = async (owner: string, current: number) => {
    request.current?.abort(); const controller = new AbortController(); request.current = controller;
    setPhase('loading'); setError(''); setSnapshot(null);
    try { const data = await fetchPositions(owner, rpc.trim(), controller.signal); if (generation.current === current && request.current === controller && !controller.signal.aborted) setSnapshot(data); }
    catch (cause) { if (generation.current === current && request.current === controller && !controller.signal.aborted) setError(cause instanceof PositionReadError ? `${cause.code} · ${cause.stage}\n${cause.message}` : cause instanceof Error ? cause.message : 'Position lookup failed.'); }
    finally { if (generation.current === current && request.current === controller && !controller.signal.aborted) setPhase('idle'); }
  };
  const connect = async () => {
    clear(); setError(''); setPhase('connecting'); const current = generation.current;
    try { const account = await connectAndVerify(); if (generation.current !== current) return; setIdentity(account); await load(account.address, current); }
    catch (cause) { if (generation.current === current) { setPhase('idle'); setError(walletErrorMessage(cause)); } }
  };
  const inspect = () => { clear(); setError(''); void load(watchAddress.trim(), generation.current); };
  const disconnect = async () => { clear(); try { await disconnectWallet(); } catch { /* Local session has already been cleared. */ } };
  const busy = phase !== 'idle';
  return <SafeAreaView style={styles.screen}><ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
    <View style={styles.header}><Text style={styles.brand}>CLMMBands</Text><View style={styles.badge}><Text style={styles.badgeText}>READ ONLY</Text></View></View>
    <Text style={styles.eyebrow}>ORCA · SOLANA MAINNET</Text><Text style={styles.title}>{'Your positions.\nA clearer view.'}</Text>
    <Text style={styles.intro}>Connect your wallet to verify ownership and read your current Orca positions.</Text>
    <View style={styles.card}><View style={styles.row}><Text style={styles.heading}>Wallet</Text><Text style={styles.status}>{identity ? 'Ownership verified' : 'Disconnected'}</Text></View>
      {identity ? <><Text selectable style={styles.address}>{identity.address}</Text><Text style={styles.note}>Personal-message proof verified in this browser session.</Text><View style={styles.actions}><Button title="Refresh positions" onPress={() => void load(identity.address, generation.current)} disabled={busy} /><Button title="Disconnect" onPress={() => void disconnect()} secondary /></View></> : <><Text style={styles.note}>Jupiter Wallet Extension in Chrome. Approve a connection and a personal message in your wallet.</Text><Button title={phase === 'connecting' ? 'Waiting for wallet…' : 'Connect Jupiter wallet'} onPress={() => void connect()} disabled={busy} /></>}
    </View>
    {Platform.OS !== 'web' && <Text style={styles.notice}>This build provides the mobile interface. Open the web prototype in Chrome with Jupiter Wallet Extension for the supported wallet connection.</Text>}
    {error ? <View style={styles.error}><Text accessibilityRole="alert" style={styles.errorText}>{error}</Text></View> : null}
    <View style={styles.row}><Text style={styles.section}>Current positions</Text>{snapshot && <Text style={styles.status}>{snapshot.rows.length} found</Text>}</View>
    {busy ? <View style={styles.empty}><ActivityIndicator color="#28ead5" /><Text style={styles.note}>{phase === 'connecting' ? 'Confirm the request in your wallet.' : 'Reading position, bundle and pool accounts…'}</Text></View> : !snapshot ? <View style={styles.empty}><Text style={styles.emptyTitle}>Ready when you are</Text><Text style={styles.note}>Your balances and positions will appear after a successful read.</Text></View> : <>
      <Text style={styles.note}>{identity ? 'Connected wallet' : 'Public address lookup · ownership not verified'}</Text>
      {snapshot.rows.length === 0 ? <View style={styles.empty}><Text style={styles.emptyTitle}>No Orca positions found</Text><Text style={styles.note}>The completed lookup returned no positions in the covered Orca deployment.</Text></View> : snapshot.rows.map(position => <View key={position.address} style={styles.position}><View style={styles.row}><Text selectable style={styles.heading}>{short(position.address)}</Text><Text style={[styles.status, position.state === 'In range' && styles.inRange]}>{position.state}</Text></View><Text selectable style={styles.note}>Pool {short(position.pool)}</Text><View style={styles.row}><Text style={styles.note}>Tick range</Text><Text style={styles.value}>{position.lowerTick} → {position.upperTick}</Text></View><View style={styles.row}><Text style={styles.note}>Liquidity units</Text><Text selectable style={styles.value}>{position.liquidity}</Text></View><Text style={styles.note}>USD valuation unavailable until a price source is configured.</Text></View>)}
      <Text style={styles.source}>{snapshot.coverage}{'\n'}{snapshot.source} · observation slot {snapshot.observationSlot}{'\n'}Fetched {new Date(snapshot.observedAt).toLocaleString()}</Text>
    </>}
    <View style={styles.settings}><Text style={styles.heading}>Public address lookup</Text><Text style={styles.note}>Inspect a public wallet without connecting it.</Text><TextInput accessibilityLabel="Public Solana wallet address" style={styles.input} value={watchAddress} onChangeText={setWatchAddress} autoCapitalize="none" autoCorrect={false} placeholder="Solana public address" placeholderTextColor="#63827e" /><Button title="Look up positions" onPress={inspect} secondary disabled={busy || !watchAddress.trim()} />
      <Text style={styles.heading}>RPC source</Text><Text style={styles.note}>Use an HTTPS mainnet RPC endpoint that allows browser requests. This address is visible in the app.</Text><TextInput accessibilityLabel="Solana mainnet RPC URL" style={styles.input} value={rpc} onChangeText={setRpc} autoCapitalize="none" autoCorrect={false} placeholderTextColor="#63827e" /></View>
    <Text style={styles.footer}>Read-only prototype · No trading or transaction permissions</Text>
  </ScrollView></SafeAreaView>;
}
function Button({ title, onPress, disabled = false, secondary = false }: { title: string; onPress: () => void; disabled?: boolean; secondary?: boolean }) {
  return <Pressable accessibilityRole="button" accessibilityState={{ disabled }} onPress={onPress} disabled={disabled} style={({ pressed }) => [styles.button, secondary && styles.secondary, disabled && styles.disabled, pressed && styles.pressed]}><Text style={[styles.buttonText, secondary && styles.secondaryText]}>{title}</Text></Pressable>;
}
const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#061c20' }, content: { width: '100%', maxWidth: 640, alignSelf: 'center', padding: 24, gap: 18, paddingBottom: 48 },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 18 }, brand: { color: '#edfffb', fontWeight: '800', fontSize: 25 }, badge: { borderWidth: 1, borderColor: '#1b625c', paddingHorizontal: 9, paddingVertical: 5, borderRadius: 5 }, badgeText: { color: '#80c9bd', fontSize: 10, fontWeight: '700', letterSpacing: 1 },
  eyebrow: { color: '#64c9b9', fontSize: 11, letterSpacing: 1.4, fontWeight: '600' }, title: { color: '#edfffb', fontSize: 39, lineHeight: 44, fontWeight: '700', letterSpacing: -1.5 }, intro: { color: '#a3bdb7', fontSize: 16, lineHeight: 24, marginBottom: 8 },
  card: { backgroundColor: '#0a2b2f', padding: 20, borderRadius: 16, borderWidth: 1, borderColor: '#235a54', gap: 14 }, row: { flexDirection: 'row', justifyContent: 'space-between', gap: 12, alignItems: 'center' }, heading: { color: '#e4f6f1', fontSize: 16, fontWeight: '600' }, status: { color: '#8db0a7', fontSize: 12 }, inRange: { color: '#27e8a0' }, address: { color: '#9de6d4', fontSize: 13, lineHeight: 20 }, note: { color: '#9bb8af', fontSize: 13, lineHeight: 20 }, actions: { gap: 10 },
  button: { backgroundColor: '#2ce6c3', paddingVertical: 14, paddingHorizontal: 18, minHeight: 48, borderRadius: 9, alignItems: 'center' }, buttonText: { color: '#052d26', fontWeight: '700', fontSize: 15 }, secondary: { backgroundColor: '#123b3d', borderColor: '#2f655b', borderWidth: 1 }, secondaryText: { color: '#c5e8de' }, disabled: { opacity: 0.45 }, pressed: { opacity: 0.75 },
  section: { color: '#effbf5', fontSize: 21, fontWeight: '600' }, empty: { borderWidth: 1, borderStyle: 'dashed', borderColor: '#2b4947', padding: 28, borderRadius: 12, alignItems: 'center', gap: 10 }, emptyTitle: { color: '#d4e8e1', fontSize: 17, fontWeight: '500' }, position: { backgroundColor: '#0a282c', padding: 18, borderRadius: 12, gap: 12 }, value: { color: '#cce9df', fontSize: 13 }, source: { color: '#73978d', fontSize: 11, lineHeight: 18 }, settings: { marginTop: 12, gap: 12, borderTopWidth: 1, borderTopColor: '#1b3b39', paddingTop: 24 }, input: { backgroundColor: '#082427', color: '#dceee8', padding: 13, minHeight: 48, borderWidth: 1, borderColor: '#28534d', borderRadius: 7, fontSize: 13 }, footer: { color: '#668f83', textAlign: 'center', fontSize: 11, marginTop: 12 }, error: { backgroundColor: '#3a2327', padding: 14, borderRadius: 9 }, errorText: { color: '#ffb6b9', lineHeight: 20, fontSize: 13 }, notice: { color: '#d2b989', fontSize: 13, lineHeight: 20 },
});
