import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { Address, hash } from "@stellar/stellar-sdk";
import { CONTRACT_ID, NETWORK_PASSPHRASE } from "./chain";

export const PQ_CONTEXT = new TextEncoder().encode("orbit-v2");
const HEX32_RE = /^[0-9a-fA-F]{64}$/;
const MAX_U64 = 0xffffffffffffffffn;

export const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
export const isValidHex32 = (h: string) => HEX32_RE.test(String(h || ""));

export const unhex = (h: string) => {
  if (typeof h !== "string" || h.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(h)) {
    throw new Error("Invalid hex string");
  }
  return new Uint8Array(Buffer.from(h, "hex"));
};

export const unhex32 = (h: string): Uint8Array => {
  if (!isValidHex32(h)) throw new Error("Expected 64-character hex string (32 bytes)");
  return new Uint8Array(Buffer.from(h, "hex"));
};

export const sha256 = (data: string | Uint8Array) =>
  new Uint8Array(hash(typeof data === "string" ? Buffer.from(data) : Buffer.from(data)));

let cachedSeed = "";
let cachedKeypair: ReturnType<typeof ml_dsa44.keygen> | null = null;
let cachedFingerprint = "";

/** Memoized ML-DSA-44 keypair derivation (avoids repeated keygen on read-only endpoints). */
export function pqKeypair() {
  const seed = process.env.ORBIT_PQ_SEED_HEX;
  if (!seed || !isValidHex32(seed)) throw new Error("ORBIT_PQ_SEED_HEX missing or invalid (64 hex chars)");
  if (cachedKeypair && cachedSeed === seed) return cachedKeypair;
  cachedKeypair = ml_dsa44.keygen(unhex32(seed));
  cachedSeed = seed;
  cachedFingerprint = hex(sha256(cachedKeypair.publicKey)).slice(0, 32);
  return cachedKeypair;
}

/** True SHA-256 fingerprint prefix (first 16 bytes / 32 hex chars) of the 1,312-byte ML-DSA-44 public key. */
export function pqPublicKeyFingerprint(): string {
  pqKeypair();
  return cachedFingerprint;
}

/** Byte-exact mirror of `attestation()` in contracts/orbit-escrow/src/lib.rs (v2.2: binds contract address). */
export function attestationMessage(p: {
  id: bigint;
  requestHash: Uint8Array;
  responseHash: Uint8Array;
  latencyMs: number;
  ok: boolean;
  contractId?: string;
}): Uint8Array {
  if (p.id < 0n || p.id > MAX_U64) {
    throw new Error(`escrow id out of u64 range: ${p.id}`);
  }
  if (!Number.isInteger(p.latencyMs) || p.latencyMs < 0 || p.latencyMs > 0xffffffff) {
    throw new Error(`latencyMs must be a uint32 integer (got ${p.latencyMs})`);
  }
  if (p.requestHash.length !== 32) {
    throw new Error(`requestHash must be 32 bytes (got ${p.requestHash.length})`);
  }
  if (p.responseHash.length !== 32) {
    throw new Error(`responseHash must be 32 bytes (got ${p.responseHash.length})`);
  }
  const cid = p.contractId || CONTRACT_ID;
  if (!cid || !cid.startsWith("C")) {
    throw new Error(`contractId must be a valid Soroban C... address (got ${cid || "empty"})`);
  }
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
  v.setUint32(off, p.latencyMs, false); off += 4;
  out[off] = p.ok ? 1 : 0;
  return out;
}

export function signAttestation(msg: Uint8Array): Uint8Array {
  return ml_dsa44.sign(msg, pqKeypair().secretKey, { context: PQ_CONTEXT });
}
