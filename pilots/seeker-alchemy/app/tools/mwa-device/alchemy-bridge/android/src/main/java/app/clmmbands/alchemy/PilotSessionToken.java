package app.clmmbands.alchemy;

import android.util.Base64;
import java.nio.charset.StandardCharsets;
import org.json.JSONException;
import org.json.JSONObject;

/** Local format and lifetime checks. Alchemy verifies the signature and the app's entitlement. */
final class PilotSessionToken {
    static final int MAX_CHARS = 8192;
    private final String token;
    private final long issuedAt;
    private final long expiresAt;

    private PilotSessionToken(String token, long issuedAt, long expiresAt) {
        this.token = token;
        this.issuedAt = issuedAt;
        this.expiresAt = expiresAt;
    }

    boolean usable(long seconds) {
        return seconds >= issuedAt - 30 && seconds < expiresAt;
    }

    String header() {
        return "Bearer " + token;
    }

    private static JSONObject section(String data) throws JSONException {
        byte[] bytes = Base64.decode(data, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
        return new JSONObject(new String(bytes, StandardCharsets.UTF_8));
    }

    static PilotSessionToken parse(String value, long now) {
        if (value.length() > MAX_CHARS) return null;
        String[] parts = value.split("\\.", -1);
        if (parts.length != 3) return null;
        for (String part : parts) {
            if (!part.matches("[A-Za-z0-9_-]+")) return null;
        }
        try {
            JSONObject head = section(parts[0]);
            if (!"RS256".equals(head.opt("alg")) || !(head.opt("kid") instanceof String)
                    || head.getString("kid").trim().isEmpty()) return null;
            JSONObject body = section(parts[1]);
            Object iat = body.opt("iat");
            Object exp = body.opt("exp");
            if (!(iat instanceof Long || iat instanceof Integer)
                    || !(exp instanceof Long || exp instanceof Integer)) return null;
            long issued = ((Number) iat).longValue();
            long expires = ((Number) exp).longValue();
            if (issued <= 0 || issued > now + 30 || expires <= now || expires <= issued
                    || expires - issued > 600) return null;
            return new PilotSessionToken(value, issued, expires);
        } catch (JSONException | IllegalArgumentException ignored) {
            return null;
        }
    }
}
