/** Live data providers. Every number comes from a real public API at call time. */

const timeout = (ms: number) => AbortSignal.timeout(ms);
const CACHE_TTL_MS = 5000;
const cache = new Map<string, { at: number; body: ProviderBody }>();

async function getJson(url: string, headers: Record<string, string> = {}) {
  const r = await fetch(url, { headers, signal: timeout(4500), cache: "no-store" });
  if (!r.ok) throw new Error(`${new URL(url).host} HTTP ${r.status}`);
  return r.json();
}

function asFiniteNumber(raw: unknown, label: string): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) throw new Error(`${label} returned non-finite value`);
  return n;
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

/** Exported for unit testing (verifies NaN / non-finite readings never bypass quorum/spread checks). */
export function finish(
  provider: ProviderBody["provider"],
  unit: string,
  quorum: number,
  maxSpread: number,
  readings: Reading[]
): ProviderBody {
  const vals = readings
    .filter((r) => typeof r.value === "number" && Number.isFinite(r.value))
    .map((r) => r.value as number);
  const ok = vals.length;
  const med = ok ? median(vals) : null;
  const spread = ok ? Math.max(...vals) - Math.min(...vals) : null;
  let quality_ok = true;
  let note = "quorum reached, sources agree";
  if (ok < quorum) {
    quality_ok = false;
    note = `only ${ok}/${quorum} sources answered`;
  } else if (spread === null || !Number.isFinite(spread) || spread > maxSpread) {
    quality_ok = false;
    note = `sources disagree: spread ${spread !== null ? spread.toFixed(2) : "invalid"} > ${maxSpread}`;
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

export async function oracleProvider(): Promise<ProviderBody> {
  const cached = cache.get("oracle");
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.body;

  const readings = await collect([
    ["Bitstamp", async () => asFiniteNumber((await getJson("https://www.bitstamp.net/api/v2/ticker/btcusd/")).last, "Bitstamp")],
    ["Coinbase", async () => asFiniteNumber((await getJson("https://api.coinbase.com/v2/prices/BTC-USD/spot")).data?.amount, "Coinbase")],
    ["CoinGecko", async () => asFiniteNumber((await getJson("https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd")).bitcoin?.usd, "CoinGecko")],
    ["CoinPaprika", async () => asFiniteNumber((await getJson("https://api.coinpaprika.com/v1/tickers/btc-bitcoin")).quotes?.USD?.price, "CoinPaprika")],
    ["MEXC", async () => asFiniteNumber((await getJson("https://api.mexc.com/api/v3/ticker/price?symbol=BTCUSDT")).price, "MEXC")],
  ]);
  const body = finish("oracle", "USD/BTC", 3, 150, readings);
  if (body.quality_ok) cache.set("oracle", { at: Date.now(), body });
  return body;
}

const IST = { lat: 41.0082, lon: 28.9784 };

export function clampDrift(raw: number): number {
  if (!Number.isFinite(raw)) return 0;
  return Math.max(-50, Math.min(50, raw));
}

export async function weatherProvider(driftC = 0): Promise<ProviderBody> {
  const safeDrift = clampDrift(driftC);
  if (safeDrift === 0) {
    const cached = cache.get("weather");
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.body;
  }

  const om = async (model: string) =>
    asFiniteNumber(
      (await getJson(`https://api.open-meteo.com/v1/${model}?latitude=${IST.lat}&longitude=${IST.lon}&current=temperature_2m`)).current
        ?.temperature_2m,
      model
    );
  const readings = await collect([
    [
      "MET Norway",
      async () =>
        asFiniteNumber(
          (
            await getJson(
              `https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=${IST.lat}&lon=${IST.lon}`,
              { "User-Agent": "orbit-escrow-hackathon/0.2 github.com/garib7/vericall-stellar-p30" }
            )
          ).properties?.timeseries?.[0]?.data?.instant?.details?.air_temperature,
          "MET Norway"
        ),
    ],
    ["DWD ICON", () => om("dwd-icon")],
    ["NOAA GFS", () => om("gfs")],
  ]);
  if (safeDrift && readings[2].value !== null) readings[2].value += safeDrift;
  const body = finish("weather", "°C Istanbul", 3, 3, readings);
  if (safeDrift === 0 && body.quality_ok) cache.set("weather", { at: Date.now(), body });
  return body;
}
