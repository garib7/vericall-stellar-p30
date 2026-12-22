# Orbit Escrow (v2)

**Post-quantum, SLA-bonded pay-per-call escrow for AI agents on Stellar (Protocol 30).**
Built for *Stellar Hacks: Full Orbit*. All code in this repository was written during the submission period (started 2026-12-22).

- **Live app (real Testnet transactions):** https://orbit-escrow-stellar.vercel.app
- **Machine-readable x402 manifest:** https://orbit-escrow-stellar.vercel.app/.well-known/x402
- **Demo video (live Testnet run):** https://youtu.be/mVNTCTFqzJE
- **Security audit & threat model:** [SECURITY.md](SECURITY.md)

## The problem
AI agents buy data and APIs one call at a time (x402-style). Today the buyer pays first and *hopes*. If the API is slow, wrong, or down, the money is gone.

## How Orbit Escrow works (in 30 seconds)
1. **Lock deposit:** The AI agent locks the call fee (with a `max_price` slippage guard) in a Soroban escrow — or uses a provider-sponsored free trial (`lock_sponsored`) backed by a hard-capped promo pool.
2. **Real provider responds:** Live BTC price from 5 exchanges, Istanbul weather quorum from 3 agencies, **or any public HTTPS JSON API** via our SSRF-safe gateway.
3. **Post-quantum receipt:** A verifier measures latency and validates data quality/fields, then signs an **`ORBIT2`** contract-bound **`ML-DSA-44` (NIST FIPS 204)** attestation.
4. **Native on-chain verification (Protocol 30, CAP-0087 `ml_dsa_44_verify`):**
   - Fast & valid → **provider gets paid**
   - SLA breach / bad data / missing JSON field → **payer is refunded AND 2× the call price is slashed from the provider's bond** *(for sponsored free trials, refund + slash return to the promo pool — zero Sybil profit)*
   - 1 bit flipped in the signature → **Soroban reverts (`Error(Crypto, InvalidInput)`)**
   - No settlement before expiry → **payer (or promo pool) reclaims funds**

## What's new in v2
- **Hardened Smart Contract (`SECURITY.md`, 20/20 tests):** Fixes A-01 through A-06 — kill-switch bypass prevention, `bond >= 2 × price` enforcement + `top_up_bond()`, `max_price` slippage guard, cross-contract replay protection (`ORBIT2` + contract address binding), CEI transfer ordering, storage `extend_ttl`, and anti-Sybil sponsored promo pools (`fund_promo` / `lock_sponsored`).
- **SSRF-Safe Custom HTTPS JSON API Gateway (`/api/custom`):** Blocks private/loopback/link-local IPs & DNS rebinding, disables redirects, caps size & timeout, validates required dot-path JSON fields, and settles/slashes on-chain.
- **Live Security & Promo Controls (`/api/controls`):** One-click on-chain SpendGuard (`set_budget`), Admin Kill-Switch (`set_paused`), and Sponsored Free Trial (`lock_sponsored`).
- **AI Agent Ecosystem:** Live `/.well-known/x402` discovery JSON, zero-dependency `@orbit-escrow/sdk` (`packages/orbit-sdk`), and stdio JSON-RPC 2.0 MCP server (`packages/orbit-mcp`, 6 tools).
- **On-Chain Audit Trail & Freighter Wallet:** Live `GET /api/escrows` history panel read directly from Soroban + non-custodial Freighter signing flow (`/api/wallet/prepare-lock` & `/api/wallet/complete`).
- **6-Language UI + Plain-Language Guide:** English, Türkçe, 中文, Español, Русский, 日本語 + collapsible "How it works in 30 seconds" explainer.

## Live proof (Stellar Testnet, v2 contract `CABYTSCY4X6FALBLOY2SHSCTAHG662V5GI7OUAKJKEJHRXCY2U6CQVQ2`)
[Contract on Stellar Expert](https://stellar.expert/explorer/testnet/contract/CABYTSCY4X6FALBLOY2SHSCTAHG662V5GI7OUAKJKEJHRXCY2U6CQVQ2)

| # | Scenario | Result | Transaction |
|---|---|---|---|
| 1 | Healthy BTC oracle (5/5 exchanges, 46 ms) | `Released` | [settle](https://stellar.expert/explorer/testnet/tx/c753020f677930641db1f54c3f257e0d196a6261581a0e404b7036eb6cd40005) |
| 2 | Istanbul weather quorum (3/3 agencies, 412 ms) | `Released` | [settle](https://stellar.expert/explorer/testnet/tx/c4a815d90e1d5437bcffd18ec9bd5b13ef36f800421fab210a30b40aa71eae4b) |
| 3 | Provider too slow (4446 ms > 3500 ms SLA) | `Refunded` + 1.00 XLM slashed | [settle](https://stellar.expert/explorer/testnet/tx/ec049699b333dea84d7a8af09c9a811b48cdac2fc971517dff3a71dbbc869018) |
| 4 | Sensor drift (+18 °C, spread 18.80 > 3) | `Refunded` + 0.70 XLM slashed | [settle](https://stellar.expert/explorer/testnet/tx/795424ed40328e5cb2d630690ff9a08bc5697b72597a6013ec8e338a2142de49) |
| 5 | **1 bit flipped** in 2420 B ML-DSA-44 signature | Rejected: `Error(Crypto, InvalidInput)` | [lock](https://stellar.expert/explorer/testnet/tx/f5f4ce61dc6c9d6aad0e1d4509eeb78b4acbe6a04cbf5a9a38de5fd1912ef97b) |
| 6 | Custom API (`open.er-api.com`, `result, rates.TRY`) | `Released` | [settle](https://stellar.expert/explorer/testnet/tx/e8376c304c56b0abf53cb69593f8c5f7956a357f970ecb6660ce5c76d567fc1a) |
| 7 | Custom API (missing required field) | `Refunded` + 1.00 XLM slashed | [settle](https://stellar.expert/explorer/testnet/tx/e8046c15aaff007c055e1d4104b7fa7653b988a3d928da7710c235f3ec528fa8) |
| 8 | Sponsored Free Trial (`lock_sponsored`, weather) | `Released` (pool 14.00 → 13.65 XLM) | [settle](https://stellar.expert/explorer/testnet/tx/1e4406b29db114b0bb5f2f97dcc1013aa2949adc626f50f6656bc4e768fa7d73) |
| — | SpendGuard (`set_budget = 0.1 XLM`) | Blocked with `Error(Contract, #9)` | [set_budget](https://stellar.expert/explorer/testnet/tx/9f6fabfbdc37462716ee5069b4a771fbf41b77624d4a561a2b9fe974027206c9) |
| — | Kill-Switch (`set_paused(weather, true)`) | Blocked with `Error(Contract, #10)` | [set_paused](https://stellar.expert/explorer/testnet/tx/ae0a4d6259757f0e4e88038ca0e75c9445ea2d88c33522ec2dccd64dcabbd1ef) |

Full verification log: [docs/E2E_RUN_V2_2026-12-22.md](docs/E2E_RUN_V2_2026-12-22.md) (previous v1 run: [docs/E2E_RUN_2026-12-22.md](docs/E2E_RUN_2026-12-22.md)).

## Repo layout
- `contracts/orbit-escrow` — Hardened Soroban v2 contract + **20 unit & adversarial tests** (`cargo test`)
- `apps/web` — Next.js 15 app: 6-language UI, Freighter connect, Audit Trail, `/.well-known/x402`, SSRF-safe Custom API, Security Controls
- `packages/orbit-sdk` — Zero-dependency client SDK + TypeScript types + unit tests (`4/4`)
- `packages/orbit-mcp` — Zero-dependency stdio MCP server (6 tools) + smoke test (`1/1`)
- `scripts/deploy-testnet.mjs` — One-command Testnet deployment script
- `SECURITY.md` — Line-by-line security audit & threat model

## How to run & test
```bash
# Smart contract tests (20/20)
cd contracts/orbit-escrow && cargo test

# SDK & MCP tests (5/5)
cd packages/orbit-sdk && npm test
cd packages/orbit-mcp && npm test

# Deploy to Stellar Testnet & start web app
node scripts/deploy-testnet.mjs
cd apps/web && npm install && npm run dev
```

## Honest notes
- The verifier is currently a single trusted ML-DSA-44 signer (rotatable by admin via `rotate_pq_key`). An M-of-N threshold verifier committee is the natural production step.
- Currently deployed on Stellar Testnet (Friendbot XLM). Zero mocked transactions.
