import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MCP_BIN = path.join(HERE, "..", "index.mjs");

function startMockApi() {
  const received = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      received.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : null });
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url === "/.well-known/x402") {
        res.end(JSON.stringify({ x402Version: 1, protocol: "orbit-escrow", contractId: "CTEST123" }));
      } else if (req.url?.startsWith("/api/state")) {
        res.end(JSON.stringify({ version: "2.3.0", treasuryXlm: 0 }));
      } else if (req.url?.startsWith("/api/escrows")) {
        res.end(JSON.stringify({ escrows: [] }));
      } else if (req.url === "/api/run") {
        res.end(JSON.stringify({ escrowId: "99", state: "Released", provider: "oracle" }));
      } else if (req.url === "/api/custom") {
        res.end(JSON.stringify({ escrowId: "100", state: "Released", provider: "custom" }));
      } else if (req.url === "/api/controls") {
        res.end(JSON.stringify({ escrowId: "101", state: "Released", fault: "sponsored" }));
      } else {
        res.end(JSON.stringify({ ok: true }));
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, received, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function runSuite(forceInline) {
  const { server, baseUrl } = await startMockApi();
  const child = spawn(process.execPath, [MCP_BIN], {
    env: { ...process.env, ORBIT_BASE_URL: baseUrl, ...(forceInline ? { ORBIT_MCP_FORCE_INLINE: "1" } : {}) },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  let unsolicited = 0;
  rl.on("line", (line) => {
    const msg = JSON.parse(line);
    const resolve = pending.get(msg.id);
    if (resolve) {
      pending.delete(msg.id);
      resolve(msg);
    } else if (msg.id !== null) {
      unsolicited += 1;
    }
  });
  const sendReq = (id, method, params) =>
    new Promise((resolve) => {
      pending.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  try {
    const init = await sendReq(0, "initialize", { protocolVersion: "2099-01-01" });
    assert.equal(init.id, 0);
    assert.equal(init.result.protocolVersion, "2024-11-05");
    assert.equal(init.result.serverInfo.version, "2.3.0");

    // Notifications must produce zero reply
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "custom/notification" })}\n`);

    const ping = await sendReq(1, "ping", {});
    assert.deepEqual(ping.result, {});

    const list = await sendReq(2, "tools/list", {});
    assert.equal(list.result.tools.length, 6);

    for (const [id, name, args] of [
      [3, "orbit_discover", {}],
      [4, "orbit_get_state", { payer: "GTEST" }],
      [5, "orbit_list_escrows", { limit: 5 }],
      [6, "orbit_call_provider", { provider: "oracle", fault: "none" }],
      [7, "orbit_call_custom_api", { url: "https://open.er-api.com/v6/latest/USD", requiredFields: ["result"], maxPriceXlm: 0.5, maxLatencyMs: 5000 }],
      [8, "orbit_run_sponsored", { provider: "weather" }],
    ]) {
      const r = await sendReq(id, "tools/call", { name, arguments: args });
      assert.equal(r.result.isError, false, `${name} failed`);
      if (name === "orbit_call_custom_api") {
        const framed = JSON.parse(r.result.content[0].text);
        assert.equal(framed.untrustedExternalData, true);
        assert.equal(framed.contentTrust, "external-untrusted");
        assert.match(framed.securityNotice, /untrusted data/i);
        assert.equal(framed.result.escrowId, "100");
      }
    }

    // Strict -32602 validation checks
    const badExtra = await sendReq(9, "tools/call", { name: "orbit_discover", arguments: { foo: 1 } });
    assert.equal(badExtra.error.code, -32602);
    const badLimit = await sendReq(10, "tools/call", { name: "orbit_list_escrows", arguments: { limit: "5" } });
    assert.equal(badLimit.error.code, -32602);
    const badDrift = await sendReq(11, "tools/call", { name: "orbit_call_provider", arguments: { provider: "oracle", fault: "drift" } });
    assert.equal(badDrift.error.code, -32602);
    const badUnknown = await sendReq(12, "tools/call", { name: "does_not_exist", arguments: {} });
    assert.equal(badUnknown.error.code, -32602);
    const badCustomCap = await sendReq(14, "tools/call", { name: "orbit_call_custom_api", arguments: { url: "https://open.er-api.com/v6/latest/USD", maxPriceXlm: -1 } });
    assert.equal(badCustomCap.error.code, -32602);
    const badCustomSla = await sendReq(15, "tools/call", { name: "orbit_call_custom_api", arguments: { url: "https://open.er-api.com/v6/latest/USD", maxLatencyMs: 999999 } });
    assert.equal(badCustomSla.error.code, -32602);
    const unkMethod = await sendReq(13, "does/not/exist", {});
    assert.equal(unkMethod.error.code, -32601);

    assert.equal(unsolicited, 0);
  } finally {
    child.stdin.end();
    await new Promise((resolve) => child.once("close", resolve));
    server.close();
  }
}

test("MCP stdio server (SDK mode): all 6 tools, id:0, silent notifications & -32602 validation", () => runSuite(false));
test("MCP stdio server (standalone InlineOrbitClient fallback): all 6 tools & parity", () => runSuite(true));
