import crypto from "node:crypto";
import { CONTRACT_ID } from "@/lib/chain";

export interface PrepareTokenPayload {
  requestHashHex: string;
  payer: string;
  provider: string;
  sponsored: boolean;
  maxPrice: string;
  maxLatencyMs: number;
  exp: number;
}

function deriveHmacKey(): Buffer {
  const base = process.env.ORBIT_PREPARE_SECRET || process.env.ORBIT_PQ_SEED_HEX || "";
  if (!base) throw new Error("Missing server HMAC secret for prepare-lock binding.");
  return crypto.createHash("sha256").update(`orbit-prepare-v2.3:${CONTRACT_ID}:${base}`, "utf8").digest();
}

export function signPrepareToken(payload: Omit<PrepareTokenPayload, "exp">, ttlSec = 300): string {
  const full: PrepareTokenPayload = { ...payload, exp: Math.floor(Date.now() / 1000) + ttlSec };
  const body = Buffer.from(JSON.stringify(full), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", deriveHmacKey()).update(body, "utf8").digest("base64url");
  return `${body}.${sig}`;
}

export function verifyPrepareToken(token: string): PrepareTokenPayload {
  const parts = String(token || "").split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error("Malformed prepareToken.");
  }
  const [body, sig] = parts;
  const expected = crypto.createHmac("sha256", deriveHmacKey()).update(body, "utf8").digest("base64url");
  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new Error("Invalid prepareToken signature.");
  }
  const decoded = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as PrepareTokenPayload;
  if (!decoded || typeof decoded.exp !== "number" || decoded.exp < Math.floor(Date.now() / 1000)) {
    throw new Error("prepareToken has expired. Re-prepare the transaction.");
  }
  return decoded;
}
