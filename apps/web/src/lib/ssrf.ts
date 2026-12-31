import dns from "node:dns/promises";
import https from "node:https";
import net from "node:net";

export const DEFAULT_MAX_BYTES = 256 * 1024;
const BLOCKED_HOST_SUFFIXES = [".local", ".internal", ".localhost", ".arpa", ".home"];

function isPrivateIpv4Parts(p: number[]): boolean {
  if (p.length !== 4 || p.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return true;
  if (p[0] === 0 || p[0] === 10 || p[0] === 127) return true;
  if (p[0] === 169 && p[1] === 254) return true;
  if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
  if (p[0] === 192 && p[1] === 168) return true;
  if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true;
  if (p[0] === 192 && p[1] === 0 && (p[2] === 0 || p[2] === 2)) return true;
  if (p[0] === 192 && p[1] === 88 && p[2] === 99) return true; // 6to4 relay anycast
  if (p[0] === 198 && (p[1] === 18 || p[1] === 19)) return true;
  if (p[0] === 198 && p[1] === 51 && p[2] === 100) return true;
  if (p[0] === 203 && p[1] === 0 && p[2] === 113) return true;
  if (p[0] >= 224) return true;
  return false;
}

/** Expand an IPv6 literal (with or without brackets / dotted IPv4 tail) into 8 16-bit hextets. */
function expandIpv6(raw: string): number[] | null {
  const clean = raw.replace(/^\[|\]$/g, "").toLowerCase();
  if (!clean.includes(":")) return null;

  let tailBytes: number[] | null = null;
  let headStr = clean;
  const lastColon = clean.lastIndexOf(":");
  const maybeV4 = clean.slice(lastColon + 1);
  if (maybeV4.includes(".") && net.isIPv4(maybeV4)) {
    tailBytes = maybeV4.split(".").map(Number);
    headStr = clean.slice(0, lastColon);
    if (headStr.endsWith(":")) headStr += ":";
  }

  const sides = headStr.split("::");
  if (sides.length > 2) return null;

  const parseGroups = (s: string) =>
    s
      ? s
          .split(":")
          .filter((x) => x.length > 0)
          .map((g) => {
            if (!/^[0-9a-f]{1,4}$/.test(g)) return NaN;
            return parseInt(g, 16);
          })
      : [];

  const left = parseGroups(sides[0] || "");
  const right = sides.length === 2 ? parseGroups(sides[1] || "") : [];
  if (left.some(Number.isNaN) || right.some(Number.isNaN)) return null;

  const targetGroups = tailBytes ? 6 : 8;
  const missing = targetGroups - (left.length + right.length);
  if (sides.length === 2 ? missing < 0 : missing !== 0) return null;

  const groups = sides.length === 2 ? [...left, ...new Array(missing).fill(0), ...right] : left;
  if (tailBytes) {
    groups.push((tailBytes[0] << 8) | tailBytes[1], (tailBytes[2] << 8) | tailBytes[3]);
  }
  return groups.length === 8 ? groups : null;
}

/**
 * Returns true for loopback, private, link-local, site-local, multicast, unspecified, documentation,
 * NAT64 (well-known + local RFC 8215), Teredo, 6to4, ORCHID, Discard, Benchmarking, IPv4-translated
 * (::ffff:0:0:0/96), and IPv4-mapped IPv6 (both dotted `::ffff:127.0.0.1` and hex `::ffff:7f00:1`).
 */
export function isPrivateIp(rawIp: string): boolean {
  const ip = String(rawIp || "").trim().replace(/^\[|\]$/g, "");
  if (net.isIPv4(ip)) {
    return isPrivateIpv4Parts(ip.split(".").map(Number));
  }
  const g = expandIpv6(ip);
  if (!g) return true; // Fail closed on unparseable IP literals

  const isZeroPrefix = (n: number) => g.slice(0, n).every((x) => x === 0);

  // Unspecified :: and loopback ::1
  if (isZeroPrefix(7) && (g[7] === 0 || g[7] === 1)) return true;

  // IPv4-mapped ::ffff:0:0/96
  if (isZeroPrefix(5) && g[5] === 0xffff) {
    const v4 = [(g[6] >> 8) & 0xff, g[6] & 0xff, (g[7] >> 8) & 0xff, g[7] & 0xff];
    return isPrivateIpv4Parts(v4);
  }

  // IPv4-translated ::ffff:0:0:0/96 (RFC 2765)
  if (isZeroPrefix(4) && g[4] === 0xffff && g[5] === 0) {
    const v4 = [(g[6] >> 8) & 0xff, g[6] & 0xff, (g[7] >> 8) & 0xff, g[7] & 0xff];
    return isPrivateIpv4Parts(v4);
  }

  // IPv4-compatible ::/96 (deprecated)
  if (isZeroPrefix(6)) return true;

  // Discard-Only 100::/64 (RFC 6666)
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;

  // NAT64 well-known 64:ff9b::/96 & local-use 64:ff9b:1::/48 (RFC 8215)
  if (g[0] === 0x0064 && g[1] === 0xff9b && (g[2] === 1 || (g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0))) {
    return true;
  }

  // Teredo 2001::/32 (embeds IPv4), Benchmarking 2001:2::/48, ORCHID 2001:10::/28 & 2001:20::/28, Documentation 2001:db8::/32
  if (g[0] === 0x2001) {
    if (g[1] === 0x0000) return true;
    if (g[1] === 0x0002 && g[2] === 0x0000) return true;
    if ((g[1] & 0xfff0) === 0x0010 || (g[1] & 0xfff0) === 0x0020) return true;
    if (g[1] === 0x0db8) return true;
  }

  // 6to4 2002::/16 (embeds IPv4)
  if (g[0] === 0x2002) return true;

  // Unique Local fc00::/7
  if ((g[0] & 0xfe00) === 0xfc00) return true;

  // Link-local fe80::/10 and deprecated site-local fec0::/10
  if ((g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0) return true;

  // Multicast ff00::/8
  if ((g[0] & 0xff00) === 0xff00) return true;

  return false;
}

export async function assertSafeHttpsUrl(
  raw: string,
  lookupFn: (host: string) => Promise<{ address: string }[]> = (host) => dns.lookup(host, { all: true })
): Promise<{ url: URL; resolvedIps: string[] }> {
  if (!raw || raw.length > 2048) {
    throw new Error("URL must be non-empty and at most 2048 characters");
  }
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("Invalid URL format");
  }
  if (u.protocol !== "https:") throw new Error("Only https:// URLs are allowed");
  if (u.username || u.password) throw new Error("Credentials in URL are not allowed");
  if (u.port && u.port !== "443") throw new Error("Only standard HTTPS port 443 is allowed");

  // Strip IPv6 brackets AND trailing dots (blocks localhost., metadata.google.internal.)
  const bareHost = u.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!bareHost) throw new Error("Invalid hostname");
  if (bareHost === "localhost" || BLOCKED_HOST_SUFFIXES.some((s) => bareHost.endsWith(s))) {
    throw new Error("Local/internal hostnames are blocked (SSRF protection)");
  }
  if (net.isIP(bareHost)) {
    if (isPrivateIp(bareHost)) {
      throw new Error("Private IP addresses are blocked (SSRF protection)");
    }
    return { url: u, resolvedIps: [bareHost] };
  }
  const addrs = await lookupFn(bareHost);
  if (!addrs.length) throw new Error("Could not resolve hostname");
  const resolvedIps: string[] = [];
  for (const a of addrs) {
    if (isPrivateIp(a.address)) {
      throw new Error(`Resolved IP ${a.address} is private (SSRF protection)`);
    }
    resolvedIps.push(a.address);
  }
  return { url: u, resolvedIps };
}

/** Prototype-safe dot-path reader (blocks constructor / __proto__ / toString traversal). */
export function getDotField(obj: Record<string, unknown>, path: string): unknown {
  let cur: unknown = obj;
  for (const part of path.split(".")) {
    if (!part || cur === null || typeof cur !== "object") return undefined;
    if (!Object.prototype.hasOwnProperty.call(cur, part)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/** Stream-read a Fetch Response up to `maxBytes` and abort immediately if exceeded (prevents OOM). */
export async function readTextWithLimit(res: Response, maxBytes = DEFAULT_MAX_BYTES): Promise<string> {
  if (!res.body) {
    const txt = await res.text();
    if (Buffer.byteLength(txt, "utf8") > maxBytes) {
      throw new Error(`Response exceeded ${maxBytes} bytes limit`);
    }
    return txt;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel("response_too_large").catch(() => {});
      throw new Error(`Response exceeded ${maxBytes} bytes limit`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}

/**
 * Socket-pinned HTTPS GET (eliminates DNS-rebinding TOCTOU between assertSafeHttpsUrl and TCP connect).
 * Preserves original hostname for TLS SNI + certificate validation, refuses redirects, enforces
 * timeout and streaming byte limit.
 */
export async function pinnedHttpsGet(
  target: URL,
  pinnedIp: string,
  opts: { timeoutMs?: number; maxBytes?: number; headers?: Record<string, string> } = {}
): Promise<{ status: number; contentType: string; text: string }> {
  const family = net.isIPv6(pinnedIp) ? 6 : 4;
  const timeoutMs = opts.timeoutMs ?? 4500;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const sniHost = target.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");

  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err: Error | null, res?: { status: number; contentType: string; text: string }) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(res!);
    };

    const req = https.request(
      {
        protocol: "https:",
        hostname: sniHost,
        port: 443,
        path: `${target.pathname}${target.search}`,
        method: "GET",
        servername: net.isIP(sniHost) ? undefined : sniHost,
        rejectUnauthorized: true,
        headers: {
          Host: sniHost,
          Accept: "application/json",
          "User-Agent": "orbit-escrow-gateway/2.2",
          ...(opts.headers || {}),
        },
        lookup: (_hostname, lookupOpts, cb) => {
          const all = typeof lookupOpts === "object" && lookupOpts && "all" in lookupOpts && Boolean(lookupOpts.all);
          if (all) {
            (cb as (err: NodeJS.ErrnoException | null, addresses: { address: string; family: number }[]) => void)(
              null,
              [{ address: pinnedIp, family }]
            );
          } else {
            (cb as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(
              null,
              pinnedIp,
              family
            );
          }
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          req.destroy();
          done(new Error(`Redirects are not allowed (HTTP ${status})`));
          return;
        }
        const contentType = String(res.headers["content-type"] || "");
        const chunks: Buffer[] = [];
        let total = 0;

        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > maxBytes) {
            res.destroy();
            req.destroy();
            done(new Error(`Response exceeded ${maxBytes} bytes limit`));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          done(null, { status, contentType, text: Buffer.concat(chunks).toString("utf8") });
        });
        res.on("error", (err) => done(err));
      }
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Upstream timed out after ${timeoutMs} ms`));
    });
    req.on("error", (err) => done(err));
    req.end();
  });
}
