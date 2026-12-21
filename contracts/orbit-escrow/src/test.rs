use super::*;
use ml_dsa::{MlDsa44, SigningKey};
use soroban_sdk::testutils::{Address as _, Ledger};

const CTX: &[u8] = b"orbit-v1";

struct Ctx {
    env: Env,
    c: OrbitEscrowClient<'static>,
    tok: token::Client<'static>,
    sk: SigningKey<MlDsa44>,
    payer: Address,
    prov: Address,
}

fn keygen(env: &Env, seed: u8) -> (SigningKey<MlDsa44>, BytesN<1312>) {
    let sk = SigningKey::<MlDsa44>::from_seed(&[seed; 32].into());
    let pk: [u8; 1312] = sk.expanded_key().verifying_key().encode().as_slice().try_into().unwrap();
    (sk, BytesN::from_array(env, &pk))
}

fn sign(env: &Env, sk: &SigningKey<MlDsa44>, msg: &Bytes) -> BytesN<2420> {
    let mut buf = [0u8; 256];
    let n = msg.len() as usize;
    msg.copy_into_slice(&mut buf[..n]);
    let sig = sk.expanded_key().sign_deterministic(&buf[..n], CTX).unwrap();
    let a: [u8; 2420] = sig.encode().as_slice().try_into().unwrap();
    BytesN::from_array(env, &a)
}

fn setup() -> Ctx {
    let env = Env::default();
    env.mock_all_auths();
    let id = env.register(OrbitEscrow, ());
    let c = OrbitEscrowClient::new(&env, &id);
    let sac = env.register_stellar_asset_contract_v2(Address::generate(&env)).address();
    let tok = token::Client::new(&env, &sac);
    let mint = token::StellarAssetClient::new(&env, &sac);
    let (sk, pk) = keygen(&env, 42);
    let payer = Address::generate(&env);
    let prov = Address::generate(&env);
    mint.mint(&payer, &1_000_000_000);
    mint.mint(&prov, &1_000_000_000);
    c.init(&Address::generate(&env), &sac, &pk);
    c.register_provider(&prov, &5_000_000, &1000, &50_000_000);
    Ctx { env, c, tok, sk, payer, prov }
}

fn h(env: &Env, b: u8) -> BytesN<32> {
    BytesN::from_array(env, &[b; 32])
}

fn open(x: &Ctx) -> u64 {
    x.c.lock(&x.payer, &x.prov, &h(&x.env, 1), &100)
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
    let sig = att(&x, id, 300, true);
    assert_eq!(x.c.settle(&id, &h(&x.env, 2), &300, &true, &sig), State::Released);
    assert_eq!(x.tok.balance(&x.prov), before + 5_000_000);
    assert_eq!(x.c.provider(&x.prov).unwrap().served, 1);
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
    // provider claims a different latency than the one the verifier signed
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
    assert!(x.c.try_lock(&x.payer, &x.prov, &h(&x.env, 1), &100).is_err());
}

#[test]
fn kill_switch_pauses_provider() {
    let x = setup();
    x.c.set_paused(&x.prov, &true);
    assert!(x.c.try_lock(&x.payer, &x.prov, &h(&x.env, 1), &100).is_err());
    x.c.set_paused(&x.prov, &false);
    assert!(x.c.try_lock(&x.payer, &x.prov, &h(&x.env, 1), &100).is_ok());
}

#[test]
fn bond_must_cover_two_calls() {
    let x = setup();
    let p2 = Address::generate(&x.env);
    assert!(x.c.try_register_provider(&p2, &5_000_000, &1000, &1_000_000).is_err());
}

#[test]
fn init_only_once() {
    let x = setup();
    let (_, pk) = keygen(&x.env, 1);
    let r = x.c.try_init(&Address::generate(&x.env), &x.tok.address, &pk);
    assert!(r.is_err());
}
