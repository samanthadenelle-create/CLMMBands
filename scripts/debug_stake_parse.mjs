import { toJSON, fromJSON, fromCrossJSON } from "seroval";

const WALLET = process.argv[2] || "CHKKFkPGz8VZfjpsZjJTqfAUW7vMpdNkkqCVuCcZsfkC";
const fnId = "78cdbf4c268706c43b41b4e84323eb790ad6d4c8fc6ef07fa5e8f418774a7e67";
const payload = JSON.stringify(toJSON({ data: { walletAddress: WALLET } }));
const res = await fetch(`https://stake.solanamobile.com/_serverFn/${fnId}`, {
  method: "POST",
  headers: {
    "x-tsr-serverFn": "true",
    Accept: "application/json",
    "Content-Type": "application/json",
  },
  body: payload,
});
const text = await res.text();
const raw = JSON.parse(text);
console.log("raw keys:", Object.keys(raw));
console.log("raw sample:", JSON.stringify(raw).slice(0, 300));
for (const [name, fn] of [
  ["fromJSON", () => fromJSON(raw)],
  ["fromCrossJSON", () => fromCrossJSON(raw)],
]) {
  try {
    const parsed = fn();
    console.log(name, "ok:", JSON.stringify(parsed?.result ?? parsed, null, 2).slice(0, 1200));
  } catch (e) {
    console.log(name, "error:", e.message);
  }
}