# Orbit Escrow (v2.3)

[![CI](https://github.com/garib7/vericall-stellar-p30/actions/workflows/ci.yml/badge.svg)](https://github.com/garib7/vericall-stellar-p30/actions/workflows/ci.yml)
![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)

**Post-quantum, SLA-bonded pay-per-call escrow for AI agents on Stellar (Protocol 30).**
Built for *Stellar Hacks: Full Orbit*. All code in this repository was written during the submission period (started 2026-12-22).

- **Live app (real Testnet transactions):** https://orbit-escrow-stellar.vercel.app
- **HTTP 402 pay-per-call API:** `GET https://orbit-escrow-stellar.vercel.app/api/x402/oracle`
- **Machine-readable x402 manifest:** https://orbit-escrow-stellar.vercel.app/.well-known/x402
- **CAP-0087 `ML-DSA-44` benchmark:** [docs/CAP0087_BENCHMARK.md](docs/CAP0087_BENCHMARK.md)
- **Demo video (1080p live Testnet walkthrough):** https://youtu.be/EY3VvwhhJIc
- **Security audit & threat model (`A-01`..`A-21`):** [SECURITY.md](SECURITY.md)

## The problem
AI agents buy data and APIs one call at a time (x402-style). Today the buyer pays first and *hopes*. If the API is slow, wrong, or down, the money is gone.

## Who it's for
- **Autonomous AI Agent & MCP Developers:** Agents calling paid data/API endpoints via HTTP 402 (`@orbit-escrow/sdk` or `@orbit-escrow/mcp`) that need cryptographic proof of delivery, bounded spend caps (`SpendGuard`), and automatic refunds if an API breaches its SLA.
- **Data, Oracle & API Providers:** Micro-API operators who want instant sub-cent per-call settlement on Stellar, verifiable trust differentiation via a staked SLA bond (2× slashing penalty on breach), and anti-Sybil sponsored free-trial pools to onboard new agent wallets.
- **Security-Conscious & Enterprise Buyers:** Teams preparing for long-term cryptographic durability with native **NIST FIPS 204 (`ML-DSA-44`)** post-quantum settlement receipts verified directly on-chain under Stellar Protocol 30 (CAP-0087).

## How Orbit Escrow works (in 30 seconds)
1. **Lock deposit:** The AI agent locks the call fee with BOTH `max_price` and `max_latency_ms` slippage guards in a Soroban escrow — or uses a provider-sponsored free trial (`lock_sponsored`) from a sponsor-isolated, capped anti-Sybil promo pool.
2. **Real provider responds:** Live BTC price from 5 exchanges (2,200 ms per-source timeout, relative 0.5% spread guard), Istanbul weather quorum from 3 agencies, **or any public HTTPS JSON API** via our dedicated `custom` sandbox provider and socket-pinned, Slowloris-safe SSRF gateway.
3. **Post-quantum receipt:** A verifier measures latency and validates data quality/fields, then signs an **`ORBIT2`** contract-bound **`ML-DSA-44` (NIST FIPS 204)** attestation.
4. **Native on-chain verification (Protocol 30, CAP-0087 `ml_dsa_44_verify`):**
   - Fast & valid → **provider gets paid**
   - SLA breach / bad data / missing JSON field → **payer receives pull-over-push `Claimable` credit (auto-claimed for healthy wallets) for deposit + 2× bond slash** *(for sponsored trials, admin principal returns to `admin_pool`, provider deposit + 2× slash route permanently to global `Treasury`, and caller quota is refunded)*
   - 1 bit flipped in the signature → **Soroban reverts (`Error(Crypto, InvalidInput)`)**
   - No settlement before dynamic expiry (`12 + ceil(SLA/4s)..=360` ledgers, `<= 36` sponsored) → **payer or exact sponsor bucket reclaims funds**

## Try real HTTP 402 in 2 commands
```bash
# 1. Request without payment -> HTTP 402 Payment Required + PAYMENT-REQUIRED header
curl -i https://orbit-escrow-stellar.vercel.app/api/x402/oracle

# 2. Retry with X-PAYMENT -> HTTP 200 OK + X-PAYMENT-RESPONSE receipt + on-chain settlement
curl -i -H "X-PAYMENT: demo" https://orbit-escrow-stellar.vercel.app/api/x402/oracle
```

## Stellar Protocol 30 — CAP-0087 `ML-DSA-44` Benchmark
Measured in-process via Soroban RPC envelope XDR on Testnet v2.3 contract `CBMTTEJABHPUVEDRI2XV6QPERZUSJJM24CAUWIDZ3A35FRNIUAB3O3UT` (full report: [docs/CAP0087_BENCHMARK.md](docs/CAP0087_BENCHMARK.md)):

| Entrypoint | Measurement | CPU Instructions | % of 100M Budget | Read Bytes | Write Bytes | Resource Fee |
|---|---|---:|---:|---:|---:|---:|
| `lock()` | RPC simulation | `1,372,922` | 1.37% | `144` | `1,664` | `155,941` stroops (0.01559 XLM) |
| `lock_sponsored()` | RPC simulation | `1,496,185` | 1.50% | `0` | `2,084` | `422,992` stroops (0.04230 XLM) |
| `settle()` (`ML-DSA-44`) | Confirmed on-chain TX | `3,096,463` | **3.10%** | `144` | `1,340` | **`21,066` stroops (0.00211 XLM)** |

## What's new in v2.3 (3-Round / 6-Agent Red-Team Hardening)
- **Hardened Soroban Contract (`SECURITY.md`, A-01..A-21, 43/43 Rust tests + `env.auths()` + `#![no_std]` WASM CI):**
  - **Protocol `Treasury` & Admin Grant Caps (`A-16`):** removed recoverable `slashed_pool`; sponsored breaches permanently route `from_provider + 2× slash` to global `Key::Treasury`, restore `from_admin` principal, pin `admin_max_price` / `admin_max_latency_ms`, and lock `per_wallet` while `admin_pool > 0 || admin_encumbered > 0`
  - **Sponsored DoS Protection & Fair Quota (`A-17`):** `sponsored_encumbered <= bond / 2` cap, `MAX_SPONSORED_TIMEOUT_LEDGERS = 36`, `set_sponsored_enabled()` toggle, and automatic quota refund on verified SLA breach
  - **Pull-over-Push `Claimable` Credits (`A-18`):** `settle()` breach & `reclaim()` credit `Key::Claimable` + permissionless `claim(recipient)` so `AccountMerge` or frozen SAC trustlines can never trap `Provider.encumbered`
  - **Persistent PQ Keys & Emergency Revocation (`A-19`):** moved `Key::PqKeyVer(ver)` to `persistent()` storage (eliminates 64 KB `instance()` rotation ceiling), removed fail-open fallback, added `revoke_pq_key(ver)` (`#17`)
  - **Dynamic SLA Timeout, Provider Exit & Two-Step Admin (`A-20`..`A-21`):** `min_timeout = 12 + ceil(SLA / 4000)`, `set_self_paused()`, `propose_admin()` / `accept_admin()`, enriched `Settled` event
- **Web/API, Freighter 6/6 XDR Guard & Ecosystem Hardening (`59` CI tests):**
  - Complete 6/6 `ScVal.type` + `op.auth` + `fee` + `memo` + `payer == source` validation (`xdr-guard.ts`) + HMAC `prepareToken` + UI slippage ceilings + deterministic `Wallet Δ`
  - Socket-pinned HTTPS SSRF + **wall-clock Slowloris timeout** (`pinnedHttpsGet` tested with live ephemeral TLS server on CI) + **v2.3.1** prompt-injection framing (`untrustedExternalData`), caller-side `maxPriceXlm`/`maxLatencyMs` ceilings on `/api/custom`, `pqKeyVersion` attribution on `/api/escrows`, `prepareTokenVerified` on `/api/wallet/complete`, and transparent operator/sponsor `disclosure` on `/.well-known/x402`
  - Fixed OpenGraph social card (`/opengraph-image` HTTP 200 PNG with exact v2.3 metrics)
  - Browser/Edge-safe `@orbit-escrow/sdk@2.3.0` (6/6 + strict `tsc .d.ts`), hardened `@orbit-escrow/mcp@2.3.0` (1 MiB frame cap, `EPIPE`, JSON-RPC 2.0, SDK + standalone fallback 2/2), 6-language UI (`EN`, `TR`, `ZH`, `ES`, `RU`, `JA`), MIT `LICENSE`

## Live proof (Stellar Testnet, v2.3 contract `CBMTTEJABHPUVEDRI2XV6QPERZUSJJM24CAUWIDZ3A35FRNIUAB3O3UT`)
[Contract on Stellar Expert](https://stellar.expert/explorer/testnet/contract/CBMTTEJABHPUVEDRI2XV6QPERZUSJJM24CAUWIDZ3A35FRNIUAB3O3UT)

| Escrow # | Scenario | Result | Transaction |
|---|---|---|---|
| 1 | CAP-0087 `ML-DSA-44` benchmark (`settle()` 3.10% CPU) | `Released` (`0.00211 XLM` resource fee) | [settle](https://stellar.expert/explorer/testnet/tx/f87ae7235586402ffc2c9731f677b3b6614ca5882afb722d3a20b651d8973661) |
| 2 | HTTP 402 `GET /api/x402/oracle` (`X-PAYMENT: demo`) | **`402` → `200`** + `Released` (129 ms) | [settle](https://stellar.expert/explorer/testnet/tx/ecf76da0a7bef6ffd1763f39f402487ce050b0077d918bda700408d0bffbf2e8) |
| 3 | Healthy BTC oracle (5/5 exchanges, 140 ms) | `Released` | [settle](https://stellar.expert/explorer/testnet/tx/f91a361660abfd0841f479374edc79d82fda9ce96c01076374e3fea67dcc9673) |
| 4 | Istanbul weather quorum (3/3 agencies, 577 ms) | `Released` | [settle](https://stellar.expert/explorer/testnet/tx/5c9716abae46fe98c791250dc0dd8b00351be13bc9c231a266051a590881319f) |
| 5 | Provider too slow (4435 ms > 3500 ms SLA) | `Refunded` + **auto-`claim()`** | [settle](https://stellar.expert/explorer/testnet/tx/93fac9bb7028ad4a5549f33ab8b5ed15f13ce99f8cb6878d8cee71c9d7f97d62) |
| 6 | Sensor drift (quorum mismatch, 313 ms) | `Refunded` + **auto-`claim()`** | [settle](https://stellar.expert/explorer/testnet/tx/782e40b6e8aea5b9a06ba4deabb151a2f53614c0e2d31c9066147afd36efc57a) |
| 7 | **1 bit flipped** in 2420 B `ML-DSA-44` signature | Rejected: `Error(Crypto, InvalidInput)` | [lock](https://stellar.expert/explorer/testnet/tx/9cdc79a9aa501c6eefe5a5fdfc0a4037c5b6679ead9f228f01712c9d6c2dfc1a) |
| 8 | Custom API (`open.er-api.com`, socket-pinned) | `Released` on `custom` sandbox (286 ms) | [settle](https://stellar.expert/explorer/testnet/tx/603de0d71bab4e27bcbb1b308947c75579d45099ad7cf047a241376972846f33) |
| 9 | Custom API (missing field) | `Refunded` + **auto-`claim()`** | [settle](https://stellar.expert/explorer/testnet/tx/1568da492a7999bb0be3619d70adff3b88bd78a58c0083c164e92f122676f1b0) |
| 10 | Sponsored Free Trial (`lock_sponsored`, `timeout=30`) | `Released` | [settle](https://stellar.expert/explorer/testnet/tx/698953f95f8d3cd0b593b1a14c2958db083ab665e85da8b0aa8d98ccb08bf24e) |
| 11 | **Non-custodial user wallet** (6/6 XDR + `op.auth` + HMAC `prepareToken`) | `Released` (193 ms, exact **`-0.5000 XLM`**) | [settle](https://stellar.expert/explorer/testnet/tx/34063f43f2119fd55673a638596f0c7305f02d26a081f75b8a70a757799fe088) |
| — | `GET /opengraph-image` (`HTTP 200 image/png`, 128 KB), CSRF `415`, SSRF `400`, raw `set_paused` `403`, `prepare-lock` slippage `409` | All passed | — |

Full live v2.3 verification log (**23/23 passed**): [docs/E2E_RUN_V2_3_2026-12-31.md](docs/E2E_RUN_V2_3_2026-12-31.md) (previous runs: [v2.2](docs/E2E_RUN_V2_2_2026-12-31.md) · [v2.1](docs/E2E_RUN_V2_1_2026-12-23.md) · [v2](docs/E2E_RUN_V2_2026-12-22.md) · [v1](docs/E2E_RUN_2026-12-22.md)).

## Repo layout
- `contracts/orbit-escrow` — Hardened Soroban v2.3 contract (`2.3.0`) + **43 unit & adversarial tests** (`cargo test`)
- `apps/web` — Next.js 15 app (`2.3.0`): HTTP 402 API, Freighter 6/6 XDR guard, HMAC `prepareToken`, 6-language UI, Audit Trail, `/.well-known/x402`, socket-pinned Slowloris-safe Custom API, mutex-protected controls + **8 real-module unit tests**
- `packages/orbit-sdk` — Zero-dependency client SDK (`2.3.0`) + strict TypeScript types + **6 unit tests**
- `packages/orbit-mcp` — Zero-dependency stdio MCP server (`2.3.0`, 6 tools) + **2 tests** (SDK + standalone fallback)
- `scripts/deploy-testnet.mjs` — Atomic `__constructor` Testnet deployment script (sanitized Cargo env, POSIX `0o600` + Windows `whoami` `icacls`)
- `scripts/benchmark-cap0087.mjs` — In-process Soroban RPC envelope XDR benchmark script
- `.github/workflows/ci.yml` — Automated Rust (43 tests + `wasm32v1-none` `#![no_std]` build) + Node (16 tests + strict SDK `.d.ts` + Next.js typegen/tsc/build) CI
- `SECURITY.md` — Line-by-line security audit & threat model (`A-01`..`A-21`)
- `LICENSE` — MIT License

## How to run & test (59 automated tests)

### Option A — Try immediately (no local setup)
- **Live Web App (Stellar Testnet):** https://orbit-escrow-stellar.vercel.app (1-click Testnet demo wallet or **Connect Freighter** for non-custodial signing)
- **Live HTTP 402 API:** `curl -i https://orbit-escrow-stellar.vercel.app/api/x402/oracle` → retry with `-H "X-PAYMENT: demo"`

### Option B — Run locally from source
**Prerequisites:** Node.js **22.6+** (required for `--experimental-strip-types`), Rust toolchain with `wasm32v1-none` target (`rustup target add wasm32v1-none`), and [Stellar CLI 30+](https://developers.stellar.org/docs/tools/cli/install-cli) (for contract deployment). *(Commands below use bash/zsh `&&` chaining; on Windows PowerShell 5.1 run lines separately.)*

```bash
# 1. Smart contract unit & adversarial tests (43/43, incl. env.auths())
cd contracts/orbit-escrow && cargo test && cd ../..

# 2. Install web dependencies first (also used by deploy & benchmark scripts)
cd apps/web && npm ci && cd ../..

# 3. Real-module Web security, SSRF & XDR tests (8/8), typecheck & production build
cd apps/web && npm test && npx next typegen && npx tsc --noEmit && npm run build && cd ../..

# 4. SDK & MCP Server tests (8/8)
cd packages/orbit-sdk && npm test && cd ../..
cd packages/orbit-mcp && npm test && cd ../..

# 5. Deploy fresh contract to Stellar Testnet (writes apps/web/.env.local, .testnet_keys.json, deployments.testnet.json)
node scripts/deploy-testnet.mjs

# 6. Optional: reproduce CAP-0087 benchmark & start local web app
node scripts/benchmark-cap0087.mjs
cd apps/web && npm run dev
# Open http://localhost:3000
```

### Environment variables (no secrets committed — see `apps/web/.env.example`)
Generated automatically into gitignored `apps/web/.env.local` by `node scripts/deploy-testnet.mjs`. *(Note: for local settlement testing, deploy your own contract via step 5 above so `ORBIT_PQ_SEED_HEX` matches the on-chain verifier public key; using a mismatched seed causes `Error(Crypto, InvalidInput)` on `settle()`.)*

| Variable | Required | Purpose |
|---|---|---|
| `NEXT_PUBLIC_ORBIT_CONTRACT_ID` | Yes | Deployed Soroban `orbit-escrow` contract ID (`C...`) |
| `NEXT_PUBLIC_XLM_SAC` | Yes | Stellar Asset Contract address for native XLM on Testnet |
| `NEXT_PUBLIC_ORACLE_PROVIDER` | Yes | Registered BTC oracle provider Stellar address (`G...`) |
| `NEXT_PUBLIC_WEATHER_PROVIDER` | Yes | Registered Istanbul weather provider address (`G...`) |
| `NEXT_PUBLIC_CUSTOM_PROVIDER` | Yes | Registered Custom HTTPS JSON sandbox provider address (`G...`) |
| `ORBIT_ADMIN_SECRET` | Yes | Testnet admin/provider keypair secret for demo controls *(never commit)* |
| `ORBIT_AGENT_SECRET` | Yes | Testnet demo agent/relayer keypair secret *(never commit)* |
| `ORBIT_PQ_SEED_HEX` | Yes | Non-zero 64-hex-char seed for `ML-DSA-44` verifier keypair *(never commit)* |
| `NEXT_PUBLIC_ORBIT_PQ_PUBKEY_HEX` | Optional | Public 2624-hex ML-DSA-44 key for read-only fingerprint without loading the seed |
| `ORBIT_PREPARE_SECRET` | Optional | Dedicated HMAC secret for `prepare-lock` tokens (defaults to derived key from seed) |
| `STELLAR_RPC_URL` | Optional | Server-side Soroban RPC endpoint (defaults to Stellar Testnet RPC) |
| `NEXT_PUBLIC_STELLAR_RPC_URL` | Optional | Public Soroban RPC URL advertised in `/.well-known/x402` (avoids leaking a private `STELLAR_RPC_URL`) |
| `NEXT_PUBLIC_STELLAR_NETWORK_PASSPHRASE` | Optional | Network passphrase (defaults to Testnet) |
| `ORBIT_ADMIN_API_TOKEN` | Optional | Bearer token to unlock raw `set_budget` / `set_paused` admin calls (`403` when unset) |

Additional machine-readable runbook & full API/MCP reference: [AGENTS.md](AGENTS.md).

## Honest notes (What is live vs. demo/simulated)
- **100% real on-chain execution & live data:** Every escrow (`lock`, `lock_sponsored`, `settle`, `claim`, `reclaim`), `CAP-0087` `ML-DSA-44` verification, 2× bond slash to `Treasury`, and control call executes on **Stellar Testnet (Protocol 30)** with verifiable TX hashes. Market prices, Istanbul weather, and Custom API calls fetch real live HTTPS data. Zero mocked transactions.
- **Intentional demo fault triggers (`slow`, `drift`, `forge`):** Deliberately inject latency, quorum drift, or a 1-bit signature flip so judges can verify real on-chain slashing and real Soroban `Error(Crypto, InvalidInput)` rejection on demand.
- **1-click demo wallet vs. non-custodial Freighter:** A pre-funded Friendbot Testnet demo wallet (`ORBIT_AGENT_SECRET`, also backing `X-PAYMENT: demo`) lets judges test without wallet setup. Full non-custodial signing is live via **Connect Freighter** (`/api/wallet/prepare-lock` → Freighter sign → `/api/wallet/complete`).
- **Demo video version note:** The walkthrough video (`https://youtu.be/EY3VvwhhJIc`) was recorded on **v2.1** (`CAJJNXTT...OLA2`) prior to the **v2.2 / v2.3** security-hardening upgrades (`CBMTTE...3UT`). All UI flows remain the same; v2.3 adds `A-16`..`A-21`, full 6/6 XDR validation, Slowloris protection, and fixed OpenGraph rendering.
- **Testnet & production roadmap:** Deployed on Stellar Testnet (Friendbot XLM) with a single rotatable/revocable `ML-DSA-44` verifier key and in-process API rate limiting/mutex. Production Mainnet deployment would place `admin` behind an offline multisig (`propose_admin` / `accept_admin`), upgrade the verifier to an M-of-N threshold committee, and back rate limits with Redis / edge WAF.
