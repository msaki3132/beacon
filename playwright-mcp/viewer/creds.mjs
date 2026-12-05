// 保存済みログイン情報（ID・パスワード）。ユーザーごとに Secret Manager の mcp-credentials-<user> に JSON で置く。
//   [{ id, host, username, password, savedAt }]
// シークレットは add-user.sh が作り、Cloud Run の実行 SA に「読み取り」と「バージョン管理」だけを付ける。
// 保存のたびに新しいバージョンを足し、古いバージョン（古いパスワード）は破棄する。
// パスワードは画面にも AI にも返さない（一覧は ID とホストだけ）。
// ローカル検証用: CREDS_STORE=memory でメモリに置く。
import crypto from "node:crypto";

const MEMORY = process.env.CREDS_STORE === "memory";
const cache = new Map();   // user -> list（サーバーのメモリ上だけ）

async function metadata(path) {
  const r = await fetch(`http://metadata.google.internal/computeMetadata/v1/${path}`, { headers: { "Metadata-Flavor": "Google" } });
  if (!r.ok) throw new Error(`metadata ${r.status}`);
  return r.text();
}
async function sm(method, path, body) {
  let project, token;
  try {
    project = await metadata("project/project-id");
    token = JSON.parse(await metadata("instance/service-accounts/default/token")).access_token;
  } catch { throw Object.assign(new Error("保存先（Secret Manager）に接続できません"), { status: 503 }); }
  const r = await fetch(`https://secretmanager.googleapis.com/v1/projects/${project}/secrets/${path}`, {
    method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, ...(body && { body: JSON.stringify(body) }) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
const secretName = (user) => `mcp-credentials-${user}`;

export async function loadCreds(user) {
  if (cache.has(user)) return cache.get(user);
  let list = [];
  if (!MEMORY) {
    const { status, j } = await sm("GET", `${secretName(user)}/versions/latest:access`);
    if (status === 200) list = JSON.parse(Buffer.from(j.payload.data, "base64").toString("utf8"));
    else if (status === 404 || (status === 400 && /no versions|DESTROYED|DISABLED/i.test(j.error?.message || ""))) list = [];
    else if (status === 403) throw Object.assign(new Error(`ログイン情報の保存先が準備されていません（管理者が add-user.sh を再実行してください）`), { status: 503 });
    else throw Object.assign(new Error(`ログイン情報を読み込めません（${status}）`), { status: 502 });
  }
  cache.set(user, list);
  return list;
}

async function saveCreds(user, list) {
  if (!MEMORY) {
    const name = secretName(user);
    const add = await sm("POST", `${name}:addVersion`, { payload: { data: Buffer.from(JSON.stringify(list)).toString("base64") } });
    if (add.status !== 200) throw Object.assign(new Error(`ログイン情報を保存できません（${add.status}${add.status === 403 || add.status === 404 ? "。管理者が add-user.sh を再実行してください" : ""}）`), { status: 502 });
    // 古いバージョン（古いパスワード）を破棄する
    const vs = await sm("GET", `${name}/versions?filter=${encodeURIComponent("state:ENABLED OR state:DISABLED")}`);
    for (const v of vs.j.versions || []) {
      if (v.name !== add.j.name) await sm("POST", `${v.name.split("/secrets/")[1]}:destroy`, {});
    }
  }
  cache.set(user, list);
}

// "https://ads.google.com/aw/..." や "ads.google.com" → "ads.google.com"
export function toHost(site) {
  const s = String(site || "").trim().toLowerCase();
  try { return new URL(s.includes("://") ? s : `https://${s}`).hostname; } catch { return ""; }
}
// 登録したホストと同じか、そのサブドメインのときだけ一致（偽サイトには入れない）
export const hostMatches = (pageHost, credHost) => !!pageHost && (pageHost === credHost || pageHost.endsWith(`.${credHost}`));

export async function listCreds(user) {
  return (await loadCreds(user)).map(({ id, host, username, savedAt }) => ({ id, host, username, savedAt }));
}
export async function upsertCred(user, { site, username, password }) {
  const host = toHost(site);
  if (!host) throw Object.assign(new Error("サイトの URL かホスト名を入れてください"), { status: 400 });
  if (!username || !password) throw Object.assign(new Error("ID とパスワードを入れてください"), { status: 400 });
  const list = [...(await loadCreds(user))];
  const i = list.findIndex((c) => c.host === host && c.username === username);
  const entry = { id: i >= 0 ? list[i].id : crypto.randomUUID(), host, username: String(username), password: String(password), savedAt: new Date().toISOString() };
  if (i >= 0) list[i] = entry; else list.push(entry);
  await saveCreds(user, list);
  return { id: entry.id, host, username: entry.username };
}
export async function deleteCred(user, id) {
  const list = (await loadCreds(user)).filter((c) => c.id !== id);
  await saveCreds(user, list);
}
// AI に渡す結果から伏せるためのパスワード一覧（読み込み済みのものだけ。読み込みのために外部を呼ばない）
export const cachedPasswords = (user) => (cache.get(user) || []).map((c) => c.password);
