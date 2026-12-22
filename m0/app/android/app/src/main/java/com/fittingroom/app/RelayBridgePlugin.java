package com.fittingroom.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.URI;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.Locale;
import java.util.UUID;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * 原生数据面：Key 只存在 Android Keystore 保护的本机存储里，
 * 中转请求在这里读取受管图片、注入鉴权并发出；结果图直接写回 App 私有目录。
 */
@CapacitorPlugin(name = "RelayBridge")
public class RelayBridgePlugin extends Plugin {

    private static final String PREFS = "fitting_room_secure";
    private static final String KEY_ALIAS = "fitting_room_relay_key";
    private static final String PREF_IV = "relay_iv";
    private static final String PREF_CIPHER = "relay_cipher";
    private static final int MAX_KEY_LENGTH = 512;
    private static final int MAX_IMAGE_BYTES = 10 * 1024 * 1024;
    private static final long MAX_TOTAL_DATA_URL_BYTES = 30L * 1024 * 1024;
    private static final long MAX_BODY_BYTES = 50L * 1024 * 1024;
    private static final int MAX_IMAGES = 4;
    private static final int MAX_RESPONSE_TEXT = 2 * 1024 * 1024;
    private static final int MAX_RESULT_BYTES = 10 * 1024 * 1024;
    private static final int MAX_REDIRECTS = 5;

    // ---------- 密钥 ----------

    private SharedPreferences prefs() {
        return getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private SecretKey getOrCreateSecretKey() throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        if (store.containsAlias(KEY_ALIAS)) {
            KeyStore.Entry entry = store.getEntry(KEY_ALIAS, null);
            if (entry instanceof KeyStore.SecretKeyEntry) {
                return ((KeyStore.SecretKeyEntry) entry).getSecretKey();
            }
        }
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(
            new KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build()
        );
        return generator.generateKey();
    }

    private void storeKey(String key) throws Exception {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, getOrCreateSecretKey());
        byte[] encrypted = cipher.doFinal(key.getBytes(StandardCharsets.UTF_8));
        prefs()
            .edit()
            .putString(PREF_IV, Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP))
            .putString(PREF_CIPHER, Base64.encodeToString(encrypted, Base64.NO_WRAP))
            .commit();
    }

    private String readKey() {
        String iv = prefs().getString(PREF_IV, null);
        String encrypted = prefs().getString(PREF_CIPHER, null);
        if (iv == null || encrypted == null) return null;
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(
                Cipher.DECRYPT_MODE,
                getOrCreateSecretKey(),
                new GCMParameterSpec(128, Base64.decode(iv, Base64.NO_WRAP))
            );
            byte[] plain = cipher.doFinal(Base64.decode(encrypted, Base64.NO_WRAP));
            String key = new String(plain, StandardCharsets.UTF_8).trim();
            return key.isEmpty() ? null : key;
        } catch (Exception error) {
            // Keystore 密钥失效（例如系统重置）时清除坏数据，让用户重新填写。
            clearStoredKey();
            return null;
        }
    }

    private void clearStoredKey() {
        prefs().edit().remove(PREF_IV).remove(PREF_CIPHER).commit();
        try {
            KeyStore store = KeyStore.getInstance("AndroidKeyStore");
            store.load(null);
            if (store.containsAlias(KEY_ALIAS)) store.deleteEntry(KEY_ALIAS);
        } catch (Exception ignored) {
            // 清理失败不阻塞清除流程。
        }
    }

    private JSObject keyStatusObject() {
        String key = readKey();
        JSObject result = new JSObject();
        result.put("keyConfigured", key != null);
        if (key != null) result.put("keyHint", "尾号 " + key.substring(Math.max(0, key.length() - 4)));
        return result;
    }

    @PluginMethod
    public void getKeyStatus(PluginCall call) {
        call.resolve(keyStatusObject());
    }

    @PluginMethod
    public void setKey(PluginCall call) {
        String raw = call.getString("key", "");
        String key = raw == null ? "" : raw.trim();
        if (key.isEmpty()) {
            call.reject("API Key 不能为空");
            return;
        }
        if (key.length() > MAX_KEY_LENGTH) {
            call.reject("API Key 不能超过 512 个字符");
            return;
        }
        try {
            storeKey(key);
            call.resolve(keyStatusObject());
        } catch (Exception error) {
            call.reject("无法安全保存 API Key");
        }
    }

    @PluginMethod
    public void clearKey(PluginCall call) {
        clearStoredKey();
        call.resolve();
    }

    // ---------- 中转请求 ----------

    @PluginMethod
    public void submit(PluginCall call) {
        String key = readKey();
        if (key == null) {
            call.reject("MISSING_KEY");
            return;
        }
        try {
            String baseUrl = validateBaseUrl(call.getString("baseUrl", ""));
            String model = requireText(call.getString("model", ""), "缺少模型名");
            String prompt = requireText(call.getString("prompt", ""), "缺少提示词");
            boolean banana = Boolean.TRUE.equals(call.getBoolean("banana", false));
            String versionParam = call.getString("versionParam", null);
            String aspectRatio = requireText(call.getString("aspectRatio", ""), "缺少画幅");
            String resolution = requireText(call.getString("resolution", ""), "缺少分辨率");
            String quality = call.getString("quality", "auto");

            JSONArray refs = call.getArray("images");
            if (refs == null || refs.length() == 0) throw new BridgeError("缺少图片");
            if (refs.length() > MAX_IMAGES) throw new BridgeError("最多 4 张图片");

            JSONArray images = new JSONArray();
            long totalDataUrlBytes = 0;
            for (int i = 0; i < refs.length(); i++) {
                JSONObject ref = refs.getJSONObject(i);
                byte[] bytes = readManagedImage(ref);
                if (bytes.length == 0) throw new BridgeError("图片为空");
                if (bytes.length > MAX_IMAGE_BYTES) throw new BridgeError("单张图片不能超过 10MB");
                String mime = sniffMime(bytes);
                if (mime == null) throw new BridgeError("图片格式只支持 JPEG、PNG、WebP");
                String dataUrl = "data:" + mime + ";base64," + Base64.encodeToString(bytes, Base64.NO_WRAP);
                totalDataUrlBytes += dataUrl.length();
                if (totalDataUrlBytes > MAX_TOTAL_DATA_URL_BYTES) throw new BridgeError("所有图片合计超过 30MB 限制");
                images.put(dataUrl);
            }

            JSONObject params = new JSONObject();
            params.put("images", images);
            if (banana) {
                params.put("aspectRatio", aspectRatio);
                params.put("imageSize", resolution);
            } else {
                params.put("aspect_ratio", aspectRatio);
                params.put("resolution", resolution);
                params.put("quality", quality == null || quality.isEmpty() ? "auto" : quality);
                if (versionParam != null && !versionParam.isEmpty()) params.put("version", versionParam);
            }
            JSONObject body = new JSONObject();
            body.put("model", model);
            body.put("prompt", prompt);
            body.put("params", params);
            byte[] bodyBytes = body.toString().getBytes(StandardCharsets.UTF_8);
            if (bodyBytes.length > MAX_BODY_BYTES) throw new BridgeError("请求体超过 50MB 限制");

            int timeout = clampTimeout(call.getInt("timeoutMs", 90000));
            HttpURLConnection connection = openConnection(baseUrl + "/v1/media/generate", "POST", timeout);
            connection.setRequestProperty("Authorization", "Bearer " + key);
            connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            connection.setRequestProperty("Accept", "application/json");
            connection.setDoOutput(true);
            connection.setFixedLengthStreamingMode(bodyBytes.length);
            try (OutputStream out = connection.getOutputStream()) {
                out.write(bodyBytes);
            }
            call.resolve(readHttpResponse(connection));
        } catch (BridgeError error) {
            call.reject(error.getMessage(), "BAD_INPUT");
        } catch (Exception error) {
            call.reject(networkMessage(error), "NETWORK");
        }
    }

    @PluginMethod
    public void status(PluginCall call) {
        String key = readKey();
        if (key == null) {
            call.reject("MISSING_KEY");
            return;
        }
        try {
            String baseUrl = validateBaseUrl(call.getString("baseUrl", ""));
            String taskId = requireText(call.getString("taskId", ""), "缺少 task_id");
            String url = baseUrl + "/v1/media/status?task_id=" + URLEncoder.encode(taskId, StandardCharsets.UTF_8.name());
            int timeout = clampTimeout(call.getInt("timeoutMs", 30000));
            HttpURLConnection connection = openConnection(url, "GET", timeout);
            connection.setRequestProperty("Authorization", "Bearer " + key);
            connection.setRequestProperty("Accept", "application/json");
            call.resolve(readHttpResponse(connection));
        } catch (BridgeError error) {
            call.reject(error.getMessage(), "BAD_INPUT");
        } catch (Exception error) {
            call.reject(networkMessage(error), "NETWORK");
        }
    }

    @PluginMethod
    public void download(PluginCall call) {
        String rawUrl = call.getString("url", "");
        String dest = call.getString("dest", "");
        int timeout = clampTimeout(call.getInt("timeoutMs", 60000));
        try {
            File provisional = resolveResultDestination(dest);
            URL url = validateResultUrl(rawUrl);
            int redirects = 0;
            while (true) {
                HttpURLConnection connection = openConnection(url.toString(), "GET", timeout);
                connection.setRequestProperty("Accept", "image/jpeg,image/png,image/webp,image/*;q=0.8");
                int status = connection.getResponseCode();
                if (status >= 300 && status < 400) {
                    String location = connection.getHeaderField("Location");
                    connection.disconnect();
                    if (location == null) throw new BridgeError("下载跳转缺少地址");
                    if (++redirects > MAX_REDIRECTS) throw new BridgeError("下载跳转次数过多");
                    url = validateResultUrl(new URL(url, location).toString());
                    continue;
                }
                if (status < 200 || status >= 300) {
                    connection.disconnect();
                    JSObject failed = new JSObject();
                    failed.put("ok", false);
                    failed.put("status", status);
                    failed.put("error", "下载结果失败 HTTP " + status);
                    call.resolve(failed);
                    return;
                }

                long declared = connection.getContentLengthLong();
                if (declared > MAX_RESULT_BYTES) {
                    connection.disconnect();
                    throw new BridgeError("生成图片超过 10MB 限制");
                }
                File parent = provisional.getParentFile();
                if (parent != null && !parent.exists() && !parent.mkdirs()) throw new BridgeError("无法创建结果目录");
                File part = new File(parent, provisional.getName() + ".part-" + UUID.randomUUID().toString().substring(0, 8));
                long total = 0;
                byte[] head = new byte[16];
                int headLength = 0;
                try (InputStream in = connection.getInputStream(); FileOutputStream out = new FileOutputStream(part)) {
                    byte[] buffer = new byte[16 * 1024];
                    int read;
                    while ((read = in.read(buffer)) != -1) {
                        total += read;
                        if (total > MAX_RESULT_BYTES) throw new BridgeError("生成图片超过 10MB 限制");
                        if (headLength < head.length) {
                            int take = Math.min(head.length - headLength, read);
                            System.arraycopy(buffer, 0, head, headLength, take);
                            headLength += take;
                        }
                        out.write(buffer, 0, read);
                    }
                    out.getFD().sync();
                } catch (Exception error) {
                    // 删除未完成的临时文件。
                    //noinspection ResultOfMethodCallIgnored
                    part.delete();
                    throw error;
                } finally {
                    connection.disconnect();
                }
                if (total == 0) {
                    //noinspection ResultOfMethodCallIgnored
                    part.delete();
                    throw new BridgeError("下载的生成图片为空");
                }
                String sniffed = sniffMime(head, headLength);
                if (sniffed == null) {
                    //noinspection ResultOfMethodCallIgnored
                    part.delete();
                    throw new BridgeError("生成结果不是 JPEG、PNG 或 WebP 图片");
                }
                // 原生层直接按真实类型落成最终扩展名，避免大图再绕回 JS 改一次文件名。
                String ext = "image/png".equals(sniffed) ? "png" : ("image/webp".equals(sniffed) ? "webp" : "jpg");
                String stem = dest.endsWith(".img") ? dest.substring(0, dest.length() - 4) : dest;
                String finalDest = stem + "." + ext;
                File target = resolveResultDestination(finalDest);
                if (target.exists() && !target.delete()) {
                    //noinspection ResultOfMethodCallIgnored
                    part.delete();
                    throw new BridgeError("无法替换旧的结果文件");
                }
                if (!part.renameTo(target)) {
                    //noinspection ResultOfMethodCallIgnored
                    part.delete();
                    throw new BridgeError("无法保存结果图片");
                }
                JSObject result = new JSObject();
                result.put("ok", true);
                result.put("status", status);
                result.put("path", finalDest);
                result.put("contentType", sniffed);
                result.put("bytes", total);
                call.resolve(result);
                return;
            }
        } catch (BridgeError error) {
            call.resolve(downloadFailure(error.getMessage()));
        } catch (Exception error) {
            call.resolve(downloadFailure(networkMessage(error)));
        }
    }

    private JSObject downloadFailure(String message) {
        JSObject failed = new JSObject();
        failed.put("ok", false);
        failed.put("status", 0);
        failed.put("error", message);
        return failed;
    }

    // ---------- 受管图片 ----------

    private byte[] readManagedImage(JSONObject ref) throws Exception {
        String kind = ref.getString("kind");
        String path = ref.getString("path");
        if (path == null || path.isEmpty() || path.contains("\\") || path.contains("..")) {
            throw new BridgeError("图片引用不合法");
        }
        if ("asset".equals(kind)) {
            if (!path.startsWith("public/fixtures/")) throw new BridgeError("只能读取内置样图");
            try (InputStream in = getContext().getAssets().open(path)) {
                return readLimited(in, MAX_IMAGE_BYTES);
            }
        }
        if ("file".equals(kind)) {
            if (!path.startsWith("media/")) throw new BridgeError("只能读取 App 管理的图片");
            File base = getContext().getFilesDir().getCanonicalFile();
            File file = new File(base, path).getCanonicalFile();
            if (!file.getPath().startsWith(base.getPath() + File.separator)) throw new BridgeError("图片引用越界");
            if (!file.isFile()) throw new BridgeError("图片文件不存在");
            try (InputStream in = new FileInputStream(file)) {
                return readLimited(in, MAX_IMAGE_BYTES);
            }
        }
        throw new BridgeError("未知的图片类型");
    }

    private byte[] readLimited(InputStream in, int limit) throws Exception {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buffer = new byte[16 * 1024];
        int total = 0;
        int read;
        while ((read = in.read(buffer)) != -1) {
            total += read;
            if (total > limit) throw new BridgeError("图片超过大小限制");
            out.write(buffer, 0, read);
        }
        return out.toByteArray();
    }

    private File resolveResultDestination(String dest) throws Exception {
        if (dest == null || dest.isEmpty() || dest.contains("..") || dest.contains("\\") || !dest.startsWith("media/results/")) {
            throw new BridgeError("结果保存路径不合法");
        }
        File base = getContext().getFilesDir().getCanonicalFile();
        File file = new File(base, dest).getCanonicalFile();
        String root = new File(base, "media/results").getCanonicalPath() + File.separator;
        if (!file.getPath().startsWith(root)) throw new BridgeError("结果保存路径越界");
        return file;
    }

    private String sniffMime(byte[] bytes) {
        return sniffMime(bytes, bytes.length);
    }

    private String sniffMime(byte[] bytes, int length) {
        if (length >= 3 && (bytes[0] & 0xFF) == 0xFF && (bytes[1] & 0xFF) == 0xD8 && (bytes[2] & 0xFF) == 0xFF) {
            return "image/jpeg";
        }
        if (
            length >= 8 &&
            (bytes[0] & 0xFF) == 0x89 &&
            bytes[1] == 0x50 &&
            bytes[2] == 0x4E &&
            bytes[3] == 0x47
        ) {
            return "image/png";
        }
        if (
            length >= 12 &&
            bytes[0] == 'R' &&
            bytes[1] == 'I' &&
            bytes[2] == 'F' &&
            bytes[3] == 'F' &&
            bytes[8] == 'W' &&
            bytes[9] == 'E' &&
            bytes[10] == 'B' &&
            bytes[11] == 'P'
        ) {
            return "image/webp";
        }
        return null;
    }

    // ---------- 网络与校验 ----------

    private String validateBaseUrl(String raw) throws Exception {
        String value = raw == null ? "" : raw.trim();
        URI uri = new URI(value);
        if (!"https".equalsIgnoreCase(uri.getScheme())) throw new BridgeError("中转地址只支持 https");
        if (uri.getHost() == null || uri.getHost().isEmpty()) throw new BridgeError("中转地址缺少主机名");
        if (uri.getUserInfo() != null) throw new BridgeError("中转地址不要带用户名或密码");
        if (uri.getQuery() != null || uri.getFragment() != null) throw new BridgeError("中转地址不要带查询参数或 #");
        while (value.endsWith("/")) value = value.substring(0, value.length() - 1);
        return value;
    }

    private URL validateResultUrl(String raw) throws Exception {
        URL url = new URL(raw);
        if (!"https".equalsIgnoreCase(url.getProtocol())) throw new BridgeError("结果地址只支持 https");
        if (url.getUserInfo() != null) throw new BridgeError("结果地址不合法");
        String host = url.getHost();
        if (host == null || host.isEmpty() || host.equalsIgnoreCase("localhost") || host.toLowerCase(Locale.ROOT).endsWith(".local")) {
            throw new BridgeError("结果地址指向本机或局域网");
        }
        for (InetAddress address : InetAddress.getAllByName(host)) {
            if (
                address.isAnyLocalAddress() ||
                address.isLoopbackAddress() ||
                address.isLinkLocalAddress() ||
                address.isSiteLocalAddress() ||
                address.isMulticastAddress()
            ) {
                throw new BridgeError("结果地址指向本机或局域网");
            }
        }
        return url;
    }

    private HttpURLConnection openConnection(String url, String method, int timeoutMs) throws Exception {
        HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
        connection.setRequestMethod(method);
        connection.setConnectTimeout(Math.min(timeoutMs, 20000));
        connection.setReadTimeout(timeoutMs);
        connection.setInstanceFollowRedirects(false);
        connection.setUseCaches(false);
        return connection;
    }

    private JSObject readHttpResponse(HttpURLConnection connection) throws Exception {
        int status;
        try {
            status = connection.getResponseCode();
        } catch (Exception error) {
            connection.disconnect();
            throw error;
        }
        String text = "";
        try {
            InputStream stream = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
            if (stream != null) {
                try (InputStream in = stream) {
                    text = readTextLimited(in, MAX_RESPONSE_TEXT);
                }
            }
        } finally {
            connection.disconnect();
        }
        JSObject result = new JSObject();
        result.put("ok", status >= 200 && status < 300);
        result.put("status", status);
        result.put("bodyText", text);
        return result;
    }

    private String readTextLimited(InputStream in, int limit) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buffer = new byte[8 * 1024];
        int total = 0;
        int read;
        while ((read = in.read(buffer)) != -1) {
            total += read;
            if (total > limit) throw new IOException("响应内容过大");
            out.write(buffer, 0, read);
        }
        return out.toString(StandardCharsets.UTF_8.name());
    }

    private int clampTimeout(int value) {
        if (value < 1000) return 1000;
        if (value > 180000) return 180000;
        return value;
    }

    private String requireText(String value, String message) throws BridgeError {
        if (value == null || value.trim().isEmpty()) throw new BridgeError(message);
        return value;
    }

    private String networkMessage(Exception error) {
        if (error instanceof java.net.MalformedURLException) return "地址格式不正确";
        String message = error.getMessage();
        if (message == null || message.isEmpty()) return "网络请求失败";
        // 只返回简要原因，不把请求头或带签名地址带给页面。
        return message.length() > 160 ? message.substring(0, 160) : message;
    }

    private static class BridgeError extends Exception {

        BridgeError(String message) {
            super(message);
        }
    }
}
