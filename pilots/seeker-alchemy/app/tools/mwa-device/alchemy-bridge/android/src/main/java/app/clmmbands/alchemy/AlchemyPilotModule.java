package app.clmmbands.alchemy;

import android.app.Activity;
import android.app.AlertDialog;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.text.InputFilter;
import android.text.InputType;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import android.view.inputmethod.EditorInfo;
import android.widget.EditText;
import com.facebook.react.bridge.Arguments;
import com.facebook.react.bridge.LifecycleEventListener;
import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReactMethod;
import com.facebook.react.bridge.WritableMap;
import com.facebook.react.common.LifecycleState;
import java.io.IOException;
import okhttp3.Call;
import okhttp3.Callback;
import okhttp3.Response;

public final class AlchemyPilotModule extends ReactContextBaseJavaModule implements LifecycleEventListener {
    private final ReactApplicationContext context;
    private final Handler main = new Handler(Looper.getMainLooper());
    private volatile boolean invalidated;
    // Own session, prompt and cancellation on the Android UI thread.
    private PilotSessionToken token;
    private AlertDialog prompt;
    private Call flight;
    private double flightId;

    AlchemyPilotModule(ReactApplicationContext context) {
        super(context);
        this.context = context;
    }

    @Override
    public String getName() {
        return "ClmmAlchemyPilot";
    }

    @Override
    public void initialize() {
        super.initialize();
        context.addLifecycleEventListener(this);
    }

    @Override
    public void invalidate() {
        invalidated = true;
        context.removeLifecycleEventListener(this);
        clear();
        super.invalidate();
    }

    private Activity foreground() {
        Activity activity = context.getCurrentActivity();
        if (invalidated || !context.hasActiveReactInstance() || context.getLifecycleState() != LifecycleState.RESUMED
                || activity == null || activity.isFinishing() || activity.isDestroyed()) return null;
        return activity;
    }

    private static long now() {
        return System.currentTimeMillis() / 1000;
    }

    @ReactMethod
    public void configure(Promise reply) {
        main.post(() -> {
            Activity activity = foreground();
            if (activity == null || !activity.hasWindowFocus() || prompt != null || flight != null || PilotHttp.denied.get()) {
                reply.resolve(false);
                return;
            }
            token = null;
            EditText field = new EditText(activity);
            field.setSingleLine(true);
            field.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD
                    | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
            field.setImeOptions(EditorInfo.IME_FLAG_NO_EXTRACT_UI | EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING);
            field.setSaveEnabled(false);
            field.setFilters(new InputFilter[]{new InputFilter.LengthFilter(PilotSessionToken.MAX_CHARS)});
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                field.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                field.setImportantForContentCapture(View.IMPORTANT_FOR_CONTENT_CAPTURE_NO_EXCLUDE_DESCENDANTS);
            }
            AlertDialog dialog = new AlertDialog.Builder(activity)
                    .setTitle("Alchemy pilot access")
                    .setMessage("Enter the pilot operator's short-lived JWT. Use a trusted keyboard. "
                            + "Access expires when you leave the app or the token expires.")
                    .setView(field)
                    .setNegativeButton("Cancel", null)
                    .setPositiveButton("Use token", (whichDialog, button) -> {
                        if (prompt == whichDialog && foreground() == activity && !PilotHttp.denied.get()) {
                            token = PilotSessionToken.parse(field.getText().toString(), now());
                        }
                    }).create();
            dialog.setOnDismissListener(ignored -> {
                field.getText().clear();
                boolean accepted = prompt == dialog && token != null;
                if (prompt == dialog) prompt = null;
                reply.resolve(accepted);
            });
            try {
                Window window = dialog.getWindow();
                if (window == null) {
                    reply.resolve(false);
                    return;
                }
                window.addFlags(WindowManager.LayoutParams.FLAG_SECURE);
                prompt = dialog;
                dialog.show();
            } catch (RuntimeException unavailable) {
                prompt = null;
                reply.resolve(false);
            }
        });
    }

    @ReactMethod
    public void post(double id, String body, Promise reply) {
        main.post(() -> {
            Activity activity = foreground();
            if (activity == null || !activity.hasWindowFocus() || prompt != null || flight != null
                    || id < 1 || id > 9007199254740991d || id != Math.rint(id)
                    || token == null || !token.usable(now()) || !PilotHttp.available()) {
                unavailable(reply);
                return;
            }
            try {
                Call call = PilotHttp.call(body, token);
                flight = call;
                flightId = id;
                call.enqueue(new Callback() {
                    @Override
                    public void onFailure(Call call, IOException failure) {
                        settle(call, reply, 0, "");
                    }
                    @Override
                    public void onResponse(Call call, Response response) {
                        try (Response closeable = response) {
                            settle(call, reply, response.code(), PilotHttp.read(response));
                        } catch (IOException | RuntimeException failure) {
                            settle(call, reply, 0, "");
                        }
                    }
                });
            } catch (Exception failure) {
                flight = null;
                unavailable(reply);
            }
        });
    }

    private void settle(Call call, Promise reply, int status, String body) {
        main.post(() -> {
            boolean current = flight == call;
            if (current) flight = null;
            if (PilotHttp.denied.get()) {
                token = null;
                // A cancellation may have won after the interceptor observed a denial.
                if (status != 401 && status != 403) {
                    unavailable(reply);
                    return;
                }
            } else if (!current || call.isCanceled() || foreground() == null || status == 0) {
                unavailable(reply);
                return;
            }
            WritableMap result = Arguments.createMap();
            result.putInt("status", status);
            result.putString("body", body);
            reply.resolve(result);
        });
    }

    private static void unavailable(Promise reply) {
        reply.reject("PILOT_UNAVAILABLE", "Pilot read unavailable.");
    }

    @ReactMethod
    public void cancel(double id) {
        main.post(() -> {
            if (flight != null && flightId == id) flight.cancel();
        });
    }

    private void forget() {
        token = null;
        if (flight != null) flight.cancel();
        if (prompt != null) {
            AlertDialog dialog = prompt;
            prompt = null;
            dialog.dismiss();
        }
    }

    @ReactMethod
    public void clear() {
        if (Looper.myLooper() == Looper.getMainLooper()) forget();
        else main.post(this::forget);
    }

    @Override public void onHostResume() {}
    @Override public void onHostPause() { clear(); }
    @Override public void onHostDestroy() { clear(); }
}
