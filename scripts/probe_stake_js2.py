import re
import requests

BASE = "https://stake.solanamobile.com"
bundles = [
    "/assets/route-aIYt1-Ty.js",
    "/assets/useInflationRate-BCgYyO3r.js",
    "/assets/index.browser.esm-CsRHgL0b.js",
    "/assets/main-C2cK4Yu3.js",
]

for path in bundles:
    js = requests.get(BASE + path, timeout=60).text
    print("\n===", path, "len", len(js), "===")
    pubkeys = set(re.findall(r"[1-9A-HJ-NP-Za-km-z]{32,44}", js))
    # filter likely program ids (appear near stake keywords)
    for pk in sorted(pubkeys):
        if pk in {
            "So11111111111111111111111111111111111111112",
            "11111111111111111111111111111111",
            "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
            "SKRbvo6Gf7GondiT3BbTfuRDPqLWei4j2Qy2NPGZhW3",
        }:
            continue
        ctx = js.find(pk)
        snippet = js[max(0, ctx - 60) : ctx + len(pk) + 60].lower()
        if any(k in snippet for k in ("stake", "guard", "program", "delegate", "cooldown", "withdraw")):
            print("PK", pk, "...", snippet[:120])

    for pat in [
        r"programId[\"']?:[\"']([1-9A-HJ-NP-Za-km-z]{32,44})",
        r"PROGRAM_ID[\"']?:[\"']([1-9A-HJ-NP-Za-km-z]{32,44})",
        r"getProgramAccounts",
        r"fetchStake",
        r"stakeAccount",
        r"cooldown",
    ]:
        if re.search(pat, js):
            print("match", pat)