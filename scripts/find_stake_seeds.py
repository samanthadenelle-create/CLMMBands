import re
import requests

js = requests.get("https://stake.solanamobile.com/assets/main-C2cK4Yu3.js", timeout=60).text
# search for seed-like strings near SKRskrmt
idx = js.find("SKRskrmtL83pcL4YqLWt6iPefDqwXQWHSw9S9vz94BZ")
print("program context", js[idx - 500 : idx + 500])
for term in ["findProgramAddress", "stakeAccount", "userStake", "StakeAccount", "staker", "delegator"]:
    if term in js:
        i = js.find(term)
        print(term, js[i : i + 300])