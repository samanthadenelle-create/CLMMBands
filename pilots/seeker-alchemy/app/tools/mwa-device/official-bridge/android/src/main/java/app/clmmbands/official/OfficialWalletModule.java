package app.clmmbands.official;

import android.app.Activity;
import android.app.KeyguardManager;
import android.content.ComponentName;
import android.content.Intent;
import android.content.pm.ActivityInfo;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import com.facebook.react.bridge.LifecycleEventListener;
import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReactMethod;
import com.facebook.react.bridge.WindowFocusChangeListener;
import com.facebook.react.common.LifecycleState;
import com.solana.mobilewalletadapter.clientlib.protocol.MobileWalletAdapterClient;
import com.solana.mobilewalletadapter.clientlib.scenario.LocalAssociationIntentCreator;
import com.solana.mobilewalletadapter.clientlib.scenario.LocalAssociationScenario;
import java.lang.ref.WeakReference;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

public final class OfficialWalletModule extends ReactContextBaseJavaModule
        implements LifecycleEventListener, WindowFocusChangeListener {
    private static final int TIMEOUT_MS = 90_000;
    private static final ComponentName WALLET = new ComponentName(
            "com.solana.mwallet", "com.solana.mwallet.MobileWalletAdapterIntentHandlerActivity");

    private final ReactApplicationContext context;
    private final Handler main = new Handler(Looper.getMainLooper());
    private volatile boolean invalidated;

    // Main thread only. Keep the lock across React context replacements and
    // cancellation until the previous worker has finished closing its association.
    private static boolean occupied;
    private Attempt pending;

    OfficialWalletModule(ReactApplicationContext context) {
        super(context);
        this.context = context;
    }

    @Override
    public String getName() {
        return "ClmmOfficialWallet";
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
    public void authorizeMock(Promise promise) {
        long started = SystemClock.elapsedRealtime();
        if (!main.post(() -> begin(promise, started))) reply(promise, false);
    }

    private static void reply(Promise promise, boolean approved) {
        try {
            if (approved) promise.resolve(true);
            else promise.reject("MOCK_DECLINED", "Mock handoff unavailable.");
        } catch (RuntimeException ignored) {
            // A detached React instance cannot receive a second settlement.
        }
    }

    private boolean foreground(Activity activity) {
        if (invalidated || !context.hasActiveReactInstance()
                || context.getLifecycleState() != LifecycleState.RESUMED
                || activity == null || activity != context.getCurrentActivity()
                || !OfficialMockPackage.isTestHost(activity)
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
            reply(promise, false);
            return;
        }
        try {
            Activity host = context.getCurrentActivity();
            if (!foreground(host)) {
                reply(promise, false);
                return;
            }
            Attempt attempt = new Attempt(host, promise, started);
            occupied = true;
            pending = attempt;
            if (!main.postDelayed(attempt.timeout, attempt.remaining())) {
                cancel();
                return;
            }
            Thread worker = new Thread(attempt::run, "OfficialMockAssociation");
            worker.start();
            attempt.worker = worker;
        } catch (Exception | LinkageError ignored) {
            if (pending == null) reply(promise, false);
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
        boolean approved;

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
            ActivityInfo info = pm.getActivityInfo(WALLET, 0);
            if (!info.enabled || !info.exported || !info.applicationInfo.enabled
                    || (info.applicationInfo.flags & ApplicationInfo.FLAG_DEBUGGABLE) == 0
                    || pm.checkSignatures(activity.getPackageName(), WALLET.getPackageName())
                    != PackageManager.SIGNATURE_MATCH) return false;

            remaining();
            if (!foreground(activity)) return false;
            launched = true;
            activity.startActivity(intent.setComponent(WALLET));
            return true;
        }

        // The worker owns the entire MWA association. Neither the authorization
        // result nor a wallet-provided error becomes part of a main-thread callback.
        boolean authorize() throws Exception {
            remaining();
            LocalAssociationScenario scenario = new LocalAssociationScenario(TIMEOUT_MS);
            try {
                Intent intent = LocalAssociationIntentCreator.createAssociationIntent(
                        null, scenario.getPort(), scenario.getSession());
                FutureTask<Boolean> open = new FutureTask<>(() -> launch(intent));
                if (!main.post(open)) return false;
                try {
                    if (!open.get(remaining(), TimeUnit.MILLISECONDS)) return false;
                } finally {
                    main.removeCallbacks(open);
                }
                remaining();
                MobileWalletAdapterClient client = scenario.start().get(remaining(), TimeUnit.MILLISECONDS);
                remaining();
                MobileWalletAdapterClient.AuthorizationResult result = client.authorize(
                        null, null, "CLMMBands Test", "solana:devnet", null, null, null, null
                ).get(remaining(), TimeUnit.MILLISECONDS);
                return result != null && result.authToken != null && !result.authToken.trim().isEmpty()
                        && result.accounts != null && result.accounts.length > 0
                        && result.accounts[0] != null && result.accounts[0].publicKey != null
                        && result.accounts[0].publicKey.length == 32;
            } finally {
                // Closing the socket lets the wallet return. Its intent handler
                // can finish before approval, so no Activity result is trusted.
                var closing = scenario.close();
                if (!cancelled && !invalidated) closing.get(remaining(), TimeUnit.MILLISECONDS);
            }
        }

        void run() {
            boolean accepted;
            try {
                accepted = authorize();
            } catch (Exception | LinkageError ignored) {
                accepted = false;
            }
            final boolean success = accepted;
            main.post(() -> {
                worker = null;
                if (pending != this) {
                    occupied = false;
                } else if (!success) {
                    finish(false);
                } else {
                    approved = true;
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
                if (!approved || !resumed || (blurred && !refocused)) return;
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
            reply(target, success && !invalidated && age >= 0 && age < TIMEOUT_MS);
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
