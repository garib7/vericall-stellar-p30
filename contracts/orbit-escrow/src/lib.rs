#![no_std]
//! Orbit Escrow — SLA-bonded pay-per-call escrow for AI agents on Stellar Protocol 30.
//!
//! * Payer locks `price` for one API call.
//! * A verifier signs the call outcome with a post-quantum ML-DSA-44 key (CAP-0087).
//! * Good outcome  -> provider is paid.
//! * Bad outcome (SLA breach / error) -> payer is refunded AND part of the provider's bond is slashed to the payer.
//! * No outcome before expiry -> payer reclaims funds.
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, Bytes,
    BytesN, Env,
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
}

#[contracttype]
#[derive(Clone)]
pub struct Provider {
    pub price: i128,
    pub max_latency_ms: u32,
    pub bond: i128,
    pub paused: bool,
    pub served: u32,
    pub breached: u32,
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
    pub request_hash: BytesN<32>,
    pub expires_ledger: u32,
    pub state: State,
    pub slashed: i128,
}

#[contractevent]
pub struct Locked {
    #[topic]
    pub id: u64,
    pub payer: Address,
    pub provider: Address,
    pub amount: i128,
}

#[contractevent]
pub struct Settled {
    #[topic]
    pub id: u64,
    pub state: u32,
    pub slashed: i128,
}

/// Percent of the bond (capped at the escrow amount x 2) slashed on a breach.
const SLASH_MULTIPLIER: i128 = 2;

#[contract]
pub struct OrbitEscrow;

fn token_client(env: &Env) -> token::Client<'_> {
    let t: Address = env.storage().instance().get(&Key::Token).unwrap();
    token::Client::new(env, &t)
}

#[contractimpl]
impl OrbitEscrow {
    pub fn init(env: Env, admin: Address, token: Address, pq_key: BytesN<1312>) -> Result<(), Error> {
        if env.storage().instance().has(&Key::Admin) {
            return Err(Error::AlreadyInit);
        }
        env.storage().instance().set(&Key::Admin, &admin);
        env.storage().instance().set(&Key::Token, &token);
        env.storage().instance().set(&Key::PqKey, &pq_key);
        env.storage().instance().set(&Key::Next, &1u64);
        Ok(())
    }

    /// Rotate the post-quantum verifier key (admin only).
    pub fn rotate_pq_key(env: Env, pq_key: BytesN<1312>) -> Result<(), Error> {
        let admin: Address = env.storage().instance().get(&Key::Admin).ok_or(Error::NotInit)?;
        admin.require_auth();
        env.storage().instance().set(&Key::PqKey, &pq_key);
        Ok(())
    }

    /// Provider lists a service and posts a bond that backs its SLA.
    pub fn register_provider(
        env: Env,
        provider: Address,
        price: i128,
        max_latency_ms: u32,
        bond: i128,
    ) -> Result<(), Error> {
        provider.require_auth();
        if price <= 0 || max_latency_ms == 0 || bond < price * SLASH_MULTIPLIER {
            return Err(Error::BadParams);
        }
        token_client(&env).transfer(&provider, &env.current_contract_address(), &bond);
        let key = Key::Provider(provider);
        let prev: Option<Provider> = env.storage().persistent().get(&key);
        let (served, breached, old_bond) = match prev {
            Some(p) => (p.served, p.breached, p.bond),
            None => (0, 0, 0),
        };
        env.storage().persistent().set(
            &key,
            &Provider { price, max_latency_ms, bond: bond + old_bond, paused: false, served, breached },
        );
        Ok(())
    }

    /// Payer-side spending guard: max amount per single call (0 = no limit).
    pub fn set_budget(env: Env, payer: Address, per_call_max: i128) {
        payer.require_auth();
        env.storage().persistent().set(&Key::Budget(payer), &per_call_max);
    }

    /// Admin kill-switch for a misbehaving provider.
    pub fn set_paused(env: Env, provider: Address, paused: bool) -> Result<(), Error> {
        let admin: Address = env.storage().instance().get(&Key::Admin).ok_or(Error::NotInit)?;
        admin.require_auth();
        let key = Key::Provider(provider);
        let mut p: Provider = env.storage().persistent().get(&key).ok_or(Error::UnknownProvider)?;
        p.paused = paused;
        env.storage().persistent().set(&key, &p);
        Ok(())
    }

    pub fn lock(
        env: Env,
        payer: Address,
        provider: Address,
        request_hash: BytesN<32>,
        timeout_ledgers: u32,
    ) -> Result<u64, Error> {
        payer.require_auth();
        if timeout_ledgers == 0 || timeout_ledgers > 17_280 {
            return Err(Error::BadParams);
        }
        let p: Provider = env
            .storage()
            .persistent()
            .get(&Key::Provider(provider.clone()))
            .ok_or(Error::UnknownProvider)?;
        if p.paused {
            return Err(Error::Paused);
        }
        let cap: i128 = env.storage().persistent().get(&Key::Budget(payer.clone())).unwrap_or(0);
        if cap > 0 && p.price > cap {
            return Err(Error::BudgetExceeded);
        }
        token_client(&env).transfer(&payer, &env.current_contract_address(), &p.price);
        let id: u64 = env.storage().instance().get(&Key::Next).ok_or(Error::NotInit)?;
        env.storage().instance().set(&Key::Next, &(id + 1));
        let e = Escrow {
            payer: payer.clone(),
            provider: provider.clone(),
            amount: p.price,
            request_hash,
            expires_ledger: env.ledger().sequence() + timeout_ledgers,
            state: State::Open,
            slashed: 0,
        };
        env.storage().persistent().set(&Key::Escrow(id), &e);
        Locked { id, payer, provider, amount: p.price }.publish(&env);
        Ok(id)
    }

    /// Settle with a verifier-signed outcome. `ok` = provider returned a valid response.
    /// Reverts if the ML-DSA-44 signature does not verify.
    pub fn settle(
        env: Env,
        id: u64,
        response_hash: BytesN<32>,
        latency_ms: u32,
        ok: bool,
        signature: BytesN<2420>,
    ) -> Result<State, Error> {
        let mut e: Escrow = env.storage().persistent().get(&Key::Escrow(id)).ok_or(Error::UnknownEscrow)?;
        if e.state != State::Open {
            return Err(Error::NotOpen);
        }
        if env.ledger().sequence() > e.expires_ledger {
            return Err(Error::Expired);
        }
        let pq: BytesN<1312> = env.storage().instance().get(&Key::PqKey).ok_or(Error::NotInit)?;
        let msg = attestation(&env, id, &e.request_hash, &response_hash, latency_ms, ok);
        env.crypto().ml_dsa_44_verify(&pq, &msg, &signature, &Bytes::from_slice(&env, b"orbit-v1"));

        let pkey = Key::Provider(e.provider.clone());
        let mut p: Provider = env.storage().persistent().get(&pkey).ok_or(Error::UnknownProvider)?;
        let tc = token_client(&env);
        let me = env.current_contract_address();
        if ok && latency_ms <= p.max_latency_ms {
            tc.transfer(&me, &e.provider, &e.amount);
            p.served += 1;
            e.state = State::Released;
        } else {
            let slash = core::cmp::min(p.bond, e.amount * SLASH_MULTIPLIER);
            tc.transfer(&me, &e.payer, &(e.amount + slash));
            p.bond -= slash;
            p.breached += 1;
            e.slashed = slash;
            e.state = State::Refunded;
        }
        env.storage().persistent().set(&pkey, &p);
        env.storage().persistent().set(&Key::Escrow(id), &e);
        Settled { id, state: e.state as u32, slashed: e.slashed }.publish(&env);
        Ok(e.state)
    }

    /// No signed outcome in time: payer takes the money back (no slash, provider may be offline).
    pub fn reclaim(env: Env, id: u64) -> Result<(), Error> {
        let mut e: Escrow = env.storage().persistent().get(&Key::Escrow(id)).ok_or(Error::UnknownEscrow)?;
        if e.state != State::Open {
            return Err(Error::NotOpen);
        }
        if env.ledger().sequence() <= e.expires_ledger {
            return Err(Error::NotExpired);
        }
        token_client(&env).transfer(&env.current_contract_address(), &e.payer, &e.amount);
        e.state = State::Reclaimed;
        env.storage().persistent().set(&Key::Escrow(id), &e);
        Settled { id, state: e.state as u32, slashed: 0 }.publish(&env);
        Ok(())
    }

    pub fn escrow(env: Env, id: u64) -> Option<Escrow> {
        env.storage().persistent().get(&Key::Escrow(id))
    }

    pub fn provider(env: Env, provider: Address) -> Option<Provider> {
        env.storage().persistent().get(&Key::Provider(provider))
    }

    /// Exposed so off-chain verifiers sign exactly what the contract checks.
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
    let mut m = Bytes::from_slice(env, b"ORBIT1");
    m.append(&Bytes::from_array(env, &env.ledger().network_id().to_array()));
    m.append(&Bytes::from_array(env, &id.to_be_bytes()));
    m.append(&Bytes::from_array(env, &request_hash.to_array()));
    m.append(&Bytes::from_array(env, &response_hash.to_array()));
    m.append(&Bytes::from_array(env, &latency_ms.to_be_bytes()));
    m.push_back(if ok { 1 } else { 0 });
    m
}

#[cfg(test)]
mod test;
