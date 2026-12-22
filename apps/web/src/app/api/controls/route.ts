import { NextResponse } from "next/server";
import { Keypair } from "@stellar/stellar-sdk";
import { explorerTx, invoke, ledgerNow, read, sc, xlmBalance } from "@/lib/chain";
import { attestationMessage, hex, sha256, signAttestation } from "@/lib/pq";
import { oracleProvider, weatherProvider } from "@/lib/providers";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const PROVIDERS = {
  oracle: process.env.NEXT_PUBLIC_ORACLE_PROVIDER!,
  weather: process.env.NEXT_PUBLIC_WEATHER_PROVIDER!,
} as const;

export async function POST(req: Request) {
  const body = await req.json().catch(() => ({}));
  const action = String(body.action || "");
  const agentSecret = process.env.ORBIT_AGENT_SECRET;
  const adminSecret = process.env.ORBIT_ADMIN_SECRET;
  if (!agentSecret) return NextResponse.json({ error: "agent not configured" }, { status: 500 });
  const agent = Keypair.fromSecret(agentSecret);

  try {
    if (action === "set_budget") {
      const xlmVal = Number(body.perCallMaxXlm ?? 0);
      if (!Number.isFinite(xlmVal) || xlmVal < 0 || xlmVal > 10000) {
        return NextResponse.json({ error: "invalid budget value" }, { status: 400 });
      }
      const stroops = BigInt(Math.round(xlmVal * 1e7));
      const r = await invoke(agent, "set_budget", [sc.addr(agent.publicKey()), sc.i128(stroops)]);
      return NextResponse.json({
        ok: true,
        action,
        perCallMaxXlm: xlmVal,
        stroops: stroops.toString(),
        tx: r.hash,
        url: explorerTx(r.hash),
      });
    }

    if (action === "set_paused") {
      if (!adminSecret) return NextResponse.json({ error: "admin not configured" }, { status: 500 });
      const admin = Keypair.fromSecret(adminSecret);
      const name = (body.provider === "weather" ? "weather" : "oracle") as keyof typeof PROVIDERS;
      const paused = Boolean(body.paused);
      const r = await invoke(admin, "set_paused", [sc.addr(PROVIDERS[name]), sc.bool(paused)]);
      return NextResponse.json({
        ok: true,
        action,
        provider: name,
        paused,
        tx: r.hash,
        url: explorerTx(r.hash),
      });
    }

    if (action === "run_sponsored") {
      const name = (body.provider === "weather" ? "weather" : "oracle") as keyof typeof PROVIDERS;
      const provider = PROVIDERS[name];
      const steps: { step: string; tx?: string; url?: string; detail?: string }[] = [];
      const before = await xlmBalance(agent.publicKey());
      const requestHash = sha256(JSON.stringify({ sponsored: true, name, ts: Date.now(), n: Math.random() }));

      const lock = await invoke(agent, "lock_sponsored", [
        sc.addr(agent.publicKey()),
        sc.addr(provider),
        sc.bytes(requestHash),
        sc.u32(120),
      ]);
      const id = BigInt(lock.value as bigint);
      steps.push({
        step: `Escrow #${id} locked via Sponsored Free-Trial Pool (0 XLM call fee)`,
        tx: lock.hash,
        url: explorerTx(lock.hash),
      });

      const t0 = performance.now();
      const data = name === "oracle" ? await oracleProvider() : await weatherProvider(0);
      const latencyMs = Math.round(performance.now() - t0);
      const ok = data.quality_ok;
      const responseHash = sha256(JSON.stringify(data));
      steps.push({
        step: "Provider answered",
        detail: `${latencyMs} ms · ${data.sources_ok}/${data.readings.length} sources · ${data.quality_note}`,
      });

      const msg = attestationMessage({ id, requestHash, responseHash, latencyMs, ok });
      const sig = signAttestation(msg);
      steps.push({ step: `ML-DSA-44 signature (${sig.length} B)`, detail: hex(sig).slice(0, 48) + "…" });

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
      const [prov, promo] = await Promise.all([
        read("provider", [sc.addr(provider)]),
        read("promo", [sc.addr(provider)]),
      ]);
      return NextResponse.json({
        escrowId: id.toString(),
        fault: "sponsored",
        provider: name,
        ok,
        latencyMs,
        state,
        rejected: false,
        lockTx: lock.hash,
        settleTx: st.hash,
        steps,
        data,
        agentDeltaStroops: (after - before).toString(),
        providerStats: JSON.parse(JSON.stringify(prov, (_, x) => (typeof x === "bigint" ? x.toString() : x))),
        promoStats: JSON.parse(JSON.stringify(promo, (_, x) => (typeof x === "bigint" ? x.toString() : x))),
        ledger: await ledgerNow(),
      });
    }

    return NextResponse.json({ error: "unknown action" }, { status: 400 });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message.slice(0, 400) }, { status: 409 });
  }
}
