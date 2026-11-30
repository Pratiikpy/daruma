// The chain proxy for the state harness (F2, PRD Q3): the app reads HSK Chain through it, and the harness switches what
// the chain does, so every screen's loading, degraded and error states are caused by the chain, not staged in the page.
//
//   node proxy.mjs <port> <upstream>          then POST /__state with {"mode": "pass" | "delay" | "busy" | "down"}
//
// pass:  every request forwarded.     delay: held 5 s, then forwarded (a chain slow but answering).
// busy:  429 with Retry-After: 40 (the public RPC refusing a burst).   down: the connection is dropped unanswered.
// GET /__state answers the mode and how many requests reached the proxy in each mode.
import http from "node:http";

const [port, upstream] = [Number(process.argv[2] ?? 18_790), process.argv[3] ?? "https://testnet.hsk.xyz"];
const MODES = new Set(["pass", "delay", "busy", "down"]);
// slow but answering: well inside the app's 10 s RPC timeout (8 s let upstream jitter tip some reads over it), and
// past a page's deadline once it makes a few reads. A longer hold is a chain that does not answer: the down states
const DELAY_MS = 5_000;
let mode = "pass";
const counts = { pass: 0, delay: 0, busy: 0, down: 0 };

async function forward(body) {
  const res = await fetch(upstream, { method: "POST", headers: { "content-type": "application/json" }, body });
  return { status: res.status, text: await res.text(), retryAfter: res.headers.get("retry-after") };
}

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", async () => {
    const body = Buffer.concat(chunks).toString("utf8");
    if (req.url === "/__state") {
      if (req.method === "POST") {
        const next = JSON.parse(body || "{}").mode;
        if (!MODES.has(next)) {
          res.writeHead(400).end(`mode is one of ${[...MODES].join(", ")}`);
          return;
        }
        mode = next;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ mode, counts }));
      return;
    }
    counts[mode] += 1;
    if (mode === "down") {
      req.socket.destroy();
      return;
    }
    if (mode === "busy") {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "40" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32005, message: "rate limited" } }));
      return;
    }
    if (mode === "delay") await new Promise((r) => setTimeout(r, DELAY_MS));
    try {
      const up = await forward(body);
      const headers = { "content-type": "application/json" };
      if (up.retryAfter) headers["retry-after"] = up.retryAfter;
      res.writeHead(up.status, headers).end(up.text);
    } catch (e) {
      res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ error: String(e) }));
    }
  });
});
server.listen(port, "127.0.0.1", () => console.log(JSON.stringify({ listening: port, upstream })));
