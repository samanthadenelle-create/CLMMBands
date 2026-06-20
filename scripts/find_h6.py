import re
import requests

js = requests.get("https://stake.solanamobile.com/assets/main-C2cK4Yu3.js", timeout=60).text
for term in [
    "getUserStake",
    "getGuardianStakes",
    "getDailyRewards",
    "userStake",
    "dailyRewards",
    "walletAddress",
    "stakedAmountForDisplay",
]:
    if term in js:
        i = js.find(term)
        print(term, js[i - 80 : i + 240])
        print("---")

# find all sn("uuid") in main
for m in re.finditer(r'sn\("([a-f0-9-]{36})"\)', js):
    pos = m.start()
    ctx = js[max(0, pos - 200) : pos + 100]
    if any(
        k in ctx.lower()
        for k in ("stake", "reward", "guard", "unstake", "withdraw", "user", "daily")
    ):
        print("ID", m.group(1))
        print(ctx)
        print("---")