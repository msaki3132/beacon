# 広告運用管理画面へのアクセス（Playwright MCP）

広告管理画面はブラウザ操作の MCP 経由で操作する（Cloud Run 版が基本。ローカル版 `playwright` は手元の検証用）。

## Cloud Run 版（google_ad_operation_server）
- 操作は Cloud Run 上の `google_ad_operation_server` MCP を使う。IAP で許可されたユーザーごとに独立したブラウザが起動する。
  構成と手順は playwright-mcp/（README.md）。環境ごとの値は playwright-mcp/.env。
- 基本の流れ: ユーザーの操作依頼 → Cloud Run 上のブラウザで実行 → 結果をまとめて返す → `browser_close` で操作終了。
  依頼ごとにブラウザを閉じて終える（続けて操作する指示があるときだけ開いたままにする）。
- サーバーは常時受け付け（自動スケール 0〜1 台）のままにする。「落として」「終わらせて」は `browser_close` だけで、
  サーバーは止めない（stop.sh はユーザーが明示的に頼んだときだけ）。
- ユーザーは <サービスURL>/view/ で自分のブラウザだけをライブ閲覧できる（閲覧専用）。
- スクショ等の出力は GCS の <バケット>/<ユーザー>/ に保存される。手元へは `./playwright-mcp/pull-output.sh`。
- ログイン画面に飛ばされたら、ユーザーに `<サービスURL>/view/` の「ログイン入力」（保存済みの ID・パスワード）か「手動操作」で自分でログインしてもらう
  （ずっと使うなら `./playwright-mcp/sync-login.sh`）。終わったと言われてから続ける。
- この会話で MCP ツールが読み込まれていない場合は `node playwright-mcp/mcp-call.mjs <tool> '<json>'` で操作する。

## 対象の管理画面
- Google 広告: https://ads.google.com/
- Meta 広告マネージャ: https://adsmanager.facebook.com/
- Yahoo!広告: https://ads.yahoo.co.jp/
- GA4: https://analytics.google.com/  / GTM (GTM-K383JKC4): https://tagmanager.google.com/

## ルール
- ログイン画面・2段階認証が出たら、ID/パスワードを入力せずユーザーに手動ログインを依頼して待つ。
- 予算・入札・配信ON/OFF・広告の作成/削除・支払い設定など、費用や配信に影響する操作は
  実行前に必ず内容を提示してユーザーの確認を取る。
- 数値の取得はまず `browser_snapshot`（テキスト）で行い、グラフなど必要なときだけスクリーンショットを使う。
