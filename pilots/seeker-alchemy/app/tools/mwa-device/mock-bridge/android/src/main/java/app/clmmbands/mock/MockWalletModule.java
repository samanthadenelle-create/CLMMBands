package app.clmmbands.mock;

import android.app.Activity;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import com.facebook.react.bridge.Arguments;
import com.facebook.react.bridge.LifecycleEventListener;
import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReactMethod;
import com.facebook.react.bridge.ReadableMap;
import com.facebook.react.bridge.ReadableMapKeySetIterator;
import com.facebook.react.bridge.ReadableType;
import com.facebook.react.bridge.WindowFocusChangeListener;
import com.facebook.react.bridge.WritableArray;
import com.facebook.react.bridge.WritableMap;
import com.facebook.react.common.LifecycleState;
import java.lang.ref.WeakReference;
import java.util.function.Consumer;

public final class MockWalletModule extends ReactContextBaseJavaModule
        implements LifecycleEventListener, WindowFocusChangeListener {
    private final ReactApplicationContext context;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final MockSession session = new MockSession();
    private final Runnable timeout = this::cancel;
    private volatile boolean invalidated;

    // Only the main thread owns these fields and performs transitions.
    private WeakReference<Activity> host;
    private MockWalletActivity.Prompt prompt;
    private Reply pending;
    private boolean paused;
    private boolean approved;

    MockWalletModule(ReactApplicationContext context) {
        super(context);
        this.context = context;
    }

    @Override
    public String getName() {
        return "ClmmMockWallet";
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
        main.post(() -> {
            cancel();
            session.invalidate();
        });
        super.invalidate();
    }

    private static final class Reply {
        private Promise promise;

        Reply(Promise promise) {
            this.promise = promise;
        }

        void finish(Object result) {
            Promise target = promise;
            if (target == null) return;
            promise = null;
            try {
                if (result == null) target.reject("MOCK_DECLINED", "Mock handoff unavailable.");
                else target.resolve(result);
            } catch (RuntimeException ignored) {
                // A detached React instance cannot receive a second settlement.
            }
        }
    }

    private void enqueue(Promise promise, Consumer<Reply> action) {
        Reply reply = new Reply(promise);
        if (!main.post(() -> {
            try {
                if (invalidated) reply.finish(null);
                else action.accept(reply);
            } catch (RuntimeException ignored) {
                cancel();
                reply.finish(null);
            }
        })) reply.finish(null);
    }

    private boolean foreground(Activity activity) {
        return !invalidated && context.hasActiveReactInstance()
                && context.getLifecycleState() == LifecycleState.RESUMED
                && activity == context.getCurrentActivity()
                && MockWalletActivity.available(activity) && activity.hasWindowFocus();
    }

    @ReactMethod
    public void startSession(ReadableMap config, Promise promise) {
        enqueue(promise, reply -> {
            Activity activity = context.getCurrentActivity();
            if (config != null) {
                reply.finish(null);
                return;
            }
            WritableMap version = Arguments.createMap();
            version.putString("protocol_version", "v1");
            if (!session.start(SystemClock.elapsedRealtime(), foreground(activity))) {
                reply.finish(null);
                return;
            }
            host = new WeakReference<>(activity);
            if (!main.postDelayed(timeout, MockSession.TIMEOUT_MS)) {
                cancel();
                session.end();
                reply.finish(null);
                return;
            }
            reply.finish(version);
        });
    }

    private static boolean exactly(ReadableMap map, String... keys) {
        if (map == null) return false;
        for (String key : keys) if (!map.hasKey(key)) return false;
        ReadableMapKeySetIterator iterator = map.keySetIterator();
        for (int i = 0; i < keys.length; i++) iterator.nextKey();
        return !iterator.hasNextKey();
    }

    private static boolean allowed(String method, ReadableMap params) {
        if (!"authorize".equals(method) || !exactly(params, "identity", "chain")
                || params.getType("chain") != ReadableType.String
                || !"solana:mainnet".equals(params.getString("chain"))
                || params.getType("identity") != ReadableType.Map) return false;
        ReadableMap identity = params.getMap("identity");
        return exactly(identity, "name") && identity.getType("name") == ReadableType.String
                && "CLMMBands Beta".equals(identity.getString("name"));
    }

    @ReactMethod
    public void invoke(String method, ReadableMap params, Promise promise) {
        enqueue(promise, reply -> {
            if (host == null || pending != null) {
                reply.finish(null);
                return;
            }
            if (!allowed(method, params)) {
                cancel();
                reply.finish(null);
                return;
            }
            Activity activity = host.get();
            int ticket = session.authorize(SystemClock.elapsedRealtime(), foreground(activity));
            if (ticket < 0) {
                cancel();
                reply.finish(null);
                return;
            }
            pending = reply;
            prompt = new MockWalletActivity.Prompt(this, ticket);
            prompt.launch(activity);
        });
    }

    @ReactMethod
    public void endSession(Promise promise) {
        enqueue(promise, reply -> {
            cancel();
            session.end();
            reply.finish(true);
        });
    }

    boolean isWaitingFor(MockWalletActivity.Prompt source) {
        return !invalidated && source == prompt && pending != null && !approved;
    }

    void decide(MockWalletActivity.Prompt source, boolean approval) {
        if (source != prompt) return;
        if (!approval || !isWaitingFor(source) || !paused) {
            cancel();
            return;
        }
        approved = true;
        try {
            source.close();
        } catch (RuntimeException ignored) {
            cancel();
        }
    }

    @Override
    public void onHostPause() {
        if (pending == null || paused || approved) cancel();
        else {
            session.pause();
            paused = true;
        }
    }

    @Override
    public void onHostDestroy() {
        cancel();
    }

    @Override
    public void onHostResume() {
        if (!paused) return;
        if (!approved) cancel();
        else finishIfForeground();
    }

    @Override
    public void onWindowFocusChange(boolean focus) {
        if (!focus && (pending == null || approved)) cancel();
        if (focus && approved) finishIfForeground();
    }

    // Focus and resume can arrive in either order. Keep the original deadline
    // and the original host identity through both, even after an explicit tap.
    private void finishIfForeground() {
        try {
            if (context.getLifecycleState() != LifecycleState.RESUMED) return;
            Activity activity = host.get();
            if (activity == null || activity != context.getCurrentActivity()) {
                cancel();
                return;
            }
            if (!activity.hasWindowFocus()) return;
            if (!foreground(activity)
                    || !session.complete(prompt.ticket, true, SystemClock.elapsedRealtime())) {
                cancel();
                return;
            }
            WritableMap result = syntheticAccounts();
            Reply reply = pending;
            clear();
            reply.finish(invalidated ? null : result);
        } catch (RuntimeException ignored) {
            cancel();
        }
    }

    private static WritableMap syntheticAccounts() {
        WritableArray accounts = Arguments.createArray();
        for (String address : new String[] {
                "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=",
                "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI="
        }) {
            WritableMap account = Arguments.createMap();
            account.putString("address", address);
            accounts.pushMap(account);
        }
        WritableMap result = Arguments.createMap();
        result.putString("auth_token", "mock-only");
        result.putArray("accounts", accounts);
        return result;
    }

    private void cancel() {
        Reply reply = pending;
        session.pause();
        if (prompt != null) session.complete(prompt.ticket, false, SystemClock.elapsedRealtime());
        clear();
        if (reply != null) reply.finish(null);
    }

    private void clear() {
        main.removeCallbacks(timeout);
        host = null;
        pending = null;
        paused = false;
        approved = false;
        MockWalletActivity.Prompt previous = prompt;
        prompt = null;
        if (previous != null) {
            try {
                previous.close();
            } catch (RuntimeException ignored) {
                // The decision callback was detached before finishing the window.
            }
        }
    }
}
