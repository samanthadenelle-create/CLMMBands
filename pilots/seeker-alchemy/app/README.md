# CLMMBands mobile prototype

This Expo app currently supports its responsive web build with Wallet Standard discovery of Jupiter Wallet Extension, with standard:connect and solana:signMessage. Open the local web app in Chrome with Jupiter Wallet Extension enabled. A Jupiter native mobile adapter is a separate integration and is not claimed here. A native build has the interface but deliberately reports wallet connection as unavailable pending a native adapter.

Connect requests the public address and asks the user to sign a personal ownership message. The message includes the current host/origin, wallet address, random nonce, issue time and 15-minute expiry. TweetNaCl verifies the signature against that exact public address. Proof is held only in memory and expires or clears on disconnect/account change. This is local ownership proof for read-only public data; it does not establish a server login or server session.

After successful proof, the app reads Solana mainnet via the configured HTTPS RPC and Orca's generated account client, following the official owner-discovery algorithm (token account mints, position/bundle PDAs and bundle bitmap). Standard, Token-2022 and bundled positions are included for the default Orca deployment. Position addresses, pool, ticks, raw liquidity and range status are displayed. USD values and period earnings are deliberately unavailable until verified valuation/history adapters are added.

Public address lookup is separate and explicitly unauthenticated. RPC errors are shown, not interpreted as an empty portfolio. Source host, observation time and slot are shown for successful results. Account/pool reads are sequential and do not constitute an atomic snapshot at one slot.

Use `EXPO_PUBLIC_SOLANA_RPC_URL` or the RPC field to select a browser-compatible mainnet endpoint. The endpoint is public client configuration; do not embed a private server secret. The public Solana endpoint can be rate-limited or reject browser origins.

No signing or sending of transactions is implemented. Wallet approvals must be performed by the wallet owner. Neither keys nor recovery phrases are requested or stored.

Development uses Expo Router. Start the web app with `npx @expo/agent-cli dev --web`. A real-wallet integration test requires a browser with the extension, owner approval of both prompts and an accessible RPC endpoint.

Sources
- https://developers.jup.ag/docs/tool-kits/wallet-kit/jupiter-wallet-extension.md
- https://wallet-standard.github.io/wallet-standard/
- https://github.com/orca-so/whirlpools/blob/main/ts-sdk/whirlpool/src/position.ts
- https://docs.expo.dev/router/installation/

The supplied `orca.so/pools` page is a reference for pool discovery and analytics. Pool lists do not establish a wallet's position ownership. This prototype retains on-chain owner discovery and never substitutes pool analytics for owner positions. The public RPC returned HTTP403 in the browser; that read remains blocked until a user-approved compatible RPC is configured.
