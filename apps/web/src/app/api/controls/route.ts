import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { Keypair } from "@stellar/stellar-sdk";
import { explainContractError, explorerTx, invoke, ledgerNow, read, sc, xlmBalance } from "@/lib/chain";
import { attestationMessage, hex, sha256, signAttestation } from "@/lib/pq";
import { oracleProvider, weatherProvider } from "@/lib/providers";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const PROVIDERS = {
  oracle: process.env.NEXT_PUBLIC_ORACLE_PROVIDER!,
  weather: process.env.NEXT_PUBLIC_WEATHER_PROVIDER!,
} as const;

const MAX_PRICE = {
  oracle: 5_000_000,
  weather: 3_500_000,
} as const;

function hasAdminBearer(req: Request): boolean {
  const expected = process.env.ORBIT_ADMIN_API_TOKEN || "";
  if (!expected) return false;
  const auth = req.headers.get("authorization") || "";
  if (!auth.startsWith("Bearer ")) return false;
  const given = auth.slice(7).trim();
  const a = Buffer.from(given, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export async function POST(req: Request) {
  const body = await req.json().catch(() => ({}));
  const action = String(body.action || "");
  const agentSecret = process.env.ORBIT_AGENT_SECRET;
  const adminSecret = process.env.ORBIT_ADMIN_SECRET;
  if (!agentSecret) return NextResponse.json({ error: "agent not configured" }, { status: 500 });
  const agent = Keypair.fromSecret(agentSecret);

  try {
    // CRIT-01: Safe round-trip demo test — sets budget, proves Error #9 on-chain, ALWAYS resets to 0
    if (action === "test_budget_guard") {
      const capXlm = Number(body.perCallMaxXlm ?? 0.1);
      if (!Number.isFinite(capXlm) || capXlm <= 0 || capXlm >= 0.5) {
        return NextResponse.json({ error: "capXlm must be between 0.01 and 0.49 XLM for round-trip test" }, { status: 400 });
      }
      const stroops = BigInt(Math.round(capXlm * 1e7));
      const setRes = await invoke(agent, "set_budget", [sc.addr(agent.publicKey()), sc.i128(stroops)]);
      let blockedError = "";
      let resetTx = "";
      try {
        const probeHash = sha256(JSON.stringify({ probe: "budget", ts: Date.now(), n: crypto.randomBytes(8).toString("hex") }));
        await invoke(agent, "lock", [
          sc.addr(agent.publicKey()),
          sc.addr(PROVIDERS.oracle),
          sc.bytes(probeHash),
          sc.u32(60),
          sc.i128(MAX_PRICE.oracle),
        ]);
      } catch (e) {
        blockedError = explainContractError((e as Error).message.slice(0, 300));
      } finally {
        const rst = await invoke(agent, "set_budget", [sc.addr(agent.publicKey()), sc.i128(0)]);
        resetTx = rst.hash;
      }
      return NextResponse.json({
        ok: true,
        action,
        capXlm,
        blockedError,
        setTx: setRes.hash,
        setUrl: explorerTx(setRes.hash),
        resetTx,
        resetUrl: explorerTx(resetTx),
      });
    }

    // CRIT-01: Safe round-trip demo test — pauses provider, proves Error #10 on-chain, ALWAYS resumes
    if (action === "test_kill_switch") {
      if (!adminSecret) return NextResponse.json({ error: "admin not configured" }, { status: 500 });
      const admin = Keypair.fromSecret(adminSecret);
      const name = (body.provider === "oracle" ? "oracle" : "weather") as keyof typeof PROVIDERS;
      const pauseRes = await invoke(admin, "set_paused", [sc.addr(PROVIDERS[name]), sc.bool(true)]);
      let blockedError = "";
      let resumeTx = "";
      try {
        const probeHash = sha256(JSON.stringify({ probe: "killswitch", name, ts: Date.now(), n: crypto.randomBytes(8).toString("hex") }));
        await invoke(agent, "lock", [
          sc.addr(agent.publicKey()),
          sc.addr(PROVIDERS[name]),
          sc.bytes(probeHash),
          sc.u32(60),
          sc.i128(MAX_PRICE[name]),
        ]);
      } catch (e) {
        blockedError = explainContractError((e as Error).message.slice(0, 300));
      } finally {
        const res = await invoke(admin, "set_paused", [sc.addr(PROVIDERS[name]), sc.bool(false)]);
        resumeTx = res.hash;
      }
      return NextResponse.json({
        ok: true,
        action,
        provider: name,
        blockedError,
        pauseTx: pauseRes.hash,
        pauseUrl: explorerTx(pauseRes.hash),
        resumeTx,
        resumeUrl: explorerTx(resumeTx),
      });
    }

    // Raw persistent mutations require bearer admin token so anonymous visitors cannot brick the live demo
    if (action === "set_budget") {
      if (!hasAdminBearer(req)) {
        return NextResponse.json(
          { error: "Persistent set_budget requires admin bearer token. Use action: 'test_budget_guard' for safe auto-reset demo testing." },
          { status: 403 }
        );
      }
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
      if (!hasAdminBearer(req)) {
        return NextResponse.json(
          { error: "Persistent set_paused requires admin bearer token. Use action: 'test_kill_switch' for safe auto-resume demo testing." },
          { status: 403 }
        );
      }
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
      const nonce = crypto.randomBytes(16).toString("hex");
      const requestHash = sha256(JSON.stringify({ sponsored: true, name, ts: Date.now(), nonce }));

      // v2.1: lock_sponsored now includes max_price slippage guard (5th arg)
      const lock = await invoke(agent, "lock_sponsored", [
        sc.addr(agent.publicKey()),
        sc.addr(provider),
        sc.bytes(requestHash),
        sc.u32(120),
        sc.i128(MAX_PRICE[name]),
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
    return NextResponse.json({ error: explainContractError((e as Error).message.slice(0, 400)) }, { status: 409 });
  }
}
