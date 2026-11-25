// Cloud Run の Playwright MCP をコマンドラインから呼ぶ（セッションは .mcp-session に保持）
//   node mcp-call.mjs <tool> '<json args>'     例: node mcp-call.mjs browser_navigate '{"url":"https://ads.google.com/"}'
//   node mcp-call.mjs --list                    ツール一覧
//   node mcp-call.mjs --reset                   セッションを作り直す
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const base = readFileSync(join(here, ".service_url"), "utf8").trim();
const sessionFile = join(here, ".mcp-session");
const auth = JSON.parse(execFileSync(join(here, "auth-header.sh"), { stdio: ["ignore", "pipe", "ignore"] })).Authorization;

async function rpc(body, sid) {
  const r = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      Authorization: auth, "Content-Type": "application/json",
      Accept: "application/json, text/event-stream", ...(sid && { "mcp-session-id": sid }),
    },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status}: ${text.slice(0, 200)}`), { status: r.status });
  const data = text.split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)));
  return { sid: r.headers.get("mcp-session-id"), msg: data.at(-1) ?? (text ? JSON.parse(text) : null) };
}

async function session(fresh) {
  if (!fresh) try { return readFileSync(sessionFile, "utf8").trim(); } catch {}
  const { sid } = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mcp-call", version: "1" } } });
  await rpc({ jsonrpc: "2.0", method: "notifications/initialized" }, sid);
  writeFileSync(sessionFile, sid);
  return sid;
}

const [cmd, argJson] = process.argv.slice(2);
if (cmd === "--reset") { rmSync(sessionFile, { force: true }); await session(true); console.log("new session"); process.exit(0); }

let sid = await session(false);
const call = (s) => rpc(cmd === "--list"
  ? { jsonrpc: "2.0", id: 2, method: "tools/list" }
  : { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: cmd, arguments: JSON.parse(argJson || "{}") } }, s);
let res;
try { res = await call(sid); } catch (e) {
  if (e.status !== 404 && e.status !== 400) throw e;   // セッション切れ（インスタンス再起動など）→ 作り直す
  sid = await session(true); res = await call(sid);
}
const r = res.msg.result ?? res.msg;
if (cmd === "--list") console.log(r.tools.map((t) => t.name).join("\n"));
else console.log((r.content || []).map((c) => c.type === "text" ? c.text : `[${c.type}]`).join("\n"));
