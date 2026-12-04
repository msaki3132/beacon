// IAP ユーザーごとに独立した Playwright MCP + ライブビュー + チャット（Node 22+。依存は chat.mjs の @google/genai のみ）
//
//   /mcp          → そのユーザー専用の Playwright MCP（初回アクセスで起動）
//   /view/        → そのユーザーのブラウザだけを映すライブ画面
//   /view/frame   → 最新フレーム（JPEG）
//   /view/status  → 表示中ページの URL など
//   POST /view/reset → 自分のブラウザ/MCP を終了（ログイン状態の再読み込みなど）
//   /view/chat/*  → 右ペインのチャット（chat.mjs。Gemini がこのユーザーの MCP を操作）
//
// ユーザーの識別は IAP の署名付きヘッダー（x-goog-iap-jwt-assertion）を検証して行う。
//   人:            alice@example.com                         → "alice"
//   MCP 接続用 SA: mcp-alice@<project>.iam.gserviceaccount.com → "alice"
import http from "node:http";
import net from "node:net";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { handleChat } from "./chat.mjs";

const PORT = Number(process.env.PORT || 8080);
const MCP_CLI = process.env.MCP_CLI || "/app/cli.js";
const MCP_LAUNCH = (process.env.MCP_LAUNCH || "--headless --browser chromium --no-sandbox").split(" ");
const MCP_ARGS = process.argv.slice(2);                    // 共通の MCP 引数（Cloud Run の --args）
const OUTPUT = process.env.OUTPUT_DIR || "/output";
const IAP_AUDIENCE = process.env.IAP_AUDIENCE || "";       // /projects/<番号>/locations/<リージョン>/services/<サービス>
const DEV_TRUST_HEADER = process.env.DEV_TRUST_HEADER === "1"; // ローカル検証用: x-dev-user を信用する
const IDLE_MS = Number(process.env.IDLE_MINUTES || 30) * 60_000;
const MAX_USERS = Number(process.env.MAX_USERS || 4);
const PORT_BASE = Number(process.env.PORT_BASE || 9000);       // MCP: PORT_BASE+n / CDP: PORT_BASE+300+n

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString(), ...a);

// ---- IAP JWT 検証 ------------------------------------------------------------
let jwks = null, jwksAt = 0;
async function iapKeys() {
  if (!jwks || Date.now() - jwksAt > 3_600_000) {
    jwks = (await (await fetch("https://www.gstatic.com/iap/verify/public_key-jwk")).json()).keys;
    jwksAt = Date.now();
  }
  return jwks;
}
async function iapEmail(req) {
  const jwt = req.headers["x-goog-iap-jwt-assertion"];
  if (!jwt) return null;
  try {
    const [h, p, sig] = jwt.split(".");
    const header = JSON.parse(Buffer.from(h, "base64url"));
    const claims = JSON.parse(Buffer.from(p, "base64url"));
    const jwk = (await iapKeys()).find((k) => k.kid === header.kid);
    if (!jwk) return null;
    const key = crypto.createPublicKey({ key: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y }, format: "jwk" });
    const ok = crypto.verify("sha256", Buffer.from(`${h}.${p}`), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(sig, "base64url"));
    const now = Date.now() / 1000;
    if (!ok || claims.iss !== "https://cloud.google.com/iap" || claims.exp < now) return null;
    if (IAP_AUDIENCE && claims.aud !== IAP_AUDIENCE) { log("IAP aud mismatch:", claims.aud); return null; }
    return claims.email;
  } catch (e) { log("IAP JWT error:", e.message); return null; }
}
function userKey(email) {
  if (!email) return null;
  let [local, domain] = email.toLowerCase().split("@");
  if (domain?.endsWith(".iam.gserviceaccount.com")) {
    if (!local.startsWith("mcp-")) return null;
    local = local.slice(4);
  }
  return local.replace(/[^a-z0-9-]/g, "-").slice(0, 40) || null;
}
async function identify(req) {
  if (DEV_TRUST_HEADER && req.headers["x-dev-user"]) return userKey(req.headers["x-dev-user"]);
  return userKey(await iapEmail(req));
}

// ---- ログイン状態（任意）: Secret Manager の mcp-storage-state-<user> --------------
async function metadata(path) {
  const r = await fetch(`http://metadata.google.internal/computeMetadata/v1/${path}`, { headers: { "Metadata-Flavor": "Google" } });
  if (!r.ok) throw new Error(`metadata ${r.status}`);
  return r.text();
}
async function loadStorageState(user, dir) {
  try {
    const project = await metadata("project/project-id");
    const { access_token } = JSON.parse(await metadata("instance/service-accounts/default/token"));
    const r = await fetch(`https://secretmanager.googleapis.com/v1/projects/${project}/secrets/mcp-storage-state-${user}/versions/latest:access`,
      { headers: { Authorization: `Bearer ${access_token}` } });
    if (!r.ok) return null;
    const file = `${dir}/storage-state.json`;   // /tmp はメモリ上
    writeFileSync(file, Buffer.from((await r.json()).payload.data, "base64"), { mode: 0o600 });
    log(`[${user}] storage state loaded`);
    return file;
  } catch { return null; }                     // GCP 外 / シークレットなし
}

// ---- CDP screencast（ユーザーごと） --------------------------------------------
class View {
  constructor(cdpPort) {
    this.cdp = `http://127.0.0.1:${cdpPort}`;
    this.latest = null;
    this.state = { url: "", title: "", at: 0, browser: false };
    this.stopped = false;
    this.loop();
  }
  async loop() {
    while (!this.stopped) {
      try {
        const v = await (await fetch(`${this.cdp}/json/version`)).json();
        await this.screencast(v.webSocketDebuggerUrl);
      } catch { /* ブラウザ未起動 */ }
      await sleep(1000);
    }
  }
  stop() { this.stopped = true; this.ws?.close(); }
  screencast(wsUrl) {
    return new Promise((resolve) => {
      const ws = (this.ws = new WebSocket(wsUrl));
      const pages = new Map(), sessionTarget = new Map();
      let id = 0, active = null;
      const send = (method, params = {}, sessionId) =>
        ws.send(JSON.stringify({ id: ++id, method, params, ...(sessionId && { sessionId }) }));
      const show = (info) => info && Object.assign(this.state, { url: info.url, title: info.title });

      ws.onopen = () => { this.state.browser = true; send("Target.setDiscoverTargets", { discover: true }); };
      ws.onclose = ws.onerror = () => { this.state.browser = false; resolve(); };
      ws.onmessage = ({ data }) => {
        const m = JSON.parse(data), p = m.params || {};
        switch (m.method) {
          case "Target.targetCreated":
            if (p.targetInfo.type === "page") {
              pages.set(p.targetInfo.targetId, p.targetInfo);
              active = p.targetInfo.targetId;
              send("Target.attachToTarget", { targetId: active, flatten: true });
            }
            break;
          case "Target.targetInfoChanged":
            if (pages.has(p.targetInfo.targetId)) {
              if (pages.get(p.targetInfo.targetId).url !== p.targetInfo.url) active = p.targetInfo.targetId;
              pages.set(p.targetInfo.targetId, p.targetInfo);
              if (active === p.targetInfo.targetId) show(p.targetInfo);
            }
            break;
          case "Target.targetDestroyed":
            pages.delete(p.targetId);
            if (active === p.targetId) active = [...pages.keys()].at(-1) ?? null;
            break;
          case "Target.attachedToTarget":
            sessionTarget.set(p.sessionId, p.targetInfo.targetId);
            send("Page.startScreencast", { format: "jpeg", quality: 60, everyNthFrame: 1 }, p.sessionId);
            break;
          case "Page.screencastFrame": {
            send("Page.screencastFrameAck", { sessionId: p.sessionId }, m.sessionId);
            const target = sessionTarget.get(m.sessionId);
            if (active === null) active = target;
            if (target !== active) break;             // 裏のタブは映さない
            show(pages.get(target));
            this.latest = Buffer.from(p.data, "base64");
            this.state.at = Date.now();
            break;
          }
        }
      };
    });
  }
}

// ---- ユーザーごとの MCP プロセス ----------------------------------------------
const workers = new Map();       // user -> Worker
const lastViews = new Map();     // user -> 終了後も最後の画面を残す
function freeSlot() {
  const used = new Set([...workers.values()].map((w) => w.slot));
  for (let i = 0; i < 100; i++) if (!used.has(i)) return i;
  throw new Error("no slot");
}
function portOpen(port) {
  return new Promise((r) => {
    const s = net.connect(port, "127.0.0.1", () => { s.end(); r(true); });
    s.on("error", () => r(false));
  });
}
class Worker {
  constructor(user) {
    this.user = user;
    this.slot = freeSlot();
    this.mcpPort = PORT_BASE + this.slot;
    this.cdpPort = PORT_BASE + 300 + this.slot;
    this.lastUsed = Date.now();
    this.view = new View(this.cdpPort);
    lastViews.set(user, this.view);
    this.ready = this.start();
  }
  async start() {
    const dir = `/tmp/mcp-${this.user}`, out = `${OUTPUT}/${this.user}`;
    mkdirSync(dir, { recursive: true });
    mkdirSync(out, { recursive: true });
    const cfg = `${dir}/config.json`;
    writeFileSync(cfg, JSON.stringify({ browser: { launchOptions: {
      args: [`--remote-debugging-port=${this.cdpPort}`, "--remote-debugging-address=127.0.0.1"] } } }));
    const args = [MCP_CLI, ...MCP_LAUNCH, "--config", cfg, ...MCP_ARGS,
      "--host", "127.0.0.1", "--port", String(this.mcpPort), "--allowed-hosts", "*", "--output-dir", out, "--isolated", "--shared-browser-context"];
    const state = await loadStorageState(this.user, dir);
    if (state) args.push("--storage-state", state);
    this.proc = spawn(process.execPath, args, { cwd: out, stdio: ["ignore", "inherit", "inherit"] });
    this.proc.on("exit", (code) => {
      log(`[${this.user}] MCP exited (${code})`);
      this.view.stop();
      if (workers.get(this.user) === this) workers.delete(this.user);
    });
    log(`[${this.user}] MCP starting on :${this.mcpPort} (CDP :${this.cdpPort})`);
    for (let i = 0; i < 150; i++) {
      if (await portOpen(this.mcpPort)) return;
      if (this.proc.exitCode !== null) break;
      await sleep(200);
    }
    throw new Error("MCP did not start");
  }
  stop() { this.proc?.kill(); }
}
async function workerFor(user) {
  let w = workers.get(user);
  if (!w) {
    if (workers.size >= MAX_USERS) throw Object.assign(new Error("同時利用の上限に達しています"), { status: 503 });
    w = new Worker(user);
    workers.set(user, w);
  }
  w.lastUsed = Date.now();
  await w.ready;
  return w;
}
setInterval(() => {
  for (const w of workers.values()) if (Date.now() - w.lastUsed > IDLE_MS) { log(`[${w.user}] idle, stopping`); w.stop(); }
}, 60_000);

// ---- ライブ画面 + チャット（page.html。ユーザー名だけ差し込む） ------------------
const PAGE_HTML = readFileSync(new URL("./page.html", import.meta.url), "utf8");
const PAGE = (user) => PAGE_HTML.replaceAll("{{USER}}", user);   // user は [a-z0-9-] のみ

// ---- HTTP -----------------------------------------------------------------------
http.createServer(async (req, res) => {
  const path = req.url.split("?")[0];
  const user = await identify(req);
  if (!user) { res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" }); return res.end("forbidden"); }

  if (path === "/view") { res.writeHead(302, { Location: "/view/" }); return res.end(); }
  if (path.startsWith("/view/")) {
    const view = workers.get(user)?.view ?? lastViews.get(user);
    if (path === "/view/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      return res.end(PAGE(user));
    }
    if (path === "/view/status") {
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      return res.end(JSON.stringify({ user, ...(view?.state ?? { url: "", title: "", at: 0, browser: false }) }));
    }
    if (path === "/view/frame") {
      const after = Number(new URL(req.url, "http://x").searchParams.get("after") || 0);
      if (!view?.latest || view.state.at <= after) { res.writeHead(204, { "Cache-Control": "no-store" }); return res.end(); }
      res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "no-store", "X-Frame-At": String(view.state.at) });
      return res.end(view.latest);
    }
    if (await handleChat(req, res, path, user, workerFor)) return;
    if (path === "/view/reset" && req.method === "POST") {
      workers.get(user)?.stop();
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ user, reset: true }));
    }
    res.writeHead(404); return res.end();
  }

  // MCP へプロキシ（SSE もそのまま流す）
  let w;
  try { w = await workerFor(user); } catch (e) {
    res.writeHead(e.status || 500, { "Content-Type": "text/plain; charset=utf-8" }); return res.end(e.message);
  }
  const headers = { ...req.headers };
  delete headers["x-goog-iap-jwt-assertion"];
  const up = http.request({ host: "127.0.0.1", port: w.mcpPort, method: req.method, path: req.url, headers }, (r) => {
    res.writeHead(r.statusCode, r.headers);
    r.pipe(res);
  });
  up.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end("MCP server unavailable"); });
  req.pipe(up);
}).listen(PORT, () => log(`listening on :${PORT} (per-user MCP, max ${MAX_USERS})`));
