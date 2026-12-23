import dns from "node:dns/promises";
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
 * Returns true for loopback, private, link-local, multicast, unspecified, documentation,
 * NAT64, 6to4, and IPv4-mapped IPv6 (both dotted `::ffff:127.0.0.1` and hex `::ffff:7f00:1`).
 */
export function isPrivateIp(rawIp: string): boolean {
  const ip = String(rawIp || "").trim().replace(/^\[|\]$/g, "");
  if (net.isIPv4(ip)) {
    return isPrivateIpv4Parts(ip.split(".").map(Number));
  }
  const g = expandIpv6(ip);
  if (!g) return true; // Fail closed on unparseable IP literals

  const isZeroPrefix = (n: number) => g.slice(0, n).every((x) => x === 0);

  // Unspecified :: and loopback ::1 (including non-canonical 0:0:0:0:0:0:0:1)
  if (isZeroPrefix(7) && (g[7] === 0 || g[7] === 1)) return true;

  // IPv4-mapped ::ffff:0:0/96 (both dotted and hex normalized)
  if (isZeroPrefix(5) && g[5] === 0xffff) {
    const v4 = [(g[6] >> 8) & 0xff, g[6] & 0xff, (g[7] >> 8) & 0xff, g[7] & 0xff];
    return isPrivateIpv4Parts(v4);
  }

  // IPv4-compatible ::/96 (deprecated, can map private IPv4)
  if (isZeroPrefix(6)) return true;

  // NAT64 well-known prefix 64:ff9b::/96 (embeds IPv4 in last 32 bits)
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return true;
  }

  // 6to4 2002::/16 (embeds IPv4)
  if (g[0] === 0x2002) return true;

  // Unique Local fc00::/7
  if ((g[0] & 0xfe00) === 0xfc00) return true;

  // Link-local fe80::/10 (fe80..febf)
  if ((g[0] & 0xffc0) === 0xfe80) return true;

  // Multicast ff00::/8
  if ((g[0] & 0xff00) === 0xff00) return true;

  // Documentation 2001:db8::/32
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;

  return false;
}

export async function assertSafeHttpsUrl(
  raw: string,
  lookupFn: (host: string) => Promise<{ address: string }[]> = (host) => dns.lookup(host, { all: true })
): Promise<{ url: URL; resolvedIps: string[] }> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("Invalid URL format");
  }
  if (u.protocol !== "https:") throw new Error("Only https:// URLs are allowed");
  if (u.username || u.password) throw new Error("Credentials in URL are not allowed");
  if (u.port && u.port !== "443") throw new Error("Only standard HTTPS port 443 is allowed");

  const host = u.hostname.toLowerCase();
  const bareHost = host.replace(/^\[|\]$/g, "");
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
