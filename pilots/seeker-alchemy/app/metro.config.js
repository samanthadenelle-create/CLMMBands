const {getDefaultConfig}=require('expo/metro-config');
const config=getDefaultConfig(__dirname);
// Select the same Android monitor for the local offline APK, leaving normal web Jupiter intact.
config.resolver.resolveRequest=(context,name,platform)=>{
  if (platform === 'android' && Object.prototype.hasOwnProperty.call(process.env, 'CLMM_ALCHEMY_PILOT')) {
    const conflicting = ['CLMM_VERIFY_OFFICIAL', 'CLMM_MWA_MOCK_ONLY', 'CLMM_TEST_MWA',
      'CLMM_FOREGROUND_READ', 'CLMM_OFFLINE_APK'].some(flag => Object.prototype.hasOwnProperty.call(process.env, flag));
    const pilotPanel = process.env.CLMM_ALCHEMY_PILOT === '1' && !conflicting &&
      name === '../components/WalletDashboard';
    return context.resolveRequest(context, pilotPanel ? '../../tools/mwa-device/AlchemyPilot' : name, platform);
  }
  // An invalid official build must still exclude every other Android wallet.
  if(platform==='android' && Object.prototype.hasOwnProperty.call(process.env,'CLMM_VERIFY_OFFICIAL')){
    const officialPanel=process.env.CLMM_VERIFY_OFFICIAL==='1' && process.env.CLMM_MWA_MOCK_ONLY==='1' &&
      process.env.NODE_ENV==='development' && name==='../components/WalletDashboard';
    return context.resolveRequest(context,officialPanel ? '../../tools/mwa-device/OfficialHandoff' : name,platform);
  }
  // Mock builds never inherit another Android wallet route, even if the
  // older test flags are still set or this is a production bundle.
  if(platform==='android' && process.env.CLMM_MWA_MOCK_ONLY==='1'){
    const mockPanel=process.env.NODE_ENV==='development' && name==='../components/WalletDashboard';
    return context.resolveRequest(context,mockPanel ? '../../tools/mwa-device/MockHandoff' : name,platform);
  }
  if(platform==='android' && process.env.NODE_ENV==='development' &&
    process.env.CLMM_TEST_MWA==='1' && process.env.CLMM_FOREGROUND_READ==='1' &&
    name==='../components/WalletDashboard')
    return context.resolveRequest(context,'../../tools/mwa-device/Foreground',platform);
  if(platform==='web' && process.env.CLMM_OFFLINE_APK==='1' && name==='../components/WalletDashboard')
    return context.resolveRequest(context,'../components/WalletDashboard.android',platform);
  if(platform==='android' && process.env.CLMM_TEST_MWA==='1' && name==='../monitor/connection')
    return context.resolveRequest(context,'../monitor/mockDevice',platform);
  return context.resolveRequest(context,name,platform);
};
module.exports=config;
