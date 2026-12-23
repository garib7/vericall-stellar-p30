#![no_std]
//! Orbit Escrow v2.1 — Hardened, SLA-bonded pay-per-call escrow for AI agents on Stellar Protocol 30.
//!
//! * Deployed atomically via `__constructor` (prevents deploy-time init front-running).
//! * Payer locks `price` (with `max_price` slippage guard) for one API call,
//!   or uses a provider-sponsored free trial (`lock_sponsored`, also slippage-guarded)
//!   from a hard-capped anti-Sybil promo pool.
//! * `Provider.encumbered` reserves `2 * price` per open escrow so concurrent calls
//!   cannot over-leverage a provider's bond.
//! * `Escrow.max_latency_ms` snapshots the provider's SLA at lock time so retroactive
//!   edits cannot evade breach penalties.
//! * A verifier signs the call outcome with a post-quantum ML-DSA-44 key (CAP-0087),
//!   domain-separated by network_id + contract_address + escrow_id.
//! * Good outcome -> provider is paid.
//! * Bad outcome (SLA breach / bad data) -> payer is refunded AND 2x call price is slashed
//!   from the provider's bond (for sponsored trials, refund + slash replenish the promo pool
//!   to prevent Sybil profit farming).
//! * No outcome before expiry -> payer (or promo pool) reclaims funds and releases encumbrance.
//! * Providers may withdraw unencumbered surplus bond (`withdraw_bond`) and sponsors may
//!   withdraw unused promo balance (`withdraw_promo`).
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, xdr::ToXdr, Address,
    Bytes, BytesN, Env,
};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    AlreadyInit = 1,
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
}

#[contracttype]
#[derive(Clone)]
pub enum Key {
    Admin,
    Token,
    PqKey,
    Next,
    Provider(Address),
    Escrow(u64),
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
    pub per_wallet: u32,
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

/// Bond slashed on an SLA breach = min(provider.bond, escrow.amount * SLASH_MULTIPLIER).
const SLASH_MULTIPLIER: i128 = 2;
/// TTL extension parameters (~1 day threshold, ~6 days target at 5s/ledger; keeps Soroban rent fees minimal).
const TTL_THRESHOLD: u32 = 17_280;
const TTL_EXTEND: u32 = 100_000;

#[contract]
pub struct OrbitEscrow;

fn token_client(env: &Env) -> token::Client<'_> {
    let t: Address = env.storage().instance().get(&Key::Token).unwrap();
    token::Client::new(env, &t)
}

fn bump_instance(env: &Env) {
    env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND);
}

fn bump_persistent(env: &Env, key: &Key) {
    env.storage().persistent().extend_ttl(key, TTL_THRESHOLD, TTL_EXTEND);
}

#[contractimpl]
impl OrbitEscrow {
    /// Atomic constructor (Soroban Protocol 30 / SDK 30): eliminates deploy-time init front-running.
    pub fn __constructor(env: Env, admin: Address, token: Address, pq_key: BytesN<1312>) {
        env.storage().instance().set(&Key::Admin, &admin);
        env.storage().instance().set(&Key::Token, &token);
        env.storage().instance().set(&Key::PqKey, &pq_key);
        env.storage().instance().set(&Key::Next, &1u64);
        bump_instance(&env);
    }

    /// Rotate the post-quantum verifier key (admin only).
    pub fn rotate_pq_key(env: Env, pq_key: BytesN<1312>) -> Result<(), Error> {
        let admin: Address = env.storage().instance().get(&Key::Admin).ok_or(Error::NotInit)?;
        admin.require_auth();
        env.storage().instance().set(&Key::PqKey, &pq_key);
        bump_instance(&env);
        Ok(())
    }

    /// Provider lists/updates a service and posts a bond backing its SLA.
    /// - Audit A-01: preserves `paused` state on re-registration so paused providers cannot self-unpause.
    /// - Audit A-07: preserves `encumbered` bond reserved for open escrows.
    /// - Audit LOW-05: checks `price * (SLASH_MULTIPLIER + 1)` to prevent i128 overflow on settlement.
    pub fn register_provider(
        env: Env,
        provider: Address,
        price: i128,
        max_latency_ms: u32,
        bond: i128,
    ) -> Result<(), Error> {
        provider.require_auth();
        if price <= 0 || max_latency_ms == 0 || bond < 0 {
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
            return Err(Error::BadParams);
        }
        if bond > 0 {
            token_client(&env).transfer(&provider, &env.current_contract_address(), &bond);
        }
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
        bump_persistent(&env, &key);
        bump_instance(&env);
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
        token_client(&env).transfer(&provider, &env.current_contract_address(), &amount);
        env.storage().persistent().set(&key, &p);
        bump_persistent(&env, &key);
        bump_instance(&env);
        Ok(p.bond)
    }

    /// Withdraw unencumbered surplus bond (Audit LOW-01).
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
        // CEI: mutate state before external token transfer
        p.bond = remaining;
        env.storage().persistent().set(&key, &p);
        bump_persistent(&env, &key);
        bump_instance(&env);
        token_client(&env).transfer(&env.current_contract_address(), &provider, &amount);
        Ok(p.bond)
    }

    /// Provider or admin funds a hard-capped sponsored free-trial pool for first-time wallets.
    pub fn fund_promo(
        env: Env,
        sponsor: Address,
        provider: Address,
        amount: i128,
        per_wallet: u32,
    ) -> Result<Promo, Error> {
        sponsor.require_auth();
        let admin: Address = env.storage().instance().get(&Key::Admin).ok_or(Error::NotInit)?;
        if sponsor != provider && sponsor != admin {
            return Err(Error::Unauthorized);
        }
        if amount <= 0 || per_wallet == 0 {
            return Err(Error::BadParams);
        }
        if !env.storage().persistent().has(&Key::Provider(provider.clone())) {
            return Err(Error::UnknownProvider);
        }
        let pkey = Key::Promo(provider);
        let prev: Option<Promo> = env.storage().persistent().get(&pkey);
        let new_pool = prev.map_or(0, |x| x.pool).checked_add(amount).ok_or(Error::BadParams)?;
        let promo = Promo { pool: new_pool, per_wallet };
        token_client(&env).transfer(&sponsor, &env.current_contract_address(), &amount);
        env.storage().persistent().set(&pkey, &promo);
        bump_persistent(&env, &pkey);
        bump_instance(&env);
        Ok(promo)
    }

    /// Provider or admin withdraws unused funds from a promo pool (Audit LOW-01).
    pub fn withdraw_promo(
        env: Env,
        sponsor: Address,
        provider: Address,
        amount: i128,
    ) -> Result<Promo, Error> {
        sponsor.require_auth();
        let admin: Address = env.storage().instance().get(&Key::Admin).ok_or(Error::NotInit)?;
        if sponsor != provider && sponsor != admin {
            return Err(Error::Unauthorized);
        }
        if amount <= 0 {
            return Err(Error::BadParams);
        }
        let pkey = Key::Promo(provider);
        let mut promo: Promo = env.storage().persistent().get(&pkey).ok_or(Error::PromoExhausted)?;
        if amount > promo.pool {
            return Err(Error::BadParams);
        }
        // CEI: mutate state before external transfer
        promo.pool -= amount;
        env.storage().persistent().set(&pkey, &promo);
        bump_persistent(&env, &pkey);
        bump_instance(&env);
        token_client(&env).transfer(&env.current_contract_address(), &sponsor, &amount);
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
        bump_persistent(&env, &key);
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
        bump_persistent(&env, &key);
        bump_instance(&env);
        Ok(())
    }

    /// Lock funds for a paid API call.
    /// Security fixes:
    /// - A-02 / A-07: enforces unencumbered `p.bond - p.encumbered >= p.price * 2` and reserves it.
    /// - A-03: enforces `p.price <= max_price` (`PriceSlippage`) to block front-run price hikes.
    /// - A-08: snapshots `max_latency_ms` into `Escrow` to block retroactive SLA weakening.
    /// - A-10: bumps `Key::Budget`, `Key::Provider`, and instance TTLs.
    pub fn lock(
        env: Env,
        payer: Address,
        provider: Address,
        request_hash: BytesN<32>,
        timeout_ledgers: u32,
        max_price: i128,
    ) -> Result<u64, Error> {
        payer.require_auth();
        if timeout_ledgers == 0 || timeout_ledgers > 17_280 || max_price <= 0 {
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
        let bkey = Key::Budget(payer.clone());
        let cap: i128 = if env.storage().persistent().has(&bkey) {
            bump_persistent(&env, &bkey);
            env.storage().persistent().get(&bkey).unwrap_or(0)
        } else {
            0
        };
        if cap > 0 && p.price > cap {
            return Err(Error::BudgetExceeded);
        }

        // Reserve 2x bond for this open escrow before accepting lock
        p.encumbered = p.encumbered.checked_add(required_bond).ok_or(Error::BadParams)?;
        env.storage().persistent().set(&pkey, &p);
        bump_persistent(&env, &pkey);

        token_client(&env).transfer(&payer, &env.current_contract_address(), &p.price);

        let id: u64 = env.storage().instance().get(&Key::Next).ok_or(Error::NotInit)?;
        env.storage().instance().set(&Key::Next, &(id + 1));
        let e = Escrow {
            payer: payer.clone(),
            provider: provider.clone(),
            amount: p.price,
            max_latency_ms: p.max_latency_ms,
            request_hash,
            expires_ledger: env.ledger().sequence() + timeout_ledgers,
            state: State::Open,
            slashed: 0,
            sponsored: false,
        };
        let ekey = Key::Escrow(id);
        env.storage().persistent().set(&ekey, &e);
        bump_persistent(&env, &ekey);
        bump_instance(&env);
        Locked { id, payer, provider, amount: p.price, sponsored: false }.publish(&env);
        Ok(id)
    }

    /// Lock a free-trial call funded from the provider's hard-capped promo pool.
    /// Includes `max_price` slippage guard (MED-02), bond encumbrance (A-07), and SLA snapshot (A-08).
    pub fn lock_sponsored(
        env: Env,
        caller: Address,
        provider: Address,
        request_hash: BytesN<32>,
        timeout_ledgers: u32,
        max_price: i128,
    ) -> Result<u64, Error> {
        caller.require_auth();
        if timeout_ledgers == 0 || timeout_ledgers > 17_280 || max_price <= 0 {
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
        promo.pool -= p.price;
        p.encumbered = p.encumbered.checked_add(required_bond).ok_or(Error::BadParams)?;
        env.storage().persistent().set(&pkey, &p);
        env.storage().persistent().set(&pr_key, &promo);
        env.storage().persistent().set(&ukey, &(used + 1));
        bump_persistent(&env, &pkey);
        bump_persistent(&env, &pr_key);
        bump_persistent(&env, &ukey);

        let id: u64 = env.storage().instance().get(&Key::Next).ok_or(Error::NotInit)?;
        env.storage().instance().set(&Key::Next, &(id + 1));
        let e = Escrow {
            payer: caller.clone(),
            provider: provider.clone(),
            amount: p.price,
            max_latency_ms: p.max_latency_ms,
            request_hash,
            expires_ledger: env.ledger().sequence() + timeout_ledgers,
            state: State::Open,
            slashed: 0,
            sponsored: true,
        };
        let ekey = Key::Escrow(id);
        env.storage().persistent().set(&ekey, &e);
        bump_persistent(&env, &ekey);
        bump_instance(&env);
        Locked { id, payer: caller, provider, amount: p.price, sponsored: true }.publish(&env);
        Ok(id)
    }

    /// Settle with a verifier-signed ML-DSA-44 outcome.
    /// Security fixes:
    /// - A-04: domain-binds `current_contract_address()` into the signed message.
    /// - A-07: releases `2 * e.amount` from `p.encumbered`.
    /// - A-08: checks `latency_ms <= e.max_latency_ms` (snapshotted at lock time).
    /// - CEI pattern: all state mutations are committed before external token transfers.
    /// - Anti-Sybil: for sponsored trials, breach refunds + bond slash replenish the promo pool.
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
        let pq: BytesN<1312> = env.storage().instance().get(&Key::PqKey).ok_or(Error::NotInit)?;
        let msg = attestation(&env, id, &e.request_hash, &response_hash, latency_ms, ok);
        env.crypto().ml_dsa_44_verify(&pq, &msg, &signature, &Bytes::from_slice(&env, b"orbit-v2"));

        let pkey = Key::Provider(e.provider.clone());
        let mut p: Provider = env.storage().persistent().get(&pkey).ok_or(Error::UnknownProvider)?;
        let enc = e.amount * SLASH_MULTIPLIER;
        p.encumbered = p.encumbered.saturating_sub(enc);

        let tc = token_client(&env);
        let me = env.current_contract_address();

        if ok && latency_ms <= e.max_latency_ms {
            p.served = p.served.saturating_add(1);
            e.state = State::Released;
            env.storage().persistent().set(&pkey, &p);
            env.storage().persistent().set(&ekey, &e);
            bump_persistent(&env, &pkey);
            bump_persistent(&env, &ekey);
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
            bump_persistent(&env, &pkey);
            bump_persistent(&env, &ekey);
            bump_instance(&env);

            if e.sponsored {
                let pr_key = Key::Promo(e.provider.clone());
                let mut promo: Promo = env
                    .storage()
                    .persistent()
                    .get(&pr_key)
                    .unwrap_or(Promo { pool: 0, per_wallet: 1 });
                promo.pool += e.amount + slash;
                env.storage().persistent().set(&pr_key, &promo);
                bump_persistent(&env, &pr_key);
            } else {
                tc.transfer(&me, &e.payer, &(e.amount + slash));
            }
        }
        Settled { id, state: e.state as u32, slashed: e.slashed }.publish(&env);
        Ok(e.state)
    }

    /// No signed outcome in time: payer (or promo pool) takes the money back and releases encumbrance.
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
            p.encumbered = p.encumbered.saturating_sub(e.amount * SLASH_MULTIPLIER);
            env.storage().persistent().set(&pkey, &p);
            bump_persistent(&env, &pkey);
        }

        e.state = State::Reclaimed;
        env.storage().persistent().set(&ekey, &e);
        bump_persistent(&env, &ekey);
        bump_instance(&env);

        if e.sponsored {
            let pr_key = Key::Promo(e.provider.clone());
            let mut promo: Promo = env
                .storage()
                .persistent()
                .get(&pr_key)
                .unwrap_or(Promo { pool: 0, per_wallet: 1 });
            promo.pool += e.amount;
            env.storage().persistent().set(&pr_key, &promo);
            bump_persistent(&env, &pr_key);
        } else {
            token_client(&env).transfer(&env.current_contract_address(), &e.payer, &e.amount);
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
