import {useEffect, useMemo, useRef, useState, type ReactNode} from 'react';
import {
  AccessibilityInfo, AppState, Image, PanResponder, Platform, Pressable, ScrollView,
  StyleSheet, Text, useWindowDimensions, View,
} from 'react-native';
import {SafeAreaView} from 'react-native-safe-area-context';
import {frames} from '../monitor/frames';
import {manualCooldownSeconds, type Monitor, scenarios, tabs, usd} from '../monitor/viewModel';

type State = ReturnType<Monitor['get']>;
type Props = {vm: Monitor; state: State};
type Translate = Monitor['t'];
type Tab = State['tab'];
type Portfolio = Extract<State['portfolio'], {kind: 'bands'}>;
type Row = Portfolio['rows'][number];
type Bucket = Portfolio['metrics']['buckets'][number];
type Screen = {vm: Monitor; portfolio: Portfolio};

const ink = '#021015', paper = '#f3fffe', muted = '#aec9cd', aqua = '#29f4e1';
const green = '#45efae', orange = '#ffab72', unknown = '#bdd1dc', gold = '#ffce85';
const panel = '#05191e', line = '#17454a';
const status = {
  'In range': {color: green, name: 'state.inRange', count: 'band.inCount', icon: '✓'},
  'Out of range': {color: orange, name: 'state.outOfRange', count: 'band.outCount', icon: '↑'},
  'Unknown': {color: unknown, name: 'state.unknown', count: 'band.unknownCount', icon: '?'},
  'No liquidity': {color: '#c6baff', name: 'state.noLiquidity', count: 'band.inactiveCount', icon: '−'},
} as const;
const tabKeys = {
  Bands: 'tab.bands', Capital: 'tab.capital', Fees: 'tab.fees', Learn: 'tab.learn', Wallet: 'tab.wallet',
} as const;
const scenarioKeys = {
  Bands: 'scenario.bands', Empty: 'scenario.empty', Unavailable: 'scenario.unavailable', Disconnected: 'scenario.disconnected',
} as const;
const pct = (value: number): `${number}%` => `${value}%`;
const bandCount = (count: number, t: Translate) => t(count === 1 ? 'portfolio.countOne' : 'portfolio.count', {count});
const hidden = {accessibilityElementsHidden: true, importantForAccessibility: 'no-hide-descendants'} as const;

// Decorative fills only. The solid color also works on renderers without gradients.
function fill(start: string, end: string, angle = 110) {
  const gradient = `linear-gradient(${angle}deg, ${start}, ${end})`;
  return {backgroundColor: start, ...(Platform.OS === 'web'
    ? {backgroundImage: gradient} : {experimental_backgroundImage: gradient})};
}

function Icon({name, color = aqua}: {name: Tab; color?: string}) {
  const stroke = {borderColor: color, borderWidth: 1.8};
  return <View {...hidden} style={s.icon}>
    {name === 'Bands' && [5, 12, 8].map(x => <View key={x} style={[s.slider, {backgroundColor: color}]}>
      <View style={[s.knob, {left: x, backgroundColor: color}]}/>
    </View>)}
    {name === 'Capital' && <>
      <View style={[stroke, {width: 17, height: 17, borderRadius: 10}]}/>
      <View style={[s.quarter, stroke]}/>
    </>}
    {name === 'Fees' && [0, 1].map(i => <View key={i} style={[s.coins, stroke, i === 1 && s.foregroundCoin]}>
      <View style={[s.coinTop, stroke]}/>
    </View>)}
    {name === 'Learn' && <View style={s.book}>
      <View style={[s.leaf, stroke, {transform: [{skewY: '12deg'}]}]}/>
      <View style={[s.leaf, stroke, {transform: [{skewY: '-12deg'}]}]}/>
    </View>}
    {name === 'Wallet' && <View style={[s.wallet, stroke]}>
      <View style={[s.walletLip, stroke]}/><View style={[s.buckle, stroke]}/>
    </View>}
  </View>;
}

function Button({label, accessibilityLabel = label, action, secondary, disabled, selected, icon}: {
  label: string; accessibilityLabel?: string; action: () => void;
  secondary?: boolean; disabled?: boolean; selected?: boolean; icon?: ReactNode;
}) {
  return <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel}
    {...(Platform.OS === 'web' && selected !== undefined ? {'aria-pressed': selected} : {})}
    accessibilityState={{disabled, selected}} aria-disabled={disabled} disabled={disabled} onPress={action}
    style={({pressed}) => [s.button, (secondary || disabled) && s.secondary, disabled && s.disabled, pressed && s.pressed]}>
    <Text style={[s.buttonText, {color: disabled ? muted : secondary ? aqua : ink}]}>{label}</Text>
    {icon}
  </Pressable>;
}

// Metro can take longer than one frame to decode a JPEG. Keep the visible
// image mounted until its successor has loaded. Only two images are needed.
function AndroidWolfFrames() {
  const [index, setIndex] = useState(0);
  const ready = useRef(-1);
  useEffect(() => {
    const timer = setInterval(() => {
      const loaded = ready.current;
      setIndex(current => loaded === current + 1 ? loaded : current);
    }, 100);
    return () => clearInterval(timer);
  }, []);
  return <>{[index, index + 1].map(i =>
    <Image key={i} accessible={false} source={frames[i % frames.length]} fadeDuration={0}
      style={[s.wolf, i !== index && {opacity: 0}]}
      onLoad={i !== index ? () => { ready.current = i; } : undefined}/>
  )}</>;
}

function Wolf({on}: {on: boolean}) {
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    if (!on || Platform.OS === 'android') return;
    const start = Date.now();
    const id = setInterval(() => setFrame(Math.floor((Date.now() - start) / 100) % frames.length), 100);
    return () => clearInterval(id);
  }, [on]);
  return <View {...hidden} pointerEvents="none" style={[s.wolfClip, on && s.red]}>
    {Platform.OS === 'android' && on ? <AndroidWolfFrames/> :
      <Image accessible={false} source={frames[on ? frame : 0]} fadeDuration={0} style={s.wolf}/>}
    <View style={s.wolfFade}/>
  </View>;
}

function useReducedMotion() {
  const [reduced, setReduced] = useState(true);
  useEffect(() => {
    let pending = true;
    const subscription = AccessibilityInfo.addEventListener('reduceMotionChanged', value => {
      pending = false;
      setReduced(value);
    });
    AccessibilityInfo.isReduceMotionEnabled().then(value => {
      if (pending) setReduced(value);
    }).catch(() => { /* Stay still if the preference is unavailable. */ });
    return () => { pending = false; subscription?.remove(); };
  }, []);
  return reduced;
}

function Refresh({vm, state, reduced}: Props & {reduced: boolean}) {
  const {busy, cooldownSeconds: seconds} = state;
  const {t} = vm;
  const disabled = busy || seconds > 0;
  const action = t(busy ? 'header.refreshing' : 'refresh.action');
  const status = seconds > 0 ? t('refresh.wait', {seconds}) : t(busy ? 'refresh.pending' : 'refresh.ready');
  const spokenStatus = seconds > 0
    ? t(seconds === 1 ? 'refresh.waitSpokenOne' : 'refresh.waitSpoken', {seconds}) : status;
  const color = disabled ? muted : aqua;
  // Fill from twelve o'clock as the manual wait elapses. Reduced motion
  // keeps a steady rim while the numeric countdown remains available.
  const degrees = seconds > 0 && !reduced ? 360 * (1 - seconds / manualCooldownSeconds) : 0;
  const rim = !disabled ? aqua : reduced && seconds ? gold : line;
  return <Pressable accessibilityRole="button" disabled={disabled} onPress={vm.refresh}
    accessibilityLabel={t('refresh.accessible', {action, status: spokenStatus})}
    aria-busy={busy} aria-disabled={disabled} accessibilityState={{disabled, busy}}
    accessibilityLiveRegion="none" aria-live="off"
    style={({pressed}) => [s.refresh, pressed && s.pressed]}>
    <View {...hidden} style={[s.dial, {backgroundColor: rim}]}>
      {degrees > 0 && <Arc start={0} sweep={Math.min(180, degrees)} color={gold}/>}
      {degrees > 180 && <Arc start={180} sweep={degrees - 180} color={gold}/>}
      <View style={s.dialFace}>
        <View style={[s.refreshCurve, {borderColor: color, borderRightColor: 'transparent'}]}/>
        <View style={[s.refreshTip, {borderColor: color}]}/>
      </View>
    </View>
    <View style={[s.shrink, s.refreshText]}>
      <Text style={[s.label, {color}]}>{action}</Text>
      <Text style={[s.caption, seconds > 0 && s.gold]}>{status}</Text>
    </View>
  </Pressable>;
}

function Header({vm, state: v}: Props) {
  const {t} = vm;
  const reduced = useReducedMotion();
  const enabled = v.motion && !reduced;
  const time = !v.busy && v.portfolio.time;
  const motionLabel = t(reduced ? 'header.reduced' : 'header.motion');
  return <View style={s.header}>
    <Wolf on={enabled}/>
    <View style={[s.row, s.masthead]}>
      <View style={s.fit}>
        <Text style={s.brand}>{t('header.brand')}</Text>
        <Text style={[s.caption, s.accent]}>{t('header.readOnly')}</Text>
      </View>
      <Pressable accessibilityRole="switch" accessibilityLabel={motionLabel} disabled={reduced}
        aria-checked={enabled}
        accessibilityState={{checked: enabled, disabled: reduced}} onPress={vm.toggle}
        style={({pressed}) => [s.motion, pressed && s.pressed]}>
        <Text style={[s.caption, s.shrink, {color: reduced ? muted : paper}]}>{motionLabel}</Text>
        <View style={[s.switch, enabled && s.switched]}><View style={s.thumb}/></View>
      </Pressable>
    </View>
    <View style={[s.row, s.banner]}>
      <View style={[s.inline, s.sample]}>
        <View style={s.dot}/>
        <Text style={[s.caption, s.shrink]}>
          <Text style={s.gold}>{t('header.data')}</Text>{t('header.offline')}{time && t('header.time', {time})}
        </Text>
      </View>
      <Refresh vm={vm} state={v} reduced={reduced}/>
    </View>
    <View style={[s.shine, s.headerShine]}/>
  </View>;
}

function Navigation({vm, state}: Props) {
  return <View style={s.bottom}>
    <ScrollView style={s.navScroll} contentContainerStyle={s.nav} accessibilityRole="tablist">
      {tabs.map(tab => {
        const active = state.tab === tab;
        const label = vm.t(tabKeys[tab]);
        return <Pressable key={tab} accessibilityRole="tab" aria-selected={active} accessibilityState={{selected: active}}
          accessibilityLabel={label} onPress={() => vm.select(tab)}
          style={({pressed}) => [s.tab, pressed && s.pressed]}>
          {active && <View style={s.indicator}/>}
          <View style={[s.pill, active && s.pillActive]}><Icon name={tab} color={active ? aqua : muted}/></View>
          <Text style={[s.caption, s.center, active && s.accent]}>{label}</Text>
        </Pressable>;
      })}
    </ScrollView>
  </View>;
}

function Heading({title, aside}: {title: string; aside?: ReactNode}) {
  return <View style={[s.row, s.pageTitle]}>
    <Text accessibilityRole="header" style={s.title}>{title}</Text>
    {typeof aside === 'string' ? <Text style={s.label}>{aside}</Text> : aside}
  </View>;
}

function WalletBadge({vm, state}: Props) {
  const color = state.connected ? aqua : muted;
  const label = vm.t(state.connected ? 'wallet.session' : vm.walletAvailable ? 'wallet.off' : 'wallet.unavailable');
  return <View style={s.inline}>
    <Icon name="Wallet" color={color}/><Text style={[s.label, s.shrink, {color}]}>{label}</Text>
  </View>;
}

function Section({title, aside, icon}: {title: string; aside?: ReactNode; icon: ReactNode}) {
  return <View style={[s.row, s.section]}>
    <View style={s.inline}>
      {icon}<Text accessibilityRole="header" style={[s.subhead, s.shrink]}>{title}</Text>
    </View>
    {typeof aside === 'string' ? <Text style={s.caption}>{aside}</Text> : aside}
  </View>;
}

function Status({state, t, count, below}: {state: Row['state']; t: Translate; count?: number; below?: boolean}) {
  const info = status[state];
  return <View style={[s.inline, {gap: 5}]}>
    <View {...hidden} style={[s.stateIcon, {backgroundColor: info.color}]}>
      <Text style={s.glyph}>{below && state === 'Out of range' ? '↓' : info.icon}</Text>
    </View>
    <Text style={[s.label, s.shrink, {color: info.color}]}>
      {count === undefined ? t(info.name) : t(info.count, {count})}
    </Text>
  </View>;
}

function Venue({vm, state}: Props) {
  return <View style={s.venue}>
    <Button label={vm.t('portfolio.open')} action={vm.visit}/>
    {!!state.error && <Text accessibilityRole="alert" style={[s.note, s.gold]}>{state.error}</Text>}
    <Text style={[s.note, s.center]}>{vm.t('portfolio.adjust')}</Text>
  </View>;
}

// Each pool gets a fresh scale. Use a decimal grid with space around the
// extrema, including an outside price. Never infer status from this geometry.
function priceAxis(rows: Row[], price: number | null) {
  if (price === null) return null;
  let low = price, high = price;
  for (const row of rows) {
    if (row.percent === null) continue;
    low = Math.min(low, row.lower);
    high = Math.max(high, row.upper);
  }
  const target = (high - low) / 5;
  if (!(target > 0) || !Number.isFinite(target)) return null;
  const power = 10 ** Math.floor(Math.log10(target));
  const step = ([1, 2, 5, 10].find(m => m * power >= target) ?? 10) * power;
  const start = Math.floor(low / step - 0.1) * step;
  const end = Math.ceil(high / step + 0.1) * step;
  const count = Math.round((end - start) / step);
  if (!Number.isFinite(count) || count < 1 || count > 10) return null;
  const decimals = Math.max(0, Math.min(8, -Math.floor(Math.log10(step))));
  const labels = Array.from({length: count + 1}, (_, i) => (start + step * i).toFixed(decimals));
  const at = (n: number) => (n - start) / (end - start) * 100;
  return {labels, at, marker: at(price)};
}

function Track({start, end, color, marker}: {start: number; end: number; color: string; marker?: number}) {
  return <View style={s.track}>
    <View style={[s.interval, {left: pct(start), right: pct(100 - end), backgroundColor: color}]}>
      <View style={[s.endpoint, {left: -5, backgroundColor: color}]}/>
      <View style={[s.endpoint, {right: -5, backgroundColor: color}]}/>
    </View>
    {marker !== undefined && <View style={[s.marker, {left: pct(marker)}]}><View style={s.innerDot}/></View>}
  </View>;
}

function Grid({count}: {count: number}) {
  return <View style={[StyleSheet.absoluteFill, s.grid]}>
    {Array.from({length: count}, (_, i) => <View key={i} style={s.gridLine}/>)}
  </View>;
}

function PriceLabel({text, marker}: {text: string; marker: number}) {
  const [width, setWidth] = useState(0);
  const [label, setLabel] = useState(0);
  // Anchor the label to the same coordinate as the ruler, even after text
  // scaling. Keep it in normal vertical flow and clamp only at chart edges.
  const left = Math.max(0, Math.min(width - label, marker * width / 100 - label / 2));
  return <View onLayout={e => setWidth(e.nativeEvent.layout.width)}>
    {/* Keep the measured width independent of fractional Android pixel rounding
        at the destination. Moving the layout box can retrigger onLayout forever. */}
    <Text style={[s.priceTag, {transform: [{translateX: left}]}]} onLayout={e => setLabel(e.nativeEvent.layout.width)}>{text}</Text>
  </View>;
}

function Rails({rows, scale, t}: {rows: Row[]; scale: NonNullable<ReturnType<typeof priceAxis>>; t: Translate}) {
  const {labels, marker, at} = scale;
  const {fontScale, width} = useWindowDimensions();
  const compact = labels.length * (Math.max(...labels.map(l => l.length)) * 7 + 7) * fontScale > width - 94;
  const ticks = compact ? [labels[0], labels[labels.length - 1]] : labels;
  return <View style={s.chart}>
    <View style={s.plot}>
      <Grid count={labels.length}/>
      <PriceLabel marker={marker} text={rows[0].price}/>
      <View>
        <View style={[s.ruler, {left: pct(marker)}]}/>
        {rows.filter(r => r.percent !== null).map(row => {
          const color = status[row.state].color;
          const crosses = at(row.lower) <= marker && marker <= at(row.upper);
          return <View key={row.id} style={s.lane}>
            <Text style={[s.rowNumber, {color}]}>{t('band.number', {number: row.number})}</Text>
            <View style={s.grow}>
              <Track start={at(row.lower)} end={at(row.upper)} color={color} marker={crosses ? marker : undefined}/>
            </View>
          </View>;
        })}
      </View>
    </View>
    <View style={s.ticks}>
      {ticks.map((label, i) => <Text key={i} style={s.axisText}>{label}</Text>)}
    </View>
  </View>;
}

function Token({symbol}: {symbol: string}) {
  return <View {...hidden} style={s.token}>
    {symbol === 'SOL' ? ['#48eceb', '#6fa5ff', '#bd86ff'].map((color, i) =>
      <View key={color} style={{width: 14, height: 3, backgroundColor: color,
        transform: [{skewX: i === 1 ? '35deg' : '-35deg'}]}}/>)
      : symbol === 'ORCA' ? <View style={s.orca}>
        <View style={s.fin}/><View style={s.eye}/><View style={s.belly}/>
      </View>
      : <Text style={s.tokenLetter}>{symbol.slice(0, 1)}</Text>}
  </View>;
}

function PoolCard({rows, price, t}: {rows: Row[]; price: number | null; t: Translate}) {
  const {pair, quote, base} = rows[0];
  const scale = priceAxis(rows, price);
  const units = quote ? t('band.units', {quote}) : t('band.current');
  return <View style={[s.card, !!scale && s.bright]}>
    <Section title={pair} aside={price === null ? t('band.unknown') : units} icon={<Token symbol={base}/>}/>
    {scale && <Rails rows={rows} scale={scale} t={t}/>}
    <View style={s.inset}>
      {rows.map((row, i) => {
        const info = row.state === 'Unknown' ? t(row.missingTick ? 'band.noTick' : 'band.invalid')
          : price === null ? null : row.gap;
        return <View key={row.id} style={[s.bandRow, i > 0 && s.rule]}>
          <View style={s.row}>
            <View style={s.inline}>
              <Text style={[s.label, s.shrink, {color: status[row.state].color}]}>
                {t('band.number', {number: row.number})}
              </Text>
              <Text style={[s.amount, s.shrink]}>{t('band.bounds', {low: row.low, high: row.high})}</Text>
            </View>
            <Text style={s.amount}>{row.amount}</Text>
          </View>
          <View style={[s.row, s.details]}>
            <Status state={row.state} t={t} below={row.below}/>
            {!!info && <Text style={s.note}>{info}</Text>}
          </View>
          {!scale && row.hasPrice && <Text style={s.note}>{units}{' · '}{row.price}</Text>}
        </View>;
      })}
    </View>
    {!!scale && <View style={s.shine}/>}
  </View>;
}

function orderedPools(p: Portfolio) {
  const byID = new Map(p.rows.map(row => [row.id, row]));
  return p.metrics.groups.map(group => ({...group, rows: group.ids.map(id => byID.get(id)!)}));
}

function Bands({portfolio: p, ...props}: Screen & Props) {
  const {t} = props.vm;
  return <>
    <Heading title={bandCount(p.rows.length, t)} aside={<WalletBadge {...props}/>}/>
    <View style={s.counts}>
      {p.metrics.buckets.map(b => <Status key={b.state} t={t} state={b.state} count={b.count}/>)}
    </View>
    <View style={s.stack}>
      {orderedPools(p).map(group => <PoolCard key={group.pool} rows={group.rows} price={group.price} t={t}/>)}
    </View>
    <Venue {...props}/>
  </>;
}

function shareText(share: number | null, t: Translate) {
  return share === null ? t('value.unknown') : t('capital.percent', {share: +share.toFixed(2)});
}

// Both circular charts use a half-disc clipped to the right half for each
// sector of 0–180 degrees. Only capital buckets need separator lines.
function Arc({start, sweep, color, separated}: {start: number; sweep: number; color: string; separated?: boolean}) {
  return <View style={[StyleSheet.absoluteFill, {transform: [{rotate: start + 'deg'}]}]}>
    <View style={s.half}>
      <View style={[s.disc, {transform: [{rotate: sweep + 'deg'}]}]}>
        <View style={[s.sector, {backgroundColor: color, borderRightWidth: separated ? 2 : 0}]}/>
      </View>
    </View>
  </View>;
}

function Ring({buckets}: {buckets: Bucket[]}) {
  const arcs: ReactNode[] = [];
  let start = 0;
  for (const {state, share} of buckets) {
    let angle = (share ?? 0) * 3.6;
    while (angle > 0) {
      const sweep = Math.min(180, angle);
      arcs.push(<Arc key={arcs.length} start={start} sweep={sweep} color={status[state].color} separated/>);
      start += sweep;
      angle -= sweep;
    }
  }
  return <View {...hidden} style={s.ring}>{arcs}<View style={s.hole}/></View>;
}

function CapitalChart({portfolio: p, vm: {t}}: Screen) {
  const {fontScale, width} = useWindowDimensions();
  const {buckets} = p.metrics;
  const sharesKnown = buckets.every(b => b.share !== null);
  const label = t('capital.reported');
  const useRing = sharesKnown && width > 290 && fontScale * Math.max(label.length * 8, p.capital.length * 14) < 144;
  return <View style={useRing ? s.ringArea : s.totalArea}>
    {useRing && <Ring buckets={buckets}/>}
    <Text style={[s.label, s.center]}>{label}</Text>
    <Text style={[s.title, s.center]}>{p.capital}</Text>
    {!useRing && sharesKnown && <View {...hidden} style={s.stackBar}>
      {buckets.map(b => <View key={b.state} style={{flexGrow: b.share ?? 0, backgroundColor: status[b.state].color}}/>)}
    </View>}
  </View>;
}

function Fact({label, value, color = paper}: {label: string; value: string; color?: string}) {
  return <View style={s.row}>
    <Text style={s.label}>{label}</Text>
    <Text style={[s.amount, {color}]}>{value}</Text>
  </View>;
}

function Note({children, symbol = 'ⓘ'}: {children: ReactNode; symbol?: string}) {
  return <View style={s.info}>
    <Text {...hidden} style={s.bodyText}>{symbol}</Text>
    <Text style={[s.bodyText, s.shrink]}>{children}</Text>
  </View>;
}

function Capital({portfolio: p, vm}: Screen) {
  const {t} = vm;
  const {buckets} = p.metrics;
  const {width, fontScale} = useWindowDimensions();
  const stack = width / fontScale < 345 || t('capital.share').length > 7 ||
    buckets.some(b => usd(b.value, t).length > 10 || shareText(b.share, t).length > 5 || t(status[b.state].name).length > 13);
  const inside = buckets.find(b => b.state === 'In range');
  const uncertain = p.rows.filter(r => r.state === 'Unknown');
  const incomplete = buckets.some(b => b.value === null);
  const details: string[] = [];
  if (uncertain.length) {
    const row = uncertain[0];
    details.push(uncertain.length === 1 && row.missingTick
      ? t('capital.noTick', {number: row.number}) : t('capital.uncertain'));
    if (inside && inside.share !== null) details.push(t('capital.confirmed', {share: shareText(inside.share, t)}));
  }
  if (incomplete) details.push(t('capital.incomplete'));
  else if (buckets.some(b => b.share === null)) details.push(t('capital.noShare'));
  return <>
    <Heading title={t('capital.title')} aside={t('capital.units', {bands: bandCount(p.rows.length, t)})}/>
    <View style={[s.card, s.bright, s.inset]}>
      <CapitalChart portfolio={p} vm={vm}/>
      {!stack && <View style={[s.columns, s.rule, s.tableHeader]}>
        <Text style={[s.caption, s.grow]}>{t('capital.status')}</Text>
        <Text style={[s.caption, s.right, s.valueColumn]}>{t('capital.value')}</Text>
        <Text style={[s.caption, s.right, s.shareColumn]}>{t('capital.share')}</Text>
      </View>}
      {buckets.map((b, i) => {
        const value = usd(b.value, t), share = shareText(b.share, t);
        return stack ? <View key={b.state} style={[s.bandRow, s.rule]}>
          <Status state={b.state} t={t}/>
          <Fact label={t('capital.value')} value={value}/><Fact label={t('capital.share')} value={share}/>
        </View> : <View key={b.state} style={[s.columns, s.bucket, i > 0 && s.rule]}>
          <View style={s.grow}><Status state={b.state} t={t}/></View>
          <Text style={[s.amount, s.right, s.valueColumn]}>{value}</Text>
          <Text style={[s.amount, s.right, s.shareColumn]}>{share}</Text>
        </View>;
      })}
      <View style={s.shine}/>
    </View>
    <View style={s.summary}>
      <View style={s.row}>
        <Text style={s.subhead}>{t('capital.total')}</Text><Text style={s.amount}>{p.active}</Text>
      </View>
      {details.length > 0 && <Note>{details.join(' ')}</Note>}
    </View>
  </>;
}

function netColor(value: number | null) {
  return value === null ? muted : value < 0 ? orange : green;
}

function Fees({portfolio: p, ...props}: Screen & Props) {
  const {t} = props.vm;
  const {knownFees: known} = p.metrics;
  const rows = orderedPools(p).flatMap(g => g.rows);
  const missing = rows.filter(row => row.netValue === null);
  const {width, fontScale} = useWindowDimensions();
  const stack = width / fontScale < 340 || t('tab.fees').length > 8 ||
    rows.some(r => r.base.length + String(r.number).length > 6 ||
      [r.fees, r.costs, r.net].some(value => value.length > 7 && value !== t('value.unknown')));
  const note = missing.length === 1 && !missing[0].hasFees && !missing[0].hasCosts
    ? t('fees.missing', {id: t('band.number', {number: missing[0].number})}) : t('fees.partial');
  const costs = usd(known.costs, t);
  return <>
    <Heading title={t('fees.title')} aside={t('fees.units')}/>
    <View style={[s.card, s.bright, s.feeSummary]}>
      <View style={s.row}>
        <Text style={s.subhead}>{t('fees.known')}</Text>
        <Text style={[s.label, s.gold]}>{t('fees.coverage', {count: known.count, bands: bandCount(rows.length, t)})}</Text>
      </View>
      <Text style={[s.net, {color: netColor(known.net)}]}>{usd(known.net, t)}</Text>
      <View style={[s.row, s.rule, s.feeTotals]}>
        <View style={s.fit}>
          <Text style={s.caption}>{t('fees.earned')}</Text><Text style={s.figure}>{usd(known.fees, t)}</Text>
        </View>
        <View style={[s.fit, s.costs]}>
          <Text style={s.caption}>{t('fees.costs')}</Text>
          <Text style={s.figure}>{known.costs !== null && known.costs > 0 ? t('fees.deduction', {amount: costs}) : costs}</Text>
        </View>
      </View>
      <View style={s.shine}/>
    </View>
    <View style={s.card}>
      <Section title={t('fees.byBand')} aside={t('fees.currency')} icon={<Icon name="Bands"/>}/>
      <View style={s.inset}>
        {!stack && <View style={[s.columns, s.tableHeader]}>
          <Text style={[s.caption, s.bandColumn]}>{t('fees.band')}</Text>
          <Text style={[s.caption, s.grow, s.right]}>{t('tab.fees')}</Text>
          <Text style={[s.caption, s.grow, s.right]}>{t('fees.cost')}</Text>
          <Text style={[s.caption, s.grow, s.right]}>{t('fees.result')}</Text>
        </View>}
        {rows.map((row, i) => stack ? <View key={row.id} style={[s.bandRow, i > 0 && s.rule]}>
          <Text style={s.amount}>{row.label}</Text>
          <Fact label={t('fees.earned')} value={row.fees}/>
          <Fact label={t('fees.costs')} value={row.costs}/>
          <Fact label={t('fees.net')} value={row.net} color={netColor(row.netValue)}/>
        </View> : <View key={row.id} style={[s.columns, s.ledger, i > 0 && s.rule]}>
          <Text style={[s.ledgerText, s.bandColumn]}>{t('band.label', {number: row.number, pair: row.base})}</Text>
          <Text style={[s.ledgerText, s.grow, s.right]}>{row.hasFees ? row.fees : t('fees.pending')}</Text>
          <Text style={[s.ledgerText, s.grow, s.right]}>{row.hasCosts ? row.costs : t('fees.pending')}</Text>
          <Text style={[s.ledgerText, s.grow, s.right, {color: netColor(row.netValue)}]}>
            {row.netValue === null ? t('fees.pending') : row.net}
          </Text>
        </View>)}
        {!!missing.length && <Text style={[s.note, s.rule, s.ledgerNote]}>{note}</Text>}
      </View>
    </View>
    <Text style={[s.note, s.center, s.history]}>{t(missing.length ? 'fees.history' : 'fees.notice')}</Text>
    <Venue {...props}/>
  </>;
}

const examples = ['guide.band.example', 'guide.outside.example', 'guide.monitor.example'] as const;

function Learn({vm, state: {step}}: Props) {
  const {t} = vm;
  const marker = [47, 91, 70][step];
  return <>
    <Heading title={t('tab.learn')} aside={t('guide.step', {step: step + 1, total: vm.lessonCount})}/>
    <View style={s.progress}>
      {examples.map((key, i) => <View key={key} style={[s.segment, i <= step && {backgroundColor: aqua}]}/>)}
    </View>
    <View style={[s.card, s.lesson]}>
      <Text accessibilityRole="header" style={s.lessonTitle}>{vm.lesson[0]}</Text>
      <View style={s.example}>
        <Grid count={7}/>
        <PriceLabel text={t('guide.price')} marker={marker}/>
        <View style={s.exampleLane}>
          <View style={[s.ruler, {left: pct(marker)}]}/>
          <Track start={18} end={75} color={step === 1 ? orange : green} marker={marker}/>
        </View>
        <View style={[s.row, s.exampleLabels]}>
          <Text style={s.label}>{t('guide.low')}</Text><Text style={s.label}>{t('guide.high')}</Text>
        </View>
      </View>
      <Text style={s.prose}>{vm.lesson[1]}</Text>
      <Text style={s.prose}>{t(examples[step])}</Text>
    </View>
    <View style={s.venue}>
      <Button label={vm.nextLabel} action={vm.next} icon={<Text {...hidden} style={s.buttonText}>{'→'}</Text>}/>
      <Text style={[s.note, s.center]}>{t('guide.notice')}</Text>
    </View>
  </>;
}

function Wallet({vm, state: v}: Props) {
  const {t, walletAvailable} = vm;
  const statusKey = !walletAvailable ? 'scenario.unavailable' : v.connected ? 'wallet.connected' : 'wallet.off';
  const message = !walletAvailable ? 'wallet.noAdapter' : v.connected ? 'wallet.linked' : 'wallet.unlinked';
  return <>
    <Heading title={t('tab.wallet')} aside={t('wallet.mode')}/>
    <View style={s.walletSections}>
      <View style={[s.card, s.bright]}>
        <Section icon={<Icon name="Wallet"/>} title={t('wallet.test')}
          aside={<Text style={[s.label, {color: v.connected ? green : gold}]}>{t(statusKey)}</Text>}/>
        <View style={s.walletBody}>
          <Text style={s.bodyText}>{t(message)}</Text>
          <Button label={v.walletStatus} action={vm.walletIntent} disabled={!walletAvailable || v.walletBusy}
            secondary={v.connected}/>
          {!!v.error && <Text accessibilityRole="alert" style={[s.note, s.gold]}>{v.error}</Text>}
        </View>
        <View style={s.shine}/>
      </View>
      <View style={s.card}>
        <Section icon={<Text {...hidden} style={s.accent}>{'✓'}</Text>} title={t('safety.title')} aside={t('wallet.readOnly')}/>
        <View style={s.facts}>
          <Fact label={t('wallet.source')} value={t('wallet.sample')}/>
          <Fact label={t('wallet.last')} value={v.busy ? t('header.refreshing') : v.portfolio.time ?? t('value.unknown')}/>
          <Fact label={t('wallet.live')} value={t('wallet.disabled')}/>
          <Fact label={t('wallet.automation')} value={t('wallet.disabled')}/>
          <Fact label={t('wallet.alerts')} value={t('wallet.disabled')}/>
        </View>
      </View>
      <Note symbol="◉">{t('wallet.notice')}</Note>
      <View style={[s.facts, s.rule]}>
        <Text style={s.subhead}>{t('scenario.preview')}</Text>
        <View style={s.scenarios}>
          {scenarios.map(scenario => <View key={scenario} style={s.scenario}>
            <Button label={t(scenarioKeys[scenario])} selected={scenario === v.scenario}
              secondary={scenario !== v.scenario} action={() => vm.choose(scenario)}/>
          </View>)}
        </View>
      </View>
    </View>
  </>;
}

function Signal({mode}: {mode: 'busy' | 'unavailable' | 'disconnected' | 'empty'}) {
  const color = mode === 'unavailable' ? orange : aqua;
  const borderColor = color + '38';
  return <View {...hidden} style={s.signal}>
    <View style={[s.halo, {borderColor}]}>
      <View style={[s.halo, {width: 100, height: 100, borderColor}]}>
        <View style={[s.halo, {width: 70, height: 70, borderColor: color}]}>
          {mode === 'disconnected' || mode === 'empty'
            ? <View style={{transform: [{scale: 1.6}]}}><Icon name={mode === 'empty' ? 'Bands' : 'Wallet'}/></View>
            : <Text style={[s.signalGlyph, {color}]}>{mode === 'busy' ? '↻' : '!'}</Text>}
        </View>
      </View>
    </View>
    {[0, 1].map(side => <View key={side} style={[s.waves, side === 1 && s.mirror]}>
      {[40, 70, 35].map((length, i) => <View key={i} style={s.wave}>
        <View style={[s.pulse, {width: pct(length), left: pct([38, 6, 18][i]), backgroundColor: color}]}>
          <View style={[s.dot, {backgroundColor: color}]}/>
        </View>
      </View>)}
    </View>)}
  </View>;
}

function Placeholder() {
  return <View {...hidden} style={[s.card, s.placeholder]}>
    <View style={s.row}>
      <View style={[s.skeleton, {width: '40%'}]}/><View style={[s.skeleton, {width: '25%'}]}/>
    </View>
    <View style={s.rule}/><View style={s.skeleton}/>
  </View>;
}

function ReadState({vm, state: v}: Props) {
  const {t} = vm;
  const p = v.portfolio;
  const mode = v.busy ? 'busy' : p.kind;
  if (mode === 'bands') return null;
  const canConnect = !v.connected && vm.walletAvailable;
  const empty = mode === 'empty';
  const error = mode === 'unavailable';
  const title = empty ? t('portfolio.noBands') : error ? t('portfolio.error')
    : t(v.connected ? 'portfolio.noRequest' : 'wallet.disconnected');
  const body = empty ? p.note : error ? t('portfolio.unknown') : t(canConnect ? 'portfolio.connect' : 'portfolio.noRead');
  const footer = empty ? [p.time && t('portfolio.refreshed', {time: p.time}), t('portfolio.again')]
    : error ? [v.connected && t('portfolio.stillConnected'), t('portfolio.unchanged')]
    : [t('portfolio.offlineGuide')];
  return <>
    <Heading title={t(tabKeys[v.tab])} aside={<WalletBadge vm={vm} state={v}/>}/>
    <View style={s.blank}>
      <Signal mode={mode}/>
      <Text accessibilityLiveRegion="polite" style={[s.lessonTitle, s.center]}>{mode === 'busy' ? t('portfolio.loading') : title}</Text>
      <Text style={[s.bodyText, s.center]}>{mode === 'busy' ? t('portfolio.checking') : body}</Text>
      {mode === 'busy' ? <View style={s.skeletons}><Placeholder/><Placeholder/></View> : <>
        <View style={s.recovery}>
          {empty ? <Button label={t('portfolio.learn')} action={() => vm.select('Learn')} icon={<Icon name="Learn" color={ink}/>}/>
            : error ? <Button action={vm.refresh} disabled={v.busy || v.cooldownSeconds > 0}
                accessibilityLabel={v.cooldownSeconds > 0
                  ? t(v.cooldownSeconds === 1 ? 'refresh.retrySpokenOne' : 'refresh.retrySpoken', {seconds: v.cooldownSeconds})
                  : undefined}
                label={v.cooldownSeconds > 0 ? t('refresh.retry', {seconds: v.cooldownSeconds}) : t('portfolio.retry')}/>
            : canConnect ? <Button label={v.walletStatus} action={vm.walletIntent} disabled={v.walletBusy}/>
            : <Button label={t('tab.wallet')} action={() => vm.select('Wallet')}/>}
          {!!v.error && <Text accessibilityRole="alert" style={[s.note, s.gold]}>{v.error}</Text>}
          <Text style={[s.note, s.center]}>
            {t(empty ? 'guide.notice' : error ? 'portfolio.retryNote' : 'portfolio.samplesOnly')}
          </Text>
        </View>
        <View style={s.readFoot}><Note>{footer.filter(Boolean).join(' ')}</Note></View>
      </>}
    </View>
  </>;
}

function Content(props: Props) {
  const {vm, state} = props;
  const {tab, portfolio, busy} = state;
  if (tab === 'Learn') return <Learn {...props}/>;
  if (tab === 'Wallet') return <Wallet {...props}/>;
  if (busy || portfolio.kind !== 'bands') return <ReadState {...props}/>;
  if (tab === 'Capital') return <Capital vm={vm} portfolio={portfolio}/>;
  if (tab === 'Fees') return <Fees {...props} portfolio={portfolio}/>;
  return <Bands {...props} portfolio={portfolio}/>;
}

export function MonitorView(props: Props) {
  const {vm, state: {tab, step}} = props;
  useEffect(() => {
    const subscription = AppState.addEventListener('change', next => vm.setActive(next === 'active'));
    vm.setActive(AppState.currentState == null || AppState.currentState === 'active');
    return () => subscription.remove();
  }, [vm]);
  const swipe = useMemo(() => PanResponder.create({
    // Leave taps and vertical scrolling with the child until the axis is clear.
    onMoveShouldSetPanResponderCapture: (_, g) => g.numberActiveTouches === 1 &&
      Math.abs(g.dx) > 20 && Math.abs(g.dx) > 2.5 * Math.abs(g.dy),
    onPanResponderRelease: (_, {dx, dy}) => {
      if (Math.abs(dx) < 58 || Math.abs(dx) < 2 * Math.abs(dy)) return;
      const next = tabs[tabs.indexOf(tab) + (dx < 0 ? 1 : -1)];
      if (next) vm.select(next);
    },
  }), [vm, tab]);
  return <SafeAreaView style={s.page}>
    <View style={s.grow} {...swipe.panHandlers}>
      <ScrollView key={tab + step} style={s.grow} contentContainerStyle={s.container}>
        <Header {...props}/>
        <View style={s.body}><Content {...props}/></View>
      </ScrollView>
    </View>
    <Navigation {...props}/>
  </SafeAreaView>;
}

const digits = {fontVariant: ['tabular-nums' as const]};
const s = StyleSheet.create({
  page: {flex: 1, backgroundColor: ink},
  grow: {flex: 1, minWidth: 0},
  fit: {maxWidth: '100%', minWidth: 0, gap: 3},
  shrink: {flexShrink: 1, minWidth: 0},
  container: {maxWidth: 640, width: '100%', alignSelf: 'center', flexGrow: 1},
  body: {paddingHorizontal: 14, paddingTop: 14, paddingBottom: 12, flexGrow: 1},
  row: {flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 6},
  inline: {flexDirection: 'row', alignItems: 'center', gap: 8, maxWidth: '100%'},
  columns: {flexDirection: 'row', alignItems: 'center', gap: 5},
  rule: {borderTopWidth: 1, borderTopColor: line},
  center: {textAlign: 'center'},
  right: {textAlign: 'right'},
  accent: {color: aqua},
  gold: {color: gold},
  label: {...digits, color: muted, fontSize: 14, fontWeight: '700', maxWidth: '100%'},
  caption: {...digits, color: muted, fontSize: 13, fontWeight: '700', maxWidth: '100%'},
  amount: {...digits, color: paper, fontSize: 16, fontWeight: '800', maxWidth: '100%', letterSpacing: -0.3},
  title: {...digits, color: paper, fontSize: 25, fontWeight: '800', letterSpacing: -0.85, maxWidth: '100%'},
  subhead: {color: paper, fontSize: 17, fontWeight: '800', letterSpacing: -0.35, maxWidth: '100%'},
  note: {color: muted, fontSize: 13, lineHeight: 18, maxWidth: '100%'},
  bodyText: {color: muted, fontSize: 15, lineHeight: 22, maxWidth: '100%'},
  pageTitle: {marginBottom: 14},
  pressed: {opacity: 0.7},
  button: {...fill('#57fae9', '#21dfd1'), borderRadius: 12, minHeight: 48, minWidth: 48, padding: 10,
    alignItems: 'center', justifyContent: 'center', flexDirection: 'row', gap: 9, flexWrap: 'wrap'},
  secondary: {...fill('#0b292f', '#092329'), borderColor: '#1b807e', borderWidth: 1},
  disabled: {borderColor: '#24535b'},
  buttonText: {color: ink, textAlign: 'center', maxWidth: '100%', fontWeight: '800', fontSize: 16},
  venue: {marginTop: 16, gap: 8},
  header: {borderBottomWidth: 1, borderBottomColor: line, paddingHorizontal: 16},
  masthead: {marginLeft: 53, minHeight: 56, paddingTop: 5},
  brand: {fontSize: 23, fontWeight: '900', color: paper, letterSpacing: -0.8, maxWidth: '100%'},
  wolfClip: {position: 'absolute', left: 0, top: 0, width: '100%', height: 100, overflow: 'hidden'},
  wolf: {width: 396, height: 223, position: 'absolute', top: -12, left: 0},
  wolfFade: {...StyleSheet.absoluteFill, ...fill('rgba(2,16,21,0)', ink, 180), backgroundColor: 'transparent'},
  // RN 0.88 Android composes color-only matrices with preConcat, so
  // apply grayscale first by listing it last. Web uses the CSS order.
  red: {filter: Platform.OS === 'android'
    ? 'hue-rotate(315deg) saturate(750%) sepia(100%) grayscale(100%)'
    : 'grayscale(100%) sepia(100%) saturate(750%) hue-rotate(315deg)'},
  motion: {minHeight: 48, maxWidth: '100%', gap: 7, flexDirection: 'row', alignItems: 'center', marginLeft: 'auto'},
  switch: {width: 44, height: 24, borderWidth: 1, borderColor: '#527f84', backgroundColor: '#16363c',
    padding: 3, borderRadius: 16},
  switched: {alignItems: 'flex-end', backgroundColor: '#12716b', borderColor: aqua},
  thumb: {width: 16, height: 16, borderRadius: 9, backgroundColor: paper},
  banner: {minHeight: 48, rowGap: 4, paddingVertical: 3, columnGap: 12},
  sample: {flexGrow: 1, flexBasis: 120},
  refresh: {minHeight: 48, maxWidth: '100%', minWidth: 114, marginLeft: 'auto',
    flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 4},
  refreshText: {gap: 2},
  dial: {width: 38, height: 38, borderRadius: 19, overflow: 'hidden', alignItems: 'center', justifyContent: 'center'},
  dialFace: {width: 32, height: 32, borderRadius: 16, backgroundColor: ink, alignItems: 'center', justifyContent: 'center'},
  refreshCurve: {width: 18, height: 18, borderRadius: 9, borderWidth: 2, transform: [{rotate: '15deg'}]},
  refreshTip: {position: 'absolute', right: 7, top: 6, width: 8, height: 8, borderRightWidth: 2, borderBottomWidth: 2},
  dot: {width: 6, height: 6, borderRadius: 4, backgroundColor: gold},
  shine: {position: 'absolute', left: '9%', top: 0, width: 55, height: 1, borderRadius: 2,
    backgroundColor: '#7bf9ef', boxShadow: '0 0 7px 1px rgba(41,244,225,0.65)'},
  headerShine: {top: 'auto', bottom: 0},
  bottom: {maxHeight: '42%', backgroundColor: '#051c22', borderTopColor: '#215056', borderTopWidth: 1},
  navScroll: {flexGrow: 0, width: '100%', maxWidth: 640, alignSelf: 'center'},
  nav: {flexDirection: 'row', flexWrap: 'wrap', alignItems: 'stretch'},
  tab: {minHeight: 58, minWidth: 48, maxWidth: '100%', flexGrow: 1, alignItems: 'center',
    justifyContent: 'center', paddingHorizontal: 2, paddingVertical: 6, gap: 3},
  indicator: {position: 'absolute', top: 0, height: 2, width: 48, borderRadius: 2,
    backgroundColor: aqua, boxShadow: '0 0 6px 1px rgba(41,244,225,0.7)'},
  pill: {width: 46, height: 26, borderRadius: 16, justifyContent: 'center', alignItems: 'center'},
  pillActive: {backgroundColor: '#0a393b'},
  icon: {width: 20, height: 20, alignItems: 'center', justifyContent: 'center', gap: 3},
  slider: {height: 2, width: 17, borderRadius: 1},
  knob: {position: 'absolute', top: -2, width: 2, height: 6, borderRadius: 2},
  quarter: {position: 'absolute', width: 10, height: 10, top: 0, right: 0,
    borderTopRightRadius: 10, backgroundColor: panel},
  coins: {width: 11, height: 14, borderRadius: 4, position: 'absolute', top: 1, left: 1},
  foregroundCoin: {top: 7, left: 9, height: 12, backgroundColor: panel},
  coinTop: {height: 6, margin: -1.8, borderRadius: 5},
  book: {flexDirection: 'row'},
  leaf: {width: 9, height: 14, borderRadius: 2},
  wallet: {width: 17, height: 14, borderRadius: 2, marginTop: 3},
  walletLip: {position: 'absolute', left: -2, top: -5, width: 14, height: 5, borderTopLeftRadius: 3},
  buckle: {position: 'absolute', right: -2, top: 2, width: 8, height: 6, borderRadius: 2},
  card: {...fill('#08292e', panel, 160), borderWidth: 1, borderColor: line, borderRadius: 15},
  bright: {borderColor: '#137b7c'},
  section: {...fill('#0b3336', '#082328'), borderTopLeftRadius: 14, borderTopRightRadius: 14,
    borderBottomColor: line, borderBottomWidth: 1, paddingHorizontal: 13, paddingVertical: 7, minHeight: 40},
  inset: {paddingHorizontal: 13},
  counts: {flexDirection: 'row', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6, marginBottom: 14},
  stateIcon: {minWidth: 15, minHeight: 15, borderRadius: 20, alignItems: 'center', justifyContent: 'center'},
  glyph: {fontSize: 12, color: ink, fontWeight: '900', paddingHorizontal: 2},
  stack: {gap: 11},
  bandRow: {paddingVertical: 11, gap: 8},
  details: {marginLeft: 28},
  token: {backgroundColor: ink, width: 26, height: 26, borderWidth: 1, borderColor: '#1c6167', borderRadius: 13,
    alignItems: 'center', justifyContent: 'center', gap: 2},
  tokenLetter: {color: aqua, fontSize: 14, fontWeight: '900'},
  orca: {width: 17, height: 10, borderTopLeftRadius: 12, borderTopRightRadius: 9,
    borderBottomRightRadius: 10, backgroundColor: aqua, transform: [{rotate: '-12deg'}]},
  fin: {position: 'absolute', top: -3, left: 7, width: 4, height: 6, borderTopRightRadius: 4,
    transform: [{skewX: '34deg'}], backgroundColor: aqua},
  eye: {position: 'absolute', top: 3, right: 4, width: 4, height: 2, borderRadius: 1, backgroundColor: ink},
  belly: {position: 'absolute', top: 6, right: -1, width: 11, height: 3, borderRadius: 4, backgroundColor: ink},
  chart: {paddingLeft: '14%', paddingRight: 26, paddingTop: 5, paddingBottom: 6,
    backgroundColor: '#04191e', borderBottomWidth: 1, borderBottomColor: line},
  plot: {paddingVertical: 2},
  grid: {flexDirection: 'row', justifyContent: 'space-between'},
  gridLine: {width: 1, backgroundColor: '#193d42'},
  priceTag: {...digits, alignSelf: 'flex-start', color: paper, backgroundColor: '#0d5052', fontSize: 14, fontWeight: '800',
    borderColor: aqua, borderWidth: 1, borderRadius: 8, paddingHorizontal: 9, paddingVertical: 2,
    maxWidth: '100%', textAlign: 'center'},
  lane: {flexDirection: 'row', alignItems: 'center', minHeight: 31},
  rowNumber: {...digits, fontWeight: '800', fontSize: 14, marginLeft: '-14%', width: '14%'},
  ruler: {position: 'absolute', top: 0, bottom: 0, borderLeftWidth: 1.5, borderColor: aqua, borderStyle: 'dashed'},
  track: {height: 1, backgroundColor: '#3b6469'},
  interval: {position: 'absolute', top: -3, height: 7, borderTopColor: '#ffffff88', borderTopWidth: 1, borderRadius: 5},
  endpoint: {position: 'absolute', top: -2.5, height: 10, width: 10, borderColor: paper, borderWidth: 1.5, borderRadius: 6},
  marker: {position: 'absolute', top: -8, marginLeft: -8, width: 16, height: 16, borderRadius: 9,
    borderWidth: 2, borderColor: paper, backgroundColor: ink, boxShadow: '0 0 7px 1px #29f4e1',
    justifyContent: 'center', alignItems: 'center'},
  innerDot: {backgroundColor: aqua, borderRadius: 4, height: 6, width: 6},
  ticks: {flexDirection: 'row', marginHorizontal: -13, justifyContent: 'space-between', gap: 3},
  axisText: {...digits, fontSize: 12, fontWeight: '600', color: muted, flexShrink: 1},

  ringArea: {minHeight: 194, alignItems: 'center', justifyContent: 'center', gap: 4,
    marginVertical: 16, alignSelf: 'center', maxWidth: 144},
  ring: {position: 'absolute', height: 190, width: 190, borderRadius: 95, overflow: 'hidden',
    backgroundColor: panel, boxShadow: '0 0 20px 3px rgba(41,244,225,0.14)'},
  half: {position: 'absolute', top: 0, bottom: 0, left: '50%', right: 0, overflow: 'hidden'},
  disc: {position: 'absolute', top: 0, bottom: 0, right: 0, width: '200%'},
  sector: {width: '50%', height: '100%', borderColor: '#073235'},
  hole: {position: 'absolute', top: 19, left: 19, height: 152, width: 152, borderRadius: 76,
    ...fill('#0c3438', '#09272c')},
  totalArea: {alignItems: 'center', gap: 9, paddingVertical: 22},
  stackBar: {flexDirection: 'row', width: '100%', height: 18, borderRadius: 5, overflow: 'hidden'},
  valueColumn: {width: '32%'},
  shareColumn: {width: '22%'},
  tableHeader: {paddingTop: 12, paddingBottom: 5},
  bucket: {paddingVertical: 12},
  summary: {marginTop: 18, gap: 10},
  info: {flexDirection: 'row', alignItems: 'flex-start', gap: 9},
  feeSummary: {padding: 13, gap: 6, marginBottom: 12},
  net: {...digits, fontWeight: '900', fontSize: 34, letterSpacing: -1.2},
  figure: {...digits, fontWeight: '800', fontSize: 19, color: paper, letterSpacing: -0.35},
  feeTotals: {paddingTop: 11, marginTop: 3, justifyContent: 'flex-start', columnGap: 18, rowGap: 12},
  costs: {paddingLeft: 15, borderLeftColor: line, borderLeftWidth: 1},
  bandColumn: {width: '28%'},
  ledger: {paddingVertical: 13},
  ledgerText: {...digits, fontSize: 15, fontWeight: '700', color: paper, letterSpacing: -0.3},
  ledgerNote: {paddingVertical: 10},
  history: {marginTop: 12},
  progress: {gap: 6, flexDirection: 'row', marginTop: 3, marginBottom: 22},
  segment: {flex: 1, height: 3, borderRadius: 2, backgroundColor: '#1b4247'},
  lesson: {paddingHorizontal: 15, paddingVertical: 20, gap: 18},
  lessonTitle: {fontSize: 23, fontWeight: '800', color: paper, letterSpacing: -0.65, maxWidth: '100%'},
  example: {backgroundColor: '#04171c', borderColor: '#185155', borderWidth: 1, borderRadius: 12,
    paddingHorizontal: 20, paddingVertical: 18},
  exampleLane: {height: 68, justifyContent: 'center'},
  exampleLabels: {marginHorizontal: '8%'},
  prose: {color: paper, fontSize: 16, lineHeight: 24},
  walletSections: {gap: 16},
  walletBody: {paddingHorizontal: 14, paddingVertical: 18, gap: 23},
  facts: {padding: 14, gap: 12},
  scenarios: {flexDirection: 'row', flexWrap: 'wrap', gap: 8},
  scenario: {flexGrow: 1, maxWidth: '100%', minWidth: '46%'},
  blank: {paddingHorizontal: 9, flexGrow: 1, gap: 13, paddingTop: 16},
  signal: {minHeight: 140, justifyContent: 'center', alignItems: 'center', marginVertical: 12},
  halo: {width: 136, height: 136, borderWidth: 1, borderRadius: 70,
    backgroundColor: '#07282c99', justifyContent: 'center', alignItems: 'center'},
  signalGlyph: {fontSize: 30, fontWeight: '800', color: orange},
  waves: {position: 'absolute', left: 0, width: '29%', gap: 24},
  wave: {height: 1, backgroundColor: '#1f5961'},
  mirror: {left: '71%', transform: [{scaleX: -1}]},
  pulse: {height: 3, borderRadius: 2, marginTop: -1, justifyContent: 'center'},
  recovery: {marginTop: 20, gap: 12},
  readFoot: {marginTop: 'auto', borderTopColor: line, borderTopWidth: 1, padding: 14},
  skeletons: {gap: 14, marginTop: 24},
  placeholder: {padding: 18, gap: 14},
  skeleton: {height: 14, backgroundColor: '#12323a', borderRadius: 6},
});
