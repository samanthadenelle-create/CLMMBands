import re
import requests

js = requests.get("https://stake.solanamobile.com/assets/main-C2cK4Yu3.js", timeout=60).text
# all ke().handler(sn("hash"))
for m in re.finditer(
    r"([a-zA-Z0-9_$]{2,4})=ke\(\{method:\"([A-Z]+)\"\}\)\.handler\(sn\(\"([a-f0-9]{64})\"\)\)",
    js,
):
    print(m.group(1), m.group(2), m.group(3))

print("\nexports map:")
exp = js[js.rfind("export{") :]
print(exp[:1200])