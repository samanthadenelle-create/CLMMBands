package app.clmmbands.alchemy;

import com.facebook.react.ReactPackage;
import com.facebook.react.bridge.NativeModule;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.uimanager.ViewManager;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;

public final class AlchemyPilotPackage implements ReactPackage {
    @Override
    public List<NativeModule> createNativeModules(ReactApplicationContext context) {
        if (!"com.clmmbands.monitor.beta.alchemypilot".equals(context.getPackageName())) {
            return Collections.emptyList();
        }
        return Arrays.asList(new AlchemyPilotModule(context), new PilotWalletModule(context));
    }

    @Override
    @SuppressWarnings("rawtypes")
    public List<ViewManager> createViewManagers(ReactApplicationContext context) {
        return Collections.emptyList();
    }
}
