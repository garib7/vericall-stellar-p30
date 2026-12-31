/** Live data providers. Every number comes from a real public API at call time. */

const timeout = (ms: number) => AbortSignal.timeout(ms);
const CACHE_TTL_MS = 5000;
const readingCache = new Map<string, { at: number; readings: Reading[] }>();
const inflight = new Map<string, Promise<Reading[]>>();

/** Per-source timeout kept strictly below oracle's 3,500 ms SLA to prevent straggler-induced slashing. */
async function getJson(url: string, headers: Record<string, string> = {}, timeoutMs = 2200) {
  const r = await fetch(url, { headers, signal: timeout(timeoutMs), cache: "no-store" });
  if (!r.ok) throw new Error(`${new URL(url).host} HTTP ${r.status}`);
  return r.json();
}

/**
 * Strictly parse finite numbers (Audit H-6 fix: rejects null, "", whitespace, booleans,
 * and arrays so missing upstream fields NEVER silently coerce to 0).
 */
export function asFiniteNumber(raw: unknown, label: string): number {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) throw new Error(`${label} returned non-finite value`);
    return raw;
  }
  if (typeof raw === "string" && raw.trim() !== "") {
    const n = Number(raw);
    if (Number.isFinite(n)) return n;
  }
  throw new Error(`${label} returned invalid numeric value`);
}

const median = (a: number[]) => {
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

export interface Reading {
  source: string;
  value: number | null;
  error?: string;
}

export interface ProviderBody {
  provider: "oracle" | "weather";
  readings: Reading[];
  median: number | null;
  spread: number | null;
  unit: string;
  sources_ok: number;
  quorum: number;
  quality_ok: boolean;
  quality_note: string;
  fetched_at: string;
}

async function collect(jobs: [string, () => Promise<number>][]): Promise<Reading[]> {
  const res = await Promise.allSettled(jobs.map(([, f]) => f()));
  return res.map((r, i) =>
    r.status === "fulfilled" && Number.isFinite(r.value)
      ? { source: jobs[i][0], value: r.value }
      : {
          source: jobs[i][0],
          value: null,
          error:
            r.status === "rejected"
              ? String(r.reason?.message ?? r.reason)
              : "non-finite reading",
        }
  );
}

/** Cached + single-flight deduplicated upstream reader (bypassable for live SLA-measured paid calls). */
async function collectCached(
  key: string,
  quorum: number,
  fetcher: () => Promise<Reading[]>,
  bypassCache = false
): Promise<Reading[]> {
  if (!bypassCache) {
    const cached = readingCache.get(key);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
      return cached.readings.map((r) => ({ ...r }));
    }
  }
  let p = bypassCache ? undefined : inflight.get(key);
  if (!p) {
    p = fetcher()
      .then((readings) => {
        const okCount = readings.filter((r) => typeof r.value === "number" && Number.isFinite(r.value)).length;
        if (okCount >= quorum) {
          readingCache.set(key, { at: Date.now(), readings });
        }
        return readings;
      })
      .finally(() => {
        if (!bypassCache) inflight.delete(key);
      });
    if (!bypassCache) inflight.set(key, p);
  }
  const readings = await p;
  return readings.map((r) => ({ ...r }));
}

/**
 * Evaluate quorum and spread quality.
 * Supports either absolute `maxSpread` (e.g., 3 °C for weather) or relative `maxSpreadPct`
 * (e.g., 0.005 = 0.5% for BTC oracle so normal price volatility never causes false slashing).
 */
export function finish(
  provider: ProviderBody["provider"],
  unit: string,
  quorum: number,
  maxSpread: number,
  readings: Reading[],
  opts?: { maxSpreadPct?: number }
): ProviderBody {
  const vals = readings
    .filter((r) => typeof r.value === "number" && Number.isFinite(r.value))
    .map((r) => r.value as number);
  const ok = vals.length;
  const med = ok ? median(vals) : null;
  const spread = ok ? Math.max(...vals) - Math.min(...vals) : null;
  const effectiveMaxSpread =
    opts?.maxSpreadPct !== undefined && med !== null && med > 0
      ? Math.max(maxSpread, Math.abs(med) * opts.maxSpreadPct)
      : maxSpread;

  let quality_ok = true;
  let note = "quorum reached, sources agree";
  if (ok < quorum) {
    quality_ok = false;
    note = `only ${ok}/${quorum} sources answered`;
  } else if (spread === null || !Number.isFinite(spread) || spread > effectiveMaxSpread) {
    quality_ok = false;
    note = `sources disagree: spread ${spread !== null ? spread.toFixed(2) : "invalid"} > ${effectiveMaxSpread.toFixed(2)}`;
  }
  return {
    provider,
    readings,
    median: med,
    spread,
    unit,
    sources_ok: ok,
    quorum,
    quality_ok,
    quality_note: note,
    fetched_at: new Date().toISOString(),
  };
}

export async function oracleProvider(bypassCache = false): Promise<ProviderBody> {
  const readings = await collectCached(
    "oracle",
    3,
    () =>
      collect([
        ["Bitstamp", async () => asFiniteNumber((await getJson("https://www.bitstamp.net/api/v2/ticker/btcusd/")).last, "Bitstamp")],
        ["Coinbase", async () => asFiniteNumber((await getJson("https://api.coinbase.com/v2/prices/BTC-USD/spot")).data?.amount, "Coinbase")],
        ["CoinGecko", async () => asFiniteNumber((await getJson("https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd")).bitcoin?.usd, "CoinGecko")],
        ["CoinPaprika", async () => asFiniteNumber((await getJson("https://api.coinpaprika.com/v1/tickers/btc-bitcoin")).quotes?.USD?.price, "CoinPaprika")],
        ["MEXC", async () => asFiniteNumber((await getJson("https://api.mexc.com/api/v3/ticker/price?symbol=BTCUSDT")).price, "MEXC")],
      ]),
    bypassCache
  );
  // Relative 0.5% spread guard (minimum $150) avoids false slashing during normal BTC volatility
  return finish("oracle", "USD/BTC", 3, 150, readings, { maxSpreadPct: 0.005 });
}

const IST = { lat: 41.0082, lon: 28.9784 };

export function clampDrift(raw: number): number {
  if (!Number.isFinite(raw)) return 0;
  return Math.max(-50, Math.min(50, raw));
}

export async function weatherProvider(driftC = 0, bypassCache = false): Promise<ProviderBody> {
  const safeDrift = clampDrift(driftC);
  const readings = await collectCached(
    "weather",
    3,
    () => {
      const om = async (model: string) =>
        asFiniteNumber(
          (await getJson(`https://api.open-meteo.com/v1/${model}?latitude=${IST.lat}&longitude=${IST.lon}&current=temperature_2m`, {}, 3500)).current
            ?.temperature_2m,
          model
        );
      return collect([
        [
          "MET Norway",
          async () =>
            asFiniteNumber(
              (
                await getJson(
                  `https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=${IST.lat}&lon=${IST.lon}`,
                  { "User-Agent": "orbit-escrow/2.3 github.com/garib7/vericall-stellar-p30" },
                  3500
                )
              ).properties?.timeseries?.[0]?.data?.instant?.details?.air_temperature,
              "MET Norway"
            ),
        ],
        ["DWD ICON", () => om("dwd-icon")],
        ["NOAA GFS", () => om("gfs")],
      ]);
    },
    bypassCache
  );

  if (safeDrift && readings[2]?.value !== null) {
    readings[2].value += safeDrift;
  }
  return finish("weather", "°C Istanbul", 3, 3, readings);
}
