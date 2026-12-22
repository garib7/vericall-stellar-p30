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

export default function Home() {
  const [busy, setBusy] = useState<string | null>(null);
  const [res, setRes] = useState<RunResult | null>(null);
  const [state, setState] = useState<any>(null);
  const [reclaim, setReclaim] = useState<string>("");
  const [customUrl, setCustomUrl] = useState<string>(CUSTOM_PRESETS[0].url);
  const [customFields, setCustomFields] = useState<string>(CUSTOM_PRESETS[0].fields);

  const refresh = useCallback(async () => {
    try {
      setState(await (await fetch("/api/state")).json());
    } catch {}
  }, []);
  useEffect(() => { refresh(); }, [refresh]);

  async function run(s: (typeof SCENARIOS)[number]) {
    setBusy(s.id); setRes(null); setReclaim("");
    try {
      const r = await fetch("/api/run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: s.provider, fault: s.fault }) });
      setRes(await r.json());
    } catch (e) { setRes({ error: String(e) } as RunResult); }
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
        <span className="pill mono">Stellar Testnet · Protocol 30 · ML-DSA-44</span>
      </header>

      <div className="grid">
        {SCENARIOS.map((s) => (
          <div key={s.id} className={"card" + ("bad" in s && s.bad ? " bad" : "")}>
            <h3>{s.title}</h3>
            <p>{s.text}</p>
            <span className="expect">→ {s.expect}</span>
            <button disabled={!!busy} onClick={() => run(s)}>{busy === s.id ? "Running on-chain…" : "Run live"}</button>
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
                <div><span className="dim">Agent wallet Δ</span><b>{xlm(res.agentDeltaStroops)} XLM</b></div>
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
              <table style={{ marginTop: 14 }}>
                <thead><tr><th>Source</th><th>Value</th></tr></thead>
                <tbody>{res.data.readings.map((r) => (<tr key={r.source}><td>{r.source}</td><td className="mono">{r.value === null ? <span className="dim">{r.error}</span> : r.value}</td></tr>))}</tbody>
              </table>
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
        <h2>Live protocol state</h2>
        {!state ? <span className="dim">loading…</span> : state.error ? <span className="dim">{state.error}</span> : (
          <>
            <div className="kv">
              <div><span className="dim">Ledger</span><b className="mono">{state.ledger}</b></div>
              <div><span className="dim">Agent balance</span><b>{state.agentBalanceXlm?.toFixed(2)} XLM</b></div>
              <div><span className="dim">PQ key</span><b className="mono" style={{ fontSize: 13 }}>{state.pqPublicKeyFingerprint?.slice(0, 16)}…</b></div>
            </div>
            <table style={{ marginTop: 12 }}>
              <thead><tr><th>Provider</th><th>Served</th><th>Breached</th><th>Bond (XLM)</th><th>SLA</th></tr></thead>
              <tbody>
                {Object.entries(state.providers || {}).map(([k, v]: any) => (
                  <tr key={k}><td>{k}</td><td>{v.onchain?.served}</td><td>{v.onchain?.breached}</td><td className="mono">{(Number(v.onchain?.bond) / 1e7).toFixed(2)}</td><td className="mono">{v.onchain?.max_latency_ms} ms</td></tr>
                ))}
              </tbody>
            </table>
            <p className="dim" style={{ fontSize: 13 }}>Contract: <a className="mono" href={state.explorer} target="_blank">{state.contract}</a></p>
          </>
        )}
      </div>

      <footer>Every button above sends real transactions to Stellar Testnet. Nothing is mocked. Source: github.com/garib7/vericall-stellar-p30</footer>
    </div>
  );
}
