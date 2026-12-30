'use strict';

// Print an OkHttp application interceptor for a separate synthetic Android
// build. This tool and its generated class are absent from the pilot APK.
const {owners, classic, modern, proofAddresses, resultFor, scan, info} = require('./alchemyFixture.cjs');

const literal = value => JSON.stringify(JSON.stringify(value));
const page = (programId, pageKey) => resultFor(scan,
  [owners[0], {programId}, {slot: 700, pageKey}]).value;
const proofs = proofAddresses.map(address => {
  const result = resultFor(info, [address, {slot: 700, encoding: 'base64'}]).value;
  return '            case "' + address + '": return ' +
    (result === null ? 'JSONObject.NULL' : 'new JSONObject(' + literal(result) + ')') + ';';
}).join('\n');

function source() {
  return `package app.clmmbands.alchemy;

import java.io.IOException;
import okhttp3.Interceptor;
import okhttp3.MediaType;
import okhttp3.Protocol;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;
import okio.Buffer;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Offline Android test fixture. Direct response only, with one deterministic owner. */
final class OfflineArchiveFixture implements Interceptor {
    private long slot = 699;
    private long blockSeconds = 0;

    private static Object proof(String address) throws JSONException, IOException {
        switch (address) {
${proofs}
            default: throw new IOException("Unexpected fixture proof");
        }
    }

    private synchronized Object result(String method, JSONArray p) throws JSONException, IOException {
        JSONObject context = new JSONObject().put("slot", slot);
        if (method.equals("getGenesisHash") && p.length() == 0) return "${resultFor('getGenesisHash', [])}";
        if (method.equals("getSlot") && p.length() == 1 && p.getJSONObject(0).length() == 1
                && p.getJSONObject(0).getString("commitment").equals("finalized")) {
            blockSeconds = System.currentTimeMillis() / 1000;
            return ++slot;
        }
        if (slot < 700) throw new IOException("Missing fixture slot");
        if (method.equals("getBlockTime") && p.length() == 1 && p.getLong(0) == slot) return blockSeconds;
        if (method.equals("getAccountInfo") && p.length() == 2) {
            JSONObject options = p.getJSONObject(1);
            if (options.length() == 2 && options.getString("encoding").equals("base64")
                    && options.getLong("slot") == slot) {
                return new JSONObject().put("context", context).put("value", proof(p.getString(0)));
            }
        }
        if (method.equals("getTokenAccountsByOwnerAtSlot") && p.length() == 3
                && p.getString(0).equals("${owners[0]}") && p.getJSONObject(1).length() == 1) {
            String program = p.getJSONObject(1).getString("programId");
            JSONObject options = p.getJSONObject(2);
            if (options.getLong("slot") != slot || options.getInt("pageLimit") != 1000) throw new IOException();
            JSONObject response = new JSONObject().put("context", context);
            if (options.length() == 2 && program.equals("${classic}")) {
                return response.put("value", new JSONArray(${literal(page(classic))})).put("pageKey", "next");
            }
            if (options.length() == 3 && program.equals("${classic}") && options.getString("pageKey").equals("next")) {
                return response.put("value", new JSONArray(${literal(page(classic, 'next'))})).put("pageKey", JSONObject.NULL);
            }
            if (options.length() == 2 && program.equals("${modern}")) {
                return response.put("value", new JSONArray(${literal(page(modern))})).put("pageKey", JSONObject.NULL);
            }
        }
        throw new IOException("Unexpected fixture method or arguments");
    }

    @Override public Response intercept(Chain chain) throws IOException {
        Request request = chain.request();
        if (!request.method().equals("POST") || request.body() == null
                || !request.url().toString().equals("https://solana-mainnet.g.alchemy.com/v2")) {
            throw new IOException("Unexpected fixture request");
        }
        try {
            Buffer bytes = new Buffer();
            request.body().writeTo(bytes);
            JSONObject envelope = new JSONObject(bytes.readUtf8());
            Object result = result(envelope.getString("method"), envelope.getJSONArray("params"));
            String body = new JSONObject().put("jsonrpc", "2.0").put("id", envelope.getLong("id"))
                    .put("result", result).toString();
            return new Response.Builder().request(request).protocol(Protocol.HTTP_1_1).code(200).message("Fixture")
                    .body(ResponseBody.create(body, MediaType.get("application/json"))).build();
        } catch (JSONException invalid) {
            throw new IOException("Malformed fixture request");
        }
    }
}
`;
}

module.exports = {source};
if (require.main === module) process.stdout.write(source());
