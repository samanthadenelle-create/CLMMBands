# Rebuilding the private APK

The app and its nested MWA SDK each have their own lockfile. Use a disposable working directory, copies of the matching installed node_modules for both packages, and the supplied native-host directory. The verified toolchain used macOS ARM64, JDK 17, Gradle 9.4.1, Android platform 37.0, Android build tools 37.0.0, NDK 27.1.12297006 and CMake 3.30.5. The staging machine already had the corresponding Maven and npm dependencies. A fresh checkout needs an equivalent approved toolchain. No Alchemy credential is a build input.

1. Copy app/ to a scratch directory. Set BUILD_APP to that copy's absolute path. Copy native-host/ inside the copy as android/. Supply the two dependency trees matching app/package-lock.json and app/tools/mwa-device/package-lock.json. Set PILOT_BUILD_TOOLS to the absolute path of this build/ folder. Supply JAVA_HOME, ANDROID_HOME, an isolated GRADLE_USER_HOME with the approved Maven cache, and a separate Android user home.
2. Set CLMM_ALCHEMY_PILOT=1, NODE_ENV=production, CI=1, EXPO_OFFLINE=1, EXPO_NO_DOTENV=1 and EXPO_NO_TELEMETRY=1. Omit the other CLMM wallet/demo flags entirely. Choose an empty BUNDLE_DIR outside the app tree and create its assets/ directory. The verified build used the production Metro bundle embedded in an unsigned debug ARM64 APK with the development server disabled in MainApplication.kt.
3. From BUILD_APP run the following.

```sh
node node_modules/expo/bin/cli export:embed \
  --entry-file node_modules/expo-router/entry.js --platform android \
  --dev false --minify true --max-workers 3 \
  --bundle-output "$BUNDLE_DIR/index.android.bundle" \
  --assets-dest "$BUNDLE_DIR/assets" --sourcemap-output "$BUNDLE_DIR/android.map"
mkdir -p android/app/src/main/assets
cp "$BUNDLE_DIR/index.android.bundle" android/app/src/main/assets/
cp -R "$BUNDLE_DIR/assets/." android/app/src/main/res/
cd android
gradle --offline --no-daemon --no-configuration-cache --max-workers=4 \
  -Porg.gradle.java.installations.auto-download=false \
  -Porg.gradle.java.installations.auto-detect=false \
  -Porg.gradle.java.installations.paths="$JAVA_HOME" \
  -Pandroid.builder.sdkDownload=false -Pkotlin.compiler.execution.strategy=in-process \
  -Preact.includeJitpackRepository=false -Preact.internal.reactNativeMavenMirrorEnabled=false \
  -PreactNativeArchitectures=arm64-v8a \
  -I "$PILOT_BUILD_TOOLS/no-sign.gradle" -I "$PILOT_BUILD_TOOLS/approved.gradle" \
  -I "$PILOT_BUILD_TOOLS/suffix.gradle" :app:assembleDebug
```

4. The provider artifact is android/app/build/outputs/apk/debug/app-debug-unsigned.apk. Check that its DEX contains PilotWalletModule, AlchemyPilotModule and LocalAssociationScenario. The package must be com.clmmbands.monitor.beta.alchemypilot and its generated package list must register AlchemyPilotPackage. Check that the generated network-security configuration permits the local-wallet loopback and uses TLS for Alchemy. The fixture class OfflineArchiveFixture must be absent from this artifact.
5. For the offline emulator variant only, start from a separate scratch copy. Run node tools/offline/alchemyEmulatorFixture.cjs and save its stdout as OfflineArchiveFixture.java beside PilotHttp.java. Attach new OfflineArchiveFixture() as the first OkHttp application interceptor using addInterceptor. Change the screen subtitle to “Offline fixture test” and rebuild the bundle and APK. This substitution happens at build time. The interceptor serves frozen synthetic bytes without opening a socket. Keep the generated Java outside the source checkpoint, verify its presence in this variant’s DEX, and use a disposable signing key solely for the device rehearsal.
6. Run each tools/offline/*.test.cjs and tools/mwa-device/sdk.test.cjs in its own Node process with node --permission --allow-fs-read="$BUILD_APP" --test --test-isolation=none FILE. Then run node node_modules/typescript/bin/tsc --noEmit --pretty false --strict -p tsconfig.json from BUILD_APP. The fixture suite checks two direct positions, two bundled positions and one shared pool. Neither Node nor the emulator needs an Alchemy key to run those checks.

Keep the device operator’s JWT and the issuer key outside source, build commands, logs and release packages. The operator uses the native token-entry dialog after selecting a test account. Obtain separate authorization and review before a live read or device distribution.
