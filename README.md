# Orbit Escrow

**Post-quantum, SLA-bonded pay-per-call escrow for AI agents on Stellar (Protocol 30).**
Built for *Stellar Hacks: Full Orbit*. All code in this repository was written during the submission period (started 2026-12-22).

**Live app (public, real Testnet transactions): https://orbit-escrow-stellar.vercel.app**
**Demo video (1m 45s, live Testnet run): https://youtu.be/bt_PBhLI9rc**

## The problem
AI agents will buy data and APIs by the call (x402-style). Today the buyer pays first and *hopes*. If the API is slow, wrong or down, the money is gone.

## What Orbit does
1. The agent **locks** the price of one call in a Soroban contract.
2. The provider answers (here: real BTC price from 5 exchanges, real Istanbul weather from 3 agencies).
3. A verifier measures latency + data quality and **signs the outcome with ML-DSA-44 (NIST FIPS 204, post-quantum)**.
4. The contract checks the signature **natively on-chain** (Protocol 30, CAP-0087 `ml_dsa_44_verify`) and then:
   - good outcome → provider is paid
   - SLA breach / bad data → **payer is refunded AND 2× the price is slashed from the provider's bond to the payer**
   - forged / tampered signature → transaction reverts
   - nobody settles → payer reclaims after expiry
5. Extras: per-call spend budget for the agent, admin kill-switch for a provider.

## Live proof (Stellar Testnet, contract `CDOPBIBXW4A5RK2MQKY5KWHD2UIQGUUMEJUVPBNME5HZI3HJOT3J2R2L`)
[Contract on Stellar Expert](https://stellar.expert/explorer/testnet/contract/CDOPBIBXW4A5RK2MQKY5KWHD2UIQGUUMEJUVPBNME5HZI3HJOT3J2R2L)

| # | Scenario | Result | Transaction |
|---|---|---|---|
| 4 | Healthy BTC oracle (5/5 exchanges, 226 ms) | Released → provider paid | [settle](https://stellar.expert/explorer/testnet/tx/7b69d08920dda506600b7f005a3b67fab2d319263d7b60ea1b4de691aed25464) |
| 5 | Istanbul weather quorum (MET Norway, DWD ICON, NOAA GFS) | Released | [settle](https://stellar.expert/explorer/testnet/tx/b6060d8976684497fef670730b61702340a9d7f698607fbd289fde44199bd7de) |
| 6 | Provider stalls 4.5 s (SLA 3.5 s) | Refunded + bond slashed | [settle](https://stellar.expert/explorer/testnet/tx/0ee2adb3d61f57579d2768cb8f9b9bfc6bfee75238f06eadcc15d96d6253d854) |
| 7 | Sensor drift +18 °C (spread 19 °C > 3 °C) | Refunded + bond slashed | [settle](https://stellar.expert/explorer/testnet/tx/c52149eb6aa30ea7e628699d53870ece6136ef80f18fb5db8cad0f6f8ce2e986) |
| 8 | **1 bit flipped** in the PQ signature | Contract rejects: `Error(Crypto, InvalidInput)` | lock [tx](https://stellar.expert/explorer/testnet/tx/314809da35d647df33228740fef2b01d74cafeb3fd3522bc8dc6e9a303f525ed) |
| 8 | …then payer reclaims after expiry | Reclaimed | [reclaim](https://stellar.expert/explorer/testnet/tx/4b2a3064e6e6390eaa441c19195cf2c866eb63f2b9742a36d71a6b46826db527) |

The same 5 scenarios were re-run against the deployed Vercel app (iad1): escrows #9-#13, e.g. [#9 released](https://stellar.expert/explorer/testnet/tx/1697d9e919decbf932d8558ceae6879d6f7848bd3e7c30677cba3b14faf257e2), [#11 slow provider refunded + slashed](https://stellar.expert/explorer/testnet/tx/6129fd358f47d604a43da1065f973f653236cbb94fb0320ed92957425e948059), [#12 sensor drift refunded](https://stellar.expert/explorer/testnet/tx/5b7c3a9ca99cc969cb27172f17559aed2aa8ff264f52d144aefcf1ccf3c816b1), #13 forged signature rejected.

Raw run log: [docs/E2E_RUN_2026-12-22.md](docs/E2E_RUN_2026-12-22.md)

## Repo layout
- `contracts/orbit-escrow` — Soroban contract (11 KB WASM), 13 unit tests (`cargo test`)
- `apps/web` — Next.js app: live scenario console + API (`/api/run`, `/api/reclaim`, `/api/state`, `/api/providers/{oracle,weather}`)
- `scripts/deploy-testnet.mjs` — one-command Testnet deploy (builds, funds, deploys, registers providers)

## How to run
```bash
node scripts/deploy-testnet.mjs        # needs Rust + stellar CLI; writes apps/web/.env.local
cd apps/web && npm install && npm run dev
```
Copy `apps/web/.env.example` to see the required variables.

## Honest notes
- The verifier is a single trusted signer (key rotatable by admin). A threshold/multi-verifier scheme is the obvious next step.
- Testnet only; XLM from Friendbot.
- Latency is measured by the verifier service, which is why it is the signed party.
