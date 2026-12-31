import { NextResponse } from "next/server";

/** Enforce `Content-Type: application/json` on mutating POST routes (blocks simple no-cors CSRF). */
export function requireJsonContentType(req: Request): NextResponse | null {
  const ct = (req.headers.get("content-type") || "").trim().toLowerCase();
  if (!ct.startsWith("application/json")) {
    return NextResponse.json(
      { error: "Content-Type must be application/json." },
      { status: 415 }
    );
  }
  return null;
}

/** Strict positive uint64 parser (rejects booleans, floats, objects, negatives, and > 2^64-1). */
export function parseStrictPositiveU64(raw: unknown): bigint | null {
  if (typeof raw === "boolean" || raw === null || raw === undefined || typeof raw === "object") {
    return null;
  }
  const s = String(raw).trim();
  if (!/^[1-9]\d{0,19}$/.test(s)) return null;
  const n = BigInt(s);
  if (n <= 0n || n > 0xffffffffffffffffn) return null;
  return n;
}

const buckets = new Map<string, number[]>();

/**
 * Lightweight sliding-window per-IP rate limiter (defense-in-depth for demo/API routes).
 * Pair with Vercel Firewall / Upstash Redis for globally synchronized multi-region limits.
 */
export function checkRateLimit(
  req: Request,
  scope: string,
  maxRequests: number,
  windowMs = 60_000
): NextResponse | null {
  const now = Date.now();
  const fwd = (req.headers.get("x-forwarded-for") || "").split(",")[0]?.trim();
  const ip = fwd || req.headers.get("x-real-ip")?.trim() || "local";
  const key = `${scope}:${ip}`;

  // Prune map opportunistically to bound memory
  if (buckets.size > 1000) {
    for (const [k, ts] of buckets.entries()) {
      const fresh = ts.filter((t) => now - t < windowMs);
      if (fresh.length === 0) buckets.delete(k);
      else buckets.set(k, fresh);
    }
  }

  const hits = (buckets.get(key) || []).filter((t) => now - t < windowMs);
  if (hits.length >= maxRequests) {
    const retryAfterSec = Math.max(1, Math.ceil((windowMs - (now - hits[0])) / 1000));
    return NextResponse.json(
      { error: `Rate limit exceeded for ${scope}. Retry in ${retryAfterSec}s.` },
      { status: 429, headers: { "Retry-After": String(retryAfterSec) } }
    );
  }
  hits.push(now);
  buckets.set(key, hits);
  return null;
}
