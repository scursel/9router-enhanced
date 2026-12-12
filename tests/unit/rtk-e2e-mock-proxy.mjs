// Local MITM-style mock proxy for the RTK e2e harness (tests/unit/rtk-e2e-harness.mjs).
//
// Why a proxy at all: open-sse executors do not use the global fetch —
// proxyAwareFetch() (open-sse/utils/proxyFetch.js) calls undici directly with an
// explicit dispatcher, and for a few hosts (MITM_BYPASS_HOSTS) it falls back to a
// raw-socket request if the proxy path fails. Replacing globalThis.fetch would
// therefore neither intercept those calls nor guarantee "no external network".
//
// Instead the harness points the test server's HTTP(S)_PROXY at this proxy and
// trusts an ephemeral CA (NODE_EXTRA_CA_CERTS) generated for the run. Every
// CONNECT tunnel is terminated locally with a per-host certificate signed by
// that CA and answered with a synthetic 400 — the request never leaves the
// machine, and the proxy path succeeds so no direct-bypass fallback can fire.
// Plain-HTTP absolute-form requests (and any non-CONNECT request) get the same
// synthetic 400. Request paths, bodies and headers are never read beyond the
// header terminator needed to answer, and never logged; only per-host counts
// are kept for the harness summary.
import http from "node:http";
import tls from "node:tls";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const MOCK_BODY = JSON.stringify({
  error: { message: "mocked upstream (rtk e2e harness): external network disabled" },
});
const MOCK_RESPONSE =
  "HTTP/1.1 400 Bad Request\r\n" +
  "content-type: application/json\r\n" +
  `content-length: ${Buffer.byteLength(MOCK_BODY)}\r\n` +
  "connection: close\r\n\r\n" +
  MOCK_BODY;

function openssl(args) {
  execFileSync("openssl", args, { stdio: ["ignore", "pipe", "pipe"] });
}

/** Create (or reuse) the run-scoped CA. Returns { cert, key } file paths. */
export function ensureTestCa(dir) {
  const cert = path.join(dir, "ca.crt");
  const key = path.join(dir, "ca.key");
  if (!fs.existsSync(cert) || !fs.existsSync(key)) {
    openssl([
      "req", "-x509", "-newkey", "rsa:2048", "-nodes",
      "-keyout", key, "-out", cert, "-days", "2",
      "-subj", "/CN=rtk-e2e-harness-ca",
    ]);
    fs.chmodSync(key, 0o600);
  }
  return { cert, key };
}

function hostCert(dir, ca, host) {
  const safe = host.replace(/[^a-zA-Z0-9.-]/g, "_");
  const cert = path.join(dir, `${safe}.crt`);
  const key = path.join(dir, `${safe}.key`);
  if (fs.existsSync(cert) && fs.existsSync(key)) return { cert, key };
  const csr = path.join(dir, `${safe}.csr`);
  const ext = path.join(dir, `${safe}.ext`);
  const isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":");
  fs.writeFileSync(ext, `subjectAltName=${isIp ? `IP:${host}` : `DNS:${host}`}\n`, { mode: 0o600 });
  openssl(["req", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", csr, "-subj", `/CN=${host}`]);
  openssl([
    "x509", "-req", "-in", csr, "-CA", ca.cert, "-CAkey", ca.key,
    "-CAcreateserial", "-out", cert, "-days", "2", "-extfile", ext,
  ]);
  fs.chmodSync(key, 0o600);
  return { cert, key };
}

/**
 * Start the mock proxy on 127.0.0.1 (ephemeral port).
 * @param {{ dir: string, ca: { cert: string, key: string } }} opts
 * @returns {Promise<{ port: number, counts: Map<string, number>, close(): Promise<void> }>}
 */
export function startMockProxy({ dir, ca }) {
  const counts = new Map();
  const bump = (host) => counts.set(host, (counts.get(host) || 0) + 1);

  const server = http.createServer((req, res) => {
    // Absolute-form proxy request (http:// targets) — answer locally, never forward.
    let host = "(unknown)";
    try { host = new URL(req.url).hostname || host; } catch { /* keep placeholder */ }
    bump(host);
    req.resume();
    res.writeHead(400, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(MOCK_BODY),
      connection: "close",
    });
    res.end(MOCK_BODY);
  });

  server.on("connect", (req, socket) => {
    const authority = String(req.url || "");
    const host = authority.split(":")[0] || "(unknown)";
    bump(host);
    let pair;
    try {
      pair = hostCert(dir, ca, host);
    } catch {
      socket.destroy();
      return;
    }
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    // Terminate TLS locally: success must look like a real 400 so callers never
    // fall through to a direct connection. Only the header terminator is read.
    const tlsServer = tls.createServer(
      { key: fs.readFileSync(pair.key), cert: fs.readFileSync(pair.cert) },
      (secureSocket) => {
        let seen = false;
        secureSocket.on("data", (chunk) => {
          if (seen) return;
          if (chunk.toString("latin1").includes("\r\n\r\n")) {
            seen = true;
            secureSocket.write(MOCK_RESPONSE);
            secureSocket.destroy();
          }
        });
        secureSocket.on("error", () => {});
      },
    );
    tlsServer.on("error", () => socket.destroy());
    socket.on("error", () => {});
    tlsServer.emit("connection", socket);
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve({
        port: server.address().port,
        counts,
        close: () => new Promise((res) => server.close(() => res())),
      });
    });
  });
}
