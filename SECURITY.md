# Security Model & Self-Audit — Orbit Escrow v2.1

Orbit Escrow handles locked XLM/SAC funds, provider SLA bonds, post-quantum attestations (`ML-DSA-44` / `CAP-0087`), and provider-sponsored free-trial pools. Following a 4-agent adversarial audit (Red-Team Security, Judge Rubric, UX, Strategy), every critical and high finding was patched in **v2.1** and verified with **26 Rust unit/adversarial tests** plus **Web, SDK, and MCP automated tests**.

## 1. Core Invariants
- **Atomic Deployment (`__constructor`):** Eliminates deploy-time `init()` front-running on Mainnet (`soroban-sdk 30.0.0`).
- **No Unauthorized Wallet Drain:** Every `lock()` and `lock_sponsored()` requires native Soroban host `payer.require_auth()` / `caller.require_auth()`.
- **Encumbered 2× SLA Bond Backing:** Open escrows reserve `2 × price` from `Provider.bond` via `Provider.encumbered`. Concurrent agent swarms cannot over-leverage a provider's bond.
- **Snapshotted SLA Terms:** `Escrow.max_latency_ms` is snapshotted at lock time; retroactive provider edits cannot weaken open escrows.
- **Native Post-Quantum Verification:** Every settlement verifies a 2,420-byte NIST FIPS 204 `ML-DSA-44` signature via Stellar Protocol 30 `env.crypto().ml_dsa_44_verify(...)`. A single flipped bit reverts at the crypto host layer (`Error(Crypto, InvalidInput)`).
- **Single-Transition State Machine & CEI:** Each escrow transitions strictly once (`Open` → `Released | Refunded | Reclaimed`). All storage mutations commit **before** external `token::Client::transfer`.

## 2. Audit Findings & Patches (v1 → v2 → v2.1)

| ID | Severity | Finding | Mitigation | Test |
|---|---|---|---|---|
| **A-01** | **High** | Kill-switch bypass via `register_provider()` resetting `paused = false`. | `register_provider()` preserves `prev.paused`. | `audit1_paused_provider_cannot_self_unpause` |
| **A-02** | **Medium** | Under-collateralized SLA after bond depletion (`BondTooLow`). | Enforces `bond - encumbered >= 2 × price` on `lock()`/`lock_sponsored()`; added `top_up_bond()`. | `audit2_depleted_bond_blocks_new_locks_until_top_up` |
| **A-03** | **Medium** | Price front-running on `lock()`. | `max_price: i128` slippage guard (`Error::PriceSlippage`). | `audit3_frontrun_price_hike_rejected_by_max_price` |
| **A-04** | **Medium** | Cross-contract attestation replay. | `ORBIT2` domain tag (`orbit-v2` context) binds `network_id` + XDR `current_contract_address()`. | `audit4_cross_contract_attestation_replay_rejected` |
| **A-05** | **Medium** | Sybil farming on free trials. | Breach refund + 2× slash on `sponsored: true` escrows replenish `Promo.pool` (0 cash profit to Sybil callers). | `promo_breach_replenishes_pool_anti_sybil` |
| **A-06** | **Low** | Storage archival / TTL drift. | `bump_instance` across all mutating entrypoints + `Key::Budget` TTL bump on `lock()` (`TTL_THRESHOLD=17,280`, `TTL_EXTEND=100,000`). | Covered across all 26 tests |
| **A-07** | **High** | Concurrent escrow over-leverage (`encumbered` missing). | Added `Provider.encumbered`; reserved on `lock`/`lock_sponsored`, released on `settle`/`reclaim`. | `audit5_concurrent_escrows_respect_encumbered_bond` |
| **A-08** | **High** | Retroactive `max_latency_ms` hike evading SLA breach. | Snapshotted `Escrow.max_latency_ms` at lock time; `settle()` checks `latency_ms <= e.max_latency_ms`. | `audit6_retroactive_latency_hike_cannot_escape_sla_breach` |
| **A-09** | **High/Low** | Deploy-time `init()` front-running & trapped liquidity. | Replaced `init()` with atomic `__constructor`; added `withdraw_bond()` and `withdraw_promo()`. | `constructor_initializes_state_atomically`, `audit7_*`, `audit8_*` |
| **A-10** | **Medium** | Missing `max_price` on `lock_sponsored()` & `3 × price` overflow edge. | Added `max_price` to `lock_sponsored()`, `checked_mul(SLASH_MULTIPLIER + 1)`, `saturating_add(1)` counters, and `budget()` getter. | `audit8_*`, `audit10_*` |

## 3. Web Gateway & API Hardening (v2.1)
- **Live Demo Sabotage Armor (`CRIT-01`):** Public `POST /api/controls` uses atomic round-trip tests (`test_budget_guard` / `test_kill_switch`) that verify `#9`/`#10` on-chain and **always** reset/resume in `finally`. Persistent `set_budget`/`set_paused` require `ORBIT_ADMIN_API_TOKEN` bearer auth (`timingSafeEqual`).
- **Freighter Wallet Safety (`CRIT-02`):** `/api/wallet/complete` disables client-controlled fault injection, strictly validates the signed XDR targets `CONTRACT_ID` + `lock`/`lock_sponsored` (1 op only), and reads `escrow(id)` directly from chain.
- **Dedicated Custom API Provider (`CRIT-03`):** `/api/custom` uses a dedicated `custom` sandbox provider so arbitrary third-party URLs never slash the BTC Oracle bond.
- **SSRF Defense (`HIGH-03`):** `apps/web/src/lib/ssrf.ts` blocks private/loopback/link-local/multicast/NAT64/6to4/IPv4-mapped IPv6 (both dotted and hex), restricts port to `443`, re-validates DNS immediately before `fetch()`, uses `hasOwnProperty` for dot-paths, and streams responses with an abortable `256 KB` cap (no `res.text()` OOM).
- **Data Integrity & Concurrency (`MED-03..06`):** `Number.isFinite` checks prevent `NaN` quorum bypass; per-signer queue serializes server TXs with automatic `tx_bad_seq` retry; 5s provider cache prevents upstream rate-limit exhaustion; strict 64-hex validation in `pq.ts`.

## 4. Economics, Honest Trust Assumptions & Roadmap
- **Token-Agnostic SAC:** The contract accepts *any* Soroban token address in `__constructor` (XLM on Testnet, ready for Circle **USDC SAC** on Mainnet to avoid XLM price volatility).
- **Capital Velocity:** Even with strict per-concurrent-call 2× reservation, Stellar's ~5s settlement means \$0.20 of working capital (10 concurrent \$0.01 slots) can clear ~\$172/day (~860× daily turnover).
- **Known Limitations (Honest Disclosure):**
  1. **Single Verifier Signer:** Outcomes are attested by a single rotatable ML-DSA-44 key (`rotate_pq_key`). Moving to an M-of-N threshold committee with a verifier fee split (and partial liveness slash on `reclaim()`) is the production roadmap.
  2. **DNS Rebinding Window:** Re-validating DNS immediately before `fetch()` narrows the window but does not replace OS/socket-level IP pinning in serverless runtimes.
  3. **Custom API Schemas:** In production marketplaces, target URL + JSON schema (`requiredFields`) should be signed/committed by the provider rather than supplied by the payer.
  4. **Testnet Demo Wallet:** `/api/run` and `/api/x402/*` (`X-PAYMENT: demo`) use a funded Testnet demo wallet for 1-click judge testing. Real users can connect Freighter directly.

## 5. Verification
```bash
# Smart contract (26/26)
cd contracts/orbit-escrow && cargo test
# Web security unit tests
cd apps/web && npm test
# SDK & MCP tests
cd packages/orbit-sdk && npm test
cd packages/orbit-mcp && npm test
```
