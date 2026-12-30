package app.clmmbands.alchemy;

import android.os.SystemClock;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import okhttp3.Call;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.ResponseBody;
import org.json.JSONObject;

final class PilotHttp {
    private static final String URL = "https://solana-mainnet.g.alchemy.com/v2";
    private static final int MAX_REQUEST = 16 * 1024;
    private static final int MAX_RESPONSE = 8 * 1024 * 1024;
    private static final MediaType JSON = MediaType.get("application/json; charset=utf-8");
    private static final Set<String> METHODS = new HashSet<>(Arrays.asList(
            "getGenesisHash", "getSlot", "getBlockTime", "getTokenAccountsByOwnerAtSlot", "getAccountInfo"));

    // A React reload or account change cannot reset an observed access denial or cooldown.
    static final AtomicBoolean denied = new AtomicBoolean();
    private static final AtomicLong limitedUntil = new AtomicLong();
    private static final OkHttpClient CLIENT = new OkHttpClient.Builder()
            .retryOnConnectionFailure(false)
            .followRedirects(false)
            .followSslRedirects(false)
            .callTimeout(8, TimeUnit.SECONDS)
            .addNetworkInterceptor(chain -> {
                AtomicBoolean sent = chain.request().tag(AtomicBoolean.class);
                // Also refuse library-generated follow-ups such as a 503 with Retry-After: 0.
                if (!available() || sent == null || !sent.compareAndSet(false, true)) throw unavailable();
                Response response = chain.proceed(chain.request());
                if (response.code() == 401 || response.code() == 403) denied.set(true);
                if (response.code() == 429) {
                    long delay = 60;
                    String retryAfter = response.header("Retry-After");
                    if (retryAfter != null && retryAfter.matches("[0-9]{1,9}")) {
                        delay = Math.max(delay, Long.parseLong(retryAfter));
                    }
                    limitedUntil.set(SystemClock.elapsedRealtime() + delay * 1000);
                }
                return response;
            }).build();

    static boolean available() {
        return !denied.get() && SystemClock.elapsedRealtime() >= limitedUntil.get();
    }

    static Call call(String json, PilotSessionToken token) throws Exception {
        if (json == null || json.length() > MAX_REQUEST) throw unavailable();
        JSONObject envelope = new JSONObject(json);
        if (envelope.length() != 4 || !"2.0".equals(envelope.opt("jsonrpc"))
                || !METHODS.contains(envelope.opt("method")) || envelope.optJSONArray("params") == null
                || !(envelope.opt("id") instanceof Number) || envelope.getLong("id") <= 0) throw unavailable();
        // Serialize the validated object so parser ambiguities in the input cannot alter the wire method.
        byte[] data = envelope.toString().getBytes(StandardCharsets.UTF_8);
        if (data.length > MAX_REQUEST || !available()) throw unavailable();
        Request request = new Request.Builder().url(URL)
                .header("Authorization", token.header())
                .header("Accept", "application/json")
                .header("Accept-Encoding", "identity")
                .header("Cache-Control", "no-store")
                .tag(AtomicBoolean.class, new AtomicBoolean())
                .post(RequestBody.create(data, JSON)).build();
        return CLIENT.newCall(request);
    }

    static String read(Response response) throws IOException {
        if (response.code() != 200) return "";
        ResponseBody body = response.body();
        if (body == null || body.contentLength() > MAX_RESPONSE) throw unavailable();
        MediaType type = body.contentType();
        String encoding = response.header("Content-Encoding");
        if (type == null || !"application".equals(type.type()) || !"json".equals(type.subtype())
                || (encoding != null && !"identity".equalsIgnoreCase(encoding))) throw unavailable();
        try (InputStream input = body.byteStream()) {
            byte[] chunk = new byte[8192];
            ByteArrayOutputStream bytes = new ByteArrayOutputStream();
            int count;
            while ((count = input.read(chunk)) != -1) {
                if (count > MAX_RESPONSE - bytes.size()) throw unavailable();
                bytes.write(chunk, 0, count);
            }
            return StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(bytes.toByteArray())).toString();
        }
    }

    private static IOException unavailable() {
        return new IOException("Pilot transport unavailable");
    }
}
