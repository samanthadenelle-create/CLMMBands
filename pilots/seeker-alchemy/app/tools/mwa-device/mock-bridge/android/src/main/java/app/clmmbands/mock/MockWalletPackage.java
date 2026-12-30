package app.clmmbands.mock;

import android.content.pm.ApplicationInfo;
import com.facebook.react.ReactPackage;
import com.facebook.react.bridge.NativeModule;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.uimanager.ViewManager;
import java.util.Collections;
import java.util.List;

public final class MockWalletPackage implements ReactPackage {
    @Override
    @SuppressWarnings("deprecation")
    public List<NativeModule> createNativeModules(ReactApplicationContext context) {
        if ((context.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) == 0) {
            return Collections.emptyList();
        }
        return Collections.singletonList(new MockWalletModule(context));
    }

    @Override
    @SuppressWarnings("rawtypes")
    public List<ViewManager> createViewManagers(ReactApplicationContext context) {
        return Collections.emptyList();
    }
}
