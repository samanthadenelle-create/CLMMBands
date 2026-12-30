package com.clmmbands.monitor.beta.offline;

import android.app.Activity;
import android.content.Intent;
import android.content.ActivityNotFoundException;
import android.os.Bundle;
import android.webkit.*;
import android.widget.Toast;
import java.io.*;

// A local host for the Expo export. Never grant JavaScript a native bridge.
public final class MonitorActivity extends Activity {
  private static final String ORIGIN = "https://appassets.androidplatform.net/";
  private WebView page;

  @Override public void onCreate(Bundle state) {
    super.onCreate(state);
    page = new WebView(this);
    page.setBackgroundColor(0xff021015);
    android.widget.FrameLayout root = new android.widget.FrameLayout(this);
    root.setBackgroundColor(0xff021015);
    root.addView(page);
    root.setOnApplyWindowInsetsListener((v,i)->{
      v.setPadding(i.getSystemWindowInsetLeft(), i.getSystemWindowInsetTop(),
                   i.getSystemWindowInsetRight(), i.getSystemWindowInsetBottom());
      return i;
    });
    WebSettings settings = page.getSettings();
    settings.setAllowFileAccess(false);
    settings.setAllowContentAccess(false);
    settings.setBlockNetworkLoads(true);
    settings.setJavaScriptEnabled(true);
    page.setWebViewClient(new WebViewClient() {
      @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
        String url=request.getUrl().toString();
        String path=request.getUrl().getPath();
        if(url.startsWith(ORIGIN) && path!=null && !path.contains("..")) {
          String file=path.equals("/")?"index.html":path.substring(1);
          String mime=file.endsWith(".js")?"application/javascript":file.endsWith(".jpg")?"image/jpeg":
            file.endsWith(".png")?"image/png":file.endsWith(".css")?"text/css":"text/html";
          try { return new WebResourceResponse(mime,mime.startsWith("image")?null:"UTF-8",getAssets().open(file)); }
          catch(IOException missing) { /* Always fail closed. */ }
        }
        return new WebResourceResponse("text/plain","UTF-8",404,"Missing",null,new ByteArrayInputStream(new byte[0]));
      }
      @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
        if(req.isForMainFrame() && req.hasGesture() && "https://www.orca.so/portfolio".equals(req.getUrl().toString())) {
          try { startActivity(new Intent(Intent.ACTION_VIEW,req.getUrl()).addCategory(Intent.CATEGORY_BROWSABLE)); }
          catch(ActivityNotFoundException e) { Toast.makeText(MonitorActivity.this,R.string.no_browser,Toast.LENGTH_SHORT).show(); }
        }
        return true;
      }
    });
    setContentView(root);
    page.loadUrl(ORIGIN);
  }
  @Override public void onPause(){ page.onPause(); super.onPause(); }
  @Override public void onResume(){ super.onResume(); page.onResume(); }
  @Override public void onDestroy(){ page.destroy(); super.onDestroy(); }
}
