package tech.diandeng.iot;

import android.view.Display;
import android.view.Surface;
import android.view.View;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/** Current output mode of the display hosting this WebView, in rotated pixels. */
@CapacitorPlugin(name = "BlinkerDisplayInfo")
public class BlinkerDisplayInfo extends Plugin {
    static int[] orientedSize(int width, int height, int rotation) {
        if (width <= 0 || height <= 0) return null;
        switch (rotation) {
            case Surface.ROTATION_0:
            case Surface.ROTATION_180:
                return new int[] { width, height };
            case Surface.ROTATION_90:
            case Surface.ROTATION_270:
                return new int[] { height, width };
            default:
                return null;
        }
    }

    @PluginMethod
    public void getSize(PluginCall call) {
        getBridge().executeOnMainThread(() -> {
            try {
                // View.getDisplay() follows the activity even on an external display.
                // Mode dimensions use the display's natural orientation, not window bounds.
                View view = getBridge().getWebView();
                Display display = view == null ? null : view.getDisplay();
                if (display != null && display.isValid()) {
                    Display.Mode mode = display.getMode();
                    int[] size = orientedSize(mode.getPhysicalWidth(), mode.getPhysicalHeight(), display.getRotation());
                    if (size != null) {
                        JSObject response = new JSObject();
                        response.put("pixelWidth", size[0]);
                        response.put("pixelHeight", size[1]);
                        call.resolve(response);
                        return;
                    }
                }
            } catch (RuntimeException unavailable) {
                // A display can be detached during the request.
            }
            call.reject("DISPLAY_SIZE_UNAVAILABLE");
        });
    }
}
