"use client";
import { useCallback, useEffect, useState } from "react";

type Step = { step: string; tx?: string; url?: string; detail?: string };
type RunResult = {
  escrowId: string;
  fault: string;
  provider: string;
  ok: boolean;
  latencyMs: number;
  state: string;
  rejected: boolean;
  steps: Step[];
  data: { readings: { source: string; value: number | null; error?: string }[]; median: number | null; spread: number | null; unit: string };
  customPreview?: string | null;
  agentDeltaStroops: string;
  error?: string;
};

type EscrowEntry = {
  id: string;
  payer: string;
  provider: string;
  providerName: string;
  amountStroops: string;
  amountXlm: number;
  slashedStroops: string;
  slashedXlm: number;
  state: string;
  sponsored: boolean;
  expiresLedger: number;
  requestHash: string;
};

const CUSTOM_PRESETS = [
  { label: "USD → TRY Rate", url: "https://open.er-api.com/v6/latest/USD", fields: "result, rates.TRY" },
  { label: "CoinGecko BTC", url: "https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd", fields: "bitcoin.usd" },
  { label: "GitHub Repo Info", url: "https://api.github.com/repos/garib7/vericall-stellar-p30", fields: "full_name, visibility" },
  { label: "Missing Field (Triggers Refund)", url: "https://open.er-api.com/v6/latest/USD", fields: "non_existent_field" },
] as const;

const SCENARIOS = [
  { id: "oracle-none", provider: "oracle", fault: "none", title: "Healthy BTC price", text: "5 exchanges are asked for the BTC price. Median wins.", expect: "Provider gets paid" },
  { id: "weather-none", provider: "weather", fault: "none", title: "Istanbul weather quorum", text: "MET Norway, DWD ICON and NOAA GFS must agree on today's temperature.", expect: "Provider gets paid" },
  { id: "oracle-slow", provider: "oracle", fault: "slow", title: "Provider too slow", text: "The provider stalls past its 3500 ms promise.", expect: "Refund + bond slashed", bad: true },
  { id: "weather-drift", provider: "weather", fault: "drift", title: "Broken sensor (+18 °C)", text: "One source reports garbage. The sources no longer agree.", expect: "Refund + bond slashed", bad: true },
  { id: "oracle-forge", provider: "oracle", fault: "forge", title: "Forged signature", text: "An attacker flips ONE bit of the quantum-safe signature.", expect: "Contract rejects it", bad: true },
] as const;

const xlm = (s: string) => (Number(s) / 1e7).toFixed(4);
const shortAddr = (a: string) => (a && a.length > 12 ? `${a.slice(0, 5)}…${a.slice(-4)}` : a);

export default function Home() {
  const [busy, setBusy] = useState<string | null>(null);
  const [res, setRes] = useState<RunResult | null>(null);
  const [state, setState] = useState<any>(null);
  const [escrows, setEscrows] = useState<EscrowEntry[]>([]);
  const [reclaim, setReclaim] = useState<string>("");
  const [customUrl, setCustomUrl] = useState<string>(CUSTOM_PRESETS[0].url);
  const [customFields, setCustomFields] = useState<string>(CUSTOM_PRESETS[0].fields);
  const [budgetXlm, setBudgetXlm] = useState<string>("0.1");
  const [ctrlMsg, setCtrlMsg] = useState<{ text: string; url?: string; bad?: boolean } | null>(null);

  // Wallet mode: 1-click Demo Agent (default) or user-signed Freighter Wallet
  const [walletMode, setWalletMode] = useState<"demo" | "freighter">("demo");
  const [walletAddr, setWalletAddr] = useState<string>("");
  const [walletNet, setWalletNet] = useState<string>("");
  const [walletErr, setWalletErr] = useState<string>("");

  const refresh = useCallback(async () => {
    try {
      const [sRes, eRes] = await Promise.all([
        fetch("/api/state").then((r) => r.json()),
        fetch("/api/escrows?limit=10").then((r) => r.json()),
      ]);
      setState(sRes);
      if (Array.isArray(eRes?.escrows)) setEscrows(eRes.escrows);
    } catch {}
  }, []);
  useEffect(() => { refresh(); }, [refresh]);

  async function connectFreighter() {
    setWalletErr("");
    try {
      const api = await import("@stellar/freighter-api");
      const conn = await api.isConnected();
      if (!conn.isConnected) {
        setWalletErr("Freighter extension not detected. Install Freighter or keep Demo Agent mode.");
        return;
      }
      const access = await api.requestAccess();
      if (access.error) {
        setWalletErr(access.error.message || "Freighter access rejected.");
        return;
      }
      const net = await api.getNetworkDetails();
      setWalletAddr(access.address);
      setWalletNet(net.network || "");
      setWalletMode("freighter");
      if (net.network && net.network.toUpperCase() !== "TESTNET") {
        setWalletErr(`Freighter is on ${net.network}. Switch to TESTNET to sign Orbit Escrow transactions.`);
      }
    } catch (e) {
      setWalletErr((e as Error).message || String(e));
    }
  }

  function disconnectFreighter() {
    setWalletAddr("");
    setWalletNet("");
    setWalletErr("");
    setWalletMode("demo");
  }

  async function runViaFreighter(provider: "oracle" | "weather", fault: "none" | "slow" | "drift" | "forge", sponsored = false) {
    const prep = await fetch("/api/wallet/prepare-lock", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ payer: walletAddr, provider, fault, sponsored }),
    }).then((r) => r.json());
    if (prep.error) throw new Error(prep.error);

    const api = await import("@stellar/freighter-api");
    const signed = await api.signTransaction(prep.xdr, {
      networkPassphrase: prep.networkPassphrase,
      address: walletAddr,
    });
    if (signed.error) throw new Error(signed.error.message || "Transaction signing canceled.");

    return await fetch("/api/wallet/complete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        signedXdr: signed.signedTxXdr,
        provider,
        fault,
        sponsored,
        payer: walletAddr,
        requestHashHex: prep.requestHashHex,
      }),
    }).then((r) => r.json());
  }

  async function run(s: (typeof SCENARIOS)[number]) {
    setBusy(s.id); setRes(null); setReclaim(""); setCtrlMsg(null);
    try {
      if (walletMode === "freighter" && walletAddr) {
        setRes(await runViaFreighter(s.provider, s.fault, false));
      } else {
        const r = await fetch("/api/run", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ provider: s.provider, fault: s.fault }),
        });
        setRes(await r.json());
      }
    } catch (e) { setRes({ error: (e as Error).message || String(e) } as RunResult); }
    setBusy(null); refresh();
  }

  async function runCustom() {
    setBusy("custom"); setRes(null); setReclaim("");
    try {
      const r = await fetch("/api/custom", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: customUrl, requiredFields: customFields }),
      });
      setRes(await r.json());
    } catch (e) { setRes({ error: String(e) } as RunResult); }
    setBusy(null); refresh();
  }

  async function applyBudget(val: number) {
    setBusy("budget"); setCtrlMsg(null);
    try {
      const r = await (await fetch("/api/controls", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "set_budget", perCallMaxXlm: val }),
      })).json();
      if (r.ok) {
        setCtrlMsg({ text: val === 0 ? "Budget cap removed (unlimited)" : `SpendGuard set to ${val} XLM/call`, url: r.url });
      } else {
        setCtrlMsg({ text: r.error || "Failed", bad: true });
      }
    } catch (e) { setCtrlMsg({ text: String(e), bad: true }); }
    setBusy(null); refresh();
  }

  async function togglePause(provider: "oracle" | "weather", paused: boolean) {
    setBusy(`pause-${provider}`); setCtrlMsg(null);
    try {
      const r = await (await fetch("/api/controls", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "set_paused", provider, paused }),
      })).json();
      if (r.ok) {
        setCtrlMsg({ text: `${provider} ${paused ? "PAUSED (kill-switch active)" : "RESUMED"}`, url: r.url });
      } else {
        setCtrlMsg({ text: r.error || "Failed", bad: true });
      }
    } catch (e) { setCtrlMsg({ text: String(e), bad: true }); }
    setBusy(null); refresh();
  }

  async function runSponsored(provider: "oracle" | "weather") {
    setBusy(`promo-${provider}`); setRes(null); setCtrlMsg(null);
    try {
      const r =
        walletMode === "freighter" && walletAddr
          ? await runViaFreighter(provider, "none", true)
          : await (await fetch("/api/controls", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ action: "run_sponsored", provider }),
            })).json();
      if (r.error) {
        setCtrlMsg({ text: `Sponsored call blocked on-chain: ${r.error}`, bad: true });
      } else {
        setRes(r);
      }
    } catch (e) { setCtrlMsg({ text: (e as Error).message || String(e), bad: true }); }
    setBusy(null); refresh();
  }

  async function doReclaim() {
    if (!res) return;
    setReclaim("waiting for the escrow to expire (~25 s)…");
    for (let i = 0; i < 8; i++) {
      await new Promise((r) => setTimeout(r, 6000));
      const r = await (await fetch("/api/reclaim", { method: "POST", body: JSON.stringify({ id: res.escrowId }) })).json();
      if (r.ok) { setReclaim(`Refunded ✔ ${r.url}`); refresh(); return; }
    }
    setReclaim("Could not reclaim yet — try again in a few seconds.");
  }

  const badge = res ? (res.rejected ? "Rejected" : res.state) : "";
  return (
    <div className="wrap">
      <header className="top">
        <div>
          <h1>Orbit <span>Escrow</span></h1>
          <p className="tag">AI agents pay per API call. A quantum-safe verifier signs what really happened, Stellar checks the signature on-chain, and providers that break their promise lose their bond.</p>
        </div>
        <div className="header-actions">
          <span className="pill mono">Stellar Testnet · Protocol 30 · ML-DSA-44</span>
          <div className="wallet-bar">
            {walletAddr ? (
              <>
                <span className="mode-toggle">
                  <button className={walletMode === "demo" ? "chip active" : "chip"} onClick={() => setWalletMode("demo")}>Demo Agent</button>
                  <button className={walletMode === "freighter" ? "chip active" : "chip"} onClick={() => setWalletMode("freighter")}>Freighter</button>
                </span>
                <span className="pill mono wallet-pill">{shortAddr(walletAddr)}{walletNet ? ` · ${walletNet}` : ""}</span>
                <button className="ghost sm-btn" onClick={disconnectFreighter}>Disconnect</button>
              </>
            ) : (
              <button className="ghost sm-btn" onClick={connectFreighter}>Connect Freighter</button>
            )}
          </div>
        </div>
      </header>
      {walletErr && <p className="wallet-err mono">{walletErr}</p>}

      <div className="grid">
        {SCENARIOS.map((s) => (
          <div key={s.id} className={"card" + ("bad" in s && s.bad ? " bad" : "")}>
            <h3>{s.title}</h3>
            <p>{s.text}</p>
            <span className="expect">→ {s.expect}</span>
            <button disabled={!!busy} onClick={() => run(s)}>
              {busy === s.id ? "Running on-chain…" : walletMode === "freighter" && walletAddr ? "Sign & run" : "Run live"}
            </button>
          </div>
        ))}
      </div>

      <div className="panel">
        <h2>Test any live HTTPS JSON API (SSRF-safe gateway)</h2>
        <p className="dim" style={{ margin: 0, fontSize: "0.86rem" }}>
          Paste any public HTTPS JSON endpoint (or click a preset). Orbit locks XLM on Stellar Testnet, fetches the API, validates required JSON fields and latency, signs with ML-DSA-44, and settles or slashes on-chain.
        </p>
        <div className="presets">
          {CUSTOM_PRESETS.map((p) => (
            <button key={p.label} className="ghost" disabled={!!busy} onClick={() => { setCustomUrl(p.url); setCustomFields(p.fields); }}>
              {p.label}
            </button>
          ))}
        </div>
        <div className="form-row">
          <label className="lbl">
            HTTPS JSON URL
            <input className="inp mono" value={customUrl} onChange={(e) => setCustomUrl(e.target.value)} placeholder="https://open.er-api.com/v6/latest/USD" />
          </label>
          <label className="lbl">
            Required fields (dot-paths ok)
            <input className="inp mono" value={customFields} onChange={(e) => setCustomFields(e.target.value)} placeholder="result, rates.TRY" />
          </label>
          <button disabled={!!busy || !customUrl.trim()} onClick={runCustom}>
            {busy === "custom" ? "Running on-chain…" : "Run custom API"}
          </button>
        </div>
      </div>

      {res && (
        <div className="panel">
          <h2>
            {res.error ? "Error" : <>Escrow #{res.escrowId} <span className={"badge " + badge}>{badge}</span></>}
          </h2>
          {res.error && <p className="dim mono">{res.error}</p>}
          {!res.error && (
            <>
              <div className="kv">
                <div><span className="dim">Latency</span><b>{res.latencyMs} ms</b></div>
                <div><span className="dim">Data quality</span><b>{res.ok ? "OK" : "BAD"}</b></div>
                <div><span className="dim">Wallet Δ</span><b>{xlm(res.agentDeltaStroops)} XLM</b></div>
                <div><span className="dim">{res.data.unit}</span><b>{res.data.median !== null ? res.data.median.toFixed(2) : (res.ok ? "VERIFIED" : "FAILED")}</b></div>
              </div>
              <div style={{ marginTop: 14 }}>
                {res.steps.map((s, i) => (
                  <div className="step" key={i}>
                    <span className={"dot" + (s.step.includes("REJECTED") ? " bad" : "")} />
                    <div>
                      <div>{s.step}</div>
                      {s.detail && <div className="dim mono" style={{ fontSize: 12, wordBreak: "break-all" }}>{s.detail}</div>}
                      {s.url && <a className="mono" style={{ fontSize: 12 }} href={s.url} target="_blank">{s.tx?.slice(0, 16)}… view on Stellar Expert ↗</a>}
                    </div>
                  </div>
                ))}
              </div>
              <div className="table-wrap" style={{ marginTop: 14 }}>
                <table>
                  <thead><tr><th>Source</th><th>Value</th></tr></thead>
                  <tbody>{res.data.readings.map((r) => (<tr key={r.source}><td>{r.source}</td><td className="mono">{r.value === null ? <span className="dim">{r.error}</span> : r.value}</td></tr>))}</tbody>
                </table>
              </div>
              {res.customPreview && <pre className="json mono" style={{ marginTop: 12 }}>{res.customPreview}</pre>}
              {res.rejected && res.fault === "forge" && (
                <p>
                  <button className="ghost" onClick={doReclaim}>Reclaim funds after expiry</button>{" "}
                  <span className="dim mono">{reclaim}</span>
                </p>
              )}
            </>
          )}
        </div>
      )}

      <div className="panel">
        <h2>On-chain security & sponsored free-trial controls</h2>
        <div className="ctrl-grid">
          <div className="ctrl-box">
            <h3>Agent SpendGuard (set_budget)</h3>
            <p className="dim" style={{ margin: 0, fontSize: "0.82rem" }}>
              Set a per-call XLM ceiling on-chain. Set 0.1 XLM then run BTC Oracle (0.5 XLM) to watch Soroban block it with Error #9.
            </p>
            <div className="ctrl-row">
              <input className="inp mono" style={{ width: 96 }} type="number" step="0.1" min="0" value={budgetXlm} onChange={(e) => setBudgetXlm(e.target.value)} />
              <button disabled={!!busy} onClick={() => applyBudget(Number(budgetXlm))}>
                {busy === "budget" ? "Saving…" : "Set XLM cap"}
              </button>
              <button className="ghost" disabled={!!busy} onClick={() => applyBudget(0)}>Unlimited (0)</button>
            </div>
          </div>

          <div className="ctrl-box">
            <h3>Admin Kill-Switch (set_paused)</h3>
            <p className="dim" style={{ margin: 0, fontSize: "0.82rem" }}>
              Instantly halt a misbehaving provider on-chain. Audit fix A-01 prevents paused providers from self-unpausing.
            </p>
            {(["oracle", "weather"] as const).map((k) => {
              const paused = Boolean(state?.providers?.[k]?.onchain?.paused);
              return (
                <div className="ctrl-row" key={k} style={{ justifyContent: "space-between" }}>
                  <span className="mono">{k}: <span className={paused ? "pill-bad" : "pill-ok"}>{paused ? "PAUSED" : "ACTIVE"}</span></span>
                  <button className={paused ? "" : "warn"} disabled={!!busy} onClick={() => togglePause(k, !paused)}>
                    {busy === `pause-${k}` ? "Updating…" : paused ? "Resume" : "Pause"}
                  </button>
                </div>
              );
            })}
          </div>

          <div className="ctrl-box">
            <h3>Sponsored Free Trial (lock_sponsored)</h3>
            <p className="dim" style={{ margin: 0, fontSize: "0.82rem" }}>
              Hard-capped promo pool pays the call price (0 XLM from agent). Anti-Sybil: breaches replenish the pool, never the caller.
            </p>
            {(["oracle", "weather"] as const).map((k) => {
              const pr = state?.providers?.[k]?.promo;
              const used = state?.providers?.[k]?.promoUsed ?? 0;
              const poolXlm = pr ? (Number(pr.pool) / 1e7).toFixed(2) : "0.00";
              const lim = pr?.per_wallet ?? 0;
              return (
                <div className="ctrl-row" key={k} style={{ justifyContent: "space-between" }}>
                  <span className="mono" style={{ fontSize: "0.8rem" }}>{k}: {poolXlm} XLM ({used}/{lim})</span>
                  <button className="ghost" disabled={!!busy} onClick={() => runSponsored(k)}>
                    {busy === `promo-${k}` ? "Running…" : "Try free"}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
        {ctrlMsg && (
          <p className="mono" style={{ marginTop: 10, fontSize: "0.84rem", color: ctrlMsg.bad ? "var(--bad)" : "var(--accent)" }}>
            {ctrlMsg.text}{" "}
            {ctrlMsg.url && <a href={ctrlMsg.url} target="_blank">view TX ↗</a>}
          </p>
        )}
      </div>

      <div className="panel">
        <div className="panel-head">
          <h2>On-chain audit trail (latest 10 escrows)</h2>
          <button className="ghost sm-btn" disabled={!!busy} onClick={refresh}>Refresh</button>
        </div>
        {escrows.length === 0 ? (
          <span className="dim">No escrows loaded yet.</span>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>#</th>
                  <th>Provider</th>
                  <th>Payer</th>
                  <th>Mode</th>
                  <th>Amount</th>
                  <th>Slashed</th>
                  <th>State</th>
                  <th>Request Hash</th>
                </tr>
              </thead>
              <tbody>
                {escrows.map((e) => (
                  <tr key={e.id}>
                    <td className="mono">#{e.id}</td>
                    <td>{e.providerName}</td>
                    <td className="mono dim">{shortAddr(e.payer)}</td>
                    <td><span className={e.sponsored ? "tag-promo" : "dim"}>{e.sponsored ? "Free Trial" : "Paid"}</span></td>
                    <td className="mono">{e.amountXlm.toFixed(2)} XLM</td>
                    <td className="mono">{e.slashedXlm > 0 ? <span style={{ color: "var(--warn)" }}>{e.slashedXlm.toFixed(2)} XLM</span> : "—"}</td>
                    <td><span className={"badge " + e.state}>{e.state}</span></td>
                    <td className="mono dim">{e.requestHash ? `${e.requestHash.slice(0, 10)}…` : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="panel">
        <h2>Live protocol state</h2>
        {!state ? <span className="dim">loading…</span> : state.error ? <span className="dim">{state.error}</span> : (
          <>
            <div className="kv">
              <div><span className="dim">Ledger</span><b className="mono">{state.ledger}</b></div>
              <div><span className="dim">Agent balance</span><b>{state.agentBalanceXlm?.toFixed(2)} XLM</b></div>
              <div><span className="dim">PQ key</span><b className="mono" style={{ fontSize: 13 }}>{state.pqPublicKeyFingerprint?.slice(0, 16)}…</b></div>
            </div>
            <div className="table-wrap" style={{ marginTop: 12 }}>
              <table>
                <thead><tr><th>Provider</th><th>Status</th><th>Served</th><th>Breached</th><th>Bond (XLM)</th><th>Promo Pool</th><th>SLA</th></tr></thead>
                <tbody>
                  {Object.entries(state.providers || {}).map(([k, v]: any) => (
                    <tr key={k}>
                      <td>{k}</td>
                      <td><span className={v.onchain?.paused ? "pill-bad" : "pill-ok"}>{v.onchain?.paused ? "PAUSED" : "ACTIVE"}</span></td>
                      <td>{v.onchain?.served}</td>
                      <td>{v.onchain?.breached}</td>
                      <td className="mono">{(Number(v.onchain?.bond) / 1e7).toFixed(2)}</td>
                      <td className="mono">{v.promo ? `${(Number(v.promo.pool) / 1e7).toFixed(2)} XLM` : "—"}</td>
                      <td className="mono">{v.onchain?.max_latency_ms} ms</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="dim" style={{ fontSize: 13 }}>Contract: <a className="mono" href={state.explorer} target="_blank">{state.contract}</a></p>
          </>
        )}
      </div>

      <footer>Every button above sends real transactions to Stellar Testnet. Nothing is mocked. Source: github.com/garib7/vericall-stellar-p30</footer>
    </div>
  );
}
