import re
import requests

main = requests.get("https://stake.solanamobile.com/assets/main-C2cK4Yu3.js", timeout=60).text
idx = main.find("/_serverFn/")
print("serverFn context", main[idx : idx + 500])
# find all server fn ids
ids = re.findall(r'fnId:"([^"]+)"', main)
print("fnIds count", len(ids), ids[:20])
# search for function name mapping
for name in ["getUserStake", "getGuardianStakes", "getDailyRewards", "userStake", "dailyRewards"]:
    i = main.find(name)
    if i >= 0:
        print(name, main[i - 100 : i + 200])