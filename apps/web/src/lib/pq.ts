import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { hash } from "@stellar/stellar-sdk";
import { NETWORK_PASSPHRASE } from "./chain";

export const PQ_CONTEXT = new TextEncoder().encode("orbit-v1");

export const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
export const unhex = (h: string) => new Uint8Array(Buffer.from(h, "hex"));
export const sha256 = (data: string | Uint8Array) =>
  new Uint8Array(hash(typeof data === "string" ? Buffer.from(data) : Buffer.from(data)));

export function pqKeypair() {
  const seed = process.env.ORBIT_PQ_SEED_HEX;
  if (!seed || seed.length !== 64) throw new Error("ORBIT_PQ_SEED_HEX missing (64 hex chars)");
  return ml_dsa44.keygen(unhex(seed));
}

/** Byte-exact mirror of `attestation()` in contracts/orbit-escrow/src/lib.rs */
export function attestationMessage(p: {
  id: bigint;
  requestHash: Uint8Array;
  responseHash: Uint8Array;
  latencyMs: number;
  ok: boolean;
}): Uint8Array {
  const out = new Uint8Array(6 + 32 + 8 + 32 + 32 + 4 + 1);
  const v = new DataView(out.buffer);
  out.set(new TextEncoder().encode("ORBIT1"), 0);
  out.set(sha256(NETWORK_PASSPHRASE), 6);
  v.setBigUint64(38, p.id, false);
  out.set(p.requestHash, 46);
  out.set(p.responseHash, 78);
  v.setUint32(110, p.latencyMs >>> 0, false);
  out[114] = p.ok ? 1 : 0;
  return out;
}

export function signAttestation(msg: Uint8Array): Uint8Array {
  return ml_dsa44.sign(msg, pqKeypair().secretKey, { context: PQ_CONTEXT });
}
