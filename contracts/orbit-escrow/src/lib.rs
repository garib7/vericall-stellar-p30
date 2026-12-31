#![no_std]
//! Orbit Escrow v2.2 — Hardened, SLA-bonded pay-per-call escrow for AI agents on Stellar Protocol 30.
//!
//! * Deployed atomically via `__constructor` (eliminates deploy-time init front-running).
//! * Payer locks `price` with BOTH `max_price` AND `max_latency_ms` slippage guards
//!   (blocks both pre-lock price and pre-lock SLA front-running), or uses a provider-sponsored
//!   free trial (`lock_sponsored`) from a sponsor-isolated, anti-Sybil promo pool.
//! * `Promo` separates `admin_pool`, `provider_pool`, and non-withdrawable `slashed_pool` so
//!   providers can neither steal admin promo funds nor recover slashed bonds via `withdraw_promo()`.
//! * `Provider.encumbered` reserves `2 * price` per open escrow so concurrent calls cannot
//!   over-leverage a provider's bond.
//! * `Escrow` snapshots `max_latency_ms` AND `pq_key_version` at lock time so retroactive SLA
//!   edits cannot evade breach penalties and `rotate_pq_key()` never disrupts in-flight escrows.
//! * `timeout_ledgers` is strictly bounded (`12..=360` ledgers, ~1–30 min) to prevent both
//!   1-ledger free API extraction and 24-hour zero-cost bond encumbrance DoS.
//! * Verifier signs the call outcome with NIST FIPS 204 `ML-DSA-44` verified natively on-chain
//!   via Stellar Protocol 30 CAP-0087 (`env.crypto().ml_dsa_44_verify`).
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, xdr::ToXdr, Address,
    Bytes, BytesN, Env,
};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    NotInit = 2,
    UnknownProvider = 3,
    UnknownEscrow = 4,
    NotOpen = 5,
    NotExpired = 6,
    Expired = 7,
    BadParams = 8,
    BudgetExceeded = 9,
    Paused = 10,
    BondTooLow = 11,
    PriceSlippage = 12,
    PromoExhausted = 13,
    PromoLimitReached = 14,
    Unauthorized = 15,
    SlaSlippage = 16,
}

#[contracttype]
#[derive(Clone)]
pub enum Key {
    Admin,
    Token,
    PqKey,
    PqVersion,
    PqKeyVer(u32),
    Next,
    Provider(Address),
    Escrow(u64),
    PromoSplit(u64),
    Budget(Address),
    Promo(Address),
    PromoUsed(Address, Address),
}

#[contracttype]
#[derive(Clone)]
pub struct Provider {
    pub price: i128,
    pub max_latency_ms: u32,
    pub bond: i128,
    pub encumbered: i128,
    pub paused: bool,
    pub served: u32,
    pub breached: u32,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Promo {
    pub pool: i128,
    pub admin_pool: i128,
    pub provider_pool: i128,
    pub slashed_pool: i128,
    pub per_wallet: u32,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PromoSplit {
    pub from_slashed: i128,
    pub from_provider: i128,
    pub from_admin: i128,
}

#[contracttype]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum State {
    Open = 0,
    Released = 1,
    Refunded = 2,
    Reclaimed = 3,
}

#[contracttype]
#[derive(Clone)]
pub struct Escrow {
    pub payer: Address,
    pub provider: Address,
    pub amount: i128,
    pub max_latency_ms: u32,
    pub pq_key_version: u32,
    pub request_hash: BytesN<32>,
    pub expires_ledger: u32,
    pub state: State,
    pub slashed: i128,
    pub sponsored: bool,
}

#[contractevent]
pub struct Locked {
    #[topic]
    pub id: u64,
    pub payer: Address,
    pub provider: Address,
    pub amount: i128,
    pub sponsored: bool,
}

#[contractevent]
pub struct Settled {
    #[topic]
    pub id: u64,
    pub state: u32,
    pub slashed: i128,
}

#[contractevent]
pub struct PqKeyRotated {
    #[topic]
    pub version: u32,
}

/// Bond slashed on an SLA breach = min(provider.bond, escrow.amount * SLASH_MULTIPLIER).
const SLASH_MULTIPLIER: i128 = 2;
/// Bounded escrow timeout (~1 min to ~30 min at 5s/ledger): stops 1-ledger extraction & 24h bond DoS.
const MIN_TIMEOUT_LEDGERS: u32 = 12;
const MAX_TIMEOUT_LEDGERS: u32 = 360;
/// Maximum allowed provider SLA (60 seconds).
const MAX_PROVIDER_LATENCY_MS: u32 = 60_000;
/// Core long-lived state TTL (~10 days threshold, ~30 days target at 5s/ledger).
const CORE_TTL_THRESHOLD: u32 = 172_800;
const CORE_TTL_EXTEND: u32 = 518_400;
/// Per-escrow persistent TTL (~1 day threshold, ~6 days target).
const ESCROW_TTL_THRESHOLD: u32 = 17_280;
const ESCROW_TTL_EXTEND: u32 = 100_000;

#[contract]
pub struct OrbitEscrow;

fn token_client(env: &Env) -> Result<token::Client<'_>, Error> {
    let t: Address = env.storage().instance().get(&Key::Token).ok_or(Error::NotInit)?;
    Ok(token::Client::new(env, &t))
}

fn bump_instance(env: &Env) {
    env.storage().instance().extend_ttl(CORE_TTL_THRESHOLD, CORE_TTL_EXTEND);
}

fn bump_core(env: &Env, key: &Key) {
    env.storage().persistent().extend_ttl(key, CORE_TTL_THRESHOLD, CORE_TTL_EXTEND);
}

fn bump_escrow(env: &Env, key: &Key) {
    env.storage().persistent().extend_ttl(key, ESCROW_TTL_THRESHOLD, ESCROW_TTL_EXTEND);
}

#[contractimpl]
impl OrbitEscrow {
    /// Atomic constructor (Soroban Protocol 30 / SDK 30): eliminates deploy-time init front-running.
    pub fn __constructor(env: Env, admin: Address, token: Address, pq_key: BytesN<1312>) {
        env.storage().instance().set(&Key::Admin, &admin);
        env.storage().instance().set(&Key::Token, &token);
        env.storage().instance().set(&Key::PqKey, &pq_key);
        env.storage().instance().set(&Key::PqVersion, &1u32);
        env.storage().instance().set(&Key::PqKeyVer(1), &pq_key);
        env.storage().instance().set(&Key::Next, &1u64);
        bump_instance(&env);
    }

    /// Rotate the post-quantum verifier key (admin only).
    /// Versioned keys keep all in-flight open escrows settleable under their lock-time key version.
    pub fn rotate_pq_key(env: Env, pq_key: BytesN<1312>) -> Result<u32, Error> {
        let admin: Address = env.storage().instance().get(&Key::Admin).ok_or(Error::NotInit)?;
        admin.require_auth();
        let cur: u32 = env.storage().instance().get(&Key::PqVersion).unwrap_or(1);
        let next = cur.checked_add(1).ok_or(Error::BadParams)?;
        env.storage().instance().set(&Key::PqVersion, &next);
        env.storage().instance().set(&Key::PqKey, &pq_key);
        env.storage().instance().set(&Key::PqKeyVer(next), &pq_key);
        bump_instance(&env);
        PqKeyRotated { version: next }.publish(&env);
        Ok(next)
    }

    /// Provider lists/updates a service and posts a bond backing its SLA.
    /// - A-01: preserves `paused` state so paused providers cannot self-unpause.
    /// - A-07: preserves `encumbered` bond reserved for open escrows.
    /// - A-12: caps `max_latency_ms <= 60_000` ms.
    /// - CEI: commits storage updates before external token transfer.
    pub fn register_provider(
        env: Env,
        provider: Address,
        price: i128,
        max_latency_ms: u32,
        bond: i128,
    ) -> Result<(), Error> {
        provider.require_auth();
        if price <= 0 || max_latency_ms == 0 || max_latency_ms > MAX_PROVIDER_LATENCY_MS || bond < 0 {
            return Err(Error::BadParams);
        }
        // Guard against both 2x slash and 3x (amount + slash) overflow during settle().
        price.checked_mul(SLASH_MULTIPLIER + 1).ok_or(Error::BadParams)?;
        let min_bond = price.checked_mul(SLASH_MULTIPLIER).ok_or(Error::BadParams)?;
        let key = Key::Provider(provider.clone());
        let prev: Option<Provider> = env.storage().persistent().get(&key);
        let (served, breached, old_bond, encumbered, paused) = match prev {
            Some(p) => (p.served, p.breached, p.bond, p.encumbered, p.paused),
            None => (0, 0, 0, 0, false),
        };
        let total_bond = old_bond.checked_add(bond).ok_or(Error::BadParams)?;
        let free_bond = total_bond.checked_sub(encumbered).ok_or(Error::BondTooLow)?;
        if free_bond < min_bond {
            return Err(Error::BondTooLow);
        }
        // CEI: commit state before external token transfer
        env.storage().persistent().set(
            &key,
            &Provider {
                price,
                max_latency_ms,
                bond: total_bond,
                encumbered,
                paused,
                served,
                breached,
            },
        );
        bump_core(&env, &key);
        bump_instance(&env);
        if bond > 0 {
            token_client(&env)?.transfer(&provider, &env.current_contract_address(), &bond);
        }
        Ok(())
    }

    /// Replenish a provider's SLA bond without changing pricing or SLA settings.
    pub fn top_up_bond(env: Env, provider: Address, amount: i128) -> Result<i128, Error> {
        provider.require_auth();
        if amount <= 0 {
            return Err(Error::BadParams);
        }
        let key = Key::Provider(provider.clone());
        let mut p: Provider = env.storage().persistent().get(&key).ok_or(Error::UnknownProvider)?;
        p.bond = p.bond.checked_add(amount).ok_or(Error::BadParams)?;
        // CEI: commit state before external transfer
        env.storage().persistent().set(&key, &p);
        bump_core(&env, &key);
        bump_instance(&env);
        token_client(&env)?.transfer(&provider, &env.current_contract_address(), &amount);
        Ok(p.bond)
    }

    /// Withdraw unencumbered surplus bond.
    /// Active providers must keep at least `encumbered + 2 * price` in bond.
    /// Paused providers with zero open escrows (`encumbered == 0`) may withdraw 100%.
    pub fn withdraw_bond(env: Env, provider: Address, amount: i128) -> Result<i128, Error> {
        provider.require_auth();
        if amount <= 0 {
            return Err(Error::BadParams);
        }
        let key = Key::Provider(provider.clone());
        let mut p: Provider = env.storage().persistent().get(&key).ok_or(Error::UnknownProvider)?;
        let remaining = p.bond.checked_sub(amount).ok_or(Error::BadParams)?;
        if remaining < p.encumbered {
            return Err(Error::BondTooLow);
        }
        let free_after = remaining - p.encumbered;
        if !p.paused {
            let min_bond = p.price.checked_mul(SLASH_MULTIPLIER).ok_or(Error::BadParams)?;
            if free_after < min_bond {
                return Err(Error::BondTooLow);
            }
        }
        // CEI: commit state before external transfer
        p.bond = remaining;
        env.storage().persistent().set(&key, &p);
        bump_core(&env, &key);
        bump_instance(&env);
        token_client(&env)?.transfer(&env.current_contract_address(), &provider, &amount);
        Ok(p.bond)
    }

    /// Provider or admin funds a sponsor-isolated sponsored free-trial pool.
    /// Audit CRIT-1 fix: admin deposits, provider deposits, and slashed SLA penalties are tracked
    /// in separate buckets so sponsors can only ever withdraw their own unspent deposits.
    pub fn fund_promo(
        env: Env,
        sponsor: Address,
        provider: Address,
        amount: i128,
        per_wallet: u32,
    ) -> Result<Promo, Error> {
        sponsor.require_auth();
        let admin: Address = env.storage().instance().get(&Key::Admin).ok_or(Error::NotInit)?;
        let is_admin = sponsor == admin;
        if !is_admin && sponsor != provider {
            return Err(Error::Unauthorized);
        }
        if amount <= 0 || per_wallet == 0 {
            return Err(Error::BadParams);
        }
        let prov_key = Key::Provider(provider.clone());
        if !env.storage().persistent().has(&prov_key) {
            return Err(Error::UnknownProvider);
        }
        let pkey = Key::Promo(provider);
        let mut promo: Promo = env.storage().persistent().get(&pkey).unwrap_or(Promo {
            pool: 0,
            admin_pool: 0,
            provider_pool: 0,
            slashed_pool: 0,
            per_wallet,
        });
        if is_admin {
            promo.admin_pool = promo.admin_pool.checked_add(amount).ok_or(Error::BadParams)?;
            promo.per_wallet = per_wallet;
        } else {
            promo.provider_pool = promo.provider_pool.checked_add(amount).ok_or(Error::BadParams)?;
            // Preserve admin-configured per_wallet if admin has active funding in this pool
            if promo.admin_pool == 0 {
                promo.per_wallet = per_wallet;
            }
        }
        promo.pool = promo.pool.checked_add(amount).ok_or(Error::BadParams)?;
        // CEI: commit state and extend both Promo and Provider TTLs before external transfer
        env.storage().persistent().set(&pkey, &promo);
        bump_core(&env, &pkey);
        bump_core(&env, &prov_key);
        bump_instance(&env);
        token_client(&env)?.transfer(&sponsor, &env.current_contract_address(), &amount);
        Ok(promo)
    }

    /// Withdraw unused promo deposits — strictly bounded to the caller's OWN sponsor bucket.
    /// Slashed SLA penalties (`slashed_pool`) are NEVER withdrawable by anyone.
    pub fn withdraw_promo(
        env: Env,
        sponsor: Address,
        provider: Address,
        amount: i128,
    ) -> Result<Promo, Error> {
        sponsor.require_auth();
        let admin: Address = env.storage().instance().get(&Key::Admin).ok_or(Error::NotInit)?;
        let is_admin = sponsor == admin;
        if !is_admin && sponsor != provider {
            return Err(Error::Unauthorized);
        }
        if amount <= 0 {
            return Err(Error::BadParams);
        }
        let pkey = Key::Promo(provider);
        let mut promo: Promo = env.storage().persistent().get(&pkey).ok_or(Error::PromoExhausted)?;
        if is_admin {
            if amount > promo.admin_pool {
                return Err(Error::BadParams);
            }
            promo.admin_pool -= amount;
        } else {
            if amount > promo.provider_pool {
                return Err(Error::BadParams);
            }
            promo.provider_pool -= amount;
        }
        promo.pool = promo.pool.checked_sub(amount).ok_or(Error::BadParams)?;
        // CEI: commit state before external transfer
        env.storage().persistent().set(&pkey, &promo);
        bump_core(&env, &pkey);
        bump_instance(&env);
        token_client(&env)?.transfer(&env.current_contract_address(), &sponsor, &amount);
        Ok(promo)
    }

    /// Payer-side spending guard: max amount per single call (0 = no limit).
    pub fn set_budget(env: Env, payer: Address, per_call_max: i128) -> Result<(), Error> {
        payer.require_auth();
        if per_call_max < 0 {
            return Err(Error::BadParams);
        }
        let key = Key::Budget(payer);
        env.storage().persistent().set(&key, &per_call_max);
        bump_core(&env, &key);
        bump_instance(&env);
        Ok(())
    }

    /// Admin kill-switch for a misbehaving provider.
    pub fn set_paused(env: Env, provider: Address, paused: bool) -> Result<(), Error> {
        let admin: Address = env.storage().instance().get(&Key::Admin).ok_or(Error::NotInit)?;
        admin.require_auth();
        let key = Key::Provider(provider);
        let mut p: Provider = env.storage().persistent().get(&key).ok_or(Error::UnknownProvider)?;
        p.paused = paused;
        env.storage().persistent().set(&key, &p);
        bump_core(&env, &key);
        bump_instance(&env);
        Ok(())
    }

    /// Lock funds for a paid API call.
    /// Security invariants:
    /// - Rejects self-dealing (`payer == provider`) and out-of-range timeouts (`12..=360`).
    /// - Enforces unencumbered `p.bond - p.encumbered >= 2 * p.price` and reserves it.
    /// - Enforces BOTH `p.price <= max_price` (`PriceSlippage`) AND `p.max_latency_ms <= max_latency_ms` (`SlaSlippage`).
    /// - Snapshots `max_latency_ms` and `pq_key_version` into `Escrow`.
    /// - Commits all storage writes before external token transfer (strict CEI).
    pub fn lock(
        env: Env,
        payer: Address,
        provider: Address,
        request_hash: BytesN<32>,
        timeout_ledgers: u32,
        max_price: i128,
        max_latency_ms: u32,
    ) -> Result<u64, Error> {
        payer.require_auth();
        if payer == provider
            || timeout_ledgers < MIN_TIMEOUT_LEDGERS
            || timeout_ledgers > MAX_TIMEOUT_LEDGERS
            || max_price <= 0
            || max_latency_ms == 0
        {
            return Err(Error::BadParams);
        }
        let pkey = Key::Provider(provider.clone());
        let mut p: Provider = env
            .storage()
            .persistent()
            .get(&pkey)
            .ok_or(Error::UnknownProvider)?;
        if p.paused {
            return Err(Error::Paused);
        }
        let required_bond = p.price.checked_mul(SLASH_MULTIPLIER).ok_or(Error::BadParams)?;
        let free_bond = p.bond.checked_sub(p.encumbered).ok_or(Error::BondTooLow)?;
        if free_bond < required_bond {
            return Err(Error::BondTooLow);
        }
        if p.price > max_price {
            return Err(Error::PriceSlippage);
        }
        if p.max_latency_ms > max_latency_ms {
            return Err(Error::SlaSlippage);
        }
        let bkey = Key::Budget(payer.clone());
        let cap: i128 = if env.storage().persistent().has(&bkey) {
            bump_core(&env, &bkey);
            env.storage().persistent().get(&bkey).unwrap_or(0)
        } else {
            0
        };
        if cap > 0 && p.price > cap {
            return Err(Error::BudgetExceeded);
        }

        let id: u64 = env.storage().instance().get(&Key::Next).ok_or(Error::NotInit)?;
        let next_id = id.checked_add(1).ok_or(Error::BadParams)?;
        let expires_ledger = env
            .ledger()
            .sequence()
            .checked_add(timeout_ledgers)
            .ok_or(Error::BadParams)?;
        let pq_ver: u32 = env.storage().instance().get(&Key::PqVersion).unwrap_or(1);

        // CEI: commit all state mutations before external transfer
        p.encumbered = p.encumbered.checked_add(required_bond).ok_or(Error::BadParams)?;
        env.storage().persistent().set(&pkey, &p);
        bump_core(&env, &pkey);

        env.storage().instance().set(&Key::Next, &next_id);
        let e = Escrow {
            payer: payer.clone(),
            provider: provider.clone(),
            amount: p.price,
            max_latency_ms: p.max_latency_ms,
            pq_key_version: pq_ver,
            request_hash,
            expires_ledger,
            state: State::Open,
            slashed: 0,
            sponsored: false,
        };
        let ekey = Key::Escrow(id);
        env.storage().persistent().set(&ekey, &e);
        bump_escrow(&env, &ekey);
        bump_instance(&env);

        token_client(&env)?.transfer(&payer, &env.current_contract_address(), &p.price);

        Locked { id, payer, provider, amount: p.price, sponsored: false }.publish(&env);
        Ok(id)
    }

    /// Lock a free-trial call funded from the provider's sponsor-isolated promo pool.
    /// Draws greedily from `slashed_pool` -> `provider_pool` -> `admin_pool` and records the exact
    /// split so `reclaim()` restores each sponsor bucket cleanly while SLA breaches lock funds
    /// permanently in non-withdrawable `slashed_pool`.
    pub fn lock_sponsored(
        env: Env,
        caller: Address,
        provider: Address,
        request_hash: BytesN<32>,
        timeout_ledgers: u32,
        max_price: i128,
        max_latency_ms: u32,
    ) -> Result<u64, Error> {
        caller.require_auth();
        if caller == provider
            || timeout_ledgers < MIN_TIMEOUT_LEDGERS
            || timeout_ledgers > MAX_TIMEOUT_LEDGERS
            || max_price <= 0
            || max_latency_ms == 0
        {
            return Err(Error::BadParams);
        }
        let pkey = Key::Provider(provider.clone());
        let mut p: Provider = env
            .storage()
            .persistent()
            .get(&pkey)
            .ok_or(Error::UnknownProvider)?;
        if p.paused {
            return Err(Error::Paused);
        }
        let required_bond = p.price.checked_mul(SLASH_MULTIPLIER).ok_or(Error::BadParams)?;
        let free_bond = p.bond.checked_sub(p.encumbered).ok_or(Error::BondTooLow)?;
        if free_bond < required_bond {
            return Err(Error::BondTooLow);
        }
        if p.price > max_price {
            return Err(Error::PriceSlippage);
        }
        if p.max_latency_ms > max_latency_ms {
            return Err(Error::SlaSlippage);
        }
        let pr_key = Key::Promo(provider.clone());
        let mut promo: Promo = env.storage().persistent().get(&pr_key).ok_or(Error::PromoExhausted)?;
        if promo.pool < p.price {
            return Err(Error::PromoExhausted);
        }
        let ukey = Key::PromoUsed(caller.clone(), provider.clone());
        let used: u32 = env.storage().persistent().get(&ukey).unwrap_or(0);
        if used >= promo.per_wallet {
            return Err(Error::PromoLimitReached);
        }

        // Deduct p.price across buckets: slashed_pool -> provider_pool -> admin_pool
        let mut rem = p.price;
        let from_slashed = core::cmp::min(promo.slashed_pool, rem);
        promo.slashed_pool -= from_slashed;
        rem -= from_slashed;
        let from_provider = core::cmp::min(promo.provider_pool, rem);
        promo.provider_pool -= from_provider;
        rem -= from_provider;
        let from_admin = core::cmp::min(promo.admin_pool, rem);
        promo.admin_pool -= from_admin;
        rem -= from_admin;
        if rem != 0 {
            return Err(Error::PromoExhausted);
        }
        promo.pool -= p.price;

        let id: u64 = env.storage().instance().get(&Key::Next).ok_or(Error::NotInit)?;
        let next_id = id.checked_add(1).ok_or(Error::BadParams)?;
        let expires_ledger = env
            .ledger()
            .sequence()
            .checked_add(timeout_ledgers)
            .ok_or(Error::BadParams)?;
        let pq_ver: u32 = env.storage().instance().get(&Key::PqVersion).unwrap_or(1);

        p.encumbered = p.encumbered.checked_add(required_bond).ok_or(Error::BadParams)?;
        env.storage().persistent().set(&pkey, &p);
        env.storage().persistent().set(&pr_key, &promo);
        env.storage().persistent().set(&ukey, &used.saturating_add(1));
        bump_core(&env, &pkey);
        bump_core(&env, &pr_key);
        bump_core(&env, &ukey);

        env.storage().instance().set(&Key::Next, &next_id);
        let e = Escrow {
            payer: caller.clone(),
            provider: provider.clone(),
            amount: p.price,
            max_latency_ms: p.max_latency_ms,
            pq_key_version: pq_ver,
            request_hash,
            expires_ledger,
            state: State::Open,
            slashed: 0,
            sponsored: true,
        };
        let ekey = Key::Escrow(id);
        let skey = Key::PromoSplit(id);
        env.storage().persistent().set(&ekey, &e);
        env.storage().persistent().set(
            &skey,
            &PromoSplit { from_slashed, from_provider, from_admin },
        );
        bump_escrow(&env, &ekey);
        bump_escrow(&env, &skey);
        bump_instance(&env);

        Locked { id, payer: caller, provider, amount: p.price, sponsored: true }.publish(&env);
        Ok(id)
    }

    /// Settle with a verifier-signed ML-DSA-44 outcome.
    /// Verifies against the lock-time `pq_key_version` so key rotation never breaks in-flight calls.
    /// On sponsored breach, both `e.amount` and `2x slash` go into non-withdrawable `slashed_pool`.
    pub fn settle(
        env: Env,
        id: u64,
        response_hash: BytesN<32>,
        latency_ms: u32,
        ok: bool,
        signature: BytesN<2420>,
    ) -> Result<State, Error> {
        let ekey = Key::Escrow(id);
        let mut e: Escrow = env.storage().persistent().get(&ekey).ok_or(Error::UnknownEscrow)?;
        if e.state != State::Open {
            return Err(Error::NotOpen);
        }
        if env.ledger().sequence() > e.expires_ledger {
            return Err(Error::Expired);
        }
        let pq: BytesN<1312> = env
            .storage()
            .instance()
            .get(&Key::PqKeyVer(e.pq_key_version))
            .or_else(|| env.storage().instance().get(&Key::PqKey))
            .ok_or(Error::NotInit)?;
        let msg = attestation(&env, id, &e.request_hash, &response_hash, latency_ms, ok);
        env.crypto().ml_dsa_44_verify(&pq, &msg, &signature, &Bytes::from_slice(&env, b"orbit-v2"));

        let pkey = Key::Provider(e.provider.clone());
        let mut p: Provider = env.storage().persistent().get(&pkey).ok_or(Error::UnknownProvider)?;
        let enc = e.amount.checked_mul(SLASH_MULTIPLIER).ok_or(Error::BadParams)?;
        p.encumbered = p.encumbered.saturating_sub(enc);

        let tc = token_client(&env)?;
        let me = env.current_contract_address();

        if e.sponsored {
            env.storage().persistent().remove(&Key::PromoSplit(id));
        }

        if ok && latency_ms <= e.max_latency_ms {
            p.served = p.served.saturating_add(1);
            e.state = State::Released;
            env.storage().persistent().set(&pkey, &p);
            env.storage().persistent().set(&ekey, &e);
            bump_core(&env, &pkey);
            bump_escrow(&env, &ekey);
            bump_instance(&env);
            tc.transfer(&me, &e.provider, &e.amount);
        } else {
            let slash = core::cmp::min(p.bond, enc);
            p.bond -= slash;
            p.breached = p.breached.saturating_add(1);
            e.slashed = slash;
            e.state = State::Refunded;
            env.storage().persistent().set(&pkey, &p);
            env.storage().persistent().set(&ekey, &e);
            bump_core(&env, &pkey);
            bump_escrow(&env, &ekey);
            bump_instance(&env);

            let total_refund = e.amount.checked_add(slash).ok_or(Error::BadParams)?;
            if e.sponsored {
                let pr_key = Key::Promo(e.provider.clone());
                let mut promo: Promo = env.storage().persistent().get(&pr_key).unwrap_or(Promo {
                    pool: 0,
                    admin_pool: 0,
                    provider_pool: 0,
                    slashed_pool: 0,
                    per_wallet: 1,
                });
                // Non-withdrawable slashed_pool: prevents breaching provider from self-recovering slash!
                promo.slashed_pool = promo.slashed_pool.checked_add(total_refund).ok_or(Error::BadParams)?;
                promo.pool = promo.pool.checked_add(total_refund).ok_or(Error::BadParams)?;
                env.storage().persistent().set(&pr_key, &promo);
                bump_core(&env, &pr_key);
            } else {
                tc.transfer(&me, &e.payer, &total_refund);
            }
        }
        Settled { id, state: e.state as u32, slashed: e.slashed }.publish(&env);
        Ok(e.state)
    }

    /// No signed outcome in time: payer (or exact sponsor promo buckets) reclaims funds and releases encumbrance.
    pub fn reclaim(env: Env, id: u64) -> Result<(), Error> {
        let ekey = Key::Escrow(id);
        let mut e: Escrow = env.storage().persistent().get(&ekey).ok_or(Error::UnknownEscrow)?;
        if e.state != State::Open {
            return Err(Error::NotOpen);
        }
        if env.ledger().sequence() <= e.expires_ledger {
            return Err(Error::NotExpired);
        }
        let pkey = Key::Provider(e.provider.clone());
        if let Some(mut p) = env.storage().persistent().get::<Key, Provider>(&pkey) {
            let enc = e.amount.checked_mul(SLASH_MULTIPLIER).ok_or(Error::BadParams)?;
            p.encumbered = p.encumbered.saturating_sub(enc);
            env.storage().persistent().set(&pkey, &p);
            bump_core(&env, &pkey);
        }

        e.state = State::Reclaimed;
        env.storage().persistent().set(&ekey, &e);
        bump_escrow(&env, &ekey);
        bump_instance(&env);

        if e.sponsored {
            let pr_key = Key::Promo(e.provider.clone());
            let mut promo: Promo = env.storage().persistent().get(&pr_key).unwrap_or(Promo {
                pool: 0,
                admin_pool: 0,
                provider_pool: 0,
                slashed_pool: 0,
                per_wallet: 1,
            });
            let skey = Key::PromoSplit(id);
            if let Some(split) = env.storage().persistent().get::<Key, PromoSplit>(&skey) {
                promo.slashed_pool = promo.slashed_pool.checked_add(split.from_slashed).ok_or(Error::BadParams)?;
                promo.provider_pool = promo.provider_pool.checked_add(split.from_provider).ok_or(Error::BadParams)?;
                promo.admin_pool = promo.admin_pool.checked_add(split.from_admin).ok_or(Error::BadParams)?;
                env.storage().persistent().remove(&skey);
            } else {
                promo.slashed_pool = promo.slashed_pool.checked_add(e.amount).ok_or(Error::BadParams)?;
            }
            promo.pool = promo.pool.checked_add(e.amount).ok_or(Error::BadParams)?;
            env.storage().persistent().set(&pr_key, &promo);
            bump_core(&env, &pr_key);
        } else {
            token_client(&env)?.transfer(&env.current_contract_address(), &e.payer, &e.amount);
        }
        Settled { id, state: e.state as u32, slashed: 0 }.publish(&env);
        Ok(())
    }

    pub fn escrow(env: Env, id: u64) -> Option<Escrow> {
        env.storage().persistent().get(&Key::Escrow(id))
    }

    pub fn provider(env: Env, provider: Address) -> Option<Provider> {
        env.storage().persistent().get(&Key::Provider(provider))
    }

    pub fn promo(env: Env, provider: Address) -> Option<Promo> {
        env.storage().persistent().get(&Key::Promo(provider))
    }

    pub fn promo_used(env: Env, caller: Address, provider: Address) -> u32 {
        env.storage().persistent().get(&Key::PromoUsed(caller, provider)).unwrap_or(0)
    }

    pub fn budget(env: Env, payer: Address) -> i128 {
        env.storage().persistent().get(&Key::Budget(payer)).unwrap_or(0)
    }

    pub fn pq_version(env: Env) -> u32 {
        env.storage().instance().get(&Key::PqVersion).unwrap_or(1)
    }

    pub fn next_id(env: Env) -> u64 {
        env.storage().instance().get(&Key::Next).unwrap_or(1)
    }

    /// Exposed so off-chain verifiers sign the exact canonical bytes checked on-chain.
    pub fn attestation_message(
        env: Env,
        id: u64,
        request_hash: BytesN<32>,
        response_hash: BytesN<32>,
        latency_ms: u32,
        ok: bool,
    ) -> Bytes {
        attestation(&env, id, &request_hash, &response_hash, latency_ms, ok)
    }
}

fn attestation(
    env: &Env,
    id: u64,
    request_hash: &BytesN<32>,
    response_hash: &BytesN<32>,
    latency_ms: u32,
    ok: bool,
) -> Bytes {
    let mut m = Bytes::from_slice(env, b"ORBIT2");
    m.append(&Bytes::from_array(env, &env.ledger().network_id().to_array()));
    m.append(&env.current_contract_address().to_xdr(env));
    m.append(&Bytes::from_array(env, &id.to_be_bytes()));
    m.append(&Bytes::from_array(env, &request_hash.to_array()));
    m.append(&Bytes::from_array(env, &response_hash.to_array()));
    m.append(&Bytes::from_array(env, &latency_ms.to_be_bytes()));
    m.push_back(if ok { 1 } else { 0 });
    m
}

#[cfg(test)]
mod test;
