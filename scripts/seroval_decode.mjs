const CONSTANTS = {
  0: null,
  1: undefined,
  2: true,
  3: false,
  4: -0,
  5: Infinity,
  6: -Infinity,
  7: NaN,
};

export function decodeSerovalNode(node, refs = {}) {
  if (node == null || typeof node !== "object") return node;
  const t = node.t;
  if (t === 0) return node.s ?? 0;
  if (t === 1) return node.s ?? "";
  if (t === 2) return CONSTANTS[node.s ?? 0];
  if (t === 4) return refs[node.s];
  if (t === 9) return (node.a ?? []).map((item) => decodeSerovalNode(item, refs));
  if (t === 10) {
    const obj = {};
    if (node.i != null) refs[node.i] = obj;
    const keys = node.p?.k ?? [];
    const values = node.p?.v ?? [];
    keys.forEach((key, index) => {
      obj[key] = decodeSerovalNode(values[index], refs);
    });
    return obj;
  }
  if (t === 11) return {};
  if ("s" in node) return node.s;
  if ("a" in node) return (node.a ?? []).map((item) => decodeSerovalNode(item, refs));
  return node;
}

export function decodeSerovalResponse(raw) {
  if (raw && typeof raw === "object" && "t" in raw && "f" in raw) {
    return decodeSerovalNode(raw.t);
  }
  return decodeSerovalNode(raw);
}