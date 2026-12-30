package app.clmmbands.official;

import android.content.Context;
import android.content.pm.ApplicationInfo;
import com.facebook.react.ReactPackage;
import com.facebook.react.bridge.NativeModule;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.uimanager.ViewManager;
import java.util.Collections;
import java.util.List;

public final class OfficialMockPackage implements ReactPackage {
    static boolean isTestHost(Context context) {
        return "com.clmmbands.monitor.beta.officialtest".equals(context.getPackageName())
                && (context.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
    }

    @Override
    @SuppressWarnings("deprecation")
    public List<NativeModule> createNativeModules(ReactApplicationContext context) {
        if (!isTestHost(context)) return Collections.emptyList();
        return Collections.singletonList(new OfficialWalletModule(context));
    }

    @Override
    @SuppressWarnings("rawtypes")
    public List<ViewManager> createViewManagers(ReactApplicationContext context) {
        return Collections.emptyList();
    }
}
