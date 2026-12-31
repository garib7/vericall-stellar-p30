# Orbit Escrow (v2.2)

[![CI](https://github.com/garib7/vericall-stellar-p30/actions/workflows/ci.yml/badge.svg)](https://github.com/garib7/vericall-stellar-p30/actions/workflows/ci.yml)
![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)

**Post-quantum, SLA-bonded pay-per-call escrow for AI agents on Stellar (Protocol 30).**
Built for *Stellar Hacks: Full Orbit*. All code in this repository was written during the submission period (started 2026-12-22).

- **Live app (real Testnet transactions):** https://orbit-escrow-stellar.vercel.app
- **HTTP 402 pay-per-call API:** `GET https://orbit-escrow-stellar.vercel.app/api/x402/oracle`
- **Machine-readable x402 manifest:** https://orbit-escrow-stellar.vercel.app/.well-known/x402
- **CAP-0087 `ML-DSA-44` benchmark:** [docs/CAP0087_BENCHMARK.md](docs/CAP0087_BENCHMARK.md)
- **Demo video (1080p live Testnet walkthrough):** https://youtu.be/EY3VvwhhJIc
- **Security audit & threat model (`A-01`..`A-15`):** [SECURITY.md](SECURITY.md)

## The problem
AI agents buy data and APIs one call at a time (x402-style). Today the buyer pays first and *hopes*. If the API is slow, wrong, or down, the money is gone.

## Who it's for
- **Autonomous AI Agent & MCP Developers:** Agents calling paid data/API endpoints via HTTP 402 (`@orbit-escrow/sdk` or `@orbit-escrow/mcp`) that need cryptographic proof of delivery, bounded spend caps (`SpendGuard`), and automatic refunds if an API breaches its SLA.
- **Data, Oracle & API Providers:** Micro-API operators who want instant sub-cent per-call settlement on Stellar, verifiable trust differentiation via a staked SLA bond (2× slashing penalty on breach), and anti-Sybil sponsored free-trial pools to onboard new agent wallets.
- **Security-Conscious & Enterprise Buyers:** Teams preparing for long-term cryptographic durability with native **NIST FIPS 204 (`ML-DSA-44`)** post-quantum settlement receipts verified directly on-chain under Stellar Protocol 30 (CAP-0087).

## How Orbit Escrow works (in 30 seconds)
1. **Lock deposit:** The AI agent locks the call fee with BOTH `max_price` and `max_latency_ms` slippage guards in a Soroban escrow — or uses a provider-sponsored free trial (`lock_sponsored`) from a sponsor-isolated, anti-Sybil promo pool.
2. **Real provider responds:** Live BTC price from 5 exchanges, Istanbul weather quorum from 3 agencies, **or any public HTTPS JSON API** via our dedicated `custom` sandbox provider and socket-pinned SSRF-safe gateway.
3. **Post-quantum receipt:** A verifier measures latency and validates data quality/fields, then signs an **`ORBIT2`** contract-bound **`ML-DSA-44` (NIST FIPS 204)** attestation.
4. **Native on-chain verification (Protocol 30, CAP-0087 `ml_dsa_44_verify`):**
   - Fast & valid → **provider gets paid**
   - SLA breach / bad data / missing JSON field → **payer is refunded AND 2× the call price is slashed from the provider's bond** *(for sponsored free trials, refund + slash lock into a non-withdrawable `slashed_pool` — zero Sybil profit and zero provider self-recovery)*
   - 1 bit flipped in the signature → **Soroban reverts (`Error(Crypto, InvalidInput)`)**
   - No settlement before expiry (`12..=360` ledgers) → **payer (or exact sponsor promo bucket) reclaims funds**

## Try real HTTP 402 in 2 commands
```bash
# 1. Request without payment -> HTTP 402 Payment Required + PAYMENT-REQUIRED header
curl -i https://orbit-escrow-stellar.vercel.app/api/x402/oracle

# 2. Retry with X-PAYMENT -> HTTP 200 OK + X-PAYMENT-RESPONSE receipt + on-chain settlement
curl -i -H "X-PAYMENT: demo" https://orbit-escrow-stellar.vercel.app/api/x402/oracle
```

## Stellar Protocol 30 — CAP-0087 `ML-DSA-44` Benchmark
Measured directly via Soroban RPC + `stellar xdr decode` on Testnet v2.2 contract `CCHMM3IUVZKQUHKM5KPRT4P7KOAIFZEHUNTNNWOCJMHAIJHZWDPC3UWK` (full report: [docs/CAP0087_BENCHMARK.md](docs/CAP0087_BENCHMARK.md)):

| Entrypoint | CPU Instructions | % of 100M Budget | Read Bytes | Write Bytes | Resource Fee |
|---|---:|---:|---:|---:|---:|
| `lock()` | `1,359,720` | 1.36% | `144` | `4,256` | `153,575` stroops (0.01536 XLM) |
| `lock_sponsored()` | `1,460,453` | 1.46% | `0` | `4,632` | `424,689` stroops (0.04247 XLM) |
| `settle()` (`ML-DSA-44`) | `3,044,640` | **3.04%** | `144` | `1,228` | **`20,691` stroops (0.00207 XLM)** |

## What's new in v2.2 (Deep Red-Team Hardening)
- **Hardened Soroban Contract (`SECURITY.md`, A-01..A-15, 34/34 Rust tests + `#![no_std]` WASM CI):**
  - **Sponsor-isolated `Promo` pools (`A-11`):** separates `admin_pool`, `provider_pool`, and permanently non-withdrawable `slashed_pool` (+ `PromoSplit` for exact `reclaim()`), blocking both cross-sponsor theft and provider self-recovery of slashed bonds
  - **Dual slippage guards (`A-03` & `A-12`):** BOTH `max_price` (`#12`) and `max_latency_ms` (`#16`) on `lock()` and `lock_sponsored()`, plus 60s provider SLA cap
  - **Bounded timeouts (`A-13`):** `12..=360` ledgers (~1–30 min) blocks both 1-ledger free API extraction and 24-hour zero-cost bond encumbrance DoS
  - **Versioned PQ key rotation (`A-14`):** `rotate_pq_key()` increments `pq_key_version` without breaking in-flight open escrows
  - **Strict CEI & 30-day Core TTLs (`A-06`..`A-15`):** atomic `__constructor`, `Provider.encumbered`, snapshotted `Escrow.max_latency_ms`, `withdraw_bond()`, `withdraw_promo()`, self-dealing rejection, 518,400-ledger core TTLs
- **Web/API & Freighter Security Armor (`apps/web`, 8/8 real-module unit tests):**
  - `@stellar/stellar-sdk@17` Freighter XDR validator (`src/lib/xdr-guard.ts`) rejecting `FeeBumpTransaction` and validating all 6 lock args pre-broadcast + exact net `Wallet Δ`
  - Socket-pinned HTTPS SSRF guard (`pinnedHttpsGet`, blocks IPv4/IPv6 mapped/translated/NAT64/Teredo/trailing-dot, eliminates DNS-rebinding TOCTOU) on isolated `custom` sandbox provider
  - Strict `asFiniteNumber()` (rejects `null`/`""`/`false` → `0` coercion), single-flight raw provider caching, 50% fewer RPC calls via static dummy simulation source, memoized SHA-256 PQ fingerprint
  - `Content-Security-Policy`, HSTS, `Permissions-Policy`, JSON `Content-Type` CSRF enforcement (`415`), sliding-window rate limits (`429`), and round-trip SpendGuard/Kill-Switch (`ORBIT_ADMIN_API_TOKEN` bearer gate `403`)
- **Ecosystem & UX:** Live `GET /api/x402/[name]`, `@orbit-escrow/sdk` (`2.2.0`, 5/5 tests), `@orbit-escrow/mcp` (`2.2.0`, 6 tools, 1/1 test), SVG icon + dynamic OpenGraph card, Error Boundary, 6-language UI (`EN`, `TR`, `ZH`, `ES`, `RU`, `JA`), GitHub Actions CI (**48 automated tests** + WASM build), MIT `LICENSE`.

## Live proof (Stellar Testnet, v2.2 contract `CCHMM3IUVZKQUHKM5KPRT4P7KOAIFZEHUNTNNWOCJMHAIJHZWDPC3UWK`)
[Contract on Stellar Expert](https://stellar.expert/explorer/testnet/contract/CCHMM3IUVZKQUHKM5KPRT4P7KOAIFZEHUNTNNWOCJMHAIJHZWDPC3UWK)

| Escrow # | Scenario | Result | Transaction |
|---|---|---|---|
| 1 | CAP-0087 `ML-DSA-44` benchmark (`settle()` 3.04% CPU) | `Released` (`0.00207 XLM` resource fee) | [settle](https://stellar.expert/explorer/testnet/tx/f5f22220a2bc3be9fe80e1e5fb41789d943b1be4c75e974f6348653c42dbd929) |
| 2 | HTTP 402 `GET /api/x402/oracle` (`X-PAYMENT: demo`) | **`402` → `200`** + `Released` (394 ms) | [settle](https://stellar.expert/explorer/testnet/tx/34bd442ff4d097bdadd01184b4fd2a65037de1a0bd507bca462ed701f5f6b67f) |
| 3 | Healthy BTC oracle (5/5 exchanges, 157 ms) | `Released` | [settle](https://stellar.expert/explorer/testnet/tx/671e8e12a57df7b91b8aabed0da011f918ae81b039714cd86a9b30beac6006cb) |
| 4 | Istanbul weather quorum (3/3 agencies, 413 ms) | `Released` | [settle](https://stellar.expert/explorer/testnet/tx/e43d465bbf488dfb477a19d688f0231d5843e84ac8ae1dc110b82e1cfcded5a4) |
| 5 | Provider too slow (4421 ms > 3500 ms SLA) | `Refunded` + **1.00 XLM slashed** | [settle](https://stellar.expert/explorer/testnet/tx/b35b6ec771eeeb5a3b5063e99d7ee5dff1c5a4a03a1b42cead970cc9dd1de493) |
| 6 | Sensor drift (quorum mismatch, 311 ms) | `Refunded` + **0.70 XLM slashed** | [settle](https://stellar.expert/explorer/testnet/tx/d818732d26af589116da93e843a37b5eb99de1f6a7d070b1f36b333c6ed98402) |
| 7 | **1 bit flipped** in 2420 B `ML-DSA-44` signature | Rejected: `Error(Crypto, InvalidInput)` (`1.00 XLM` encumbered) | [lock](https://stellar.expert/explorer/testnet/tx/283aede67c7c9766ed37e618dd1090c9e44582857ebb1e279c671e5094246ef6) |
| 8 | Custom API (`open.er-api.com`, socket-pinned) | `Released` on `custom` sandbox (302 ms) | [settle](https://stellar.expert/explorer/testnet/tx/243880af63f4add962ed82595a970d5c47056392ed5b5a8aa63a072e30af8287) |
| 9 | Custom API (missing field) | `Refunded` + **0.50 XLM slashed** (`oracle` untouched) | [settle](https://stellar.expert/explorer/testnet/tx/e5072400c0da05911e3d1e3136c66c711f930c0c8c8f52ca622b66829484aa47) |
| 10 | Sponsored Free Trial (`lock_sponsored`, weather) | `Released` (pool `35.00` → `34.65 XLM`) | [settle](https://stellar.expert/explorer/testnet/tx/6be49a9db597c160964c95949942a439a095d92ef0ba1399728c593257b80146) |
| 11 | **Non-custodial user wallet** (`/api/wallet/prepare-lock` → signed v17 XDR → `/complete`) | `Released` (421 ms, exact **`-0.5000 XLM`** delta) | [settle](https://stellar.expert/explorer/testnet/tx/10e6d4fdff231b9831466157b8f32af3b4e34a0f672f944fec6c3ca52ce379a9) |
| — | CSRF `text/plain` (`415`), SSRF `169.254.169.254`/`[::ffff:7f00:1]`/`localhost.` (`400`), raw `set_paused` (`403`) | All blocked | — |
| — | Round-trip SpendGuard (`test_budget_guard`) & Kill-Switch (`test_kill_switch`) | Blocked `#9` / `#10` + auto-reset/resumed | [budget](https://stellar.expert/explorer/testnet/tx/722fbcfc2d148bfce9d8f9320b11fbd6d38626ca5a0e1b935974beba21400550) · [resume](https://stellar.expert/explorer/testnet/tx/d7a751c9f5e522950b6551f62bd23e27e16e7e1434502be5baf26ed716511dc5) |

Full verification log: [docs/E2E_RUN_V2_2_2026-12-31.md](docs/E2E_RUN_V2_2_2026-12-31.md) (previous runs: [v2.1](docs/E2E_RUN_V2_1_2026-12-23.md) · [v2](docs/E2E_RUN_V2_2026-12-22.md) · [v1](docs/E2E_RUN_2026-12-22.md)).

## Repo layout
- `contracts/orbit-escrow` — Hardened Soroban v2.2 contract + **34 unit & adversarial tests** (`cargo test`)
- `apps/web` — Next.js 15 app: HTTP 402 API, Freighter wallet connect, 6-language UI, Audit Trail, `/.well-known/x402`, socket-pinned Custom API, round-trip Security Controls + **8 real-module unit tests**
- `packages/orbit-sdk` — Zero-dependency client SDK (`2.2.0`) + TypeScript types + **5 unit tests**
- `packages/orbit-mcp` — Zero-dependency stdio MCP server (`2.2.0`, 6 tools) + **1 smoke test**
- `scripts/deploy-testnet.mjs` — Atomic `__constructor` Testnet deployment script (env-based signing, `0o600` local key files)
- `scripts/benchmark-cap0087.mjs` — Soroban RPC + XDR resource benchmark script
- `.github/workflows/ci.yml` — Automated Rust (34 tests + `wasm32v1-none` `#![no_std]` build) + Node (14 tests + Next.js typegen/tsc/build) CI
- `SECURITY.md` — Line-by-line security audit & threat model (`A-01`..`A-15`)
- `LICENSE` — MIT License

## How to run & test (48 automated tests)

### Option A — Try immediately (no local setup)
- **Live Web App (Stellar Testnet):** https://orbit-escrow-stellar.vercel.app (1-click Testnet demo wallet or **Connect Freighter** for non-custodial signing)
- **Live HTTP 402 API:** `curl -i https://orbit-escrow-stellar.vercel.app/api/x402/oracle` → retry with `-H "X-PAYMENT: demo"`

### Option B — Run locally from source
**Prerequisites:** Node.js 22+, Rust toolchain with `wasm32v1-none` target (`rustup target add wasm32v1-none`), and Stellar CLI 30+ (for contract deployment).

```bash
# 1. Smart contract unit & adversarial tests (34/34)
cd contracts/orbit-escrow && cargo test && cd ../..

# 2. Install web dependencies first (also required by deploy & benchmark scripts)
cd apps/web && npm ci

# 3. Real-module Web security & Freighter XDR tests (8/8), typecheck & production build
npm test && npx next typegen && npx tsc --noEmit && npm run build && cd ../..

# 4. SDK & MCP Server tests (6/6)
cd packages/orbit-sdk && npm test && cd ../..
cd packages/orbit-mcp && npm test && cd ../..

# 5. Deploy fresh contract to Stellar Testnet (writes gitignored apps/web/.env.local) & start app
node scripts/deploy-testnet.mjs
cd apps/web && npm run dev
# Open http://localhost:3000
```

### Environment variables (no secrets committed — see `apps/web/.env.example`)
Generated automatically into gitignored `apps/web/.env.local` by `node scripts/deploy-testnet.mjs`, or configure manually against an existing deployment:

| Variable | Required | Purpose |
|---|---|---|
| `NEXT_PUBLIC_ORBIT_CONTRACT_ID` | Yes | Deployed Soroban `orbit-escrow` contract ID (`C...`) |
| `NEXT_PUBLIC_XLM_SAC` | Yes | Stellar Asset Contract address for native XLM on Testnet |
| `NEXT_PUBLIC_ORACLE_PROVIDER` | Yes | Registered BTC oracle provider Stellar address (`G...`) |
| `NEXT_PUBLIC_WEATHER_PROVIDER` | Yes | Registered Istanbul weather provider address (`G...`) |
| `NEXT_PUBLIC_CUSTOM_PROVIDER` | Yes | Registered Custom HTTPS JSON sandbox provider address (`G...`) |
| `ORBIT_ADMIN_SECRET` | Yes | Testnet admin/provider keypair secret for demo controls & registrations *(never commit)* |
| `ORBIT_AGENT_SECRET` | Yes | Testnet demo agent keypair secret for 1-click walkthroughs *(never commit)* |
| `ORBIT_PQ_SEED_HEX` | Yes | 64-hex-char deterministic seed for `ML-DSA-44` verifier keypair *(never commit)* |
| `STELLAR_RPC_URL` | Optional | Server-side Soroban RPC endpoint (defaults to Stellar Testnet RPC) |
| `NEXT_PUBLIC_STELLAR_RPC_URL` | Optional | Browser-side Soroban RPC endpoint for Freighter simulation |
| `NEXT_PUBLIC_STELLAR_NETWORK_PASSPHRASE` | Optional | Network passphrase (defaults to Testnet) |
| `ORBIT_ADMIN_API_TOKEN` | Optional | Bearer token to unlock raw `set_budget` / `set_paused` admin calls (returns HTTP `403` when unset) |

Additional machine-readable runbook & full API/MCP reference: [AGENTS.md](AGENTS.md).

## Honest notes (What is live vs. demo/simulated)
- **100% real on-chain execution & live data:** Every escrow (`lock`, `lock_sponsored`, `settle`, `reclaim`), `CAP-0087` `ML-DSA-44` signature verification, 2× bond slash, and control call executes on **Stellar Testnet (Protocol 30)** with real verifiable TX hashes. Market prices (5 live exchanges), Istanbul weather (3 live agencies), and Custom API calls fetch real live HTTPS data. Zero mocked transactions.
- **Intentional demo fault triggers (`slow`, `drift`, `forge`):** The dashboard's fault-injection scenarios deliberately inject latency, quorum drift, or a 1-bit signature flip so judges can trigger and verify real on-chain slashing and real Soroban `Error(Crypto, InvalidInput)` rejection on demand.
- **1-click demo wallet vs. non-custodial Freighter:** A pre-funded Friendbot Testnet demo wallet (`ORBIT_AGENT_SECRET`, also backing `X-PAYMENT: demo`) is provided so anyone can test without wallet setup. Full non-custodial client signing is live via **Connect Freighter** (`/api/wallet/prepare-lock` → Freighter sign → `/api/wallet/complete`).
- **Demo video version note:** The walkthrough video (`https://youtu.be/EY3VvwhhJIc`) was filmed on **v2.1** (`CAJJNXTT...OLA2`) right before the **v2.2** security-hardening redeploy (`CCHMM3...3UWK`). All UI flows are identical; v2.2 adds findings `A-11`..`A-15`, Freighter v17 XDR guard, and socket-pinned SSRF protection.
- **Testnet & production roadmap:** Currently deployed on Stellar Testnet (Friendbot XLM) with a single rotatable `ML-DSA-44` verifier key (versioned `rotate_pq_key` preserves in-flight escrows) and an in-memory per-instance API rate limiter. Production Mainnet deployment would upgrade the verifier to an M-of-N threshold signing committee, place admin behind an offline multisig, and back rate limits with Redis.
