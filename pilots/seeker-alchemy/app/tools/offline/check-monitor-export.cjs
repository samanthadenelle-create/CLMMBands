// Check the Expo Android Hermes export before native packaging.
// Usage: node tools/offline/check-monitor-export.cjs <export-directory>
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');

function checkGraph(sources, bytecode) {
  const local = sources.filter(file => !file.startsWith('/node_modules/') &&
    !file.startsWith('\0') && !file.startsWith('/src/app?ctx='));
  // The flag may select the mockDevice shim. Its dependency must be folded out.
  const entry = local.includes('/src/monitor/mockDevice.js')
    ? '/src/monitor/mockDevice.js' : '/src/monitor/connection.ts';
  const approved = [
    '/src/app/_layout.tsx','/src/app/index.tsx','/src/components/WalletDashboard.android.tsx',
    '/src/components/MonitorView.tsx','/src/monitor/fixtures.ts','/src/monitor/frames.ts',
    '/src/monitor/model.ts','/src/monitor/viewModel.ts',entry,
    '/src/monitor/i18n.ts', // Metro omits the bundled JSON catalogs from this source map.
  ];
  assert.deepEqual(local.sort(),approved.sort(),'Unexpected Android monitor source graph');
  for (const name of sources) {
    assert.doesNotMatch(name,/\/node_modules\/(?:@solana(?:-mobile|-program)?|@orca-so|@wallet-standard|tweetnacl)\//);
  }
  assert.ok(bytecode.includes('MWA unavailable'),'Missing disconnected fallback');
  for (const marker of ['solana:devnet','solana:signMessage','signMessages','signTransaction',
    'signAndSendTransaction','sendTransaction','deauthorize','mobile-wallet-adapter',
    'getTokenAccountsByOwner','openPosition','closePosition','swapV2','rebalance_prepare']) {
    assert.ok(!bytecode.includes(marker),'Unexpected Android bundle marker '+marker);
  }
  return {entry,sourceCount:sources.length,local};
}

if (require.main===module) {
  const root = process.argv[2];
  const metadata = JSON.parse(fs.readFileSync(path.join(root,'metadata.json'),'utf8'));
  const {bundle} = metadata.fileMetadata.android;
  const files = fs.readdirSync(root,{recursive:true}).filter(f=>/\.(js|hbc)$/.test(f));
  assert.deepEqual(files,[bundle],'Review all new JS chunks before packaging');
  const binary = fs.readFileSync(path.join(root,bundle));
  const map = JSON.parse(fs.readFileSync(path.join(root,bundle+'.map'),'utf8'));
  const result = checkGraph(map.sources,binary);
  console.log(JSON.stringify({...result,bundle,sha256:createHash('sha256').update(binary).digest('hex')},null,2));
}
module.exports = {checkGraph};
