import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { Address, hash } from "@stellar/stellar-sdk";
import { CONTRACT_ID, NETWORK_PASSPHRASE } from "./chain";

export const PQ_CONTEXT = new TextEncoder().encode("orbit-v2");

export const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
export const unhex = (h: string) => new Uint8Array(Buffer.from(h, "hex"));
export const sha256 = (data: string | Uint8Array) =>
  new Uint8Array(hash(typeof data === "string" ? Buffer.from(data) : Buffer.from(data)));

export function pqKeypair() {
  const seed = process.env.ORBIT_PQ_SEED_HEX;
  if (!seed || seed.length !== 64) throw new Error("ORBIT_PQ_SEED_HEX missing (64 hex chars)");
  return ml_dsa44.keygen(unhex(seed));
}

/** Byte-exact mirror of `attestation()` in contracts/orbit-escrow/src/lib.rs (v2: binds contract address). */
export function attestationMessage(p: {
  id: bigint;
  requestHash: Uint8Array;
  responseHash: Uint8Array;
  latencyMs: number;
  ok: boolean;
  contractId?: string;
}): Uint8Array {
  const cid = p.contractId || CONTRACT_ID;
  const addrXdr = new Uint8Array(new Address(cid).toScVal().toXDR());
  const out = new Uint8Array(6 + 32 + addrXdr.length + 8 + 32 + 32 + 4 + 1);
  const v = new DataView(out.buffer);
  let off = 0;
  out.set(new TextEncoder().encode("ORBIT2"), off); off += 6;
  out.set(sha256(NETWORK_PASSPHRASE), off); off += 32;
  out.set(addrXdr, off); off += addrXdr.length;
  v.setBigUint64(off, p.id, false); off += 8;
  out.set(p.requestHash, off); off += 32;
  out.set(p.responseHash, off); off += 32;
  v.setUint32(off, p.latencyMs >>> 0, false); off += 4;
  out[off] = p.ok ? 1 : 0;
  return out;
}

export function signAttestation(msg: Uint8Array): Uint8Array {
  return ml_dsa44.sign(msg, pqKeypair().secretKey, { context: PQ_CONTEXT });
}
