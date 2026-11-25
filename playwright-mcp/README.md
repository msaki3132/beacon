# Playwright MCP on Cloud Run（PoC）

Cloud Run 上でブラウザ操作用の Playwright MCP を動かし、IAP で許可されたユーザーが
**それぞれ独立したブラウザ**を Claude から操作できるようにする。操作中の画面は `/view/` でライブ閲覧できる（閲覧専用）。

```
Claude Code ──(IAP: 本人の SA mcp-<名前> の署名付き JWT)──▶ Cloud Run
ブラウザ    ──(IAP: Google ログイン)─────────────────────▶   ├ 振り分けサーバー（IAP の JWT を検証してユーザーを判定）
                                                              ├ ユーザーごとの Playwright MCP + Chromium
                                                              └ /output（GCS）/<ユーザー>/ にスクショ等
```

## 構築（管理者・環境ごとに 1 回）
1. `cp .env.example .env` して `PROJECT_ID` などを設定
2. `./deploy.sh` … ビルド・デプロイ・IAP・GCS バケット・`.mcp.json` 登録まで行う
3. 利用者ごとに `./add-user.sh user@example.com` … IAP 許可と MCP 接続用 SA（`mcp-<名前>`、本人だけがトークン発行可）

組織ポリシーで外部ドメインのアカウントが許可されていない場合、組織内のアカウントのみ追加できる。

## 利用者
1. `gcloud auth login`（自分のアカウント）
2. このディレクトリに `.env`（管理者と同じ内容）と `.service_url`（サービス URL 1 行）を置く
3. Claude Code を開き `/mcp` で `google_ad_operation_server` を承認 → 「〇〇を開いて〇〇を取得して」と依頼
4. ライブ閲覧: ブラウザで `<サービスURL>/view/`（自分のブラウザだけが映る）
5. （任意）サイトにログインした状態で使う: `./sync-login.sh`
   手元の一時プロファイルでログイン → Secret Manager `mcp-storage-state-<名前>` に保存 → 自分のブラウザにだけ読み込まれる

## その他のスクリプト
| | |
|---|---|
| `pull-output.sh [--watch]` | 自分のスクショ等を GCS から `./output` に同期 |
| `mcp-call.mjs <tool> '<json>'` | MCP をコマンドラインから呼ぶ（Claude に MCP が読み込まれていないとき） |
| `stop.sh` / `start.sh` | サービスの停止 / 再開 |

## 制限（PoC）
- 1 インスタンス（2 vCPU / 4 GiB）に同時 `MAX_USERS` 人まで。30 分操作がないとそのユーザーのブラウザを終了
- インスタンスが再起動するとブラウザの状態（開いているタブ）は消える
