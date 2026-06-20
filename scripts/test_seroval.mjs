import { serialize, toJSON } from "seroval";

const o = { data: { walletAddress: "CHKKFkPGz8VZfjpsZjJTqfAUW7vMpdNkkqCVuCcZsfkC" } };
console.log("serialize", serialize(o));
try {
  console.log("toJSON", toJSON(o));
} catch (e) {
  console.log("toJSON err", e.message);
}