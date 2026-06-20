import requests

js = requests.get("https://stake.solanamobile.com/assets/main-C2cK4Yu3.js", timeout=60).text
idx = js.find("function nM")
if idx < 0:
    idx = js.find("nM=")
print(js[idx : idx + 2000])