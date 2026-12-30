const path = require('node:path');

// Link at most one Android bridge. Keep mock-only builds isolated even
// when the earlier test-device flag is present.
const protocol = '@solana-mobile/mobile-wallet-adapter-protocol';
const development = process.env.NODE_ENV === 'development';
const mockOnly = process.env.CLMM_MWA_MOCK_ONLY === '1';
const officialFlag = Object.prototype.hasOwnProperty.call(process.env, 'CLMM_VERIFY_OFFICIAL');
const official = officialFlag && development && mockOnly && process.env.CLMM_VERIFY_OFFICIAL === '1';
const present = name => Object.prototype.hasOwnProperty.call(process.env, name);
const pilotFlag = present('CLMM_ALCHEMY_PILOT');
const pilot = process.env.CLMM_ALCHEMY_PILOT === '1' && ![
  'CLMM_VERIFY_OFFICIAL', 'CLMM_MWA_MOCK_ONLY', 'CLMM_TEST_MWA', 'CLMM_FOREGROUND_READ', 'CLMM_OFFLINE_APK',
].some(present);
module.exports = {
  dependencies: pilot ? {
    'clmm-alchemy-pilot': {
      root: path.join(__dirname, 'tools/mwa-device/alchemy-bridge'),
      platforms: {
        ios: null,
        android: {
          packageImportPath: 'import app.clmmbands.alchemy.AlchemyPilotPackage;',
          packageInstance: 'new AlchemyPilotPackage()',
        },
      },
    },
  } : pilotFlag ? {} : official ? {
    'clmm-official-wallet': {
      root: path.join(__dirname, 'tools/mwa-device/official-bridge'),
      platforms: {
        ios: null,
        android: {
          packageImportPath: 'import app.clmmbands.official.OfficialMockPackage;',
          packageInstance: 'new OfficialMockPackage()',
        },
      },
    },
  } : officialFlag || !development ? {} : mockOnly ? {
    'clmm-mock-wallet': {
      root: path.join(__dirname, 'tools/mwa-device/mock-bridge'),
      platforms: {
        ios: null,
        android: {
          packageImportPath: 'import app.clmmbands.mock.MockWalletPackage;',
          packageInstance: 'new MockWalletPackage()',
        },
      },
    },
  } : process.env.CLMM_TEST_MWA === '1' ? {
    [protocol]: {
      root: path.join(__dirname, 'tools/mwa-device/node_modules', protocol),
      platforms: { ios: null },
    },
  } : {},
};
