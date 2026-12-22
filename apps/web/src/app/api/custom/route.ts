import dns from "node:dns/promises";
import net from "node:net";
import { NextResponse } from "next/server";
import { Keypair } from "@stellar/stellar-sdk";
import { explorerTx, invoke, ledgerNow, read, sc, xlmBalance } from "@/lib/chain";
import { attestationMessage, hex, sha256, signAttestation } from "@/lib/pq";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAX_BYTES = 256 * 1024;
const BLOCKED_HOST_SUFFIXES = [".local", ".internal", ".localhost", ".arpa", ".home"];

function isPrivateIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const p = ip.split(".").map(Number);
    if (p[0] === 0 || p[0] === 10 || p[0] === 127) return true;
    if (p[0] === 169 && p[1] === 254) return true;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true;
    if (p[0] >= 224) return true;
    return false;
  }
  const low = ip.toLowerCase();
  return (
    low === "::" ||
    low === "::1" ||
    low.startsWith("fc") ||
    low.startsWith("fd") ||
    low.startsWith("fe80:") ||
    low.startsWith("::ffff:127.") ||
    low.startsWith("::ffff:10.") ||
    low.startsWith("::ffff:192.168.") ||
    low.startsWith("::ffff:169.254.")
  );
}

async function assertSafeHttpsUrl(raw: string): Promise<URL> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("Invalid URL format");
  }
  if (u.protocol !== "https:") throw new Error("Only https:// URLs are allowed");
  if (u.username || u.password) throw new Error("Credentials in URL are not allowed");
  const host = u.hostname.toLowerCase();
  if (host === "localhost" || BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new Error("Local/internal hostnames are blocked (SSRF protection)");
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error("Private IP addresses are blocked (SSRF protection)");
    return u;
  }
  const addrs = await dns.lookup(host, { all: true });
  if (!addrs.length) throw new Error("Could not resolve hostname");
  for (const a of addrs) {
    if (isPrivateIp(a.address)) {
      throw new Error(`Resolved IP ${a.address} is private (SSRF protection)`);
    }
  }
  return u;
}

function getDotField(obj: Record<string, unknown>, path: string): unknown {
  let cur: unknown = obj;
  for (const part of path.split(".")) {
    if (cur === null || typeof cur !== "object" || !(part in (cur as Record<string, unknown>))) {
      return undefined;
    }
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

export async function POST(req: Request) {
  const body = await req.json().catch(() => ({}));
  const rawUrl = typeof body.url === "string" ? body.url.trim() : "";
  const requiredFields: string[] = Array.isArray(body.requiredFields)
    ? body.requiredFields.map((x: unknown) => String(x).trim()).filter(Boolean).slice(0, 10)
    : typeof body.requiredFields === "string"
      ? body.requiredFields.split(",").map((x: string) => x.trim()).filter(Boolean).slice(0, 10)
      : [];

  let target: URL;
  try {
    target = await assertSafeHttpsUrl(rawUrl);
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message, ssrfBlocked: true }, { status: 400 });
  }

  const secret = process.env.ORBIT_AGENT_SECRET;
  const provider = process.env.NEXT_PUBLIC_ORACLE_PROVIDER;
  if (!secret || !provider) return NextResponse.json({ error: "server not configured" }, { status: 500 });
  const agent = Keypair.fromSecret(secret);
  const steps: { step: string; tx?: string; url?: string; detail?: string }[] = [];

  try {
    const before = await xlmBalance(agent.publicKey());
    const requestHash = sha256(JSON.stringify({ url: target.toString(), requiredFields, ts: Date.now() }));

    // 1. Lock on-chain with v2 max_price slippage guard
    const lock = await invoke(agent, "lock", [
      sc.addr(agent.publicKey()),
      sc.addr(provider),
      sc.bytes(requestHash),
      sc.u32(120),
      sc.i128(5_000_000),
    ]);
    const id = BigInt(lock.value as bigint);
    steps.push({ step: `Escrow #${id} locked (Custom API)`, tx: lock.hash, url: explorerTx(lock.hash) });

    // 2. Call the custom HTTPS JSON endpoint (no redirects, 4.5s timeout, 256 KB cap)
    const t0 = performance.now();
    let ok = true;
    let note = "HTTP 200 · JSON object · all required fields present";
    let httpStatus = 0;
    let parsed: Record<string, unknown> | null = null;
    const fieldResults: { field: string; found: boolean; preview?: string }[] = [];

    try {
      const res = await fetch(target.toString(), {
        headers: { Accept: "application/json", "User-Agent": "orbit-escrow-gateway/0.2" },
        redirect: "error",
        signal: AbortSignal.timeout(4500),
        cache: "no-store",
      });
      httpStatus = res.status;
      const text = (await res.text()).slice(0, MAX_BYTES);
      if (!res.ok) {
        ok = false;
        note = `Upstream returned HTTP ${res.status}`;
      } else {
        const json = JSON.parse(text);
        if (!json || typeof json !== "object" || Array.isArray(json)) {
          ok = false;
          note = "Response is not a top-level JSON object";
        } else {
          parsed = json as Record<string, unknown>;
          for (const f of requiredFields) {
            const val = getDotField(parsed, f);
            const found = val !== undefined && val !== null;
            fieldResults.push({
              field: f,
              found,
              preview: found ? String(typeof val === "object" ? JSON.stringify(val) : val).slice(0, 60) : undefined,
            });
            if (!found) ok = false;
          }
          if (!ok) {
            const missing = fieldResults.filter((x) => !x.found).map((x) => x.field);
            note = `Missing required field(s): ${missing.join(", ")}`;
          }
        }
      }
    } catch (e) {
      ok = false;
      note = `Fetch/parse failed: ${(e as Error).message.slice(0, 120)}`;
    }

    const latencyMs = Math.round(performance.now() - t0);
    const responsePayload = { url: target.toString(), httpStatus, ok, note, fieldResults };
    const responseHash = sha256(JSON.stringify(responsePayload));
    steps.push({ step: "Custom API verified", detail: `${latencyMs} ms · ${note}` });

    // 3. Sign ORBIT2 contract-bound ML-DSA-44 attestation
    const msg = attestationMessage({ id, requestHash, responseHash, latencyMs, ok });
    const sig = signAttestation(msg);
    steps.push({ step: `ML-DSA-44 signature (${sig.length} B)`, detail: hex(sig).slice(0, 48) + "…" });

    // 4. Settle on-chain
    const st = await invoke(agent, "settle", [
      sc.u64(id),
      sc.bytes(responseHash),
      sc.u32(latencyMs),
      sc.bool(ok),
      sc.bytes(sig),
    ]);
    const state = ["Open", "Released", "Refunded", "Reclaimed"][Number(st.value)] ?? String(st.value);
    steps.push({ step: `Settled on-chain → ${state}`, tx: st.hash, url: explorerTx(st.hash) });

    const after = await xlmBalance(agent.publicKey());
    const prov = await read("provider", [sc.addr(provider)]);

    return NextResponse.json({
      escrowId: id.toString(),
      provider: "custom",
      fault: ok ? "none" : "custom-check-failed",
      ok,
      latencyMs,
      state,
      rejected: false,
      lockTx: lock.hash,
      settleTx: st.hash,
      steps,
      data: {
        unit: target.host,
        median: null,
        spread: null,
        readings: fieldResults.length
          ? fieldResults.map((f) => ({ source: f.field, value: null, error: f.found ? f.preview : "MISSING" }))
          : [{ source: target.host, value: null, error: note }],
      },
      customPreview: parsed ? JSON.stringify(parsed, null, 2).slice(0, 600) : null,
      agentDeltaStroops: (after - before).toString(),
      providerStats: JSON.parse(JSON.stringify(prov, (_, x) => (typeof x === "bigint" ? x.toString() : x))),
      ledger: await ledgerNow(),
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message, steps }, { status: 500 });
  }
}
