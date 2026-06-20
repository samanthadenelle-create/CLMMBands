import re
import requests

idx_js = requests.get("https://stake.solanamobile.com/assets/index-B_Z3OXoz.js", timeout=60).text
# Rs and Es are likely imports - find their definitions at end of file
for sym in ["Rs", "Es", "Is", "fa"]:
    # pattern: const Rs=sn("uuid")
    for pat in [rf"const {sym}=sn\(\"([^\"]+)\"\)", rf"{sym}=sn\(\"([^\"]+)\"\)", rf"var {sym}=sn\(\"([^\"]+)\"\)"]:
        m = re.search(pat, idx_js)
        if m:
            print(sym, "->", m.group(1))

# broader: sn("uuid") near stake terms
for m in re.finditer(r'sn\("([a-f0-9-]{36})"\)', idx_js):
    pos = m.start()
    ctx = idx_js[max(0, pos - 120) : pos + 80]
    if any(k in ctx.lower() for k in ("stake", "reward", "guard", "unstake", "withdraw")):
        print("sn id", m.group(1), ctx)