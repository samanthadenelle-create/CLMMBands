import { toJSON } from "seroval";
import { decodeSerovalNode } from "./seroval_decode.mjs";

const WALLET = process.argv[2];
if (!WALLET) {
  console.error("Usage: node fetch_skr_stake.mjs <wallet>");
  process.exit(1);
}

const BASE = "https://stake.solanamobile.com";
const FUNCS = {
  userStake: "78cdbf4c268706c43b41b4e84323eb790ad6d4c8fc6ef07fa5e8f418774a7e67",
  guardianStakes: "4eb74835670b7e44403eae377fb961dd4f2c14876e162be713b9777807d871be",
  dailyRewards: "b4566206f8553cba7cdfb3a7571ef42038b711325abf2c27d4635fd964ff6337",
  apy: "a7daf7ba60668b8c6ad4c5ebcc3aec512b766d769964f2077952856f6a3c8992",
};

async function callFn(name, fnId) {
  const payload = JSON.stringify(toJSON({ data: { walletAddress: WALLET } }));
  const url = `${BASE}/_serverFn/${fnId}`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "x-tsr-serverFn": "true",
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: payload,
  });
  const text = await response.text();
  let body;
  try {
    const raw = JSON.parse(text);
    body = decodeSerovalResponse(raw);
  } catch {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  return { name, status: response.status, body };
}

const results = {};
for (const [name, fnId] of Object.entries(FUNCS)) {
  results[name] = await callFn(name, fnId);
}
console.log(JSON.stringify(results, null, 2));