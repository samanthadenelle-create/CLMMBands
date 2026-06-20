import json
import requests

BASE = "https://stake.solanamobile.com"
WALLET = "CHKKFkPGz8VZfjpsZjJTqfAUW7vMpdNkkqCVuCcZsfkC"
FUNCS = {
    "userStake_h6": "78cdbf4c268706c43b41b4e84323eb790ad6d4c8fc6ef07fa5e8f418774a7e67",
    "guardianStakes_p6": "4eb74835670b7e44403eae377fb961dd4f2c14876e162be713b9777807d871be",
    "dailyRewards_m6": "b4566206f8553cba7cdfb3a7571ef42038b711325abf2c27d4635fd964ff6337",
    "apy_S8": "a7daf7ba60668b8c6ad4c5ebcc3aec512b766d769964f2077952856f6a3c8992",
}

payload = {"data": {"walletAddress": WALLET}}

for name, fn_id in FUNCS.items():
    url = f"{BASE}/_serverFn/{fn_id}"
    for method in ("GET", "POST"):
        try:
            if method == "GET":
                r = requests.get(url, params={"payload": json.dumps(payload)}, timeout=30)
            else:
                r = requests.post(
                    url,
                    json={"payload": payload, "data": payload["data"]},
                    headers={"Content-Type": "application/json"},
                    timeout=30,
                )
            print(name, method, r.status_code, r.text[:500])
        except Exception as exc:
            print(name, method, exc)
    print("---")