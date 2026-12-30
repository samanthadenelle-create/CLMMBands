import {useEffect,useMemo,useState,useSyncExternalStore} from 'react';
import { Linking } from 'react-native';
import { connection } from '../monitor/connection';
import { fixtures } from '../monitor/fixtures';
import { runtimeLocale } from '../monitor/i18n';
import { Monitor } from '../monitor/viewModel';
import { MonitorView } from './MonitorView';

// The offline WebView hydrates English static HTML before using the device locale.
const subscribeOnce=()=>()=>{};
export default function AndroidMonitor(){
  const [deviceLocale]=useState(runtimeLocale);
  const locale=useSyncExternalStore(subscribeOnce,()=>deviceLocale,()=>'en');
  const vm=useMemo(()=>new Monitor(fixtures,url=>Linking.openURL(url),connection,locale),[locale]);
  const state=useSyncExternalStore(vm.subscribe,vm.get,vm.get);
  useEffect(()=>vm.start(),[vm]);
  return <MonitorView vm={vm} state={state}/>;
}
