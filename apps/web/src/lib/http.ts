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

/** Extract client IP safely: prefer platform-trusted `x-vercel-forwarded-for`, `x-real-ip`, or rightmost XFF hop. */
export function extractClientIp(req: Request): string {
  const vercelFwd = (req.headers.get("x-vercel-forwarded-for") || "").split(",")[0]?.trim();
  if (vercelFwd) return vercelFwd;
  const realIp = (req.headers.get("x-real-ip") || "").trim();
  if (realIp) return realIp;
  const xffParts = (req.headers.get("x-forwarded-for") || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (xffParts.length > 0) return xffParts[xffParts.length - 1];
  return "local";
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
  windowMs = 60_000,
  extraHeaders?: Record<string, string>
): NextResponse | null {
  const now = Date.now();
  const ip = extractClientIp(req);
  const key = `${scope}:${ip}`;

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
      { status: 429, headers: { "Retry-After": String(retryAfterSec), ...(extraHeaders || {}) } }
    );
  }
  hits.push(now);
  buckets.set(key, hits);
  return null;
}

/** Read and parse a JSON request body capped at `maxBytes` (default 64 KB). */
export async function parseJsonBody(req: Request, maxBytes = 64 * 1024): Promise<Record<string, unknown>> {
  const text = await req.text().catch(() => "");
  if (!text || Buffer.byteLength(text, "utf8") > maxBytes) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
