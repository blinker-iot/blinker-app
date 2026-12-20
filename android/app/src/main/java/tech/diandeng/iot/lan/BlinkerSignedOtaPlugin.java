package tech.diandeng.iot.lan;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.Intent;
import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import javax.net.SocketFactory;

// No generic TCP bridge, file paths, key import or automatic activation. The
// native picker and final confirmation are required even for a web module.
@CapacitorPlugin(name = "BlinkerSignedOta")
public final class BlinkerSignedOtaPlugin extends Plugin {
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final AtomicBoolean busy = new AtomicBoolean();
    private SignedOtaLedger ledger;
    private volatile boolean foreground = true;
    private volatile boolean destroyed;
    private AlertDialog prompt;
    private PluginCall picking;

    @Override public void load() {
        File directory = getContext().getNoBackupFilesDir();
        ledger = new SignedOtaLedger(new SignedOtaLedger.Store() {
            final File record = new File(directory, "signed-ota.pending");
            @Override public String read() throws IOException {
                if (Files.notExists(record.toPath())) return "";
                if (Files.size(record.toPath()) > 256) throw new IOException();
                return new String(Files.readAllBytes(record.toPath()), StandardCharsets.US_ASCII);
            }
            @Override public void save(String value) throws IOException {
                File next = new File(directory, "signed-ota.next");
                try (FileOutputStream out = new FileOutputStream(next)) {
                    out.write(value.getBytes(StandardCharsets.US_ASCII));
                    out.getFD().sync();
                }
                Files.move(next.toPath(), record.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
            }
        });
    }

    @PluginMethod public void pending(PluginCall call) {
        worker.execute(() -> {
            try {
                SignedOtaLedger.Entry entry = ledger.pending();
                JSObject result = new JSObject();
                if (entry != null) result.put("id", entry.id).put("mac", entry.mac).put("marker", entry.marker)
                    .put("sequence", entry.sequence).put("sha256", entry.digest).put("state", entry.state);
                call.resolve(result);
            } catch (IOException | RuntimeException error) { call.reject("RECEIPT_UNAVAILABLE"); }
        });
    }

    @PluginMethod public void acknowledge(PluginCall call) {
        if (!begin(call)) return;
        worker.execute(() -> {
            try {
                SignedOtaLedger.Entry entry = ledger.pending();
                if (entry == null || !entry.id.equals(call.getString("id"))) { finish(call, "STALE"); return; }
                confirm(call, "已核对设备启动状态？", entry.marker + " · " + entry.mac + "\n序号 " + entry.sequence +
                    "\n\n请先在设备上确认当前固件和启动分区。清除手机记录不会撤销写入或重启设备。",
                    "已核对，清除记录", () -> {
                        try { finish(call, ledger.clear(entry.id) ? "CLEARED" : "STALE"); }
                        catch (IOException | RuntimeException error) { finish(call, "RECEIPT_UNAVAILABLE"); }
                    }, () -> finish(call, "CANCELLED"));
            } catch (IOException | RuntimeException error) { finish(call, "RECEIPT_UNAVAILABLE"); }
        });
    }

    @PluginMethod public void chooseAndStage(PluginCall call) {
        if (!begin(call)) return;
        worker.execute(() -> {
            try {
                if (ledger.pending() != null) { finish(call, "PENDING"); return; }
                target(call).close();
            } catch (IOException error) { finish(call, "RECEIPT_UNAVAILABLE"); return; }
            catch (RuntimeException error) { finish(call, "INVALID_TARGET"); return; }
            getActivity().runOnUiThread(() -> {
                if (!active()) { finish(call, "CANCELLED"); return; }
                Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                    .setType("*/*").putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true).putExtra(Intent.EXTRA_LOCAL_ONLY, true);
                try {
                    picking = call;
                    startActivityForResult(call, intent, "onSelected");
                } catch (RuntimeException failure) { picking = null; finish(call, "PICKER_UNAVAILABLE"); }
            });
        });
    }

    @ActivityCallback private void onSelected(PluginCall call, ActivityResult result) {
        if (call == null || call != picking || destroyed) return;
        picking = null;
        Intent data = result.getData();
        if (result.getResultCode() != Activity.RESULT_OK || data == null) { finish(call, "CANCELLED"); return; }
        ClipData selected = data.getClipData();
        if (selected == null || selected.getItemCount() != 3) { finish(call, "INVALID_FILES"); return; }
        worker.execute(() -> prepare(call, selected));
    }

    private void prepare(PluginCall call, ClipData selected) {
        SignedOtaPackage files = target(call);
        try {
            for (int i = 0; i < 3; i++) {
                Uri uri = selected.getItemAt(i).getUri();
                if (uri == null || !"content".equals(uri.getScheme()) || uri.getAuthority() == null
                    || uri.getAuthority().startsWith(getContext().getPackageName() + ".")) throw new IOException();
                try (InputStream stream = getContext().getContentResolver().openInputStream(uri)) { files.add(stream); }
            }
            files.verify();
        } catch (IllegalArgumentException failure) {
            files.close();
            String code = failure.getMessage();
            finish(call, code != null && code.matches("INVALID_(FILES|MANIFEST|SIGNER|SIGNATURE|POLICY|IMAGE)|WRONG_DEVICE")
                ? code : "INVALID_FILES");
            return;
        } catch (IOException | RuntimeException failure) { files.close(); finish(call, "INVALID_FILES"); return; }

        SignedOtaRelease app = files.release;
        String details = app.chip + " · " + app.marker + " · 序号 " + app.sequence + "\n" +
            files.host + "  /  " + app.mac + "\n\n固件 SHA-256\n" + app.sha256 +
            "\n\n签名公钥 SHA-256\n" + files.pin +
            "\n\n仅在可信 Wi-Fi 内发送。传输未加密，回执不能证明启动成功。" +
            ("esp8266".equals(app.chip) ? "\nESP8266 没有自动回退槽。" : "");
        confirm(call, "确认发送已验签的固件", details, "仅发送一次", () -> stage(call, files),
            () -> { files.close(); finish(call, "CANCELLED"); });
    }

    private void stage(PluginCall call, SignedOtaPackage files) {
        String outcome;
        try (SignedOtaPackage scoped = files) {
            SignedOtaRelease app = scoped.release;
            outcome = ledger.stage(app.mac, app.marker, app.sequence, app.sha256, () -> {
                SocketFactory wifi = localWifi(scoped.address);
                if (wifi == null) return "NO_WIFI";
                return SignedOtaTransport.send(wifi, scoped.address, scoped.manifest, scoped.image);
            });
        } catch (IOException | RuntimeException failure) { outcome = "RECEIPT_UNAVAILABLE"; }
        finish(call, outcome);
    }

    private SocketFactory localWifi(byte[] address) {
        try {
            ConnectivityManager cm = getContext().getSystemService(ConnectivityManager.class);
            Network network = cm.getActiveNetwork();
            NetworkCapabilities caps = cm.getNetworkCapabilities(network);
            LinkProperties link = cm.getLinkProperties(network);
            if (caps == null || link == null || !caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
                || caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) return null;
            for (LinkAddress local : link.getLinkAddresses()) {
                if (LocalDestination.onLink(address, local.getAddress().getAddress(), local.getPrefixLength())
                    && network.equals(cm.getActiveNetwork()) && link.equals(cm.getLinkProperties(network)) && foreground && !destroyed)
                    return network.getSocketFactory();
            }
        } catch (RuntimeException unavailable) { return null; }
        return null;
    }

    private static SignedOtaPackage target(PluginCall call) {
        return new SignedOtaPackage(call.getString("host"), call.getString("mac"), call.getString("pin"));
    }

    private void confirm(PluginCall call, String title, String message, String action, Runnable accept, Runnable cancel) {
        getActivity().runOnUiThread(() -> {
            if (!active()) { cancel.run(); return; }
            AtomicBoolean approved = new AtomicBoolean();
            try {
                prompt = new AlertDialog.Builder(getActivity()).setTitle(title).setMessage(message)
                    .setNegativeButton("取消", null)
                    .setPositiveButton(action, (dialog, which) -> {
                        if (active() && approved.compareAndSet(false, true)) worker.execute(accept);
                    }).create();
                prompt.setOnDismissListener(dialog -> {
                    prompt = null;
                    if (!approved.get()) cancel.run();
                });
                prompt.show();
                prompt.getButton(AlertDialog.BUTTON_POSITIVE).setFilterTouchesWhenObscured(true);
            } catch (RuntimeException error) { prompt = null; cancel.run(); }
        });
    }

    private boolean active() {
        return foreground && !destroyed && !getActivity().isFinishing() && !getActivity().isDestroyed();
    }
    private boolean begin(PluginCall call) {
        if (foreground && !destroyed && busy.compareAndSet(false, true)) return true;
        call.reject("BUSY");
        return false;
    }
    private void finish(PluginCall call, String status) {
        busy.set(false);
        if (!destroyed) call.resolve(new JSObject().put("status", status));
    }
    @Override protected void handleOnPause() {
        foreground = false;
        if (prompt != null) prompt.dismiss();
    }
    @Override protected void handleOnResume() { foreground = true; }
    @Override protected void handleOnDestroy() {
        destroyed = true;
        if (prompt != null) prompt.dismiss();
        picking = null;
        worker.shutdown();
    }
}
