use super::*;
use ml_dsa::{MlDsa44, SigningKey};
use soroban_sdk::testutils::{Address as _, Ledger};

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
fn sla_breach_refunds_and_slashes_bond() {
    let x = setup();
    let pay_before = x.tok.balance(&x.payer);
    let id = open(&x);
    let sig = att(&x, id, 9000, true);
    assert_eq!(x.c.settle(&id, &h(&x.env, 2), &9000, &true, &sig), State::Refunded);
    assert_eq!(x.tok.balance(&x.payer), pay_before + 10_000_000);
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
    assert_eq!(x.c.budget(&x.payer), 0);
}

// --- Security Audit v2, v2.1 & v2.2 Adversarial Tests ---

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

    x.c.register_provider(&x.prov, &20_000_000, &1000, &0);
    assert_eq!(
        x.c.try_lock_sponsored(&newcomer, &x.prov, &h(&x.env, 1), &100, &5_000_000, &1000),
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
fn audit11_withdraw_promo_blocks_admin_theft_and_slashed_recovery() {
    let x = setup();
    let newcomer = Address::generate(&x.env);
    // Admin deposits 10M, provider deposits 10M -> completely isolated buckets
    x.c.fund_promo(&x.admin, &x.prov, &10_000_000, &2);
    x.c.fund_promo(&x.prov, &x.prov, &10_000_000, &2);

    // Provider CANNOT withdraw admin's 10M
    assert_eq!(
        x.c.try_withdraw_promo(&x.prov, &x.prov, &11_000_000),
        Err(Ok(Error::BadParams))
    );
    // Admin CANNOT withdraw provider's 10M
    assert_eq!(
        x.c.try_withdraw_promo(&x.admin, &x.prov, &11_000_000),
        Err(Ok(Error::BadParams))
    );

    // Sponsored call draws 5M from provider_pool (leaving provider_pool = 5M)
    let id = x.c.lock_sponsored(&newcomer, &x.prov, &h(&x.env, 1), &100, &5_000_000, &1000);
    // Provider breaches SLA -> 10M slashed from bond + 5M call = 15M goes into non-withdrawable slashed_pool
    let sig = att(&x, id, 9000, true);
    assert_eq!(x.c.settle(&id, &h(&x.env, 2), &9000, &true, &sig), State::Refunded);

    let pr = x.c.promo(&x.prov).unwrap();
    assert_eq!(pr.provider_pool, 5_000_000);
    assert_eq!(pr.admin_pool, 10_000_000);
    assert_eq!(pr.slashed_pool, 15_000_000);
    assert_eq!(pr.pool, 30_000_000);

    // Breaching provider CANNOT recover 1 stroop of slashed_pool
    assert_eq!(
        x.c.try_withdraw_promo(&x.prov, &x.prov, &5_000_001),
        Err(Ok(Error::BadParams))
    );
    // Admin ALSO cannot withdraw slashed_pool
    assert_eq!(
        x.c.try_withdraw_promo(&x.admin, &x.prov, &10_000_001),
        Err(Ok(Error::BadParams))
    );
    // Each sponsor can withdraw strictly their own untouched deposit
    x.c.withdraw_promo(&x.prov, &x.prov, &5_000_000);
    x.c.withdraw_promo(&x.admin, &x.prov, &10_000_000);
    let after = x.c.promo(&x.prov).unwrap();
    assert_eq!(after.pool, 15_000_000);
    assert_eq!(after.slashed_pool, 15_000_000);
}

#[test]
fn audit12_prelock_sla_frontrun_rejected_by_max_latency() {
    let x = setup();
    let newcomer = Address::generate(&x.env);
    x.c.fund_promo(&x.prov, &x.prov, &10_000_000, &2);

    // Malicious provider weakens SLA from 1000 ms to 30,000 ms right before lock
    x.c.register_provider(&x.prov, &5_000_000, &30_000, &0);

    assert_eq!(
        x.c.try_lock(&x.payer, &x.prov, &h(&x.env, 1), &100, &5_000_000, &1000),
        Err(Ok(Error::SlaSlippage))
    );
    assert_eq!(
        x.c.try_lock_sponsored(&newcomer, &x.prov, &h(&x.env, 1), &100, &5_000_000, &1000),
        Err(Ok(Error::SlaSlippage))
    );
}

#[test]
fn audit13_timeout_bounds_enforced_min_and_max() {
    let x = setup();
    let newcomer = Address::generate(&x.env);
    x.c.fund_promo(&x.prov, &x.prov, &10_000_000, &2);

    // Too short (< 12 ledgers) blocked on lock & lock_sponsored
    assert_eq!(
        x.c.try_lock(&x.payer, &x.prov, &h(&x.env, 1), &1, &5_000_000, &1000),
        Err(Ok(Error::BadParams))
    );
    assert_eq!(
        x.c.try_lock_sponsored(&newcomer, &x.prov, &h(&x.env, 1), &11, &5_000_000, &1000),
        Err(Ok(Error::BadParams))
    );
    // Too long (> 360 ledgers) blocked on lock & lock_sponsored
    assert_eq!(
        x.c.try_lock(&x.payer, &x.prov, &h(&x.env, 1), &361, &5_000_000, &1000),
        Err(Ok(Error::BadParams))
    );
    assert_eq!(
        x.c.try_lock_sponsored(&newcomer, &x.prov, &h(&x.env, 1), &17_280, &5_000_000, &1000),
        Err(Ok(Error::BadParams))
    );
    // Boundaries 12 and 360 succeed
    assert!(x.c.try_lock(&x.payer, &x.prov, &h(&x.env, 1), &12, &5_000_000, &1000).is_ok());
    assert!(x.c.try_lock_sponsored(&newcomer, &x.prov, &h(&x.env, 1), &360, &5_000_000, &1000).is_ok());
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

    // In-flight escrow #1 still settles cleanly with v1 key
    let sig_old = att(&x, id_old, 200, true);
    assert_eq!(x.c.settle(&id_old, &h(&x.env, 2), &200, &true, &sig_old), State::Released);

    // New escrow #2 rejects v1 key and settles cleanly with v2 key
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
    assert_eq!(x.c.promo(&x.prov).unwrap().admin_pool, 5_000_000);

    x.env.ledger().with_mut(|l| l.sequence_number += 21);
    x.c.reclaim(&id);

    let pr = x.c.promo(&x.prov).unwrap();
    assert_eq!(pr.admin_pool, 10_000_000);
    assert_eq!(pr.pool, 10_000_000);
    assert_eq!(x.c.provider(&x.prov).unwrap().encumbered, 0);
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
        x.c.try_lock_sponsored(&x.prov, &x.prov, &h(&x.env, 1), &100, &5_000_000, &1000),
        Err(Ok(Error::BadParams))
    );
}

#[test]
fn audit17_settle_and_reclaim_allowed_while_provider_paused() {
    let x = setup();
    let id1 = open(&x);
    let id2 = open(&x);
    x.c.set_paused(&x.prov, &true);

    // Existing open escrows can still settle (including slashing) and reclaim while paused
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

// --- Sponsored Free-Trial Pool Tests ---

#[test]
fn promo_sponsored_call_happy_path_and_per_wallet_limit() {
    let x = setup();
    let newcomer = Address::generate(&x.env);
    x.c.fund_promo(&x.prov, &x.prov, &10_000_000, &1);

    let id = x.c.lock_sponsored(&newcomer, &x.prov, &h(&x.env, 1), &100, &5_000_000, &1000);
    assert_eq!(x.c.promo_used(&newcomer, &x.prov), 1);
    assert_eq!(x.c.promo(&x.prov).unwrap().pool, 5_000_000);

    assert_eq!(
        x.c.try_lock_sponsored(&newcomer, &x.prov, &h(&x.env, 1), &100, &5_000_000, &1000),
        Err(Ok(Error::PromoLimitReached))
    );

    let prov_before = x.tok.balance(&x.prov);
    let sig = att(&x, id, 250, true);
    assert_eq!(x.c.settle(&id, &h(&x.env, 2), &250, &true, &sig), State::Released);
    assert_eq!(x.tok.balance(&x.prov), prov_before + 5_000_000);
}

#[test]
fn promo_breach_replenishes_pool_anti_sybil() {
    let x = setup();
    let newcomer = Address::generate(&x.env);
    x.c.fund_promo(&x.prov, &x.prov, &10_000_000, &1);

    let id = x.c.lock_sponsored(&newcomer, &x.prov, &h(&x.env, 1), &100, &5_000_000, &1000);
    assert_eq!(x.c.promo(&x.prov).unwrap().pool, 5_000_000);

    let sig = att(&x, id, 9000, true);
    assert_eq!(x.c.settle(&id, &h(&x.env, 2), &9000, &true, &sig), State::Refunded);

    assert_eq!(x.tok.balance(&newcomer), 0);
    assert_eq!(x.c.provider(&x.prov).unwrap().bond, 40_000_000);
    assert_eq!(x.c.provider(&x.prov).unwrap().encumbered, 0);
    let pr = x.c.promo(&x.prov).unwrap();
    assert_eq!(pr.pool, 20_000_000);
    assert_eq!(pr.slashed_pool, 15_000_000);
    assert_eq!(pr.provider_pool, 5_000_000);
}

#[test]
fn promo_exhausted_blocks_calls() {
    let x = setup();
    let u1 = Address::generate(&x.env);
    let u2 = Address::generate(&x.env);
    x.c.fund_promo(&x.prov, &x.prov, &5_000_000, &1);
    assert!(x.c.try_lock_sponsored(&u1, &x.prov, &h(&x.env, 1), &100, &5_000_000, &1000).is_ok());
    assert_eq!(
        x.c.try_lock_sponsored(&u2, &x.prov, &h(&x.env, 1), &100, &5_000_000, &1000),
        Err(Ok(Error::PromoExhausted))
    );
}
