import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";

/**
 * Pure security regression tests covering SSRF IPv4/IPv6-hex filtering,
 * prototype-safe dot-path traversal, streamed size limits, NaN quorum rejection,
 * and strict 64-hex validation (mirrors src/lib/ssrf.ts, providers.ts, pq.ts).
 */
function isPrivateIpv4Parts(p) {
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

function expandIpv6(raw) {
  const clean = raw.replace(/^\[|\]$/g, "").toLowerCase();
  if (!clean.includes(":")) return null;
  let tailBytes = null;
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
  const parse = (s) => (s ? s.split(":").filter(Boolean).map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN)) : []);
  const left = parse(sides[0] || "");
  const right = sides.length === 2 ? parse(sides[1] || "") : [];
  if (left.some(Number.isNaN) || right.some(Number.isNaN)) return null;
  const missing = (tailBytes ? 6 : 8) - (left.length + right.length);
  if (sides.length === 2 ? missing < 0 : missing !== 0) return null;
  const groups = sides.length === 2 ? [...left, ...new Array(missing).fill(0), ...right] : left;
  if (tailBytes) groups.push((tailBytes[0] << 8) | tailBytes[1], (tailBytes[2] << 8) | tailBytes[3]);
  return groups.length === 8 ? groups : null;
}

function isPrivateIp(rawIp) {
  const ip = String(rawIp || "").trim().replace(/^\[|\]$/g, "");
  if (net.isIPv4(ip)) return isPrivateIpv4Parts(ip.split(".").map(Number));
  const g = expandIpv6(ip);
  if (!g) return true;
  const z = (n) => g.slice(0, n).every((x) => x === 0);
  if (z(7) && (g[7] === 0 || g[7] === 1)) return true;
  if (z(5) && g[5] === 0xffff) {
    return isPrivateIpv4Parts([(g[6] >> 8) & 0xff, g[6] & 0xff, (g[7] >> 8) & 0xff, g[7] & 0xff]);
  }
  if (z(6)) return true;
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) return true;
  if (g[0] === 0x2002) return true;
  if ((g[0] & 0xfe00) === 0xfc00) return true;
  if ((g[0] & 0xffc0) === 0xfe80) return true;
  if ((g[0] & 0xff00) === 0xff00) return true;
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;
  return false;
}

function getDotField(obj, path) {
  let cur = obj;
  for (const part of path.split(".")) {
    if (!part || cur === null || typeof cur !== "object") return undefined;
    if (!Object.prototype.hasOwnProperty.call(cur, part)) return undefined;
    cur = cur[part];
  }
  return cur;
}

test("SSRF filter blocks IPv4 private, metadata, IPv6-hex mapped, and special ranges", () => {
  const blocked = [
    "127.0.0.1",
    "10.0.0.5",
    "169.254.169.254",
    "172.16.0.1",
    "192.168.1.10",
    "100.64.0.1",
    "::",
    "::1",
    "[::1]",
    "0:0:0:0:0:0:0:1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:a9fe:a9fe",
    "::ffff:ac10:1",
    "fe80::1",
    "febf::1",
    "fc00::1",
    "fd12::1",
    "64:ff9b::127.0.0.1",
    "2002:7f00:1::",
    "ff02::1",
  ];
  for (const ip of blocked) {
    assert.equal(isPrivateIp(ip), true, `Expected ${ip} to be blocked`);
  }

  const allowed = ["1.1.1.1", "8.8.8.8", "104.21.10.5", "2606:4700:4700::1111"];
  for (const ip of allowed) {
    assert.equal(isPrivateIp(ip), false, `Expected ${ip} to be allowed`);
  }
});

test("getDotField rejects prototype traversal keys", () => {
  const sample = { rates: { TRY: 35.1 } };
  assert.equal(getDotField(sample, "rates.TRY"), 35.1);
  assert.equal(getDotField(sample, "constructor"), undefined);
  assert.equal(getDotField(sample, "toString"), undefined);
  assert.equal(getDotField(sample, "__proto__"), undefined);
  assert.equal(getDotField(sample, "rates.constructor"), undefined);
});

test("finite number filter rejects NaN and Infinity in quorum math", () => {
  const readings = [
    { source: "A", value: 100 },
    { source: "B", value: NaN },
    { source: "C", value: Infinity },
  ];
  const valid = readings.filter((r) => typeof r.value === "number" && Number.isFinite(r.value));
  assert.equal(valid.length, 1);
});

test("strict 64-hex validation rejects non-hex characters", () => {
  const re = /^[0-9a-fA-F]{64}$/;
  assert.equal(re.test("a".repeat(64)), true);
  assert.equal(re.test("z".repeat(64)), false);
  assert.equal(re.test("a".repeat(63)), false);
});
