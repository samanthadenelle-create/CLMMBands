import requests

js = requests.get("https://stake.solanamobile.com/assets/main-C2cK4Yu3.js", timeout=60).text
idx = 0
while True:
    i = js.find("h6=", idx)
    if i < 0:
        break
    print(js[i : i + 400])
    print("---")
    idx = i + 3