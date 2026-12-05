// IAP ユーザーごとに独立した Playwright MCP + ライブビュー + チャット（Node 22+。依存は chat.mjs の @google/genai のみ）
//
//   /mcp          → そのユーザー専用の Playwright MCP（初回アクセスで起動）
//   /view/        → そのユーザーのブラウザだけを映すライブ画面
//   /view/frame   → 最新フレーム（JPEG）
//   /view/status  → 表示中ページの URL など
//   /view/creds   → 保存済みログイン情報の一覧（パスワードなし）・保存・削除・今のページへの入力
//   POST /view/input → 手動操作（クリック・スクロール・文字・特殊キー）。ログイン入力用で、AI には渡さない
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
import { listCreds, upsertCred, deleteCred, loadCreds, cachedPasswords, hostMatches, toHost } from "./creds.mjs";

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

// ログインの入力欄を探す（見えている入力欄のうち、パスワード欄と、その前のユーザー名欄）
const FIND_LOGIN_FIELDS = `(() => {
  const vis = (e) => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none" && !e.disabled && !e.readOnly; };
  const inputs = [...document.querySelectorAll("input")].filter(vis);
  const pw = inputs.find((i) => i.type === "password");
  const texty = (i) => ["email", "text", "tel", ""].includes(i.type);
  const named = (i) => i.autocomplete === "username" || i.type === "email" || /user|mail|login|account|identifier|id$/i.test([i.name, i.id, i.autocomplete, i.getAttribute("aria-label")].join(" "));
  const before = (i) => !pw || (i.compareDocumentPosition(pw) & Node.DOCUMENT_POSITION_FOLLOWING);
  const user = inputs.find((i) => texty(i) && named(i) && before(i)) || (pw ? inputs.filter((i) => texty(i) && before(i)).pop() : null);
  window.__mcpLogin = { user, pw };
  return { user: !!user, pw: !!pw };
})()`;

// 手動操作で送れる特殊キー
const KEYS = {
  Enter: { code: "Enter", vk: 13, text: "\r" }, Tab: { code: "Tab", vk: 9 }, Backspace: { code: "Backspace", vk: 8 },
  Delete: { code: "Delete", vk: 46 }, Escape: { code: "Escape", vk: 27 }, Home: { code: "Home", vk: 36 }, End: { code: "End", vk: 35 },
  ArrowLeft: { code: "ArrowLeft", vk: 37 }, ArrowUp: { code: "ArrowUp", vk: 38 }, ArrowRight: { code: "ArrowRight", vk: 39 }, ArrowDown: { code: "ArrowDown", vk: 40 },
};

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
      const pages = new Map(), sessionTarget = new Map(), targetSession = new Map();
      let id = 0, active = null;
      const send = (method, params = {}, sessionId) =>
        ws.send(JSON.stringify({ id: ++id, method, params, ...(sessionId && { sessionId }) }));
      const waiting = new Map();
      const call = (method, params, sessionId) => new Promise((resolve) => {
        send(method, params, sessionId);
        const myId = id;
        const t = setTimeout(() => { waiting.delete(myId); resolve(null); }, 2000);
        waiting.set(myId, (m) => { clearTimeout(t); resolve(m); });
      });
      // すべてのタブにあるパスワード欄の値（AI に渡す前に伏せるため。同一オリジンの iframe も見る）
      this.passwords = async () => {
        const all = await Promise.all([...targetSession.values()].map((sid) => call("Runtime.evaluate", { returnByValue: true, expression:
          "(() => { const out = []; const walk = (d) => { try { d.querySelectorAll('input[type=password]').forEach((i) => i.value && out.push(i.value));" +
          " d.querySelectorAll('iframe').forEach((f) => { try { walk(f.contentDocument); } catch {} }); } catch {} }; walk(document); return out; })()" }, sid)));
        return all.flatMap((r) => r?.result?.result?.value || []);
      };
      // 保存済みのログイン情報を入力欄に入れる（値は CDP の insertText でだけ送り、JS の式やログには含めない）
      // ホストが一致するタブだけが対象。表示中のタブを優先する。
      this.fillLogin = async (creds) => {
        const order = [active, ...[...pages.keys()].filter((t) => t !== active)];
        for (const target of order) {
          const sid = targetSession.get(target), host = toHost(pages.get(target)?.url);
          const cred = creds.find((c) => hostMatches(host, c.host));
          if (!sid || !cred) continue;
          const found = await call("Runtime.evaluate", { returnByValue: true, expression: FIND_LOGIN_FIELDS }, sid);
          const f = found?.result?.result?.value || {};
          if (!f.user && !f.pw) return { ok: false, message: `${host} に ID・パスワードの入力欄が見つかりません` };
          const put = async (which, text) => {
            await call("Runtime.evaluate", { expression: `(() => { const e = window.__mcpLogin?.${which}; if (e) { e.focus(); e.select?.(); } })()` }, sid);
            await call("Input.insertText", { text }, sid);
          };
          if (f.user) await put("user", cred.username);
          if (f.pw) await put("pw", cred.password);
          await call("Runtime.evaluate", { expression: "delete window.__mcpLogin" }, sid);
          return { ok: true, host, username: cred.username, filled: [f.user && "ID", f.pw && "パスワード"].filter(Boolean) };
        }
        return { ok: false, message: "開いているページに、ログイン情報を保存したサイトがありません" };
      };
      const show = (info) => info && Object.assign(this.state, { url: info.url, title: info.title });
      // 手動操作: 表示中のタブにマウス・キー入力を送る（入力内容は AI にもログにも渡さない）
      this.input = (ev) => {
        const sid = targetSession.get(active);
        if (!sid || !this.meta) throw Object.assign(new Error("操作できるタブがありません"), { status: 409 });
        const x = Math.round(ev.fx * this.meta.w), y = Math.round(ev.fy * this.meta.h);
        const mouse = (type, extra) => send("Input.dispatchMouseEvent", { type, x, y, ...extra }, sid);
        if (ev.type === "click") {
          mouse("mouseMoved");
          mouse("mousePressed", { button: "left", clickCount: 1 });
          mouse("mouseReleased", { button: "left", clickCount: 1 });
        } else if (ev.type === "wheel") {
          mouse("mouseWheel", { deltaX: Number(ev.dx) || 0, deltaY: Number(ev.dy) || 0 });
        } else if (ev.type === "text") {
          send("Input.insertText", { text: String(ev.text).slice(0, 1000) }, sid);
        } else if (ev.type === "key") {
          const k = KEYS[ev.key];
          if (!k) throw Object.assign(new Error("未対応のキー"), { status: 400 });
          const mods = (ev.shift ? 8 : 0);
          send("Input.dispatchKeyEvent", { type: k.text ? "keyDown" : "rawKeyDown", key: ev.key, code: k.code,
            windowsVirtualKeyCode: k.vk, modifiers: mods, ...(k.text && { text: k.text }) }, sid);
          send("Input.dispatchKeyEvent", { type: "keyUp", key: ev.key, code: k.code, windowsVirtualKeyCode: k.vk, modifiers: mods }, sid);
        } else throw Object.assign(new Error("未対応の操作"), { status: 400 });
      };

      ws.onopen = () => { this.state.browser = true; send("Target.setDiscoverTargets", { discover: true }); };
      ws.onclose = ws.onerror = () => { this.state.browser = false; resolve(); };
      ws.onmessage = ({ data }) => {
        const m = JSON.parse(data), p = m.params || {};
        if (m.id && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); return; }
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
            targetSession.delete(p.targetId);
            if (active === p.targetId) active = [...pages.keys()].at(-1) ?? null;
            break;
          case "Target.attachedToTarget":
            sessionTarget.set(p.sessionId, p.targetInfo.targetId);
            targetSession.set(p.targetInfo.targetId, p.sessionId);
            send("Page.startScreencast", { format: "jpeg", quality: 60, everyNthFrame: 1 }, p.sessionId);
            break;
          case "Page.screencastFrame": {
            send("Page.screencastFrameAck", { sessionId: p.sessionId }, m.sessionId);
            const target = sessionTarget.get(m.sessionId);
            if (active === null) active = target;
            if (target !== active) break;             // 裏のタブは映さない
            show(pages.get(target));
            this.latest = Buffer.from(p.data, "base64");
            this.meta = { w: p.metadata.deviceWidth, h: p.metadata.deviceHeight };   // クリック位置の換算用（CSS px）
            this.state.at = Date.now();
            break;
          }
        }
      };
    });
  }
}

// ---- パスワードを AI に渡さない ----------------------------------------------------
// Playwright MCP の snapshot は入力欄の値をそのまま返す（パスワード欄も）。
// ツール結果を Claude Code / チャットに返す前に、表示中のページのパスワード欄の値を伏せる。
async function redact(user, text) {
  if (!text) return text;
  const view = workers.get(user)?.view;
  const secrets = [...((await view?.passwords?.().catch(() => [])) || []), ...cachedPasswords(user)].filter((s) => s.length >= 3);
  for (const s of secrets) text = text.split(s).join("[パスワード非表示]");
  return text;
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
    if (await handleChat(req, res, path, user, workerFor, {
      redact: (text) => redact(user, text),
      fillLogin: async () => {
        const v = workers.get(user)?.view;
        if (!v?.fillLogin) return { ok: false, message: "ブラウザが起動していません" };
        return v.fillLogin(await loadCreds(user));
      },
    })) return;
    if (path.startsWith("/view/creds")) {
      // 保存済みログイン情報。一覧にパスワードは含めない
      const reply = (status, obj) => { res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }); res.end(JSON.stringify(obj)); };
      try {
        if (path === "/view/creds" && req.method === "GET") return reply(200, { creds: await listCreds(user) });
        if (req.method !== "POST" || !(req.headers["content-type"] || "").startsWith("application/json")) return reply(415, { error: "JSON の POST のみ" });
        let body = ""; for await (const c of req) { body += c; if (body.length > 10_000) break; }
        const b = JSON.parse(body || "{}");
        if (path === "/view/creds") { await upsertCred(user, b); return reply(200, { creds: await listCreds(user) }); }
        if (path === "/view/creds/delete") { await deleteCred(user, String(b.id)); return reply(200, { creds: await listCreds(user) }); }
        if (path === "/view/creds/fill") {
          const v = workers.get(user)?.view;
          if (!v?.fillLogin) return reply(409, { error: "ブラウザが起動していません" });
          const r = await v.fillLogin(await loadCreds(user));
          return reply(r.ok ? 200 : 404, r.ok ? { ok: true, host: r.host, username: r.username, filled: r.filled } : { error: r.message });
        }
        return reply(404, { error: "not found" });
      } catch (e) { return reply(e.status || 400, { error: String(e.message || e) }); }
    }
    if (path === "/view/input" && req.method === "POST") {
      // JSON 以外は受け付けない（他サイトからのフォーム送信を防ぐ）。入力内容はログに出さない
      if (!(req.headers["content-type"] || "").startsWith("application/json")) { res.writeHead(415); return res.end(); }
      let body = ""; for await (const c of req) { body += c; if (body.length > 10_000) break; }
      try {
        const v = workers.get(user)?.view;
        if (!v?.input) throw Object.assign(new Error("ブラウザが起動していません"), { status: 409 });
        v.input(JSON.parse(body));
        res.writeHead(204); return res.end();
      } catch (e) {
        res.writeHead(e.status || 400, { "Content-Type": "text/plain; charset=utf-8" }); return res.end(e.message);
      }
    }
    if (path === "/view/reset" && req.method === "POST") {
      workers.get(user)?.stop();
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ user, reset: true }));
    }
    res.writeHead(404); return res.end();
  }

  // MCP へプロキシ（POST の応答はパスワードを伏せてから返す）
  let w;
  try { w = await workerFor(user); } catch (e) {
    res.writeHead(e.status || 500, { "Content-Type": "text/plain; charset=utf-8" }); return res.end(e.message);
  }
  const headers = { ...req.headers };
  delete headers["x-goog-iap-jwt-assertion"];
  const up = http.request({ host: "127.0.0.1", port: w.mcpPort, method: req.method, path: req.url, headers }, async (r) => {
    if (req.method !== "POST") { res.writeHead(r.statusCode, r.headers); return r.pipe(res); }   // 通知用の GET SSE はそのまま流す
    // ツール結果は一度受け取り、パスワード欄の値を伏せてから返す
    let body = ""; r.setEncoding("utf8");
    try { for await (const c of r) body += c; } catch {}
    const out = await redact(user, body);
    const h = { ...r.headers }; delete h["content-length"];
    res.writeHead(r.statusCode, h);
    res.end(out);
  });
  up.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end("MCP server unavailable"); });
  req.pipe(up);
}).listen(PORT, () => log(`listening on :${PORT} (per-user MCP, max ${MAX_USERS})`));
