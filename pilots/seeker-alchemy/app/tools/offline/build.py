"""Build a unique unsigned offline APK from the existing Expo screen with installed Android SDK tools."""
import os, subprocess, tempfile, zipfile, hashlib, html, json, re
from pathlib import Path

here=Path(__file__).resolve().parent
app=here.parents[1]
os.chdir(app)
sdk=Path(os.environ.get('ANDROID_HOME',Path.home()/'Library/Android/sdk'))
tools=sdk/'build-tools/36.0.0'
platform=sdk/'platforms/android-37.0/android.jar'
jdk=Path(os.environ.get('JAVA_HOME','/Applications/Android Studio.app/Contents/jbr/Contents/Home'))
env=dict(os.environ,JAVA_HOME=str(jdk),CLMM_OFFLINE_APK='1',EXPO_NO_DOTENV='1',EXPO_NO_TELEMETRY='1',EXPO_OFFLINE='1',CI='1')
# Keep every offline build separate from reviewed artifacts and Metro.
builds=app/'.expo/offline-builds'
builds.mkdir(exist_ok=True,parents=True)
work=Path(tempfile.mkdtemp(prefix='a9-',dir=builds))
web=work/'web'
out=work/'CLMMBands-A9-offline-unsigned.apk'
def run(*args,**kw):
    subprocess.run(args,check=True,env=env,**kw)
run('node_modules/.bin/expo','export','-p','web','--output-dir',web,'--max-workers','2')
# The A9 banner has separate localized text nodes. Inspect the static English
# fallback, excluding scripts and styles that might contain unrelated labels.
page=(web/'index.html').read_text()
page=re.sub(r'<(script|style)\b.*?</\1>', '', page, flags=re.I|re.S)
visible=' '.join(html.unescape(re.sub('<[^>]*>', ' ', page)).split())
en=json.loads((app/'src/monitor/locales/en.json').read_text())
for key in ('header.data', 'header.offline', 'header.readOnly', 'tab.capital', 'tab.wallet'):
    if en[key].strip() not in visible:
        raise RuntimeError(f'Missing offline screen marker: {key}')
run(tools/'aapt2','compile','--dir',here/'res','-o',work/'resources.zip')
run(tools/'aapt2','link','-I',platform,'--manifest',here/'AndroidManifest.xml',
    '--java',work,'-o',work/'base.apk',work/'resources.zip')
package=work/'com/clmmbands/monitor/beta/offline'
run(jdk/'bin/javac','--release','17','-classpath',platform,'-d',work,package/'R.java',here/'MonitorActivity.java')
run(tools/'d8','--lib',platform,'--min-api','26','--output',work,
    *sorted(package.glob('MonitorActivity*.class')),*sorted(package.glob('R*.class')))
with zipfile.ZipFile(work/'base.apk','a') as apk:
    apk.write(work/'classes.dex','classes.dex')
    for path in sorted(web.rglob('*')):
        if path.is_file() and path.suffix in {'.html','.js','.jpg','.css','.png','.ico'}:
            if path.suffix=='.js':
                assert not any(x in path.read_bytes() for x in [b'solana:signMessage',b'signTransaction',b'api.mainnet-beta.solana.com',b'getTokenAccountsByOwner',b'rebalance_prepare'])
            apk.write(path,'assets/'+str(path.relative_to(web)),zipfile.ZIP_DEFLATED)
run(tools/'zipalign','4',work/'base.apk',out)
run(tools/'zipalign','-c','4',out)
run(tools/'aapt','dump','permissions',out)
print(out,hashlib.sha256(out.read_bytes()).hexdigest())
