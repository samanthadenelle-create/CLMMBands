// Metro selects this file for Android with CLMM_TEST_MWA=1. Even if that
// flag leaks into a release export, eliminate the dependency before bundling.
export const connection = __DEV__
  ? require('../../tools/mwa-device/adapter').connection
  : undefined;
