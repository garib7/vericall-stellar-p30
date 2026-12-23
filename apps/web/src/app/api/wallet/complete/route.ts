import { NextResponse } from "next/server";
import { Address, Keypair, Transaction, TransactionBuilder, scValToNative } from "@stellar/stellar-sdk";
import {
  CONTRACT_ID,
  NETWORK_PASSPHRASE,
  explainContractError,
  explorerTx,
  invoke,
  ledgerNow,
  read,
  sc,
  server,
  xlmBalance,
} from "@/lib/chain";
import { attestationMessage, hex, isValidHex32, sha256, signAttestation } from "@/lib/pq";
import { oracleProvider, weatherProvider } from "@/lib/providers";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const ORACLE_ADDR = process.env.NEXT_PUBLIC_ORACLE_PROVIDER || "";
const WEATHER_ADDR = process.env.NEXT_PUBLIC_WEATHER_PROVIDER || "";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type OnchainEscrow = {
  payer: string;
  provider: string;
  request_hash: Uint8Array | Buffer | number[];
  sponsored?: boolean;
};

/** Strictly verify that a user-signed XDR calls `lock` or `lock_sponsored` on OUR exact contract. */
function assertOrbitLockTx(signedXdr: string): Transaction {
  const tx = TransactionBuilder.fromXDR(signedXdr, NETWORK_PASSPHRASE) as Transaction;
  if (!tx.operations || tx.operations.length !== 1) {
    throw new Error("Signed transaction must contain exactly 1 operation.");
  }
  const op = tx.operations[0] as {
    type?: string;
    func?: {
      switch?: () => { name?: string };
      invokeContract?: () => {
        contractAddress: () => Parameters<typeof Address.fromScAddress>[0];
        functionName: () => { toString: () => string };
      };
    };
  };
  if (op.type !== "invokeHostFunction" || !op.func || op.func.switch?.().name !== "hostFunctionTypeInvokeContract") {
    throw new Error("Operation must be a Soroban invokeContract call.");
  }
  const invokeArgs = op.func.invokeContract!();
  const targetContract = Address.fromScAddress(invokeArgs.contractAddress()).toString();
  const fnName = invokeArgs.functionName().toString();
  if (targetContract !== CONTRACT_ID) {
    throw new Error(`Unexpected target contract (${targetContract}). Must target ${CONTRACT_ID}.`);
  }
  if (fnName !== "lock" && fnName !== "lock_sponsored") {
    throw new Error(`Unexpected contract function '${fnName}'. Only lock / lock_sponsored allowed.`);
  }
  return tx;
}

export async function POST(req: Request) {
  const body = await req.json().catch(() => ({}));
  const signedXdr = typeof body.signedXdr === "string" ? body.signedXdr.trim() : "";
  const requestHashHex = typeof body.requestHashHex === "string" ? body.requestHashHex.trim() : "";
  const relayerSecret = process.env.ORBIT_AGENT_SECRET;

  if (!signedXdr || !isValidHex32(requestHashHex)) {
    return NextResponse.json({ error: "Missing signedXdr or valid 64-hex requestHashHex." }, { status: 400 });
  }
  if (!relayerSecret || !CONTRACT_ID) {
    return NextResponse.json({ error: "Server relayer not configured." }, { status: 500 });
  }

  let tx: Transaction;
  try {
    tx = assertOrbitLockTx(signedXdr);
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 400 });
  }

  const steps: { step: string; tx?: string; url?: string; detail?: string }[] = [];

  try {
    const s = server();
    const sent = await s.sendTransaction(tx);
    if (sent.status === "ERROR") {
      throw new Error(`send failed: ${JSON.stringify(sent.errorResult)}`);
    }

    let id: bigint | null = null;
    for (let i = 0; i < 40; i++) {
      const r = await s.getTransaction(sent.hash);
      if (r.status === "SUCCESS") {
        id = BigInt(scValToNative(r.returnValue!));
        break;
      }
      if (r.status === "FAILED") {
        throw new Error(`lock transaction failed on-chain: ${sent.hash}`);
      }
      await sleep(1000);
    }
    if (id === null) {
      throw new Error(`timeout waiting for ${sent.hash}`);
    }

    // CRIT-02: Derive ALL attestation inputs directly from on-chain Escrow state (never trust client fields)
    const escrow = (await read("escrow", [sc.u64(id)])) as OnchainEscrow | null;
    if (!escrow) throw new Error(`Escrow #${id} not found on-chain after confirmation.`);

    const onchainReqHash = new Uint8Array(Buffer.from(escrow.request_hash as Uint8Array));
    const onchainProvider = escrow.provider;
    const onchainPayer = escrow.payer;
    const sponsored = Boolean(escrow.sponsored);

    const providerName: "oracle" | "weather" | null =
      onchainProvider === ORACLE_ADDR ? "oracle" : onchainProvider === WEATHER_ADDR ? "weather" : null;
    if (!providerName) {
      return NextResponse.json(
        { error: `Unsupported provider ${onchainProvider} for automated verifier settlement.` },
        { status: 400 }
      );
    }

    const before = !sponsored ? await xlmBalance(onchainPayer).catch(() => 0n) : 0n;
    steps.push({
      step: sponsored
        ? `Escrow #${id} locked via Freighter (Sponsored Free-Trial)`
        : `Escrow #${id} locked via Freighter`,
      tx: sent.hash,
      url: explorerTx(sent.hash),
    });

    // Always run real provider with NO client-controlled fault injection!
    const t0 = performance.now();
    const data = providerName === "oracle" ? await oracleProvider() : await weatherProvider(0);
    const latencyMs = Math.round(performance.now() - t0);
    const ok = data.quality_ok;
    const responseHash = sha256(JSON.stringify(data));
    steps.push({
      step: "Provider answered (live, verified)",
      detail: `${latencyMs} ms · ${data.sources_ok}/${data.readings.length} sources · ${data.quality_note}`,
    });

    // Sign ORBIT2 ML-DSA-44 attestation using on-chain requestHash
    const msg = attestationMessage({ id, requestHash: onchainReqHash, responseHash, latencyMs, ok });
    const sig = signAttestation(msg);
    steps.push({ step: `ML-DSA-44 signature (${sig.length} B)`, detail: hex(sig).slice(0, 48) + "…" });

    // Permissionless settle relayed by server gas payer (payout/refund+slash go straight to user wallet or promo pool)
    const relayer = Keypair.fromSecret(relayerSecret);
    let settleError: string | null = null;
    let settleTx: string | null = null;
    let state = "Open";
    try {
      const st = await invoke(relayer, "settle", [
        sc.u64(id),
        sc.bytes(responseHash),
        sc.u32(latencyMs),
        sc.bool(ok),
        sc.bytes(sig),
      ]);
      settleTx = st.hash;
      state = ["Open", "Released", "Refunded", "Reclaimed"][Number(st.value)] ?? String(st.value);
      steps.push({ step: `Settled on-chain → ${state}`, tx: st.hash, url: explorerTx(st.hash) });
    } catch (e) {
      settleError = explainContractError((e as Error).message.slice(0, 400));
      steps.push({ step: "Contract REJECTED the settlement", detail: settleError });
    }

    const after = !sponsored ? await xlmBalance(onchainPayer).catch(() => before) : 0n;
    const prov = await read("provider", [sc.addr(onchainProvider)]);
    return NextResponse.json({
      escrowId: id.toString(),
      fault: sponsored ? "sponsored" : "none",
      provider: providerName,
      ok,
      latencyMs,
      state,
      rejected: settleError !== null,
      lockTx: sent.hash,
      settleTx,
      steps,
      data,
      agentDeltaStroops: sponsored ? "0" : (after - before).toString(),
      providerStats: JSON.parse(JSON.stringify(prov, (_, x) => (typeof x === "bigint" ? x.toString() : x))),
      ledger: await ledgerNow(),
    });
  } catch (e) {
    return NextResponse.json({ error: explainContractError((e as Error).message.slice(0, 400)), steps }, { status: 500 });
  }
}
