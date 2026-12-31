import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { Keypair } from "@stellar/stellar-sdk";
import { explainContractError, explorerTx, invoke, ledgerNow, read, sc, xlmBalance } from "@/lib/chain";
import { checkRateLimit, parseJsonBody, requireJsonContentType } from "@/lib/http";
import { attestationMessage, hex, sha256, signAttestation } from "@/lib/pq";
import { oracleProvider, weatherProvider } from "@/lib/providers";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

type Fault = "none" | "slow" | "drift" | "forge";
const PROVIDERS = {
  oracle: process.env.NEXT_PUBLIC_ORACLE_PROVIDER || "",
  weather: process.env.NEXT_PUBLIC_WEATHER_PROVIDER || "",
} as const;

const PARAMS = {
  oracle: { price: 5_000_000n, sla: 3500, slowSleepMs: 4300 },
  weather: { price: 3_500_000n, sla: 5000, slowSleepMs: 5600 },
} as const;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function POST(req: Request) {
  const ctErr = requireJsonContentType(req);
  if (ctErr) return ctErr;
  const rlErr = checkRateLimit(req, "run", 20, 60_000);
  if (rlErr) return rlErr;

  const body = await parseJsonBody(req);
  if (body.provider !== "oracle" && body.provider !== "weather") {
    return NextResponse.json({ error: "provider must be 'oracle' or 'weather'." }, { status: 400 });
  }
  const rawFault = typeof body.fault === "string" ? body.fault : "none";
  if (!["none", "slow", "drift", "forge"].includes(rawFault)) {
    return NextResponse.json({ error: "fault must be one of none, slow, drift, forge." }, { status: 400 });
  }
  const name = body.provider as keyof typeof PROVIDERS;
  const fault = rawFault as Fault;
  if (name === "oracle" && fault === "drift") {
    return NextResponse.json({ error: "drift fault is only supported for weather provider." }, { status: 400 });
  }

  const secret = process.env.ORBIT_AGENT_SECRET;
  const provider = PROVIDERS[name];
  if (!secret || !provider) return NextResponse.json({ error: "server not configured" }, { status: 500 });
  const agent = Keypair.fromSecret(secret);
  const steps: { step: string; tx?: string; url?: string; detail?: string }[] = [];

  try {
    const before = await xlmBalance(agent.publicKey());
    const nonce = crypto.randomBytes(16).toString("hex");
    const requestHash = sha256(JSON.stringify({ name, fault, ts: Date.now(), nonce }));

    // v2.3 dynamic min_timeout: 12 + ceil(max_latency_ms / 4000) -> 13 (oracle 3.5s) / 14 (weather 5s)
    const timeout = fault === "forge" ? 14 : 120;
    const { price: maxPrice, sla: maxLatencyMs, slowSleepMs } = PARAMS[name];
    const lock = await invoke(agent, "lock", [
      sc.addr(agent.publicKey()),
      sc.addr(provider),
      sc.bytes(requestHash),
      sc.u32(timeout),
      sc.i128(maxPrice),
      sc.u32(maxLatencyMs),
    ]);
    const id = BigInt(lock.value as bigint);
    steps.push({ step: `Escrow #${id} locked`, tx: lock.hash, url: explorerTx(lock.hash) });

    // Bypass cache so SLA latency measurements reflect real upstream response time
    const t0 = performance.now();
    if (fault === "slow") await sleep(slowSleepMs);
    const data = name === "oracle" ? await oracleProvider(true) : await weatherProvider(fault === "drift" ? 18 : 0, true);
    const latencyMs = Math.round(performance.now() - t0);
    const ok = data.quality_ok;
    const responseHash = sha256(JSON.stringify(data));
    steps.push({
      step: "Provider answered",
      detail: `${latencyMs} ms · ${data.sources_ok}/${data.readings.length} sources · ${data.quality_note}`,
    });

    const msg = attestationMessage({ id, requestHash, responseHash, latencyMs, ok });
    const sig = signAttestation(msg);
    if (fault === "forge") sig[14] ^= 1;
    steps.push({
      step: `ML-DSA-44 signature (${sig.length} B)${fault === "forge" ? " — 1 bit flipped" : ""}`,
      detail: hex(sig).slice(0, 48) + "…",
    });

    let settleError: string | null = null;
    let settleTx: string | null = null;
    let state = "Open";
    try {
      const st = await invoke(agent, "settle", [
        sc.u64(id),
        sc.bytes(responseHash),
        sc.u32(latencyMs),
        sc.bool(ok),
        sc.bytes(sig),
      ]);
      settleTx = st.hash;
      state = ["Open", "Released", "Refunded", "Reclaimed"][Number(st.value)] ?? String(st.value);
      steps.push({ step: `Settled on-chain → ${state}`, tx: st.hash, url: explorerTx(st.hash) });

      // v2.3 pull-over-push: auto-crank claim(agent) for seamless single-click refund UX
      if (state === "Refunded") {
        try {
          const cl = await invoke(agent, "claim", [sc.addr(agent.publicKey())]);
          steps.push({ step: "Refund + 2x slash claimed to wallet", tx: cl.hash, url: explorerTx(cl.hash) });
        } catch (ce) {
          steps.push({ step: "Refund credited to on-chain Claimable", detail: (ce as Error).message.slice(0, 140) });
        }
      }
    } catch (e) {
      settleError = explainContractError((e as Error).message.slice(0, 400));
      steps.push({ step: "Contract REJECTED the settlement", detail: settleError });
    }

    const after = await xlmBalance(agent.publicKey());
    const prov = await read("provider", [sc.addr(provider)]);
    return NextResponse.json({
      escrowId: id.toString(),
      fault,
      provider: name,
      ok,
      latencyMs,
      maxLatencyMs,
      state,
      rejected: settleError !== null,
      lockTx: lock.hash,
      settleTx,
      steps,
      data,
      agentDeltaStroops: (after - before).toString(),
      providerStats: JSON.parse(JSON.stringify(prov, (_, x) => (typeof x === "bigint" ? x.toString() : x))),
      ledger: await ledgerNow(),
    });
  } catch (e) {
    return NextResponse.json({ error: explainContractError((e as Error).message.slice(0, 400)), steps }, { status: 500 });
  }
}
