use super::*;
use ml_dsa::{MlDsa44, SigningKey};
use soroban_sdk::testutils::{Address as _, AuthorizedFunction, Ledger};
use soroban_sdk::{IntoVal, Symbol};

const CTX: &[u8] = b"orbit-v2";

struct Ctx {
    env: Env,
    c: OrbitEscrowClient<'static>,
    tok: token::Client<'static>,
    sk: SigningKey<MlDsa44>,
    admin: Address,
    payer: Address,
    prov: Address,
}

fn keygen(env: &Env, seed: u8) -> (SigningKey<MlDsa44>, BytesN<1312>) {
    let sk = SigningKey::<MlDsa44>::from_seed(&[seed; 32].into());
    let pk: [u8; 1312] = sk.expanded_key().verifying_key().encode().as_slice().try_into().unwrap();
    (sk, BytesN::from_array(env, &pk))
}

fn sign(env: &Env, sk: &SigningKey<MlDsa44>, msg: &Bytes) -> BytesN<2420> {
    let mut buf = [0u8; 320];
    let n = msg.len() as usize;
    msg.copy_into_slice(&mut buf[..n]);
    let sig = sk.expanded_key().sign_deterministic(&buf[..n], CTX).unwrap();
    let a: [u8; 2420] = sig.encode().as_slice().try_into().unwrap();
    BytesN::from_array(env, &a)
}

fn setup() -> Ctx {
    let env = Env::default();
    env.mock_all_auths();
    let sac = env.register_stellar_asset_contract_v2(Address::generate(&env)).address();
    let tok = token::Client::new(&env, &sac);
    let mint = token::StellarAssetClient::new(&env, &sac);
    let (sk, pk) = keygen(&env, 42);
    let admin = Address::generate(&env);
    let payer = Address::generate(&env);
    let prov = Address::generate(&env);
    mint.mint(&admin, &1_000_000_000);
    mint.mint(&payer, &1_000_000_000);
    mint.mint(&prov, &1_000_000_000);
    let id = env.register(OrbitEscrow, (&admin, &sac, &pk));
    let c = OrbitEscrowClient::new(&env, &id);
    c.register_provider(&prov, &5_000_000, &1000, &50_000_000);
    Ctx { env, c, tok, sk, admin, payer, prov }
}

fn h(env: &Env, b: u8) -> BytesN<32> {
    BytesN::from_array(env, &[b; 32])
}

fn open(x: &Ctx) -> u64 {
    x.c.lock(&x.payer, &x.prov, &h(&x.env, 1), &100, &5_000_000, &1000)
}

fn att(x: &Ctx, id: u64, latency: u32, ok: bool) -> BytesN<2420> {
    let m = x.c.attestation_message(&id, &h(&x.env, 1), &h(&x.env, 2), &latency, &ok);
    sign(&x.env, &x.sk, &m)
}

#[test]
fn happy_path_pays_provider() {
    let x = setup();
    let before = x.tok.balance(&x.prov);
    let id = open(&x);
    assert_eq!(x.c.provider(&x.prov).unwrap().encumbered, 10_000_000);
    let sig = att(&x, id, 300, true);
    assert_eq!(x.c.settle(&id, &h(&x.env, 2), &300, &true, &sig), State::Released);
    assert_eq!(x.tok.balance(&x.prov), before + 5_000_000);
    let p = x.c.provider(&x.prov).unwrap();
    assert_eq!(p.served, 1);
    assert_eq!(p.encumbered, 0);
}

#[test]
fn sla_breach_refunds_via_claimable_and_slashes_bond() {
    let x = setup();
    let pay_before = x.tok.balance(&x.payer);
    let id = open(&x);
    let sig = att(&x, id, 9000, true);
    assert_eq!(x.c.settle(&id, &h(&x.env, 2), &9000, &true, &sig), State::Refunded);
    // A-18: Credited to Claimable (pull-over-push) until claim() is invoked
    assert_eq!(x.c.claimable(&x.payer), 15_000_000);
    assert_eq!(x.c.claim(&x.payer), 15_000_000);
    assert_eq!(x.c.claimable(&x.payer), 0);
    assert_eq!(x.tok.balance(&x.payer), pay_before + 10_000_000);
    assert_eq!(x.c.try_claim(&x.payer), Err(Ok(Error::BadParams)));
    let p = x.c.provider(&x.prov).unwrap();
    assert_eq!(p.bond, 40_000_000);
    assert_eq!(p.encumbered, 0);
    assert_eq!(p.breached, 1);
}

#[test]
fn error_outcome_refunds() {
    let x = setup();
    let id = open(&x);
    let sig = att(&x, id, 100, false);
    assert_eq!(x.c.settle(&id, &h(&x.env, 2), &100, &false, &sig), State::Refunded);
    assert_eq!(x.c.claimable(&x.payer), 15_000_000);
}

#[test]
fn forged_one_bit_signature_rejected() {
    let x = setup();
    let id = open(&x);
    let good = att(&x, id, 300, true);
    let mut a = good.to_array();
    a[14] ^= 1;
    let bad = BytesN::from_array(&x.env, &a);
    assert!(x.c.try_settle(&id, &h(&x.env, 2), &300, &true, &bad).is_err());
}

#[test]
fn tampered_latency_rejected() {
    let x = setup();
    let id = open(&x);
    let sig = att(&x, id, 300, true);
    assert!(x.c.try_settle(&id, &h(&x.env, 2), &10, &true, &sig).is_err());
}

#[test]
fn wrong_key_rejected() {
    let x = setup();
    let id = open(&x);
    let (rogue, _) = keygen(&x.env, 7);
    let m = x.c.attestation_message(&id, &h(&x.env, 1), &h(&x.env, 2), &300, &true);
    let sig = sign(&x.env, &rogue, &m);
    assert!(x.c.try_settle(&id, &h(&x.env, 2), &300, &true, &sig).is_err());
}

#[test]
fn no_double_settle() {
    let x = setup();
    let id = open(&x);
    let sig = att(&x, id, 300, true);
    x.c.settle(&id, &h(&x.env, 2), &300, &true, &sig);
    assert!(x.c.try_settle(&id, &h(&x.env, 2), &300, &true, &sig).is_err());
}

#[test]
fn reclaim_only_after_expiry() {
    let x = setup();
    let before = x.tok.balance(&x.payer);
    let id = open(&x);
    assert!(x.c.try_reclaim(&id).is_err());
    x.env.ledger().with_mut(|l| l.sequence_number += 101);
    x.c.reclaim(&id);
    assert_eq!(x.c.claimable(&x.payer), 5_000_000);
    assert_eq!(x.c.claim(&x.payer), 5_000_000);
    assert_eq!(x.tok.balance(&x.payer), before);
    assert!(x.c.try_reclaim(&id).is_err());
}

#[test]
fn settle_after_expiry_rejected() {
    let x = setup();
    let id = open(&x);
    let sig = att(&x, id, 300, true);
    x.env.ledger().with_mut(|l| l.sequence_number += 101);
    assert!(x.c.try_settle(&id, &h(&x.env, 2), &300, &true, &sig).is_err());
}

#[test]
fn budget_guard_blocks_expensive_call() {
    let x = setup();
    x.c.set_budget(&x.payer, &1_000_000);
    assert_eq!(
        x.c.try_lock(&x.payer, &x.prov, &h(&x.env, 1), &100, &5_000_000, &1000),
        Err(Ok(Error::BudgetExceeded))
    );
}

#[test]
fn kill_switch_pauses_provider() {
    let x = setup();
    x.c.set_paused(&x.prov, &true);
    assert_eq!(
        x.c.try_lock(&x.payer, &x.prov, &h(&x.env, 1), &100, &5_000_000, &1000),
        Err(Ok(Error::Paused))
    );
    x.c.set_paused(&x.prov, &false);
    assert!(x.c.try_lock(&x.payer, &x.prov, &h(&x.env, 1), &100, &5_000_000, &1000).is_ok());
}

#[test]
fn bond_must_cover_two_calls() {
    let x = setup();
    let p2 = Address::generate(&x.env);
    assert_eq!(
        x.c.try_register_provider(&p2, &5_000_000, &1000, &1_000_000),
        Err(Ok(Error::BondTooLow))
    );
}

#[test]
fn constructor_initializes_state_atomically() {
    let x = setup();
    assert_eq!(x.c.next_id(), 1);
    assert_eq!(x.c.pq_version(), 1);
    assert!(x.c.pq_key_active(&1));
    assert_eq!(x.c.treasury(), 0);
    assert_eq!(x.c.budget(&x.payer), 0);
}

// --- Security Audit v2, v2.1, v2.2 & v2.3 Adversarial Tests ---

#[test]
fn audit1_paused_provider_cannot_self_unpause() {
    let x = setup();
    x.c.set_paused(&x.prov, &true);
    x.c.register_provider(&x.prov, &5_000_000, &1000, &10_000_000);
    assert!(x.c.provider(&x.prov).unwrap().paused);
    assert_eq!(
        x.c.try_lock(&x.payer, &x.prov, &h(&x.env, 1), &100, &5_000_000, &1000),
        Err(Ok(Error::Paused))
    );
}

#[test]
fn audit2_depleted_bond_blocks_new_locks_until_top_up() {
    let x = setup();
    let p2 = Address::generate(&x.env);
    let sac = token::StellarAssetClient::new(&x.env, &x.tok.address);
    sac.mint(&p2, &100_000_000);
    x.c.register_provider(&p2, &5_000_000, &1000, &10_000_000);

    let id = x.c.lock(&x.payer, &p2, &h(&x.env, 1), &100, &5_000_000, &1000);
    let sig = att(&x, id, 9000, true);
    assert_eq!(x.c.settle(&id, &h(&x.env, 2), &9000, &true, &sig), State::Refunded);
    assert_eq!(x.c.provider(&p2).unwrap().bond, 0);

    assert_eq!(
        x.c.try_lock(&x.payer, &p2, &h(&x.env, 1), &100, &5_000_000, &1000),
        Err(Ok(Error::BondTooLow))
    );

    x.c.top_up_bond(&p2, &10_000_000);
    assert!(x.c.try_lock(&x.payer, &p2, &h(&x.env, 1), &100, &5_000_000, &1000).is_ok());
}

#[test]
fn audit3_frontrun_price_hike_rejected_by_max_price() {
    let x = setup();
    x.c.register_provider(&x.prov, &50_000_000, &1000, &50_000_000);
    assert_eq!(
        x.c.try_lock(&x.payer, &x.prov, &h(&x.env, 1), &100, &5_000_000, &1000),
        Err(Ok(Error::PriceSlippage))
    );
}

#[test]
fn audit4_cross_contract_attestation_replay_rejected() {
    let x = setup();
    let (_, pk) = keygen(&x.env, 42);
    let id2_addr = x.env.register(OrbitEscrow, (&x.admin, &x.tok.address, &pk));
    let c2 = OrbitEscrowClient::new(&x.env, &id2_addr);
    c2.register_provider(&x.prov, &5_000_000, &1000, &50_000_000);

    let e1 = x.c.lock(&x.payer, &x.prov, &h(&x.env, 1), &100, &5_000_000, &1000);
    let e2 = c2.lock(&x.payer, &x.prov, &h(&x.env, 1), &100, &5_000_000, &1000);
    assert_eq!(e1, e2);

    let sig1 = att(&x, e1, 300, true);
    assert!(c2.try_settle(&e2, &h(&x.env, 2), &300, &true, &sig1).is_err());
}

#[test]
fn audit5_concurrent_escrows_respect_encumbered_bond() {
    let x = setup();
    let p2 = Address::generate(&x.env);
    let sac = token::StellarAssetClient::new(&x.env, &x.tok.address);
    sac.mint(&p2, &100_000_000);
    x.c.register_provider(&p2, &5_000_000, &1000, &10_000_000);

    let id1 = x.c.lock(&x.payer, &p2, &h(&x.env, 1), &100, &5_000_000, &1000);
    assert_eq!(x.c.provider(&p2).unwrap().encumbered, 10_000_000);

    assert_eq!(
        x.c.try_lock(&x.payer, &p2, &h(&x.env, 1), &100, &5_000_000, &1000),
        Err(Ok(Error::BondTooLow))
    );

    let sig = att(&x, id1, 200, true);
    assert_eq!(x.c.settle(&id1, &h(&x.env, 2), &200, &true, &sig), State::Released);
    assert_eq!(x.c.provider(&p2).unwrap().encumbered, 0);
    assert!(x.c.try_lock(&x.payer, &p2, &h(&x.env, 1), &100, &5_000_000, &1000).is_ok());
}

#[test]
fn audit6_retroactive_latency_hike_cannot_escape_sla_breach() {
    let x = setup();
    let id = open(&x);
    assert_eq!(x.c.escrow(&id).unwrap().max_latency_ms, 1000);

    x.c.register_provider(&x.prov, &5_000_000, &50_000, &0);
    assert_eq!(x.c.provider(&x.prov).unwrap().max_latency_ms, 50_000);

    let sig = att(&x, id, 5000, true);
    assert_eq!(x.c.settle(&id, &h(&x.env, 2), &5000, &true, &sig), State::Refunded);
    assert_eq!(x.c.provider(&x.prov).unwrap().breached, 1);
}

#[test]
fn audit7_withdraw_bond_respects_encumbered_and_active_min_bond() {
    let x = setup();
    let prov_before = x.tok.balance(&x.prov);
    let id = open(&x);
    assert_eq!(x.c.try_withdraw_bond(&x.prov, &31_000_000), Err(Ok(Error::BondTooLow)));
    assert_eq!(x.c.withdraw_bond(&x.prov, &30_000_000), 20_000_000);
    assert_eq!(x.tok.balance(&x.prov), prov_before + 30_000_000);

    let sig = att(&x, id, 100, true);
    x.c.settle(&id, &h(&x.env, 2), &100, &true, &sig);
    x.c.set_paused(&x.prov, &true);
    assert_eq!(x.c.withdraw_bond(&x.prov, &20_000_000), 0);
}

#[test]
fn audit8_withdraw_promo_and_sponsored_max_price_guard() {
    let x = setup();
    let newcomer = Address::generate(&x.env);
    let stranger = Address::generate(&x.env);
    x.c.fund_promo(&x.prov, &x.prov, &10_000_000, &1);

    // Bump bond to 100M so 50% sponsored cap (50M) covers 2x 20M (40M) and PriceSlippage triggers directly
    x.c.register_provider(&x.prov, &20_000_000, &1000, &50_000_000);
    assert_eq!(
        x.c.try_lock_sponsored(&newcomer, &x.prov, &h(&x.env, 1), &20, &5_000_000, &1000),
        Err(Ok(Error::PriceSlippage))
    );

    assert_eq!(
        x.c.try_withdraw_promo(&stranger, &x.prov, &1_000_000),
        Err(Ok(Error::Unauthorized))
    );

    let before = x.tok.balance(&x.prov);
    let pr = x.c.withdraw_promo(&x.prov, &x.prov, &10_000_000);
    assert_eq!(pr.pool, 0);
    assert_eq!(pr.provider_pool, 0);
    assert_eq!(x.tok.balance(&x.prov), before + 10_000_000);
}

#[test]
fn audit9_reclaim_releases_encumbered_bond() {
    let x = setup();
    let id = open(&x);
    assert_eq!(x.c.provider(&x.prov).unwrap().encumbered, 10_000_000);
    x.env.ledger().with_mut(|l| l.sequence_number += 101);
    x.c.reclaim(&id);
    assert_eq!(x.c.provider(&x.prov).unwrap().encumbered, 0);
    assert_eq!(x.c.claimable(&x.payer), 5_000_000);
}

#[test]
fn audit10_budget_getter_reflects_onchain_cap() {
    let x = setup();
    assert_eq!(x.c.budget(&x.payer), 0);
    x.c.set_budget(&x.payer, &1_000_000);
    assert_eq!(x.c.budget(&x.payer), 1_000_000);
    x.c.set_budget(&x.payer, &0);
    assert_eq!(x.c.budget(&x.payer), 0);
}

#[test]
fn audit11_treasury_permanently_isolates_sponsored_slashes() {
    let x = setup();
    let newcomer = Address::generate(&x.env);
    x.c.fund_promo(&x.admin, &x.prov, &10_000_000, &2);
    x.c.fund_promo(&x.prov, &x.prov, &10_000_000, &2);

    // Cross-sponsor withdrawal blocked
    assert_eq!(
        x.c.try_withdraw_promo(&x.prov, &x.prov, &11_000_000),
        Err(Ok(Error::BadParams))
    );
    assert_eq!(
        x.c.try_withdraw_promo(&x.admin, &x.prov, &11_000_000),
        Err(Ok(Error::BadParams))
    );

    // Sponsored call draws 5M from provider_pool
    let id = x.c.lock_sponsored(&newcomer, &x.prov, &h(&x.env, 1), &20, &5_000_000, &1000);
    // Breach -> 5M from_provider + 10M slash = 15M goes PERMANENTLY to global Treasury
    let sig = att(&x, id, 9000, true);
    assert_eq!(x.c.settle(&id, &h(&x.env, 2), &9000, &true, &sig), State::Refunded);

    let pr = x.c.promo(&x.prov).unwrap();
    assert_eq!(pr.provider_pool, 5_000_000);
    assert_eq!(pr.admin_pool, 10_000_000);
    assert_eq!(pr.pool, 15_000_000);
    assert_eq!(x.c.treasury(), 15_000_000);

    // Provider CANNOT recover slashed funds via withdraw_promo OR via a 2nd sponsored call!
    assert_eq!(
        x.c.try_withdraw_promo(&x.prov, &x.prov, &5_000_001),
        Err(Ok(Error::BadParams))
    );
    // Even if admin withdraws treasury to an independent recipient, provider stays slashed
    let independent = Address::generate(&x.env);
    assert_eq!(x.c.withdraw_treasury(&independent, &15_000_000), 0);
    assert_eq!(x.tok.balance(&independent), 15_000_000);
    assert_eq!(x.c.treasury(), 0);
}

#[test]
fn audit12_prelock_sla_frontrun_rejected_by_max_latency() {
    let x = setup();
    let newcomer = Address::generate(&x.env);
    x.c.fund_promo(&x.prov, &x.prov, &10_000_000, &2);

    x.c.register_provider(&x.prov, &5_000_000, &30_000, &0);

    assert_eq!(
        x.c.try_lock(&x.payer, &x.prov, &h(&x.env, 1), &100, &5_000_000, &1000),
        Err(Ok(Error::SlaSlippage))
    );
    assert_eq!(
        x.c.try_lock_sponsored(&newcomer, &x.prov, &h(&x.env, 1), &25, &5_000_000, &1000),
        Err(Ok(Error::SlaSlippage))
    );
}

#[test]
fn audit13_timeout_bounds_enforced_dynamic_and_sponsored_cap() {
    let x = setup();
    let newcomer = Address::generate(&x.env);
    x.c.fund_promo(&x.prov, &x.prov, &10_000_000, &2);

    // For max_latency_ms = 1000ms, dynamic min_timeout = 12 + ceil(1000/4000) = 13
    assert_eq!(
        x.c.try_lock(&x.payer, &x.prov, &h(&x.env, 1), &12, &5_000_000, &1000),
        Err(Ok(Error::BadParams))
    );
    assert_eq!(
        x.c.try_lock_sponsored(&newcomer, &x.prov, &h(&x.env, 1), &12, &5_000_000, &1000),
        Err(Ok(Error::BadParams))
    );
    // Paid max = 360; Sponsored max = 36
    assert_eq!(
        x.c.try_lock(&x.payer, &x.prov, &h(&x.env, 1), &361, &5_000_000, &1000),
        Err(Ok(Error::BadParams))
    );
    assert_eq!(
        x.c.try_lock_sponsored(&newcomer, &x.prov, &h(&x.env, 1), &37, &5_000_000, &1000),
        Err(Ok(Error::BadParams))
    );
    assert!(x.c.try_lock(&x.payer, &x.prov, &h(&x.env, 1), &13, &5_000_000, &1000).is_ok());
    assert!(x.c.try_lock_sponsored(&newcomer, &x.prov, &h(&x.env, 1), &36, &5_000_000, &1000).is_ok());
}

#[test]
fn audit14_rotate_pq_key_preserves_inflight_escrows() {
    let x = setup();
    let id_old = open(&x);
    assert_eq!(x.c.escrow(&id_old).unwrap().pq_key_version, 1);

    let (sk2, pk2) = keygen(&x.env, 99);
    assert_eq!(x.c.rotate_pq_key(&pk2), 2);
    assert_eq!(x.c.pq_version(), 2);

    let id_new = open(&x);
    assert_eq!(x.c.escrow(&id_new).unwrap().pq_key_version, 2);

    let sig_old = att(&x, id_old, 200, true);
    assert_eq!(x.c.settle(&id_old, &h(&x.env, 2), &200, &true, &sig_old), State::Released);

    let bad_old_sig = att(&x, id_new, 200, true);
    assert!(x.c.try_settle(&id_new, &h(&x.env, 2), &200, &true, &bad_old_sig).is_err());

    let m2 = x.c.attestation_message(&id_new, &h(&x.env, 1), &h(&x.env, 2), &200, &true);
    let sig_new = sign(&x.env, &sk2, &m2);
    assert_eq!(x.c.settle(&id_new, &h(&x.env, 2), &200, &true, &sig_new), State::Released);
}

#[test]
fn audit15_sponsored_reclaim_restores_exact_sponsor_bucket() {
    let x = setup();
    let newcomer = Address::generate(&x.env);
    x.c.fund_promo(&x.admin, &x.prov, &10_000_000, &2);

    let id = x.c.lock_sponsored(&newcomer, &x.prov, &h(&x.env, 1), &20, &5_000_000, &1000);
    let mid = x.c.promo(&x.prov).unwrap();
    assert_eq!(mid.admin_pool, 5_000_000);
    assert_eq!(mid.admin_encumbered, 5_000_000);

    x.env.ledger().with_mut(|l| l.sequence_number += 21);
    x.c.reclaim(&id);

    let pr = x.c.promo(&x.prov).unwrap();
    assert_eq!(pr.admin_pool, 10_000_000);
    assert_eq!(pr.admin_encumbered, 0);
    assert_eq!(pr.pool, 10_000_000);
    assert_eq!(x.c.provider(&x.prov).unwrap().encumbered, 0);
    assert_eq!(x.c.provider(&x.prov).unwrap().sponsored_encumbered, 0);
}

#[test]
fn audit16_self_dealing_payer_equals_provider_rejected() {
    let x = setup();
    x.c.fund_promo(&x.prov, &x.prov, &10_000_000, &2);
    assert_eq!(
        x.c.try_lock(&x.prov, &x.prov, &h(&x.env, 1), &100, &5_000_000, &1000),
        Err(Ok(Error::BadParams))
    );
    assert_eq!(
        x.c.try_lock_sponsored(&x.prov, &x.prov, &h(&x.env, 1), &20, &5_000_000, &1000),
        Err(Ok(Error::BadParams))
    );
}

#[test]
fn audit17_settle_and_reclaim_allowed_while_provider_paused() {
    let x = setup();
    let id1 = open(&x);
    let id2 = open(&x);
    x.c.set_paused(&x.prov, &true);

    let sig1 = att(&x, id1, 9000, true);
    assert_eq!(x.c.settle(&id1, &h(&x.env, 2), &9000, &true, &sig1), State::Refunded);

    x.env.ledger().with_mut(|l| l.sequence_number += 101);
    x.c.reclaim(&id2);
    assert_eq!(x.c.provider(&x.prov).unwrap().encumbered, 0);
}

#[test]
fn audit18_register_provider_latency_cap_enforced() {
    let x = setup();
    assert_eq!(
        x.c.try_register_provider(&x.prov, &5_000_000, &60_001, &0),
        Err(Ok(Error::BadParams))
    );
}

#[test]
fn audit19_admin_promo_price_and_sla_cap_blocks_inflation_drain() {
    let x = setup();
    let sybil = Address::generate(&x.env);
    x.c.fund_promo(&x.admin, &x.prov, &20_000_000, &1);

    // Provider inflates price 4x -> blocked against admin_pool!
    x.c.register_provider(&x.prov, &20_000_000, &1000, &50_000_000);
    assert_eq!(
        x.c.try_lock_sponsored(&sybil, &x.prov, &h(&x.env, 1), &20, &20_000_000, &1000),
        Err(Ok(Error::PriceSlippage))
    );

    // Provider restores price but weakens SLA -> blocked against admin_pool!
    x.c.register_provider(&x.prov, &5_000_000, &10_000, &0);
    assert_eq!(
        x.c.try_lock_sponsored(&sybil, &x.prov, &h(&x.env, 1), &20, &5_000_000, &10_000),
        Err(Ok(Error::SlaSlippage))
    );
}

#[test]
fn audit20_admin_promo_per_wallet_locked_while_inflight() {
    let x = setup();
    let u1 = Address::generate(&x.env);
    x.c.fund_promo(&x.admin, &x.prov, &5_000_000, &1);

    // u1 locks the entire admin_pool so admin_pool == 0, but admin_encumbered == 5M
    let _id = x.c.lock_sponsored(&u1, &x.prov, &h(&x.env, 1), &20, &5_000_000, &1000);
    assert_eq!(x.c.promo(&x.prov).unwrap().admin_pool, 0);
    assert_eq!(x.c.promo(&x.prov).unwrap().admin_encumbered, 5_000_000);

    // Provider deposits 1 stroop trying to hijack per_wallet = u32::MAX -> blocked by admin_encumbered > 0
    let pr = x.c.fund_promo(&x.prov, &x.prov, &1, &u32::MAX);
    assert_eq!(pr.per_wallet, 1);
}

#[test]
fn audit21_sponsored_breach_restores_admin_principal_and_quota() {
    let x = setup();
    let newcomer = Address::generate(&x.env);
    x.c.fund_promo(&x.admin, &x.prov, &10_000_000, &1);

    let id = x.c.lock_sponsored(&newcomer, &x.prov, &h(&x.env, 1), &20, &5_000_000, &1000);
    assert_eq!(x.c.promo_used(&newcomer, &x.prov), 1);

    let sig = att(&x, id, 9000, true);
    assert_eq!(x.c.settle(&id, &h(&x.env, 2), &9000, &true, &sig), State::Refunded);

    // Admin's 5M principal returns to admin_pool; 10M slash goes to Treasury; newcomer's quota restored
    let pr = x.c.promo(&x.prov).unwrap();
    assert_eq!(pr.admin_pool, 10_000_000);
    assert_eq!(pr.admin_encumbered, 0);
    assert_eq!(x.c.treasury(), 10_000_000);
    assert_eq!(x.c.promo_used(&newcomer, &x.prov), 0);
}

#[test]
fn audit22_sponsored_encumbrance_cap_and_disable_toggle() {
    let x = setup();
    let u1 = Address::generate(&x.env);
    let u2 = Address::generate(&x.env);
    let u3 = Address::generate(&x.env);
    // Provider bond = 50M; 50% cap = 25M; each sponsored lock encumbers 10M -> max 2 concurrent
    x.c.fund_promo(&x.prov, &x.prov, &30_000_000, &1);
    let _id1 = x.c.lock_sponsored(&u1, &x.prov, &h(&x.env, 1), &20, &5_000_000, &1000);
    let _id2 = x.c.lock_sponsored(&u2, &x.prov, &h(&x.env, 1), &20, &5_000_000, &1000);
    assert_eq!(
        x.c.try_lock_sponsored(&u3, &x.prov, &h(&x.env, 1), &20, &5_000_000, &1000),
        Err(Ok(Error::BondTooLow))
    );
    // Paid call still succeeds because 30M bond remains unencumbered!
    assert!(x.c.try_lock(&x.payer, &x.prov, &h(&x.env, 1), &100, &5_000_000, &1000).is_ok());

    // Provider disables sponsored calls without halting paid calls
    x.c.set_sponsored_enabled(&x.prov, &false);
    assert_eq!(
        x.c.try_lock_sponsored(&u3, &x.prov, &h(&x.env, 1), &20, &5_000_000, &1000),
        Err(Ok(Error::SponsoredDisabled))
    );
}

#[test]
fn audit23_revoke_pq_key_blocks_compromised_settlement() {
    let x = setup();
    let id_open = open(&x);
    let (_, pk2) = keygen(&x.env, 77);
    assert_eq!(x.c.rotate_pq_key(&pk2), 2);
    x.c.revoke_pq_key(&1);
    assert!(!x.c.pq_key_active(&1));
    assert!(x.c.pq_key_active(&2));

    let sig_v1 = att(&x, id_open, 9000, true);
    assert_eq!(
        x.c.try_settle(&id_open, &h(&x.env, 2), &9000, &true, &sig_v1),
        Err(Ok(Error::PqKeyRevoked))
    );
    // Unwinds safely via reclaim after expiry
    x.env.ledger().with_mut(|l| l.sequence_number += 101);
    x.c.reclaim(&id_open);
    assert_eq!(x.c.claimable(&x.payer), 5_000_000);
}

#[test]
fn audit24_dynamic_min_timeout_for_60s_sla() {
    let x = setup();
    x.c.register_provider(&x.prov, &5_000_000, &60_000, &0);
    // 60_000ms -> 12 + ceil(60_000 / 4_000) = 27
    assert_eq!(
        x.c.try_lock(&x.payer, &x.prov, &h(&x.env, 1), &26, &5_000_000, &60_000),
        Err(Ok(Error::BadParams))
    );
    assert!(x.c.try_lock(&x.payer, &x.prov, &h(&x.env, 1), &27, &5_000_000, &60_000).is_ok());
}

#[test]
fn audit25_self_paused_allows_clean_exit_without_overriding_admin() {
    let x = setup();
    x.c.set_self_paused(&x.prov, &true);
    assert_eq!(
        x.c.try_lock(&x.payer, &x.prov, &h(&x.env, 1), &100, &5_000_000, &1000),
        Err(Ok(Error::Paused))
    );
    // Cleanly withdraw 100% of unencumbered bond
    assert_eq!(x.c.withdraw_bond(&x.prov, &50_000_000), 0);

    // If admin also pauses, self-unpause CANNOT re-enable provider
    x.c.top_up_bond(&x.prov, &10_000_000);
    x.c.set_paused(&x.prov, &true);
    x.c.set_self_paused(&x.prov, &false);
    assert_eq!(
        x.c.try_lock(&x.payer, &x.prov, &h(&x.env, 1), &100, &5_000_000, &1000),
        Err(Ok(Error::Paused))
    );
}

#[test]
fn audit26_two_step_admin_transfer() {
    let x = setup();
    let new_admin = Address::generate(&x.env);
    x.c.propose_admin(&new_admin);
    assert_eq!(x.c.accept_admin(), new_admin);
    let (_, pk2) = keygen(&x.env, 88);
    assert_eq!(x.c.rotate_pq_key(&pk2), 2);
}

#[test]
fn audit27_explicit_auth_verification() {
    let x = setup();

    // Admin-only kill-switch
    x.c.set_paused(&x.prov, &true);
    let auths = x.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, x.admin);
    assert_eq!(
        auths[0].1.function,
        AuthorizedFunction::Contract((
            x.c.address.clone(),
            Symbol::new(&x.env, "set_paused"),
            (x.prov.clone(), true).into_val(&x.env),
        ))
    );

    // Provider-only self_paused & sponsored toggle
    x.c.set_self_paused(&x.prov, &true);
    let auths2 = x.env.auths();
    assert_eq!(auths2.len(), 1);
    assert_eq!(auths2[0].0, x.prov);
    assert_eq!(
        auths2[0].1.function,
        AuthorizedFunction::Contract((
            x.c.address.clone(),
            Symbol::new(&x.env, "set_self_paused"),
            (x.prov.clone(), true).into_val(&x.env),
        ))
    );

    x.c.set_sponsored_enabled(&x.prov, &false);
    let auths3 = x.env.auths();
    assert_eq!(auths3.len(), 1);
    assert_eq!(auths3[0].0, x.prov);
    assert_eq!(
        auths3[0].1.function,
        AuthorizedFunction::Contract((
            x.c.address.clone(),
            Symbol::new(&x.env, "set_sponsored_enabled"),
            (x.prov.clone(), false).into_val(&x.env),
        ))
    );

    // Admin-only revoke_pq_key
    x.c.revoke_pq_key(&1);
    let auths4 = x.env.auths();
    assert_eq!(auths4.len(), 1);
    assert_eq!(auths4[0].0, x.admin);
    assert_eq!(
        auths4[0].1.function,
        AuthorizedFunction::Contract((
            x.c.address.clone(),
            Symbol::new(&x.env, "revoke_pq_key"),
            (1u32,).into_val(&x.env),
        ))
    );
}

// --- Sponsored Free-Trial Pool Tests ---

#[test]
fn promo_sponsored_call_happy_path_and_per_wallet_limit() {
    let x = setup();
    let newcomer = Address::generate(&x.env);
    x.c.fund_promo(&x.prov, &x.prov, &10_000_000, &1);

    let id = x.c.lock_sponsored(&newcomer, &x.prov, &h(&x.env, 1), &20, &5_000_000, &1000);
    assert_eq!(x.c.promo_used(&newcomer, &x.prov), 1);
    assert_eq!(x.c.promo(&x.prov).unwrap().pool, 5_000_000);

    assert_eq!(
        x.c.try_lock_sponsored(&newcomer, &x.prov, &h(&x.env, 1), &20, &5_000_000, &1000),
        Err(Ok(Error::PromoLimitReached))
    );

    let prov_before = x.tok.balance(&x.prov);
    let sig = att(&x, id, 250, true);
    assert_eq!(x.c.settle(&id, &h(&x.env, 2), &250, &true, &sig), State::Released);
    assert_eq!(x.tok.balance(&x.prov), prov_before + 5_000_000);
}

#[test]
fn promo_breach_routes_to_treasury_anti_sybil() {
    let x = setup();
    let newcomer = Address::generate(&x.env);
    x.c.fund_promo(&x.prov, &x.prov, &10_000_000, &1);

    let id = x.c.lock_sponsored(&newcomer, &x.prov, &h(&x.env, 1), &20, &5_000_000, &1000);
    assert_eq!(x.c.promo(&x.prov).unwrap().pool, 5_000_000);

    let sig = att(&x, id, 9000, true);
    assert_eq!(x.c.settle(&id, &h(&x.env, 2), &9000, &true, &sig), State::Refunded);

    assert_eq!(x.tok.balance(&newcomer), 0);
    assert_eq!(x.c.provider(&x.prov).unwrap().bond, 40_000_000);
    assert_eq!(x.c.provider(&x.prov).unwrap().encumbered, 0);
    assert_eq!(x.c.provider(&x.prov).unwrap().sponsored_encumbered, 0);
    assert_eq!(x.c.treasury(), 15_000_000);
    let pr = x.c.promo(&x.prov).unwrap();
    assert_eq!(pr.pool, 5_000_000);
    assert_eq!(pr.provider_pool, 5_000_000);
}

#[test]
fn promo_exhausted_blocks_calls() {
    let x = setup();
    let u1 = Address::generate(&x.env);
    let u2 = Address::generate(&x.env);
    x.c.fund_promo(&x.prov, &x.prov, &5_000_000, &1);
    assert!(x.c.try_lock_sponsored(&u1, &x.prov, &h(&x.env, 1), &20, &5_000_000, &1000).is_ok());
    assert_eq!(
        x.c.try_lock_sponsored(&u2, &x.prov, &h(&x.env, 1), &20, &5_000_000, &1000),
        Err(Ok(Error::PromoExhausted))
    );
}
