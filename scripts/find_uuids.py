import re
import requests

js = requests.get("https://stake.solanamobile.com/assets/main-C2cK4Yu3.js", timeout=60).text
uuids = re.findall(r"[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}", js)
print("uuid count", len(uuids), "unique", len(set(uuids)))
for u in sorted(set(uuids)):
    i = js.find(u)
    ctx = js[max(0, i - 100) : i + len(u) + 100]
    print(u, ctx[:200])
    print("---")