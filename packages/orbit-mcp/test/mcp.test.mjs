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
      } else if (req.url === "/api/run") {
        res.end(JSON.stringify({ escrowId: "99", state: "Released", provider: "oracle" }));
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

test("MCP stdio server handles initialize, tools/list, tools/call, and unknown methods", async () => {
  const { server, received, baseUrl } = await startMockApi();
  const child = spawn(process.execPath, [MCP_BIN], {
    env: { ...process.env, ORBIT_BASE_URL: baseUrl },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  rl.on("line", (line) => {
    const msg = JSON.parse(line);
    const resolve = pending.get(msg.id);
    if (resolve) {
      pending.delete(msg.id);
      resolve(msg);
    }
  });

  const sendReq = (id, method, params) =>
    new Promise((resolve) => {
      pending.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  try {
    const init = await sendReq(1, "initialize", { protocolVersion: "2024-11-05" });
    assert.equal(init.result.serverInfo.name, "orbit-escrow-mcp");

    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

    const list = await sendReq(2, "tools/list", {});
    assert.equal(list.result.tools.length, 6);
    const names = list.result.tools.map((t) => t.name);
    assert.ok(names.includes("orbit_discover"));
    assert.ok(names.includes("orbit_call_provider"));
    assert.ok(names.includes("orbit_run_sponsored"));

    const disc = await sendReq(3, "tools/call", { name: "orbit_discover", arguments: {} });
    assert.equal(disc.result.isError, false);
    assert.equal(JSON.parse(disc.result.content[0].text).contractId, "CTEST123");

    const run = await sendReq(4, "tools/call", {
      name: "orbit_call_provider",
      arguments: { provider: "oracle", fault: "none" },
    });
    assert.equal(run.result.isError, false);
    assert.equal(JSON.parse(run.result.content[0].text).state, "Released");

    const unk = await sendReq(5, "does/not/exist", {});
    assert.equal(unk.error.code, -32601);

    assert.equal(received[0].url, "/.well-known/x402");
    assert.equal(received[1].url, "/api/run");
    assert.deepEqual(received[1].body, { provider: "oracle", fault: "none" });
  } finally {
    child.stdin.end();
    await new Promise((resolve) => child.once("close", resolve));
    server.close();
  }
});
