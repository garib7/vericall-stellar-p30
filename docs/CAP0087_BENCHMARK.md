# Stellar Protocol 30 — CAP-0087 `ML-DSA-44` Benchmark

Measured in-process via Soroban RPC envelope XDR against live Testnet v2.3 contract `CBMTTEJABHPUVEDRI2XV6QPERZUSJJM24CAUWIDZ3A35FRNIUAB3O3UT` on **2026-12-31**.

- **Contract:** [CBMTTEJABHPUVEDRI2XV6QPERZUSJJM24CAUWIDZ3A35FRNIUAB3O3UT](https://stellar.expert/explorer/testnet/contract/CBMTTEJABHPUVEDRI2XV6QPERZUSJJM24CAUWIDZ3A35FRNIUAB3O3UT)
- **Benchmark Lock TX:** [`e6916d3249c4368b…`](https://stellar.expert/explorer/testnet/tx/e6916d3249c4368b76af23499545d093ace2f198cecff560eac5062d0814cde5)
- **Benchmark Settle TX (Escrow #1):** [`f87ae7235586402f…`](https://stellar.expert/explorer/testnet/tx/f87ae7235586402ffc2c9731f677b3b6614ca5882afb722d3a20b651d8973661)
- **Cryptographic Primitive:** NIST FIPS 204 `ML-DSA-44` (1,312 B public key, 2,420 B signature, `orbit-v2` context)
- **Soroban Tx CPU Budget Reference:** `100,000,000` instructions

| Entrypoint | Measurement | CPU Instructions | % of 100M Budget | Read Bytes | Write Bytes | Resource Fee |
|---|---|---:|---:|---:|---:|---:|
| `lock()` | RPC simulation | `1,372,922` | 1.37% | `144` | `1,664` | `155,941` stroops (0.01559 XLM) |
| `lock_sponsored()` | RPC simulation | `1,496,185` | 1.50% | `0` | `2,084` | `422,992` stroops (0.04230 XLM) |
| `settle()` | Confirmed on-chain TX | `3,096,463` | 3.10% | `144` | `1,340` | `21,066` stroops (0.00211 XLM) |

## Key Takeaway & Methodology
- `lock()` and `lock_sponsored()` figures come from `prepareTransaction()` RPC simulation; `settle()` comes from the confirmed on-chain TX envelope.
- `lock_sponsored()` carries a higher one-time resource fee because it initializes new persistent ledger entries (`Escrow`, `PromoSplit`, `PromoUsed`), whereas `settle()` updates existing entries.
- Native host-function verification (`env.crypto().ml_dsa_44_verify`) via **CAP-0087** executes a full post-quantum escrow settlement (persistent key lookup + ML-DSA-44 verification + snapshotted SLA check + encumbrance release + SAC transfer + 30-day core TTL bumps) in only **3.10%** of a single transaction's CPU budget for **0.00211 XLM** in resource fee.

Reproduce: `node scripts/benchmark-cap0087.mjs` (after `node scripts/deploy-testnet.mjs`).
