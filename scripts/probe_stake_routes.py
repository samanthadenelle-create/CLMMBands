import re
import requests

for path in ["/assets/index-B_Z3OXoz.js", "/assets/main-C2cK4Yu3.js"]:
    js = requests.get("https://stake.solanamobile.com" + path, timeout=60).text
    routes = set(re.findall(r'["\'](/_[^"\']+)["\']', js))
    routes2 = set(re.findall(r'["\'](/api/[^"\']+)["\']', js))
    print(path, "underscore", sorted(routes)[:40])
    print(path, "api", sorted(routes2)[:40])
    for term in [
        "getUserStake",
        "user-stake",
        "userStake",
        "guardian-stakes",
        "guardianStakes",
        "stake/user",
        "walletAddress",
    ]:
        if term in js:
            print(" has", term)