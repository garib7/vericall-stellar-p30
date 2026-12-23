import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { Keypair } from "@stellar/stellar-sdk";
import { explainContractError, explorerTx, invoke, ledgerNow, read, sc, xlmBalance } from "@/lib/chain";
import { attestationMessage, hex, sha256, signAttestation } from "@/lib/pq";
import { DEFAULT_MAX_BYTES, assertSafeHttpsUrl, getDotField, readTextWithLimit } from "@/lib/ssrf";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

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
    ({ url: target } = await assertSafeHttpsUrl(rawUrl));
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message, ssrfBlocked: true }, { status: 400 });
  }

  const secret = process.env.ORBIT_AGENT_SECRET;
  // CRIT-03: dedicated sandbox provider so custom API tests NEVER slash BTC Oracle's bond/reputation
  const provider = process.env.NEXT_PUBLIC_CUSTOM_PROVIDER || process.env.NEXT_PUBLIC_ORACLE_PROVIDER;
  const maxPrice = process.env.NEXT_PUBLIC_CUSTOM_PROVIDER ? 2_500_000 : 5_000_000;
  if (!secret || !provider) return NextResponse.json({ error: "server not configured" }, { status: 500 });
  const agent = Keypair.fromSecret(secret);
  const steps: { step: string; tx?: string; url?: string; detail?: string }[] = [];

  try {
    const before = await xlmBalance(agent.publicKey());
    const nonce = crypto.randomBytes(16).toString("hex");
    const requestHash = sha256(JSON.stringify({ url: target.toString(), requiredFields, ts: Date.now(), nonce }));

    // 1. Lock on-chain with v2.1 max_price slippage guard + bond encumbrance + SLA snapshot
    const lock = await invoke(agent, "lock", [
      sc.addr(agent.publicKey()),
      sc.addr(provider),
      sc.bytes(requestHash),
      sc.u32(120),
      sc.i128(maxPrice),
    ]);
    const id = BigInt(lock.value as bigint);
    steps.push({ step: `Escrow #${id} locked (Custom API sandbox)`, tx: lock.hash, url: explorerTx(lock.hash) });

    // 2. Re-validate DNS right before fetching (reduces DNS-rebinding TOCTOU window after lock TX)
    await assertSafeHttpsUrl(target.toString());

    // 3. Call the custom HTTPS JSON endpoint (no redirects, 4.5s timeout, streamed 256 KB limit)
    const t0 = performance.now();
    let ok = true;
    let note = "HTTP 200 · JSON object · all required fields present";
    let httpStatus = 0;
    let parsed: Record<string, unknown> | null = null;
    const fieldResults: { field: string; found: boolean; preview?: string }[] = [];

    try {
      const res = await fetch(target.toString(), {
        headers: { Accept: "application/json", "User-Agent": "orbit-escrow-gateway/0.2.1" },
        redirect: "error",
        signal: AbortSignal.timeout(4500),
        cache: "no-store",
      });
      httpStatus = res.status;
      if (!res.ok) {
        ok = false;
        note = `Upstream returned HTTP ${res.status}`;
      } else {
        const text = await readTextWithLimit(res, DEFAULT_MAX_BYTES);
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

    // 4. Sign ORBIT2 contract-bound ML-DSA-44 attestation
    const msg = attestationMessage({ id, requestHash, responseHash, latencyMs, ok });
    const sig = signAttestation(msg);
    steps.push({ step: `ML-DSA-44 signature (${sig.length} B)`, detail: hex(sig).slice(0, 48) + "…" });

    // 5. Settle on-chain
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
    const msg = explainContractError((e as Error).message.slice(0, 400));
    return NextResponse.json({ error: msg, steps }, { status: 500 });
  }
}
