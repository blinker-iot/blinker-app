package tech.diandeng.iot;

import android.content.res.Configuration;
import android.graphics.drawable.ColorDrawable;
import android.os.Build;
import android.view.View;
import android.view.Window;
import android.view.WindowInsets;
import androidx.core.view.WindowCompat;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * SystemBars changes icon appearance, but its window background follows the
 * system DayNight theme. The App has an independent theme. On Android 15+
 * Capacitor may put the status bar above the WebView in native padding.
 */
@CapacitorPlugin(name = "BlinkerStatusBar")
public final class BlinkerStatusBar extends Plugin {
    private View decor;
    private ColorDrawable backdrop;
    private boolean dark;
    private boolean disposed;
    private final View.OnLayoutChangeListener layout =
        (view, l, t, r, b, oldL, oldT, oldR, oldB) -> resize();
    private final Runnable reapply = () -> {
        if (decor != null && !disposed) apply();
    };

    static int background(boolean dark) {
        return dark ? 0xff071b2e : 0xfff7f9fc;
    }

    static int visibleHeight(int insetTop, int windowHeight) {
        return Math.max(0, Math.min(insetTop, windowHeight));
    }

    @PluginMethod
    public void setTheme(PluginCall call) {
        Boolean requested = call.getBoolean("dark");
        if (requested == null) {
            call.reject("THEME_REQUIRED");
            return;
        }
        getBridge().executeOnMainThread(() -> {
            if (disposed || getActivity().isDestroyed()) {
                call.reject("WINDOW_UNAVAILABLE");
                return;
            }
            try {
                dark = requested;
                if (decor == null) decor = getActivity().getWindow().getDecorView();
                apply();
                call.resolve();
            } catch (RuntimeException unavailable) {
                call.reject("WINDOW_UNAVAILABLE");
            }
        });
    }

    @SuppressWarnings("deprecation")
    private void apply() {
        Window window = getActivity().getWindow();
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.VANILLA_ICE_CREAM) {
            window.setStatusBarColor(background(dark));
        } else {
            if (backdrop == null) {
                // Drawable, not a View: never handles touches or changes layout.
                backdrop = new ColorDrawable(background(dark));
                decor.getOverlay().add(backdrop);
                decor.addOnLayoutChangeListener(layout);
            }
            backdrop.setColor(background(dark));
            resize();
        }
        WindowCompat.getInsetsController(window, decor).setAppearanceLightStatusBars(!dark);
    }

    private void resize() {
        if (backdrop == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.VANILLA_ICE_CREAM) return;
        WindowInsets insets = decor.getRootWindowInsets();
        int top = insets == null ? 0 : insets.getInsets(WindowInsets.Type.statusBars()).top;
        backdrop.setBounds(0, 0, decor.getWidth(), visibleHeight(top, decor.getHeight()));
    }

    @Override protected void handleOnConfigurationChanged(Configuration configuration) {
        if (decor != null) {
            decor.removeCallbacks(reapply);
            decor.post(reapply);
        }
    }

    @Override protected void handleOnDestroy() {
        disposed = true;
        if (decor == null) return;
        decor.removeCallbacks(reapply);
        if (backdrop != null) {
            decor.removeOnLayoutChangeListener(layout);
            decor.getOverlay().remove(backdrop);
            backdrop = null;
        }
        decor = null;
    }
}
