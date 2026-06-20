import json
import requests

BASE = "https://stake.solanamobile.com"
WALLET = "CHKKFkPGz8VZfjpsZjJTqfAUW7vMpdNkkqCVuCcZsfkC"
HEADERS = {
    "x-tsr-serverFn": "true",
    "Accept": "application/json",
    "Content-Type": "application/json",
}

FUNCS = {
    "userStake": "78cdbf4c268706c43b41b4e84323eb790ad6d4c8fc6ef07fa5e8f418774a7e67",
    "guardianStakes": "4eb74835670b7e44403eae377fb961dd4f2c14876e162be713b9777807d871be",
    "dailyRewards": "b4566206f8553cba7cdfb3a7571ef42038b711325abf2c27d4635fd964ff6337",
}

for name, fn_id in FUNCS.items():
    url = f"{BASE}/_serverFn/{fn_id}"
    body = json.dumps({"data": {"walletAddress": WALLET}})
    r = requests.post(url, data=body, headers=HEADERS, timeout=30)
    print(name, r.status_code)
    print(r.text[:2000])
    print("---")