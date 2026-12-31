#![no_std]
//! Orbit Escrow v2.3 — Hardened, SLA-bonded pay-per-call escrow for AI agents on Stellar Protocol 30.
//!
//! * Deployed atomically via `__constructor` (eliminates deploy-time init front-running).
//! * Two-step admin transfer (`propose_admin` / `accept_admin`).
//! * Payer locks `price` with BOTH `max_price` AND `max_latency_ms` slippage guards
//!   (blocks pre-lock price and SLA front-running), or uses a provider-sponsored free trial
//!   (`lock_sponsored`) from a sponsor-isolated, anti-Sybil promo pool.
//! * A-16 (F-01/F-07/F-09): Breached sponsored calls refund `admin_pool` principal back to
//!   `admin_pool` and route `from_provider + 2x slash` permanently to global `Key::Treasury`
//!   (breaching providers can NEVER recover slashed bonds via `withdraw_promo` or `lock_sponsored`).
//!   Admin promo deposits pin `admin_max_price` and `admin_max_latency_ms`, and providers cannot
//!   overwrite `per_wallet` while `admin_pool > 0 || admin_encumbered > 0`.
//! * A-17 (F-02/F-10): Sponsored calls are capped at <= 50% of provider bond (`sponsored_encumbered`),
//!   bounded to `MAX_SPONSORED_TIMEOUT_LEDGERS = 36`, toggleable via `set_sponsored_enabled`,
//!   and refund `PromoUsed` quota on verified SLA breaches.
//! * A-18 (F-03): Pull-over-push credits (`Key::Claimable` + permissionless `claim(recipient)`)
//!   ensure `settle()` and `reclaim()` ALWAYS free `Provider.encumbered` even if a classic payer
//!   runs `AccountMerge` or freezes/limits their SAC trustline.
//! * A-19 (F-04/F-06): Versioned `ML-DSA-44` keys live in `persistent()` storage (no 64 KB
//!   instance bloat), have NO fail-open fallback, and support emergency `revoke_pq_key(ver)`.
//! * A-20 (F-05): Dynamic SLA-aware `min_timeout = 12 + ceil(max_latency_ms / 4000)`.
//! * A-21 (F-08): Provider `self_paused` lets retiring providers cleanly withdraw 100% of
//!   unencumbered bond without overriding admin kill-switch (`paused`).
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
    PqKeyRevoked = 17,
    SponsoredDisabled = 18,
}

#[contracttype]
#[derive(Clone)]
pub enum Key {
    Admin,
    PendingAdmin,
    Token,
    PqVersion,
    PqKeyVer(u32),
    Next,
    Treasury,
    Claimable(Address),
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
    pub sponsored_encumbered: i128,
    pub paused: bool,
    pub self_paused: bool,
    pub sponsored_enabled: bool,
    pub served: u32,
    pub breached: u32,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Promo {
    pub pool: i128,
    pub admin_pool: i128,
    pub provider_pool: i128,
    pub admin_encumbered: i128,
    pub admin_max_price: i128,
    pub admin_max_latency_ms: u32,
    pub per_wallet: u32,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PromoSplit {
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
    pub latency_ms: u32,
    pub ok: bool,
}

#[contractevent]
pub struct PqKeyRotated {
    #[topic]
    pub version: u32,
}

#[contractevent]
pub struct PqKeyRevoked {
    #[topic]
    pub version: u32,
}

#[contractevent]
pub struct Claimed {
    #[topic]
    pub recipient: Address,
    pub amount: i128,
}

/// Bond slashed on an SLA breach = min(provider.bond, escrow.amount * SLASH_MULTIPLIER).
const SLASH_MULTIPLIER: i128 = 2;
/// Base minimum timeout buffer + SLA ledger pacing (conservative 4s/ledger).
const MIN_TIMEOUT_LEDGERS: u32 = 12;
const MAX_TIMEOUT_LEDGERS: u32 = 360;
/// Tighter timeout cap for permissionless sponsored trials (~3 min at 5s/ledger).
const MAX_SPONSORED_TIMEOUT_LEDGERS: u32 = 36;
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

/// A-20: Minimum timeout scales with the provider's SLA so slow-but-valid calls never expire first.
fn min_timeout_for(max_latency_ms: u32) -> u32 {
    let sla_ledgers = max_latency_ms.saturating_add(3_999) / 4_000;
    MIN_TIMEOUT_LEDGERS.saturating_add(sla_ledgers)
}

fn credit_claimable(env: &Env, recipient: &Address, amount: i128) -> Result<(), Error> {
    if amount <= 0 {
        return Ok(());
    }
    let key = Key::Claimable(recipient.clone());
    let cur: i128 = env.storage().persistent().get(&key).unwrap_or(0);
    let next = cur.checked_add(amount).ok_or(Error::BadParams)?;
    env.storage().persistent().set(&key, &next);
    bump_core(env, &key);
    Ok(())
}

fn credit_treasury(env: &Env, amount: i128) -> Result<(), Error> {
    if amount <= 0 {
        return Ok(());
    }
    let key = Key::Treasury;
    let cur: i128 = env.storage().persistent().get(&key).unwrap_or(0);
    let next = cur.checked_add(amount).ok_or(Error::BadParams)?;
    env.storage().persistent().set(&key, &next);
    bump_core(env, &key);
    Ok(())
}

#[contractimpl]
impl OrbitEscrow {
    /// Atomic constructor (Soroban Protocol 30 / SDK 30): eliminates deploy-time init front-running.
    pub fn __constructor(env: Env, admin: Address, token: Address, pq_key: BytesN<1312>) {
        env.storage().instance().set(&Key::Admin, &admin);
        env.storage().instance().set(&Key::Token, &token);
        env.storage().instance().set(&Key::PqVersion, &1u32);
        env.storage().instance().set(&Key::Next, &1u64);
        let pq_k = Key::PqKeyVer(1);
        env.storage().persistent().set(&pq_k, &pq_key);
        bump_core(&env, &pq_k);
        let tr_k = Key::Treasury;
        env.storage().persistent().set(&tr_k, &0i128);
        bump_core(&env, &tr_k);
        bump_instance(&env);
    }

    /// Two-step admin transfer: step 1 (current admin proposes).
    pub fn propose_admin(env: Env, new_admin: Address) -> Result<(), Error> {
        let admin: Address = env.storage().instance().get(&Key::Admin).ok_or(Error::NotInit)?;
        admin.require_auth();
        env.storage().instance().set(&Key::PendingAdmin, &new_admin);
        bump_instance(&env);
        Ok(())
    }

    /// Two-step admin transfer: step 2 (proposed admin accepts).
    pub fn accept_admin(env: Env) -> Result<Address, Error> {
        let pending: Address = env.storage().instance().get(&Key::PendingAdmin).ok_or(Error::Unauthorized)?;
        pending.require_auth();
        env.storage().instance().set(&Key::Admin, &pending);
        env.storage().instance().remove(&Key::PendingAdmin);
        bump_instance(&env);
        Ok(pending)
    }

    /// Rotate the post-quantum verifier key (admin only).
    /// A-19: Stored in `persistent()` so unbounded rotations never bloat the 64 KB `instance()` entry.
    pub fn rotate_pq_key(env: Env, pq_key: BytesN<1312>) -> Result<u32, Error> {
        let admin: Address = env.storage().instance().get(&Key::Admin).ok_or(Error::NotInit)?;
        admin.require_auth();
        let cur: u32 = env.storage().instance().get(&Key::PqVersion).unwrap_or(1);
        let next = cur.checked_add(1).ok_or(Error::BadParams)?;
        env.storage().instance().set(&Key::PqVersion, &next);
        let pk_key = Key::PqKeyVer(next);
        env.storage().persistent().set(&pk_key, &pq_key);
        bump_core(&env, &pk_key);
        bump_instance(&env);
        PqKeyRotated { version: next }.publish(&env);
        Ok(next)
    }

    /// Emergency revocation for a compromised PQ verifier key version (admin only).
    /// Open escrows pinned to the revoked version cannot be settled/slashed and unwind via `reclaim()`.
    pub fn revoke_pq_key(env: Env, version: u32) -> Result<(), Error> {
        let admin: Address = env.storage().instance().get(&Key::Admin).ok_or(Error::NotInit)?;
        admin.require_auth();
        let pk_key = Key::PqKeyVer(version);
        if !env.storage().persistent().has(&pk_key) {
            return Err(Error::PqKeyRevoked);
        }
        env.storage().persistent().remove(&pk_key);
        bump_instance(&env);
        PqKeyRevoked { version }.publish(&env);
        Ok(())
    }

    /// Admin withdraws protocol treasury funds (accumulated from sponsored SLA breaches).
    pub fn withdraw_treasury(env: Env, recipient: Address, amount: i128) -> Result<i128, Error> {
        let admin: Address = env.storage().instance().get(&Key::Admin).ok_or(Error::NotInit)?;
        admin.require_auth();
        if amount <= 0 {
            return Err(Error::BadParams);
        }
        let key = Key::Treasury;
        let cur: i128 = env.storage().persistent().get(&key).unwrap_or(0);
        if amount > cur {
            return Err(Error::BadParams);
        }
        let rem = cur - amount;
        // CEI: commit state before external token transfer
        env.storage().persistent().set(&key, &rem);
        bump_core(&env, &key);
        bump_instance(&env);
        token_client(&env)?.transfer(&env.current_contract_address(), &recipient, &amount);
        Ok(rem)
    }

    /// Permissionless pull-over-push withdrawal: sends accrued refund/reclaim credits ONLY to `recipient`.
    pub fn claim(env: Env, recipient: Address) -> Result<i128, Error> {
        let key = Key::Claimable(recipient.clone());
        let amount: i128 = env.storage().persistent().get(&key).unwrap_or(0);
        if amount <= 0 {
            return Err(Error::BadParams);
        }
        // CEI: zero credit before external token transfer
        env.storage().persistent().remove(&key);
        bump_instance(&env);
        token_client(&env)?.transfer(&env.current_contract_address(), &recipient, &amount);
        Claimed { recipient, amount }.publish(&env);
        Ok(amount)
    }

    /// Provider lists/updates a service and posts a bond backing its SLA.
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
        price.checked_mul(SLASH_MULTIPLIER + 1).ok_or(Error::BadParams)?;
        let min_bond = price.checked_mul(SLASH_MULTIPLIER).ok_or(Error::BadParams)?;
        let key = Key::Provider(provider.clone());
        let prev: Option<Provider> = env.storage().persistent().get(&key);
        let (served, breached, old_bond, encumbered, sponsored_encumbered, paused, self_paused, sponsored_enabled) = match prev {
            Some(p) => (
                p.served,
                p.breached,
                p.bond,
                p.encumbered,
                p.sponsored_encumbered,
                p.paused,
                p.self_paused,
                p.sponsored_enabled,
            ),
            None => (0, 0, 0, 0, 0, false, false, true),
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
                sponsored_encumbered,
                paused,
                self_paused,
                sponsored_enabled,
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
        env.storage().persistent().set(&key, &p);
        bump_core(&env, &key);
        bump_instance(&env);
        token_client(&env)?.transfer(&provider, &env.current_contract_address(), &amount);
        Ok(p.bond)
    }

    /// Withdraw unencumbered surplus bond.
    /// Active providers must keep at least `encumbered + 2 * price` in bond.
    /// Admin-paused OR self-paused providers may withdraw down to `encumbered` (100% when 0).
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
        if !p.paused && !p.self_paused {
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

    /// A-21 (F-08): Provider self-pause for clean retirement without overriding admin kill-switch.
    pub fn set_self_paused(env: Env, provider: Address, paused: bool) -> Result<(), Error> {
        provider.require_auth();
        let key = Key::Provider(provider);
        let mut p: Provider = env.storage().persistent().get(&key).ok_or(Error::UnknownProvider)?;
        p.self_paused = paused;
        env.storage().persistent().set(&key, &p);
        bump_core(&env, &key);
        bump_instance(&env);
        Ok(())
    }

    /// A-17 (F-02): Provider toggle to halt incoming sponsored calls without pausing paid traffic.
    pub fn set_sponsored_enabled(env: Env, provider: Address, enabled: bool) -> Result<(), Error> {
        provider.require_auth();
        let key = Key::Provider(provider);
        let mut p: Provider = env.storage().persistent().get(&key).ok_or(Error::UnknownProvider)?;
        p.sponsored_enabled = enabled;
        env.storage().persistent().set(&key, &p);
        bump_core(&env, &key);
        bump_instance(&env);
        Ok(())
    }

    /// Fund a sponsor-isolated free-trial pool.
    /// A-16: Admin deposits pin `admin_max_price` and `admin_max_latency_ms` to block price-inflation drains.
    /// Providers cannot overwrite `per_wallet` while `admin_pool > 0 || admin_encumbered > 0`.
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
        let p: Provider = env.storage().persistent().get(&prov_key).ok_or(Error::UnknownProvider)?;
        let pkey = Key::Promo(provider);
        let mut promo: Promo = env.storage().persistent().get(&pkey).unwrap_or(Promo {
            pool: 0,
            admin_pool: 0,
            provider_pool: 0,
            admin_encumbered: 0,
            admin_max_price: 0,
            admin_max_latency_ms: 0,
            per_wallet,
        });
        if is_admin {
            promo.admin_pool = promo.admin_pool.checked_add(amount).ok_or(Error::BadParams)?;
            promo.admin_max_price = p.price;
            promo.admin_max_latency_ms = p.max_latency_ms;
            promo.per_wallet = per_wallet;
        } else {
            promo.provider_pool = promo.provider_pool.checked_add(amount).ok_or(Error::BadParams)?;
            // F-07 fix: block provider per_wallet overwrite if any admin funds exist or are in-flight
            if promo.admin_pool == 0 && promo.admin_encumbered == 0 {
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

    /// Withdraw unused promo deposits — strictly bounded to caller's OWN sponsor bucket.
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
        if payer == provider || max_price <= 0 || max_latency_ms == 0 {
            return Err(Error::BadParams);
        }
        let pkey = Key::Provider(provider.clone());
        let mut p: Provider = env
            .storage()
            .persistent()
            .get(&pkey)
            .ok_or(Error::UnknownProvider)?;
        if p.paused || p.self_paused {
            return Err(Error::Paused);
        }
        let min_timeout = min_timeout_for(p.max_latency_ms);
        if timeout_ledgers < min_timeout || timeout_ledgers > MAX_TIMEOUT_LEDGERS {
            return Err(Error::BadParams);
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

        let pq_ver: u32 = env.storage().instance().get(&Key::PqVersion).unwrap_or(1);
        let pq_key = Key::PqKeyVer(pq_ver);
        if !env.storage().persistent().has(&pq_key) {
            return Err(Error::PqKeyRevoked);
        }
        bump_core(&env, &pq_key);

        let id: u64 = env.storage().instance().get(&Key::Next).ok_or(Error::NotInit)?;
        let next_id = id.checked_add(1).ok_or(Error::BadParams)?;
        let expires_ledger = env
            .ledger()
            .sequence()
            .checked_add(timeout_ledgers)
            .ok_or(Error::BadParams)?;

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
    /// Draws from `provider_pool` first, then `admin_pool` (only if within admin-pinned caps).
    /// Sponsored encumbrance is capped at <= 50% of bond and timeout <= 36 ledgers.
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
        if caller == provider || max_price <= 0 || max_latency_ms == 0 {
            return Err(Error::BadParams);
        }
        let pkey = Key::Provider(provider.clone());
        let mut p: Provider = env
            .storage()
            .persistent()
            .get(&pkey)
            .ok_or(Error::UnknownProvider)?;
        if p.paused || p.self_paused {
            return Err(Error::Paused);
        }
        if !p.sponsored_enabled {
            return Err(Error::SponsoredDisabled);
        }
        let min_timeout = min_timeout_for(p.max_latency_ms);
        if timeout_ledgers < min_timeout || timeout_ledgers > MAX_SPONSORED_TIMEOUT_LEDGERS {
            return Err(Error::BadParams);
        }
        let required_bond = p.price.checked_mul(SLASH_MULTIPLIER).ok_or(Error::BadParams)?;
        let free_bond = p.bond.checked_sub(p.encumbered).ok_or(Error::BondTooLow)?;
        if free_bond < required_bond {
            return Err(Error::BondTooLow);
        }
        // A-17: Sponsored calls may encumber at most 50% of total bond so paid calls keep capacity
        let new_sp_enc = p.sponsored_encumbered.checked_add(required_bond).ok_or(Error::BadParams)?;
        if new_sp_enc > p.bond / 2 {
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

        // Deduct p.price across buckets: provider_pool -> admin_pool
        let mut rem = p.price;
        let from_provider = core::cmp::min(promo.provider_pool, rem);
        promo.provider_pool -= from_provider;
        rem -= from_provider;
        let from_admin = core::cmp::min(promo.admin_pool, rem);
        if from_admin > 0 {
            // A-16: Admin grant protection — block price hike or SLA weakening against admin_pool
            if p.price > promo.admin_max_price {
                return Err(Error::PriceSlippage);
            }
            if p.max_latency_ms > promo.admin_max_latency_ms {
                return Err(Error::SlaSlippage);
            }
            promo.admin_encumbered = promo.admin_encumbered.checked_add(from_admin).ok_or(Error::BadParams)?;
        }
        promo.admin_pool -= from_admin;
        rem -= from_admin;
        if rem != 0 {
            return Err(Error::PromoExhausted);
        }
        promo.pool -= p.price;

        let pq_ver: u32 = env.storage().instance().get(&Key::PqVersion).unwrap_or(1);
        let pq_key = Key::PqKeyVer(pq_ver);
        if !env.storage().persistent().has(&pq_key) {
            return Err(Error::PqKeyRevoked);
        }
        bump_core(&env, &pq_key);

        let id: u64 = env.storage().instance().get(&Key::Next).ok_or(Error::NotInit)?;
        let next_id = id.checked_add(1).ok_or(Error::BadParams)?;
        let expires_ledger = env
            .ledger()
            .sequence()
            .checked_add(timeout_ledgers)
            .ok_or(Error::BadParams)?;

        p.encumbered = p.encumbered.checked_add(required_bond).ok_or(Error::BadParams)?;
        p.sponsored_encumbered = new_sp_enc;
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
        env.storage().persistent().set(&skey, &PromoSplit { from_provider, from_admin });
        bump_escrow(&env, &ekey);
        bump_escrow(&env, &skey);
        bump_instance(&env);

        Locked { id, payer: caller, provider, amount: p.price, sponsored: true }.publish(&env);
        Ok(id)
    }

    /// Settle with a verifier-signed ML-DSA-44 outcome.
    /// - A-19: Strict `persistent()` lookup for `e.pq_key_version` with NO fallback (`PqKeyRevoked`).
    /// - A-16: On sponsored breach, `from_admin` returns to `admin_pool`; `from_provider + 2x slash`
    ///   goes permanently to global `Key::Treasury` (never back to the breaching provider).
    /// - A-18: On paid breach, `e.amount + slash` credits `Key::Claimable(e.payer)` (pull-over-push).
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
            .persistent()
            .get(&Key::PqKeyVer(e.pq_key_version))
            .ok_or(Error::PqKeyRevoked)?;
        let msg = attestation(&env, id, &e.request_hash, &response_hash, latency_ms, ok);
        env.crypto().ml_dsa_44_verify(&pq, &msg, &signature, &Bytes::from_slice(&env, b"orbit-v2"));

        let pkey = Key::Provider(e.provider.clone());
        let mut p: Provider = env.storage().persistent().get(&pkey).ok_or(Error::UnknownProvider)?;
        let enc = e.amount.checked_mul(SLASH_MULTIPLIER).ok_or(Error::BadParams)?;
        p.encumbered = p.encumbered.saturating_sub(enc);
        if e.sponsored {
            p.sponsored_encumbered = p.sponsored_encumbered.saturating_sub(enc);
        }

        let split: Option<PromoSplit> = if e.sponsored {
            let skey = Key::PromoSplit(id);
            let s = env.storage().persistent().get(&skey);
            env.storage().persistent().remove(&skey);
            s
        } else {
            None
        };

        if ok && latency_ms <= e.max_latency_ms {
            if let Some(s) = split {
                if s.from_admin > 0 {
                    let pr_key = Key::Promo(e.provider.clone());
                    if let Some(mut promo) = env.storage().persistent().get::<Key, Promo>(&pr_key) {
                        promo.admin_encumbered = promo.admin_encumbered.saturating_sub(s.from_admin);
                        env.storage().persistent().set(&pr_key, &promo);
                        bump_core(&env, &pr_key);
                    }
                }
            }
            p.served = p.served.saturating_add(1);
            e.state = State::Released;
            env.storage().persistent().set(&pkey, &p);
            env.storage().persistent().set(&ekey, &e);
            bump_core(&env, &pkey);
            bump_escrow(&env, &ekey);
            bump_instance(&env);
            token_client(&env)?.transfer(&env.current_contract_address(), &e.provider, &e.amount);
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

            if e.sponsored {
                let (from_provider, from_admin) = match split {
                    Some(s) => (s.from_provider, s.from_admin),
                    None => (e.amount, 0),
                };
                if from_admin > 0 {
                    let pr_key = Key::Promo(e.provider.clone());
                    if let Some(mut promo) = env.storage().persistent().get::<Key, Promo>(&pr_key) {
                        promo.admin_encumbered = promo.admin_encumbered.saturating_sub(from_admin);
                        promo.admin_pool = promo.admin_pool.checked_add(from_admin).ok_or(Error::BadParams)?;
                        promo.pool = promo.pool.checked_add(from_admin).ok_or(Error::BadParams)?;
                        env.storage().persistent().set(&pr_key, &promo);
                        bump_core(&env, &pr_key);
                    } else {
                        credit_treasury(&env, from_admin)?;
                    }
                }
                // A-16: Permanently route from_provider + 2x slash to protocol Treasury
                let to_treasury = from_provider.checked_add(slash).ok_or(Error::BadParams)?;
                credit_treasury(&env, to_treasury)?;

                // A-17 (F-10): Refund caller's promo quota on verified provider SLA breach
                let ukey = Key::PromoUsed(e.payer.clone(), e.provider.clone());
                let used: u32 = env.storage().persistent().get(&ukey).unwrap_or(0);
                if used > 0 {
                    env.storage().persistent().set(&ukey, &(used - 1));
                    bump_core(&env, &ukey);
                }
            } else {
                // A-18 (F-03): Pull-over-push refund credit (never traps encumbrance release)
                let total_refund = e.amount.checked_add(slash).ok_or(Error::BadParams)?;
                credit_claimable(&env, &e.payer, total_refund)?;
            }
        }
        Settled { id, state: e.state as u32, slashed: e.slashed, latency_ms, ok }.publish(&env);
        Ok(e.state)
    }

    /// No signed outcome in time: releases encumbrance and restores sponsor buckets or payer Claimable.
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
            if e.sponsored {
                p.sponsored_encumbered = p.sponsored_encumbered.saturating_sub(enc);
            }
            env.storage().persistent().set(&pkey, &p);
            bump_core(&env, &pkey);
        }

        e.state = State::Reclaimed;
        env.storage().persistent().set(&ekey, &e);
        bump_escrow(&env, &ekey);
        bump_instance(&env);

        if e.sponsored {
            let skey = Key::PromoSplit(id);
            let split: Option<PromoSplit> = env.storage().persistent().get(&skey);
            env.storage().persistent().remove(&skey);
            let pr_key = Key::Promo(e.provider.clone());
            if let Some(s) = split {
                if let Some(mut promo) = env.storage().persistent().get::<Key, Promo>(&pr_key) {
                    promo.provider_pool = promo.provider_pool.checked_add(s.from_provider).ok_or(Error::BadParams)?;
                    promo.admin_pool = promo.admin_pool.checked_add(s.from_admin).ok_or(Error::BadParams)?;
                    promo.admin_encumbered = promo.admin_encumbered.saturating_sub(s.from_admin);
                    promo.pool = promo.pool.checked_add(e.amount).ok_or(Error::BadParams)?;
                    env.storage().persistent().set(&pr_key, &promo);
                    bump_core(&env, &pr_key);
                } else {
                    credit_treasury(&env, e.amount)?;
                }
            } else {
                credit_treasury(&env, e.amount)?;
            }
        } else {
            // A-18 (F-03): Pull-over-push reclaim credit
            credit_claimable(&env, &e.payer, e.amount)?;
        }
        Settled { id, state: e.state as u32, slashed: 0, latency_ms: 0, ok: false }.publish(&env);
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

    pub fn claimable(env: Env, recipient: Address) -> i128 {
        env.storage().persistent().get(&Key::Claimable(recipient)).unwrap_or(0)
    }

    pub fn treasury(env: Env) -> i128 {
        env.storage().persistent().get(&Key::Treasury).unwrap_or(0)
    }

    pub fn pq_version(env: Env) -> u32 {
        env.storage().instance().get(&Key::PqVersion).unwrap_or(1)
    }

    pub fn pq_key_active(env: Env, version: u32) -> bool {
        env.storage().persistent().has(&Key::PqKeyVer(version))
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
