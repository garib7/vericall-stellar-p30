# Security Audit & Threat Model — Orbit Escrow (v2.2)

This document records the adversarial security review performed on `contracts/orbit-escrow` (Soroban Rust, **34 unit & adversarial tests**), the Next.js API gateway (**8 real-module unit tests**), `@orbit-escrow/sdk` (**5 tests**), and `@orbit-escrow/mcp` (**1 smoke test**).

## 1. Threat Model
- **Assets protected:** Payer locked deposits (`price`), provider SLA bonds (`bond >= encumbered + 2 × price`), sponsor-isolated promo pools (`admin_pool`, `provider_pool`, non-withdrawable `slashed_pool`), and verifier `ML-DSA-44` attestation authenticity.
- **Adversaries modeled:**
  1. Malicious / slow / drifting API provider attempting to evade SLA slashing, self-unpause, over-leverage bond across concurrent calls, front-run `price` or `max_latency_ms`, or recover slashed bond through `withdraw_promo()`.
  2. Malicious caller attempting Sybil farming of sponsored free trials, 1-ledger free API extraction, 24-hour zero-cost bond encumbrance DoS, forged/replayed `ML-DSA-44` signatures, SSRF / DNS rebinding against internal metadata IPs, or crafted `FeeBumpTransaction` / XDR spoofing.
  3. Malicious web visitor attempting to permanently pause providers or cap demo budgets via unauthenticated API writes, or trigger cross-origin `no-cors` CSRF.
- **Invariants enforced on-chain:**
  1. Every active `lock()` / `lock_sponsored()` guarantees `provider.bond - provider.encumbered >= 2 × provider.price` and reserves `2 × price` until `settle()` or `reclaim()`.
  2. `Promo.pool == Promo.admin_pool + Promo.provider_pool + Promo.slashed_pool` holds across every transition; sponsors can only withdraw from their own bucket; `slashed_pool` is permanently non-withdrawable.
  3. Every state-mutating entrypoint commits storage updates **before** calling `token::Client::transfer` (strict CEI ordering; Soroban VM additionally prevents reentrancy).
  4. `Escrow` snapshots both `max_latency_ms` and `pq_key_version` at lock time.
  5. `timeout_ledgers` is strictly bounded to `12..=360` ledgers (~1–30 min); self-dealing (`payer == provider`) is rejected.
  6. Every `settle()` verifies a contract-bound `ORBIT2` `ML-DSA-44` signature natively via Stellar Protocol 30 CAP-0087 (`env.crypto().ml_dsa_44_verify`) against the lock-time `pq_key_version`.

## 2. Smart Contract Audit Findings & Fixes (`A-01` .. `A-15`)

| ID | Severity | Finding | Fix Implemented (`contracts/orbit-escrow/src/lib.rs`) | Test |
|---|---|---|---|---|
| **A-01** | High | `register_provider()` reset `paused = false` on re-registration (kill-switch bypass) | Preserves `prev.paused`; only `admin` can unpause via `set_paused()` | `audit1_paused_provider_cannot_self_unpause` |
| **A-02** | Medium | Depleted bond allowed locks without full 2× SLA slash coverage | `lock()` & `lock_sponsored()` enforce `free_bond >= 2 × price`; added `top_up_bond()` | `audit2_depleted_bond_blocks_new_locks_until_top_up` |
| **A-03** | Medium | Provider could front-run `lock()` with a higher price | Added `max_price` slippage guard (`Error::PriceSlippage = 12`) | `audit3_frontrun_price_hike_rejected_by_max_price` |
| **A-04** | Medium | Attestation could replay across two contract instances sharing a verifier key | `ORBIT2` domain separation binds `network_id` + `current_contract_address().to_xdr()` | `audit4_cross_contract_attestation_replay_rejected` |
| **A-05** | Medium | Sponsored free-trial SLA breach could allow Sybil profit farming | Breach refunds `e.amount + 2× slash` back into `Promo` (0 cash payout to caller) | `promo_breach_replenishes_pool_anti_sybil` |
| **A-06** | Medium | Storage entries lacked TTL extensions / core state TTL too short | `CORE_TTL_EXTEND = 518_400` (~30d) for instance & core keys; `ESCROW_TTL_EXTEND = 100_000` (~6d) for escrows; `fund_promo` bumps `Key::Provider` | Covered across all 34 tests |
| **A-07** | High | Concurrent open escrows could over-leverage a provider's bond | Added `Provider.encumbered` reserving `2 × price` per open escrow, released on `settle()` / `reclaim()` | `audit5_concurrent_escrows_respect_encumbered_bond`, `audit9_reclaim_releases_encumbered_bond` |
| **A-08** | High | Retroactive `max_latency_ms` edit could weaken SLA on open escrows | Snapshotted `Escrow.max_latency_ms` at lock time; `settle()` enforces snapshot | `audit6_retroactive_latency_hike_cannot_escape_sla_breach` |
| **A-09** | High | Deploy-time `init()` front-running & locked surplus liquidity | Replaced `init()` with atomic `pub fn __constructor`; added `withdraw_bond()` & `withdraw_promo()` | `constructor_initializes_state_atomically`, `audit7_withdraw_bond_respects_encumbered_and_active_min_bond` |
| **A-10** | Medium | `lock_sponsored()` lacked `max_price`, unchecked `3× price`, missing `budget()` getter | Added `max_price` to `lock_sponsored()`, `checked_mul(3)`, `checked_add`, `saturating_add(1)`, `budget(payer)` | `audit8_withdraw_promo_and_sponsored_max_price_guard`, `audit10_budget_getter_reflects_onchain_cap` |
| **A-11** | **Critical** | Commingled `Promo.pool` let providers withdraw admin promo deposits or recover their own slashed bond via `withdraw_promo()` | Split `Promo` into `admin_pool`, `provider_pool`, and non-withdrawable `slashed_pool` + per-escrow `PromoSplit` for exact `reclaim()` restoration | `audit11_withdraw_promo_blocks_admin_theft_and_slashed_recovery`, `audit15_sponsored_reclaim_restores_exact_sponsor_bucket` |
| **A-12** | High | Pre-lock `max_latency_ms` front-running & unbounded SLA (`u32::MAX`) | Added `max_latency_ms` slippage guard (`Error::SlaSlippage = 16`) to `lock()` & `lock_sponsored()`, capped `register_provider()` at `60_000` ms | `audit12_prelock_sla_frontrun_rejected_by_max_latency`, `audit18_register_provider_latency_cap_enforced` |
| **A-13** | High | `timeout_ledgers = 1` enabled free API extraction; `17_280` (24h) enabled zero-cost bond encumbrance DoS | Enforced strict `12..=360` ledger bounds (~1–30 min) on both `lock()` and `lock_sponsored()` | `audit13_timeout_bounds_enforced_min_and_max` |
| **A-14** | Medium | `rotate_pq_key()` immediately invalidated all in-flight open escrows | Added versioned keys (`Key::PqVersion`, `Key::PqKeyVer(u32)`), snapshotted `Escrow.pq_key_version`, emitted `PqKeyRotated` | `audit14_rotate_pq_key_preserves_inflight_escrows` |
| **A-15** | Low | Self-dealing (`payer == provider`) allowed free `served` farming; `settle`/`reclaim` while paused untested | Rejected `payer == provider` (`Error::BadParams`); added pause-safety & full CEI ordering | `audit16_self_dealing_payer_equals_provider_rejected`, `audit17_settle_and_reclaim_allowed_while_provider_paused` |

## 3. Web Gateway, SSRF & Freighter Hardening (`apps/web`)
- **Non-Custodial Freighter XDR Validation (`src/lib/xdr-guard.ts`):** Uses `@stellar/stellar-sdk@17` property accessors, rejects `FeeBumpTransaction`, enforces 1 `invokeContract` op targeting `CONTRACT_ID` (`lock` / `lock_sponsored`), validates all 6 v2.2 arguments (`provider`, `timeout_ledgers`, `request_hash`) **before** broadcast, disables client fault injection, checks `sent.status === "PENDING"`, and calculates net `Wallet Δ` accurately.
- **Socket-Pinned SSRF Defense (`src/lib/ssrf.ts` & `/api/custom`):** Enforces `https://` + port `443`, strips trailing dots (`localhost.`, `*.internal.`), blocks IPv4 private/link-local/CGNAT/6to4 and IPv6 mapped/translated/NAT64/Teredo/site-local/multicast ranges, pins the validated IP at TCP socket connect (`pinnedHttpsGet` with TLS SNI preserved — eliminates DNS-rebinding TOCTOU), refuses redirects, checks JSON `Content-Type`, caps streaming body at 256 KB, guards `getDotField` with `hasOwnProperty`, isolates failures to a dedicated `custom` sandbox provider, and runs inside `try/catch` so no escrow is stranded.
- **Public Demo & Control Plane Hardening:** `/api/controls` exposes safe atomic round-trip `test_budget_guard` (strict `0.01..0.49` XLM) & `test_kill_switch` (`finally` auto-reset/resume); raw `set_budget` / `set_paused` require constant-time SHA-256 bearer auth (`ORBIT_ADMIN_API_TOKEN`, HTTP `403` by default). All mutating `POST` routes enforce `Content-Type: application/json` (`415` CSRF guard) and sliding-window rate limits (`429`).
- **Oracle / Chain Reliability:** `asFiniteNumber()` rejects `null`/`""`/`false`/`NaN` (preventing `$0` false slashes); `weatherProvider()` caches raw upstream readings with single-flight deduplication before cloning for `drift`; `chain.ts` uses a static dummy account for `read()` (50% fewer RPC calls), per-signer TX queue + 3× backoff retries on `tx_bad_seq`/`TRY_AGAIN_LATER`; `pq.ts` memoizes keygen and hashes `pqPublicKeyFingerprint()` with SHA-256.
- **HTTP Security Headers (`next.config.mjs`):** `Content-Security-Policy`, `Strict-Transport-Security`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy`, `Permissions-Policy`.

## 4. Production Trust Boundaries & Economics
- **Token-Agnostic SAC:** Designed for standard 1:1 Stellar Asset Contracts (XLM, USDC, EURC). Fee-on-transfer or rebasing SEP-41 tokens are intentionally out of scope.
- **Role Separation:** In this Testnet demo, admin/agent/verifier keys share the web runtime for one-click judging. Production deployments must isolate the admin key in an offline multisig, keep the verifier key inside a dedicated enclave or M-of-N threshold committee (`rotate_pq_key()`), and enforce globally synchronized rate limits at the edge/Redis layer.
- **Verification:** `cargo test` (34/34), `cargo build --target wasm32v1-none --release`, `apps/web` `npm test` (8/8 real-module tests), `orbit-sdk` (5/5), `orbit-mcp` (1/1) — **48 automated tests** enforced in GitHub Actions CI.
