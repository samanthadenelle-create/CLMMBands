package app.clmmbands.alchemy;

import android.app.Activity;
import android.app.KeyguardManager;
import android.content.ComponentName;
import android.content.Intent;
import android.content.pm.ActivityInfo;
import android.content.pm.ResolveInfo;
import android.util.Base64;
import android.content.pm.PackageManager;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import com.facebook.react.bridge.LifecycleEventListener;
import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.Arguments;
import com.facebook.react.bridge.WritableArray;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReactMethod;
import com.facebook.react.bridge.WindowFocusChangeListener;
import com.facebook.react.common.LifecycleState;
import com.solana.mobilewalletadapter.clientlib.protocol.MobileWalletAdapterClient;
import com.solana.mobilewalletadapter.clientlib.scenario.LocalAssociationIntentCreator;
import com.solana.mobilewalletadapter.clientlib.scenario.LocalAssociationScenario;
import java.lang.ref.WeakReference;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

public final class PilotWalletModule extends ReactContextBaseJavaModule
        implements LifecycleEventListener, WindowFocusChangeListener {
    private static final int TIMEOUT_MS = 90_000;
    private static final String CHAIN = "solana:mainnet";

    private final ReactApplicationContext context;
    private final Handler main = new Handler(Looper.getMainLooper());
    private volatile boolean invalidated;

    // Main thread only. Keep the lock across React context replacements and
    // cancellation until the previous worker has finished closing its association.
    private static boolean occupied;
    private Attempt pending;

    PilotWalletModule(ReactApplicationContext context) {
        super(context);
        this.context = context;
    }

    @Override
    public String getName() {
        return "ClmmPilotWallet";
    }

    @Override
    public void initialize() {
        super.initialize();
        context.addLifecycleEventListener(this);
        context.addWindowFocusChangeListener(this);
    }

    @Override
    public void invalidate() {
        invalidated = true;
        context.removeWindowFocusChangeListener(this);
        context.removeLifecycleEventListener(this);
        main.post(this::cancel);
        super.invalidate();
    }

    @ReactMethod
    public void authorizeAccounts(Promise promise) {
        long started = SystemClock.elapsedRealtime();
        if (!main.post(() -> begin(promise, started))) reply(promise, null);
    }

    private static void reply(Promise promise, String[] accounts) {
        try {
            if (accounts == null) {
                promise.reject("WALLET_UNAVAILABLE", "Wallet approval unavailable.");
            } else {
                WritableArray result = Arguments.createArray();
                for (String account : accounts) result.pushString(account);
                promise.resolve(result);
            }
        } catch (RuntimeException ignored) {
            // A detached React instance cannot receive a second settlement.
        }
    }

    private boolean foreground(Activity activity) {
        if (invalidated || !context.hasActiveReactInstance()
                || context.getLifecycleState() != LifecycleState.RESUMED
                || activity == null || activity != context.getCurrentActivity()
                || activity.isFinishing() || activity.isDestroyed() || !activity.hasWindowFocus()) {
            return false;
        }
        PowerManager power = activity.getSystemService(PowerManager.class);
        KeyguardManager lock = activity.getSystemService(KeyguardManager.class);
        return power != null && power.isInteractive() && lock != null
                && !lock.isKeyguardLocked() && !lock.isDeviceLocked();
    }

    private void begin(Promise promise, long started) {
        if (occupied || invalidated) {
            reply(promise, null);
            return;
        }
        try {
            Activity host = context.getCurrentActivity();
            if (!foreground(host)) {
                reply(promise, null);
                return;
            }
            Attempt attempt = new Attempt(host, promise, started);
            occupied = true;
            pending = attempt;
            if (!main.postDelayed(attempt.timeout, attempt.remaining())) {
                cancel();
                return;
            }
            Thread worker = new Thread(attempt::run, "ClmmPilotAssociation");
            worker.start();
            attempt.worker = worker;
        } catch (Exception | LinkageError ignored) {
            if (pending == null) reply(promise, null);
            else cancel();
        }
    }

    private final class Attempt {
        final WeakReference<Activity> host;
        final long started;
        final Runnable timeout = () -> finish(false);
        volatile boolean cancelled;

        // These fields are only accessed on the main thread.
        Promise promise;
        Thread worker;
        boolean launched;
        boolean paused;
        boolean resumed;
        boolean blurred;
        boolean refocused;
        String[] approvedAccounts;

        Attempt(Activity host, Promise promise, long started) {
            this.host = new WeakReference<>(host);
            this.promise = promise;
            this.started = started;
        }

        long remaining() throws TimeoutException {
            long age = SystemClock.elapsedRealtime() - started;
            if (cancelled || invalidated || age < 0 || age >= TIMEOUT_MS) throw new TimeoutException();
            return TIMEOUT_MS - age;
        }

        boolean launch(Intent intent) throws Exception {
            Activity activity = host.get();
            if (pending != this || !foreground(activity)) return false;
            PackageManager pm = activity.getPackageManager();
            List<ResolveInfo> handlers = pm.queryIntentActivities(intent, PackageManager.MATCH_DEFAULT_ONLY);
            if (handlers.isEmpty()) return false;
            Intent launch = intent;
            if (handlers.size() == 1) {
                ActivityInfo info = handlers.get(0).activityInfo;
                if (info == null || !info.exported || !info.enabled || !info.applicationInfo.enabled) return false;
                launch.setComponent(new ComponentName(info.packageName, info.name));
            } else {
                launch = Intent.createChooser(intent, "Choose your Solana wallet");
            }
            remaining();
            if (!foreground(activity)) return false;
            launched = true;
            activity.startActivity(launch);
            return true;
        }

        // Only validated public addresses leave this association. The wallet token
        // and optional account metadata stay within the clientlib result.
        String[] authorize() throws Exception {
            remaining();
            LocalAssociationScenario scenario = new LocalAssociationScenario(TIMEOUT_MS);
            try {
                Intent intent = LocalAssociationIntentCreator.createAssociationIntent(
                        null, scenario.getPort(), scenario.getSession());
                FutureTask<Boolean> open = new FutureTask<>(() -> launch(intent));
                if (!main.post(open)) return null;
                try {
                    if (!open.get(remaining(), TimeUnit.MILLISECONDS)) return null;
                } finally {
                    main.removeCallbacks(open);
                }
                remaining();
                MobileWalletAdapterClient client = scenario.start().get(remaining(), TimeUnit.MILLISECONDS);
                remaining();
                MobileWalletAdapterClient.AuthorizationResult result = client.authorize(
                        null, null, "CLMMBands Private Pilot", CHAIN, null, null, null, null
                ).get(remaining(), TimeUnit.MILLISECONDS);
                if (result == null || result.authToken == null || result.authToken.isEmpty()
                        || result.authToken.length() > 8192 || result.authToken.trim().isEmpty()
                        || result.accounts == null || result.accounts.length == 0 || result.accounts.length > 32)
                    return null;
                String[] addresses = new String[result.accounts.length];
                Set<String> unique = new HashSet<>();
                for (int i = 0; i < addresses.length; i++) {
                    MobileWalletAdapterClient.AuthorizationResult.AuthorizedAccount account = result.accounts[i];
                    if (account == null || account.publicKey == null || account.publicKey.length != 32) return null;
                    if (account.chains != null) {
                        if (account.chains.length > 32) return null;
                        boolean mainnet = false;
                        for (String chain : account.chains) {
                            if (chain == null || chain.trim().isEmpty()) return null;
                            if (CHAIN.equals(chain)) mainnet = true;
                        }
                        if (!mainnet) return null;
                    }
                    addresses[i] = Base64.encodeToString(account.publicKey, Base64.NO_WRAP);
                    if (!unique.add(addresses[i])) return null;
                }
                return addresses;
            } finally {
                // Closing the socket lets the wallet return. Its intent handler
                // can finish before approval, so no Activity result is trusted.
                var closing = scenario.close();
                if (!cancelled && !invalidated) closing.get(remaining(), TimeUnit.MILLISECONDS);
            }
        }

        void run() {
            String[] accepted;
            try {
                accepted = authorize();
            } catch (Exception | LinkageError ignored) {
                accepted = null;
            }
            final String[] addresses = accepted;
            main.post(() -> {
                worker = null;
                if (pending != this) {
                    occupied = false;
                } else if (addresses == null) {
                    finish(false);
                } else {
                    approvedAccounts = addresses;
                    checkReturn();
                }
            });
        }

        // Authorization, focus and resume may arrive in any order.
        void checkReturn() {
            try {
                remaining();
                Activity activity = host.get();
                if (activity == null || activity.isDestroyed() || activity.isFinishing()
                        || (resumed && activity != context.getCurrentActivity())) {
                    finish(false);
                    return;
                }
                if (approvedAccounts == null || !resumed || (blurred && !refocused)) return;
                if (!activity.hasWindowFocus() || context.getLifecycleState() != LifecycleState.RESUMED) return;
                finish(foreground(activity));
            } catch (Exception ignored) {
                finish(false);
            }
        }

        void finish(boolean success) {
            if (pending != this) return;
            pending = null;
            main.removeCallbacks(timeout);
            Promise target = promise;
            promise = null;
            if (worker == null) occupied = false;
            else {
                cancelled = true;
                worker.interrupt();
            }
            long age = SystemClock.elapsedRealtime() - started;
            reply(target, success && !invalidated && age >= 0 && age < TIMEOUT_MS ? approvedAccounts : null);
            approvedAccounts = null;
        }
    }

    private void cancel() {
        if (pending != null) pending.finish(false);
    }

    @Override
    public void onHostDestroy() {
        cancel();
    }

    @Override
    public void onHostPause() {
        if (pending == null) return;
        if (!pending.launched || pending.paused) cancel();
        else pending.paused = true;
    }

    @Override
    public void onHostResume() {
        if (pending == null || !pending.paused) return;
        pending.resumed = true;
        pending.checkReturn();
    }

    @Override
    public void onWindowFocusChange(boolean focus) {
        if (pending == null) return;
        if (!focus) {
            if (!pending.launched || pending.refocused) cancel();
            else pending.blurred = true;
        } else {
            if (pending.blurred) pending.refocused = true;
            pending.checkReturn();
        }
    }
}
