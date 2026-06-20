import re
import requests

js = requests.get(
    "https://stake.solanamobile.com/assets/useInflationRate-BCgYyO3r.js", timeout=60
).text
# exports at end
print("tail", js[-2500:])
print("\n--- sn calls ---")
for m in re.finditer(r'sn\("([a-f0-9-]{36})"\)', js):
    pos = m.start()
    print(m.group(1), js[max(0, pos - 150) : pos + 50])
print("\n--- named exports search ---")
for term in ["getUserStake", "getGuardianStakes", "getDailyRewards", "dailyRewards", "userStake", "stakedAmount"]:
    i = js.find(term)
    if i >= 0:
        print(term, js[i : i + 300])