# Orbit Escrow (v2.1)

[![CI](https://github.com/garib7/vericall-stellar-p30/actions/workflows/ci.yml/badge.svg)](https://github.com/garib7/vericall-stellar-p30/actions/workflows/ci.yml)
![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)

**Post-quantum, SLA-bonded pay-per-call escrow for AI agents on Stellar (Protocol 30).**
Built for *Stellar Hacks: Full Orbit*. All code in this repository was written during the submission period (started 2026-12-22).

- **Live app (real Testnet transactions):** https://orbit-escrow-stellar.vercel.app
- **HTTP 402 pay-per-call API:** `GET https://orbit-escrow-stellar.vercel.app/api/x402/oracle`
- **Machine-readable x402 manifest:** https://orbit-escrow-stellar.vercel.app/.well-known/x402
- **CAP-0087 `ML-DSA-44` benchmark:** [docs/CAP0087_BENCHMARK.md](docs/CAP0087_BENCHMARK.md)
- **Demo video (v2 live Testnet run):** https://youtu.be/mVNTCTFqzJE
- **Security audit & threat model:** [SECURITY.md](SECURITY.md)

## The problem
AI agents buy data and APIs one call at a time (x402-style). Today the buyer pays first and *hopes*. If the API is slow, wrong, or down, the money is gone.

## How Orbit Escrow works (in 30 seconds)
1. **Lock deposit:** The AI agent locks the call fee (with a `max_price` slippage guard) in a Soroban escrow — or uses a provider-sponsored free trial (`lock_sponsored`) backed by a hard-capped promo pool.
2. **Real provider responds:** Live BTC price from 5 exchanges, Istanbul weather quorum from 3 agencies, **or any public HTTPS JSON API** via our dedicated `custom` sandbox provider and SSRF-safe gateway.
3. **Post-quantum receipt:** A verifier measures latency and validates data quality/fields, then signs an **`ORBIT2`** contract-bound **`ML-DSA-44` (NIST FIPS 204)** attestation.
4. **Native on-chain verification (Protocol 30, CAP-0087 `ml_dsa_44_verify`):**
   - Fast & valid → **provider gets paid**
   - SLA breach / bad data / missing JSON field → **payer is refunded AND 2× the call price is slashed from the provider's bond** *(for sponsored free trials, refund + slash return to the promo pool — zero Sybil profit)*
   - 1 bit flipped in the signature → **Soroban reverts (`Error(Crypto, InvalidInput)`)**
   - No settlement before expiry → **payer (or promo pool) reclaims funds**

## Try real HTTP 402 in 2 commands
```bash
# 1. Request without payment -> HTTP 402 Payment Required + PAYMENT-REQUIRED header
curl -i https://orbit-escrow-stellar.vercel.app/api/x402/oracle

# 2. Retry with X-PAYMENT -> HTTP 200 OK + X-PAYMENT-RESPONSE receipt + on-chain settlement
curl -i -H "X-PAYMENT: demo" https://orbit-escrow-stellar.vercel.app/api/x402/oracle
```

## Stellar Protocol 30 — CAP-0087 `ML-DSA-44` Benchmark
Measured directly via Soroban RPC + `stellar xdr decode` on Testnet contract `CAJJNXTTNPQRJHQRMAD4QA35J7HOMNTMQV35SLUPQ3M3SI7QJEIZOLA2` (full report: [docs/CAP0087_BENCHMARK.md](docs/CAP0087_BENCHMARK.md)):

| Entrypoint | CPU Instructions | % of 100M Budget | Read Bytes | Write Bytes | Resource Fee |
|---|---:|---:|---:|---:|---:|
| `lock()` | `1,246,979` | 1.25% | `144` | `2,828` | `80,920` stroops (0.00809 XLM) |
| `lock_sponsored()` | `1,219,054` | 1.22% | `0` | `2,844` | `104,250` stroops (0.01043 XLM) |
| `settle()` (`ML-DSA-44`) | `2,961,562` | **2.96%** | `144` | `1,196` | **`20,652` stroops (0.00207 XLM)** |

## What's new in v2.1 (Audit Hardening + Standards)
- **Hardened Smart Contract (`SECURITY.md`, A-01..A-10, 26/26 Rust tests):**
  - Atomic `pub fn __constructor` (eliminates deploy front-running)
  - `Provider.encumbered` reserving `2 × price` per concurrent open escrow (prevents bond over-leverage)
  - `Escrow.max_latency_ms` snapshotted at lock time (prevents retroactive SLA weakening)
  - `withdraw_bond()` & `withdraw_promo()` liquidity exit (respecting active obligations)
  - `lock_sponsored(..., max_price)` slippage guard + `budget(payer)` getter + full `bump_instance` / Budget TTL + checked arithmetic
  - **3rd dedicated `custom` sandbox provider** so arbitrary custom API schema failures never slash the BTC Oracle bond
- **Web/API Security Armor (`apps/web`, 4/4 tests):**
  - Atomic round-trip `test_budget_guard` / `test_kill_switch` (`finally` auto-reset/resume); raw `set_paused`/`set_budget` locked behind bearer token (`ORBIT_ADMIN_API_TOKEN`, HTTP 403 by default)
  - Strict Freighter XDR validation (`wallet/complete` verifies target contract & entrypoint, reads `escrow(id)` directly from chain, disables client fault injection on user wallets)
  - IPv4 + IPv6-hex mapped + port 443 + DNS re-check + 256 KB streaming SSRF guard (`lib/ssrf.ts`)
  - Per-signer sequential TX queue + `tx_bad_seq` retry, strict 64-hex attestation checks, `Number.isFinite` quorum checks, security response headers
- **Real HTTP `402` + Ecosystem & CI:**
  - Live `GET /api/x402/[name]` returning standard HTTP `402` + `PAYMENT-REQUIRED` / `X-PAYMENT-RESPONSE` headers
  - Zero-dependency `@orbit-escrow/sdk` (`fetchWith402`, `testBudgetGuard`, `testKillSwitch`, **5/5 tests**) & `@orbit-escrow/mcp` (6 tools, **1/1 test**)
  - GitHub Actions CI (`.github/workflows/ci.yml`), MIT `LICENSE`, 6-language UI (`EN`, `TR`, `ZH`, `ES`, `RU`, `JA`), full keyboard focus & mobile responsiveness

## Live proof (Stellar Testnet, v2.1 contract `CAJJNXTTNPQRJHQRMAD4QA35J7HOMNTMQV35SLUPQ3M3SI7QJEIZOLA2`)
[Contract on Stellar Expert](https://stellar.expert/explorer/testnet/contract/CAJJNXTTNPQRJHQRMAD4QA35J7HOMNTMQV35SLUPQ3M3SI7QJEIZOLA2)

*Live v2.1 E2E proof table populated immediately after Vercel deployment verification.*
*(Previous runs: [docs/E2E_RUN_V2_2026-12-22.md](docs/E2E_RUN_V2_2026-12-22.md) · [docs/E2E_RUN_2026-12-22.md](docs/E2E_RUN_2026-12-22.md))*

## Repo layout
- `contracts/orbit-escrow` — Hardened Soroban v2.1 contract + **26 unit & adversarial tests** (`cargo test`)
- `apps/web` — Next.js 15 app: HTTP 402 API, 6-language UI, Freighter connect, Audit Trail, `/.well-known/x402`, SSRF-safe Custom API, round-trip Security Controls + **4 unit tests**
- `packages/orbit-sdk` — Zero-dependency client SDK + TypeScript types + **5 unit tests**
- `packages/orbit-mcp` — Zero-dependency stdio MCP server (6 tools) + **1 smoke test**
- `scripts/deploy-testnet.mjs` — Atomic `__constructor` Testnet deployment script (env-based signing, `0o600` local key files)
- `scripts/benchmark-cap0087.mjs` — Soroban RPC + XDR resource benchmark script
- `.github/workflows/ci.yml` — Automated Rust + Node test/typecheck/build CI
- `SECURITY.md` — Line-by-line security audit & threat model (`A-01`..`A-10`)
- `LICENSE` — MIT License

## How to run & test (36 automated tests)
```bash
# Smart contract tests (26/26)
cd contracts/orbit-escrow && cargo test

# Web security/SSRF/PQ tests (4/4), typecheck & build
cd apps/web && npm test && npx tsc --noEmit && npm run build

# SDK & MCP tests (6/6)
cd packages/orbit-sdk && npm test
cd packages/orbit-mcp && npm test

# Deploy to Stellar Testnet & start web app
node scripts/deploy-testnet.mjs
cd apps/web && npm install && npm run dev
```

## Honest notes
- The verifier is currently a single trusted `ML-DSA-44` signer (rotatable by admin via `rotate_pq_key`). An M-of-N threshold verifier committee is the natural production step.
- Currently deployed on Stellar Testnet (Friendbot XLM). Zero mocked transactions.
