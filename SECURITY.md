# Security Model & Self-Audit — Orbit Escrow

Orbit Escrow handles locked XLM funds, provider SLA bonds, post-quantum attestations (ML-DSA-44 / CAP-0087), and provider-sponsored free-trial pools. Before deploying v2, we performed a line-by-line smart contract & API security audit and verified every mitigation with adversarial unit tests.

## 1. Core Invariants
- **No unauthorized wallet drain:** Every `lock()` and `lock_sponsored()` requires `payer.require_auth()` / `caller.require_auth()` enforced natively by Soroban host auth. The contract can never pull funds from any account without an explicit signature for that exact call.
- **No double settlement or expiry race:** Every escrow transitions strictly once (`Open` → `Released` | `Refunded` | `Reclaimed`). `settle()` reverts after `expires_ledger`; `reclaim()` reverts on or before `expires_ledger`.
- **Native post-quantum verification:** Every settlement requires a valid 2,420-byte NIST FIPS 204 `ML-DSA-44` signature checked on-chain via Stellar Protocol 30 `env.crypto().ml_dsa_44_verify(...)`. A single flipped bit reverts at the Soroban crypto host layer (`Error(Crypto, InvalidInput)`).
- **Checks-Effects-Interactions (CEI):** In both `settle()` and `reclaim()`, all contract state updates (`e.state`, `p.bond`, `p.served`, `p.breached`) are committed to storage **before** invoking external `token::Client::transfer`.

## 2. Internal Audit Findings & Patches (v1 → v2)

| ID | Severity | Finding | Mitigation in v2 | Adversarial Test |
|---|---|---|---|---|
| **A-01** | **High** | **Kill-Switch Bypass:** In v1, calling `register_provider()` reset `paused = false`, allowing an admin-paused malicious provider to self-unpause. | `register_provider()` now preserves `prev.paused`; only the admin can unpause via `set_paused()`. | `audit1_paused_provider_cannot_self_unpause` |
| **A-02** | **Medium** | **Under-Collateralized SLA (`BondTooLow`):** After repeated breaches depleted a provider's bond to `0`, `lock()` still accepted escrows without enough bond to cover the 2× slash guarantee. | Both `lock()` and `lock_sponsored()` now enforce `provider.bond >= provider.price * 2` (`Error::BondTooLow`). Added `top_up_bond()`. | `audit2_depleted_bond_blocks_new_locks_until_top_up` |
| **A-03** | **Medium** | **Price Front-Running:** A malicious provider could raise `price` right before a payer's `lock()` transaction landed. | Added `max_price: i128` slippage guard to `lock()`; reverts with `Error::PriceSlippage` if `provider.price > max_price`. | `audit3_frontrun_price_hike_rejected_by_max_price` |
| **A-04** | **Medium** | **Cross-Contract Replay:** v1 attestations bound `network_id` and `escrow_id` but not the contract address. | v2 `attestation()` (`ORBIT2` domain tag, `orbit-v2` context) binds `env.current_contract_address().to_xdr(&env)`. | `audit4_cross_contract_attestation_replay_rejected` |
| **A-05** | **Medium** | **Sybil Farming on Free Trials:** If a sponsored free trial paid out `amount + 2× slash` in cash to the caller on breach, an attacker could spin up fresh wallets to farm XLM for free. | On breach/expiry of a `sponsored: true` escrow, both `e.amount` and `slash` return to the provider's `Promo.pool` (zero cash profit for Sybil callers, while bad providers still lose their bond). | `promo_breach_replenishes_pool_anti_sybil` |
| **A-06** | **Low** | **Storage Archival (TTL):** Long-lived Mainnet state could expire without explicit TTL bumps. | Added `extend_ttl` (`17,280` ~1d threshold / `100,000` ~6d target at 5s/ledger) on instance and persistent keys across all mutating entrypoints. | Covered across all 20 tests |

## 3. Trust Assumptions (Honest Disclosure)
- **Single Verifier Signer:** Latency and data quality are attested by a single ML-DSA-44 verifier key (rotatable by admin via `rotate_pq_key`). Decentralizing attestation into an M-of-N threshold verifier committee is the natural next step for production scale.
- **Web API & Demo Agent:** On the hosted Testnet playground, `/api/run` uses a funded Testnet demo wallet for 1-click judge testing. Production/Mainnet usage should rely on user-signed wallets (e.g., Freighter) and hard-capped `fund_promo` pools.

## 4. Verification
Run all 20 unit & adversarial security tests locally:
```bash
cd contracts/orbit-escrow
cargo test
```
