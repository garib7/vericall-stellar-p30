# Stellar Protocol 30 — CAP-0087 `ML-DSA-44` Benchmark

Measured directly via Soroban RPC + `stellar xdr decode` against live Testnet contract `CAJJNXTTNPQRJHQRMAD4QA35J7HOMNTMQV35SLUPQ3M3SI7QJEIZOLA2` on **2026-12-23**.

- **Contract:** [CAJJNXTTNPQRJHQRMAD4QA35J7HOMNTMQV35SLUPQ3M3SI7QJEIZOLA2](https://stellar.expert/explorer/testnet/contract/CAJJNXTTNPQRJHQRMAD4QA35J7HOMNTMQV35SLUPQ3M3SI7QJEIZOLA2)
- **Benchmark Lock TX:** [`003b61d7545c5948…`](https://stellar.expert/explorer/testnet/tx/003b61d7545c5948690e36f78c5e60191f48d809ca1323a24e7a79f3606a5b69)
- **Benchmark Settle TX (Escrow #3):** [`77f2db2474fab296…`](https://stellar.expert/explorer/testnet/tx/77f2db2474fab296da9a4edadc42535900e5d258ce114b96a8ab8342182f5e1b)
- **Cryptographic Primitive:** NIST FIPS 204 `ML-DSA-44` (1,312 B public key, 2,420 B signature, `orbit-v2` context)
- **Soroban Tx CPU Budget Reference:** `100,000,000` instructions

| Entrypoint | CPU Instructions | % of 100M Budget | Read Bytes | Write Bytes | Resource Fee |
|---|---:|---:|---:|---:|---:|
| `lock()` | `1,246,979` | 1.25% | `144` | `2,828` | `80,920` stroops (0.00809 XLM) |
| `lock_sponsored()` | `1,219,054` | 1.22% | `0` | `2,844` | `104,250` stroops (0.01043 XLM) |
| `settle()` | `2,961,562` | 2.96% | `144` | `1,196` | `20,652` stroops (0.00207 XLM) |

## Key Takeaway
Native host-function verification (`env.crypto().ml_dsa_44_verify`) via Stellar Protocol 30 **CAP-0087** executes a full post-quantum escrow settlement (signature verification + snapshotted SLA check + bond encumbrance release + SAC token transfer + TTL bumps) using only **2.96%** of a single transaction's CPU budget for **0.00207 XLM** in resource fee. Pure-WASM lattice verification inside a smart contract would typically exceed Soroban's instruction limit.
