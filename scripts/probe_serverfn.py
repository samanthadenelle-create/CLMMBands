import re
import requests

js = requests.get("https://stake.solanamobile.com/assets/index-B_Z3OXoz.js", timeout=60).text
# server function registry patterns
for pat in [
    r"serverFn",
    r"_serverFn",
    r"getUserStake",
    r"getGuardianStakes",
    r"walletAddress",
    r'"id":"[^"]+"',
]:
    matches = list(re.finditer(pat, js))[:5]
    if matches:
        print("PATTERN", pat)
        for m in matches:
            print(js[max(0, m.start() - 80) : m.start() + 200])
            print("---")

# find export map near Rs - search stakedAmountForDisplay backwards for id
idx = js.find("stakedAmountForDisplay")
chunk = js[max(0, idx - 5000) : idx + 5000]
ids = re.findall(r'id:"([a-f0-9-]{36})"', chunk)
print("ids near stakedAmount", ids)