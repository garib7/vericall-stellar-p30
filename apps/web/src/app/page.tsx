"use client";
import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { DICT, LANGUAGES, type Lang } from "@/lib/i18n";

type Step = { step: string; tx?: string; url?: string; detail?: string };
type RunResult = {
  escrowId: string;
  fault: string;
  provider: string;
  ok: boolean;
  latencyMs: number;
  maxLatencyMs?: number;
  state: string;
  rejected: boolean;
  steps: Step[];
  data?: { readings?: { source: string; value: number | null; error?: string }[]; median: number | null; spread: number | null; unit: string };
  customPreview?: string | null;
  agentDeltaStroops: string;
  callFeeStroops?: string;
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

type ProviderInfo = {
  address: string;
  onchain?: {
    price?: string;
    max_latency_ms?: number;
    bond?: string;
    encumbered?: string;
    sponsored_encumbered?: string;
    paused?: boolean;
    self_paused?: boolean;
    sponsored_enabled?: boolean;
    served?: number;
    breached?: number;
  };
  promo?: {
    pool?: string;
    admin_pool?: string;
    provider_pool?: string;
    admin_encumbered?: string;
    per_wallet?: number;
  };
  promoUsed?: number;
};

type ProtocolState = {
  ledger?: number;
  agentBalanceXlm?: number;
  agentBudgetXlm?: number;
  treasuryXlm?: number;
  claimableXlm?: number;
  pqVersion?: number;
  pqPublicKeyFingerprint?: string;
  contract?: string;
  explorer?: string;
  providers?: Record<string, ProviderInfo>;
  error?: string;
};

const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";

const CUSTOM_PRESETS = [
  { url: "https://open.er-api.com/v6/latest/USD", fields: "result, rates.TRY" },
  { url: "https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd", fields: "bitcoin.usd" },
  { url: "https://api.github.com/repos/garib7/vericall-stellar-p30", fields: "full_name, visibility" },
  { url: "https://open.er-api.com/v6/latest/USD", fields: "non_existent_field" },
] as const;

const SCENARIOS = [
  { id: "oracle-none", provider: "oracle", fault: "none" },
  { id: "weather-none", provider: "weather", fault: "none" },
  { id: "oracle-slow", provider: "oracle", fault: "slow", bad: true },
  { id: "weather-drift", provider: "weather", fault: "drift", bad: true },
  { id: "oracle-forge", provider: "oracle", fault: "forge", bad: true },
] as const;

const SDK_SNIPPET = `import { OrbitClient } from "./packages/orbit-sdk/index.mjs";
const orbit = new OrbitClient();
const res = await orbit.fetchWith402("oracle");`;

const MCP_SNIPPET = `node packages/orbit-mcp/index.mjs`;
const CURL_402_SNIPPET = `curl -i https://orbit-escrow-stellar.vercel.app/api/x402/oracle`;

const xlmSigned = (s: string) => {
  const n = Number(s || 0) / 1e7;
  return `${n > 0 ? "+" : ""}${n.toFixed(4)}`;
};
const shortAddr = (a: string) => (a && a.length > 12 ? `${a.slice(0, 5)}…${a.slice(-4)}` : a);

async function fetchJson<T = Record<string, unknown>>(url: string, init?: RequestInit): Promise<{ ok: boolean; status: number; data: T }> {
  const res = await fetch(url, init);
  const text = await res.text();
  try {
    const parsed = (text ? JSON.parse(text) : {}) as Record<string, unknown>;
    if (!res.ok && !parsed.error) {
      parsed.error = `HTTP ${res.status}: ${res.statusText || "Request failed"}`;
    }
    return { ok: res.ok, status: res.status, data: parsed as T };
  } catch {
    return {
      ok: false,
      status: res.status,
      data: { error: `HTTP ${res.status}: ${text.slice(0, 140) || res.statusText}` } as T,
    };
  }
}

export default function Home() {
  const [lang, setLang] = useState<Lang>("en");
  const [busy, setBusy] = useState<string | null>(null);
  const [elapsedSec, setElapsedSec] = useState<number>(0);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [refreshErr, setRefreshErr] = useState<string>("");
  const [res, setRes] = useState<RunResult | null>(null);
  const [state, setState] = useState<ProtocolState | null>(null);
  const [escrows, setEscrows] = useState<EscrowEntry[]>([]);
  const [reclaimStatus, setReclaimStatus] = useState<{ text: string; url?: string; busy?: boolean; done?: boolean } | null>(null);
  const [customUrl, setCustomUrl] = useState<string>(CUSTOM_PRESETS[0].url);
  const [customFields, setCustomFields] = useState<string>(CUSTOM_PRESETS[0].fields);
  const [ctrlMsg, setCtrlMsg] = useState<{ text: string; links?: { label: string; url: string }[]; bad?: boolean } | null>(null);
  const [copiedId, setCopiedId] = useState<string>("");

  const [walletMode, setWalletMode] = useState<"demo" | "freighter">("demo");
  const [walletAddr, setWalletAddr] = useState<string>("");
  const [walletNet, setWalletNet] = useState<string>("");
  const [walletPassphrase, setWalletPassphrase] = useState<string>("");
  const [walletErr, setWalletErr] = useState<string>("");
  const [connectingWallet, setConnectingWallet] = useState<boolean>(false);

  const resultRef = useRef<HTMLDivElement | null>(null);
  const busyRef = useRef<boolean>(false);
  const reclaimGenRef = useRef<number>(0);
  const refreshGenRef = useRef<number>(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const langRef = useRef<Lang>("en");
  const lastScrollKeyRef = useRef<string>("");

  const t = DICT[lang];
  langRef.current = lang;
  const isFreighter = walletMode === "freighter" && Boolean(walletAddr);
  const wrongNet = Boolean(
    walletMode === "freighter" &&
      walletAddr &&
      ((walletPassphrase && walletPassphrase !== TESTNET_PASSPHRASE) ||
        (walletNet && walletNet.toUpperCase() !== "TESTNET"))
  );

  useEffect(() => {
    try {
      const saved = localStorage.getItem("orbit-lang") as Lang | null;
      if (saved && saved in DICT) setLang(saved);
    } catch {}
    return () => {
      reclaimGenRef.current += 1;
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    document.documentElement.lang = lang;
  }, [lang]);

  useEffect(() => {
    if (!busy) {
      setElapsedSec(0);
      return;
    }
    const start = Date.now();
    const iv = setInterval(() => setElapsedSec(Math.floor((Date.now() - start) / 1000)), 500);
    return () => clearInterval(iv);
  }, [busy]);

  useEffect(() => {
    const key = res ? `${res.escrowId || ""}:${res.error || ""}` : "";
    if (res && key && key !== lastScrollKeyRef.current && resultRef.current) {
      lastScrollKeyRef.current = key;
      const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      resultRef.current.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "nearest" });
    }
  }, [res]);

  // Refresh Freighter network/account when user refocuses window
  const syncFreighterDetails = useCallback(async () => {
    if (!walletAddr) return;
    try {
      const api = await import("@stellar/freighter-api");
      const [addrRes, netRes] = await Promise.all([api.getAddress(), api.getNetworkDetails()]);
      if (addrRes.address) setWalletAddr(addrRes.address);
      if (!netRes.error) {
        setWalletNet(netRes.network || "");
        setWalletPassphrase(netRes.networkPassphrase || "");
        if (netRes.networkPassphrase && netRes.networkPassphrase !== TESTNET_PASSPHRASE) {
          setWalletErr(DICT[langRef.current].freighterWrongNet);
        } else {
          setWalletErr("");
        }
      }
    } catch {}
  }, [walletAddr]);

  useEffect(() => {
    if (!walletAddr) return;
    const onFocus = () => { void syncFreighterDetails(); };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [walletAddr, syncFreighterDetails]);

  function changeLang(next: Lang) {
    setLang(next);
    try {
      localStorage.setItem("orbit-lang", next);
    } catch {}
  }

  async function copyText(id: string, text: string) {
    let ok = false;
    try {
      if (navigator.clipboard) {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch {}
    if (!ok) {
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand("copy");
        document.body.removeChild(ta);
      } catch {}
    }
    if (ok) {
      setCopiedId(id);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedId((cur) => (cur === id ? "" : cur)), 1400);
    }
  }

  const refresh = useCallback(async () => {
    const gen = ++refreshGenRef.current;
    setRefreshing(true);
    try {
      const payer = isFreighter ? walletAddr : "";
      const stateUrl = payer ? `/api/state?payer=${encodeURIComponent(payer)}` : "/api/state";
      const [sRes, eRes] = await Promise.all([
        fetchJson<ProtocolState>(stateUrl),
        fetchJson<{ escrows?: EscrowEntry[]; error?: string }>("/api/escrows?limit=10"),
      ]);
      if (refreshGenRef.current !== gen) return;
      if (sRes.ok) {
        setState(sRes.data);
        setRefreshErr("");
      } else {
        setRefreshErr(sRes.data.error || "State refresh failed");
        setState((prev) => prev ?? sRes.data);
      }
      if (eRes.ok && Array.isArray(eRes.data?.escrows)) {
        setEscrows(eRes.data.escrows);
      }
    } catch (e) {
      if (refreshGenRef.current !== gen) return;
      setRefreshErr((e as Error).message || "Network error");
      setState((prev) => prev ?? { error: (e as Error).message || "Failed to load protocol state" });
    } finally {
      if (refreshGenRef.current === gen) setRefreshing(false);
    }
  }, [isFreighter, walletAddr]);

  useEffect(() => { void refresh(); }, [refresh]);

  async function connectFreighter() {
    if (connectingWallet || busyRef.current) return;
    setConnectingWallet(true);
    setWalletErr("");
    try {
      const api = await import("@stellar/freighter-api");
      const conn = await api.isConnected();
      if (!conn.isConnected) {
        setWalletErr(t.freighterMissing);
        return;
      }
      const access = await api.requestAccess();
      if (access.error || !access.address) {
        setWalletErr(access.error?.message || t.freighterRejected);
        return;
      }
      const net = await api.getNetworkDetails();
      setWalletAddr(access.address);
      if (net.error) {
        setWalletNet("");
        setWalletPassphrase("");
        setWalletErr(t.freighterWrongNet);
      } else {
        setWalletNet(net.network || "");
        setWalletPassphrase(net.networkPassphrase || "");
        if (net.networkPassphrase && net.networkPassphrase !== TESTNET_PASSPHRASE) {
          setWalletErr(t.freighterWrongNet);
        }
      }
      setWalletMode("freighter");
    } catch (e) {
      setWalletErr((e as Error).message || String(e));
    } finally {
      setConnectingWallet(false);
    }
  }

  function disconnectFreighter() {
    if (busyRef.current) return;
    setWalletAddr("");
    setWalletNet("");
    setWalletPassphrase("");
    setWalletErr("");
    setWalletMode("demo");
  }

  async function runViaFreighter(provider: "oracle" | "weather", sponsored = false) {
    const api = await import("@stellar/freighter-api");
    const [addrNow, netNow] = await Promise.all([api.getAddress(), api.getNetworkDetails()]);
    if (netNow.error || netNow.networkPassphrase !== TESTNET_PASSPHRASE) {
      setWalletNet(netNow.network || "");
      setWalletPassphrase(netNow.networkPassphrase || "");
      throw new Error(t.freighterWrongNet);
    }
    const activeAddr = addrNow.address || walletAddr;
    if (!activeAddr) throw new Error(t.freighterRejected);
    if (activeAddr !== walletAddr) setWalletAddr(activeAddr);

    // Pass UI-observed price & SLA as slippage guards to prepare-lock
    const provInfo = state?.providers?.[provider]?.onchain;
    const prep = await fetchJson<{
      xdr?: string;
      networkPassphrase?: string;
      requestHashHex?: string;
      prepareToken?: string;
      error?: string;
    }>("/api/wallet/prepare-lock", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        payer: activeAddr,
        provider,
        sponsored,
        maxPriceStroops: provInfo?.price || undefined,
        maxLatencyMs: provInfo?.max_latency_ms || undefined,
      }),
    });
    if (!prep.ok || !prep.data.xdr || !prep.data.networkPassphrase || !prep.data.requestHashHex) {
      throw new Error(prep.data.error || "Failed to prepare transaction.");
    }
    if (prep.data.networkPassphrase !== TESTNET_PASSPHRASE) {
      throw new Error("Unexpected network passphrase returned by server.");
    }

    const signed = await api.signTransaction(prep.data.xdr, {
      networkPassphrase: TESTNET_PASSPHRASE,
      address: activeAddr,
    });
    if (signed.error || !signed.signedTxXdr) {
      throw new Error(signed.error?.message || t.freighterRejected);
    }

    const done = await fetchJson<RunResult>("/api/wallet/complete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        signedXdr: signed.signedTxXdr,
        requestHashHex: prep.data.requestHashHex,
        prepareToken: prep.data.prepareToken,
      }),
    });
    return done.data;
  }

  async function run(s: (typeof SCENARIOS)[number]) {
    if (busyRef.current) return;
    busyRef.current = true;
    reclaimGenRef.current += 1;
    setBusy(s.id); setRes(null); setReclaimStatus(null); setCtrlMsg(null);
    try {
      if (isFreighter && s.fault === "none") {
        setRes(await runViaFreighter(s.provider, false));
      } else {
        const out = await fetchJson<RunResult>("/api/run", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ provider: s.provider, fault: s.fault }),
        });
        setRes(out.data);
      }
    } catch (e) { setRes({ error: (e as Error).message || String(e) } as RunResult); }
    busyRef.current = false;
    setBusy(null); void refresh();
  }

  async function runCustom(ev?: FormEvent) {
    ev?.preventDefault();
    if (busyRef.current || !customUrl.trim()) return;
    busyRef.current = true;
    reclaimGenRef.current += 1;
    setBusy("custom"); setRes(null); setReclaimStatus(null); setCtrlMsg(null);
    try {
      const out = await fetchJson<RunResult>("/api/custom", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: customUrl, requiredFields: customFields }),
      });
      setRes(out.data);
    } catch (e) { setRes({ error: (e as Error).message || String(e) } as RunResult); }
    busyRef.current = false;
    setBusy(null); void refresh();
  }

  async function testBudgetGuard() {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy("budget"); setCtrlMsg(null);
    try {
      const { data: r } = await fetchJson<{ ok?: boolean; blockedError?: string; setUrl?: string; resetUrl?: string; error?: string }>(
        "/api/controls",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "test_budget_guard", perCallMaxXlm: 0.1 }),
        }
      );
      if (r.ok) {
        const links = [
          r.setUrl ? { label: `set_budget (${t.viewTx})`, url: r.setUrl } : null,
          r.resetUrl ? { label: `reset (${t.viewTx})`, url: r.resetUrl } : null,
        ].filter((x): x is { label: string; url: string } => Boolean(x));
        setCtrlMsg({ text: `${r.blockedError || t.errorTitle} · 0 XLM (${t.unlimited})`, links });
      } else {
        setCtrlMsg({ text: r.error || t.errorTitle, bad: true });
      }
    } catch (e) { setCtrlMsg({ text: (e as Error).message || String(e), bad: true }); }
    busyRef.current = false;
    setBusy(null); void refresh();
  }

  async function testKillSwitch(provider: "oracle" | "weather") {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(`pause-${provider}`); setCtrlMsg(null);
    try {
      const { data: r } = await fetchJson<{ ok?: boolean; blockedError?: string; pauseUrl?: string; resumeUrl?: string; error?: string }>(
        "/api/controls",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "test_kill_switch", provider }),
        }
      );
      if (r.ok) {
        const links = [
          r.pauseUrl ? { label: `${t.pausedLabel} (${t.viewTx})`, url: r.pauseUrl } : null,
          r.resumeUrl ? { label: `${t.activeLabel} (${t.viewTx})`, url: r.resumeUrl } : null,
        ].filter((x): x is { label: string; url: string } => Boolean(x));
        setCtrlMsg({ text: `${provider}: ${r.blockedError || t.errorTitle} → ${t.activeLabel}`, links });
      } else {
        setCtrlMsg({ text: r.error || t.errorTitle, bad: true });
      }
    } catch (e) { setCtrlMsg({ text: (e as Error).message || String(e), bad: true }); }
    busyRef.current = false;
    setBusy(null); void refresh();
  }

  async function runSponsored(provider: "oracle" | "weather") {
    if (busyRef.current) return;
    busyRef.current = true;
    reclaimGenRef.current += 1;
    setBusy(`promo-${provider}`); setRes(null); setReclaimStatus(null); setCtrlMsg(null);
    try {
      const r = isFreighter
        ? await runViaFreighter(provider, true)
        : (
            await fetchJson<RunResult>("/api/controls", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ action: "run_sponsored", provider }),
            })
          ).data;
      if (r.error && !(r.steps && r.steps.length > 0)) {
        setCtrlMsg({ text: r.error, bad: true });
      } else {
        setRes(r);
      }
    } catch (e) { setCtrlMsg({ text: (e as Error).message || String(e), bad: true }); }
    busyRef.current = false;
    setBusy(null); void refresh();
  }

  async function doReclaim() {
    if (!res || busyRef.current || reclaimStatus?.busy) return;
    const gen = ++reclaimGenRef.current;
    const id = res.escrowId;
    setReclaimStatus({ text: DICT[langRef.current].reclaimWaiting, busy: true });
    for (let i = 0; i < 20; i++) {
      if (reclaimGenRef.current !== gen) return;
      const out = await fetchJson<{ ok?: boolean; url?: string; claimUrl?: string; remainingLedgers?: number; error?: string }>(
        "/api/reclaim",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id }),
        }
      ).catch(() => ({ ok: false, status: 0, data: { error: "" } as { ok?: boolean; url?: string; claimUrl?: string; remainingLedgers?: number; error?: string } }));
      if (reclaimGenRef.current !== gen) return;
      const r = out.data;
      if (out.ok && r.ok) {
        setReclaimStatus({ text: DICT[langRef.current].reclaimDone, url: r.claimUrl || r.url, busy: false, done: true });
        setRes((cur) =>
          cur && cur.escrowId === id
            ? {
                ...cur,
                state: "Reclaimed",
                rejected: false,
                agentDeltaStroops: "0",
                steps: [...(cur.steps || []), { step: "Reclaimed after expiry & claimed", url: r.claimUrl || r.url }],
              }
            : cur
        );
        void refresh();
        return;
      }
      if (out.status === 429) {
        setReclaimStatus({ text: r.error || "Rate limited — retry shortly.", busy: false });
        return;
      }
      if (typeof r.remainingLedgers === "number" && r.remainingLedgers > 0) {
        setReclaimStatus({
          text: `${DICT[langRef.current].reclaimWaiting} (${r.remainingLedgers} ledger)`,
          busy: true,
        });
      }
      if (r.error && (r.error.includes("no longer Open") || r.error.includes("not found") || r.error.includes("invalid"))) {
        setReclaimStatus({ text: r.error, busy: false });
        return;
      }
      await new Promise((x) => setTimeout(x, 5000));
    }
    if (reclaimGenRef.current === gen) {
      setReclaimStatus({ text: DICT[langRef.current].reclaimRetry, busy: false });
    }
  }

  const anyPaused = Object.values(state?.providers || {}).some((p) => Boolean(p.onchain?.paused || p.onchain?.self_paused));
  const activeBudget = Number(state?.agentBudgetXlm ?? 0);
  const badge = res ? (res.rejected ? "Rejected" : res.state) : "";
  const showReclaimBtn = Boolean(res && (res.rejected || res.state === "Open") && !reclaimStatus?.done && res.escrowId);

  const renderWithLinks = (msg: string) => {
    const m = msg.match(/(https:\/\/friendbot\.stellar\.org\/[^\s)]+)/);
    if (!m) return msg;
    const [pre, post] = msg.split(m[1]);
    return (
      <>
        {pre}
        <a href={m[1]} target="_blank" rel="noreferrer">{m[1]}</a>
        {post}
      </>
    );
  };

  return (
    <div className="wrap">
      <header className="top">
        <div>
          <h1>Orbit <span>Escrow</span></h1>
          <p className="tag">{t.tagline}</p>
        </div>
        <div className="header-actions">
          <div className="top-row-pills">
            <span className="pill mono">{t.networkPill}</span>
            <select
              className="lang-select mono"
              aria-label={t.stateHeading}
              value={lang}
              onChange={(e) => changeLang(e.target.value as Lang)}
            >
              {LANGUAGES.map((l) => (
                <option key={l.code} value={l.code}>{l.label}</option>
              ))}
            </select>
          </div>
          <div className="wallet-bar">
            {walletAddr ? (
              <>
                <span className="mode-toggle" role="group" aria-label="Demo / Freighter">
                  <button
                    className={walletMode === "demo" ? "chip active" : "chip"}
                    aria-pressed={walletMode === "demo"}
                    disabled={!!busy}
                    onClick={() => { setWalletMode("demo"); setWalletErr(""); }}
                  >
                    {t.demoAgent}
                  </button>
                  <button
                    className={walletMode === "freighter" ? "chip active" : "chip"}
                    aria-pressed={walletMode === "freighter"}
                    disabled={!!busy}
                    onClick={() => { setWalletMode("freighter"); void syncFreighterDetails(); }}
                  >
                    {t.freighter}
                  </button>
                </span>
                <span className="pill mono wallet-pill">{shortAddr(walletAddr)}{walletNet ? ` · ${walletNet}` : ""}</span>
                <button className="ghost sm-btn" disabled={!!busy} onClick={disconnectFreighter}>{t.disconnect}</button>
              </>
            ) : (
              <button className="ghost sm-btn" disabled={!!busy || connectingWallet} onClick={() => void connectFreighter()}>
                {connectingWallet ? t.loading : t.connectFreighter}
              </button>
            )}
          </div>
        </div>
      </header>

      <main aria-busy={!!busy}>
        {walletErr && walletMode === "freighter" && <p className="wallet-err mono" role="status" aria-live="polite">{walletErr}</p>}
        {(anyPaused || activeBudget > 0 || refreshErr) && (
          <div className="alert-banner mono" role="status" aria-live="polite">
            {anyPaused && <div>{t.alertPaused}</div>}
            {activeBudget > 0 && <div>{t.alertBudget} {activeBudget} XLM</div>}
            {refreshErr && <div>{refreshErr}</div>}
          </div>
        )}

        <details className="explainer">
          <summary>
            <span>{t.explainerSummary}</span>
            <span className="mono dim explainer-chev" aria-hidden="true">+</span>
          </summary>
          <div className="explainer-body">
            <p className="explainer-lead">{t.explainerLead}</p>
            <div className="explainer-steps">
              {t.explainerSteps.map((st) => (
                <div className="exp-card" key={st.title}>
                  <strong>{st.title}</strong>
                  <span>{st.body}</span>
                </div>
              ))}
            </div>
          </div>
        </details>

        <h2 className="sr-only">{t.runLive}</h2>
        <div className="grid">
          {SCENARIOS.map((s, idx) => {
            const copy = t.scenarios[idx];
            const isBad = "bad" in s && Boolean(s.bad);
            const signMode = isFreighter && s.fault === "none";
            const prPrice = state?.providers?.[s.provider]?.onchain?.price;
            const prSla = state?.providers?.[s.provider]?.onchain?.max_latency_ms;
            return (
              <div key={s.id} className={"card" + (isBad ? " bad" : "")}>
                <h3>{copy.title}</h3>
                <p>{copy.text}</p>
                {prPrice && prSla && (
                  <span className="dim mono" style={{ fontSize: "0.73rem" }}>
                    {(Number(prPrice) / 1e7).toFixed(2)} XLM · ≤ {prSla} ms
                  </span>
                )}
                <span className="expect">→ {copy.expect}</span>
                <button
                  className={isBad ? "bad-btn" : ""}
                  disabled={!!busy || (signMode && wrongNet)}
                  onClick={() => void run(s)}
                >
                  {busy === s.id ? `${t.runningOnChain} (${elapsedSec}s)` : signMode ? t.signAndRun : isFreighter ? `${t.runLive} ${t.demoOnlyTag}` : t.runLive}
                </button>
              </div>
            );
          })}
        </div>

        {busy && !res && (
          <div className="panel" role="status" aria-live="polite">
            <span className="mono dim">{t.runningOnChain} ({elapsedSec}s)</span>
          </div>
        )}

        {res && (
          <div className="panel result-panel" ref={resultRef}>
            <h2 aria-live="polite">
              {res.error ? t.errorTitle : <>{t.escrowLabel} #{res.escrowId} <span className={"badge " + badge}>{t.stateLabels[badge] ?? badge}</span></>}
            </h2>
            {res.error && <p className="dim mono">{renderWithLinks(res.error)}</p>}
            {res.steps?.length > 0 && (
              <div style={{ marginTop: 12 }}>
                {res.steps.map((s, i) => (
                  <div className="step" key={i}>
                    <span className={"dot" + (s.step.includes("REJECTED") ? " bad" : "")} aria-hidden="true" />
                    <div>
                      <div>{s.step}</div>
                      {s.detail && <div className="dim mono" style={{ fontSize: 12, wordBreak: "break-all" }}>{s.detail}</div>}
                      {s.url && <a className="mono" style={{ fontSize: 12 }} href={s.url} target="_blank" rel="noreferrer">{s.tx ? `${s.tx.slice(0, 16)}… ` : ""}{t.viewExplorer}</a>}
                    </div>
                  </div>
                ))}
              </div>
            )}
            {!res.error && res.data && (
              <>
                <div className="kv" style={{ marginTop: 12 }}>
                  <div>
                    <span className="dim">{t.latency}</span>
                    <b>{res.latencyMs} ms{res.maxLatencyMs ? <span className="dim" style={{ fontSize: 12, fontWeight: 400 }}> / ≤ {res.maxLatencyMs} ms</span> : null}</b>
                  </div>
                  <div><span className="dim">{t.dataQuality}</span><b>{res.ok ? t.qualityOk : t.qualityBad}</b></div>
                  <div>
                    <span className="dim">{t.walletDelta}</span>
                    <b className={Number(res.agentDeltaStroops) > 0 ? "pos-delta" : undefined}>{xlmSigned(res.agentDeltaStroops)} XLM</b>
                    {res.fault === "sponsored" && <span className="dim mono" style={{ fontSize: 11 }}>call fee: 0.0000 XLM</span>}
                  </div>
                  <div><span className="dim">{res.data.unit}</span><b>{res.data.median !== null ? res.data.median.toFixed(2) : (res.ok ? t.verified : t.failed)}</b></div>
                </div>
                {Array.isArray(res.data.readings) && res.data.readings.length > 0 && (
                  <div className="table-wrap" style={{ marginTop: 14 }}>
                    <table>
                      <thead><tr><th>{t.source}</th><th>{t.value}</th></tr></thead>
                      <tbody>
                        {res.data.readings.map((r, idx) => (
                          <tr key={`${r.source}-${idx}`}>
                            <td>{r.source}</td>
                            <td className="mono wrap-cell">
                              {r.value === null ? (
                                <span className={r.error === "MISSING" ? "err-text" : "dim"}>{r.error}</span>
                              ) : (
                                r.value
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                {res.customPreview && <pre className="json mono" style={{ marginTop: 12 }}>{res.customPreview}</pre>}
                {showReclaimBtn && (
                  <p style={{ marginTop: 12 }}>
                    <button className="ghost" disabled={!!busy || Boolean(reclaimStatus?.busy)} onClick={() => void doReclaim()}>{t.reclaimBtn}</button>{" "}
                    {reclaimStatus && (
                      <span className="dim mono" role="status" aria-live="polite">
                        {reclaimStatus.text}{" "}
                        {reclaimStatus.url && <a href={reclaimStatus.url} target="_blank" rel="noreferrer">{t.viewExplorer}</a>}
                      </span>
                    )}
                  </p>
                )}
                {reclaimStatus?.done && reclaimStatus.url && (
                  <p className="mono" style={{ color: "var(--accent)", marginTop: 12 }} role="status" aria-live="polite">
                    {reclaimStatus.text} · <a href={reclaimStatus.url} target="_blank" rel="noreferrer">{t.viewExplorer}</a>
                  </p>
                )}
              </>
            )}
          </div>
        )}

        <div className="panel">
          <h2>{t.customHeading}</h2>
          <p className="dim" style={{ margin: 0, fontSize: "0.86rem" }}>{t.customDesc}</p>
          <div className="presets">
            {CUSTOM_PRESETS.map((p, idx) => (
              <button key={p.url + idx} type="button" className="ghost" disabled={!!busy} onClick={() => { setCustomUrl(p.url); setCustomFields(p.fields); }}>
                {t.customPresets[idx]}
              </button>
            ))}
          </div>
          <form className="form-row" onSubmit={(e) => void runCustom(e)}>
            <label className="lbl">
              {t.customUrlLabel}
              <input type="url" className="inp mono" value={customUrl} onChange={(e) => setCustomUrl(e.target.value)} placeholder="https://open.er-api.com/v6/latest/USD" />
            </label>
            <label className="lbl">
              {t.customFieldsLabel}
              <input className="inp mono" value={customFields} onChange={(e) => setCustomFields(e.target.value)} placeholder="result, rates.TRY" />
            </label>
            <button type="submit" disabled={!!busy || !customUrl.trim()}>
              {busy === "custom" ? `${t.runningOnChain} (${elapsedSec}s)` : isFreighter ? `${t.customRunBtn} ${t.demoOnlyTag}` : t.customRunBtn}
            </button>
          </form>
        </div>

        <div className="panel">
          <h2>{t.controlsHeading}</h2>
          <div className="ctrl-grid">
            <div className="ctrl-box">
              <h3>{t.budgetTitle}</h3>
              <p className="dim" style={{ margin: 0, fontSize: "0.82rem" }}>{t.budgetDesc}</p>
              <div className="ctrl-row">
                <button disabled={!!busy} onClick={() => void testBudgetGuard()}>
                  {busy === "budget" ? t.budgetRunning : t.budgetTestBtn}
                </button>
              </div>
            </div>

            <div className="ctrl-box">
              <h3>{t.killTitle}</h3>
              <p className="dim" style={{ margin: 0, fontSize: "0.82rem" }}>{t.killDesc}</p>
              {(["oracle", "weather"] as const).map((k) => {
                const paused = Boolean(state?.providers?.[k]?.onchain?.paused || state?.providers?.[k]?.onchain?.self_paused);
                return (
                  <div className="ctrl-row" key={k} style={{ justifyContent: "space-between" }}>
                    <span className="mono">{k}: <span className={paused ? "pill-bad" : "pill-ok"}>{paused ? t.pausedLabel : t.activeLabel}</span></span>
                    <button className="warn" disabled={!!busy} onClick={() => void testKillSwitch(k)}>
                      {busy === `pause-${k}` ? t.killRunning : t.killTestBtn}
                    </button>
                  </div>
                );
              })}
            </div>

            <div className="ctrl-box">
              <h3>{t.promoTitle}</h3>
              <p className="dim" style={{ margin: 0, fontSize: "0.82rem" }}>{t.promoDesc}</p>
              {(["oracle", "weather"] as const).map((k) => {
                const prov = state?.providers?.[k];
                const pr = prov?.promo;
                const used = prov?.promoUsed ?? 0;
                const poolStroops = Number(pr?.pool ?? 0);
                const priceStroops = Number(prov?.onchain?.price ?? 0);
                const poolXlm = (poolStroops / 1e7).toFixed(2);
                const lim = pr?.per_wallet ?? 0;
                const notReady = !prov || refreshing;
                const exhausted = !notReady && ((lim > 0 && used >= lim) || (priceStroops > 0 && poolStroops < priceStroops) || poolStroops === 0);
                return (
                  <div className="ctrl-row" key={k} style={{ justifyContent: "space-between" }}>
                    <span className="mono" style={{ fontSize: "0.8rem" }}>
                      {k}: {prov ? `${poolXlm} XLM (${used}/${lim})` : t.loading}
                    </span>
                    <button
                      className="ghost"
                      disabled={!!busy || notReady || exhausted || (isFreighter && wrongNet)}
                      onClick={() => void runSponsored(k)}
                    >
                      {busy === `promo-${k}` ? t.runningOnChain : isFreighter ? t.signFreeBtn : t.tryFreeBtn}
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
          {ctrlMsg && (
            <p className="mono" role="status" aria-live="polite" style={{ marginTop: 10, fontSize: "0.84rem", color: ctrlMsg.bad ? "var(--bad)" : "var(--accent)" }}>
              {ctrlMsg.text}{" "}
              {ctrlMsg.links?.map((lk) => (
                <span key={lk.url} style={{ marginLeft: 8 }}>
                  <a href={lk.url} target="_blank" rel="noreferrer">{lk.label}</a>
                </span>
              ))}
            </p>
          )}
        </div>

        <div className="panel">
          <div className="panel-head">
            <h2>{t.auditHeading}</h2>
            <button className="ghost sm-btn" disabled={!!busy || refreshing} onClick={() => void refresh()}>
              {refreshing ? t.refreshingBtn : t.refreshBtn}
            </button>
          </div>
          {escrows.length === 0 ? (
            <span className="dim">{refreshing ? t.loading : t.noEscrows}</span>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>#</th>
                    <th>{t.thProvider}</th>
                    <th>{t.thPayer}</th>
                    <th>{t.thMode}</th>
                    <th>{t.thAmount}</th>
                    <th>{t.thSlashed}</th>
                    <th>{t.thState}</th>
                    <th>{t.thHash}</th>
                  </tr>
                </thead>
                <tbody>
                  {escrows.map((e) => (
                    <tr key={e.id}>
                      <td className="mono">#{e.id}</td>
                      <td>{e.providerName}</td>
                      <td className="mono">
                        <a href={`https://stellar.expert/explorer/testnet/account/${e.payer}`} target="_blank" rel="noreferrer" className="dim-link">
                          {shortAddr(e.payer)}
                        </a>
                      </td>
                      <td><span className={e.sponsored ? "tag-promo" : "dim"}>{e.sponsored ? t.freeTrialMode : t.paidMode}</span></td>
                      <td className="mono">{e.amountXlm.toFixed(2)} XLM</td>
                      <td className="mono">{e.slashedXlm > 0 ? <span style={{ color: "var(--warn)" }}>{e.slashedXlm.toFixed(2)} XLM</span> : "—"}</td>
                      <td><span className={"badge " + e.state}>{t.stateLabels[e.state] ?? e.state}</span></td>
                      <td className="mono dim">{e.requestHash ? `${e.requestHash.slice(0, 10)}…` : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="panel">
          <h2>{t.stateHeading}</h2>
          {!state ? <span className="dim">{t.loading}</span> : state.error ? <span className="dim">{state.error}</span> : (
            <>
              <div className="kv">
                <div><span className="dim">{t.ledger}</span><b className="mono">{state.ledger ?? "—"}</b></div>
                <div><span className="dim">{t.agentBalance}</span><b>{state.agentBalanceXlm != null ? `${state.agentBalanceXlm.toFixed(2)} XLM` : "—"}</b></div>
                <div><span className="dim">{t.agentBudget}</span><b>{activeBudget > 0 ? `${activeBudget} XLM` : t.unlimited}</b></div>
                <div><span className="dim">Treasury</span><b>{state.treasuryXlm != null ? `${state.treasuryXlm.toFixed(2)} XLM` : "0.00 XLM"}</b></div>
                <div><span className="dim">{t.pqKey} (v{state.pqVersion ?? 1})</span><b className="mono" style={{ fontSize: 13 }}>{state.pqPublicKeyFingerprint ? `${state.pqPublicKeyFingerprint.slice(0, 16)}…` : "—"}</b></div>
              </div>
              <div className="table-wrap" style={{ marginTop: 12 }}>
                <table>
                  <thead>
                    <tr>
                      <th>{t.thProvider}</th>
                      <th>{t.thStatus}</th>
                      <th>{t.thAmount}</th>
                      <th>{t.thServed}</th>
                      <th>{t.thBreached}</th>
                      <th>{t.thBond}</th>
                      <th>{t.thEncumbered}</th>
                      <th>{t.thPromoPool}</th>
                      <th>{t.thSla}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {Object.entries(state.providers || {}).map(([k, v]) => {
                      const paused = Boolean(v.onchain?.paused || v.onchain?.self_paused);
                      return (
                        <tr key={k}>
                          <td>{k}</td>
                          <td><span className={paused ? "pill-bad" : "pill-ok"}>{paused ? t.pausedLabel : t.activeLabel}</span></td>
                          <td className="mono">{v.onchain?.price ? `${(Number(v.onchain.price) / 1e7).toFixed(2)} XLM` : "—"}</td>
                          <td>{v.onchain?.served ?? 0}</td>
                          <td>{v.onchain?.breached ?? 0}</td>
                          <td className="mono">{(Number(v.onchain?.bond ?? 0) / 1e7).toFixed(2)} XLM</td>
                          <td className="mono dim">{(Number(v.onchain?.encumbered ?? 0) / 1e7).toFixed(2)} XLM</td>
                          <td className="mono">{v.promo ? `${(Number(v.promo.pool ?? 0) / 1e7).toFixed(2)} XLM` : "—"}</td>
                          <td className="mono">{v.onchain?.max_latency_ms != null ? `${v.onchain.max_latency_ms} ms` : "—"}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <p className="dim contract-line" style={{ fontSize: 13 }}>
                <span>{t.contractLabel}: <a className="mono" href={state.explorer} target="_blank" rel="noreferrer">{state.contract}</a></span>
                {state.contract && (
                  <button className="ghost sm-btn" onClick={() => void copyText("contract", state.contract!)}>
                    {copiedId === "contract" ? t.copied : t.copy}
                  </button>
                )}
              </p>
            </>
          )}
        </div>

        <div className="panel eco-panel">
          <div className="panel-head">
            <h2>{t.ecoHeading}</h2>
            <div className="eco-links">
              <a className="eco-link mono" href="/.well-known/x402" target="_blank" rel="noreferrer">{t.ecoManifest} ↗</a>
              <a className="eco-link mono" href="https://github.com/garib7/vericall-stellar-p30/blob/main/SECURITY.md" target="_blank" rel="noreferrer">{t.ecoAudit} ↗</a>
              <a className="eco-link mono" href="https://github.com/garib7/vericall-stellar-p30/blob/main/docs/CAP0087_BENCHMARK.md" target="_blank" rel="noreferrer">{t.ecoBench} ↗</a>
            </div>
          </div>
          <p className="dim" style={{ margin: "0 0 12px", fontSize: "0.86rem" }}>{t.ecoDesc}</p>
          <div className="eco-grid">
            <div className="eco-box">
              <div className="eco-box-head">
                <span className="mono">{t.ecoCurl}</span>
                <button className="ghost sm-btn" onClick={() => void copyText("curl", CURL_402_SNIPPET)}>{copiedId === "curl" ? t.copied : t.copy}</button>
              </div>
              <pre className="json mono">{CURL_402_SNIPPET}</pre>
            </div>
            <div className="eco-box">
              <div className="eco-box-head">
                <span className="mono">{t.ecoSdk}</span>
                <button className="ghost sm-btn" onClick={() => void copyText("sdk", SDK_SNIPPET)}>{copiedId === "sdk" ? t.copied : t.copy}</button>
              </div>
              <pre className="json mono">{SDK_SNIPPET}</pre>
            </div>
            <div className="eco-box">
              <div className="eco-box-head">
                <span className="mono">{t.ecoMcp}</span>
                <button className="ghost sm-btn" onClick={() => void copyText("mcp", MCP_SNIPPET)}>{copiedId === "mcp" ? t.copied : t.copy}</button>
              </div>
              <pre className="json mono">{MCP_SNIPPET}</pre>
            </div>
          </div>
        </div>
      </main>

      <footer>
        {t.footer.split("github.com/garib7/vericall-stellar-p30")[0]}
        <a href="https://github.com/garib7/vericall-stellar-p30" target="_blank" rel="noreferrer">
          github.com/garib7/vericall-stellar-p30
        </a>
        {t.footer.split("github.com/garib7/vericall-stellar-p30")[1] || ""}
      </footer>
    </div>
  );
}
