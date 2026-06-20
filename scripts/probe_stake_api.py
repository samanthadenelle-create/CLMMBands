import re
import requests

html = requests.get("https://stake.solanamobile.com/", timeout=30).text
scripts = re.findall(r'href="(/assets/[^"]+\.js)"', html)
print("scripts", scripts[:10])
for s in scripts:
    if "main" in s or "useInflation" in s or "route" in s:
        url = "https://stake.solanamobile.com" + s if s.startswith("/") else s
        js = requests.get(url, timeout=60).text
        apis = set(re.findall(r"https?://[a-zA-Z0-9._/-]+", js))
        paths = set(re.findall(r'["\'](/api[^"\']+)["\']', js))
        print("from", s)
        print("urls", sorted(apis)[:20])
        print("paths", sorted(paths)[:30])
        for kw in ["guardian", "stake", "programId", "PROGRAM", "rpc", "graphql"]:
            idx = 0
            hits = []
            while True:
                i = js.lower().find(kw.lower(), idx)
                if i < 0:
                    break
                hits.append(js[max(0, i - 40) : i + 80].replace("\n", " "))
                idx = i + len(kw)
            if hits:
                print(f"--- {kw} ---")
                for h in hits[:5]:
                    print(h)
        break