'use strict';

// AP-01 uses frozen synthetic Orca account bytes generated once by the FG-01
// portfolio encoder. The tests never recompute expected PDAs with the reader.
const owners = ["4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi","8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR"];
const genesis = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const program = "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc";
const classic = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const modern = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const firstMint = "CktRuQ2mttgRGkXJtyksdKHjUdc2C4TgDzyB98oEzy8";
const secondMint = "GgBaCs3NCBuZN12kCJgAW63ydqohFkHEdfdEXBPzLHq";
const bundleMint = "LbUiWL3xVV8hTFYBVdbTNrpDo41NKS6o3LHHuDzjfcY";
const accounts = ["gBxS1f6uyyGPuW5MzGBukidSb71jdsCb5fZaoSzULE5","k7FaK87WHGVXzkaoHb7CdVPgkKDQhZ29VLDeBVbDfYn","p2Yicb86aZig616Eav2VWG9vuXR5mEqhtzshZYBxzsV"];
const pool = "8wntNSfUsB13vXiFx9WvCEsQNLvqvBG4uPFGuZ46QY9S";

const bytesByAddress = new Map([
  ["HJpGkaXq4VFzuSYJm2PpscSd5LdU9vCMLYPyHWE2rkb6", "qryP5HpA99B2Cw4nDFF1xddYWJ73e56hCOva/C3eINXhg1QZaHdiDQMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDBQAAAAAAAAAAAAEAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"],
  ["83FPXYfmDX6Qz5DWDYkPgYcEaCjCJNG7qJBEAgHG1ubJ", "qryP5HpA99B2Cw4nDFF1xddYWJ73e56hCOva/C3eINXhg1QZaHdiDQQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQECQAAAAAAAAAAAAAAAAAAAMD///8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"],
  ["2dXM2HaN9dZhVrtxuxaD9mCMYNvtmwaVx4HcUsrfEX7Q", "gamvQblfIGQFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=="],
  ["DjdzTyxGFBMSfsSXQ8pae3RRCEJcdJi7nFS6BnJkkvfM", "qryP5HpA99B2Cw4nDFF1xddYWJ73e56hCOva/C3eINXhg1QZaHdiDQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFAAAAAAAAAAAAAAAAAAAAAMD///9AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"],
  ["FrFipW4BS8TobLyNSmPjNwqJvTftcinDeijBmnQw4pLy", "qryP5HpA99B2Cw4nDFF1xddYWJ73e56hCOva/C3eINXhg1QZaHdiDQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFCgAAAAAAAAAAAAAAAAAAAID///+AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"],
  ["8wntNSfUsB13vXiFx9WvCEsQNLvqvBG4uPFGuZ46QY9S", "P5XRDOGAYwkT5EH4ORPKaLBjT7Al/eqohzfoQRDRJV41ezN33e4czf9AADQSuAtkABkAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBggICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAAAAAAAAAAAAAAAAAAAAAAcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkAAAAAAAAAAAAAAAAAAAAAAPFTZQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="],
  ["6niHGAqmrvkoPbj9rMZmsed9FYcDCEwxYzZrUAHCnn6G", null],
  ["4T9d1iuu8zzZybWLBsjVGyqMHhxmUfCSEBmQDsXoxXje", null],
  ["4e8PMXhQX2euLidoxEJftV8r1asnn9NduuNanSaTidyG", null],
]);

const expected = [
  {address: "HJpGkaXq4VFzuSYJm2PpscSd5LdU9vCMLYPyHWE2rkb6", pool, tick: 0, lowerTick: 0, upperTick: 64,
    state: "In range", liquidity: "1208925819614629174706181"},
  {address: "83FPXYfmDX6Qz5DWDYkPgYcEaCjCJNG7qJBEAgHG1ubJ", pool, tick: 0, lowerTick: -64, upperTick: 0,
    state: "Out of range", liquidity: "9"},
  {address: "DjdzTyxGFBMSfsSXQ8pae3RRCEJcdJi7nFS6BnJkkvfM", pool, tick: 0, lowerTick: -64, upperTick: 64,
    state: "No liquidity", liquidity: "0"},
  {address: "FrFipW4BS8TobLyNSmPjNwqJvTftcinDeijBmnQw4pLy", pool, tick: 0, lowerTick: -128, upperTick: 128,
    state: "In range", liquidity: "10"},
];

const blockTime = 1700000000;
const scan = 'getTokenAccountsByOwnerAtSlot';
const info = 'getAccountInfo';

function holding(pubkey, mint, owner, programId) {
  return {
    pubkey, account: {owner: programId, executable: false,
      data: {program: programId === classic ? 'spl-token' : 'spl-token-2022',
        parsed: {type: 'account', info: {owner, mint, state: 'initialized',
          tokenAmount: {amount: '1', decimals: 0}}}}},
  };
}

function resultFor(method, params, {slot = 700, timeSeconds = blockTime, poolSlot = null, empty = false} = {}) {
  if (method === 'getGenesisHash') return genesis;
  if (method === 'getSlot') return slot;
  if (method === 'getBlockTime') return timeSeconds;
  const context = {slot};
  if (method === scan) {
    const [owner, {programId}, {pageKey}] = params;
    if (owners.includes(owner) && [classic, modern].includes(programId)) {
      if (empty || owner === owners[1]) return {context, value: [], pageKey: null};
      if (programId === classic && pageKey === undefined) {
        return {context, value: [holding(accounts[0], firstMint, owner, classic)], pageKey: 'next'};
      }
      if (programId === classic && pageKey === 'next') {
        return {context, value: [holding(accounts[1], bundleMint, owner, classic)], pageKey: null};
      }
      if (programId === modern && pageKey === undefined) {
        return {context, value: [holding(accounts[2], secondMint, owner, modern)], pageKey: null};
      }
    }
  } else if (method === info && bytesByAddress.has(params[0])) {
    const bytes = bytesByAddress.get(params[0]);
    if (params[0] === pool && poolSlot !== null) context.slot = poolSlot;
    return {context, value: bytes === null ? null : {
      owner: program, executable: false, data: [bytes, 'base64'],
    }};
  }
  throw new Error('Unexpected synthetic request');
}

// The root exports only synthetic public data. No initialization or IO is performed on import.
module.exports = {owners, expected, pool, classic, modern, blockTime, scan, info,
  proofAddresses: [...bytesByAddress.keys()], resultFor};
