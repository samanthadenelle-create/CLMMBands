import re
import requests

html = requests.get("https://stake.solanamobile.com/", timeout=30).text
assets = re.findall(r'href="(/assets/[^"]+\.js)"', html)
print("assets", len(assets))
for path in assets:
    js = requests.get("https://stake.solanamobile.com" + path, timeout=60).text
    for sym in ["Rs", "Es", "Is"]:
        for pat in [rf"const {sym}=sn\(\"([^\"]+)\"\)", rf"{sym}=sn\(\"([^\"]+)\"\)"]:
            m = re.search(pat, js)
            if m:
                print(path, sym, m.group(1))
    if "dailyRewards" in js and "functionId" in js:
        print(path, "has dailyRewards + functionId")
    for m in re.finditer(r'functionId:"([a-f0-9-]{36})"', js):
        pos = m.start()
        ctx = js[max(0, pos - 80) : pos + 120]
        if "stake" in ctx.lower() or "reward" in ctx.lower() or "guard" in ctx.lower():
            print(path, "fn", m.group(1), ctx[:160])