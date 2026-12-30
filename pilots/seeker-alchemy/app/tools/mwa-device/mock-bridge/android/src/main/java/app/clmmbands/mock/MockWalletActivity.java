package app.clmmbands.mock;

import android.app.Activity;
import android.app.KeyguardManager;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.os.Binder;
import android.os.Bundle;
import android.os.IBinder;
import android.os.PowerManager;
import android.view.Gravity;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import java.lang.ref.WeakReference;

/** A private, same-process prompt. No URI, account data or grant in either direction. */
public final class MockWalletActivity extends Activity {
    private static final String EXTRA = "app.clmmbands.mock.prompt";

    // A local Binder round-trips by object identity. A proxy from another process
    // (including after process death) cannot become a Prompt. No RPC methods.
    static final class Prompt extends Binder {
        final int ticket;
        private MockWalletModule owner;
        private WeakReference<MockWalletActivity> screen;

        Prompt(MockWalletModule owner, int ticket) {
            this.owner = owner;
            this.ticket = ticket;
        }

        void launch(Activity host) {
            Bundle extras = new Bundle();
            extras.putBinder(EXTRA, this);
            host.startActivity(new Intent(host, MockWalletActivity.class).putExtras(extras));
        }

        private boolean attach(MockWalletActivity activity) {
            if (screen != null || owner == null || !owner.isWaitingFor(this)) return false;
            screen = new WeakReference<>(activity);
            return true;
        }

        private void answer(MockWalletActivity activity, boolean approve) {
            if (owner == null || screen == null || screen.get() != activity) return;
            owner.decide(this, approve);
        }

        void close() {
            owner = null;
            MockWalletActivity activity = screen == null ? null : screen.get();
            screen = null;
            if (activity != null) {
                activity.prompt = null;
                if (!activity.isFinishing() && !activity.isDestroyed()) activity.finish();
            }
        }
    }

    private Prompt prompt;
    private boolean resumed;
    private boolean focused;

    static boolean available(Activity activity) {
        if (activity == null || activity.isFinishing() || activity.isDestroyed()) return false;
        if ((activity.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) == 0) return false;
        PowerManager power = activity.getSystemService(PowerManager.class);
        KeyguardManager lock = activity.getSystemService(KeyguardManager.class);
        return power != null && power.isInteractive() && lock != null
                && !lock.isKeyguardLocked() && !lock.isDeviceLocked();
    }

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        try {
            Bundle extras = getIntent().getExtras();
            IBinder binder = extras == null ? null : extras.getBinder(EXTRA);
            if (!(binder instanceof Prompt) || !((Prompt) binder).attach(this)) {
                finish();
                return;
            }
            prompt = (Prompt) binder;
            if (saved != null || !available(this)) {
                answer(false);
                return;
            }
            showChoices();
        } catch (RuntimeException ignored) {
            answer(false);
            finish();
        }
    }

    private void showChoices() {
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setFitsSystemWindows(true);
        LinearLayout content = new LinearLayout(this);
        content.setOrientation(LinearLayout.VERTICAL);
        content.setGravity(Gravity.CENTER_VERTICAL);
        int padding = Math.round(24 * getResources().getDisplayMetrics().density);
        content.setPadding(padding, padding, padding, padding);

        TextView heading = new TextView(this);
        heading.setText("Mock wallet");
        heading.setTextSize(26);
        content.addView(heading);
        TextView message = new TextView(this);
        message.setText("Share two synthetic accounts with CLMMBands Beta? "
                + "This offline test uses no real wallet or funds.");
        message.setTextSize(17);
        message.setPadding(0, padding, 0, padding);
        content.addView(message);
        content.addView(choice("Decline", false));
        content.addView(choice("Approve", true));
        scroll.addView(content);
        setContentView(scroll);
    }

    private Button choice(String label, boolean approval) {
        Button button = new Button(this);
        button.setText(label);
        button.setFilterTouchesWhenObscured(true);
        button.setOnClickListener(view -> answer(approval));
        return button;
    }

    private void answer(boolean approval) {
        if (prompt == null) return;
        boolean approve = false;
        try {
            approve = approval && resumed && focused && hasWindowFocus() && available(this);
        } catch (RuntimeException ignored) {
            // Uncertain device state is a decline.
        }
        prompt.answer(this, approve);
    }

    @Override
    protected void onResume() {
        super.onResume();
        resumed = true;
    }

    @Override
    public void onWindowFocusChanged(boolean focus) {
        super.onWindowFocusChanged(focus);
        if (focused && !focus) answer(false);
        focused = focus;
    }

    @Override
    protected void onPause() {
        resumed = false;
        answer(false);
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        answer(false);
        super.onDestroy();
    }
}
