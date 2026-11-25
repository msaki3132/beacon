// 手元の Chrome で Google 広告にログインし、ログイン状態（storage state）を書き出す。
//   node login.mjs <出力先.json>
// プロファイルは PROFILE_DIR（sync-login.sh が一時ディレクトリを渡し、終了後に削除）。
import { chromium } from "playwright-core";
import { createInterface } from "node:readline/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { chmodSync } from "node:fs";

const out = process.argv[2];
if (!out) throw new Error("出力先を指定してください");

const context = await chromium.launchPersistentContext(
  process.env.PROFILE_DIR || join(homedir(), ".playwright-mcp", "login-profile"),
  { channel: "chrome", headless: false, viewport: { width: 1440, height: 900 } },
);
const page = context.pages()[0] ?? (await context.newPage());
await page.goto("https://ads.google.com/aw/overview");

const rl = createInterface({ input: process.stdin, output: process.stdout });
await rl.question("\nブラウザで Google 広告にログインし、管理画面が表示されたら Enter を押してください > ");
rl.close();

await context.storageState({ path: out });
chmodSync(out, 0o600);
await context.close();
console.log("ログイン状態を書き出しました");
