import requests

js = requests.get("https://stake.solanamobile.com/assets/main-C2cK4Yu3.js", timeout=60).text
idx = js.find("function jS")
print(js[idx : idx + 500])